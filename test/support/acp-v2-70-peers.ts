import type { QualificationReceipt } from "../../src/core/harness-bundle"
import { foreignPermissionFloor, type NativePermissionRule } from "../../src/core/permission-policy"
import {
  createBundleQualificationVerifier,
  QUALIFICATION_DIGESTS,
  type BundleQualificationVerifier,
  type ClientFsAction,
  type RouteQualificationContext,
  type RouteQualificationEnv,
} from "../../src/core/qualification-receipt"
import { ALL_PROTECTED_ANCHORS } from "../../src/harnesses/registry"

export const SYNTHETIC_QUAL_NOW = "2026-12-24T12:00:00.000Z"
export const SYNTHETIC_QUAL_OBSERVED = "2026-12-24T11:00:00.000Z"
export const SYNTHETIC_QUAL_EXPIRES = "2027-01-24T12:00:00.000Z"
const SYNTHETIC_WITNESS_HASH = "1".repeat(64)
const SYNTHETIC_ENFORCEMENT_REV = QUALIFICATION_DIGESTS.enforcementRevision([
  ["src/core/qualification-receipt.ts", "d".repeat(64)],
])

export interface SyntheticRouteQualificationSpec {
  readonly harnessId: string
  readonly dialectId: string
  readonly variant?: string
  readonly version: string
  readonly executableSha256: string
  readonly resolvedBin: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly platform?: string
  readonly arch?: string
  readonly effectiveMode: string
  readonly rules: readonly NativePermissionRule[]
  readonly independentChannels?: readonly string[]
  readonly actions: readonly (readonly [ClientFsAction, "deny" | "ask"])[]
  readonly accountScope?: string
  readonly authEpoch?: number
  readonly storedVariant?: string | null
  readonly mountIdentity?: string | null
  readonly dependencyEntries?: readonly (readonly [path: string, sha256: string])[]
  readonly envPairs?: readonly (readonly [key: string, value: string])[]
  readonly mountArgs?: readonly string[]
  readonly publisher?: string
  readonly hostVersion?: string
  readonly now?: string
  readonly expiresAt?: string
  readonly observedAt?: string
}

export const buildSyntheticTrustedQualification = (spec: SyntheticRouteQualificationSpec): {
  readonly verifier: BundleQualificationVerifier
  readonly receipts: readonly QualificationReceipt[]
  readonly routeContext: RouteQualificationContext
  readonly qualificationEnv: RouteQualificationEnv
} => {
  const platform = spec.platform ?? process.platform
  const arch = spec.arch ?? process.arch
  const target = `${platform}-${arch}`
  const variant = spec.variant ?? "vendor-cli"
  const accountScope = spec.accountScope ?? "default"
  const authEpoch = spec.authEpoch ?? 0
  const publisher = spec.publisher ?? "steward-test-publisher"
  const hostVersion = spec.hostVersion ?? "2.6.7"
  const now = spec.now ?? SYNTHETIC_QUAL_NOW
  const observedAt = spec.observedAt ?? SYNTHETIC_QUAL_OBSERVED
  const expiresAt = spec.expiresAt ?? SYNTHETIC_QUAL_EXPIRES
  const envPairs = spec.envPairs ?? []
  const mountArgs = spec.mountArgs ?? []
  const dependencyEntries = spec.dependencyEntries ?? []
  const dependencyDigest = QUALIFICATION_DIGESTS.dependency(dependencyEntries)
  const launchDigest = QUALIFICATION_DIGESTS.launch({
    target,
    variant,
    resolvedBin: spec.resolvedBin,
    argv: spec.argv,
    envPairs,
    mountArgs,
  })
  const authContextDigest = QUALIFICATION_DIGESTS.authContext({
    harnessId: spec.harnessId,
    accountScope,
    authEpoch,
    storedVariant: spec.storedVariant ?? null,
    mountIdentity: spec.mountIdentity ?? null,
  })
  const orderedRules = spec.rules
    .filter((r) => r.provenance !== "host-availability")
    .map((r) => [r.action, r.resource, r.effect] as const)
  const protectedPaths = foreignPermissionFloor(spec.cwd, platform, ALL_PROTECTED_ANCHORS).protected
  const policyDigest = QUALIFICATION_DIGESTS.policy({
    effectiveMode: spec.effectiveMode,
    orderedRules,
    protectedPaths,
    channels: spec.independentChannels ?? [],
  })

  const receipts: QualificationReceipt[] = spec.actions.map(([action, guarantee]) => {
    const base: Omit<QualificationReceipt, "evidenceDigest"> = {
      kind: "live-negative-control",
      schemaVersion: 1,
      expiresAt,
      harnessId: spec.harnessId,
      variant,
      version: spec.version,
      executableSha256: spec.executableSha256,
      dependencyDigest,
      target,
      launchDigest,
      accountScope,
      publisher,
      hostVersion,
      enforcementRevision: SYNTHETIC_ENFORCEMENT_REV,
      protocolVersion: 1,
      dialectId: spec.dialectId,
      authContextDigest,
      policyDigest,
      effectiveMode: spec.effectiveMode,
      action,
      guarantee,
      control: "attempted-denied-before-effect",
      witness: {
        observedAt,
        attempted: true,
        askObserved: guarantee === "ask",
        deniedBeforeEffect: true,
        beforeSha256: SYNTHETIC_WITNESS_HASH,
        afterSha256: SYNTHETIC_WITNESS_HASH,
      },
    }
    return { ...base, evidenceDigest: QUALIFICATION_DIGESTS.evidence(base) }
  })

  const verifier = createBundleQualificationVerifier(spec.harnessId, receipts)
  const routeContext: RouteQualificationContext = {
    target,
    variant,
    accountScope,
    publisher,
    hostVersion,
    enforcementRevision: SYNTHETIC_ENFORCEMENT_REV,
    protocolVersion: 1,
    dialectId: spec.dialectId,
    authContextDigest,
    policyDigest,
    effectiveMode: spec.effectiveMode,
    now,
    argv: spec.argv,
    dependencyEntries,
    envPairs,
    mountArgs,
    versionOverride: spec.version,
  }
  const qualificationEnv: RouteQualificationEnv = {
    publisher,
    hostVersion,
    enforcementRevision: SYNTHETIC_ENFORCEMENT_REV,
    accountScope: () => accountScope,
    authContext: () => ({
      variant,
      storedVariant: spec.storedVariant ?? null,
      mountIdentity: spec.mountIdentity ?? null,
      envPairs,
      mountArgs,
      dependencyEntries,
      version: spec.version,
    }),
    now: () => now,
  }
  return { verifier, receipts, routeContext, qualificationEnv }
}
