import { afterEach, describe, expect, test } from "bun:test"
import { createDispatchCell, dispatchLocationKey } from "../src/delegation/dispatch-cell"
import { createInboxSteerState, handleInboxSteerEvent, inboxSteerStateFor } from "../src/delegation/inbox-steering"
import { setupDelegation } from "../src/delegation/server"
import { createStartupEventPump } from "../src/delegation/startup-events"
import { MAX_TRACKED_SESSIONS, createStewardExecutionTracker, stewardExecutionTrackerFor } from "../src/delegation/steward-execution-tracker"
import { devinProfile } from "../src/harness-profile"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  createNativeDelegationDriver,
  createSessionOwnershipRegistry,
  readSessionBindingDocument,
  serializeChildSteer,
  sessionOwnershipRegistryFor,
} from "../src/opencode/provider-adapter"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { SteerSettlementAmbiguousError } from "../src/opencode/steer-admission"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import {
  assistantMsg,
  collect,
  createTestLifecycle,
  emitHostEvent,
  evaluateOpenCodeV267Stream,
  finishPartsOf,
  flushAsync,
  inboxChanged,
  inboxEnqueued,
  installControlledSessionGet,
  isRecord,
  makeMockSseFetch,
  partErrorText,
  settleOutcome,
  startCrossHarnessSwitchDrivers,
  startDevinHarness,
  startSiblingSharedDevinDriver,
  startTurn1,
  userMsg,
  waitUntil,
} from "./support/prompt-lifecycle-helpers"

const lifecycle = createTestLifecycle()

afterEach(async () => {
  await lifecycle.cleanupAll()
})

const devinHeaders = (sessionID: string, model = "swe-2-high") => ({
  "x-opencode-session-id": sessionID,
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
  [NATIVE_DELEGATION_MODEL_HEADER]: model,
})

describe("Prompt lifecycle steer edge cases (j)-(m) & Seat A/B regressions", () => {
  test("(j) admission-phase explicit steer emits finish(error, raw: cancelled) and mid-pending-switch cross-harness explicit steer preempts active harness", async () => {
    const dirAdm = lifecycle.scratchDir("prompt-lifecycle-j-adm-")
    const storageAdm = hostStorage()
    const regAdm = createSessionOwnershipRegistry()
    const sidAdm = "ses_prompt_lifecycle_j_adm"
    const hAdm = await startDevinHarness({
      dir: dirAdm,
      storage: storageAdm,
      ownershipRegistry: regAdm,
      parentSessionID: sidAdm,
      addCleanup: lifecycle.addCleanup,
      holdAdmission: true,
    })
    const admCall = hAdm.stamp.call(
      { headers: devinHeaders(sidAdm), prompt: [userMsg("stuck in admission")] },
      { role: { agent: "build", system: "" } },
    )
    const admCollecting = collect((await hAdm.driver.doStream(admCall)).stream)
    await hAdm.admissionEntered
    expect(hAdm.driver.inFlightClaim(sidAdm)).toBe("admission")

    const inboxAdm = createInboxSteerState()
    handleInboxSteerEvent(inboxEnqueued(sidAdm, "msg_adm_steer", 1, "steer during admission"), hAdm.targets, inboxAdm, undefined, regAdm)
    handleInboxSteerEvent(inboxChanged(sidAdm, "msg_adm_steer", "steer", 2), hAdm.targets, inboxAdm, undefined, regAdm)
    const admOutcome = await settleOutcome(admCollecting)
    expect(admOutcome.kind).toBe("settled")
    if (admOutcome.kind !== "settled") return
    expect(partErrorText(admOutcome.value)).toBe("")
    expect(finishPartsOf(admOutcome.value)).toEqual([{ unified: "error", raw: "cancelled" }])
    const admEval = evaluateOpenCodeV267Stream(admOutcome.value)
    expect(admEval.outcome).toBe("completed")
    expect(admEval.promotedSteeredTurn2).toBe(true)
    expect(admEval.droppedEmptyAssistant).toBe(true)

    const dirSw = lifecycle.scratchDir("prompt-lifecycle-j-sw-")
    const storageSw = hostStorage()
    const regSw = createSessionOwnershipRegistry()
    const sidSw = "ses_prompt_lifecycle_j_sw"
    await storageSw.set(`root-bindings/${sidSw}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: sidSw,
      foreignSessionID: "devin-prior-1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
    })
    const sw = startCrossHarnessSwitchDrivers({
      dir: dirSw,
      storage: storageSw,
      ownershipRegistry: regSw,
      addCleanup: lifecycle.addCleanup,
    })
    const agyStamp = simulatedNativeIds("antigravity")
    const swCall = agyStamp.call(
      { headers: devinHeaders(sidSw, "gemini-4-neon"), prompt: [userMsg("prior devin"), assistantMsg("devin answer"), userMsg("switch to agy")] },
      { ids: ["m1", "a1", "m2"], role: { agent: "build", system: "" } },
    )
    const rawOpts = swCall.providerOptions?.["antigravity"]
    const rawStamp = isRecord(rawOpts) ? rawOpts[NATIVE_CONSUMED_KEY] : undefined
    expect(isRecord(rawStamp)).toBe(true)
    if (isRecord(rawStamp)) {
      Reflect.set(rawStamp, "evidence", "verified")
      Reflect.set(rawStamp, "history", [
        { id: "m1", kind: "user", text: "prior devin" },
        { id: "a1", kind: "assistant", text: "devin answer" },
        { id: "m2", kind: "user", text: "switch to agy" },
      ])
    }
    const swCollecting = collect((await sw.agyDriver.doStream(swCall)).stream)
    await Promise.race([
      sw.agyEntered,
      swCollecting.then((parts) => {
        throw new Error(`cross-harness switch settled early before steer: ${partErrorText(parts) || JSON.stringify(finishPartsOf(parts))}`)
      }),
    ])
    const canonical = readSessionBindingDocument(await storageSw.get(`root-bindings/${sidSw}`))
    expect(canonical.kind === "ok" && canonical.binding.harness === "devin").toBe(true)

    const swInbox = createInboxSteerState()
    handleInboxSteerEvent(inboxEnqueued(sidSw, "msg_sw_steer", 1, "steer agy switch"), sw.targets, swInbox, undefined, regSw)
    handleInboxSteerEvent(inboxChanged(sidSw, "msg_sw_steer", "steer", 2), sw.targets, swInbox, undefined, regSw)
    const swOutcome = await settleOutcome(swCollecting)
    expect(swOutcome.kind).toBe("settled")
    if (swOutcome.kind !== "settled") return
    expect(partErrorText(swOutcome.value)).toBe("")
    expect(finishPartsOf(swOutcome.value)).toEqual([{ unified: "stop", raw: "cancelled" }])
    expect(sw.agyCancelCount()).toBe(1)
  })

  test("(k) stale/replayed durable.seq on execution lifecycle cannot poison idle or wipe live Turn 2, and initial Ctrl+Enter queue still evicts native unowned", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-k-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const sid = "ses_prompt_lifecycle_k"
    const stewardRow = { id: sid, agent: "build", model: { providerID: "devin", id: "swe-2-high" } }
    const nativeRow = { id: sid, agent: "build", model: { providerID: "openai", id: "gpt-6.2-sol" } }
    const rows = new Map<string, Record<string, unknown>>([[sid, stewardRow]])
    const ctrl = installControlledSessionGet(host, rows)
    const dispose = await setupDelegation(host.context)
    lifecycle.addCleanup(dispose)
    const ownershipRegistry = sessionOwnershipRegistryFor(dispatchLocationKey({ directory: dir }))
    const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    if (promptHook === undefined) return

    const promptDelivery = async (initialDelivery: "steer" | "queue" = "steer"): Promise<string | undefined> => {
      const ev = { sessionID: sid, delivery: initialDelivery, prompt: { text: "ask" } }
      await promptHook.callback(ev)
      return ev.delivery
    }

    emitHostEvent(host, { type: "session.execution.started", replay: true, durable: { seq: 1 }, data: { sessionID: sid } })
    emitHostEvent(host, { type: "session.execution.started", metadata: { replay: true }, durable: { seq: 2 }, data: { sessionID: sid } })
    await flushAsync()
    expect(await promptDelivery("steer")).toBe("steer")

    const before1 = ctrl.settledCount()
    emitHostEvent(host, { type: "session.execution.started", durable: { seq: 10 }, data: { sessionID: sid } })
    await waitUntil(() => ctrl.settledCount() >= before1 + 1)
    emitHostEvent(host, { type: "session.execution.started", durable: { seq: 20 }, data: { sessionID: sid } })
    await waitUntil(() => ctrl.settledCount() >= before1 + 2)
    emitHostEvent(host, { type: "session.execution.succeeded", durable: { seq: 15 }, data: { sessionID: sid } })
    emitHostEvent(host, { type: "session.execution.interrupted", durable: { seq: 12 }, data: { sessionID: sid } })
    emitHostEvent(host, { type: "session.execution.failed", replay: true, durable: { seq: 99 }, data: { sessionID: sid } })
    await flushAsync()
    expect(await promptDelivery("steer")).toBe("queue")

    const beforeTerm = ctrl.settledCount()
    emitHostEvent(host, { type: "session.execution.succeeded", durable: { seq: 21 }, data: { sessionID: sid } })
    await waitUntil(() => ctrl.settledCount() >= beforeTerm + 1)
    await flushAsync()
    expect(await promptDelivery("steer")).toBe("steer")
    emitHostEvent(host, { type: "session.execution.started", durable: { seq: 19 }, data: { sessionID: sid } })
    emitHostEvent(host, { type: "session.step.started", durable: { seq: 20 }, data: { sessionID: sid, model: { providerID: "devin", id: "swe-2-high" } } })
    await flushAsync()
    expect(await promptDelivery("steer")).toBe("steer")

    const childID = "ses_prompt_lifecycle_k_child"
    rows.set(childID, { id: childID, parentID: sid, agent: "researcher", model: { providerID: "openai", id: "gpt-6.2-sol" } })
    const beforeChild = ctrl.settledCount()
    emitHostEvent(host, { type: "session.execution.started", durable: { seq: 30 }, data: { sessionID: sid } })
    await waitUntil(() => ctrl.settledCount() >= beforeChild + 1)
    emitHostEvent(host, { type: "session.execution.succeeded", durable: { seq: 5 }, data: { sessionID: childID } })
    emitHostEvent(host, { type: "session.execution.started", durable: { seq: 4 }, data: { sessionID: childID } })
    await flushAsync()
    expect(ownershipRegistry.activeStateOf(sid)?.foregroundSubagents.has(childID) ?? false).toBe(false)
    const beforeDone = ctrl.settledCount()
    emitHostEvent(host, { type: "session.execution.succeeded", durable: { seq: 31 }, data: { sessionID: sid } })
    await waitUntil(() => ctrl.settledCount() >= beforeDone + 1)
    await flushAsync()
    expect(await promptDelivery("steer")).toBe("steer")

    const demoteTracker = createStewardExecutionTracker(new Set(["devin"]))
    const demoteInbox = createInboxSteerState()
    const demoteSid = "ses_prompt_lifecycle_k_demote"
    const demoteOpts = {
      isSessionRunning: demoteTracker.isRunning,
      onPreAdmissionSteer: demoteTracker.recordPreAdmissionSteer,
      onInboxSettled: demoteTracker.clearPreAdmissionSteer,
    }
    demoteTracker.onExecutionStarted(demoteSid, 1, false, true)
    handleInboxSteerEvent(inboxEnqueued(demoteSid, "msg_demote_1", 1, "queued"), [], demoteInbox, undefined, undefined, demoteOpts)
    handleInboxSteerEvent(inboxChanged(demoteSid, "msg_demote_1", "steer", 2), [], demoteInbox, undefined, undefined, demoteOpts)
    handleInboxSteerEvent(inboxChanged(demoteSid, "msg_demote_1", "queue", 3), [], demoteInbox, undefined, undefined, demoteOpts)
    expect(demoteTracker.consumePendingSteer(demoteSid, new Set())).toBe(false)
    expect(demoteInbox.confirmedUserInbox.get(demoteSid)?.has("msg_demote_1")).toBe(true)

    rows.set(sid, nativeRow)
    const evicted: string[] = []
    lifecycle.addCleanup(ownershipRegistry.registerEvictionListener("devin", (id) => evicted.push(id)))
    expect(await promptDelivery("queue")).toBe("queue")
    expect(evicted).toContain(sid)
  })

  test("(l) pre-doStream explicit steer window seals Turn 1 with finish(error, raw: cancelled) and serves Turn 2/3 without cancelling", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-l-")
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const sessionID = "ses_prompt_lifecycle_l"
    const tracker = createStewardExecutionTracker(new Set(["devin"]))
    const harness = await startDevinHarness({
      dir,
      storage,
      ownershipRegistry,
      parentSessionID: sessionID,
      addCleanup: lifecycle.addCleanup,
      consumePendingSteer: tracker.consumePendingSteer,
    })
    const inboxState = createInboxSteerState()
    const opts = {
      isSessionRunning: tracker.isRunning,
      onPreAdmissionSteer: tracker.recordPreAdmissionSteer,
      onInboxSettled: tracker.clearPreAdmissionSteer,
    }

    const token = tracker.onExecutionStarted(sessionID, 1, false, true)
    expect(token).toBeDefined()
    if (token !== undefined) tracker.reconcileExecutionStartedRow(sessionID, token, { model: { providerID: "devin", id: "swe-2-high" } }, false)
    expect(tracker.isRunning(sessionID)).toBe(true)

    handleInboxSteerEvent(inboxEnqueued(sessionID, "msg_pre_2", 1, "steer before doStream"), harness.targets, inboxState, undefined, ownershipRegistry, opts)
    handleInboxSteerEvent(inboxChanged(sessionID, "msg_pre_2", "steer", 2), harness.targets, inboxState, undefined, ownershipRegistry, opts)
    await flushAsync()

    const t1Call = harness.stamp.call(
      { headers: devinHeaders(sessionID), prompt: [userMsg("turn one pre-dostream")] },
      { ids: ["msg_pre_1"], role: { agent: "build", system: "" } },
    )
    const t1Parts = await collect((await harness.driver.doStream(t1Call)).stream)
    expect(partErrorText(t1Parts)).toBe("")
    expect(finishPartsOf(t1Parts)).toEqual([{ unified: "error", raw: "cancelled" }])
    expect(harness.promptSeq()).toBe(0)
    const t1Eval = evaluateOpenCodeV267Stream(t1Parts)
    expect(t1Eval.outcome).toBe("completed")
    expect(t1Eval.promotedSteeredTurn2).toBe(true)
    expect(t1Eval.droppedEmptyAssistant).toBe(true)

    const t2Call = harness.stamp.call(
      { headers: devinHeaders(sessionID), prompt: [userMsg("turn one pre-dostream"), assistantMsg(""), userMsg("steer before doStream")] },
      { ids: ["msg_pre_1", "a_1", "msg_pre_2"], role: { agent: "build", system: "" } },
    )
    const t2Collecting = collect((await harness.driver.doStream(t2Call)).stream)
    await harness.entered
    harness.releaseTurn()
    const t2Parts = await t2Collecting
    expect(partErrorText(t2Parts)).toBe("")
    expect(finishPartsOf(t2Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
    expect(harness.cancelCount()).toBe(0)

    // History-only stamped IDs also satisfy consumePendingSteer so Turn 3 is never cancelled.
    tracker.recordPreAdmissionSteer(sessionID, "msg_in_history_only")
    const t3Call = harness.stamp.call(
      {
        headers: devinHeaders(sessionID),
        prompt: [userMsg("turn one pre-dostream"), assistantMsg(""), userMsg("steer before doStream"), assistantMsg("reply-1"), userMsg("turn three")],
      },
      { ids: ["msg_pre_1", "a_1", "msg_pre_2", "a_2", "msg_t3"], role: { agent: "build", system: "" } },
    )
    const rawOpts3 = t3Call.providerOptions?.["devin"]
    const rawStamp3 = isRecord(rawOpts3) ? rawOpts3[NATIVE_CONSUMED_KEY] : undefined
    if (isRecord(rawStamp3)) {
      Reflect.set(rawStamp3, "history", [
        { id: "msg_pre_1", kind: "user", text: "turn one pre-dostream" },
        { id: "msg_pre_2", kind: "user", text: "steer before doStream" },
        { id: "msg_in_history_only", kind: "user", text: "from history" },
      ])
    }
    const t3Parts = await collect((await harness.driver.doStream(t3Call)).stream)
    expect(partErrorText(t3Parts)).toBe("")
    expect(finishPartsOf(t3Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
    expect(harness.cancelCount()).toBe(0)
  })

  test("(m) idle Steward parent with launch-acknowledged background ses_fsub* replay open keeps delivery === steer while child replay stays queued", async () => {
    for (const startAsBackground of [true, false]) {
      const dir = lifecycle.scratchDir(`prompt-lifecycle-m-${startAsBackground ? "bg" : "promoted"}-`)
      const storage = hostStorage()
      const ownershipRegistry = createSessionOwnershipRegistry()
      const parentSessionID = `ses_prompt_lifecycle_m_${startAsBackground ? "bg" : "promoted"}`
      const harness = await startDevinHarness({
        dir,
        storage,
        ownershipRegistry,
        parentSessionID,
        addCleanup: lifecycle.addCleanup,
      })
      const { collecting: parentTurn } = await startTurn1(harness, "spawn background fsub")

      harness.emitUpdate(
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc_bg_m",
          title: "run_subagent",
          kind: "other",
          status: "in_progress",
          rawInput: { profile: "researcher", title: "BG worker", task: "Run async", is_background: startAsBackground },
        },
        { toolName: "run_subagent", subagentStarted: { agentId: "ag_bg_m", title: "BG worker", task: "Run async", isBackground: startAsBackground } },
      )
      await waitUntil(() => harness.createdChildren.length === 1 && harness.promptedChildren.length === 1)
      const childID = harness.createdChildren[0]!.id
      const seedPromptId = harness.promptedChildren[0]!.id ?? "msg_seed_m"

      const replayCall = harness.stamp.call(
        { headers: devinHeaders(childID, "nd-delegate"), prompt: [userMsg("Run async")] },
        { ids: [seedPromptId], role: { agent: "devin-delegate", system: "" } },
      )
      const replayReader = (await harness.driver.doStream(replayCall)).stream.getReader()
      expect((await replayReader.read()).done).toBe(false)

      harness.emitUpdate(
        { sessionUpdate: "tool_call_update", toolCallId: "tc_bg_m", status: "completed", rawOutput: "Spawned background agent ag_bg_m" },
        { toolName: "run_subagent", subagentAsync: true },
      )
      harness.releaseTurn()
      const parentParts = await parentTurn
      expect(partErrorText(parentParts)).toBe("")
      expect(finishPartsOf(parentParts)).toEqual([{ unified: "stop", raw: "end_turn" }])

      expect(ownershipRegistry.activeStateOf(parentSessionID)?.foreignExecuted.size ?? 0).toBe(0)
      const parentPrompt = { sessionID: parentSessionID, delivery: "steer", prompt: { text: "immediate parent send" } }
      await harness.promptHook.callback(parentPrompt)
      expect(parentPrompt.delivery).toBe("steer")

      expect(ownershipRegistry.activeStateOf(childID)?.foreignExecuted.has(childID)).toBe(true)
      const childPrompt = { sessionID: childID, delivery: "steer", prompt: { text: "child message" } }
      await harness.promptHook.callback(childPrompt)
      expect(childPrompt.delivery).toBe("queue")
      await replayReader.cancel()
    }
  })

  test("Seat A #1: v2.6.7 requireTerminalEvent + EmptyResponse + inbox.promote across all cancellation cases", async () => {
    for (const mode of ["empty", "reasoning", "whitespace"] as const) {
      const dir = lifecycle.scratchDir(`v267-zero-${mode}-`)
      const reg = createSessionOwnershipRegistry()
      const sid = `ses_v267_zero_${mode}`
      const h = await startDevinHarness({
        dir,
        storage: hostStorage(),
        ownershipRegistry: reg,
        parentSessionID: sid,
        addCleanup: lifecycle.addCleanup,
        turn1CancelOutput: mode,
        turn1Usage: { used: 1200, size: 200_000, outputTokens: 80 },
      })
      const { collecting } = await startTurn1(h, `zero output ${mode}`)
      await h.driver.preemptTurn?.(sid, { emitCancelFinish: true })
      const parts = await collecting
      const verdict = evaluateOpenCodeV267Stream(parts)
      expect(verdict.requireTerminalEventOk, mode).toBe(true)
      expect(verdict.outcome, mode).toBe("completed")
      expect(verdict.emptyResponseRetry, mode).toBe(false)
      expect(verdict.promotedSteeredTurn2, mode).toBe(true)
      expect(verdict.droppedEmptyAssistant, mode).toBe(true)
      expect(verdict.billedUsage, mode).toBe(true)
      expect(finishPartsOf(parts), mode).toEqual([{ unified: "error", raw: "cancelled" }])
    }

    for (const mode of ["text", "tool-call"] as const) {
      const dir = lifecycle.scratchDir(`v267-vis-${mode}-`)
      const reg = createSessionOwnershipRegistry()
      const sid = `ses_v267_vis_${mode}`
      const h = await startDevinHarness({
        dir,
        storage: hostStorage(),
        ownershipRegistry: reg,
        parentSessionID: sid,
        addCleanup: lifecycle.addCleanup,
        turn1CancelOutput: mode,
      })
      const { collecting } = await startTurn1(h, `visible output ${mode}`)
      await h.driver.preemptTurn?.(sid, { emitCancelFinish: true })
      const parts = await collecting
      const verdict = evaluateOpenCodeV267Stream(parts)
      expect(verdict.requireTerminalEventOk, mode).toBe(true)
      expect(verdict.outcome, mode).toBe("completed")
      expect(verdict.promotedSteeredTurn2, mode).toBe(true)
      expect(verdict.droppedEmptyAssistant, mode).toBe(false)
      expect(finishPartsOf(parts), mode).toEqual([{ unified: "stop", raw: "cancelled" }])
    }

    // Visible permission outcome note on otherwise zero-output steer upgrades "error" -> "stop".
    {
      const dir = lifecycle.scratchDir("v267-note-upgrade-")
      const reg = createSessionOwnershipRegistry()
      const sid = "ses_v267_note_upgrade"
      const h = await startDevinHarness({
        dir,
        storage: hostStorage(),
        ownershipRegistry: reg,
        parentSessionID: sid,
        addCleanup: lifecycle.addCleanup,
        turn1CancelOutput: "empty",
        permissionBridge: { ask: async () => { throw new Error("permission unavailable") } },
      })
      const { collecting } = await startTurn1(h, "note upgrade turn")
      await h.emitPermission({
        sessionId: h.foreignSid,
        toolCall: { toolCallId: "tc_note_1", kind: "execute", title: "Run", rawInput: { command: "ls" } },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      })
      await h.driver.preemptTurn?.(sid, { emitCancelFinish: true })
      const parts = await collecting
      const verdict = evaluateOpenCodeV267Stream(parts)
      expect(verdict.outcome).toBe("completed")
      expect(verdict.hasVisibleOutput).toBe(true)
      expect(finishPartsOf(parts)).toEqual([{ unified: "stop", raw: "cancelled" }])
    }

    // Double-Esc user abort & non-steer zero-usage cancel keep NO finish part.
    {
      const sid = "ses_v267_double_esc"
      const h = await startDevinHarness({
        dir: lifecycle.scratchDir("v267-double-esc-"),
        storage: hostStorage(),
        ownershipRegistry: createSessionOwnershipRegistry(),
        parentSessionID: sid,
        addCleanup: lifecycle.addCleanup,
        turn1CancelOutput: "empty",
        turn1Usage: { used: 500, size: 200_000, outputTokens: 20 },
      })
      const abortCtrl = new AbortController()
      const { collecting } = await startTurn1(h, "abort me", { abortSignal: abortCtrl.signal })
      abortCtrl.abort(new Error("user double esc"))
      expect(finishPartsOf(await collecting)).toEqual([])
    }
    {
      const sid = "ses_v267_nonsteer_zero"
      const h = await startDevinHarness({
        dir: lifecycle.scratchDir("v267-nonsteer-zero-"),
        storage: hostStorage(),
        ownershipRegistry: createSessionOwnershipRegistry(),
        parentSessionID: sid,
        addCleanup: lifecycle.addCleanup,
        turn1CancelOutput: "empty",
      })
      const { collecting } = await startTurn1(h, "non-steer cancel")
      await h.driver.preemptTurn?.(sid)
      expect(finishPartsOf(await collecting)).toEqual([])
    }
  })

  test("capacity-only failures override completed turns but not visible steer cancellation", async () => {
    for (const steer of [false, true]) {
      const sid = `ses_capacity_${steer}`
      const h = startCrossHarnessSwitchDrivers({
        dir: lifecycle.scratchDir("capacity-steer-"),
        storage: hostStorage(),
        ownershipRegistry: createSessionOwnershipRegistry(),
        addCleanup: lifecycle.addCleanup,
        capacityOnly: true,
      })
      const call = simulatedNativeIds("antigravity").call(
        { headers: devinHeaders(sid, "gemini-4-neon"), prompt: [userMsg("capacity only")] },
        { role: { agent: "build", system: "" } },
      )
      const collecting = collect((await h.agyDriver.doStream(call)).stream)
      await h.agyEntered
      if (steer) await h.agyDriver.preemptTurn?.(sid, { emitCancelFinish: true })
      else h.releaseAgy()
      const parts = await collecting
      expect(parts.find((part) => part.type === "tool-result")).toMatchObject({ isError: true })
      expect(finishPartsOf(parts)).toEqual([steer ? { unified: "stop", raw: "cancelled" } : { unified: "error", raw: "end_turn" }])
    }
  })

  test("Seat A #2: requeue revocation & ABA promotion revision prevent stale steer preemption and stale pre-admission marks", async () => {
    const dir = lifecycle.scratchDir("requeue-revocation-")
    const storage = hostStorage()
    const reg = createSessionOwnershipRegistry()
    const sid = "ses_requeue_rev"
    const h = await startDevinHarness({ dir, storage, ownershipRegistry: reg, parentSessionID: sid, addCleanup: lifecycle.addCleanup })
    const { collecting } = await startTurn1(h, "active turn")
    const inboxState = createInboxSteerState()
    const settledCalls: Array<readonly [string, string]> = []
    const preAdmCalls: Array<readonly [string, string]> = []

    const origGet = storage.get.bind(storage)
    const gate = Promise.withResolvers<void>()
    let gatedOnce = false
    Reflect.set(storage, "get", async (key: string) => {
      if (!gatedOnce && key.includes(sid)) {
        gatedOnce = true
        await gate.promise
      }
      return origGet(key)
    })

    const opts = {
      isSessionRunning: () => true,
      onPreAdmissionSteer: (s: string, i: string) => preAdmCalls.push([s, i]),
      onInboxSettled: (s: string, i: string) => settledCalls.push([s, i]),
    }
    handleInboxSteerEvent(inboxEnqueued(sid, "msg_rev_1", 1, "flip flop"), h.targets, inboxState, undefined, reg)
    handleInboxSteerEvent(inboxChanged(sid, "msg_rev_1", "steer", 2), h.targets, inboxState, undefined, reg, opts)
    handleInboxSteerEvent(inboxChanged(sid, "msg_rev_1", "queue", 3), h.targets, inboxState, undefined, reg, opts)
    gate.resolve()
    await flushAsync()

    expect(h.cancelCount()).toBe(0)
    expect(h.driver.inFlightClaim(sid)).toBe("executing")
    expect(settledCalls).toContainEqual([sid, "msg_rev_1"])
    expect(preAdmCalls).toEqual([])
    expect(inboxState.confirmedUserInbox.get(sid)?.has("msg_rev_1")).toBe(true)

    handleInboxSteerEvent(inboxChanged(sid, "msg_rev_1", "steer", 4), h.targets, inboxState, undefined, reg)
    const outcome = await settleOutcome(collecting)
    expect(outcome.kind).toBe("settled")
    expect(h.cancelCount()).toBe(1)
  })

  test("Seat A #3: delayed delivery.changed for Turn 2's already-consumed inboxID never cancels Turn 2", async () => {
    const dir = lifecycle.scratchDir("consumed-input-guard-")
    const storage = hostStorage()
    const reg = createSessionOwnershipRegistry()
    const sid = "ses_consumed_guard"
    const h = await startDevinHarness({
      dir,
      storage,
      ownershipRegistry: reg,
      parentSessionID: sid,
      addCleanup: lifecycle.addCleanup,
      holdTurn2: true,
    })
    const { collecting: t1 } = await startTurn1(h, "turn one", { ids: ["msg_u1"] })
    h.releaseTurn()
    await t1

    const inboxState = createInboxSteerState()
    const settled: Array<readonly [string, string]> = []
    handleInboxSteerEvent(inboxEnqueued(sid, "msg_u2", 1, "turn two"), h.targets, inboxState, undefined, reg)

    const t2Call = h.stamp.call(
      { headers: devinHeaders(sid), prompt: [userMsg("turn one"), assistantMsg("reply-1"), userMsg("turn two")] },
      { ids: ["msg_u1", "msg_a1", "msg_u2"], role: { agent: "build", system: "" } },
    )
    const t2Collecting = collect((await h.driver.doStream(t2Call)).stream)
    await h.turn2Entered
    expect(h.driver.hasConsumedActiveInput?.(sid, "msg_u2")).toBe(true)

    handleInboxSteerEvent(inboxChanged(sid, "msg_u2", "steer", 2), h.targets, inboxState, undefined, reg, {
      onInboxSettled: (s, i) => settled.push([s, i]),
    })
    await flushAsync()
    expect(h.cancelCount()).toBe(0)
    expect(settled).toContainEqual([sid, "msg_u2"])
    expect(await serializeChildSteer(h.driver, { childSessionID: sid, messageID: "msg_u2", explicitSteer: true })).toBe("idle")
    expect(h.cancelCount()).toBe(0)

    h.releaseTurn2()
    const t2Parts = await t2Collecting
    expect(partErrorText(t2Parts)).toBe("")
    expect(finishPartsOf(t2Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
  })

  const shortSteerDeadline = () => {
    const prevDeadline = process.env.ND_STEER_SETTLE_MS
    process.env.ND_STEER_SETTLE_MS = "60"
    lifecycle.addCleanup(() => {
      if (prevDeadline === undefined) delete process.env.ND_STEER_SETTLE_MS
      else process.env.ND_STEER_SETTLE_MS = prevDeadline
    })

  }

  test("Seat A #4: unresponsive solo steer terminates Turn 1", async () => {
    shortSteerDeadline()
    {
      const storage = hostStorage()
      const sid = "ses_timeout_solo"
      const h = await startDevinHarness({
        dir: lifecycle.scratchDir("steer-timeout-solo-"),
        storage,
        ownershipRegistry: createSessionOwnershipRegistry(),
        parentSessionID: sid,
        addCleanup: lifecycle.addCleanup,
        ignoreCancel: true,
      })
      const { collecting } = await startTurn1(h, "hang on cancel")
      await expect(h.driver.preemptTurn?.(sid, { emitCancelFinish: true })).rejects.toBeInstanceOf(SteerSettlementAmbiguousError)
      const outcome = await settleOutcome(collecting, 1_500)
      expect(outcome.kind).toBe("settled")
      if (outcome.kind === "settled") expect(partErrorText(outcome.value)).toContain("settlement-ambiguous")
      expect(h.sessionCloseCount()).toBe(1)
      expect(h.driver.inFlightClaim(sid)).toBeUndefined()
      const binding = readSessionBindingDocument(await storage.get(`root-bindings/${sid}`))
      expect(binding.kind).toBe("ok")
      if (binding.kind === "ok" && binding.binding.kind === "owned-trajectory") {
        expect(binding.binding.phase).toBe("sent")
        expect(binding.binding.foreignAck).toBeNull()
      }
    }

  })

  test("late session/new after admission timeout cannot replace the retry's binding or ownership", async () => {
    shortSteerDeadline()
    {
      const sid = "ses_timeout_adm"
      const storage = hostStorage()
      const h = await startDevinHarness({
        dir: lifecycle.scratchDir("steer-timeout-adm-"),
        storage,
        ownershipRegistry: createSessionOwnershipRegistry(),
        parentSessionID: sid,
        addCleanup: lifecycle.addCleanup,
        holdAdmission: true,
        ignoreAdmissionAbort: true,
        admissionIds: { late: "foreign_turn1_late", retry: "foreign_turn2" },
      })
      const call = h.stamp.call({ headers: devinHeaders(sid), prompt: [userMsg("hung admission")] }, { role: { agent: "build", system: "" } })
      const collecting = collect((await h.driver.doStream(call)).stream)
      await h.admissionEntered
      await expect(h.driver.preemptTurn?.(sid, { emitCancelFinish: true })).rejects.toBeInstanceOf(SteerSettlementAmbiguousError)
      const outcome = await settleOutcome(collecting, 1_500)
      expect(outcome.kind).toBe("settled")
      if (outcome.kind === "settled") expect(partErrorText(outcome.value)).toContain("settlement-ambiguous")
      expect(h.driver.inFlightClaim(sid)).toBeUndefined()
      const retry = h.stamp.call({ headers: devinHeaders(sid), prompt: [userMsg("retry")] }, { ids: ["retry"], role: { agent: "build", system: "" } })
      const second = collect((await h.driver.doStream(retry)).stream)
      await h.entered
      const key = `root-bindings/${sid}`
      const before = await storage.get(key)
      expect(before).toMatchObject({ foreignSessionID: "foreign_turn2", phase: "sent" })
      h.releaseAdmission()
      await flushAsync()
      expect(await storage.get(key)).toEqual(before)
      expect(h.driver.inFlightClaim(sid)).toBe("executing")
      await h.driver.preemptTurn?.(sid, { emitCancelFinish: true })
      expect(h.cancelCount()).toBe(1)
      expect(finishPartsOf(await second)).toEqual([{ unified: "stop", raw: "cancelled" }])
      expect(await storage.get(key)).toMatchObject({ foreignSessionID: "foreign_turn2" })
    }

  })

  test("shared slot blocks immediate retry during timeout cleanup until sibling recycle", async () => {
    shortSteerDeadline()
    {
      const sidA = "ses_timeout_sib_a"
      const sidB = "ses_timeout_sib_b"
      const shared = startSiblingSharedDevinDriver({
        dir: lifecycle.scratchDir("steer-timeout-sibling-"),
        storage: hostStorage(),
        ownershipRegistry: createSessionOwnershipRegistry(),
        addCleanup: lifecycle.addCleanup,
      })
      const streamA = collect((await shared.driver.doStream(shared.stamp.call({ headers: devinHeaders(sidA), prompt: [userMsg("session A")] }, { ids: ["a1"], role: { agent: "build", system: "" } }))).stream)
      await shared.entered("fid-1")
      const streamB = collect((await shared.driver.doStream(shared.stamp.call({ headers: devinHeaders(sidB), prompt: [userMsg("session B")] }, { ids: ["b1"], role: { agent: "build", system: "" } }))).stream)
      await shared.entered("fid-2")

      const closing = Promise.withResolvers<void>()
      const cleanup = Promise.withResolvers<void>()
      lifecycle.addCleanup(() => cleanup.resolve())
      const url = "http://127.0.0.1:1/mcp"
      runtimeForDriver(shared.driver)!.mcpBridges.set(sidA, {
        url, port: 1, token: "fixture",
        mcpServerEntry: { type: "http", name: "held", url },
        close: async () => {
          closing.resolve()
          await cleanup.promise
        },
      })
      const preempt = expect(shared.driver.preemptTurn?.(sidA, { emitCancelFinish: true })).rejects.toBeInstanceOf(SteerSettlementAmbiguousError)
      const resA = await settleOutcome(streamA, 1_500)
      expect(resA.kind).toBe("settled")
      if (resA.kind === "settled") expect(partErrorText(resA.value)).toContain("settlement-ambiguous")
      expect(shared.slotCloseCount()).toBe(0)
      await closing.promise

      const pausedParts = await collect((await shared.driver.doStream(shared.stamp.call({ headers: devinHeaders(sidA), prompt: [userMsg("session A"), userMsg("retry A")] }, { ids: ["a1", "a2"], role: { agent: "build", system: "" } }))).stream)
      expect(partErrorText(pausedParts)).toContain("REQ-NDEL-10")
      expect(shared.loadCalls()).toBe(0)
      expect(shared.promptCalls()).toBe(2)
      cleanup.resolve()
      await preempt

      shared.release("fid-2")
      const partsB = await streamB
      expect(partErrorText(partsB)).toBe("")
      expect(finishPartsOf(partsB)).toEqual([{ unified: "stop", raw: "end_turn" }])
      await waitUntil(() => shared.slotCloseCount() === 1)

      const afterCloseParts = await collect((await shared.driver.doStream(shared.stamp.call({ headers: devinHeaders(sidA), prompt: [userMsg("session A"), userMsg("retry A")] }, { ids: ["a1", "a2"], role: { agent: "build", system: "" } }))).stream)
      expect(shared.loadCalls()).toBe(1)
      expect(partErrorText(afterCloseParts).length).toBeGreaterThan(0)
    }
  })

  test("Seat A #5 & Seat B #3: multi-steer Set, bounded LRU caps, and zero-cast in-place hot-reload upgrades", () => {
    const dir = lifecycle.scratchDir("tracker-upgrade-")
    const locationKey = dispatchLocationKey({ directory: dir })

    const legacyPending = new Map<string, unknown>([["ses_leg", "msg_leg_1"]])
    const legacyRunning = new Set<string>(["ses_leg"])
    const legacyTrackerObj: Record<string, unknown> = {
      runningStewardExecutions: legacyRunning,
      knownStewardSessions: new Set(["ses_leg"]),
      startedSequences: new Map([["ses_leg", 7]]),
      terminalSequences: new Map(),
      interruptedSequences: new Map(),
      pendingStartTokens: new Map(),
      pendingPreAdmissionSteers: legacyPending,
      nextStartToken: 5,
    }
    const rawTrackers: unknown = (globalThis.__hmocStewardExecutionTrackersV1 ??= new Map())
    if (rawTrackers instanceof Map) rawTrackers.set(locationKey, legacyTrackerObj)

    const upgradedTrackerState = stewardExecutionTrackerFor(locationKey)
    expect(Object.is(upgradedTrackerState, legacyTrackerObj)).toBe(true)
    expect(upgradedTrackerState.runningStewardExecutions).toBe(legacyRunning)
    expect(upgradedTrackerState.pendingPreAdmissionSteers.get("ses_leg")).toEqual(new Set(["msg_leg_1"]))

    const tracker = createStewardExecutionTracker(new Set(["devin"]), upgradedTrackerState)
    tracker.recordPreAdmissionSteer("ses_multi", "msg_1")
    tracker.recordPreAdmissionSteer("ses_multi", "msg_2")
    tracker.clearPreAdmissionSteer("ses_multi", "msg_1")
    expect(tracker.consumePendingSteer("ses_multi", new Set(["msg_0"]))).toBe(true)
    expect(tracker.consumePendingSteer("ses_multi", new Set(["msg_0"]))).toBe(false)
    tracker.recordPreAdmissionSteer("ses_multi2", "msg_a")
    tracker.recordPreAdmissionSteer("ses_multi2", "msg_b")
    expect(tracker.consumePendingSteer("ses_multi2", new Set(["msg_a", "msg_b"]))).toBe(false)

    const capTracker = createStewardExecutionTracker(new Set(["devin"]))
    for (let i = 0; i < MAX_TRACKED_SESSIONS + 25; i += 1) capTracker.onExecutionStarted(`ses_cap_${i}`, 1, false, true)
    expect(capTracker.runningSessionIDs().length).toBeLessThanOrEqual(MAX_TRACKED_SESSIONS)
    expect(capTracker.isRunning("ses_cap_0")).toBe(false)
    expect(capTracker.isRunning(`ses_cap_${MAX_TRACKED_SESSIONS + 24}`)).toBe(true)

    const legacyConfirmed = new Map<string, Set<string>>([["ses_inb", new Set(["msg_old"])]])
    const legacyInboxObj: Record<string, unknown> = {
      confirmedUserInbox: legacyConfirmed,
      inboxSequences: new Map([["ses_inb", 3]]),
    }
    const rawInboxMap: unknown = (globalThis.__hmocStewardInboxSteerStatesV1 ??= new Map())
    if (rawInboxMap instanceof Map) rawInboxMap.set(locationKey, legacyInboxObj)

    const upgradedInbox = inboxSteerStateFor(locationKey)
    expect(Object.is(upgradedInbox, legacyInboxObj)).toBe(true)
    expect(upgradedInbox.confirmedUserInbox).toBe(legacyConfirmed)
    expect(upgradedInbox.inboxDeliveryStates).toBeInstanceOf(Map)
    expect(upgradedInbox.nextDeliveryRevision).toBe(0)

    const capInbox = createInboxSteerState()
    for (let i = 0; i < 140; i += 1) {
      handleInboxSteerEvent(inboxEnqueued("ses_inner_cap", `msg_${i}`, i + 1, `m${i}`, { metadata: { i } }), [], capInbox)
    }
    expect(capInbox.confirmedUserInbox.get("ses_inner_cap")?.size).toBe(128)
    expect(capInbox.confirmedUserInbox.get("ses_inner_cap")?.has("msg_0")).toBe(false)
    expect(capInbox.inboxDetails?.has("ses_inner_cap\0msg_0")).toBe(false)
    expect(capInbox.inboxDeliveryStates?.has("ses_inner_cap\0msg_0")).toBe(false)
    expect(capInbox.confirmedUserInbox.get("ses_inner_cap")?.has("msg_139")).toBe(true)
  })

  test("Seat A #6: startup-events FIFO buffer, Session.Info carried-over reconciliation, and dispatch-cell SSE onLifecycleEvent handover", async () => {
    const queue: Array<Record<string, unknown>> = []
    let wake: (() => void) | undefined
    const push = (ev: Record<string, unknown>): void => {
      queue.push(ev)
      wake?.()
      wake = undefined
    }
    const seen: string[] = []
    const pump = createStartupEventPump<Record<string, unknown>>({
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve
                signal.addEventListener("abort", () => resolve(), { once: true })
              })
              if (signal.aborted) break
            }
            const next = queue.shift()
            if (next !== undefined) yield next
          }
        },
      }),
      stewardProviders: new Set(["devin"]),
      replayCredentialEvent: async (ev) => { seen.push(`cred:${ev.type}`) },
    })
    lifecycle.addCleanup(() => pump.stop())

    push({ type: "session.execution.started", data: { sessionID: "ses_buf" } })
    push({ type: "session.inbox.enqueued", replay: true, data: { sessionID: "ses_buf", inboxID: "msg_replay" } })
    push({ type: "credential.updated", data: { integrationID: "devin" } })
    push({ type: "session.inbox.enqueued", data: { sessionID: "ses_buf", inboxID: "msg_live" } })
    push({ type: "session.execution.succeeded", data: { sessionID: "ses_buf" } })
    push(inboxChanged("ses_buf", "msg_live", "queue", 3))
    await flushAsync()

    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const drain = pump.mountAndDrain(async (ev) => {
      seen.push(`mounted:${String(ev["type"])}:${isRecord(ev["data"]) ? String(ev["data"]["inboxID"] ?? ev["data"]["sessionID"]) : ""}`)
      if (ev["type"] === "session.execution.started") {
        started.resolve()
        await resume.promise
      }
    })
    await started.promise
    push({ type: "credential.switched", data: { integrationID: "devin" } })
    await flushAsync()
    resume.resolve()
    await drain
    expect(seen).toEqual([
      "cred:credential.updated",
      "mounted:session.execution.started:ses_buf",
      "cred:credential.switched",
      "mounted:session.inbox.enqueued:msg_live",
      "mounted:session.execution.succeeded:ses_buf",
      "mounted:session.inbox.delivery.changed:msg_live",
    ])

    const dir = lifecycle.scratchDir("reconcile-carried-")
    const locationKey = dispatchLocationKey({ directory: dir })
    const trackerState = stewardExecutionTrackerFor(locationKey)
    for (const id of ["ses_idle_time", "ses_deleted_missing", "ses_native_switched", "ses_still_busy", "ses_minimal_mock"]) {
      trackerState.runningStewardExecutions.add(id)
    }
    const host = pluginHostDouble({ storage: hostStorage(), directory: dir })
    installControlledSessionGet(
      host,
      new Map<string, Record<string, unknown>>([
        ["ses_idle_time", { id: "ses_idle_time", model: { providerID: "devin", id: "swe-2-high" }, time: { busy: 1000, idle: 1500 } }],
        ["ses_native_switched", { id: "ses_native_switched", model: { providerID: "openai", id: "gpt-6.2-sol" }, time: { busy: 2000, idle: 1000 } }],
        ["ses_still_busy", { id: "ses_still_busy", model: { providerID: "devin", id: "swe-2-high" }, time: { busy: 2000, idle: 1000 } }],
        ["ses_minimal_mock", { id: "ses_minimal_mock", model: { providerID: "devin", id: "swe-2-high" } }],
      ]),
    )
    lifecycle.addCleanup(await setupDelegation(host.context))

    expect(trackerState.runningStewardExecutions.has("ses_idle_time")).toBe(false)
    expect(trackerState.runningStewardExecutions.has("ses_deleted_missing")).toBe(false)
    expect(trackerState.runningStewardExecutions.has("ses_native_switched")).toBe(false)
    expect(trackerState.runningStewardExecutions.has("ses_still_busy")).toBe(true)
    expect(trackerState.runningStewardExecutions.has("ses_minimal_mock")).toBe(true)

    const cellEvents: unknown[] = []
    const cellDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: lifecycle.scratchDir("cell-lifecycle-sse-"),
      storage: hostStorage(),
      spawnEngine: async () => { throw new Error("unused") },
    })
    Reflect.set(cellDriver, "isIdle", () => false)
    lifecycle.addCleanup(() => cellDriver.close())
    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    const sse = makeMockSseFetch([
      'data: {"type":"session.inbox.enqueued","replay":true,"data":{"sessionID":"ses_sse","inboxID":"msg_r"}}\n\n',
      'data: {"type":"session.inbox.enqueued","data":{"sessionID":"ses_sse","inboxID":"msg_1"}}\n\n',
      'data: {"type":"session.execution.succeeded","data":{"sessionID":"ses_sse"}}\n\n',
    ])
    const cellTok = {}
    cell.adopt({ driver: cellDriver }, cellTok, {
      resolveEndpoint: async () => ({ url: "http://127.0.0.1:1/api/event", headers: {} }),
      fetch: sse.fetch,
      onLifecycleEvent: (ev) => cellEvents.push(ev),
    })
    await cell.ensureWorkEvents("caller")
    await waitUntil(() => cellEvents.length === 2)
    expect(cellEvents.map((ev) => (isRecord(ev) ? ev["type"] : ""))).toEqual([
      "session.inbox.enqueued",
      "session.execution.succeeded",
    ])
    sse.close()
    Reflect.set(cellDriver, "isIdle", () => true)
    cell.forget(cellTok)
  })

  test("Seat B #7: replay guard on session.inbox.{delivered,cancelled} & unconditional steeringChildren cleanup", async () => {
    const inboxState = createInboxSteerState()
    const settled: string[] = []
    const sid = "ses_replay_deliv"
    const opts = { onInboxSettled: (_s: string, i: string) => settled.push(i) }
    handleInboxSteerEvent(inboxEnqueued(sid, "msg_live", 1, "keep me"), [], inboxState, undefined, undefined, opts)
    handleInboxSteerEvent({ type: "session.inbox.delivered", replay: true, durable: { seq: 10 }, data: { sessionID: sid, inboxID: "msg_live" } }, [], inboxState, undefined, undefined, opts)
    handleInboxSteerEvent({ type: "session.inbox.cancelled", metadata: { replay: true }, durable: { seq: 11 }, data: { sessionID: sid, inboxID: "msg_live" } }, [], inboxState, undefined, undefined, opts)
    expect(inboxState.confirmedUserInbox.get(sid)?.has("msg_live")).toBe(true)
    expect(settled).toEqual([])
    expect(inboxState.inboxSequences.get(sid)).toBe(1)

    handleInboxSteerEvent({ type: "session.inbox.delivered", durable: { seq: 5 }, data: { sessionID: sid, inboxID: "msg_live" } }, [], inboxState, undefined, undefined, opts)
    expect(inboxState.confirmedUserInbox.get(sid)?.has("msg_live") ?? false).toBe(false)
    expect(settled).toEqual(["msg_live"])
    expect(inboxState.inboxSequences.get(sid)).toBe(5)

    const sidClean = "ses_steering_clean"
    const h = await startDevinHarness({
      dir: lifecycle.scratchDir("steering-cleanup-"),
      storage: hostStorage(),
      ownershipRegistry: createSessionOwnershipRegistry(),
      parentSessionID: sidClean,
      addCleanup: lifecycle.addCleanup,
    })
    const { collecting } = await startTurn1(h, "turn one")
    const runtime = runtimeForDriver(h.driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return

    const origPreempt = h.driver.preemptTurn?.bind(h.driver)
    Reflect.set(h.driver, "preemptTurn", async (id: string, preemptOpts?: { readonly emitCancelFinish?: boolean }) => {
      await origPreempt?.(id, preemptOpts)
      runtime.inFlight.set(id, { phase: "admission", digest: "d2", signal: new AbortController().signal, turnId: "t2" })
    })
    expect(await serializeChildSteer(h.driver, { childSessionID: sidClean, explicitSteer: true })).toBe("preempted")
    expect(runtime.steeringChildren.has(sidClean)).toBe(false)
    runtime.inFlight.delete(sidClean)
    await collecting
  })
})
