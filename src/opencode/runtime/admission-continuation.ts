import { settingsRefusalMessage, frozenCreationSettings } from "../../continuation-provenance"
import { isPlanAgentScope, isPrimaryModeAgent, type AdmittedPermissionModeSelection } from "../../core/mode-policy"
import { currentSettingsView, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { type readConsumedStamp, type planSeed, resumeMarkerRows } from "../native-inputs"
import type { NativeSelectionStamp } from "../selection-provenance"
import type { SwitchVerdict } from "../native-switch"
import type { NativeScopePolicy, NativeSessionParentage } from "../../core/permission-policy"
import { evaluateResumeVerdict } from "../../resume-policy"
import type { CanonicalHarnessSession, NativeCreationPolicy, NativeDelegationDriverOptions, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { TurnAuthorityHandle } from "./admission-authority"
import type { AdmissionBindingCursor, connectAdmissionEngine } from "./admission-engine"
import { resumePauseGate } from "./admission-resume"
import type { TrajectorySwitchCause } from "./admission-switch"
import { attachForeignSession } from "./binding-attach"
import { cleanPersistedOwnedBinding } from "./binding-format"
import { persistBinding } from "./binding-storage"
import { bridgeSeedText, boundSelectionFor } from "./bridge-grants"
import { journalDriftVerdict } from "./catalog-state"
import { detectForeignCompactionCapability } from "./compaction-sync"
import { writeInPlaceSettings } from "./continuation-settings"
import { evictForeignBinding } from "./foreign-subagents"
import type { HarnessPolicyUpgradeReceipt } from "./engine-policy"
import { journal } from "./journal"
import { stoppedError } from "./language-stream"
import { mintFreshTrajectoryPipeline, resolveUpgradedHarnessPolicy } from "./mint-pipeline"
import { verifyLivePermissionPosture } from "./mode-settings"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"

type SwitchCause = TrajectorySwitchCause

interface BindAdmissionInput {
  readonly bound: SessionBinding | undefined
  readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>
  readonly switchCause: SwitchCause | undefined
  readonly foreignResume: boolean
  readonly release: () => void
  readonly childSessionID: string
  readonly switchVerdict: SwitchVerdict
  readonly wireModel: string | undefined
  readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly deliveredIds: Set<string>
  readonly targetKey: string
  readonly inPlace: Extract<SwitchVerdict, { kind: "in-place" }> | undefined
  readonly deferEffortCheck?: boolean
  readonly hostBarrierID?: string
  readonly targetModeAgent?: string
  readonly rotateForTightenedRole?: boolean
  readonly served: ReturnType<NonNullable<NativeDelegationDriverOptions["servedCalls"]>> | undefined
  readonly releaseRequestClaim: () => void
  readonly isSwitch: boolean
  readonly pendingSwitchKey: string
  readonly call: LanguageModelV3CallOptions
  readonly text: string
  readonly sourceMessageID: string
  readonly driverNotes: string[]
  readonly admittedPolicy: NativeScopePolicy
  readonly digest: string
  readonly plan: Extract<ReturnType<typeof planSeed>, { kind: "deliver" }>
  readonly signal: AbortSignal
  readonly key: string
  readonly operatorSection: OwnedTrajectoryBinding["operator"]
  readonly roleSystemText?: string
  readonly requestedModel: string | undefined
  readonly explicitModel: string | undefined
  readonly prefetchedCreationPolicy: { readonly policy?: NativeCreationPolicy; readonly error?: unknown } | undefined
  readonly requestTag: string | undefined
  readonly forkParentSessionID?: string
  readonly selectionStamp?: NativeSelectionStamp
  readonly cursor: AdmissionBindingCursor
  readonly serving: Awaited<ReturnType<typeof connectAdmissionEngine>>
  readonly authority?: TurnAuthorityHandle
  readonly qualifiesPlanUpgrade?: (servingEngine: Pick<CanonicalHarnessSession, "provenance">) => boolean
  readonly permissionSelection: AdmittedPermissionModeSelection
}

type StoppedResult = ReturnType<typeof stoppedError>

const mintTrajectory = async (
  runtime: ProviderRuntime,
  input: BindAdmissionInput,
  initialBindingFields: { readonly currentModeAgent?: string; readonly lastSyncedBarrierID?: string; readonly promotedFromForeignObserved?: boolean },
  opts: { readonly mintBound: SessionBinding | undefined; readonly mintIsSwitch: boolean; readonly mintSwitchCause: SwitchCause | undefined; readonly mintTargetKey: string; readonly mintSwitchVerdict: SwitchVerdict; readonly pauseEffectsMessage?: string; readonly usePrepared: boolean },
) => {
  const minted = await mintFreshTrajectoryPipeline(runtime, {
    ...input,
    bound: opts.mintBound,
    isSwitch: opts.mintIsSwitch,
    switchCause: opts.mintSwitchCause,
    targetKey: opts.mintTargetKey,
    switchVerdict: opts.mintSwitchVerdict,
    ...(input.plan.bridgeCalls === undefined ? {} : { preservedBridgeCalls: input.plan.bridgeCalls }),
    ...(opts.pauseEffectsMessage === undefined ? {} : { pauseEffectsMessage: opts.pauseEffectsMessage }),
    initialBindingFields,
    ...(opts.usePrepared
      ? { alreadyPrepared: { plan: input.plan, text: input.text, sourceMessageID: input.sourceMessageID, prefetchedCreationPolicy: input.prefetchedCreationPolicy, operatorSection: input.operatorSection, ...(input.roleSystemText === undefined ? {} : { roleSystemText: input.roleSystemText }) } }
      : {}),
  })
  if (minted.kind === "stopped") return minted
  return {
    kind: "ready" as const,
    sent: minted.sent,
    prior: minted.prior,
    effectiveModel: minted.effectiveModel,
    foreignSessionID: minted.sent.foreignSessionID,
    isSwitch: opts.mintIsSwitch,
    targetKey: opts.mintTargetKey,
    text: minted.text,
    plan: minted.plan,
    sourceMessageID: minted.sourceMessageID,
    prefetchedCreationPolicy: minted.prefetchedCreationPolicy,
    ...(minted.harnessPolicyUpgrade === undefined ? {} : { harnessPolicyUpgrade: minted.harnessPolicyUpgrade }),
  }
}

const checkPreAttachMarks = async (
  runtime: ProviderRuntime,
  input: BindAdmissionInput,
  bound: OwnedTrajectoryBinding,
): Promise<StoppedResult | undefined> => {
  const { childSessionID, stampRead, deliveredIds, targetKey, switchVerdict, wireModel, release } = input
  const { session } = input.serving
  const actor = input.parentage.kind
  const marked = runtime.refusedForeign.getFor(bound.accountId, bound.foreignSessionID)
  if (marked !== undefined) {
    release()
    journalDriftVerdict(runtime, "marked", bound.foreignSessionID, childSessionID, marked, bound.turn)
    return stoppedError(new Error(settingsRefusalMessage(childSessionID, bound.foreignSessionID, marked.drifts, actor)))
  }
  const hasUnconfirmed = runtime.unconfirmedForeign.hasFor(bound.accountId, bound.foreignSessionID)
  const hasAttachedCatalog =
    runtime.isForeignAttached(bound.accountId, bound.foreignSessionID, true) &&
    runtime.sessionCatalogs.hasFor(bound.accountId, bound.foreignSessionID)
  if (hasUnconfirmed || hasAttachedCatalog) {
    const fresh = evaluateResumeVerdict(
      frozenCreationSettings(currentSettingsView(bound)),
      runtime.sessionCatalogs.getFor(bound.accountId, bound.foreignSessionID),
    )
    if (fresh.kind === "refused") {
      runtime.unconfirmedForeign.deleteFor(bound.accountId, bound.foreignSessionID)
      runtime.refusedForeign.setFor(bound.accountId, bound.foreignSessionID, fresh)
      release()
      journalDriftVerdict(runtime, "marked", bound.foreignSessionID, childSessionID, fresh, bound.turn)
      return stoppedError(new Error(settingsRefusalMessage(childSessionID, bound.foreignSessionID, fresh.drifts, actor)))
    }
    if (fresh.kind === "unconfirmed") {
      if (!hasUnconfirmed) runtime.unconfirmedForeign.setFor(bound.accountId, bound.foreignSessionID, fresh)
      journalDriftVerdict(runtime, "marked", bound.foreignSessionID, childSessionID, fresh, bound.turn)
      const gateResult = await resumePauseGate(runtime, { actor, childSessionID, stampRead, deliveredIds, targetKey, session, ...(input.authority === undefined ? {} : { authority: input.authority }) }, bound, fresh)
      release()
      return { kind: "stopped" as const, result: gateResult }
    }
    runtime.unconfirmedForeign.deleteFor(bound.accountId, bound.foreignSessionID)
  }
  if (switchVerdict.kind === "refused") {
    release()
    journal(runtime, { event: "paused", reason: "unsupported-switch-target", session: childSessionID, model: wireModel ?? null, detail: switchVerdict.reason })
    return stoppedError(
      new Error(`native delegation: model selection '${wireModel ?? "?"}' refused for bound child ${childSessionID} — ${switchVerdict.reason}${switchVerdict.requestedEffort === undefined ? "" : ` (requested effort "${switchVerdict.requestedEffort}")`}`),
    )
  }
  return undefined
}

const resolvePostLoadSwitch = async (
  runtime: ProviderRuntime,
  input: BindAdmissionInput,
  bound: OwnedTrajectoryBinding,
  wasAttached: boolean,
  effectiveInPlace: Extract<SwitchVerdict, { kind: "in-place" }> | undefined,
): Promise<
  | StoppedResult
  | { readonly kind: "mint"; readonly switchCause: SwitchCause; readonly switchVerdict: SwitchVerdict }
  | { readonly kind: "continue"; readonly effectiveInPlace: Extract<SwitchVerdict, { kind: "in-place" }> | undefined }
> => {
  const { childSessionID, wireModel, release } = input
  const foreignSessionID = bound.foreignSessionID
  if (wasAttached || wireModel === undefined || effectiveInPlace === undefined) {
    return { kind: "continue", effectiveInPlace }
  }
  const observed = runtime.sessionCatalogs.getFor(bound.accountId, foreignSessionID)
  if (observed === undefined) {
    return { kind: "continue", effectiveInPlace }
  }
  const liveVerdict = await runtime.switchSupport.resolveSwitchVerdict({
    bound: currentSettingsView(bound),
    wireModel,
    observed,
    explicitOrigin: input.selectionStamp?.origin === "explicit-model",
  })
  if (liveVerdict.kind === "refused") {
    release()
    journal(runtime, { event: "paused", reason: "unsupported-switch-target", session: childSessionID, model: wireModel, detail: liveVerdict.reason })
    return stoppedError(
      new Error(`native delegation: model selection '${wireModel}' refused for bound child ${childSessionID} — ${liveVerdict.reason}${liveVerdict.requestedEffort === undefined ? "" : ` (requested effort "${liveVerdict.requestedEffort}")`}`),
    )
  }
  if (liveVerdict.kind === "unverifiable") {
    release()
    journal(runtime, { event: "paused", reason: "unverifiable-switch-target", session: childSessionID, model: wireModel })
    return stoppedError(new Error(`native delegation: model selection ${wireModel} cannot be verified against the bound trajectory's catalog or frozen provenance — paused with no foreign effects`))
  }
  if (liveVerdict.kind === "switch") {
    return { kind: "mint", switchCause: liveVerdict.cause, switchVerdict: liveVerdict }
  }
  return { kind: "continue", effectiveInPlace: liveVerdict.kind === "in-place" ? liveVerdict : undefined }
}

const buildContinuationBinding = (
  runtime: ProviderRuntime,
  input: BindAdmissionInput,
  effectiveBound: OwnedTrajectoryBinding,
  initialModeAgent: string | undefined,
  loadedBaselineModeId: string | undefined,
  mcpActive: boolean,
  effectiveInPlace: Extract<SwitchVerdict, { kind: "in-place" }> | undefined,
  inPlaceOutcome: Awaited<ReturnType<typeof writeInPlaceSettings>> | undefined,
): { readonly sent: OwnedTrajectoryBinding; readonly text: string } => {
  const { childSessionID, admittedPolicy, digest, plan, wireModel, driverNotes, releaseRequestClaim } = input
  const foreignSessionID = effectiveBound.foreignSessionID
  const accountId = effectiveBound.accountId
  const seeded = bridgeSeedText(runtime, effectiveBound.bridge, childSessionID, input.text, boundSelectionFor(runtime, foreignSessionID, accountId, true), {
    suppressInstructions: mcpActive || runtime.mcpBridges.has(childSessionID),
  })
  const nextView = currentSettingsView(effectiveBound)
  const appliedModel = nextView.creationApplied?.model ?? runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.model?.currentValue ?? effectiveBound.creationCatalog?.model
  const appliedThinking = effectiveBound.currentApplied?.thinkingCleared === true
    ? undefined
    : (nextView.creationApplied?.thinking ?? runtime.sessionCatalogs.getFor(accountId, foreignSessionID)?.thinking?.currentValue ?? effectiveBound.creationCatalog?.thinking)
  const nextTransportRef = inPlaceOutcome?.kind === "applied" && appliedModel !== undefined
    ? (appliedThinking !== undefined ? `${appliedModel}#${appliedThinking}` : appliedModel)
    : effectiveBound.currentTransportRef
  const effectiveBaselineModeId = effectiveBound.baselineModeId ?? loadedBaselineModeId
  const nextModeAgent = initialModeAgent ?? effectiveBound.currentModeAgent
  const nextSyncedBarrierID = input.hostBarrierID !== undefined && runtime.syncedInPlaceBarriers.getFor(accountId, foreignSessionID)?.has(input.hostBarrierID)
    ? input.hostBarrierID
    : effectiveBound.lastSyncedBarrierID
  const compactCapability = detectForeignCompactionCapability(runtime, foreignSessionID, undefined, undefined, accountId, true)
  const supportsCompact = effectiveBound.supportsCompact === true || compactCapability.kind !== "none"
  const compactKind = compactCapability.kind !== "none" ? compactCapability.kind : effectiveBound.compactKind
  const sent: OwnedTrajectoryBinding = {
    ...cleanPersistedOwnedBinding(effectiveBound),
    ...(effectiveBaselineModeId === undefined ? {} : { baselineModeId: effectiveBaselineModeId }),
    ...(nextTransportRef === undefined ? {} : { currentTransportRef: nextTransportRef }),
    ...(nextModeAgent === undefined ? {} : { currentModeAgent: nextModeAgent }),
    ...(nextSyncedBarrierID === undefined ? {} : { lastSyncedBarrierID: nextSyncedBarrierID }),
    ...(supportsCompact ? { supportsCompact: true } : {}),
    ...(compactKind === undefined ? {} : { compactKind }),
    scopePolicy: admittedPolicy,
    turn: effectiveBound.turn + 1,
    phase: "sent",
    digest,
    sentText: seeded.text,
    consumedInputs: plan.consumedInputs,
    ...(effectiveBound.inputDispositions === undefined ? {} : { inputDispositions: effectiveBound.inputDispositions }),
    roleDelivery: plan.roleDelivery,
    ...(plan.operatorDelivery === undefined ? {} : { operatorDelivery: plan.operatorDelivery }),
    ...(seeded.bridge === undefined ? {} : { bridge: seeded.bridge }),
    ...(plan.catchUpRows === undefined || plan.catchUpRows.length === 0 ? {} : { catchUpRows: [...(effectiveBound.catchUpRows ?? []), ...plan.catchUpRows] }),
  }
  if (plan.catchUpRows !== undefined && plan.catchUpRows.length > 0) {
    journal(runtime, { event: "catch-up", session: childSessionID, rows: plan.catchUpRows })
  }
  if (inPlaceOutcome?.kind === "applied") {
    releaseRequestClaim()
    const confirmed = runtime.sessionCatalogs.getFor(accountId, foreignSessionID)
    const resolution = effectiveInPlace?.outcome
    const evidence = resolution === undefined ? "" : resolution.kind === "substituted" ? `; substituted "${resolution.substitution}"` : resolution.kind === "alias" ? `; alias via "${resolution.aliasSource}"` : ""
    driverNotes.push(`[switched] selection "${wireModel ?? "?"}" applied in place on the same trajectory: model "${confirmed?.model?.currentValue ?? "?"}"${confirmed?.thinking?.currentValue === undefined ? "" : `, thinking "${confirmed.thinking.currentValue}"`}${evidence} — confirmed by the live catalog`)
  }
  return { sent, text: seeded.text }
}

export const bindAdmissionTrajectory = async (runtime: ProviderRuntime, input: BindAdmissionInput) => {
  const { bound, foreignResume, release, childSessionID, stampRead, deliveredIds, targetKey, pendingSwitchKey, driverNotes, admittedPolicy, served, releaseRequestClaim } = input
  const { session } = input.serving
  const actor = input.parentage.kind
  const initialModeAgent = input.targetModeAgent ?? (admittedPolicy.posture === "resolved" ? admittedPolicy.agent : undefined)
  const initialBindingFields = {
    ...(initialModeAgent === undefined ? {} : { currentModeAgent: initialModeAgent }),
    ...(input.hostBarrierID === undefined ? {} : { lastSyncedBarrierID: input.hostBarrierID }),
    ...(foreignResume ? { promotedFromForeignObserved: true } : {}),
  }

  if (bound === undefined || input.switchCause !== undefined || foreignResume) {
    return mintTrajectory(runtime, input, initialBindingFields, {
      mintBound: bound, mintIsSwitch: input.isSwitch, mintSwitchCause: input.switchCause, mintTargetKey: targetKey, mintSwitchVerdict: input.switchVerdict, usePrepared: true,
    })
  }
  if (!isOwnedTrajectoryBinding(bound)) {
    release()
    return stoppedError(new Error(`native delegation: ${actor} ${childSessionID} carries non-owned foreign-subagent state — cannot attach as owned trajectory`))
  }
  if (input.rotateForTightenedRole === true) {
    return mintTrajectory(runtime, input, initialBindingFields, {
      mintBound: bound, mintIsSwitch: true, mintSwitchCause: "role-tightened", mintTargetKey: pendingSwitchKey, mintSwitchVerdict: input.switchVerdict, usePrepared: false,
    })
  }

  const preAttachStop = await checkPreAttachMarks(runtime, input, bound)
  if (preAttachStop !== undefined) return preAttachStop

  const wasAttached = runtime.isForeignAttached(bound.accountId, bound.foreignSessionID, true)
  const attachedLoad = await attachForeignSession({
    runtime, binding: bound, sessionID: childSessionID, session, hostSessionId: childSessionID,
    call: input.call, ...(input.call.tools === undefined ? {} : { callTools: input.call.tools }),
    allowNeverPromptedFallback: bound.foreignAck === null, driftJournalTag: "load",
  })
  if (attachedLoad.kind === "error") throw attachedLoad.error
  if (attachedLoad.kind === "replay-rejected") {
    release()
    return stoppedError(new Error(`native delegation: ${actor} ${childSessionID} replay rejected (${attachedLoad.reason})`))
  }
  if (attachedLoad.kind === "rotate-fresh") {
    const evicted = evictForeignBinding(runtime, bound.foreignSessionID, childSessionID, bound.accountId, true)
    if (evicted !== undefined) await evicted
    return mintTrajectory(runtime, input, initialBindingFields, {
      mintBound: undefined, mintIsSwitch: false, mintSwitchCause: undefined, mintTargetKey: input.key, mintSwitchVerdict: input.switchVerdict, usePrepared: false,
    })
  }
  if (attachedLoad.verdict?.kind === "refused") {
    release()
    return stoppedError(new Error(settingsRefusalMessage(childSessionID, bound.foreignSessionID, attachedLoad.verdict.drifts, actor)))
  }
  if (attachedLoad.verdict?.kind === "unconfirmed") {
    const gateResult = await resumePauseGate(runtime, { actor, childSessionID, stampRead, deliveredIds, targetKey, session, ...(input.authority === undefined ? {} : { authority: input.authority }) }, bound, attachedLoad.verdict)
    release()
    return { kind: "stopped" as const, result: gateResult }
  }
  const planScope = isPlanAgentScope(admittedPolicy)
  const stage2 = verifyLivePermissionPosture(runtime, bound.foreignSessionID, {
    selection: input.permissionSelection,
  }, bound.accountId, true)
  if (!stage2.ok) {
    release()
    journal(runtime, {
      event: "refused",
      reason: stage2.reason,
      session: childSessionID,
      ...(planScope ? { agent: "plan", denied: ["edit"], uncovered: ["edit"] } : {}),
    })
    return stoppedError(new Error(`native delegation: ${stage2.detail}`))
  }

  const stray = resumeMarkerRows(stampRead.stamp.rows.filter((row) => deliveredIds.has(row.id)), new Set(bound.consumedInputs ?? []))
  if (stray.length > 0) {
    await persistBinding(runtime, targetKey, { ...bound, consumedInputs: [...(bound.consumedInputs ?? []), ...stray.map((marker) => marker.row.id)] }, input.authority?.guard())
    release()
    journal(runtime, { event: "resume-resolution", outcome: "no-pending-pause", childSession: childSessionID, foreignSession: bound.foreignSessionID, turn: bound.turn })
    return stoppedError(new Error(`native delegation: a native-resume control message has no pending pause on ${actor} ${childSessionID} — refused before the next task prompt`))
  }

  const postLoad = await resolvePostLoadSwitch(runtime, input, bound, wasAttached, input.inPlace)
  if (postLoad.kind === "stopped") return postLoad
  if (postLoad.kind === "mint") {
    return mintTrajectory(runtime, input, initialBindingFields, {
      mintBound: bound, mintIsSwitch: true, mintSwitchCause: postLoad.switchCause, mintTargetKey: pendingSwitchKey, mintSwitchVerdict: postLoad.switchVerdict, usePrepared: false,
    })
  }

  const effectiveInPlace = postLoad.effectiveInPlace
  const foreignSessionID = bound.foreignSessionID
  const inPlaceOutcome = effectiveInPlace === undefined
    ? undefined
    : await writeInPlaceSettings(runtime, session, childSessionID, foreignSessionID, childSessionID, effectiveInPlace, input.wireModel, bound, {
        ...(input.deferEffortCheck === undefined ? {} : { deferEffortCheck: input.deferEffortCheck }),
      })
  if (inPlaceOutcome?.kind === "refused") {
    served?.consume()
    releaseRequestClaim()
    throw inPlaceOutcome.error
  }
  if (inPlaceOutcome?.kind === "fallback") {
    const effects = inPlaceOutcome.landed.length > 0
      ? `with the bound session's ${inPlaceOutcome.landed.map((w) => `${w.facet} left at "${w.value}"`).join(", ")}`
      : inPlaceOutcome.unobservedWrite ? "with no confirmed foreign effects" : "with no foreign effects"
    driverNotes.push(`[switched] in-place settings write ${inPlaceOutcome.cause} — new trajectory started${inPlaceOutcome.landed.length === 0 ? "; the prior foreign session was left untouched" : ""}`)
    return mintTrajectory(runtime, input, initialBindingFields, {
      mintBound: bound, mintIsSwitch: true, mintSwitchCause: "model", mintTargetKey: pendingSwitchKey, mintSwitchVerdict: input.switchVerdict, pauseEffectsMessage: effects, usePrepared: false,
    })
  }

  const upgradedHarnessPolicy = resolveUpgradedHarnessPolicy(runtime, bound, input.serving, {
    ...(input.qualifiesPlanUpgrade === undefined ? {} : { qualifiesPlanUpgrade: input.qualifiesPlanUpgrade }),
  })
  let effectiveBound: OwnedTrajectoryBinding = { ...bound, kind: "owned-trajectory" }
  let harnessPolicyUpgrade: HarnessPolicyUpgradeReceipt | undefined
  if (upgradedHarnessPolicy !== undefined && upgradedHarnessPolicy !== bound.harnessPolicy) {
    effectiveBound = { ...effectiveBound, harnessPolicy: upgradedHarnessPolicy }
    if (upgradedHarnessPolicy.upgradedFrom !== undefined) {
      harnessPolicyUpgrade = {
        realpath: upgradedHarnessPolicy.acpBinary.realpath,
        fromSha256: upgradedHarnessPolicy.upgradedFrom.sha256,
        toSha256: upgradedHarnessPolicy.acpBinary.sha256,
      }
    }
  }
  if (inPlaceOutcome?.kind === "applied" && inPlaceOutcome.applied !== undefined) {
    const { quotaFailover: _clearedFailover, ...rest } = effectiveBound
    effectiveBound = { ...rest, currentApplied: inPlaceOutcome.applied }
  }
  if (upgradedHarnessPolicy !== bound.harnessPolicy || (inPlaceOutcome?.kind === "applied" && inPlaceOutcome.applied !== undefined)) {
    input.cursor.prior = effectiveBound
  }

  const loadedBaselineModeId =
    bound.baselineModeId === undefined && runtime.options.profile.planMode !== undefined &&
    (input.parentage.kind === "root" || isPrimaryModeAgent(admittedPolicy)) && !isPlanAgentScope(bound.scopePolicy)
      ? (() => {
          const modeId = runtime.sessionCatalogs.getFor(bound.accountId, foreignSessionID)?.mode?.currentModeId
          return modeId !== undefined && modeId.trim() !== "" ? modeId : undefined
        })()
      : undefined
  const { sent, text } = buildContinuationBinding(runtime, input, effectiveBound, initialModeAgent, loadedBaselineModeId, attachedLoad.mcpActive, effectiveInPlace, inPlaceOutcome)
  return {
    kind: "ready" as const,
    sent,
    prior: effectiveBound === bound ? bound : effectiveBound,
    effectiveModel: undefined,
    foreignSessionID,
    isSwitch: input.isSwitch,
    targetKey,
    text,
    sourceMessageID: input.sourceMessageID,
    prefetchedCreationPolicy: input.prefetchedCreationPolicy,
    ...(harnessPolicyUpgrade === undefined ? {} : { harnessPolicyUpgrade }),
  }
}
