import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { ParkedCloseReason } from "../provider-types"
import { emptyUsage } from "./language-stream"
import {
  classifyIncomingToolStep,
  closeCallsSafely,
  createTerminatedCallRing,
  formatToolErrorText,
  isActivePhase,
  isVisibleStreamPart,
  parseTrailingToolTurn,
  partitionQueuedTools,
  positiveFiniteOr,
  resolvePriorToolResponses,
  waitingCallsOf,
  type IncomingStepDecision,
  type ParkedFlightIdentity,
  type ParkedFlightRegistry,
  type ParkedFlightRegistryDeps,
  type ParkedFlightState,
  type ParkedToolCall,
  type RecentlyTerminatedRecord,
} from "./parked-step-prompt"
import { accountKeyOf } from "./runtime-account-maps"

export type { ParkedFlightRegistry } from "./parked-step-prompt"

const DEFAULT_BATCH_WINDOW_MS = 20
const DEFAULT_LONG_WAIT_WARN_MS = 120_000

interface ParkResumeReservation {
  readonly token: symbol
  readonly parkEpoch: number
  readonly authorityGen: number
  consumed: boolean
}

interface AttachedStep {
  readonly controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  readonly signal: AbortSignal
  live: boolean
  handedOff: boolean
  readonly detachAbort: () => void
}

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms)
  timer.unref?.()
  return () => clearTimeout(timer)
}

export const createParkedFlightRegistry = (deps: ParkedFlightRegistryDeps = {}): ParkedFlightRegistry => {
  const now = deps.timing?.now ?? (() => Date.now())
  const schedule = deps.timing?.schedule ?? defaultSchedule
  const batchWindowMs = positiveFiniteOr(deps.timing?.batchWindowMs, DEFAULT_BATCH_WINDOW_MS)
  const warnAfterMs = positiveFiniteOr(deps.timing?.warnAfterMs, DEFAULT_LONG_WAIT_WARN_MS)

  interface FlightRecord {
    readonly identity: ParkedFlightIdentity
    readonly foreignSessionID: string
    readonly authorityGen: number
    readonly checkAuthority: () => boolean
    readonly flightAbort: AbortController
    readonly closeBlocks: () => void
    readonly sealForStepPark?: () => readonly LanguageModelV3StreamPart[]
    readonly onVisibleOutput: () => void
    readonly onStepAttached?: () => void
    readonly cancelFromStep: () => Promise<void>
    state: ParkedFlightState
    toolChoiceNone: boolean
    activeStep: AttachedStep | undefined
    readonly bufferedParts: LanguageModelV3StreamPart[]
    readonly knownCallIds: Set<string>
    readonly consumedCallIds: Set<string>
    cancelBatchTimer: (() => void) | undefined
    cancelLongWaitTimer: (() => void) | undefined
    parkEpoch: number
    activeResumeReservation: ParkResumeReservation | undefined
    cancelCloseReason: ParkedCloseReason
  }

  const byChildSessionID = new Map<string, FlightRecord>()
  const byHostSessionId = new Map<string, FlightRecord>()
  const terminatedRing = createTerminatedCallRing()

  const liveState = (record: FlightRecord): ParkedFlightState => record.state
  const closeReasonOf = (record: FlightRecord): ParkedCloseReason =>
    liveState(record).phase === "tainted" ? "tainted" : record.cancelCloseReason

  // Monotonic FSM guard (`R-03`): once a flight enters `cancelling`, `tainted`, or
  // `idle`, never allow it to revert back to `streaming`, `batch-collecting`, or `parked`.
  const transitionState = (record: FlightRecord, next: ParkedFlightState): boolean => {
    const current = liveState(record).phase
    if (current === "idle") return next.phase === "idle"
    if (current === "tainted" && next.phase !== "idle" && next.phase !== "tainted") return false
    if (current === "cancelling" && next.phase !== "cancelling" && next.phase !== "tainted" && next.phase !== "idle") {
      return false
    }
    record.state = next
    if (next.phase !== "parked") record.activeResumeReservation = undefined
    return true
  }

  const recordConsumedCalls = (record: FlightRecord, calls: readonly ParkedToolCall[]): void => {
    for (const call of calls) {
      record.consumedCallIds.add(call.callId)
      if (record.consumedCallIds.size > 256) {
        const oldest = record.consumedCallIds.values().next().value
        if (oldest !== undefined) record.consumedCallIds.delete(oldest)
      }
    }
  }

  const clearTimers = (record: FlightRecord): void => {
    record.cancelBatchTimer?.()
    record.cancelBatchTimer = undefined
    record.cancelLongWaitTimer?.()
    record.cancelLongWaitTimer = undefined
  }

  const detachStep = (record: FlightRecord, handoff: boolean): void => {
    const step = record.activeStep
    if (step === undefined) return
    record.activeStep = undefined
    step.detachAbort()
    if (handoff) step.handedOff = true
    const wasLive = step.live
    step.live = false
    if (wasLive) {
      try { step.controller.close() } catch {}
    }
  }

  const enqueuePartOnStep = (record: FlightRecord, step: AttachedStep, part: LanguageModelV3StreamPart): boolean => {
    if (!step.live) return false
    try {
      step.controller.enqueue(part)
      if (isVisibleStreamPart(part)) record.onVisibleOutput()
      return true
    } catch {
      step.live = false
      return false
    }
  }

  const enqueueToStep = (record: FlightRecord, part: LanguageModelV3StreamPart): boolean => {
    const step = record.activeStep
    if (step !== undefined && step.live) return enqueuePartOnStep(record, step, part)
    if (liveState(record).phase === "parked") {
      record.bufferedParts.push(part)
      if (isVisibleStreamPart(part)) record.onVisibleOutput()
      return true
    }
    return false
  }

  const findOwnedRecord = (childSessionID: string, hostSessionId: string | undefined): FlightRecord | undefined => {
    const record = byChildSessionID.get(childSessionID) ?? (hostSessionId === undefined ? undefined : byHostSessionId.get(hostSessionId))
    if (record === undefined) return undefined
    return hostSessionId !== undefined && record.identity.hostSessionId !== hostSessionId ? undefined : record
  }

  const notifyDisconnect = (record: FlightRecord, call: ParkedToolCall): void => {
    deps.onClientDisconnect?.({ identity: record.identity, authorityGen: record.authorityGen, callId: call.callId, toolName: call.toolName })
  }

  const armLongWaitTimer = (record: FlightRecord): void => {
    record.cancelLongWaitTimer?.()
    record.cancelLongWaitTimer = undefined
    const epoch = ++record.parkEpoch
    record.cancelLongWaitTimer = schedule(() => {
      record.cancelLongWaitTimer = undefined
      const current = liveState(record)
      if (record.parkEpoch !== epoch || current.phase !== "parked" || current.warnedAt120s) return
      if (!transitionState(record, { ...current, warnedAt120s: true })) return
      deps.onLongWaitWarning?.({
        identity: record.identity,
        authorityGen: record.authorityGen,
        parkedMs: Math.max(0, now() - current.parkedAtMs),
        calls: current.calls,
      })
    }, warnAfterMs)
  }

  const emitToolCallsAndPark = (record: FlightRecord, calls: readonly ParkedToolCall[], step: AttachedStep): void => {
    record.activeResumeReservation = undefined
    const initialPhase = liveState(record).phase
    if (initialPhase === "cancelling" || initialPhase === "tainted" || initialPhase === "idle") {
      closeCallsSafely(calls, closeReasonOf(record))
      return
    }
    record.closeBlocks()
    for (const handoff of record.sealForStepPark?.() ?? []) {
      if (!enqueuePartOnStep(record, step, handoff)) break
    }
    for (const call of calls) {
      if (!enqueuePartOnStep(record, step, { type: "tool-call", toolCallId: call.callId, toolName: call.toolName, input: call.input ?? "{}" })) break
    }
    if (step.live) {
      enqueuePartOnStep(record, step, {
        type: "finish",
        finishReason: { unified: "tool-calls", raw: "tool-calls" },
        usage: emptyUsage(),
      })
    }
    detachStep(record, true)
    if (!transitionState(record, { phase: "parked", identity: record.identity, authorityGen: record.authorityGen, calls, queuedCalls: [], parkedAtMs: now(), warnedAt120s: false })) {
      closeCallsSafely(calls, closeReasonOf(record))
      return
    }
    armLongWaitTimer(record)
  }

  const flushBatchToParked = (record: FlightRecord): void => {
    record.cancelBatchTimer = undefined
    const current = liveState(record)
    if (current.phase !== "batch-collecting") return
    const step = record.activeStep
    if (step === undefined || !step.live) {
      terminatedRing.record(record.identity.childSessionID, "cancelled", "step-closed-before-park", record.knownCallIds)
      closeCallsSafely(current.calls, "cancelled")
      transitionState(record, { phase: "cancelling", identity: record.identity, authorityGen: record.authorityGen, deadlineMs: now() })
      if (!record.flightAbort.signal.aborted) {
        record.flightAbort.abort(new Error("native delegation: step stream closed before park handoff"))
      }
      return
    }
    emitToolCallsAndPark(record, current.calls, step)
  }

  const attachNewStep = (
    record: FlightRecord,
    controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>,
    stepSignal: AbortSignal,
  ): AttachedStep => {
    const forwardAbort = (): void => {
      if (record.activeStep?.signal !== stepSignal || record.activeStep.handedOff) return
      if (!record.flightAbort.signal.aborted) {
        record.flightAbort.abort(stepSignal.reason ?? new Error("native delegation step aborted"))
      }
    }
    const step: AttachedStep = {
      controller,
      signal: stepSignal,
      live: true,
      handedOff: false,
      detachAbort: () => stepSignal.removeEventListener("abort", forwardAbort),
    }
    record.activeStep = step
    record.onStepAttached?.()
    if (stepSignal.aborted) forwardAbort()
    else stepSignal.addEventListener("abort", forwardAbort, { once: true })
    return step
  }

  const beginCancelRecord = (
    record: FlightRecord,
    reason: ParkedCloseReason,
    deadlineMs: number,
    abortFlight: boolean,
  ): boolean => {
    record.activeResumeReservation = undefined
    const current = liveState(record)
    if (!isActivePhase(current.phase)) return false
    clearTimers(record)
    record.cancelCloseReason = reason
    const waiting = waitingCallsOf(current)
    terminatedRing.record(record.identity.childSessionID, reason === "tainted" ? "tainted" : "cancelled", reason, record.knownCallIds)
    transitionState(record, {
      phase: "cancelling",
      identity: record.identity,
      authorityGen: record.authorityGen,
      deadlineMs: now() + Math.max(0, deadlineMs),
    })
    closeCallsSafely(waiting, reason)
    if (abortFlight && !record.flightAbort.signal.aborted) {
      record.flightAbort.abort(new Error(`native delegation parked flight ${reason}`))
    }
    return true
  }

  const cancelAttachedStep = async (record: FlightRecord, step: AttachedStep | undefined): Promise<void> => {
    if (step === undefined || step.handedOff || !step.live) return
    step.detachAbort()
    step.live = false
    if (record.activeStep === step) record.activeStep = undefined
    beginCancelRecord(record, "cancelled", 0, false)
    await record.cancelFromStep()
  }

  const removeActiveIndex = (record: FlightRecord): void => {
    if (byChildSessionID.get(record.identity.childSessionID) === record) byChildSessionID.delete(record.identity.childSessionID)
    if (byHostSessionId.get(record.identity.hostSessionId) === record) byHostSessionId.delete(record.identity.hostSessionId)
  }

  const teardownRecord = (record: FlightRecord, markIdle: boolean): void => {
    record.activeResumeReservation = undefined
    clearTimers(record)
    closeCallsSafely(waitingCallsOf(record.state), "closed")
    detachStep(record, false)
    if (markIdle) transitionState(record, { phase: "idle" })
    removeActiveIndex(record)
  }

  const rejectStale = (
    childSessionID: string,
    terminatedRecord: RecentlyTerminatedRecord,
  ): Extract<IncomingStepDecision, { readonly kind: "reject" }> => ({
    kind: "reject",
    reason: terminatedRecord.status === "tainted" ? "tainted" : "terminated",
    message: `native delegation: parked flight for ${childSessionID} already ${terminatedRecord.status} (${terminatedRecord.reason}) — late Step 2 rejected`,
    ...(terminatedRecord.error === undefined ? {} : { error: terminatedRecord.error }),
  })

  const closeWithError = (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>, error: unknown): void => {
    controller.enqueue({ type: "error", error })
    controller.close()
  }

  const createResumeStream = (
    childSessionID: string,
    record: FlightRecord,
    reservation: ParkResumeReservation,
    isReservationValid: () => boolean,
    releaseReservation: () => void,
    input: {
      readonly call: LanguageModelV3CallOptions
      readonly stepSignal: AbortSignal
      readonly erroredToolCallIds?: ReadonlySet<string>
      readonly eligibleToolNames?: ReadonlySet<string>
    },
  ): ReadableStream<LanguageModelV3StreamPart> => {
    const { call, stepSignal, erroredToolCallIds, eligibleToolNames } = input
    const stepResults = parseTrailingToolTurn(call.prompt).trailingResultsById
    let step: AttachedStep | undefined
    const abortResumeStep = (pendingCalls: readonly ParkedToolCall[], message: string): void => {
      if (record.flightAbort.signal.aborted && liveState(record).phase === "parked") {
        beginCancelRecord(record, "cancelled", 0, true)
      }
      record.activeResumeReservation = undefined
      closeCallsSafely(pendingCalls, closeReasonOf(record))
      if (step !== undefined && step.live) {
        try { step.controller.enqueue({ type: "error", error: new Error(message) }) } catch { step.live = false }
        detachStep(record, false)
      }
    }
    const canContinueResume = (): boolean =>
      liveState(record).phase === "parked" &&
      !record.flightAbort.signal.aborted &&
      step !== undefined &&
      step.live
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        if (stepSignal.aborted) {
          const owned = isReservationValid()
          releaseReservation()
          if (owned) beginCancelRecord(record, "cancelled", 0, true)
          const err = stepSignal.reason instanceof Error
            ? stepSignal.reason
            : new Error(`native delegation: Step 2 aborted before attaching for ${childSessionID}`)
          closeWithError(controller, err)
          return
        }
        if (!isReservationValid()) {
          releaseReservation()
          const phase = liveState(record).phase
          const msg = byChildSessionID.get(childSessionID) !== record || record.parkEpoch !== reservation.parkEpoch
            ? `native delegation: parked flight reservation for ${childSessionID} is stale (epoch ${reservation.parkEpoch})`
            : phase !== "parked"
              ? `native delegation: parked flight for ${childSessionID} transitioned to ${phase} before Step 2 attached`
              : !record.checkAuthority()
                ? `native delegation: turn authority revoked for parked flight ${childSessionID}`
                : `native delegation: parked flight reservation for ${childSessionID} was already consumed`
          closeWithError(controller, new Error(msg))
          return
        }
        // STD-03: mark single-use consumed while retaining `activeResumeReservation` until
        // state leaves this park epoch so synchronous reentrant `inspectIncomingStep` is rejected.
        reservation.consumed = true
        const stateAtStart = liveState(record)
        if (stateAtStart.phase !== "parked" || record.flightAbort.signal.aborted) {
          if (record.flightAbort.signal.aborted && stateAtStart.phase === "parked") {
            beginCancelRecord(record, "cancelled", 0, true)
          }
          record.activeResumeReservation = undefined
          closeWithError(controller, new Error(`native delegation: parked flight for ${childSessionID} transitioned to ${liveState(record).phase} before Step 2 attached`))
          return
        }
        const priorCalls = stateAtStart.calls
        if (priorCalls.length > 0 && priorCalls.every((c) => c.clientDisconnected === true)) {
          beginCancelRecord(record, "cancelled", 0, true)
          closeWithError(controller, new Error(`native delegation: foreign MCP peer disconnected before Step 2 tool results could be delivered for ${childSessionID}`))
          return
        }
        record.cancelLongWaitTimer?.()
        record.cancelLongWaitTimer = undefined
        const initialQueued = stateAtStart.queuedCalls
        if (!transitionState(record, { ...stateAtStart, queuedCalls: [] })) {
          record.activeResumeReservation = undefined
          closeCallsSafely(initialQueued, closeReasonOf(record))
          closeWithError(controller, new Error(`native delegation: parked flight for ${childSessionID} cancelled before Step 2 attached`))
          return
        }
        record.toolChoiceNone = call.toolChoice?.type === "none"
        step = attachNewStep(record, controller, stepSignal)

        if (!canContinueResume() || stepSignal.aborted) {
          if (liveState(record).phase !== "cancelling" && liveState(record).phase !== "tainted") {
            beginCancelRecord(record, "cancelled", 0, true)
          }
          abortResumeStep(initialQueued, `native delegation: Step 2 cancelled while attaching for ${childSessionID}`)
          return
        }

        const flushBuffered = (): void => {
          if (record.bufferedParts.length === 0 || step === undefined) return
          for (const part of record.bufferedParts.splice(0)) {
            if (!enqueuePartOnStep(record, step, part)) break
          }
        }

        recordConsumedCalls(record, priorCalls)
        resolvePriorToolResponses(priorCalls, stepResults, erroredToolCallIds, canContinueResume)

        let batch: ParkedToolCall[] = [...initialQueued]
        for (;;) {
          const cur = liveState(record)
          if (!canContinueResume() || cur.phase !== "parked") {
            abortResumeStep(batch, `native delegation: Step 2 cancelled while resuming parked flight for ${childSessionID}`)
            return
          }
          if (cur.queuedCalls.length > 0) {
            batch.push(...cur.queuedCalls)
            if (!transitionState(record, { ...cur, queuedCalls: [] })) {
              abortResumeStep(batch, `native delegation: Step 2 cancelled while draining queued tool calls for ${childSessionID}`)
              return
            }
          }
          if (batch.length === 0) break
          const { admitted, rejected } = partitionQueuedTools(batch, {
            toolChoiceNone: record.toolChoiceNone,
            ...(eligibleToolNames === undefined ? {} : { eligibleToolNames }),
          })
          for (let i = 0; i < rejected.length; i += 1) {
            if (!canContinueResume()) {
              closeCallsSafely(rejected.slice(i).map((item) => item.call), closeReasonOf(record))
              break
            }
            rejected[i]!.call.resolveHttpResponse({ isError: true, text: rejected[i]!.text })
          }
          const afterReject = liveState(record)
          if (!canContinueResume() || afterReject.phase !== "parked") {
            abortResumeStep(admitted, `native delegation: Step 2 cancelled while rejecting ineligible queued tools for ${childSessionID}`)
            return
          }
          if (afterReject.queuedCalls.length > 0) {
            batch = [...admitted]
            continue
          }
          if (admitted.length > 0) {
            flushBuffered()
            if (!canContinueResume()) {
              abortResumeStep(admitted, `native delegation: Step 2 cancelled before re-parking for ${childSessionID}`)
              return
            }
            emitToolCallsAndPark(record, admitted, step)
            return
          }
          break
        }

        if (!canContinueResume() || !transitionState(record, { phase: "streaming", identity: record.identity, authorityGen: record.authorityGen })) {
          abortResumeStep([], `native delegation: Step 2 cancelled before streaming resumed for ${childSessionID}`)
          return
        }
        flushBuffered()
      },
      cancel: () => cancelAttachedStep(record, step),
    })
  }

  return {
    beginFlight(input) {
      const normalizedIdentity: ParkedFlightIdentity = {
        childSessionID: input.identity.childSessionID,
        hostSessionId: input.identity.hostSessionId,
        normalizedAccountId: accountKeyOf(input.identity.normalizedAccountId) ?? "default",
      }
      const prior = byChildSessionID.get(normalizedIdentity.childSessionID)
      if (prior !== undefined) teardownRecord(prior, false)

      const record: FlightRecord = {
        identity: normalizedIdentity,
        foreignSessionID: input.foreignSessionID,
        authorityGen: input.authorityGen,
        checkAuthority: input.checkAuthority,
        flightAbort: input.flightAbort,
        closeBlocks: input.closeBlocks,
        ...(input.sealForStepPark === undefined ? {} : { sealForStepPark: input.sealForStepPark }),
        onVisibleOutput: input.onVisibleOutput,
        ...(input.onStepAttached === undefined ? {} : { onStepAttached: input.onStepAttached }),
        cancelFromStep: input.cancelFromStep,
        state: { phase: "streaming", identity: normalizedIdentity, authorityGen: input.authorityGen },
        toolChoiceNone: input.toolChoiceNone,
        activeStep: undefined,
        bufferedParts: [],
        knownCallIds: new Set(),
        consumedCallIds: new Set(),
        cancelBatchTimer: undefined,
        cancelLongWaitTimer: undefined,
        parkEpoch: 0,
        activeResumeReservation: undefined,
        cancelCloseReason: "cancelled",
      }
      byChildSessionID.set(normalizedIdentity.childSessionID, record)
      byHostSessionId.set(normalizedIdentity.hostSessionId, record)

      return {
        identity: normalizedIdentity,
        authorityGen: input.authorityGen,
        createInitialStepStream(stepSignal, onStart) {
          let step: AttachedStep | undefined
          return new ReadableStream<LanguageModelV3StreamPart>({
            start: (controller) => {
              if (stepSignal.aborted) {
                beginCancelRecord(record, "cancelled", 0, true)
                try { controller.close() } catch {}
                onStart()
                return
              }
              step = attachNewStep(record, controller, stepSignal)
              onStart()
            },
            cancel: () => cancelAttachedStep(record, step),
          })
        },
        enqueue: (part) => enqueueToStep(record, part),
        canAcceptParts: () => (record.activeStep !== undefined && record.activeStep.live) || liveState(record).phase === "parked",
        hasLiveStepController: () => record.activeStep !== undefined && record.activeStep.live,
        closeActiveStepStream: () => detachStep(record, false),
        state: () => record.state,
      }
    },

    enqueueToolCall(childSessionID, hostSessionId, call) {
      const record = findOwnedRecord(childSessionID, hostSessionId)
      if (record === undefined) return "no-flight"
      const current = liveState(record)
      if (current.phase === "cancelling") { call.closeHttpResponse(record.cancelCloseReason); return "rejected-inline" }
      if (current.phase === "tainted") { call.closeHttpResponse("tainted"); return "rejected-inline" }
      if (current.phase === "idle") return "no-flight"
      if (record.toolChoiceNone) {
        call.resolveHttpResponse({ isError: true, text: formatToolErrorText(`Tool "${call.toolName}" is disabled on this step (toolChoice: none).`) })
        return "rejected-inline"
      }
      record.knownCallIds.add(call.callId)
      if (current.phase === "streaming") {
        transitionState(record, { phase: "batch-collecting", identity: record.identity, authorityGen: record.authorityGen, calls: [call], windowEndsAtMs: now() + batchWindowMs })
        record.cancelBatchTimer = schedule(() => flushBatchToParked(record), batchWindowMs)
        return "accepted"
      }
      const nextState: ParkedFlightState = current.phase === "batch-collecting"
        ? { ...current, calls: [...current.calls, call] }
        : { ...current, queuedCalls: [...current.queuedCalls, call] }
      if (!transitionState(record, nextState)) {
        call.closeHttpResponse(closeReasonOf(record))
        return "rejected-inline"
      }
      return "accepted"
    },

    markClientDisconnected(childSessionID, hostSessionId, callId) {
      const record = findOwnedRecord(childSessionID, hostSessionId)
      if (record === undefined) return false
      const current = liveState(record)
      if (current.phase === "batch-collecting") {
        const match = current.calls.find((c) => c.callId === callId)
        if (match === undefined) return false
        notifyDisconnect(record, match)
        const latest = liveState(record)
        if (latest.phase !== "batch-collecting") return true
        const remaining = latest.calls.filter((c) => c.callId !== callId)
        if (remaining.length === 0) {
          record.cancelBatchTimer?.()
          record.cancelBatchTimer = undefined
          transitionState(record, { phase: "streaming", identity: record.identity, authorityGen: record.authorityGen })
        } else {
          transitionState(record, { ...latest, calls: remaining })
        }
        return true
      }
      if (current.phase === "parked") {
        const queuedMatch = current.queuedCalls.find((c) => c.callId === callId)
        if (queuedMatch !== undefined) {
          notifyDisconnect(record, queuedMatch)
          const latest = liveState(record)
          if (latest.phase === "parked") {
            transitionState(record, { ...latest, queuedCalls: latest.queuedCalls.filter((c) => c.callId !== callId) })
          }
          return true
        }
        const parkedMatch = current.calls.find((c) => c.callId === callId)
        if (parkedMatch !== undefined && parkedMatch.clientDisconnected !== true) {
          notifyDisconnect(record, parkedMatch)
          const latest = liveState(record)
          if (latest.phase === "parked") {
            transitionState(record, {
              ...latest,
              calls: latest.calls.map((c) => (c.callId === callId ? { ...c, clientDisconnected: true } : c)),
            })
          }
          return true
        }
      }
      return false
    },

    inspectIncomingStep(childSessionID, prompt) {
      const record = byChildSessionID.get(childSessionID)
      const terminated = terminatedRing.get(childSessionID)
      const currentPendingCallIds =
        record !== undefined && record.state.phase === "parked"
          ? new Set(record.state.calls.map((c) => c.callId))
          : undefined
      const { trailing, classification } = classifyIncomingToolStep({
        prompt,
        ...(currentPendingCallIds === undefined ? {} : { currentPendingCallIds }),
        ...(record === undefined ? {} : { consumedCallIds: record.consumedCallIds }),
        ...(terminated === undefined ? {} : { terminatedRecords: terminated }),
      })

      if (record !== undefined) {
        if (record.state.phase === "cancelling") {
          return trailing.hasTrailingToolTurn
            ? { kind: "reject", reason: "cancelling", message: `native delegation: parked flight for ${childSessionID} is cancelling — late Step 2 rejected` }
            : { kind: "none" }
        }
        if (record.state.phase === "tainted") {
          if (trailing.hasTrailingToolTurn) {
            return { kind: "reject", reason: "tainted", message: `native delegation: parked flight for ${childSessionID} is tainted (${record.state.reason}) — late Step 2 rejected` }
          }
          removeActiveIndex(record)
          return { kind: "none" }
        }
        if (record.state.phase === "parked") {
          if (classification.kind === "no-trailing-tool-turn") return { kind: "none" }
          if (classification.kind === "stale-terminated") return rejectStale(childSessionID, classification.record)
          if (record.activeResumeReservation?.parkEpoch === record.parkEpoch) {
            return {
              kind: "reject",
              reason: "reserved",
              message: `native delegation: parked flight for ${childSessionID} already has an active Step 2 reservation`,
            }
          }
          if (classification.kind === "stale-consumed") {
            return {
              kind: "reject",
              reason: "consumed",
              message: `native delegation: parked flight for ${childSessionID} already consumed tool call(s) (${classification.matchedIds.join(", ")}) — replayed Step 2 rejected`,
            }
          }
          const reservation: ParkResumeReservation = {
            token: Symbol("park-resume"),
            parkEpoch: record.parkEpoch,
            authorityGen: record.authorityGen,
            consumed: false,
          }
          record.activeResumeReservation = reservation
          const isReservationValid = (): boolean =>
            !reservation.consumed &&
            byChildSessionID.get(childSessionID) === record &&
            record.authorityGen === reservation.authorityGen &&
            liveState(record).phase === "parked" &&
            !record.flightAbort.signal.aborted &&
            record.parkEpoch === reservation.parkEpoch &&
            record.activeResumeReservation?.token === reservation.token &&
            record.checkAuthority()
          const releaseReservation = (): void => {
            if (record.activeResumeReservation?.token === reservation.token && !reservation.consumed) {
              record.activeResumeReservation = undefined
            }
          }
          return {
            kind: "resume",
            identity: record.identity,
            authorityGen: record.authorityGen,
            parkEpoch: reservation.parkEpoch,
            isReservationValid,
            releaseReservation,
            resume: (resumeInput) =>
              createResumeStream(childSessionID, record, reservation, isReservationValid, releaseReservation, resumeInput),
          }
        }
      }

      if (classification.kind === "stale-terminated") return rejectStale(childSessionID, classification.record)
      return { kind: "none" }
    },

    beginCancel(childSessionID, reason, deadlineMs, options) {
      const record = byChildSessionID.get(childSessionID)
      return record === undefined ? false : beginCancelRecord(record, reason, deadlineMs, options?.abortFlight !== false)
    },

    beginCancelAll(reason, deadlineMs) {
      for (const record of [...byChildSessionID.values()]) beginCancelRecord(record, reason, deadlineMs, true)
    },

    markTainted(childSessionID, reason) {
      const record = byChildSessionID.get(childSessionID)
      if (record === undefined) return
      record.activeResumeReservation = undefined
      clearTimers(record)
      const current = liveState(record)
      closeCallsSafely(waitingCallsOf(current), "tainted")
      if (record.knownCallIds.size === 0 && current.phase === "streaming") {
        transitionState(record, { phase: "idle" })
        removeActiveIndex(record)
        return
      }
      terminatedRing.record(childSessionID, "tainted", reason, record.knownCallIds)
      // Leave any live step controller open so TurnStreamFinalizer can flush unresolved tool results before closing.
      transitionState(record, { phase: "tainted", identity: record.identity, authorityGen: record.authorityGen, reason })
    },

    completeFlight(childSessionID, authorityGen, terminalError) {
      const record = byChildSessionID.get(childSessionID)
      if (record === undefined || record.authorityGen !== authorityGen || record.state.phase === "tainted") return
      record.activeResumeReservation = undefined
      clearTimers(record)
      const current = liveState(record)
      const waiting = waitingCallsOf(current)
      if (waiting.length > 0) {
        terminatedRing.record(childSessionID, "cancelled", "flight-ended-before-resume", record.knownCallIds, terminalError)
        closeCallsSafely(waiting, "closed")
      } else if (current.phase === "cancelling" && terminalError !== undefined) {
        terminatedRing.attachErrorToLatest(childSessionID, terminalError)
      }
      transitionState(record, { phase: "idle" })
      removeActiveIndex(record)
    },

    forgetSession(childSessionID) {
      const record = byChildSessionID.get(childSessionID)
      if (record !== undefined) teardownRecord(record, true)
      terminatedRing.delete(childSessionID)
    },

    clearAll() {
      for (const record of [...byChildSessionID.values()]) teardownRecord(record, true)
      byChildSessionID.clear()
      byHostSessionId.clear()
      terminatedRing.clear()
    },

    stateOf: (childSessionID) => byChildSessionID.get(childSessionID)?.state ?? { phase: "idle" },
    identityOf: (childSessionID) => {
      const record = byChildSessionID.get(childSessionID)
      return record === undefined || record.state.phase === "idle" ? undefined : record.identity
    },
    isActiveFor: (childSessionID) => {
      const record = byChildSessionID.get(childSessionID)
      return record !== undefined && isActivePhase(record.state.phase)
    },
    isParkedOrCollecting: (childSessionID) => {
      const phase = byChildSessionID.get(childSessionID)?.state.phase
      return phase === "parked" || phase === "batch-collecting"
    },
    isToolChoiceNone: (childSessionID) => byChildSessionID.get(childSessionID)?.toolChoiceNone === true,
    isStepSignalActive: (childSessionID, signal) => {
      const step = byChildSessionID.get(childSessionID)?.activeStep
      return step !== undefined && step.live && !step.handedOff && step.signal === signal
    },
    hasAnyActive: () => [...byChildSessionID.values()].some((record) => isActivePhase(record.state.phase)),
    activeEntries: () =>
      [...byChildSessionID.values()].flatMap((record) =>
        isActivePhase(record.state.phase)
          ? [{ identity: record.identity, foreignSessionID: record.foreignSessionID, authorityGen: record.authorityGen, phase: record.state.phase }]
          : [],
      ),
  }
}
