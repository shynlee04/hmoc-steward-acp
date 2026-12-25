import { afterEach, describe, expect, test } from "bun:test"
import { parseDurableSeq, transitionInterruptSequence } from "../src/core/interrupt-sequencer"
import { createDispatchCell, type DispatchCellDeps } from "../src/delegation/dispatch-cell"
import { createInboxSteerState, handleInboxSteerEvent } from "../src/delegation/inbox-steering"
import { createMountedEventHandler } from "../src/delegation/mounted-events"
import { createStewardExecutionTracker, stewardExecutionTrackerFor } from "../src/delegation/steward-execution-tracker"
import {
  createNativeDelegationDriver,
  type NativeDelegationDriver,
} from "../src/opencode/provider-adapter"
import { readSessionBindingDocument } from "../src/opencode/runtime/binding-format"
import { sessionOwnershipRegistryFor } from "../src/opencode/runtime/session-ownership"
import {
  collectStream,
  createGatedStorage,
  createScriptedOpenSession,
  deferred,
  PLAN_16_PROVIDER_ROWS,
  primaryCall,
  userMsg,
} from "./support/acp-v2-71-barriers"
import { rootParentage } from "./support/parentage"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
})

const makeStubDriver = (provider: string, onInterrupt: (sid: string) => void): NativeDelegationDriver => ({
  specificationVersion: "v3",
  provider,
  modelId: "swe-2-high",
  supportedUrls: {},
  doStream: async () => { throw new Error("unused") },
  doGenerate: async () => { throw new Error("unused") },
  hostPermissionReply: () => {},
  interruptSession: async (sid) => { onInterrupt(sid) },
  inFlightClaim: () => "executing",
  preemptTurn: async () => {},
  retire: async () => {},
  isIdle: () => false,
  ownsChild: () => true,
  childState: async () => "busy",
  childInspection: async () => ({ kind: "unbound" }),
  childCheckpoint: async () => ({ kind: "unbound" }),
  dropPermissionReplies: () => {},
  close: async () => {},
})

describe("ACP-V2-71 S4 & S6: Process-global durableSeq interrupt sequencer and stale steer preservation", () => {
  test("S4 core decoder: distinguishes missing (absent) from every invalid explicit durable.seq value", () => {
    expect(parseDurableSeq({})).toEqual({ kind: "absent" })
    expect(parseDurableSeq({ durable: {} })).toEqual({ kind: "absent" })
    expect(parseDurableSeq({ durable: { seq: 0 } })).toEqual({ kind: "valid", seq: 0 })
    expect(parseDurableSeq({ durable: { seq: 11 } })).toEqual({ kind: "valid", seq: 11 })

    const invalidInputs: readonly unknown[] = [
      null,
      "not-an-object",
      { durable: null },
      { durable: "bad" },
      { durable: { seq: undefined } },
      { durable: { seq: null } },
      { durable: { seq: "12" } },
      { durable: { seq: -1 } },
      { durable: { seq: 1.5 } },
      { durable: { seq: Number.MAX_SAFE_INTEGER + 1 } },
      { durable: { seq: Number.NaN } },
      { durable: { seq: Number.POSITIVE_INFINITY } },
    ]
    for (const raw of invalidInputs) {
      expect(parseDurableSeq(raw), `expected invalid for ${String(raw)}`).toEqual({ kind: "invalid" })
    }

    // Pure transition: absent never mutates watermark and never authorizes durable interrupt; equal/lower drops.
    expect(transitionInterruptSequence(11, { eventKind: "interrupt", parsedSeq: { kind: "absent" }, replayed: false })).toEqual({
      kind: "accept",
      highWater: 11,
      advanced: false,
      authorizeDurableInterrupt: false,
    })
    expect(transitionInterruptSequence(11, { eventKind: "interrupt", parsedSeq: { kind: "valid", seq: 10 }, replayed: false })).toEqual({
      kind: "drop",
      highWater: 11,
      reason: "stale-seq",
    })
    expect(transitionInterruptSequence(11, { eventKind: "interrupt", parsedSeq: { kind: "valid", seq: 11 }, replayed: false })).toEqual({
      kind: "drop",
      highWater: 11,
      reason: "stale-seq",
    })
    expect(transitionInterruptSequence(11, { eventKind: "interrupt", parsedSeq: { kind: "valid", seq: 12 }, replayed: true })).toEqual({
      kind: "drop",
      highWater: 11,
      reason: "replayed",
    })
    expect(transitionInterruptSequence(11, { eventKind: "interrupt", parsedSeq: { kind: "valid", seq: 12 }, replayed: false })).toEqual({
      kind: "accept",
      highWater: 12,
      advanced: true,
      authorizeDurableInterrupt: true,
      seq: 12,
    })
  })

  test("S4 dual-feed: start 11 -> alt-feed interrupt 10 -> reload -> 11 -> malformed -> duplicate 12 cancels strictly once; local cancel leaves watermark intact", async () => {
    const locationKey = `/tmp/acp71-s4-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_s4_main"
    const otherSessionID = "ses_s4_other"
    const interrupts: string[] = []
    const observerHits: string[] = []
    const bridgeEvents: string[] = []

    const wireGeneration = (label: string) => {
      const driver = makeStubDriver("devin", (sid) => interrupts.push(`${label}:${sid}`))
      const tracker = createStewardExecutionTracker(new Set(["devin"]), stewardExecutionTrackerFor(locationKey))
      const ownership = sessionOwnershipRegistryFor(locationKey)
      const inboxState = createInboxSteerState()
      const cells = new Set<ReturnType<typeof createDispatchCell>>()

      const mounted = createMountedEventHandler({
        sessionApi: {
          get: async () => {
            throw new Error("not called")
          },
        },
        stewardProviders: new Set(["devin"]),
        ownershipRegistry: ownership,
        executionTracker: tracker,
        inboxSteerState: inboxState,
        dispatchCells: cells,
        promptTargets: [],
        selectionEventObservers: [(ev) => observerHits.push(`${label}:${JSON.stringify(ev)}`)],
        forkParents: new Map(),
        permissionBridge: {
          observeAsked: () => {},
          observeReplied: () => {},
          reconcile: async () => {},
        },
        activeIntegrationBridge: {
          handleEvent: async (ev) => {
            bridgeEvents.push(`${label}:${JSON.stringify(ev)}`)
            return false
          },
        },
      })

      const deps: DispatchCellDeps = {
        resolveEndpoint: async () => undefined,
        onLifecycleEvent: (ev) => {
          void mounted.handleEvent(ev)
        },
        locationKey,
      }
      const cell = createDispatchCell("devin", "swe-2-high", locationKey)
      cell.adopt({ driver }, {}, deps)
      cells.add(cell)
      const feed2Emit = (ev: Record<string, unknown>) => {
        deps.onLifecycleEvent?.(ev)
      }
      return {
        feed1: (ev: Record<string, unknown>) => mounted.handleEvent(ev),
        feed2: feed2Emit,
        tracker,
      }
    }

    const gen1 = wireGeneration("g1")
    // 1. Start seq 11 on Feed 1 (mounted-events).
    await gen1.feed1({ type: "session.execution.started", data: { sessionID }, durable: { seq: 11 } })
    expect(stewardExecutionTrackerFor(locationKey).durableHighWater.get(sessionID)).toBe(11)

    // 2. Stale interrupt seq 10 on Feed 2 (dispatch-cell) -> MUST drop before any observer, bridge, or interruptSession!
    const beforeStaleObservers = observerHits.length
    const beforeStaleBridge = bridgeEvents.length
    gen1.feed2({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: 10 } })
    await Promise.resolve()
    expect(interrupts).toEqual([])
    expect(observerHits.length).toBe(beforeStaleObservers)
    expect(bridgeEvents.length).toBe(beforeStaleBridge)
    expect(stewardExecutionTrackerFor(locationKey).durableHighWater.get(sessionID)).toBe(11)

    // 3. Hot-reload (fresh mounted handler + dispatch cell sharing locationKey):
    // repeat stale 10, equal 11, replayed 12, malformed explicit values, and absent durable sequence.
    const gen2 = wireGeneration("g2")
    await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: 10 } })
    await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: 11 } })
    await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: 12 }, replay: true })
    await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: 12 }, metadata: { replay: true } })
    for (const badSeq of [undefined, null, "12", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: badSeq } })
    }
    // Absent durable sequence cannot advance the high-water mark or authorize a durable interrupt.
    await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID } })
    expect(interrupts).toEqual([])
    expect(stewardExecutionTrackerFor(locationKey).durableHighWater.get(sessionID)).toBe(11)

    // 4. First valid interrupt seq 12 cancels strictly ONCE; duplicate 12 on either feed is dropped!
    await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: 12 } })
    await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: 12 } })
    gen2.feed2({ type: "session.execution.interrupted", data: { sessionID }, durable: { seq: 12 } })
    await Promise.resolve()
    expect(interrupts).toEqual(["g2:ses_s4_main"])
    expect(stewardExecutionTrackerFor(locationKey).durableHighWater.get(sessionID)).toBe(12)

    // 5. Idle interrupt on independent session advances watermark before start, without touching main session.
    await gen2.feed1({ type: "session.execution.interrupted", data: { sessionID: otherSessionID }, durable: { seq: 20 } })
    expect(stewardExecutionTrackerFor(locationKey).durableHighWater.get(otherSessionID)).toBe(20)
    await gen2.feed1({ type: "session.execution.started", data: { sessionID: otherSessionID }, durable: { seq: 19 } })
    expect(stewardExecutionTrackerFor(locationKey).durableHighWater.get(otherSessionID)).toBe(20)
    await gen2.feed1({ type: "session.execution.started", data: { sessionID: otherSessionID }, durable: { seq: 21 } })
    expect(stewardExecutionTrackerFor(locationKey).durableHighWater.get(otherSessionID)).toBe(21)
    expect(stewardExecutionTrackerFor(locationKey).durableHighWater.get(sessionID)).toBe(12)
  })

  test("S6: stale idle-driver selection re-resolves to active claiming driver or preserves promoted pre-admission steer; plain Enter queues FIFO", async () => {
    const cwd = `/tmp/acp71-s6-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_s6_steer"
    const storage = createGatedStorage()
    const readEntered = deferred<void>()
    const readRelease = deferred<void>()
    let holdFirstRead = false
    const ownership = sessionOwnershipRegistryFor(cwd)

    const devinRow = PLAN_16_PROVIDER_ROWS[0]!
    const agyRow = PLAN_16_PROVIDER_ROWS[1]!
    const promptEnteredB = deferred<void>()
    const promptReleaseB = deferred<void>()
    const bPreempts: string[] = []
    const preAdmissionCalls: string[] = []

    storage.map.set(`root-bindings/${sessionID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: sessionID,
      foreignSessionID: "fs_devin_idle",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_0"],
    })

    const driverA = createNativeDelegationDriver({
      profile: devinRow.profile,
      cwd,
      storage: storage.cloneWrapper({
        onGet: async (key) => {
          if (holdFirstRead && key === `root-bindings/${sessionID}`) {
            holdFirstRead = false
            readEntered.resolve()
            await readRelease.promise
          }
        },
      }),
      sessionParentage: rootParentage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devinRow),
    }, { ownershipRegistry: ownership })
    const driverB = createNativeDelegationDriver({
      profile: agyRow.profile,
      cwd,
      storage: storage.cloneWrapper(),
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }], complete: true }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(agyRow, {
        onPrompt: async ({ sessionId, events }) => {
          promptEnteredB.resolve()
          await promptReleaseB.promise
          events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b-done" } }, {})
          return { stopReason: "cancelled", text: "", thoughts: "" }
        },
      }),
    }, { ownershipRegistry: ownership })
    cleanups.push(() => driverA.close(), () => driverB.close())

    // Spy on driverB.preemptTurn in place so runtimeForDriver(driverB) WeakMap identity stays intact!
    const origPreemptB = driverB.preemptTurn!.bind(driverB)
    driverB.preemptTurn = async (sid, opts) => {
      bPreempts.push(`${sid}:${opts?.emitCancelFinish === true ? "finish" : "plain"}`)
      return origPreemptB(sid, opts)
    }
    const stubDeps: DispatchCellDeps = {
      resolveEndpoint: async () => undefined,
      locationKey: cwd,
    }
    const cellA = createDispatchCell("devin", "swe-2-high", cwd)
    cellA.adopt({ driver: driverA }, {}, stubDeps)
    const cellB = createDispatchCell("antigravity", "gemini-4-neon", cwd)
    cellB.adopt({ driver: driverB }, {}, stubDeps)
    const targets = [
      { profile: devinRow.profile, cell: cellA, driver: driverA },
      { profile: agyRow.profile, cell: cellB, driver: driverB },
    ] as const

    // Give driverA an initial idle ownership mark on sessionID so findOwningDriver selects driverA before driverB claims.
    const t0 = await collectStream((await driverA.doStream(primaryCall(devinRow.profile, sessionID, [userMsg("initial A")]))).stream)
    expect(t0.errorText).toBe("")
    holdFirstRead = true

    const steerState = createInboxSteerState()

    // 1. Plain Enter (`delivery: "queue"`) queues FIFO without preempting.
    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        data: { sessionID, inboxID: "inbox_fifo_1", item: { type: "user", delivery: "queue", payload: { text: "plain enter" } } },
        durable: { seq: 1 },
      },
      targets,
      steerState,
      undefined,
      ownership,
      { isSessionRunning: () => true, onPreAdmissionSteer: (sid, id) => { preAdmissionCalls.push(`${sid}:${id}`) } },
    )
    expect(bPreempts).toEqual([])
    expect(preAdmissionCalls).toEqual([])

    // 2. Promote the queued user message to `steer` while driverA's idle read suspends; meanwhile driverB claims sessionID!
    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        data: { sessionID, inboxID: "inbox_steer_1", item: { type: "user", delivery: "queue", payload: { text: "steer now" } } },
        durable: { seq: 2 },
      },
      targets,
      steerState,
      undefined,
      ownership,
      { isSessionRunning: () => true, onPreAdmissionSteer: (sid, id) => { preAdmissionCalls.push(`${sid}:${id}`) } },
    )
    handleInboxSteerEvent(
      {
        type: "session.inbox.delivery.changed",
        data: { sessionID, inboxID: "inbox_steer_1", delivery: "steer" },
        durable: { seq: 3 },
      },
      targets,
      steerState,
      undefined,
      ownership,
      { isSessionRunning: () => true, onPreAdmissionSteer: (sid, id) => { preAdmissionCalls.push(`${sid}:${id}`) } },
    )
    await readEntered.promise

    const bStream = (await driverB.doStream(primaryCall(agyRow.profile, sessionID, [userMsg("initial A"), userMsg("turn on B")], undefined, {
      overrides: { ids: ["msg_0", "msg_b1"] },
      history: [{ id: "msg_0", kind: "user", text: "initial A" }, { id: "msg_b1", kind: "user", text: "turn on B" }],
    }))).stream
    const bCollected = collectStream(bStream)
    // Wait for driverB to claim ownership before releasing driverA's storage barrier read.
    for (let i = 0; i < 100 && ownership.activeStateOf(sessionID)?.activeTurn?.harness !== "antigravity"; i += 1) {
      await Promise.resolve()
      if (ownership.activeStateOf(sessionID)?.activeTurn?.harness !== "antigravity") {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    }
    expect(ownership.activeStateOf(sessionID)?.activeTurn?.harness).toBe("antigravity")

    // Release driverA's stale read: driverA sees `skipped` (driverB now owns), so inbox-steering re-resolves to driverB!
    readRelease.resolve()
    await Promise.race([promptEnteredB.promise, bCollected])
    for (let i = 0; i < 100 && bPreempts.length === 0; i += 1) {
      await Promise.resolve()
      if (bPreempts.length === 0) await new Promise((resolve) => setTimeout(resolve, 2))
    }
    promptReleaseB.resolve()
    await bCollected
    expect(bPreempts).toEqual([`${sessionID}:finish`])

    // 3. Pre-admission steer when an idle driver returns `skipped` preserves `onPreAdmissionSteer` instead of dropping!
    const preSession = "ses_s6_preadmit"
    const preState = createInboxSteerState()
    const preserved = deferred<string>()
    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        data: { sessionID: preSession, inboxID: "inbox_pre_1", item: { type: "user", delivery: "queue", payload: { text: "early steer" } } },
        durable: { seq: 10 },
      },
      [{ profile: devinRow.profile, cell: cellA, driver: driverA }],
      preState,
      undefined,
      ownership,
      {
        isSessionRunning: () => true,
        onPreAdmissionSteer: (sid, id) => { preserved.resolve(`${sid}:${id}`) },
      },
    )
    handleInboxSteerEvent(
      {
        type: "session.inbox.delivery.changed",
        data: { sessionID: preSession, inboxID: "inbox_pre_1", delivery: "steer" },
        durable: { seq: 11 },
      },
      [{ profile: devinRow.profile, cell: cellA, driver: driverA }],
      preState,
      undefined,
      ownership,
      {
        isSessionRunning: () => true,
        onPreAdmissionSteer: (sid, id) => { preserved.resolve(`${sid}:${id}`) },
      },
    )
    expect(await preserved.promise).toBe(`${preSession}:inbox_pre_1`)
    expect(readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`)).kind).toBe("ok")
  })
})
