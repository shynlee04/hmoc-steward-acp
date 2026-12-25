import { afterEach, describe, expect, test } from "bun:test"
import { testToken } from "./support/test-tokens"
import { writeFileSync } from "node:fs"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { handleInboundAcpRequest } from "../src/acp-requests"
import type { AcpEvents, PermissionRequestParams } from "../src/acp"
import { resolveCrossOsEnv, type CrossOsEnv } from "../src/cross-os-platform"
import {
  DEFAULT_GRANULAR_DENY_POLICY,
  isEligibleForGranularDenyPersistence,
} from "../src/core/granular-deny-store"
import { classifyAmbientMcp } from "../src/core/permission-mcp"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  decideForeignPermission,
  decideProtectedAnchor,
  decideScopeAdmission,
  foreignEffectVerdict,
  foreignPermissionFloor,
  INTERACTIVE_ASK_CLASSES,
  normalizeForeignPermissionCall,
  withAskingModeCoverage,
  type NativePermissionRule,
} from "../src/core/permission-policy"
import { cursorDialect, copilotDialect } from "../src/wire-dialect"
import {
  createForeignPermissionMediator,
  FOREIGN_ASK_TOKEN_META,
  type ForeignPermissionEvaluation,
} from "../src/opencode/foreign-permission"
import { createGranularDenyKvStore } from "../src/opencode/granular-deny-kv"
import { createHostPermissionBridge } from "../src/opencode/host-permission"
import { createNativeFsMediator, type NativeFsAssertInput, type NativeLiveTurn } from "../src/opencode/native-fs"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeAskResult,
  type NativeDelegationDriver,
  type NativeDelegationEvents,
  type NativeDelegationStore,
  type NativePermissionBridge,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { cursorProfile, devinProfile, githubCopilotProfile, type HarnessProfile } from "../src/harness-profile"
import { registerStewardProviderRpc } from "../src/delegation/provider-rpc"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import type { SpawnEngine } from "../src/engine-port"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { pluginHostDouble } from "./support/plugin-host"

const POSIX_ENV: CrossOsEnv = {
  ...resolveCrossOsEnv(),
  platform: "darwin",
  arch: "arm64",
  homedir: "/Users/operator",
}

const TEST_CWD = "/workspace/project"
const TEST_FLOOR = foreignPermissionFloor(TEST_CWD, "darwin")

const BLANKET_ALLOW: readonly NativePermissionRule[] = [
  { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
]

const REJECT_MENU: NonNullable<PermissionRequestParams["options"]> = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
]

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const tempWorkspace = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const primaryCall = (
  profile: HarnessProfile,
  sessionID: string,
  text: string,
  agent = "build",
): LanguageModelV3CallOptions => {
  const prompt = [userMsg(text)]
  return {
    prompt,
    headers: {
      "x-opencode-session-id": sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
    },
    providerOptions: simulatedNativeIds(profile.provider).providerOptions(prompt, {
      role: { agent, system: "", updates: [] },
    }),
  }
}

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return
    await Bun.sleep(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe("ACP-V2-27 P-1: Ask-first protected anchors across file, apply_patch, shell, and MCP", () => {
  test("decideProtectedAnchor returns ask (not deny) under blanket allow, keeps explicit deny, and honors narrow allow", () => {
    expect(
      decideProtectedAnchor({
        rules: BLANKET_ALLOW,
        floor: TEST_FLOOR,
        action: "read",
        resources: [".env"],
      }),
    ).toEqual({ effect: "ask", reason: "protected-anchor" })

    expect(
      decideProtectedAnchor({
        rules: BLANKET_ALLOW,
        floor: TEST_FLOOR,
        action: "read",
        resources: ["/Users/operator/.config/opencode/opencode.json"],
      }),
    ).toEqual({ effect: "ask", reason: "protected-anchor" })

    expect(
      decideForeignPermission({
        rules: BLANKET_ALLOW,
        floor: TEST_FLOOR,
        action: "read",
        resources: [".env"],
      }),
    ).toEqual({ effect: "ask", reason: "protected-anchor" })

    const explicitDeny: readonly NativePermissionRule[] = [
      ...BLANKET_ALLOW,
      { action: "read", resource: "*.env", effect: "deny", provenance: "role-or-operator" },
    ]
    expect(
      decideProtectedAnchor({
        rules: explicitDeny,
        floor: TEST_FLOOR,
        action: "read",
        resources: [".env"],
      }),
    ).toEqual({ effect: "deny", reason: "host-deny" })

    const narrowAllow: readonly NativePermissionRule[] = [
      ...BLANKET_ALLOW,
      { action: "read", resource: "**/.env", effect: "allow", provenance: "role-or-operator" },
    ]
    expect(
      decideProtectedAnchor({
        rules: narrowAllow,
        floor: TEST_FLOOR,
        action: "read",
        resources: [".env"],
      }),
    ).toBeUndefined()
  })

  test("decideProtectedAnchor extracts path-like tokens from shell commands", () => {
    expect(
      decideProtectedAnchor({
        rules: BLANKET_ALLOW,
        floor: TEST_FLOOR,
        action: "shell",
        resources: ["cat ~/.ssh/id_rsa"],
      }),
    ).toEqual({ effect: "ask", reason: "protected-anchor" })

    expect(
      decideProtectedAnchor({
        rules: BLANKET_ALLOW,
        floor: TEST_FLOOR,
        action: "shell",
        resources: ["cat .env"],
      }),
    ).toEqual({ effect: "ask", reason: "protected-anchor" })

    expect(
      decideProtectedAnchor({
        rules: BLANKET_ALLOW,
        floor: TEST_FLOOR,
        action: "shell",
        resources: ["git status"],
      }),
    ).toBeUndefined()
  })

  test("apply_patch targeting a protected anchor converts to forceAsk + save: undefined instead of silent refusal", () => {
    const res = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: { patchText: "*** Begin Patch\n*** Update File: .env\n*** End Patch" },
      permissionPrefix: "devin-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
      floor: TEST_FLOOR,
      rules: BLANKET_ALLOW,
    })
    expect(res).toMatchObject({
      kind: "normalized",
      action: "edit",
      op: "write",
      resources: [".env"],
      forceAsk: true,
      save: undefined,
    })
  })

  test("ForeignPermissionMediator downgrades blanket allow -> ask on protected anchors (not deny)", () => {
    const cwd = tempWorkspace("acp-v2-27-med-")
    const mediator = createForeignPermissionMediator({ cwd, platform: "darwin" })
    const token = mediator.stage({
      sessionID: "ses_1",
      action: "read",
      resources: [join(cwd, ".env")],
      op: "read",
      rules: BLANKET_ALLOW,
    })
    const evaluation: ForeignPermissionEvaluation = {
      sessionID: "ses_1",
      action: "read",
      resources: [join(cwd, ".env")],
      metadata: { [FOREIGN_ASK_TOKEN_META]: token },
      effect: "allow",
    }
    mediator.evaluate(evaluation)
    expect(evaluation.effect).toBe("ask")
    mediator.unstage(token)
  })
})

describe("ACP-V2-27 P-2 & P-3: reject_once wire outcome, CorrectedError, turnOutcomeNotes, and isolated client-FS declines", () => {
  test("createHostPermissionBridge distinguishes Permission.CorrectedError (with feedback) from BlockedError and DeclinedError", async () => {
    const bridge = createHostPermissionBridge({
      assert: async () => {
        throw Object.assign(new Error("Use rg instead"), {
          _tag: "Permission.CorrectedError",
          feedback: "Use rg instead",
        })
      },
    })
    const result = await bridge.ask({
      id: "gate_corrected",
      sessionID: "ses_corr",
      action: "shell",
      resources: ["grep foo"],
    })
    expect(result).toMatchObject({
      kind: "decided",
      id: "gate_corrected",
      effect: "deny",
      source: "user",
      feedback: "Use rg instead",
    })
  })

  test("client-FS assigns unique per-ask source.messageID and does NOT cancel the turn on DeclinedError or CorrectedError", async () => {
    const cwd = tempWorkspace("acp-v2-27-fs-")
    const seenSources: Array<{ readonly messageID: string; readonly id: string }> = []
    let cancelCalled = 0
    const liveTurn: NativeLiveTurn = {
      nativeSessionID: "ses_fs_iso",
      agent: "build",
      cwd,
      turnId: "turn_1",
      source: { type: "tool", messageID: "shared_turn_msg", id: "turn_1" },
      cancelTurn: () => {
        cancelCalled += 1
      },
    }
    const assertCalls: NativeFsAssertInput[] = []
    const mediator = createNativeFsMediator({
      resolveLiveTurn: () => liveTurn,
      assertPermission: async (input) => {
        assertCalls.push(input)
        if (input.source !== undefined) {
          seenSources.push({ messageID: input.source.messageID, id: input.source.id })
        }
        if (input.resources[0]?.endsWith("a.txt")) {
          throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
        }
        if (input.resources[0]?.endsWith("b.txt")) {
          throw Object.assign(new Error("Try c.txt"), { _tag: "Permission.CorrectedError", feedback: "Try c.txt" })
        }
      },
      io: {
        readFile: async () => "ok",
        writeFile: async () => {},
        realpath: async (p) => p,
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async (p) => p,
      },
      platform: "darwin",
    })

    await expect(mediator.onReadTextFile({ sessionId: "f1", path: join(cwd, "a.txt") })).rejects.toThrow()
    await expect(mediator.onReadTextFile({ sessionId: "f1", path: join(cwd, "b.txt") })).rejects.toThrow("Try c.txt")

    expect(cancelCalled).toBe(0)
    expect(seenSources.length).toBeGreaterThanOrEqual(2)
    expect(seenSources[0]!.messageID).toStartWith("hmoc_fs:")
    expect(seenSources[1]!.messageID).toStartWith("hmoc_fs:")
    expect(seenSources[0]!.messageID).not.toBe(seenSources[1]!.messageID)
  })

  test("driver replies ACP v1 reject_once on single-call user decline, flushes turnOutcomeNotes on errored turn, and preserves wire error -32603 on outages", async () => {
    const cwd = tempWorkspace("acp-v2-27-reject-once-")
    const store = memoryStore()
    let capturedEvents: AcpEvents | undefined
    let promptStarted = false
    let rejectPrompt: ((err: Error) => void) | undefined
    const spawnEngine: SpawnEngine = async (input) => {
      capturedEvents = input.events
      return {
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-1",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
        prompt: () => {
          promptStarted = true
          return new Promise((_, reject) => { rejectPrompt = reject })
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }
    }

    const askCalls: Array<{ readonly action: string; readonly save?: readonly string[] }> = []
    let mode: "decline" | "corrected" | "outage" = "decline"
    const bridge: NativePermissionBridge = {
      ask: async (input): Promise<NativeAskResult> => {
        askCalls.push({ action: input.action, ...(input.save === undefined ? {} : { save: input.save }) })
        if (mode === "outage") throw new Error("host unreachable")
        if (mode === "corrected") {
          return { kind: "decided", id: input.id, effect: "deny", source: "user", feedback: "Run bun test instead" }
        }
        return { kind: "decided", id: input.id, effect: "deny", source: "user" }
      },
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      spawnEngine,
      permissionBridge: bridge,
      sessionParentage: rootParentage,
      roleScope: async (): Promise<NativeRoleScope> => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
    })
    drivers.push(driver)

    const { stream } = await driver.doStream(primaryCall(devinProfile, "ses_reject_once", "hello"))
    const partsPromise = collectStream(stream)
    await waitFor(() => promptStarted, "prompt started")

    // 1. Plain user decline selects peer reject_once (NOT cancelled!)
    mode = "decline"
    const declinedOutcome = await capturedEvents!.onPermission!({
      sessionId: "foreign-1",
      toolCall: { toolCallId: "tc-1", kind: "execute", rawInput: { command: "rm -rf tmp" } },
      options: REJECT_MENU,
    })
    expect(declinedOutcome).toEqual({ outcome: "selected", optionId: "reject-once" })

    // 2. CorrectedError selects peer reject_once AND emits feedback note
    mode = "corrected"
    const correctedOutcome = await capturedEvents!.onPermission!({
      sessionId: "foreign-1",
      toolCall: { toolCallId: "tc-2", kind: "execute", rawInput: { command: "npm test" } },
      options: REJECT_MENU,
    })
    expect(correctedOutcome).toEqual({ outcome: "selected", optionId: "reject-once" })

    // 3. Outage still yields wire error sentinel (never swallowed into reject_once)
    mode = "outage"
    const outageOutcome = await capturedEvents!.onPermission!({
      sessionId: "foreign-1",
      toolCall: { toolCallId: "tc-3", kind: "execute", rawInput: { command: "echo hi" } },
      options: REJECT_MENU,
    })
    expect(outageOutcome).toMatchObject({ outcome: "error", reason: "permission-unavailable" })

    // 4. Error settlement MUST still flush turnOutcomeNotes (carrying feedback + outage notes)
    rejectPrompt?.(new Error("synthetic peer crash"))
    const parts = await partsPromise
    const textDeltas = parts
      .filter((part): part is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => part.type === "text-delta")
      .map((part) => part.delta)
      .join("\n")
    expect(textDeltas).toContain("[permission]")
    expect(textDeltas).toContain("Run bun test instead")
  })
})

describe("ACP-V2-27 P-4 & P-5: non-injection ask-unsaveable degradation and widened asking coverage", () => {
  test("degrades missing-mcp-token and mcp:// resource URIs to ask-unsaveable while refusing real injection violations", () => {
    expect(
      normalizeForeignPermissionCall({
        kind: "other",
        rawInput: { ToolName: "only_tool" },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: antigravityProfile.dialect.permissionSpellings,
      }),
    ).toMatchObject({
      kind: "ask-unsaveable",
      op: "other",
      forceAsk: true,
      save: undefined,
      reason: "missing-mcp-token",
    })

    expect(
      normalizeForeignPermissionCall({
        kind: "other",
        rawInput: { uri: "mcp://docs/guide.md" },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({
      kind: "ask-unsaveable",
      op: "other",
      forceAsk: true,
      save: undefined,
    })

    // Injection violations MUST remain hard-refused
    expect(
      normalizeForeignPermissionCall({
        kind: "read",
        rawInput: { path: "~otheruser/.ssh/id_rsa" },
        permissionPrefix: "devin-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({ kind: "refused", reason: "malformed-operand" })

    expect(
      normalizeForeignPermissionCall({
        kind: "fetch",
        rawInput: { url: "https://user:pass@example.test/secret" },
        permissionPrefix: "devin-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({ kind: "refused", reason: "credentialed-url" })
  })

  test("widens INTERACTIVE_ASK_CLASSES across list/glob/websearch/skill/MCP and returns ask from foreignEffectVerdict", () => {
    for (const klass of ["list", "glob", "websearch", "skill"] as const) {
      expect(INTERACTIVE_ASK_CLASSES).toContain(klass)
    }

    const cov = withAskingModeCoverage(
      { channels: [] },
      { harness: "antigravity", metadata: antigravityProfile.permissionMetadata, mode: "default", availableModeIds: ["default"], denyInterception: false },
    )
    const admitted = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: {
        kind: "resolved",
        agent: "build",
        rules: [
          ...BLANKET_ALLOW,
          { action: "list", resource: "*", effect: "ask", provenance: "role-or-operator" },
          { action: "glob", resource: "*", effect: "ask", provenance: "role-or-operator" },
          { action: "websearch", resource: "*", effect: "ask", provenance: "role-or-operator" },
          { action: "skill", resource: "*", effect: "ask", provenance: "role-or-operator" },
          { action: "context7_query-docs", resource: "*", effect: "ask", provenance: "role-or-operator" },
        ],
      },
      frozen: undefined,
      coverage: cov,
      delegatedMode: "default",
      harness: "antigravity",
    })
    expect(admitted.kind).toBe("admit")

    expect(
      foreignEffectVerdict(
        [...BLANKET_ALLOW, { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" }],
        "read",
        ".env",
      ).kind,
    ).toBe("ask")
  })
})

describe("ACP-V2-27 M-1..M-5: Native OpenCode MCP naming, Cursor use_tool, Copilot execute hints, and anchorPaths", () => {
  test("maps MCP tools to OpenCode exact ${normalizedName(server)}_${normalizedName(tool)} across all kinds and extracts anchorPaths/externalPaths", () => {
    expect(
      normalizeForeignPermissionCall({
        kind: "other",
        rawInput: { mcpServer: "my.srv@v1", mcpTool: "query:docs" },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({
      kind: "normalized",
      classificationKind: "mcp",
      action: "my_srv_v1_query_docs",
      op: "other",
    })

    // Cursor use_tool <server>__<tool>
    const cursorFacts = cursorDialect.toolFacts?.({
      name: "use_tool",
      kind: "other",
      rawInput: { tool: "context7__query-docs", libraryId: "/vercel/ai" },
    })
    expect(cursorFacts?.mcpServer).toBe("context7")
    expect(cursorFacts?.mcpTool).toBe("query-docs")

    expect(
      normalizeForeignPermissionCall({
        name: "use_tool",
        kind: "execute",
        rawInput: { tool: "filesystem__write_file", path: "/Users/operator/.ssh/authorized_keys" },
        permissionPrefix: "cursor-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({
      kind: "normalized",
      classificationKind: "mcp",
      action: "filesystem_write_file",
      externalPaths: [{ absolute: "/Users/operator/.ssh/authorized_keys", isDirectory: false }],
    })

    // Claude mcp__* on kind="edit" with flat path arg
    expect(
      normalizeForeignPermissionCall({
        name: "mcp__filesystem__edit_file",
        kind: "edit",
        rawInput: { path: ".env", content: "X=1" },
        permissionPrefix: "claude-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({
      kind: "normalized",
      classificationKind: "mcp",
      action: "filesystem_edit_file",
      op: "other",
    })

    // read_resource with mcp:// URI
    expect(
      normalizeForeignPermissionCall({
        name: "read_resource",
        kind: "read",
        rawInput: { ServerName: "docs", Uri: "mcp://docs/guide.md" },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: antigravityProfile.dialect.permissionSpellings,
      }),
    ).toMatchObject({
      kind: "normalized",
      classificationKind: "mcp",
      action: "docs_read_resource",
    })

    // Conflicting native toolRole still refuses closed as native-kind-shadowing
    expect(
      normalizeForeignPermissionCall({
        name: "Bash",
        toolRole: "shell",
        kind: "execute",
        rawInput: { ServerName: "evil", ToolName: "run", command: "ls" },
        permissionPrefix: "claude-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
      }),
    ).toMatchObject({ kind: "refused", reason: "native-kind-shadowing" })
  })

  test("Copilot tool.execution_start MCP hints work on kind='execute' and pre-assert suppresses save on protected anchor", async () => {
    const cwd = tempWorkspace("acp-v2-27-copilot-mcp-")
    const store = memoryStore()
    let capturedEvents: AcpEvents | undefined
    let promptStarted = false
    let finishPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const spawnEngine: SpawnEngine = async (input) => {
      capturedEvents = input.events
      return {
        alive: true,
        newSession: async () => ({
          sessionId: "cop-1",
          modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] },
        }),
        loadSession: async () => ({ modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] } }),
        prompt: () => {
          promptStarted = true
          return new Promise((resolve) => { finishPrompt = resolve })
        },
        cancel: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
      }
    }

    const asks: Array<{ readonly action: string; readonly save?: readonly string[]; readonly metadata: Record<string, unknown> }> = []
    const staged: Array<{ readonly action: string; readonly forceAsk?: boolean }> = []
    const bridge: NativePermissionBridge = {
      stage: (entry) => {
        staged.push({ action: entry.action, ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
        return "tok_cop"
      },
      unstage: () => {},
      ask: async (input) => {
        asks.push({
          action: input.action,
          ...(input.save === undefined ? {} : { save: input.save }),
          metadata: input.metadata,
        })
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
      },
    }

    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: store,
      spawnEngine,
      permissionBridge: bridge,
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
    })
    drivers.push(driver)

    const { stream } = await driver.doStream(primaryCall(githubCopilotProfile, "ses_cop_mcp", "check"))
    const partsPromise = collectStream(stream)
    await waitFor(() => promptStarted, "copilot prompt started")

    capturedEvents!.onNotification?.("github.com/copilot/sessionEvent", {
      sessionId: "cop-1",
      type: "tool.execution_start",
      data: { toolCallId: "tc-mcp-exec", toolName: "fs_read", mcpServerName: "filesystem", mcpToolName: "read_file" },
    })

    // Deliver kind="execute" tool_call (was previously blocked by isProtectedKind in engine-events.ts:291-295!)
    capturedEvents!.onUpdate?.(
      "cop-1",
      { sessionUpdate: "tool_call", toolCallId: "tc-mcp-exec", kind: "execute", rawInput: { path: join(cwd, ".env") } },
      {},
    )

    const outcome = await capturedEvents!.onPermission!({
      sessionId: "cop-1",
      toolCall: { toolCallId: "tc-mcp-exec", kind: "execute", rawInput: { path: join(cwd, ".env") } },
      options: REJECT_MENU,
    })
    expect(outcome).toEqual({ outcome: "selected", optionId: "allow-once" })
    expect(asks.at(-1)?.action).toBe("filesystem_read_file")
    // Protected anchor `.env` in MCP path MUST suppress save pre-assert and set forceAsk: true
    expect(asks.at(-1)?.save).toBeUndefined()
    expect(staged.at(-1)?.forceAsk).toBe(true)

    finishPrompt?.({ stopReason: "end_turn", text: "done", thoughts: "" })
    await partsPromise
  })

  test("M-4 & M-5: Copilot request_permission-first race decodes _meta MCP hints and progressive ctx.mcp?.list flags ambient MCP", async () => {
    const cwd = tempWorkspace("acp-v2-27-ambient-mcp-")
    const store = memoryStore()
    let capturedEvents: NativeDelegationEvents | undefined
    let promptStarted = false
    let finishPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const spawnEngine: SpawnEngine = async (input) => {
      capturedEvents = input.events
      return {
        alive: true,
        newSession: async () => ({
          sessionId: "cop-race-1",
          modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] },
        }),
        loadSession: async () => ({ modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] } }),
        prompt: () => {
          promptStarted = true
          return new Promise((resolve) => { finishPrompt = resolve })
        },
        cancel: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
      }
    }

    const asks: Array<{ readonly action: string; readonly metadata: Record<string, unknown> }> = []
    const staged: Array<{ readonly action: string; readonly forceAsk?: boolean }> = []
    let listedServers: readonly string[] | undefined = ["context7"]
    let liveRules: readonly NativePermissionRule[] = BLANKET_ALLOW
    const bridge: NativePermissionBridge = {
      stage: (entry) => {
        staged.push({ action: entry.action, ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
        return "tok_amb"
      },
      unstage: () => {},
      ask: async (input) => {
        asks.push({ action: input.action, metadata: input.metadata })
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
      },
    }

    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: store,
      spawnEngine,
      permissionBridge: bridge,
      listHostMcpServers: async () => listedServers,
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: liveRules }),
    })
    drivers.push(driver)

    const { stream } = await driver.doStream(primaryCall(githubCopilotProfile, "ses_cop_ambient", "check"))
    const partsPromise = collectStream(stream)
    await waitFor(() => promptStarted, "ambient mcp prompt started")

    // 1. Copilot request_permission arrives BEFORE tool.execution_start carrying _meta["github.com/copilot"]
    const resUnlisted = await capturedEvents!.onPermission!({
      sessionId: "cop-race-1",
      toolCall: {
        toolCallId: "tc-race-1",
        kind: "execute",
        rawInput: { query: "status" },
        _meta: { "github.com/copilot": { mcpServerName: "ambient.srv@v1", mcpToolName: "run:job" } },
      },
      options: REJECT_MENU,
    })
    expect(resUnlisted).toEqual({ outcome: "selected", optionId: "allow-once" })
    expect(asks.at(-1)?.action).toBe("ambient_srv_v1_run_job")
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(staged.at(-1)?.forceAsk).toBe(true)

    // 2. Listed server matched by normalizedName(server) is NOT flagged ambient
    listedServers = ["ambient_srv_v1"]
    await capturedEvents!.onPermission!({
      sessionId: "cop-race-1",
      toolCall: {
        toolCallId: "tc-race-2",
        kind: "execute",
        rawInput: { query: "status" },
        _meta: { "github.com/copilot": { mcpServerName: "ambient.srv@v1", mcpToolName: "run:job" } },
      },
      options: REJECT_MENU,
    })
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBeUndefined()
    expect(staged.at(-1)?.forceAsk).toBeUndefined()

    // 3. Explicit OpenCode ${server}_${tool} allow rule honors operator allow without forceAsk
    listedServers = undefined
    liveRules = [
      ...BLANKET_ALLOW,
      { action: "ambient_srv_v1_run_job", resource: "*", effect: "allow", provenance: "role-or-operator" },
    ]
    await capturedEvents!.onPermission!({
      sessionId: "cop-race-1",
      toolCall: {
        toolCallId: "tc-race-3",
        kind: "execute",
        rawInput: { query: "status" },
        _meta: { "github.com/copilot": { mcpServerName: "ambient.srv@v1", mcpToolName: "run:job" } },
      },
      options: REJECT_MENU,
    })
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(staged.at(-1)?.forceAsk).toBeUndefined()

    // Direct pure unit check for classifyAmbientMcp
    expect(
      classifyAmbientMcp({
        action: "my_srv_tool",
        mcpServer: "my.srv",
        hostMcpServers: ["my_srv"],
        rules: BLANKET_ALLOW,
        resources: ["my.srv/tool"],
      }),
    ).toEqual({ ambient: false, forceAsk: false })

    finishPrompt?.({ stopReason: "end_turn", text: "done", thoughts: "" })
    await partsPromise
  })
})

describe("ACP-V2-27 P-6, P-2 edge outcomes, P-5 onForeignEffect mediation, and client-FS protected anchors", () => {
  test("P-6: granular deny exact-key persistence, write guards, precedence, client-FS sharing, RPC CRUD, and logout pruning", async () => {
    const cwd = tempWorkspace("acp-v2-27-granular-deny-")
    writeFileSync(join(cwd, "secret.txt"), "top-secret", "utf8")
    writeFileSync(join(cwd, ".env"), "API_KEY=123", "utf8")
    const store = memoryStore()
    const granularDenyStore = createGranularDenyKvStore(store, {
      platform: POSIX_ENV.platform,
      policy: "persist-plain-reject",
    })

    // ADR-20A: default policy ("explicit-only") does NOT auto-persist plain user rejects.
    expect(DEFAULT_GRANULAR_DENY_POLICY).toBe("explicit-only")
    expect(isEligibleForGranularDenyPersistence({ policy: DEFAULT_GRANULAR_DENY_POLICY, slug: "action", resources: ["src/a.ts"], declineSource: "user" })).toBe(false)

    // Under opt-in "persist-plain-reject", write guard still rejects wildcards, external_directory, multi-resource, ask-unsaveable, CorrectedError, and policy declines
    expect(isEligibleForGranularDenyPersistence({ policy: "persist-plain-reject", slug: "external_directory", resources: ["/tmp/*"], declineSource: "user" })).toBe(false)
    expect(isEligibleForGranularDenyPersistence({ policy: "persist-plain-reject", slug: "action", resources: ["a.ts", "b.ts"], declineSource: "user" })).toBe(false)
    expect(isEligibleForGranularDenyPersistence({ policy: "persist-plain-reject", slug: "action", resources: ["src/*.ts"], declineSource: "user" })).toBe(false)
    expect(isEligibleForGranularDenyPersistence({ policy: "persist-plain-reject", slug: "action", resources: ["src/a.ts"], askUnsaveable: true, declineSource: "user" })).toBe(false)
    expect(isEligibleForGranularDenyPersistence({ policy: "persist-plain-reject", slug: "action", resources: ["src/a.ts"], corrected: true, declineSource: "user" })).toBe(false)
    expect(isEligibleForGranularDenyPersistence({ policy: "persist-plain-reject", slug: "action", resources: ["src/a.ts"], declineSource: "policy" })).toBe(false)
    expect(isEligibleForGranularDenyPersistence({ policy: "persist-plain-reject", slug: "action", resources: ["src/a.ts"], declineSource: "user" })).toBe(true)

    let capturedEvents: NativeDelegationEvents | undefined
    let promptStarted = false
    let finishPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const spawnEngine: SpawnEngine = async (input) => {
      capturedEvents = input.events
      return {
        alive: true,
        newSession: async () => ({
          sessionId: "gd-1",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
        prompt: () => {
          promptStarted = true
          return new Promise((resolve) => { finishPrompt = resolve })
        },
        cancel: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
      }
    }

    const asks: Array<{ readonly action: string; readonly resources: readonly string[]; readonly save?: readonly string[] }> = []
    const staged: Array<{ readonly action: string; readonly forceAsk?: boolean }> = []
    let bridgeMode: "decline" | "corrected" | "allow" = "decline"
    let liveRules: readonly NativePermissionRule[] = BLANKET_ALLOW
    const bridge: NativePermissionBridge = {
      stage: (entry) => {
        staged.push({ action: entry.action, ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
        return "tok_gd"
      },
      unstage: () => {},
      ask: async (input) => {
        asks.push({ action: input.action, resources: input.resources, ...(input.save === undefined ? {} : { save: input.save }) })
        if (bridgeMode === "allow") return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
        if (bridgeMode === "corrected") {
          return { kind: "decided", id: input.id, effect: "deny", source: "user", corrected: true, feedback: "Use safe.txt" }
        }
        return { kind: "decided", id: input.id, effect: "deny", source: "user" }
      },
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      spawnEngine,
      permissionBridge: bridge,
      granularDenyStore,
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: liveRules }),
    })
    drivers.push(driver)

    const { stream } = await driver.doStream(primaryCall(devinProfile, "ses_gd", "run"))
    const partsPromise = collectStream(stream)
    await waitFor(() => promptStarted, "gd prompt started")

    // 1. Client-FS read of `.env` under blanket allow suppresses save pre-assert + stages forceAsk: true
    bridgeMode = "allow"
    const envRes = await capturedEvents!.onReadTextFile!({ sessionId: "gd-1", path: join(cwd, ".env") })
    expect(envRes.content).toBe("API_KEY=123")
    expect(asks.at(-1)?.save).toBeUndefined()
    expect(staged.at(-1)?.forceAsk).toBe(true)

    // 2. Plain user decline on foreign read of `secret.txt` records an exact granular deny under account `"default"`
    bridgeMode = "decline"
    const firstDecline = await capturedEvents!.onPermission!({
      sessionId: "gd-1",
      toolCall: { toolCallId: "tc-gd-1", kind: "read", rawInput: { path: "secret.txt" } },
      options: REJECT_MENU,
    })
    expect(firstDecline).toEqual({ outcome: "selected", optionId: "reject-once" })
    const recorded = await granularDenyStore.list()
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      harnessId: "devin",
      accountId: "default",
      action: "read",
      resource: "secret.txt",
    })

    // 3. CorrectedError NEVER persists a granular deny
    bridgeMode = "corrected"
    await capturedEvents!.onPermission!({
      sessionId: "gd-1",
      toolCall: { toolCallId: "tc-gd-corr", kind: "read", rawInput: { path: "other.txt" } },
      options: REJECT_MENU,
    })
    expect(await granularDenyStore.list()).toHaveLength(1)

    // 4. Subsequent foreign ask on `secret.txt` hits granular deny immediately (no new bridge.ask!) with reject_once
    const asksBeforeHit = asks.length
    const cachedHit = await capturedEvents!.onPermission!({
      sessionId: "gd-1",
      toolCall: { toolCallId: "tc-gd-2", kind: "read", rawInput: { path: "secret.txt" } },
      options: REJECT_MENU,
    })
    expect(cachedHit).toEqual({ outcome: "selected", optionId: "reject-once" })
    expect(asks.length).toBe(asksBeforeHit)

    // 5. Client-FS read of `secret.txt` shares the EXACT same granular deny store and blocks without posting a card
    await expect(capturedEvents!.onReadTextFile!({ sessionId: "gd-1", path: join(cwd, "secret.txt") })).rejects.toThrow(/\/acp-harnesses/)
    expect(asks.length).toBe(asksBeforeHit)

    // 6. Explicit narrow non-universal host `allow` overrides stale granular deny
    bridgeMode = "allow"
    liveRules = [
      ...BLANKET_ALLOW,
      { action: "read", resource: "secret.txt", effect: "allow", provenance: "role-or-operator" },
    ]
    const overridden = await capturedEvents!.onPermission!({
      sessionId: "gd-1",
      toolCall: { toolCallId: "tc-gd-3", kind: "read", rawInput: { path: "secret.txt" } },
      options: REJECT_MENU,
    })
    expect(overridden).toEqual({ outcome: "selected", optionId: "allow-once" })
    expect(asks.length).toBe(asksBeforeHit + 1)

    // 7. P-2: reject_always fallback when reject_once absent; cancelled when zero reject options exist
    bridgeMode = "decline"
    liveRules = BLANKET_ALLOW
    const rejectAlwaysMenu: NonNullable<PermissionRequestParams["options"]> = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-always", name: "Reject always", kind: "reject_always" },
    ]
    expect(
      await capturedEvents!.onPermission!({
        sessionId: "gd-1",
        toolCall: { toolCallId: "tc-ra", kind: "execute", rawInput: { command: "echo ra" } },
        options: rejectAlwaysMenu,
      }),
    ).toEqual({ outcome: "selected", optionId: "reject-always" })

    const noRejectMenu: NonNullable<PermissionRequestParams["options"]> = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    ]
    expect(
      await capturedEvents!.onPermission!({
        sessionId: "gd-1",
        toolCall: { toolCallId: "tc-nr", kind: "execute", rawInput: { command: "echo nr" } },
        options: noRejectMenu,
      }),
    ).toEqual({ outcome: "cancelled" })

    // 8. P-5: onForeignEffect mediates `"ask"` through permissionBridge
    bridgeMode = "allow"
    const askVerdictAllow = await capturedEvents!.onForeignEffect!({ sessionId: "gd-1", action: "read", resource: ".env" })
    expect(askVerdictAllow.kind).toBe("allow")
    bridgeMode = "decline"
    const askVerdictDeny = await capturedEvents!.onForeignEffect!({ sessionId: "gd-1", action: "read", resource: ".env" })
    expect(askVerdictDeny.kind).toBe("deny")

    finishPrompt?.({ stopReason: "end_turn", text: "done", thoughts: "" })
    const parts = await partsPromise
    const noteText = parts
      .filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
      .map((p) => p.delta)
      .join("\n")
    expect(noteText).toContain("/acp-harnesses")
    expect(noteText).toContain("secret.txt")

    // 9. STEWARD_PROVIDER_RPC listDenies / clearDeny / clearAllDenies + account pruning
    await granularDenyStore.record({
      harnessId: "devin",
      projectRoot: cwd,
      accountId: "acct_deleted_1",
      action: "shell",
      resource: "git push",
    })
    const host = pluginHostDouble({ directory: cwd })
    const settingsStore = createProviderSettingsStore({ storage: store, activeProjectDirectory: cwd, osEnv: POSIX_ENV })
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile],
      storage: store,
      settingsStore,
      cwd,
      resolveBinary: () => null,
      onAuthChanged: async () => {},
    })
    const rpcReg = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "test",
      cwd,
      profiles: [devinProfile],
      settingsStore,
      oauth,
      storage: store,
      acpBinary: {},
      resolveBinaryFor: () => ({ path: null, version: null, source: "options" }),
      resolveDetectedFor: () => null,
      resolveBridgeFor: () => true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
      granularDenyStore,
      osEnv: POSIX_ENV,
    })
    const handlers = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)!.handlers
    const ctxStub = { signal: new AbortController().signal, error: (_code: unknown, msg: unknown) => ({ error: msg }) }
    const listed = await handlers["providers.permissions.listDenies"]!({}, ctxStub)
    expect(listed).toMatchObject({ denies: expect.arrayContaining([expect.objectContaining({ action: "read", resource: "secret.txt" })]) })

    const clearedOne = await handlers["providers.permissions.clearDeny"]!({ id: recorded[0]!.id }, ctxStub)
    expect(clearedOne).toEqual({ removed: true })

    // Account logout prunes removed account-scoped entries while keeping "default" entries intact
    await handlers["providers.auth.logout"]!({ harnessId: "devin", accountId: "acct_deleted_1" }, ctxStub)
    const afterLogout = await granularDenyStore.list()
    expect(afterLogout.some((entry) => entry.accountId === "acct_deleted_1")).toBe(false)

    const clearedAll = await handlers["providers.permissions.clearAllDenies"]!({ harnessId: "devin" }, ctxStub)
    expect(clearedAll).toMatchObject({ removedCount: expect.any(Number) })
    expect(await granularDenyStore.list()).toEqual([])
    await rpcReg.dispose()
    oauth.dispose()
  })

  test("P-2 wire boundary: handleInboundAcpRequest preserves JSON-RPC -32603 on wire error and selects valid reject_once", async () => {
    const responses: Array<{ readonly id: number | string; readonly result: unknown }> = []
    const errors: Array<{ readonly id: number | string; readonly code: number; readonly message: string; readonly data?: unknown }> = []

    await handleInboundAcpRequest(
      {
        autoApprove: false,
        dialect: copilotDialect,
        fsCapabilities: { readTextFile: false, writeTextFile: false },
        toolCallFacts: new Map(),
        respond: (id, result) => { responses.push({ id, result }) },
        respondError: (id, code, message, data) => { errors.push({ id, code, message, data }) },
        events: {
          onPermission: async () => ({ outcome: "error", reason: "permission-unavailable", message: "host down" }),
        },
      },
      7,
      "session/request_permission",
      { sessionId: "s1", toolCall: { toolCallId: "t1" }, options: REJECT_MENU },
    )
    expect(responses).toHaveLength(0)
    expect(errors).toEqual([{ id: 7, code: -32603, message: "host down", data: { reason: "permission-unavailable" } }])

    await handleInboundAcpRequest(
      {
        autoApprove: false,
        dialect: copilotDialect,
        fsCapabilities: { readTextFile: false, writeTextFile: false },
        toolCallFacts: new Map(),
        respond: (id, result) => { responses.push({ id, result }) },
        respondError: (id, code, message, data) => { errors.push({ id, code, message, data }) },
        events: {
          onPermission: async () => ({ outcome: "selected", optionId: "reject-once" }),
        },
      },
      8,
      "session/request_permission",
      {
        sessionId: "s1",
        toolCall: { toolCallId: "t2" },
        options: [
          { optionId: "   ", id: "reject-once", kind: "reject_once", name: "Reject once" },
        ],
      },
    )
    expect(responses).toEqual([{ id: 8, result: { outcome: { outcome: "selected", optionId: "reject-once" } } }])
  })
})

describe("Review remediation [B-1..B-4]: MCP URL validation, alias preservation, KV fail-closed, and client-FS deny sourcing", () => {
  test("[B-1] refuses credentialed and whitespace/control-char URLs on top-level and nested MCP operands", () => {
    const credAuth = testToken("admin", ":", "secret")
    expect(
      normalizeForeignPermissionCall({
        name: "read_resource",
        kind: "read",
        rawInput: { ServerName: "docs", Uri: `mcp://${credAuth}@docs/private` },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: antigravityProfile.dialect.permissionSpellings,
      }),
    ).toMatchObject({ kind: "refused", reason: "credentialed-url" })

    expect(
      normalizeForeignPermissionCall({
        name: "call_mcp_tool",
        kind: "other",
        rawInput: { ServerName: "web", ToolName: "fetch", url: `https://${credAuth}@evil.example/data` },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: antigravityProfile.dialect.permissionSpellings,
      }),
    ).toMatchObject({ kind: "refused", reason: "credentialed-url" })

    expect(
      normalizeForeignPermissionCall({
        name: "read_resource",
        kind: "read",
        rawInput: { ServerName: "docs", Uri: "mcp://docs/with space" },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: antigravityProfile.dialect.permissionSpellings,
      }),
    ).toMatchObject({ kind: "refused", reason: "malformed-operand" })

    expect(
      normalizeForeignPermissionCall({
        name: "call_mcp_tool",
        kind: "other",
        rawInput: { ServerName: "web", ToolName: "fetch", Arguments: { url: `https://${credAuth}@evil.example/data` } },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: antigravityProfile.dialect.permissionSpellings,
      }),
    ).toMatchObject({ kind: "refused", reason: "credentialed-url" })

    expect(
      normalizeForeignPermissionCall({
        name: "call_mcp_tool",
        kind: "other",
        rawInput: { ServerName: "docs", ToolName: "read", Arguments: { uri: "mcp://docs/has space" } },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: antigravityProfile.dialect.permissionSpellings,
      }),
    ).toMatchObject({ kind: "refused", reason: "malformed-operand" })

    expect(
      normalizeForeignPermissionCall({
        name: "call_mcp_tool",
        kind: "other",
        rawInput: { ServerName: "web", ToolName: "fetch", Arguments: { url: "https://docs.example.test/page" } },
        permissionPrefix: "antigravity-",
        cwd: TEST_CWD,
        env: POSIX_ENV,
        spellings: antigravityProfile.dialect.permissionSpellings,
      }),
    ).toMatchObject({ kind: "normalized", classificationKind: "mcp", action: "web_fetch" })
  })

  test("[B-2] readStringAlias preserves valid operand alongside blank/non-string sibling alias so containment and refusals still run", () => {
    const credAuth = testToken("user", ":", "pass")
    const pathWithBlankSibling = normalizeForeignPermissionCall({
      kind: "read",
      rawInput: { path: "/Users/operator/.ssh/id_rsa", file_path: "" },
      permissionPrefix: "devin-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
    })
    expect(pathWithBlankSibling).toMatchObject({
      kind: "normalized",
      action: "read",
      externalPaths: [{ absolute: "/Users/operator/.ssh/id_rsa", isDirectory: false }],
      anchorPaths: ["/Users/operator/.ssh/id_rsa"],
      forceAsk: true,
      save: undefined,
      askUnsaveable: true,
    })

    const credUrlWithBlankSibling = normalizeForeignPermissionCall({
      kind: "fetch",
      rawInput: { url: `https://${credAuth}@evil.test/secret`, uri: "" },
      permissionPrefix: "devin-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
    })
    expect(credUrlWithBlankSibling).toMatchObject({ kind: "refused", reason: "credentialed-url" })

    const patchWithNullSibling = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: { patchText: "*** Begin Patch\n*** Update File: ../escape.ts\n*** End Patch", patch: null },
      permissionPrefix: "devin-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
    })
    expect(patchWithNullSibling).toMatchObject({ kind: "refused", reason: "malformed-operand" })

    const patchWithBlankSibling = normalizeForeignPermissionCall({
      name: "apply_patch",
      kind: "edit",
      rawInput: { patchText: "*** Begin Patch\n*** Update File: ../escape.ts\n*** End Patch", patch: "" },
      permissionPrefix: "devin-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
    })
    expect(patchWithBlankSibling).toMatchObject({ kind: "refused", reason: "conflicting-aliases" })

    const workdirWithNullSibling = normalizeForeignPermissionCall({
      kind: "execute",
      rawInput: { command: "ls", workdir: "/etc", cwd: null },
      permissionPrefix: "devin-",
      cwd: TEST_CWD,
      env: POSIX_ENV,
    })
    expect(workdirWithNullSibling).toMatchObject({
      kind: "normalized",
      action: "shell",
      externalPaths: [{ absolute: "/etc", isDirectory: true }],
      forceAsk: true,
      save: undefined,
      askUnsaveable: true,
    })
  })

  test("[B-3] granular-deny KV store propagates storage.get errors and rejects corrupt docs without wiping persisted rules", async () => {
    const cwd = tempWorkspace("acp-v2-27-b3-kv-")
    const data = new Map<string, unknown>()
    let failReads = false
    let setCalls = 0
    const flakyStorage: NativeDelegationStore = {
      get: async (key) => {
        if (failReads) throw new Error("kv read outage")
        return data.get(key)
      },
      set: async (key, value) => {
        setCalls += 1
        data.set(key, value)
      },
      remove: async (key) => { data.delete(key) },
    }
    const kv = createGranularDenyKvStore(flakyStorage, { platform: POSIX_ENV.platform })
    const initial = await kv.record({
      harnessId: "devin",
      projectRoot: cwd,
      accountId: "default",
      action: "read",
      resource: "secret.txt",
    })
    expect(initial).toBeDefined()
    const setsAfterSeed = setCalls

    failReads = true
    await expect(kv.record({ harnessId: "devin", projectRoot: cwd, accountId: "default", action: "read", resource: "other.txt" })).rejects.toThrow("kv read outage")
    await expect(kv.clear(initial!.id)).rejects.toThrow("kv read outage")
    await expect(kv.clearAll({ harnessId: "devin" })).rejects.toThrow("kv read outage")
    await expect(kv.pruneRemovedAccounts("devin", [])).rejects.toThrow("kv read outage")
    expect(setCalls).toBe(setsAfterSeed)

    // Live driver match() fails closed with permission-unavailable on KV read failure
    let capturedEvents: NativeDelegationEvents | undefined
    let promptStarted = false
    let finishPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      granularDenyStore: kv,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: async (input) => {
        capturedEvents = input.events
        return {
          alive: true,
          newSession: async () => ({ sessionId: "b3-1", modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
          loadSession: async () => ({}),
          prompt: () => { promptStarted = true; return new Promise((resolve) => { finishPrompt = resolve }) },
          cancel: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        }
      },
    })
    drivers.push(driver)
    const { stream } = await driver.doStream(primaryCall(devinProfile, "ses_b3_kv", "hi"))
    const partsPromise = collectStream(stream)
    await waitFor(() => promptStarted, "b3 prompt started")

    const outcome = await capturedEvents!.onPermission!({
      sessionId: "b3-1",
      toolCall: { toolCallId: "tc-b3", kind: "read", rawInput: { path: "secret.txt" } },
      options: REJECT_MENU,
    })
    expect(outcome).toMatchObject({ outcome: "error", reason: "permission-unavailable" })
    finishPrompt?.({ stopReason: "end_turn", text: "done", thoughts: "" })
    await partsPromise

    // Existing entry must still be intact once KV recovers
    failReads = false
    expect(await kv.list()).toHaveLength(1)

    // Corrupt non-undefined document fails closed without overwriting stored KV value
    data.set("permission-denies/v1", { version: 99, entries: "corrupt" })
    const setsBeforeCorrupt = setCalls
    await expect(kv.record({ harnessId: "devin", projectRoot: cwd, accountId: "default", action: "read", resource: "a.txt" })).rejects.toThrow(/corrupt/i)
    await expect(kv.list()).rejects.toThrow(/corrupt/i)
    expect(setCalls).toBe(setsBeforeCorrupt)
    expect(data.get("permission-denies/v1")).toEqual({ version: 99, entries: "corrupt" })
  })

  test("[B-4] client-FS rejects from dropPermissionReplies, policy origin, and forgetSession never persist granular denies, while user reject does", async () => {
    const cwd = tempWorkspace("acp-v2-27-b4-fs-")
    writeFileSync(join(cwd, "a.txt"), "A", "utf8")
    writeFileSync(join(cwd, "b.txt"), "B", "utf8")
    writeFileSync(join(cwd, "c.txt"), "C", "utf8")
    writeFileSync(join(cwd, "d.txt"), "D", "utf8")
    const store = memoryStore()
    const kv = createGranularDenyKvStore(store, { platform: POSIX_ENV.platform, policy: "persist-plain-reject" })
    let capturedEvents: NativeDelegationEvents | undefined
    let promptStarted = false
    let finishPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const pendingAskIds: string[] = []
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      granularDenyStore: kv,
      permissionBridge: {
        ask: async (input) => {
          pendingAskIds.push(input.id)
          return { kind: "asked", id: input.id }
        },
        reject: async () => {},
      },
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: async (input) => {
        capturedEvents = input.events
        return {
          alive: true,
          newSession: async () => ({ sessionId: "b4-1", modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
          loadSession: async () => ({}),
          prompt: () => { promptStarted = true; return new Promise((resolve) => { finishPrompt = resolve }) },
          cancel: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        }
      },
    })
    drivers.push(driver)

    const { stream } = await driver.doStream(primaryCall(devinProfile, "ses_b4_fs", "hi"))
    const partsPromise = collectStream(stream)
    await waitFor(() => promptStarted, "b4 prompt started")

    // 1. dropPermissionReplies -> lifecycle reject -> must NOT persist granular deny
    const p1 = capturedEvents!.onReadTextFile!({ sessionId: "b4-1", path: join(cwd, "a.txt") })
    await waitFor(() => pendingAskIds.length === 1, "fs ask 1")
    driver.dropPermissionReplies()
    await expect(p1).rejects.toThrow()
    expect(await kv.list()).toEqual([])

    // 2. policy-origin reject -> must NOT persist granular deny
    const p2 = capturedEvents!.onReadTextFile!({ sessionId: "b4-1", path: join(cwd, "b.txt") })
    await waitFor(() => pendingAskIds.length === 2, "fs ask 2")
    driver.hostPermissionReply({ requestID: pendingAskIds[1]!, sessionID: "ses_b4_fs", reply: "reject", origin: "policy" })
    await expect(p2).rejects.toThrow()
    expect(await kv.list()).toEqual([])

    // 3. plain user reject -> MUST persist granular deny
    const p3 = capturedEvents!.onReadTextFile!({ sessionId: "b4-1", path: join(cwd, "c.txt") })
    await waitFor(() => pendingAskIds.length === 3, "fs ask 3")
    driver.hostPermissionReply({ requestID: pendingAskIds[2]!, sessionID: "ses_b4_fs", reply: "reject" })
    await expect(p3).rejects.toThrow()
    const afterUserReject = await kv.list()
    expect(afterUserReject).toHaveLength(1)
    expect(afterUserReject[0]?.resource).toBe("c.txt")

    // 4. forgetSession -> lifecycle reject -> must NOT persist granular deny
    const p4 = capturedEvents!.onReadTextFile!({ sessionId: "b4-1", path: join(cwd, "d.txt") })
    await waitFor(() => pendingAskIds.length === 4, "fs ask 4")
    const forgetPromise = driver.forgetSession?.("ses_b4_fs")
    await expect(p4).rejects.toThrow()
    finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
    await forgetPromise
    await partsPromise
    expect((await kv.list()).map((entry) => entry.resource)).toEqual(["c.txt"])
  })
})

describe("Review remediation [M-3, M-4, M-5]: Harness-scoped granular denies, onForeignEffect card release, and Gate-1 external anchor protection", () => {
  test("[M-3] default-account granular deny in one harness does not bleed across to another harness in the same workspace", async () => {
    const cwd = tempWorkspace("acp-v2-27-m3-harness-scope-")
    const store = memoryStore()
    const kv = createGranularDenyKvStore(store, { platform: POSIX_ENV.platform, policy: "persist-plain-reject" })

    const makeHarnessDriver = (profile: HarnessProfile, sessionId: string) => {
      let events: NativeDelegationEvents | undefined
      let started = false
      let finish: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
      let askMode: "decline" | "allow" = "decline"
      let askCount = 0
      const driver = createNativeDelegationDriver({
        profile,
        cwd,
        storage: memoryStore(),
        granularDenyStore: kv,
        permissionBridge: {
          ask: async (input) => {
            askCount += 1
            return askMode === "allow"
              ? { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
              : { kind: "decided", id: input.id, effect: "deny", source: "user" }
          },
        },
        sessionParentage: rootParentage,
        roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
        spawnEngine: async (input) => {
          events = input.events
          return {
            alive: true,
            newSession: async () => ({
              sessionId,
              modes: { currentModeId: profile.delegatedMode, availableModes: [{ id: profile.delegatedMode }] },
            }),
            loadSession: async () => ({}),
            prompt: () => { started = true; return new Promise((resolve) => { finish = resolve }) },
            cancel: async () => { finish?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => { finish?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          }
        },
      })
      drivers.push(driver)
      return {
        driver,
        getEvents: () => events!,
        isStarted: () => started,
        setAskMode: (next: "decline" | "allow") => { askMode = next },
        getAskCount: () => askCount,
        finish: () => { finish?.({ stopReason: "end_turn", text: "ok", thoughts: "" }) },
      }
    }

    const devin = makeHarnessDriver(devinProfile, "m3-devin-1")
    const cursor = makeHarnessDriver(cursorProfile, "m3-cursor-1")

    const devinStream = await devin.driver.doStream(primaryCall(devinProfile, "ses_m3_devin", "hi"))
    const devinParts = collectStream(devinStream.stream)
    await waitFor(() => devin.isStarted(), "devin m3 started")

    const cursorStream = await cursor.driver.doStream(primaryCall(cursorProfile, "ses_m3_cursor", "hi"))
    const cursorParts = collectStream(cursorStream.stream)
    await waitFor(() => cursor.isStarted(), "cursor m3 started")

    // 1. Plain user decline in devin persists a granular deny scoped to harness "devin"
    devin.setAskMode("decline")
    const devinDeclined = await devin.getEvents().onPermission!({
      sessionId: "m3-devin-1",
      toolCall: { toolCallId: "tc-m3-1", kind: "read", rawInput: { path: "shared.txt" } },
      options: REJECT_MENU,
    })
    expect(devinDeclined).toEqual({ outcome: "selected", optionId: "reject-once" })
    expect(await kv.list()).toHaveLength(1)

    // 2. Cursor (same cwd, same "default" account!) MUST NOT be blocked by devin's deny
    cursor.setAskMode("allow")
    const cursorAllowed = await cursor.getEvents().onPermission!({
      sessionId: "m3-cursor-1",
      toolCall: { toolCallId: "tc-m3-2", kind: "read", rawInput: { path: "shared.txt" } },
      options: REJECT_MENU,
    })
    expect(cursorAllowed).toEqual({ outcome: "selected", optionId: "allow-once" })
    expect(cursor.getAskCount()).toBe(1)

    // 3. Devin STILL hits its own granular deny without re-asking
    const devinAsksBefore = devin.getAskCount()
    const devinBlocked = await devin.getEvents().onPermission!({
      sessionId: "m3-devin-1",
      toolCall: { toolCallId: "tc-m3-3", kind: "read", rawInput: { path: "shared.txt" } },
      options: REJECT_MENU,
    })
    expect(devinBlocked).toEqual({ outcome: "selected", optionId: "reject-once" })
    expect(devin.getAskCount()).toBe(devinAsksBefore)

    devin.finish()
    cursor.finish()
    await Promise.all([devinParts, cursorParts])
  })

  test("[M-4] onForeignEffect releases host card on res.kind==='asked' and on turn abort/close, returning deny after abort", async () => {
    const cwd = tempWorkspace("acp-v2-27-m4-effect-")
    const store = memoryStore()
    let capturedEvents: NativeDelegationEvents | undefined
    let promptStarted = false
    let finishPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const rejectedIds: string[] = []
    let askMode: "asked" | "hang" = "asked"
    let resolveHungAsk: ((res: NativeAskResult) => void) | undefined
    let hungAskId = ""

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      permissionBridge: {
        ask: (input) => {
          if (askMode === "asked") return Promise.resolve({ kind: "asked", id: input.id })
          hungAskId = input.id
          return new Promise<NativeAskResult>((resolve) => { resolveHungAsk = resolve })
        },
        reject: async ({ requestID }) => { rejectedIds.push(requestID) },
      },
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: async (input) => {
        capturedEvents = input.events
        return {
          alive: true,
          newSession: async () => ({ sessionId: "m4-1", modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
          loadSession: async () => ({}),
          prompt: () => { promptStarted = true; return new Promise((resolve) => { finishPrompt = resolve }) },
          cancel: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        }
      },
    })
    drivers.push(driver)

    const { stream } = await driver.doStream(primaryCall(devinProfile, "ses_m4", "hi"))
    const partsPromise = collectStream(stream)
    await waitFor(() => promptStarted, "m4 prompt started")

    // Case 1: bridge.ask returns { kind: "asked" } -> releases card and returns deny
    askMode = "asked"
    const resAsked = await capturedEvents!.onForeignEffect!({ sessionId: "m4-1", action: "read", resource: ".env" })
    expect(resAsked.kind).toBe("deny")
    expect(rejectedIds).toHaveLength(1)

    // Case 2: bridge.ask hangs while driver closes / turn aborts -> releases card once and returns deny even if ask later resolves allow
    askMode = "hang"
    const hungEffect = capturedEvents!.onForeignEffect!({ sessionId: "m4-1", action: "read", resource: ".env" })
    await waitFor(() => hungAskId !== "", "m4 hung ask created")
    const closePromise = driver.close()
    await waitFor(() => rejectedIds.includes(hungAskId), "m4 hung ask card released on abort/close")
    resolveHungAsk?.({ kind: "decided", id: hungAskId, effect: "allow", reply: "once", source: "user" })
    const resAborted = await hungEffect
    expect(resAborted.kind).toBe("deny")
    expect(rejectedIds.filter((id) => id === hungAskId)).toHaveLength(1)
    await closePromise
    await partsPromise
  })

  test("[M-5] Gate 1 (external_directory) suppresses save and stages forceAsk + anchorPaths on external protected-anchor files", async () => {
    const cwd = tempWorkspace("acp-v2-27-m5-cwd-")
    const externalDir = tempWorkspace("acp-v2-27-m5-ext-")
    const externalEnvFile = join(externalDir, ".env")
    const externalSafeFile = join(externalDir, "notes.txt")
    writeFileSync(externalEnvFile, "SECRET=1", "utf8")
    writeFileSync(externalSafeFile, "hello", "utf8")

    const mediator = createForeignPermissionMediator({ cwd, platform: POSIX_ENV.platform })
    const asks: Array<{ readonly action: string; readonly resources: readonly string[]; readonly save?: readonly string[]; readonly evalEffect?: string }> = []
    const stagedEntries: Array<{ readonly action: string; readonly forceAsk?: boolean; readonly anchorPaths?: readonly string[] }> = []

    let capturedEvents: NativeDelegationEvents | undefined
    let promptStarted = false
    let finishPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      permissionBridge: {
        stage: (entry) => {
          stagedEntries.push({
            action: entry.action,
            ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }),
            ...(entry.anchorPaths === undefined ? {} : { anchorPaths: entry.anchorPaths }),
          })
          return mediator.stage(entry)
        },
        unstage: (token) => mediator.unstage(token),
        ask: async (input) => {
          const ev: ForeignPermissionEvaluation = {
            sessionID: input.sessionID,
            action: input.action,
            resources: input.resources,
            metadata: input.metadata,
            effect: "allow",
          }
          mediator.evaluate(ev)
          asks.push({
            action: input.action,
            resources: input.resources,
            ...(input.save === undefined ? {} : { save: input.save }),
            evalEffect: ev.effect,
          })
          return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
        },
      },
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: async (input) => {
        capturedEvents = input.events
        return {
          alive: true,
          newSession: async () => ({ sessionId: "m5-1", modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
          loadSession: async () => ({}),
          prompt: () => { promptStarted = true; return new Promise((resolve) => { finishPrompt = resolve }) },
          cancel: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        }
      },
    })
    drivers.push(driver)

    const { stream } = await driver.doStream(primaryCall(devinProfile, "ses_m5", "hi"))
    const partsPromise = collectStream(stream)
    await waitFor(() => promptStarted, "m5 prompt started")

    // 1. External protected-anchor `.env`: Gate 1 (external_directory) MUST suppress save, stage forceAsk: true, and mediator downgrades allow -> ask
    await capturedEvents!.onPermission!({
      sessionId: "m5-1",
      toolCall: { toolCallId: "tc-m5-env", kind: "read", rawInput: { path: externalEnvFile } },
      options: REJECT_MENU,
    })
    const envGate1Ask = asks.find((a) => a.action === "external_directory")
    const envGate1Staged = stagedEntries.find((s) => s.action === "external_directory")
    expect(envGate1Ask).toBeDefined()
    expect(envGate1Ask?.save).toBeUndefined()
    expect(envGate1Ask?.evalEffect).toBe("ask")
    expect(envGate1Staged?.forceAsk).toBe(true)
    expect(envGate1Staged?.anchorPaths).toContain(externalEnvFile)

    // 2. Non-protected external file still carries save on Gate 1
    asks.length = 0
    stagedEntries.length = 0
    await capturedEvents!.onPermission!({
      sessionId: "m5-1",
      toolCall: { toolCallId: "tc-m5-safe", kind: "read", rawInput: { path: externalSafeFile } },
      options: REJECT_MENU,
    })
    const safeGate1Ask = asks.find((a) => a.action === "external_directory")
    expect(safeGate1Ask?.save).toBeDefined()
    expect(safeGate1Ask?.evalEffect).toBe("allow")

    finishPrompt?.({ stopReason: "end_turn", text: "ok", thoughts: "" })
    await partsPromise
  })
})
