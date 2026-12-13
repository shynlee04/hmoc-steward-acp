import { resolveCrossOsEnv } from "../../cross-os-platform"
import { evaluateGovernedArtifactUpgrade } from "../../core/artifact-upgrade"
import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import { type readConsumedStamp, planSeed } from "../native-inputs"
import type { SwitchVerdict } from "../native-switch"
import type { NativeScopePolicy, NativeSessionParentage } from "../../core/permission-policy"
import { observedServingVersion, safeRealPathOf } from "./engine-policy"
import type { PermissionsFacetAssertion } from "./mode-settings"
import type { CanonicalHarnessSession, NativeCreationPolicy, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { AdmissionBindingCursor, connectAdmissionEngine } from "./admission-engine"
import { appendSeedBridgeResults, prepareAdmissionSeed } from "./admission-inputs"
import { mintFreshTrajectory } from "./admission-mint"
import { journal } from "./journal"
import { stoppedError, stoppedIdle } from "./language-stream"
import { promptProjection } from "./request-markers"
import type { ProviderRuntime } from "./state"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"

export type FreshMintPrepared = {
  readonly plan: Extract<ReturnType<typeof planSeed>, { kind: "deliver" }>
  readonly text: string
  readonly sourceMessageID: string
  readonly prefetchedCreationPolicy: { readonly policy?: NativeCreationPolicy; readonly error?: unknown } | undefined
  readonly operatorSection: OwnedTrajectoryBinding["operator"]
  readonly roleSystemText?: string
}

export const resolveUpgradedHarnessPolicy = (
  runtime: ProviderRuntime,
  bound: OwnedTrajectoryBinding,
  serving: Awaited<ReturnType<typeof connectAdmissionEngine>>,
): OwnedTrajectoryBinding["harnessPolicy"] => {
  if (bound.harnessPolicy === undefined || !serving.harnessOwnedPolicy) return undefined
  const servingIdentity = serving.session.provenance?.identity
  if (servingIdentity === undefined || runtime.options.prepareEngine === undefined) return bound.harnessPolicy
  // A different runner-selected package is a different serving artifact even
  // when the runner bytes are identical — never upgrade the pin across it.
  const servingPackage = serving.session.provenance?.package
  if (
    bound.harnessPolicy.package !== undefined &&
    servingPackage !== undefined &&
    bound.harnessPolicy.package !== servingPackage
  ) {
    return bound.harnessPolicy
  }
  const resolvedPathRealpath = safeRealPathOf(bound.harnessPolicy.acpBinary.path)
  const servingVersion = observedServingVersion(serving.session)
  const upgradeVerdict = evaluateGovernedArtifactUpgrade({
    pinned: { ...bound.harnessPolicy.acpBinary, ...(bound.harnessPolicy.version === undefined ? {} : { version: bound.harnessPolicy.version }) },
    ...(resolvedPathRealpath === undefined ? {} : { resolvedPathRealpath }),
    serving: { ...servingIdentity, ...(servingVersion === undefined ? {} : { version: servingVersion }) },
    platform: resolveCrossOsEnv().platform,
  })
  if (upgradeVerdict.kind === "same-path-upgrade") {
    const priorVersion = upgradeVerdict.previousVersion
    return {
      harness: bound.harnessPolicy.harness,
      acpBinary: servingIdentity,
      ...(servingVersion === undefined ? {} : { version: servingVersion }),
      ...(servingPackage === undefined ? {} : { package: servingPackage }),
      upgradedFrom: {
        sha256: bound.harnessPolicy.acpBinary.sha256,
        ...(priorVersion === undefined ? {} : { version: priorVersion }),
        upgradedAt: new Date().toISOString(),
      },
    }
  }
  return bound.harnessPolicy
}

export const mintFreshTrajectoryPipeline = async (
  runtime: ProviderRuntime,
  input: {
    readonly bound: SessionBinding | undefined
    readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>
    readonly isSwitch: boolean
    readonly switchCause: "harness" | "account-switch" | "model" | "compaction" | "mode" | "role-tightened" | undefined
    readonly foreignResume: boolean
    readonly pendingSwitchKey: string
    readonly targetKey: string
    readonly key: string
    readonly childSessionID: string
    readonly signal: AbortSignal
    readonly release: () => void
    readonly switchVerdict: SwitchVerdict
    readonly wireModel: string | undefined
    readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
    readonly call: LanguageModelV3CallOptions
    readonly driverNotes: string[]
    readonly admittedPolicy: NativeScopePolicy
    readonly digest: string
    readonly requestedModel: string | undefined
    readonly explicitModel: string | undefined
    readonly requestTag: string | undefined
    readonly forkParentSessionID?: string
    readonly cursor: AdmissionBindingCursor
    readonly serving: Awaited<ReturnType<typeof connectAdmissionEngine>>
    readonly qualifiesUnrestrictedPin?: (servingEngine: Pick<CanonicalHarnessSession, "provenance">) => boolean
    readonly derivedRegime?: "delegated" | "asking" | "plan"
    readonly assertedMode?: string
    readonly askingPermissionsFacet?: PermissionsFacetAssertion
    readonly preservedBridgeCalls?: readonly string[]
    readonly pauseEffectsMessage?: string
    readonly initialBindingFields?: {
      readonly currentModeAgent?: string
      readonly lastSyncedBarrierID?: string
      readonly promotedFromForeignObserved?: boolean
    }
    readonly alreadyPrepared?: FreshMintPrepared
  },
) => {
  let prepared = input.alreadyPrepared
  if (prepared === undefined) {
    const ownedBound = input.bound !== undefined && isOwnedTrajectoryBinding(input.bound) ? input.bound : undefined
    const rawSeed = planSeed({
      stamp: input.stampRead.stamp,
      prompt: promptProjection(input.call.prompt),
      priorCursor: input.bound?.consumedInputs ?? [],
      ...(ownedBound?.inputDispositions === undefined ? {} : { dispositions: ownedBound.inputDispositions }),
      requireHistory: input.bound !== undefined,
      roleDeliveredViaSessionMeta: runtime.options.profile.dialect.sessionSystemPromptMeta !== undefined,
      escapeSlashCommands: runtime.options.profile.dialect.escapeSlashCommands === true,
    })
    if (rawSeed.kind === "pause") {
      input.release()
      journal(runtime, {
        event: "paused",
        reason: rawSeed.reason,
        session: input.childSessionID,
        ...(input.switchCause === undefined ? {} : { switchCause: input.switchCause }),
      })
      const suffix = input.pauseEffectsMessage ?? "with no foreign effects"
      return stoppedError(new Error(`native delegation: ${rawSeed.reason} — paused ${suffix}`))
    }
    if (rawSeed.kind === "idle") {
      input.release()
      return stoppedIdle(runtime, input.childSessionID, rawSeed.reason)
    }
    const seededPlan = appendSeedBridgeResults(runtime, {
      key: input.key,
      bound: input.bound,
      call: input.call,
      plan: rawSeed,
      ...(input.preservedBridgeCalls === undefined ? {} : { preservedBridgeCalls: input.preservedBridgeCalls }),
    })
    const seedPrep = await prepareAdmissionSeed(runtime, {
      freshTrajectory: true,
      bound: input.bound,
      key: input.key,
      childSessionID: input.childSessionID,
      requestTag: input.requestTag,
      parentage: input.parentage,
      explicitModel: input.explicitModel,
      plan: seededPlan,
      ...(input.preservedBridgeCalls === undefined ? {} : { preservedBridgeCalls: input.preservedBridgeCalls }),
      stampRead: input.stampRead,
      call: input.call,
      text: seededPlan.text,
      switchVerdict: input.switchVerdict,
      requestedModel: input.requestedModel,
      release: input.release,
    })
    if (seedPrep.kind === "stopped") return seedPrep
    prepared = {
      plan: seedPrep.plan,
      text: seedPrep.text,
      sourceMessageID:
        seedPrep.plan.consumedInputs.at(-1) ??
        input.stampRead.stamp.rows.at(-1)?.id ??
        `msg_${input.childSessionID}`,
      prefetchedCreationPolicy: seedPrep.prefetchedCreationPolicy,
      operatorSection: seedPrep.operatorSection,
      roleSystemText: seedPrep.roleSystemText,
    }
  }
  const minted = await mintFreshTrajectory(runtime, {
    plan: prepared.plan,
    parentage: input.parentage,
    isSwitch: input.isSwitch,
    pendingSwitchKey: input.pendingSwitchKey,
    signal: input.signal,
    childSessionID: input.childSessionID,
    bound: input.bound,
    foreignResume: input.foreignResume,
    key: input.key,
    admittedPolicy: input.admittedPolicy,
    operatorSection: prepared.operatorSection,
    ...(prepared.roleSystemText === undefined ? {} : { roleSystemText: prepared.roleSystemText }),
    call: input.call,
    stampRead: input.stampRead,
    switchCause: input.switchCause,
    targetKey: input.targetKey,
    requestedModel: input.requestedModel,
    explicitModel: input.explicitModel,
    prefetchedCreationPolicy: prepared.prefetchedCreationPolicy,
    requestTag: input.requestTag,
    digest: input.digest,
    text: prepared.text,
    driverNotes: input.driverNotes,
    cursor: input.cursor,
    ...(input.forkParentSessionID === undefined ? {} : { forkParentSessionID: input.forkParentSessionID }),
    serving: input.serving,
    ...(input.qualifiesUnrestrictedPin === undefined ? {} : { qualifiesUnrestrictedPin: input.qualifiesUnrestrictedPin }),
    ...(input.derivedRegime === undefined ? {} : { derivedRegime: input.derivedRegime }),
    ...(input.assertedMode === undefined ? {} : { assertedMode: input.assertedMode }),
    ...(input.askingPermissionsFacet === undefined ? {} : { askingPermissionsFacet: input.askingPermissionsFacet }),
    ...(input.initialBindingFields === undefined ? {} : { initialBindingFields: input.initialBindingFields }),
  })
  return {
    kind: "minted" as const,
    sent: minted.sent,
    prior: minted.prior,
    effectiveModel: minted.effectiveModel,
    text: minted.text,
    plan: prepared.plan,
    sourceMessageID: prepared.sourceMessageID,
    prefetchedCreationPolicy: prepared.prefetchedCreationPolicy,
  }
}
