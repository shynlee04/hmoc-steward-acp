// Same-child steer seam vocabulary shared with the native driver.

// The entry gate's model check: the same verdict admission would reach.
// "admit" — nothing to check, or the verdict passed. "refuse" — the call
// fails at the gate before any queue, cancel or foreign effect. "defer" —
// the binding or catalog cannot be read, so the verdict is unverifiable.
export type SteerPreflightVerdict =
  | { readonly kind: "admit" }
  | { readonly kind: "refuse"; readonly error: Error }
  | { readonly kind: "defer" }

// The in-flight turn was cancelled but no settlement arrived inside the
// deadline. Carries call identity through the driver/cell/tool chain so
// the tool can leave the queued row for REQ-NDEL-10 recovery instead of
// withdrawing it — the settlement stays ambiguous, never fabricated.
export class SteerSettlementAmbiguousError extends Error {
  readonly childSessionID: string
  constructor(childSessionID: string, deadlineMs: number) {
    super(
      `native delegation: child ${childSessionID} steer cancelled the in-flight turn but no settlement arrived within ${deadlineMs}ms — the child pauses as settlement-ambiguous per REQ-NDEL-10; the queued continuation is preserved for recovery, never delivered into an unproven turn`,
    )
    this.name = "SteerSettlementAmbiguousError"
    this.childSessionID = childSessionID
  }
}
