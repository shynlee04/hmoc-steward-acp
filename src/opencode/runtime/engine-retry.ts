import { AcpError } from "../../acp"
import { LaunchResolutionError } from "../../launch-resolution"
import type { NativeRetryOperation, NativeRetryScope, NativeRetryAssessment } from "../provider-types"
import { TrajectoryAdmissionRefusal } from "./engine-policy"
import { terminalForeignFailure } from "./engine-session"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import type { ProviderRuntime } from "./state"

export interface RetryInvocation {
  readonly signal: AbortSignal
  readonly operation: <T>(operation: NativeRetryOperation, run: () => Promise<T>, foreignSessionID?: string, reuse?: () => { readonly value: T | Promise<T> } | undefined) => Promise<T>
  readonly observeAcceptance: () => void
  readonly rejectPromptAttempt: () => void
  readonly accepted: () => boolean
  readonly needsReconcile: () => boolean
  // Whether any `session/prompt` physically left the driver, and whether every
  // one that did was proven rejected before execution (REQ-NDEL-10).
  readonly promptDelivery: () => "none" | "rejected" | "possible"
}

export class SessionRestoreError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
  }
}

export const retryInvocation = (runtime: ProviderRuntime, childSessionID: string, signal: AbortSignal): RetryInvocation => {
  const invocationID = crypto.randomUUID()
  let attempts = 0
  let failureIndex = 0
  let observedAcceptance = false
  let needsReconcile = false
  let promptAttempts = 0
  let promptsRejected = 0
  let reportedStartupFailure: LaunchResolutionError | undefined
  const report = (reason: string, error: unknown, baseWait?: number, effectiveWait?: number, constraint = ""): void => {
    const provenance = error instanceof AcpError
      ? `foreign code ${error.code}; kind ${error.errorKind ?? "unreported"}; message ${error.wireMessage}${error.userMessage === undefined ? "" : `; user message ${error.userMessage}`}${error.data === undefined ? "" : `; unverified foreign error data ${JSON.stringify(error.data)}`}`
      : `foreign code unreported; kind unreported; message unreported; local failure ${error instanceof Error ? error.message : String(error)}`
    journal(runtime, { event: "retry", childSession: childSessionID, invocationID, physicalAttempt: attempts, reason, baseWaitMs: baseWait ?? null, effectiveWaitMs: effectiveWait ?? null, provenance, constraint })
  }
  return {
    signal,
    observeAcceptance: () => { observedAcceptance = true },
    rejectPromptAttempt: () => {
      if (!observedAcceptance && promptsRejected < promptAttempts) promptsRejected++
    },
    accepted: () => observedAcceptance,
    needsReconcile: () => needsReconcile,
    promptDelivery: () => promptAttempts === 0 ? "none" : promptAttempts === promptsRejected ? "rejected" : "possible",
    operation: async <T>(operation: NativeRetryOperation, run: () => Promise<T>, foreignSessionID?: string, reuse?: () => { readonly value: T | Promise<T> } | undefined): Promise<T> => {
      for (; ;) {
        signal.throwIfAborted()
        const reused = reuse?.()
        const scope: NativeRetryScope = { invocationID, childSessionID, foreignSessionID, operation, physicalAttempt: attempts + 1 }
        if (reused === undefined) {
          attempts++
          if (operation === "prompt") promptAttempts++
        }
        try {
          const running = reused === undefined ? run() : Promise.resolve(reused.value)
          const result = operation === "load" ? await interruptible(running, signal) : await running
          failureIndex = 0
          return result
        } catch (error) {
          signal.throwIfAborted()
          if (error instanceof SessionRestoreError) {
            if (operation === "prompt") promptsRejected++
            throw error.cause
          }
          if (error instanceof TrajectoryAdmissionRefusal) {
            if (operation === "prompt") promptsRejected++
            throw error
          }
          if (error instanceof LaunchResolutionError) {
            if (operation === "prompt" && !observedAcceptance && promptsRejected < promptAttempts) {
              promptsRejected++
            }
            if (reportedStartupFailure !== error) report("terminal LOCAL startup failure", error)
            reportedStartupFailure = error
            throw error
          }
          if (terminalForeignFailure(error, runtime.options.profile.crossAccountLoadPatterns)) {
            if (
              operation === "prompt" &&
              !observedAcceptance &&
              promptsRejected < promptAttempts &&
              error instanceof AcpError &&
              (error.operation === "prompt" || error.operation === "connect")
            ) {
              promptsRejected++
            }
            report("terminal foreign failure", error)
            throw error
          }
          let assessment: NativeRetryAssessment = { delivery: { kind: "unknown" } }
          try { assessment = runtime.options.assessFailure?.({ ...scope, error }) ?? assessment }
          catch { /* Unavailable evidence is unknown, not a retry veto. */ }
          const ambiguous = operation !== "connect" && operation !== "load" &&
            ((operation === "prompt" && observedAcceptance) || assessment.delivery.kind !== "rejected" || !(error instanceof AcpError) ||
              assessment.delivery.response !== error || error.operation !== operation || assessment.delivery.evidence.trim() === "")
          if (operation === "prompt" && !ambiguous) promptsRejected++
          const waits = [1000, 2000, 3000, 5000, 10000]
          const baseWait = waits[failureIndex]!
          failureIndex = Math.min(failureIndex + 1, waits.length - 1)
          const retryAfter = assessment.retryAfterMs
          const verified = retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined
          const effectiveWait = Math.max(baseWait, verified ?? 0)
          const constraint = verified === undefined
            ? retryAfter === undefined ? "" : "; invalid retry-after evidence ignored as unverified"
            : `; verified retry-after ${verified}ms${verified > baseWait ? "; retry-after conflict: longer constraint honored automatically" : ""}`
          report(ambiguous ? "delivery possibly accepted — recover/reconcile only" : reused === undefined ? "retrying failed operation" : "retrying failed shared operation; no new physical dispatch by this child", error, baseWait, effectiveWait, constraint)
          await interruptible(runtime.clock.wait(effectiveWait, signal), signal)
          if (ambiguous) {
            needsReconcile = operation === "prompt"
            throw new Error("native delegation: delivery possibly accepted — paused for same-binding recovery; no resend, replacement or mutation", { cause: error })
          }
        }
      }
    },
  }
}
