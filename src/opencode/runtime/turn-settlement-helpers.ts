import type { LanguageModelV3FinishReason, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider"
import type { FrozenFacetReceipt } from "../../continuation-provenance"
import { currentSettingsView, type InputDisposition } from "../../core/native-binding"
import { asRecord, isDeliverableKind } from "../inputs/wire-text"
import type { OwnedTrajectoryBinding } from "../provider-types"
import { journal } from "./journal"
import { effortObservationLine, modelReceiptLine, type stopReasonVerdict } from "./language-stream"
import type { ProviderRuntime } from "./state"
import type { Turn } from "./turn-stream"

// OpenCode 2.6.7 discards `usage.raw` on host finish parts; keep token-bearing
// finish decisions separate from internal raw-usage journaling.
const hasObservedTokenUsage = (usage: LanguageModelV3Usage): boolean =>
  (typeof usage.inputTokens.total === "number" && usage.inputTokens.total > 0) ||
  (typeof usage.inputTokens.noCache === "number" && usage.inputTokens.noCache > 0) ||
  (typeof usage.inputTokens.cacheRead === "number" && usage.inputTokens.cacheRead > 0) ||
  (typeof usage.inputTokens.cacheWrite === "number" && usage.inputTokens.cacheWrite > 0) ||
  (typeof usage.outputTokens.total === "number" && usage.outputTokens.total > 0) ||
  (typeof usage.outputTokens.text === "number" && usage.outputTokens.text > 0) ||
  (typeof usage.outputTokens.reasoning === "number" && usage.outputTokens.reasoning > 0)

const hasObservedUsage = (usage: LanguageModelV3Usage): boolean =>
  hasObservedTokenUsage(usage) || usage.raw !== undefined

// Records observed interrupted usage into the durable journal without ever emitting
// a `finish` event when the caller's abort signal fired (preserving OpenCode
// `STEP_INTERRUPTED` failure semantics).
export const recordInterruptedUsageJournal = (
  runtime: ProviderRuntime,
  turn: Pick<Turn, "childSessionID" | "sent">,
  usage: LanguageModelV3Usage,
  detail: { readonly aborted: boolean; readonly stopReason?: string },
): void => {
  if (!hasObservedUsage(usage)) return
  journal(runtime, {
    event: "turn-usage",
    childSession: turn.childSessionID,
    foreignSession: turn.sent.foreignSessionID,
    turn: turn.sent.turn,
    interrupted: true,
    aborted: detail.aborted,
    ...(detail.stopReason === undefined ? {} : { stopReason: detail.stopReason }),
    usage,
  })
}

// OpenCode v2.6.7 retries `Outcome.EmptyResponse()` when `finishReason.unified === "stop"`
// with zero visible output, blocking steered inbox promotion. Emitting `unified: "error"`
// with `raw: "cancelled"` satisfies `requireTerminalEvent`, avoids `EmptyResponse()`,
// bills usage, drops the empty assistant from replay, and promotes the steered turn.
export const resolveCancelFinishUnified = (
  reason: LanguageModelV3FinishReason,
  emittedVisibleOutput: boolean,
): LanguageModelV3FinishReason => {
  if (reason.raw !== "cancelled") return reason
  const unified: LanguageModelV3FinishReason["unified"] = emittedVisibleOutput ? "stop" : "error"
  return reason.unified === unified ? reason : { ...reason, unified }
}

export const resolveInterruptedOrCompletedFinish = (input: {
  readonly stopVerdict: ReturnType<typeof stopReasonVerdict> | undefined
  readonly aborted: boolean
  readonly preemptedForSteer: boolean
  readonly usage: LanguageModelV3Usage
  readonly emittedVisibleOutput?: boolean
}): {
  readonly reason: LanguageModelV3FinishReason | undefined
  readonly skipBridgeFinish: boolean
  readonly cancelledWithUsage: boolean
} => {
  const { stopVerdict, aborted, preemptedForSteer, usage, emittedVisibleOutput = false } = input
  if (aborted) return { reason: undefined, skipBridgeFinish: true, cancelledWithUsage: false }
  const steerFinished = preemptedForSteer && stopVerdict?.kind === "interrupted"
  const cancelledWithUsage = stopVerdict?.kind === "interrupted" && hasObservedTokenUsage(usage)
  if (steerFinished || cancelledWithUsage) {
    return {
      reason: resolveCancelFinishUnified({ unified: "stop", raw: "cancelled" }, emittedVisibleOutput),
      skipBridgeFinish: true,
      cancelledWithUsage,
    }
  }
  if (stopVerdict?.kind === "finish") {
    return { reason: stopVerdict.finish, skipBridgeFinish: false, cancelledWithUsage: false }
  }
  return { reason: undefined, skipBridgeFinish: false, cancelledWithUsage: false }
}

const isRoutineModelReceipt = (receipt: FrozenFacetReceipt): boolean =>
  receipt.appliedState === "confirmed" && receipt.substitution === undefined

// Moves routine exact-match `[model]`/`[effort]` turn preludes to `journal()` +
// `response-metadata`, keeping inline assistant text ONLY for substitutions,
// fallbacks, misconfirmations, unconfirmed warnings, or `HMOC_VERBOSE_PRELUDE=1`.
export const emitTurnPreludeCore = (
  runtime: ProviderRuntime,
  turn: Turn,
  turnId: string,
  enqueue: (part: LanguageModelV3StreamPart) => void,
): void => {
  enqueue({ type: "stream-start", warnings: [] })
  const turnReceipts = currentSettingsView(turn.sent).creationApplied?.receipts
  const isRoot = turn.parentage === "root"
  const modelReceipt = turnReceipts?.model
  const effortReceipt = turnReceipts?.thinking
  const resolvedModelId = turn.effectiveModel ?? modelReceipt?.applied
  if (resolvedModelId !== undefined) enqueue({ type: "response-metadata", modelId: resolvedModelId })
  const observedEffort =
    effortReceipt === undefined && isRoot && turn.effortRequested !== true
      ? runtime.sessionCatalogs.getFor(turn.sent.accountId, turn.sent.foreignSessionID)?.thinking?.currentValue
      : undefined
  const verbose = process.env.HMOC_VERBOSE_PRELUDE === "1"
  if (
    resolvedModelId !== undefined ||
    modelReceipt !== undefined ||
    effortReceipt !== undefined ||
    (isRoot && turn.effortRequested !== true)
  ) {
    journal(runtime, {
      event: "turn-prelude",
      childSession: turn.childSessionID,
      foreignSession: turn.sent.foreignSessionID,
      turn: turn.sent.turn,
      ...(resolvedModelId === undefined ? {} : { modelId: resolvedModelId }),
      ...(modelReceipt === undefined ? {} : { model: modelReceipt }),
      ...(effortReceipt === undefined ? {} : { thinking: effortReceipt }),
      ...(effortReceipt === undefined && isRoot && turn.effortRequested !== true
        ? { observedEffort: observedEffort ?? "unknown" }
        : {}),
      verbose,
    })
  }
  if (modelReceipt !== undefined && isRoot && (verbose || !isRoutineModelReceipt(modelReceipt))) {
    const receiptId = `model-receipt-${turnId}`
    enqueue({ type: "text-start", id: receiptId })
    enqueue({ type: "text-delta", id: receiptId, delta: modelReceiptLine(modelReceipt) })
    enqueue({ type: "text-end", id: receiptId })
  }
  if (effortReceipt?.appliedState === "confirmed" && (verbose || effortReceipt.substitution !== undefined)) {
    const receiptId = `effort-receipt-${turnId}`
    enqueue({ type: "text-start", id: receiptId })
    enqueue({
      type: "text-delta",
      id: receiptId,
      delta: `[effort] thinking effort "${effortReceipt.applied ?? effortReceipt.requested}" confirmed applied; provider reasoning, if sent, streams separately`,
    })
    enqueue({ type: "text-end", id: receiptId })
  } else if (effortReceipt === undefined && isRoot && turn.effortRequested !== true && verbose) {
    const observationId = `effort-observed-${turnId}`
    enqueue({ type: "text-start", id: observationId })
    enqueue({ type: "text-delta", id: observationId, delta: effortObservationLine(observedEffort) })
    enqueue({ type: "text-end", id: observationId })
  }
}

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
    if (typeof id === "string" && isDeliverableKind(row?.["kind"]) && !priorIds.has(id)) frontier.add(id)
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

// Computes settled `inputDispositions` and optional `replayableCancelledInputs`
// (excluding prior replayable IDs from `priorIds` so a completed Turn N+1 clears
// both fields while a repeated pre-token cancel preserves them cleanly).
export const computeSettlementInputState = (input: {
  readonly sent: OwnedTrajectoryBinding
  readonly prior: OwnedTrajectoryBinding
  readonly storedFrontierIds: ReadonlySet<string> | undefined
  readonly disposition: InputDisposition
  readonly canReplayPreTokenCancel: boolean
}): {
  readonly inputDispositions?: Readonly<Record<string, InputDisposition>>
  readonly replayableCancelledInputs?: readonly string[]
} => {
  const priorReplayable = new Set(input.prior.replayableCancelledInputs ?? [])
  const priorIds = new Set((input.prior.consumedInputs ?? []).filter((id) => !priorReplayable.has(id)))
  const frontierIds = input.storedFrontierIds ?? frontierIdsFromDeliveryText(input.sent.sentText, priorIds)
  const nextDispositions: Record<string, InputDisposition> = { ...(input.sent.inputDispositions ?? {}) }
  const settledFrontierIds: string[] = []
  for (const id of input.sent.consumedInputs ?? []) {
    if (!priorIds.has(id)) {
      if (frontierIds === undefined || frontierIds.has(id)) {
        settledFrontierIds.push(id)
        if (input.disposition === "completed") delete nextDispositions[id]
        else nextDispositions[id] = input.disposition
      }
    } else if (nextDispositions[id] === "completed") {
      delete nextDispositions[id]
    }
  }
  const replayableCancelledInputs =
    input.disposition === "cancelled" && input.canReplayPreTokenCancel && settledFrontierIds.length > 0
      ? [...new Set(settledFrontierIds)]
      : undefined
  return {
    ...(Object.keys(nextDispositions).length === 0 ? {} : { inputDispositions: nextDispositions }),
    ...(replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs }),
  }
}
