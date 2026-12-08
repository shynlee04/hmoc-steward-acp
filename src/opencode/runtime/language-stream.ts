import type { FrozenFacetReceipt } from "../../continuation-provenance"
import { journal } from "./journal"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3Usage, LanguageModelV3FinishReason, SharedV3ProviderMetadata, LanguageModelV3StreamPart } from "@ai-sdk/provider"

export const asNumber = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)

// MH-63 (REQ-HARN-26, GLOSSARY selection states): the one-line model
// selection receipt a root turn emits. The three truths stay distinct —
// `requested` the caller's expressed intent, `resolved` the adjudicated
// wire outcome (`actualWireId` when an alias or substitution moved it, else
// the verbatim requested id) with its evidence, `confirmed` the positively
// observed foreign value plus the honest `appliedState`. `applied` never
// stands in for `resolved`: on a divergent or unconfirmed outcome it would
// repeat the confirmation as if it were the adjudication.
export const modelReceiptLine = (receipt: FrozenFacetReceipt): string => {
  const resolved = receipt.actualWireId ?? receipt.requested
  const evidence: string[] = []
  if (receipt.substitution !== undefined) evidence.push(`substituted "${receipt.substitution}"`)
  if (receipt.aliasSource !== undefined) evidence.push(`alias via "${receipt.aliasSource}"`)
  if (receipt.resolvedEffort !== undefined) evidence.push(`effort "${receipt.resolvedEffort}"`)
  // An `exact` hit keeps its marker ahead of any resolved-effort evidence —
  // the encoded tier is resolved provenance, never a substitution.
  const outcome = (receipt.substitution === undefined && receipt.aliasSource === undefined
    ? ["exact", ...evidence]
    : evidence
  ).join("; ")
  const confirmed =
    receipt.appliedState === "applied-unconfirmed"
      ? "none (applied-unconfirmed)"
      : receipt.appliedState === "misconfirmed"
        ? `"${receipt.applied}" (misconfirmed)`
        : `"${receipt.applied}"`
  return `[model] selection requested "${receipt.requested}"; resolved "${resolved}" (${outcome}); confirmed ${confirmed}`
}

// Observation-only counterpart of the effort receipt (MH-63): on a root
// turn that carried no effort intent, names the live foreign effort so a
// bare carrier's ID-encoded tier can never masquerade as the applied
// effort. `undefined` evidence is named `unknown`, never guessed.
export const effortObservationLine = (observed: string | undefined): string =>
  observed === undefined
    ? `[effort] observed foreign effort unknown (no current evidence)`
    : `[effort] observed foreign effort "${observed}" (no effort requested)`

export const emptyUsage = (): LanguageModelV3Usage => ({
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
})

// ACP v1's five `StopReason` members (schema/v1 `StopReason`) map one-to-one
// onto the unified finish vocabulary. `stop_sequence` and `error` are vendor
// extensions outside that enum and are preserved as themselves.
//
// There is deliberately NO catch-all: unified `other` is what the pinned host
// normalizes to `unknown`, then fails as the retryable
// `InvalidProviderOutputError(classification: "incomplete-stream")`. Absence
// and unrecognised values are violations instead (see `stopReasonVerdict`),
// and `cancelled` is decided by ownership, not by a table row.
const FINISH_UNIFIED: Record<string, LanguageModelV3FinishReason["unified"]> = {
  end_turn: "stop",
  max_tokens: "length",
  max_turn_requests: "length",
  refusal: "content-filter",
  stop_sequence: "stop",
  error: "error",
}

// The peer reported no reason this client can read, so the turn's completion
// is unproven and no finish is fabricated. A distinct class, so the three
// violation kinds are recognisable by name rather than by message text.
class StopReasonViolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "StopReasonViolationError"
  }
}

type StopReasonVerdict =
  | { readonly kind: "finish"; readonly raw: string; readonly finish: LanguageModelV3FinishReason }
  // This client asked the foreign side to stop. That is an interruption, not
  // a failure — and not a completion either, so it carries no finish.
  | { readonly kind: "interrupted"; readonly raw: string }
  | { readonly kind: "violation"; readonly error: StopReasonViolationError }

export const stopReasonVerdict = (stopReason: string | undefined, clientCancelled: boolean): StopReasonVerdict => {
  if (stopReason === undefined) {
    return {
      kind: "violation",
      error: new StopReasonViolationError(
        "native delegation: the foreign peer's session/prompt response omitted the required stopReason field — ACP v1 declares PromptResponse.stopReason required, so this turn's completion is unproven",
      ),
    }
  }
  if (stopReason === "cancelled") {
    if (clientCancelled) return { kind: "interrupted", raw: stopReason }
    return {
      kind: "violation",
      error: new StopReasonViolationError(
        'native delegation: the foreign peer reported stopReason "cancelled" with no session/cancel sent by this client — a cancelled turn this client never asked for is a vendor contract violation, not a completion',
      ),
    }
  }
  const unified = FINISH_UNIFIED[stopReason]
  if (unified === undefined) {
    return {
      kind: "violation",
      error: new StopReasonViolationError(
        `native delegation: the foreign peer returned an unrecognised stopReason ${JSON.stringify(stopReason)} — ACP v1 defines end_turn, max_tokens, max_turn_requests, refusal and cancelled`,
      ),
    }
  }
  return { kind: "finish", raw: stopReason, finish: { unified, raw: stopReason } }
}

// The well-formed empty answer for requests the default-deny rule refuses:
// no engine spawn, no storage write, no foreign traffic. ND-41: an empty
// answer may carry provider metadata so the row the host records explains
// itself instead of landing as a phantom bare finish.
export const finishedStream = (raw: string, providerMetadata?: SharedV3ProviderMetadata): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw },
        usage: emptyUsage(),
        ...(providerMetadata === undefined ? {} : { providerMetadata }),
      })
      controller.close()
    },
  })

// Closes without finish or error so SessionStep skips Step.Ended
// (time.completed) and empty text/tool parts, preserving SubagentReport's
// lastAssistantAfter for nested subagent answers and suppressing empty wakes.
const silentNoopStream = (): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.close()
    },
  })

export const errorStream = (error: unknown): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "error", error })
      controller.close()
    },
  })

// MH-27: an admission refusal must be readable in the turn, not only in the
// journal. The reason rides one closed text block — the stream shape the TUI
// renders as turn content — and the turn still fails through exactly one
// error part carrying the same Error, so a refusal can never be mistaken for
// an answer.
export const refusalStream = (error: unknown): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      const id = "refusal"
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "text-start", id })
      controller.enqueue({ type: "text-delta", id, delta: error instanceof Error ? error.message : String(error) })
      controller.enqueue({ type: "text-end", id })
      controller.enqueue({ type: "error", error })
      controller.close()
    },
  })

// SET-16: a resolved resume outcome — one closed text block the caller
// reads, then a clean finish. The pause's own presentations ride
// `refusalStream` (failed turn) because no answer exists; a resolved
// resolution is a real outcome, so the turn completes.
export const noteStream = (text: string, raw: string): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      const id = "resume"
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "text-start", id })
      controller.enqueue({ type: "text-delta", id, delta: text })
      controller.enqueue({ type: "text-end", id })
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw }, usage: emptyUsage() })
      controller.close()
    },
  })

export const stoppedError = (error: unknown) => ({
  kind: "stopped" as const,
  result: { stream: errorStream(error) },
})

export const stoppedIdle = (
  runtime: ProviderRuntime,
  childSessionID: string,
  reason: "empty-prompt" | "duplicate" | "foreign-subagent-notice" | "foreign-executed-idle",
) => {
  if (reason === "foreign-subagent-notice") {
    journal(runtime, { event: "idle", reason, session: childSessionID })
    return { kind: "stopped" as const, result: { stream: silentNoopStream() } }
  }
  return { kind: "stopped" as const, result: { stream: finishedStream(reason) } }
}

export const emitTurnOutcomeNotes = (
  notes: readonly { readonly message: string }[],
  turnNumber: number,
  nextSeq: () => number,
  enqueue: (part: LanguageModelV3StreamPart) => void,
): void => {
  if (notes.length === 0) return
  const noteId = `text-${turnNumber}-${nextSeq()}`
  enqueue({ type: "text-start", id: noteId })
  enqueue({ type: "text-delta", id: noteId, delta: notes.map((note) => `[permission] ${note.message}`).join("\n") })
  enqueue({ type: "text-end", id: noteId })
}

export const interruptible = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener("abort", abort, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
