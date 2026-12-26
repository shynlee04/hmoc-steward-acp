import { evaluateGovernedArtifactUpgrade } from "../../core/artifact-upgrade"
import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import { type readConsumedStamp, planSeed } from "../native-inputs"
import { systemPromptModeFor } from "../../harnesses/v1-session"
import type { SwitchVerdict } from "../native-switch"
import type { AdmittedPermissionModeSelection } from "../../core/mode-policy"
import { assertNever, type NativeScopePolicy, type NativeSessionParentage } from "../../core/permission-policy"
import { observedServingVersion, safeRealPathOf } from "./engine-policy"
import type { CanonicalHarnessSession, NativeCreationPolicy, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { AdmissionBindingCursor, connectAdmissionEngine } from "./admission-engine"
import { appendSeedBridgeResults, prepareAdmissionSeed } from "./admission-inputs"
import { mintFreshTrajectory } from "./admission-mint"
import type { TrajectorySwitchCause } from "./admission-switch"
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
  options?: {
    readonly qualifiesPlanUpgrade?: (servingEngine: Pick<CanonicalHarnessSession, "provenance">) => boolean
  },
): OwnedTrajectoryBinding["harnessPolicy"] => {
  const planEligible = options?.qualifiesPlanUpgrade?.(serving.session) ?? false
  if (bound.harnessPolicy === undefined || (!serving.harnessOwnedPolicy && !planEligible)) return undefined
  const servingIdentity = serving.session.provenance?.identity
  if (servingIdentity === undefined || runtime.options.prepareEngine === undefined) return bound.harnessPolicy
  // A different runner-selected package is a different serving artifact even
  // when the runner bytes are identical — never upgrade the pin across it.
  const servingPackage = serving.session.provenance?.package
  if ((bound.harnessPolicy.package ?? null) !== (servingPackage ?? null)) {
    return bound.harnessPolicy
  }
  const resolvedPathRealpath = safeRealPathOf(bound.harnessPolicy.acpBinary.path)
  const servingVersion = observedServingVersion(serving.session)
  const upgradeVerdict = evaluateGovernedArtifactUpgrade({
    pinned: { ...bound.harnessPolicy.acpBinary, ...(bound.harnessPolicy.version === undefined ? {} : { version: bound.harnessPolicy.version }) },
    ...(resolvedPathRealpath === undefined ? {} : { resolvedPathRealpath }),
    serving: { ...servingIdentity, ...(servingVersion === undefined ? {} : { version: servingVersion }) },
    platform: runtime.crossOsEnv.platform,
  })
  switch (upgradeVerdict.kind) {
    case "same-path-upgrade":
    case "managed-cellar-upgrade": {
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
    case "unchanged":
    case "path-swap":
    case "dependency-changed":
    case "version-downgrade":
    case "unverified-version-change":
    case "pending-version-verification":
    case "major-upgrade-requires-requalify":
    case "same-version-hash-mismatch":
      return bound.harnessPolicy
    default:
      return assertNever(upgradeVerdict)
  }
}

export const mintFreshTrajectoryPipeline = async (
  runtime: ProviderRuntime,
  input: {
    readonly bound: SessionBinding | undefined
    readonly parentage: Exclude<NativeSessionParentage, { kind: "unknown" }>
    readonly isSwitch: boolean
    readonly switchCause: TrajectorySwitchCause | undefined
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
    readonly qualifiesPlanUpgrade?: (servingEngine: Pick<CanonicalHarnessSession, "provenance">) => boolean
    readonly permissionSelection: AdmittedPermissionModeSelection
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
  const sessionPromptViaMeta = runtime.options.profile.dialect.sessionSystemPromptMeta !== undefined
  const topLevelSystemPrompt =
    !sessionPromptViaMeta &&
    systemPromptModeFor(input.serving.session.capabilities?.initialized) !== undefined
  let prepared = input.alreadyPrepared
  const preservedBridgeCalls = input.preservedBridgeCalls ?? prepared?.plan.bridgeCalls
  const finalizeSeed = async (
    initialPlan: Extract<ReturnType<typeof planSeed>, { kind: "deliver" }>,
    initialText: string,
    prefetchedCreationPolicy: FreshMintPrepared["prefetchedCreationPolicy"],
  ) => {
    const seedPrep = await prepareAdmissionSeed(runtime, {
      freshTrajectory: true,
      ...(topLevelSystemPrompt ? { systemPromptViaTopLevel: true } : {}),
      ...(prefetchedCreationPolicy === undefined ? {} : { prefetchedCreationPolicy }),
      bound: input.bound,
      ...(input.serving.accountId === undefined ? {} : { activeAuthAccountId: input.serving.accountId }),
      key: input.key,
      childSessionID: input.childSessionID,
      requestTag: input.requestTag,
      parentage: input.parentage,
      explicitModel: input.explicitModel,
      plan: initialPlan,
      ...(preservedBridgeCalls === undefined ? {} : { preservedBridgeCalls }),
      stampRead: input.stampRead,
      call: input.call,
      text: initialText,
      switchVerdict: input.switchVerdict,
      requestedModel: input.requestedModel,
      release: input.release,
    })
    if (seedPrep.kind === "stopped") return seedPrep
    const operatorSection = seedPrep.operatorSection ?? prepared?.operatorSection
    return {
      kind: "ready" as const,
      prepared: {
        plan: seedPrep.plan,
        text: seedPrep.text,
        sourceMessageID:
          seedPrep.plan.consumedInputs.at(-1) ??
          input.stampRead.stamp.rows.at(-1)?.id ??
          `msg_${input.childSessionID}`,
        prefetchedCreationPolicy: seedPrep.prefetchedCreationPolicy,
        operatorSection,
        roleSystemText: seedPrep.roleSystemText,
      },
    }
  }
  if (prepared === undefined || topLevelSystemPrompt) {
    const ownedBound = input.bound !== undefined && isOwnedTrajectoryBinding(input.bound) ? input.bound : undefined
    const rawSeed = planSeed({
      stamp: input.stampRead.stamp,
      prompt: promptProjection(input.call.prompt, { preserveCodeMode: input.stampRead.stamp.preserveCodeMode }),
      priorCursor: input.bound?.consumedInputs ?? [],
      ...(ownedBound?.inputDispositions === undefined ? {} : { dispositions: ownedBound.inputDispositions }),
      ...(ownedBound?.replayableCancelledInputs === undefined ? {} : { replayableCancelledInputs: ownedBound.replayableCancelledInputs }),
      requireHistory: input.bound !== undefined,
      roleDeliveredViaSessionMeta: sessionPromptViaMeta || topLevelSystemPrompt,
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
      ...(preservedBridgeCalls === undefined ? {} : { preservedBridgeCalls }),
    })
    const finalized = await finalizeSeed(seededPlan, seededPlan.text, prepared?.prefetchedCreationPolicy)
    if (finalized.kind === "stopped") return finalized
    prepared = finalized.prepared
  } else if (!sessionPromptViaMeta) {
    const finalized = await finalizeSeed(prepared.plan, prepared.text, prepared.prefetchedCreationPolicy)
    if (finalized.kind === "stopped") return finalized
    prepared = finalized.prepared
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
    ...(input.qualifiesPlanUpgrade === undefined ? {} : { qualifiesPlanUpgrade: input.qualifiesPlanUpgrade }),
    permissionSelection: input.permissionSelection,
    ...(input.initialBindingFields === undefined ? {} : { initialBindingFields: input.initialBindingFields }),
  })
  return {
    kind: "minted" as const,
    sent: minted.sent,
    prior: minted.prior,
    effectiveModel: minted.effectiveModel,
    text: minted.text,
    plan: minted.replayedInputs === undefined ? prepared.plan : { ...prepared.plan, replayedInputs: minted.replayedInputs },
    sourceMessageID: prepared.sourceMessageID,
    prefetchedCreationPolicy: prepared.prefetchedCreationPolicy,
    ...(minted.harnessPolicyUpgrade === undefined ? {} : { harnessPolicyUpgrade: minted.harnessPolicyUpgrade }),
  }
}
