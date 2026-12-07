import { splitCompositeSelection } from "../../core/model-ref"
import { isModeMatching, isPlanAgentScope, isPrimaryExecuteAgent, modeCandidateList, planModeWriteAuthorized } from "../../core/mode-policy"
import { currentSettingsView, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { resolveHome } from "../../cross-os-platform"
import type { effectiveEditRule, NativeForeignCoverage, NativeRoleScope, NativeSessionParentage } from "../../core/permission-policy"
import { isDeliverableKind, type readConsumedStamp } from "../native-inputs"
import type { NativeSelectionStamp } from "../selection-provenance"
import type { CanonicalHarnessSession, NativeDelegationDriverOptions, NativeCreationPolicy, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { AdmissionBindingCursor, connectAdmissionEngine } from "./admission-engine"
import { persistBinding } from "./binding-storage"
import { verifyServingEngineCoverage } from "./engine-policy"
import type { RetryInvocation } from "./engine-retry"
import { recordSelection, journal } from "./journal"
import { assertBypass, type PermissionsFacetAssertion } from "./mode-settings"
import { normalizeSteerSelection } from "./session-ownership"
import { type ProviderRuntime, resolveCatalogDefaultEffort } from "./state"
import { turnStream } from "./turn-stream"
import type { LanguageModelV3StreamResult } from "@ai-sdk/provider"

const computeFrontierInputIds = (
  sent: OwnedTrajectoryBinding,
  prior: OwnedTrajectoryBinding,
  stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }> | undefined,
  freshTrajectory: boolean,
): ReadonlySet<string> => {
  const priorIds = new Set(prior.consumedInputs ?? [])
  const consumed = sent.consumedInputs ?? []
  if (!freshTrajectory || stampRead === undefined) {
    return new Set(consumed.filter((id) => !priorIds.has(id)))
  }
  const excluded = new Set<string>()
  for (const row of stampRead.stamp.rows) {
    if (!isDeliverableKind(row.kind)) excluded.add(row.id)
  }
  if (Array.isArray(stampRead.stamp.history)) {
    const history = stampRead.stamp.history
    let lastBoundary = -1
    for (let i = 0; i < history.length; i += 1) {
      const kind = history[i]?.kind
      if (kind === "assistant" || kind === "compaction") lastBoundary = i
    }
    for (let i = 0; i < history.length; i += 1) {
      const row = history[i]
      if (row === undefined) continue
      if (i <= lastBoundary || row.kind === "assistant" || row.kind === "compaction" || row.kind === "foreign-subagent") {
        excluded.add(row.id)
      }
    }
  }
  return new Set(consumed.filter((id) => !priorIds.has(id) && !excluded.has(id)))
}

export const deliverAdmissionTurn = async (runtime: ProviderRuntime, input: {
  readonly foreignSessionID: string
  readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>
  readonly cursor: AdmissionBindingCursor
  readonly sent: OwnedTrajectoryBinding
  readonly signal: AbortSignal
  readonly scope: NativeRoleScope
  readonly scopedCoverage: (coverage: NativeForeignCoverage | undefined) => NativeForeignCoverage | undefined
  readonly assertedMode: string
  readonly modeCandidates?: readonly string[]
  readonly derivedRegime?: "delegated" | "asking" | "plan"
  readonly askingPermissionsFacet?: PermissionsFacetAssertion
  readonly explicitModel: string | undefined
  readonly requestedModel: string | undefined
  readonly childSessionID: string
  readonly effectiveModel: string | undefined
  readonly served: ReturnType<NonNullable<NativeDelegationDriverOptions["servedCalls"]>> | undefined
  readonly targetKey: string
  readonly selectionStamp: NativeSelectionStamp | undefined
  readonly modeDerivation: ReturnType<typeof effectiveEditRule> & { policy: "fresh" | "frozen" }
  readonly freshTrajectory: boolean
  readonly prefetchedCreationPolicy: { readonly policy?: NativeCreationPolicy; readonly error?: unknown } | undefined
  readonly roleAgent: string
  readonly sourceMessageID: string
  readonly prior: OwnedTrajectoryBinding
  readonly text: string
  readonly retry: RetryInvocation
  readonly claim: string
  readonly isSwitch: boolean
  readonly bound: SessionBinding | undefined
  readonly key: string
  readonly driverNotes: string[]
  readonly serving: Awaited<ReturnType<typeof connectAdmissionEngine>>
  readonly ownershipTurnId?: string
  readonly stampRead?: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
}): Promise<LanguageModelV3StreamResult> => {
  const {
    foreignSessionID, parentage, cursor, sent, signal, scope, scopedCoverage, assertedMode, explicitModel, requestedModel,
    childSessionID, served, targetKey, selectionStamp, modeDerivation, freshTrajectory,
    prefetchedCreationPolicy, roleAgent, sourceMessageID, prior, text, retry, claim, isSwitch, bound, key, driverNotes,
  } = input
  const { session } = input.serving
  const hostSessionId = isSwitch ? targetKey : childSessionID
  let { effectiveModel } = input
  // The enforcement surface a covered channel invokes is armed
  // before the mode assertion and the prompt — exactly the frozen
  // ruleset this admission proved.
  runtime.enforcedScopes.set(foreignSessionID, sent.scopePolicy?.rules ?? [])
  const ownedBound = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const restoreFromPlan =
    !freshTrajectory &&
    isPlanAgentScope(ownedBound?.scopePolicy) &&
    sent.scopePolicy?.posture === "resolved" &&
    isPrimaryExecuteAgent(sent.scopePolicy.agent)
  const planCandidates = modeCandidateList(runtime.options.profile.planMode, runtime.options.profile.planModes)
  const restoreBaseline =
    ownedBound?.baselineModeId !== undefined && !isModeMatching(ownedBound.baselineModeId, planCandidates)
      ? ownedBound.baselineModeId
      : undefined
  const restoringBaseline =
    restoreFromPlan &&
    (input.serving.harnessOwnedPolicy || (input.derivedRegime !== "asking" && modeDerivation.edit === "allow"))
  const targetAssertedMode =
    restoringBaseline
      ? (restoreBaseline ?? runtime.options.profile.delegatedMode)
      : assertedMode
  const targetModeCandidates = restoringBaseline
    ? (restoreBaseline !== undefined
        ? [restoreBaseline]
        : modeCandidateList(runtime.options.profile.delegatedMode, runtime.options.profile.delegatedModes))
    : input.modeCandidates
  const allowPlanWrite = planModeWriteAuthorized(
    sent.scopePolicy,
    resolveHome(runtime.crossOsEnv),
    runtime.crossOsEnv.platform,
  )
  if (!allowPlanWrite) {
    runtime.options.workspaceGuard?.setPlanWriteAllowed?.(foreignSessionID, false)
  }
  signal.throwIfAborted()
  effectiveModel =
    effectiveModel ??
    runtime.sessionCatalogs.get(foreignSessionID)?.model?.currentValue ??
    currentSettingsView(sent).creationApplied?.model
  // Final policy revalidation (ADR-009): an init config write may change
  // mode, and an earlier assert cannot authorize a known non-bypass
  // prompt.
  const policy = await assertBypass(runtime, session, hostSessionId, foreignSessionID, targetAssertedMode, input.serving.harnessOwnedPolicy, {
    forceModeRestore: restoreFromPlan,
    ...(targetModeCandidates === undefined ? {} : { modeCandidates: targetModeCandidates }),
    ...(input.askingPermissionsFacet === undefined ? {} : { permissionsFacet: input.askingPermissionsFacet }),
  })
  signal.throwIfAborted()
  runtime.options.workspaceGuard?.setPlanWriteAllowed?.(foreignSessionID, allowPlanWrite)
  // The delivered-turn marker lands before the wire send, so a crash
  // mid-delivery reads back as sent-not-acknowledged, never as a turn
  // that is safe to resend (ADR-008). The rows this turn serves leave
  // the queue at the same durable boundary — the folded prompt is now
  // committed and can never re-queue to a sibling's dispatch.
  await persistBinding(runtime, targetKey, sent)
  served?.consume()
  recordSelection(runtime, selectionStamp, currentSettingsView(sent).creationApplied?.receipts)
  const catalog = runtime.sessionCatalogs.get(sent.foreignSessionID)
  journal(runtime, {
    event: "session-policy",
    childSession: childSessionID,
    foreignSession: sent.foreignSessionID,
    turn: sent.turn,
    model: catalog?.model?.currentValue ?? null,
    // The per-request model marker, never merged into observed `model`.
    requested_model: requestedModel ?? null,
    thought_level: catalog?.thinking?.currentValue ?? null,
    // Immutable init provenance — separate from the current foreign
    // settings above and from any served-model identity.
    creation_catalog: sent.creationCatalog ?? null,
    creation_applied: sent.creationApplied ?? null,
    // Observed mode is the last foreign-reported value, verbatim, with
    // its wire source; effective policy and its provenance are separate.
    mode: catalog?.mode?.currentModeId ?? null,
    mode_source: runtime.modeProvenance.get(sent.foreignSessionID)?.source ?? null,
    effective_mode: policy.kind === "harness-owned" ? null : targetAssertedMode,
    mode_derivation: modeDerivation,
    policy_provenance: policy,
    // MH-27: the admitted scope posture echo — agent identity (the
    // `resolved` posture only; unestablished carries no agent),
    // denied classes, the coverage channels relied on, and whether
    // the session-intent read was complete. Absent policy = legacy.
    scope_agent:
      sent.scopePolicy !== undefined && sent.scopePolicy.posture === "resolved" ? sent.scopePolicy.agent : null,
    scope_posture: sent.scopePolicy?.posture ?? null,
    scope_denied: sent.scopePolicy?.denied ?? null,
    scope_coverage: sent.scopePolicy?.coverage ?? null,
  })
  // A fresh trajectory's creation-policy model may carry the explicit
  // `#variant` its admission just settled — the no-intent effort
  // observation must never contradict that request.
  const effectiveCreationPolicy =
    prefetchedCreationPolicy ??
    (freshTrajectory && typeof runtime.options.creationPolicy !== "function" && runtime.options.creationPolicy !== undefined
      ? { policy: runtime.options.creationPolicy }
      : undefined)
  const effortIntent =
    explicitModel ?? (freshTrajectory ? effectiveCreationPolicy?.policy?.model : undefined)
  const turnId = input.ownershipTurnId ?? `turn_${sent.turn}_${Date.now()}`
  const transportRef =
    sent.currentTransportRef ??
    requestedModel ??
    sent.creationTransportRef ??
    effectiveModel ??
    ""
  const modeAgent = sent.currentModeAgent ?? roleAgent
  const selectionSource =
    selectionStamp?.resolved ??
    requestedModel ??
    sent.currentTransportRef ??
    sent.creationTransportRef ??
    effectiveModel
  const selection = normalizeSteerSelection(selectionSource, runtime.options.profile.provider)
  const requestedParsed =
    requestedModel === undefined
      ? undefined
      : normalizeSteerSelection(requestedModel, runtime.options.profile.provider)
  const isSentinelSelection = selection?.modelID === runtime.options.profile.sentinelModel
  const defaultEffort = isSentinelSelection
    ? undefined
    : resolveCatalogDefaultEffort(
        runtime,
        foreignSessionID,
        effectiveModel,
        sent,
        requestedParsed?.variant ?? selection?.variant,
      )
  runtime.ownershipRegistry.beginTurn({
    sessionID: childSessionID,
    harness: runtime.options.profile.id,
    turnId,
    transportRef,
    modeAgent,
    startedAt: Date.now(),
    ...(selection === undefined ? {} : { selection }),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
  })
  runtime.activeOwnershipTurns.set(foreignSessionID, { childSessionID, turnId, signal })
  runtime.turnFrontierIds.set(
    `${foreignSessionID}:${sent.turn}`,
    computeFrontierInputIds(sent, prior, input.stampRead, freshTrajectory),
  )
  return {
    stream: turnStream(runtime, {
      session,
      hostSessionId,
      authorizeReconcileSession: (servingSession: CanonicalHarnessSession) => {
        verifyServingEngineCoverage(runtime, servingSession, childSessionID, scope, sent.scopePolicy, assertedMode, scopedCoverage, parentage.kind)
      },
      key: targetKey,
      parentage: parentage.kind,
      cursor,
      childSessionID,
      roleAgent,
      sourceMessageID,
      sent,
      prior,
      text,
      effectiveModel,
      retry,
      claim,
      ownershipTurnId: turnId,
      ...(isSwitch && bound !== undefined
        ? { promotion: { canonicalKey: key, replaces: bound.foreignSessionID } }
        : {}),
      ...(driverNotes.length === 0 ? {} : { driverNotes }),
      ...(effortIntent !== undefined && splitCompositeSelection(effortIntent).variant !== undefined
        ? { effortRequested: true }
        : {}),
      ...(selectionStamp === undefined ? {} : { selectionID: selectionStamp.id }),
    }),
  }
}
