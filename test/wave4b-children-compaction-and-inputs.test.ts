import { afterEach, describe, expect, test } from "bun:test"
import type { DetachedSubagentOutcome, DetachedSubagentWatcherEvent, DetachedSubagentWatcherFactory, DetachedSubagentWatcherPort } from "../src/core/detached-subagent-watcher"
import { claudeAcpProfile, devinProfile, type HarnessProfile } from "../src/harness-profile"
import { AcpError, type ConfigOption } from "../src/acp-types"
import type { CanonicalConfigOption, CanonicalSetConfigOptionRequest } from "../src/protocol/canonical"
import type { ConfigWriteContext } from "../src/core/harness-session"
import type { RuntimeServingSession } from "../src/opencode/runtime/engine-session"
import type { Turn } from "../src/opencode/runtime/turn-stream"
import type { CanonicalHarnessSession, NativeDelegationStore, OwnedTrajectoryBinding } from "../src/opencode/provider-types"
import { createNativeDelegationDriver } from "../src/opencode/provider-adapter"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { runSyncedCompaction } from "../src/opencode/runtime/compaction-sync"
import { failoverInitOnQuota } from "../src/opencode/runtime/quota-failover"
import { settleTurn, type TurnStreamState } from "../src/opencode/runtime/turn-settlement"
import { createNativeObservations } from "../src/opencode/native-observations"
import { retryInvocation } from "../src/opencode/runtime/engine-retry"
import { learnSessionCatalog } from "../src/acp-session-catalog"
import { createForeignSubagentReplayRegistry, type ForeignSubagentReplayRegistry } from "../src/opencode/foreign-subagent-replay"
import { createHostPermissionBridge, HMOC_GATE_ID_META, type HostPermissionPort } from "../src/opencode/host-permission"
import { classifyDivergence, planSeed } from "../src/opencode/inputs/delivery"
import { projectHistory } from "../src/opencode/inputs/history"
import type { ConsumedRow, ConsumedStamp, HistoryRow } from "../src/opencode/inputs/wire-text"
import {
  createForeignSubagentTracker,
  foreignChildDigest,
  foreignChildSessionID,
  type ForeignSubagentTracker,
  type ForeignSubagentTrackerDeps,
} from "../src/opencode/native-subagent-children"

const OWNER = "ses_root"
const FOREIGN = "devin-foreign"

interface TrackerFixture {
  readonly tracker: ForeignSubagentTracker
  readonly replay: ForeignSubagentReplayRegistry
  readonly close: () => Promise<void>
}

const fixtures: TrackerFixture[] = []

const makeTracker = (detachedChildWatcher?: DetachedSubagentWatcherFactory): TrackerFixture => {
  const replay = createForeignSubagentReplayRegistry({ unattachedTimeoutMs: 60_000 })
  const deps: ForeignSubagentTrackerDeps = {
    port: {
      create: async (input) => ({
        id: input.id,
        parentID: input.parentID,
        metadata: input.metadata,
      }),
      prompt: async () => undefined,
    },
    profile: devinProfile,
    storage: { get: async () => undefined },
    journal: () => undefined,
    read: () => ({ kind: "absent" }),
    persist: async (_key, mutation) => {
      mutation({ kind: "absent" })
    },
    bindingKey: (childID) => `bindings/${childID}`,
    replay,
    ...(detachedChildWatcher === undefined ? {} : { detachedChildWatcher }),
  }
  const fixture: TrackerFixture = {
    tracker: createForeignSubagentTracker(OWNER, FOREIGN, deps),
    replay,
    close: async () => { await replay.disposeAll() },
  }
  fixtures.push(fixture)
  return fixture
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close()
})

const startChild = (fixture: TrackerFixture, toolCallId: string, agentId: string, background = false): void => {
  fixture.tracker.observeLifecycleEvent?.(
    { subagentStarted: { agentId, ...(background ? { isBackground: true } : {}) } },
    { toolCallId },
  )
}

const outcomeState = (outcome: DetachedSubagentOutcome): string => outcome.state

const deferred = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
  let resolve!: () => void
  return { promise: new Promise<void>((settle) => { resolve = settle }), resolve: () => resolve() }
}

const until = async (check: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 50 && !check(); attempt++) await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  if (!check()) throw new Error("condition did not settle")
}

const memoryStore = (): NativeDelegationStore & { readonly items: Map<string, unknown> } => {
  const items = new Map<string, unknown>()
  return { items, get: async (key) => items.get(key), set: async (key, value) => { items.set(key, value) }, remove: async (key) => { items.delete(key) } }
}

const driverFor = (profile: HarnessProfile) => {
  const storage = memoryStore()
  const driver = createNativeDelegationDriver({ profile, cwd: process.cwd(), storage, spawnEngine: async () => { throw new Error("engine spawn is outside this fixture") } })
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) throw new Error("expected a registered provider runtime")
  return { driver, runtime, storage }
}

const bindingFor = (harness: string, foreignSessionID: string): OwnedTrajectoryBinding => ({
  kind: "owned-trajectory",
  version: 1, harness, childSessionID: "ses_child", foreignSessionID, turn: 1, phase: "acknowledged", digest: "digest-1",
  foreignAck: { turn: 0, stopReason: "end_turn" },
})

const configOptions = (model: string, thinking: string): readonly ConfigOption[] => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: "claude-prior", name: "claude-prior" }, { value: "claude-failover", name: "claude-failover" }] },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: thinking, options: [{ value: "high", name: "high" }, { value: "low", name: "low" }] },
]

type TestConfigOption = CanonicalConfigOption & { readonly id: string }

const canonicalOptions = (model: string, thinking: string): readonly TestConfigOption[] => [
  { id: "model", configId: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: "claude-prior", name: "claude-prior" }, { value: "claude-failover", name: "claude-failover" }] },
  { id: "effort", configId: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: thinking, options: [{ value: "high", name: "high" }, { value: "low", name: "low" }] },
]

type CompactableSession = CanonicalHarnessSession & { readonly client: CanonicalHarnessSession["client"] & { readonly compactSession: (sessionID: string, signal: AbortSignal) => Promise<unknown> } }

const fakeCompactionSession = (run: () => Promise<unknown>): CompactableSession => ({
  alive: true,
  capabilities: { initialized: { agentCapabilities: { compaction: true } } },
  close: async () => undefined,
  client: {
    newSession: async () => { throw new Error("unused") }, resumeSession: async () => { throw new Error("unused") }, prompt: async () => { throw new Error("unused") },
    nextUpdate: async () => { throw new Error("unused") }, settleTurn: async () => ({ state: "idle", stopReason: "end_turn" }), cancelSession: async () => undefined,
    setConfigOption: async () => { throw new Error("unused") }, close: async () => undefined, compactSession: async () => run(),
  },
})

const servingSession = (setConfigOption: RuntimeServingSession["setConfigOption"]): RuntimeServingSession => ({
  alive: true, provenance: undefined, capabilities: {}, newSession: async () => { throw new Error("unused") },
  resumeSession: async () => { throw new Error("unused") }, setConfigOption, prompt: async () => { throw new Error("unused") },
  cancelSession: async () => undefined, close: async () => undefined,
})

const configWriter = (state: { model: string; thinking: string }, behaviour: { readonly reject?: string; readonly ignore?: string } = {}) => {
  const writes: string[] = []
  const setConfigOption = async (_hostSessionId: string, request: CanonicalSetConfigOptionRequest, context?: ConfigWriteContext): Promise<readonly CanonicalConfigOption[]> => {
    const value = typeof request.value === "string" ? request.value : ""
    writes.push(`${request.configId}=${value}`)
    if (value === behaviour.reject) throw new Error(`rejected ${request.configId} write`)
    if (value !== behaviour.ignore && request.configId === "model") state.model = value
    else if (value !== behaviour.ignore) state.thinking = value
    const response = { configOptions: canonicalOptions(state.model, state.thinking) }
    context?.observe?.(response)
    return response.configOptions
  }
  return { writes, setConfigOption }
}

const turnFor = (runtime: ReturnType<typeof driverFor>["runtime"], foreignSessionID: string, session: RuntimeServingSession): Turn => {
  const sent = bindingFor(devinProfile.id, foreignSessionID)
  return {
    session, hostSessionId: "ses_host", key: "bindings/ses_child", parentage: "child", cursor: { prior: undefined },
    childSessionID: "ses_child", roleAgent: "build", sourceMessageID: "msg_parent", sent, prior: { ...sent, turn: 0 },
    text: "working", retry: retryInvocation(runtime, "ses_child", new AbortController().signal), claim: "claim-1",
  }
}

const settlementState = (): TurnStreamState => ({
  clientCancelled: true, preemptedForSteer: false, cancelTimedOut: false,
  usage: { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } },
  reachabilityDenials: 0, producedText: false,
  turnText: "", bridgeTurnDone: false, thoughtChunks: 0, thoughtChars: 0, blockSeq: 0, bridgeHeldJournaled: false, live: false, controller: undefined,
})

describe("ADR-15A child settlement", () => {
  test("a user abort settles the child as cancelled and reports it through the held sink", async () => {
    const fixture = makeTracker()
    const held: { readonly id: string; readonly outcome: DetachedSubagentOutcome }[] = []
    fixture.tracker.bindHeldSink?.((id, outcome) => { held.push({ id, outcome }) })
    startChild(fixture, "call-abort", "agent-abort")
    await fixture.tracker.drain()

    const childSessionId = foreignChildSessionID(foreignChildDigest(OWNER, FOREIGN, "call-abort"))
    const channel = fixture.replay.get(childSessionId)
    if (channel === undefined) throw new Error("expected a registered replay channel")
    const controller = new AbortController()
    channel.attach(controller.signal, { onDrained: () => undefined })
    controller.abort()

    expect(held.map((entry) => entry.id)).toEqual(["call-abort"])
    expect(outcomeState(held[0]!.outcome)).toBe("cancelled")
    expect(fixture.tracker.heldOutcome?.("call-abort", false)).toMatchObject({ state: "cancelled" })
  })

  test("flush() keeps NBR-07 error settlement while a cancelled turn reports cancelled", () => {
    const aborted = makeTracker()
    startChild(aborted, "call-a", "agent-a")
    aborted.tracker.flush()
    expect(aborted.tracker.heldOutcome?.("call-a", false)).toMatchObject({ state: "error" })

    const cancelled = makeTracker()
    startChild(cancelled, "call-b", "agent-b")
    cancelled.tracker.flush({ cancelled: true })
    expect(cancelled.tracker.heldOutcome?.("call-b", false)).toMatchObject({ state: "cancelled" })
  })

  test("a trailing drain after flush does not poll the detached watcher again", async () => {
    let polls = 0
    const watcherFactory: DetachedSubagentWatcherFactory = (): DetachedSubagentWatcherPort => ({
      track: () => undefined,
      untrack: () => undefined,
      pollNow: async () => { polls++ },
      hasPending: () => true,
      notifyTurnEnded: () => undefined,
      stop: () => undefined,
    })
    const fixture = makeTracker(watcherFactory)
    fixture.tracker.observe({
      event: "call",
      toolCallId: "call-detach",
      name: "run_subagent",
      status: "running",
      data: { status: "running", rawInput: { prompt: "inspect" } },
    }, {})
    startChild(fixture, "call-live", "agent-live", true)

    await fixture.tracker.drain()
    expect(polls).toBe(1)
    fixture.tracker.flush()
    await fixture.tracker.drain({ poll: false })
    expect(polls).toBe(1)
    expect(fixture.tracker.heldOutcome?.("call-live", false)).toMatchObject({ state: "running" })
  })
})

const stampOf = (rows: readonly ConsumedRow[], history: readonly HistoryRow[]): ConsumedStamp => ({
  v: 1,
  rows,
  system: [],
  role: { agent: "build", system: "", updates: [] },
  evidence: "verified",
  history,
})

const row = (id: string, kind: ConsumedRow["kind"], text: string): ConsumedRow => ({ id, kind, text })

describe("host permission release custody", () => {
  test("a user reply during custody inspection never triggers a duplicate reject", async () => {
    let rejectAssert: (() => void) | undefined
    let metadata: Record<string, unknown> | undefined
    let releaseList: (() => void) | undefined
    const replies: string[] = []
    const port: HostPermissionPort = {
      assert: async (input) => {
        metadata = input.metadata
        await new Promise<void>((resolve) => { rejectAssert = resolve })
      },
      reply: async (input) => {
        replies.push(input.decision)
      },
      list: async () => {
        await new Promise<void>((resolve) => { releaseList = resolve })
        return [{ id: "per_host_race", sessionID: "ses_child" }]
      },
    }
    const bridge = createHostPermissionBridge(port)
    const answer = bridge.ask({ id: "per_race", sessionID: "ses_child", action: "read", resources: ["/workspace/a.ts"] })
    await Promise.resolve()
    const gateId = metadata?.[HMOC_GATE_ID_META]
    if (typeof gateId !== "string") throw new Error("expected a gate id in the assert metadata")

    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_race", gateId })
    const releasing = bridge.reject({ sessionID: "ses_child", requestID: "per_race" })
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_race", reply: "once", origin: "user" })
    if (releaseList === undefined) throw new Error("expected custody inspection to await the listed cards")
    releaseList()
    await releasing

    if (rejectAssert === undefined) throw new Error("expected the host assert to be pending")
    rejectAssert()
    expect(await answer).toMatchObject({ kind: "decided", effect: "allow", reply: "once", source: "user" })
    expect(replies).toEqual([])
  })
})

describe("symmetric history projection", () => {
  test("unmodeled media renders a placeholder instead of vanishing from the transcript", () => {
    const projected = projectHistory([
      {
        id: "msg_media",
        type: "user",
        content: [{ type: "media", media: { mediaType: "application/x-custom" }, filename: "blob.bin" }],
      },
    ])
    expect(projected).toEqual([{ id: "msg_media", kind: "user", text: "[media application/x-custom blob.bin]" }])
  })
})

describe("host-context projection is not a user turn", () => {
  test("a projected host-context row does not stop catch-up before the assistant answer", () => {
    const history: HistoryRow[] = [
      { id: "msg_u1", kind: "user", text: "u1" },
      { id: "msg_host", kind: "user", text: "host context" },
      { id: "msg_a1", kind: "assistant", text: "answer" },
      { id: "msg_u2", kind: "user", text: "u2" },
    ]
    const stamp = stampOf(
      [
        row("msg_u1", "user", "u1"),
        row("msg_host", "other", "host context"),
        row("msg_a1", "other", "answer"),
        row("msg_u2", "user", "u2"),
      ],
      history,
    )
    const divergence = classifyDivergence({
      stamp,
      delivered: [],
      caughtUp: new Set<string>(),
    })
    if (divergence.kind !== "classified") throw new Error(`expected a classified divergence, received ${divergence.kind}`)
    expect(divergence.catchUpIds).toEqual(["msg_u1"])
    expect(divergence.catchUp.map((entry) => entry.id)).toEqual(["msg_u1", "msg_a1"])
  })

  test("seed latest skips a non-deliverable row that projects as a user turn", () => {
    const history: HistoryRow[] = [
      { id: "msg_user", kind: "user", text: "question" },
      { id: "msg_host", kind: "user", text: "host context" },
    ]
    const stamp = stampOf(
      [row("msg_user", "user", "question"), row("msg_host", "other", "host context")],
      history,
    )
    const plan = planSeed({
      stamp,
      prompt: [
        { role: "user", text: "question" },
        { role: "user", text: "host context" },
      ],
      priorCursor: [],
    })
    if (plan.kind !== "deliver") throw new Error(`expected a deliver plan, received ${plan.kind}`)
    const envelope = /<native-delivery>\n(.*)\n<\/native-delivery>/s.exec(plan.text)
    if (envelope === null) throw new Error("expected a native-delivery envelope")
    const body: unknown = JSON.parse(envelope[1]!)
    expect(body).toMatchObject({ latest: "msg_user" })
  })

  test("seed latest skips a host-notice row that projects as a user turn", () => {
    const history: HistoryRow[] = [
      { id: "msg_user", kind: "user", text: "question" },
      { id: "msg_notice", kind: "user", text: "<system-reminder>host context</system-reminder>" },
    ]
    const stamp = stampOf([row("msg_user", "user", "question")], history)
    const plan = planSeed({ stamp, prompt: [{ role: "user", text: "question" }], priorCursor: [] })
    if (plan.kind !== "deliver") throw new Error(`expected a deliver plan, received ${plan.kind}`)
    const envelope = /<native-delivery>\n(.*)\n<\/native-delivery>/s.exec(plan.text)
    if (envelope === null) throw new Error("expected a native-delivery envelope")
    const body: unknown = JSON.parse(envelope[1]!)
    expect(body).toMatchObject({ latest: "msg_user" })
  })
})

describe("wave4b remediation", () => {
  test("synced compaction claims the slots before dispatch and strips pendingCompaction", async () => {
    const { driver, runtime, storage } = driverFor(devinProfile)
    const foreign = "ses_foreign_compact"
    storage.items.set("root-bindings/ses_child", {
      ...bindingFor(devinProfile.id, foreign),
      pendingCompaction: { summary: "old", recordedAt: new Date(0).toISOString() },
    })
    runtime.attached.add(foreign)
    runtime.foreignToChild.set(foreign, "ses_child")
    const rpc = deferred()
    let claimedAtDispatch = false
    runtime.session = fakeCompactionSession(() => {
      claimedAtDispatch = runtime.compactionLocks.has(foreign) && runtime.inFlight.has("ses_child")
      return rpc.promise
    })
    const first = runSyncedCompaction(driver, { sessionID: "ses_child", pendingInputs: [] })
    await until(() => runtime.compactionLocks.has(foreign))
    expect(claimedAtDispatch).toBe(true)
    expect(runtime.inFlight.has("ses_child")).toBe(true)
    expect(runtime.settlingTurns.has("ses_child")).toBe(true)
    const rejected = await runSyncedCompaction(driver, { sessionID: "ses_child", pendingInputs: [] })
    expect(rejected.kind).toBe("fallback")
    runtime.compactionWaiters.get(foreign)?.onCompactionUpdate({ sessionUpdate: "compaction_update", status: "completed", summary: "synced summary" })
    rpc.resolve()
    const synced = await first
    if (synced.kind !== "synced") throw new Error(`expected a synced compaction, received ${synced.kind}`)
    expect(synced.result).toMatchObject({ summary: "synced summary" })
    expect(runtime.compactionLocks.has(foreign)).toBe(false)
    const persisted = storage.items.get("root-bindings/ses_child")
    if (persisted === null || typeof persisted !== "object" || !("foreignAck" in persisted)) throw new Error("expected a persisted binding")
    expect("pendingCompaction" in persisted).toBe(false)
    expect(persisted.foreignAck).toMatchObject({ stopReason: "compacted" })
  })

  test("failover rolls back a confirmed model write when the effort write fails", async () => {
    const rejected = await failoverFixture({ reject: "low" })
    expect(rejected.result.kind).toBe("not-applicable")
    expect(rejected.writer.writes).toEqual(["model=claude-failover", "effort=low", "model=claude-prior"])
    expect(rejected.partials).toEqual([])
    expect(rejected.runtime.sessionCatalogs.get("claude-foreign")?.model?.currentValue).toBe("claude-prior")

    const misconfirmed = await failoverFixture({ ignore: "low" })
    expect(misconfirmed.result.kind).toBe("not-applicable")
    expect(misconfirmed.partials).toEqual([])
    expect(misconfirmed.writer.writes).toContain("model=claude-prior")
  })

  test("a failed rollback reports rollback-failed and forwards the buffered partial", async () => {
    const failed = await failoverFixture({ ignore: "low", reject: "claude-prior" })
    expect(failed.result).toMatchObject({ kind: "rollback-failed" })
    expect(failed.partials).toHaveLength(1)
    expect(failed.partials[0]).toMatchObject({ model: "claude-failover", receipts: { thinking: expect.anything() } })
  })

  test("settlement polls the watcher once around flush", async () => {
    let polls = 0
    const fixture = makeTracker((): DetachedSubagentWatcherPort => ({ track: () => undefined, untrack: () => undefined, pollNow: async () => { polls++ }, hasPending: () => true, notifyTurnEnded: () => undefined, stop: () => undefined }))
    fixture.tracker.observe({ event: "call", toolCallId: "swarm-boot", name: "run_subagent", status: "running", data: { status: "running", rawInput: { prompt: "inspect" } } }, {})
    startChild(fixture, "call-fg", "agent-fg")
    startChild(fixture, "call-bg", "agent-bg", true)
    const { runtime } = driverFor(devinProfile)
    const foreign = "ses_foreign_settle"
    const turn = turnFor(runtime, foreign, servingSession(async () => { throw new Error("unused") }))
    await settleTurn(runtime, {
      disarmForeignTurn: () => undefined,
      foreignSubagents: fixture.tracker,
      turn,
      streamState: settlementState(),
      observations: createNativeObservations({ identity: { childSessionID: "ses_child", foreignSessionID: foreign, turn: 1 }, profile: devinProfile }),
      turnOutcomeNotes: [],
      onAbort: () => undefined,
      emit: () => undefined,
      collectOutcomeNote: () => undefined,
      enqueue: () => undefined,
      closeBlock: () => undefined,
      settleHeldFence: () => undefined,
      closeBlocks: () => undefined,
    }, undefined, new Error("stream failed"))
    expect(polls).toBe(1)
    expect(fixture.tracker.heldOutcome?.("call-fg", false)).toMatchObject({ state: "cancelled" })
  })

  test("aborting one sibling does not emit the swarm held sink early", async () => {
    let callbacks: Parameters<DetachedSubagentWatcherFactory>[0] | undefined
    const fixture = makeTracker((options) => {
      callbacks = options
      return { track: () => undefined, untrack: () => undefined, pollNow: async () => undefined, hasPending: () => false, notifyTurnEnded: () => undefined, stop: () => undefined }
    })
    fixture.tracker.observe({ event: "call", toolCallId: "swarm-boot", name: "run_subagent", status: "running", data: { status: "running", rawInput: { prompt: "swarm" } } }, {})
    if (callbacks === undefined) throw new Error("expected a detached watcher factory")
    callbacks.onEvent({ kind: "correlated", effectiveToolCallId: "call-a", sourceToolCallId: "swarm-boot", childId: "child-a" })
    callbacks.onEvent({ kind: "correlated", effectiveToolCallId: "call-b", sourceToolCallId: "swarm-boot", childId: "child-b" })
    await fixture.tracker.drain()
    const held: DetachedSubagentOutcome[] = []
    fixture.tracker.bindHeldSink?.((_id, outcome) => { held.push(outcome) })
    const channel = fixture.replay.get(foreignChildSessionID(foreignChildDigest(OWNER, FOREIGN, "call-a")))
    if (channel === undefined) throw new Error("expected a replay channel for the first sibling")
    const controller = new AbortController()
    channel.attach(controller.signal, { onDrained: () => undefined })
    controller.abort()
    expect(held).toHaveLength(0)
    callbacks.onEvent({ kind: "completed", childId: "child-b", state: "completed", summary: "done" })
    expect(held).toHaveLength(1)
    expect(held[0]).toMatchObject({ state: "cancelled" })
  })

  test("empty media mime is invalid and an empty filename leaves no trailing space", () => {
    expect(projectHistory([
      { id: "msg_empty_mime", type: "user", content: [{ type: "media", media: { mediaType: "" }, filename: "blob.bin" }] },
    ])).toBe("invalid")
    expect(projectHistory([
      { id: "msg_empty_name", type: "user", content: [{ type: "media", media: { mediaType: "application/x-custom" }, filename: "" }] },
    ])).toEqual([{ id: "msg_empty_name", kind: "user", text: "[media application/x-custom]" }])
  })
})

const failoverProfile: HarnessProfile = { ...claudeAcpProfile, subagentQuotaFailover: "claude-failover#low" }

const failoverFixture = async (behaviour: { readonly reject?: string; readonly ignore?: string }) => {
  const { runtime } = driverFor(failoverProfile)
  const foreign = "claude-foreign"
  runtime.sessionCatalogs.set(foreign, learnSessionCatalog({ configOptions: configOptions("claude-prior", "high") }, failoverProfile))
  const writer = configWriter({ model: "claude-prior", thinking: "high" }, behaviour)
  const partials: NonNullable<OwnedTrajectoryBinding["creationApplied"]>[] = []
  const result = await failoverInitOnQuota(runtime, {
    session: servingSession(writer.setConfigOption), hostSessionId: "ses_host", foreignSessionID: foreign, childSessionID: "ses_child",
    targetKey: "bindings/ses_child", parentage: "child", requestedModel: "claude-prior", explicitModel: undefined,
    error: AcpError.fromQuotaStopReason("quota_exhausted", failoverProfile.dialect), prefetchedCreationPolicy: undefined, requestTag: "wave4b",
    onPartialApplied: async (partial) => { partials.push(partial) },
  })
  return { runtime, writer, partials, result }
}
