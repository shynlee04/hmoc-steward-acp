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
  return disagreement.length === 0 ? { verdict: "consistent" } : { verdict: "mismatch", disagreement }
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
  // agy_acp_server.par carries no supported version surface.
  antigravity: Object.freeze({ kind: "none", reason: "no-documented-version-surface" }),
  // @agentclientprotocol/claude-agent-acp --version
  "claude-acp": Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // cursor-agent --version
  cursor: Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // @github/copilot --version
  "github-copilot": Object.freeze({ kind: "argv", argv: Object.freeze(["--version"]) }),
  // Quarantined bun-runtime artifact: bun --version reports the runtime, not the worker.
  freebuff: Object.freeze({ kind: "none", reason: "runtime-version-not-the-artifact" }),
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
  "claude-acp": "0.115.1",
  cursor: "2026.12.04",
  "github-copilot": "1.0.122",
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
    variantCommand: "copilot-language-server",
    fallbackCommands: Object.freeze(["npx"]),
    homeFallback: Object.freeze([
      Object.freeze({ base: "home", relPath: ".local/bin/copilot", extensions: Object.freeze([".exe", ".cmd"]) }),
      Object.freeze({ base: "home", relPath: ".local/bin/copilot-language-server", extensions: Object.freeze([".exe", ".cmd"]) }),
    ]),
    managedInstall: false,
  }),
})
