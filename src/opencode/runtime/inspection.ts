import {
  foreignClaimFromCatalog,
  durableBindingCurrent,
  frozenCreationSettings,
  evaluateContinuationDrift,
  composeAppliedChannel,
} from "../../continuation-provenance"
import { currentSettingsView, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { type NativeCheckpoint, nativeCheckpointSummary } from "../native-checkpoint"
import { evaluateResumeVerdict } from "../../resume-policy"
import type { NativeChildInspection } from "../provider-types"
import { pendingSwitchSignal, settlementObserved } from "./binding-recovery"
import { readSessionBinding } from "./binding-storage"
import { latestEvidenceClaim } from "./catalog-evidence"
import type { ProviderRuntime } from "./state"

// The checkpoint derivation the hook surface and the compaction fence
// share — a bound verdict carries the provenance summary; unbound and
// corrupt are honest labels, never checkpoints.
export const readNativeCheckpoint = async (runtime: ProviderRuntime, childSessionID: string): Promise<NativeCheckpoint> => {
  const { read, key } = await readSessionBinding(runtime, childSessionID)
  const pendingSwitch = await pendingSwitchSignal(
    runtime,
    childSessionID,
    read.kind === "ok" &&
      read.binding.childSessionID === childSessionID &&
      read.binding.harness === runtime.options.profile.id &&
      isOwnedTrajectoryBinding(read.binding)
      ? read.binding
      : undefined,
  )
  // A schema-valid record stored under a different child's key is
  // corrupt for this session — it would name the wrong child/foreign
  // pair in the checkpoint. A record another profile owns is not this
  // driver's child — unbound, never adopted. `key` names the exact
  // offending row (F3). NBR-09: an ambiguous pending-switch candidate
  // makes the trajectory non-normal — the checkpoint is withheld and
  // the pending row's key is the diagnostic, never a summary of a
  // mid-switch binding.
  if (
    read.kind === "ok" &&
    (read.binding.harness !== runtime.options.profile.id || !isOwnedTrajectoryBinding(read.binding))
  ) {
    return { kind: "unbound" }
  }
  if (read.kind === "ok" && read.binding.childSessionID === childSessionID) {
    if (pendingSwitch?.ambiguous === true) return { kind: "corrupt", key: pendingSwitch.key }
    return {
      kind: "bound",
      summary: nativeCheckpointSummary(read.binding),
      turn: read.binding.turn,
      ...(read.binding.consumedInputs === undefined ? {} : { consumedInputs: read.binding.consumedInputs }),
    }
  }
  if (read.kind === "absent" && pendingSwitch?.ambiguous === true) {
    return { kind: "corrupt", key: pendingSwitch.key }
  }
  return read.kind === "absent" ? { kind: "unbound" } : { kind: "corrupt", key }
}

// The read-only child-inspection port (ND-29): one validated KV read with
// the key↔child check; semantic state only — busy/inFlight come from the
// live claim, paused/eligibility from the local record's own predicates.
export const inspectChild = async (runtime: ProviderRuntime, childSessionID: string): Promise<NativeChildInspection> => {
  const claim = runtime.inFlight.get(childSessionID)
  const inFlightPhase = claim?.phase === "compaction" ? ("executing" as const) : claim?.phase
  const { read, key } = await readSessionBinding(runtime, childSessionID)
  const canonical =
    read.kind === "ok" &&
    read.binding.childSessionID === childSessionID &&
    read.binding.harness === runtime.options.profile.id &&
    isOwnedTrajectoryBinding(read.binding)
      ? read.binding
      : undefined
  const pendingSwitch = await pendingSwitchSignal(runtime, childSessionID, canonical)
  // Same key↔child rule as childCheckpoint: a schema-valid record under
  // another child's key is corrupt for this session. A record another
  // profile owns is not this driver's binding at all — unbound, never
  // adopted, never reported corrupt. `key` names the exact row the
  // diagnostic surfaced (F3). NBR-09: an ambiguous pending-switch row
  // is non-normal state even when no canonical binding exists — the
  // candidate's own key is the diagnostic.
  if (
    read.kind !== "ok" ||
    read.binding.childSessionID !== childSessionID ||
    read.binding.harness !== runtime.options.profile.id ||
    !isOwnedTrajectoryBinding(read.binding)
  ) {
    const alien =
      read.kind === "ok" &&
      (read.binding.harness !== runtime.options.profile.id || !isOwnedTrajectoryBinding(read.binding))
    if (pendingSwitch?.ambiguous === true && read.kind !== "corrupt") {
      return { kind: "corrupt", key: pendingSwitch.key }
    }
    return read.kind === "absent" || alien ? { kind: "unbound" } : { kind: "corrupt", key }
  }
  const binding = read.binding
  const eligibleLocalAck = settlementObserved(binding)
  // MH-26 four-state receipt: the inspect channel composes the frozen
  // receipt (verbatim), the freshest foreign-reported current (live
  // attach catalog, else the newest in-scope journaled post-write evidence
  // row, else the durable binding's own `foreignCurrent` — never a stale
  // pre-write `session/new` row), the actual-serving witness (turn-level
  // only), and the reattach drift verdict evaluated over that exact pair.
  // Attachment bookkeeping can survive engine death or a pending auth recycle.
  const slot = runtime.enginePool.peekSlot(binding.accountId)
  const slotSession = slot?.session ?? runtime.session
  const slotPendingRecycle = slot?.pendingAuthRecycle ?? runtime.pendingAuthRecycle
  const slotAuthEpoch = slot?.boundAuthEpoch ?? runtime.boundAuthEpoch
  const engineLive =
    slotSession !== undefined &&
    slotSession.alive &&
    !slotPendingRecycle &&
    slotAuthEpoch >= runtime.knownAuthEpoch
  // A foreign id is live state ONLY for the child that owns its claim on
  // this engine — a re-minted id live-claimed by another child can never
  // leak its attach, catalog, verdict or witness into this
  // inspection; the durable binding fields stay the fallback authority.
  const liveOwner = runtime.foreignToChild.getFor(binding.accountId, binding.foreignSessionID)
  const ownedForeign = liveOwner === childSessionID
  const alienOwned = liveOwner !== undefined && !ownedForeign
  const liveAttached = engineLive && ownedForeign && runtime.isForeignAttached(binding.accountId, binding.foreignSessionID, true)
  const hasLiveCatalog = liveAttached && runtime.sessionCatalogs.hasFor(binding.accountId, binding.foreignSessionID)
  const liveClaim = hasLiveCatalog
    ? (runtime.foreignCurrents.getFor(binding.accountId, binding.foreignSessionID) ??
      foreignClaimFromCatalog(runtime.sessionCatalogs.getFor(binding.accountId, binding.foreignSessionID)))
    : undefined
  const hasWriteReceipts = binding.creationApplied?.receipts !== undefined || binding.currentApplied?.receipts !== undefined
  const evidenceClaim = hasLiveCatalog || alienOwned
    ? undefined
    : await latestEvidenceClaim(runtime, binding.foreignSessionID, hasWriteReceipts, childSessionID, binding.accountId, true)
  const currentClaim = hasLiveCatalog
    ? liveClaim
    : (evidenceClaim ?? durableBindingCurrent(currentSettingsView(binding)))
  const verdict =
    (ownedForeign
      ? runtime.refusedForeign.getFor(binding.accountId, binding.foreignSessionID) ??
        runtime.unconfirmedForeign.getFor(binding.accountId, binding.foreignSessionID)
      : undefined) ??
    (hasLiveCatalog
      ? evaluateResumeVerdict(frozenCreationSettings(currentSettingsView(binding)), runtime.sessionCatalogs.getFor(binding.accountId, binding.foreignSessionID))
      : evaluateContinuationDrift(frozenCreationSettings(currentSettingsView(binding)), currentClaim ?? {}))
  // The same pause predicates admission applies — local-record verdict
  // only, never a foreign readiness assertion. SET-16: a refused verdict
  // or the recorded unconfirmed pause mark both report paused — the
  // admission gate is what an inspection mirrors.
  // F1: pending creation admission or a failed-init mark pause the same
  // way — interrupted initialization is never a settled continuation.
  const paused =
    (binding.turn > 0 && (!eligibleLocalAck || binding.consumedInputs === undefined)) ||
    verdict.kind === "refused" ||
    verdict.kind === "unconfirmed" ||
    binding.creationAdmission === "pending" ||
    binding.creationRefusal !== undefined ||
    // NBR-09: an ambiguous pending-switch candidate pauses the bound
    // inspection too — the trajectory's ownership is mid-transition.
    pendingSwitch?.ambiguous === true
  const serving = (ownedForeign ? runtime.servingWitnesses.getFor(binding.accountId, binding.foreignSessionID) : undefined) ?? binding.servingWitness
  return {
    kind: "bound",
    foreignSessionID: binding.foreignSessionID,
    phase: binding.phase,
    turn: binding.turn,
    busy: claim !== undefined,
    ...(inFlightPhase === undefined ? {} : { inFlight: inFlightPhase }),
    eligibleLocalAck,
    paused,
    ...(pendingSwitch === undefined ? {} : { pendingSwitch: pendingSwitch.key }),
    creationApplied: composeAppliedChannel({
      frozen: binding.creationApplied,
      ...(currentClaim === undefined ? {} : { current: currentClaim }),
      ...(serving === undefined ? {} : { serving }),
      verdict,
    }),
    correlation: { childSessionID, foreignSessionID: binding.foreignSessionID, turn: binding.turn },
  }
}
