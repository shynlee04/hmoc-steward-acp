import {
  asNumber,
  asString,
  decodeModelContextLimits,
  decodeTokenUsage,
  parseToolCallFor,
  permissionSpellingsOf,
  STANDARD_SPELLINGS,
  toolFactsFor,
  type ErrorRefinement,
  type FactSpellings,
  type ForeignToolCall,
  type ForeignToolFacts,
  type ForeignToolLine,
  type ForeignToolRole,
  type WireDialect,
} from "../../wire-dialect-core"
import {
  buildMcpCallEvidence,
  parseDoubleUnderscoreMcpName,
  parseMcpRouteUriEvidence,
  parseServerToolDoubleUnderscore,
  parseStructuredMcpOperands,
  type McpCallEvidence,
  type McpCallEvidenceSource,
  type RouteUriEvidence,
} from "../../wire-dialect-mcp"
import {
  asInputRecord,
  asJsonArray,
  asPlainRecord,
  buildSubagentStartedMeta,
  collectDialectErrorText,
  decodeChecklistItems,
  decodeQuestionsTarget,
  firstNonBlank,
  nonBlankString,
  opt,
} from "../../wire-dialect-output"

const parseCursorTitleMcp = (title: string): { readonly server: string; readonly tool: string } | undefined => {
  const trimmed = title.trim()
  const colonIdx = trimmed.lastIndexOf(":")
  if (colonIdx <= 0) return undefined
  const tool = trimmed.slice(colonIdx + 1).trim()
  const prefix = trimmed.slice(0, colonIdx).trim()
  if (tool === "" || !/^[A-Za-z0-9._-]+$/.test(tool)) return undefined
  const suffix = `-${tool}`
  if (!prefix.endsWith(suffix) || prefix.length <= suffix.length) return undefined
  const server = prefix.slice(0, -suffix.length).trim()
  if (server === "" || !/^[A-Za-z0-9._-]+$/.test(server)) return undefined
  return { server, tool }
}

const CURSOR_CONTENT_SERVER_KEYS = ["mcpServer", "mcp_server", "serverName", "server_name", "providerIdentifier", "server"] as const
const CURSOR_CONTENT_TOOL_KEYS = ["mcpTool", "mcp_tool", "toolName", "tool_name", "tool"] as const

const parseCursorContentMcp = (
  content: unknown,
):
  | { readonly kind: "none"; readonly records: readonly Readonly<Record<string, unknown>>[] }
  | { readonly kind: "conflict" }
  | {
      readonly kind: "partial"
      readonly server?: string
      readonly tool?: string
      readonly records: readonly Readonly<Record<string, unknown>>[]
    }
  | {
      readonly kind: "found"
      readonly server: string
      readonly tool: string
      readonly records: readonly Readonly<Record<string, unknown>>[]
    } => {
  if (!Array.isArray(content)) return { kind: "none", records: [] }
  const records: Readonly<Record<string, unknown>>[] = []
  const servers = new Set<string>()
  const tools = new Set<string>()
  for (const item of content) {
    const rec = asPlainRecord(item)
    if (rec === undefined) continue
    records.push(rec)
    const parsed = parseStructuredMcpOperands(rec, CURSOR_CONTENT_SERVER_KEYS, CURSOR_CONTENT_TOOL_KEYS)
    if (parsed.kind === "conflict") return { kind: "conflict" }
    if (parsed.kind === "found") {
      servers.add(parsed.server)
      tools.add(parsed.tool)
    } else if (parsed.kind === "partial") {
      if (parsed.server !== undefined) servers.add(parsed.server)
      if (parsed.tool !== undefined) tools.add(parsed.tool)
    }
  }
  if (servers.size > 1 || tools.size > 1) return { kind: "conflict" }
  if (servers.size === 1 && tools.size === 1) {
    const [server] = servers
    const [tool] = tools
    if (server !== undefined && tool !== undefined) return { kind: "found", server, tool, records }
  }
  if (servers.size === 1 || tools.size === 1) {
    const [server] = servers
    const [tool] = tools
    return {
      kind: "partial",
      ...(server === undefined ? {} : { server }),
      ...(tool === undefined ? {} : { tool }),
      records,
    }
  }
  return { kind: "none", records }
}

type CursorUseToolMcp =
  | { readonly kind: "none"; readonly routeUri: RouteUriEvidence }
  | { readonly kind: "conflict"; readonly reason?: string }
  | {
      readonly kind: "found"
      readonly server: string
      readonly tool: string
      readonly routeUri: RouteUriEvidence
      readonly source: McpCallEvidenceSource
    }

const CURSOR_MCP_SERVER_KEYS = ["server", "serverName", "server_name", "providerIdentifier", "mcpServer", "mcp_server"] as const
const CURSOR_MCP_TOOL_KEYS = ["toolName", "tool_name", "mcpTool", "mcp_tool"] as const
const CURSOR_WRAPPER_MCP_TOOL_KEYS = ["tool", ...CURSOR_MCP_TOOL_KEYS] as const
const CURSOR_NESTED_MCP_TOOL_KEYS = [...CURSOR_WRAPPER_MCP_TOOL_KEYS, "name"] as const

const cursorEffectiveToolName = (call: ForeignToolCall, record: Readonly<Record<string, unknown>>): string | undefined => {
  const xaiTool = asPlainRecord(asPlainRecord(call._meta)?.["x.ai/tool"])
  return nonBlankString(call.name) ?? nonBlankString(xaiTool?.name) ?? nonBlankString(record._toolName)
}

const collectNonBlankKeys = (
  record: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): string[] => {
  if (record === undefined) return []
  const values: string[] = []
  for (const key of keys) {
    const val = nonBlankString(record[key])
    if (val !== undefined) values.push(val)
  }
  return values
}

const parseCursorUseToolMcp = (
  call: ForeignToolCall,
  record: Readonly<Record<string, unknown>>,
): CursorUseToolMcp => {
  const metaRec = asPlainRecord(call._meta)
  const xaiTool = asPlainRecord(metaRec?.["x.ai/tool"])
  const effectiveName = cursorEffectiveToolName(call, record)
  const nestedRecord = asPlainRecord(record.mcpTool)
  const routeUri = parseMcpRouteUriEvidence(record, metaRec, nestedRecord, xaiTool)
  if (effectiveName === "search_tool" || record._toolName === "search_tool") return { kind: "none", routeUri }
  const explicitServerValues = [
    ...collectNonBlankKeys(record, CURSOR_MCP_SERVER_KEYS),
    ...collectNonBlankKeys(nestedRecord, CURSOR_MCP_SERVER_KEYS),
  ]
  if (new Set(explicitServerValues).size > 1) return { kind: "conflict", reason: "conflicting-cursor-mcp-servers" }
  const isUseTool = effectiveName === "use_tool" || record._toolName === "use_tool"
  if (!isUseTool) {
    const prefixed = parseDoubleUnderscoreMcpName(effectiveName)
    if (prefixed === undefined) return { kind: "none", routeUri }
    if (explicitServerValues.some((srv) => srv !== prefixed.server)) return { kind: "conflict", reason: "conflicting-prefixed-cursor-server" }
    const checkStructuredAgainstPrefixed = (
      structured: ReturnType<typeof parseStructuredMcpOperands>,
    ): boolean => {
      if (structured.kind === "conflict") return false
      if (structured.kind === "found") {
        return structured.server === prefixed.server && structured.tool === prefixed.tool
      }
      if (structured.kind === "partial") {
        if (structured.server !== undefined && structured.server !== prefixed.server) return false
        if (structured.tool !== undefined && structured.tool !== prefixed.tool) {
          const parsedTool = structured.tool.includes("__") ? parseServerToolDoubleUnderscore(structured.tool) : undefined
          if (parsedTool === undefined || parsedTool.server !== prefixed.server || parsedTool.tool !== prefixed.tool) {
            return false
          }
        }
      }
      return true
    }
    const flatStructured = parseStructuredMcpOperands(record, CURSOR_MCP_SERVER_KEYS, CURSOR_MCP_TOOL_KEYS)
    const nestedStructured = parseStructuredMcpOperands(nestedRecord, CURSOR_MCP_SERVER_KEYS, CURSOR_NESTED_MCP_TOOL_KEYS)
    if (!checkStructuredAgainstPrefixed(flatStructured) || !checkStructuredAgainstPrefixed(nestedStructured)) {
      return { kind: "conflict", reason: "conflicting-prefixed-cursor-operands" }
    }
    return { kind: "found", server: prefixed.server, tool: prefixed.tool, routeUri, source: "name" }
  }

  let found: { readonly server: string; readonly tool: string } | undefined
  const plainToolAliases: string[] = []
  for (const key of ["tool", "toolName", "tool_name", "name"] as const) {
    const val = record[key]
    if (typeof val !== "string") continue
    const trimmed = val.trim()
    if (trimmed === "") continue
    if (trimmed.includes("__")) {
      const candidate = parseServerToolDoubleUnderscore(trimmed)
      if (candidate === undefined) return { kind: "conflict", reason: "malformed-use-tool-mcp-name" }
      if (found !== undefined && (found.server !== candidate.server || found.tool !== candidate.tool)) {
        return { kind: "conflict", reason: "conflicting-use-tool-mcp-names" }
      }
      found = candidate
    } else if (key !== "name") {
      plainToolAliases.push(trimmed)
    }
  }
  if (record.variant === "MCPTool") {
    const flatStructured = parseStructuredMcpOperands(record, CURSOR_MCP_SERVER_KEYS, CURSOR_WRAPPER_MCP_TOOL_KEYS)
    if (flatStructured.kind === "conflict") return { kind: "conflict", reason: "conflicting-flat-mcp-operands" }
    const nestedStructured = parseStructuredMcpOperands(nestedRecord, CURSOR_MCP_SERVER_KEYS, CURSOR_NESTED_MCP_TOOL_KEYS)
    if (nestedStructured.kind === "conflict") return { kind: "conflict", reason: "conflicting-nested-mcp-operands" }
    const candidates: Array<{ readonly server: string; readonly tool: string }> = []
    if (found !== undefined) candidates.push(found)
    if (flatStructured.kind === "found" && !flatStructured.tool.includes("__")) candidates.push(flatStructured)
    if (nestedStructured.kind === "found") candidates.push(nestedStructured)
    if (candidates.length === 0) return { kind: "none", routeUri }
    const first = candidates[0]!
    if (candidates.some((c) => c.server !== first.server || c.tool !== first.tool)) {
      return { kind: "conflict", reason: "conflicting-use-tool-candidates" }
    }
    if (explicitServerValues.some((srv) => srv !== first.server)) return { kind: "conflict", reason: "conflicting-use-tool-server" }
    if (plainToolAliases.some((alias) => alias !== first.tool)) return { kind: "conflict", reason: "conflicting-use-tool-alias" }
    if (flatStructured.kind === "partial" && flatStructured.tool !== undefined && !flatStructured.tool.includes("__") && flatStructured.tool !== first.tool) {
      return { kind: "conflict", reason: "conflicting-flat-partial-tool" }
    }
    if (nestedStructured.kind === "partial" && nestedStructured.tool !== undefined && nestedStructured.tool !== first.tool) {
      return { kind: "conflict", reason: "conflicting-nested-partial-tool" }
    }
    return { kind: "found", server: first.server, tool: first.tool, routeUri, source: "wrapper" }
  }
  if (found === undefined) return { kind: "none", routeUri }
  if (explicitServerValues.some((srv) => srv !== found.server)) return { kind: "conflict", reason: "conflicting-use-tool-server" }
  if (plainToolAliases.some((alias) => alias !== found.tool)) return { kind: "conflict", reason: "conflicting-use-tool-alias" }
  return { kind: "found", server: found.server, tool: found.tool, routeUri, source: "wrapper" }
}

const extractCursorMcpCall = (call: ForeignToolCall): McpCallEvidence => {
  const input = asInputRecord(call.rawInput) ?? {}
  const effectiveName = cursorEffectiveToolName(call, input)
  if (effectiveName === "search_tool" || input._toolName === "search_tool") return { kind: "none" }
  const roleName = call.name ?? asString(input._toolName) ?? effectiveName
  const nativeRole = roleName === undefined ? undefined : cursorToolRoleOf(roleName)
  if (nativeRole !== undefined) {
    const structured = parseStructuredMcpOperands(input, CURSOR_MCP_SERVER_KEYS, CURSOR_MCP_TOOL_KEYS)
    return structured.kind === "none"
      ? { kind: "none" }
      : { kind: "conflict", reason: "native-role-shadowing" }
  }
  const useToolParsed = parseCursorUseToolMcp(call, input)
  if (useToolParsed.kind === "conflict") {
    return { kind: "conflict", ...(useToolParsed.reason === undefined ? {} : { reason: useToolParsed.reason }) }
  }
  const title = asString(call.title) ?? ""
  const titleMcp = call.kind === undefined || call.kind === "other" ? parseCursorTitleMcp(title) : undefined
  const contentMcp = parseCursorContentMcp(call.content)
  if (contentMcp.kind === "conflict") return { kind: "conflict", reason: "conflicting-cursor-content-mcp" }
  const metaRec = asPlainRecord(call._meta)
  const xaiTool = asPlainRecord(metaRec?.["x.ai/tool"])
  const nestedRecord = asPlainRecord(input.mcpTool)
  const routeUri = parseMcpRouteUriEvidence(input, metaRec, nestedRecord, xaiTool, ...contentMcp.records)

  const candidates: Array<{
    readonly server: string
    readonly tool: string
    readonly source: McpCallEvidenceSource
  }> = []
  if (useToolParsed.kind === "found") {
    candidates.push({ server: useToolParsed.server, tool: useToolParsed.tool, source: useToolParsed.source })
  }
  if (titleMcp !== undefined) {
    candidates.push({ server: titleMcp.server, tool: titleMcp.tool, source: "title" })
  }
  if (contentMcp.kind === "found") {
    candidates.push({ server: contentMcp.server, tool: contentMcp.tool, source: "content" })
  }
  if (candidates.length === 0) return { kind: "none" }
  const first = candidates[0]!
  if (candidates.some((c) => c.server !== first.server || c.tool !== first.tool)) {
    return { kind: "conflict", reason: "conflicting-cursor-mcp-sources" }
  }
  if (
    contentMcp.kind === "partial" &&
    ((contentMcp.server !== undefined && contentMcp.server !== first.server) ||
      (contentMcp.tool !== undefined && contentMcp.tool !== first.tool))
  ) {
    return { kind: "conflict", reason: "conflicting-cursor-content-mcp" }
  }
  return buildMcpCallEvidence({
    server: first.server,
    tool: first.tool,
    routeUri,
    source: first.source,
  })
}

const CURSOR_TOOL_ROLES: Readonly<Record<string, ForeignToolRole>> = {
  task: "subagent",
  subagent: "subagent",
  shell: "shell",
  read: "read",
  edit: "edit",
  write: "write",
  grep: "grep",
  glob: "glob",
  ls: "list",
  webSearch: "websearch",
  webFetch: "webfetch",
  skill: "skill",
  read_file: "read",
  search_replace: "edit",
  hashline_edit: "edit",
  run_terminal_cmd: "shell",
  run_terminal_command: "shell",
  list_dir: "list",
  web_search: "websearch",
  web_fetch: "webfetch",
  Task: "subagent",
}

const CURSOR_TOOL_ROLES_LOWER: ReadonlyMap<string, ForeignToolRole> = new Map(
  Object.entries(CURSOR_TOOL_ROLES).map(([name, role]) => [name.toLowerCase(), role]),
)

const cursorToolRoleOf = (name: string): ForeignToolRole | undefined =>
  Object.hasOwn(CURSOR_TOOL_ROLES, name) ? CURSOR_TOOL_ROLES[name] : CURSOR_TOOL_ROLES_LOWER.get(name.toLowerCase())

const CURSOR_TOOL_ROLES_CASE_SAFE: Readonly<Record<string, ForeignToolRole>> = Object.freeze(
  Object.fromEntries(
    Object.entries(CURSOR_TOOL_ROLES).flatMap(([name, role]) => [[name, role], [name.toLowerCase(), role]]),
  ),
)

const CURSOR_SPELLINGS: FactSpellings = {
  ...STANDARD_SPELLINGS,
  path: [...STANDARD_SPELLINGS.path, "targetDirectory", "target_directory"],
  pattern: ["pattern", "globPattern"],
  include: ["include", "glob"],
  caseInsensitive: ["-i"],
  limit: ["limit", "headLimit", "head_limit"],
  paths: ["paths"],
  output: ["output", "text", "content"],
  mcpServer: ["providerIdentifier", ...STANDARD_SPELLINGS.mcpServer],
  subagentType: ["subagentType", "subagent_type", ...STANDARD_SPELLINGS.subagentType],
  background: ["isBackground", "background"],
  toolRoles: CURSOR_TOOL_ROLES_CASE_SAFE,
}

const cursorBaseToolFacts = toolFactsFor(CURSOR_SPELLINGS, false)
const cursorBaseParseToolCall = parseToolCallFor(CURSOR_SPELLINGS, false)
const CURSOR_PERMISSION_SPELLINGS = permissionSpellingsOf(CURSOR_SPELLINGS, {
  path: [...CURSOR_SPELLINGS.path, "target_file", "targetFile"],
  pattern: ["pattern", "globPattern", "glob_pattern", "regex"],
  query: ["query", "searchTerm", "search_term", "search_query", "searchQuery"],
})

const firstLocationLine = (locations: unknown): number | undefined => {
  if (!Array.isArray(locations) || locations.length !== 1) return undefined
  const line = asNumber(asPlainRecord(locations[0])?.line)
  return line !== undefined && Number.isSafeInteger(line) && line >= 1 ? line : undefined
}

const enrichCursorFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const input = asInputRecord(call.rawInput) ?? {}
  const title = asString(call.title) ?? ""
  const effectiveName = cursorEffectiveToolName(call, input)
  const toolNameTag = asString(input._toolName) ?? effectiveName
  const roleName = call.name ?? toolNameTag
  const isSearchTool = effectiveName === "search_tool" || input._toolName === "search_tool"
  let toolRole = base.toolRole ?? (roleName === undefined ? undefined : cursorToolRoleOf(roleName))
  let query = base.query
  let pattern = base.pattern
  let mcpServer = isSearchTool ? undefined : base.mcpServer
  let mcpTool = isSearchTool ? undefined : base.mcpTool
  let line: ForeignToolLine | undefined = base.line
  let options = base.options
  let observationTarget = base.observationTarget
  let planText = base.planText
  const output = base.output

  if (!isSearchTool) {
    const parsedMcp = extractCursorMcpCall(call)
    if (parsedMcp.kind === "conflict") {
      mcpServer = undefined
      mcpTool = undefined
    } else if (parsedMcp.kind === "tool-call") {
      if (toolRole === undefined || (parsedMcp.source !== "title" && parsedMcp.source !== "content")) {
        mcpServer = parsedMcp.server
        mcpTool = parsedMcp.tool
      }
    }
  }

  if (toolNameTag === "task") {
    toolRole = "subagent"
  } else if (toolNameTag === "updateTodos" || toolNameTag === "todo_write") {
    const list = decodeChecklistItems(input.todos, "todos")
    if (list !== undefined) {
      observationTarget = list.target
      planText = list.planText
    }
  } else if (toolNameTag === "createPlan") {
    observationTarget ??= firstNonBlank(input, ["name", "title"])
    planText ??= nonBlankString(input.plan)
  } else if (toolNameTag === "askQuestion") {
    observationTarget ??= firstNonBlank(input, ["title"]) ?? decodeQuestionsTarget(input.questions)
  } else if (toolNameTag === "generateImage" || toolNameTag === "generateVideo") {
    observationTarget ??= firstNonBlank(input, ["filename", "filePath", "description", "prompt"])
  } else if (call.kind === "search" && toolRole === undefined) {
    const searchTerm = firstNonBlank(input, ["searchTerm", "search_term"])
    if (searchTerm !== undefined) {
      toolRole = "websearch"
      query = searchTerm
    } else if (pattern !== undefined) {
      const looksGlob =
        firstNonBlank(input, ["globPattern"]) !== undefined ||
        (firstNonBlank(input, ["path"]) === undefined && /^(?:find|glob|search files)\b/i.test(title))
      toolRole = looksGlob ? "glob" : "grep"
    } else if (base.path !== undefined && query === undefined) {
      toolRole = "list"
    } else if (query !== undefined) {
      observationTarget ??= query
    }
  } else if (call.kind === "fetch" && toolRole === undefined) {
    const searchTerm = firstNonBlank(input, ["searchTerm", "search_term"])
    if (base.url !== undefined) {
      toolRole = "webfetch"
    } else if (searchTerm !== undefined) {
      toolRole = "websearch"
      query = searchTerm
    }
  } else if (call.kind === "read" && toolRole === undefined) {
    if (base.path !== undefined) {
      toolRole = "read"
      if (line === undefined) {
        const locLine = firstLocationLine(call.locations)
        if (locLine !== undefined) line = { offset: locLine }
      }
    } else {
      const lintPaths = asJsonArray(input.paths)?.filter((p): p is string => typeof p === "string" && p.trim() !== "")
      if (lintPaths !== undefined && lintPaths.length > 0) {
        observationTarget ??= lintPaths.length === 1 ? lintPaths[0] : `${lintPaths[0]} (+${lintPaths.length - 1})`
      } else {
        observationTarget ??= firstNonBlank(input, ["uri", "server"])
      }
    }
  } else if (call.kind === "execute" && toolRole === undefined) {
    if (base.command !== undefined) {
      toolRole = "shell"
    } else {
      const shellId = firstNonBlank(input, ["shellId", "shell_id"])
      observationTarget ??= shellId !== undefined ? `shell ${shellId}` : firstNonBlank(input, ["action"])
    }
  } else if (call.kind === "edit" && toolRole === undefined) {
    if (options?.content !== undefined && options.oldString === undefined && options.newString === undefined) {
      toolRole = "write"
    }
  } else if (call.kind === "switch_mode") {
    observationTarget ??= firstNonBlank(input, ["targetModeId", "mode"])
  }

  const rawOutRec = asPlainRecord(call.rawOutput)
  if (toolRole === "subagent" && options?.background === undefined && typeof rawOutRec?.isBackground === "boolean") {
    options = { ...(options ?? {}), background: rawOutRec.isBackground }
  }

  const { mcpServer: _dropMcpServer, mcpTool: _dropMcpTool, ...restBase } = base
  return {
    ...restBase,
    ...opt("toolRole", toolRole),
    ...opt("query", query),
    ...opt("pattern", pattern),
    ...opt("mcpServer", mcpServer),
    ...opt("mcpTool", mcpTool),
    ...opt("line", line),
    ...opt("output", output),
    ...opt("options", options),
    ...opt("observationTarget", observationTarget),
    ...opt("planText", planText),
  }
}

const CURSOR_AUTH_RE = /(?:xai\.api_key|\b(?:cursor_login|cached_token|no auth method|not authenticated|authentication required|auth required|authRequired|unauthorized|login required)\b)/i
const CURSOR_STANDALONE_SIGNIN_RE = /^please sign in to continue[.!]?$/i

export const cursorDialect: WireDialect = {
  id: "cursor",
  displayName: "Cursor / Grok Build",
  defaultSpawnEnv: { GROK_DISABLE_AUTOUPDATER: "1" },
  clientCapabilities: () => ({ subagents: {} }),
  neverPromptedLoad32602Fallback: true,
  deferNamelessEditObservation: true,
  detectAssistantAuthFailure: ({ assistantText, stopReason, hasToolCalls, hasReasoning }) => {
    if (stopReason !== "end_turn" || hasToolCalls || hasReasoning) return undefined
    const trimmed = assistantText.trim()
    if (trimmed === "" || trimmed.includes("`") || trimmed.includes("\"") || trimmed.includes("'") || trimmed.startsWith(">")) {
      return undefined
    }
    return CURSOR_STANDALONE_SIGNIN_RE.test(trimmed)
      ? "Cursor authentication required: Please sign in to continue"
      : undefined
  },
  sessionModelContextLimits: decodeModelContextLimits,
  toolRole: cursorToolRoleOf,
  permissionSpellings: CURSOR_PERMISSION_SPELLINGS,
  extractMcpCall: extractCursorMcpCall,
  subagentCardOperands: (name) => (cursorToolRoleOf(name) === "subagent" ? "full" : undefined),
  toolFacts: (call) => enrichCursorFacts(call, cursorBaseToolFacts(call)),
  parseToolCall: (call) => {
    const res = cursorBaseParseToolCall(call)
    return res.ok ? { ...res, facts: enrichCursorFacts(call, res.facts) } : res
  },
  updateMeta: (update) => {
    const rec = asPlainRecord(update)
    if (rec === undefined) return {}
    const meta = asPlainRecord(rec._meta)
    const xaiMeta = asPlainRecord(meta?.["x.ai"])
    const cursorMeta = asPlainRecord(meta?.cursor) ?? xaiMeta
    if (rec.sessionUpdate === "subagent_spawned") {
      const subagentSessionId = nonBlankString(rec.subagentSessionId)
      const agentId = nonBlankString(cursorMeta?.agentId) ?? subagentSessionId
      const toolCallId = nonBlankString(cursorMeta?.toolCallId) ?? nonBlankString(rec.parentToolCallId)
      return {
        ...opt("subagentId", agentId),
        ...opt("subagentSessionId", subagentSessionId),
        ...opt("subagentToolCallId", toolCallId),
        ...opt("subagentStarted", buildSubagentStartedMeta(
          agentId,
          { ...rec, ...opt("model", asString(cursorMeta?.model)) },
          ["name", "title"],
          ["task", "prompt"],
          ["agentType", "subagentType", "name"],
        )),
      }
    }
    if (rec.sessionUpdate === "subagent_state_update") {
      const subagentSessionId = nonBlankString(rec.subagentSessionId)
      const agentId = nonBlankString(cursorMeta?.agentId) ?? subagentSessionId
      const toolCallId = nonBlankString(cursorMeta?.toolCallId)
      const state = asString(rec.state)?.toLowerCase()
      const terminal = state === "completed" || state === "failed" || state === "cancelled" || state === "disconnected"
      return {
        ...opt("subagentId", agentId),
        ...opt("subagentSessionId", subagentSessionId),
        ...opt("subagentToolCallId", toolCallId),
        ...(state === "cancelled" ? { canceled: true } : {}),
        ...(terminal && agentId !== undefined
          ? {
              subagentCompleted: {
                agentId,
                success: state === "completed",
                ...opt("summary", nonBlankString(rec.summary) ?? (state === "completed" ? undefined : state)),
              },
            }
          : {}),
      }
    }
    const xaiTool = asPlainRecord(meta?.["x.ai/tool"])
    const xaiUsage = asPlainRecord(meta?.["x.ai/usage"]) ?? xaiMeta
    return {
      ...opt(
        "toolName",
        nonBlankString(meta?.["x.ai/toolName"]) ??
          nonBlankString(xaiTool?.name) ??
          nonBlankString(cursorMeta?.toolName) ??
          nonBlankString(xaiMeta?.toolName) ??
          nonBlankString(meta?.toolName),
      ),
      ...opt(
        "cwd",
        nonBlankString(meta?.["x.ai/cwd"]) ??
          nonBlankString(cursorMeta?.cwd) ??
          nonBlankString(xaiMeta?.cwd) ??
          nonBlankString(meta?.cwd),
      ),
      ...decodeTokenUsage(meta),
      ...decodeTokenUsage(meta?.usage),
      ...decodeTokenUsage(cursorMeta),
      ...decodeTokenUsage(cursorMeta?.usage),
      ...decodeTokenUsage(xaiUsage),
    }
  },
  refineError: (input) => {
    const { combined, rawKind, userMessage } = collectDialectErrorText(input.message, input.data)
    const base: ErrorRefinement = { ...opt("rawKind", rawKind), ...opt("userMessage", userMessage) }
    if (/\b(?:rate limit|quota(?: exceeded)?|usage quota|usage limit|limit reached|too many requests)\b/i.test(combined)) {
      return { ...base, retryable: false, failureClass: "quota" }
    }
    if (CURSOR_AUTH_RE.test(combined)) return { ...base, retryable: false, failureClass: "auth" }
    return base
  },
}
