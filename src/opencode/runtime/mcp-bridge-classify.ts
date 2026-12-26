import { normalizedOpenCodeName } from "../../core/permission-mcp"
import { asPlainRecord } from "../../protocol/plain-record"
import { standardDialect, type ForeignToolCall } from "../../wire-dialect-core"
import {
  parseMcpRouteUriEvidence,
  parseServerToolDoubleUnderscore,
  parseStructuredMcpOperands,
  STANDARD_MCP_SERVER_KEYS,
  STANDARD_MCP_TOOL_KEYS,
  type McpCallEvidence,
  type McpCallEvidenceSource,
  type RouteUriEvidence,
} from "../../wire-dialect-mcp"
import { asInputRecord } from "../../wire-dialect-output"
import { OPENCODE_SUBAGENT_CANCEL_TOOL_NAME } from "../mcp-bridge/subagent-cancel-tool"
import { OPENCODE_SUBAGENT_TOOL_NAME } from "../mcp-bridge/subagent-tool"
import type { HostMcpServersRead, SessionMcpBridge } from "../provider-types"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { isBridgeEnabled } from "./bridge-grants"
import type { ProviderRuntime } from "./state"

const canonicalBridgeServerKey = (value: string): string =>
  normalizedOpenCodeName(value.trim()).toLowerCase().replaceAll("-", "_")

export const isOpencodeBridgeServerName = (server: string): boolean =>
  canonicalBridgeServerKey(server) === "opencode_bridge"

export const hasPotentialBridgeServerCollision = (servers: readonly string[]): boolean =>
  servers.some((server) => {
    const key = canonicalBridgeServerKey(server)
    return key === "opencode" || key === "opencode_bridge" || key.startsWith("opencode_bridge_")
  })

const hasAmbientOpencodeBridgeCollision = (
  hostMcpServers: readonly string[] | undefined,
  rawServer?: string,
): boolean => {
  if (hostMcpServers === undefined) return false
  const rawKey =
    rawServer === undefined || rawServer.trim() === "" ? undefined : canonicalBridgeServerKey(rawServer)
  return hostMcpServers.some((server) => {
    const key = canonicalBridgeServerKey(server)
    return key === "opencode_bridge" || key === "opencode" || (rawKey !== undefined && key === rawKey)
  })
}

const isHostMcpStateFailClosed = (
  runtime: ProviderRuntime,
  state: HostMcpServersRead | undefined,
  rawServer?: string,
): boolean => {
  if (state === undefined) return runtime.options.listHostMcpServers !== undefined
  if (state.kind === "unreadable") return true
  if (state.kind === "known") return hasAmbientOpencodeBridgeCollision(state.servers, rawServer)
  return false
}

const matchesActiveBridgeServer = (mcpServer: string, bridgeServerName: string): boolean =>
  mcpServer === bridgeServerName || mcpServer === bridgeServerName.replaceAll("-", "_")

export const findActiveSessionBridges = (
  runtime: ProviderRuntime,
  sessionKeys: readonly (string | undefined)[],
): readonly SessionMcpBridge[] => {
  const bridges = new Set<SessionMcpBridge>()
  for (const rawKey of sessionKeys) {
    if (rawKey === undefined || rawKey.length === 0) continue
    const activeHost = runtime.parkedFlights.identityOf(rawKey)?.hostSessionId
    if (activeHost !== undefined) {
      const activeBridge = runtime.mcpBridges.get(activeHost)
      if (activeBridge !== undefined) bridges.add(activeBridge)
      continue
    }
    const direct = runtime.mcpBridges.get(rawKey)
    if (direct !== undefined) bridges.add(direct)
    if (!rawKey.startsWith(PENDING_SWITCH_PREFIX)) {
      const pending = runtime.mcpBridges.get(`${PENDING_SWITCH_PREFIX}${rawKey}`)
      if (pending !== undefined) bridges.add(pending)
    }
  }
  return [...bridges]
}

const isToolAdvertisedOnBridge = (
  runtime: ProviderRuntime,
  bridge: SessionMcpBridge,
  mcpTool: string | undefined,
): boolean => {
  if (mcpTool === undefined || mcpTool === "" || runtime.options.isEnabled?.() === false) return false
  const subagentExposed = runtime.bridgeExposesSubagent.get(bridge) ?? (runtime.options.subagentPort !== undefined)
  if (mcpTool === OPENCODE_SUBAGENT_TOOL_NAME) return subagentExposed
  if (mcpTool === OPENCODE_SUBAGENT_CANCEL_TOOL_NAME) {
    return subagentExposed && runtime.options.subagentPort?.cancelSubagents !== undefined
  }
  return bridge.listParkedToolNames?.().includes(mcpTool) ?? false
}

const cleanToken = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  return trimmed === "" ? undefined : trimmed
}

const canonicalizeJsonValue = (value: unknown): string => {
  if (value === null) return "null"
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJsonValue(item))).join(",")}]`
  }
  const rec = asPlainRecord(value)
  if (rec !== undefined) {
    const keys = Object.keys(rec).sort()
    const entries: string[] = []
    for (const key of keys) {
      const val = rec[key]
      if (val === undefined) continue
      entries.push(`${JSON.stringify(key)}:${canonicalizeJsonValue(val)}`)
    }
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(String(value))
}

export const canonicalBridgeArgsKey = (serializedInput: string): string => {
  const trimmed = serializedInput.trim()
  if (trimmed === "") return "{}"
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed === undefined || parsed === null ? "{}" : canonicalizeJsonValue(parsed)
  } catch {
    return JSON.stringify(trimmed)
  }
}

const WRAPPER_ARG_CONTAINERS = ["Arguments", "arguments", "args", "Args"] as const

const ROUTE_URI_TRANSPORT_KEYS = new Set<string>([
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
])

const STRUCTURED_MCP_OPERAND_KEYS = new Set<string>([
  "mcpServerName",
  "mcpConfigServerName",
  "mcp_server_name",
  "mcpToolName",
  "mcp_tool_name",
  "mcpServer",
  "mcp_server",
  "serverName",
  "server_name",
  "ServerName",
  "McpServer",
  "mcpTool",
  "mcp_tool",
  "toolName",
  "tool_name",
  "ToolName",
  "McpTool",
  "providerIdentifier",
  "server",
  "tool",
])

const WRAPPER_TOOL_IDENTITY_KEYS = new Set<string>([
  "mcpToolName",
  "mcp_tool_name",
  "mcpTool",
  "mcp_tool",
  "toolName",
  "tool_name",
  "ToolName",
  "McpTool",
  "tool",
])

const WRAPPER_METADATA_KEYS = new Set<string>([
  ...ROUTE_URI_TRANSPORT_KEYS,
  ...STRUCTURED_MCP_OPERAND_KEYS,
  "variant",
  "_toolName",
])

const unwrapContainerArg = (
  rec: Readonly<Record<string, unknown>>,
  containerKeys: readonly string[],
  syntheticKeys: ReadonlySet<string> | undefined,
): { readonly present: true; readonly key: string; readonly alternateKey?: string } | undefined => {
  for (const containerKey of containerKeys) {
    if (!Object.hasOwn(rec, containerKey) || rec[containerKey] === undefined) continue
    const val = rec[containerKey]
    let innerRec: Readonly<Record<string, unknown>> | undefined
    let key: string
    if (typeof val === "string") {
      key = canonicalBridgeArgsKey(val)
      const trimmed = val.trim()
      if (trimmed !== "") {
        try {
          innerRec = asPlainRecord(JSON.parse(trimmed))
        } catch {}
      }
    } else {
      key = canonicalizeJsonValue(val)
      innerRec = asPlainRecord(val)
    }
    if (innerRec !== undefined && syntheticKeys !== undefined && syntheticKeys.size > 0) {
      const stripped = stripRecordKeys(innerRec, syntheticKeys)
      if (stripped.key !== key) {
        return { present: true, key, alternateKey: stripped.key }
      }
    }
    return { present: true, key }
  }
  return undefined
}

const stripRecordKeys = (
  rec: Readonly<Record<string, unknown>>,
  excluded: ReadonlySet<string>,
): { readonly present: boolean; readonly key: string } => {
  const kept: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined || excluded.has(k)) continue
    kept[k] = v
    count += 1
  }
  return count === 0 ? { present: false, key: "{}" } : { present: true, key: canonicalizeJsonValue(kept) }
}

const stripWithSyntheticAlternate = (
  rec: Readonly<Record<string, unknown>>,
  excluded: ReadonlySet<string>,
  syntheticKeys: ReadonlySet<string> | undefined,
): { readonly present: boolean; readonly key: string; readonly alternateKey?: string } => {
  const exact = stripRecordKeys(rec, excluded)
  if (syntheticKeys === undefined || syntheticKeys.size === 0) return exact
  let hasSynthetic = false
  for (const k of syntheticKeys) {
    if (rec[k] !== undefined && !excluded.has(k)) {
      hasSynthetic = true
      break
    }
  }
  if (!hasSynthetic) return exact
  const stripped = stripRecordKeys(rec, new Set<string>([...excluded, ...syntheticKeys]))
  return stripped.key !== exact.key ? { ...exact, alternateKey: stripped.key } : exact
}

// SPEC-01-reg: dialect-source-aware canonical argument fingerprint matching HTTP `/mcp`
// `tools/call` `params.arguments`. Parses JSON-string wrappers before inspection and keeps
// genuine tool arguments (e.g. `variant`) verbatim on direct prefixed `source === "name"` calls.
export const extractCanonicalAcpArgsKey = (
  rawInput: unknown,
  source?: McpCallEvidenceSource,
  syntheticInputKeys?: readonly string[],
): { readonly present: boolean; readonly key: string; readonly alternateKey?: string } => {
  if (rawInput === undefined) return { present: false, key: "{}" }
  let candidate: unknown = rawInput
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim()
    if (trimmed === "") return { present: false, key: "{}" }
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (asPlainRecord(parsed) === undefined) {
        return { present: true, key: canonicalBridgeArgsKey(trimmed) }
      }
      candidate = parsed
    } catch {
      return { present: true, key: canonicalBridgeArgsKey(trimmed) }
    }
  }
  const rec = asPlainRecord(candidate)
  if (rec === undefined) {
    return { present: true, key: canonicalizeJsonValue(candidate) }
  }
  const syntheticKeys =
    syntheticInputKeys !== undefined && syntheticInputKeys.length > 0
      ? new Set<string>(syntheticInputKeys)
      : undefined
  if (source === "name") {
    return stripWithSyntheticAlternate(rec, ROUTE_URI_TRANSPORT_KEYS, syntheticKeys)
  }
  const nestedMcp = asPlainRecord(rec["mcpTool"])
  if (nestedMcp !== undefined) {
    const unwrapped = unwrapContainerArg(nestedMcp, [...WRAPPER_ARG_CONTAINERS, "input", "params"], syntheticKeys)
    if (unwrapped !== undefined) return unwrapped
  }
  if (source === "wrapper") {
    const unwrapped = unwrapContainerArg(rec, WRAPPER_ARG_CONTAINERS, syntheticKeys)
    if (unwrapped !== undefined) return unwrapped
    const hasExplicitToolIdentityKey = Object.keys(rec).some(
      (k) => WRAPPER_TOOL_IDENTITY_KEYS.has(k) && rec[k] !== undefined,
    )
    const nameIsWrapperIdentity =
      typeof rec["name"] === "string" &&
      (parseServerToolDoubleUnderscore(rec["name"]) !== undefined || !hasExplicitToolIdentityKey)
    const excluded = nameIsWrapperIdentity
      ? new Set<string>([...WRAPPER_METADATA_KEYS, "name"])
      : WRAPPER_METADATA_KEYS
    return stripWithSyntheticAlternate(rec, excluded, syntheticKeys)
  }
  const hasStructuredOperand = Object.keys(rec).some((k) => STRUCTURED_MCP_OPERAND_KEYS.has(k))
  if (hasStructuredOperand) {
    const unwrapped = unwrapContainerArg(rec, WRAPPER_ARG_CONTAINERS, syntheticKeys)
    if (unwrapped !== undefined) return unwrapped
    const excluded = new Set<string>([...ROUTE_URI_TRANSPORT_KEYS, ...STRUCTURED_MCP_OPERAND_KEYS])
    return stripWithSyntheticAlternate(rec, excluded, syntheticKeys)
  }
  return stripWithSyntheticAlternate(rec, ROUTE_URI_TRANSPORT_KEYS, syntheticKeys)
}

const collectNestedRecordsBounded = (
  value: unknown,
  out: Readonly<Record<string, unknown>>[],
  depth: number,
): void => {
  if (depth <= 0) return
  if (Array.isArray(value)) {
    for (const item of value) collectNestedRecordsBounded(item, out, depth - 1)
    return
  }
  const rec = asPlainRecord(value)
  if (rec === undefined) return
  out.push(rec)
  for (const child of Object.values(rec)) {
    if (typeof child === "object" && child !== null) {
      collectNestedRecordsBounded(child, out, depth - 1)
    }
  }
}

const collectRouteEvidenceRecords = (
  inputRec: Readonly<Record<string, unknown>> | undefined,
  metaRec: Readonly<Record<string, unknown>> | undefined,
  content: unknown,
): readonly Readonly<Record<string, unknown>>[] => {
  const out: Readonly<Record<string, unknown>>[] = []
  const nestedMcpTool = asPlainRecord(inputRec?.["mcpTool"])
  if (nestedMcpTool !== undefined) collectNestedRecordsBounded(nestedMcpTool, out, 3)
  if (metaRec !== undefined) {
    for (const val of Object.values(metaRec)) collectNestedRecordsBounded(val, out, 3)
  }
  if (Array.isArray(content)) {
    for (const item of content) collectNestedRecordsBounded(item, out, 3)
  }
  return out
}

const reconcileRouteUris = (...evidences: readonly RouteUriEvidence[]): RouteUriEvidence => {
  const validUris = new Set<string>()
  for (const ev of evidences) {
    if (ev.kind === "invalid") return ev
    if (ev.kind === "valid") validUris.add(ev.uri)
  }
  if (validUris.size > 1) return { kind: "invalid", reason: "conflicting-route-uris" }
  if (validUris.size === 1) {
    const [uri] = validUris
    if (uri !== undefined) return { kind: "valid", uri }
  }
  return { kind: "absent" }
}

export interface BridgeCallToolHint {
  readonly toolName?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly conflicted?: boolean
}

export interface ClassifyBridgeCallInput {
  readonly runtime: ProviderRuntime
  readonly sessionKeys: readonly (string | undefined)[]
  readonly call: ForeignToolCall
  readonly metaToolName?: string
  readonly toolHint?: BridgeCallToolHint
  readonly metaMcpServer?: string
  readonly metaMcpTool?: string
  readonly hostMcpState?: HostMcpServersRead
  readonly hostMcpServers?: readonly string[]
  readonly trustLowConfidenceSources?: boolean
  readonly allowPreviouslyAdvertisedTool?: {
    readonly bridge: SessionMcpBridge
    readonly server: string
    readonly tool: string
  }
  readonly isPreviouslyExecutedTool?: (bridge: SessionMcpBridge, tool: string) => boolean
}

export type BridgeCallClassification =
  | { readonly kind: "not-bridge" }
  | {
      readonly kind: "fail-closed"
      readonly reason: string
      readonly targetsBridgeServer: boolean
      readonly forceAsk: boolean
    }
  | {
      readonly kind: "parked-bridge-tool"
      readonly bridge: SessionMcpBridge
      readonly server: string
      readonly rawServer?: string
      readonly tool: string
      readonly source: McpCallEvidenceSource
    }
  | {
      readonly kind: "bridge-list-tools"
      readonly bridge: SessionMcpBridge
      readonly server: string
      readonly rawServer?: string
      readonly tool: string
      readonly source: McpCallEvidenceSource
    }
  | {
      readonly kind: "direct-wake-subagent"
      readonly bridge: SessionMcpBridge
      readonly server: string
      readonly rawServer?: string
      readonly tool: string
      readonly source: McpCallEvidenceSource
    }

const collectPartialStructuredOperands = (
  input: ClassifyBridgeCallInput,
  metaRec: Readonly<Record<string, unknown>> | undefined,
): {
  readonly conflict: boolean
  readonly servers: readonly string[]
  readonly tools: readonly string[]
} => {
  const spellings = input.runtime.options.profile.dialect.permissionSpellings
  const serverKeys = spellings?.mcpServer ?? STANDARD_MCP_SERVER_KEYS
  const toolKeys = spellings?.mcpTool ?? STANDARD_MCP_TOOL_KEYS
  const servers = new Set<string>()
  const tools = new Set<string>()
  const nestedMeta: Readonly<Record<string, unknown>>[] = []
  if (metaRec !== undefined) {
    for (const val of Object.values(metaRec)) {
      const rec = asPlainRecord(val)
      if (rec !== undefined) nestedMeta.push(rec)
    }
  }
  const sources: readonly (Readonly<Record<string, unknown>> | undefined)[] = [
    asInputRecord(input.call.rawInput),
    ...nestedMeta,
  ]
  for (const source of sources) {
    if (source === undefined) continue
    const parsed = parseStructuredMcpOperands(source, serverKeys, toolKeys)
    if (parsed.kind === "conflict") return { conflict: true, servers: [], tools: [] }
    if (parsed.kind === "found") {
      servers.add(parsed.server)
      tools.add(parsed.tool)
    } else if (parsed.kind === "partial") {
      if (parsed.server !== undefined) servers.add(parsed.server)
      if (parsed.tool !== undefined) tools.add(parsed.tool)
    }
  }
  return { conflict: false, servers: [...servers], tools: [...tools] }
}

const resolveBridgeEvidence = (input: ClassifyBridgeCallInput): {
  readonly evidence: McpCallEvidence
  readonly hintConflicted: boolean
  readonly targetsBridgeOnConflict: boolean
} => {
  const dialect = input.runtime.options.profile.dialect
  const directName = cleanToken(input.call.name)
  const metaToolName = cleanToken(input.metaToolName)
  const hintToolName = input.toolHint?.conflicted === true ? undefined : cleanToken(input.toolHint?.toolName)
  const inputRec = asInputRecord(input.call.rawInput)
  const metaRec = asPlainRecord(input.call._meta)
  const routeRecords = collectRouteEvidenceRecords(inputRec, metaRec, input.call.content)
  const totalRouteUri: RouteUriEvidence = parseMcpRouteUriEvidence(
    inputRec,
    metaRec,
    ...routeRecords,
  )

  const dialectEvidence: McpCallEvidence = dialect.extractMcpCall(input.call)
  const metaNameEvidence: McpCallEvidence =
    metaToolName !== undefined && metaToolName !== directName
      ? dialect.extractMcpCall({ name: metaToolName })
      : { kind: "none" }
  const hintNameEvidence: McpCallEvidence =
    hintToolName !== undefined && hintToolName !== directName
      ? dialect.extractMcpCall({ name: hintToolName })
      : { kind: "none" }

  const metaServer = cleanToken(input.metaMcpServer)
  const metaTool = cleanToken(input.metaMcpTool)
  const rawHintServer = input.toolHint?.conflicted === true ? undefined : cleanToken(input.toolHint?.mcpServer)
  const hintTool = input.toolHint?.conflicted === true ? undefined : cleanToken(input.toolHint?.mcpTool)

  const dialectServer =
    dialectEvidence.kind === "tool-call" || dialectEvidence.kind === "list-tools"
      ? dialectEvidence.server
      : undefined
  const dialectRawServer =
    dialectEvidence.kind === "tool-call" || dialectEvidence.kind === "list-tools"
      ? dialectEvidence.rawServer
      : undefined

  if (input.toolHint?.conflicted === true) {
    const targetsBridge =
      dialectEvidence.kind === "conflict" ||
      (dialectServer !== undefined && isOpencodeBridgeServerName(dialectServer)) ||
      (metaServer !== undefined && isOpencodeBridgeServerName(metaServer))
    return {
      evidence: { kind: "conflict", reason: "conflicted-tool-hint" },
      hintConflicted: true,
      targetsBridgeOnConflict: targetsBridge,
    }
  }
  if (dialectEvidence.kind === "conflict") {
    return { evidence: dialectEvidence, hintConflicted: false, targetsBridgeOnConflict: true }
  }
  if (metaNameEvidence.kind === "conflict" || hintNameEvidence.kind === "conflict") {
    return {
      evidence: { kind: "conflict", reason: "conflicting-meta-or-hint-name" },
      hintConflicted: false,
      targetsBridgeOnConflict: true,
    }
  }

  const normalizeExtraServer = (candidate: string | undefined): string | undefined => {
    if (candidate === undefined) return undefined
    if (dialectServer !== undefined && dialectRawServer !== undefined && candidate === dialectRawServer) {
      return dialectServer
    }
    return candidate
  }
  const hintServer = normalizeExtraServer(rawHintServer)
  const normalizedMetaServer = normalizeExtraServer(metaServer)

  const hasExternalMcpSource =
    metaNameEvidence.kind === "tool-call" ||
    metaNameEvidence.kind === "list-tools" ||
    hintNameEvidence.kind === "tool-call" ||
    hintNameEvidence.kind === "list-tools" ||
    hintServer !== undefined ||
    hintTool !== undefined ||
    normalizedMetaServer !== undefined ||
    metaTool !== undefined

  // STD-01: never reconstruct bridge identity from generic rawInput/content fields
  // when the dialect itself returned `{ kind: "none" }` and no external hint/meta MCP source exists.
  if (dialectEvidence.kind === "none" && !hasExternalMcpSource) {
    return { evidence: { kind: "none" }, hintConflicted: false, targetsBridgeOnConflict: false }
  }

  const nameIsNativeRole = (name: string | undefined): boolean =>
    name !== undefined &&
    ((dialect.toolRole?.(name) ?? standardDialect.toolRole?.(name)) !== undefined)

  const servers = new Set<string>()
  const tools = new Set<string>()
  const addEvidenceServerTool = (ev: McpCallEvidence): void => {
    if (ev.kind === "tool-call" || ev.kind === "list-tools") {
      servers.add(ev.server)
      tools.add(ev.tool)
    }
  }
  addEvidenceServerTool(dialectEvidence)
  addEvidenceServerTool(metaNameEvidence)
  addEvidenceServerTool(hintNameEvidence)
  for (const s of [hintServer, normalizedMetaServer]) {
    if (s !== undefined) servers.add(s)
  }
  for (const t of [hintTool, metaTool]) {
    if (t !== undefined) tools.add(t)
  }

  // STD-01: when an external hint/meta MCP source supplies identity while the dialect
  // returned `none`, check rawInput + nested _meta partial operands strictly for conflict detection
  // (never allowing partial operands alone to manufacture missing server/tool identity).
  if (dialectEvidence.kind === "none" && hasExternalMcpSource) {
    const partialStructured = collectPartialStructuredOperands(input, metaRec)
    if (partialStructured.conflict) {
      return {
        evidence: { kind: "conflict", reason: "conflicting-structured-mcp-operands" },
        hintConflicted: false,
        targetsBridgeOnConflict: true,
      }
    }
    for (const s of partialStructured.servers) {
      const norm = normalizeExtraServer(s)
      if (norm !== undefined && servers.size > 0 && !servers.has(norm)) {
        const targetsBridge = [...servers, norm].some((srv) => isOpencodeBridgeServerName(srv))
        return {
          evidence: { kind: "conflict", reason: "conflicting-partial-mcp-server" },
          hintConflicted: false,
          targetsBridgeOnConflict: targetsBridge,
        }
      }
    }
    for (const t of partialStructured.tools) {
      if (tools.size > 0 && !tools.has(t)) {
        const targetsBridge = [...servers].some((srv) => isOpencodeBridgeServerName(srv))
        return {
          evidence: { kind: "conflict", reason: "conflicting-partial-mcp-tool" },
          hintConflicted: false,
          targetsBridgeOnConflict: targetsBridge,
        }
      }
    }
  }

  const anyNativeRole =
    nameIsNativeRole(directName) || nameIsNativeRole(metaToolName) || nameIsNativeRole(hintToolName)
  if (anyNativeRole && (servers.size > 0 || tools.size > 0)) {
    const targetsBridge = [...servers].some((s) => isOpencodeBridgeServerName(s))
    return {
      evidence: { kind: "conflict", reason: "native-role-shadowing" },
      hintConflicted: false,
      targetsBridgeOnConflict: targetsBridge,
    }
  }

  if (
    directName !== undefined &&
    metaToolName !== undefined &&
    directName !== metaToolName &&
    (servers.size > 0 || tools.size > 0)
  ) {
    const targetsBridge = [...servers].some((s) => isOpencodeBridgeServerName(s))
    return {
      evidence: { kind: "conflict", reason: "conflicting-direct-and-meta-name" },
      hintConflicted: false,
      targetsBridgeOnConflict: targetsBridge,
    }
  }

  if (servers.size > 1 || tools.size > 1) {
    const targetsBridge = [...servers].some((s) => isOpencodeBridgeServerName(s))
    return {
      evidence: { kind: "conflict", reason: "conflicting-hint-or-meta-mcp" },
      hintConflicted: false,
      targetsBridgeOnConflict: targetsBridge,
    }
  }

  if (dialectEvidence.kind === "tool-call" || dialectEvidence.kind === "list-tools") {
    const mergedRouteUri = reconcileRouteUris(dialectEvidence.routeUri, totalRouteUri)
    return {
      evidence: { ...dialectEvidence, routeUri: mergedRouteUri },
      hintConflicted: false,
      targetsBridgeOnConflict: false,
    }
  }
  if (metaNameEvidence.kind === "tool-call" || metaNameEvidence.kind === "list-tools") {
    const mergedRouteUri = reconcileRouteUris(metaNameEvidence.routeUri, totalRouteUri)
    return {
      evidence: { ...metaNameEvidence, routeUri: mergedRouteUri, source: "meta" },
      hintConflicted: false,
      targetsBridgeOnConflict: false,
    }
  }
  if (hintNameEvidence.kind === "tool-call" || hintNameEvidence.kind === "list-tools") {
    const mergedRouteUri = reconcileRouteUris(hintNameEvidence.routeUri, totalRouteUri)
    return {
      evidence: { ...hintNameEvidence, routeUri: mergedRouteUri, source: "hint" },
      hintConflicted: false,
      targetsBridgeOnConflict: false,
    }
  }
  if (servers.size === 1 && tools.size === 1) {
    const [server] = servers
    const [tool] = tools
    if (server !== undefined && tool !== undefined) {
      const source: McpCallEvidenceSource = hintServer !== undefined || hintTool !== undefined ? "hint" : "meta"
      return {
        evidence: { kind: "tool-call", server, tool, routeUri: totalRouteUri, source },
        hintConflicted: false,
        targetsBridgeOnConflict: false,
      }
    }
  }
  if (servers.size === 1) {
    const [server] = servers
    if (server !== undefined && isOpencodeBridgeServerName(server)) {
      return {
        evidence: { kind: "conflict", reason: "partial-bridge-mcp" },
        hintConflicted: false,
        targetsBridgeOnConflict: true,
      }
    }
  }
  return { evidence: { kind: "none" }, hintConflicted: false, targetsBridgeOnConflict: false }
}

export const classifyBridgeCall = (input: ClassifyBridgeCallInput): BridgeCallClassification => {
  const { evidence, hintConflicted, targetsBridgeOnConflict } = resolveBridgeEvidence(input)
  if (evidence.kind === "conflict") {
    return {
      kind: "fail-closed",
      reason: evidence.reason ?? (hintConflicted ? "conflicted-tool-hint" : "conflicted-mcp-call"),
      targetsBridgeServer: targetsBridgeOnConflict,
      forceAsk: true,
    }
  }
  if (evidence.kind === "none") return { kind: "not-bridge" }

  const activeBridges = findActiveSessionBridges(input.runtime, input.sessionKeys)
  const matchingBridges = activeBridges.filter((bridge) =>
    matchesActiveBridgeServer(evidence.server, bridge.mcpServerEntry.name),
  )
  const targetsBridgeServer = isOpencodeBridgeServerName(evidence.server) || matchingBridges.length > 0
  if (!targetsBridgeServer) return { kind: "not-bridge" }

  if (!isBridgeEnabled(input.runtime.options.bridge) || input.runtime.options.isEnabled?.() === false) {
    return { kind: "fail-closed", reason: "bridge-disabled", targetsBridgeServer: true, forceAsk: false }
  }
  if (
    input.trustLowConfidenceSources !== true &&
    (evidence.source === "title" || evidence.source === "content")
  ) {
    return { kind: "fail-closed", reason: "untrusted-source", targetsBridgeServer: true, forceAsk: true }
  }
  if (evidence.routeUri.kind === "invalid") {
    return { kind: "fail-closed", reason: evidence.routeUri.reason, targetsBridgeServer: true, forceAsk: true }
  }
  const effectiveState: HostMcpServersRead | undefined =
    input.hostMcpState !== undefined
      ? input.hostMcpState
      : input.hostMcpServers !== undefined
        ? { kind: "known", servers: input.hostMcpServers }
        : input.runtime.cachedHostMcpState
  if (isHostMcpStateFailClosed(input.runtime, effectiveState, evidence.rawServer)) {
    return {
      kind: "fail-closed",
      reason: effectiveState?.kind === "unreadable" ? "host-mcp-unreadable" : "ambient-bridge-collision",
      targetsBridgeServer: true,
      forceAsk: true,
    }
  }
  const validRouteUri = evidence.routeUri.kind === "valid" ? evidence.routeUri.uri : undefined
  const routeMatchedBridges =
    validRouteUri !== undefined
      ? matchingBridges.filter((bridge) => bridge.url === validRouteUri)
      : matchingBridges
  if (routeMatchedBridges.length === 0) {
    if (validRouteUri !== undefined) {
      return { kind: "fail-closed", reason: "route-uri-mismatch", targetsBridgeServer: true, forceAsk: true }
    }
    return { kind: "fail-closed", reason: "no-active-bridge", targetsBridgeServer: true, forceAsk: false }
  }
  for (const bridge of routeMatchedBridges) {
    if (evidence.kind === "list-tools") {
      return {
        kind: "bridge-list-tools",
        bridge,
        server: evidence.server,
        ...(evidence.rawServer === undefined ? {} : { rawServer: evidence.rawServer }),
        tool: evidence.tool,
        source: evidence.source,
      }
    }
    if (
      evidence.tool === OPENCODE_SUBAGENT_TOOL_NAME ||
      evidence.tool === OPENCODE_SUBAGENT_CANCEL_TOOL_NAME
    ) {
      if (isToolAdvertisedOnBridge(input.runtime, bridge, evidence.tool)) {
        return {
          kind: "direct-wake-subagent",
          bridge,
          server: evidence.server,
          ...(evidence.rawServer === undefined ? {} : { rawServer: evidence.rawServer }),
          tool: evidence.tool,
          source: evidence.source,
        }
      }
      continue
    }
    if (
      bridge.listParkedToolNames?.().includes(evidence.tool) === true ||
      (input.allowPreviouslyAdvertisedTool !== undefined &&
        input.allowPreviouslyAdvertisedTool.bridge === bridge &&
        input.allowPreviouslyAdvertisedTool.server === evidence.server &&
        input.allowPreviouslyAdvertisedTool.tool === evidence.tool) ||
      input.isPreviouslyExecutedTool?.(bridge, evidence.tool) === true
    ) {
      return {
        kind: "parked-bridge-tool",
        bridge,
        server: evidence.server,
        ...(evidence.rawServer === undefined ? {} : { rawServer: evidence.rawServer }),
        tool: evidence.tool,
        source: evidence.source,
      }
    }
  }
  return {
    kind: "fail-closed",
    reason: "tool-not-advertised",
    targetsBridgeServer: true,
    forceAsk: validRouteUri !== undefined,
  }
}
