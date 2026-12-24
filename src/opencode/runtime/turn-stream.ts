import { type PromptOutcome } from "../../acp"
import { currentSettingsView } from "../../core/native-binding"
import { createFenceHold } from "../bridge/directive"
import { createNativeObservations } from "../native-observations"
import type { CanonicalHarnessSession, OwnedTrajectoryBinding } from "../provider-types"
import type { AdmissionBindingCursor } from "./admission-engine"
import { clearClaimedPostAbortWake, noteTurnAborted } from "./admission-abort"
import { isBridgeEnabled } from "./bridge-grants"
import type { RetryInvocation } from "./engine-retry"
import { type RuntimeServingSession } from "./engine-session"
import { subagentTrackerFor } from "./foreign-subagents"
import { journal, forgetSelection } from "./journal"
import { emptyUsage } from "./language-stream"
import { evictSessionMaps, forceSettleTimedOutTurn, settleBoundedCancel, settleIdle } from "./lifecycle"
import { cancelSessionMcpBridgeInFlight } from "./mcp-bridge-session"
import type { NativeOutcomeDetail } from "./permission-outcomes"
import { cancelTurnPermissions, clearTurnSettledAsks } from "./permission-requests"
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
import { type TurnStreamState, createTurnReachabilityObserver, emitTurnPrelude, recoverFailedTurn, settleTurn } from "./turn-settlement"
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
  // The record before this turn's `sent` marker, restored when no prompt was
  // delivered or every attempt was proven rejected.
  readonly prior: OwnedTrajectoryBinding
  readonly text: string
  // The effective foreign model mediateModel resolved for this turn —
  // reported on the response-metadata part so the request's own stream
  // names the model that actually ran (REQ-NDEL-08). Undefined when the
  // foreign session advertised no model catalog: nothing is claimed.
  readonly effectiveModel?: string
  readonly retry: RetryInvocation
  // The prompt+stamp claim identity this turn holds — a same-request
  // re-issue dedupes onto it, a new `msg_*` id never does.
  readonly claim: string
  // A pending-switch turn promotes only at a proven ack: the canonical
  // key to write and the replaced foreign session to evict. Absent on
  // ordinary turns; `key` then already names the canonical row.
  readonly promotion?: { readonly canonicalKey: string; readonly replaces: string }
  // Continuity: visible plain-text notes for this turn — recovery provenance
  // after a healed settlement, harness-switch disclosure after a takeover.
  // Emitted once at finish; never carries nonce or foreign answer text.
  readonly driverNotes?: readonly string[]
  // True when the request itself named an effort (`#variant`) — the
  // "(no effort requested)" observation must never contradict one.
  readonly effortRequested?: boolean
  readonly selectionID?: string
  readonly ownershipTurnId?: string
  readonly servedInputIds?: ReadonlySet<string>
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
  const turnAbort = new AbortController()
  const turnId = `${turn.childSessionID}:${turn.sent.turn}:${++runtime.activeTurnSeq}`
  let markSettled: () => void = () => {}
  const settled = new Promise<void>((resolve) => { markSettled = resolve })
  runtime.settlingTurns.set(turn.childSessionID, settled)
  let activeTurn: Turn = turn
  const disarmForeignTurn = (): void => {
    if (!turnAbort.signal.aborted) {
      turnAbort.abort(
        turn.retry.signal.aborted
          ? turn.retry.signal.reason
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
  // MH-45: named mediation refusals settled during THIS turn, drained into
  // one trailing text block at finish so the delegate's caller reads the
  // reason without journals. Kept out of `turnText`/`producedText` — the
  // note is a driver annotation, never foreign answer text.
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
    if (mode.kind === "steer") {
      streamState.preemptedForSteer = true
      cancelSessionMcpBridgeInFlight(runtime, activeTurn.hostSessionId, activeTurn.childSessionID)
      runtime.permissionRouter.abortParentSubagents(activeTurn.sent.foreignSessionID, activeTurn.sent.accountId, true)
      disarmForeignTurn()
      cancelTurnPermissions(runtime, activeTurn.sent.foreignSessionID, activeTurn.childSessionID, turnId)
      if (!wasAttemptSettled) await sendCancelOnce()
      return
    }
    const announces = mode.kind !== "preempt"
    if (announces) noteTurnAborted(runtime, turn.childSessionID)
    // ADR-15A / ADR-021: both explicit steer preemption (above) and stop/abort
    // unwind in-flight pre-response MCP bridge calls and parent subagent
    // permission asks before wire cancel without interrupting launched async children.
    cancelSessionMcpBridgeInFlight(
      runtime,
      activeTurn.hostSessionId,
      activeTurn.childSessionID,
      mode.kind === "host-abort" && mode.reason instanceof Error ? mode.reason : undefined,
    )
    runtime.permissionRouter.abortParentSubagents(activeTurn.sent.foreignSessionID, activeTurn.sent.accountId, true)
    if (announces) usageTracker.flush()
    disarmForeignTurn()
    cancelTurnPermissions(runtime, activeTurn.sent.foreignSessionID, activeTurn.childSessionID, turnId)
    if (!wasAttemptSettled) await sendCancelOnce()
  }
  const collectOutcomeNote = (detail: NativeOutcomeDetail): void => {
    if (attemptSettled || turnAbort.signal.aborted) return
    turnOutcomeNotes.push(detail)
  }

  const enqueue = (part: LanguageModelV3StreamPart): void => {
    if (!streamState.live || streamState.controller === undefined) return
    try {
      streamState.controller.enqueue(part)
      if (
        (part.type === "text-delta" && part.delta.trim().length > 0) ||
        part.type === "tool-input-start" ||
        part.type === "tool-call" ||
        part.type === "tool-result"
      ) {
        streamState.emittedVisibleOutput = true
      }
    } catch {
      streamState.live = false
    }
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
  foreignSubagents?.bindHeldSink?.((sourceToolCallId, outcome) => {
    if (attemptSettled) return
    const part = observations.settleHeld(sourceToolCallId, outcome)
    if (part !== undefined) {
      closeBlocks()
      enqueue(part)
    }
  })

  const streamText = (delta: string): void => {
    if (openBlocks.text === "") {
      openBlocks.text = `text-${turn.sent.turn}-${streamState.blockSeq++}`
      enqueue({ type: "text-start", id: openBlocks.text })
    }
    enqueue({ type: "text-delta", id: openBlocks.text, delta })
  }

  const streamReasoning = (delta: string): void => {
    if (openBlocks.reasoning === "") {
      openBlocks.reasoning = `reasoning-${turn.sent.turn}-${streamState.blockSeq++}`
      enqueue({ type: "reasoning-start", id: openBlocks.reasoning })
    }
    enqueue({ type: "reasoning-delta", id: openBlocks.reasoning, delta })
  }

  const emit = createTurnUpdateEmitter({
    runtime,
    turn,
    sideEffects,
    streamState,
    observations,
    foreignSubagents,
    usageTracker,
    activeTurn: () => activeTurn,
    holdsFence,
    fenceHold,
    enqueue,
    closeBlocks,
    streamText,
    streamReasoning,
    attemptSettled: () => attemptSettled,
  })

  // The held fence's own journal row is the one record of a dead attempt;
  // the settle-time `bridge-dropped` fallback stands down once it landed,
  // so a single fence never pairs `bridge-held` with a stale second row.
  const settleHeldFence = (disposition: "released" | "dropped", reason: string): void => {
    const held = fenceHold.drain()
    if (held.candidate) {
      streamState.bridgeHeldJournaled = true
      journal(runtime, { event: "bridge-held", session: turn.childSessionID, turn: turn.sent.turn, disposition, reason, text: held.text })
    }
    if (disposition === "released" && held.text !== "") streamText(held.text)
  }

  const recordCallbackAcceptance = (source: TurnCallbackSource): void => {
    if (attemptSettled || turnAbort.signal.aborted) return
    turn.retry.observeAcceptance()
    if (source === "permission") sideEffects.permissionAsks += 1
    else if (source === "fs-read") sideEffects.fsReads += 1
    else sideEffects.fsWrites += 1
  }

  // Settlement writes the foreign ack into the durable record even when
  // the consumer cancelled the stream — landed-vs-acknowledged is what
  // recovery reconciles (ADR-008). A rejected prompt is not an ack: the
  // record stays sent-not-acknowledged, the ambiguous state REQ-NDEL-10
  // pauses on instead of resending.
  const settle = (outcome: PromptOutcome | undefined, error: unknown): Promise<void> => {
    usageTracker.flush()
    return settleTurn(runtime, {
      disarmForeignTurn, foreignSubagents, turn: activeTurn, settleHeldFence, closeBlocks, observations,
      enqueue, closeBlock, turnOutcomeNotes, onAbort, emit, collectOutcomeNote, streamState,
    }, outcome, error)
  }

  const timeoutTurn = async (error: Error, deadlineMs: number): Promise<void> => {
    await forceSettleTimedOutTurn(runtime, {
      hostSessionId: activeTurn.hostSessionId,
      childSessionID: activeTurn.childSessionID,
      foreignSessionID: activeTurn.sent.foreignSessionID,
      turnNumber: activeTurn.sent.turn,
      turnId,
      claimSignal: activeTurn.retry.signal,
      streamState,
      disarmForeignTurn,
      emit,
      collectOutcomeNote,
      settled,
      markSettled,
      closeSession: () => activeTurn.session.close(),
      deadlineMs,
      taintOnIsolate: false,
      terminalError: error,
    })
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
        attemptSettled = false
        attemptCancelPromise = undefined
        attemptAbort = new AbortController()
        runtime.inFlight.set(activeTurn.childSessionID, {
          phase: "executing",
          digest: activeTurn.claim,
          signal: activeTurn.retry.signal,
          ...(activeTurn.ownershipTurnId === undefined ? {} : { turnId: activeTurn.ownershipTurnId }),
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
            cancelTurnPermissions(runtime, activeTurn.sent.foreignSessionID, activeTurn.childSessionID, turnId)
          }
          if (streamState.cancelTimedOut) break
          if (isQuotaStopReason(runtime.options.profile.dialect, promptOutcome.stopReason)) {
            if (!activeTurn.retry.accepted() && !hasTurnSideEffects(sideEffects)) {
              activeTurn.retry.rejectPromptAttempt()
            }
            throw quotaStopReasonError(runtime, promptOutcome.stopReason)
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
      if (streamState.cancelTimedOut) return
      const finalError = await recoverFailedTurn(runtime, activeTurn, sideEffects, error)
      await settle(undefined, finalError)
    } finally {
      usageTracker.dispose()
      disarmForeignTurn()
      foreignSubagents?.bindHeldSink?.(undefined)
      turn.retry.signal.removeEventListener("abort", onAbort)
      if (!streamState.cancelTimedOut) cancelTurnPermissions(runtime, activeTurn.sent.foreignSessionID, turn.childSessionID, turnId)
      clearTurnSettledAsks(runtime, turn.sent.foreignSessionID, turnId, turn.sent.accountId, true)
      clearTurnSinks(runtime, turn.sent.foreignSessionID, emit, collectOutcomeNote, undefined, turn.sent.accountId, true)
      if (runtime.inFlight.get(turn.childSessionID)?.signal === turn.retry.signal) {
        runtime.inFlight.delete(turn.childSessionID)
        runtime.admissionAccountIds.delete(turn.childSessionID)
      }
      clearClaimedPostAbortWake(runtime, turn.childSessionID, turn.retry.signal)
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
    // ADR-15A / ADR-20A: Esc batches every in-flight foreground MCP call immediately,
    // preserves observed streamState.usage (flushing the debounce timer without wiping),
    // and issues ACP session/cancel so peers unwind promptly.
    void abortTurn({ kind: "host-abort", reason: turn.retry.signal.reason })
  }
  if (turn.retry.signal.aborted) onAbort()
  else turn.retry.signal.addEventListener("abort", onAbort, { once: true })

  let runPromise: Promise<void> | undefined
  return new ReadableStream<LanguageModelV3StreamPart>({
    start: (c) => {
      streamState.controller = c
      runPromise = run()
    },
    // The host's only cancellation surface: cancelling the returned
    // stream wires `session/cancel` to the foreign turn and awaits its
    // settlement before ownership release (d0-permission-cancel-kv).
    // `session/cancel` goes out only while the foreign turn is live, and
    // cancel() returns after the settle path has recorded the ack — the
    // durable record is consistent before the driver lets go.
    cancel: async () => {
      streamState.live = false
      // ADR-15A: a host stream cancel unblocks in-flight foreground MCP calls
      // before awaiting the foreign `session/cancel`.
      await abortTurn({ kind: "stream-cancel" })
      await settleBoundedCancel(runtime, {
        runPromise,
        hostSessionId: turn.hostSessionId,
        childSessionID: turn.childSessionID,
        foreignSessionID: turn.sent.foreignSessionID,
        turnNumber: turn.sent.turn,
        turnId,
        claimSignal: turn.retry.signal,
        streamState,
        disarmForeignTurn,
        emit,
        collectOutcomeNote,
        settled,
        markSettled,
        closeSession: () => turn.session.close(),
      })
    },
  })
}
