#!/usr/bin/env node
// Installer + prerequisite check for hmoc-steward-acp.
//
//   node bin/hmoc-steward-acp.mjs --spec "$(pwd)"                 # verify clients, wire global scope
//   node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project [dir] # wire <dir>/opencode.json instead
//   node bin/hmoc-steward-acp.mjs --check [--project dir]         # prerequisites only, no writes
//   node bin/hmoc-steward-acp.mjs --diagnostics [--json]          # redacted report, no writes
//
// Exit codes: 0 ok · 1 opencode missing/not a supported v2 · 2 conflict, invalid override, or no usable Harness · 3 config error
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { applyEdits, findNodeAtLocation, modify, parse, parseTree } from "jsonc-parser"
// Cross-platform behavior comes from the shared plain-JS platform seam.
import {
  envVar, expandFallbackCandidates, expandHomePath, fileUriToPath, findExecutable,
  hasPathSeparator, isAbsolutePathToken, isWslEnvironment, platformOfTarget,
  probeExecutableFile, probeOpenCodeDesktop, resolveCrossOsEnv, resolveGlobalOpenCodeConfigDir, resolveHome,
  resolveManagedAcpBinaryPath, resolveManagedArtifactDir, resolveOsDirs, resolveSupportedTarget, versionSpawn,
} from "../src/cross-os-platform.mjs"
// Detection fold pure leaves come from the shared plain-JS fold, never a bin-local copy.
import {
  ACP_VERSION_SURFACES, CLI_VERSION_SURFACES, DECLARED_ACP_VERSIONS, DECLARED_ACP_VERSIONS_BY_TARGET, HARNESS_ACP_RESOLUTION,
  RUNTIME_HARNESS_IDS, TESTED_BASELINES, UNVERIFIED_SURFACE, classifyOpenCodeHostVersion, declaredAcpVersionFor,
  formatMissingHarnessHint, parseVersionReport, verdictOf,
} from "../src/host-detect-fold.mjs"
import { HARNESS_DIAGNOSTIC_LABELS, HARNESS_MANAGED_ARTIFACTS, HARNESS_PROVIDER_IDS, HARNESS_UI_DESCRIPTORS } from "../src/harness-descriptors.mjs"
import { formatDiagnosticsCliOutput, formatEditInvariantFailure } from "../src/core/conflict-diagnostics.mjs"
import {
  canonicalJson,
  familyOfPluginSpec,
  planInstallerPluginEntries,
  resolveInstallerConfigPath,
  writeInstallerConfigAtomically,
} from "../src/installer-config-scope.mjs"

const PKG = "hmoc-steward-acp"
const VERSION = (() => {
  try {
    const raw = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    if (typeof raw?.version === "string" && raw.version.trim() !== "") return raw.version.trim()
  } catch { /* fall back only if package.json is absent */ }
  return "0.0.0"
})()
// Canonical plugin registration id (src/delegation/server.ts PLUGIN_ID).
// Minus-prefixed plugin entries are remove directives matched against this id
// by the host — they are never install-family specs and are preserved byte-identical.
const PLUGIN_ID = "hmoc-steward-acp"
// Legacy registration id: its data root stays readable as a pre-migration
// managed-artifact fallback; the installer never writes or migrates there.
const LEGACY_PLUGIN_ID = "hivemind-steward-oc-devin"
const FMT = { formattingOptions: { tabSize: 2, insertSpaces: true } }

const family = familyOfPluginSpec

const invokedCmd = (() => {
  const entry = process.argv[1]
  if (typeof entry === "string" && entry !== "") {
    const normalized = entry.replaceAll("\\", "/")
    if (
      normalized === "bin/hmoc-steward-acp.mjs" ||
      (normalized.endsWith("/bin/hmoc-steward-acp.mjs") && !/(?:^|\/)node_modules\//.test(normalized))
    ) {
      return "node bin/hmoc-steward-acp.mjs"
    }
  }
  return PKG
})()

const USAGE = `Usage: ${invokedCmd} [--scope global|project] [--project [dir]] [--spec <spec>] [--check] [--diagnostics [--json]] [--force] [--version]`
const HELP_LINES = [
  USAGE,
  `  --scope project is the same as --project alone (cwd); --project <dir> selects the directory.`,
  `  --check prints read-only host/Harness detection and the resolved target config path (does not verify dist/tui.js or sign-in).`,
  `  --diagnostics emits a redacted compatibility report (--json for raw JSON) without modifying config.`,
  `  The entry is appended after existing plugins (legacy entries upgrade in place); --force applies only when no Harness CLI is detected.`,
]

const fail = (code, lines) => {
  for (const l of lines) console.error(l)
  process.exit(code)
}

const parseArgs = (argv) => {
  const parsed = { version: false, help: false, check: false, diagnostics: false, json: false, force: false, spec: undefined, scope: undefined, project: false, projectDir: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--version" || arg === "-v") parsed.version = true
    else if (arg === "--help" || arg === "-h") parsed.help = true
    else if (arg === "--check") parsed.check = true
    else if (arg === "--diagnostics") parsed.diagnostics = true
    else if (arg === "--json") parsed.json = true
    else if (arg === "--force") parsed.force = true
    else if (arg === "--spec") {
      const next = argv[++i]
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        fail(3, [`[${PKG}] --spec requires a package spec value (npm name, github:owner/repo, path or URL).`])
      }
      parsed.spec = next
    } else if (arg === "--scope") {
      const next = argv[++i]
      if (next !== "global" && next !== "project") fail(3, [`[${PKG}] --scope accepts "global" or "project".`])
      parsed.scope = next
    } else if (arg === "--project") {
      parsed.project = true
      if (typeof argv[i + 1] === "string" && !argv[i + 1].startsWith("-")) parsed.projectDir = argv[++i]
    } else if (["preview", "apply", "--preview", "--apply"].includes(arg)) {
      fail(3, [`[${PKG}] ${arg} is retired; this installer only wires the plugin and checks prerequisites.`])
    } else {
      fail(3, [`[${PKG}] ${arg.startsWith("-") ? "unknown option" : "unexpected argument"}: ${arg}`, USAGE])
    }
  }
  if (parsed.json && !parsed.diagnostics) fail(3, [`[${PKG}] --json requires --diagnostics.`, USAGE])
  return parsed
}

const cli = parseArgs(process.argv.slice(2))

if (cli.version) { console.log(VERSION); process.exit(0) }
if (cli.help) { for (const line of HELP_LINES) console.log(line); process.exit(0) }

// One executable-resolution rule for every declared claim — env overrides,
// plugin-option bins and PATH detection alike: the seam's candidate space
// (explicit path vs PATH×PATHEXT sweep) probed permission-first, no content
// read, no shell, ever.
const hostCtx = resolveCrossOsEnv()
const safeTry = (fn, fallback) => {
  try { return fn() } catch { return fallback }
}
const safeIsExeFile = (p) => safeTry(() => probeExecutableFile(p, hostCtx).ok, false)
const safeOnPath = (bin) => safeTry(() => findExecutable(bin, process.cwd(), hostCtx).resolved, undefined)
const resolveExe = (v) =>
  v === "." || v === ".." ? (safeIsExeFile(path.resolve(v)) ? path.resolve(v) : undefined) : safeOnPath(v)

const canon = canonicalJson

// The guarded JSONC atomic write both write legs share: an exclusively
// owned, uniquely named same-directory temp, then an atomic rename with
// the original file mode preserved.
const atomicConfigWrite = (file, updated) => writeInstallerConfigAtomically(file, updated, { hostCtx, fail, packageName: PKG })

// Plugin entries land as a pure insertion over parseTree spans.
// Only the new entry text and its separating comma are added.
const JSONC_INDENT = " ".repeat(FMT.formattingOptions.tabSize)

// The whitespace between an offset's line start and the offset itself —
// null when the node does not open its own line (a compact container).
const lineIndent = (text, offset) => {
  const start = text.lastIndexOf("\n", offset - 1) + 1
  const lead = text.slice(start, offset)
  return /^[ \t]*$/.test(lead) ? lead : null
}

const spliceAt = (text, offset, inserted) => `${text.slice(0, offset)}${inserted}${text.slice(offset)}`

const rowJson = (row, indent) =>
  indent === null
    ? JSON.stringify(row)
    : JSON.stringify(row, null, FMT.formattingOptions.tabSize)
        .split("\n")
        .map((line, i) => (i === 0 ? line : indent + line))
        .join("\n")

// Appends rows at an array node's tail by pure insertion — after the last
// element, or directly before `]` when the array is empty.
const appendArrayRows = (text, arrayNode, rows) => {
  const close = arrayNode.offset + arrayNode.length - 1
  const children = arrayNode.children ?? []
  if (children.length === 0) {
    if (text.slice(arrayNode.offset + 1, close).includes("\n")) {
      const closeIndent = lineIndent(text, close) ?? ""
      const indent = closeIndent + JSONC_INDENT
      const body = rows.map((row) => rowJson(row, indent)).join(`,\n${indent}`)
      return spliceAt(text, close, `${indent}${body}\n${closeIndent}`)
    }
    return spliceAt(text, close, rows.map((row) => JSON.stringify(row)).join(", "))
  }
  const last = children[children.length - 1]
  const indent = lineIndent(text, last.offset)
  const separator = indent === null ? ", " : `,\n${indent}`
  return spliceAt(text, last.offset + last.length, separator + rows.map((row) => rowJson(row, indent)).join(separator))
}

// The absent-key case of the same rule: `"<key>": [...]` is appended at
// the object node's tail by pure insertion.
const appendArrayProperty = (text, objectNode, key, rows) => {
  const close = objectNode.offset + objectNode.length - 1
  const children = objectNode.children ?? []
  if (children.length === 0) {
    if (text.slice(objectNode.offset + 1, close).includes("\n")) {
      const closeIndent = lineIndent(text, close) ?? ""
      const propIndent = closeIndent + JSONC_INDENT
      const elemIndent = propIndent + JSONC_INDENT
      const body = rows.map((row) => rowJson(row, elemIndent)).join(`,\n${elemIndent}`)
      return spliceAt(text, close, `${propIndent}"${key}": [\n${elemIndent}${body}\n${propIndent}]\n${closeIndent}`)
    }
    return spliceAt(text, close, `"${key}": [${rows.map((row) => JSON.stringify(row)).join(", ")}]`)
  }
  const last = children[children.length - 1]
  const propIndent = lineIndent(text, last.offset)
  if (propIndent === null) {
    return spliceAt(text, last.offset + last.length, `, "${key}": [${rows.map((row) => JSON.stringify(row)).join(", ")}]`)
  }
  const elemIndent = propIndent + JSONC_INDENT
  const body = rows.map((row) => rowJson(row, elemIndent)).join(`,\n${elemIndent}`)
  return spliceAt(text, last.offset + last.length, `,\n${propIndent}"${key}": [\n${elemIndent}${body}\n${propIndent}]`)
}

// ---- Detection report (--check) ----------------------------------------
// The posture fields are the detection fold's — detected / declared /
// testedBaseline / verdict — composed over the shared fold leaves
// imported above and the seam's versionSpawn and plist primitives; the
// bin adds no probe path or evaluator of its own.
// The managed artifact's registry pin applies only to the installer-selected
// managed path. An owner-selected Antigravity binary has no version witness.
// Keep the table in sync with ANTIGRAVITY_REGISTRY.version and TESTED_BASELINES.
const isCliCompanionPath = (id, resolved) => {
  if (typeof resolved !== "string") return false
  const prefix = HARNESS_MANAGED_ARTIFACTS[id]?.cliCompanionPrefix
  if (typeof prefix !== "string" || prefix === "") return false
  const base = (resolved.split(/[\\/]/).pop() ?? "").toLowerCase()
  const lower = prefix.toLowerCase()
  return base === lower || base.startsWith(`${lower}.`) || base.startsWith(`${lower}-`)
}
const harnessPosture = async (id, resolved, managedSelection = false) => {
  const acpSurface = ACP_VERSION_SURFACES[id] ?? UNVERIFIED_SURFACE
  const surface =
    !managedSelection &&
    resolved !== undefined &&
    acpSurface.kind === "none" &&
    isCliCompanionPath(id, resolved)
      ? CLI_VERSION_SURFACES[id] ?? acpSurface
      : acpSurface
  let detected = null
  let detectedDetail
  if (surface.kind === "none") {
    detectedDetail = surface.reason
  } else if (resolved === undefined) {
    detectedDetail = "unresolved-binary"
  } else {
    try {
      const r = await versionSpawn(resolved, surface.argv, { ctx: hostCtx })
      if (!r.ok) {
        detectedDetail = r.reason
      } else {
        detected = parseVersionReport(r.stdout)
        detectedDetail = detected === null ? "unparsed-report" : "probed"
      }
    } catch {
      detectedDetail = "probe-error"
    }
  }
  const targetDeclared = declaredAcpVersionFor(id, hostCtx.platform, hostCtx.arch, resolved)
  const spec = HARNESS_ACP_RESOLUTION[id]
  const artifactSpec = HARNESS_MANAGED_ARTIFACTS[id]
  const resolvedBase = typeof resolved === "string" ? (resolved.split(/[\\/]/).pop() ?? "").toLowerCase() : ""
  const linuxArchiveManaged =
    artifactSpec !== undefined &&
    typeof artifactSpec.managedArtifactDir === "string" &&
    typeof artifactSpec.managedBinaryPrefix === "string" &&
    hostCtx.platform === "linux" &&
    typeof resolved === "string" &&
    targetDeclared !== null &&
    resolved.replaceAll("\\", "/").includes(`/${artifactSpec.managedArtifactDir}/${targetDeclared}/`) &&
    resolvedBase.startsWith(artifactSpec.managedBinaryPrefix.toLowerCase())
  const versionWitness = (spec?.managedInstall !== true || managedSelection) && !linuxArchiveManaged
  const declared = linuxArchiveManaged ? targetDeclared : (versionWitness ? targetDeclared : null)
  const testedBaseline = linuxArchiveManaged ? null : (versionWitness ? TESTED_BASELINES[id] ?? null : null)
  const detail = linuxArchiveManaged ? `${detectedDetail}; archive-only-unmeasured` : detectedDetail
  return { path: resolved ?? null, detected, detectedDetail: detail, declared, testedBaseline, ...verdictOf({ detected, declared, testedBaseline }) }
}

const OPENCODE_FALLBACKS = [
  { base: "home", relPath: ".opencode/bin/opencode", extensions: [".exe", ".cmd", ".bat"] },
  { base: "home", relPath: ".local/bin/opencode", extensions: [".exe", ".cmd", ".bat"] },
  { base: "localAppData", relPath: "opencode/bin/opencode.exe" },
  { base: "localAppData", relPath: "Microsoft/WindowsApps/opencode.exe" },
]
const opencode =
  safeOnPath("opencode") ??
  expandFallbackCandidates(OPENCODE_FALLBACKS, hostCtx).find((candidate) => safeIsExeFile(candidate))
if (!opencode && !cli.diagnostics) {
  fail(1, [
    `[${PKG}] opencode is not on PATH (or ~/.opencode/bin/opencode).`,
    `This plugin requires OpenCode V2 (a V1 host cannot load the TUI entry).`,
    `Install OpenCode v2 first, then re-run this installer.`,
  ])
}
const ver = opencode ? await versionSpawn(opencode, ["--version"], { ctx: hostCtx }) : { ok: false, reason: "missing", stdout: "" }
const reportedVersion = ver.ok ? String(ver.stdout ?? "").trim() : ""
const hostPosture = classifyOpenCodeHostVersion(reportedVersion)
if (!hostPosture.supported && !cli.diagnostics) {
  const observation = ver.ok ? `reported "${reportedVersion}"` : `failed (${ver.reason})`
  fail(1, [
    `[${PKG}] opencode --version ${observation} — expected v2.1.4 or later v2.x (v3 is not supported).`,
    `Upgrade OpenCode to v2.1.4 or later within v2, then re-run this installer.`,
  ])
}
if (hostPosture.verdict === "newer" && !cli.diagnostics && hostPosture.warning !== undefined) {
  console.error(`[${PKG}] warn: ${hostPosture.warning}`)
}
const hostVersionText = hostPosture.detected

const spec = cli.spec ?? PKG
if (cli.scope === "global" && cli.project) {
  fail(3, [`[${PKG}] --scope global and --project are mutually exclusive — pick one scope.`])
}
const projectScope = cli.project || cli.scope === "project"
const scope =
  projectScope
    ? path.resolve(cli.projectDir !== undefined && cli.projectDir !== "" ? cli.projectDir : ".")
    : resolveGlobalOpenCodeConfigDir(hostCtx)

// An unreachable scope directory still resolves to a new root opencode.json.
// The wiring leg fails at its own write boundary.
const configPath = resolveInstallerConfigPath(scope, (candidate) => {
  try {
    return statSync(candidate, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}, projectScope, hostCtx.platform)

let configError
let text = "{}"
if (existsSync(configPath)) {
  try {
    text = readFileSync(configPath, "utf8")
  } catch (error) {
    if (!cli.diagnostics) throw error
    const reason = error instanceof Error ? error.message : String(error)
    configError = `unreadable config at ${configPath} (${reason})`
  }
}
const errors = []
const config = parse(text, errors, { allowTrailingComma: true })
if (configError === undefined && (errors.length || typeof config !== "object" || config === null || Array.isArray(config))) {
  configError = `invalid JSONC at ${configPath}`
  if (!cli.diagnostics) {
    fail(3, [
      `[${PKG}] cannot safely edit ${configPath} (invalid JSONC).`,
      `Add this entry manually: { "plugins": ["${spec}", ...] }`,
    ])
  }
}
const plugins = configError === undefined && "plugins" in config ? config.plugins : undefined
if (plugins !== undefined && !Array.isArray(plugins)) {
  configError = `non-array "plugins" in ${configPath}`
  if (!cli.diagnostics) {
    fail(3, [`[${PKG}] ${configPath} has a non-array "plugins" — fix or edit manually.`])
  }
}
const entries = Array.isArray(plugins) ? plugins : []

// Plugin-option overrides are explicit executable claims too. They ride on
// this family's existing add entries — the nested `harnesses.<id>.bin`
// facets plus the legacy flat `<harness>_bin` aliases.
const envClaims = []
const optionClaims = []
const addClaim = (target, harness, label, raw) => {
  if (raw === undefined) return
  target.push({ harness, label, bin: raw })
}
// A path-spelled package spec may still load THIS plugin — a
// `.local-builds/<sha>` snapshot, a `file:` spec this installer itself
// wrote, or a fork checkout. Identity is evidence, never spelling: the
// resolved directory's package.json must name a member of this family's
// own name set — the same OLD_BASES/NEW_BASES vocabulary the name-spelled
// path accepts, so a pre-rename install is recognized too (read, never
// executed). Any other outcome — another package, an unresolvable or
// non-path spec — stays foreign and its options are never scanned as our
// claims.
const thisPluginEntry = (spec) => {
  if (family(spec) !== undefined) return true
  try {
    const decoded = fileUriToPath(spec, hostCtx.platform)
    const token = decoded.startsWith("file:") ? decoded.slice(5) : decoded
    const expanded = expandHomePath(token, hostCtx)
    const pathSpelled =
      decoded !== spec || decoded.startsWith("file:") || expanded === "." || expanded === ".." ||
      expanded.startsWith("./") || expanded.startsWith("../") || expanded.startsWith(".\\") || expanded.startsWith("..\\") ||
      (expanded.startsWith(".") && hasPathSeparator(expanded, hostCtx.platform)) || isAbsolutePathToken(expanded, hostCtx.platform)
    if (!pathSpelled) return false
    const dir = isAbsolutePathToken(expanded, hostCtx.platform) ? expanded : path.resolve(path.dirname(configPath), expanded)
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"))
    return pkg !== null && typeof pkg === "object" && !Array.isArray(pkg) && typeof pkg.name === "string" && family(pkg.name) !== undefined
  } catch {
    return false
  }
}
for (const id of RUNTIME_HARNESS_IDS) {
  const resolution = HARNESS_ACP_RESOLUTION[id]
  if (resolution === undefined) continue
  const envKeys = [resolution.envOverride, ...(resolution.envOverrideAliases ?? [])]
  for (const env of envKeys) {
    if (env === null || env === undefined) continue
    const val = envVar(hostCtx.env, env, hostCtx.platform)
    if (val !== undefined) {
      addClaim(envClaims, id, env, val)
      break
    }
  }
}
const runtimeVariantByHarness = {}
const runtimeVariantConflicts = []
const malformedOptionClaims = []
for (const e of entries) {
  if (e === null || typeof e !== "object" || Array.isArray(e) || typeof e.package !== "string") continue
  if (!thisPluginEntry(e.package)) continue
  const options = e.options
  if (options === undefined) continue
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    malformedOptionClaims.push({ label: "option options", bin: options })
    continue
  }
  const harnesses = options.harnesses
  if (harnesses !== undefined) {
    if (harnesses === null || typeof harnesses !== "object" || Array.isArray(harnesses)) {
      malformedOptionClaims.push({ label: "option harnesses", bin: harnesses })
    } else {
      for (const id of RUNTIME_HARNESS_IDS) {
        const keys = new Set([id, ...(HARNESS_ACP_RESOLUTION[id]?.configAliases ?? [])])
        for (const key of keys) {
          if (typeof key !== "string" || key === "") continue
          const row = harnesses[key]
          if (row === undefined) continue
          if (row === null || typeof row !== "object" || Array.isArray(row)) {
            addClaim(optionClaims, id, `option harnesses.${key}`, row)
          } else {
            addClaim(optionClaims, id, `option harnesses.${key}.bin`, row.bin)
            if (row.runtimeVariant === "cli" || row.runtimeVariant === "language-server") {
              if (runtimeVariantByHarness[id] !== undefined && runtimeVariantByHarness[id] !== row.runtimeVariant) {
                if (!runtimeVariantConflicts.includes(id)) runtimeVariantConflicts.push(id)
              } else {
                runtimeVariantByHarness[id] = row.runtimeVariant
              }
            }
          }
        }
      }
    }
  }
  for (const id of RUNTIME_HARNESS_IDS) {
    const alias = HARNESS_ACP_RESOLUTION[id]?.optionBin
    if (alias !== null && alias !== undefined) addClaim(optionClaims, id, `option ${alias}`, options[alias])
  }
}

// Every explicit claim must resolve. An invalid override — missing,
// non-executable, a directory, or a set-but-wrong-typed option value —
// fails closed; it is an operator error to fix, never something --force
// papers over. Valid claims resolve in each harness's declared precedence
// order (`configured-first` vs `env-first`).
const resolvedClaim = {}
const invalidClaims = [...malformedOptionClaims]
for (const id of RUNTIME_HARNESS_IDS) {
  const envFor = envClaims.filter((c) => c.harness === id)
  const optFor = optionClaims.filter((c) => c.harness === id)
  const precedence = HARNESS_ACP_RESOLUTION[id]?.precedence ?? "env-first"
  const ordered = precedence === "configured-first" ? [...optFor, ...envFor] : [...envFor, ...optFor]
  for (const c of ordered) {
    if (typeof c.bin !== "string" || c.bin === "") {
      invalidClaims.push(c)
      continue
    }
    const resolved = resolveExe(c.bin)
    if (resolved === undefined) invalidClaims.push(c)
    else resolvedClaim[c.harness] ??= resolved
  }
}
if (runtimeVariantConflicts.length > 0 && !cli.diagnostics) {
  fail(2, [
    ...runtimeVariantConflicts.map((id) => `[${PKG}] conflicting runtimeVariant for ${id} in ${configPath}: multiple plugin entries disagree; set exactly one of "cli" / "language-server".`),
    `Resolve the conflicting runtimeVariant entries in ${configPath} — --force cannot bypass a runtimeVariant conflict.`,
  ])
}
if (invalidClaims.length && !cli.diagnostics) {
  fail(2, [
    ...invalidClaims.map((c) => `[${PKG}] ${c.label}=${JSON.stringify(c.bin)} is not a regular executable file.`),
    `Fix or remove the invalid explicit override (target config: ${configPath}) — --force cannot bypass an invalid explicit claim.`,
  ])
}

// Independent per-Harness detection, mirroring the runtime launch
// contract the fold's HARNESS_ACP_RESOLUTION declares — explicit claims
// first, then each harness's default command, home fallbacks, and managed
// artifact fallback where declared.
// Keep in sync with src/harness-antigravity.ts (ANTIGRAVITY_REGISTRY.version
// and antigravityManagedRoot) — the version literal rides the profile pin in
// test/installer-independence.test.ts; the layout comes from the seam.
// Only measured per-member managed artifacts can pass runtime verifyManagedSelection.
// Linux 1.5.2 provides an archive-level digest offer only (no per-member manifest),
// so it must not be promoted as a launch-ready managedAgy fallback.
const resolveManagedHarnessBinary = (id) => {
  const artifactSpec = HARNESS_MANAGED_ARTIFACTS[id]
  if (artifactSpec === undefined || typeof artifactSpec.managedArtifactDir !== "string" || artifactSpec.managedBinaryNames === undefined) {
    return undefined
  }
  try {
    const targetKey = resolveSupportedTarget(hostCtx.platform, hostCtx.arch)
    const os = platformOfTarget(targetKey)
    if (os === undefined) return undefined
    const binaryName = artifactSpec.managedBinaryNames[os]
    if (typeof binaryName !== "string" || binaryName === "") return undefined
    const version = (targetKey !== undefined && DECLARED_ACP_VERSIONS_BY_TARGET[id]?.[targetKey]) || DECLARED_ACP_VERSIONS[id]
    if (typeof version !== "string" || version === "") return undefined
    const data = resolveOsDirs(hostCtx).data
    const managedBinaryAt = (pluginId) => {
      const dir = resolveManagedArtifactDir(data, pluginId, artifactSpec.managedArtifactDir, version, os)
      return resolveManagedAcpBinaryPath(dir, binaryName)
    }
    const canonical = managedBinaryAt(PLUGIN_ID)
    if (safeIsExeFile(canonical)) return canonical
    if (safeTry(() => lstatSync(canonical), undefined) !== undefined) return undefined
    const legacy = managedBinaryAt(LEGACY_PLUGIN_ID)
    return safeIsExeFile(legacy) ? legacy : undefined
  } catch {
    return undefined
  }
}
// Per-harness acp-binary resolution driven by the fold's declared launch
// contract — explicit claim (per-harness precedence) → declared PATH commands →
// declared home fallbacks → managed install fallback. A single harness probe
// error warns without blocking healthy harnesses.
const variantCommandFor = (spec, id) => {
  if (typeof spec?.variantCommand !== "string" || spec.variantCommand === "") return undefined
  const active = runtimeVariantByHarness[id] ?? spec.defaultRuntimeVariant ?? "cli"
  if (active === "language-server") return spec.variantCommand
  return typeof spec.defaultCommand === "string" && spec.defaultCommand !== "" ? spec.defaultCommand : spec.variantCommand
}
const resolvedHarness = {}
const managedHarness = {}
for (const id of RUNTIME_HARNESS_IDS) {
  if (resolvedClaim[id] !== undefined) { resolvedHarness[id] = resolvedClaim[id]; continue }
  const spec = HARNESS_ACP_RESOLUTION[id]
  if (spec === undefined) continue
  try {
    const variantCommand = variantCommandFor(spec, id)
    const commands =
      variantCommand !== undefined ? [variantCommand]
        : Array.isArray(spec.commands) && spec.commands.length > 0 ? spec.commands.filter((cmd) => typeof cmd === "string" && cmd !== "")
          : typeof spec.defaultCommand === "string" && spec.defaultCommand !== "" ? [spec.defaultCommand] : []
    for (const cmd of commands) {
      const found = safeOnPath(cmd)
      if (found !== undefined) { resolvedHarness[id] = found; break }
    }
    if (resolvedHarness[id] === undefined) {
      const fallbackSpecs = (spec.homeFallback ?? []).filter((entry) => {
        if (variantCommand === undefined) return true
        const leaf = (entry.relPath.split(/[\\/]/).pop() ?? "").toLowerCase()
        const cmdLower = variantCommand.toLowerCase()
        return leaf === cmdLower || leaf.startsWith(`${cmdLower}.`)
      })
      resolvedHarness[id] = expandFallbackCandidates(fallbackSpecs, hostCtx).find((candidate) => safeIsExeFile(candidate))
    }
    if (resolvedHarness[id] === undefined && spec.managedInstall === true) {
      const managedBin = resolveManagedHarnessBinary(id)
      resolvedHarness[id] = managedBin
      managedHarness[id] = managedBin !== undefined
    }
  } catch (error) {
    console.error(`[${PKG}] warn: ${id} detection failed (${error instanceof Error ? error.message : String(error)}).`)
  }
}
const missing = RUNTIME_HARNESS_IDS.flatMap((id) => {
  if (resolvedHarness[id] !== undefined) return []
  const spec = HARNESS_ACP_RESOLUTION[id]
  const cmdLabel = variantCommandFor(spec, id) ?? spec?.defaultCommand ?? (Array.isArray(spec?.commands) ? spec.commands[0] : undefined) ?? id
  return [formatMissingHarnessHint(id, hostCtx.platform, cmdLabel)]
})
if (cli.diagnostics) {
  const harnesses = await Promise.all(
    RUNTIME_HARNESS_IDS.map(async (id) => ({ id, ...(await harnessPosture(id, resolvedHarness[id], managedHarness[id] === true)) })),
  )
  console.log(
    formatDiagnosticsCliOutput(
      {
        package: { name: PKG, version: VERSION },
        host: { platform: hostCtx.platform, arch: hostCtx.arch, target: resolveSupportedTarget(hostCtx.platform, hostCtx.arch) ?? "unsupported", isWsl: isWslEnvironment(hostCtx), nodeVersion: process.versions.node, bunVersion: process.versions.bun ?? null },
        configPath,
        opencode: {
          resolved: opencode ?? null,
          detected: hostVersionText ?? (reportedVersion.replace(/\s+/g, " ").slice(0, 120) || null),
          supported: hostPosture.supported,
          range: hostPosture.range,
          status: !opencode ? "missing" : hostPosture.status,
          verdict: !opencode ? "unverified" : hostPosture.verdict,
          desktop: probeOpenCodeDesktop(hostCtx),
        },
        harnesses,
        ...(configError === undefined ? {} : { configError }),
        ...(invalidClaims.length === 0 ? {} : { invalidClaims: invalidClaims.map((c) => `${c.label}=${String(c.bin)}`) }),
      },
      { homeDir: resolveHome(hostCtx), env: hostCtx.env, platform: hostCtx.platform, json: cli.json, harnessLabels: HARNESS_DIAGNOSTIC_LABELS },
    ),
  )
  process.exit(0)
}
if (missing.length === RUNTIME_HARNESS_IDS.length && !cli.force) {
  fail(2, [
    `[${PKG}] no usable Harness executable found (target config: ${configPath}):`,
    ...missing.map((m) => `  - ${m}`),
    `The plugin needs at least one Harness. Install a CLI or set a bin override, then re-run.`,
    `Only this missing-all-Harnesses condition allows explicit deferred wiring: pass --force to wire ${configPath} before installing a Harness CLI.`,
  ])
}
for (const m of missing) console.error(`[${PKG}] warn: no usable ${m}.`)

if (cli.check) {
  const summary = RUNTIME_HARNESS_IDS.map((id) => `${id} ${resolvedHarness[id] ?? "(missing)"}`).join(" · ")
  console.log(`[${PKG}] ok: opencode v${hostVersionText} · ${summary}`)
  console.log(`[${PKG}] target config: ${configPath} (scope=${projectScope ? "project" : "global"})`)
  // Detection fold (REQ-SETUP-35/36): the same posture fields the journey
  // reports, composed over the shared spawn and plist primitives — no
  // second version-probe path.
  console.log(`[${PKG}] detection`)
  console.log(
    `  terminal opencode: resolved=${opencode} detected=${hostVersionText} status=${hostPosture.status} verdict=${hostPosture.verdict} (within ${hostPosture.range}; tested=${hostPosture.testedBaseline})`,
  )
  const desktop = probeOpenCodeDesktop(hostCtx)
  if (desktop.status === "evidence") {
    for (const app of desktop.apps) {
      console.log(`  desktop: ${app.app} bundleId=${app.bundleId ?? "unknown"} version=${app.version ?? "unknown"}`)
    }
  } else {
    console.log(`  desktop: unknown (${desktop.reason})`)
  }
  for (const id of RUNTIME_HARNESS_IDS) {
    const posture = await harnessPosture(id, resolvedHarness[id], managedHarness[id] === true)
    console.log(
      `  harness ${id} acpBinary: resolved=${posture.path ?? "null"} detected=${posture.detected ?? "null"} (${posture.detectedDetail}) declared=${posture.declared ?? "null"} tested=${posture.testedBaseline ?? "null"} verdict=${posture.verdict}${posture.disagreement !== undefined ? ` disagreement=${posture.disagreement.join(",")}` : ""}`,
    )
  }
  process.exit(0)
}

const planned = planInstallerPluginEntries(entries, spec, PLUGIN_ID)
if (!planned.ok) {
  if (planned.kind === "multiple-specs") {
    fail(3, [
      `[${PKG}] ${configPath} declares this plugin under multiple distinct specs: ${planned.specs.join(", ")}.`,
      `Each would load a second package with the same plugin id "${PLUGIN_ID}" (the host's "Duplicate plugin ID" failure).`,
      `Keep exactly one spec yourself, then re-run this installer. No changes were written.`,
    ])
  }
  fail(3, [
    `[${PKG}] multiple add entries for ${spec} carry different options — keeping any one would lose the other's settings.`,
    `Merge them yourself, then re-run this installer. No changes were written.`,
  ])
}
const { plans, dropped, covered, blocked } = planned

// Surgical sequential edits against the evolving text: value transforms in
// ascending index order (index-stable), then removals in descending order
// computed from real parseTree spans — element token plus exactly one
// adjacent separator comma — so comments anywhere in the gaps survive. The
// naive modify-removal of a last element reaches back over the previous
// entry's trailing comment and can strand a dangling comma.
let cur = text
for (const p of plans) {
  if (dropped.has(p.i) || p.final === p.target) continue
  const editPath = p.kind === "add-object" ? ["plugins", p.i, "package"] : ["plugins", p.i]
  cur = applyEdits(cur, modify(cur, editPath, spec, FMT))
}
const failEditInvariant = () => {
  const scopeFlag = projectScope
    ? cli.projectDir !== undefined && cli.projectDir !== ""
      ? ` --project ${JSON.stringify(cli.projectDir)}`
      : " --project"
    : ""
  return fail(3, formatEditInvariantFailure({
    packageName: PKG, configPath, platform: hostCtx.platform, arch: hostCtx.arch,
    isWsl: isWslEnvironment(hostCtx), opencodeVersion: hostVersionText ?? undefined, homeDir: resolveHome(hostCtx),
    diagnosticsCommand: `${invokedCmd} --diagnostics${scopeFlag}`,
  }))
}
if (dropped.size) {
  const treeErrors = []
  const tree = parseTree(cur, treeErrors, { allowTrailingComma: true })
  const pluginsNode = tree === undefined ? undefined : findNodeAtLocation(tree, ["plugins"])
  const children = pluginsNode?.children ?? []
  if (treeErrors.length || children.length !== entries.length) failEditInvariant()
  const commaBetween = (from, to) => {
    for (let i = from; i < to; i++) {
      if (cur[i] === "/" && cur[i + 1] === "/") {
        const nl = cur.indexOf("\n", i)
        i = nl === -1 || nl > to ? to : nl
        continue
      }
      if (cur[i] === "/" && cur[i + 1] === "*") {
        const e = cur.indexOf("*/", i + 2)
        i = e === -1 || e + 1 >= to ? to : e + 1
        continue
      }
      if (cur[i] === ",") return i
    }
    return -1
  }
  // The same-line tail after an element token — whitespace, separator or
  // trailing commas, and comments on the element's own line — belongs to
  // the element: a `//` or `/* */` there dies with a dropped entry, while
  // comments on other lines never do.
  const sameLineTail = (from) => {
    let p = from
    let sawComma = false
    for (; ;) {
      while (p < cur.length && (cur[p] === " " || cur[p] === "\t" || cur[p] === "\r")) p++
      if (cur[p] === ",") {
        sawComma = true
        p++
        continue
      }
      if (cur[p] === "/" && cur[p + 1] === "/") {
        const nl = cur.indexOf("\n", p)
        p = nl === -1 ? cur.length : nl
        continue
      }
      if (cur[p] === "/" && cur[p + 1] === "*") {
        const e = cur.indexOf("*/", p + 2)
        if (e === -1 || cur.slice(p, e).includes("\n")) break
        p = e + 2
        continue
      }
      break
    }
    return { end: p, sawComma }
  }
  const spans = []
  const closeBracket = pluginsNode.offset + pluginsNode.length - 1
  for (const i of [...dropped].sort((a, b) => b - a)) {
    const node = children[i]
    const start = node.offset
    const end = node.offset + node.length
    const tail = sameLineTail(end)
    if (i === children.length - 1) {
      spans.push([start, tail.end])
      // A dropped sole element has no preceding separator to remove. When a
      // kept element precedes the trailing dropped run, remove the separator
      // immediately after that kept element so strict JSON keeps no dangling comma.
      let prevKept = i - 1
      while (prevKept >= 0 && dropped.has(prevKept)) prevKept--
      if (prevKept >= 0) {
        const sep = commaBetween(children[prevKept].offset + children[prevKept].length, children[prevKept + 1].offset)
        if (sep < 0) failEditInvariant()
        spans.push([sep, sep + 1])
      }
      if (!tail.sawComma) {
        const trailing = commaBetween(end, closeBracket)
        if (trailing >= 0) spans.push([trailing, trailing + 1])
      }
    } else {
      spans.push([start, tail.end])
      if (!tail.sawComma) {
        const sep = commaBetween(end, children[i + 1].offset)
        if (sep < 0) failEditInvariant()
        spans.push([sep, sep + 1])
      }
    }
  }
  // Adjacent dropped elements can claim the same separator comma: the earlier
  // element's same-line tail consumes it and the later element's span claims
  // it again. Merge overlapping or touching half-open spans first, so the
  // descending splice never edits bytes shifted by an earlier deletion.
  spans.sort((a, b) => a[0] - b[0])
  const merged = []
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1]
    if (last !== undefined && s <= last[1]) last[1] = Math.max(last[1], e)
    else merged.push([s, e])
  }
  for (let k = merged.length - 1; k >= 0; k--) cur = cur.slice(0, merged[k][0]) + cur.slice(merged[k][1])
}
if (!covered && !blocked) {
  // modify() re-prints the
  // element — or the whole enclosing line — it inserts after, so the
  // append lands as a pure insertion over parseTree spans.
  const appendTree = parseTree(cur, [], { allowTrailingComma: true })
  // `config.plugins` reads last-wins on duplicate keys, so the append
  // targets the last matching property — never findNodeAtLocation, which
  // returns the first.
  let pluginsNode
  if (appendTree !== undefined && appendTree.type === "object") {
    for (const child of appendTree.children ?? []) {
      if (child.type === "property" && child.children?.[0]?.value === "plugins") {
        pluginsNode = child.children[1]
      }
    }
  }
  if (appendTree === undefined || appendTree.type !== "object" || (pluginsNode !== undefined && pluginsNode.type !== "array")) {
    failEditInvariant()
  }
  cur =
    pluginsNode === undefined
      ? appendArrayProperty(cur, appendTree, "plugins", [spec])
      : appendArrayRows(cur, pluginsNode, [spec])
}

// Boundary validation before any write: the final text must parse cleanly
// under the host's own options, hold exactly the projected ops, and keep
// every unrelated top-level key — otherwise fail closed, file untouched.
if (cur !== text) {
  const expected = plans
    .filter((p) => !dropped.has(p.i))
    .map((p) => {
      if (p.kind === "remove") return `-${p.target}`
      if (p.kind === "add-string") return p.final
      if (p.kind === "add-object") return { ...entries[p.i], package: p.final }
      return entries[p.i]
    })
  if (!covered && !blocked) expected.push(spec)
  const checkErrors = []
  const checkDoc = parse(cur, checkErrors, { allowTrailingComma: true })
  const { plugins: _expectedPlugins, ...expectedMeta } = config
  const { plugins: checkPlugins, ...checkMeta } =
    checkDoc !== null && typeof checkDoc === "object" && !Array.isArray(checkDoc) ? checkDoc : {}
  if (
    checkErrors.length ||
    !Array.isArray(checkPlugins) ||
    canon(checkPlugins) !== canon(expected) ||
    canon(checkMeta) !== canon(expectedMeta)
  ) {
    failEditInvariant()
  }
}

if (cur === text) {
  console.log(
    blocked
      ? `[${PKG}] disabled by a disable selector in ${configPath}; remove -hmoc-steward-acp (or legacy -hivemind-steward-oc-devin) to enable.`
      : `[${PKG}] already configured in ${configPath}`,
  )
} else {
  const updated = cur.endsWith("\n") ? cur : cur + "\n"
  atomicConfigWrite(configPath, updated)
  console.log(
    blocked
      ? `[${PKG}] disabled by a disable selector in ${configPath}; remove -hmoc-steward-acp (or legacy -hivemind-steward-oc-devin) to enable.`
      : `[${PKG}] configured "${spec}" in ${configPath}`,
  )
}

console.log(`[${PKG}] next: activate with the "Reload configuration" action (location.reload) or \`opencode reload\` — the same host operation, no service restart for config writes (unwatched local dependencies may still need one).`)
const formatSignInCommands = (id, label) => {
  const parts = label.split(" / ").map((part) => `\`${part}\``)
  if (HARNESS_UI_DESCRIPTORS[id]?.defaultAuthKind === "oauth-personal") {
    parts.push("`/connect`")
  }
  return parts.join(" / ")
}
const providerLabelFor = (id) => (Object.hasOwn(HARNESS_PROVIDER_IDS, id) ? HARNESS_PROVIDER_IDS[id] : id)
const authSummary = RUNTIME_HARNESS_IDS
  .map((id) => {
    const signIn = HARNESS_ACP_RESOLUTION[id]?.signInLabel
    const label = providerLabelFor(id)
    return signIn ? `${label} (${formatSignInCommands(id, signIn)})` : label
  })
  .join(", ")
console.log(`[${PKG}] auth if prompted: ${authSummary}.`)
const runnerFallbacks = RUNTIME_HARNESS_IDS.flatMap((id) => {
  const spec = HARNESS_ACP_RESOLUTION[id]
  if (!Array.isArray(spec?.fallbackCommands) || !spec.fallbackCommands.includes("npx")) return []
  const activeVariant = runtimeVariantByHarness[id] ?? spec.defaultRuntimeVariant
  const isVariant =
    activeVariant === "language-server" &&
    typeof spec.variantInstallPackage === "string" &&
    spec.variantInstallPackage !== ""
  const pkg = isVariant ? spec.variantInstallPackage : typeof spec.installPackage === "string" ? spec.installPackage : undefined
  if (pkg === undefined) return []
  const ver = isVariant
    ? typeof spec.variantInstallVersion === "string" && spec.variantInstallVersion !== ""
      ? spec.variantInstallVersion
      : undefined
    : DECLARED_ACP_VERSIONS[id]
  const pinned = ver ? `${pkg}@${ver}` : pkg
  const sub = Array.isArray(spec.acpSubcommand) && spec.acpSubcommand.length > 0 ? ` ${spec.acpSubcommand.join(" ")}` : ""
  return [`${providerLabelFor(id)} (\`npx -y ${pinned}${sub}\`)`]
})
if (runnerFallbacks.length > 0) {
  console.log(`[${PKG}] pinned runner fallback (on-demand only, never auto-downloaded at startup): ${runnerFallbacks.join(", ")}.`)
}
