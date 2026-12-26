import { catalogBinaryStampEqual } from "../../acp-session-core"
import { isManagedCellarUpgradePath, readArtifactIdentity, realPathOf, type ArtifactIdentity } from "../../cross-os-platform"
import { artifactPathIdentity, evaluateGovernedArtifactUpgrade, type GovernedArtifactRefusalVerdict, type GovernedArtifactUpgradeVerdict } from "../../core/artifact-upgrade"
import {
  type ClassRestrictionFlags, type HarnessOwnedPolicyEvidence, type HarnessPolicyPin,
  type NativeRestrictionKind, type NativeForeignCoverage, type NativeRoleScope,
  assertNever, decideScopeAdmission, foreignPermissionFloor,
} from "../../core/permission-policy"
import { markPinnedArtifactLaunch, type PreparedEngineLaunch } from "../../engine-launch"
import { packageSpecFromArgv, packageVersionFromSpec, replacePackageSpecInArgv } from "../../launch-resolution"
import type { HarnessProfile } from "../../harness-profile-types"
import { ALL_PROTECTED_ANCHORS } from "../../harnesses/registry"
import type { CanonicalHarnessSession, NativeCreationLaunch, OwnedTrajectoryBinding } from "../provider-types"
import type { EnginePoolSlot } from "./engine-pool"
import { journal } from "./journal"
import { hasActiveSlotWork } from "./slot-liveness"
import type { ProviderRuntime } from "./state"

export type TrajectoryAdmissionRefusalReason =
  | "busy-account-engine"
  | "busy-pinned-engine"
  | "artifact-identity-drift"
  | "scope-refused"
  | "plan-mode-refused"

export interface HarnessPolicyUpgradeReceipt {
  readonly realpath: string
  readonly fromSha256: string
  readonly toSha256: string
}

export class TrajectoryAdmissionRefusal extends Error {
  readonly reason?: TrajectoryAdmissionRefusalReason
  constructor(message: string, reason?: TrajectoryAdmissionRefusalReason) {
    super(message)
    this.name = "TrajectoryAdmissionRefusal"
    if (reason !== undefined) this.reason = reason
  }
}

export const harnessPolicyEvidenceFor = (input: {
  readonly profile: HarnessProfile
  readonly declaredEvidence: HarnessOwnedPolicyEvidence | undefined
  readonly explicitRestrictions: ReadonlyMap<string, NativeRestrictionKind | ClassRestrictionFlags>
  readonly servingEngine: Pick<CanonicalHarnessSession, "provenance">
}): HarnessOwnedPolicyEvidence | undefined => {
  if (input.declaredEvidence !== undefined) return input.declaredEvidence
  if (input.profile.harnessOwnedPolicy !== true || input.explicitRestrictions.size > 0) return undefined
  const identity = input.servingEngine.provenance?.identity
  const pkg = input.servingEngine.provenance?.package
  return identity === undefined
    ? undefined
    : {
      harness: input.profile.id,
      acpBinary: identity,
      evidence: `profile-declared: ${input.profile.id} owns the permission policy of its selected executable`,
      ...(pkg === undefined ? {} : { package: pkg }),
    }
}

export const sameArtifactIdentity = (left: ArtifactIdentity | undefined, right: ArtifactIdentity | undefined, platform?: string): boolean => {
  if (left === undefined || right === undefined) return false
  const normalizePath = platform === undefined ? undefined : (value: string) => artifactPathIdentity(value, platform)
  return catalogBinaryStampEqual({ path: left.realpath, version: null, identity: left }, { path: right.realpath, version: null, identity: right }, normalizePath)
}

export const observedServingVersion = (session: Pick<CanonicalHarnessSession, "provenance" | "capabilities">): string | undefined => {
  const live = typeof session.capabilities.initialized?.agentInfo?.version === "string" ? session.capabilities.initialized.agentInfo.version.trim() : ""
  if (live.length > 0) return live
  const pinned = typeof session.provenance?.version === "string" ? session.provenance.version.trim() : ""
  return pinned.length > 0 ? pinned : undefined
}

export const safeRealPathOf = (filePath: string): string | undefined => {
  try { return realPathOf(filePath) } catch { return undefined }
}

// One message owner for every pre-spawn and post-handshake identity refusal:
// the verdict already names the change, the caller adds the pinned path so the
// refusal is attributable in the turn without a second classifier.
export const governedArtifactRefusalMessage = (
  profileID: string,
  pinPath: string,
  verdict: GovernedArtifactRefusalVerdict,
): string => {
  switch (verdict.kind) {
    case "path-swap":
      return `native delegation: ${profileID} pinned executable realpath changed from "${verdict.expectedRealpath}" to "${verdict.actualRealpath}" — refusing path swap`
    case "dependency-changed":
      return `native delegation: ${profileID} artifact changed at dependency of pinned "${pinPath}" — refusing foreign startup`
    case "version-downgrade":
      return `native delegation: ${profileID} serving artifact version "${verdict.servingVersion}" is a downgrade from pinned "${verdict.pinnedVersion}" — refusing downgrade`
    case "unverified-version-change": {
      const pinned = verdict.pinnedVersion === undefined ? "no recorded version" : `version "${verdict.pinnedVersion}"`
      const serving = verdict.servingVersion === undefined ? "no readable version" : `version "${verdict.servingVersion}"`
      return `native delegation: ${profileID} pinned artifact at "${pinPath}" has ${pinned} but the serving bytes report ${serving} — refusing unverified version change`
    }
    case "major-upgrade-requires-requalify":
      return `native delegation: ${profileID} serving artifact version "${verdict.servingVersion}" is a major-version bump from pinned "${verdict.pinnedVersion}" and requires fresh capability re-qualification — start a fresh session to requalify`
    case "same-version-hash-mismatch":
      return `native delegation: ${profileID} serving artifact bytes changed at "${pinPath}" while the version stays "${verdict.version}" — refusing unverified same-version change`
    case "pending-version-verification":
      return `native delegation: ${profileID} serving artifact bytes changed at "${pinPath}" from version "${verdict.previousVersion}" and the new version is still unverified — refusing unverified change`
    default:
      return assertNever(verdict)
  }
}

const refuseArtifactDrift = (
  runtime: ProviderRuntime,
  pinPath: string,
  verdict: GovernedArtifactRefusalVerdict,
): never => {
  journal(runtime, {
    event: "refused",
    reason: "artifact-identity-drift",
    harness: runtime.options.profile.id,
    path: pinPath,
  })
  throw new TrajectoryAdmissionRefusal(
    governedArtifactRefusalMessage(runtime.options.profile.id, pinPath, verdict),
    "artifact-identity-drift",
  )
}

const safeReadArtifactIdentity = (
  filePath: string,
  dependencies: readonly string[],
): ArtifactIdentity | undefined => {
  try {
    return readArtifactIdentity(filePath, dependencies)
  } catch {
    return undefined
  }
}

const checkPreSpawnUpgradeVerdict = (
  runtime: ProviderRuntime,
  pinPath: string,
  verdict: GovernedArtifactUpgradeVerdict,
): boolean => {
  switch (verdict.kind) {
    case "unchanged":
      return false
    case "same-path-upgrade":
    case "managed-cellar-upgrade":
    case "pending-version-verification":
      return true
    case "path-swap":
    case "dependency-changed":
    case "version-downgrade":
    case "unverified-version-change":
    case "major-upgrade-requires-requalify":
    case "same-version-hash-mismatch":
      return refuseArtifactDrift(runtime, pinPath, verdict)
    default:
      return assertNever(verdict)
  }
}

export const resolvePinnedArtifactLaunch = (
  runtime: ProviderRuntime,
  pin: HarnessPolicyPin | undefined,
): NativeCreationLaunch | undefined => {
  if (pin === undefined || pin.harness !== runtime.options.profile.id) return undefined
  let artifact = pin.acpBinary
  let artifactChanged = false
  let resolvedLinkRealpath: string | undefined
  const spec = runtime.options.profile.launch
  const platform = runtime.crossOsEnv.platform
  if (runtime.options.prepareEngine !== undefined) {
    const linkRealpath = safeRealPathOf(pin.acpBinary.path)
    resolvedLinkRealpath = linkRealpath
    const linkMoved =
      linkRealpath !== undefined &&
      artifactPathIdentity(linkRealpath, platform) !== artifactPathIdentity(pin.acpBinary.realpath, platform)
    if (linkMoved && isManagedCellarUpgradePath(pin.acpBinary.realpath, linkRealpath, platform) === undefined) {
      journal(runtime, {
        event: "refused",
        reason: "artifact-identity-drift",
        harness: runtime.options.profile.id,
        expectedRealpath: pin.acpBinary.realpath,
        actualRealpath: linkRealpath,
      })
      throw new TrajectoryAdmissionRefusal(
        `native delegation: ${runtime.options.profile.id} pinned executable path "${pin.acpBinary.path}" resolved to "${linkRealpath}" instead of "${pin.acpBinary.realpath}" — refusing path swap`,
        "artifact-identity-drift",
      )
    }
    const diskTarget = linkMoved ? linkRealpath : pin.acpBinary.realpath
    const deps = pin.acpBinary.dependencies !== undefined && pin.acpBinary.dependencies.length > 0
      ? (spec.artifactDependencies?.(diskTarget) ?? [])
      : []
    const diskIdentity = safeReadArtifactIdentity(diskTarget, deps)
    if (linkMoved && diskIdentity === undefined) {
      refuseArtifactDrift(runtime, pin.acpBinary.path, {
        kind: "path-swap",
        expectedRealpath: pin.acpBinary.realpath,
        actualRealpath: linkRealpath,
      })
    }
    if (diskIdentity !== undefined) {
      const verdict = evaluateGovernedArtifactUpgrade({
        pinned: { ...pin.acpBinary, ...(pin.version === undefined ? {} : { version: pin.version }) },
        ...(resolvedLinkRealpath === undefined ? {} : { resolvedPathRealpath: resolvedLinkRealpath }),
        serving: { ...diskIdentity, path: pin.acpBinary.path },
        platform,
        stage: "pre-spawn",
      })
      if (checkPreSpawnUpgradeVerdict(runtime, pin.acpBinary.path, verdict)) {
        // Launch the changed bytes/realpath without carrying stale pin.version.
        artifact = { ...diskIdentity, path: pin.acpBinary.path }
        artifactChanged = true
      }
    }
  }
  const baseArgv = spec.argv(artifact.realpath, artifact.path, platform)
  // The pin's package is authoritative on cold restart so argv reconstruction
  // cannot swap runner packages through the same executable.
  // A pre-package pin on a runner route may still carry its serving
  // version: keep the reconstructed token only when its pinned package
  // version matches, and refuse by name when identity cannot be proven —
  // never silently relaunch an unproven package under an old pin.
  const tokenPackage = packageSpecFromArgv(baseArgv)
  let pkg = pin.package
  if (pkg === undefined && tokenPackage !== undefined) {
    if (pin.version !== undefined && packageVersionFromSpec(tokenPackage) === pin.version) {
      pkg = tokenPackage
    } else {
      journal(runtime, {
        event: "refused",
        reason: "artifact-identity-drift",
        harness: runtime.options.profile.id,
        path: pin.acpBinary.path,
        detail: "pinned-package-unproven",
      })
      throw new TrajectoryAdmissionRefusal(
        `native delegation: ${runtime.options.profile.id} pinned artifact "${pin.acpBinary.path}" served through a package runner without package identity — refusing to relaunch the default variant under the old pin; start a fresh session to re-resolve`,
        "artifact-identity-drift",
      )
    }
  }
  const argv = pkg === undefined ? baseArgv : replacePackageSpecInArgv(baseArgv, pkg)
  const bytesOrRealpathChanged =
    artifactChanged ||
    artifact.sha256 !== pin.acpBinary.sha256 ||
    artifactPathIdentity(artifact.realpath, platform) !== artifactPathIdentity(pin.acpBinary.realpath, platform)
  const acpBinaryVersion = bytesOrRealpathChanged ? undefined : pin.version
  return markPinnedArtifactLaunch<NativeCreationLaunch>({
    kind: "resolved",
    executable: artifact.realpath,
    argv,
    identity: artifact,
    ...(pkg === undefined ? {} : { package: pkg }),
    ...(acpBinaryVersion === undefined ? {} : { acpBinaryVersion }),
  })
}

export const isPinnedEngineMismatch = (
  runtime: ProviderRuntime,
  launch?: NativeCreationLaunch,
  requestedAccountId?: string,
): boolean => {
  const slot = runtime.enginePool.peekSlot(requestedAccountId)
  if (slot?.session === undefined) return false
  if (launch !== undefined && (slot.session.provenance?.package ?? null) !== (launch.package ?? null)) return true
  if (launch?.identity !== undefined) {
    return !sameArtifactIdentity(slot.session.provenance?.identity, launch.identity, runtime.crossOsEnv.platform)
  }
  return slot.sessionPinnedArtifact !== undefined
}

export const isSlotBusy = (
  runtime: ProviderRuntime,
  slot: EnginePoolSlot,
  ignoreAdmittingChildSessionID?: string,
): boolean =>
  hasActiveSlotWork(
    runtime,
    slot,
    ignoreAdmittingChildSessionID === undefined
      ? undefined
      : { childSessionID: ignoreAdmittingChildSessionID },
  )

const mergePreparedCoverage = (
  base: NativeForeignCoverage | undefined,
  prepared: NativeForeignCoverage,
): NativeForeignCoverage => {
  const independent = (base?.channels ?? []).filter((channel) => channel.id !== "client-fs")
  return independent.length === 0
    ? prepared
    : {
        channels: [...independent, ...prepared.channels],
        ...(prepared.notes === undefined ? {} : { notes: prepared.notes }),
      }
}

export const resolveAdmissionCoverage = (
  runtime: ProviderRuntime,
  pinnedLaunch?: NativeCreationLaunch,
  requestedAccountId?: string,
  childSessionID?: string,
): { readonly preparedLaunch?: PreparedEngineLaunch; readonly effectiveCoverage?: NativeForeignCoverage } => {
  const slot = runtime.enginePool.peekSlot(requestedAccountId)
  const canRecycle = slot === undefined ? true : !isSlotBusy(runtime, slot, childSessionID)
  const pinnedArtifactMismatch = isPinnedEngineMismatch(runtime, pinnedLaunch, requestedAccountId)
  if (slot?.session !== undefined && slot.session.alive && pinnedArtifactMismatch && !canRecycle) {
    throw new TrajectoryAdmissionRefusal(
      `native delegation: ${runtime.options.profile.id} engine is busy serving a pinned artifact and cannot satisfy a mismatched request while another turn is active`,
      "busy-pinned-engine",
    )
  }
  const willRecycleEngine =
    slot?.session !== undefined &&
    (slot.pendingAuthRecycle || slot.boundAuthEpoch < runtime.knownAuthEpoch ||
      slot.boundEnvironmentEpoch < runtime.environmentEpoch || pinnedArtifactMismatch) &&
    canRecycle
  const reusableEngine = slot?.session !== undefined && slot.session.alive && !willRecycleEngine ? slot.session : undefined
  if (reusableEngine !== undefined) {
    if (runtime.options.prepareEngine !== undefined) {
      return {
        effectiveCoverage: mergePreparedCoverage(runtime.options.foreignCoverage, {
          channels: [],
          notes: [
            `${runtime.options.profile.id}: client capabilities advertise fs:false terminal:false — residual session/request_permission asks are agent-discretion and never a pre-action boundary`,
          ],
        }),
      }
    }
    return { effectiveCoverage: runtime.options.foreignCoverage }
  }
  if (runtime.options.prepareEngine !== undefined) {
    try {
      const preparedLaunch = runtime.options.prepareEngine({
        cwd: runtime.options.cwd,
        events: runtime.events,
        clientCapabilities: { plan: true, subagents: true },
        ...(requestedAccountId === undefined ? {} : { accountId: requestedAccountId }),
        ...(pinnedLaunch === undefined ? {} : { launch: pinnedLaunch }),
      })
      return { preparedLaunch, effectiveCoverage: mergePreparedCoverage(runtime.options.foreignCoverage, preparedLaunch.foreignCoverage) }
    } catch {
      return {
        effectiveCoverage: mergePreparedCoverage(runtime.options.foreignCoverage, {
          channels: [],
          notes: [`${runtime.options.profile.id}: client capabilities advertise fs:false terminal:false — executable preflight failed before scope admission`],
        }),
      }
    }
  }
  return { effectiveCoverage: runtime.options.foreignCoverage }
}

export const verifyServingEngineCoverage = (
  runtime: ProviderRuntime,
  _servingEngine: Pick<CanonicalHarnessSession, "provenance" | "capabilities">,
  childSessionID: string,
  scope: NativeRoleScope,
  frozen: OwnedTrajectoryBinding["scopePolicy"],
  delegatedMode: string,
  coverageOf: (coverage: NativeForeignCoverage | undefined) => NativeForeignCoverage | undefined,
  parentage?: "child" | "root" | "unknown",
  _options?: { readonly effectiveModeOverride?: string | undefined; readonly useOverride?: boolean; readonly accountId?: string },
): void => {
  if (runtime.options.prepareEngine === undefined) return
  const servingCoverage = mergePreparedCoverage(runtime.options.foreignCoverage, {
    channels: [],
    notes: [
      `${runtime.options.profile.id}: client capabilities advertise fs:false terminal:false — residual session/request_permission asks are agent-discretion and never a pre-action boundary`,
    ],
  })
  const servingVerdict = decideScopeAdmission({
    floor: foreignPermissionFloor(runtime.options.cwd, runtime.crossOsEnv.platform, ALL_PROTECTED_ANCHORS),
    scope,
    frozen,
    coverage: coverageOf(servingCoverage),
    delegatedMode,
    harness: runtime.options.profile.id,
    ...(parentage === undefined ? {} : { parentage }),
  })
  if (servingVerdict.kind === "refuse") {
    journal(runtime, { event: "refused", reason: servingVerdict.reason, session: childSessionID, agent: servingVerdict.agent, denied: servingVerdict.denied, uncovered: servingVerdict.uncovered })
    throw new TrajectoryAdmissionRefusal(servingVerdict.message, "scope-refused")
  }
}
