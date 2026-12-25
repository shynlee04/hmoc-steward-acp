import type { HarnessProfile } from "../harness-profile"
import type { FrozenAppliedReceipts } from "../continuation-provenance"
import type { ModelSelectionSuccess, ModelSelectionUnsupportedReason } from "../acp-session-core"

export type SwitchVerdict =
  | { readonly kind: "none"; readonly outcome?: ModelSelectionSuccess }
  | { readonly kind: "switch"; readonly cause: "harness" | "model"; readonly resolvedModel?: string }
  | {
    readonly kind: "in-place"
    readonly resolvedModel?: string
    readonly resolvedEffort?: string
    readonly carriedEffort?: string
    readonly outcome?: ModelSelectionSuccess
  }
  | {
    readonly kind: "refused"
    readonly reason: ModelSelectionUnsupportedReason
    readonly requestedEffort?: string
  }
  | { readonly kind: "unverifiable" }

export interface SwitchBinding {
  readonly harness: string
  readonly foreignSessionID: string
  readonly childSessionID: string
  readonly accountId?: string
  readonly creationTransportRef?: string
  readonly quotaFailover?: { readonly from: string; readonly to: string }
  readonly creationCatalog?: {
    readonly source?: "session/new" | "session/load"
    readonly model?: string
    readonly thinking?: string
    readonly choices?: {
      readonly model?: readonly string[]
      readonly thinking?: readonly string[]
    }
  }
  readonly creationApplied?: {
    readonly model?: string
    readonly thinking?: string
    readonly receipts?: FrozenAppliedReceipts
  }
}

export interface SwitchCandidateBinding extends SwitchBinding {
  readonly turn: number
  readonly phase: "bound" | "sent" | "accepted" | "acknowledged"
  readonly foreignAck?: { readonly turn: number; readonly stopReason: string } | null
  readonly switchPredecessor?: {
    readonly foreignSessionID: string
    readonly turn: number
  }
}

const defaultSettlementObserved = (candidate: SwitchCandidateBinding): boolean =>
  candidate.phase === "acknowledged" &&
  candidate.foreignAck !== undefined &&
  candidate.foreignAck !== null &&
  candidate.foreignAck.turn === candidate.turn &&
  candidate.foreignAck.stopReason !== "reconciled" &&
  candidate.foreignAck.stopReason !== "recovered"

export type PendingSwitchRead<B extends SwitchCandidateBinding> =
  | { readonly kind: "absent" }
  | { readonly kind: "corrupt" }
  | { readonly kind: "ok"; readonly binding: B }

export type PendingSwitchReconcile<B extends SwitchCandidateBinding> =
  | { readonly kind: "resolved"; readonly bound: B | undefined }
  | { readonly kind: "paused"; readonly error: Error }

export const createPendingSwitchReconcile = (deps: {
  readonly profile: HarnessProfile
  readonly journal: (entry: Record<string, unknown>) => void
  readonly claimForeignBinding: (foreignSessionID: string, childSessionID: string, accountId?: string) => void
  readonly evictForeignBinding: (foreignSessionID: string, childSessionID: string, accountId?: string) => void
}) => {
  return async <B extends SwitchCandidateBinding>(input: {
    readonly childSessionID: string
    readonly pendingSwitchKey: string
    readonly canonicalKey: string
    readonly bound: B | undefined
    readonly readCandidate: () => Promise<PendingSwitchRead<B>>
    readonly persistCanonical: (key: string, record: B) => Promise<void>
    readonly removeRow: (key: string) => Promise<void>
    readonly settlementObserved?: (candidate: B) => boolean
  }): Promise<PendingSwitchReconcile<B>> => {
    const { bound } = input
    const pendingSwitch = await input.readCandidate()
    if (pendingSwitch.kind === "corrupt") {
      return {
        kind: "paused",
        error: new Error(`native delegation: unreadable pending switch candidate at ${input.pendingSwitchKey} — paused`),
      }
    }
    if (pendingSwitch.kind !== "ok") return { kind: "resolved", bound }
    const candidate = pendingSwitch.binding
    if (candidate.childSessionID !== input.childSessionID) {
      return {
        kind: "paused",
        error: new Error(`native delegation: pending switch candidate at ${input.pendingSwitchKey} names another session — paused`),
      }
    }
    if (candidate.harness !== deps.profile.id) {
      deps.journal({ event: "deferred-pending-switch", session: input.childSessionID, harness: candidate.harness, foreignSession: candidate.foreignSessionID })
      return { kind: "resolved", bound }
    }
    if (candidate.phase === "sent" || candidate.phase === "accepted") {
      deps.journal({ event: "paused", reason: "sent-pending-switch", session: input.childSessionID })
      return {
        kind: "paused",
        error: new Error(`native delegation: a pending model/harness switch for ${input.childSessionID} left a sent-not-acknowledged candidate — the outcome is ambiguous, so the request pauses rather than resending`),
      }
    }
    const predecessor = candidate.switchPredecessor
    if (
      bound !== undefined &&
      candidate.foreignSessionID === bound.foreignSessionID &&
      ((predecessor !== undefined &&
        bound.switchPredecessor !== undefined &&
        predecessor.foreignSessionID === bound.switchPredecessor.foreignSessionID &&
        predecessor.turn === bound.switchPredecessor.turn) ||
        (predecessor === undefined &&
          bound.switchPredecessor === undefined &&
          candidate.harness === deps.profile.id &&
          candidate.turn === bound.turn))
    ) {
      deps.journal({ event: "discarded-switch-residue", session: input.childSessionID, foreignSession: candidate.foreignSessionID })
      await input.removeRow(input.pendingSwitchKey)
      return { kind: "resolved", bound }
    }
    if (
      predecessor === undefined ||
      bound === undefined ||
      predecessor.foreignSessionID !== bound.foreignSessionID ||
      predecessor.turn !== bound.turn ||
      candidate.foreignSessionID === bound.foreignSessionID
    ) {
      deps.journal({ event: "paused", reason: "unverifiable-pending-switch", session: input.childSessionID })
      return {
        kind: "paused",
        error: new Error(`native delegation: pending switch candidate at ${input.pendingSwitchKey} cannot be verified against this profile and the current bound trajectory — paused`),
      }
    }
    if (candidate.phase === "acknowledged") {
      const isSettled = input.settlementObserved ?? defaultSettlementObserved
      if (!isSettled(candidate)) {
        deps.journal({
          event: "paused",
          reason: "unverified-pending-switch-ack",
          session: input.childSessionID,
          foreignSession: candidate.foreignSessionID,
          ...(candidate.foreignAck == null ? {} : { stopReason: candidate.foreignAck.stopReason }),
        })
        return {
          kind: "paused",
          error: new Error(
            `native delegation: pending switch candidate at ${input.pendingSwitchKey} carries inadmissible ack evidence — paused with canonical trajectory intact`,
          ),
        }
      }
      if (candidate.foreignAck?.stopReason === "cancelled") {
        deps.evictForeignBinding(candidate.foreignSessionID, input.childSessionID, candidate.accountId)
        deps.journal({
          event: "discarded-cancelled-switch-candidate",
          session: input.childSessionID,
          foreignSession: candidate.foreignSessionID,
        })
        await input.removeRow(input.pendingSwitchKey)
        return { kind: "resolved", bound }
      }
      await input.persistCanonical(input.canonicalKey, candidate)
      await input.removeRow(input.pendingSwitchKey)
      if (bound.foreignSessionID !== candidate.foreignSessionID) {
        deps.evictForeignBinding(bound.foreignSessionID, input.childSessionID, bound.accountId)
      }
      deps.claimForeignBinding(candidate.foreignSessionID, input.childSessionID, candidate.accountId)
      return { kind: "resolved", bound: candidate }
    }
    deps.evictForeignBinding(candidate.foreignSessionID, input.childSessionID, candidate.accountId)
    deps.journal({ event: "discarded-switch-candidate", session: input.childSessionID, foreignSession: candidate.foreignSessionID })
    await input.removeRow(input.pendingSwitchKey)
    return { kind: "resolved", bound }
  }
}
