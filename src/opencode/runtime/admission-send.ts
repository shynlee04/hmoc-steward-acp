import { splitCompositeSelection } from "../../core/model-ref"
import { isModeMatching, planModeWriteAuthorized, type AdmittedPermissionModeSelection } from "../../core/mode-policy"
import { currentSettingsView, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { resolveHome } from "../../cross-os-platform"
import type { effectiveEditRule, NativeForeignCoverage, NativeRoleScope, NativeSessionParentage } from "../../core/permission-policy"
import { isDeliverableKind, type readConsumedStamp } from "../native-inputs"
import type { NativeSelectionStamp } from "../selection-provenance"
import type { CanonicalHarnessSession, NativeDelegationDriverOptions, NativeCreationPolicy, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { TurnAuthorityHandle } from "./admission-authority"
import type { AdmissionBindingCursor, connectAdmissionEngine } from "./admission-engine"
import { persistBinding } from "./binding-storage"
import { verifyServingEngineCoverage, type HarnessPolicyUpgradeReceipt } from "./engine-policy"
import type { RetryInvocation } from "./engine-retry"
import { recordSelection, journal } from "./journal"
import {
  finalizeSessionParkedHostToolsPreview,
  refreshSessionMcpBridgeExposure,
  resolveSessionParkedHostToolsPreview,
} from "./mcp-bridge-session"
import { assertBypass, nonExecuteBaselineCandidates, resolveBypassAssertionTarget } from "./mode-settings"
import { normalizeSteerSelection } from "./session-ownership"
import { type ProviderRuntime, resolveCatalogDefaultEffort } from "./state"
import { turnStream } from "./turn-stream"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamResult } from "@ai-sdk/provider"

export const extractStampedInputIds = (
  stampRead: ReturnType<typeof readConsumedStamp> | undefined,
): ReadonlySet<string> => {
  const ids = new Set<string>()
  if (stampRead?.kind !== "ok") return ids
  for (const row of stampRead.stamp.rows) ids.add(row.id)
  if (Array.isArray(stampRead.stamp.folded)) {
    for (const entry of stampRead.stamp.folded) ids.add(entry.id)
  }
  if (Array.isArray(stampRead.stamp.history)) {
    for (const row of stampRead.stamp.history) ids.add(row.id)
  }
  return ids
}

const computeFrontierInputIds = (
  sent: OwnedTrajectoryBinding,
  prior: OwnedTrajectoryBinding,
  stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }> | undefined,
  freshTrajectory: boolean,
  replayedInputs?: readonly string[],
): ReadonlySet<string> => {
  const priorIds = new Set(prior.consumedInputs ?? [])
  const replayed = replayedInputs ?? []
  const consumed = sent.consumedInputs ?? []
  if (!freshTrajectory || stampRead === undefined) {
    return new Set([...consumed.filter((id) => !priorIds.has(id)), ...replayed])
  }
  const excluded = new Set<string>()
  const active = new Set<string>()
  for (const row of stampRead.stamp.rows) {
    if (!isDeliverableKind(row.kind)) excluded.add(row.id)
    else active.add(row.id)
  }
  if (Array.isArray(stampRead.stamp.folded)) {
    for (const entry of stampRead.stamp.folded) active.add(entry.id)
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
      if (i <= lastBoundary || !isDeliverableKind(row.kind)) {
        excluded.add(row.id)
      } else {
        active.add(row.id)
      }
    }
  }
  return new Set([
    ...consumed.filter((id) => !priorIds.has(id) && !excluded.has(id) && active.has(id)),
    ...replayed,
  ])
}

export const deliverAdmissionTurn = async (runtime: ProviderRuntime, input: {
  readonly foreignSessionID: string
  readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>
  readonly cursor: AdmissionBindingCursor
  readonly sent: OwnedTrajectoryBinding
  readonly signal: AbortSignal
  readonly scope: NativeRoleScope
  readonly scopedCoverage: (coverage: NativeForeignCoverage | undefined) => NativeForeignCoverage | undefined
  readonly permissionSelection: AdmittedPermissionModeSelection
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
  readonly authority?: TurnAuthorityHandle
  readonly ownershipTurnId?: string
  readonly stampRead?: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly plan?: { readonly replayedInputs?: readonly string[] }
  readonly harnessPolicyUpgrade?: HarnessPolicyUpgradeReceipt
  readonly flightAbort?: AbortController
  readonly stepSignal?: AbortSignal
  readonly toolChoiceNone?: boolean
  readonly call?: LanguageModelV3CallOptions
}): Promise<LanguageModelV3StreamResult> => {
  const {
    foreignSessionID, parentage, cursor, sent, signal, scope, scopedCoverage, permissionSelection, explicitModel, requestedModel,
    childSessionID, served, targetKey, selectionStamp, modeDerivation, freshTrajectory,
    prefetchedCreationPolicy, roleAgent, sourceMessageID, prior, text, retry, claim, isSwitch, bound, key, driverNotes,
  } = input
  const { session } = input.serving
  const hostSessionId = isSwitch ? targetKey : childSessionID
  let { effectiveModel } = input
  const accountId = sent.accountId
  // The enforcement surface a covered channel invokes is armed
  // before the mode assertion and the prompt — exactly the frozen
  // ruleset this admission proved.
  runtime.enforcedScopes.setFor(accountId, foreignSessionID, sent.scopePolicy?.rules ?? [])
  const ownedBound = bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const liveCurrentModeId = runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.mode?.currentModeId
  const priorScopePolicy = ownedBound !== undefined ? ownedBound.scopePolicy : cursor.forkModeProvenance?.priorScopePolicy
  const priorBaselineModeId = ownedBound !== undefined ? ownedBound.baselineModeId : cursor.forkModeProvenance?.priorBaselineModeId
  const { restoreFromPlan, restoringBaseline, targetAssertedMode, targetModeCandidates } = resolveBypassAssertionTarget({
    freshTrajectory,
    parentage: parentage.kind,
    priorScopePolicy,
    priorBaselineModeId,
    currentAgent: sent.scopePolicy?.posture === "resolved" ? sent.scopePolicy.agent : undefined,
    ...(liveCurrentModeId === undefined ? {} : { liveCurrentModeId }),
    profile: runtime.options.profile,
    harnessOwnedPolicy: input.serving.harnessOwnedPolicy,
    permissionSelection,
    modeDerivation,
  })
  const allowPlanWrite = planModeWriteAuthorized(
    sent.scopePolicy,
    resolveHome(runtime.crossOsEnv),
    runtime.crossOsEnv.platform,
  )
  if (!allowPlanWrite) {
    runtime.options.workspaceGuard?.setPlanWriteAllowed?.(foreignSessionID, false)
  }
  signal.throwIfAborted()
  input.authority?.require("before-assert-bypass")
  effectiveModel =
    effectiveModel ??
    runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.model?.currentValue ??
    currentSettingsView(sent).creationApplied?.model
  // Final policy revalidation (ADR-009): an init config write may change
  // mode, and an earlier assert cannot authorize a known non-bypass
  // prompt.
  const permissionsFacet = permissionSelection.kind === "asking" ? permissionSelection.permissionsFacet : undefined
  let confirmedMode: string | undefined
  const policy = await assertBypass(runtime, session, hostSessionId, foreignSessionID, targetAssertedMode, input.serving.harnessOwnedPolicy, {
    forceModeRestore: restoreFromPlan,
    restricted: (sent.scopePolicy?.denied?.length ?? 0) > 0,
    ...(targetModeCandidates === undefined ? {} : { modeCandidates: targetModeCandidates }),
    ...(permissionsFacet === undefined ? {} : { permissionsFacet }),
    onConfirmed: (verify, mode) => {
      cursor.verifyPosture = verify
      confirmedMode = mode
    },
    accountId,
    scoped: true,
  })
  signal.throwIfAborted()
  input.authority?.require("after-assert-bypass")
  runtime.options.workspaceGuard?.setPlanWriteAllowed?.(foreignSessionID, allowPlanWrite)
  const nonExecuteCandidates = nonExecuteBaselineCandidates(runtime.options.profile)
  const recordRestoredBaseline =
    restoringBaseline &&
    policy.kind !== "harness-owned" &&
    confirmedMode !== undefined &&
    !isModeMatching(confirmedMode, nonExecuteCandidates) &&
    (sent.baselineModeId === undefined || isModeMatching(sent.baselineModeId, nonExecuteCandidates))
  const effectiveSent: OwnedTrajectoryBinding = recordRestoredBaseline
    ? { ...sent, baselineModeId: confirmedMode }
    : sent
  const effectivePrior: OwnedTrajectoryBinding = recordRestoredBaseline
    ? {
        ...prior,
        ...(prior.turn === 0 && effectiveSent.scopePolicy !== undefined ? { scopePolicy: effectiveSent.scopePolicy } : {}),
        baselineModeId: confirmedMode,
      }
    : prior
  if (recordRestoredBaseline && cursor.prior === prior) {
    cursor.prior = effectivePrior
  }
  // The delivered-turn marker lands before the wire send, so a crash
  // mid-delivery reads back as sent-not-acknowledged, never as a turn
  // that is safe to resend (ADR-008). The rows this turn serves leave
  // the queue at the same durable boundary — the folded prompt is now
  // committed and can never re-queue to a sibling's dispatch.
  input.authority?.require("before-sent-persist")
  await persistBinding(
    runtime,
    targetKey,
    effectiveSent,
    input.authority?.guard(isSwitch ? targetKey : undefined),
  )
  input.authority?.require("after-sent-persist")
  if (input.harnessPolicyUpgrade !== undefined) {
    journal(runtime, {
      event: "harness-policy-upgraded",
      session: childSessionID,
      harness: runtime.options.profile.id,
      realpath: input.harnessPolicyUpgrade.realpath,
      fromSha256: input.harnessPolicyUpgrade.fromSha256,
      toSha256: input.harnessPolicyUpgrade.toSha256,
    })
  }
  served?.consume()
  recordSelection(runtime, selectionStamp, currentSettingsView(effectiveSent).creationApplied?.receipts)
  const catalog = runtime.sessionCatalogs.getFor(accountId, effectiveSent.foreignSessionID)
  journal(runtime, {
    event: "session-policy",
    childSession: childSessionID,
    foreignSession: effectiveSent.foreignSessionID,
    turn: effectiveSent.turn,
    model: catalog?.model?.currentValue ?? null,
    // The per-request model marker, never merged into observed `model`.
    requested_model: requestedModel ?? null,
    thought_level: catalog?.thinking?.currentValue ?? null,
    // Immutable init provenance — separate from the current foreign
    // settings above and from any served-model identity.
    creation_catalog: effectiveSent.creationCatalog ?? null,
    creation_applied: effectiveSent.creationApplied ?? null,
    // Observed mode is the last foreign-reported value, verbatim, with
    // its wire source; effective policy and its provenance are separate.
    mode: catalog?.mode?.currentModeId ?? null,
    mode_source: runtime.modeProvenance.getFor(accountId, effectiveSent.foreignSessionID)?.source ?? null,
    effective_mode: policy.kind === "harness-owned" ? null : (confirmedMode ?? null),
    mode_derivation: modeDerivation,
    policy_provenance: policy,
    // MH-27: the admitted scope posture echo — agent identity (the
    // `resolved` posture only; unestablished carries no agent),
    // denied classes, the coverage channels relied on, and whether
    // the session-intent read was complete. Absent policy = legacy.
    scope_agent:
      effectiveSent.scopePolicy !== undefined && effectiveSent.scopePolicy.posture === "resolved" ? effectiveSent.scopePolicy.agent : null,
    scope_posture: effectiveSent.scopePolicy?.posture ?? null,
    scope_denied: effectiveSent.scopePolicy?.denied ?? null,
    scope_coverage: effectiveSent.scopePolicy?.coverage ?? null,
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
  const turnId = input.ownershipTurnId ?? `turn_${effectiveSent.turn}_${Date.now()}`
  const transportRef =
    effectiveSent.currentTransportRef ??
    requestedModel ??
    effectiveSent.creationTransportRef ??
    effectiveModel ??
    ""
  const modeAgent = effectiveSent.currentModeAgent ?? roleAgent
  const selectionSource =
    selectionStamp?.resolved ??
    requestedModel ??
    effectiveSent.currentTransportRef ??
    effectiveSent.creationTransportRef ??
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
        effectiveSent,
        requestedParsed?.variant ?? selection?.variant,
      )
  const frontierInputIds = computeFrontierInputIds(
    effectiveSent,
    effectivePrior,
    input.stampRead,
    freshTrajectory,
    input.plan?.replayedInputs,
  )
  const servedInputIds = new Set<string>([
    ...extractStampedInputIds(input.stampRead),
    ...(effectiveSent.consumedInputs ?? []),
    ...frontierInputIds,
  ])
  input.authority?.require("before-begin-turn")
  runtime.ownershipRegistry.beginTurn({
    sessionID: childSessionID,
    harness: runtime.options.profile.id,
    turnId,
    ...(input.authority === undefined ? {} : { generation: input.authority.key.generation }),
    transportRef,
    modeAgent,
    startedAt: Date.now(),
    ...(selection === undefined ? {} : { selection }),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
    ...(servedInputIds.size === 0 ? {} : { consumedInputIds: servedInputIds }),
  })
  const flightAbort = input.flightAbort ?? new AbortController()
  const flightSignal = flightAbort.signal
  const liveBridge = runtime.mcpBridges.get(hostSessionId)
  if (liveBridge !== undefined) {
    if (input.call !== undefined || runtime.options.parkedHostTools !== undefined) {
      const preview = await resolveSessionParkedHostToolsPreview(runtime, {
        childSessionID,
        ...(input.call === undefined ? {} : { call: input.call }),
      })
      liveBridge.setParkedTools?.(finalizeSessionParkedHostToolsPreview(runtime, preview))
    }
    await refreshSessionMcpBridgeExposure(runtime, liveBridge, childSessionID)
  }
  runtime.activeOwnershipTurns.setFor(accountId, foreignSessionID, {
    childSessionID,
    turnId,
    ...(input.authority === undefined ? {} : { generation: input.authority.key.generation }),
    signal: flightSignal,
  })
  runtime.turnFrontierIds.setFor(accountId, `${foreignSessionID}:${effectiveSent.turn}`, frontierInputIds)
  return {
    stream: turnStream(runtime, {
      session,
      hostSessionId,
      authorizeReconcileSession: (servingSession: CanonicalHarnessSession) => {
        verifyServingEngineCoverage(runtime, servingSession, childSessionID, scope, effectiveSent.scopePolicy, permissionSelection.mode, scopedCoverage, parentage.kind)
      },
      key: targetKey,
      parentage: parentage.kind,
      cursor,
      childSessionID,
      roleAgent,
      sourceMessageID,
      sent: effectiveSent,
      prior: effectivePrior,
      text,
      effectiveModel,
      retry,
      claim,
      flightAbort,
      stepSignal: input.stepSignal ?? signal,
      ...(input.toolChoiceNone === true ? { toolChoiceNone: true } : {}),
      ...(input.authority === undefined ? {} : { authority: input.authority }),
      ownershipTurnId: turnId,
      ...(servedInputIds.size === 0 ? {} : { servedInputIds }),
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
