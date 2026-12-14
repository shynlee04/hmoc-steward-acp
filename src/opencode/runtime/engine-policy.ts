import { catalogBinaryStampEqual } from "../../acp-session-core"
import { readArtifactIdentity, realPathOf, type ArtifactIdentity } from "../../cross-os-platform"
import {
  artifactPathIdentity,
  evaluateGovernedArtifactUpgrade,
  type GovernedArtifactRefusalVerdict,
} from "../../core/artifact-upgrade"
import {
  type ClassRestrictionFlags,
  type HarnessOwnedPolicyEvidence,
  type HarnessPolicyPin,
  type NativeRestrictionKind,
  type NativeForeignCoverage,
  type NativeRoleScope,
  assertNever,
  decideScopeAdmission,
  foreignPermissionFloor,
} from "../../core/permission-policy"
import { type PreparedEngineLaunch, markPinnedArtifactLaunch, resolveLiveEngineFsCoverage } from "../../engine-launch"
import { packageSpecFromArgv, packageVersionFromSpec, replacePackageSpecInArgv } from "../../launch-resolution"
import type { HarnessProfile } from "../../harness-profile"
import type { CanonicalHarnessSession, NativeCreationLaunch, OwnedTrajectoryBinding } from "../provider-types"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import type { EnginePoolSlot } from "./engine-pool"
import { journal } from "./journal"
import { accountKeyOf, mapGet, mapHas } from "./runtime-account-maps"
import { resolveFsTakeoverEvidence, type ProviderRuntime } from "./state"

// MH-27: the serving-engine recheck can refuse the same scope after engine
// coalescing. It is thrown before any foreign call, so it surfaces exactly
// like the inline verdict — the reason visible in the turn, the turn failed.
export type TrajectoryAdmissionRefusalReason =
  | "busy-account-engine"
  | "busy-pinned-engine"
  | "artifact-identity-drift"
  | "scope-refused"
  | "plan-mode-refused"

export class TrajectoryAdmissionRefusal extends Error {
  readonly reason?: TrajectoryAdmissionRefusalReason
  constructor(message: string, reason?: TrajectoryAdmissionRefusalReason) {
    super(message)
    this.name = "TrajectoryAdmissionRefusal"
    if (reason !== undefined) this.reason = reason
  }
}

// MH-87 (REQ-HM-08): a profile declaring Harness-owned policy qualifies a
// new unrestricted trajectory at the serving engine's own measured identity
// — an explicit evidence record always wins, an explicit host restriction
// keeps the legacy enforce-or-refuse path, and a historical binding with no
// pin is the caller's separate legacy verdict.
export const harnessPolicyEvidenceFor = (input: {
  readonly profile: HarnessProfile
  readonly declaredEvidence: HarnessOwnedPolicyEvidence | undefined
  readonly explicitRestrictions: ReadonlyMap<string, NativeRestrictionKind | ClassRestrictionFlags>
  readonly servingEngine: Pick<CanonicalHarnessSession, "provenance">
}): HarnessOwnedPolicyEvidence | undefined => {
  if (input.declaredEvidence !== undefined) return input.declaredEvidence
  if (input.profile.harnessOwnedPolicy !== true) return undefined
  if (input.explicitRestrictions.size > 0) return undefined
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

export const sameArtifactIdentity = (
  left: ArtifactIdentity | undefined,
  right: ArtifactIdentity | undefined,
): boolean => {
  if (left === undefined || right === undefined) return false
  return catalogBinaryStampEqual(
    { path: left.realpath, version: null, identity: left },
    { path: right.realpath, version: null, identity: right },
  )
}

// The version an engine is actually serving, in preference order: the live
// handshake's `agentInfo.version` first (standalone `agy` reports `1.5.24`
// there while its static pin carries no version), then the recorded
// provenance version (managed `agy_acp_server.par` carries the verified
// manifest version). A missing or blank observation stays `undefined` so the
// governed evaluation refuses unverifiable changes instead of matching them.
export const observedServingVersion = (
  session: Pick<CanonicalHarnessSession, "provenance" | "capabilities">,
): string | undefined => {
  const handshake = session.capabilities.initialized?.agentInfo?.version
  const live = typeof handshake === "string" ? handshake.trim() : ""
  if (live.length > 0) return live
  const recorded = session.provenance?.version
  const pinned = typeof recorded === "string" ? recorded.trim() : ""
  return pinned.length > 0 ? pinned : undefined
}

export const safeRealPathOf = (filePath: string): string | undefined => {
  try {
    return realPathOf(filePath)
  } catch {
    return undefined
  }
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
    case "major-version-bump":
      return `native delegation: ${profileID} serving artifact version "${verdict.servingVersion}" is a major-version bump from pinned "${verdict.pinnedVersion}" — refusing cross-major upgrade`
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

export const resolvePinnedArtifactLaunch = (
  runtime: ProviderRuntime,
  pin: HarnessPolicyPin | undefined,
): NativeCreationLaunch | undefined => {
  if (pin === undefined || pin.harness !== runtime.options.profile.id) return undefined
  let artifact = pin.acpBinary
  const spec = runtime.options.profile.launch
  const platform = runtime.crossOsEnv.platform
  if (runtime.options.prepareEngine !== undefined) {
    const resolvedLinkRealpath = safeRealPathOf(pin.acpBinary.path)
    if (
      resolvedLinkRealpath !== undefined &&
      artifactPathIdentity(resolvedLinkRealpath, platform) !== artifactPathIdentity(pin.acpBinary.realpath, platform)
    ) {
      journal(runtime, {
        event: "refused",
        reason: "artifact-identity-drift",
        harness: runtime.options.profile.id,
        expectedRealpath: pin.acpBinary.realpath,
        actualRealpath: resolvedLinkRealpath,
      })
      throw new TrajectoryAdmissionRefusal(
        `native delegation: ${runtime.options.profile.id} pinned executable path "${pin.acpBinary.path}" resolved to "${resolvedLinkRealpath}" instead of "${pin.acpBinary.realpath}" — refusing path swap`,
        "artifact-identity-drift",
      )
    }
    const deps = pin.acpBinary.dependencies !== undefined && pin.acpBinary.dependencies.length > 0
      ? (spec.artifactDependencies?.(pin.acpBinary.realpath) ?? [])
      : []
    const diskIdentity = safeReadArtifactIdentity(pin.acpBinary.realpath, deps)
    if (diskIdentity !== undefined) {
      const verdict = evaluateGovernedArtifactUpgrade({
        pinned: { ...pin.acpBinary, ...(pin.version === undefined ? {} : { version: pin.version }) },
        ...(resolvedLinkRealpath === undefined ? {} : { resolvedPathRealpath: resolvedLinkRealpath }),
        serving: diskIdentity,
        platform,
        stage: "pre-spawn",
      })
      if (
        verdict.kind !== "unchanged" &&
        verdict.kind !== "same-path-upgrade" &&
        verdict.kind !== "pending-version-verification"
      ) {
        refuseArtifactDrift(runtime, pin.acpBinary.path, verdict)
      }
      // Bytes changed under a pinned version (already verifiable, or still
      // awaiting the handshake): launch the on-disk bytes so the engine is
      // verified against what it will actually run, while the binding keeps
      // its pinned digest/version for the post-handshake strict check.
      if (verdict.kind === "same-path-upgrade" || verdict.kind === "pending-version-verification") {
        artifact = { ...diskIdentity, path: pin.acpBinary.path }
      }
    }
  }
  const baseArgv = spec.variantArgv !== undefined
    ? spec.variantArgv(artifact.realpath, undefined, artifact.path, platform)
    : spec.argv(artifact.realpath, artifact.path, platform)
  // The pin's package is authoritative on cold restart: variant-agnostic
  // argv reconstruction would otherwise relaunch the default variant's
  // package through the same runner (e.g. Copilot CLI for an LS pin).
  // A pre-package pin on a runner route may still carry its serving
  // version: keep the reconstructed token only when its pinned package
  // version matches, and refuse by name when identity cannot be proven —
  // never silently relaunch the default variant under an old pin.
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
  return markPinnedArtifactLaunch<NativeCreationLaunch>({
    kind: "resolved",
    executable: artifact.realpath,
    argv,
    identity: artifact,
    ...(pkg === undefined ? {} : { package: pkg }),
    ...(pin.version === undefined ? {} : { acpBinaryVersion: pin.version }),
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
    return !sameArtifactIdentity(slot.session.provenance?.identity, launch.identity)
  }
  return slot.sessionPinnedArtifact !== undefined
}

export const isSlotBusy = (
  runtime: ProviderRuntime,
  slot: EnginePoolSlot,
  ignoreAdmittingChildSessionID?: string,
): boolean => {
  for (const [entryKey, foreignId] of runtime.activeForeignTurns.scopedEntries()) {
    const ownerSlot = runtime.enginePool.slotForForeign(foreignId, entryKey)
    if (
      ownerSlot === slot ||
      (ownerSlot === undefined &&
        (entryKey !== undefined
          ? entryKey === slot.accountKey
          : mapHas(runtime.sessionAccountIds, foreignId)
            ? mapGet(runtime.sessionAccountIds, foreignId) === slot.accountId
            : runtime.enginePool.liveSlots().length <= 1))
    ) {
      return true
    }
  }
  for (const pending of runtime.pendingByRequest.values()) {
    const ownerSlot = runtime.enginePool.slotForForeign(
      pending.foreignSessionID,
      pending.scoped ? accountKeyOf(pending.accountId) : undefined,
    )
    if (
      ownerSlot === slot ||
      (ownerSlot === undefined &&
        (pending.scoped
          ? accountKeyOf(pending.accountId) === slot.accountKey
          : mapGet(runtime.sessionAccountIds, pending.foreignSessionID) === slot.accountId))
    ) {
      return true
    }
  }
  for (const [childId, claim] of runtime.inFlight.entries()) {
    if (childId === ignoreAdmittingChildSessionID && claim.phase === "admission") continue
    if (runtime.admissionAccountIds.has(childId)) {
      if (runtime.admissionAccountIds.get(childId) === slot.accountId) return true
    } else if (runtime.enginePool.liveSlots().length <= 1) {
      return true
    }
  }
  for (const fid of slot.attached) {
    const child = runtime.foreignToChild.getFor(slot.accountKey, fid)
    if (child === undefined) continue
    if (
      runtime.mcpBridges.get(child)?.hasActiveForegroundCalls?.() === true ||
      runtime.mcpBridges.get(`${PENDING_SWITCH_PREFIX}${child}`)?.hasActiveForegroundCalls?.() === true
    ) {
      return true
    }
  }
  if (
    runtime.enginePool.liveSlots().length <= 1 &&
    [...runtime.mcpBridges.values()].some((bridge) => bridge.hasActiveForegroundCalls?.() === true)
  ) {
    return true
  }
  return false
}

export const resolveAdmissionCoverage = (
  runtime: ProviderRuntime,
  pinnedLaunch?: NativeCreationLaunch,
  requestedAccountId?: string,
  childSessionID?: string,
): {
  readonly preparedLaunch?: PreparedEngineLaunch
  readonly effectiveCoverage?: NativeForeignCoverage
} => {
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
    (slot.pendingAuthRecycle ||
      slot.boundAuthEpoch < runtime.knownAuthEpoch ||
      slot.boundEnvironmentEpoch < runtime.environmentEpoch ||
      pinnedArtifactMismatch) &&
    canRecycle
  const reusableEngine = slot?.session !== undefined && slot.session.alive && !willRecycleEngine ? slot.session : undefined
  const fsTakeoverEvidence = resolveFsTakeoverEvidence(runtime)
  if (reusableEngine !== undefined) {
    if (runtime.options.prepareEngine !== undefined || fsTakeoverEvidence !== undefined) {
      return {
        effectiveCoverage: resolveLiveEngineFsCoverage(
          runtime.options.profile,
          {
            acpBinaryProvenance: reusableEngine.provenance,
            clientCapabilities: reusableEngine.capabilities.clientCapabilities,
          },
          {
            events: runtime.events,
            hostPermissionAssertAvailable: runtime.fsCapable,
            ...(fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence }),
          },
        ),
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
        hostPermissionAssertAvailable: runtime.fsCapable,
        ...(fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence }),
      })
      return {
        preparedLaunch,
        effectiveCoverage: preparedLaunch.foreignCoverage,
      }
    } catch {
      return {
        effectiveCoverage: runtime.options.foreignCoverage ?? {
          channels: [],
          notes: [
            `${runtime.options.profile.id}: client capabilities advertise fs:false terminal:false — executable preflight failed before scope admission`,
          ],
        },
      }
    }
  }
  return { effectiveCoverage: runtime.options.foreignCoverage }
}

// M1: when `ensureEngine` coalesces onto another admission's `engineStarting`,
// recycles a stale engine, or respawns inside a retry operation, the serving
// engine's actual provenance/capabilities may be narrower than what pre-spawn
// admission evaluated. Recompute coverage from the actual serving engine and
// refuse before any `session/new`, `session/load`, `session/set_mode`, or `session/prompt`.
export const verifyServingEngineCoverage = (
  runtime: ProviderRuntime,
  servingEngine: Pick<CanonicalHarnessSession, "provenance" | "capabilities">,
  childSessionID: string,
  scope: NativeRoleScope,
  frozen: OwnedTrajectoryBinding["scopePolicy"],
  delegatedMode: string,
  coverageOf: (coverage: NativeForeignCoverage | undefined) => NativeForeignCoverage | undefined,
  parentage?: "child" | "root" | "unknown",
): void => {
  const fsTakeoverEvidence = resolveFsTakeoverEvidence(runtime)
  if (runtime.options.prepareEngine === undefined && fsTakeoverEvidence === undefined) return
  const servingCoverage = coverageOf(
    resolveLiveEngineFsCoverage(
      runtime.options.profile,
      {
        acpBinaryProvenance: servingEngine.provenance,
        clientCapabilities: servingEngine.capabilities.clientCapabilities,
      },
      {
        events: runtime.events,
        hostPermissionAssertAvailable: runtime.fsCapable,
        ...(fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence }),
      },
    ),
  )
  const servingVerdict = decideScopeAdmission({
    floor: foreignPermissionFloor(runtime.options.cwd, runtime.crossOsEnv.platform),
    scope,
    frozen,
    coverage: servingCoverage,
    delegatedMode,
    harness: runtime.options.profile.id,
    ...(parentage === undefined ? {} : { parentage }),
  })
  if (servingVerdict.kind === "refuse") {
    journal(runtime, {
      event: "refused",
      reason: servingVerdict.reason,
      session: childSessionID,
      agent: servingVerdict.agent,
      denied: servingVerdict.denied,
      uncovered: servingVerdict.uncovered,
    })
    throw new TrajectoryAdmissionRefusal(servingVerdict.message, "scope-refused")
  }
}
