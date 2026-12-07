import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import { readAuthState } from "../harness-auth-state"
import type { readConsumedStamp } from "../native-inputs"
import { resolveCrossOsEnv } from "../../cross-os-platform"
import {
  classifyPrimaryAgentTransition,
  evaluateVendorPlanModeStage,
  isPlanAgentScope,
  modeCandidateList,
} from "../../core/mode-policy"
import { evaluateGovernedArtifactUpgrade } from "../../core/artifact-upgrade"
import {
  type NativeRoleScope,
  type NativeSessionParentage,
  admittedClassRestrictionFlags,
  classesRequiringAskMediation,
  classifyScopeRoleTransition,
  foreignPermissionFloor,
  effectiveEditRule,
  decideScopeAdmission,
  effectiveIntentRestrictions,
  harnessPolicyAdmission,
} from "../../core/permission-policy"
import { deriveAskingPosture } from "../../harness-profile"
import type { CanonicalHarnessSession, OwnedTrajectoryBinding, SessionBinding } from "../provider-types"
import {
  governedArtifactRefusalMessage,
  harnessPolicyEvidenceFor,
  observedServingVersion,
  resolveAdmissionCoverage,
  resolvePinnedArtifactLaunch,
  safeRealPathOf,
  TrajectoryAdmissionRefusal,
} from "./engine-policy"
import { bridgeCatalogNow, hasSameProviderCustomAgents, isBridgeEnabled } from "./bridge-grants"
import { journal } from "./journal"
import { interruptible, refusalStream } from "./language-stream"
import { buildScopedCoverage, type PermissionsFacetAssertion } from "./mode-settings"
import type { ProviderRuntime } from "./state"

export const admitPermissionScope = async (runtime: ProviderRuntime, input: {
  readonly stampRead: Extract<ReturnType<typeof readConsumedStamp>, { kind: "ok" }>
  readonly childSessionID: string
  readonly signal: AbortSignal
  readonly bound: SessionBinding | undefined
  readonly switchCause?: "harness" | "model" | "compaction" | "mode" | "role-tightened"
  readonly parentage?: NativeSessionParentage
  readonly release: () => void
  readonly stageActingAgent?: boolean
}) => {
  const { stampRead, childSessionID, signal, bound, release } = input
  // MH-27 (ADR-009 Q1): the scoped-role enforce-or-refuse gate —
  // runs before ANY foreign engine spawn, session/new, session/load
  // (including ambiguous-binding reconcile probes), delegated-mode
  // assertion, or task prompt. The role identity is this request's own
  // stamped agent, read fresh every admission (abort-aware, so a
  // cancelled call cannot queue a stale scope verdict); the verdict is
  // unrestricted (existing delegated path), covered (frozen scope +
  // `onForeignEffect` armed), or a refusal naming the role, the
  // uncovered classes, and the evidence gap. A bound child's frozen
  // `scopePolicy` is the ceiling: a tightened read refuses WITHOUT
  // cancelling, resetting, or re-scoping the bound trajectory — no
  // binding write, no foreign call, no bypass assertion.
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
  const recordedAuth = await interruptible(readAuthState(runtime.options.storage, runtime.options.profile.id).catch(() => undefined), signal)
  if (recordedAuth !== undefined && recordedAuth.authEpoch > runtime.knownAuthEpoch) {
    runtime.knownAuthEpoch = recordedAuth.authEpoch
    if (runtime.session !== undefined && runtime.boundAuthEpoch < runtime.knownAuthEpoch) {
      runtime.pendingAuthRecycle = true
    }
  }

  // REQ-NBR-27: the bridge authority is computed once per send from the
  // option plus the reconciled record — an existing record must already
  // carry the durable grant; a fresh bind claims it only because
  // `mintBridgeGrant` runs inside this same send before `session/prompt`
  // (a mint failure aborts the send, fail-closed). The option alone mints
  // nothing: disabled declares no channel even on a grant-bearing record.
  // REQ-NDEL-06 2026-11-12: the derived delegated mode reads the
  // effective `edit` rule of the policy this admission will run under —
  // the bound frozen ceiling on a continuation, the fresh read otherwise.
  const ownedBound: OwnedTrajectoryBinding | undefined =
    bound !== undefined && isOwnedTrajectoryBinding(bound) ? bound : undefined
  const admissionFloor = foreignPermissionFloor(runtime.options.cwd, runtime.crossOsEnv.platform)
  const modeTransition = classifyPrimaryAgentTransition(ownedBound?.scopePolicy, scope)
  const modeSwitch = input.parentage?.kind !== "child" && modeTransition.kind !== "same-role"
  const resetRootOnSwitch =
    input.parentage?.kind !== "child" &&
    (input.switchCause === "compaction" || input.switchCause === "model")
  const effectiveFrozen = resetRootOnSwitch ? undefined : ownedBound?.scopePolicy
  const freshIntent =
    scope.kind === "resolved"
      ? { posture: "resolved" as const, agent: scope.agent, rules: scope.rules }
      : { posture: "unestablished" as const }
  const governingIntent =
    !modeSwitch && effectiveFrozen !== undefined
      ? effectiveFrozen
      : freshIntent
  const isChildRoleChange =
    input.parentage?.kind === "child" &&
    effectiveFrozen?.posture === "resolved" &&
    scope.kind === "resolved" &&
    effectiveFrozen.agent !== scope.agent
  const isChildCandidateTightening =
    isChildRoleChange &&
    effectiveFrozen !== undefined &&
    scope.kind === "resolved" &&
    classifyScopeRoleTransition(
      effectiveFrozen,
      { posture: "resolved", agent: scope.agent, rules: scope.rules, denied: [], complete: scope.complete !== false },
      admissionFloor,
    ) === "tightened"
  const liveCatalog =
    bound !== undefined && input.switchCause === undefined && runtime.attached.has(bound.foreignSessionID)
      ? runtime.sessionCatalogs.get(bound.foreignSessionID)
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
      }
    | {
        readonly kind: "ok"
        readonly isPlanTarget: boolean
        readonly assertedMode: string
        readonly modeCandidates: readonly string[]
        readonly derivedRegime: "delegated" | "asking" | "plan"
        readonly derivation: ReturnType<typeof effectiveEditRule> & { readonly policy: "frozen" | "fresh" }
        readonly askingPermissionsFacet?: PermissionsFacetAssertion
      }
  const resolveIntentMode = (
    intent: { readonly posture: "resolved"; readonly agent: string; readonly rules: readonly import("../../core/permission-policy").NativePermissionRule[] } | { readonly posture: "unestablished" },
    availableModes: readonly string[] | undefined,
    policyTag: "frozen" | "fresh",
  ): ResolvedIntentMode => {
    const targetPlan = isPlanAgentScope(intent)
    const editRule = effectiveEditRule(intent, admissionFloor)
    const derivation = { ...editRule, policy: policyTag } as const
    if (targetPlan) {
      const planStage = evaluateVendorPlanModeStage({
        harness: runtime.options.profile.id,
        planMode: runtime.options.profile.planMode,
        ...(runtime.options.profile.planModes === undefined ? {} : { planModes: runtime.options.profile.planModes }),
        permissionMediationAvailable: runtime.fsCapable && permissionMediationAvailable,
        ...(availableModes === undefined ? {} : { availableModeIds: availableModes }),
      })
      if (planStage.kind === "refused") {
        return {
          kind: "stopped",
          reason: planStage.reason,
          agent: scope.kind === "resolved" ? scope.agent : roleAgent,
          derivation,
          message: `native delegation: ${planStage.detail}`,
        }
      }
      return {
        kind: "ok",
        isPlanTarget: true,
        assertedMode: planStage.planMode,
        modeCandidates: modeCandidateList(runtime.options.profile.planMode, runtime.options.profile.planModes),
        derivedRegime: "plan",
        derivation,
      }
    }
    const askClasses =
      intent.posture === "resolved"
        ? classesRequiringAskMediation(admittedClassRestrictionFlags(intent.rules, admissionFloor))
        : []
    const derivedMode = scope.kind === "unknown"
      ? deriveAskingPosture({ edit: "allow", askClasses: [], permissionMediationAvailable: false, profile: runtime.options.profile })
      : deriveAskingPosture({ edit: editRule.edit, askClasses, permissionMediationAvailable, profile: runtime.options.profile })
    if (derivedMode.kind === "refuse") {
      const agent = scope.kind === "resolved" ? scope.agent : roleAgent
      return {
        kind: "stopped",
        reason: derivedMode.reason,
        agent,
        derivation,
        message:
          `native delegation: role "${agent}" asks for edits (${derivation.source}) but ${runtime.options.profile.id} has no asking mode — ` +
          `refused before any foreign work, mode assertion or session/prompt rather than auto-approving edits under ${runtime.options.profile.delegatedMode}`,
      }
    }
    return {
      kind: "ok",
      isPlanTarget: false,
      assertedMode: derivedMode.mode,
      modeCandidates: derivedMode.modeCandidates,
      derivedRegime: derivedMode.regime,
      derivation,
      ...(derivedMode.permissionsFacet === undefined ? {} : { askingPermissionsFacet: derivedMode.permissionsFacet }),
    }
  }
  const initialMode = resolveIntentMode(
    isChildCandidateTightening ? freshIntent : governingIntent,
    isChildCandidateTightening ? undefined : liveAvailableModes,
    isChildCandidateTightening || modeSwitch || effectiveFrozen === undefined ? "fresh" : "frozen",
  )
  if (initialMode.kind === "stopped") {
    release()
    journal(runtime, { event: "refused", reason: initialMode.reason, session: childSessionID, agent: initialMode.agent, denied: ["edit"], uncovered: ["edit"], mode_derivation: initialMode.derivation })
    return { kind: "stopped" as const, result: { stream: refusalStream(new Error(initialMode.message)) } }
  }
  let isPlanTarget = initialMode.isPlanTarget
  let assertedMode = initialMode.assertedMode
  let modeCandidates = initialMode.modeCandidates
  let derivedRegime: "delegated" | "asking" | "plan" = initialMode.derivedRegime
  let askingPermissionsFacet = initialMode.askingPermissionsFacet
  const modeDerivation = initialMode.derivation
  const liveBridgeCatalog =
    isBridgeEnabled(runtime.options.bridge) && runtime.options.bridgeCatalog !== undefined
      ? await interruptible(bridgeCatalogNow(runtime, childSessionID), signal)
      : undefined
  const autoBridgeReady =
    runtime.options.bridge === "same-provider-auto"
      ? ownedBound !== undefined
        ? ownedBound.bridge?.enabled === true &&
          (liveBridgeCatalog === undefined || hasSameProviderCustomAgents(liveBridgeCatalog, runtime.options.profile))
        : hasSameProviderCustomAgents(
            liveBridgeCatalog ?? { profiles: [], tools: [] },
            runtime.options.profile,
          )
      : false
  const makeScopedCoverage = (
    planTarget: boolean,
    regime: "delegated" | "asking" | "plan",
    mode: string,
    availableModes: readonly string[] | undefined,
    permissionsFacet: PermissionsFacetAssertion | undefined,
  ) =>
    buildScopedCoverage(runtime, {
      planTarget,
      regime,
      mode,
      availableModes,
      liveCatalog,
      permissionsFacet,
      autoBridgeReady,
      grantEnabled: ownedBound === undefined || ownedBound.bridge?.enabled === true,
    })
  let scopedCoverage = makeScopedCoverage(
    isPlanTarget,
    derivedRegime,
    assertedMode,
    isChildCandidateTightening ? undefined : liveAvailableModes,
    askingPermissionsFacet,
  )
  const pinnedLaunch =
    ownedBound !== undefined && input.switchCause === undefined
      ? resolvePinnedArtifactLaunch(runtime, ownedBound.harnessPolicy)
      : undefined
  // ADR-15D: mirror `server.ts` (`syncAccountLaunchCache`) — a signed-out
  // document must not leak its stale active account into a fresh spawn.
  const activeAuthAccountId = recordedAuth?.state === "signed-in" ? recordedAuth.activeAccountId : undefined
  const requestedAccountId =
    ownedBound !== undefined &&
    input.switchCause === undefined &&
    ownedBound.harness === runtime.options.profile.id
      ? ownedBound.accountId
      : activeAuthAccountId
  let coverageResult: ReturnType<typeof resolveAdmissionCoverage>
  try {
    coverageResult = resolveAdmissionCoverage(runtime, pinnedLaunch, requestedAccountId)
  } catch (error) {
    if (error instanceof TrajectoryAdmissionRefusal) {
      journal(runtime, {
        event: "refused",
        reason: error.reason ?? "busy-pinned-engine",
        session: childSessionID,
      })
    }
    throw error
  }
  let { preparedLaunch, effectiveCoverage } = coverageResult
  const verdict = decideScopeAdmission({
    floor: admissionFloor,
    scope,
    frozen: effectiveFrozen,
    coverage: scopedCoverage(effectiveCoverage),
    delegatedMode: assertedMode,
    harness: runtime.options.profile.id,
    ...(input.parentage === undefined ? {} : { parentage: input.parentage.kind }),
  })
  if (verdict.kind === "refuse") {
    release()
    journal(runtime, {
      event: "refused",
      reason: verdict.reason,
      session: childSessionID,
      agent: verdict.agent,
      denied: verdict.denied,
      uncovered: verdict.uncovered,
    })
    return { kind: "stopped" as const, result: { stream: refusalStream(new Error(verdict.message)) } }
  }
  const rotateForTightenedRole = verdict.kind === "rotate-for-tightened-role"
  let effectivePinnedLaunch = pinnedLaunch
  let effectiveRequestedAccountId = requestedAccountId
  let effectiveModeDerivation = modeDerivation
  let effectiveIntent = governingIntent
  if (rotateForTightenedRole) {
    effectiveIntent = freshIntent
    const rotatedMode = resolveIntentMode(effectiveIntent, undefined, "fresh")
    if (rotatedMode.kind === "stopped") {
      release()
      journal(runtime, { event: "refused", reason: rotatedMode.reason, session: childSessionID, agent: rotatedMode.agent, denied: ["edit"], uncovered: ["edit"], mode_derivation: rotatedMode.derivation })
      return { kind: "stopped" as const, result: { stream: refusalStream(new Error(rotatedMode.message)) } }
    }
    isPlanTarget = rotatedMode.isPlanTarget
    assertedMode = rotatedMode.assertedMode
    modeCandidates = rotatedMode.modeCandidates
    derivedRegime = rotatedMode.derivedRegime
    askingPermissionsFacet = rotatedMode.askingPermissionsFacet
    effectiveModeDerivation = rotatedMode.derivation
    scopedCoverage = makeScopedCoverage(isPlanTarget, derivedRegime, assertedMode, undefined, askingPermissionsFacet)
    effectivePinnedLaunch = undefined
    effectiveRequestedAccountId = activeAuthAccountId
    if (pinnedLaunch !== undefined || requestedAccountId !== activeAuthAccountId) {
      const rotatedCoverage = resolveAdmissionCoverage(runtime, undefined, activeAuthAccountId)
      preparedLaunch = rotatedCoverage.preparedLaunch
      effectiveCoverage = rotatedCoverage.effectiveCoverage
    }
    journal(runtime, {
      event: "role-tightened-rotate",
      session: childSessionID,
      agent: roleAgent,
      newlyRestricted: verdict.newlyRestricted,
    })
  }
  const admittedPolicy = verdict.policy
  // Decision 155: the effective intent inventory gates the vendor-owned
  // path. Explicit restrictions that survive shadowing but not the floor's
  // class allowance have no pre-action boundary; a matching qualification
  // record must refuse rather than let the vendor policy or a mode write
  // stand in for them. Proven restrictions take the legacy asserted path.
  const restrictionInventory = effectiveIntentRestrictions(effectiveIntent, admissionFloor)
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
        platform: resolveCrossOsEnv().platform,
      })
      if (upgradeVerdict.kind !== "unchanged" && upgradeVerdict.kind !== "same-path-upgrade") {
        journal(runtime, {
          event: "refused",
          reason: "artifact-identity-drift",
          session: childSessionID,
          denied: [],
          uncovered: [],
        })
        throw new TrajectoryAdmissionRefusal(
          governedArtifactRefusalMessage(runtime.options.profile.id, effectivePin.acpBinary.path, upgradeVerdict),
          "artifact-identity-drift",
        )
      }
      if (upgradeVerdict.kind === "same-path-upgrade") {
        upgradedFromSha = upgradeVerdict.previousSha256
        effectivePin = {
          ...effectivePin,
          acpBinary: servingEngine.provenance.identity,
          ...(servingVersion === undefined ? {} : { version: servingVersion }),
        }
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
      isPlanTarget &&
      gate.kind === "legacy" &&
      runtime.options.profile.harnessOwnedPolicy === true &&
      runtime.options.profile.planMode !== undefined &&
      runtime.fsCapable &&
      runtime.options.permissionBridge !== undefined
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
    if (gate.kind !== "refuse") {
      if (upgradedFromSha !== undefined && servingEngine.provenance?.identity !== undefined) {
        journal(runtime, {
          event: "harness-policy-upgraded",
          session: childSessionID,
          harness: runtime.options.profile.id,
          realpath: servingEngine.provenance.identity.realpath,
          fromSha256: upgradedFromSha,
          toSha256: servingEngine.provenance.identity.sha256,
        })
      }
      return gate.kind === "harness-owned"
    }
    journal(runtime, {
      event: "refused",
      reason: gate.reason,
      session: childSessionID,
      denied: [],
      uncovered: [],
    })
    throw new TrajectoryAdmissionRefusal(gate.message, "scope-refused")
  }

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

  return {
    kind: "ready" as const,
    roleAgent,
    scope,
    assertedMode,
    modeCandidates,
    derivedRegime,
    ...(askingPermissionsFacet === undefined ? {} : { askingPermissionsFacet }),
    modeDerivation: effectiveModeDerivation,
    scopedCoverage,
    preparedLaunch,
    pinnedLaunch: effectivePinnedLaunch,
    requestedAccountId: effectiveRequestedAccountId,
    admittedPolicy,
    verifyServingPolicy,
    qualifiesUnrestrictedPin,
    rotateForTightenedRole,
  }
}
