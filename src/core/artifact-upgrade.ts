import { isWindowsPlatform, workspaceIdentity } from "../cross-os-platform"

export interface GovernedUpgradeCandidateIdentity {
  readonly realpath: string
  readonly sha256: string
  readonly version?: string | null
  readonly dependencies?: ReadonlyArray<{
    readonly path: string
    readonly realpath?: string | null
    readonly sha256: string | null
  }>
}

export type GovernedArtifactUpgradeVerdict =
  | { readonly kind: "unchanged" }
  | { readonly kind: "path-swap"; readonly expectedRealpath: string; readonly actualRealpath: string }
  | { readonly kind: "dependency-changed" }
  | { readonly kind: "version-downgrade"; readonly pinnedVersion: string; readonly servingVersion: string }
  | { readonly kind: "unverified-version-change"; readonly pinnedVersion?: string; readonly servingVersion?: string }
  | { readonly kind: "pending-version-verification"; readonly previousSha256: string; readonly previousVersion: string }
  | { readonly kind: "major-version-bump"; readonly pinnedVersion: string; readonly servingVersion: string }
  | { readonly kind: "same-version-hash-mismatch"; readonly version: string }
  | { readonly kind: "same-path-upgrade"; readonly previousSha256: string; readonly previousVersion?: string }

export type GovernedArtifactRefusalVerdict = Exclude<
  GovernedArtifactUpgradeVerdict,
  { readonly kind: "unchanged" | "same-path-upgrade" }
>

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
}

interface VersionIdentity {
  readonly semver: ParsedSemver
  readonly text: string
}

const parseSemver = (raw: string): ParsedSemver | undefined => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(raw)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  return { major, minor, patch }
}

const parseVersionIdentity = (raw: string | null | undefined): VersionIdentity | undefined => {
  if (typeof raw !== "string") return undefined
  const text = raw.trim()
  const semver = parseSemver(text)
  return semver === undefined ? undefined : { semver, text }
}

const compareSemver = (left: ParsedSemver, right: ParsedSemver): number => {
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  return left.patch - right.patch
}

// One path-identity owner for the pre-spawn realpath equality check and the
// governed evaluation: win32 folds case and separators so a differently
// spelled but identical Windows path never reads as a path swap.
export const artifactPathIdentity = (value: string, platform?: string): string => {
  const identity = workspaceIdentity(value, platform)
  return isWindowsPlatform(platform) ? identity.toLowerCase() : identity
}

const sameDepsDigest = (
  left: GovernedUpgradeCandidateIdentity["dependencies"],
  right: GovernedUpgradeCandidateIdentity["dependencies"],
  platform: string | undefined,
): boolean => {
  const l = left ?? []
  const r = right ?? []
  if (l.length !== r.length) return false
  return l.every((dep, idx) => {
    const other = r[idx]
    if (other === undefined) return false
    if (dep.sha256 === null || other.sha256 === null) return false
    const leftId = artifactPathIdentity(dep.realpath ?? dep.path, platform)
    const rightId = artifactPathIdentity(other.realpath ?? other.path, platform)
    return leftId === rightId && dep.sha256 === other.sha256
  })
}

export const evaluateGovernedArtifactUpgrade = (input: {
  readonly pinned: GovernedUpgradeCandidateIdentity
  readonly resolvedPathRealpath?: string
  readonly serving: GovernedUpgradeCandidateIdentity
  readonly platform?: string
  readonly stage?: "strict" | "pre-spawn"
}): GovernedArtifactUpgradeVerdict => {
  const { pinned, resolvedPathRealpath, serving, platform } = input
  const stage = input.stage ?? "strict"
  if (
    resolvedPathRealpath !== undefined &&
    artifactPathIdentity(resolvedPathRealpath, platform) !== artifactPathIdentity(pinned.realpath, platform)
  ) {
    return { kind: "path-swap", expectedRealpath: pinned.realpath, actualRealpath: resolvedPathRealpath }
  }
  if (artifactPathIdentity(serving.realpath, platform) !== artifactPathIdentity(pinned.realpath, platform)) {
    return { kind: "path-swap", expectedRealpath: pinned.realpath, actualRealpath: serving.realpath }
  }
  if (!sameDepsDigest(pinned.dependencies, serving.dependencies, platform)) {
    return { kind: "dependency-changed" }
  }
  const pinnedVersion = parseVersionIdentity(pinned.version)
  const servingVersion = parseVersionIdentity(serving.version)
  const versionFields = {
    ...(pinnedVersion === undefined ? {} : { pinnedVersion: pinnedVersion.text }),
    ...(servingVersion === undefined ? {} : { servingVersion: servingVersion.text }),
  }
  if (pinnedVersion !== undefined && servingVersion !== undefined && compareSemver(servingVersion.semver, pinnedVersion.semver) < 0) {
    return {
      kind: "version-downgrade",
      pinnedVersion: pinnedVersion.text,
      servingVersion: servingVersion.text,
    }
  }
  if (serving.sha256 === pinned.sha256) {
    return { kind: "unchanged" }
  }
  if (stage === "pre-spawn") {
    if (pinnedVersion === undefined) {
      return { kind: "unverified-version-change", ...versionFields }
    }
    if (servingVersion === undefined) {
      return {
        kind: "pending-version-verification",
        previousSha256: pinned.sha256,
        previousVersion: pinnedVersion.text,
      }
    }
  }
  if (pinnedVersion === undefined || servingVersion === undefined) {
    return { kind: "unverified-version-change", ...versionFields }
  }
  if (servingVersion.semver.major !== pinnedVersion.semver.major) {
    return {
      kind: "major-version-bump",
      pinnedVersion: pinnedVersion.text,
      servingVersion: servingVersion.text,
    }
  }
  if (compareSemver(servingVersion.semver, pinnedVersion.semver) === 0) {
    return { kind: "same-version-hash-mismatch", version: pinnedVersion.text }
  }
  return {
    kind: "same-path-upgrade",
    previousSha256: pinned.sha256,
    previousVersion: pinnedVersion.text,
  }
}
