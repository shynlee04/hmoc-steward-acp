import { type SessionUpdate } from "../../acp"
import { advertisesLoadSession } from "../../acp-session-core"
import { advertisesResumeSession } from "../../harnesses/v1-session"
import { bindingText, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { TurnAuthorityRevokedError } from "../../core/turn-authority"
import { harnessPolicyArtifactRefusal } from "../../core/permission-policy"
import type { PreparedEngineLaunch } from "../../engine-launch"
import { LaunchResolutionError } from "../../launch-resolution"
import type { CanonicalHarnessSession, NativeCreationLaunch, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { LanguageModelV3StreamResult } from "@ai-sdk/provider"
import type { TurnAuthorityHandle } from "./admission-authority"
import { attachForeignSession } from "./binding-attach"
import { PENDING_SWITCH_PREFIX, readSessionBindingDocument } from "./binding-format"
import {
  persistBinding,
  readBindingKey,
  StorageDurabilityUncertainError,
  type BindingGuardOptions,
  type SessionBindingMutation,
} from "./binding-storage"
import { resolvePinnedArtifactLaunch, TrajectoryAdmissionRefusal } from "./engine-policy"
import type { RetryInvocation } from "./engine-retry"
import { ensureSession, terminalForeignFailure, unwrapBridge } from "./engine-session"
import { journal } from "./journal"
import { interruptible } from "./language-stream"
import { closeSessionMcpBridge } from "./mcp-bridge-session"
import { accountKeyOf } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

type SettlementProof = "observed-unpersisted" | "unproven"

type SettledHeal =
  | { readonly kind: "none" }
  | { readonly kind: "healed"; readonly binding: OwnedTrajectoryBinding }
  | { readonly kind: "observed-unpersisted" }

type ReconcileOutcome =
  | { readonly kind: "healed"; readonly binding: OwnedTrajectoryBinding }
  | { readonly kind: "fresh-fallback"; readonly reason: string }
  | {
      readonly kind: "paused"
      readonly phase: OwnedTrajectoryBinding["phase"]
      readonly reason: string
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
  readonly authority?: TurnAuthorityHandle
}

// ADR-008 Decision 28: distrust both legacy "reconciled" and synthetic "recovered" stops.
export const settlementObserved = (binding: OwnedTrajectoryBinding): boolean =>
  binding.phase === "acknowledged" &&
  binding.foreignAck !== null &&
  binding.foreignAck.turn === binding.turn &&
  binding.foreignAck.stopReason !== "reconciled" &&
  binding.foreignAck.stopReason !== "recovered"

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

const settlementPauseMessage = (childSessionID: string, phase: OwnedTrajectoryBinding["phase"], turn: number): string => {
  const proved = phase === "accepted"
    ? 'phase: "accepted" (prompt echo verified on foreign trajectory, settlement unproven)'
    : phase === "acknowledged"
      ? 'phase: "acknowledged" (ack stop evidence inadmissible, settlement unproven)'
      : `phase: "${phase}" (pre-send marker recorded, delivery unverified, settlement unproven)`
  return `native delegation: child binding for ${childSessionID} is ambiguous and paused — turn ${turn} ${proved}`
}

export const reconcilePauseMessage = (
  childSessionID: string,
  reconciled: Extract<ReconcileOutcome, { readonly kind: "paused" }>,
  turn: number,
  harness: string,
): string => {
  if (reconciled.reason === "load-unsupported") {
    return `native delegation: child binding for ${childSessionID} is ambiguous and paused — harness "${harness}" did not advertise the ACP loadSession capability, so turn ${turn} cannot be reconciled via session/load; the binding is left intact`
  }
  if (reconciled.reason === "resume-only-unproven") {
    return `native delegation: child binding for ${childSessionID} is ambiguous and paused — harness "${harness}" supports resume without loadSession replay, so turn ${turn} cannot be proven from session/resume; the binding is left intact (phase: "${reconciled.phase}")`
  }
  if (reconciled.proof === "observed-unpersisted") {
    return `native delegation: child binding for ${childSessionID} is ambiguous and paused — turn ${turn} settlement observed, receipt unpersisted (phase: "${reconciled.phase}", durable write rejected after retry)`
  }
  return settlementPauseMessage(childSessionID, reconciled.phase, turn)
}

const collectReplayedUserRuns = (updates: readonly SessionUpdate[]): string[] => {
  const runs: string[] = []
  let current: string[] | undefined
  for (const update of updates) {
    if (update.sessionUpdate === "user_message_chunk") {
      const text = bindingText(update.content?.text)
      current ??= []
      if (text !== undefined) current.push(text)
    } else if (current !== undefined) {
      runs.push(current.join(""))
      current = undefined
    }
  }
  if (current !== undefined) runs.push(current.join(""))
  return runs
}

const verifyExactUniqueTailEcho = (
  updates: readonly SessionUpdate[],
  expectedSentText: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
  const runs = collectReplayedUserRuns(updates)
  if (runs.length === 0) return { ok: false, reason: "no-user-echo" }
  const tail = runs[runs.length - 1]!
  if (tail !== expectedSentText) {
    return tail.trim() === expectedSentText.trim()
      ? { ok: false, reason: "trim-only-echo" }
      : { ok: false, reason: "tail-mismatch" }
  }
  let exactMatches = 0
  for (const run of runs) {
    if (run === expectedSentText) exactMatches += 1
  }
  if (exactMatches > 1) return { ok: false, reason: "ambiguous-repeated-echo" }
  return { ok: true }
}

const sameAttemptBinding = (
  previous: ReturnType<typeof readSessionBindingDocument>,
  target: Pick<OwnedTrajectoryBinding, "harness" | "foreignSessionID" | "turn" | "accountId">,
): boolean =>
  previous.kind === "ok" &&
  isOwnedTrajectoryBinding(previous.binding) &&
  previous.binding.harness === target.harness &&
  previous.binding.foreignSessionID === target.foreignSessionID &&
  (previous.binding.accountId ?? "default") === (target.accountId ?? "default") &&
  previous.binding.turn === target.turn

export const persistSettlement = async (
  runtime: ProviderRuntime,
  key: string,
  acked: OwnedTrajectoryBinding,
  guard?: BindingGuardOptions,
  options?: { readonly requireSameAttempt?: boolean },
): Promise<void> => {
  if (guard?.checkAuthority !== undefined && !guard.checkAuthority()) return
  const proposed: OwnedTrajectoryBinding | SessionBindingMutation =
    options?.requireSameAttempt === true
      ? (previous) => (sameAttemptBinding(previous, acked) ? acked : undefined)
      : acked
  const trackWitness = options?.requireSameAttempt !== true
  if (trackWitness) runtime.settledTurns.set(acked.childSessionID, acked)
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await persistBinding(runtime, key, proposed, guard)
      if (runtime.settledTurns.get(acked.childSessionID) === acked) runtime.settledTurns.delete(acked.childSessionID)
      return
    } catch (error: unknown) {
      if (error instanceof TurnAuthorityRevokedError) {
        if (runtime.settledTurns.get(acked.childSessionID) === acked) runtime.settledTurns.delete(acked.childSessionID)
        return
      }
      if (attempt === 2) {
        journal(runtime, {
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
}

const healSettledWitness = async (
  runtime: ProviderRuntime,
  binding: OwnedTrajectoryBinding,
  key: string,
  authority?: TurnAuthorityHandle,
): Promise<SettledHeal> => {
  const witness = runtime.settledTurns.get(binding.childSessionID)
  if (
    witness === undefined ||
    witness.harness !== binding.harness ||
    witness.childSessionID !== binding.childSessionID ||
    witness.foreignSessionID !== binding.foreignSessionID ||
    (witness.accountId ?? "default") !== (binding.accountId ?? "default") ||
    witness.turn !== binding.turn
  ) {
    return { kind: "none" }
  }
  if (!settlementObserved(witness)) return { kind: "none" }
  authority?.require("before-witness-heal")
  const { inputDispositions: _d, replayableCancelledInputs: _r, recoveredAt: _a, ...bindingBase } = binding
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
    let applied = false
    await persistBinding(
      runtime,
      key,
      (previous) => {
        if (!sameAttemptBinding(previous, binding)) return undefined
        applied = true
        return healed
      },
      authority?.guard(),
    )
    if (!applied) return { kind: "none" }
  } catch (error: unknown) {
    if (error instanceof TurnAuthorityRevokedError || error instanceof StorageDurabilityUncertainError) throw error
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
  if (runtime.settledTurns.get(binding.childSessionID) === witness) runtime.settledTurns.delete(binding.childSessionID)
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

export const pendingSwitchSignal = async (
  runtime: ProviderRuntime,
  childSessionID: string,
  bound: OwnedTrajectoryBinding | undefined,
): Promise<{ readonly key: string; readonly ambiguous: boolean } | undefined> => {
  const key = `${PENDING_SWITCH_PREFIX}${childSessionID}`
  let raw: unknown
  try {
    raw = await readBindingKey(runtime, key)
  } catch (error) {
    if (error instanceof StorageDurabilityUncertainError) return { key, ambiguous: true }
    return undefined
  }
  const read = readSessionBindingDocument(raw)
  if (read.kind === "absent") return undefined
  if (read.kind === "corrupt") return { key, ambiguous: true }
  if (read.binding.childSessionID !== childSessionID) return { key, ambiguous: true }
  if (isRefusedPreSendPendingSwitch(read)) return { key, ambiguous: false }
  const candidate = read.binding
  if (candidate.harness !== runtime.options.profile.id) return { key, ambiguous: false }
  const verifiable = pendingSwitchVerifiable(candidate, bound, runtime.options.profile.id)
  const inadmissibleAck =
    candidate.phase === "acknowledged" &&
    isOwnedTrajectoryBinding(candidate) &&
    !settlementObserved(candidate)
  return { key, ambiguous: candidate.phase === "sent" || candidate.phase === "accepted" || inadmissibleAck || !verifiable }
}

// ADR-008 Decision 28 ordered 3-row transition table:
// Row 3: genuine correlated same-attempt witness heals once under TurnAuthority & storage lock.
// Row 1: unique exact tail echo transitions to phase: "accepted", foreignAck: null and pauses visibly.
// Row 2: missing, trim-only, ambiguous, mismatched, or resume-only preserves prior phase unchanged and pauses visibly.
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
      ...(binding.foreignAck?.stopReason === "reconciled" || binding.foreignAck?.stopReason === "recovered"
        ? { legacyAck: binding.foreignAck }
        : {}),
      ...extra,
    })
    return { kind: "paused", phase: persisted.phase, reason, proof }
  }

  if (settlementObserved(binding)) {
    const witness = runtime.settledTurns.get(binding.childSessionID)
    if (
      witness?.foreignSessionID === binding.foreignSessionID &&
      (witness.accountId ?? "default") === (binding.accountId ?? "default") &&
      witness.turn === binding.turn
    ) {
      runtime.settledTurns.delete(binding.childSessionID)
    }
    return { kind: "healed", binding }
  }
  const healedWitness = await healSettledWitness(runtime, binding, key, options?.authority)
  if (healedWitness.kind === "healed") {
    if (!settlementObserved(healedWitness.binding)) {
      return paused("settlement-inadmissible", {}, "unproven", healedWitness.binding)
    }
    journal(runtime, {
      event: "reconcile",
      outcome: "healed",
      reason: "settled-witness",
      childSession: binding.childSessionID,
      foreignSession: binding.foreignSessionID,
      turn: binding.turn,
    })
    return { kind: "healed", binding: healedWitness.binding }
  }
  if (healedWitness.kind === "observed-unpersisted") {
    return paused("settlement-observed-unpersisted", {}, "observed-unpersisted")
  }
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
  options?.authority?.require("before-reconcile-connect")
  pinnedLaunch ??= resolvePinnedArtifactLaunch(runtime, binding.harnessPolicy)
  const connecting = ensureSession(runtime, retry, pinnedLaunch, preparedLaunch, binding.accountId, binding.childSessionID)
  let session = retry === undefined ? await connecting : await interruptible(connecting, retry.signal)
  options?.authority?.require("after-reconcile-connect")
  const refused = harnessPolicyArtifactRefusal(runtime.options.profile.id, binding.harnessPolicy, session.provenance)
  if (refused !== undefined) return paused(refused.reason, { message: refused.message })
  authorizeServing?.(session)

  const supportsLoad = advertisesLoadSession(session.capabilities.initialized)
  const supportsResume = advertisesResumeSession(session.capabilities.initialized)
  if (session.capabilities.initialized !== undefined && !supportsLoad) {
    return supportsResume
      ? paused("resume-only-unproven", { harness: runtime.options.profile.id, capability: "loadSession" })
      : paused("load-unsupported", { harness: runtime.options.profile.id, capability: "loadSession" })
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
    session: { provenance: session.provenance, capabilities: session.capabilities, resumeSession: resumeWithRetry },
    hostSessionId,
    allowNeverPromptedFallback: false,
    forceLoadForReplay: true,
    probeOnly: true,
    driftJournalTag: "reconcile",
    onReplayUpdate: (update) => replayed.push(update),
    verifyReplayed: () => verifyExactUniqueTailEcho(replayed, expectedSentText),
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

  options?.authority?.require("before-accepted-persist")
  const { recoveredAt: _discardedRecoveredAt, ...cleanBinding } = binding
  const accepted: OwnedTrajectoryBinding = {
    ...cleanBinding,
    phase: "accepted",
    foreignAck: null,
  }
  if (binding.phase !== "accepted" || binding.foreignAck !== null || binding.recoveredAt !== undefined) {
    await persistBinding(
      runtime,
      key,
      (previous) => (sameAttemptBinding(previous, binding) ? accepted : undefined),
      options?.authority?.guard(),
    )
  }
  return paused("echo-verified-settlement-unproven", {}, "unproven", accepted)
}
