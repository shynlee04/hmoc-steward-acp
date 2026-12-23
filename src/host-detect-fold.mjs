// Host detection fold leaves (SET-24/SET-28): the pure, I/O-free leaves
// of the detection fold — the version-report parse, the three-posture
// verdict pairing, the documented version surfaces and the shipped
// tested baselines. Plain JavaScript so the packaged Node installer
// (bin/hmoc-steward-acp.mjs) and TypeScript callers consume exactly this
// seam directly.
// `src/host-detect-fold.d.mts` declares the shared contract — keep both
// in sync with the exports below.
//
// detected       — the bounded local probe's answer (versionSpawn) or a
//                  named gap; null when nothing measured
// declared       — the profile acpVersion pin; never presented as
//                  measured
// testedBaseline — the development witness the artifact was verified
//                  against; absent where no shipped witness exists

// The probe's answer: the first whitespace token on the first non-empty
// line that opens with an optional `v` and a dotted version run — real
// captured shapes are `devin 3000.12.43 (517d03d73926)`, `opencode v2.2.7`
// and bare semver. A report with no version token is not a version.
const VERSION_TOKEN = /^v?(\d+\.\d+[\w.+~-]*)/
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

// Compare only within the same artifact line: every non-null pair either
// agrees or names its disagreement. Fewer than two fields present is
// unverified — nothing measured against, nothing convicted.
// Build metadata (`+...`) or a CalVer/commit build hash suffix (`-<hex>`) on
// a probed report agrees with the matching unsuffixed pin while keeping
// semver prereleases (`-beta.1`, `-rc.1`) and differing explicit build SHAs
// distinct.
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

// Single owner of OpenCode V2 host version parsing and compatibility verdict
// classification (ACP-V2-62): distinguishes supported strictly-newer hosts
// (`verdict: "newer"`, warn-and-proceed without `--force`) from unsupported
// `<2.1.4` or `>=3.0.0` hosts (`verdict: "mismatch"`, fail-closed).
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
  const spec = HARNESS_ACP_RESOLUTION[harnessId]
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
  const linuxManagedAbsent =
    spec.managedInstall === true &&
    platform === "linux" &&
    declaredAcpVersionFor(harnessId, platform) !== (TESTED_BASELINES[harnessId] ?? null)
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

// Documented version surfaces per artifact — enumerated, never guessed.
// An unlisted id resolves to UNVERIFIED_SURFACE: detected stays null and
// the gap is named rather than a `--version` blind-fired at a foreign
// binary.
export const UNVERIFIED_SURFACE = Object.freeze({
  kind: "none",
  reason: "unverified-version-recipe",
})

export const ACP_VERSION_SURFACES = Object.freeze({
  // devin --version — documented; baseline output `devin 3000.12.43 (517d03d73926)`.
  devin: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // agy --version (the agy CLI is the default darwin-arm64 ACP entry).
  antigravity: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // @agentclientprotocol/claude-agent-acp --version
  "claude-acp": Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // cursor-agent --version
  cursor: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // @github/copilot --version
  "github-copilot": Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
})

export const CLI_VERSION_SURFACES = Object.freeze({
  // devin --version
  devin: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // agy --version
  antigravity: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // @agentclientprotocol/claude-agent-acp --version
  "claude-acp": Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // cursor-agent --version
  cursor: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // @github/copilot --version
  "github-copilot": Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
})

// Shipped development witnesses. The managed Antigravity artifact's
// registry pin is the version this slice was verified against — the one
// testedBaseline that ships. The plain-JS fold cannot import the
// TypeScript profile, so the literal is pinned equal to
// ANTIGRAVITY_REGISTRY.version (src/harness-antigravity.ts) by
// test/host-detect-fold.test.ts; every other artifact carries no runtime
// witness.
export const TESTED_BASELINES = Object.freeze({
  antigravity: "1.4.3",
})

// The registered harness ids in registration order — the detection
// report's enumeration contract. The plain-JS fold cannot import the
// TypeScript registry, so the literal is pinned equal to
// REGISTERED_PROFILES.map((p) => p.id) (src/harness-profile.ts) by
// test/installer-independence.test.ts.
export const REGISTERED_HARNESS_IDS = Object.freeze([
  "devin",
  "antigravity",
  "claude-acp",
  "cursor",
  "github-copilot",
])

export const RUNTIME_HARNESS_IDS = Object.freeze([
  "devin",
  "antigravity",
  "claude-acp",
  "cursor",
  "github-copilot",
])

// The declared acpVersion pin per harness — never presented as measured.
// Pinned equal to each profile's launch.acpVersion by
// test/installer-independence.test.ts; an unlisted id carries no declared
// pin (PATH resolution may select another version than the observed one).
export const DECLARED_ACP_VERSIONS = Object.freeze({
  antigravity: "1.4.3",
  "claude-acp": "0.118.1",
  cursor: "2026.12.10",
  "github-copilot": "1.0.129",
})

export const DECLARED_ACP_VERSIONS_BY_TARGET = Object.freeze({
  antigravity: Object.freeze({
    "darwin-arm64": "1.4.3",
    "darwin-x64": "1.4.3",
    "win32-x64": "1.4.3",
    "win32-arm64": "1.4.3",
    "linux-x64": "1.5.2",
    "linux-arm64": "1.5.2",
  }),
})

const isStandaloneAgyCliPath = (resolvedPath) => {
  if (typeof resolvedPath !== "string" || resolvedPath === "") return false
  const base = (resolvedPath.split(/[\\/]/).pop() ?? "").toLowerCase()
  return /^agy(?:$|[.-])/.test(base)
}

export const declaredAcpVersionFor = (harnessId, platform, arch, resolvedPath) => {
  if (harnessId === "antigravity" && isStandaloneAgyCliPath(resolvedPath)) {
    return null
  }
  const byTarget = DECLARED_ACP_VERSIONS_BY_TARGET[harnessId]
  if (byTarget !== undefined && typeof platform === "string" && platform !== "") {
    if (typeof arch === "string" && arch !== "") {
      const exact = byTarget[`${platform}-${arch}`]
      if (exact !== undefined) return exact
    }
    const prefix = `${platform}-`
    for (const [target, version] of Object.entries(byTarget)) {
      if (target.startsWith(prefix)) return version
    }
  }
  return DECLARED_ACP_VERSIONS[harnessId] ?? null
}

// Per-harness acp-binary resolution — the same launch contract the
// runtime profiles declare, projected to the fields a prompt-free
// installer needs: the env claim, the flat option alias, the default
// PATH command with its declared home fallbacks, and whether the
// plugin's managed artifact is the configured fallback (managed
// resolution itself rides the seam, not this table). Field-by-field
// parity with each profile's launch/options declarations is pinned by
// test/installer-independence.test.ts.
export const HARNESS_ACP_RESOLUTION = Object.freeze({
  devin: Object.freeze({
    envOverride: "DEVIN_BIN",
    precedence: "configured-first",
    optionBin: "devin_bin",
    defaultCommand: "devin",
    acpSubcommand: Object.freeze(["acp"]),
    signInLabel: "devin auth login",
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/devin", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "localAppData", relPath: "devin/cli/bin/devin.exe" }),
      Object.freeze({ base: "localAppData", relPath: "Microsoft/WindowsApps/devin.exe" }),
    ]),
    managedInstall: false,
  }),
  antigravity: Object.freeze({
    envOverride: "AGY_ACP_BIN",
    precedence: "env-first",
    optionBin: "antigravity_bin",
    defaultCommand: "agy",
    acpSubcommand: Object.freeze(["acp"]),
    signInLabel: "agy acp --login",
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/agy", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "localAppData", relPath: "agy/bin/agy.exe" }),
      Object.freeze({ base: "localAppData", relPath: "Microsoft/WindowsApps/agy.exe" }),
    ]),
    managedInstall: true,
  }),
  "claude-acp": Object.freeze({
    envOverride: "CLAUDE_ACP_BIN",
    envOverrideAliases: Object.freeze(["CLAUDE_CODE_ACP"]),
    precedence: "env-first",
    optionBin: "claude_bin",
    defaultCommand: "claude-agent-acp",
    acpSubcommand: Object.freeze([]),
    installPackage: "@agentclientprotocol/claude-agent-acp",
    signInLabel: "claude auth login",
    fallbackCommands: Object.freeze(["npx"]),
    configAliases: Object.freeze(["claude"]),
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/claude-agent-acp", extensions: Object.freeze([".exe", ".cmd"]) }),
    ]),
    managedInstall: false,
  }),
  cursor: Object.freeze({
    envOverride: "CURSOR_AGENT_BIN",
    envOverrideAliases: Object.freeze(["GROK_AGENT_BIN"]),
    precedence: "env-first",
    optionBin: "cursor_bin",
    defaultCommand: "cursor-agent",
    acpSubcommand: Object.freeze(["acp"]),
    signInLabel: "grok login / cursor-agent login",
    commands: Object.freeze(["cursor-agent", "agent", "grok"]),
    configAliases: Object.freeze(["grok-build", "grok"]),
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/cursor-agent", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "home", relPath: ".grok/bin/agent-host", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "home", relPath: ".local/bin/grok", extensions: Object.freeze([".exe", ".cmd"]) }),
    ]),
    managedInstall: false,
  }),
  "github-copilot": Object.freeze({
    envOverride: "COPILOT_ACP_BIN",
    precedence: "env-first",
    optionBin: "copilot_bin",
    defaultCommand: "copilot",
    acpSubcommand: Object.freeze(["--acp"]),
    installPackage: "@github/copilot",
    variantCommand: "copilot-language-server",
    variantInstallPackage: "@github/copilot-language-server",
    defaultRuntimeVariant: "cli",
    signInLabel: "copilot login",
    fallbackCommands: Object.freeze(["npx"]),
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/copilot", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "home", relPath: ".local/bin/copilot-language-server", extensions: Object.freeze([".exe", ".cmd"]) }),
    ]),
    managedInstall: false,
  }),
})
