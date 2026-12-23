import {
  isManagedCellarUpgradePath,
  isWindowsPlatform,
  workspaceIdentity,
  type ManagedCellarManager,
} from "../cross-os-platform"

export interface GovernedUpgradeCandidateIdentity {
  readonly path?: string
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
  | { readonly kind: "major-upgrade-requires-requalify"; readonly pinnedVersion: string; readonly servingVersion: string }
  | { readonly kind: "same-version-hash-mismatch"; readonly version: string }
  | { readonly kind: "same-path-upgrade"; readonly previousSha256: string; readonly previousVersion?: string }
  | {
      readonly kind: "managed-cellar-upgrade"
      readonly manager: ManagedCellarManager
      readonly previousRealpath: string
      readonly nextRealpath: string
      readonly previousSha256: string
      readonly previousVersion?: string
    }

export type GovernedArtifactRefusalVerdict = Exclude<
  GovernedArtifactUpgradeVerdict,
  { readonly kind: "unchanged" | "same-path-upgrade" | "managed-cellar-upgrade" }
>

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[] | null
}

interface VersionIdentity {
  readonly semver: ParsedSemver
  readonly text: string
}

interface ParsedCellarVersion extends ParsedSemver {
  readonly revision: number
}

const BUILD_META_OR_COMMIT_RE = /(?:\+[0-9A-Za-z.-]+|-[0-9a-f]{7,40})$/i
const SEMVER_CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const CELLAR_SEMVER_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:_(\d+))?$/
const DIGITS_ONLY_RE = /^\d+$/
const PRERELEASE_ID_RE = /^[0-9A-Za-z-]+$/

const parseSemver = (raw: string): ParsedSemver | undefined => {
  const stripped = raw.trim().replace(BUILD_META_OR_COMMIT_RE, "")
  const match = SEMVER_CORE_RE.exec(stripped)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined
  let prerelease: readonly string[] | null = null
  if (match[4] !== undefined) {
    const parts = match[4].split(".")
    if (parts.some((part) => part === "" || !PRERELEASE_ID_RE.test(part))) return undefined
    prerelease = parts
  }
  return { major, minor, patch, prerelease }
}

const parseCellarVersion = (raw: string): ParsedCellarVersion | undefined => {
  const stripped = raw.trim().replace(BUILD_META_OR_COMMIT_RE, "")
  const match = CELLAR_SEMVER_RE.exec(stripped)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = match[3] === undefined ? 0 : Number(match[3])
  const revision = match[5] === undefined ? 0 : Number(match[5])
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch) ||
    !Number.isSafeInteger(revision)
  ) {
    return undefined
  }
  let prerelease: readonly string[] | null = null
  if (match[4] !== undefined) {
    const parts = match[4].split(".")
    if (parts.some((part) => part === "" || !PRERELEASE_ID_RE.test(part))) return undefined
    prerelease = parts
  }
  return { major, minor, patch, prerelease, revision }
}

const parseVersionIdentity = (raw: string | null | undefined): VersionIdentity | undefined => {
  if (typeof raw !== "string") return undefined
  const text = raw.trim()
  const semver = parseSemver(text)
  return semver === undefined ? undefined : { semver, text }
}

const comparePrerelease = (left: readonly string[], right: readonly string[]): number => {
  const len = Math.min(left.length, right.length)
  for (let i = 0; i < len; i += 1) {
    const a = left[i]!
    const b = right[i]!
    if (a === b) continue
    const aNum = DIGITS_ONLY_RE.test(a)
    const bNum = DIGITS_ONLY_RE.test(b)
    if (aNum && bNum) {
      const aBig = BigInt(a)
      const bBig = BigInt(b)
      if (aBig !== bBig) return aBig > bBig ? 1 : -1
      continue
    }
    if (aNum) return -1
    if (bNum) return 1
    return a > b ? 1 : -1
  }
  return left.length === right.length ? 0 : left.length > right.length ? 1 : -1
}

const compareSemver = (left: ParsedSemver, right: ParsedSemver): number => {
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  if (left.prerelease === null && right.prerelease === null) return 0
  if (left.prerelease === null) return 1
  if (right.prerelease === null) return -1
  return comparePrerelease(left.prerelease, right.prerelease)
}

const compareCellarVersion = (left: ParsedCellarVersion, right: ParsedCellarVersion): number => {
  const core = compareSemver(left, right)
  return core !== 0 ? core : left.revision - right.revision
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
    pinned.path !== undefined &&
    serving.path !== undefined &&
    artifactPathIdentity(pinned.path, platform) !== artifactPathIdentity(serving.path, platform)
  ) {
    return { kind: "path-swap", expectedRealpath: pinned.realpath, actualRealpath: serving.realpath }
  }

  const pinnedId = artifactPathIdentity(pinned.realpath, platform)
  const servingId = artifactPathIdentity(serving.realpath, platform)
  const linkId = resolvedPathRealpath === undefined ? undefined : artifactPathIdentity(resolvedPathRealpath, platform)

  let cellarMatch: ReturnType<typeof isManagedCellarUpgradePath>
  if (servingId === pinnedId) {
    if (linkId !== undefined && linkId !== pinnedId) {
      return { kind: "path-swap", expectedRealpath: pinned.realpath, actualRealpath: resolvedPathRealpath! }
    }
  } else {
    // Managed-cellar transitions require proof that the pinned configured
    // symlink itself resolved to the serving realpath inside the same
    // package-manager cellar root, package slot, and relative executable tail.
    if (resolvedPathRealpath === undefined || linkId !== servingId) {
      return {
        kind: "path-swap",
        expectedRealpath: pinned.realpath,
        actualRealpath: resolvedPathRealpath ?? serving.realpath,
      }
    }
    cellarMatch = isManagedCellarUpgradePath(pinned.realpath, serving.realpath, platform)
    if (cellarMatch === undefined) {
      return { kind: "path-swap", expectedRealpath: pinned.realpath, actualRealpath: serving.realpath }
    }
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
  const prevCellarVer = cellarMatch === undefined ? undefined : parseCellarVersion(cellarMatch.previousVersionSegment)
  const nextCellarVer = cellarMatch === undefined ? undefined : parseCellarVersion(cellarMatch.nextVersionSegment)
  if (cellarMatch !== undefined) {
    if (prevCellarVer === undefined || nextCellarVer === undefined) {
      return { kind: "unverified-version-change", ...versionFields }
    }
    if (compareCellarVersion(nextCellarVer, prevCellarVer) < 0) {
      return {
        kind: "version-downgrade",
        pinnedVersion: cellarMatch.previousVersionSegment,
        servingVersion: cellarMatch.nextVersionSegment,
      }
    }
    // Refuse recognized package-manager or Node-runtime major jumps both
    // pre-spawn (before pinned continuation initialize) and at strict check.
    if (nextCellarVer.major !== prevCellarVer.major) {
      return {
        kind: "major-upgrade-requires-requalify",
        pinnedVersion: cellarMatch.previousVersionSegment,
        servingVersion: cellarMatch.nextVersionSegment,
      }
    }
  }
  if (cellarMatch === undefined && serving.sha256 === pinned.sha256) {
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
      kind: "major-upgrade-requires-requalify",
      pinnedVersion: pinnedVersion.text,
      servingVersion: servingVersion.text,
    }
  }
  const cmp = compareSemver(servingVersion.semver, pinnedVersion.semver)
  if (cmp === 0) {
    if (
      cellarMatch !== undefined &&
      serving.sha256 === pinned.sha256 &&
      cellarMatch.packageKey === "node" &&
      prevCellarVer !== undefined &&
      nextCellarVer !== undefined &&
      compareCellarVersion(nextCellarVer, prevCellarVer) > 0
    ) {
      return {
        kind: "managed-cellar-upgrade",
        manager: cellarMatch.manager,
        previousRealpath: pinned.realpath,
        nextRealpath: serving.realpath,
        previousSha256: pinned.sha256,
        previousVersion: pinnedVersion.text,
      }
    }
    return { kind: "same-version-hash-mismatch", version: pinnedVersion.text }
  }
  if (cellarMatch !== undefined) {
    return {
      kind: "managed-cellar-upgrade",
      manager: cellarMatch.manager,
      previousRealpath: pinned.realpath,
      nextRealpath: serving.realpath,
      previousSha256: pinned.sha256,
      previousVersion: pinnedVersion.text,
    }
  }
  return {
    kind: "same-path-upgrade",
    previousSha256: pinned.sha256,
    previousVersion: pinnedVersion.text,
  }
}
