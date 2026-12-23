import { afterEach, describe, expect, test } from "bun:test"
import { testToken } from "./support/test-tokens"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { ForeignToolUpdate } from "../src/acp"
import { AcpError } from "../src/acp-types"
import type { DetachedSubagentWatcherOptions, DetachedSubagentWatcherPort } from "../src/core/detached-subagent-watcher"
import type { NativeSessionParentage } from "../src/core/permission-policy"
import type { HarnessEngine } from "../src/engine-port"
import { devinProfile, type HarnessProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import type { NativeForeignChildrenPort } from "../src/opencode/native-subagent-format"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  type CanonicalHarnessSession,
  type ForeignObservedChildBinding,
  type OwnedTrajectoryBinding,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { connectAdmissionEngine } from "../src/opencode/runtime/admission-engine"
import { emptySessionCatalog } from "../src/opencode/runtime/catalog-state"
import { recycleIdleDriverEngine } from "../src/opencode/runtime/engine-auth"
import { retryInvocation } from "../src/opencode/runtime/engine-retry"
import { subagentTrackerFor } from "../src/opencode/runtime/foreign-subagents"
import { ProviderRuntime, runtimeForDriver } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"

const dirs: string[] = []
const closers: Array<() => Promise<void>> = []
const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close().catch(() => {})))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const memoryStore = (): NativeDelegationStore & { readonly rows: Map<string, unknown> } => {
  const rows = new Map<string, unknown>()
  return { rows, get: async (key) => rows.get(key), set: async (key, value) => { rows.set(key, value) }, remove: async (key) => { rows.delete(key) } }
}

const allowAllScope = async () => ({
  kind: "resolved" as const, agent: "build", complete: true,
  rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
})
const rootParentage = async (): Promise<NativeSessionParentage> => ({ kind: "root" })
const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })
const authStateDoc = (state: "signed-in" | "signed-out", activeAccountId: string, authEpoch = 1) => ({
  v: 1, harness: "devin", state, recordedAt: "2026-12-06T00:00:00.000Z", authEpoch, activeAccountId,
})

type OptionSpec = {
  readonly id: string
  readonly name: string
  readonly category: "model" | "thought_level"
  readonly currentValue?: string
  readonly values: readonly string[]
}
const toCanonicalOption = (o: OptionSpec) => ({
  id: o.id, name: o.name, category: o.category, type: "select" as const,
  ...(o.currentValue === undefined ? {} : { currentValue: o.currentValue }),
  options: o.values.map((value) => ({ value, name: value })),
})
const modelOption = (currentValue: string, values: readonly string[]): OptionSpec => ({ id: "model", name: "Model", category: "model", currentValue, values })
const effortOption = (currentValue: string | undefined): OptionSpec => ({ id: "thought_level", name: "Thinking", category: "thought_level", currentValue, values: ["low", "medium", "high", "xhigh", "max"] })

const makeHarnessSession = (input: {
  readonly sessionId: string | (() => string)
  readonly configOptions: readonly OptionSpec[]
  readonly isAlive?: () => boolean
  readonly setConfigOption?: (configId: string, value: string) => Promise<unknown>
  readonly onNewSession?: () => void
  readonly onLoadSession?: (sessionId: string) => void
  readonly onPrompt?: (sessionId: string) => void
  readonly onClose?: () => void
}): CanonicalHarnessSession => {
  const nextId = () => (typeof input.sessionId === "function" ? input.sessionId() : input.sessionId)
  const modes = { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] }
  const engine: HarnessEngine = {
    get alive() { return input.isAlive?.() ?? true },
    newSession: async () => { input.onNewSession?.(); return { sessionId: nextId(), modes, configOptions: input.configOptions.map(toCanonicalOption) } },
    loadSession: async (sessionId) => { input.onLoadSession?.(sessionId); return { sessionId, modes, configOptions: input.configOptions.map(toCanonicalOption) } },
    prompt: async (sessionId) => { input.onPrompt?.(sessionId); return { stopReason: "end_turn" as const, text: "ok", thoughts: "" } },
    setConfigOption: async (_sid, configId, value) => (input.setConfigOption === undefined ? {} : input.setConfigOption(configId, String(value))),
    setMode: async () => ({}),
    cancel: async () => {},
    close: async () => input.onClose?.(),
  }
  return wrapV1HarnessEngine("devin", engine)
}

const stubWatcher = (): DetachedSubagentWatcherPort => ({
  track: () => {}, untrack: () => {}, hasPending: () => false, notifyTurnEnded: () => {}, pollNow: async () => {}, stop: () => {},
})
const foreignChildrenPort = (): NativeForeignChildrenPort => ({ create: async (input) => ({ id: input.id, parentID: input.parentID }), prompt: async () => ({}) })
const ambientSpawnEngine = async () => { throw new Error("spawnEngine is not used by these tests") }
const provisionalSubagentCall = (toolCallId: string): ForeignToolUpdate => ({ toolCallId, event: "call", name: "subagent", data: { rawInput: {} } })
const errorMessage = (parts: readonly LanguageModelV3StreamPart[]): string => {
  for (const part of parts) if (part.type === "error" && part.error instanceof Error) return part.error.message
  return ""
}
const runtimeOf = (driver: NativeDelegationDriver): ProviderRuntime => {
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) throw new Error("driver runtime was not registered")
  return runtime
}
const collectStream = async (
  driver: NativeDelegationDriver,
  request: {
    readonly sessionID: string
    readonly kind: "primary" | "child"
    readonly model: string
    readonly prompt: string | readonly LanguageModelV3Message[]
    readonly ids?: readonly string[]
    readonly history?: readonly { readonly id: string; readonly kind: "user" | "assistant"; readonly text: string }[]
  },
): Promise<readonly LanguageModelV3StreamPart[]> => {
  const stamp = simulatedNativeIds(devinProfile.provider)
  const messages = typeof request.prompt === "string" ? [userMsg(request.prompt)] : [...request.prompt]
  const baseStamp = stamp.stamp(messages, { role: { agent: "build", system: "" }, ...(request.ids === undefined ? {} : { ids: request.ids }) })
  const consumed = request.history === undefined
    ? baseStamp
    : { ...baseStamp, evidence: "verified" as const, history: request.history.map((h) => ({ id: h.id, kind: h.kind, text: h.text })) }
  const result = await driver.doStream({
    prompt: messages,
    headers: {
      "x-opencode-session-id": request.sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: request.kind,
      [NATIVE_DELEGATION_MODEL_HEADER]: request.model,
    },
    providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: consumed } },
  })
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of result.stream) {
    parts.push(part)
    if (part.type === "finish" || part.type === "error") break
  }
  return parts
}

describe("ADR-15D default-CLI runtime isolation", () => {
  test("a default-CLI mint on an already-running unisolated engine stays unstamped even when signed-in auth lands in store", async () => {
    const dir = scratchDir("wave3b-default-cli-")
    const store = memoryStore()
    const opened: Array<string | undefined> = []
    let mints = 0
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: store,
      spawnEngine: ambientSpawnEngine,
      openSession: async (input) => {
        opened.push(input.accountId)
        return makeHarnessSession({
          sessionId: () => (mints === 1 ? "devin-default-warm" : "devin-default-cli"),
          configOptions: [modelOption("swe-2-high", ["swe-2-high"])],
          onNewSession: () => {
            mints += 1
            if (mints === 2) store.rows.set("auth-state/devin", authStateDoc("signed-in", "acct-late-signin"))
          },
        })
      },
      roleScope: allowAllScope,
      sessionParentage: rootParentage,
    })
    closers.push(() => driver.close())

    expect(errorMessage(await collectStream(driver, { sessionID: "ses_default_warm", kind: "primary", model: "swe-2-high", prompt: "warm" }))).toBe("")
    const sessionID = "ses_default_cli_owner"
    const parts = await collectStream(driver, { sessionID, kind: "primary", model: "swe-2-high", prompt: "default CLI isolation" })

    expect(errorMessage(parts)).toBe("")
    expect(opened).toEqual([undefined])
    const runtime = runtimeOf(driver)
    expect(runtime.boundAccountId).toBeUndefined()
    expect(runtime.sessionAccountIds.has("devin-default-cli")).toBe(true)
    expect(runtime.sessionAccountIds.get("devin-default-cli")).toBeUndefined()
    const decoded = readSessionBindingDocument(store.rows.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
    expect(decoded.kind).toBe("ok")
    if (decoded.kind !== "ok") throw new Error("root binding was not persisted")
    expect(decoded.binding.foreignSessionID).toBe("devin-default-cli")
    expect("accountId" in decoded.binding).toBe(false)
  })

  test("a recorded default-CLI session outranks the ambient engine account for its detached watcher", () => {
    const OWNER = "ses_child_owner"
    const FOREIGN = "antigravity-child-1"
    const watch = (recorded: "absent" | "default" | string): string | undefined => {
      const seen: DetachedSubagentWatcherOptions[] = []
      const runtime = new ProviderRuntime({
        profile: antigravityProfile,
        cwd: scratchDir("wave3b-watcher-"),
        storage: memoryStore(),
        spawnEngine: ambientSpawnEngine,
        foreignChildren: foreignChildrenPort(),
        detachedChildWatcher: (options) => { seen.push(options); return stubWatcher() },
      })
      runtime.foreignToChild.set(FOREIGN, OWNER)
      runtime.boundAccountId = "acct-ambient"
      if (recorded !== "absent") runtime.sessionAccountIds.set(FOREIGN, recorded === "default" ? undefined : recorded)
      const tracker = subagentTrackerFor(runtime, OWNER, FOREIGN)
      expect(tracker).toBeDefined()
      tracker?.observe(provisionalSubagentCall(`call-${recorded}`), {})
      expect(seen).toHaveLength(1)
      return seen[0]?.accountId
    }
    expect(watch("default")).toBeUndefined()
    expect(watch("absent")).toBe("acct-ambient")
    expect(watch("acct-explicit")).toBe("acct-explicit")
  })

  test("connecting and reconnecting a bound explicit default-CLI session via resumeSession/prompt never recycles into requestedAccountId", async () => {
    const dir = scratchDir("wave3b-engine-account-")
    const opened: Array<string | undefined> = []
    const loaded: string[] = []
    const prompted: string[] = []
    let liveAlive = true
    let respawn1Alive = true
    const live = makeHarnessSession({ sessionId: "devin-live-default", configOptions: [modelOption("swe-2-high", ["swe-2-high"])], isAlive: () => liveAlive })
    const runtime = new ProviderRuntime({
      profile: devinProfile,
      cwd: dir,
      storage: memoryStore(),
      spawnEngine: ambientSpawnEngine,
      openSession: async (input) => {
        opened.push(input.accountId)
        const idx = opened.length
        return makeHarnessSession({
          sessionId: "devin-live-default",
          configOptions: [modelOption("swe-2-high", ["swe-2-high"])],
          isAlive: () => (idx === 1 ? respawn1Alive : true),
          onLoadSession: (sid) => loaded.push(sid),
          onPrompt: (sid) => prompted.push(sid),
        })
      },
    })
    runtime.session = live
    runtime.boundAccountId = undefined
    const bound = defaultCliChildBinding()
    const signal = new AbortController().signal
    const serving = await connectAdmissionEngine(runtime, {
      retry: retryInvocation(runtime, "ses_bound_default", signal),
      preparedLaunch: undefined,
      requestedAccountId: "acct-late-signin",
      parentage: { kind: "child", parentID: "ses_parent_bound" },
      signal,
      verifyServingPolicy: () => false,
      freshTrajectory: false,
      bound,
      childSessionID: "ses_bound_default",
      scope: { kind: "resolved", agent: "build", rules: [], complete: true },
      permissionSelection: { kind: "delegated", mode: "accept-edits", modeCandidates: ["accept-edits"], regime: "delegated" },
      scopedCoverage: (coverage) => coverage,
      cursor: { prior: bound },
    })
    expect(opened).toEqual([])
    expect(runtime.session).toBe(live)
    expect(runtime.boundAccountId).toBeUndefined()

    liveAlive = false
    await serving.session.resumeSession("ses_bound_default", "devin-live-default", dir)
    expect(opened).toEqual([undefined])
    expect(loaded).toEqual(["devin-live-default"])

    runtime.foreignToChild.set("devin-live-default", "ses_bound_default")
    respawn1Alive = false
    await serving.session.prompt("ses_bound_default", "devin-live-default", "continue")
    expect(opened).toEqual([undefined, undefined])
    expect(prompted).toEqual(["devin-live-default"])
    expect(runtime.boundAccountId).toBeUndefined()
  })

  test("driver recovery preserves default-CLI continuation, protects parent accounts from foreignExecuted/cross-harness rows, and resumes settled foreignExecuted children on activeAuthAccountId", async () => {
    const dir = scratchDir("wave3b-driver-isolation-")
    const store = memoryStore()
    store.rows.set("auth-state/devin", authStateDoc("signed-in", "acct-work"))
    store.rows.set(`${ROOT_BINDING_PREFIX}ses_default_bound`, {
      kind: "owned-trajectory",
      version: 1, harness: "devin", childSessionID: "ses_default_bound", foreignSessionID: "devin-default-bound",
      turn: 1, phase: "acknowledged", digest: "d1", foreignAck: { turn: 1, stopReason: "end_turn" }, consumedInputs: ["msg_t1"], creationAdmission: "admitted",
      creationCatalog: { source: "session/new", observedAt: "2026-12-06T00:00:00.000Z", model: "swe-2-high", choices: { model: ["swe-2-high"] } },
    } satisfies OwnedTrajectoryBinding)
    store.rows.set("bindings/ses_fsub_child", {
      kind: "foreign-observed-child",
      version: 1, harness: "devin", childSessionID: "ses_fsub_child", foreignSessionID: "devin-parent-work",
      turn: 0, phase: "bound", digest: "", foreignAck: null, foreignExecuted: true, consumedInputs: ["msg_replay_1"],
      foreignSubagent: { toolCallId: "tc-sub-1", parentSessionID: "ses_parent_work", foreignSessionId: "devin-parent-work", status: "idle", replayPromptId: "msg_replay_1" },
    } satisfies ForeignObservedChildBinding)
    store.rows.set(`${ROOT_BINDING_PREFIX}ses_cross_harness`, {
      kind: "owned-trajectory",
      version: 1, harness: "antigravity", childSessionID: "ses_cross_harness", foreignSessionID: "agy-foreign-other",
      turn: 1, phase: "acknowledged", digest: "agy-d", foreignAck: { turn: 1, stopReason: "end_turn" }, consumedInputs: ["msg_agy_1"], accountId: "acct-agy",
    } satisfies OwnedTrajectoryBinding)
    const opened: Array<string | undefined> = []
    const loaded: string[] = []
    const prompted: string[] = []
    const mintedIds = ["devin-parent-work", "devin-switched-from-agy", "devin-resumed-fsub"]
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: store,
      spawnEngine: ambientSpawnEngine,
      openSession: async (input) => {
        opened.push(input.accountId)
        return makeHarnessSession({
          sessionId: () => mintedIds.shift() ?? "devin-extra",
          configOptions: [modelOption("swe-2-high", ["swe-2-high"])],
          onLoadSession: (sid) => loaded.push(sid),
          onPrompt: (sid) => prompted.push(sid),
        })
      },
      roleScope: allowAllScope,
      sessionParentage: async (sessionID): Promise<NativeSessionParentage> =>
        sessionID === "ses_fsub_child" ? { kind: "child", parentID: "ses_parent_work" } : { kind: "root" },
    })
    closers.push(() => driver.close())

    expect(errorMessage(await collectStream(driver, { sessionID: "ses_parent_work", kind: "primary", model: "swe-2-high", prompt: "parent" }))).toBe("")
    const runtime = runtimeOf(driver)
    expect(opened).toEqual(["acct-work"])
    expect(runtime.sessionAccountIds.get("devin-parent-work")).toBe("acct-work")

    expect(errorMessage(await collectStream(driver, { sessionID: "ses_fsub_child", kind: "primary", model: "swe-2-high", prompt: "replay", ids: ["msg_replay_1"] }))).toBe("")
    expect(runtime.sessionAccountIds.get("devin-parent-work")).toBe("acct-work")

    expect(errorMessage(await collectStream(driver, {
      sessionID: "ses_cross_harness", kind: "primary", model: "swe-2-high",
      prompt: [userMsg("agy turn"), userMsg("switch to devin")], ids: ["msg_agy_1", "msg_devin_2"],
      history: [{ id: "msg_agy_1", kind: "user", text: "agy turn" }, { id: "msg_devin_2", kind: "user", text: "switch to devin" }],
    }))).toBe("")
    expect(runtime.sessionAccountIds.has("agy-foreign-other")).toBe(false)
    expect(runtime.sessionAccountIds.get("devin-switched-from-agy")).toBe("acct-work")

    expect(errorMessage(await collectStream(driver, {
      sessionID: "ses_fsub_child", kind: "primary", model: "swe-2-high",
      prompt: [userMsg("replay"), userMsg("independent follow-up")], ids: ["msg_replay_1", "msg_followup_2"],
      history: [{ id: "msg_replay_1", kind: "user", text: "replay" }, { id: "msg_followup_2", kind: "user", text: "independent follow-up" }],
    }))).toBe("")
    expect(opened).toEqual(["acct-work"])
    expect(runtime.sessionAccountIds.get("devin-parent-work")).toBe("acct-work")
    expect(runtime.sessionAccountIds.get("devin-resumed-fsub")).toBe("acct-work")
    const resumedRow = readSessionBindingDocument(store.rows.get("bindings/ses_fsub_child"))
    expect(resumedRow.kind).toBe("ok")
    if (resumedRow.kind !== "ok" || resumedRow.binding.kind !== "owned-trajectory") {
      throw new Error("resumed child owned-trajectory binding missing")
    }
    expect(resumedRow.binding.foreignSessionID).toBe("devin-resumed-fsub")
    expect(resumedRow.binding.accountId).toBe("acct-work")

    // ADR-18C A-1: continuing ses_default_bound while acct-work is active rotates fresh onto acct-work
    // when verified history is supplied; clearing active auth keeps default-CLI continuation on undefined.
    store.rows.delete("auth-state/devin")
    expect(errorMessage(await collectStream(driver, {
      sessionID: "ses_default_bound", kind: "primary", model: "swe-2-high",
      prompt: [userMsg("turn 1"), userMsg("turn 2")], ids: ["msg_t1", "msg_t2"],
    }))).toBe("")
    expect(opened).toEqual(["acct-work", undefined])
    expect(loaded).toEqual(["devin-default-bound"])
    expect(prompted).toContain("devin-default-bound")
    expect(runtime.sessionAccountIds.has("devin-default-bound")).toBe(true)
    expect(runtime.sessionAccountIds.get("devin-default-bound")).toBeUndefined()
  })

  test("a signed-out auth document never leaks its stale active account into a fresh spawn", async () => {
    const dir = scratchDir("wave3b-signed-out-")
    const store = memoryStore()
    store.rows.set("auth-state/devin", authStateDoc("signed-out", "acct-stale-signout"))
    const opened: Array<string | undefined> = []
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: store,
      spawnEngine: ambientSpawnEngine,
      openSession: async (input) => {
        opened.push(input.accountId)
        return makeHarnessSession({ sessionId: "devin-signed-out", configOptions: [modelOption("swe-2-high", ["swe-2-high"])] })
      },
      roleScope: allowAllScope,
      sessionParentage: rootParentage,
    })
    closers.push(() => driver.close())

    expect(errorMessage(await collectStream(driver, { sessionID: "ses_signed_out_owner", kind: "primary", model: "swe-2-high", prompt: "signed-out owner" }))).toBe("")
    expect(opened).toEqual([undefined])
  })

  test("recycling an idle driver engine clears catalogs, epoch, and account binding synchronously before closing MCP bridges", async () => {
    const runtime = new ProviderRuntime({
      profile: devinProfile,
      cwd: scratchDir("wave3b-recycle-"),
      storage: memoryStore(),
      spawnEngine: ambientSpawnEngine,
    })
    let bridgesClosed = 0
    let sessionClosed = 0
    let catalogSizeDuringBridgeClose = -1
    let boundEpochDuringBridgeClose = -1
    runtime.session = makeHarnessSession({
      sessionId: "devin-recycle",
      configOptions: [modelOption("swe-2-high", ["swe-2-high"])],
      onClose: () => { sessionClosed += 1 },
    })
    runtime.boundAccountId = "acct_recycle"
    runtime.knownAuthEpoch = 3
    runtime.boundAuthEpoch = 1
    runtime.pendingAuthRecycle = true
    runtime.attached = new Set(["devin-recycle"])
    runtime.sessionCatalogs.set("devin-recycle", emptySessionCatalog())
    runtime.mcpBridges.set("ses_recycle", {
      url: "http://127.0.0.1:1/mcp",
      port: 1,
      token: testToken("test", "-token"),
      mcpServerEntry: { type: "http", name: "hmoc-test", url: "http://127.0.0.1:1/mcp" },
      close: async () => {
        catalogSizeDuringBridgeClose = runtime.sessionCatalogs.size
        boundEpochDuringBridgeClose = runtime.boundAuthEpoch
        bridgesClosed += 1
      },
    })

    await recycleIdleDriverEngine(runtime)

    expect(sessionClosed).toBe(1)
    expect(bridgesClosed).toBe(1)
    expect(catalogSizeDuringBridgeClose).toBe(0)
    expect(boundEpochDuringBridgeClose).toBe(3)
    expect(runtime.boundAccountId).toBeUndefined()
    expect(runtime.session).toBeUndefined()
    expect(runtime.attached.size).toBe(0)
    expect(runtime.mcpBridges.size).toBe(0)
  })
})

describe("Rev-W4B quota-failover rollback failure", () => {
  test("a failed init-failover rollback evicts the half-switched session and preserves the reason", async () => {
    const dir = scratchDir("wave3b-rollback-")
    const store = memoryStore()
    const profile: HarnessProfile = { ...devinProfile, subagentQuotaFailover: "model-beta#xhigh" }
    const events: Array<Record<string, unknown>> = []
    const driver = createNativeDelegationDriver({
      profile,
      cwd: dir,
      storage: store,
      spawnEngine: ambientSpawnEngine,
      bridgeJournal: (entry) => events.push(entry),
      openSession: async (input) => {
        expect(input.accountId).toBeUndefined()
        return makeHarnessSession({
          sessionId: "devin-rollback-foreign",
          configOptions: [modelOption("model-beta", ["model-alpha", "model-beta"]), effortOption(undefined)],
          setConfigOption: async (configId, value) => {
            if (configId === "model" && value === "model-alpha") {
              throw AcpError.fromQuotaStopReason(`quota exhausted for ${value}`, devinProfile.dialect)
            }
            return {}
          },
        })
      },
      roleScope: allowAllScope,
      sessionParentage: async (sessionID): Promise<NativeSessionParentage> =>
        sessionID === "ses_rollback_child" ? { kind: "child", parentID: "ses_rollback_parent" } : { kind: "root" },
    })
    closers.push(() => driver.close())

    const parts = await collectStream(driver, { sessionID: "ses_rollback_child", kind: "primary", model: "model-alpha", prompt: "rollback failure child" })
    const errorPart = parts.find((part) => part.type === "error")
    expect(errorPart?.type).toBe("error")
    if (errorPart?.type !== "error" || !(errorPart.error instanceof Error)) throw new Error("expected error stream part")
    expect(errorPart.error.message).toContain("could not restore its prior model/effort")
    expect(errorPart.error.message).toContain("failed creation admission")
    expect(errorPart.error.cause).toBeInstanceOf(AcpError)

    const eviction = events.find((entry) => entry["event"] === "evicted-failed-init-session")
    expect(eviction).toBeDefined()
    expect(eviction?.["session"]).toBe("ses_rollback_child")
    expect(eviction?.["foreignSession"]).toBe("devin-rollback-foreign")
    expect(events.some((entry) => entry["event"] === "evicted-switch-candidate")).toBe(false)

    const runtime = runtimeOf(driver)
    expect(runtime.attached.has("devin-rollback-foreign")).toBe(false)
    expect(runtime.foreignToChild.has("devin-rollback-foreign")).toBe(false)
    expect(runtime.sessionAccountIds.has("devin-rollback-foreign")).toBe(false)

    const decoded = readSessionBindingDocument(store.rows.get("bindings/ses_rollback_child"))
    expect(decoded.kind).toBe("ok")
    if (decoded.kind !== "ok" || decoded.binding.kind !== "owned-trajectory") {
      throw new Error("child owned-trajectory binding was not persisted")
    }
    expect(decoded.binding.creationRefusal).toContain("failover rollback failed")
    expect(decoded.binding.foreignSessionID).toBe("devin-rollback-foreign")
  })
})

const defaultCliChildBinding = (): OwnedTrajectoryBinding => ({
  kind: "owned-trajectory",
  version: 1, harness: "devin", childSessionID: "ses_bound_default", foreignSessionID: "devin-live-default",
  turn: 1, phase: "bound", digest: "default-cli-binding-digest", foreignAck: null, accountId: undefined,
})
