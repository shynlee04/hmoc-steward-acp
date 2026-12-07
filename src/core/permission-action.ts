import { expandHomePath, isWindowsPlatform, pathFor, validateFileUriToPath, type CrossOsEnv } from "../cross-os-platform"
import { asPlainRecord } from "../protocol/plain-record"
import { foreignToolKindHostAction, NATIVE_NON_SPLIT_KINDS } from "./harness-permission-config"
import { decideProtectedAnchor, foreignPermissionFloor, type ForeignPermissionFloor, type NativePermissionRule } from "./permission-coverage"

const CTRL_CHARS = /[\p{Cc}]/u
const CMD_CTRL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F]/u
const DISALLOWED_WHITESPACE_OR_CTRL = /[\s\p{Cc}]/u
const DISALLOWED_MCP_TOKEN_CHARS = /[*?/\\\s\p{Cc}]/u
const UNEXPANDABLE_TILDE = /^~(?![\\/]|$)/
const PATCH_HEADER_RE = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):(.*)$/
const UNIFIED_PLUS_RE = /^\+\+\+\s+(.*)$/
const UNIFIED_MINUS_RE = /^---\s+(.*)$/
const LIST_TOOL_NAMES: ReadonlySet<string> = new Set(["ls", "list", "list_dir", "list_directory"])
const GLOB_TOOL_NAMES: ReadonlySet<string> = new Set(["glob", "find_file_by_name"])
const FILE_KINDS: ReadonlySet<string> = new Set(["read", "edit", "write", "delete", "move"])

const slash = (value: string): string => value.replaceAll("\\", "/")
const nonBlankText = (val: unknown): string | undefined => (typeof val === "string" && val.trim() !== "" ? val.trim() : undefined)
const isAbsoluteRawPath = (raw: string): boolean =>
  raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(raw) || /^file:/i.test(raw.trim()) || raw.startsWith("~")

const validatedMcpToken = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed === "" || DISALLOWED_MCP_TOKEN_CHARS.test(trimmed) ? undefined : trimmed
}

export type ValidatedPathOperand =
  | { readonly ok: true; readonly absolute: string }
  | { readonly ok: false; readonly detail: string }

export const validateAndNormalizePathOperand = (raw: string, cwd: string, env: CrossOsEnv): ValidatedPathOperand => {
  if (raw.includes("\0") || CTRL_CHARS.test(raw)) return { ok: false, detail: "path operand contains null or control characters" }
  if (raw.trim() === "") return { ok: false, detail: "path operand is empty" }
  const uri = validateFileUriToPath(raw, env.platform)
  if (!uri.ok) return uri
  if (uri.value === raw && UNEXPANDABLE_TILDE.test(raw)) return { ok: false, detail: "unexpandable tilde-user path operand" }
  return { ok: true, absolute: pathFor(env.platform).resolve(cwd, expandHomePath(uri.value, env)) }
}

export type PatchPathExtractionResult =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly detail: string }

const stripDiffTabTimestamp = (body: string): string => {
  const tab = body.indexOf("\t")
  return (tab === -1 ? body : body.slice(0, tab)).trim()
}

export const extractPatchPaths = (patchText: string): PatchPathExtractionResult => {
  if (CMD_CTRL_CHAR_RE.test(patchText)) return { ok: false, detail: "apply_patch patchText contains null or control characters" }
  if (/\r(?!\n)/.test(patchText)) return { ok: false, detail: "apply_patch patchText contains bare carriage return in header" }
  const paths: string[] = []
  for (const line of patchText.split(/\r?\n/)) {
    const header = PATCH_HEADER_RE.exec(line)
    if (header !== null) {
      const target = (header[1] ?? "").trim()
      if (target === "" || target.startsWith('"') || target.endsWith('"')) {
        return { ok: false, detail: "apply_patch header carries empty or quoted path" }
      }
      paths.push(target)
      continue
    }
    const unified = UNIFIED_MINUS_RE.exec(line) ?? UNIFIED_PLUS_RE.exec(line)
    if (unified !== null) {
      const prefix = line.startsWith("---") ? "a/" : "b/"
      const raw = stripDiffTabTimestamp(unified[1] ?? "")
      if (raw === "/dev/null") continue
      if (raw.startsWith('"') || raw.endsWith('"')) return { ok: false, detail: "quoted unified diff header path is unsupported" }
      const target = raw.startsWith(prefix) ? raw.slice(2) : raw
      if (target === "") return { ok: false, detail: `unified diff ${line.slice(0, 3)} header carries empty path` }
      paths.push(target)
    }
  }
  return { ok: true, paths: [...new Set(paths)] }
}

export interface ForeignPermissionSpellings {
  readonly command?: readonly string[]
  readonly workdir?: readonly string[]
  readonly path?: readonly string[]
  readonly paths?: readonly string[]
  readonly url?: readonly string[]
  readonly pattern?: readonly string[]
  readonly query?: readonly string[]
  readonly patchText?: readonly string[]
  readonly mcpServer?: readonly string[]
  readonly mcpTool?: readonly string[]
}

const DEFAULT_SPELLINGS: Required<ForeignPermissionSpellings> = {
  command: ["command", "cmd", "CommandLine", "command_line"],
  workdir: ["workdir", "cwd", "Cwd", "working_directory", "workingDirectory"],
  path: [
    "path", "file_path", "filePath", "Path", "TargetFile", "target_file", "targetFile",
    "AbsolutePath", "absolute_path", "notebook_path", "targetDirectory", "target_directory",
    "SearchDirectory", "search_directory", "directory", "Directory", "dir",
  ],
  paths: ["paths", "Paths"],
  url: ["url", "Url", "URL", "uri", "Uri"],
  pattern: ["pattern", "Pattern", "globPattern", "glob_pattern", "glob", "regex"],
  query: ["query", "Query", "searchTerm", "search_term", "search_query", "searchQuery"],
  patchText: ["patchText", "patch_text", "PatchText", "patch"],
  mcpServer: ["mcpServer", "mcp_server", "serverName", "server_name", "providerIdentifier"],
  mcpTool: ["mcpTool", "mcp_tool", "toolName", "tool_name"],
}

export interface ForeignPermissionCallInput {
  readonly toolCallId?: unknown
  readonly name?: unknown
  readonly toolRole?: string
  readonly kind?: unknown
  readonly title?: unknown
  readonly rawInput?: unknown
  readonly locations?: unknown
  readonly content?: unknown
  readonly diffs?: unknown
  readonly mcpServerHint?: string
  readonly mcpToolHint?: string
  readonly permissionPrefix: string
  readonly cwd: string
  readonly env: CrossOsEnv
  readonly floor?: ForeignPermissionFloor
  readonly rules?: readonly NativePermissionRule[]
  readonly spellings?: ForeignPermissionSpellings
}

export interface NormalizedExternalPath {
  readonly absolute: string
  readonly isDirectory: boolean
}

export type PermissionRefusalReason =
  | "malformed-operand"
  | "conflicting-aliases"
  | "disallowed-url"
  | "credentialed-url"
  | "malformed-mcp-token"
  | "native-kind-shadowing"
  | "protected-anchor"

export type NormalizedForeignPermissionCall =
  | {
    readonly kind: "normalized"
    readonly classificationKind: "tool" | "url" | "mcp"
    readonly action: string
    readonly op: "read" | "write" | "other"
    readonly resources: readonly string[]
    readonly rawResources: readonly string[]
    readonly externalPaths: readonly NormalizedExternalPath[]
    readonly hasPatternOrQuery: boolean
    readonly isFallback: boolean
  }
  | {
    readonly kind: "ask-unsaveable"
    readonly action: string
    readonly resources: readonly string[]
    readonly op: "other"
    readonly forceAsk: true
    readonly save: undefined
    readonly externalPaths: readonly NormalizedExternalPath[]
    readonly reason: string
  }
  | { readonly kind: "refused"; readonly reason: PermissionRefusalReason; readonly detail: string }

type Refusal = Extract<NormalizedForeignPermissionCall, { kind: "refused" }>
type AliasRead = { readonly ok: true; readonly value: string | undefined } | Refusal

const refuse = (reason: PermissionRefusalReason, detail: string): Refusal => ({ kind: "refused", reason, detail })
const hasAnyKey = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean => keys.some((k) => record[k] !== undefined)

const readStringAlias = (
  record: Readonly<Record<string, unknown>>,
  field: string,
  keys: readonly string[],
  opts: { readonly trim?: boolean; readonly allowBlank?: boolean; readonly ctrl?: RegExp } = {},
): AliasRead => {
  const seen = new Set<string>()
  let first: string | undefined
  for (const key of keys) {
    const val = record[key]
    if (val === undefined) continue
    if (typeof val !== "string") return refuse("malformed-operand", `invalid ${field} operand`)
    if (!opts.allowBlank && val.trim() === "") return refuse("malformed-operand", `blank ${field} operand`)
    if (opts.ctrl !== undefined && opts.ctrl.test(val)) return refuse("malformed-operand", `control characters in ${field} operand`)
    const normalized = opts.trim ? val.trim() : val
    first ??= normalized
    seen.add(normalized)
  }
  return seen.size > 1 ? refuse("conflicting-aliases", `conflicting ${field} aliases`) : { ok: true, value: first }
}

const readMultiPaths = (
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): { readonly ok: true; readonly values: readonly string[] } | Refusal => {
  const out: string[] = []
  for (const key of keys) {
    const val = record[key]
    if (val === undefined) continue
    const items = typeof val === "string" ? [val] : Array.isArray(val) ? val : undefined
    if (items === undefined) return refuse("malformed-operand", "invalid paths operand")
    for (const item of items) {
      if (typeof item !== "string" || item.trim() === "" || CTRL_CHARS.test(item)) return refuse("malformed-operand", "invalid paths operand")
      out.push(item)
    }
  }
  return { ok: true, values: out }
}

const parseRawInputContainer = (
  rawInput: unknown,
  isPatchTool: boolean,
): { readonly ok: true; readonly record: Readonly<Record<string, unknown>>; readonly barePatchText?: string } | Refusal => {
  if (rawInput === undefined || rawInput === null) return { ok: true, record: {} }
  if (typeof rawInput === "string") {
    if (rawInput.trim() === "") return { ok: true, record: {} }
    try {
      const obj = asPlainRecord(JSON.parse(rawInput))
      return obj === undefined ? refuse("malformed-operand", "rawInput must be a JSON object") : { ok: true, record: obj }
    } catch {
      return isPatchTool ? { ok: true, record: {}, barePatchText: rawInput } : refuse("malformed-operand", "rawInput is not a valid JSON object")
    }
  }
  const obj = asPlainRecord(rawInput)
  return obj === undefined ? refuse("malformed-operand", "rawInput must be a JSON object") : { ok: true, record: obj }
}

const parseDiffArray = (raw: unknown): { readonly ok: true; readonly paths: readonly string[] } | Refusal => {
  if (!Array.isArray(raw)) return refuse("malformed-operand", "malformed toolCall.diffs block")
  const paths: string[] = []
  for (const item of raw) {
    const rec = asPlainRecord(item)
    if (
      rec === undefined || (rec.type !== undefined && rec.type !== "diff") ||
      typeof rec.path !== "string" || rec.path.trim() === "" || CTRL_CHARS.test(rec.path) ||
      typeof rec.newText !== "string" || (rec.oldText !== undefined && rec.oldText !== null && typeof rec.oldText !== "string")
    ) {
      return refuse("malformed-operand", "malformed toolCall.diffs block")
    }
    paths.push(rec.path)
  }
  return { ok: true, paths }
}

const extractStructuralPaths = (
  input: Pick<ForeignPermissionCallInput, "content" | "diffs" | "locations">,
): { readonly ok: true; readonly paths: readonly string[] } | Refusal => {
  const paths: string[] = []
  if (input.content !== undefined && input.content !== null) {
    if (!Array.isArray(input.content)) return refuse("malformed-operand", "toolCall.content must be an array")
    const diffItems: unknown[] = []
    for (const item of input.content) {
      const rec = asPlainRecord(item)
      if (rec === undefined) return refuse("malformed-operand", "malformed toolCall.content block")
      if (rec.type === "diff") diffItems.push(item)
    }
    if (diffItems.length > 0) {
      const parsed = parseDiffArray(diffItems)
      if (!("ok" in parsed)) return parsed
      paths.push(...parsed.paths)
    }
  }
  if (input.diffs !== undefined) {
    const parsed = parseDiffArray(input.diffs)
    if (!("ok" in parsed)) return parsed
    paths.push(...parsed.paths)
  }
  if (input.locations !== undefined) {
    if (!Array.isArray(input.locations)) return refuse("malformed-operand", "malformed toolCall.locations row")
    for (const item of input.locations) {
      const rec = asPlainRecord(item)
      if (rec === undefined || typeof rec.path !== "string" || rec.path.trim() === "" || CTRL_CHARS.test(rec.path)) {
        return refuse("malformed-operand", "malformed toolCall.locations row")
      }
      paths.push(rec.path)
    }
  }
  return { ok: true, paths }
}

const insideBoundary = (cwd: string, absolute: string, platform: string): boolean => {
  const p = pathFor(platform)
  const fold = (v: string): string => (isWindowsPlatform(platform) ? v.toLowerCase() : v)
  const rel = p.relative(fold(p.resolve(cwd)), fold(absolute))
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !p.isAbsolute(rel))
}

interface PathAccumulator {
  readonly pathResources: string[]
  readonly rawPathResources: string[]
  readonly externalPaths: NormalizedExternalPath[]
  readonly register: (rawValue: string, isDirectory: boolean, fromPatch: boolean) => Refusal | undefined
}

const createPathAccumulator = (input: ForeignPermissionCallInput): PathAccumulator => {
  const pathResources: string[] = []
  const rawPathResources: string[] = []
  const externalPaths: NormalizedExternalPath[] = []
  const floor = input.floor ?? foreignPermissionFloor(input.cwd, input.env.platform)
  const rules = input.rules ?? []
  const p = pathFor(input.env.platform)
  return {
    pathResources,
    rawPathResources,
    externalPaths,
    register: (rawValue, isDirectory, fromPatch) => {
      const validated = validateAndNormalizePathOperand(rawValue, input.cwd, input.env)
      if (!validated.ok) return refuse("malformed-operand", validated.detail)
      const inside = insideBoundary(input.cwd, validated.absolute, input.env.platform)
      if (fromPatch && !inside && !isAbsoluteRawPath(rawValue)) {
        return refuse("malformed-operand", "apply_patch relative path escapes workspace boundary")
      }
      if (fromPatch) {
        const anchor = decideProtectedAnchor({ rules, floor, action: "edit", resources: [validated.absolute] })
        if (anchor?.effect === "deny" && anchor.reason === "protected-anchor") {
          return refuse("protected-anchor", `apply_patch target hits protected anchor: ${rawValue}`)
        }
      }
      if (!inside) externalPaths.push({ absolute: validated.absolute, isDirectory })
      if (!isDirectory) {
        const rawRes = inside ? p.relative(p.resolve(input.cwd), validated.absolute) || "." : validated.absolute
        rawPathResources.push(rawRes)
        pathResources.push(slash(rawRes))
      }
      return undefined
    },
  }
}

export const normalizeForeignPermissionCall = (input: ForeignPermissionCallInput): NormalizedForeignPermissionCall => {
  const sp: Required<ForeignPermissionSpellings> = { ...DEFAULT_SPELLINGS, ...input.spellings }
  const rawKind = typeof input.kind === "string" && input.kind.length > 0 ? input.kind.toLowerCase() : undefined
  const toolNameLower = nonBlankText(input.name)?.toLowerCase()
  const isPatchTool = input.toolRole === "patch" || toolNameLower === "apply_patch"
  const isListTool = input.toolRole === "list" || (toolNameLower !== undefined && LIST_TOOL_NAMES.has(toolNameLower))
  const isGlobTool = input.toolRole === "glob" || (toolNameLower !== undefined && GLOB_TOOL_NAMES.has(toolNameLower))
  const isWebSearchTool = input.toolRole === "websearch" || toolNameLower === "websearch" || toolNameLower === "web_search"
  const fallbackLabel = nonBlankText(input.title) ?? nonBlankText(input.toolCallId) ?? "foreign tool call"

  const rawParsed = parseRawInputContainer(input.rawInput, isPatchTool)
  if (!("ok" in rawParsed)) return rawParsed
  const { record, barePatchText } = rawParsed
  const structPaths = extractStructuralPaths(input)
  if (!("ok" in structPaths)) return structPaths

  const isProtectedNative = rawKind !== undefined && NATIVE_NON_SPLIT_KINDS.has(rawKind)
  const allowWebSearch = isWebSearchTool && (!isProtectedNative || rawKind === "search")
  const allowListOrGlob = !isProtectedNative || rawKind === "search" || rawKind === "read"
  const listToolActive = isListTool && allowListOrGlob
  const globToolActive = isGlobTool && allowListOrGlob
  const rawHasUrl = hasAnyKey(record, sp.url)
  const rawHasMcp = hasAnyKey(record, sp.mcpServer) || hasAnyKey(record, sp.mcpTool)
  if (isProtectedNative && rawHasUrl) return refuse("native-kind-shadowing", `native ${rawKind} ask cannot carry a url operand`)
  if ((rawKind === "fetch" || (isProtectedNative && rawKind !== "read")) && rawHasMcp) {
    return refuse("native-kind-shadowing", `${rawKind} ask cannot carry MCP server/tool operands`)
  }

  const readsPaths =
    isPatchTool || listToolActive || globToolActive || rawKind === "search" ||
    (rawKind !== undefined && FILE_KINDS.has(rawKind)) ||
    (!isProtectedNative && rawKind !== "fetch" && (hasAnyKey(record, sp.path) || hasAnyKey(record, sp.paths)))
  const rawPathTargets: string[] = [...structPaths.paths]
  const patchTargets: string[] = []
  if (readsPaths) {
    const singlePath = readStringAlias(record, "path", sp.path, { ctrl: CTRL_CHARS })
    if (!("ok" in singlePath)) return singlePath
    if (singlePath.value !== undefined) rawPathTargets.push(singlePath.value)
    const multi = readMultiPaths(record, sp.paths)
    if (!("ok" in multi)) return multi
    rawPathTargets.push(...multi.values)
  }
  if (isPatchTool) {
    const patchRead = readStringAlias(record, "patchText", sp.patchText, { allowBlank: true })
    if (!("ok" in patchRead)) return patchRead
    const patchText = patchRead.value ?? barePatchText
    if (patchText !== undefined && patchText.trim() !== "") {
      const extracted = extractPatchPaths(patchText)
      if (!extracted.ok) return refuse("malformed-operand", extracted.detail)
      if (extracted.paths.length === 0 && rawPathTargets.length === 0) {
        return refuse("malformed-operand", "apply_patch patchText carries no valid target file paths")
      }
      patchTargets.push(...extracted.paths)
    }
  }
  const workdirRead = hasAnyKey(record, sp.workdir)
    ? readStringAlias(record, "workdir", sp.workdir, { ctrl: CTRL_CHARS })
    : { ok: true as const, value: undefined }
  if (!("ok" in workdirRead)) return workdirRead

  const paths = createPathAccumulator(input)
  for (const rawPath of [...new Set(rawPathTargets)]) {
    const err = paths.register(rawPath, false, false)
    if (err !== undefined) return err
  }
  for (const rawPath of [...new Set(patchTargets)]) {
    const err = paths.register(rawPath, false, true)
    if (err !== undefined) return err
  }
  if (workdirRead.value !== undefined) {
    const err = paths.register(workdirRead.value, true, false)
    if (err !== undefined) return err
  }
  if (rawKind === "read" && paths.pathResources.length > 0 && rawHasMcp) {
    return refuse("native-kind-shadowing", "native read ask with path operands cannot carry MCP server/tool operands")
  }

  const normalized = (
    classificationKind: "tool" | "url" | "mcp",
    action: string,
    op: "read" | "write" | "other",
    resources: readonly string[],
    rawResources: readonly string[],
    hasPatternOrQuery = false,
  ): NormalizedForeignPermissionCall => ({
    kind: "normalized", classificationKind, action, op,
    resources: [...new Set(resources)], rawResources: [...new Set(rawResources)],
    externalPaths: paths.externalPaths, hasPatternOrQuery, isFallback: false,
  })
  const unsaveable = (action: string, reason: string): NormalizedForeignPermissionCall => ({
    kind: "ask-unsaveable", action, resources: [fallbackLabel], op: "other", forceAsk: true, save: undefined, externalPaths: paths.externalPaths, reason,
  })

  if ((rawKind === "read" && paths.pathResources.length === 0) || (!isProtectedNative && rawKind !== "fetch")) {
    const srvRead = readStringAlias(record, "mcpServer", sp.mcpServer, { trim: true, ctrl: CTRL_CHARS })
    if (!("ok" in srvRead)) return srvRead
    const toolRead = readStringAlias(record, "mcpTool", sp.mcpTool, { trim: true, ctrl: CTRL_CHARS })
    if (!("ok" in toolRead)) return toolRead
    const mcpServer = srvRead.value ?? input.mcpServerHint
    const mcpTool = toolRead.value ?? input.mcpToolHint
    if (mcpServer !== undefined || mcpTool !== undefined) {
      const validServer = validatedMcpToken(mcpServer)
      const validTool = validatedMcpToken(mcpTool)
      if (validServer === undefined || (mcpTool !== undefined && validTool === undefined)) {
        return refuse("malformed-mcp-token", "MCP server/tool operand failed validation")
      }
      const res = [validTool !== undefined ? `${validServer}/${validTool}` : validServer]
      return normalized("mcp", `${input.permissionPrefix}mcp`, "other", res, res)
    }
  }

  if (rawKind === "fetch" || allowWebSearch || (!isProtectedNative && rawHasUrl)) {
    const urlRead = readStringAlias(record, "url", sp.url, { trim: true, ctrl: CTRL_CHARS })
    if (!("ok" in urlRead)) return urlRead
    if (urlRead.value !== undefined) {
      if (DISALLOWED_WHITESPACE_OR_CTRL.test(urlRead.value)) return refuse("malformed-operand", "URL operand contains whitespace or control characters")
      if (/^file:/i.test(urlRead.value)) {
        const err = paths.register(urlRead.value, false, false)
        if (err !== undefined) return err
        return normalized("tool", `${input.permissionPrefix}other`, "other", paths.pathResources, paths.rawPathResources)
      }
      let parsed: URL
      try { parsed = new URL(urlRead.value) } catch { return refuse("disallowed-url", "URL operand is not a valid URL") }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return refuse("disallowed-url", `URL protocol "${parsed.protocol}" is not permitted`)
      if (parsed.username !== "" || parsed.password !== "") return refuse("credentialed-url", "URL operand must not carry credentials")
      return normalized("url", "webfetch", "other", [parsed.href], [urlRead.value])
    }
    const queryRead = readStringAlias(record, "query", sp.query, { ctrl: CTRL_CHARS })
    if (!("ok" in queryRead)) return queryRead
    if (queryRead.value !== undefined) return normalized("tool", "websearch", "other", [queryRead.value], [queryRead.value], true)
    return unsaveable(allowWebSearch ? "websearch" : "webfetch", allowWebSearch ? "missing-websearch-query" : "missing-fetch-url")
  }

  if (rawKind === "execute" || input.toolRole === "shell") {
    const cmdRead = readStringAlias(record, "command", sp.command, { ctrl: CMD_CTRL_CHAR_RE })
    if (!("ok" in cmdRead)) return cmdRead
    return cmdRead.value === undefined ? unsaveable("shell", "missing-execute-command") : normalized("tool", "shell", "other", [cmdRead.value], [cmdRead.value])
  }

  if (listToolActive || globToolActive || rawKind === "search") {
    const patRead = readStringAlias(record, "pattern", sp.pattern, { ctrl: CTRL_CHARS })
    if (!("ok" in patRead)) return patRead
    const qRead = readStringAlias(record, "query", sp.query, { ctrl: CTRL_CHARS })
    if (!("ok" in qRead)) return qRead
    const searchTokens = [patRead.value, qRead.value].filter((v): v is string => v !== undefined)
    if (listToolActive) {
      return normalized("tool", "list", "read", paths.pathResources.length > 0 ? paths.pathResources : ["."], paths.pathResources.length > 0 ? paths.rawPathResources : ["."])
    }
    if (globToolActive) {
      const combined = [...paths.pathResources, ...searchTokens]
      return combined.length === 0 ? unsaveable("glob", "missing-glob-operand") : normalized("tool", "glob", "read", combined, [...paths.rawPathResources, ...searchTokens], true)
    }
    return searchTokens.length === 0 ? unsaveable("grep", "missing-search-operand") : normalized("tool", "grep", "other", [...paths.pathResources, ...searchTokens], [...paths.rawPathResources, ...searchTokens], true)
  }

  if (isPatchTool || (rawKind !== undefined && FILE_KINDS.has(rawKind))) {
    const action = rawKind === "read" && !isPatchTool ? "read" : "edit"
    return paths.pathResources.length === 0 ? unsaveable(action, "missing-path-operand") : normalized("tool", action, action === "read" ? "read" : "write", paths.pathResources, paths.rawPathResources)
  }

  const action = foreignToolKindHostAction(input.kind, input.permissionPrefix)
  return paths.pathResources.length > 0 ? normalized("tool", action, "other", paths.pathResources, paths.rawPathResources) : unsaveable(action, "unmapped-tool-operands")
}
