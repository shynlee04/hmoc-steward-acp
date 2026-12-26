import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import type { McpServerEntry } from "../../acp"
import { evaluateGovernedArtifactUpgrade } from "../../core/artifact-upgrade"
import { isModeMatching, isPlanAgentScope, isPrimaryExecuteAgent, modeCandidateList, type AdmittedPermissionModeSelection } from "../../core/mode-policy"
import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import { assertNever, explicitClassRestrictionFlags, type NativeScopePolicy, type NativeSessionParentage } from "../../core/permission-policy"
import { resolveProfileMode, type HarnessProfile } from "../../harness-profile"
import { advertisesForkSession } from "../../harnesses/v1-session"
import { LaunchResolutionError } from "../../launch-resolution"
import { pairStampWire } from "../inputs/pairing"
import { planDelivery, type readConsumedStamp } from "../native-inputs"
import type { CanonicalHarnessSession, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import { isForeignSessionTainted } from "./admission-abort"
import type { connectAdmissionEngine, ForkModeProvenance } from "./admission-engine"
import { readSessionBinding } from "./binding-storage"
import { observedServingVersion, safeRealPathOf, TrajectoryAdmissionRefusal } from "./engine-policy"
import { journal } from "./journal"
import { nonExecuteBaselineCandidates } from "./mode-settings"
import { promptProjection } from "./request-markers"
import { accountKeyOf } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

class ForkCollisionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ForkCollisionError"
  }
}

type ForkArtifactCompatibility =
  | { readonly compatible: false }
  | {
      readonly compatible: true
      readonly upgradedFrom?: NonNullable<OwnedTrajectoryBinding["harnessPolicy"]>["upgradedFrom"]
    }

const isForkArtifactCompatible = (
  runtime: ProviderRuntime,
  sourceBinding: OwnedTrajectoryBinding,
  serving: Awaited<ReturnType<typeof connectAdmissionEngine>>,
  qualifiesPlanUpgrade?: (servingEngine: Pick<CanonicalHarnessSession, "provenance">) => boolean,
): ForkArtifactCompatibility => {
  const pinned = sourceBinding.harnessPolicy
  if (pinned === undefined) return { compatible: true }
  const servingIdentity = serving.session.provenance?.identity
  if (servingIdentity === undefined) return { compatible: false }
  if ((pinned.package ?? null) !== (serving.session.provenance?.package ?? null)) return { compatible: false }
  const resolvedPathRealpath = safeRealPathOf(pinned.acpBinary.path)
  const servingVersion = observedServingVersion(serving.session)
  const verdict = evaluateGovernedArtifactUpgrade({
    pinned: { ...pinned.acpBinary, ...(pinned.version === undefined ? {} : { version: pinned.version }) },
    ...(resolvedPathRealpath === undefined ? {} : { resolvedPathRealpath }),
    serving: { ...servingIdentity, ...(servingVersion === undefined ? {} : { version: servingVersion }) },
    platform: runtime.crossOsEnv.platform,
  })
  switch (verdict.kind) {
    case "unchanged":
      return { compatible: true }
    case "same-path-upgrade":
    case "managed-cellar-upgrade": {
      const planEligible = qualifiesPlanUpgrade?.(serving.session) ?? false
      if (!serving.harnessOwnedPolicy && !planEligible) return { compatible: false }
      return {
        compatible: true,
        upgradedFrom: {
          sha256: pinned.acpBinary.sha256,
          ...(verdict.previousVersion === undefined ? {} : { version: verdict.previousVersion }),
          upgradedAt: new Date().toISOString(),
        },
      }
    }
    case "path-swap":
    case "dependency-changed":
    case "version-downgrade":
    case "unverified-version-change":
    case "pending-version-verification":
    case "major-upgrade-requires-requalify":
    case "same-version-hash-mismatch":
      return { compatible: false }
    default:
      return assertNever(verdict)
  }
}

const isForkScopeCompatible = (
  sourcePolicy: OwnedTrajectoryBinding["scopePolicy"],
  targetPolicy: NativeScopePolicy | undefined,
  permissionSelection: AdmittedPermissionModeSelection | undefined,
  harnessOwnedPolicy: boolean,
): boolean => {
  const sourceIsPlan = isPlanAgentScope(sourcePolicy)
  const targetIsPlan = isPlanAgentScope(targetPolicy) || permissionSelection?.kind === "plan"
  if (sourceIsPlan && !targetIsPlan) return false
  if ((harnessOwnedPolicy || permissionSelection?.kind === "delegated") && sourcePolicy?.posture === "resolved") {
    if (sourcePolicy.denied.length > 0 || explicitClassRestrictionFlags(sourcePolicy.rules).size > 0) {
      return false
    }
  }
  return true
}

const isForkSourceRewound = (
  runtime: ProviderRuntime,
  sourceBinding: OwnedTrajectoryBinding,
  stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }> | undefined,
): boolean => {
  if (stampRead === undefined) return true
  const history = stampRead.stamp.history
  if (history === undefined || history === "invalid") return true
  let lastBarrier = -1
  for (let i = 0; i < history.length; i += 1) {
    if (history[i]?.kind === "compaction") lastBarrier = i
  }
  const latestBarrierId = lastBarrier === -1 ? undefined : history[lastBarrier]?.id
  const sourceSyncedBarrierId =
    latestBarrierId !== undefined &&
    runtime.syncedInPlaceBarriers.getFor(sourceBinding.accountId, sourceBinding.foreignSessionID)?.has(latestBarrierId)
      ? latestBarrierId
      : sourceBinding.lastSyncedBarrierID
  if (latestBarrierId !== undefined && sourceSyncedBarrierId !== latestBarrierId) return true
  if (latestBarrierId === undefined && sourceBinding.lastSyncedBarrierID !== undefined) return true
  if (latestBarrierId === undefined && stampRead.stamp.folded !== undefined) return true

  const delivered = sourceBinding.consumedInputs ?? []
  if (delivered.length === 0) return sourceBinding.turn > 0
  const present = new Set(history.slice(lastBarrier + 1).map((row) => row.id))
  const isCancelled = (id: string): boolean => sourceBinding.inputDispositions?.[id] === "cancelled"
  if (lastBarrier === -1) {
    return delivered.some((id) => !present.has(id) && !isCancelled(id)) ||
      (sourceBinding.catchUpRows ?? []).some((id) => !present.has(id) && !isCancelled(id))
  }
  const barrierPos = latestBarrierId === undefined ? -1 : delivered.indexOf(latestBarrierId)
  if (barrierPos !== -1) {
    for (let i = barrierPos + 1; i < delivered.length; i += 1) {
      const id = delivered[i]!
      if (!present.has(id) && !isCancelled(id)) return true
    }
    return false
  }
  const anchor = delivered.findIndex((id) => present.has(id) && !isCancelled(id))
  if (anchor === -1) {
    return sourceBinding.foreignAck?.stopReason !== "compacted"
  }
  for (let i = anchor; i < delivered.length; i += 1) {
    const id = delivered[i]!
    if (!present.has(id) && !isCancelled(id)) return true
  }
  return false
}

export interface ForkOrNewResult {
  readonly created: Awaited<ReturnType<Awaited<ReturnType<typeof connectAdmissionEngine>>["session"]["newSession"]>>
  readonly forkedFrom?: OwnedTrajectoryBinding
  readonly forkParentPlanScope?: NativeScopePolicy
  readonly upgradedFrom?: NonNullable<OwnedTrajectoryBinding["harnessPolicy"]>["upgradedFrom"]
  readonly deliveryText: string
  readonly deliveryConsumedInputs?: readonly string[]
  readonly deliveryReplayedInputs?: readonly string[]
  readonly deliveryCatchUpRows?: readonly string[]
  readonly deliveryOperatorDelivery?: { readonly digest: string }
}

type ForkDeltaPlan =
  | {
      readonly kind: "deliver"
      readonly text: string
      readonly consumedInputs: readonly string[]
      readonly replayedInputs?: readonly string[]
      readonly catchUpRows?: readonly string[]
      readonly operatorDelivery?: { readonly digest: string }
    }
  | { readonly kind: "ineligible"; readonly reason: string }
  | { readonly kind: "invalid"; readonly reason: string }

const planForkDelta = (
  runtime: ProviderRuntime,
  sourceBinding: OwnedTrajectoryBinding,
  call: LanguageModelV3CallOptions | undefined,
  stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }> | undefined,
  operatorSection: OwnedTrajectoryBinding["operator"],
): ForkDeltaPlan => {
  if (call === undefined || stampRead === undefined) {
    return { kind: "ineligible", reason: "missing-fork-call-or-stamp" }
  }
  const promptRows = promptProjection(call.prompt, { preserveCodeMode: stampRead.stamp.preserveCodeMode })
  const delta = planDelivery({
    stamp: stampRead.stamp,
    prompt: promptRows,
    delivered: sourceBinding.consumedInputs ?? [],
    ...(sourceBinding.inputDispositions === undefined ? {} : { dispositions: sourceBinding.inputDispositions }),
    ...(sourceBinding.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: sourceBinding.replayableCancelledInputs }),
    ...(sourceBinding.catchUpRows === undefined ? {} : { catchUp: sourceBinding.catchUpRows }),
    ...(sourceBinding.roleDelivery === undefined ? {} : { roleDelivery: sourceBinding.roleDelivery }),
    ...(operatorSection === undefined ? {} : { operator: operatorSection }),
    ...(sourceBinding.operatorDelivery === undefined ? {} : { operatorDelivery: sourceBinding.operatorDelivery }),
    escapeSlashCommands: runtime.options.profile.dialect.escapeSlashCommands === true,
  })
  if (delta.kind === "deliver") {
    return {
      kind: "deliver",
      text: delta.text,
      consumedInputs: delta.consumedInputs,
      ...(delta.replayedInputs === undefined ? {} : { replayedInputs: delta.replayedInputs }),
      ...(delta.catchUpRows === undefined ? {} : { catchUpRows: delta.catchUpRows }),
      ...(delta.operatorDelivery === undefined ? {} : { operatorDelivery: delta.operatorDelivery }),
    }
  }
  if (delta.kind === "idle") {
    return { kind: "ineligible", reason: `fork-delta-${delta.reason}` }
  }
  const pairing = pairStampWire(stampRead.stamp, promptRows)
  if (
    stampRead.stamp.history === "invalid" ||
    stampRead.stamp.folded === "invalid" ||
    !("paired" in pairing)
  ) {
    return { kind: "invalid", reason: delta.reason }
  }
  return { kind: "ineligible", reason: delta.reason }
}

// Opens a forked session via ACP `session/fork` when advertised and eligible
// (same harness, same account, compatible artifact & scope, synced non-rewound
// barrier, and deliverable incremental delta), refusing colliding `sessionId`
// or invalid history fail-closed before foreign effects. Falls back cleanly to
// `session/new` ONLY with a valid independent seed.
export const openForkOrNewSession = async (
  runtime: ProviderRuntime,
  input: {
    readonly serving: Awaited<ReturnType<typeof connectAdmissionEngine>>
    readonly hostSessionId: string
    readonly childSessionID: string
    readonly isSwitch: boolean
    readonly signal: AbortSignal
    readonly forkParentSessionID: string | undefined
    readonly newSessionInput:
      | {
          readonly mcpServers?: readonly McpServerEntry[]
          readonly systemPrompt?: string
          readonly systemPromptMode?: "append" | "override"
        }
      | undefined
    readonly call: LanguageModelV3CallOptions | undefined
    readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }> | undefined
    readonly fallbackText: string
    readonly operatorSection: OwnedTrajectoryBinding["operator"]
    readonly admittedPolicy?: NativeScopePolicy
    readonly permissionSelection?: AdmittedPermissionModeSelection
    readonly qualifiesPlanUpgrade?: (servingEngine: Pick<CanonicalHarnessSession, "provenance">) => boolean
  },
): Promise<ForkOrNewResult> => {
  const {
    serving, hostSessionId, childSessionID, isSwitch, signal, forkParentSessionID,
    newSessionInput, call, stampRead, fallbackText, operatorSection, admittedPolicy,
    permissionSelection, qualifiesPlanUpgrade,
  } = input
  if (stampRead?.stamp.history === "invalid" || stampRead?.stamp.folded === "invalid") {
    throw new TrajectoryAdmissionRefusal(
      `native delegation: invalid or unverifiable transcript history for ${childSessionID} — refused before any foreign effects`,
    )
  }
  const { session } = serving
  const forkSource =
    forkParentSessionID !== undefined && forkParentSessionID !== childSessionID
      ? await readSessionBinding(runtime, forkParentSessionID).catch(() => undefined)
      : undefined
  const sourceBinding =
    forkSource?.read.kind === "ok" &&
    isOwnedTrajectoryBinding(forkSource.read.binding) &&
    forkSource.read.binding.childSessionID === forkParentSessionID
      ? forkSource.read.binding
      : undefined

  const baseForkEligible =
    !isSwitch &&
    forkParentSessionID !== undefined &&
    sourceBinding !== undefined &&
    sourceBinding.childSessionID === forkParentSessionID &&
    sourceBinding.harness === runtime.options.profile.id &&
    accountKeyOf(sourceBinding.accountId) === accountKeyOf(serving.slot.accountId) &&
    sourceBinding.creationRefusal === undefined &&
    sourceBinding.creationAdmission !== "pending" &&
    (sourceBinding.turn === 0 || sourceBinding.phase === "acknowledged") &&
    (sourceBinding.turn === 0 || sourceBinding.foreignAck !== null) &&
    runtime.refusedForeign.getFor(serving.slot.accountId, sourceBinding.foreignSessionID) === undefined &&
    runtime.unconfirmedForeign.getFor(serving.slot.accountId, sourceBinding.foreignSessionID) === undefined &&
    !isForeignSessionTainted(runtime, forkParentSessionID, sourceBinding.foreignSessionID) &&
    advertisesForkSession(session.capabilities?.initialized) &&
    isForkScopeCompatible(sourceBinding.scopePolicy, admittedPolicy, permissionSelection, serving.harnessOwnedPolicy) &&
    !isForkSourceRewound(runtime, sourceBinding, stampRead)
  const forkArtifact = baseForkEligible
    ? isForkArtifactCompatible(runtime, sourceBinding, serving, qualifiesPlanUpgrade)
    : undefined
  const forkDelta =
    forkArtifact?.compatible === true && sourceBinding !== undefined
      ? planForkDelta(runtime, sourceBinding, call, stampRead, operatorSection)
      : undefined
  if (forkDelta?.kind === "invalid") {
    throw new TrajectoryAdmissionRefusal(
      `native delegation: ${forkDelta.reason} — refused before any foreign effects`,
    )
  }
  if (forkDelta?.kind === "ineligible" && sourceBinding !== undefined) {
    journal(runtime, {
      event: "fork-fallback",
      session: childSessionID,
      forkParent: forkParentSessionID,
      sourceForeignSession: sourceBinding.foreignSessionID,
      reason: forkDelta.reason,
    })
  }

  if (forkArtifact?.compatible === true && forkDelta?.kind === "deliver" && sourceBinding !== undefined) {
    try {
      const forked = await session.newSession(hostSessionId, runtime.options.cwd, {
        ...(newSessionInput ?? {}),
        forkFromSessionId: sourceBinding.foreignSessionID,
      })
      if (isSwitch) signal.throwIfAborted()
      if (forked.sessionId === sourceBinding.foreignSessionID) {
        runtime.enginePool.unbindHost(hostSessionId, forked.sessionId, serving.slot.accountKey)
        journal(runtime, {
          event: "fork-collision-refused",
          session: childSessionID,
          forkParent: forkParentSessionID,
          foreignSession: forked.sessionId,
        })
        throw new ForkCollisionError(
          `native delegation: session/fork for forked session ${childSessionID} returned fork source ${forkParentSessionID}'s foreign session ${forked.sessionId} — refusing colliding session takeover`,
        )
      }
      journal(runtime, {
        event: "session-forked",
        session: childSessionID,
        forkParent: forkParentSessionID,
        sourceForeignSession: sourceBinding.foreignSessionID,
        foreignSession: forked.sessionId,
      })
      return {
        created: forked,
        forkedFrom: sourceBinding,
        ...(forkArtifact.upgradedFrom === undefined ? {} : { upgradedFrom: forkArtifact.upgradedFrom }),
        deliveryText: forkDelta.text,
        deliveryConsumedInputs: forkDelta.consumedInputs,
        ...(forkDelta.replayedInputs === undefined ? {} : { deliveryReplayedInputs: forkDelta.replayedInputs }),
        ...(forkDelta.catchUpRows === undefined ? {} : { deliveryCatchUpRows: forkDelta.catchUpRows }),
        ...(forkDelta.operatorDelivery === undefined ? {} : { deliveryOperatorDelivery: forkDelta.operatorDelivery }),
      }
    } catch (error) {
      if (
        error instanceof ForkCollisionError ||
        error instanceof TrajectoryAdmissionRefusal ||
        error instanceof LaunchResolutionError ||
        signal.aborted
      ) {
        throw error
      }
      runtime.enginePool.unbindHost(hostSessionId)
      journal(runtime, {
        event: "fork-fallback",
        session: childSessionID,
        forkParent: forkParentSessionID,
        sourceForeignSession: sourceBinding.foreignSessionID,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (fallbackText.trim() === "") {
    throw new TrajectoryAdmissionRefusal(
      `native delegation: fresh fallback seed for ${childSessionID} is empty — refused before any foreign effects`,
    )
  }
  const created = await session.newSession(hostSessionId, runtime.options.cwd, newSessionInput)
  if (isSwitch) signal.throwIfAborted()
  if (
    forkParentSessionID !== undefined &&
    forkParentSessionID !== childSessionID &&
    forkSource?.read.kind === "ok" &&
    forkSource.read.binding.foreignSessionID === created.sessionId
  ) {
    runtime.enginePool.unbindHost(hostSessionId, created.sessionId, serving.slot.accountKey)
    throw new ForkCollisionError(
      `native delegation: session/new for forked session ${childSessionID} returned fork source ${forkParentSessionID}'s foreign session ${created.sessionId} — refusing colliding session takeover`,
    )
  }
  const forkParentPlanScope =
    !isSwitch && sourceBinding !== undefined && isPlanAgentScope(sourceBinding.scopePolicy)
      ? sourceBinding.scopePolicy
      : undefined
  return {
    created,
    deliveryText: fallbackText,
    ...(forkParentPlanScope === undefined ? {} : { forkParentPlanScope }),
  }
}

export const resolveMintedForkModeState = (input: {
  readonly profile: HarnessProfile
  readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>
  readonly isSwitch: boolean
  readonly admittedPolicy: NativeScopePolicy
  readonly ownedBound: OwnedTrajectoryBinding | undefined
  readonly priorCursor: SessionBinding | undefined
  readonly opened: Pick<ForkOrNewResult, "forkedFrom" | "forkParentPlanScope">
  readonly createdModeId: string | undefined
  readonly createdAvailableModes: readonly string[]
}): {
  readonly planScope: boolean
  readonly baselineModeId: string | undefined
  readonly boundBaselineModeId: string | undefined
  readonly boundScopePolicy: NativeScopePolicy
  readonly hasPendingForkOverride: boolean
  readonly forkModeProvenance: ForkModeProvenance | undefined
} => {
  const { profile, parentage, isSwitch, admittedPolicy, ownedBound, priorCursor, opened, createdAvailableModes } = input
  const planCandidates = modeCandidateList(profile.planMode, profile.planModes)
  const nonExecuteCandidates = nonExecuteBaselineCandidates(profile)
  const planScope = isPlanAgentScope(admittedPolicy)
  const createdModeId = input.createdModeId?.trim() || undefined
  const priorCursorBound = priorCursor !== undefined && isOwnedTrajectoryBinding(priorCursor) ? priorCursor : undefined
  const priorScopePolicy =
    opened.forkedFrom?.scopePolicy ??
    opened.forkParentPlanScope ??
    (ownedBound === undefined && priorCursorBound !== undefined && isPlanAgentScope(priorCursorBound.scopePolicy)
      ? priorCursorBound.scopePolicy
      : undefined)
  const priorBaselineModeId = opened.forkedFrom?.baselineModeId
  const rawBaseline = planCandidates.length > 0 && parentage.kind === "root" ? createdModeId : undefined
  const delegatedFallback = resolveProfileMode(createdAvailableModes, profile.delegatedMode, profile.delegatedModes)
  const baselineModeId =
    rawBaseline !== undefined && isModeMatching(rawBaseline, nonExecuteCandidates)
      ? (planScope ? delegatedFallback : undefined)
      : rawBaseline
  const pendingForkRestore =
    !isSwitch &&
    parentage.kind === "root" &&
    !planScope &&
    admittedPolicy.posture === "resolved" &&
    isPrimaryExecuteAgent(admittedPolicy.agent) &&
    createdModeId !== undefined &&
    isModeMatching(createdModeId, planCandidates)
  const pendingForkPlanScope = pendingForkRestore && isPlanAgentScope(priorScopePolicy) ? priorScopePolicy : undefined
  const pendingForkBaseline =
    pendingForkRestore &&
    pendingForkPlanScope === undefined &&
    baselineModeId === undefined &&
    priorBaselineModeId !== undefined &&
    !isModeMatching(priorBaselineModeId, nonExecuteCandidates)
      ? resolveProfileMode(createdAvailableModes, priorBaselineModeId)
      : undefined
  return {
    planScope,
    baselineModeId,
    boundBaselineModeId: baselineModeId ?? pendingForkBaseline,
    boundScopePolicy: pendingForkPlanScope ?? admittedPolicy,
    hasPendingForkOverride: pendingForkPlanScope !== undefined || pendingForkBaseline !== undefined,
    forkModeProvenance:
      priorScopePolicy !== undefined || priorBaselineModeId !== undefined
        ? {
            ...(priorScopePolicy === undefined ? {} : { priorScopePolicy }),
            ...(priorBaselineModeId === undefined ? {} : { priorBaselineModeId }),
          }
        : undefined,
  }
}
