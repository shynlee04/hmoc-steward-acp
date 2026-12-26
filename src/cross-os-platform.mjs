// Cross-OS platform seam (MH-28 Wave 1, Module 1): the single owner of
// F1–F11 — supported-target identity, env/roots/tilde, executable search
// and verification, managed-artifact layout and two-level integrity,
// bounded archive member reads, spawn-argv normalization, owned-subprocess
// termination, file URI conversion, bounded local version probes and
// macOS desktop bundle plist evidence.
//
// This `.mjs` is the distributable implementation body: plain JavaScript
// over node builtins, so the packaged Node installer
// (bin/hmoc-steward-acp.mjs) consumes the same seam as the
// plugin's TypeScript foundation surface. `src/cross-os-platform.ts`
// re-exports it; `src/cross-os-platform.d.mts` declares its types — keep
// both in sync with the exports below.
//
// Every target-parameterized helper takes a `ctx` (CrossOsEnv) carrying
// platform/arch/env — target semantics come from the injected context,
// never the test host's defaults. Real filesystem/process I/O rides the
// injectable `io`/`PlatformIo` surface so deterministic coverage never
// runs foreign commands or binaries.
import { randomUUID } from "node:crypto"
import { constants, existsSync, renameSync } from "node:fs"
import { link as linkAsync, lstat as lstatAsync, open as openAsync, realpath as realpathAsync, rename as renameAsync, rm as rmAsync } from "node:fs/promises"
import { homedir } from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import {
  computeBytesSha256,
  computeFileSha256,
  errorCode,
  extractFixedTarGzMembers,
  extractFixedZipMembers,
  ioOps,
  probeLinuxCaBundleFor,
  probeOpenCodeDesktopFor,
  readArtifactIdentity,
  statFailure,
  verifyArchiveSha256,
  verifyArtifactIdentity,
  verifyInstalledTargetIntegrity as verifyInstalledTargetIntegrityWithCtx,
} from "./cross-os-archive.mjs"
import {
  listProcessGroupMembers,
  normalizeSpawnArgvWith,
  probeProcess,
  probeProcessGroup,
  probeProcessIdentity as probeProcessIdentityWithPlatform,
  resolveCommandProcessorWith,
  signalProcess,
  signalProcessGroup,
  terminateSubprocess as terminateSubprocessWithPlatform,
  versionSpawnWith,
} from "./cross-os-process.mjs"
export {
  computeBytesSha256,
  computeFileSha256,
  extractFixedTarGzMembers,
  extractFixedZipMembers,
  listProcessGroupMembers,
  probeProcess,
  probeProcessGroup,
  readArtifactIdentity,
  signalProcess,
  signalProcessGroup,
  verifyArchiveSha256,
  verifyArtifactIdentity,
}

// ---- F1: supported-target identity ---------------------------------------

export const SUPPORTED_TARGETS = Object.freeze([
  "darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64",
])

export const isWindowsPlatform = (platform = process.platform) => platform === "win32"
export const isDarwinPlatform = (platform = process.platform) => platform === "darwin"

export const isWslEnvironment = (ctx = resolveCrossOsEnv()) => {
  if (ctx.platform !== "linux") return false
  const distro = envVar(ctx.env, "WSL_DISTRO_NAME", "linux")
  if (typeof distro === "string" && distro.trim() !== "") return true
  const interop = envVar(ctx.env, "WSL_INTEROP", "linux")
  return typeof interop === "string" && interop.trim() !== ""
}

export const resolveSupportedTarget = (platform = process.platform, arch = process.arch) => {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "win32" : undefined
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : undefined
  return os === undefined || cpu === undefined ? undefined : `${os}-${cpu}`
}

// Fail-closed: undefined for any target outside SUPPORTED_TARGETS.
export const platformOfTarget = (target) =>
  !SUPPORTED_TARGETS.includes(target) ? undefined : target.startsWith("win32-") ? "win32" : target.startsWith("linux-") ? "linux" : "darwin"

export const resolveCrossOsEnv = (overrides = {}) => ({
  platform: overrides.platform ?? process.platform,
  arch: overrides.arch ?? process.arch,
  env: overrides.env ?? process.env,
  homedir: overrides.homedir,
})

// The target's lexical path module — win32 targets get Windows semantics
// regardless of the host running this code.
export const pathFor = (platform = process.platform) => (isWindowsPlatform(platform) ? path.win32 : path.posix)

export const normalizePlatformRoot = (value, platform = process.platform) => {
  const p = pathFor(platform)
  const norm = p.normalize(value)
  return norm !== p.parse(norm).root && norm.endsWith(p.sep) ? norm.slice(0, -1) : norm
}

export const isStrictPathDescendant = (candidate, root, platform = process.platform) => {
  const p = pathFor(platform)
  const normCandidate = normalizePlatformRoot(candidate, platform)
  const normRoot = normalizePlatformRoot(root, platform)
  const cmp = (v) => (isWindowsPlatform(platform) ? v.toLowerCase() : v)
  if (cmp(p.parse(normCandidate).root) !== cmp(p.parse(normRoot).root)) return false
  const candidateCmp = cmp(normCandidate)
  const rootCmp = cmp(normRoot)
  const prefix = rootCmp.endsWith(p.sep) ? rootCmp : `${rootCmp}${p.sep}`
  return candidateCmp !== rootCmp && candidateCmp.startsWith(prefix)
}

export const isHostPlatformFs = (platform = process.platform) =>
  isWindowsPlatform(platform) === isWindowsPlatform(process.platform)

export const assertHostPlatformFs = (platform, caller) => {
  if (!isHostPlatformFs(platform)) {
    throw new Error(
      `${caller}: simulated cross-OS platform "${platform}" on host "${process.platform}" requires an explicit fs port`,
    )
  }
}

// Windows environment keys are case-insensitive (PATH/Path/path); other
// platforms read exactly.
export const envVar = (env, name, platform = process.platform) => {
  if (!isWindowsPlatform(platform)) return env[name]
  if (env[name] !== undefined) return env[name]
  const upper = name.toUpperCase()
  for (const key of Object.keys(env)) if (key.toUpperCase() === upper) return env[key]
  return undefined
}

// Windows env overrides match case-insensitively so e.g. `comspec` replaces
// inherited `ComSpec`; POSIX keeps exact case.
export const mergePlatformEnv = (base, override = undefined, platform = process.platform) => {
  if (override === undefined) return { ...base }
  if (!isWindowsPlatform(platform)) return { ...base, ...override }
  const merged = { ...base }
  for (const [key, value] of Object.entries(override)) {
    const upper = key.toUpperCase()
    for (const existing of Object.keys(merged)) {
      if (existing !== key && existing.toUpperCase() === upper) delete merged[existing]
    }
    merged[key] = value
  }
  return merged
}

export const verifyInstalledTargetIntegrity = (dir, manifest, ctx = resolveCrossOsEnv(), io = undefined) =>
  verifyInstalledTargetIntegrityWithCtx(dir, manifest, ctx, io)

// ---- F2: roots, dirs, tilde ----------------------------------------------

export const resolveHome = (ctx) =>
  isWindowsPlatform(ctx.platform)
    ? envVar(ctx.env, "USERPROFILE", ctx.platform) ?? envVar(ctx.env, "HOME", ctx.platform) ?? ctx.homedir ?? homedir()
    : envVar(ctx.env, "HOME", ctx.platform) ?? ctx.homedir ?? homedir()

// OpenCode v2.0.30 global roots are XDG-shaped on every platform — config
// is $XDG_CONFIG_HOME/opencode else ~/.config/opencode, data is
// $XDG_DATA_HOME/opencode else ~/.local/share/opencode. Windows targets get
// the same XDG shape with Windows separators — never a guessed APPDATA
// fallback.
export const resolveOsDirs = (ctx) => {
  const home = resolveHome(ctx)
  const p = pathFor(ctx.platform)
  const config = envVar(ctx.env, "XDG_CONFIG_HOME", ctx.platform)
  const data = envVar(ctx.env, "XDG_DATA_HOME", ctx.platform)
  return {
    home,
    config: config !== undefined && config !== "" ? p.join(config, "opencode") : p.join(home, ".config", "opencode"),
    data: data !== undefined && data !== "" ? p.join(data, "opencode") : p.join(home, ".local", "share", "opencode"),
  }
}

export const normalizePathSlashes = (value, platform = process.platform) =>
  isWindowsPlatform(platform) ? value.replaceAll("/", "\\") : value

// `~` and `~/<rest>` (plus `~\<rest>` on Windows) expand to the resolved
// home — the only tilde forms the host treats as home paths.
export const expandHomePath = (value, ctx) => {
  if (value === "~") return resolveHome(ctx)
  const win = isWindowsPlatform(ctx.platform)
  if (value.startsWith(win ? "~\\" : "~/") || (win && value.startsWith("~/"))) {
    const rest = value.slice(2)
    const p = pathFor(ctx.platform)
    // MH-28 S-1: only separators the target itself recognizes may split
    // the tail. On POSIX `\` is an ordinary filename byte — `~/repo\secret`
    // is the single segment `repo\secret` (an external sibling of `repo`),
    // never `repo/secret`. Windows keeps its dual-separator normalization.
    return p.join(resolveHome(ctx), ...(win ? rest.split(/[\\/]+/) : [rest]))
  }
  return value
}

export const hasPathSeparator = (value, platform = process.platform) =>
  isWindowsPlatform(platform) ? /[\\/]/.test(value) : value.includes("/")

// The host's global OpenCode config dir: OPENCODE_CONFIG_DIR wins, else the
// XDG shape (resolveOsDirs.config). On a win32 HOST an absent XDG dir falls
// back to the APPDATA location when it exists — a probe, not a guess, and
// host-only: for a non-host target the XDG primary is returned verbatim.
export const resolveGlobalOpenCodeConfigDir = (overrides = {}) => {
  const ctx = resolveCrossOsEnv(overrides)
  const explicit = envVar(ctx.env, "OPENCODE_CONFIG_DIR", ctx.platform)
  if (explicit !== undefined && explicit !== "") return explicit
  const primary = resolveOsDirs(ctx).config
  if (!isWindowsPlatform(ctx.platform) || ctx.platform !== process.platform) return primary
  if (existsSync(primary)) return primary
  const appData = envVar(ctx.env, "APPDATA", ctx.platform)
  if (appData === undefined || appData === "") return primary
  const alt = pathFor(ctx.platform).join(appData, "opencode")
  return existsSync(alt) ? alt : primary
}

// An absolute filesystem token: POSIX `/`, `~`; Windows drive-letter,
// UNC, rooted separator or `~`.
export const isAbsolutePathToken = (value, platform = process.platform) => {
  if (typeof value !== "string" || value === "") return false
  if (value.startsWith("~")) return true
  if (!isWindowsPlatform(platform)) return value.startsWith("/")
  return /^[a-zA-Z]:[\\/]/.test(value) || /^[\\/]{2}/.test(value) || value.startsWith("/")
}

// A root-only token names no entry: `/`, `///`, `C:\`, `\\` — never a file.
export const isRootOnlyToken = (value, platform = process.platform) =>
  isWindowsPlatform(platform)
    ? /^[a-zA-Z]:[\\/]+$/.test(value) || /^[\\/]+$/.test(value)
    : /^\/+$/.test(value)

// Canonical workspace identity: win32 folds separators and drive letter; POSIX stays case/backslash-exact.
export const workspaceIdentity = (value, platform = process.platform) => {
  if (!isWindowsPlatform(platform)) {
    const normalized = path.posix.normalize(value)
    return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized
  }
  const slashed = path.win32.normalize(value).replaceAll("\\", "/")
  const driveFolded = /^[A-Za-z]:\//.test(slashed) ? slashed[0].toLowerCase() + slashed.slice(1) : slashed
  return driveFolded.length > 1 ? driveFolded.replace(/\/+$/, "") : driveFolded
}

// Host Wildcard.match folds `\\`->`/` and case-folds on win32; POSIX stays exact.
export const hostMatchIdentity = (value, platform = process.platform) => {
  const slashed = value.replaceAll("\\", "/")
  return isWindowsPlatform(platform) ? slashed.toLowerCase() : slashed
}

const CELLAR_VERSION_SEG_RE = /^v?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:_\d+)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

const isTrustedLocalCellarPath = (rawPath, platform) => {
  if (typeof rawPath !== "string" || rawPath === "" || /[\0\p{Cc}]/u.test(rawPath)) return false
  if (rawPath.split(/[\\/]+/).some((seg) => seg === ".." || seg === ".")) return false
  if (isWindowsPlatform(platform)) {
    return /^[A-Za-z]:[\\/]/.test(rawPath) && !rawPath.slice(2).includes(":")
  }
  return rawPath.startsWith("/") && !rawPath.startsWith("//")
}

const parseManagedCellarSlot = (rawPath, platform = process.platform) => {
  if (!isTrustedLocalCellarPath(rawPath, platform)) return undefined
  const win = isWindowsPlatform(platform)
  const norm = workspaceIdentity(rawPath, platform)
  const canonical = win ? norm.toLowerCase() : norm
  const makeSlot = (manager, managerRoot, packageKey, versionSegment, relativeTail) => {
    if (
      !managerRoot ||
      !packageKey ||
      !relativeTail ||
      !CELLAR_VERSION_SEG_RE.test(versionSegment) ||
      relativeTail.split("/").some((seg) => seg === ".." || seg === ".")
    ) {
      return undefined
    }
    return { manager, managerRoot, packageKey, versionSegment, relativeTail }
  }
  if (!win) {
    const brew = /^(\/opt\/homebrew\/Cellar|\/usr\/local\/Cellar|\/home\/linuxbrew\/\.linuxbrew\/Cellar|\/.+\/\.linuxbrew\/Cellar|\/.+\/homebrew\/Cellar)\/([^/]+)\/([^/]+)\/(.+)$/.exec(canonical)
    if (brew !== null) return makeSlot("homebrew-cellar", brew[1], brew[2], brew[3], brew[4])
  }
  const devin = win
    ? /^([a-z]:\/(?:.+\/)?devin\/cli\/_versions)\/([^/]+)\/(.+)$/.exec(canonical)
    : /^(\/.+\/devin\/cli\/_versions)\/([^/]+)\/(.+)$/.exec(canonical)
  if (devin !== null) return makeSlot("devin-versions", devin[1], "devin-cli", devin[2], devin[3])
  const isLinux = platform === "linux"
  const nvm = win
    ? /^([a-z]:\/(?:.+\/)?nvm)\/([^/]+)\/(.+)$/.exec(canonical)
    : (/^(\/.+\/\.?nvm\/versions\/node)\/([^/]+)\/(.+)$/.exec(canonical) ??
      (isLinux ? /^(\/mnt\/[a-z]\/(?:.+\/)?nvm)\/([^/]+)\/(.+)$/.exec(canonical) : null))
  if (nvm !== null) return makeSlot("nvm", nvm[1], "node", nvm[2], nvm[3])
  const fnm = win
    ? /^([a-z]:\/(?:.+\/)?\.?fnm\/node-versions)\/([^/]+)\/(.+)$/.exec(canonical)
    : /^(\/.+\/\.?fnm\/node-versions)\/([^/]+)\/(.+)$/.exec(canonical)
  if (fnm !== null) return makeSlot("fnm", fnm[1], "node", fnm[2], fnm[3])
  const mise = win
    ? /^([a-z]:\/(?:.+\/)?mise\/installs)\/([^/]+)\/([^/]+)\/(.+)$/.exec(canonical)
    : /^(\/.+\/mise\/installs)\/([^/]+)\/([^/]+)\/(.+)$/.exec(canonical)
  if (mise !== null) return makeSlot("mise", mise[1], mise[2], mise[3], mise[4])
  const voltaNode = win
    ? /^([a-z]:\/(?:.+\/)?\.?volta\/tools\/image\/node)\/([^/]+)\/(.+)$/.exec(canonical)
    : /^(\/.+\/\.?volta\/tools\/image\/node)\/([^/]+)\/(.+)$/.exec(canonical)
  if (voltaNode !== null) return makeSlot("volta", voltaNode[1], "node", voltaNode[2], voltaNode[3])
  const voltaScoped = win
    ? /^([a-z]:\/(?:.+\/)?\.?volta\/tools\/image\/packages)\/(@[^/]+\/[^/]+)\/([^/]+)\/(.+)$/.exec(canonical)
    : /^(\/.+\/\.?volta\/tools\/image\/packages)\/(@[^/]+\/[^/]+)\/([^/]+)\/(.+)$/.exec(canonical)
  if (voltaScoped !== null) return makeSlot("volta", voltaScoped[1], voltaScoped[2], voltaScoped[3], voltaScoped[4])
  const voltaUnscoped = win
    ? /^([a-z]:\/(?:.+\/)?\.?volta\/tools\/image\/packages)\/([^/@][^/]*)\/([^/]+)\/(.+)$/.exec(canonical)
    : /^(\/.+\/\.?volta\/tools\/image\/packages)\/([^/@][^/]*)\/([^/]+)\/(.+)$/.exec(canonical)
  if (voltaUnscoped !== null) return makeSlot("volta", voltaUnscoped[1], voltaUnscoped[2], voltaUnscoped[3], voltaUnscoped[4])
  const scoop = win
    ? /^([a-z]:\/(?:.+\/)?scoop\/apps)\/([^/]+)\/([^/]+)\/(.+)$/.exec(canonical)
    : isLinux
      ? /^(\/mnt\/[a-z]\/(?:.+\/)?scoop\/apps)\/([^/]+)\/([^/]+)\/(.+)$/.exec(canonical)
      : null
  if (scoop !== null) return makeSlot("scoop", scoop[1], scoop[2], scoop[3], scoop[4])
  return undefined
}

export const isManagedCellarUpgradePath = (previousRealpath, nextRealpath, platform = process.platform) => {
  const prev = parseManagedCellarSlot(previousRealpath, platform)
  const next = parseManagedCellarSlot(nextRealpath, platform)
  if (prev === undefined || next === undefined) return undefined
  if (
    prev.manager !== next.manager ||
    prev.managerRoot !== next.managerRoot ||
    prev.packageKey !== next.packageKey ||
    prev.relativeTail !== next.relativeTail ||
    prev.versionSegment === next.versionSegment
  ) {
    return undefined
  }
  return {
    manager: prev.manager,
    managerRoot: prev.managerRoot,
    packageKey: prev.packageKey,
    previousVersionSegment: prev.versionSegment,
    nextVersionSegment: next.versionSegment,
    relativeTail: prev.relativeTail,
  }
}

// ---- F3: PATH/PATHEXT search and spec-declared fallbacks -------------------

export const splitPathList = (value, platform = process.platform) => {
  const parts = value.split(isWindowsPlatform(platform) ? ";" : ":")
  if (!isWindowsPlatform(platform)) return parts
  // Windows PATH entries may carry surrounding quotes.
  return parts.map((entry) => (entry.length > 1 && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry))
}

const DEFAULT_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"]
export const pathExtensions = (env, platform = process.platform) => {
  if (!isWindowsPlatform(platform)) return [""]
  const raw = envVar(env, "PATHEXT", platform)
  if (raw === undefined || raw.trim() === "") return [...DEFAULT_PATHEXT]
  const parsed = raw
    .split(";")
    .map((ext) => ext.trim().toUpperCase())
    .filter((ext) => ext !== "")
  // Prefer native executables and batch shims over PowerShell .PS1 shims.
  return [
    ...parsed.filter((ext) => ext !== ".PS1"),
    ...parsed.filter((ext) => ext === ".PS1"),
  ]
}

const hasRunnableExtension = (name, exts, platform) => {
  if (!isWindowsPlatform(platform)) return true
  const upper = name.toUpperCase()
  return upper.endsWith(".PS1") || exts.some((ext) => upper.endsWith(ext))
}

// A path-shaped command resolves against cwd; Windows additionally appends
// each PATHEXT suffix when the name carries no runnable extension.
export const explicitExecutableCandidates = (command, cwd, ctx) => {
  const p = pathFor(ctx.platform)
  const expanded = expandHomePath(command, ctx)
  const resolved = p.resolve(cwd, normalizePathSlashes(expanded, ctx.platform))
  if (!isWindowsPlatform(ctx.platform)) return [resolved]
  const exts = pathExtensions(ctx.env, ctx.platform)
  if (hasRunnableExtension(resolved, exts, ctx.platform)) return [resolved]
  return [resolved, ...exts.map((ext) => resolved + ext)]
}

export const isTrustedSearchRoot = (dir, platform = process.platform) => {
  if (typeof dir !== "string") return false
  const trimmed = dir.trim()
  if (trimmed === "") return false
  return isWindowsPlatform(platform) ? /^[A-Za-z]:[\\/]/.test(trimmed) : trimmed.startsWith("/")
}

// Bare commands sweep trusted absolute PATH directories only — empty, relative,
// drive-relative, and UNC roots never shadow PATH or resolve against cwd.
export const pathSearchCandidates = (command, _cwd, ctx) => {
  const p = pathFor(ctx.platform)
  const win = isWindowsPlatform(ctx.platform)
  const dirs = splitPathList(envVar(ctx.env, "PATH", ctx.platform) ?? "", ctx.platform)
  const pathext = pathExtensions(ctx.env, ctx.platform)
  const exts = win ? (hasRunnableExtension(command, pathext, ctx.platform) ? [""] : pathext) : [""]
  const out = []
  for (const dir of dirs) {
    if (!isTrustedSearchRoot(dir, ctx.platform)) continue
    const root = p.normalize(dir.trim())
    for (const ext of exts) out.push(p.join(root, command + ext))
  }
  return out
}

const isSafeFallbackRelPath = (relPath) => {
  if (typeof relPath !== "string") return false
  const trimmed = relPath.trim()
  if (trimmed === "" || /[\0\p{Cc}]/u.test(trimmed)) return false
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) return false
  const segments = trimmed.split(/[\\/]+/)
  return segments.length > 0 && segments.every((seg) => seg !== "" && seg !== "." && seg !== "..")
}

export const expandFallbackCandidates = (specs, ctx) => {
  const p = pathFor(ctx.platform)
  const win = isWindowsPlatform(ctx.platform)
  const rawHome = resolveHome(ctx)
  const trustedHome = isTrustedSearchRoot(rawHome, ctx.platform) ? p.normalize(rawHome.trim()) : undefined
  const rawLocal = win ? envVar(ctx.env, "LOCALAPPDATA", ctx.platform) : undefined
  const trustedLocal = !win
    ? undefined
    : rawLocal !== undefined
      ? (isTrustedSearchRoot(rawLocal, "win32") ? p.normalize(rawLocal.trim()) : undefined)
      : (trustedHome !== undefined ? p.join(trustedHome, "AppData", "Local") : undefined)
  const exts = pathExtensions(ctx.env, ctx.platform)
  const out = []
  for (const spec of specs) {
    if (!isSafeFallbackRelPath(spec.relPath)) continue
    const base = spec.base === "localAppData" ? trustedLocal : trustedHome
    if (base === undefined) continue
    const joined = p.join(base, ...spec.relPath.trim().split(/[\\/]+/))
    if (!win) { out.push(joined); continue }
    if (hasRunnableExtension(joined, exts, ctx.platform)) { out.push(joined); continue }
    const declared = spec.extensions ?? exts.map((ext) => ext.toLowerCase())
    for (const ext of declared) out.push(joined + ext)
  }
  return out
}

// ---- F4: executable verification ------------------------------------------

export const probeExecutableFile = (filePath, ctx = resolveCrossOsEnv(), io = undefined) => {
  const ops = ioOps(io)
  let info
  try {
    info = ops.stat(filePath)
  } catch (cause) {
    const reason = statFailure(cause)
    if (reason === undefined) throw cause
    return { ok: false, reason, cause }
  }
  if (!info.isFile()) {
    return { ok: false, reason: "not_regular", cause: new Error(`${filePath} is not a regular executable file`) }
  }
  if (isWindowsPlatform(ctx.platform)) {
    const exts = pathExtensions(ctx.env, ctx.platform)
    return hasRunnableExtension(filePath, exts, ctx.platform)
      ? { ok: true }
      : { ok: false, reason: "not_executable", cause: new Error(`${filePath} has no runnable PATHEXT extension`) }
  }
  try {
    ops.access(filePath, constants.X_OK)
  } catch (cause) {
    const code = errorCode(cause)
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      return { ok: false, reason: "not_executable", cause }
    }
    const reason = statFailure(cause)
    if (reason !== undefined) return { ok: false, reason, cause }
    throw cause
  }
  return { ok: true }
}

const MACHO_MAGICS = [
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
  [0xbe, 0xba, 0xfe, 0xca],
]
const hasMagic = (head, magic) => head.length >= magic.length && magic.every((byte, index) => head[index] === byte)

// Strict content verification: everything probeExecutableFile checks plus
// header evidence — POSIX Mach-O/ELF/`#!`-with-absolute-interpreter;
// Windows MZ/PE for .exe/.com, non-empty for .cmd/.bat and other runnable
// extensions. Directories, FIFOs, sockets, devices, broken symlinks,
// symlink loops, malformed headers and non-executable files all fail.
export const verifyExecutableFile = (filePath, ctx = resolveCrossOsEnv(), io = undefined) => {
  const ops = ioOps(io)
  const probe = probeExecutableFile(filePath, ctx, ops)
  if (!probe.ok) return probe
  let head
  try {
    head = ops.readHead(filePath, 264)
  } catch (cause) {
    const reason = statFailure(cause) ?? "malformed_header"
    return { ok: false, reason, cause }
  }
  if (isWindowsPlatform(ctx.platform)) {
    const upper = filePath.toUpperCase()
    if (upper.endsWith(".EXE") || upper.endsWith(".COM")) {
      return head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a
        ? { ok: true }
        : { ok: false, reason: "malformed_header", cause: new Error(`${filePath} is not a valid MZ/PE executable`) }
    }
    return head.length > 0
      ? { ok: true }
      : { ok: false, reason: "malformed_header", cause: new Error(`${filePath} is an empty script`) }
  }
  if (hasMagic(head, [0x7f, 0x45, 0x4c, 0x46])) return { ok: true } // ELF
  if (MACHO_MAGICS.some((magic) => hasMagic(head, magic))) return { ok: true }
  if (isWslEnvironment(ctx) && head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) return { ok: true }
  if (head.length >= 2 && head[0] === 0x23 && head[1] === 0x21) {
    const text = Buffer.from(head).toString("latin1")
    const end = text.indexOf("\n")
    const line = end === -1 ? text : text.slice(0, end)
    // The kernel requires an absolute interpreter path after `#!`.
    return line.slice(2).trimStart().startsWith("/")
      ? { ok: true }
      : { ok: false, reason: "malformed_header", cause: new Error(`${filePath} shebang has no absolute interpreter`) }
  }
  return { ok: false, reason: "malformed_header", cause: new Error(`${filePath} has no recognized executable header`) }
}

export const realPathOf = (filePath, ctx = resolveCrossOsEnv(), io = undefined) => ioOps(io).realpath(filePath)

// Ordered candidate walk — explicit paths check their resolved candidates;
// bare commands sweep the PATH/PATHEXT space; caller extras (home
// fallbacks) always trail. Returns the first runnable target plus the
// checked-location/failure evidence; a candidate that errors with an
// unknown cause is remembered but never stops a later runnable hit.
export const probeExecutableCandidates = (candidates, ctx = resolveCrossOsEnv(), io = undefined) => {
  const ops = ioOps(io)
  const failures = []
  let unknownCause
  for (const target of candidates) {
    let result
    try {
      result = probeExecutableFile(target, ctx, ops)
    } catch (cause) {
      unknownCause ??= cause
      continue
    }
    if (result.ok) return { resolved: target, failures }
    failures.push({ target, reason: result.reason, cause: result.cause })
  }
  return { failures, ...(unknownCause === undefined ? {} : { unknownCause }) }
}

export const executableCandidates = (command, cwd, ctx, extraTargets = []) =>
  hasPathSeparator(command, ctx.platform)
    ? [...explicitExecutableCandidates(command, cwd, ctx), ...extraTargets]
    : [...pathSearchCandidates(command, cwd, ctx), ...extraTargets]

// Whole-command lookup: candidate space → probe walk → resolved target or
// full checked evidence. Pure stat behavior — zero spawns.
export const findExecutable = (command, cwd, ctx = resolveCrossOsEnv(), options = {}) => {
  const candidates = executableCandidates(command, cwd, ctx, options.extraTargets ?? [])
  const probe = probeExecutableCandidates(candidates, ctx, options.io)
  return { candidates, ...probe }
}

// ---- F6: managed artifact layout -------------------------------------------

// The plugin-owned managed install root under the resolved data dir —
// versioned so installs for different registry versions never collide.
export const resolveManagedArtifactDir = (dataDir, pluginId, artifactId, version, platform = process.platform) =>
  pathFor(platform).join(dataDir, pluginId, artifactId, version)

// The managed binary path: the artifact NAME is caller-declared (a
// vendor's binary naming lives with its profile or installer table, never
// in this shared seam) while the composition appends to the caller's own
// dir — the separator the dir already carries wins (a Windows-shaped root
// stays Windows, an XDG root stays POSIX).
export const resolveManagedAcpBinaryPath = (installDir, binaryName) =>
  `${installDir}${installDir.includes("\\") ? "\\" : "/"}${binaryName}`

// ---- F10: file URI -> path conversion -------------------------------------

// Decodes file:// URIs to OS paths; non-`file://` input passes through
// unchanged — one entry point for "URI or path" fields.
export const fileUriToPath = (uriOrPath, platform = process.platform) => {
  if (!uriOrPath.startsWith("file://")) return uriOrPath
  if (!isWindowsPlatform(platform)) return fileURLToPath(uriOrPath)
  const url = new URL(uriOrPath)
  const decoded = decodeURIComponent(url.pathname)
  const slashed =
    url.host !== "" && url.host !== "localhost"
      ? `//${url.host}${decoded}`
      : decoded.replace(/^\/([a-zA-Z]:)/, "$1")
  return slashed.replaceAll("/", "\\")
}
export const validateFileUriToPath = (raw, platform = process.platform) => {
  if (!/^\s*file:/i.test(raw)) return { ok: true, value: raw }
  const trimmed = raw.trim()
  if (!/^file:\/\//i.test(trimmed)) return { ok: false, detail: "malformed file: URI operand" }
  if (trimmed.includes("?") || trimmed.includes("#")) return { ok: false, detail: "file: URI operand must not contain query or fragment" }
  const normalized = `file://${trimmed.slice(7)}`
  try {
    const parsed = new URL(normalized)
    if (parsed.protocol !== "file:") return { ok: false, detail: "malformed file: URI protocol" }
    if (parsed.username !== "" || parsed.password !== "") return { ok: false, detail: "file: URI operand must not contain credentials" }
    decodeURIComponent(parsed.pathname)
    const decoded = fileUriToPath(normalized, platform)
    if (decoded.includes("\0") || /[\p{Cc}]/u.test(decoded)) return { ok: false, detail: "decoded file: URI contains null or control characters" }
    return { ok: true, value: decoded }
  } catch { return { ok: false, detail: "unparseable file: URI operand" } }
}

const syncSleep = (ms) => {
  if (ms <= 0) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    return
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { }
  }
}

const asyncSleep = (ms) => (ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms)))

const RETRYABLE_WIN_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"])

export const atomicRenameWithRetry = (src, dest, options = {}) => {
  const platform = options.ctx?.platform ?? options.platform ?? process.platform
  const rename = options.rename ?? renameSync
  if (!isWindowsPlatform(platform)) {
    rename(src, dest)
    return
  }
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 6))
  const baseDelayMs = Math.max(0, Math.floor(options.baseDelayMs ?? 15))
  const sleep = options.sleep ?? syncSleep
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      rename(src, dest)
      return
    } catch (error) {
      const code = errorCode(error)
      if (!RETRYABLE_WIN_RENAME_CODES.has(code) || attempt >= maxAttempts) throw error
      sleep(baseDelayMs * attempt)
    }
  }
}

export const atomicRenameWithRetryAsync = async (src, dest, options = {}) => {
  const platform = options.ctx?.platform ?? options.platform ?? process.platform
  const rename = options.rename ?? renameAsync
  if (!isWindowsPlatform(platform)) {
    await rename(src, dest)
    return
  }
  const maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 6))
  const baseDelayMs = Math.max(0, Math.floor(options.baseDelayMs ?? 15))
  const sleep = options.sleep ?? asyncSleep
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await rename(src, dest)
      return
    } catch (error) {
      const code = errorCode(error)
      if (!RETRYABLE_WIN_RENAME_CODES.has(code) || attempt >= maxAttempts) throw error
      await sleep(baseDelayMs * attempt)
    }
  }
}

const fileReadError = (code, message) => Object.assign(new Error(message), { code })

const readHandleBounded = async (handle, maxBytes) => {
  const chunkSize = maxBytes !== undefined ? Math.min(64 * 1024, Math.max(1, maxBytes + 1)) : 64 * 1024
  const chunks = []
  let total = 0
  while (true) {
    const buf = Buffer.allocUnsafe(chunkSize)
    const { bytesRead } = await handle.read(buf, 0, chunkSize, null)
    if (bytesRead === 0) break
    total += bytesRead
    if (maxBytes !== undefined && total > maxBytes) {
      throw fileReadError("EFBIG", `File exceeds maximum read limit of ${maxBytes} bytes`)
    }
    chunks.push(buf.subarray(0, bytesRead))
  }
  return new Uint8Array(Buffer.concat(chunks, total))
}

const OPEN_LINK_FALLBACK_CODES = new Set(["EXDEV", "EPERM", "ENOTSUP", "ENOSYS"])
const COPY_CHUNK_BYTES = 64 * 1024

const openRegularSourceNoFollow = async (filePath, platform) => {
  if (isWindowsPlatform(platform)) {
    const before = await lstatAsync(filePath)
    if (before.isSymbolicLink() || !before.isFile()) {
      throw fileReadError("ELOOP", "Refusing to read symlink or non-regular file")
    }
    const expectedReal = await realpathAsync(filePath)
    const parentReal = await realpathAsync(path.dirname(filePath))
    const expectedJoined = path.join(parentReal, path.basename(filePath))
    if (hostMatchIdentity(expectedReal, platform) !== hostMatchIdentity(expectedJoined, platform)) {
      throw fileReadError("ELOOP", "Refusing to read file whose canonical path escapes its parent directory")
    }
    const handle = await openAsync(filePath, "r")
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) throw fileReadError("EINVAL", "Refusing to read non-regular file")
      return {
        handle,
        stat,
        verifyAfter: async () => {
          const afterReal = await realpathAsync(filePath)
          if (hostMatchIdentity(afterReal, platform) !== hostMatchIdentity(expectedReal, platform)) {
            throw fileReadError("ELOOP", "Refusing file whose canonical path changed during read")
          }
        },
      }
    } catch (cause) {
      await handle.close().catch(() => {})
      throw cause
    }
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await openAsync(filePath, flags)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw fileReadError("EINVAL", "Refusing to read non-regular file")
    return { handle, stat, verifyAfter: async () => {} }
  } catch (cause) {
    await handle.close().catch(() => {})
    throw cause
  }
}

const writeHandleAll = async (handle, buffer, length) => {
  let offset = 0
  while (offset < length) {
    const { bytesWritten } = await handle.write(buffer, offset, length - offset, null)
    if (bytesWritten <= 0) throw fileReadError("EIO", "Short write while copying regular file")
    offset += bytesWritten
  }
}

const copyHandleChunks = async (sourceHandle, destHandle, sourcePosition = null) => {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES)
  let position = sourcePosition
  while (true) {
    const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) break
    await writeHandleAll(destHandle, buffer, bytesRead)
    if (position !== null) position += bytesRead
  }
}

export const readRegularFileNoFollow = async (filePath, options = {}) => {
  const platform = options.platform ?? process.platform
  const maxBytes = options.maxBytes
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw fileReadError("EINVAL", "maxBytes must be a non-negative safe integer")
  }
  const source = await openRegularSourceNoFollow(filePath, platform)
  try {
    if (maxBytes !== undefined && source.stat.size > maxBytes) {
      throw fileReadError("EFBIG", `File exceeds maximum read limit of ${maxBytes} bytes`)
    }
    const bytes = await readHandleBounded(source.handle, maxBytes)
    await source.verifyAfter()
    return bytes
  } finally {
    await source.handle.close().catch(() => {})
  }
}

// Bounded streaming copy behind the same no-follow source open and exclusive
// atomic destination contract as writeAtomicFile in startup-compat: source
// bytes never accumulate in memory, an existing destination is never
// overwritten under skipIfExists, and the final mode is applied before the
// temp inode is linked/renamed into place.
export const copyRegularFileNoFollow = async (sourcePath, destPath, options = {}) => {
  const platform = options.platform ?? process.platform
  const posix = !isWindowsPlatform(platform)
  const mode = options.mode ?? 0o600
  const skipIfExists = options.skipIfExists === true
  const source = await openRegularSourceNoFollow(sourcePath, platform)
  try {
    const tmp = `${destPath}.${process.pid}.${randomUUID()}.tmp`
    const tmpHandle = await openAsync(tmp, "wx+", mode)
    let tmpOpen = true
    const closeTmp = async () => {
      if (!tmpOpen) return
      tmpOpen = false
      await tmpHandle.close().catch(() => {})
    }
    try {
      await copyHandleChunks(source.handle, tmpHandle)
      await source.verifyAfter()
      if (posix) await tmpHandle.chmod(mode)
      if (skipIfExists) {
        try {
          await linkAsync(tmp, destPath)
          return "written"
        } catch (cause) {
          const code = errorCode(cause)
          if (code === "EEXIST") return "skipped"
          if (code === undefined || !OPEN_LINK_FALLBACK_CODES.has(code)) throw cause
        }
        let destHandle
        try {
          destHandle = await openAsync(destPath, "wx", mode)
        } catch (cause) {
          if (errorCode(cause) === "EEXIST") return "skipped"
          throw cause
        }
        let completed = false
        try {
          await copyHandleChunks(tmpHandle, destHandle, 0)
          if (posix) await destHandle.chmod(mode)
          completed = true
          return "written"
        } finally {
          await destHandle.close().catch(() => {})
          if (!completed) await rmAsync(destPath, { force: true }).catch(() => {})
        }
      }
      await closeTmp()
      atomicRenameWithRetry(tmp, destPath, { platform })
      return "written"
    } finally {
      await closeTmp()
      await rmAsync(tmp, { force: true }).catch(() => {})
    }
  } finally {
    await source.handle.close().catch(() => {})
  }
}

// ---- F8-F11: subprocess spawn, termination, and version probes -----------

const processDeps = { envVar, isTrustedSearchRoot, splitPathList, verifyExecutableFile }

export const resolveCommandProcessor = (ctx = resolveCrossOsEnv(), io = undefined) =>
  resolveCommandProcessorWith(ctx, io, processDeps)

export const normalizeSpawnArgv = (argv, ctx = resolveCrossOsEnv(), io = undefined, commandProcessor = undefined) =>
  normalizeSpawnArgvWith(argv, ctx, io, commandProcessor, processDeps)

export const probeProcessIdentity = (pid, env = process.env, platform = process.platform, runCommand = undefined) =>
  probeProcessIdentityWithPlatform(pid, { platform, env, runCommand })

export const terminateSubprocess = (proc, options = {}) => {
  const platform = options.ctx?.platform ?? options.platform ?? process.platform
  const env = options.ctx?.env ?? (platform === process.platform ? process.env : {})
  return terminateSubprocessWithPlatform(
    proc,
    {
      ...options,
      platform,
      env,
    },
    processDeps,
  )
}

export const versionSpawn = (executable, argv = [], options = {}) =>
  versionSpawnWith(executable, argv, options, normalizeSpawnArgv, resolveCrossOsEnv)

export const probeOpenCodeDesktop = (ctx = resolveCrossOsEnv(), io = undefined) =>
  probeOpenCodeDesktopFor(ctx.platform, resolveHome(ctx), io)

export const probeLinuxCaBundle = (ctx = resolveCrossOsEnv(), io = undefined) =>
  probeLinuxCaBundleFor(ctx.platform, ctx.env, io)

const RESERVED_HARNESS_ENV = new Set([
  "DEVIN_CLOUD", "NPM_TOKEN", "NODE_AUTH_TOKEN", "DOTENV_KEY",
  "PATH", "PATHEXT",
  "NODE_OPTIONS", "BUN_OPTIONS", "BASH_ENV", "ENV", "GLIBC_TUNABLES", "GCONV_PATH", "HOSTALIASES", "ZDOTDIR", "CDPATH", "IFS",
])
export const isReservedHarnessEnvKey = (key) => {
  const upper = key.toUpperCase()
  return RESERVED_HARNESS_ENV.has(upper) || /_DEPLOY_KEY$/i.test(key) || /^NPM_.*_KEY$/i.test(key) ||
    /^NPM_CONFIG_/i.test(key) ||
    upper.startsWith("LD_") || upper.startsWith("DYLD_") || upper.startsWith("PYTHON")
}
export const mergeExplicitHarnessEnv = (base, override = undefined, platform = process.platform) => {
  if (override === undefined) return { ...base }
  const safe = Object.fromEntries(Object.entries(override).filter(([k, v]) => typeof k === "string" && k !== "" && k !== "__proto__" && k !== "constructor" && k !== "prototype" && !k.includes("=") && !/[\0\p{Cc}]/u.test(k) && !isReservedHarnessEnvKey(k) && typeof v === "string"))
  return mergePlatformEnv(base, safe, platform)
}

export const windowsAppDataEnv = (accountDir, platform = process.platform) => {
  if (!isWindowsPlatform(platform)) return {}
  const p = pathFor(platform)
  return { APPDATA: p.join(accountDir, "appdata"), LOCALAPPDATA: p.join(accountDir, "localappdata") }
}
