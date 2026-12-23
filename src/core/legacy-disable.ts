import { parse, type ParseError } from "jsonc-parser"
import {
  envVar,
  expandHomePath,
  hostMatchIdentity,
  isWindowsPlatform,
  pathFor,
  resolveOsDirs,
  validateFileUriToPath,
  workspaceIdentity,
  type CrossOsEnv,
} from "../cross-os-platform"
import { isPlainRecord } from "../protocol/plain-record"
import { LEGACY_PLUGIN_ID, PLUGIN_ID } from "./permission-anchors"

export type LegacyDisableLayer = "global" | "explicit" | "direct" | "project" | "content"

export type LegacyDisableConfigSource =
  | {
      readonly layer: Exclude<LegacyDisableLayer, "content">
      readonly kind: "file"
      readonly path: string
    }
  | {
      readonly layer: "content"
      readonly kind: "inline"
      readonly path: "OPENCODE_CONFIG_CONTENT"
      readonly content: string
    }

export interface LegacyDisableLoadedSource {
  readonly layer: LegacyDisableLayer
  readonly path: string
  readonly text: string
}

export type LegacyDisableDecision =
  | { readonly disabled: false }
  | {
      readonly disabled: true
      readonly reason: "legacy-selector" | "canonical-selector"
      readonly selector: string
      readonly layer: LegacyDisableLayer
      readonly sourcePath: string
      readonly warning: string | undefined
    }

type PluginConfigOperation =
  | { readonly type: "add"; readonly target: string }
  | { readonly type: "remove"; readonly target: string }

type ParsedOperations =
  | { readonly ok: true; readonly ops: readonly PluginConfigOperation[] }
  | { readonly ok: false }

const CONFIG_FILENAMES = ["opencode.json", "opencode.jsonc"] as const

const STEWARD_PACKAGE_NAMES: ReadonlySet<string> = new Set([
  "hmoc-steward-acp",
  "hivemind-steward-oc-devin",
  "github:shynlee04/hmoc-steward-acp",
  "github:shynlee04/hivemind-steward-oc-devin",
  "github:shynlee04/hivemind-steward-oc-devin-dev",
])

const STEWARD_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "hmoc-steward-acp",
  "hivemind-steward-oc-devin",
  "hivemind-steward-oc-devin-dev",
])

const CONTROL_CHAR_RE = /[\u0000-\u001f\p{Cc}]/u

const truthy = (value: string | undefined): boolean => value === "1" || value?.toLowerCase() === "true"

const isUncPath = (value: string): boolean => value.startsWith("\\\\") || value.startsWith("//")

const matchesPluginSelector = (selector: string, id: string): boolean =>
  selector === "*" || (selector.endsWith(".*") ? id.startsWith(selector.slice(0, -1)) : selector === id)

const packageNameOfSpec = (raw: string): string => {
  const trimmed = raw.trim()
  const withoutNpm = trimmed.startsWith("npm:") ? trimmed.slice(4) : trimmed
  const hashIdx = withoutNpm.indexOf("#")
  const withoutHash = hashIdx > 0 ? withoutNpm.slice(0, hashIdx) : withoutNpm
  const atIdx = withoutHash.startsWith("@") ? withoutHash.indexOf("@", 1) : withoutHash.indexOf("@")
  return atIdx <= 0 ? withoutHash : withoutHash.slice(0, atIdx)
}

const decodeLocalPathSpec = (target: string, platform?: string): string | undefined => {
  const trimmed = target.trim()
  if (trimmed === "" || CONTROL_CHAR_RE.test(trimmed)) return undefined
  if (trimmed.startsWith("~")) return undefined
  if (isUncPath(trimmed)) return undefined
  if (/^file:/i.test(trimmed)) {
    const decoded = validateFileUriToPath(trimmed, platform)
    if (!decoded.ok) return undefined
    if (isUncPath(decoded.value) || CONTROL_CHAR_RE.test(decoded.value)) return undefined
    return decoded.value
  }
  const win = isWindowsPlatform(platform)
  if (
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    (win && (trimmed.startsWith(".\\") || trimmed.startsWith("..\\")))
  ) {
    return trimmed
  }
  if (!win) {
    return trimmed.startsWith("/") ? trimmed : undefined
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return trimmed
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return trimmed
  return undefined
}

const resolveLocalPluginDir = (
  target: string,
  baseDir: string,
  platform?: string,
): { readonly dir: string; readonly key: string } | undefined => {
  const decoded = decodeLocalPathSpec(target, platform)
  if (decoded === undefined) return undefined
  const dir = pathFor(platform).resolve(baseDir, decoded)
  return { dir, key: hostMatchIdentity(workspaceIdentity(dir, platform), platform) }
}

const isStewardLocalPathTarget = (resolvedDir: string): boolean => {
  const rawSegments = resolvedDir
    .split(/[\\/]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg !== "" && seg !== ".")
  if (rawSegments.length === 0) return false
  const last = rawSegments[rawSegments.length - 1]!.replace(/\.git$/i, "").toLowerCase()
  if (STEWARD_PATH_SEGMENTS.has(last)) return true
  for (let i = 0; i + 1 < rawSegments.length; i += 1) {
    if (
      STEWARD_PATH_SEGMENTS.has(rawSegments[i]!.toLowerCase()) &&
      rawSegments[i + 1]!.toLowerCase() === ".local-builds"
    ) {
      return true
    }
  }
  return false
}

const isStewardAddTarget = (
  target: string,
  baseDir: string,
  options: {
    readonly pluginId: string
    readonly legacyPluginId: string
    readonly platform?: string
    readonly resolvedPackageNames?: ReadonlyMap<string, string>
  },
): boolean => {
  if (matchesPluginSelector(target, options.pluginId) || matchesPluginSelector(target, options.legacyPluginId)) {
    return true
  }
  if (STEWARD_PACKAGE_NAMES.has(packageNameOfSpec(target))) return true
  const resolved = resolveLocalPluginDir(target, baseDir, options.platform)
  if (resolved === undefined) return false
  if (options.resolvedPackageNames?.has(resolved.key)) {
    const resolvedPkg = options.resolvedPackageNames.get(resolved.key)!
    return STEWARD_PACKAGE_NAMES.has(packageNameOfSpec(resolvedPkg))
  }
  return isStewardLocalPathTarget(resolved.dir)
}

const pushStringOperation = (entry: string, out: PluginConfigOperation[]): void => {
  if (entry.startsWith("-")) {
    if (entry.length > 1) out.push({ type: "remove", target: entry.slice(1) })
    return
  }
  if (entry.length > 0) out.push({ type: "add", target: entry })
}

const parsePluginOperations = (text: string): ParsedOperations => {
  const errors: ParseError[] = []
  const doc: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isPlainRecord(doc)) return { ok: false }
  const ops: PluginConfigOperation[] = []
  // Match OpenCode v2.6.6 ConfigNormalize.normalize order: legacy `plugin` before native `plugins`.
  const rawLegacy = Object.hasOwn(doc, "plugin") ? doc.plugin : undefined
  if (Array.isArray(rawLegacy)) {
    for (const item of rawLegacy) {
      if (typeof item === "string") {
        pushStringOperation(item, ops)
      } else if (
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "string" &&
        item[0].length > 0 &&
        isPlainRecord(item[1])
      ) {
        ops.push({ type: "add", target: item[0] })
      }
    }
  }
  const rawNative = Object.hasOwn(doc, "plugins") ? doc.plugins : undefined
  if (Array.isArray(rawNative)) {
    for (const item of rawNative) {
      if (typeof item === "string") {
        pushStringOperation(item, ops)
      } else if (
        isPlainRecord(item) &&
        Object.hasOwn(item, "package") &&
        typeof item.package === "string" &&
        item.package.length > 0
      ) {
        ops.push({ type: "add", target: item.package })
      }
    }
  }
  return { ok: true, ops }
}

export const planLegacyDisableConfigSources = (input: {
  readonly cwd: string
  readonly osEnv: CrossOsEnv
  readonly globalConfigDir?: string
  readonly canonicalPath?: (target: string) => string | undefined
}): readonly LegacyDisableConfigSource[] => {
  const { cwd, osEnv, canonicalPath } = input
  const platform = osEnv.platform
  const p = pathFor(platform)
  const rawGlobal =
    input.globalConfigDir !== undefined && input.globalConfigDir.trim() !== ""
      ? input.globalConfigDir.trim()
      : (() => {
          const explicitDir = envVar(osEnv.env, "OPENCODE_CONFIG_DIR", platform)
          return explicitDir !== undefined && explicitDir.trim() !== ""
            ? explicitDir.trim()
            : resolveOsDirs(osEnv).config
        })()
  const globalDir = p.resolve(cwd, expandHomePath(rawGlobal, osEnv))
  const canonicalKey = (target: string): string =>
    hostMatchIdentity(workspaceIdentity(canonicalPath?.(target) ?? target, platform), platform)
  const globalDirKey = canonicalKey(globalDir)
  const globalFileKeys = new Set(CONFIG_FILENAMES.map((name) => canonicalKey(p.join(globalDir, name))))

  const sources: LegacyDisableConfigSource[] = []

  // 1. global: <globalConfigDir>/{opencode.json, opencode.jsonc}
  for (const name of CONFIG_FILENAMES) {
    sources.push({ layer: "global", kind: "file", path: p.join(globalDir, name) })
  }

  // 2. explicit: OPENCODE_CONFIG file (if set)
  const explicitRaw = envVar(osEnv.env, "OPENCODE_CONFIG", platform)
  if (explicitRaw !== undefined && explicitRaw.trim() !== "") {
    sources.push({ layer: "explicit", kind: "file", path: p.resolve(cwd, explicitRaw.trim()) })
  }

  const projectDisabled = truthy(
    envVar(osEnv.env, "OPENCODE_CONFIG_PROJECT_DISABLE", platform) ??
      envVar(osEnv.env, "OPENCODE_DISABLE_PROJECT_CONFIG", platform),
  )

  if (!projectDisabled && canonicalKey(cwd) !== globalDirKey) {
    const ancestors: string[] = []
    let cur = p.resolve(cwd)
    for (let depth = 0; depth < 256; depth += 1) {
      ancestors.push(cur)
      const parent = p.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    ancestors.reverse()

    // 3. direct: ancestor -> cwd {opencode.json, opencode.jsonc}
    for (const dir of ancestors) {
      if (canonicalKey(dir) === globalDirKey) continue
      for (const name of CONFIG_FILENAMES) {
        const candidate = p.join(dir, name)
        if (!globalFileKeys.has(canonicalKey(candidate))) {
          sources.push({ layer: "direct", kind: "file", path: candidate })
        }
      }
    }

    // 4. project: ancestor -> cwd .opencode/{opencode.json, opencode.jsonc}
    for (const dir of ancestors) {
      const dotDir = p.join(dir, ".opencode")
      if (canonicalKey(dotDir) === globalDirKey) continue
      for (const name of CONFIG_FILENAMES) {
        const candidate = p.join(dotDir, name)
        if (!globalFileKeys.has(canonicalKey(candidate))) {
          sources.push({ layer: "project", kind: "file", path: candidate })
        }
      }
    }
  }

  // 5. content: OPENCODE_CONFIG_CONTENT inline JSON/JSONC (if set)
  const inlineContent = envVar(osEnv.env, "OPENCODE_CONFIG_CONTENT", platform)
  if (inlineContent !== undefined && inlineContent.trim() !== "") {
    sources.push({
      layer: "content",
      kind: "inline",
      path: "OPENCODE_CONFIG_CONTENT",
      content: inlineContent,
    })
  }

  return sources
}

export const extractLocalPluginTargetDirs = (
  sources: readonly LegacyDisableLoadedSource[],
  cwd: string,
  osEnv: CrossOsEnv,
): ReadonlyArray<{ readonly key: string; readonly dir: string }> => {
  const p = pathFor(osEnv.platform)
  const seen = new Set<string>()
  const out: Array<{ readonly key: string; readonly dir: string }> = []
  for (const source of sources) {
    const baseDir = source.layer === "content" ? cwd : p.dirname(source.path)
    const parsed = parsePluginOperations(source.text)
    if (!parsed.ok) continue
    for (const op of parsed.ops) {
      if (op.type !== "add") continue
      const resolved = resolveLocalPluginDir(op.target, baseDir, osEnv.platform)
      if (resolved === undefined || seen.has(resolved.key)) continue
      seen.add(resolved.key)
      out.push(resolved)
    }
  }
  return out
}

export const evaluateLegacyDisable = (
  sources: readonly LegacyDisableLoadedSource[],
  options: {
    readonly cwd?: string
    readonly platform?: string
    readonly pluginId?: string
    readonly legacyPluginId?: string
    readonly resolvedPackageNames?: ReadonlyMap<string, string>
    readonly onMalformedSource?: (source: { readonly layer: LegacyDisableLayer; readonly path: string }) => void
  } = {},
): LegacyDisableDecision => {
  const pluginId = options.pluginId ?? PLUGIN_ID
  const legacyPluginId = options.legacyPluginId ?? LEGACY_PLUGIN_ID
  const p = pathFor(options.platform)
  const fallbackCwd = isWindowsPlatform(options.platform) ? "C:\\" : "/"
  let disabledState:
    | {
        readonly reason: "legacy-selector" | "canonical-selector"
        readonly selector: string
        readonly layer: LegacyDisableLayer
        readonly sourcePath: string
      }
    | undefined

  for (const source of sources) {
    const parsed = parsePluginOperations(source.text)
    if (!parsed.ok) {
      options.onMalformedSource?.({ layer: source.layer, path: source.path })
      continue
    }
    const baseDir = source.layer === "content" ? (options.cwd ?? fallbackCwd) : p.dirname(source.path)
    for (const op of parsed.ops) {
      if (op.type === "remove") {
        if (matchesPluginSelector(op.target, pluginId)) {
          disabledState = {
            reason: "canonical-selector",
            selector: `-${op.target}`,
            layer: source.layer,
            sourcePath: source.path,
          }
        } else if (matchesPluginSelector(op.target, legacyPluginId)) {
          disabledState = {
            reason: "legacy-selector",
            selector: `-${op.target}`,
            layer: source.layer,
            sourcePath: source.path,
          }
        }
        continue
      }
      if (
        isStewardAddTarget(op.target, baseDir, {
          pluginId,
          legacyPluginId,
          platform: options.platform,
          resolvedPackageNames: options.resolvedPackageNames,
        })
      ) {
        disabledState = undefined
      }
    }
  }

  if (disabledState === undefined) return { disabled: false }
  const warning =
    disabledState.reason === "legacy-selector"
      ? `[${pluginId}] Disabled by legacy selector "${disabledState.selector}" in ${disabledState.sourcePath}. Update "-${legacyPluginId}" to "-${pluginId}".`
      : undefined
  return {
    disabled: true,
    reason: disabledState.reason,
    selector: disabledState.selector,
    layer: disabledState.layer,
    sourcePath: disabledState.sourcePath,
    warning,
  }
}
