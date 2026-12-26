import { AcpError, type PromptOutcome } from "../../acp"
import { currentSettingsView } from "../../core/native-binding"
import { createFenceHold } from "../bridge/directive"
import { createNativeObservations } from "../native-observations"
import type { CanonicalHarnessSession, OwnedTrajectoryBinding } from "../provider-types"
import type { TurnAuthorityHandle } from "./admission-authority"
import type { AdmissionBindingCursor } from "./admission-engine"
import { clearClaimedPostAbortWake, noteTurnAborted } from "./admission-abort"
import { isBridgeEnabled } from "./bridge-grants"
import { sessionCancelSettleMs } from "./cancel-deadline"
import type { RetryInvocation } from "./engine-retry"
import { type RuntimeServingSession } from "./engine-session"
import { subagentTrackerFor } from "./foreign-subagents"
import { journal, forgetSelection } from "./journal"
import { emptyUsage } from "./language-stream"
import { evictSessionMaps, forceSettleTimedOutTurn, settleBoundedCancel, settleIdle } from "./lifecycle"
import { cancelSessionMcpBridgeInFlight } from "./mcp-bridge-session"
import type { NativeOutcomeDetail } from "./permission-outcomes"
import { cancelTurnPermissions, clearTurnSettledAsks } from "./permission-asks"
import {
  type TurnSideEffects,
  createTurnSideEffects,
  hasTurnSideEffects,
  failoverPromptOnQuota,
  isQuotaStopReason,
  quotaStopReasonError,
} from "./quota-failover"
import type { ProviderRuntime, TurnCallbackSource } from "./state"
import { accountKeyOf } from "./runtime-account-maps"
import { createTurnUpdateEmitter } from "./turn-emit"
import { createTurnStreamFinalizer } from "./turn-finalizer"
import { type TurnStreamState, createTurnReachabilityObserver, emitTurnPrelude, recordBridgeDroppedFallback, recoverFailedTurn, settleTurn } from "./turn-settlement"
import { clearTurnSinks } from "./turn-sinks"
import { createUsageBoundTracker } from "./turn-stream-usage"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"

export interface Turn {
  readonly session: RuntimeServingSession
  readonly hostSessionId: string
  readonly authorizeReconcileSession?: (session: CanonicalHarnessSession) => void
  readonly key: string
  readonly parentage: "root" | "child"
  readonly cursor: AdmissionBindingCursor
  readonly childSessionID: string
  readonly roleAgent: string
  readonly sourceMessageID: string
  readonly sent: OwnedTrajectoryBinding
  readonly prior: OwnedTrajectoryBinding
  readonly text: string
  readonly effectiveModel?: string
  readonly retry: RetryInvocation
  readonly claim: string
  readonly promotion?: { readonly canonicalKey: string; readonly replaces: string }
  readonly driverNotes?: readonly string[]
  readonly effortRequested?: boolean
  readonly selectionID?: string
  readonly authority?: TurnAuthorityHandle
  readonly ownershipTurnId?: string
  readonly servedInputIds?: ReadonlySet<string>
  readonly flightAbort?: AbortController
  readonly stepSignal?: AbortSignal
  readonly toolChoiceNone?: boolean
}

type TurnAbortMode =
  | { readonly kind: "steer" }
  | { readonly kind: "preempt" }
  | { readonly kind: "host-abort"; readonly reason: unknown }
  | { readonly kind: "stream-cancel" }

export const turnStream = (runtime: ProviderRuntime, turn: Turn): ReadableStream<LanguageModelV3StreamPart> => {
  const sideEffects: TurnSideEffects = createTurnSideEffects()
  const streamState: TurnStreamState = {
    clientCancelled: false,
    preemptedForSteer: false,
    cancelTimedOut: false,
    emittedVisibleOutput: false,
    usage: emptyUsage(),
    reachabilityDenials: 0,
    producedText: false,
    turnText: "",
    bridgeTurnDone: false,
    thoughtChunks: 0,
    thoughtChars: 0,
    blockSeq: 0,
    bridgeHeldJournaled: false,
    live: true,
    controller: undefined,
    sideEffects,
  }
  let attemptSettled = false
  let attemptAbort = new AbortController()
  let attemptCancelPromise: Promise<void> | undefined
  const flightAbort = turn.flightAbort ?? new AbortController()
  const flightSignal = flightAbort.signal
  const initialStepSignal = turn.stepSignal ?? turn.retry.signal
  const flightRetry: RetryInvocation = {
    ...turn.retry,
    signal: flightSignal,
  }
  const turnAbort = new AbortController()
  const turnId = `${turn.childSessionID}:${turn.sent.turn}:${++runtime.activeTurnSeq}`
  let markSettled: () => void = () => {}
  const settled = new Promise<void>((resolve) => { markSettled = resolve })
  runtime.settlingTurns.set(turn.childSessionID, settled)
  let activeTurn: Turn = { ...turn, retry: flightRetry }
  const authorityGen = turn.authority?.key.generation ?? 0
  const permissionScope = () => ({
    ...(activeTurn.sent.accountId === undefined ? {} : { accountId: activeTurn.sent.accountId }),
    scoped: true,
    ...(turn.authority === undefined ? {} : { turnGeneration: turn.authority.key.generation }),
  })
  const disarmForeignTurn = (): void => {
    if (!turnAbort.signal.aborted) {
      turnAbort.abort(
        flightSignal.aborted
          ? flightSignal.reason
          : new Error("native delegation turn settled"),
      )
    }
    if (!attemptAbort.signal.aborted) attemptAbort.abort(turnAbort.signal.reason)
    if (runtime.activeForeignTurns.getFor(activeTurn.sent.accountId, activeTurn.sent.foreignSessionID)?.turnId === turnId) {
      runtime.activeForeignTurns.deleteFor(activeTurn.sent.accountId, activeTurn.sent.foreignSessionID)
    }
  }
  const observations = createNativeObservations({
    identity: { childSessionID: turn.childSessionID, foreignSessionID: turn.sent.foreignSessionID, turn: turn.sent.turn },
    profile: runtime.options.profile,
    reachability: createTurnReachabilityObserver(runtime, turn, streamState),
  })
  const foreignSubagents = subagentTrackerFor(runtime, turn.childSessionID, turn.sent.foreignSessionID, turn.sent.accountId, true)
  const openBlocks = { text: "", reasoning: "" }
  const holdsFence = isBridgeEnabled(runtime.options.bridge) && turn.sent.bridge?.enabled === true
  const fenceHold = createFenceHold()
  const turnOutcomeNotes: NativeOutcomeDetail[] = []
  const usageTracker = createUsageBoundTracker(runtime, streamState, sideEffects)
  const sendCancelOnce = (): Promise<void> => {
    if (attemptSettled) return Promise.resolve()
    streamState.clientCancelled = true
    attemptCancelPromise ??= activeTurn.session
      .cancelSession(activeTurn.hostSessionId, activeTurn.sent.foreignSessionID)
      .catch(() => { })
    return attemptCancelPromise
  }
  const abortTurn = async (mode: TurnAbortMode): Promise<void> => {
    const wasAttemptSettled = attemptSettled
    const ownsLiveRoute =
      runtime.activeForeignTurns.getFor(activeTurn.sent.accountId, activeTurn.sent.foreignSessionID)?.turnId === turnId
    turn.authority?.revoke("cancelled")
    runtime.parkedFlights.beginCancel(
      activeTurn.childSessionID,
      mode.kind === "steer" ? "steered" : "cancelled",
      sessionCancelSettleMs(),
      { abortFlight: false },
    )
    if (mode.kind === "steer") {
      streamState.preemptedForSteer = true
      cancelSessionMcpBridgeInFlight(runtime, activeTurn.hostSessionId, activeTurn.childSessionID)
      if (ownsLiveRoute) runtime.permissionRouter.abortParentSubagents(activeTurn.sent.foreignSessionID, activeTurn.sent.accountId, true)
      disarmForeignTurn()
      cancelTurnPermissions(runtime, activeTurn.sent.foreignSessionID, activeTurn.childSessionID, turnId, permissionScope())
      if (!wasAttemptSettled) await sendCancelOnce()
      return
    }
    const announces = mode.kind !== "preempt"
    if (announces) noteTurnAborted(runtime, turn.childSessionID)
    cancelSessionMcpBridgeInFlight(
      runtime,
      activeTurn.hostSessionId,
      activeTurn.childSessionID,
      mode.kind === "host-abort" && mode.reason instanceof Error ? mode.reason : undefined,
    )
    if (ownsLiveRoute) runtime.permissionRouter.abortParentSubagents(activeTurn.sent.foreignSessionID, activeTurn.sent.accountId, true)
    if (announces) usageTracker.flush()
    disarmForeignTurn()
    cancelTurnPermissions(runtime, activeTurn.sent.foreignSessionID, activeTurn.childSessionID, turnId, permissionScope())
    if (!wasAttemptSettled) await sendCancelOnce()
  }
  const collectOutcomeNote = (detail: NativeOutcomeDetail): void => {
    if (attemptSettled || turnAbort.signal.aborted) return
    turnOutcomeNotes.push(detail)
  }

  let runPromise: Promise<void> | undefined
  let abortCancelTimer: ReturnType<typeof setTimeout> | undefined
  const clearAbortCancelTimer = (): void => {
    if (abortCancelTimer !== undefined) {
      clearTimeout(abortCancelTimer)
      abortCancelTimer = undefined
    }
  }

  const enqueue = (part: LanguageModelV3StreamPart): void => {
    if (!streamState.live) return
    flightHandle.enqueue(part)
  }

  const closeBlock = (kind: "text" | "reasoning"): void => {
    const id = openBlocks[kind]
    if (id === "") return
    openBlocks[kind] = ""
    enqueue(kind === "text" ? { type: "text-end", id } : { type: "reasoning-end", id })
  }

  const closeBlocks = (): void => {
    closeBlock("text")
    closeBlock("reasoning")
  }
  const canPresent = (): boolean => streamState.live && flightHandle.canAcceptParts()

  const flightHandle = runtime.parkedFlights.beginFlight({
    identity: {
      childSessionID: turn.childSessionID,
      hostSessionId: turn.hostSessionId,
      normalizedAccountId: accountKeyOf(turn.sent.accountId) ?? "default",
    },
    foreignSessionID: turn.sent.foreignSessionID,
    authorityGen,
    checkAuthority: () => (turn.authority === undefined ? !flightSignal.aborted : turn.authority.owns()),
    flightAbort,
    toolChoiceNone: turn.toolChoiceNone === true,
    closeBlocks,
    sealForStepPark: () => observations.sealForStepPark(),
    onVisibleOutput: () => {
      streamState.emittedVisibleOutput = true
    },
    onStepAttached: () => {
      streamState.emittedVisibleOutput = false
    },
    cancelFromStep: async () => {
      clearAbortCancelTimer()
      streamState.live = false
      await abortTurn({ kind: "stream-cancel" })
      await settleBoundedCancel(runtime, { ...buildTimeoutBase(), runPromise })
    },
  })

  const streamText = (delta: string): void => {
    if (!canPresent()) return
    if (openBlocks.text === "") {
      openBlocks.text = `text-${turn.sent.turn}-${streamState.blockSeq++}`
      enqueue({ type: "text-start", id: openBlocks.text })
    }
    enqueue({ type: "text-delta", id: openBlocks.text, delta })
  }

  const streamReasoning = (delta: string): void => {
    if (!canPresent()) return
    if (openBlocks.reasoning === "") {
      openBlocks.reasoning = `reasoning-${turn.sent.turn}-${streamState.blockSeq++}`
      enqueue({ type: "reasoning-start", id: openBlocks.reasoning })
    }
    enqueue({ type: "reasoning-delta", id: openBlocks.reasoning, delta })
  }

  const settleHeldFence = (disposition: "released" | "dropped", reason: string): void => {
    const held = fenceHold.drain()
    if (held.candidate) {
      streamState.bridgeHeldJournaled = true
      journal(runtime, { event: "bridge-held", session: turn.childSessionID, turn: turn.sent.turn, disposition, reason, text: held.text })
    }
    if (disposition === "released" && held.text !== "") streamText(held.text)
  }

  let disposeEmitter: () => void = () => {}

  const finalizer = createTurnStreamFinalizer({
    stopUpdates: () => {
      attemptSettled = true
      disposeEmitter()
      disarmForeignTurn()
      foreignSubagents?.bindHeldSink?.(undefined)
    },
    settleHeldFence,
    closeBlocks,
    flushUnsettled: (resolveHeld, options) => observations.flushUnsettled(resolveHeld, options),
    resolveHeldOutcome: (id, cancelled) => foreignSubagents?.heldOutcome?.(id, cancelled),
    isWritable: () => streamState.live && flightHandle.hasLiveStepController(),
    enqueue,
    closeStream: () => {
      streamState.live = false
      flightHandle.closeActiveStepStream()
    },
  })
  foreignSubagents?.bindHeldSink?.((sourceToolCallId, outcome) => {
    if (attemptSettled || finalizer.isFinalized()) return
    const parts = observations.settleHeldParts(sourceToolCallId, outcome)
    if (parts.length > 0) {
      closeBlocks()
      for (const part of parts) enqueue(part)
    }
  })

  const emitter = createTurnUpdateEmitter({
    runtime, turn, sideEffects, streamState, observations, foreignSubagents, usageTracker,
    activeTurn: () => activeTurn, holdsFence, fenceHold, enqueue, closeBlocks, streamText, streamReasoning,
    attemptSettled: () => attemptSettled,
  })
  const emit = emitter.emit
  disposeEmitter = emitter.dispose
  const recordCallbackAcceptance = (source: TurnCallbackSource): void => {
    if (attemptSettled || turnAbort.signal.aborted) return
    turn.retry.observeAcceptance()
    if (source === "permission") sideEffects.permissionAsks += 1
  }
  const settle = (outcome: PromptOutcome | undefined, error: unknown): Promise<void> => {
    usageTracker.flush()
    return settleTurn(runtime, {
      disarmForeignTurn, foreignSubagents, turn: activeTurn, turnId, finalizer, settleHeldFence, closeBlocks, observations,
      enqueue, turnOutcomeNotes, onAbort, emit, collectOutcomeNote, streamState,
    }, outcome, error)
  }

  const buildTimeoutBase = () => ({
    hostSessionId: activeTurn.hostSessionId,
    childSessionID: activeTurn.childSessionID,
    foreignSessionID: activeTurn.sent.foreignSessionID,
    ...(activeTurn.sent.accountId === undefined ? {} : { accountId: activeTurn.sent.accountId }),
    scoped: true,
    turnNumber: activeTurn.sent.turn,
    turnId,
    ...(turn.authority === undefined ? {} : { turnGeneration: turn.authority.key.generation }),
    claimSignal: activeTurn.retry.signal,
    streamState,
    revokeAuthority: () => turn.authority?.revoke("timed_out"),
    finalizer,
    finalizeBridgeDropped: () => recordBridgeDroppedFallback(runtime, activeTurn, streamState, "interrupted"),
    disarmForeignTurn,
    emit,
    collectOutcomeNote,
    settled,
    markSettled,
    closeSession: () => activeTurn.session.close(),
  })

  const timeoutTurn = async (error: Error, deadlineMs: number): Promise<void> => {
    clearAbortCancelTimer()
    await forceSettleTimedOutTurn(runtime, { ...buildTimeoutBase(), deadlineMs, taintOnIsolate: false, terminalError: error })
  }

  const run = async (): Promise<void> => {
    emitTurnPrelude(runtime, turn, turnId, enqueue)
    runtime.sinks.setFor(turn.sent.accountId, turn.sent.foreignSessionID, emit)
    runtime.noteCollectors.setFor(turn.sent.accountId, turn.sent.foreignSessionID, collectOutcomeNote)
    runtime.turnAcceptance.setFor(turn.sent.accountId, turn.sent.foreignSessionID, recordCallbackAcceptance)
    runtime.activeTurnTimeouters.set(turn.childSessionID, timeoutTurn)
    try {
      let failoverAttempted = false
      for (; ;) {
        if (turnAbort.signal.aborted || activeTurn.retry.signal.aborted) {
          throw turnAbort.signal.reason ?? activeTurn.retry.signal.reason
        }
        activeTurn.authority?.require("before-prompt")
        attemptSettled = false
        attemptCancelPromise = undefined
        attemptAbort = new AbortController()
        runtime.inFlight.set(activeTurn.childSessionID, {
          phase: "executing",
          digest: activeTurn.claim,
          signal: activeTurn.retry.signal,
          ...(activeTurn.ownershipTurnId === undefined ? {} : { turnId: activeTurn.ownershipTurnId }),
          ...(activeTurn.authority === undefined ? {} : { generation: activeTurn.authority.key.generation, attemptId: activeTurn.authority.attemptId }),
          ...(activeTurn.servedInputIds === undefined ? {} : { inputIds: activeTurn.servedInputIds }),
        })
        runtime.activeForeignTurns.setFor(activeTurn.sent.accountId, activeTurn.sent.foreignSessionID, {
          nativeSessionID: activeTurn.childSessionID,
          agent: activeTurn.roleAgent,
          cwd: runtime.options.cwd,
          turnId,
          signal: attemptAbort.signal,
          source: {
            type: "tool",
            messageID: activeTurn.sourceMessageID,
            id: turnId,
          },
          settled,
          cancelTurn: async (reason?: "steer") => {
            if (turnAbort.signal.aborted) return
            if (runtime.activeForeignTurns.getFor(activeTurn.sent.accountId, activeTurn.sent.foreignSessionID)?.turnId !== turnId) return
            streamState.clientCancelled = true
            await abortTurn(reason === "steer" ? { kind: "steer" } : { kind: "preempt" })
          },
        })
        try {
          let promptOutcome: PromptOutcome
          try {
            promptOutcome = await activeTurn.session.prompt(
              activeTurn.hostSessionId,
              activeTurn.sent.foreignSessionID,
              activeTurn.text,
              attemptAbort.signal,
            )
          } finally {
            attemptSettled = true
            if (!attemptAbort.signal.aborted) attemptAbort.abort(new Error("native delegation attempt settled"))
            cancelTurnPermissions(runtime, activeTurn.sent.foreignSessionID, activeTurn.childSessionID, turnId, permissionScope())
          }
          if (streamState.cancelTimedOut || finalizer.isFinalized()) break
          if (isQuotaStopReason(runtime.options.profile.dialect, promptOutcome.stopReason)) {
            if (!activeTurn.retry.accepted() && !hasTurnSideEffects(sideEffects)) {
              activeTurn.retry.rejectPromptAttempt()
            }
            throw quotaStopReasonError(runtime, promptOutcome.stopReason)
          }
          const assistantAuthMessage = runtime.options.profile.dialect.detectAssistantAuthFailure?.({
            assistantText: streamState.turnText,
            stopReason: promptOutcome.stopReason,
            hasToolCalls: sideEffects.toolCalls > 0 || sideEffects.subagentEvents > 0,
            hasReasoning: streamState.thoughtChunks > 0,
          })
          if (assistantAuthMessage !== undefined) {
            throw new AcpError(-32000, assistantAuthMessage, undefined, "prompt", runtime.options.profile.dialect)
          }
          await settle(promptOutcome, undefined)
          break
        } catch (promptError) {
          if (!failoverAttempted) {
            const fo = await failoverPromptOnQuota(runtime, activeTurn, promptError, sideEffects, turnAbort.signal)
            if (fo.kind === "aborted") {
              if (fo.prior !== undefined) {
                activeTurn = { ...activeTurn, prior: fo.prior }
                activeTurn.cursor.prior = fo.prior
              }
              throw promptError
            }
            if (fo.kind === "applied") {
              failoverAttempted = true
              usageTracker.dispose()
              streamState.usage = emptyUsage()
              activeTurn = {
                ...activeTurn,
                sent: fo.sent,
                prior: fo.prior,
                effectiveModel: fo.effectiveModel,
                driverNotes: [...(activeTurn.driverNotes ?? []), fo.note],
              }
              activeTurn.cursor.prior = fo.prior
              if (turnAbort.signal.aborted || activeTurn.retry.signal.aborted) {
                throw promptError
              }
              enqueue({ type: "response-metadata", modelId: fo.effectiveModel })
              continue
            }
          }
          throw promptError
        }
      }
    } catch (error) {
      disarmForeignTurn()
      if (streamState.cancelTimedOut || finalizer.isFinalized()) return
      const finalError = await recoverFailedTurn(runtime, activeTurn, sideEffects, error)
      await settle(undefined, finalError)
    } finally {
      clearAbortCancelTimer()
      disposeEmitter()
      usageTracker.dispose()
      disarmForeignTurn()
      foreignSubagents?.bindHeldSink?.(undefined)
      turn.retry.signal.removeEventListener("abort", onAbort)
      flightSignal.removeEventListener("abort", onAbort)
      runtime.parkedFlights.completeFlight(turn.childSessionID, authorityGen)
      if (!streamState.cancelTimedOut) cancelTurnPermissions(runtime, activeTurn.sent.foreignSessionID, turn.childSessionID, turnId, permissionScope())
      clearTurnSettledAsks(runtime, turn.sent.foreignSessionID, turnId, turn.sent.accountId, true)
      clearTurnSinks(
        runtime,
        turn.sent.foreignSessionID,
        emit,
        collectOutcomeNote,
        (lease) =>
          (lease.signal === undefined || lease.signal === flightSignal) &&
          (turn.authority === undefined || lease.generation === undefined || lease.generation === turn.authority.key.generation),
        turn.sent.accountId,
        true,
      )
      const currentClaim = runtime.inFlight.get(turn.childSessionID)
      if (
        currentClaim?.signal === flightSignal &&
        (turn.authority === undefined || currentClaim.generation === undefined || currentClaim.generation === turn.authority.key.generation)
      ) {
        runtime.inFlight.delete(turn.childSessionID)
        runtime.admissionAccountIds.delete(turn.childSessionID)
      }
      turn.authority?.revoke("settled")
      clearClaimedPostAbortWake(runtime, turn.childSessionID, initialStepSignal)
      clearClaimedPostAbortWake(runtime, turn.childSessionID, flightSignal)
      if (runtime.deletedSessions.has(turn.childSessionID)) evictSessionMaps(runtime, turn.childSessionID)
      settleIdle(runtime)
      if (runtime.settlingTurns.get(turn.childSessionID) === settled) runtime.settlingTurns.delete(turn.childSessionID)
      if (runtime.activeTurnTimeouters.get(turn.childSessionID) === timeoutTurn) {
        runtime.activeTurnTimeouters.delete(turn.childSessionID)
      }
      forgetSelection(runtime, turn.selectionID)
      markSettled()
    }
  }

  const onAbort = (): void => {
    void abortTurn({ kind: "host-abort", reason: flightSignal.reason })
    if (abortCancelTimer === undefined && !attemptSettled && !streamState.cancelTimedOut && !finalizer.isFinalized()) {
      const deadlineMs = sessionCancelSettleMs()
      abortCancelTimer = setTimeout(() => {
        abortCancelTimer = undefined
        if (attemptSettled || streamState.cancelTimedOut || finalizer.isFinalized()) return
        void forceSettleTimedOutTurn(runtime, {
          ...buildTimeoutBase(),
          deadlineMs,
          taintOnIsolate: true,
          terminalError: new Error(`native delegation: foreign turn did not settle after cancellation within ${deadlineMs}ms`),
        })
      }, deadlineMs)
      abortCancelTimer.unref?.()
    }
  }
  if (flightSignal.aborted) onAbort()
  else flightSignal.addEventListener("abort", onAbort, { once: true })

  return flightHandle.createInitialStepStream(initialStepSignal, () => {
    runPromise = run()
  })
}
