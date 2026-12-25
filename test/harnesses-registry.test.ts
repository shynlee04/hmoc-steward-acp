import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, devinDialect } from "../src/acp"
import { realPathOf, resolveCrossOsEnv, resolveManagedArtifactDir, resolveOsDirs } from "../src/cross-os-platform"
import { createProductionUpdatePort } from "../src/delegation/provider-rpc"
import { prepareProfileEngine } from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import {
  RUNTIME_PROFILES,
  canonicalHarnessOptionId,
  claudeAcpProfile,
  cursorProfile,
  defaultRuntimeVariantFor,
  githubCopilotProfile,
  isProprietaryClosedCli,
  supportsOpenSourceUpdate,
  type HarnessProfile,
} from "../src/harness-profile"
import {
  authKindForHarness,
  harnessUiDescriptor,
  signInMethodTitleFor,
  supportsFromSourceUi,
} from "../src/harness-ui-descriptors"
import { selectPermissionMode } from "../src/core/mode-policy"
import {
  CANONICAL_HARNESS_ADAPTERS,
  canonicalSessionOpenerFor,
  detachedChildWatcherFor,
} from "../src/harnesses/registry"
import { claudeAcpAdapter } from "../src/harnesses/claude-acp"
import { cursorAdapter } from "../src/harnesses/cursor"
import { githubCopilotAdapter, copilotSessionEventAdapter } from "../src/harnesses/github-copilot"
import { resolveLaunch } from "../src/launch-resolution"
import { type NativeForeignChildrenPort } from "../src/opencode/native-subagent-children"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  readSessionBindingDocument,
  runSyncedCompaction,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { PLUGIN_ID } from "../src/process-ownership"
import {
  parseSetupOptions,
  resolveOptionsRuntimeVariant,
} from "../src/project-options"
import { claudeAcpDialect, copilotDialect, cursorDialect } from "../src/wire-dialect"
import { FAKE_BIN, fakeEngineSpawn } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage } from "./support/plugin-host"

const tempDirs: string[] = []
const activeDrivers: NativeDelegationDriver[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const makeFakeEngine = (): HarnessEngine => ({
  alive: true,
  newSession: async () => ({ sessionId: "s_1" }),
  loadSession: async () => ({}),
  prompt: async () => ({ text: "ok", thoughts: "", stopReason: "end_turn" }),
  cancel: async () => {},
  setMode: async () => ({}),
  setConfigOption: async () => ({}),
  close: async () => {},
})

afterEach(async () => {
  for (const driver of activeDrivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("R5 ACP registry adapters, profiles, dialects, and security invariants", () => {
  test("RUNTIME_PROFILES and CANONICAL_HARNESS_ADAPTERS expose all 5 active harnesses and exclude freebuff", () => {
    expect(RUNTIME_PROFILES.map((p) => p.id).sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot",
    ])
    expect(CANONICAL_HARNESS_ADAPTERS.map((a) => a.id).sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot",
    ])
    for (const profile of RUNTIME_PROFILES) {
      expect(canonicalSessionOpenerFor(profile.id, () => {
        throw new Error("unused")
      })).toBeFunction()
    }
    expect(RUNTIME_PROFILES.some((p) => p.id.includes("freebuff"))).toBe(false)
    expect(CANONICAL_HARNESS_ADAPTERS.some((a) => a.id.includes("freebuff"))).toBe(false)
    expect(canonicalSessionOpenerFor("freebuff", () => {
      throw new Error("unused")
    })).toBeUndefined()
  })

  test("registry and UI descriptor lookup helpers reject inherited Object.prototype keys", () => {
    const unusedPrepare = () => {
      throw new Error("unused")
    }
    const watcherContext = {
      accountDirFor: () => undefined,
      extraArgsFor: () => undefined,
    }
    for (const key of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
      expect(canonicalSessionOpenerFor(key, unusedPrepare)).toBeUndefined()
      expect(detachedChildWatcherFor(key, watcherContext)).toBeUndefined()
      const descriptor = harnessUiDescriptor(key)
      expect(typeof descriptor).toBe("object")
      expect(descriptor.harnessId).toBe(key)
      expect(descriptor.glyph).toBe("▸")
      expect(descriptor.defaultAuthKind).toBe("external")
      expect(descriptor.defaultAuthMethod).toBe("external")
      expect(descriptor.showFromSourceOption).toBe(false)
      expect(descriptor.signInMethodTitle).toBe("Vendor CLI session")
      expect(supportsFromSourceUi(key)).toBe(false)
      expect(authKindForHarness(key, true)).toBe("oauth-browser")
      expect(authKindForHarness(key, false)).toBe("external")
      expect(signInMethodTitleFor({ harnessId: key, authKind: "oauth-browser" })).toBe("Vendor CLI OAuth")
      expect(signInMethodTitleFor({ harnessId: key, authKind: "api-key" })).toBe("Harness API key")
      expect(signInMethodTitleFor({ harnessId: key, authKind: "external" })).toBe("Vendor CLI session")
      expect(signInMethodTitleFor({ harnessId: key, authKind: "oauth-personal" })).toBe("Vendor CLI session")
    }
  })

  test('canonicalSessionOpenerFor("cursor", ...) uses cursorAdapter.displayName (Cursor / Grok Build)', async () => {
    const cursorOpener = canonicalSessionOpenerFor("cursor", () => {
      throw new Error("unused")
    })
    expect(cursorOpener).toBeFunction()
    if (cursorOpener === undefined) throw new Error("missing cursor session opener")
    const cwd = makeTempDir("cursor-label-")
    const input = { cwd, events: {} }
    const session = await cursorOpener(
      input,
      {
        acpBinaryProvenance: { path: FAKE_BIN, version: null },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        foreignCoverage: { channels: [], notes: [] },
        spawn: () => fakeEngineSpawn({ dialect: "cursor" })(input),
      },
    )
    try {
      await expect(session.client.settleTurn("sess_cursor_label")).rejects.toThrow(
        "Cursor / Grok Build session sess_cursor_label has no dispatched prompt to settle",
      )
    } finally {
      await session.close()
    }
  })

  test("claude-acp: pinned manifest, harnesses.claude & CLAUDE_CODE_ACP migration, Agent/Task correlation, cwd list scope, and compaction_update", async () => {
    const profile = RUNTIME_PROFILES.find((p) => p.id === "claude-acp")!
    expect(profile).toBe(claudeAcpProfile)
    expect(claudeAcpAdapter.id).toBe("claude-acp")
    expect(profile.launch.acpVersion).toBe("0.118.1")
    expect(profile.launch.argv("npx")).toEqual(["npx", "-y", "@agentclientprotocol/claude-agent-acp@0.118.1"])
    expect(profile.launch.argv("bunx")).toEqual(["bunx", "@agentclientprotocol/claude-agent-acp@0.118.1"])
    expect(profile.copy.install).toContain("@agentclientprotocol/claude-agent-acp@0.118.1")

    // Legacy harnesses.claude option migrates to harnesses["claude-acp"] with deprecation warning,
    // and canonical harnesses["claude-acp"] wins regardless of object key order.
    const parsed = parseSetupOptions({
      harnesses: {
        claude: { bin: "/custom/claude-acp", bridge: "same-provider" },
      },
    })
    expect(parsed.harnesses?.["claude-acp"]).toEqual({
      bin: "/custom/claude-acp",
      bridge: "same-provider",
    })
    expect(parsed.warnings.some((w) => w.includes("harnesses.claude is deprecated"))).toBe(true)

    const claudeFirst = parseSetupOptions({
      harnesses: {
        claude: { bin: "/same/claude", bridge: false },
        "claude-acp": { bin: "/same/claude", bridge: "same-provider" },
      },
    })
    expect(claudeFirst.harnesses?.["claude-acp"]).toEqual({
      bin: "/same/claude",
      bridge: "same-provider",
    })
    const canonicalFirst = parseSetupOptions({
      harnesses: {
        "claude-acp": { bin: "/same/claude", bridge: "same-provider" },
        claude: { bin: "/same/claude", bridge: false },
      },
    })
    expect(canonicalFirst.harnesses?.["claude-acp"]).toEqual({
      bin: "/same/claude",
      bridge: "same-provider",
    })

    expect(() =>
      parseSetupOptions({
        harnesses: {
          claude: { bin: "/a/claude" },
          "claude-acp": { bin: "/b/claude" },
        },
      }),
    ).toThrow(/conflicts with harnesses\["claude-acp"\]\.bin/)

    // Legacy CLAUDE_CODE_ACP env alias resolves when CLAUDE_ACP_BIN is unset.
    const dir = makeTempDir("claude-alias-")
    const claudeBin = join(dir, "claude-agent-acp")
    writeFileSync(claudeBin, "#!/bin/sh\nexit 0\n")
    chmodSync(claudeBin, 0o755)
    expect(profile.launch.envOverrideAliases).toContain("CLAUDE_CODE_ACP")
    const launchRes = resolveLaunch(profile.launch, {}, dir, {
      PATH: "",
      CLAUDE_CODE_ACP: claudeBin,
    })
    expect(launchRes.outcome.kind).toBe("resolved")
    if (launchRes.outcome.kind === "resolved") {
      expect(launchRes.outcome.acpBinarySource).toBe("env")
      expect(launchRes.outcome.executable).toBe(realPathOf(claudeBin))
    }

    // Agent / Task subagent operand & provisional correlation + compaction_update handling.
    expect(claudeAcpDialect.toolRole?.("Agent")).toBe("subagent")
    expect(claudeAcpDialect.toolRole?.("Task")).toBe("subagent")
    expect(claudeAcpDialect.subagentCardOperands?.("Agent")).toBe("full")
    expect(claudeAcpDialect.subagentCardOperands?.("Task")).toBe("full")
    const agentFacts = claudeAcpDialect.parseToolCall?.({
      name: "Agent",
      rawInput: {
        subagent_type: "researcher",
        description: "Inspect protocol bindings",
        prompt: "Read src/protocol",
        run_in_background: true,
      },
    })
    expect(agentFacts?.ok).toBe(true)
    if (agentFacts?.ok) {
      expect(agentFacts.facts.options?.subagentType).toBe("researcher")
      expect(agentFacts.facts.options?.background).toBe(true)
    }

    const subagentStartMeta = claudeAcpDialect.updateMeta?.({
      sessionUpdate: "subagent_update",
      status: "running",
      subagentId: "sub_claude_1",
      title: "Researcher",
      prompt: "Trace callers",
      subagentType: "researcher",
    })
    expect(subagentStartMeta?.subagentStarted).toMatchObject({
      agentId: "sub_claude_1",
      title: "Researcher",
      task: "Trace callers",
      profile: "researcher",
    })
    const compactionMeta = claudeAcpDialect.updateMeta?.({
      sessionUpdate: "compaction_update",
      _meta: { cwd: dir },
    })
    expect(compactionMeta?.cwd).toBe(dir)
  })

  test("cursor: CS-SEC-03 download refusal, verified local stamp, delegatedMode agent, askingMode agent, dynamic thinkingFacet, and cwd list scope", async () => {
    const profile = RUNTIME_PROFILES.find((p) => p.id === "cursor")!
    expect(profile).toBe(cursorProfile)
    expect(cursorAdapter.id).toBe("cursor")
    expect(cursorAdapter.displayName).toBe("Cursor / Grok Build")
    expect(profile.launch.acpVersion).toBe("2026.12.10")

    // Unpinned update artifacts refuse fail-closed with CS-SEC-03.
    const updateRoot = makeTempDir("cursor-sec-")
    const updateOsEnv = resolveCrossOsEnv({ env: { XDG_DATA_HOME: updateRoot, HOME: updateRoot } })
    const installDir = resolveManagedArtifactDir(resolveOsDirs(updateOsEnv).data, PLUGIN_ID, "cursor", "managed-update", updateOsEnv.platform)
    mkdirSync(installDir, { recursive: true })
    writeFileSync(join(installDir, "cursor-agent"), "#!/bin/sh\necho 2026.12.04\n")
    chmodSync(join(installDir, "cursor-agent"), 0o755)
    writeFileSync(
      join(installDir, "manifest.json"),
      JSON.stringify({ version: "2026.12.04", entryRelPath: "cursor-agent", sha256: "0".repeat(64) }),
    )
    const settingsStore = createProviderSettingsStore({ storage: hostStorage(), osEnv: updateOsEnv })
    const updatePort = createProductionUpdatePort({ acpBinary: {}, profiles: [profile], settingsStore, osEnv: updateOsEnv })
    await expect(
      updatePort.applyUpdate!({ harnessId: "cursor", fromSource: false, installDir }),
    ).rejects.toThrow(/CS-SEC-03/)

    expect(profile.dialect).toBe(cursorDialect)
    expect(profile.delegatedMode).toBe("agent")
    expect(profile.askingMode).toBeUndefined()
    expect(profile.thinkingFacet).toBeUndefined()
    const postureFor = (edit: "allow" | "ask" | "deny") =>
      selectPermissionMode({
        harness: profile.id,
        metadata: profile.permissionMetadata,
        delegatedMode: profile.delegatedMode,
        delegatedModes: profile.delegatedModes,
        planMode: profile.planMode,
        planModes: profile.planModes,
        intent: { posture: "resolved", agent: "build" },
        admittedRestrictions: edit === "allow" ? new Map() : new Map([["edit", { hasDeny: edit === "deny", hasAsk: edit === "ask" }]]),
        explicitRestrictions: edit === "allow" ? new Map() : new Map([["edit", { hasDeny: edit === "deny", hasAsk: edit === "ask" }]]),
        editRule: edit,
        permissionMediationAvailable: true,
        planCapacityAvailable: true,
      })
    expect(postureFor("allow")).toMatchObject({ kind: "delegated", mode: "agent", regime: "delegated" })
    expect(postureFor("deny")).toMatchObject({ kind: "delegated", mode: "agent", regime: "delegated" })
    expect(postureFor("ask")).toMatchObject({ kind: "asking", mode: "agent", regime: "asking" })

    // Verified local binary resolves with sha256 artifact identity stamp.
    const dir = makeTempDir("cursor-bin-")
    const cursorBin = join(dir, "cursor-agent")
    writeFileSync(cursorBin, "#!/bin/sh\necho cursor\n")
    chmodSync(cursorBin, 0o755)
    const launchRes = resolveLaunch(profile.launch, {}, dir, {
      PATH: "",
      CURSOR_AGENT_BIN: cursorBin,
    })
    expect(launchRes.outcome.kind).toBe("resolved")
    if (launchRes.outcome.kind === "resolved") {
      expect(launchRes.outcome.acpBinarySource).toBe("env")
      expect(launchRes.outcome.identity?.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(profile.launch.argv(launchRes.outcome.executable)).toEqual([realPathOf(cursorBin), "acp"])
    }
  })

  test("github-copilot: cli vs language-server variants, pinned npm versions, symlinked npx/bunx, sessionEvent decoding, and lost-session classification", () => {
    const profile = RUNTIME_PROFILES.find((p) => p.id === "github-copilot")!
    expect(profile).toBe(githubCopilotProfile)
    expect(githubCopilotAdapter.id).toBe("github-copilot")
    expect(profile.launch.acpVersion).toBe("1.0.129")
    expect(profile.copy.install).toContain("@github/copilot@1.0.129")
    expect(profile.launch.argv("npx")).toEqual(["npx", "-y", "@github/copilot@1.0.129", "--acp"])
    expect(profile.launch.variantCommand?.("cli")).toBe("copilot")
    expect(profile.launch.variantCommand?.("language-server")).toBe("copilot-language-server")
    expect(profile.launch.variantArgv?.("npx", "cli")).toEqual([
      "npx",
      "-y",
      "@github/copilot@1.0.129",
      "--acp",
    ])
    expect(profile.launch.variantArgv?.("npx", "language-server")).toEqual([
      "npx",
      "-y",
      "@github/copilot-language-server@1.582.0",
      "--acp",
    ])
    expect(profile.launch.homeFallback?.map((entry) => entry.relPath)).toEqual([
      ".local/bin/copilot",
      ".local/bin/copilot-language-server",
    ])
    // Symlinked npx/bunx canonicalization matrix is covered in test/launch-resolution.test.ts.

    const parsedVariant = parseSetupOptions({
      harnesses: { "github-copilot": { runtimeVariant: "language-server" } },
    })
    expect(resolveOptionsRuntimeVariant(parsedVariant, "github-copilot")).toBe("language-server")

    // github.com/copilot/sessionEvent notification decoding via the session-event adapter.
    expect(
      copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
        type: "subagent.started",
        sessionId: "copilot-ses-1",
        data: {
          agentId: "ag_cp_1",
          agentDisplayName: "Copilot Researcher",
          parentAgentId: "tc_root_1",
          toolCallId: "tc_cp_1",
          toolName: "task",
        },
      }),
    ).toEqual([
      {
        kind: "child-start",
        sessionId: "copilot-ses-1",
        agentId: "ag_cp_1",
        background: false,
        toolCallId: "tc_cp_1",
        title: "Copilot Researcher",
      },
    ])
    expect(copilotDialect.notification).toBeUndefined()

    const compactionMeta = copilotDialect.updateMeta?.({
      sessionUpdate: "compaction_update",
      _meta: {
        "github.com/copilot": {
          eventType: "session.compaction_complete",
          inputTokens: 320,
          outputTokens: 64,
        },
      },
    })
    expect(compactionMeta?.compactionCompleted).toBe(true)
    expect(compactionMeta?.inputTokens).toBe(320)
    expect(compactionMeta?.outputTokens).toBe(64)

    // Lost-session error classification; session-lock contention stays transient retryable.
    for (const msg of [
      "Session not found: abc",
      "Unknown session id",
      "Session does not exist",
    ]) {
      const err = new AcpError(-32002, msg, undefined, "session/load", copilotDialect)
      expect(err.loadFailure).toBe("not-found")
      expect(err.retryable).toBe(false)
    }
    const locked = new AcpError(-32002, "session lock unavailable", undefined, "session/load", copilotDialect)
    expect(locked.loadFailure).toBeUndefined()
    expect(locked.retryable).toBe(true)
    expect(locked.failureClass).toBe("retryable")
    expect(devinDialect.id).toBe("devin")
  })

  test("supply-chain domain helpers and pinned v0.118.1 archives live in harness-profile", () => {
    expect(canonicalHarnessOptionId("claude")).toBe("claude-acp")
    expect(canonicalHarnessOptionId("devin")).toBe("devin")
    expect(isProprietaryClosedCli("devin")).toBe(true)
    expect(isProprietaryClosedCli("antigravity")).toBe(true)
    expect(isProprietaryClosedCli("cursor")).toBe(true)
    expect(isProprietaryClosedCli("agy")).toBe(true)
    expect(isProprietaryClosedCli("claude-acp")).toBe(false)
    expect(isProprietaryClosedCli("github-copilot")).toBe(true)
    expect(supportsOpenSourceUpdate("claude-acp")).toBe(true)
    expect(supportsOpenSourceUpdate("github-copilot")).toBe(false)
    expect(supportsOpenSourceUpdate("steward")).toBe(true)
    expect(supportsOpenSourceUpdate("devin")).toBe(false)
    expect(supportsOpenSourceUpdate("cursor")).toBe(false)
    expect(defaultRuntimeVariantFor("github-copilot")).toBe("cli")
    expect(defaultRuntimeVariantFor("devin")).toBeUndefined()

    expect(claudeAcpProfile.configAliases).toEqual(["claude"])
    expect(claudeAcpProfile.supplyChain?.autoDownloadAllowed).toBe(true)
    const archives = claudeAcpProfile.supplyChain?.pinnedArchives
    expect(Object.keys(archives ?? {}).sort()).toEqual([
      "darwin-aarch64",
      "darwin-x86_64",
      "linux-aarch64",
      "linux-aarch64-musl",
      "linux-x86_64",
      "linux-x86_64-musl",
    ])
    for (const target of Object.values(archives ?? {})) {
      expect(target.archive).toContain("/v0.118.1/")
      expect(target.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(cursorProfile.supplyChain?.autoDownloadAllowed).toBe(false)
    expect(cursorProfile.supplyChain?.unverifiedDownloadRefusal).toContain("CS-SEC-03")
    expect(cursorDialect.deferNamelessEditObservation).toBe(true)
  })

  for (const harnessId of ["claude-acp", "cursor", "github-copilot"] as const) {
    test(`${harnessId}: canonicalSessionOpenerFor + createNativeDelegationDriver drives prompt, dialect tool roles, usage, subagent lifecycle, and /compact sync`, async () => {
      const profile: HarnessProfile | undefined = RUNTIME_PROFILES.find((p) => p.id === harnessId)
      expect(profile).toBeDefined()
      if (profile === undefined) throw new Error(`missing profile for ${harnessId}`)

      const dir = makeTempDir(`reg-driver-${harnessId}-`)
      const wireLog = join(dir, "wire.ndjson")
      const wrapperBin = join(dir, `fake-${harnessId}`)
      const configPath = join(dir, "config.json")
      const configOptions = [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: profile.delegatedMode,
          options: [
            { value: profile.delegatedMode, name: profile.delegatedMode },
            { value: profile.planMode ?? "plan", name: "Plan" },
          ],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: `${harnessId}-default`,
          options: [{ value: `${harnessId}-default`, name: `${harnessId} Default` }],
        },
      ]
      writeFileSync(configPath, JSON.stringify(configOptions))
      writeFileSync(
        wrapperBin,
        [
          `#!${process.execPath}`,
          `Object.assign(process.env, ${JSON.stringify({
            FAKE_ACP_SCENARIO: "rich",
            FAKE_ACP_DIALECT: harnessId,
            FAKE_ACP_CONFIG: configPath,
            FAKE_ACP_LOG: wireLog,
            FAKE_ACP_NATIVE_COMPACT: "1",
            FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
          })})`,
          `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
          "",
        ].join("\n"),
        { mode: 0o755 },
      )

      const storageMap = new Map<string, unknown>()
      const store: NativeDelegationStore = {
        get: async (key) => storageMap.get(key),
        set: async (key, value) => {
          storageMap.set(key, value)
        },
        remove: async (key) => {
          storageMap.delete(key)
        },
      }
      const createdChildren: Array<{ readonly id: string; readonly parentID: string }> = []
      const childStreams: Array<{ readonly sessionID: string; readonly parts: LanguageModelV3StreamPart[] }> = []
      const pumpPromises: Promise<void>[] = []
      let driverRef: NativeDelegationDriver | undefined

      const foreignChildren: NativeForeignChildrenPort = {
        create: async (input) => {
          createdChildren.push({ id: input.id, parentID: input.parentID })
          return { id: input.id, parentID: input.parentID, ...(input.metadata === undefined ? {} : { metadata: { ...input.metadata } }) }
        },
        prompt: async (input) => {
          const replay = driverRef === undefined ? undefined : runtimeForDriver(driverRef)?.foreignReplayChannels
          const channel = replay?.get(input.sessionID)
          if (replay === undefined || channel === undefined || channel.hasAttached()) return
          replay.markAttached(input.sessionID)
          const parts: LanguageModelV3StreamPart[] = []
          childStreams.push({ sessionID: input.sessionID, parts })
          const stream = channel.attach(new AbortController().signal, {
            onDrained: () => replay.markDrained(input.sessionID),
          })
          pumpPromises.push(
            (async () => {
              const reader = stream.getReader()
              for (;;) {
                const next = await reader.read()
                if (next.done) break
                parts.push(next.value)
              }
            })(),
          )
        },
      }

      const prep = prepareProfileEngine(profile, () => ({ optionBin: wrapperBin }), { ...process.env })
      const openSession = canonicalSessionOpenerFor(harnessId, prep)
      expect(openSession).toBeFunction()

      const driver = createNativeDelegationDriver({
        profile,
        cwd: dir,
        storage: store,
        prepareEngine: prep,
        openSession,
        spawnEngine: () => {
          throw new Error("expected canonicalSessionOpenerFor path")
        },
        sessionParentage: rootParentage,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        foreignChildren,
      })
      driverRef = driver
      activeDrivers.push(driver)

      const sessionID = `ses_reg_driver_${harnessId}`
      const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "inspect rich flow" }] }]
      const call: LanguageModelV3CallOptions = {
        prompt,
        headers: {
          "x-opencode-session-id": sessionID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: simulatedNativeIds(profile.provider).providerOptions(prompt, {
          role: { agent: "build", system: "", updates: [] },
        }),
      }

      const streamed = await driver.doStream(call)
      const parts: LanguageModelV3StreamPart[] = []
      const reader = streamed.stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
      await Promise.all(pumpPromises)

      expect(parts.some((p) => p.type === "error")).toBe(false)
      const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
      expect(text).toContain("Done.")
      expect(text).not.toContain("subagent note")

      const finish = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "finish" }> => p.type === "finish")
      expect(finish).toBeDefined()
      if (harnessId === "cursor") {
        expect(finish?.usage.inputTokens.total).toBe(31700)
        expect(finish?.usage.inputTokens.noCache).toBe(31700)
      } else {
        expect(finish?.usage.inputTokens.total).toBe(31638)
        expect(finish?.usage.outputTokens.total).toBe(40)
      }

      const toolCalls = parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call")
      const toolNames = new Set(toolCalls.map((p) => p.toolName))
      expect(toolNames.has("read")).toBe(true)
      expect(toolNames.has("shell")).toBe(true)
      expect(toolNames.has(harnessId === "cursor" ? "write" : "edit")).toBe(true)

      expect(createdChildren).toHaveLength(1)
      const childSessionID = createdChildren[0]!.id
      expect(childSessionID.startsWith("ses_fsub")).toBe(true)
      const bindingDoc = readSessionBindingDocument(storageMap.get(`bindings/${childSessionID}`))
      expect(bindingDoc.kind).toBe("ok")
      if (bindingDoc.kind === "ok" && bindingDoc.binding.kind === "foreign-observed-child") {
        expect(bindingDoc.binding.foreignSubagent.status).toBe("idle")
        expect(bindingDoc.binding.foreignSubagent.agentId).toBe("sub-1")
      } else {
        throw new Error(`expected foreign-observed-child binding for ${childSessionID}`)
      }
      const childParts = childStreams.find((entry) => entry.sessionID === childSessionID)?.parts ?? []
      const childText = childParts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
      expect(childText).toContain("subagent note")

      // Synced /compact over real stdio ACP (session/compact).
      const compacted = await runSyncedCompaction(driver, {
        sessionID,
        pendingInputs: [],
      })
      expect(compacted.kind).toBe("synced")
      if (compacted.kind === "synced") {
        expect(compacted.result.summary).toContain("Native ACP compaction summary")
        expect(compacted.result.metadata?.fold).toBe("foreign-synced")
      }
    })
  }
})
