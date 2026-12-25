import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { runCatalogDiscovery, startupDiscoveryCandidates } from "../src/core/discovery"
import {
  defineHarnessAdapter,
  HarnessContractError,
  type HarnessBundle,
  type HarnessPermissionMetadata,
} from "../src/core/index"
import * as corePublic from "../src/core/index"
import { QUALIFICATION_DIGESTS } from "../src/core/qualification-receipt"
import { selectPermissionMode } from "../src/core/mode-policy"
import type { ClassRestrictionFlags } from "../src/core/permission-coverage"
import {
  DECLARED_ACP_VERSIONS,
  ENFORCEMENT_REVISION_DIGEST,
  HARNESS_ACP_RESOLUTION,
  HARNESS_DIAGNOSTIC_LABELS,
  HARNESS_UI_DESCRIPTORS,
} from "../src/harness-descriptors.mjs"
import type { HarnessProfile } from "../src/harness-profile-types"
import { harnessUiDescriptor } from "../src/harness-ui-descriptors"
import { antigravityBundle } from "../src/harnesses/antigravity"
import { createHarnessBundleRegistry } from "../src/harnesses/bundles"
import { claudeAcpBundle } from "../src/harnesses/claude-acp"
import { cursorBundle } from "../src/harnesses/cursor"
import { devinBundle } from "../src/harnesses/devin"
import { githubCopilotBundle } from "../src/harnesses/github-copilot"
import { copilotSessionEventAdapter } from "../src/harnesses/github-copilot/session-events"
import {
  HARNESS_BUNDLES,
  canonicalSessionOpenerFor,
  detachedChildWatcherFor,
} from "../src/harnesses/registry"
import { createNativeFsMediator } from "../src/opencode/native-fs"
import type { ForeignSubagentTracker } from "../src/opencode/native-subagent-children"
import type { ForeignSubagentLifecycleOptions } from "../src/opencode/native-subagent-format"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
} from "../src/opencode/provider-adapter"
import { mapSet } from "../src/opencode/runtime/runtime-account-maps"
import {
  claimSubagentDelta,
  clearChildLaunch,
  deleteToolHint,
  handleSessionFacts,
  readToolHint,
} from "../src/opencode/runtime/session-events"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { ownerScopeForChild, ownerScopeForRoot } from "../src/opencode/tool-owner"
import type { UpdateMeta, WireDialect } from "../src/wire-dialect-core"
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

const makePrompt = (text: string): LanguageModelV3Message[] => [
  { role: "user", content: [{ type: "text", text }] },
]

const drainStream = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const reader = stream.getReader()
  const out: LanguageModelV3StreamPart[] = []
  while (true) {
    const next = await reader.read()
    if (next.done) break
    out.push(next.value)
  }
  return out
}

const fakeDialectFor = (id: string): "devin" | "antigravity" | "claude-acp" | "cursor" | "github-copilot" => {
  switch (id) {
    case "devin":
    case "antigravity":
    case "claude-acp":
    case "cursor":
    case "github-copilot":
      return id
    default:
      throw new Error(`unexpected harness id: ${id}`)
  }
}

const readLoggedMethods = (logPath: string): string[] => {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line)
        if (typeof parsed !== "object" || parsed === null) return []
        const topMethod = Reflect.get(parsed, "method")
        if (typeof topMethod === "string") return [topMethod]
        const msg = Reflect.get(parsed, "msg") ?? Reflect.get(parsed, "message")
        const method = typeof msg === "object" && msg !== null ? Reflect.get(msg, "method") : undefined
        return typeof method === "string" ? [method] : []
      } catch {
        return []
      }
    })
}

const makeTrackerDouble = (): {
  readonly tracker: ForeignSubagentTracker
  readonly lifecycle: Array<{ readonly meta: UpdateMeta; readonly options?: ForeignSubagentLifecycleOptions }>
  readonly progress: Array<{ readonly meta: UpdateMeta; readonly text: string; readonly channel?: string }>
} => {
  const lifecycle: Array<{ readonly meta: UpdateMeta; readonly options?: ForeignSubagentLifecycleOptions }> = []
  const progress: Array<{ readonly meta: UpdateMeta; readonly text: string; readonly channel?: string }> = []
  const tracker: ForeignSubagentTracker = {
    observe: () => {},
    observeTool: () => false,
    observeLifecycleEvent: (meta, options) => {
      lifecycle.push({ meta, ...(options === undefined ? {} : { options }) })
    },
    idleUpdate: () => {},
    progress: (meta, text, options) => {
      progress.push({ meta, text, ...(options?.channel === undefined ? {} : { channel: options.channel }) })
      return true
    },
    flush: () => {},
    drain: async () => {},
    release: async () => {},
  }
  return { tracker, lifecycle, progress }
}

afterEach(async () => {
  for (const driver of activeDrivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("ACP-V2-69 harness bundles SPI and vertical invariants", () => {
  test("every registered bundle opens its fake session, matches UI/detect/dialect/policy, and discovers with zero prompts", async () => {
    expect(HARNESS_BUNDLES.map((b) => b.adapter.id)).toEqual([
      "devin",
      "antigravity",
      "claude-acp",
      "cursor",
      "github-copilot",
    ])
    for (const bundle of HARNESS_BUNDLES) {
      const id = bundle.adapter.id
      expect(bundle.dialect).toBe(bundle.profile.dialect)
      expect(bundle.profile.permissionMetadata).toBe(bundle.permissions)
      expect(bundle.authMount).toBe(bundle.profile.accountIsolation?.mountLayout ?? null)
      expect(harnessUiDescriptor(id)).toEqual(bundle.ui)
      expect(HARNESS_UI_DESCRIPTORS[id]).toEqual(bundle.ui)
      expect(HARNESS_ACP_RESOLUTION[id]).toEqual(bundle.detect.resolution)
      expect(HARNESS_DIAGNOSTIC_LABELS[id]).toBe(bundle.diagnosticLabel)
      expect(DECLARED_ACP_VERSIONS[id] ?? null).toBe(bundle.detect.declared)

      const opener = canonicalSessionOpenerFor(id, () => {
        throw new Error("prepared launch supplied directly")
      })
      expect(opener).toBeFunction()
      if (opener === undefined) throw new Error(`missing opener for ${id}`)

      const cwd = makeTempDir(`t69-open-${id}-`)
      const input = { cwd, events: {} }
      const session = await opener(input, {
        acpBinaryProvenance: { path: FAKE_BIN, version: null },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        foreignCoverage: { channels: [], notes: [] },
        spawn: () => fakeEngineSpawn({ dialect: fakeDialectFor(id) })(input),
      })
      try {
        await expect(session.client.settleTurn(`sess_${id}`)).rejects.toThrow(
          `${bundle.adapter.displayName} session sess_${id} has no dispatched prompt to settle`,
        )
      } finally {
        await session.close()
      }

      const logPath = join(cwd, `${id}-discovery.jsonl`)
      const candidates = startupDiscoveryCandidates([
        {
          harness: id,
          profile: bundle.profile,
          acpBinary: { path: FAKE_BIN, version: null },
          authEpoch: 0,
          cwd,
          prepare: () => ({
            spawn: () =>
              fakeEngineSpawn({
                dialect: fakeDialectFor(id),
                env: { FAKE_ACP_LOG: logPath },
              })({ cwd, events: {} }),
          }),
        },
      ])
      const results = await runCatalogDiscovery({
        candidates,
        storage: hostStorage(),
      })
      expect(results).toHaveLength(1)
      expect(results[0]?.receipt?.outcome).toBe("observed")
      const methods = readLoggedMethods(logPath)
      expect(methods).toContain("session/new")
      expect(methods.filter((m) => m === "session/prompt")).toEqual([])
    }
  })

  test("only Antigravity returns a detached child watcher", () => {
    const context = {
      accountDirFor: () => undefined,
      extraArgsFor: () => undefined,
    }
    expect(detachedChildWatcherFor("antigravity", context)).toBeFunction()
    for (const id of ["devin", "claude-acp", "cursor", "github-copilot", "unknown", "toString", "constructor", "__proto__"]) {
      expect(detachedChildWatcherFor(id, context), id).toBeUndefined()
    }
  })

  test("auth mounts enforce binary-variant mismatches in both directions without spawning and preserve POSIX + Windows isolation", () => {
    const agyMount = antigravityBundle.authMount
    expect(agyMount).not.toBeNull()
    if (agyMount === null) throw new Error("antigravity authMount missing")

    expect(agyMount.classifyBinaryVariant("/usr/local/bin/agy", "darwin")).toBe("agy-cli")
    expect(agyMount.classifyBinaryVariant("/opt/managed/agy_acp_server.par", "darwin")).toBe("agy-par")
    expect(agyMount.classifyBinaryVariant("C:\\Users\\alice\\agy_acp_server.exe", "win32")).toBe("agy-par")

    const cliVsPar = agyMount.resolveMount({
      accountDir: "/tmp/acct-a",
      platform: "darwin",
      resolvedBin: "/opt/managed/agy_acp_server.par",
      variant: "agy-par",
      storedVariant: "agy-cli",
      accountLabel: "acct-a",
      runningBinaryLabel: "managed agy_acp_server",
    })
    expect(cliVsPar.ok).toBe(false)
    if (!cliVsPar.ok) {
      expect(cliVsPar.reason).toContain('"agy-cli"')
      expect(cliVsPar.reason).toContain('"agy-par"')
      expect(cliVsPar.reason).toContain("managed agy_acp_server")
    }

    const parVsCli = agyMount.resolveMount({
      accountDir: "/tmp/acct-b",
      platform: "darwin",
      resolvedBin: "/usr/local/bin/agy",
      variant: "agy-cli",
      storedVariant: "agy-par",
      accountLabel: "acct-b",
      runningBinaryLabel: "agy CLI",
    })
    expect(parVsCli.ok).toBe(false)
    if (!parVsCli.ok) {
      expect(parVsCli.reason).toContain('"agy-par"')
      expect(parVsCli.reason).toContain('"agy-cli"')
      expect(parVsCli.reason).toContain("agy CLI")
    }

    const agyWinCli = agyMount.resolveMount({
      accountDir: "C:\\Steward\\accounts\\antigravity\\acct-w",
      platform: "win32",
      resolvedBin: "C:\\Tools\\agy.exe",
      variant: "agy-cli",
      storedVariant: "agy-cli",
    })
    expect(agyWinCli.ok).toBe(true)
    if (agyWinCli.ok) {
      expect(agyWinCli.extraArgs).toEqual([
        "--gemini-dir",
        "C:\\Steward\\accounts\\antigravity\\acct-w",
        "--app-data-dir",
        "antigravity-acp",
      ])
      expect(agyWinCli.env.APPDATA).toBe("C:\\Steward\\accounts\\antigravity\\acct-w\\appdata")
      expect(agyWinCli.env.LOCALAPPDATA).toBe("C:\\Steward\\accounts\\antigravity\\acct-w\\localappdata")
    }

    const agyPosixPar = agyMount.resolveMount({
      accountDir: "/tmp/acct-p",
      platform: "darwin",
      resolvedBin: "/opt/agy_acp_server.par",
      variant: "agy-par",
      storedVariant: "agy-par",
    })
    expect(agyPosixPar.ok).toBe(true)
    if (agyPosixPar.ok) {
      expect(agyPosixPar.env.GEMINI_HOME).toBe("/tmp/acct-p")
      expect(agyPosixPar.env.AGY_ACP_FORCE_FILE_STORAGE).toBe("1")
      expect(agyPosixPar.extraArgs).toEqual([])
    }

    for (const bundle of [devinBundle, claudeAcpBundle, cursorBundle, githubCopilotBundle]) {
      const mount = bundle.authMount
      expect(mount, bundle.adapter.id).not.toBeNull()
      if (mount === null) continue
      const posixRes = mount.resolveMount({
        accountDir: `/tmp/acct-${bundle.adapter.id}`,
        platform: "linux",
        resolvedBin: `/usr/bin/${bundle.adapter.id}`,
        variant: mount.classifyBinaryVariant(`/usr/bin/${bundle.adapter.id}`, "linux") ?? "default",
      })
      expect(posixRes.ok, `${bundle.adapter.id} posix`).toBe(true)
      const winRes = mount.resolveMount({
        accountDir: `C:\\Steward\\acct-${bundle.adapter.id}`,
        platform: "win32",
        resolvedBin: `C:\\Tools\\${bundle.adapter.id}.exe`,
        variant: mount.classifyBinaryVariant(`C:\\Tools\\${bundle.adapter.id}.exe`, "win32") ?? "default",
      })
      expect(winRes.ok, `${bundle.adapter.id} win32`).toBe(true)
      if (winRes.ok) {
        expect(
          Object.values(winRes.env).some((v) => v.includes(`acct-${bundle.adapter.id}`)),
          `${bundle.adapter.id} win32 env`,
        ).toBe(true)
      }
    }
  })

  test("Copilot session events isolate by account, deliver once without duplicate, drop root sentinels, keep root compaction, scope tool hints by OwnerScope, and drop ambiguous stops", () => {
    expect(
      copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
        sessionId: "sess-shared",
        agentId: "root",
        type: "session.compaction_complete",
        data: { success: true, summaryContent: "root compacted via top-level agentId" },
      }),
    ).toEqual([
      {
        kind: "compaction",
        sessionId: "sess-shared",
        status: "completed",
        summary: "root compacted via top-level agentId",
      },
    ])
    expect(
      copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
        sessionId: "sess-shared",
        type: "session.compaction_complete",
        data: { agentId: "root", success: true, summaryContent: "root compacted via data agentId" },
      }),
    ).toEqual([
      {
        kind: "compaction",
        sessionId: "sess-shared",
        status: "completed",
        summary: "root compacted via data agentId",
      },
    ])
    expect(
      copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
        sessionId: "sess-shared",
        type: "session.compaction_complete",
        data: { agentId: "agent-1", success: true, summaryContent: "child compaction stays isolated" },
      }),
    ).toEqual([])
    expect(
      copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
        sessionId: "sess-shared",
        type: "assistant.message_delta",
        data: { agentId: "root", deltaContent: "should-drop" },
      }),
    ).toEqual([])
    expect(
      copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
        sessionId: "sess-shared",
        type: "subagent.started",
        data: { agentId: "root", agentName: "Root" },
      }),
    ).toEqual([])
    expect(
      copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
        sessionId: "sess-shared",
        type: "subagent.completed",
        data: { agentId: "root" },
      }),
    ).toEqual([])

    const driver = createNativeDelegationDriver({
      profile: githubCopilotBundle.profile,
      cwd: makeTempDir("t69-copilot-events-"),
      storage: hostStorage(),
      spawnEngine: fakeEngineSpawn({ dialect: "github-copilot" }),
      foreignChildren: {
        create: async () => ({ id: "ses_fsub_stub" }),
        prompt: async () => ({}),
      },
    })
    activeDrivers.push(driver)
    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) throw new Error("missing runtime for driver")

    const doubleA = makeTrackerDouble()
    const doubleB = makeTrackerDouble()
    const compactionA: unknown[] = []
    const compactionB: unknown[] = []

    mapSet(runtime.foreignToChild, "sess-shared", "child-A", "acct-a", true)
    mapSet(runtime.foreignToChild, "sess-shared", "child-B", "acct-b", true)
    mapSet(runtime.subagentsByForeign, "sess-shared", doubleA.tracker, "acct-a", true)
    mapSet(runtime.subagentsByForeign, "sess-shared", doubleB.tracker, "acct-b", true)
    mapSet(
      runtime.compactionWaiters,
      "sess-shared",
      {
        startedAt: Date.now(),
        onCompactionUpdate: (u) => compactionA.push(u),
        onSummaryChunk: () => {},
        onUsageUpdate: () => {},
      },
      "acct-a",
      true,
    )
    mapSet(
      runtime.compactionWaiters,
      "sess-shared",
      {
        startedAt: Date.now(),
        onCompactionUpdate: (u) => compactionB.push(u),
        onSummaryChunk: () => {},
        onUsageUpdate: () => {},
      },
      "acct-b",
      true,
    )

    const startFacts = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      sessionId: "sess-shared",
      type: "subagent.started",
      data: { agentId: "agent-1", toolCallId: "tc-launch-1", agentName: "Worker 1" },
    })
    handleSessionFacts(runtime, startFacts, "acct-a", true)
    expect(doubleA.lifecycle).toHaveLength(1)
    expect(doubleB.lifecycle).toHaveLength(0)

    const deltaFacts = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      sessionId: "sess-shared",
      type: "assistant.message_delta",
      data: { agentId: "agent-1", deltaContent: "hello-once" },
    })
    handleSessionFacts(runtime, deltaFacts, "acct-a", true)
    expect(doubleA.progress.map((p) => p.text)).toEqual(["hello-once"])
    expect(doubleB.progress).toEqual([])
    expect(claimSubagentDelta(runtime, "sess-shared", "agent-1", "text", "acp", "hello-once", "acct-a", true)).toBe("")

    const childHintFacts = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      sessionId: "sess-shared",
      type: "tool.execution_start",
      data: { toolCallId: "call-1", agentId: "agent-1", toolName: "bash" },
    })
    handleSessionFacts(runtime, childHintFacts, "acct-a", true)
    const childScopeA = ownerScopeForChild("acct-a", "sess-shared", "tc-launch-1", "agent-1")
    const rootScopeA = ownerScopeForRoot("acct-a", "sess-shared")
    const childScopeB = ownerScopeForChild("acct-b", "sess-shared", "tc-launch-1", "agent-1")
    expect(readToolHint(runtime, childScopeA, "call-1", "acct-a", true)).toEqual({ toolName: "bash" })
    expect(readToolHint(runtime, rootScopeA, "call-1", "acct-a", true)).toBeUndefined()
    expect(readToolHint(runtime, childScopeB, "call-1", "acct-b", true)).toBeUndefined()

    const unknownAgentHint = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      sessionId: "sess-shared",
      type: "tool.execution_start",
      data: { toolCallId: "call-unknown", agentId: "nonexistent-agent", toolName: "edit" },
    })
    handleSessionFacts(runtime, unknownAgentHint, "acct-a", true)
    expect(readToolHint(runtime, rootScopeA, "call-unknown", "acct-a", true)).toBeUndefined()

    mapSet(
      runtime.subagentSessionToParent,
      "sub-sess-1",
      { parentForeignSessionId: "sess-shared", agentId: "agent-1" },
      "acct-a",
      true,
    )
    const conflictHint = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      sessionId: "sub-sess-1",
      type: "tool.execution_start",
      data: { toolCallId: "call-conflict", agentId: "agent-2", toolName: "write" },
    })
    handleSessionFacts(runtime, conflictHint, "acct-a", true)
    expect(readToolHint(runtime, childScopeA, "call-conflict", "acct-a", true)).toBeUndefined()

    deleteToolHint(runtime, childScopeA, "call-1", "acct-a", true)
    expect(readToolHint(runtime, childScopeA, "call-1", "acct-a", true)).toBeUndefined()

    const compactFacts = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      sessionId: "sess-shared",
      type: "session.compaction_complete",
      data: { success: true, summaryContent: "compacted-a" },
    })
    handleSessionFacts(runtime, compactFacts, "acct-a", true)
    expect(compactionA).toHaveLength(1)
    expect(compactionB).toHaveLength(0)

    const start2 = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      sessionId: "sess-shared",
      type: "subagent.started",
      data: { agentId: "agent-2", toolCallId: "tc-launch-1", agentName: "Worker 2" },
    })
    handleSessionFacts(runtime, start2, "acct-a", true)
    const beforeStopCount = doubleA.lifecycle.length
    const ambiguousStop = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      sessionId: "sess-shared",
      type: "subagent.completed",
      data: { toolCallId: "tc-launch-1", summary: "ambiguous" },
    })
    handleSessionFacts(runtime, ambiguousStop, "acct-a", true)
    expect(doubleA.lifecycle).toHaveLength(beforeStopCount)
    clearChildLaunch(runtime, "sess-shared", "agent-1", "acct-a", true)
    clearChildLaunch(runtime, "sess-shared", "agent-2", "acct-a", true)
  })

  test("generalized askingPosture and PermissionModeSelection carry opaque reasons and preserve Devin verbatim diagnostics + deny-only Q&A", () => {
    const emptyRestrictions = new Map<string, ClassRestrictionFlags>()
    const denyAllButRead = new Map<string, ClassRestrictionFlags>([
      ["edit", { hasDeny: true, hasAsk: false }],
      ["shell", { hasDeny: true, hasAsk: false }],
      ["bash", { hasDeny: true, hasAsk: false }],
      ["webfetch", { hasDeny: true, hasAsk: false }],
      ["websearch", { hasDeny: true, hasAsk: false }],
      ["mcp", { hasDeny: true, hasAsk: false }],
    ])
    const editAskRestrictions = new Map<string, ClassRestrictionFlags>([
      ["edit", { hasDeny: false, hasAsk: true }],
    ])

    const devinAskingEdit = selectPermissionMode({
      harness: "devin",
      metadata: devinBundle.permissions,
      delegatedMode: devinBundle.permissions.delegatedMode,
      planMode: devinBundle.permissions.planMode,
      intent: { posture: "resolved", agent: "build" },
      admittedRestrictions: editAskRestrictions,
      explicitRestrictions: editAskRestrictions,
      editRule: "ask",
      permissionMediationAvailable: true,
      planCapacityAvailable: true,
      availableModeIds: ["agent", "plan", "ask"],
    })
    expect(devinAskingEdit.kind).toBe("refuse")
    if (devinAskingEdit.kind === "refuse") {
      expect(devinAskingEdit.category).toBe("no-asking-mode")
      expect(devinAskingEdit.reason).toBe("devin-acp-lacks-edit-asking-mode")
    }

    const devinQa = selectPermissionMode({
      harness: "devin",
      metadata: devinBundle.permissions,
      delegatedMode: devinBundle.permissions.delegatedMode,
      planMode: devinBundle.permissions.planMode,
      intent: { posture: "resolved", agent: "explore" },
      admittedRestrictions: denyAllButRead,
      explicitRestrictions: denyAllButRead,
      editRule: "deny",
      permissionMediationAvailable: false,
      planCapacityAvailable: true,
      availableModeIds: ["agent", "plan", "ask"],
    })
    expect(devinQa.kind).toBe("read-only-mode")
    if (devinQa.kind === "read-only-mode") {
      expect(devinQa.mode).toBe("ask")
    }

    const syntheticMeta: HarnessPermissionMetadata = {
      harnessId: "synthetic-harness",
      delegatedMode: "default",
      delegatedModes: ["default"],
      planMode: "plan",
      planModes: ["plan"],
      readOnlyQaModes: [],
      autoApprovingModes: ["auto"],
      askingPosture: { kind: "none", reason: "synthetic-opaque-no-ask-reason" },
    }
    const syntheticNoAsk = selectPermissionMode({
      harness: "synthetic-harness",
      metadata: syntheticMeta,
      delegatedMode: "default",
      planMode: "plan",
      intent: { posture: "resolved", agent: "build" },
      admittedRestrictions: editAskRestrictions,
      explicitRestrictions: editAskRestrictions,
      editRule: "ask",
      permissionMediationAvailable: true,
      planCapacityAvailable: true,
      availableModeIds: ["default", "plan"],
    })
    expect(syntheticNoAsk.kind).toBe("refuse")
    if (syntheticNoAsk.kind === "refuse") {
      expect(syntheticNoAsk.category).toBe("no-asking-mode")
      expect(syntheticNoAsk.reason).toBe("synthetic-opaque-no-ask-reason")
    }

    const syntheticPlanRefuse = selectPermissionMode({
      harness: "synthetic-harness",
      metadata: syntheticMeta,
      delegatedMode: "default",
      planMode: "plan",
      intent: { posture: "resolved", agent: "plan" },
      admittedRestrictions: emptyRestrictions,
      explicitRestrictions: emptyRestrictions,
      editRule: "deny",
      permissionMediationAvailable: false,
      planCapacityAvailable: false,
      availableModeIds: ["default"],
    })
    expect(syntheticPlanRefuse.kind).toBe("refuse")
    if (syntheticPlanRefuse.kind === "refuse") {
      expect(syntheticPlanRefuse.category).toBe("plan-mode")
    }
  })

  test("createHarnessBundleRegistry rejects invalid ID, alias collision, omitted fields, object identity mismatch, malformed hooks, and prototype keys before launch", () => {
    const runValidation = (bundles: readonly unknown[]): void => {
      Reflect.apply(createHarnessBundleRegistry, undefined, [bundles])
    }

    expect(() => runValidation([])).toThrow(HarnessContractError)

    for (const badId of ["", "Upper", "bad id", "constructor", "toString", "__proto__"]) {
      expect(() =>
        runValidation([
          {
            ...devinBundle,
            adapter: { id: badId, displayName: "Bad", wireProtocol: 1 },
          },
        ]),
      ).toThrow(HarnessContractError)
    }

    expect(() => runValidation([devinBundle, devinBundle])).toThrow(HarnessContractError)
    expect(() =>
      runValidation([
        devinBundle,
        {
          ...cursorBundle,
          profile: {
            ...cursorBundle.profile,
            configAliases: ["devin"],
          },
        },
      ]),
    ).toThrow(HarnessContractError)

    const { permissions: _omittedPermissions, ...missingPermissions } = devinBundle
    expect(() => runValidation([missingPermissions])).toThrow(HarnessContractError)

    const inheritedBundle = Object.create(devinBundle)
    expect(() => runValidation([inheritedBundle])).toThrow(HarnessContractError)

    expect(() =>
      runValidation([
        {
          ...devinBundle,
          dialect: { ...devinBundle.dialect },
        },
      ]),
    ).toThrow(HarnessContractError)
    expect(() =>
      runValidation([
        {
          ...devinBundle,
          permissions: { ...devinBundle.permissions },
        },
      ]),
    ).toThrow(HarnessContractError)

    expect(() =>
      runValidation([
        {
          ...claudeAcpBundle,
          detect: { ...claudeAcpBundle.detect, declared: "9.9.9-wrong" },
        },
      ]),
    ).toThrow(HarnessContractError)

    const resolutionMismatches: ReadonlyArray<{
      readonly label: string
      readonly input: unknown
    }> = [
      {
        label: "envOverrideAliases",
        input: {
          ...claudeAcpBundle,
          detect: {
            ...claudeAcpBundle.detect,
            resolution: { ...claudeAcpBundle.detect.resolution, envOverrideAliases: ["WRONG_ALIAS"] },
          },
        },
      },
      {
        label: "commands",
        input: {
          ...cursorBundle,
          detect: {
            ...cursorBundle.detect,
            resolution: { ...cursorBundle.detect.resolution, commands: ["wrong-command"] },
          },
        },
      },
      {
        label: "configAliases",
        input: {
          ...cursorBundle,
          detect: {
            ...cursorBundle.detect,
            resolution: { ...cursorBundle.detect.resolution, configAliases: ["wrong-alias"] },
          },
        },
      },
      {
        label: "fallbackCommands",
        input: {
          ...claudeAcpBundle,
          detect: {
            ...claudeAcpBundle.detect,
            resolution: { ...claudeAcpBundle.detect.resolution, fallbackCommands: ["bunx"] },
          },
        },
      },
      {
        label: "acpSubcommand",
        input: {
          ...cursorBundle,
          detect: {
            ...cursorBundle.detect,
            resolution: { ...cursorBundle.detect.resolution, acpSubcommand: ["--wrong"] },
          },
        },
      },
      {
        label: "variantCommand",
        input: {
          ...githubCopilotBundle,
          detect: {
            ...githubCopilotBundle.detect,
            resolution: { ...githubCopilotBundle.detect.resolution, variantCommand: "wrong-variant" },
          },
        },
      },
      {
        label: "defaultRuntimeVariant",
        input: {
          ...githubCopilotBundle,
          detect: {
            ...githubCopilotBundle.detect,
            resolution: { ...githubCopilotBundle.detect.resolution, defaultRuntimeVariant: "language-server" },
          },
        },
      },
    ]
    for (const item of resolutionMismatches) {
      expect(() => runValidation([item.input]), item.label).toThrow(HarnessContractError)
    }

    for (const badShellDot of [".config/github-copilot", "copilot", ".bad anchor", ".bad\\slash", "."]) {
      expect(
        () =>
          runValidation([
            {
              ...devinBundle,
              protectedAnchors: {
                ...devinBundle.protectedAnchors,
                shellDotAnchors: [badShellDot],
              },
            },
          ]),
        badShellDot,
      ).toThrow(HarnessContractError)
    }
    expect(githubCopilotBundle.protectedAnchors.shellDotAnchors).toEqual([".copilot"])

    expect(() =>
      runValidation([
        {
          ...devinBundle,
          detachedWatcher: "not-a-function",
        },
      ]),
    ).toThrow(HarnessContractError)
    expect(() =>
      runValidation([
        {
          ...devinBundle,
          sessionEventAdapter: 42,
        },
      ]),
    ).toThrow(HarnessContractError)

    expect(() =>
      runValidation([
        {
          ...devinBundle,
          managedMigrationRoots: ["../escape"],
        },
      ]),
    ).toThrow(HarnessContractError)
  })

  test("synthetic 6th bundle composes through createHarnessBundleRegistry without core/opencode/delegation edits", () => {
    const sixthAdapter = defineHarnessAdapter({
      id: "acme-sixth",
      displayName: "Acme Sixth",
      wireProtocol: 1,
    })
    const sixthPermissions: HarnessPermissionMetadata = Object.freeze({
      harnessId: "acme-sixth",
      delegatedMode: "default",
      delegatedModes: Object.freeze(["default"]),
      planMode: "plan",
      planModes: Object.freeze(["plan"]),
      readOnlyQaModes: Object.freeze([]),
      autoApprovingModes: Object.freeze(["auto"]),
      askingPosture: Object.freeze({
        kind: "mode" as const,
        askingMode: "default",
        askingModes: Object.freeze(["default"]),
        coveredAskClasses: Object.freeze(["edit", "bash"] as const),
        requiresLiveModeVerification: false,
      }),
    })
    const sixthDialect: WireDialect = {
      ...devinBundle.dialect,
      id: "acme-sixth",
    }
    const sixthMount = {
      requiredSubdirs: Object.freeze([]),
      classifyBinaryVariant: () => "acme-cli",
      resolveMount: ({ accountDir }: { readonly accountDir: string }) => ({
        ok: true as const,
        env: { ACME_HOME: accountDir },
        extraArgs: [],
      }),
    }
    const sixthSignOut = Object.freeze({ kind: "none" as const })
    const sixthProfile: HarnessProfile = {
      ...devinBundle.profile,
      id: "acme-sixth",
      provider: "acme-sixth",
      historicalProviders: ["acme-legacy"],
      configAliases: ["acme"],
      dialect: sixthDialect,
      permissionMetadata: sixthPermissions,
      signInAction: undefined,
      signOutAction: sixthSignOut,
      options: { bin: "acme_bin" },
      launch: {
        ...devinBundle.profile.launch,
        envOverride: "ACME_SIXTH_BIN",
        defaultCommand: "acme-sixth",
        acpVersion: "1.0.0",
        managedInstall: undefined,
        managedInstallFor: undefined,
      },
      accountIsolation: {
        ...devinBundle.profile.accountIsolation!,
        mountLayout: sixthMount,
      },
    }
    const sixthBundle: HarnessBundle<HarnessProfile, WireDialect> = Object.freeze({
      adapter: sixthAdapter,
      profile: sixthProfile,
      dialect: sixthDialect,
      permissions: sixthPermissions,
      authMount: sixthMount,
      signIn: null,
      signOut: sixthSignOut,
      interactiveOAuth: null,
      protectedAnchors: Object.freeze({
        globs: Object.freeze(["**/.acme/**"]),
        shellDotAnchors: Object.freeze([".acme"]),
        homeTails: Object.freeze([".acme"]),
        xdgTails: Object.freeze(["acme"]),
      }),
      managedMigrationRoots: Object.freeze(["acme-managed"]),
      diagnosticLabel: "Acme Sixth (acme-sixth)",
      qualification: Object.freeze([]),
      ui: Object.freeze({
        harnessId: "acme-sixth",
        glyph: "★",
        defaultAuthKind: "external" as const,
        defaultAuthMethod: "external" as const,
        authMethodOptions: Object.freeze([{ value: "external" as const, label: "Acme CLI" }]),
        signInMethodTitle: "Acme CLI",
        signInGuidance: "Use Acme CLI.",
        showFromSourceOption: false,
      }),
      detect: Object.freeze({
        harnessId: "acme-sixth",
        resolution: Object.freeze({
          envOverride: "ACME_SIXTH_BIN",
          precedence: "configured-first" as const,
          optionBin: "acme_bin",
          defaultCommand: "acme-sixth",
          acpSubcommand: Object.freeze(["acp"]),
          configAliases: Object.freeze(["acme"]),
          homeFallback: Object.freeze([{ base: "home" as const, relPath: ".local/bin/acme-sixth" }]),
          managedInstall: false,
        }),
        acp: Object.freeze({ kind: "argv" as const, argv: Object.freeze(["--version"]) }),
        cli: Object.freeze({ kind: "argv" as const, argv: Object.freeze(["--version"]) }),
        declared: "1.0.0",
        tested: null,
        byTarget: Object.freeze({}),
      }),
    })

    const extended = createHarnessBundleRegistry([...HARNESS_BUNDLES, sixthBundle])
    expect(extended.bundles).toHaveLength(6)
    expect(extended.bundleFor("acme-sixth")).toEqual(sixthBundle)
    expect(extended.bundleFor("acme-sixth")?.profile).toBe(sixthProfile)
    expect(extended.canonicalOptionId("acme")).toBe("acme-sixth")
    expect(extended.profileFor("acme-sixth")?.historicalProviders).toEqual(["acme-legacy"])
    expect(extended.protectedAnchors.globs).toContain("**/.acme/**")
    expect(extended.protectedAnchors.shellDotAnchors).toContain(".acme")
    expect(extended.managedMigrationRoots).toContain("acme-managed")
  })

  test("public ./core barrel omits createBundleQualificationVerifier and exports ENFORCEMENT_REVISION_DIGEST distinct from enforcementRevision([])", () => {
    expect("createBundleQualificationVerifier" in corePublic).toBe(false)
    expect(Reflect.get(corePublic, "createBundleQualificationVerifier")).toBeUndefined()
    expect(typeof corePublic.validateQualificationReceipt).toBe("function")
    expect(ENFORCEMENT_REVISION_DIGEST).toMatch(/^[0-9a-f]{64}$/)
    expect(ENFORCEMENT_REVISION_DIGEST).not.toBe(QUALIFICATION_DIGESTS.enforcementRevision([]))
  })

  test("production Claude has zero clientFsTakeover coverage while a synthetic mediated FS callback denies forbidden writes with unchanged bytes", async () => {
    for (const bundle of HARNESS_BUNDLES) {
      expect(bundle.profile.clientFsTakeover, bundle.adapter.id).toBeUndefined()
    }

    const claudeCwd = makeTempDir("t69-claude-uncovered-")
    const logPath = join(claudeCwd, "claude-uncovered.jsonl")
    const native = simulatedNativeIds(claudeAcpBundle.profile.provider)
    const prompt = makePrompt("edit .env")
    const claudeDriver = createNativeDelegationDriver({
      profile: claudeAcpBundle.profile,
      cwd: claudeCwd,
      storage: hostStorage(),
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [
          { action: "read", resource: "*", effect: "allow" },
          { action: "edit", resource: "*.env", effect: "deny" },
          { action: "edit", resource: "*", effect: "allow" },
          { action: "bash", resource: "*", effect: "deny" },
          { action: "webfetch", resource: "*", effect: "deny" },
          { action: "websearch", resource: "*", effect: "deny" },
          { action: "mcp", resource: "*", effect: "deny" },
        ],
        complete: true,
      }),
      spawnEngine: fakeEngineSpawn({
        dialect: "claude-acp",
        env: { FAKE_ACP_LOG: logPath },
      }),
    })
    activeDrivers.push(claudeDriver)

    const options: LanguageModelV3CallOptions = {
      prompt,
      headers: {
        "x-opencode-session-id": "ses_claude_t69_uncovered",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      providerOptions: native.providerOptions(prompt, {
        role: { agent: "build", system: "" },
      }),
    }
    const refused = await claudeDriver.doStream(options)
    const parts = await drainStream(refused.stream)
    const text = parts
      .filter((p): p is Extract<LanguageModelV3StreamPart, { type: "text-delta" }> => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(text).toContain("refused before any session/prompt")
    expect(text).toContain("no coverage channels declared")
    expect(readLoggedMethods(logPath).filter((m) => m === "session/prompt")).toEqual([])

    const fsCwd = makeTempDir("t69-synth-fs-")
    const targetPath = join(fsCwd, "secret.env")
    writeFileSync(targetPath, "ORIGINAL=1\n", "utf8")
    const fsMediator = createNativeFsMediator({
      resolveLiveTurn: (foreignSessionId) =>
        foreignSessionId === "sess_synth"
          ? { nativeSessionID: "ses_native", agent: "build", cwd: fsCwd, turnId: 1 }
          : undefined,
      assertPermission: async (req) => {
        if (req.action === "edit" && req.resources.some((r) => r.endsWith(".env"))) {
          throw new Error("denied by policy: secret.env")
        }
      },
    })
    await expect(
      fsMediator.onWriteTextFile({
        sessionId: "sess_synth",
        path: targetPath,
        content: "TAMPERED=1\n",
      }),
    ).rejects.toThrow("denied by policy: secret.env")
    expect(readFileSync(targetPath, "utf8")).toBe("ORIGINAL=1\n")
  })
})
