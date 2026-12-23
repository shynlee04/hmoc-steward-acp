import { type SessionUpdate } from "../../acp"
import { advertisesLoadSession } from "../../acp-session-core"
import { advertisesResumeSession } from "../../harnesses/v1-session"
import { bindingText, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { harnessPolicyArtifactRefusal } from "../../core/permission-policy"
import type { PreparedEngineLaunch } from "../../engine-launch"
import { LaunchResolutionError } from "../../launch-resolution"
import type { CanonicalHarnessSession, NativeCreationLaunch, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { LanguageModelV3StreamResult } from "@ai-sdk/provider"
import { attachForeignSession } from "./binding-attach"
import { PENDING_SWITCH_PREFIX, readSessionBindingDocument } from "./binding-format"
import { persistBinding } from "./binding-storage"
import { resolvePinnedArtifactLaunch, TrajectoryAdmissionRefusal } from "./engine-policy"
import type { RetryInvocation } from "./engine-retry"
import { ensureSession, terminalForeignFailure, unwrapBridge } from "./engine-session"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import { closeSessionMcpBridge } from "./mcp-bridge-session"
import { accountKeyOf } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

// DFT-F2 (MH-42): the proof a pause may cite. A settlement the driver
// observed is reported as its own verdict; it never collapses into a
// settlement it never observed.
type SettlementProof = "observed-unpersisted" | "unproven"

// The witness heal before any ambiguity judgment: `none` means no witnessed
// settlement applies, `healed` means the ack is durable under the caller's
// key, and `observed-unpersisted` means the heal write was rejected too.
type SettledHeal =
  | { readonly kind: "none" }
  | { readonly kind: "healed"; readonly binding: OwnedTrajectoryBinding }
  | { readonly kind: "observed-unpersisted" }

// Continuity: what a verified replayed echo proves about the lost settlement.
// `assistant-tail` means answer material was replayed after the echo;
// `empty-tail` means the foreign turn produced nothing before it died.
type RecoveryEvidence = "assistant-tail" | "empty-tail"

type SettlementRecovery = {
  readonly turn: number
  readonly evidence: RecoveryEvidence
}

// Reconciliation proves at most one of two things: the binding is now safe
// to advance (`healed` — a witnessed or recovered settlement made durable,
// with `recovery` naming the evidence when the settle write was lost), or it
// is not, and the pause names which phase the record actually reached.
type ReconcileOutcome =
  | { readonly kind: "healed"; readonly binding: OwnedTrajectoryBinding; readonly recovery?: SettlementRecovery }
  | { readonly kind: "fresh-fallback"; readonly reason: string }
  | {
    readonly kind: "paused"
    readonly phase: OwnedTrajectoryBinding["phase"]
    readonly reason: string
    // A settled witness that cannot be re-persisted reports settlement
    // observed; every other pause is genuinely unproven.
    readonly proof: SettlementProof
  }
  | { readonly kind: "stopped"; readonly result: LanguageModelV3StreamResult }

class ArtifactDriftRefusal extends TrajectoryAdmissionRefusal {}

export interface ReconcileAmbiguousOptions {
  readonly beforeForeignReconcile?: () => Promise<
    | {
        readonly kind: "allowed"
        readonly preparedLaunch?: PreparedEngineLaunch
        readonly pinnedLaunch?: NativeCreationLaunch
        readonly authorizeServingSession?: (session: CanonicalHarnessSession) => void
      }
    | { readonly kind: "stopped"; readonly result: LanguageModelV3StreamResult }
  >
  readonly authorizeServingSession?: (session: CanonicalHarnessSession) => void
}

export const settlementObserved = (binding: OwnedTrajectoryBinding): boolean =>
  binding.phase === "acknowledged" && binding.foreignAck !== null &&
  binding.foreignAck.turn === binding.turn && binding.foreignAck.stopReason !== "reconciled"

// A pending-switch candidate is verifiable only when THIS driver minted it
// against the canonical row it still names, for a DIFFERENT foreign session.
// Both admission and the inspection surface use this one predicate so they can
// never disagree about which transition is in flight.
export const pendingSwitchVerifiable = (
  candidate: SessionBinding,
  bound: SessionBinding | undefined,
  harness: string,
): boolean =>
  isOwnedTrajectoryBinding(candidate) &&
  candidate.harness === harness &&
  candidate.switchPredecessor !== undefined &&
  bound !== undefined &&
  candidate.switchPredecessor.foreignSessionID === bound.foreignSessionID &&
  candidate.switchPredecessor.turn === bound.turn &&
  candidate.foreignSessionID !== bound.foreignSessionID

// The phase a pause may name: `accepted` proved the prompt echo landed,
// `sent` recorded only the pre-send marker, so delivery is never asserted for
// it. A verified echo plus a readable replay tail settles the record before
// this message is ever used; only genuinely unprovable states reach it.
const settlementPauseMessage = (childSessionID: string, phase: OwnedTrajectoryBinding["phase"], turn: number): string => {
  const proved = phase === "accepted"
    ? 'phase: "accepted" (prompt echo verified on foreign trajectory, settlement unproven)'
    : phase === "acknowledged"
      ? 'phase: "acknowledged" (ack stop evidence inadmissible, settlement unproven)'
      : `phase: "${phase}" (pre-send marker recorded, delivery unverified, settlement unproven)`
  return `native delegation: child binding for ${childSessionID} is ambiguous and paused — turn ${turn} ${proved}`
}

// ND-52: a load-unsupported pause must name the harness and the missing ACP
// capability to the caller — the generic settlement text names neither and
// reads as an opaque stall. Every other pause keeps its existing wording.
export const reconcilePauseMessage = (
  childSessionID: string,
  reconciled: Extract<ReconcileOutcome, { readonly kind: "paused" }>,
  turn: number,
  harness: string,
): string => {
  if (reconciled.reason === "load-unsupported") {
    return `native delegation: child binding for ${childSessionID} is ambiguous and paused — harness "${harness}" did not advertise the ACP loadSession capability, so turn ${turn} cannot be reconciled via session/load; the binding is left intact`
  }
  if (reconciled.proof === "observed-unpersisted") {
    return `native delegation: child binding for ${childSessionID} is ambiguous and paused — turn ${turn} settlement observed, receipt unpersisted (phase: "${reconciled.phase}", durable write rejected after retry)`
  }
  return settlementPauseMessage(childSessionID, reconciled.phase, turn)
}

// The text of the replay's LAST contiguous user-message echo run — the most
// recent prompt the foreign trajectory durably accepted. A turn's echo may
// arrive as several contiguous chunks, so the run joins; a non-user frame
// after the run closes it.
const lastReplayedUserText = (updates: readonly SessionUpdate[]): string | undefined => {
  let end = -1
  for (let i = updates.length - 1; i >= 0; i--) {
    if (updates[i]?.sessionUpdate === "user_message_chunk") {
      end = i
      break
    }
  }
  if (end === -1) return undefined
  const chunks: string[] = []
  for (let i = end; i >= 0; i--) {
    const update = updates[i]
    if (update?.sessionUpdate !== "user_message_chunk") break
    const text = bindingText(update.content?.text)
    if (text !== undefined) chunks.unshift(text)
  }
  return chunks.join("")
}

// Continuity: what the replay proves about the turn AFTER its last user echo.
// An `agent_message_chunk`/`agent_thought_chunk` there is answer material the
// session can keep; an empty tail is a turn that produced nothing. Either way
// the verified echo is ours, so neither evidence may brick the session.
const replayedTailEvidence = (updates: readonly SessionUpdate[]): RecoveryEvidence => {
  let lastEcho = -1
  for (let i = updates.length - 1; i >= 0; i--) {
    if (updates[i]?.sessionUpdate === "user_message_chunk") {
      lastEcho = i
      break
    }
  }
  for (let i = lastEcho + 1; i < updates.length; i++) {
    const kind = updates[i]?.sessionUpdate
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") return "assistant-tail"
  }
  return "empty-tail"
}

// DFT-F2: the foreign turn completed, so settlement was OBSERVED on the
// wire; its receipt is a separate fact. One retry, then the witness keeps
// the observation alive for the next admission while the failure is
// journaled — never swallowed (ADR-008: a completed turn must not read
// back as merely sent).
export const persistSettlement = async (runtime: ProviderRuntime, key: string, acked: OwnedTrajectoryBinding): Promise<void> => {
  runtime.settledTurns.set(acked.childSessionID, acked)
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await persistBinding(runtime, key, acked)
      runtime.settledTurns.delete(acked.childSessionID)
      return
    } catch (error: unknown) {
      if (attempt === 2) journal(runtime, {
        event: "ack-persist-failed",
        session: acked.childSessionID,
        foreignSession: acked.foreignSessionID,
        turn: acked.turn,
        phase: acked.phase,
        settlement: "observed",
        attempts: attempt,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

// A witnessed settlement outlives a rejected receipt write: re-persist it
// under the exact key the caller read before judging ambiguity. Durability
// is never assumed here — a failed heal is reported as its own state.
const healSettledWitness = async (runtime: ProviderRuntime, binding: OwnedTrajectoryBinding, key: string): Promise<SettledHeal> => {
  const witness = runtime.settledTurns.get(binding.childSessionID)
  if (witness === undefined || witness.foreignSessionID !== binding.foreignSessionID || witness.turn !== binding.turn) {
    return { kind: "none" }
  }
  if (settlementObserved(binding)) {
    runtime.settledTurns.delete(binding.childSessionID)
    return { kind: "none" }
  }
  // The settlement gate applies to the witness too: a `reconciled` ack is
  // echo-fabricated history, not observed settlement — never heal it.
  if (!settlementObserved(witness)) return { kind: "none" }
  const {
    inputDispositions: _staleDispositions,
    replayableCancelledInputs: _staleReplayable,
    ...bindingBase
  } = binding
  const healed: OwnedTrajectoryBinding = {
    ...bindingBase,
    phase: "acknowledged",
    foreignAck: witness.foreignAck,
    digest: witness.digest,
    sentText: witness.sentText,
    consumedInputs: witness.consumedInputs,
    ...(witness.inputDispositions === undefined ? {} : { inputDispositions: witness.inputDispositions }),
    ...(witness.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: witness.replayableCancelledInputs }),
    roleDelivery: witness.roleDelivery,
  }
  try {
    await persistBinding(runtime, key, healed)
  } catch (error: unknown) {
    journal(runtime, {
      event: "ack-persist-failed",
      session: binding.childSessionID,
      foreignSession: binding.foreignSessionID,
      turn: binding.turn,
      phase: healed.phase,
      settlement: "observed",
      attempts: 1,
      message: error instanceof Error ? error.message : String(error),
    })
    return { kind: "observed-unpersisted" }
  }
  runtime.settledTurns.delete(binding.childSessionID)
  return { kind: "healed", binding: healed }
}

export const isRefusedPreSendPendingSwitch = (
  read: ReturnType<typeof readSessionBindingDocument>,
): boolean =>
  read.kind === "ok" &&
  isOwnedTrajectoryBinding(read.binding) &&
  read.binding.creationAdmission === "refused" &&
  read.binding.phase !== "sent" &&
  read.binding.phase !== "accepted"

// NBR-09: the pending-switch keyspace read the inspection surfaces
// share — one validated KV read keyed by this child. A `sent`/`accepted`
// candidate, an undecodable/misnamed row, or a candidate that fails the
// recovery ownership guards (it would pause every admission forever) is
// `ambiguous` non-normal state; ANY decoded row still returns its key so
// diagnostics always name the in-flight switch. `bound` is the canonical
// row for this profile+child (undefined when absent or alien) — the same
// provenance the admission guards evaluate. Storage faults read as
// absent — inspection never invents a pause it cannot see.
export const pendingSwitchSignal = async (
  runtime: ProviderRuntime,
  childSessionID: string,
  bound: OwnedTrajectoryBinding | undefined,
): Promise<{ readonly key: string; readonly ambiguous: boolean } | undefined> => {
  const key = `${PENDING_SWITCH_PREFIX}${childSessionID}`
  const read = readSessionBindingDocument(await runtime.options.storage.get(key).catch(() => undefined))
  if (read.kind === "absent") return undefined
  if (read.kind === "corrupt") return { key, ambiguous: true }
  if (read.binding.childSessionID !== childSessionID) return { key, ambiguous: true }
  if (isRefusedPreSendPendingSwitch(read)) return { key, ambiguous: false }
  const candidate = read.binding
  // A row another profile minted is never this driver's ambiguity — the
  // admission defers it to its minting profile, so the surfaces defer
  // too: the key still names the row for diagnostics but the bound
  // inspection, checkpoint and state read must not wedge on it.
  if (candidate.harness !== runtime.options.profile.id) return { key, ambiguous: false }
  const verifiable = pendingSwitchVerifiable(candidate, bound, runtime.options.profile.id)
  return { key, ambiguous: candidate.phase === "sent" || candidate.phase === "accepted" || !verifiable }
}

// A verified replay echo settles the turn even when the settle write was lost
// (REQ-NDEL-10, ADR-008). The frames AFTER the last user echo decide the
// evidence: answer material or an empty tail both converge; only an
// unreadable trajectory or a non-matching echo stays a named pause.
export const reconcileAmbiguous = async (
  runtime: ProviderRuntime,
  binding: OwnedTrajectoryBinding,
  key: string,
  retry?: RetryInvocation,
  options?: ReconcileAmbiguousOptions,
): Promise<ReconcileOutcome> => {
  const paused = (
    reason: string,
    extra?: Record<string, unknown>,
    proof: SettlementProof = "unproven",
    persisted: OwnedTrajectoryBinding = binding,
  ): ReconcileOutcome => {
    journal(runtime, {
      event: "reconcile",
      outcome: "paused",
      reason,
      phase: persisted.phase,
      proof,
      childSession: binding.childSessionID,
      foreignSession: binding.foreignSessionID,
      turn: binding.turn,
      ...(binding.foreignAck?.stopReason === "reconciled" ? { legacyAck: binding.foreignAck } : {}),
      ...extra,
    })
    return { kind: "paused", phase: persisted.phase, reason, proof }
  }
  // A settlement this driver observed is a receipt the store did not take,
  // not an unproven turn: heal it before any replay probe (DFT-F2).
  const healedWitness = await healSettledWitness(runtime, binding, key)
  if (healedWitness.kind === "healed") {
    // Defence in depth: a healed record that still fails the settlement
    // gate must never release an admission.
    if (!settlementObserved(healedWitness.binding)) {
      return paused("settlement-inadmissible", {}, "unproven", healedWitness.binding)
    }
    journal(runtime, { event: "reconcile", outcome: "healed", reason: "settled-witness", childSession: binding.childSessionID, foreignSession: binding.foreignSessionID, turn: binding.turn })
    return { kind: "healed", binding: healedWitness.binding }
  }
  if (healedWitness.kind === "observed-unpersisted") return paused("settlement-observed-unpersisted", {}, "observed-unpersisted")
  if (!isOwnedTrajectoryBinding(binding)) return paused("not-owned-trajectory")
  const expectedSentText = binding.sentText
  if (expectedSentText === undefined) return paused("no-sent-text")
  let preparedLaunch: PreparedEngineLaunch | undefined
  let pinnedLaunch: NativeCreationLaunch | undefined
  let authorizeServing = options?.authorizeServingSession
  if (options?.beforeForeignReconcile !== undefined) {
    const preGate = await options.beforeForeignReconcile()
    if (preGate.kind === "stopped") return preGate
    preparedLaunch = preGate.preparedLaunch
    pinnedLaunch = preGate.pinnedLaunch
    authorizeServing = preGate.authorizeServingSession ?? authorizeServing
  }
  pinnedLaunch ??= resolvePinnedArtifactLaunch(runtime, binding.harnessPolicy)
  const connecting = ensureSession(runtime, retry, pinnedLaunch, preparedLaunch, binding.accountId, binding.childSessionID)
  let session = retry === undefined ? await connecting : await interruptible(connecting, retry.signal)
  const refused = harnessPolicyArtifactRefusal(runtime.options.profile.id, binding.harnessPolicy, session.provenance)
  if (refused !== undefined) return paused(refused.reason, { message: refused.message })
  authorizeServing?.(session)
  // ND-52: same advertised-capability gate as attachForeignSession — a named
  // pause before any session/load or session/resume frame, the ambiguous record untouched.
  const supportsLoad = advertisesLoadSession(session.capabilities.initialized)
  const supportsResume = advertisesResumeSession(session.capabilities.initialized)
  if (session.capabilities.initialized !== undefined && !supportsLoad && !supportsResume) {
    return paused("load-unsupported", { harness: runtime.options.profile.id, capability: "loadSession" })
  }
  const replayed: SessionUpdate[] = []
  const hostSessionId = key.startsWith(PENDING_SWITCH_PREFIX) ? key : binding.childSessionID
  runtime.enginePool.detachForeign(binding.foreignSessionID, accountKeyOf(binding.accountId))
  const resumeWithRetry = async (
    targetHost: string,
    sid: string,
    cwd: string,
    resumeInput?: { readonly mcpServers?: readonly import("../../acp").McpServerEntry[]; readonly systemPrompt?: string; readonly preferResume?: boolean },
  ) => {
    const doResume = async () => {
      const slot = runtime.enginePool.slotForSession(session) ?? runtime.enginePool.peekSlot(binding.accountId)
      return unwrapBridge(
        await (slot?.sessionBridge ?? runtime.sessionBridge)!.resumeSession({
          hostSessionId: targetHost,
          cwd,
          request: {
            sessionId: sid,
            cwd,
            ...(resumeInput?.mcpServers === undefined ? {} : { mcpServers: resumeInput.mcpServers }),
            ...(resumeInput?.systemPrompt === undefined ? {} : { systemPrompt: resumeInput.systemPrompt }),
          },
          ...(resumeInput === undefined ? {} : { input: resumeInput }),
        }),
      )
    }
    return retry === undefined
      ? doResume()
      : retry.operation(
          "load",
          async () => {
            session = await interruptible(ensureSession(runtime, retry, pinnedLaunch, undefined, binding.accountId, binding.childSessionID), retry.signal)
            const innerRefused = harnessPolicyArtifactRefusal(runtime.options.profile.id, binding.harnessPolicy, session.provenance)
            if (innerRefused !== undefined) throw new ArtifactDriftRefusal(innerRefused.message, "artifact-identity-drift")
            authorizeServing?.(session)
            return doResume()
          },
          sid,
        )
  }
  const attached = await attachForeignSession({
    runtime,
    binding,
    sessionID: binding.childSessionID,
    session: {
      provenance: session.provenance,
      capabilities: session.capabilities,
      resumeSession: resumeWithRetry,
    },
    hostSessionId,
    allowNeverPromptedFallback: false,
    forceLoadForReplay: supportsLoad,
    driftJournalTag: "reconcile",
    onReplayUpdate: (update) => replayed.push(update),
    verifyReplayed: () => {
      const tail = lastReplayedUserText(replayed)
      if (tail === undefined) return { ok: false, reason: "no-user-echo" }
      // Trim-compare: the foreign store may normalize whitespace; the content
      // is what proves acceptance.
      if (tail.trim() !== expectedSentText.trim()) return { ok: false, reason: "tail-mismatch" }
      return { ok: true }
    },
  })
  if (attached.kind === "replay-rejected") {
    runtime.enginePool.detachForeign(binding.foreignSessionID, accountKeyOf(binding.accountId))
    await closeSessionMcpBridge(runtime, hostSessionId)
    return paused(attached.reason)
  }
  if (attached.kind === "rotate-fresh") {
    runtime.enginePool.detachForeign(binding.foreignSessionID, accountKeyOf(binding.accountId))
    await closeSessionMcpBridge(runtime, hostSessionId)
    return { kind: "fresh-fallback", reason: attached.reason }
  }
  if (attached.kind === "error") {
    const error = attached.error
    if (error instanceof ArtifactDriftRefusal) return paused("artifact-identity-drift", { message: error.message })
    if (error instanceof TrajectoryAdmissionRefusal) throw error
    if (terminalForeignFailure(error, runtime.options.profile.crossAccountLoadPatterns) || error instanceof LaunchResolutionError) {
      paused("load-failed", { message: error.message })
      throw error
    }
    return paused("load-failed", { message: error instanceof Error ? error.message : String(error) })
  }
  if (attached.verdict?.kind === "refused") {
    runtime.enginePool.detachForeign(binding.foreignSessionID, accountKeyOf(binding.accountId))
    await closeSessionMcpBridge(runtime, hostSessionId)
    return paused("settings-refused")
  }
  if (attached.verdict?.kind === "unconfirmed") {
    runtime.enginePool.detachForeign(binding.foreignSessionID, accountKeyOf(binding.accountId))
    await closeSessionMcpBridge(runtime, hostSessionId)
  }
  // Continuity: a verified echo plus an inspectable replayed tail settles the
  // turn locally even when the settle write was lost (hot reload, crash).
  // This is convergence, not a new foreign turn: nothing is resent, no
  // session is created, replaced or cancelled. An empty tail is a turn that
  // produced nothing, which must not hold the session hostage either.
  // Replayed frames after the LAST user echo are the only settlement
  // evidence consulted; a missing/unreadable trajectory and a non-matching
  // echo stay named pauses above (`no-sent-text`, `no-user-echo`,
  // `tail-mismatch`, `load-failed`).
  const evidence = replayedTailEvidence(replayed)
  const recovered: OwnedTrajectoryBinding = {
    ...binding,
    phase: "acknowledged",
    foreignAck: { turn: binding.turn, stopReason: "recovered" },
    recoveredAt: new Date().toISOString(),
  }
  await persistBinding(runtime, key, recovered)
  journal(runtime, {
    event: "reconcile",
    outcome: "recovered",
    reason: "recovered-settlement",
    evidence,
    childSession: binding.childSessionID,
    foreignSession: binding.foreignSessionID,
    turn: binding.turn,
  })
  return {
    kind: "healed",
    binding: recovered,
    recovery: { turn: binding.turn, evidence },
  }
}
