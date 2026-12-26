import type { SessionUpdate, UpdateMeta, PromptOutcome } from "../../acp"
import { currentSettingsView, isOwnedTrajectoryBinding, type InputDisposition } from "../../core/native-binding"
import { parseBridgeDirective, BRIDGE_FENCE } from "../bridge/directive"
import type { createNativeObservations } from "../native-observations"
import type { ForeignSubagentTracker } from "../native-subagent-children"
import { classifyForeignReachability } from "../../foreign-reachability"
import { LaunchResolutionError } from "../../launch-resolution"
import { CAPACITY_FAILURE_REMEDY } from "../../wire-dialect-core"
import type { OwnedTrajectoryBinding } from "../provider-types"
import { ownerScopeForRoot, toolKey, type OwnerScope } from "../tool-owner"
import { clearTaintedForeignSession } from "./admission-abort"
import { cancelEvidenceGuard } from "./admission-authority"
import { persistSettlement, reconcileAmbiguous } from "./binding-recovery"
import { persistBinding, promotePendingSwitchBinding } from "./binding-storage"
import { isBridgeEnabled } from "./bridge-grants"
import { retireBridgeLedger, promoteBridgeLedger, bridgeFinishEmit } from "./bridge-turn"
import { detectForeignCompactionCapability } from "./compaction-sync"
import { presentForeignError } from "./engine-auth"
import { TrajectoryAdmissionRefusal } from "./engine-policy"
import { terminalForeignFailure } from "./engine-session"
import { evictForeignBinding } from "./foreign-subagents"
import {
  computeSettlementInputState,
  emitTurnPreludeCore,
  recordInterruptedUsageJournal,
  resolveCancelFinishUnified,
  resolveInterruptedOrCompletedFinish,
} from "./turn-settlement-helpers"
import { journal } from "./journal"
import { stopReasonVerdict, emitTurnOutcomeNotes } from "./language-stream"
import { closeSessionMcpBridge, promoteSessionMcpBridge } from "./mcp-bridge-session"
import type { NativeOutcomeDetail } from "./permission-outcomes"
import { cancelTurnPermissions } from "./permission-asks"
import { hasTurnSideEffects, type TurnSideEffects } from "./quota-failover"
import { accountKeyOf } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"
import { createTurnStreamFinalizer, type TurnStreamFinalizer } from "./turn-finalizer"
import type { Turn } from "./turn-stream"
import { clearTurnSinks } from "./turn-sinks"
import { knownModelContextLimit, projectTurnUsage } from "./turn-stream-usage"
import type { LanguageModelV3Usage, LanguageModelV3StreamPart } from "@ai-sdk/provider"

export interface TurnStreamState {
  clientCancelled: boolean
  preemptedForSteer: boolean
  cancelTimedOut: boolean
  emittedVisibleOutput?: boolean
  usage: LanguageModelV3Usage
  reachabilityDenials: number
  producedText: boolean
  turnText: string
  bridgeTurnDone: boolean
  thoughtChunks: number
  thoughtChars: number
  blockSeq: number
  bridgeHeldJournaled: boolean
  live: boolean
  controller: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
  readonly sideEffects?: TurnSideEffects
}

export const recordBridgeDroppedFallback = (
  runtime: ProviderRuntime,
  turn: Pick<Turn, "childSessionID" | "sent">,
  streamState: Pick<TurnStreamState, "turnText" | "bridgeTurnDone" | "bridgeHeldJournaled">,
  reason: "errored" | "interrupted",
): void => {
  if (streamState.bridgeTurnDone || streamState.bridgeHeldJournaled || !isBridgeEnabled(runtime.options.bridge) || turn.sent.bridge?.enabled !== true || !streamState.turnText.includes(`\`\`\`${BRIDGE_FENCE}`)) return
  streamState.bridgeTurnDone = true
  journal(runtime, { event: "bridge-dropped", session: turn.childSessionID, turn: turn.sent.turn, reason })
}

export const createTurnReachabilityObserver = (
  runtime: ProviderRuntime,
  turn: Pick<Turn, "childSessionID"> & { readonly sent: Pick<Turn["sent"], "foreignSessionID" | "turn" | "accountId"> },
  streamState: TurnStreamState,
) => ({ toolCallId, text, ownerScope }: { readonly toolCallId: string; readonly text: string; readonly ownerScope?: OwnerScope }) => {
  const scope = ownerScope ?? ownerScopeForRoot(accountKeyOf(turn.sent.accountId), turn.sent.foreignSessionID)
  const scopedKey = toolKey(scope, toolCallId)
  let journaled = runtime.journaledReachability.get(turn.childSessionID)
  if (journaled?.has(scopedKey) === true) return undefined
  const reachability = classifyForeignReachability({
    env: runtime.crossOsEnv,
    text,
    cwd: runtime.options.cwd,
    denialText: runtime.options.profile.dialect.denialText,
    hostDecided: runtime.hostDecidedToolCalls.get(turn.childSessionID)?.has(scopedKey) === true,
  })
  if (reachability === "unclassified") return undefined
  if (journaled === undefined) runtime.journaledReachability.set(turn.childSessionID, journaled = new Set())
  journaled.add(scopedKey)
  if (reachability === "foreign-boundary") streamState.reachabilityDenials += 1
  journal(runtime, {
    event: "foreign-reachability",
    childSession: turn.childSessionID,
    foreignSession: turn.sent.foreignSessionID,
    turn: turn.sent.turn,
    toolCall: toolCallId,
    class: reachability,
  })
  return reachability
}

export const emitTurnPrelude = emitTurnPreludeCore

export const recoverFailedTurn = async (
  runtime: ProviderRuntime,
  activeTurn: Turn,
  sideEffects: TurnSideEffects,
  error: unknown,
): Promise<unknown> => {
  if (activeTurn.authority !== undefined && !activeTurn.authority.ownsForCancelEvidence()) return error
  if (activeTurn.retry.needsReconcile()) {
    if (activeTurn.authority !== undefined && !activeTurn.authority.owns()) return error
    try {
      await reconcileAmbiguous(runtime, activeTurn.sent, activeTurn.key, activeTurn.retry, {
        ...(activeTurn.authorizeReconcileSession === undefined ? {} : { authorizeServingSession: activeTurn.authorizeReconcileSession }),
        ...(activeTurn.authority === undefined ? {} : { authority: activeTurn.authority }),
      })
    } catch (recoveryError) {
      if (
        terminalForeignFailure(recoveryError, runtime.options.profile.crossAccountLoadPatterns) ||
        recoveryError instanceof LaunchResolutionError ||
        recoveryError instanceof TrajectoryAdmissionRefusal
      ) {
        return recoveryError
      }
    }
    return error
  }
  if (activeTurn.retry.promptDelivery() !== "possible" && !hasTurnSideEffects(sideEffects)) {
    const guard = activeTurn.authority === undefined
      ? undefined
      : cancelEvidenceGuard(activeTurn.authority, activeTurn.promotion !== undefined ? activeTurn.key : undefined)
    await persistBinding(
      runtime,
      activeTurn.key,
      (previous) =>
        previous.kind === "ok" &&
        isOwnedTrajectoryBinding(previous.binding) &&
        previous.binding.harness === activeTurn.sent.harness &&
        previous.binding.foreignSessionID === activeTurn.sent.foreignSessionID &&
        previous.binding.turn === activeTurn.sent.turn
          ? activeTurn.prior
          : undefined,
      guard,
    ).catch(() => {})
    if (activeTurn.promotion !== undefined && (activeTurn.authority === undefined || activeTurn.authority.ownsForCancelEvidence())) {
      runtime.enginePool.unbindHost(activeTurn.hostSessionId, activeTurn.sent.foreignSessionID, accountKeyOf(activeTurn.sent.accountId))
      await closeSessionMcpBridge(runtime, activeTurn.hostSessionId)
    }
  }
  return error
}

export const settleTurn = async (runtime: ProviderRuntime, input: {
  readonly disarmForeignTurn: () => void
  readonly foreignSubagents: ForeignSubagentTracker | undefined
  readonly turn: Turn
  readonly turnId?: string
  readonly finalizer?: TurnStreamFinalizer
  readonly settleHeldFence: (disposition: "released" | "dropped", reason: string) => void
  readonly closeBlocks: () => void
  readonly observations: ReturnType<typeof createNativeObservations>
  readonly enqueue: (part: LanguageModelV3StreamPart) => void
  readonly turnOutcomeNotes: NativeOutcomeDetail[]
  readonly onAbort: () => void
  readonly emit: (update: SessionUpdate, meta: UpdateMeta) => void
  readonly collectOutcomeNote: (detail: NativeOutcomeDetail) => void
  readonly streamState: TurnStreamState
}, outcomeValue: PromptOutcome | undefined, error: unknown): Promise<void> => {
  const {
    disarmForeignTurn, foreignSubagents, turn, turnId, settleHeldFence, closeBlocks, observations,
    enqueue, turnOutcomeNotes, onAbort, emit, collectOutcomeNote, streamState,
  } = input
  const finalizer = input.finalizer ?? createTurnStreamFinalizer({
    stopUpdates: () => { disarmForeignTurn(); foreignSubagents?.bindHeldSink?.(undefined) },
    settleHeldFence,
    closeBlocks,
    flushUnsettled: (resolveHeld, opts) => observations.flushUnsettled(resolveHeld, opts),
    resolveHeldOutcome: (id, cancelled) => foreignSubagents?.heldOutcome?.(id, cancelled),
    isWritable: () => streamState.live && streamState.controller !== undefined,
    enqueue,
    closeStream: () => {
      const wasLive = streamState.live
      streamState.live = false
      if (wasLive && streamState.controller !== undefined) { try { streamState.controller.close() } catch {} }
    },
  })
  disarmForeignTurn()
  foreignSubagents?.bindHeldSink?.(undefined)
  await foreignSubagents?.drain()
  foreignSubagents?.flush({ cancelled: streamState.clientCancelled || turn.retry.signal.aborted })
  await foreignSubagents?.drain({ poll: false })
  const cleanupLocal = (): void => {
    turn.retry.signal.removeEventListener("abort", onAbort)
    runtime.turnFrontierIds.deleteFor(turn.sent.accountId, `${turn.sent.foreignSessionID}:${turn.sent.turn}`)
    cancelTurnPermissions(runtime, turn.sent.foreignSessionID, turn.childSessionID, turnId, {
      ...(turn.sent.accountId === undefined ? {} : { accountId: turn.sent.accountId }),
      scoped: true,
      ...(turn.authority === undefined ? {} : { turnGeneration: turn.authority.key.generation }),
    })
    const gen = turn.authority?.key.generation
    clearTurnSinks(runtime, turn.sent.foreignSessionID, emit, collectOutcomeNote,
      (lease) => (lease.signal === undefined || lease.signal === turn.retry.signal) && (gen === undefined || lease.generation === undefined || lease.generation === gen),
      turn.sent.accountId, true)
    const currentClaim = runtime.inFlight.get(turn.childSessionID)
    if (currentClaim?.signal === turn.retry.signal && (gen === undefined || currentClaim.generation === undefined || currentClaim.generation === gen)) {
      runtime.inFlight.delete(turn.childSessionID)
      runtime.admissionAccountIds.delete(turn.childSessionID)
    }
  }
  if (streamState.cancelTimedOut || finalizer.isFinalized()) {
    cleanupLocal()
    return
  }
  const thinkingReceipt = currentSettingsView(turn.sent).creationApplied?.receipts?.thinking
  journal(runtime, {
    event: "turn-thoughts",
    childSession: turn.childSessionID,
    foreignSession: turn.sent.foreignSessionID,
    turn: turn.sent.turn,
    thoughtChunks: streamState.thoughtChunks,
    thoughtChars: streamState.thoughtChars,
    ...(thinkingReceipt === undefined ? {} : { thinking: thinkingReceipt }),
  })
  const stopVerdict =
    outcomeValue === undefined ? undefined : stopReasonVerdict(outcomeValue.stopReason, streamState.clientCancelled)
  const settledStopReason = stopVerdict?.kind === "violation" ? undefined : stopVerdict?.raw
  const settledError = stopVerdict?.kind === "violation" ? stopVerdict.error : error
  const completeFlightBeforeFinalize = (terminalError?: unknown): void => {
    runtime.parkedFlights.completeFlight(turn.childSessionID, turn.authority?.key.generation ?? 0, terminalError)
  }
  let outcomeNotesEmitted = false
  const flushOutcomeNotes = (): void => {
    if (outcomeNotesEmitted || turnOutcomeNotes.length === 0) return
    outcomeNotesEmitted = true
    emitTurnOutcomeNotes(turnOutcomeNotes, turn.sent.turn, () => streamState.blockSeq++, enqueue)
  }
  if (settledStopReason !== undefined) {
    if (outcomeValue?.usage !== undefined) {
      const knownSize = knownModelContextLimit(runtime, turn, streamState.usage)
      streamState.usage = projectTurnUsage(
        outcomeValue.usage,
        streamState.usage,
        undefined,
        knownSize === undefined ? undefined : { lastObservedSize: knownSize },
      )
    }
    if (turn.retry.signal.aborted) {
      recordInterruptedUsageJournal(runtime, turn, streamState.usage, { aborted: true, stopReason: settledStopReason })
    }
    const disposition: InputDisposition =
      settledStopReason === "cancelled" || streamState.preemptedForSteer || streamState.clientCancelled || turn.retry.signal.aborted
        ? "cancelled"
        : "completed"
    const canReplayPreTokenCancel =
      disposition === "cancelled" &&
      !(streamState.sideEffects !== undefined && hasTurnSideEffects(streamState.sideEffects)) &&
      !turn.retry.accepted() &&
      runtime.options.profile.dialect.persistsPreTokenCancelledPrompt !== true
    const turnFrontierKey = `${turn.sent.foreignSessionID}:${turn.sent.turn}`
    const settlementInputs = computeSettlementInputState({
      sent: turn.sent,
      prior: turn.prior,
      storedFrontierIds: runtime.turnFrontierIds.getFor(turn.sent.accountId, turnFrontierKey),
      disposition,
      canReplayPreTokenCancel,
    })
    const { inputDispositions: _priorDispositions, replayableCancelledInputs: _priorReplayable, ...sentBase } = turn.sent
    const capability = detectForeignCompactionCapability(
      runtime, turn.sent.foreignSessionID, turn.sent.supportsCompact, turn.sent.compactKind, turn.sent.accountId, true,
    )
    const acked: OwnedTrajectoryBinding = {
      ...sentBase,
      kind: "owned-trajectory",
      ...(settlementInputs.inputDispositions === undefined ? {} : { inputDispositions: settlementInputs.inputDispositions }),
      ...(settlementInputs.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: settlementInputs.replayableCancelledInputs }),
      phase: "acknowledged",
      foreignAck: { turn: turn.sent.turn, stopReason: settledStopReason },
      ...(capability.kind === "none" ? {} : { supportsCompact: true, compactKind: capability.kind }),
    }
    const ownsActive = (): boolean =>
      !streamState.cancelTimedOut &&
      !finalizer.isFinalized() &&
      (turn.authority === undefined ? !turn.retry.signal.aborted : turn.authority.owns())
    const canPersistCancelAck =
      !ownsActive() &&
      !streamState.cancelTimedOut &&
      turn.authority !== undefined &&
      turn.authority.ownsForCancelEvidence() &&
      (turn.promotion === undefined || settledStopReason === "cancelled")
    if (ownsActive()) {
      const baseGuard = turn.authority?.guard(turn.promotion !== undefined ? turn.key : undefined)
      const settleGuard = baseGuard !== undefined && turn.promotion === undefined
        ? { ...baseGuard, afterSetCheckAuthority: turn.authority!.ownsForCancelEvidence }
        : baseGuard
      await persistSettlement(runtime, turn.key, acked, settleGuard)
    } else if (canPersistCancelAck) {
      const cancelGuard = cancelEvidenceGuard(turn.authority!, turn.promotion !== undefined ? turn.key : undefined)
      await persistSettlement(runtime, turn.key, acked, cancelGuard, { requireSameAttempt: true })
    }
    const activeTurn = runtime.ownershipRegistry.activeStateOf(turn.childSessionID)?.activeTurn
    const activeLease = runtime.activeOwnershipTurns.getFor(turn.sent.accountId, turn.sent.foreignSessionID)
    const ownsActiveLease =
      ownsActive() && activeTurn !== undefined && activeTurn.harness === runtime.options.profile.id &&
      (turn.ownershipTurnId === undefined || activeTurn.turnId === turn.ownershipTurnId) &&
      activeLease !== undefined && activeLease.signal === turn.retry.signal &&
      (turn.ownershipTurnId === undefined || activeLease.turnId === turn.ownershipTurnId)
    if (ownsActiveLease) {
      runtime.ownershipRegistry.evictOtherDrivers(turn.childSessionID, { kind: "harness", harness: runtime.options.profile.id })
    }
    let promotedKey: string | undefined
    if (
      turn.promotion !== undefined &&
      ownsActive() &&
      disposition === "completed" &&
      settledStopReason !== "cancelled"
    ) {
      const promoted = await promotePendingSwitchBinding(runtime, {
        canonicalKey: turn.promotion.canonicalKey,
        pendingSwitchKey: turn.key,
        candidate: acked,
        ...(turn.sent.switchPredecessor === undefined ? {} : { expectedPredecessor: turn.sent.switchPredecessor }),
        ...(turn.authority === undefined ? {} : { checkAuthority: turn.authority.owns, turnKey: turn.authority.key }),
      })
        .then(() => true)
        .catch((promotionError: unknown) => {
          journal(runtime, {
            event: "promotion-write-failed",
            session: turn.childSessionID,
            foreignSession: turn.sent.foreignSessionID,
            message: promotionError instanceof Error ? promotionError.message : String(promotionError),
          })
          return false
        })
      if (promoted && ownsActive()) {
        clearTaintedForeignSession(runtime, turn.childSessionID, turn.promotion.replaces)
        evictForeignBinding(runtime, turn.promotion.replaces, turn.childSessionID, turn.prior.accountId, true)
        runtime.enginePool.rebindHost(turn.hostSessionId, turn.childSessionID)
        await promoteSessionMcpBridge(runtime, turn.hostSessionId, turn.childSessionID)
        retireBridgeLedger(runtime, turn.promotion.canonicalKey)
        promoteBridgeLedger(runtime, turn.key, turn.promotion.canonicalKey)
        promotedKey = turn.promotion.canonicalKey
      }
    }
    const aborted = turn.retry.signal.aborted
    const revokedOnFinish = !ownsActive() && (streamState.preemptedForSteer || turn.authority !== undefined)
    const { reason, skipBridgeFinish } = resolveInterruptedOrCompletedFinish({
      stopVerdict,
      aborted,
      preemptedForSteer: streamState.preemptedForSteer,
      usage: streamState.usage,
      emittedVisibleOutput: streamState.emittedVisibleOutput === true,
    })
    if (!aborted && stopVerdict?.kind === "interrupted") {
      recordInterruptedUsageJournal(runtime, turn, streamState.usage, { aborted: false, stopReason: settledStopReason })
    }
    const emitTrailerNotes = (): void => {
      flushOutcomeNotes()
      if (streamState.reachabilityDenials > 0) {
        const noteId = `text-${turn.sent.turn}-${streamState.blockSeq++}`
        enqueue({ type: "text-start", id: noteId })
        enqueue({ type: "text-delta", id: noteId, delta: `[reachability] ${runtime.options.profile.dialect.displayName} refused ${streamState.reachabilityDenials} tool call${streamState.reachabilityDenials === 1 ? "" : "s"} outside the session workspace — journaled as foreign-reachability; the turn was not interrupted` })
        enqueue({ type: "text-end", id: noteId })
      }
      for (const note of turn.driverNotes ?? []) {
        const noteId = `text-${turn.sent.turn}-${streamState.blockSeq++}`
        enqueue({ type: "text-start", id: noteId })
        enqueue({ type: "text-delta", id: noteId, delta: note })
        enqueue({ type: "text-end", id: noteId })
      }
      if (
        streamState.thoughtChunks === 0 &&
        thinkingReceipt?.appliedState === "confirmed" &&
        settledStopReason !== "cancelled" &&
        !streamState.preemptedForSteer &&
        !streamState.clientCancelled
      ) {
        const statusId = `text-${turn.sent.turn}-${streamState.blockSeq++}`
        enqueue({ type: "text-start", id: statusId })
        enqueue({ type: "text-delta", id: statusId, delta: `[reasoning] thinking effort "${thinkingReceipt.applied ?? thinkingReceipt.requested}" confirmed applied; no reasoning stream was received for this turn` })
        enqueue({ type: "text-end", id: statusId })
      }
    }
    const finalizeRevokedTurn = (): void => {
      completeFlightBeforeFinalize()
      finalizer.finalize({
        reason: "cancelled",
        heldFence: { disposition: "dropped", reason: "revoked" },
        afterFlush: flushOutcomeNotes,
        terminal: () => {
          const baseReason = streamState.preemptedForSteer
            ? { unified: "stop" as const, raw: "cancelled" }
            : reason
          if (baseReason === undefined) return { kind: "silent" }
          const cancelFinish = resolveCancelFinishUnified(baseReason, streamState.emittedVisibleOutput === true)
          return { kind: "finish", part: { type: "finish", finishReason: cancelFinish, usage: streamState.usage } }
        },
      })
    }
    if (reason !== undefined && !revokedOnFinish) {
      const exhausted = !streamState.producedText && observations.onlyCapacityFailures()
      const finishProviderMeta = { ...(exhausted ? { failureClass: "capacity" as const } : {}) }
      const ownsBridgeAttempt = (): boolean => ownsActive() && !streamState.preemptedForSteer && !finalizer.isFinalized()
      const bridgeOutcome = skipBridgeFinish
        ? ({ kind: "none" } as const)
        : await bridgeFinishEmit(runtime, turn, reason, exhausted, streamState.turnText, streamState.usage, finishProviderMeta, {
            ...(promotedKey === undefined ? {} : { ledgerKey: promotedKey }),
            ownsAttempt: ownsBridgeAttempt,
            commitParts: (parts) => {
              completeFlightBeforeFinalize()
              return finalizer.finalize({
                reason: "turn-end",
                heldFence: { disposition: "dropped", reason: "directive" },
                afterFlush: emitTrailerNotes,
                terminal: { kind: "parts", parts },
              })
            },
          })
      streamState.bridgeTurnDone = true
      if (bridgeOutcome.kind === "revoked") {
        finalizeRevokedTurn()
      } else if (bridgeOutcome.kind !== "emitted") {
        const bridgeParsed = parseBridgeDirective({ text: streamState.turnText, surface: "assistant-current" })
        const answered = bridgeOutcome.kind === "note" && bridgeParsed.kind === "directive"
        const finalReason = resolveCancelFinishUnified(reason, streamState.emittedVisibleOutput === true)
        const finalizeReason =
          finalReason.raw === "cancelled" || streamState.clientCancelled || aborted ? "cancelled" : "turn-end"
        completeFlightBeforeFinalize()
        finalizer.finalize({
          reason: finalizeReason,
          heldFence: {
            disposition: answered ? "dropped" : "released",
            reason: answered ? "directive" : bridgeParsed.kind === "directive" ? "unanswerable" : "not-a-directive",
          },
          afterFlush: emitTrailerNotes,
          terminal: () => {
            if (bridgeOutcome.kind === "note") return { kind: "parts", parts: bridgeOutcome.parts }
            const effectiveReason = resolveCancelFinishUnified(reason, streamState.emittedVisibleOutput === true)
            return {
              kind: "finish",
              part: {
                type: "finish",
                finishReason:
                  exhausted && effectiveReason.raw !== "cancelled" && effectiveReason.unified === "stop"
                    ? { ...effectiveReason, unified: "error" }
                    : effectiveReason,
                usage: streamState.usage,
                ...(Object.keys(finishProviderMeta).length > 0
                  ? { providerMetadata: { [runtime.options.profile.provider]: finishProviderMeta } }
                  : {}),
              },
            }
          },
        })
        if (exhausted) {
          journal(runtime, {
            event: "turn-error",
            childSession: turn.childSessionID,
            foreignSession: turn.sent.foreignSessionID,
            turn: turn.sent.turn,
            message: `${CAPACITY_FAILURE_REMEDY} — every foreign tool result reported model capacity`,
          })
        }
      }
    } else if (revokedOnFinish && (streamState.preemptedForSteer || reason !== undefined)) {
      finalizeRevokedTurn()
    } else {
      completeFlightBeforeFinalize()
      finalizer.finalize({
        reason: "cancelled",
        heldFence: { disposition: "released", reason: "interrupted" },
        afterFlush: flushOutcomeNotes,
        terminal: { kind: "silent" },
      })
    }
  } else {
    if (turn.retry.signal.aborted) {
      recordInterruptedUsageJournal(runtime, turn, streamState.usage, { aborted: true })
    }
    const overflowSlot = runtime.enginePool.slotForForeign(turn.sent.foreignSessionID, accountKeyOf(turn.sent.accountId)) ?? runtime.enginePool.peekSlot(turn.sent.accountId)
    await runtime.switchSupport.recordContextOverflow(settledError, { ...turn, sent: currentSettingsView(turn.sent) }, { accountId: turn.sent.accountId, boundAuthEpoch: overflowSlot?.boundAuthEpoch ?? runtime.knownAuthEpoch, provenance: turn.session.provenance })
    const presented = await presentForeignError(runtime, settledError, turn.sent.accountId)
    const errorReason = streamState.clientCancelled || turn.retry.signal.aborted ? "cancelled" : "failed"
    completeFlightBeforeFinalize(presented)
    finalizer.finalize({
      reason: errorReason,
      heldFence: { disposition: "released", reason: "errored" },
      afterFlush: flushOutcomeNotes,
      terminal: { kind: "error", error: presented },
    })
    journal(runtime, {
      event: "turn-error",
      childSession: turn.childSessionID,
      foreignSession: turn.sent.foreignSessionID,
      turn: turn.sent.turn,
      message: presented instanceof Error ? presented.message : String(presented),
    })
  }
  recordBridgeDroppedFallback(runtime, turn, streamState, settledStopReason === undefined ? "errored" : "interrupted")
  completeFlightBeforeFinalize()
  cleanupLocal()
  turn.authority?.revoke("settled")
}
