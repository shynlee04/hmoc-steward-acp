import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import { readAuthState, resolveActiveAuthAccountId, type AuthStateDocument } from "../harness-auth-state"
import type { readConsumedStamp } from "../native-inputs"
import {
  classifyPrimaryAgentTransition,
  selectPermissionMode,
  type AdmittedPermissionModeSelection,
} from "../../core/mode-policy"
import { evaluateGovernedArtifactUpgrade } from "../../core/artifact-upgrade"
import { tightenedScopeClasses, type ClassRestrictionFlags } from "../../core/permission-coverage"
import {
  type NativePermissionRule,
  type NativeRoleScope,
  type NativeSessionParentage,
  admittedClassRestrictionFlags,
  assertNever,
  classifyScopeRoleTransition,
  foreignPermissionFloor,
  effectiveEditRule,
  decideScopeAdmission,
  explicitClassRestrictionFlags,
  effectiveIntentRestrictions,
  harnessPolicyAdmission,
} from "../../core/permission-policy"
import { askingRefusalMessage } from "../../harness-profile"
import { ALL_PROTECTED_ANCHORS } from "../../harnesses/registry"
import type { CanonicalHarnessSession, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import type { TrajectorySwitchCause } from "./admission-switch"
import {
  governedArtifactRefusalMessage,
  harnessPolicyEvidenceFor,
  observedServingVersion,
  resolveAdmissionCoverage,
  resolvePinnedArtifactLaunch,
  runtimeRouteInputsFor,
  safeRealPathOf,
  TrajectoryAdmissionRefusal,
} from "./engine-policy"
import { bridgeCatalogNow, hasSameProviderCustomAgents, isBridgeEnabled } from "./bridge-grants"
import { journal } from "./journal"
import { interruptible, refusalStream } from "./language-stream"
import { buildScopedCoverage } from "./mode-settings"
import type { ProviderRuntime } from "./state"

export const admitPermissionScope = async (runtime: ProviderRuntime, input: {
  readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly childSessionID: string
  readonly signal: AbortSignal
  readonly bound: SessionBinding | undefined
  readonly switchCause?: TrajectorySwitchCause
  readonly parentage?: NativeSessionParentage
  readonly recordedAuth?: AuthStateDocument
  readonly release: () => void
  readonly stageActingAgent?: boolean
}) => {
  const { stampRead, childSessionID, signal, bound, release } = input
  // MH-27: enforce-or-refuse before any foreign engine/session/mode/prompt
  // effect; a bound child's frozen scopePolicy remains its non-broadening ceiling.
  const roleAgent = stampRead.stamp.role.agent
  if (input.stageActingAgent !== false) runtime.actingAgents.set(childSessionID, roleAgent)
  const scope: NativeRoleScope =
    runtime.options.roleScope === undefined
      ? { kind: "unestablished" }
      : await interruptible(
        runtime.options
          .roleScope({ sessionID: childSessionID, agentID: roleAgent })
          .catch(
            (error: unknown): NativeRoleScope => ({
              kind: "unknown",
              agent: roleAgent,
              reason: `role scope read failed: ${error instanceof Error ? error.message : String(error)}`,
            }),
          ),
        signal,
      )
  const recordedAuth = input.recordedAuth ?? await interruptible(readAuthState(runtime.options.storage, runtime.options.profile.id).catch(() => undefined), signal)
  if (recordedAuth !== undefined && recordedAuth.authEpoch > runtime.knownAuthEpoch) {
    runtime.knownAuthEpoch = recordedAuth.authEpoch
    runtime.enginePool.markAllStaleForAuthEpoch(runtime.knownAuthEpoch)
  }

  const ownedBound: OwnedTrajectoryBinding | undefined =
    bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const admissionFloor = foreignPermissionFloor(runtime.options.cwd, runtime.crossOsEnv.platform, ALL_PROTECTED_ANCHORS)
  const modeTransition = classifyPrimaryAgentTransition(ownedBound?.scopePolicy, scope)
  const modeSwitch = input.parentage?.kind !== "child" && modeTransition.kind !== "same-role"
  const resetRootOnSwitch =
    input.parentage?.kind !== "child" &&
    (input.switchCause === "compaction" || input.switchCause === "model" || input.switchCause === "account-switch")
  const effectiveFrozen = resetRootOnSwitch ? undefined : ownedBound?.scopePolicy
  const freshIntent =
    scope.kind === "resolved"
      ? { posture: "resolved" as const, agent: scope.agent, rules: scope.rules }
      : { posture: "unestablished" as const }
  const governingIntent =
    !modeSwitch && effectiveFrozen !== undefined
      ? effectiveFrozen
      : freshIntent
  const isBoundChildResolved =
    input.parentage?.kind === "child" &&
    effectiveFrozen?.posture === "resolved" &&
    scope.kind === "resolved"
  const freshCandidatePolicy =
    scope.kind === "resolved"
      ? { posture: "resolved" as const, agent: scope.agent, rules: scope.rules, denied: [], complete: scope.complete !== false }
      : undefined
  const isCandidateTightening =
    !modeSwitch &&
    effectiveFrozen !== undefined &&
    freshCandidatePolicy !== undefined &&
    (isBoundChildResolved
      ? classifyScopeRoleTransition(effectiveFrozen, freshCandidatePolicy, admissionFloor) === "tightened"
      : tightenedScopeClasses(effectiveFrozen, freshCandidatePolicy, admissionFloor).length > 0)
  const liveCatalog =
    ownedBound !== undefined && input.switchCause === undefined && runtime.isForeignAttached(ownedBound.accountId, ownedBound.foreignSessionID, true)
      ? runtime.sessionCatalogs.getFor(ownedBound.accountId, ownedBound.foreignSessionID)
      : undefined
  const liveAvailableModes = liveCatalog?.mode?.availableModeIds
  const permissionMediationAvailable = runtime.options.permissionBridge !== undefined
  type ResolvedIntentMode =
    | {
        readonly kind: "stopped"
        readonly reason: string
        readonly agent: string
        readonly derivation: ReturnType<typeof effectiveEditRule> & { readonly policy: "frozen" | "fresh" }
        readonly message: string
        readonly offending: readonly string[]
      }
    | {
        readonly kind: "ok"
        readonly selection: AdmittedPermissionModeSelection
        readonly derivation: ReturnType<typeof effectiveEditRule> & { readonly policy: "frozen" | "fresh" }
      }
  const sameHarnessBound =
    ownedBound !== undefined &&
    input.switchCause === undefined &&
    ownedBound.harness === runtime.options.profile.id
      ? ownedBound
      : undefined
  const grantEnabled = sameHarnessBound === undefined || sameHarnessBound.bridge?.enabled === true
  let liveBridgeCatalogLoaded = false
  let liveBridgeCatalog: Awaited<ReturnType<typeof bridgeCatalogNow>> | undefined
  const ensureLiveBridgeCatalog = async () => {
    if (liveBridgeCatalogLoaded) return liveBridgeCatalog
    liveBridgeCatalogLoaded = true
    if (isBridgeEnabled(runtime.options.bridge) && runtime.options.bridgeCatalog !== undefined) {
      liveBridgeCatalog = await interruptible(bridgeCatalogNow(runtime, childSessionID), signal)
    }
    return liveBridgeCatalog
  }
  const computeAutoBridgeReady = (catalog: typeof liveBridgeCatalog): boolean =>
    runtime.options.bridge === "same-provider-auto" &&
    grantEnabled &&
    hasSameProviderCustomAgents(catalog ?? { profiles: [], tools: [] }, runtime.options.profile)
  const bridgeSubagentCoveredFor = (autoReady: boolean): boolean =>
    (runtime.options.bridge === true || runtime.options.bridge === "same-provider" || autoReady) &&
    grantEnabled
  const resolveIntentMode = (
    intent:
      | { readonly posture: "resolved"; readonly agent: string; readonly rules: readonly NativePermissionRule[] }
      | { readonly posture: "unestablished" },
    availableModes: readonly string[] | undefined,
    policyTag: "frozen" | "fresh",
    bridgeSubagentCovered: boolean,
  ): ResolvedIntentMode => {
    const editRule = effectiveEditRule(intent, admissionFloor)
    const derivation = { ...editRule, policy: policyTag } as const
    const admittedRestrictions = intent.posture === "resolved"
      ? admittedClassRestrictionFlags(intent.rules, admissionFloor)
      : new Map<string, ClassRestrictionFlags>()
    const explicitRestrictions = intent.posture === "resolved"
      ? explicitClassRestrictionFlags(intent.rules)
      : new Map<string, ClassRestrictionFlags>()
    const profile = runtime.options.profile
    const selection = selectPermissionMode({
      harness: profile.id,
      metadata: profile.permissionMetadata,
      delegatedMode: profile.delegatedMode,
      ...(profile.delegatedModes === undefined ? {} : { delegatedModes: profile.delegatedModes }),
      ...(profile.planMode === undefined ? {} : { planMode: profile.planMode }),
      ...(profile.planModes === undefined ? {} : { planModes: profile.planModes }),
      intent:
        scope.kind === "unknown"
          ? { posture: "unknown", agent: scope.agent }
          : intent.posture === "resolved"
            ? { posture: "resolved", agent: intent.agent }
            : { posture: "unestablished" },
      admittedRestrictions,
      explicitRestrictions,
      editRule: editRule.edit,
      permissionMediationAvailable,
      planCapacityAvailable: runtime.fsCapable && permissionMediationAvailable,
      ...(bridgeSubagentCovered ? { bridgeSubagentCovered: true } : {}),
      ...(availableModes === undefined ? {} : { availableModeIds: availableModes }),
    })
    if (selection.kind === "refuse") {
      const agent = scope.kind === "resolved" ? scope.agent : roleAgent
      const message =
        selection.category === "no-asking-mode"
          ? askingRefusalMessage(profile, selection.reason, agent, derivation.source, selection.offending)
          : `native delegation: ${selection.detail ?? selection.reason}`
      return { kind: "stopped", reason: selection.reason, agent, derivation, message, offending: selection.offending }
    }
    return { kind: "ok", selection, derivation }
  }
  const initialIntent = isCandidateTightening ? freshIntent : governingIntent
  const initialNeedsAutoBridgeProbe =
    runtime.options.bridge === "same-provider-auto" &&
    grantEnabled &&
    initialIntent.posture === "resolved" &&
    (admittedClassRestrictionFlags(initialIntent.rules, admissionFloor).get("subagent")?.hasAsk === true ||
      explicitClassRestrictionFlags(initialIntent.rules).get("subagent")?.hasAsk === true)
  if (initialNeedsAutoBridgeProbe) await ensureLiveBridgeCatalog()
  const initialMode = resolveIntentMode(
    initialIntent,
    isCandidateTightening ? undefined : liveAvailableModes,
    isCandidateTightening || modeSwitch || effectiveFrozen === undefined ? "fresh" : "frozen",
    bridgeSubagentCoveredFor(computeAutoBridgeReady(liveBridgeCatalog)),
  )
  if (initialMode.kind === "stopped") {
    release()
    journal(runtime, { event: "refused", reason: initialMode.reason, session: childSessionID, agent: initialMode.agent, denied: initialMode.offending, uncovered: initialMode.offending, mode_derivation: initialMode.derivation })
    return { kind: "stopped" as const, result: { stream: refusalStream(new Error(initialMode.message)) } }
  }
  let permissionSelection: AdmittedPermissionModeSelection = initialMode.selection
  const modeDerivation = initialMode.derivation
  await ensureLiveBridgeCatalog()
  const autoBridgeReady = computeAutoBridgeReady(liveBridgeCatalog)
  const makeScopedCoverage = (
    selection: AdmittedPermissionModeSelection,
    availableModes: readonly string[] | undefined,
  ) =>
    buildScopedCoverage(runtime, {
      selection,
      availableModes,
      liveCatalog,
      autoBridgeReady,
      grantEnabled,
    })
  let scopedCoverage = makeScopedCoverage(
    permissionSelection,
    isCandidateTightening ? undefined : liveAvailableModes,
  )
  const pinnedLaunch =
    ownedBound !== undefined && input.switchCause === undefined
      ? resolvePinnedArtifactLaunch(runtime, ownedBound.harnessPolicy)
      : undefined
  // ADR-15D + ADR-18C: resolve active account without leaking stale signed-out
  // state, while keeping pending-login/auth-failed accounts targeted.
  const activeAuthAccountId = resolveActiveAuthAccountId(recordedAuth)
  const requestedAccountId =
    ownedBound !== undefined &&
    input.switchCause === undefined &&
    ownedBound.harness === runtime.options.profile.id
      ? ownedBound.accountId
      : activeAuthAccountId
  const resolveCoverageOrJournal = (
    launch: ReturnType<typeof resolvePinnedArtifactLaunch>,
    accountId: string | undefined,
    intent: { readonly posture: "resolved"; readonly agent: string; readonly rules: readonly NativePermissionRule[] } | { readonly posture: "unestablished" },
    selection: AdmittedPermissionModeSelection,
    coverageFn: typeof scopedCoverage,
  ): ReturnType<typeof resolveAdmissionCoverage> => {
    try {
      const routeInputs = runtimeRouteInputsFor(runtime, intent.posture === "resolved" ? intent.rules : [], selection.mode, coverageFn, accountId)
      return resolveAdmissionCoverage(runtime, launch, accountId, childSessionID, routeInputs)
    } catch (error) {
      if (error instanceof TrajectoryAdmissionRefusal) {
        journal(runtime, { event: "refused", reason: error.reason ?? "busy-pinned-engine", session: childSessionID })
      }
      throw error
    }
  }
  const refuseScope = (refused: Extract<ReturnType<typeof decideScopeAdmission>, { readonly kind: "refuse" }>) => {
    release()
    journal(runtime, {
      event: "refused", reason: refused.reason, session: childSessionID,
      agent: refused.agent, denied: refused.denied, uncovered: refused.uncovered,
    })
    return { kind: "stopped" as const, result: { stream: refusalStream(new Error(refused.message)) } }
  }
  let { preparedLaunch, effectiveCoverage } = resolveCoverageOrJournal(
    pinnedLaunch,
    requestedAccountId,
    initialIntent,
    permissionSelection,
    scopedCoverage,
  )
  const evaluateAdmission = (coverage: typeof effectiveCoverage) => decideScopeAdmission({
    floor: admissionFloor,
    scope,
    frozen: effectiveFrozen,
    coverage: scopedCoverage(coverage),
    delegatedMode: permissionSelection.mode,
    harness: runtime.options.profile.id,
    ...(input.parentage === undefined ? {} : { parentage: input.parentage.kind }),
  })
  const verdict = evaluateAdmission(effectiveCoverage)
  if (verdict.kind === "refuse") return refuseScope(verdict)
  const rotateForTightenedRole = verdict.kind === "rotate-for-tightened-role"
  let effectivePinnedLaunch = pinnedLaunch
  let effectiveRequestedAccountId = requestedAccountId
  let effectiveModeDerivation = modeDerivation
  let effectiveIntent = governingIntent
  let admittedPolicy = verdict.policy
  if (rotateForTightenedRole) {
    effectiveIntent = freshIntent
    const rotatedMode = resolveIntentMode(effectiveIntent, undefined, "fresh", bridgeSubagentCoveredFor(autoBridgeReady))
    if (rotatedMode.kind === "stopped") {
      release()
      journal(runtime, { event: "refused", reason: rotatedMode.reason, session: childSessionID, agent: rotatedMode.agent, denied: rotatedMode.offending, uncovered: rotatedMode.offending, mode_derivation: rotatedMode.derivation })
      return { kind: "stopped" as const, result: { stream: refusalStream(new Error(rotatedMode.message)) } }
    }
    permissionSelection = rotatedMode.selection
    effectiveModeDerivation = rotatedMode.derivation
    scopedCoverage = makeScopedCoverage(permissionSelection, undefined)
    effectivePinnedLaunch = undefined
    effectiveRequestedAccountId = activeAuthAccountId
    const rotatedCoverage = resolveCoverageOrJournal(
      undefined,
      activeAuthAccountId,
      effectiveIntent,
      permissionSelection,
      scopedCoverage,
    )
    preparedLaunch = rotatedCoverage.preparedLaunch
    effectiveCoverage = rotatedCoverage.effectiveCoverage
    const rotatedVerdict = evaluateAdmission(effectiveCoverage)
    if (rotatedVerdict.kind === "refuse") return refuseScope(rotatedVerdict)
    admittedPolicy = rotatedVerdict.policy
    journal(runtime, {
      event: "role-tightened-rotate",
      session: childSessionID,
      agent: roleAgent,
      newlyRestricted: verdict.newlyRestricted,
    })
  }
  // Decision 155: the effective intent inventory gates the vendor-owned
  // path. Explicit restrictions that survive shadowing but not the floor's
  // class allowance have no pre-action boundary; a matching qualification
  // record must refuse rather than let the vendor policy or a mode write
  // stand in for them. Proven restrictions take the legacy asserted path.
  const restrictionInventory = effectiveIntentRestrictions(effectiveIntent, admissionFloor)
  const qualifiesUnrestrictedPin = (servingEngine: Pick<CanonicalHarnessSession, "provenance">): boolean => {
    const gate = harnessPolicyAdmission({
      harness: runtime.options.profile.id,
      evidence: harnessPolicyEvidenceFor({
        profile: runtime.options.profile,
        declaredEvidence: runtime.options.harnessPolicyEvidence,
        explicitRestrictions: new Map(),
        servingEngine,
      }),
      engineStamp: servingEngine.provenance,
      target: { kind: "new" },
      explicitRestrictions: new Map(),
      admittedRestrictions: new Map(),
    })
    return gate.kind === "harness-owned"
  }
  const qualifiesPlanUpgrade = (servingEngine: Pick<CanonicalHarnessSession, "provenance">): boolean =>
    permissionSelection.kind === "plan" &&
    runtime.fsCapable &&
    runtime.options.permissionBridge !== undefined &&
    [...restrictionInventory.explicit.keys()].every((klass) => restrictionInventory.admitted.has(klass)) &&
    qualifiesUnrestrictedPin(servingEngine)

  const verifyServingPolicy = (servingEngine: CanonicalHarnessSession, binding: SessionBinding | undefined): boolean => {
    const ownedBinding: OwnedTrajectoryBinding | undefined =
      binding !== undefined && isOwnedTrajectoryBinding(binding) ? binding : undefined
    let effectivePin = ownedBinding?.harnessPolicy
    let upgradedFromSha: string | undefined
    if (
      effectivePin !== undefined &&
      runtime.options.prepareEngine !== undefined &&
      servingEngine.provenance?.identity !== undefined
    ) {
      const resolvedLinkRealpath = safeRealPathOf(effectivePin.acpBinary.path)
      const servingVersion = observedServingVersion(servingEngine)
      const upgradeVerdict = evaluateGovernedArtifactUpgrade({
        pinned: { ...effectivePin.acpBinary, ...(effectivePin.version === undefined ? {} : { version: effectivePin.version }) },
        ...(resolvedLinkRealpath === undefined ? {} : { resolvedPathRealpath: resolvedLinkRealpath }),
        serving: {
          ...servingEngine.provenance.identity,
          ...(servingVersion === undefined ? {} : { version: servingVersion }),
        },
        platform: runtime.crossOsEnv.platform,
      })
      switch (upgradeVerdict.kind) {
        case "unchanged":
          break
        case "same-path-upgrade":
        case "managed-cellar-upgrade":
          upgradedFromSha = upgradeVerdict.previousSha256
          effectivePin = {
            ...effectivePin,
            acpBinary: servingEngine.provenance.identity,
            ...(servingVersion === undefined ? {} : { version: servingVersion }),
          }
          break
        case "path-swap":
        case "dependency-changed":
        case "version-downgrade":
        case "unverified-version-change":
        case "pending-version-verification":
        case "major-upgrade-requires-requalify":
        case "same-version-hash-mismatch":
          journal(runtime, { event: "refused", reason: "artifact-identity-drift", session: childSessionID, denied: [], uncovered: [] })
          throw new TrajectoryAdmissionRefusal(
            governedArtifactRefusalMessage(runtime.options.profile.id, effectivePin.acpBinary.path, upgradeVerdict),
            "artifact-identity-drift",
          )
        default:
          assertNever(upgradeVerdict)
      }
    }
    const gate = harnessPolicyAdmission({
      harness: runtime.options.profile.id,
      evidence: harnessPolicyEvidenceFor({
        profile: runtime.options.profile,
        declaredEvidence: runtime.options.harnessPolicyEvidence,
        explicitRestrictions: restrictionInventory.explicit,
        servingEngine,
      }),
      engineStamp: servingEngine.provenance,
      target: binding === undefined ? { kind: "new" } : { kind: "binding", pin: effectivePin },
      explicitRestrictions: restrictionInventory.explicit,
      admittedRestrictions: restrictionInventory.admitted,
    })
    const planUpgradeEligible =
      upgradedFromSha !== undefined &&
      gate.kind === "legacy" &&
      qualifiesPlanUpgrade(servingEngine)
    if (upgradedFromSha !== undefined && gate.kind !== "harness-owned" && !planUpgradeEligible) {
      const reason = gate.kind === "refuse" ? gate.reason : "artifact-identity-drift"
      const message =
        gate.kind === "refuse"
          ? gate.message
          : `native delegation: ${runtime.options.profile.id} same-path binary upgrade cannot re-qualify harness-owned policy — refusing downgrade to legacy`
      journal(runtime, {
        event: "refused",
        reason,
        session: childSessionID,
        denied: [],
        uncovered: [],
      })
      throw new TrajectoryAdmissionRefusal(message, gate.kind === "refuse" ? "scope-refused" : "artifact-identity-drift")
    }
    // Never journal `harness-policy-upgraded` here: live capability checks and
    // binding persistence in `admission-send.ts` must succeed first.
    if (gate.kind !== "refuse") return gate.kind === "harness-owned"
    journal(runtime, {
      event: "refused",
      reason: gate.reason,
      session: childSessionID,
      denied: [],
      uncovered: [],
    })
    throw new TrajectoryAdmissionRefusal(gate.message, "scope-refused")
  }

  return {
    kind: "ready" as const,
    roleAgent,
    scope,
    permissionSelection,
    modeDerivation: effectiveModeDerivation,
    scopedCoverage,
    preparedLaunch,
    pinnedLaunch: effectivePinnedLaunch,
    requestedAccountId: effectiveRequestedAccountId,
    admittedPolicy,
    verifyServingPolicy,
    qualifiesPlanUpgrade,
    rotateForTightenedRole,
  }
}
