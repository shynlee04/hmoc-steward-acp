import { asRecord } from "../inputs/wire-text"
import type { SessionUpdate, UpdateMeta, PromptOutcome } from "../../acp"
import { currentSettingsView, type InputDisposition } from "../../core/native-binding"
import { parseBridgeDirective, BRIDGE_FENCE } from "../bridge/directive"
import type { createNativeObservations } from "../native-observations"
import type { ForeignSubagentTracker } from "../native-subagent-children"
import { classifyForeignReachability } from "../../foreign-reachability"
import { LaunchResolutionError } from "../../launch-resolution"
import { CAPACITY_FAILURE_REMEDY } from "../../wire-dialect"
import type { OwnedTrajectoryBinding } from "../provider-types"
import { persistSettlement, reconcileAmbiguous } from "./binding-recovery"
import { persistBinding } from "./binding-storage"
import { isBridgeEnabled } from "./bridge-grants"
import { retireBridgeLedger, promoteBridgeLedger, bridgeFinishEmit } from "./bridge-turn"
import { detectForeignCompactionCapability } from "./compaction-sync"
import { presentForeignError } from "./engine-auth"
import { TrajectoryAdmissionRefusal } from "./engine-policy"
import { terminalForeignFailure } from "./engine-session"
import { evictForeignBinding } from "./foreign-subagents"
import { journal } from "./journal"
import { stopReasonVerdict, modelReceiptLine, effortObservationLine, emitTurnOutcomeNotes } from "./language-stream"
import { closeSessionMcpBridge, promoteSessionMcpBridge } from "./mcp-bridge-session"
import type { NativeOutcomeDetail } from "./permission-outcomes"
import { cancelTurnPermissions } from "./permission-requests"
import { hasTurnSideEffects, type TurnSideEffects } from "./quota-failover"
import { accountKeyOf, mapDelete, mapGet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"
import type { Turn } from "./turn-stream"
import { projectTurnUsage } from "./turn-stream-usage"
import type { LanguageModelV3FinishReason, LanguageModelV3Usage, LanguageModelV3StreamPart } from "@ai-sdk/provider"

export interface TurnStreamState {
  // Cancellation and updates can still change these values during settlement awaits.
  clientCancelled: boolean
  preemptedForSteer: boolean
  cancelTimedOut: boolean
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
}

export const createTurnReachabilityObserver = (
  runtime: ProviderRuntime,
  turn: Turn,
  streamState: TurnStreamState,
) => ({ toolCallId, text }: { readonly toolCallId: string; readonly text: string }) => {
  let journaled = runtime.journaledReachability.get(turn.childSessionID)
  if (journaled?.has(toolCallId) === true) return undefined
  const reachability = classifyForeignReachability({
    env: runtime.crossOsEnv,
    text,
    cwd: runtime.options.cwd,
    denialText: runtime.options.profile.dialect.denialText,
    hostDecided: runtime.hostDecidedToolCalls.get(turn.childSessionID)?.has(toolCallId) === true,
  })
  if (reachability === "unclassified") return undefined
  if (journaled === undefined) runtime.journaledReachability.set(turn.childSessionID, journaled = new Set())
  journaled.add(toolCallId)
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

export const emitTurnPrelude = (
  runtime: ProviderRuntime,
  turn: Turn,
  turnId: string,
  enqueue: (part: LanguageModelV3StreamPart) => void,
): void => {
  enqueue({ type: "stream-start", warnings: [] })
  if (turn.effectiveModel !== undefined) enqueue({ type: "response-metadata", modelId: turn.effectiveModel })
  // MH-48: the applied-effort fact is already known when the turn starts,
  // so it is stated once, before the foreign prompt, instead of being
  // inferred from whatever reasoning the provider chooses to stream. The
  // receipt is a driver annotation, not answer text: it never enters
  // `turnText`/`producedText`, so bridge admission and the capacity
  // verdict keep reading exactly the foreign answer.
  const turnReceipts = currentSettingsView(turn.sent).creationApplied?.receipts
  const isRoot = turn.parentage === "root"
  const modelReceipt = turnReceipts?.model
  if (modelReceipt !== undefined && isRoot) {
    const receiptId = `model-receipt-${turnId}`
    enqueue({ type: "text-start", id: receiptId })
    enqueue({ type: "text-delta", id: receiptId, delta: modelReceiptLine(modelReceipt) })
    enqueue({ type: "text-end", id: receiptId })
  }
  const effortReceipt = turnReceipts?.thinking
  if (effortReceipt?.appliedState === "confirmed") {
    const receiptId = `effort-receipt-${turnId}`
    enqueue({ type: "text-start", id: receiptId })
    enqueue({ type: "text-delta", id: receiptId, delta: `[effort] thinking effort "${effortReceipt.applied ?? effortReceipt.requested}" confirmed applied; provider reasoning, if sent, streams separately` })
    enqueue({ type: "text-end", id: receiptId })
  } else if (effortReceipt === undefined && isRoot && turn.effortRequested !== true) {
    const observationId = `effort-observed-${turnId}`
    const observed = runtime.sessionCatalogs.getFor(turn.sent.accountId, turn.sent.foreignSessionID)?.thinking?.currentValue
    enqueue({ type: "text-start", id: observationId })
    enqueue({ type: "text-delta", id: observationId, delta: effortObservationLine(observed) })
    enqueue({ type: "text-end", id: observationId })
  }
}

export const recoverFailedTurn = async (
  runtime: ProviderRuntime,
  activeTurn: Turn,
  sideEffects: TurnSideEffects,
  error: unknown,
): Promise<unknown> => {
  if (activeTurn.retry.needsReconcile()) {
    try {
      await reconcileAmbiguous(runtime, activeTurn.sent, activeTurn.key, activeTurn.retry, {
        ...(activeTurn.authorizeReconcileSession === undefined ? {} : { authorizeServingSession: activeTurn.authorizeReconcileSession }),
      })
    } catch (recoveryError) {
      if (terminalForeignFailure(recoveryError, runtime.options.profile.crossAccountLoadPatterns) || recoveryError instanceof LaunchResolutionError || recoveryError instanceof TrajectoryAdmissionRefusal) {
        return recoveryError
      }
    }
    return error
  }
  if (activeTurn.retry.promptDelivery() !== "possible" && !hasTurnSideEffects(sideEffects)) {
    await persistBinding(runtime, activeTurn.key, activeTurn.prior).catch(() => { })
    if (activeTurn.promotion !== undefined) {
      runtime.enginePool.unbindHost(activeTurn.hostSessionId, activeTurn.sent.foreignSessionID, accountKeyOf(activeTurn.sent.accountId))
      await closeSessionMcpBridge(runtime, activeTurn.hostSessionId)
    }
  }
  return error
}

export const clearTurnSinks = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  emit: unknown,
  collectOutcomeNote: unknown,
  expected?: string | AbortSignal,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const sinkMatches = mapGet(runtime.sinks, foreignSessionID, accountId, scoped) === emit
  if (sinkMatches) {
    mapDelete(runtime.sinks, foreignSessionID, accountId, scoped)
    mapDelete(runtime.turnAcceptance, foreignSessionID, accountId, scoped)
  }
  if (mapGet(runtime.noteCollectors, foreignSessionID, accountId, scoped) === collectOutcomeNote) {
    mapDelete(runtime.noteCollectors, foreignSessionID, accountId, scoped)
  }
  const activeLease = mapGet(runtime.activeOwnershipTurns, foreignSessionID, accountId, scoped)
  if (activeLease === undefined) return
  const leaseMatches =
    typeof expected === "string" ? activeLease.turnId === expected : expected !== undefined ? activeLease.signal === expected : sinkMatches
  if (!leaseMatches) return
  mapDelete(runtime.activeOwnershipTurns, foreignSessionID, accountId, scoped)
  runtime.ownershipRegistry.endTurn(activeLease.childSessionID, runtime.options.profile.id, activeLease.turnId)
}

const isDeliverableRowKind = (kind: unknown): boolean =>
  kind === "user" || kind === "skill" || kind === "synthetic" || kind === "shell"

const frontierIdsFromDeliveryText = (
  sentText: string | undefined,
  priorIds: ReadonlySet<string>,
): ReadonlySet<string> | undefined => {
  if (sentText === undefined) return undefined
  const start = sentText.lastIndexOf("<native-delivery>\n")
  if (start === -1) return undefined
  const jsonStart = start + "<native-delivery>\n".length
  const end = sentText.indexOf("\n</native-delivery>", jsonStart)
  if (end === -1) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(sentText.slice(jsonStart, end)) } catch { return undefined }
  const doc = asRecord(parsed)
  if (doc === undefined || doc["form"] !== "native-delivery/v1") return undefined
  const frontier = new Set<string>()
  const addDeliverable = (row: Record<string, unknown> | undefined): void => {
    const id = row?.["id"]
    if (typeof id === "string" && isDeliverableRowKind(row?.["kind"]) && !priorIds.has(id)) frontier.add(id)
  }
  const pending = doc["pending"]
  if (Array.isArray(pending)) {
    for (const item of pending) addDeliverable(asRecord(item))
  }
  const transcript = doc["transcript"]
  if (Array.isArray(transcript)) {
    let lastBoundary = -1
    for (let i = 0; i < transcript.length; i += 1) {
      const kind = asRecord(transcript[i])?.["kind"]
      if (kind === "assistant" || kind === "compaction") lastBoundary = i
    }
    for (let i = lastBoundary + 1; i < transcript.length; i += 1) addDeliverable(asRecord(transcript[i]))
  }
  return frontier
}

export const settleTurn = async (runtime: ProviderRuntime, input: {
  readonly disarmForeignTurn: () => void
  readonly foreignSubagents: ForeignSubagentTracker | undefined
  readonly turn: Turn
  readonly settleHeldFence: (disposition: "released" | "dropped", reason: string) => void
  readonly closeBlocks: () => void
  readonly observations: ReturnType<typeof createNativeObservations>
  readonly enqueue: (part: LanguageModelV3StreamPart) => void
  readonly closeBlock: (kind: "text" | "reasoning") => void
  readonly turnOutcomeNotes: NativeOutcomeDetail[]
  readonly onAbort: () => void
  readonly emit: (update: SessionUpdate, meta: UpdateMeta) => void
  readonly collectOutcomeNote: (detail: NativeOutcomeDetail) => void
  readonly streamState: TurnStreamState
}, outcomeValue: PromptOutcome | undefined, error: unknown): Promise<void> => {
  const {
    disarmForeignTurn, foreignSubagents, turn, settleHeldFence, closeBlocks, observations,
    enqueue, closeBlock, turnOutcomeNotes, onAbort, emit, collectOutcomeNote, streamState,
  } = input
  disarmForeignTurn()
  foreignSubagents?.bindHeldSink?.(undefined)
  // Antigravity detached children are correlated from disk, so a trailing drain
  // must poll while they are still "running" before flush() settles the turn's
  // foreground calls. The second drain then only awaits the persistence queues
  // flush() enqueued, keeping child records and the durable ack ordered.
  await foreignSubagents?.drain()
  // NBR-07: still-open non-background foreign subagent calls settle as
  // failed — the turn ended without their terminal update (the
  // observation card's own verdict). A cancelled turn keeps its own reason.
  foreignSubagents?.flush({ cancelled: streamState.clientCancelled || turn.retry.signal.aborted })
  await foreignSubagents?.drain({ poll: false })
  // MH-48: one receipt per settled turn — the wire's own thought-frame
  // count paired with the frozen applied-effort receipt when one exists,
  // so "confirmed applied" and "streamed reasoning" never conflate.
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
  // A response this client cannot read as a reason is a turn failure, not
  // a completion: same honest error path as a wire fault, and no ack
  // persisted for work the peer did not provably finish.
  const stopVerdict =
    outcomeValue === undefined ? undefined : stopReasonVerdict(outcomeValue.stopReason, streamState.clientCancelled)
  // A settled turn carries the raw reason the verdict resolved — the
  // peer's own string, never a substitute.
  const settledStopReason = stopVerdict?.kind === "violation" ? undefined : stopVerdict?.raw
  const settledError = stopVerdict?.kind === "violation" ? stopVerdict.error : error
  let outcomeNotesEmitted = false
  const flushOutcomeNotes = (): void => {
    if (outcomeNotesEmitted || turnOutcomeNotes.length === 0) return
    outcomeNotesEmitted = true
    emitTurnOutcomeNotes(turnOutcomeNotes, turn.sent.turn, () => streamState.blockSeq++, enqueue)
  }
  if (settledStopReason !== undefined) {
    if (outcomeValue?.usage !== undefined) streamState.usage = projectTurnUsage(outcomeValue.usage, streamState.usage)
    const disposition: InputDisposition =
      settledStopReason === "cancelled" || streamState.preemptedForSteer || streamState.clientCancelled || turn.retry.signal.aborted
        ? "cancelled"
        : "completed"
    const priorIds = new Set(turn.prior.consumedInputs ?? [])
    const turnFrontierKey = `${turn.sent.foreignSessionID}:${turn.sent.turn}`
    const frontierIds = runtime.turnFrontierIds.getFor(turn.sent.accountId, turnFrontierKey) ?? frontierIdsFromDeliveryText(turn.sent.sentText, priorIds)
    const nextDispositions: Record<string, InputDisposition> = { ...(turn.sent.inputDispositions ?? {}) }
    for (const id of turn.sent.consumedInputs ?? []) {
      if (!priorIds.has(id)) {
        if (disposition === "completed") delete nextDispositions[id]
        else if (frontierIds === undefined || frontierIds.has(id)) nextDispositions[id] = disposition
      } else if (nextDispositions[id] === "completed") {
        delete nextDispositions[id]
      }
    }
    const { inputDispositions: _priorDispositions, ...sentBase } = turn.sent
    const capability = detectForeignCompactionCapability(
      runtime, turn.sent.foreignSessionID, turn.sent.supportsCompact, turn.sent.compactKind, turn.sent.accountId, true,
    )
    const acked: OwnedTrajectoryBinding = {
      ...sentBase,
      kind: "owned-trajectory",
      ...(Object.keys(nextDispositions).length === 0 ? {} : { inputDispositions: nextDispositions }),
      phase: "acknowledged",
      foreignAck: { turn: turn.sent.turn, stopReason: settledStopReason },
      ...(capability.kind === "none" ? {} : { supportsCompact: true, compactKind: capability.kind }),
    }
    await persistSettlement(runtime, turn.key, acked)
    const activeTurn = runtime.ownershipRegistry.activeStateOf(turn.childSessionID)?.activeTurn
    const activeLease = runtime.activeOwnershipTurns.getFor(turn.sent.accountId, turn.sent.foreignSessionID)
    const ownsActiveLease =
      !streamState.cancelTimedOut &&
      !turn.retry.signal.aborted &&
      activeTurn !== undefined &&
      activeTurn.harness === runtime.options.profile.id &&
      (turn.ownershipTurnId === undefined || activeTurn.turnId === turn.ownershipTurnId) &&
      activeLease !== undefined &&
      activeLease.signal === turn.retry.signal &&
      (turn.ownershipTurnId === undefined || activeLease.turnId === turn.ownershipTurnId)
    if (ownsActiveLease) {
      runtime.ownershipRegistry.evictOtherDrivers(turn.childSessionID, {
        kind: "harness",
        harness: runtime.options.profile.id,
      })
    }
    // F2: a switch candidate promotes to the canonical key only now —
    // the seeded prompt is acknowledged, the transition commits, and
    // the replaced trajectory's ownership is released. A crash before
    // this leaves `sent`/`acknowledged` under pending-switch/, which
    // the admission path reconciles without ever resending. The pending
    // row is removed and the replaced session's claims evicted ONLY
    // after the canonical write lands — a failed promote with a
    // successful remove would silently lose the committed transition.
    // The ledger key the turn's bridge emit must own: when the pending
    // switch promotes, its calls live under the canonical key.
    let promotedKey: string | undefined
    if (turn.promotion !== undefined) {
      const promoted = await persistBinding(runtime, turn.promotion.canonicalKey, acked)
        .then(() => true)
        .catch((error: unknown) => {
          journal(runtime, {
            event: "promotion-write-failed",
            session: turn.childSessionID,
            foreignSession: turn.sent.foreignSessionID,
            message: error instanceof Error ? error.message : String(error),
          })
          return false
        })
      if (promoted) {
        await runtime.options.storage.remove(turn.key).catch(() => { })
        evictForeignBinding(runtime, turn.promotion.replaces, turn.childSessionID, turn.prior.accountId, true)
        runtime.enginePool.rebindHost(turn.hostSessionId, turn.childSessionID)
        await promoteSessionMcpBridge(runtime, turn.hostSessionId, turn.childSessionID)
        // The replaced trajectory's bridge calls die with its key; any
        // ledger still under the pending key then carries to the
        // canonical key the promoted row now owns — the emit below
        // records into that same ledger.
        retireBridgeLedger(runtime, turn.promotion.canonicalKey)
        promoteBridgeLedger(runtime, turn.key, turn.promotion.canonicalKey)
        promotedKey = turn.promotion.canonicalKey
      }
    }
    if (stopVerdict?.kind !== "finish" || turn.retry.signal.aborted) settleHeldFence("released", "interrupted")
    closeBlocks()
    const heldCancelled = streamState.clientCancelled || turn.retry.signal.aborted
    for (const part of observations.flushUnsettled((id) => foreignSubagents?.heldOutcome?.(id, heldCancelled))) enqueue(part)
    // A turn whose only substantive outcome is capacity-failed tool
    // calls is not a clean stop. `end_turn` stays in `raw` as the wire's
    // provenance; `unified` reports the semantic outcome from the
    // existing vocabulary — no retry, fallback or downgrade follows.
    const exhausted = !streamState.producedText && observations.onlyCapacityFailures()
    // An interrupted turn carries no finish: this client asked the
    // foreign side to stop, and the host's own interrupt owns the
    // outcome. A turn whose own abort signal fired is not a completion
    // either, so no preempt route may enqueue a finish for it.
    const aborted = turn.retry.signal.aborted
    const steerFinished = streamState.preemptedForSteer && stopVerdict?.kind === "interrupted" && !aborted
    const reason: LanguageModelV3FinishReason | undefined = steerFinished
      ? { unified: "stop", raw: "cancelled" }
      : (stopVerdict?.kind === "finish" && !aborted ? stopVerdict.finish : undefined)
    if (reason !== undefined) {
      const finishProviderMeta = {
        ...(exhausted ? { failureClass: "capacity" as const } : {}),
      }
      // NBR-11: a grant-enabled turn's whole assistant text is admitted
      // once at its true finish boundary; an admitted directive replaces
      // the finish with the real host tool call plus `tool-calls`. On steer
      // preemption, skip bridgeFinishEmit so Turn 1 seals Step.Ended cleanly.
      const bridgeEmit = steerFinished
        ? undefined
        : await bridgeFinishEmit(runtime, turn, reason, exhausted, streamState.turnText, streamState.usage, finishProviderMeta, promotedKey)
      streamState.bridgeTurnDone = true
      // NBR-14: a directive the bridge answered (tool card or refusal
      // note) stays hidden; any other held fence returns verbatim — and
      // the journal names the real reason: a grammar-read directive the
      // bridge could not answer is `unanswerable`, not `not-a-directive`.
      const bridgeParsed = parseBridgeDirective({ text: streamState.turnText, surface: "assistant-current" })
      const answered = bridgeEmit !== undefined && bridgeParsed.kind === "directive"
      settleHeldFence(answered ? "dropped" : "released", answered ? "directive" : bridgeParsed.kind === "directive" ? "unanswerable" : "not-a-directive")
      closeBlock("text")
      flushOutcomeNotes()
      // NBR-10 (REQ-NBR-21): one summary note when at least one
      // confirmed foreign-boundary denial landed this turn — additive
      // plaintext only; the structured output is untouched and the
      // warning never gates the turn.
      if (streamState.reachabilityDenials > 0) {
        const noteId = `text-${turn.sent.turn}-${streamState.blockSeq++}`
        enqueue({ type: "text-start", id: noteId })
        enqueue({ type: "text-delta", id: noteId, delta: `[reachability] ${runtime.options.profile.dialect.displayName} refused ${streamState.reachabilityDenials} tool call${streamState.reachabilityDenials === 1 ? "" : "s"} outside the session workspace — journaled as foreign-reachability; the turn was not interrupted` })
        enqueue({ type: "text-end", id: noteId })
      }
      // Continuity: recovery/switch provenance rides its own plain-text block.
      // The notes are authored here, so they carry neither the prompt
      // nonce nor any foreign assistant text.
      for (const note of turn.driverNotes ?? []) {
        const noteId = `text-${turn.sent.turn}-${streamState.blockSeq++}`
        enqueue({ type: "text-start", id: noteId })
        enqueue({ type: "text-delta", id: noteId, delta: note })
        enqueue({ type: "text-end", id: noteId })
      }
      // MH-48: effort confirmed applied but the wire streamed zero
      // thought frames this turn — one honest status line, never a
      // reasoning part, never on a cancelled turn, and never a claim
      // the provider is silent.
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
      if (bridgeEmit !== undefined) {
        for (const part of bridgeEmit) enqueue(part)
      } else {
        enqueue({
          type: "finish",
          finishReason: exhausted && reason.unified === "stop" ? { ...reason, unified: "error" } : reason,
          usage: streamState.usage,
          ...(Object.keys(finishProviderMeta).length > 0 ? { providerMetadata: { [runtime.options.profile.provider]: finishProviderMeta } } : {}),
        })
      }
      if (exhausted) {
        journal(runtime, {
          event: "turn-error",
          childSession: turn.childSessionID,
          foreignSession: turn.sent.foreignSessionID,
          turn: turn.sent.turn,
          message: `${CAPACITY_FAILURE_REMEDY} — every foreign tool result reported model capacity`,
        })
      }
    } else {
      flushOutcomeNotes()
    }
  } else {
    settleHeldFence("released", "errored")
    closeBlocks()
    flushOutcomeNotes()
    const overflowSlot = runtime.enginePool.slotForForeign(turn.sent.foreignSessionID, accountKeyOf(turn.sent.accountId)) ?? runtime.enginePool.peekSlot(turn.sent.accountId)
    await runtime.switchSupport.recordContextOverflow(settledError, { ...turn, sent: currentSettingsView(turn.sent) }, { accountId: turn.sent.accountId, boundAuthEpoch: overflowSlot?.boundAuthEpoch ?? runtime.knownAuthEpoch, provenance: turn.session.provenance })
    const presented = await presentForeignError(runtime, settledError, turn.sent.accountId)
    enqueue({ type: "error", error: presented })
    // The host may supersede an errored assistant message on retry —
    // the durable journal keeps the failure on record regardless
    // (REQ-NDEL-12).
    journal(runtime, {
      event: "turn-error",
      childSession: turn.childSessionID,
      foreignSession: turn.sent.foreignSessionID,
      turn: turn.sent.turn,
      message: presented instanceof Error ? presented.message : String(presented),
    })
  }
  // ND-41 (REQ-NDEL-12): a turn that settled errored, interrupted or
  // aborted never reached its finish boundary, so a fence-shaped
  // fragment in its text dies with it — unparsed, undispatched, and
  // (until now) unrecorded. One bounded row names the session and
  // turn so the dropped intent stays auditable: never the nonce, the
  // directive body, the catalog or the allowed targets. Admission ran
  // for every other outcome, so those turns keep their own rows.
  if (!streamState.bridgeTurnDone && !streamState.bridgeHeldJournaled && isBridgeEnabled(runtime.options.bridge) && turn.sent.bridge?.enabled === true && streamState.turnText.includes(`\`\`\`${BRIDGE_FENCE}`)) {
    streamState.bridgeTurnDone = true
    journal(runtime, {
      event: "bridge-dropped",
      session: turn.childSessionID,
      turn: turn.sent.turn,
      reason: settledStopReason === undefined ? "errored" : "interrupted",
    })
  }
  turn.retry.signal.removeEventListener("abort", onAbort)
  runtime.turnFrontierIds.deleteFor(turn.sent.accountId, `${turn.sent.foreignSessionID}:${turn.sent.turn}`)
  cancelTurnPermissions(runtime, turn.sent.foreignSessionID, turn.childSessionID)
  clearTurnSinks(runtime, turn.sent.foreignSessionID, emit, collectOutcomeNote, turn.retry.signal, turn.sent.accountId, true)
  if (runtime.inFlight.get(turn.childSessionID)?.signal === turn.retry.signal) {
    runtime.inFlight.delete(turn.childSessionID)
  }
  if (streamState.live && streamState.controller !== undefined) {
    try {
      streamState.controller.close()
    } catch { }
  }
}
