import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  decideForeignPermission,
  decideScopeAdmission,
  foreignPermissionFloor,
  type NativeRoleScope,
} from "../../src/core/permission-policy"
import { tightenedScopeClasses } from "../../src/core/permission-coverage"
import { mergeExplicitHarnessEnv, resolveCrossOsEnv } from "../../src/cross-os-platform"
import { bridgeCatalogPort } from "../../src/delegation/bridge-catalog-port"
import { createDispatchCell } from "../../src/delegation/dispatch-cell"
import { bridgeContinuationIdentity, handleChildSteerPrompt, type ChildSteerPromptEvent } from "../../src/delegation/native-registration"
import { setupDelegation } from "../../src/delegation/server"
import { createOpenCodeSubagentPort, type SubagentProgressEvent } from "../../src/delegation/subagent-port"
import { devinProfile } from "../../src/harness-profile"
import { translateDelegate } from "../../src/opencode/bridge/request"
import { startSessionMcpBridge } from "../../src/opencode/mcp-bridge/server"
import { OPENCODE_SUBAGENT_TOOL_DEFINITION } from "../../src/opencode/mcp-bridge/subagent-tool"
import { consumedStamp, readConsumedStamp } from "../../src/opencode/native-inputs"
import { createNativeDelegationDriver, createSessionOwnershipRegistry } from "../../src/opencode/provider-adapter"
import { admitPermissionScope } from "../../src/opencode/runtime/admission-policy"
import { ProviderRuntime } from "../../src/opencode/runtime/state"
import { hostStorage, pluginHostDouble } from "../support/plugin-host"
import { testToken } from "../support/test-tokens"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

describe("Challenger adversarial regressions (Gate 2 Shard 1)", () => {
  test("BUG-CH1-1: handleChildSteerPrompt & server prompt hook never throw on malformed, null, primitive, or sync-throwing ctx.session.get", async () => {
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const devin = createNativeDelegationDriver(
      { profile: devinProfile, cwd: "/tmp/repo", storage, spawnEngine: async () => { throw new Error("unused") } },
      { ownershipRegistry },
    )
    cleanups.push(() => devin.close())

    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    const targets = [{ profile: devinProfile, cell, driver: devin }]
    const sessionID = "ses_malformed_get"
    ownershipRegistry.beginTurn({
      sessionID,
      harness: "devin",
      turnId: "turn-1",
      transportRef: "swe-2-high",
      modeAgent: "build",
      startedAt: Date.now(),
    })

    const host = pluginHostDouble({ storage })
    const makeSessionCtx = (getImpl: unknown) => {
      const session = { ...host.context.session }
      Reflect.set(session, "get", getImpl)
      return { session }
    }

    // 1. Sync-throwing ctx.session.get
    const evSync: ChildSteerPromptEvent = { sessionID, delivery: "steer", metadata: {} }
    await expect(
      handleChildSteerPrompt(
        makeSessionCtx(() => { throw new Error("sync boom") }),
        evSync,
        targets,
        ownershipRegistry,
      ),
    ).resolves.toBeUndefined()

    // 2. Non-promise return value (plain object without .catch)
    const evNonPromise: ChildSteerPromptEvent = { sessionID, delivery: "steer", metadata: {} }
    await expect(
      handleChildSteerPrompt(
        makeSessionCtx(() => ({ id: sessionID })),
        evNonPromise,
        targets,
        ownershipRegistry,
      ),
    ).resolves.toBeUndefined()

    // 3. Async null return value (must not throw in Reflect.get(session, "agent"))
    const evNull: ChildSteerPromptEvent = { sessionID, delivery: "steer", metadata: {} }
    await expect(
      handleChildSteerPrompt(
        makeSessionCtx(async () => null),
        evNull,
        targets,
        ownershipRegistry,
      ),
    ).resolves.toBeUndefined()

    // 4. Async primitive return value (must not throw in Reflect.get(session, "agent"))
    const evPrimitive: ChildSteerPromptEvent = { sessionID, delivery: "steer", metadata: {} }
    await expect(
      handleChildSteerPrompt(
        makeSessionCtx(async () => "bad-string"),
        evPrimitive,
        targets,
        ownershipRegistry,
      ),
    ).resolves.toBeUndefined()

    // 5. Server-mounted un-scoped prompt hook also survives sync-throwing ctx.session.get
    const serverHost = pluginHostDouble({ storage: hostStorage() })
    const dispose = await setupDelegation(serverHost.context)
    cleanups.push(dispose)
    const promptHook = serverHost.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    if (promptHook !== undefined) {
      Reflect.set(serverHost.context.session, "get", () => {
        throw new Error("server sync get fail")
      })
      await expect(
        Promise.resolve(promptHook.callback({ sessionID: "ses_server_sync", delivery: "steer", metadata: {} })),
      ).resolves.toBeUndefined()
    }
  })

  test("BUG-CH1-2: ADR-016C child build -> plan rotates fresh when covered and plan -> build refuses fail-closed as role-broadened", () => {
    const floor = foreignPermissionFloor("/repo")
    const buildScope: NativeRoleScope = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
      complete: true,
    }
    const planScope: NativeRoleScope = {
      kind: "resolved",
      agent: "plan",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ],
      complete: true,
    }
    const buildFrozen = {
      posture: "resolved" as const,
      agent: "build",
      rules: buildScope.rules,
      denied: [],
      complete: true,
    }
    const planFrozen = {
      posture: "resolved" as const,
      agent: "plan",
      rules: planScope.rules,
      denied: ["edit"],
      complete: true,
    }
    const planCoverage = {
      channels: [
        {
          id: "vendor-plan-mode",
          actions: ["edit"],
          askMediation: "host-owned" as const,
          evidence: "plan mode + request_permission",
        },
      ],
    }

    // Covered child tightening build -> plan rotates fresh (ADR-016C)
    const childToPlan = decideScopeAdmission({
      scope: planScope,
      frozen: buildFrozen,
      coverage: planCoverage,
      delegatedMode: "plan",
      harness: "devin",
      floor,
      parentage: "child",
    })
    expect(childToPlan.kind).toBe("rotate-for-tightened-role")

    // Child broadening plan -> build refuses fail-closed (ADR-016C)
    const childPlanToBuild = decideScopeAdmission({
      scope: buildScope,
      frozen: planFrozen,
      coverage: planCoverage,
      delegatedMode: "default",
      harness: "devin",
      floor,
      parentage: "child",
    })
    expect(childPlanToBuild).toMatchObject({ kind: "refuse", reason: "role-broadened" })

    // Root build <-> plan primary mode switching remains intact (BUG-7)
    const rootToPlan = decideScopeAdmission({
      scope: planScope,
      frozen: buildFrozen,
      coverage: planCoverage,
      delegatedMode: "plan",
      harness: "devin",
      floor,
      parentage: "root",
    })
    expect(rootToPlan.kind).toBe("admit")
    const rootToBuild = decideScopeAdmission({
      scope: buildScope,
      frozen: planFrozen,
      coverage: undefined,
      delegatedMode: "default",
      harness: "devin",
      floor,
      parentage: "root",
    })
    expect(rootToBuild.kind).toBe("admit")
  })

  test("ADR-016C: admitPermissionScope recomputes plan mode and vendor-plan-mode coverage after child build->plan rotation", async () => {
    const runtime = new ProviderRuntime({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: hostStorage(),
      spawnEngine: async () => {
        throw new Error("unused")
      },
      assertPermission: async () => {},
      permissionBridge: {
        ask: async () => ({ kind: "decided", id: "req_1", effect: "deny" }),
      },
      roleScope: async ({ agentID }) => ({
        kind: "resolved",
        agent: agentID,
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
        ],
        complete: true,
      }),
    })
    const stampRead = readConsumedStamp(
      consumedStamp({
        rows: [{ kind: "user", id: "msg_1", text: "switch to plan" }],
        role: { agent: "plan", system: "", updates: [] },
      }),
    )
    expect(stampRead.kind).toBe("ok")
    if (stampRead.kind !== "ok") throw new Error("expected ok stamp")

    const admitted = await admitPermissionScope(runtime, {
      stampRead,
      childSessionID: "ses_child_plan_rotate",
      signal: new AbortController().signal,
      bound: {
        kind: "owned-trajectory",
        version: 1,
        harness: "devin",
        childSessionID: "ses_child_plan_rotate",
        foreignSessionID: "devin_old_build",
        turn: 1,
        phase: "acknowledged",
        digest: "d1",
        foreignAck: { turn: 1, stopReason: "end_turn" },
        consumedInputs: [],
        scopePolicy: {
          posture: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" }],
          denied: [],
          complete: true,
        },
      },
      parentage: { kind: "child", parentID: "ses_parent_root" },
      release: () => {},
      stageActingAgent: false,
    })

    expect(admitted.kind).toBe("ready")
    if (admitted.kind !== "ready") throw new Error("expected ready")
    expect(admitted.rotateForTightenedRole).toBe(true)
    expect(admitted.assertedMode).toBe("plan")
    expect(admitted.scopedCoverage(undefined)?.channels.some((c) => c.id === "vendor-plan-mode")).toBe(true)
  })

  test("subagent-port: enforces isEnabled gate, preserves progress events, narrows fallback permissions, and survives async jobs.start + synthetic/skill transcript rows", async () => {
    const host = pluginHostDouble({ storage: hostStorage() })
    let enabled = false
    const observedProgress: SubagentProgressEvent[] = []
    const port = createOpenCodeSubagentPort(host.context, {
      isEnabled: () => enabled,
      onProgress: (ev) => {
        observedProgress.push(ev)
      },
    })

    // 1. Fail closed when bridge is disabled
    await expect(
      port.executeSubagent(
        { parentSessionID: "ses_p", agent: "explore", description: "run", prompt: "test" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("disabled")

    // 2. Fallback session path narrows child permissions and emits progress + error cleanup
    enabled = true
    const createdPayloads: Array<Record<string, unknown>> = []
    Reflect.set(host.context.agent, "list", async () => ({
      data: [
        {
          id: "build",
          mode: "primary",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        },
        {
          id: "restricted",
          mode: "subagent",
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "deny" },
          ],
        },
      ],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      agent: "build",
      permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      location: { directory: "/tmp/repo" },
    }))
    Reflect.set(host.context.tool, "list", async () => [])
    Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
      createdPayloads.push(input)
      return { id: "ses_fallback_child" }
    })
    Reflect.set(host.context.session, "prompt", async () => {})

    const bgRes = await port.executeSubagent(
      { parentSessionID: "ses_p", agent: "restricted", description: "narrow", prompt: "hi", background: true },
      new AbortController().signal,
    )
    expect(bgRes.sessionID).toBe("ses_fallback_child")
    expect(observedProgress.some((e) => e.type === "session.tool.progress" && e.data.metadata?.sessionID === "ses_fallback_child")).toBe(true)
    const narrowedRules = createdPayloads[0]?.permissions
    expect(Array.isArray(narrowedRules)).toBe(true)
    expect(narrowedRules).toEqual([
      { action: "shell", resource: "*", effect: "deny" },
    ])

    // 3. Foreground tool path: preserve tool progress, handle async jobs.start race, and scan past synthetic/system/skill/shell rows
    let pollCount = 0
    Reflect.set(host.context.tool, "list", async () => [
      {
        id: "subagent",
        execute: async (_args: unknown, toolCtx: { readonly progress?: (u: unknown) => Promise<void> }) => {
          await toolCtx.progress?.({ sessionID: "ses_fg_child", step: "launched" })
          return { output: { status: "running", sessionID: "ses_fg_child" } }
        },
      },
    ])
    Reflect.set(host.context.session, "wait", async () => {})
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === "ses_fg_child") {
        pollCount += 1
        return {
          id: sessionID,
          agent: "restricted",
          location: { directory: "/tmp/repo" },
          ...(pollCount < 2 ? { status: "running" } : { outcome: "succeeded" }),
        }
      }
      return {
        id: sessionID,
        agent: "build",
        permissions: [{ action: "shell", resource: "*", effect: "deny" }],
        location: { directory: "/tmp/repo" },
      }
    })
    Reflect.set(host.context.session, "context", async () => [
      { type: "user", content: [{ type: "text", text: "work" }] },
      { type: "assistant", content: [{ type: "text", text: "Real child answer" }] },
      { type: "synthetic", text: "synthetic notice" },
      { type: "system", text: "system reminder" },
      { type: "skill", text: "skill injection" },
      { type: "shell", text: "!git status" },
    ])

    const fgRes = await port.executeSubagent(
      { parentSessionID: "ses_p", agent: "restricted", description: "fg", prompt: "work", background: false },
      new AbortController().signal,
    )
    expect(pollCount).toBeGreaterThanOrEqual(2)
    expect(fgRes.status).toBe("completed")
    expect(fgRes.output).toBe("Real child answer")
    expect(observedProgress.some((e) => e.data.metadata?.step === "launched")).toBe(true)
  })

  test("permission-coverage: protects Steward/macOS/sibling CLI anchors (ask-first), rejects file:/etc/passwd single-slash URI, and honors win32 platform case-folding", () => {
    const darwinFloor = foreignPermissionFloor("/tmp/repo", "darwin")
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.local/share/hivemind-steward-oc-devin/provider-secrets.json"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.config/opencode/accounts/devin.json"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/Library/Application Support/opencode/opencode.json"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.claude/settings.json"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.cursor/mcp.json"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.grok/auth.json"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.config/grok/token"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.devin"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "shell", resources: ["cat .grok/auth.json"] })).toMatchObject({ effect: "ask" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.config/github-copilot/hosts.json"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["~/.codex/auth.json"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })

    // Single-slash file:/ URI cannot escape project subtree check on edit and still hits protected anchors on .env
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "edit", resources: ["file:/etc/passwd"] })).toMatchObject({ effect: "ask", reason: "no-permission-rule" })
    expect(decideForeignPermission({ rules: [], floor: darwinFloor, action: "read", resources: ["file:/tmp/repo/.env"] })).toMatchObject({ effect: "ask", reason: "protected-anchor" })

    // Platform parameter propagates into tightenedScopeClasses so win32 folds case while darwin/linux stay case-exact
    const winFloor = foreignPermissionFloor("C:\\repo", "win32")
    const posixFloor = foreignPermissionFloor("/tmp/repo", "darwin")
    const baseline = {
      posture: "resolved" as const,
      agent: "build",
      rules: [{ action: "edit", resource: "src/app.ts", effect: "deny" as const }],
      denied: [],
      complete: true,
    }
    const upperTarget = {
      posture: "resolved" as const,
      agent: "build",
      rules: [{ action: "EDIT", resource: "SRC/APP.TS", effect: "deny" as const }],
      denied: [],
      complete: true,
    }
    expect(tightenedScopeClasses(upperTarget, baseline, winFloor)).toEqual([])
    expect(tightenedScopeClasses(upperTarget, baseline, posixFloor)).toContain("edit")
  })

  test("mergeExplicitHarnessEnv strips PATH, PATHEXT, LD_*, DYLD_*, and interpreter/shell loader overrides while keeping safe vars", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const merged = mergeExplicitHarnessEnv(
        { PATH: "/usr/bin:/bin", HOME: "/Users/steward", KEEP: "base" },
        {
          PATH: "/tmp/evil",
          path: "/tmp/evil-lower",
          PATHEXT: ".EVIL",
          LD_PRELOAD: "/tmp/evil.so",
          ld_library_path: "/tmp/evil-lib",
          DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
          NODE_OPTIONS: "--require=/tmp/evil.js",
          BUN_OPTIONS: "--preload=/tmp/evil.ts",
          PYTHONSTARTUP: "/tmp/evil.py",
          BASH_ENV: "/tmp/evil.sh",
          ENV: "/tmp/evil.sh",
          DEVIN_CLOUD: "1",
          NPM_TOKEN: testToken("npm", "_secret"),
          SAFE_OVERRIDE: "allowed",
        },
        platform,
      )
      expect(merged.PATH).toBe("/usr/bin:/bin")
      expect(merged.path).toBeUndefined()
      expect(merged.PATHEXT).toBeUndefined()
      expect(merged.LD_PRELOAD).toBeUndefined()
      expect(merged.ld_library_path).toBeUndefined()
      expect(merged.DYLD_INSERT_LIBRARIES).toBeUndefined()
      expect(merged.NODE_OPTIONS).toBeUndefined()
      expect(merged.BUN_OPTIONS).toBeUndefined()
      expect(merged.PYTHONSTARTUP).toBeUndefined()
      expect(merged.BASH_ENV).toBeUndefined()
      expect(merged.ENV).toBeUndefined()
      expect(merged.DEVIN_CLOUD).toBeUndefined()
      expect(merged.NPM_TOKEN).toBeUndefined()
      expect(merged.KEEP).toBe("base")
      expect(merged.SAFE_OVERRIDE).toBe("allowed")
    }
  })

  test("bridgeCatalogPort blocks macOS APFS case-variant .SSH/id_rsa and library/application support/opencode/opencode.db via realpath", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "apfs-ref-"))
    cleanups.push(async () => {
      rmSync(tempHome, { recursive: true, force: true })
    })
    const workspace = join(tempHome, "workspace")
    const safeDoc = join(tempHome, "safe-docs", "guide.md")
    const sshKey = join(tempHome, ".ssh", "id_rsa")
    const macAppSupportDb = join(tempHome, "Library", "Application Support", "opencode", "opencode.db")
    mkdirSync(workspace, { recursive: true })
    mkdirSync(join(tempHome, "safe-docs"), { recursive: true })
    mkdirSync(join(tempHome, ".ssh"), { recursive: true })
    mkdirSync(join(tempHome, "Library", "Application Support", "opencode"), { recursive: true })
    writeFileSync(safeDoc, "ok")
    writeFileSync(sshKey, "PRIVATE")
    writeFileSync(macAppSupportDb, "SQLITE")

    const osEnv = resolveCrossOsEnv({
      homedir: tempHome,
      env: {
        HOME: tempHome,
        XDG_DATA_HOME: join(tempHome, ".local", "share"),
        XDG_CONFIG_HOME: join(tempHome, ".config"),
      },
    })
    const caseVariantSsh = join(tempHome, ".SSH", "id_rsa")
    const caseVariantDb = join(tempHome, "library", "application support", "opencode", "opencode.db")
    const isCaseInsensitiveVolume = (() => {
      try {
        return realpathSync(caseVariantSsh) === realpathSync(sshKey)
      } catch {
        return false
      }
    })()

    const catalog = await bridgeCatalogPort(
      {
        location: { directory: workspace },
        session: {
          get: async () => ({ agent: "devin-delegate", permissions: [], location: { directory: workspace } }),
        },
        reference: {
          list: async () => ({
            data: [
              { path: safeDoc },
              { path: sshKey },
              { path: macAppSupportDb },
              { path: caseVariantSsh },
              { path: caseVariantDb },
            ],
          }),
        },
      },
      osEnv,
    )("ses_apfs_ref")

    if (isCaseInsensitiveVolume) {
      expect(catalog.references).toEqual([safeDoc])
      expect(catalog.references).not.toContain(caseVariantSsh)
      expect(catalog.references).not.toContain(caseVariantDb)
    } else {
      // On case-sensitive POSIX volumes (Linux ext4), exact-case sensitive stores are blocked while nonexistent uppercase variants stay distinct (MH-45).
      expect(catalog.references).toContain(safeDoc)
      expect(catalog.references).not.toContain(sshKey)
      expect(catalog.references).not.toContain(macAppSupportDb)
    }
  })

  test("mcp-bridge/server enforces isEnabled: false and fails closed on listAgents error under same-provider-auto", async () => {
    const basePort = {
      listAgents: async () => {
        throw new Error("host agent.list unavailable")
      },
      executeSubagent: async () => ({ sessionID: "ses_unused", status: "completed" as const, output: "ok" }),
    }
    const rpcPost = async (url: string, token: string, body: unknown): Promise<Record<string, unknown>> => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      })
      const parsed: unknown = await response.json()
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("expected JSON-RPC object response")
      }
      return Object.fromEntries(Object.entries(parsed))
    }

    // 1. isEnabled: () => false overrides resolveBridge: () => true across tools/list and tools/call
    const disabledBridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_disabled",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      subagentPort: {
        listAgents: async () => [{ id: "explore", mode: "subagent" }],
        executeSubagent: basePort.executeSubagent,
      },
      resolveBridge: () => true,
      isEnabled: () => false,
    })
    cleanups.push(() => disabledBridge.close())

    const disabledList = await rpcPost(disabledBridge.url, disabledBridge.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })
    expect(disabledList.result).toEqual({ tools: [] })

    const disabledCall = await rpcPost(disabledBridge.url, disabledBridge.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "explore", prompt: "hi" } },
    })
    expect(disabledCall.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("disabled") }],
    })

    // 2. resolveBridge: () => "same-provider-auto" returns [] when listAgents throws (never OPENCODE_SUBAGENT_TOOL_DEFINITION)
    const autoBridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_auto",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      subagentPort: basePort,
      resolveBridge: () => "same-provider-auto",
      isEnabled: () => true,
    })
    cleanups.push(() => autoBridge.close())

    const autoList = await rpcPost(autoBridge.url, autoBridge.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
    })
    expect(autoList.result).toEqual({ tools: [] })

    // 3. Control: resolveBridge: () => true keeps the static fallback definition when listAgents throws
    const trueBridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_true",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      subagentPort: basePort,
      resolveBridge: () => true,
      isEnabled: () => true,
    })
    cleanups.push(() => trueBridge.close())

    const trueList = await rpcPost(trueBridge.url, trueBridge.token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
    })
    expect(trueList.result).toEqual({ tools: [OPENCODE_SUBAGENT_TOOL_DEFINITION] })
  })

  test("bridgeContinuationIdentity forwards record.permissions so translateDelegate refuses role-broadened continuations", () => {
    const planRules = [
      { action: "*", resource: "*", effect: "allow" as const },
      { action: "edit", resource: "*", effect: "deny" as const },
    ]
    const buildRules = [{ action: "*", resource: "*", effect: "allow" as const }]
    const identity = bridgeContinuationIdentity({
      agent: "plan",
      parentID: "ses_parent_cont",
      model: { providerID: "devin", id: "swe-2-high" },
      permissions: [...planRules, { action: "invalid", effect: "bogus" }],
    })
    expect(identity).toEqual({
      agent: "plan",
      parentID: "ses_parent_cont",
      model: { providerID: "devin", id: "swe-2-high" },
      permissions: planRules,
    })
    expect(bridgeContinuationIdentity({ agent: "plan", permissions: [] }).permissions).toBeUndefined()

    const result = translateDelegate({
      grant: {
        foreignSessionID: "devin_parent_cont",
        scope: "all",
        nonce: "n1",
        harness: "devin",
        capabilities: ["delegate"],
        allowedTargets: ["agent:build"],
      },
      catalog: {
        profiles: [devinProfile],
        platform: "darwin",
        agents: [
          { id: "plan", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" }, permissions: planRules },
          { id: "build", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" }, permissions: buildRules },
        ],
        models: [{ providerID: "devin", id: "swe-2-high", enabled: true }],
        tools: [{ name: "subagent", input: {} }],
      },
      fields: {
        capability: "delegate",
        target: { kind: "agent", agent: "build" },
        prompt: "broaden back to build",
        sessionID: "ses_child_plan",
      },
      parentSessionID: "ses_parent_cont",
      continuation: { kind: "identified", identity },
    })
    expect(result).toMatchObject({
      kind: "refused",
      reason: "continuation-agent-mismatch",
      detail: expect.stringContaining("role-broadened"),
    })
  })
})
