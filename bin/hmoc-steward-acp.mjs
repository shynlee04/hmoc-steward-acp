#!/usr/bin/env node
// Installer + prerequisite check for hmoc-steward-acp.
//
//   node bin/hmoc-steward-acp.mjs --spec "$(pwd)"                 # verify clients, wire global scope
//   node bin/hmoc-steward-acp.mjs --spec "$(pwd)" --project [dir] # wire <dir>/opencode.json instead
//   node bin/hmoc-steward-acp.mjs --check [--project dir]         # prerequisites only, no writes
//   node bin/hmoc-steward-acp.mjs --diagnostics [--json]          # redacted report, no writes
//
// Exit codes: 0 ok · 1 opencode missing/not a supported v2 · 2 conflict, invalid override, or no usable Harness · 3 config error
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { parse } from "jsonc-parser"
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
  familyOfPluginSpec,
  planInstallerPluginEntries,
  resolveInstallerConfigPath,
  writeInstallerConfigAtomically,
} from "../src/installer-config-scope.mjs"
import {
  applyConfiguredPluginEntry,
  createReadlinePrompt,
  findHarnessOptInConflicts,
  isCompatibilityHarnessId,
  isInteractiveTerminal,
  runInteractiveConfigure,
} from "../src/installer-configure.mjs"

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

const USAGE = `Usage: ${invokedCmd} [--scope global|project] [--project [dir]] [--spec <spec>] [--configure [--reset]] [--check] [--diagnostics [--json]] [--force] [--version]`
const HELP_LINES = [
  USAGE,
  `  --scope project is the same as --project alone (cwd); --project <dir> selects the directory.`,
  `  --configure launches an interactive guided setup for scope, bridge isolation, deny policy, and binary overrides (requires a TTY; add --reset to clear saved optIn/bin overrides).`,
  `  --check prints read-only host/Harness detection and the resolved target config path (does not verify dist/tui.js or sign-in).`,
  `  --diagnostics emits a redacted compatibility report (--json for raw JSON) without modifying config.`,
  `  The entry is appended after existing plugins (legacy entries upgrade in place); --force applies only when no active Harness CLI is detected.`,
]

const fail = (code, lines) => {
  for (const l of lines) console.error(l)
  process.exit(code)
}

const parseArgs = (argv) => {
  const parsed = { version: false, help: false, configure: false, reset: false, check: false, diagnostics: false, json: false, force: false, spec: undefined, scope: undefined, project: false, projectDir: undefined }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--version" || arg === "-v") parsed.version = true
    else if (arg === "--help" || arg === "-h") parsed.help = true
    else if (arg === "--configure") parsed.configure = true
    else if (arg === "--reset") parsed.reset = true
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
  if (parsed.reset && !parsed.configure) fail(3, [`[${PKG}] --reset requires --configure.`, USAGE])
  if (parsed.configure && (parsed.check || parsed.diagnostics)) {
    fail(3, [`[${PKG}] --configure cannot be combined with --check or --diagnostics.`, USAGE])
  }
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
const isTruthyCi = (value) => {
  if (typeof value !== "string") return false
  const normalized = value.trim().toLowerCase()
  return normalized !== "" && normalized !== "0" && normalized !== "false"
}
if (cli.configure && (isTruthyCi(envVar(hostCtx.env, "CI", hostCtx.platform)) || !isInteractiveTerminal())) {
  fail(3, [
    `[${PKG}] --configure requires an interactive terminal (TTY) outside CI.`,
    `Edit opencode.json declaratively or manage Harness options inside OpenCode with /acp-harnesses.`,
  ])
}
const safeTry = (fn, fallback) => {
  try { return fn() } catch { return fallback }
}
const safeIsExeFile = (p) => safeTry(() => probeExecutableFile(p, hostCtx).ok, false)
const safeOnPath = (bin) => safeTry(() => findExecutable(bin, process.cwd(), hostCtx).resolved, undefined)
const resolveExe = (v) =>
  v === "." || v === ".." ? (safeIsExeFile(path.resolve(v)) ? path.resolve(v) : undefined) : safeOnPath(v)

// The guarded JSONC atomic write both write legs share: an exclusively
// owned, uniquely named same-directory temp, then an atomic rename with
// the original file mode preserved.
const atomicConfigWrite = (file, updated) => writeInstallerConfigAtomically(file, updated, { hostCtx, fail, packageName: PKG })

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
const isFileAt = (candidate) => {
  try { return statSync(candidate, { throwIfNoEntry: false })?.isFile() === true } catch { return false }
}
const resolveScopeConfigPath = (isProject) => {
  const targetDir = isProject
    ? path.resolve(cli.projectDir !== undefined && cli.projectDir !== "" ? expandHomePath(cli.projectDir, hostCtx) : ".")
    : resolveGlobalOpenCodeConfigDir(hostCtx)
  return resolveInstallerConfigPath(targetDir, isFileAt, isProject, hostCtx.platform)
}
const readScopeConfig = (isProject, strict) => {
  const targetPath = resolveScopeConfigPath(isProject)
  let err
  let rawText = "{}"
  if (existsSync(targetPath)) {
    try {
      rawText = readFileSync(targetPath, "utf8")
    } catch (error) {
      if (strict) throw error
      err = `unreadable config at ${targetPath} (${error instanceof Error ? error.message : String(error)})`
    }
  }
  const parseErrors = []
  const parsedDoc = parse(rawText, parseErrors, { allowTrailingComma: true })
  if (err === undefined && (parseErrors.length || typeof parsedDoc !== "object" || parsedDoc === null || Array.isArray(parsedDoc))) {
    err = `invalid JSONC at ${targetPath}`
    if (strict) {
      fail(3, [
        `[${PKG}] cannot safely edit ${targetPath} (invalid JSONC).`,
        `Add this entry manually: { "plugins": ["${spec}", ...] }`,
      ])
    }
  }
  const rawPlugins = err === undefined && "plugins" in parsedDoc ? parsedDoc.plugins : undefined
  if (rawPlugins !== undefined && !Array.isArray(rawPlugins)) {
    err = `non-array "plugins" in ${targetPath}`
    if (strict) fail(3, [`[${PKG}] ${targetPath} has a non-array "plugins" — fix or edit manually.`])
  }
  return { configPath: targetPath, text: rawText, entries: Array.isArray(rawPlugins) ? rawPlugins : [], configError: err }
}

// Plugin-option overrides are explicit executable claims too. They ride on
// this family's existing add entries — the nested `harnesses.<id>.bin`
// facets plus the legacy flat `<harness>_bin` aliases.
const envClaims = []
const addClaim = (target, harness, label, raw) => {
  if (raw === undefined) return
  target.push({ harness, label, bin: raw })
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

// A path-spelled package spec may still load THIS plugin — a
// `.local-builds/<sha>` snapshot, a `file:` spec this installer itself
// wrote, or a fork checkout. Identity is evidence, never spelling: the
// resolved directory's package.json must name a member of this family's
// own name set — the same OLD_BASES/NEW_BASES vocabulary the name-spelled
// path accepts, so a pre-rename install is recognized too (read, never
// executed). Any other outcome — another package, an unresolvable or
// non-path spec — stays foreign and its options are never scanned as our
// claims.
const verifiedPackageJsonInDir = (dir, pkgPath) => {
  const lst = safeTry(() => lstatSync(pkgPath), undefined)
  if (lst === undefined || !lst.isFile() || lst.isSymbolicLink()) return undefined
  const realDir = safeTry(() => realpathSync(dir), undefined)
  const realPkg = safeTry(() => realpathSync(pkgPath), undefined)
  return realDir !== undefined && realPkg !== undefined && path.dirname(realPkg) === realDir ? realPkg : undefined
}

const findEnclosingPackageJson = (entryFilePath) => {
  let cur = path.dirname(entryFilePath)
  while (true) {
    if (path.basename(cur).toLowerCase() === "node_modules") return undefined
    const candidate = path.join(cur, "package.json")
    if (safeTry(() => lstatSync(candidate), undefined) !== undefined) {
      return verifiedPackageJsonInDir(cur, candidate)
    }
    const parent = path.dirname(cur)
    if (parent === cur) return undefined
    cur = parent
  }
}

const thisPluginEntryFor = (cfgPath, onMissingOrError) => (candidate) => {
  if (family(candidate) !== undefined) return true
  let decoded
  try {
    decoded = fileUriToPath(candidate, hostCtx.platform)
  } catch (error) {
    const code = error && typeof error === "object" && typeof error.code === "string"
      ? error.code
      : error instanceof Error && error.message
        ? error.message
        : "invalid file URI"
    onMissingOrError?.(candidate, code)
    return false
  }
  const token = decoded.startsWith("file:") ? decoded.slice(5) : decoded
  const expanded = expandHomePath(token, hostCtx)
  const pathSpelled =
    decoded !== candidate || decoded.startsWith("file:") || expanded === "." || expanded === ".." ||
    expanded.startsWith("./") || expanded.startsWith("../") || expanded.startsWith(".\\") || expanded.startsWith("..\\") ||
    (expanded.startsWith(".") && hasPathSeparator(expanded, hostCtx.platform)) || isAbsolutePathToken(expanded, hostCtx.platform)
  if (!pathSpelled) return false
  const target = isAbsolutePathToken(expanded, hostCtx.platform) ? expanded : path.resolve(path.dirname(cfgPath), expanded)
  let realTarget
  let st
  try {
    realTarget = realpathSync(target)
    st = statSync(realTarget)
  } catch (error) {
    const code = error && typeof error === "object" && typeof error.code === "string" ? error.code : "unreadable"
    onMissingOrError?.(candidate, code === "ENOENT" ? "ENOENT: path not found" : code)
    return false
  }
  const pkgPath = st.isFile()
    ? findEnclosingPackageJson(realTarget)
    : st.isDirectory()
      ? verifiedPackageJsonInDir(realTarget, path.join(realTarget, "package.json"))
      : undefined
  if (pkgPath === undefined) {
    onMissingOrError?.(candidate, "ENOENT: enclosing package.json not found")
    return false
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
    return pkg !== null && typeof pkg === "object" && !Array.isArray(pkg) && typeof pkg.name === "string" && family(pkg.name) !== undefined
  } catch (error) {
    const code = error && typeof error === "object" && typeof error.code === "string" ? error.code : "invalid package.json"
    onMissingOrError?.(candidate, code)
    return false
  }
}

const findExistingPluginEntry = (list, isStewardSpec) => {
  const specIsSteward = family(spec) === "new" || isStewardSpec(spec)
  return list.find((e) => {
    if (typeof e === "string") {
      return !e.startsWith("-") && (e === spec || (specIsSteward && (family(e) !== undefined || isStewardSpec(e))))
    }
    return (
      e !== null &&
      typeof e === "object" &&
      !Array.isArray(e) &&
      typeof e.package === "string" &&
      (e.package === spec || (specIsSteward && family(e.package) !== undefined) || isStewardSpec(e.package))
    )
  })
}

const extractClaimsFromOptionsList = (optionsList) => {
  const optionClaims = []
  const malformedOptionClaims = []
  const optionConflicts = []
  const compatOptIn = {}
  const compatBridge = {}
  for (const options of optionsList) {
    if (options === undefined) continue
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      malformedOptionClaims.push({ label: "option options", bin: options })
      continue
    }
    optionConflicts.push(...findHarnessOptInConflicts(options))
    const harnesses = options.harnesses
    if (harnesses !== undefined) {
      if (harnesses === null || typeof harnesses !== "object" || Array.isArray(harnesses)) {
        malformedOptionClaims.push({ label: "option harnesses", bin: harnesses })
      } else {
        for (const id of RUNTIME_HARNESS_IDS) {
          const keys = new Set([id, ...(HARNESS_ACP_RESOLUTION[id]?.configAliases ?? [])])
          for (const key of keys) {
            if (typeof key !== "string" || key === "" || !Object.hasOwn(harnesses, key)) continue
            const row = harnesses[key]
            if (row === undefined) continue
            if (row === null || typeof row !== "object" || Array.isArray(row)) {
              addClaim(optionClaims, id, `option harnesses.${key}`, row)
            } else {
              addClaim(optionClaims, id, `option harnesses.${key}.bin`, row.bin)
              if (isCompatibilityHarnessId(id) && typeof row.optIn === "boolean") compatOptIn[id] ??= row.optIn
              if (typeof row.bridge === "boolean" || row.bridge === "same-provider" || row.bridge === "same-provider-auto") {
                compatBridge[id] = true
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
  return { resolvedClaim, compatOptIn, compatBridge, invalidClaims, optionConflicts }
}

const inspectScopeConfig = (isProject, strict) => {
  const loaded = readScopeConfig(isProject, strict)
  const missingLocalSpecs = []
  const missingLocalSeen = new Set()
  const recordMissingLocalSpec = (candidate, detail) => {
    const key = `${candidate}\u0000${detail}`
    if (missingLocalSeen.has(key)) return
    missingLocalSeen.add(key)
    missingLocalSpecs.push(`${candidate} (${detail})`)
  }
  const isStewardSpec = thisPluginEntryFor(loaded.configPath)
  const isStewardConfigEntry = thisPluginEntryFor(loaded.configPath, recordMissingLocalSpec)
  const optionsList = []
  for (const e of loaded.entries) {
    if (typeof e === "string") {
      if (!e.startsWith("-")) isStewardConfigEntry(e)
      continue
    }
    if (e === null || typeof e !== "object" || Array.isArray(e) || typeof e.package !== "string") continue
    if (!isStewardConfigEntry(e.package)) continue
    optionsList.push(e.options)
  }
  const claims = extractClaimsFromOptionsList(optionsList)
  const planned = loaded.configError === undefined
    ? planInstallerPluginEntries(loaded.entries, spec, PLUGIN_ID, { isStewardSpec })
    : undefined
  return {
    ...loaded,
    projectScope: isProject,
    isStewardSpec,
    missingLocalSpecs,
    ...claims,
    planned,
    existingEntry: findExistingPluginEntry(loaded.entries, isStewardSpec),
  }
}

const failScopeClaimErrors = (state) => {
  if (state.optionConflicts.length > 0) {
    fail(2, [
      ...state.optionConflicts.map((msg) => `[${PKG}] ${msg}.`),
      `Fix the conflicting or invalid plugin options (target config: ${state.configPath}) — --force cannot bypass invalid or conflicting options.`,
    ])
  }
  if (state.invalidClaims.length > 0) {
    fail(2, [
      ...state.invalidClaims.map((c) => `[${PKG}] ${c.label}=${JSON.stringify(c.bin)} is not a regular executable file.`),
      `Fix or remove the invalid explicit override (target config: ${state.configPath}) — --force cannot bypass an invalid explicit claim.`,
    ])
  }
}

const failPlanProblem = (state, options = {}) => {
  if (state.configError !== undefined) {
    fail(3, [
      `[${PKG}] cannot safely edit ${state.configPath} (${state.configError}).`,
      `Fix or edit ${state.configPath} manually, then re-run this installer.`,
    ])
  }
  if (!options.ignoreClaims) failScopeClaimErrors(state)
  if (!state.planned.ok) {
    if (state.planned.kind === "multiple-specs") {
      fail(3, [
        `[${PKG}] ${state.configPath} declares this plugin under multiple distinct specs: ${state.planned.specs.join(", ")}.`,
        `Each would load a second package with the same plugin id "${PLUGIN_ID}" (the host's "Duplicate plugin ID" failure).`,
        `Keep exactly one spec yourself, then re-run this installer. No changes were written.`,
      ])
    }
    fail(3, [
      `[${PKG}] multiple add entries for ${spec} carry different options — keeping any one would lose the other's settings.`,
      `Merge them yourself, then re-run this installer. No changes were written.`,
    ])
  }
}

const projectScope = cli.project || cli.scope === "project"
const scopeCache = new Map()
const getScopeState = (isProject, strict) => {
  const cached = scopeCache.get(isProject)
  if (cached !== undefined && (!strict || cached.configError === undefined)) return cached
  const next = inspectScopeConfig(isProject, strict)
  scopeCache.set(isProject, next)
  return next
}
let activeState = getScopeState(projectScope, !cli.diagnostics && (!cli.configure || cli.project || cli.scope !== undefined))
if (!cli.diagnostics && !cli.configure) failScopeClaimErrors(activeState)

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
const missingHintFor = (id) => {
  const spec = HARNESS_ACP_RESOLUTION[id]
  const cmdLabel = spec?.defaultCommand ?? (Array.isArray(spec?.commands) ? spec.commands[0] : undefined) ?? id
  return formatMissingHarnessHint(id, hostCtx.platform, cmdLabel)
}

// Per-harness acp-binary resolution driven by the fold's declared launch
// contract — explicit claim (per-harness precedence) → declared PATH commands →
// declared home fallbacks → managed install fallback. A single harness probe
// error warns without blocking healthy harnesses.
const evaluateTargetDetection = (state, projectedOptions = undefined) => {
  const effective = projectedOptions === undefined
    ? {
        resolvedClaim: state.resolvedClaim,
        compatOptIn: state.compatOptIn,
        compatBridge: state.compatBridge,
        invalidClaims: state.invalidClaims,
        optionConflicts: state.optionConflicts,
      }
    : extractClaimsFromOptionsList(projectedOptions === null ? [] : [projectedOptions])
  const resolvedHarness = {}
  const managedHarness = {}
  for (const id of RUNTIME_HARNESS_IDS) {
    if (effective.resolvedClaim[id] !== undefined) { resolvedHarness[id] = effective.resolvedClaim[id]; continue }
    const spec = HARNESS_ACP_RESOLUTION[id]
    if (spec === undefined) continue
    try {
      const commands =
        Array.isArray(spec.commands) && spec.commands.length > 0 ? spec.commands.filter((cmd) => typeof cmd === "string" && cmd !== "")
          : typeof spec.defaultCommand === "string" && spec.defaultCommand !== "" ? [spec.defaultCommand] : []
      for (const cmd of commands) {
        const found = safeOnPath(cmd)
        if (found !== undefined) { resolvedHarness[id] = found; break }
      }
      if (resolvedHarness[id] === undefined) {
        resolvedHarness[id] = expandFallbackCandidates(spec.homeFallback ?? [], hostCtx).find((candidate) => safeIsExeFile(candidate))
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
  const isActiveProvider = (id) => {
    if (!isCompatibilityHarnessId(id)) return true
    if (effective.compatOptIn[id] === false) return false
    return (
      effective.compatOptIn[id] === true ||
      effective.resolvedClaim[id] !== undefined ||
      effective.compatBridge[id] === true
    )
  }
  const missingActive = []
  const missingOptionalCompat = []
  const ambientOptionalCompat = []
  let resolvedActiveCount = 0
  for (const id of RUNTIME_HARNESS_IDS) {
    const active = isActiveProvider(id)
    if (resolvedHarness[id] !== undefined) {
      if (active) resolvedActiveCount++
      else ambientOptionalCompat.push(id)
      continue
    }
    if (active) missingActive.push(missingHintFor(id))
    else missingOptionalCompat.push(missingHintFor(id))
  }
  return {
    ...effective,
    resolvedHarness,
    managedHarness,
    missingActive,
    missingOptionalCompat,
    ambientOptionalCompat,
    resolvedActiveCount,
  }
}

const enforceActiveHarnessGate = (configPath, detection) => {
  if (detection.resolvedActiveCount === 0 && !cli.force) {
    const ambientNotes = detection.ambientOptionalCompat.map(
      (id) => `  - optional compatibility harness ${id} detected at ${detection.resolvedHarness[id]} (inactive by default; set harnesses.${id}.optIn: true or install a Tier-1 CLI)`,
    )
    fail(2, [
      `[${PKG}] no usable Harness executable found (target config: ${configPath}):`,
      ...detection.missingActive.map((m) => `  - ${m}`),
      ...ambientNotes,
      `The plugin needs at least one active Harness (Tier-1 CLI or an explicitly opted-in/configured compatibility CLI). Install a CLI or set a bin override, then re-run.`,
      `Only when zero active Harnesses resolve is explicit deferred wiring allowed: pass --force to wire ${configPath} before installing a Harness CLI.`,
    ])
  }
}

const emitDetectionNotes = (state, detection) => {
  for (const entry of state.missingLocalSpecs) console.error(`[${PKG}] warn: local plugin path spec ${entry}.`)
  for (const m of detection.missingActive) console.error(`[${PKG}] warn: no usable ${m}.`)
  for (const m of detection.missingOptionalCompat) console.error(`[${PKG}] info: optional compatibility harness ${m}.`)
}

let activeDetection = evaluateTargetDetection(activeState)
if (cli.diagnostics) {
  const harnesses = await Promise.all(
    RUNTIME_HARNESS_IDS.map(async (id) => ({ id, ...(await harnessPosture(id, activeDetection.resolvedHarness[id], activeDetection.managedHarness[id] === true)) })),
  )
  const diagInvalidClaims = [
    ...activeState.invalidClaims.map((c) => `${c.label}=${String(c.bin)}`),
    ...activeState.optionConflicts,
  ]
  console.log(
    formatDiagnosticsCliOutput(
      {
        package: { name: PKG, version: VERSION },
        host: { platform: hostCtx.platform, arch: hostCtx.arch, target: resolveSupportedTarget(hostCtx.platform, hostCtx.arch) ?? "unsupported", isWsl: isWslEnvironment(hostCtx), nodeVersion: process.versions.node, bunVersion: process.versions.bun ?? null },
        configPath: activeState.configPath,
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
        ...(activeState.configError === undefined ? {} : { configError: activeState.configError }),
        ...(diagInvalidClaims.length === 0 ? {} : { invalidClaims: diagInvalidClaims }),
        ...(activeState.missingLocalSpecs.length === 0 ? {} : { missingLocalSpecs: activeState.missingLocalSpecs }),
      },
      { homeDir: resolveHome(hostCtx), env: hostCtx.env, platform: hostCtx.platform, json: cli.json, harnessLabels: HARNESS_DIAGNOSTIC_LABELS },
    ),
  )
  process.exit(0)
}
if (!cli.configure) {
  enforceActiveHarnessGate(activeState.configPath, activeDetection)
  emitDetectionNotes(activeState, activeDetection)
}

if (cli.check) {
  const summary = RUNTIME_HARNESS_IDS.map((id) => `${id} ${activeDetection.resolvedHarness[id] ?? "(missing)"}`).join(" · ")
  console.log(`[${PKG}] ok: opencode v${hostVersionText} · ${summary}`)
  console.log(`[${PKG}] target config: ${activeState.configPath} (scope=${projectScope ? "project" : "global"})`)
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
    const posture = await harnessPosture(id, activeDetection.resolvedHarness[id], activeDetection.managedHarness[id] === true)
    console.log(
      `  harness ${id} acpBinary: resolved=${posture.path ?? "null"} detected=${posture.detected ?? "null"} (${posture.detectedDetail}) declared=${posture.declared ?? "null"} tested=${posture.testedBaseline ?? "null"} verdict=${posture.verdict}${posture.disagreement !== undefined ? ` disagreement=${posture.disagreement.join(",")}` : ""}`,
    )
  }
  process.exit(0)
}

const disabledMessage = (targetPath) =>
  `[${PKG}] disabled by a disable selector in ${targetPath}; remove -hmoc-steward-acp (or legacy -hivemind-steward-oc-devin) to enable.`

let configuredOptions
if (cli.configure) {
  const scopeFixed = cli.project || cli.scope !== undefined
  const skipPreEditClaims = cli.reset === true
  if (scopeFixed) {
    failPlanProblem(activeState, { ignoreClaims: skipPreEditClaims })
    if (activeState.planned.blocked) {
      console.log(disabledMessage(activeState.configPath))
      process.exit(0)
    }
  }
  const prompt = createReadlinePrompt()
  let result
  try {
    result = await runInteractiveConfigure({
      spec,
      scopeFixed,
      initialProjectScope: projectScope,
      resolveScopeTarget: (isProject) => {
        const state = getScopeState(isProject, false)
        const hasErr =
          state.configError !== undefined ||
          (!skipPreEditClaims && (state.optionConflicts.length > 0 || state.invalidClaims.length > 0)) ||
          !state.planned?.ok
        const detection = hasErr
          ? undefined
          : evaluateTargetDetection(state, skipPreEditClaims ? null : undefined)
        return {
          configPath: state.configPath,
          existingEntry: state.existingEntry,
          ...(detection === undefined ? {} : { detectedHarnesses: detection.resolvedHarness }),
          abortReason: hasErr ? "error" : state.planned.blocked ? "blocked" : undefined,
        }
      },
      existingEntry: activeState.existingEntry,
      reset: cli.reset,
      detectedHarnesses: activeDetection.resolvedHarness,
      resolveExe,
      ask: prompt.ask,
      write: (chunk) => { process.stdout.write(chunk) },
    })
  } finally { prompt.close() }
  if (result.cancelled) {
    if (result.abortReason === "error" && result.projectScope !== undefined) {
      failPlanProblem(getScopeState(result.projectScope, false), { ignoreClaims: skipPreEditClaims })
    }
    if (result.abortReason === "blocked" && result.configPath !== undefined) console.log(disabledMessage(result.configPath))
    process.exit(0)
  }
  activeState = getScopeState(result.projectScope, true)
  failPlanProblem(activeState, { ignoreClaims: true })
  configuredOptions = result.configuredOptions
  activeDetection = evaluateTargetDetection(activeState, configuredOptions)
  failScopeClaimErrors({
    ...activeState,
    invalidClaims: activeDetection.invalidClaims,
    optionConflicts: activeDetection.optionConflicts,
  })
  enforceActiveHarnessGate(activeState.configPath, activeDetection)
  emitDetectionNotes(activeState, activeDetection)
} else {
  failPlanProblem(activeState)
}
const { plans, dropped, covered, blocked } = activeState.planned

const failEditInvariant = () => {
  const scopeFlag = activeState.projectScope
    ? cli.projectDir !== undefined && cli.projectDir !== "" ? ` --project ${JSON.stringify(cli.projectDir)}` : " --project"
    : ""
  return fail(3, formatEditInvariantFailure({
    packageName: PKG, configPath: activeState.configPath, platform: hostCtx.platform, arch: hostCtx.arch,
    isWsl: isWslEnvironment(hostCtx), opencodeVersion: hostVersionText ?? undefined, homeDir: resolveHome(hostCtx),
    diagnosticsCommand: `${invokedCmd} --diagnostics${scopeFlag}`,
  }))
}

const applied = applyConfiguredPluginEntry(
  activeState.text, activeState.entries, plans, dropped, covered, blocked, spec, configuredOptions, FMT, { isStewardSpec: activeState.isStewardSpec },
)
if (!applied.ok) failEditInvariant()
const cur = applied.text

if (!applied.changed) {
  console.log(blocked ? disabledMessage(activeState.configPath) : `[${PKG}] already configured in ${activeState.configPath}`)
} else {
  const updated = cur.endsWith("\n") ? cur : cur + "\n"
  atomicConfigWrite(activeState.configPath, updated)
  console.log(blocked ? disabledMessage(activeState.configPath) : `[${PKG}] configured "${spec}" in ${activeState.configPath}`)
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
  const pkg = typeof spec.installPackage === "string" ? spec.installPackage : undefined
  if (pkg === undefined) return []
  const ver = DECLARED_ACP_VERSIONS[id]
  const pinned = ver ? `${pkg}@${ver}` : pkg
  const sub = Array.isArray(spec.acpSubcommand) && spec.acpSubcommand.length > 0 ? ` ${spec.acpSubcommand.join(" ")}` : ""
  return [`${providerLabelFor(id)} (\`npx -y ${pinned}${sub}\`)`]
})
if (runnerFallbacks.length > 0) {
  console.log(`[${PKG}] pinned runner fallback (on-demand only, never auto-downloaded at startup): ${runnerFallbacks.join(", ")}.`)
}
