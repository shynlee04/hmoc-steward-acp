import {
  ACP_VERSION_SURFACES,
  CLI_VERSION_SURFACES,
  DECLARED_ACP_VERSIONS,
  DECLARED_ACP_VERSIONS_BY_TARGET,
  HARNESS_ACP_RESOLUTION,
  HARNESS_MANAGED_ARTIFACTS,
  REGISTERED_HARNESS_IDS,
  RUNTIME_HARNESS_IDS,
  TESTED_BASELINES,
} from "./harness-descriptors.mjs"

export {
  ACP_VERSION_SURFACES,
  CLI_VERSION_SURFACES,
  DECLARED_ACP_VERSIONS,
  DECLARED_ACP_VERSIONS_BY_TARGET,
  HARNESS_ACP_RESOLUTION,
  REGISTERED_HARNESS_IDS,
  RUNTIME_HARNESS_IDS,
  TESTED_BASELINES,
}

const VERSION_TOKEN = /^v?(\d+\.\d+[\w.+~-]*)/

const ownValue = (record, key) =>
  record !== null && typeof record === "object" && Object.hasOwn(record, key) ? record[key] : undefined
export const parseVersionReport = (stdout) => {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim()
    if (trimmed === "") continue
    for (const token of trimmed.split(/\s+/)) {
      const match = VERSION_TOKEN.exec(token)
      if (match !== null && match[1] !== undefined) return match[1].replace(/[.\-+~]+$/, "")
    }
    return null
  }
  return null
}

const BUILD_SUFFIX = /(?:\+[\w.-]+|-[0-9a-f]{7,40})$/i
const DIGITS_ONLY_RE = /^\d+$/
const PRERELEASE_ID_RE = /^[0-9A-Za-z-]+$/
const FOLD_VERSION_RE = /^v?(\d+(?:\.\d+)+)(?:-([0-9A-Za-z.-]+))?$/

const parseFoldVersion = (raw) => {
  if (typeof raw !== "string") return undefined
  const stripped = raw.trim().replace(BUILD_SUFFIX, "")
  const match = FOLD_VERSION_RE.exec(stripped)
  if (match === null || match[1] === undefined) return undefined
  const numeric = match[1].split(".").map((part) => Number(part))
  if (numeric.some((part) => !Number.isSafeInteger(part))) return undefined
  let prerelease = null
  if (match[2] !== undefined) {
    const parts = match[2].split(".")
    if (parts.some((part) => part === "" || !PRERELEASE_ID_RE.test(part))) return undefined
    prerelease = parts
  }
  return { numeric, prerelease }
}

const comparePrereleaseParts = (left, right) => {
  const len = Math.min(left.length, right.length)
  for (let i = 0; i < len; i += 1) {
    const a = left[i]
    const b = right[i]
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

const compareParsedFoldVersions = (left, right) => {
  const len = Math.max(left.numeric.length, right.numeric.length)
  for (let i = 0; i < len; i += 1) {
    const a = left.numeric[i] ?? 0
    const b = right.numeric[i] ?? 0
    if (a !== b) return a - b
  }
  if (left.prerelease === null && right.prerelease === null) return 0
  if (left.prerelease === null) return 1
  if (right.prerelease === null) return -1
  return comparePrereleaseParts(left.prerelease, right.prerelease)
}

const isCompatibleNewerVersion = (detected, reference) => {
  const det = parseFoldVersion(detected)
  const ref = parseFoldVersion(reference)
  if (det === undefined || ref === undefined) return false
  if (compareParsedFoldVersions(det, ref) <= 0) return false
  const detMajor = det.numeric[0] ?? -1
  const refMajor = ref.numeric[0] ?? -1
  if (detMajor === refMajor) return true
  return detMajor >= 2000 && detMajor < 3000 && refMajor >= 2000 && refMajor < 3000
}

const versionsAgree = (a, b) => {
  if (a === b) return true
  const aBase = a.replace(BUILD_SUFFIX, "")
  const bBase = b.replace(BUILD_SUFFIX, "")
  if (a !== aBase && b === bBase && aBase === b) return true
  if (b !== bBase && a === aBase && bBase === a) return true
  return false
}

export const verdictOf = (fields) => {
  const { detected, declared, testedBaseline } = fields
  const disagreement = []
  if (detected !== null && declared !== null && !versionsAgree(detected, declared)) disagreement.push("detected-declared")
  if (detected !== null && testedBaseline !== null && !versionsAgree(detected, testedBaseline))
    disagreement.push("detected-testedBaseline")
  if (declared !== null && testedBaseline !== null && !versionsAgree(declared, testedBaseline))
    disagreement.push("declared-testedBaseline")
  const present = [detected, declared, testedBaseline].filter((v) => v !== null)
  if (present.length < 2) return { verdict: "unverified" }
  if (disagreement.length === 0) return { verdict: "consistent" }
  if (detected !== null && !disagreement.includes("declared-testedBaseline")) {
    const references = [declared, testedBaseline].filter((v) => v !== null)
    if (references.length > 0 && references.every((ref) => isCompatibleNewerVersion(detected, ref))) {
      return { verdict: "newer", disagreement }
    }
  }
  return { verdict: "mismatch", disagreement }
}

const HOST_MIN_VERSION = Object.freeze({ major: 2, minor: 1, patch: 4 })
const HOST_TESTED_VERSION = Object.freeze({ major: 2, minor: 6, patch: 7 })
const HOST_TESTED_SEMVER = Object.freeze({
  numeric: Object.freeze([HOST_TESTED_VERSION.major, HOST_TESTED_VERSION.minor, HOST_TESTED_VERSION.patch]),
  prerelease: null,
})
const HOST_TESTED_TEXT = `${HOST_TESTED_VERSION.major}.${HOST_TESTED_VERSION.minor}.${HOST_TESTED_VERSION.patch}`
const HOST_MAX_MAJOR_EXCLUSIVE = 3
const HOST_SEMVER_PRERELEASE =
  "(?:-(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*)?"
const HOST_SEMVER_BUILD = "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?"
const HOST_VERSION_RE = new RegExp(
  `^(?:opencode[ \\t]+)?v?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(${HOST_SEMVER_PRERELEASE})(${HOST_SEMVER_BUILD})$`,
)

const resolveHostBounds = (bounds) => {
  let min = HOST_MIN_VERSION
  if (typeof bounds?.minVersion === "string") {
    const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(bounds.minVersion.trim())
    if (m !== null) {
      const major = Number(m[1])
      const minor = Number(m[2])
      const patch = Number(m[3])
      if (Number.isSafeInteger(major) && Number.isSafeInteger(minor) && Number.isSafeInteger(patch)) {
        min = { major, minor, patch }
      }
    }
  }
  const maxMajorExclusive =
    typeof bounds?.maxMajorExclusive === "number" && Number.isSafeInteger(bounds.maxMajorExclusive) && bounds.maxMajorExclusive > 0
      ? bounds.maxMajorExclusive
      : HOST_MAX_MAJOR_EXCLUSIVE
  return {
    minSemver: { numeric: [min.major, min.minor, min.patch], prerelease: null },
    maxMajorExclusive,
    range: `>=${min.major}.${min.minor}.${min.patch} <${maxMajorExclusive}`,
  }
}

export const classifyOpenCodeHostVersion = (raw, bounds = undefined) => {
  const { minSemver, maxMajorExclusive, range } = resolveHostBounds(bounds)
  const line = String(raw ?? "").split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? ""
  const match = HOST_VERSION_RE.exec(line)
  if (match === null) {
    return {
      detected: null,
      supported: false,
      status: "unsupported",
      verdict: "mismatch",
      range,
      testedBaseline: HOST_TESTED_TEXT,
    }
  }
  const parsed = {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].slice(1) : undefined,
    build: match[5] ? match[5].slice(1) : undefined,
  }
  if (!Number.isSafeInteger(parsed.major) || !Number.isSafeInteger(parsed.minor) || !Number.isSafeInteger(parsed.patch)) {
    return {
      detected: null,
      supported: false,
      status: "unsupported",
      verdict: "mismatch",
      range,
      testedBaseline: HOST_TESTED_TEXT,
    }
  }
  const detected = `${parsed.major}.${parsed.minor}.${parsed.patch}${parsed.prerelease ? `-${parsed.prerelease}` : ""}${parsed.build ? `+${parsed.build}` : ""}`
  const parsedSemver = {
    numeric: [parsed.major, parsed.minor, parsed.patch],
    prerelease: parsed.prerelease === undefined ? null : parsed.prerelease.split("."),
  }
  const supported =
    parsed.major < maxMajorExclusive &&
    compareParsedFoldVersions(parsedSemver, minSemver) >= 0
  if (!supported) {
    return {
      detected,
      supported: false,
      status: "unsupported",
      verdict: "mismatch",
      range,
      testedBaseline: HOST_TESTED_TEXT,
    }
  }
  const isNewer = compareParsedFoldVersions(parsedSemver, HOST_TESTED_SEMVER) > 0
  if (isNewer) {
    return {
      detected,
      supported: true,
      status: "supported",
      verdict: "newer",
      range,
      testedBaseline: HOST_TESTED_TEXT,
      warning: `OpenCode v${detected} is newer than tested baseline v${HOST_TESTED_TEXT} (verdict=newer); proceeding with capability-first compatibility.`,
    }
  }
  return {
    detected,
    supported: true,
    status: "supported",
    verdict: "consistent",
    range,
    testedBaseline: HOST_TESTED_TEXT,
  }
}

export const formatMissingHarnessHint = (harnessId, platform, cmdLabel) => {
  const spec = ownValue(HARNESS_ACP_RESOLUTION, harnessId)
  const envLabel = spec?.envOverride ?? `${String(harnessId).toUpperCase()}_BIN`
  const envOverrides = [spec?.envOverride, ...(spec?.envOverrideAliases ?? [])].filter(Boolean)
  const envTarget = envOverrides.length > 0 ? envOverrides.join(" / ") : envLabel
  const cmd = cmdLabel ?? spec?.defaultCommand ?? (Array.isArray(spec?.commands) ? spec.commands[0] : undefined) ?? harnessId
  if (spec === undefined) {
    return `${harnessId} (no ${envLabel}, no \`${cmd}\` on PATH, no ~/.local/bin/${cmd})`
  }
  const acpEntry =
    Array.isArray(spec.acpSubcommand) && spec.acpSubcommand.length > 0
      ? `${cmd} ${spec.acpSubcommand.join(" ")}`
      : cmd
  const isVariant = typeof spec.variantCommand === "string" && cmd === spec.variantCommand
  const installTarget =
    isVariant && typeof spec.variantInstallPackage === "string"
      ? `\`${spec.variantInstallPackage}\``
      : typeof spec.installPackage === "string"
        ? `\`${spec.installPackage}\``
        : Array.isArray(spec.commands) && spec.commands.length > 1
          ? `\`${spec.commands[0]}\` / \`${spec.commands[spec.commands.length - 1]}\``
          : `\`${cmd}\` (\`${acpEntry}\`)`
  const testedBaseline = ownValue(TESTED_BASELINES, harnessId)
  const linuxManagedAbsent =
    spec.managedInstall === true &&
    platform === "linux" &&
    declaredAcpVersionFor(harnessId, platform) !== (testedBaseline ?? null)
  const managedNote = linuxManagedAbsent
    ? "; Linux has no per-member managed fallback — "
    : spec.managedInstall === true
      ? ", no managed install; "
      : "; "
  const signInNote =
    typeof spec.signInLabel === "string" && spec.signInLabel !== ""
      ? ` (sign in via \`${spec.signInLabel}\`)`
      : ""
  return `${harnessId} (no ${envLabel}, no \`${cmd}\` on PATH, no ~/.local/bin/${cmd}${managedNote}install ${installTarget}${signInNote} or set ${envTarget} / harnesses.${harnessId}.bin)`
}

export const UNVERIFIED_SURFACE = Object.freeze({
  kind: "none",
  reason: "unverified-version-recipe",
})

const isStandaloneCliCompanionPath = (harnessId, resolvedPath) => {
  if (typeof resolvedPath !== "string" || resolvedPath === "") return false
  const prefix = ownValue(HARNESS_MANAGED_ARTIFACTS, harnessId)?.cliCompanionPrefix
  if (typeof prefix !== "string" || prefix === "") return false
  const base = (resolvedPath.split(/[\\/]/).pop() ?? "").toLowerCase()
  const lower = prefix.toLowerCase()
  return base === lower || base.startsWith(`${lower}.`) || base.startsWith(`${lower}-`)
}

export const declaredAcpVersionFor = (harnessId, platform, arch, resolvedPath) => {
  if (isStandaloneCliCompanionPath(harnessId, resolvedPath)) {
    return null
  }
  const byTarget = ownValue(DECLARED_ACP_VERSIONS_BY_TARGET, harnessId)
  if (byTarget !== null && typeof byTarget === "object" && typeof platform === "string" && platform !== "") {
    if (typeof arch === "string" && arch !== "") {
      const exactKey = `${platform}-${arch}`
      if (Object.hasOwn(byTarget, exactKey)) {
        const exact = byTarget[exactKey]
        if (exact !== undefined) return exact
      }
    }
    const prefix = `${platform}-`
    for (const [target, version] of Object.entries(byTarget)) {
      if (target.startsWith(prefix)) return version
    }
  }
  return ownValue(DECLARED_ACP_VERSIONS, harnessId) ?? null
}
