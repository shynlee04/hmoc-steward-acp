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
const normalizedOpenCodeName = (value: string): string =>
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
  | { readonly kind: "invalid"; readonly reason: "malformed-operand" | "malformed-mcp-token" | "credentialed-url"; readonly detail: string }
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

const parseUseToolMcpWrapper = (
  name: string | undefined,
  record: Readonly<Record<string, unknown>>,
): ParsedMcpIdentity | undefined => {
  if (name !== "use_tool" && record._toolName !== "use_tool") return undefined
  for (const key of ["tool", "toolName", "tool_name", "name"] as const) {
    const val = record[key]
    if (typeof val !== "string") continue
    const trimmed = val.trim()
    const sep = trimmed.indexOf("__")
    if (sep > 0 && sep + 2 < trimmed.length) {
      return { server: trimmed.slice(0, sep), tool: trimmed.slice(sep + 2) }
    }
  }
  return undefined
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
}): boolean => {
  if (input.hasConflictingRole || input.isPatchTool || input.isListTool || input.isGlobTool || input.isWebSearchTool) return false
  if (parsePrefixedMcpToolName(input.toolNameRaw) !== undefined || parseUseToolMcpWrapper(input.toolNameRaw, input.record) !== undefined) return true
  if (input.toolNameLower !== undefined && MCP_WRAPPER_NAMES.has(input.toolNameLower)) return true
  if (input.mcpServerHint !== undefined || input.mcpToolHint !== undefined) return true
  const hasServer = input.mcpServerKeys.some((k) => input.record[k] !== undefined)
  return hasServer && input.urlKeys.some((k) => typeof input.record[k] === "string" && isMcpResourceUri(input.record[k]))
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
  readonly permissionPrefix: string
  readonly pathKeys: readonly string[]
  readonly multiPathKeys: readonly string[]
}): McpCallResolution => {
  const prefixedMcp = parsePrefixedMcpToolName(input.toolNameRaw)
  const useToolMcp = parseUseToolMcpWrapper(input.toolNameRaw, input.record)
  const isWrapper = input.toolNameLower !== undefined && MCP_WRAPPER_NAMES.has(input.toolNameLower)
  const wrapperServer =
    isWrapper && typeof input.record["server"] === "string" && input.record["server"].trim() !== ""
      ? input.record["server"]
      : isWrapper && typeof input.record["Server"] === "string" && input.record["Server"].trim() !== ""
        ? input.record["Server"]
        : undefined
  const rawServer = input.mcpServerHint ?? prefixedMcp?.server ?? useToolMcp?.server ?? input.srvValue ?? wrapperServer
  const rawTool =
    input.mcpToolHint ??
    prefixedMcp?.tool ??
    useToolMcp?.tool ??
    input.toolValue ??
    (input.toolNameLower !== undefined && MCP_RESOURCE_WRAPPER_NAMES.has(input.toolNameLower) ? input.toolNameLower : undefined)
  if (rawServer === undefined && rawTool === undefined && !input.srvNonStandard && !input.toolNonStandard) {
    return { kind: "none" }
  }
  const srvVal = validateMcpToken(rawServer)
  if (srvVal.kind === "invalid") return { kind: "invalid", reason: srvVal.reason, detail: srvVal.detail }
  const toolVal = validateMcpToken(rawTool)
  if (toolVal.kind === "invalid") return { kind: "invalid", reason: toolVal.reason, detail: toolVal.detail }
  if (srvVal.kind === "missing") return { kind: "missing-token", action: `${input.permissionPrefix}mcp` }
  const toolStr = toolVal.kind === "valid" ? toolVal.value : undefined
  const extracted = extractMcpCandidatePaths(input.record, input.pathKeys, input.multiPathKeys)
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

const MCP_NESTED_ARG_CONTAINERS = ["Arguments", "arguments", "args", "params", "input", "payload"] as const

const MCP_FILE_PATH_KEYS: ReadonlySet<string> = new Set([
  "path",
  "file_path",
  "filePath",
  "Path",
  "TargetFile",
  "target_file",
  "targetFile",
  "AbsolutePath",
  "absolute_path",
  "notebook_path",
  "file",
  "filename",
  "filepath",
  "sourcePath",
  "destPath",
  "destinationPath",
])

const MCP_DIR_PATH_KEYS: ReadonlySet<string> = new Set([
  "targetDirectory",
  "target_directory",
  "SearchDirectory",
  "search_directory",
  "directory",
  "Directory",
  "dir",
  "workdir",
  "cwd",
  "Cwd",
  "working_directory",
  "workingDirectory",
  "rootPath",
])

const MCP_MULTI_PATH_KEYS: ReadonlySet<string> = new Set(["paths", "Paths", "files", "Files"])
const MCP_URI_KEYS: ReadonlySet<string> = new Set(["uri", "Uri", "url", "Url", "URL"])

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
  depth: number,
): McpUriFailure | undefined => {
  if (depth > 4) return undefined
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue
    if (MCP_DIR_PATH_KEYS.has(key)) {
      if (typeof value === "string" && value.trim() !== "") out.push({ raw: value, isDirectory: true })
      continue
    }
    if (MCP_FILE_PATH_KEYS.has(key) || extraPathKeys.has(key)) {
      if (typeof value === "string" && value.trim() !== "") out.push({ raw: value, isDirectory: false })
      continue
    }
    if (MCP_MULTI_PATH_KEYS.has(key) || extraMultiKeys.has(key)) {
      const items = typeof value === "string" ? [value] : Array.isArray(value) ? value : []
      for (const item of items) {
        if (typeof item === "string" && item.trim() !== "") out.push({ raw: item, isDirectory: false })
      }
      continue
    }
    if (MCP_URI_KEYS.has(key) && typeof value === "string") {
      const uriCheck = validateMcpUriOperand(value)
      if (!uriCheck.ok) return uriCheck
      if (/^file:/i.test(value.trim())) out.push({ raw: value, isDirectory: false })
      continue
    }
    if (depth === 0 && !MCP_NESTED_ARG_CONTAINERS.some((k) => k === key)) continue
    const nested = asPlainRecord(value)
    if (nested !== undefined) {
      const err = collectMcpPathsFromObject(nested, out, extraPathKeys, extraMultiKeys, depth + 1)
      if (err !== undefined) return err
    } else if (Array.isArray(value)) {
      for (const item of value) {
        const itemRec = asPlainRecord(item)
        if (itemRec !== undefined) {
          const err = collectMcpPathsFromObject(itemRec, out, extraPathKeys, extraMultiKeys, depth + 1)
          if (err !== undefined) return err
        }
      }
    }
  }
  return undefined
}

const extractMcpCandidatePaths = (
  record: Readonly<Record<string, unknown>>,
  pathKeys: readonly string[],
  multiPathKeys: readonly string[],
): { readonly ok: true; readonly paths: readonly ExtractedMcpPath[] } | McpUriFailure => {
  const out: ExtractedMcpPath[] = []
  const err = collectMcpPathsFromObject(record, out, new Set(pathKeys), new Set(multiPathKeys), 0)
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
