import { wildcardMatch as scopeWildcardMatch } from "../host-wildcard-match.mjs"
import { asPlainRecord } from "../protocol/plain-record"
import type { NativePermissionRule } from "./permission-coverage"

const CTRL_CHARS = /[\p{Cc}]/u
const DISALLOWED_URI_WHITESPACE_OR_CTRL = /[\s\p{Cc}]/u
const DISALLOWED_MCP_TOKEN_CHARS = /[*?/\\\s\p{Cc}]/u
const OPEN_CODE_NAME_SANITIZE_RE = /[^a-zA-Z0-9_-]/g

export type McpUriValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "malformed-operand" | "credentialed-url"; readonly detail: string }

export const validateMcpUriOperand = (raw: string): McpUriValidation => {
  if (CTRL_CHARS.test(raw)) {
    return { ok: false, reason: "malformed-operand", detail: "URL operand contains whitespace or control characters" }
  }
  const trimmed = raw.trim()
  if (trimmed === "") return { ok: true }
  if (DISALLOWED_URI_WHITESPACE_OR_CTRL.test(trimmed)) {
    return { ok: false, reason: "malformed-operand", detail: "URL operand contains whitespace or control characters" }
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.username !== "" || parsed.password !== "") {
      return { ok: false, reason: "credentialed-url", detail: "URL operand must not carry credentials" }
    }
  } catch {
    // Non-URL opaque URI string carries no authority credentials.
  }
  return { ok: true }
}

// Exact OpenCode v2.4.6 MCP tool naming (`packages/core/src/tool/mcp.ts:141-147`).
export const normalizedOpenCodeName = (value: string): string =>
  value.replace(OPEN_CODE_NAME_SANITIZE_RE, "_")

const openCodeMcpActionName = (server: string, tool?: string): string =>
  `${normalizedOpenCodeName(server)}_${normalizedOpenCodeName(tool ?? "mcp")}`

type ValidatedMcpToken =
  | { readonly kind: "valid"; readonly value: string }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly reason: "malformed-operand" | "malformed-mcp-token"; readonly detail: string }

const validateMcpToken = (raw: string | undefined): ValidatedMcpToken => {
  if (raw === undefined) return { kind: "missing" }
  if (CTRL_CHARS.test(raw)) {
    return { kind: "invalid", reason: "malformed-operand", detail: "control characters in MCP server/tool operand" }
  }
  const trimmed = raw.trim()
  if (trimmed === "") return { kind: "missing" }
  if (DISALLOWED_MCP_TOKEN_CHARS.test(trimmed)) {
    return { kind: "invalid", reason: "malformed-mcp-token", detail: "MCP server/tool operand failed validation" }
  }
  return { kind: "valid", value: trimmed }
}

export interface ParsedMcpIdentity {
  readonly server: string
  readonly tool?: string
  readonly conflict?: boolean
}

export interface ForeignMcpIdentityCall {
  readonly name?: string
  readonly kind?: unknown
  readonly title?: unknown
  readonly rawInput?: unknown
  readonly content?: unknown
}

export const isMcpResourceUri = (raw: string): boolean => /^mcp:\/\//i.test(raw.trim())

const MCP_WRAPPER_NAMES: ReadonlySet<string> = new Set([
  "call_mcp_tool",
  "read_resource",
  "list_resources",
  "readmcpresource",
  "listmcpresources",
  "mcp_read_resource",
])
const MCP_RESOURCE_WRAPPER_NAMES: ReadonlySet<string> = new Set([
  "read_resource",
  "list_resources",
  "readmcpresource",
  "listmcpresources",
  "mcp_read_resource",
])

export type McpCallResolution =
  | { readonly kind: "none" }
  | { readonly kind: "missing-token"; readonly action: string }
  | { readonly kind: "invalid"; readonly reason: "malformed-operand" | "malformed-mcp-token" | "credentialed-url" | "conflicting-aliases"; readonly detail: string }
  | {
    readonly kind: "resolved"
    readonly action: string
    readonly mcpServer: string
    readonly mcpTool?: string
    readonly resource: string
    readonly candidatePaths: readonly ExtractedMcpPath[]
  }

const parsePrefixedMcpToolName = (name: string | undefined): ParsedMcpIdentity | undefined => {
  if (name === undefined || !name.startsWith("mcp__")) return undefined
  const rest = name.slice("mcp__".length)
  const sep = rest.indexOf("__")
  if (sep <= 0 || sep + 2 >= rest.length) return undefined
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) }
}

type UseToolWrapperResult =
  | { readonly kind: "none" }
  | { readonly kind: "conflict" }
  | { readonly kind: "found"; readonly server: string; readonly tool: string }

const USE_TOOL_KEYS = ["tool", "toolName", "tool_name", "name"] as const

const parseUseToolMcpWrapper = (
  name: string | undefined,
  record: Readonly<Record<string, unknown>>,
): UseToolWrapperResult => {
  if (name !== "use_tool" && record._toolName !== "use_tool") return { kind: "none" }
  let found: { readonly server: string; readonly tool: string } | undefined
  const plainToolAliases: string[] = []
  for (const key of USE_TOOL_KEYS) {
    const val = record[key]
    if (typeof val !== "string") continue
    const trimmed = val.trim()
    if (trimmed === "") continue
    const sep = trimmed.indexOf("__")
    if (sep !== -1) {
      if (sep <= 0 || sep + 2 >= trimmed.length) return { kind: "conflict" }
      const candidate = { server: trimmed.slice(0, sep), tool: trimmed.slice(sep + 2) }
      if (found !== undefined && (found.server !== candidate.server || found.tool !== candidate.tool)) {
        return { kind: "conflict" }
      }
      found = candidate
    } else if (key !== "name") {
      plainToolAliases.push(trimmed)
    }
  }
  if (found === undefined) return { kind: "none" }
  if (plainToolAliases.some((alias) => alias !== found.tool)) return { kind: "conflict" }
  return { kind: "found", ...found }
}

export const isTrustedMcpRequest = (input: {
  readonly hasConflictingRole: boolean
  readonly isPatchTool: boolean
  readonly isListTool: boolean
  readonly isGlobTool: boolean
  readonly isWebSearchTool: boolean
  readonly toolNameRaw: string | undefined
  readonly toolNameLower: string | undefined
  readonly record: Readonly<Record<string, unknown>>
  readonly mcpServerKeys: readonly string[]
  readonly urlKeys: readonly string[]
  readonly mcpServerHint?: string
  readonly mcpToolHint?: string
  readonly dialectMcpIdentity?: ParsedMcpIdentity
}): boolean => {
  if (input.hasConflictingRole || input.isPatchTool || input.isListTool || input.isGlobTool || input.isWebSearchTool) return false
  if (input.dialectMcpIdentity !== undefined) return true
  if (parsePrefixedMcpToolName(input.toolNameRaw) !== undefined || parseUseToolMcpWrapper(input.toolNameRaw, input.record).kind !== "none") return true
  if (input.toolNameLower !== undefined && MCP_WRAPPER_NAMES.has(input.toolNameLower)) return true
  if (input.mcpServerHint !== undefined || input.mcpToolHint !== undefined) return true
  const hasServer = input.mcpServerKeys.some((k) => input.record[k] !== undefined)
  return hasServer && input.urlKeys.some((k) => typeof input.record[k] === "string" && isMcpResourceUri(input.record[k]))
}

const resolveUnifiedMcpToken = (
  field: "server" | "tool",
  candidates: readonly (string | undefined)[],
): ValidatedMcpToken | { readonly kind: "invalid"; readonly reason: "conflicting-aliases"; readonly detail: string } => {
  const validValues = new Set<string>()
  for (const candidate of candidates) {
    const checked = validateMcpToken(candidate)
    if (checked.kind === "invalid") return checked
    if (checked.kind === "valid") validValues.add(checked.value)
  }
  if (validValues.size === 0) return { kind: "missing" }
  if (validValues.size > 1) {
    return { kind: "invalid", reason: "conflicting-aliases", detail: `conflicting MCP ${field} aliases` }
  }
  const [value] = validValues
  return value === undefined ? { kind: "missing" } : { kind: "valid", value }
}

export const resolveMcpCall = (input: {
  readonly toolNameRaw: string | undefined
  readonly toolNameLower: string | undefined
  readonly record: Readonly<Record<string, unknown>>
  readonly srvValue: string | undefined
  readonly srvNonStandard?: boolean
  readonly toolValue: string | undefined
  readonly toolNonStandard?: boolean
  readonly mcpServerHint?: string
  readonly mcpToolHint?: string
  readonly dialectMcpIdentity?: ParsedMcpIdentity
  readonly permissionPrefix: string
  readonly pathKeys: readonly string[]
  readonly multiPathKeys: readonly string[]
  readonly workdirKeys?: readonly string[]
  readonly urlKeys?: readonly string[]
}): McpCallResolution => {
  if (input.dialectMcpIdentity?.conflict === true) {
    return { kind: "invalid", reason: "conflicting-aliases", detail: "conflicting MCP wrapper tool aliases" }
  }
  const prefixedMcp = input.dialectMcpIdentity ?? parsePrefixedMcpToolName(input.toolNameRaw)
  const useToolParsed = parseUseToolMcpWrapper(input.toolNameRaw, input.record)
  if (useToolParsed.kind === "conflict") {
    return { kind: "invalid", reason: "conflicting-aliases", detail: "conflicting MCP wrapper tool aliases" }
  }
  const useToolMcp = useToolParsed.kind === "found" ? useToolParsed : undefined
  const isWrapper = input.toolNameLower !== undefined && MCP_WRAPPER_NAMES.has(input.toolNameLower)
  const wrapperServerLower =
    isWrapper && typeof input.record["server"] === "string" && input.record["server"].trim() !== ""
      ? input.record["server"]
      : undefined
  const wrapperServerUpper =
    isWrapper && typeof input.record["Server"] === "string" && input.record["Server"].trim() !== ""
      ? input.record["Server"]
      : undefined
  const isUseTool = input.toolNameRaw === "use_tool" || input.record._toolName === "use_tool"
  const derivedForUseTool = useToolMcp ?? (isUseTool ? prefixedMcp : undefined)
  const normalizedExplicitTool =
    derivedForUseTool?.tool !== undefined &&
    input.toolValue !== undefined &&
    input.toolValue === `${derivedForUseTool.server}__${derivedForUseTool.tool}`
      ? derivedForUseTool.tool
      : input.toolValue
  const serverCandidates = [
    input.mcpServerHint,
    prefixedMcp?.server,
    useToolMcp?.server,
    input.srvValue,
    wrapperServerLower,
    wrapperServerUpper,
  ]
  const toolCandidates = [
    input.mcpToolHint,
    prefixedMcp?.tool,
    useToolMcp?.tool,
    normalizedExplicitTool,
  ]
  const hasAnyServer = serverCandidates.some((c) => c !== undefined)
  const hasAnyTool = toolCandidates.some((c) => c !== undefined)
  const resourceFallbackTool =
    !hasAnyTool && input.toolNameLower !== undefined && MCP_RESOURCE_WRAPPER_NAMES.has(input.toolNameLower)
      ? input.toolNameLower
      : undefined
  if (!hasAnyServer && !hasAnyTool && resourceFallbackTool === undefined && !input.srvNonStandard && !input.toolNonStandard) {
    return { kind: "none" }
  }
  const srvVal = resolveUnifiedMcpToken("server", serverCandidates)
  if (srvVal.kind === "invalid") return { kind: "invalid", reason: srvVal.reason, detail: srvVal.detail }
  const toolVal = resolveUnifiedMcpToken("tool", hasAnyTool ? toolCandidates : [resourceFallbackTool])
  if (toolVal.kind === "invalid") return { kind: "invalid", reason: toolVal.reason, detail: toolVal.detail }
  if (srvVal.kind === "missing") return { kind: "missing-token", action: `${input.permissionPrefix}mcp` }
  const toolStr = toolVal.kind === "valid" ? toolVal.value : undefined
  const extracted = extractMcpCandidatePaths(
    input.record,
    input.pathKeys,
    input.multiPathKeys,
    input.workdirKeys ?? [],
    input.urlKeys ?? [],
  )
  if (!extracted.ok) return { kind: "invalid", reason: extracted.reason, detail: extracted.detail }
  return {
    kind: "resolved",
    action: openCodeMcpActionName(srvVal.value, toolStr),
    mcpServer: srvVal.value,
    ...(toolStr === undefined ? {} : { mcpTool: toolStr }),
    resource: toolStr !== undefined ? `${srvVal.value}/${toolStr}` : srvVal.value,
    candidatePaths: extracted.paths,
  }
}

const MCP_NESTED_ARG_CONTAINERS: ReadonlySet<string> = new Set(["arguments", "args", "params", "input", "payload"])

const MCP_FILE_PATH_KEYS: ReadonlySet<string> = new Set([
  "path",
  "file",
  "filename",
  "filepath",
  "file_path",
  "targetfile",
  "target_file",
  "absolutepath",
  "absolute_path",
  "notebookpath",
  "notebook_path",
  "sourcepath",
  "source_path",
  "destpath",
  "dest_path",
  "destinationpath",
  "destination_path",
])

const MCP_DIR_PATH_KEYS: ReadonlySet<string> = new Set([
  "targetdirectory",
  "target_directory",
  "searchdirectory",
  "search_directory",
  "searchpath",
  "search_path",
  "directorypath",
  "directory_path",
  "directory",
  "dir",
  "workdir",
  "work_dir",
  "cwd",
  "workingdir",
  "working_dir",
  "workingdirectory",
  "working_directory",
  "rootpath",
  "root_path",
])

const MCP_MULTI_PATH_KEYS: ReadonlySet<string> = new Set(["paths", "files"])
const MCP_URI_KEYS: ReadonlySet<string> = new Set(["uri", "url"])

export interface ExtractedMcpPath {
  readonly raw: string
  readonly isDirectory: boolean
}

type McpUriFailure = Extract<McpUriValidation, { readonly ok: false }>

const collectMcpPathsFromObject = (
  obj: Readonly<Record<string, unknown>>,
  out: ExtractedMcpPath[],
  extraPathKeys: ReadonlySet<string>,
  extraMultiKeys: ReadonlySet<string>,
  extraDirKeys: ReadonlySet<string>,
  extraUriKeys: ReadonlySet<string>,
  depth: number,
): McpUriFailure | undefined => {
  if (depth > 4) return undefined
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue
    const lower = key.toLowerCase()
    if (MCP_DIR_PATH_KEYS.has(lower) || extraDirKeys.has(lower)) {
      if (typeof value === "string" && value.trim() !== "") out.push({ raw: value, isDirectory: true })
      continue
    }
    if (MCP_FILE_PATH_KEYS.has(lower) || extraPathKeys.has(lower)) {
      if (typeof value === "string" && value.trim() !== "") out.push({ raw: value, isDirectory: false })
      continue
    }
    if (MCP_MULTI_PATH_KEYS.has(lower) || extraMultiKeys.has(lower)) {
      const items = typeof value === "string" ? [value] : Array.isArray(value) ? value : []
      for (const item of items) {
        if (typeof item === "string" && item.trim() !== "") out.push({ raw: item, isDirectory: false })
      }
      continue
    }
    if ((MCP_URI_KEYS.has(lower) || extraUriKeys.has(lower)) && typeof value === "string") {
      const uriCheck = validateMcpUriOperand(value)
      if (!uriCheck.ok) return uriCheck
      if (/^file:/i.test(value.trim())) out.push({ raw: value, isDirectory: false })
      continue
    }
    if (depth === 0 && !MCP_NESTED_ARG_CONTAINERS.has(lower)) continue
    const nested = asPlainRecord(value)
    if (nested !== undefined) {
      const err = collectMcpPathsFromObject(nested, out, extraPathKeys, extraMultiKeys, extraDirKeys, extraUriKeys, depth + 1)
      if (err !== undefined) return err
    } else if (Array.isArray(value)) {
      for (const item of value) {
        const itemRec = asPlainRecord(item)
        if (itemRec !== undefined) {
          const err = collectMcpPathsFromObject(itemRec, out, extraPathKeys, extraMultiKeys, extraDirKeys, extraUriKeys, depth + 1)
          if (err !== undefined) return err
        }
      }
    }
  }
  return undefined
}

const lowercaseSet = (keys: readonly string[]): ReadonlySet<string> => new Set(keys.map((k) => k.toLowerCase()))

const extractMcpCandidatePaths = (
  record: Readonly<Record<string, unknown>>,
  pathKeys: readonly string[],
  multiPathKeys: readonly string[],
  workdirKeys: readonly string[],
  urlKeys: readonly string[],
): { readonly ok: true; readonly paths: readonly ExtractedMcpPath[] } | McpUriFailure => {
  const out: ExtractedMcpPath[] = []
  const err = collectMcpPathsFromObject(
    record,
    out,
    lowercaseSet(pathKeys),
    lowercaseSet(multiPathKeys),
    lowercaseSet(workdirKeys),
    lowercaseSet(urlKeys),
    0,
  )
  if (err !== undefined) return err
  const seen = new Set<string>()
  return {
    ok: true,
    paths: out.filter((item) => {
      const key = `${item.isDirectory ? "d" : "f"}:${item.raw}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }),
  }
}

export interface AmbientMcpClassification {
  readonly ambient: boolean
  readonly forceAsk: boolean
}

const isExplicitlyAllowedMcpAction = (
  rules: readonly NativePermissionRule[],
  action: string,
  resources: readonly string[],
  platform?: string,
): boolean => {
  const targets = resources.length > 0 ? resources : ["*"]
  return targets.every((resource) => {
    const winner = rules.findLast((rule) =>
      rule.provenance !== "host-availability" &&
      scopeWildcardMatch(action, rule.action, platform) &&
      scopeWildcardMatch(resource, rule.resource, platform))
    return winner !== undefined && winner.effect === "allow" && winner.action.trim() !== "*"
  })
}

export const classifyAmbientMcp = (input: {
  readonly action: string
  readonly mcpServer: string
  readonly hostMcpServers: readonly string[] | undefined
  readonly rules: readonly NativePermissionRule[]
  readonly resources: readonly string[]
  readonly platform?: string
}): AmbientMcpClassification => {
  const targetServer = normalizedOpenCodeName(input.mcpServer)
  const listed =
    input.hostMcpServers !== undefined &&
    input.hostMcpServers.some((server) => normalizedOpenCodeName(server) === targetServer)
  if (listed) return { ambient: false, forceAsk: false }
  const explicitlyAllowed = isExplicitlyAllowedMcpAction(input.rules, input.action, input.resources, input.platform)
  return { ambient: true, forceAsk: !explicitlyAllowed }
}
