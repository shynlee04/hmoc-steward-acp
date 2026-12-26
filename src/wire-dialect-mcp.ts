import { asPlainRecord } from "./protocol/plain-record"
import { asInputRecord } from "./wire-dialect-output"

const CTRL_CHAR_RE = /[\p{Cc}]/u
const WHITESPACE_OR_CTRL_RE = /[\s\p{Cc}]/u

export type RouteUriEvidence =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly uri: string }
  | { readonly kind: "invalid"; readonly reason: string }

export type McpCallEvidenceSource =
  | "name"
  | "structured"
  | "wrapper"
  | "title"
  | "content"
  | "meta"
  | "hint"

export type McpCallEvidence =
  | { readonly kind: "none" }
  | { readonly kind: "conflict"; readonly reason?: string }
  | {
      readonly kind: "tool-call" | "list-tools"
      readonly server: string
      readonly rawServer?: string
      readonly tool: string
      readonly routeUri: RouteUriEvidence
      readonly source: McpCallEvidenceSource
    }

export type StructuredMcpOperands =
  | { readonly kind: "none" }
  | { readonly kind: "conflict" }
  | { readonly kind: "partial"; readonly server?: string; readonly tool?: string }
  | { readonly kind: "found"; readonly server: string; readonly tool: string }

export const BRIDGE_MCP_SERVER_NAME = "opencode-bridge"
export const BRIDGE_MCP_SERVER_ALIASES: readonly string[] = ["opencode-bridge", "opencode_bridge"]

export const STANDARD_MCP_SERVER_KEYS: readonly string[] = [
  "mcpServer",
  "mcp_server",
  "serverName",
  "server_name",
  "ServerName",
  "McpServer",
]

export const STANDARD_MCP_TOOL_KEYS: readonly string[] = [
  "mcpTool",
  "mcp_tool",
  "toolName",
  "tool_name",
  "ToolName",
  "McpTool",
]

const MCP_ROUTE_URI_KEYS: readonly string[] = [
  "routeUri",
  "route_uri",
  "serverUrl",
  "server_url",
  "serverUri",
  "server_uri",
  "mcpUrl",
  "mcp_url",
  "endpoint",
  "endpointUrl",
  "endpoint_url",
]

const cleanMcpToken = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === "" || WHITESPACE_OR_CTRL_RE.test(trimmed)) return undefined
  return trimmed
}

const validateRouteUriValue = (
  key: string,
  raw: unknown,
): { readonly ok: true; readonly uri: string } | { readonly ok: false; readonly reason: string } => {
  if (typeof raw !== "string") return { ok: false, reason: `non-string-route-uri:${key}` }
  if (raw === "") return { ok: false, reason: `blank-route-uri:${key}` }
  if (CTRL_CHAR_RE.test(raw)) return { ok: false, reason: `control-chars-route-uri:${key}` }
  if (WHITESPACE_OR_CTRL_RE.test(raw)) return { ok: false, reason: `whitespace-route-uri:${key}` }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: `malformed-route-uri:${key}` }
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: `credentialed-route-uri:${key}` }
  }
  return { ok: true, uri: raw }
}

export const parseMcpRouteUriEvidence = (
  record: Readonly<Record<string, unknown>> | undefined,
  meta?: Readonly<Record<string, unknown>>,
  ...extraRecords: readonly (Readonly<Record<string, unknown>> | undefined)[]
): RouteUriEvidence => {
  const validUris = new Set<string>()
  const sources: readonly (Readonly<Record<string, unknown>> | undefined)[] = [
    record,
    meta,
    asPlainRecord(meta?.mcp),
    ...extraRecords,
  ]
  for (const source of sources) {
    if (source === undefined) continue
    for (const key of MCP_ROUTE_URI_KEYS) {
      if (!Object.hasOwn(source, key)) continue
      const checked = validateRouteUriValue(key, source[key])
      if (!checked.ok) return { kind: "invalid", reason: checked.reason }
      validUris.add(checked.uri)
    }
  }
  if (validUris.size > 1) return { kind: "invalid", reason: "conflicting-route-uris" }
  if (validUris.size === 1) {
    const [uri] = validUris
    if (uri !== undefined) return { kind: "valid", uri }
  }
  return { kind: "absent" }
}

export const parseDoubleUnderscoreMcpName = (
  raw: string | undefined,
): { readonly server: string; readonly tool: string } | undefined => {
  if (raw === undefined || !raw.startsWith("mcp__")) return undefined
  const rest = raw.slice("mcp__".length)
  const sep = rest.indexOf("__")
  if (sep <= 0 || sep + 2 >= rest.length) return undefined
  const server = cleanMcpToken(rest.slice(0, sep))
  const tool = cleanMcpToken(rest.slice(sep + 2))
  if (server === undefined || tool === undefined) return undefined
  return { server, tool }
}

export const parseServerToolDoubleUnderscore = (
  raw: string | undefined,
): { readonly server: string; readonly tool: string } | undefined => {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === "") return undefined
  if (trimmed.startsWith("mcp__")) return parseDoubleUnderscoreMcpName(trimmed)
  const sep = trimmed.indexOf("__")
  if (sep <= 0 || sep + 2 >= trimmed.length) return undefined
  const server = cleanMcpToken(trimmed.slice(0, sep))
  const tool = cleanMcpToken(trimmed.slice(sep + 2))
  if (server === undefined || tool === undefined) return undefined
  return { server, tool }
}

export const parsePrefixedUnderscoreMcpName = (
  raw: string | undefined,
  knownServerPrefixes: readonly string[] = BRIDGE_MCP_SERVER_ALIASES,
): { readonly server: string; readonly tool: string } | undefined => {
  if (raw === undefined || !raw.startsWith("mcp_")) return undefined
  const rest = raw.slice("mcp_".length)
  if (rest === "" || rest.startsWith("_")) return undefined
  for (const prefix of knownServerPrefixes) {
    const marker = `${prefix}_`
    if (!rest.startsWith(marker)) continue
    const tool = cleanMcpToken(rest.slice(marker.length))
    if (tool === undefined) return undefined
    return { server: prefix, tool }
  }
  const sep = rest.indexOf("_")
  if (sep <= 0 || sep + 1 >= rest.length) return undefined
  const server = cleanMcpToken(rest.slice(0, sep))
  const tool = cleanMcpToken(rest.slice(sep + 1))
  if (server === undefined || tool === undefined) return undefined
  return { server, tool }
}

export const parseStructuredMcpOperands = (
  record: Readonly<Record<string, unknown>> | undefined,
  serverKeys: readonly string[] = STANDARD_MCP_SERVER_KEYS,
  toolKeys: readonly string[] = STANDARD_MCP_TOOL_KEYS,
): StructuredMcpOperands => {
  if (record === undefined) return { kind: "none" }
  const servers = new Set<string>()
  const tools = new Set<string>()
  for (const key of serverKeys) {
    const val = record[key]
    if (typeof val !== "string") continue
    const token = cleanMcpToken(val)
    if (token !== undefined) servers.add(token)
  }
  for (const key of toolKeys) {
    const val = record[key]
    if (typeof val !== "string") continue
    const token = cleanMcpToken(val)
    if (token !== undefined) tools.add(token)
  }
  if (servers.size > 1 || tools.size > 1) return { kind: "conflict" }
  if (servers.size === 1 && tools.size === 1) {
    const [server] = servers
    const [tool] = tools
    if (server !== undefined && tool !== undefined) return { kind: "found", server, tool }
  }
  if (servers.size === 1 || tools.size === 1) {
    const [server] = servers
    const [tool] = tools
    return {
      kind: "partial",
      ...(server === undefined ? {} : { server }),
      ...(tool === undefined ? {} : { tool }),
    }
  }
  return { kind: "none" }
}

export const buildMcpCallEvidence = (input: {
  readonly kind?: "tool-call" | "list-tools"
  readonly server: string
  readonly rawServer?: string
  readonly tool: string
  readonly routeUri: RouteUriEvidence
  readonly source: McpCallEvidenceSource
}): McpCallEvidence => {
  const server = cleanMcpToken(input.server)
  const tool = cleanMcpToken(input.tool)
  if (server === undefined || tool === undefined) return { kind: "none" }
  const rawServer = input.rawServer === undefined ? undefined : cleanMcpToken(input.rawServer)
  if (input.rawServer !== undefined && rawServer === undefined) {
    return { kind: "conflict", reason: "invalid-raw-server" }
  }
  return {
    kind: input.kind ?? "tool-call",
    server,
    ...(rawServer === undefined ? {} : { rawServer }),
    tool,
    routeUri: input.routeUri,
    source: input.source,
  }
}

export const extractStandardMcpCall = (call: {
  readonly name?: string
  readonly rawInput?: unknown
  readonly _meta?: unknown
}): McpCallEvidence => {
  const input = asInputRecord(call.rawInput)
  const meta = asPlainRecord(call._meta)
  const routeUri = parseMcpRouteUriEvidence(input, meta)
  const prefixed = parseDoubleUnderscoreMcpName(call.name)
  const structured = parseStructuredMcpOperands(input)
  if (structured.kind === "conflict") return { kind: "conflict", reason: "conflicting-structured-mcp-operands" }
  if (prefixed !== undefined) {
    if (
      structured.kind === "found" &&
      (structured.server !== prefixed.server || structured.tool !== prefixed.tool)
    ) {
      return { kind: "conflict", reason: "conflicting-prefixed-and-structured-mcp" }
    }
    if (
      structured.kind === "partial" &&
      ((structured.server !== undefined && structured.server !== prefixed.server) ||
        (structured.tool !== undefined && structured.tool !== prefixed.tool))
    ) {
      return { kind: "conflict", reason: "conflicting-prefixed-and-partial-mcp" }
    }
    return buildMcpCallEvidence({
      server: prefixed.server,
      tool: prefixed.tool,
      routeUri,
      source: "name",
    })
  }
  if (structured.kind === "found") {
    return buildMcpCallEvidence({
      server: structured.server,
      tool: structured.tool,
      routeUri,
      source: "structured",
    })
  }
  return { kind: "none" }
}
