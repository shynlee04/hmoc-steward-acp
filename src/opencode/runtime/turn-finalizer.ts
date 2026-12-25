import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { HeldObservationOutcome } from "../native-observations"

export type TurnFinalizerReason = "turn-end" | "failed" | "cancelled"

export type TurnFinalizerTerminal =
  | { readonly kind: "finish"; readonly part: Extract<LanguageModelV3StreamPart, { readonly type: "finish" }> }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "parts"; readonly parts: readonly LanguageModelV3StreamPart[] }
  | { readonly kind: "silent" }

interface TurnFinalizerHeldFence {
  readonly disposition: "released" | "dropped"
  readonly reason: string
}

const DEFAULT_HELD_FENCE: Record<TurnFinalizerReason, TurnFinalizerHeldFence> = {
  "turn-end": { disposition: "dropped", reason: "directive" },
  failed: { disposition: "released", reason: "errored" },
  cancelled: { disposition: "released", reason: "interrupted" },
}

export interface TurnStreamFinalizerDeps {
  readonly stopUpdates: () => void
  readonly settleHeldFence?: (disposition: "released" | "dropped", reason: string) => void
  readonly closeBlocks: () => void
  readonly flushUnsettled: (
    resolveHeld: (toolCallId: string) => HeldObservationOutcome | undefined,
    options: { readonly reason: TurnFinalizerReason },
  ) => readonly LanguageModelV3StreamPart[]
  readonly resolveHeldOutcome: (toolCallId: string, cancelled: boolean) => HeldObservationOutcome | undefined
  readonly isWritable: () => boolean
  readonly enqueue: (part: LanguageModelV3StreamPart) => void
  readonly closeStream: () => void
}

export interface TurnStreamFinalizer {
  isFinalized(): boolean
  finalize(input: {
    readonly reason: TurnFinalizerReason
    readonly heldFence?: TurnFinalizerHeldFence
    readonly afterFlush?: () => void
    readonly terminal: TurnFinalizerTerminal | (() => TurnFinalizerTerminal)
  }): boolean
}

const unresolvedHeldFallback = (reason: Exclude<TurnFinalizerReason, "turn-end">): HeldObservationOutcome => ({
  state: reason === "cancelled" ? "cancelled" : "error",
  output:
    reason === "cancelled"
      ? "Foreign tool call did not settle before turn cancellation."
      : "Foreign tool call did not settle before turn failure.",
  childSessionIDs: [],
})

export const createTurnStreamFinalizer = (deps: TurnStreamFinalizerDeps): TurnStreamFinalizer => {
  let finalized = false

  const finalize: TurnStreamFinalizer["finalize"] = (input) => {
    if (finalized) return false
    finalized = true
    deps.stopUpdates()
    const heldFence = input.heldFence ?? DEFAULT_HELD_FENCE[input.reason]
    deps.settleHeldFence?.(heldFence.disposition, heldFence.reason)
    if (deps.isWritable()) deps.closeBlocks()
    const cancelled = input.reason === "cancelled"
    const flushed = deps.flushUnsettled(
      (toolCallId) => {
        const resolved = deps.resolveHeldOutcome(toolCallId, cancelled)
        if (resolved !== undefined) return resolved
        if (input.reason === "turn-end") return undefined
        return unresolvedHeldFallback(input.reason)
      },
      { reason: input.reason },
    )
    if (deps.isWritable()) {
      for (const part of flushed) deps.enqueue(part)
      input.afterFlush?.()
      const terminal = typeof input.terminal === "function" ? input.terminal() : input.terminal
      switch (terminal.kind) {
        case "finish":
          deps.enqueue(terminal.part)
          break
        case "error":
          deps.enqueue({ type: "error", error: terminal.error })
          break
        case "parts":
          for (const part of terminal.parts) deps.enqueue(part)
          break
        case "silent":
          break
      }
      deps.closeStream()
    }
    return true
  }

  return {
    isFinalized: () => finalized,
    finalize,
  }
}
