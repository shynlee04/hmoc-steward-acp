import { normalizedOpenCodeName } from "../../core/permission-mcp"
import { hasPatchHeaders } from "../../core/permission-patch"
import {
  asBoolean,
  asNumber,
  asString,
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
  parseStructuredMcpOperands,
  type McpCallEvidence,
} from "../../wire-dialect-mcp"
import {
  asInputRecord,
  asPlainRecord,
  buildSubagentCompletedMeta,
  buildSubagentStartedMeta,
  collectDialectErrorText,
  firstNonBlank,
  nonBlankString,
  opt,
} from "../../wire-dialect-output"

const COPILOT_TOOL_ROLES: Readonly<Record<string, ForeignToolRole>> = {
  task: "subagent",
  run_subagent: "subagent",
  subagent: "subagent",
  view: "read",
  edit: "edit",
  str_replace_editor: "edit",
  str_replace: "edit",
  insert: "edit",
  create: "write",
  bash: "shell",
  powershell: "shell",
  glob: "glob",
  grep: "grep",
  rg: "grep",
  list_dir: "list",
  web_fetch: "webfetch",
  fetch_web_page: "webfetch",
  web_search: "websearch",
  skill: "skill",
  apply_patch: "patch",
  git_apply_patch: "patch",
}

const COPILOT_SPELLINGS: FactSpellings = {
  ...STANDARD_SPELLINGS,
  toolRoles: COPILOT_TOOL_ROLES,
  content: ["content", "file_text"],
  oldString: [...STANDARD_SPELLINGS.oldString, "old_str"],
  newString: [...STANDARD_SPELLINGS.newString, "new_str"],
  output: ["output", "text", "content"],
  include: ["include", "glob"],
  caseInsensitive: ["-i"],
  limit: ["limit", "head_limit"],
  patchText: ["patchText", "patch_text", "PatchText", "patch", "input"],
  paths: ["paths"],
  subagentType: ["agent_type", ...STANDARD_SPELLINGS.subagentType],
  subagentChildId: ["agentId", "agent_id", "subagentId", "subagent_id"],
  mcpServer: ["mcpServerName", "mcpConfigServerName", "mcp_server_name", ...STANDARD_SPELLINGS.mcpServer],
  mcpTool: ["mcpToolName", "mcp_tool_name", ...STANDARD_SPELLINGS.mcpTool],
  command: ["command", "cmd"],
}

const copilotBaseToolFacts = toolFactsFor(COPILOT_SPELLINGS, false)
const copilotBaseParseToolCall = parseToolCallFor(COPILOT_SPELLINGS, false)
const COPILOT_PERMISSION_SPELLINGS = permissionSpellingsOf(COPILOT_SPELLINGS, {
  path: [...COPILOT_SPELLINGS.path, "target_file", "targetFile", "target_directory", "search_directory"],
})

const COPILOT_EXPLICIT_MCP_TOOL_KEYS = ["mcpToolName", "mcp_tool_name", "mcpTool", "mcp_tool", "McpTool"] as const
const COPILOT_GENERIC_TOOL_NAME_KEYS = ["toolName", "tool_name", "ToolName"] as const
const COPILOT_TOKEN_INVALID_RE = /[\s\p{Cc}]/u

const normalizeCopilotToken = (value: string): string =>
  normalizedOpenCodeName(value.trim()).toLowerCase().replaceAll("-", "_")

const copilotToolNameMatches = (candidate: string, server: string, tool: string): boolean => {
  if (candidate === tool) return true
  const parsedDouble = parseDoubleUnderscoreMcpName(candidate)
  if (parsedDouble !== undefined) {
    return (
      normalizeCopilotToken(parsedDouble.server) === normalizeCopilotToken(server) &&
      parsedDouble.tool === tool
    )
  }
  return normalizeCopilotToken(candidate) === `${normalizeCopilotToken(server)}_${normalizeCopilotToken(tool)}`
}

type CopilotStructuredMcp =
  | { readonly kind: "none" }
  | { readonly kind: "conflict" }
  | { readonly kind: "partial"; readonly server?: string; readonly tool?: string; readonly genericToolName?: string }
  | { readonly kind: "found"; readonly server: string; readonly tool: string }

const parseCopilotStructuredMcp = (
  record: Readonly<Record<string, unknown>> | undefined,
): CopilotStructuredMcp => {
  if (record === undefined) return { kind: "none" }
  const explicit = parseStructuredMcpOperands(record, COPILOT_SPELLINGS.mcpServer, COPILOT_EXPLICIT_MCP_TOOL_KEYS)
  if (explicit.kind === "conflict") return { kind: "conflict" }
  const genericValues = new Set<string>()
  for (const key of COPILOT_GENERIC_TOOL_NAME_KEYS) {
    const raw = record[key]
    if (typeof raw !== "string") continue
    const trimmed = raw.trim()
    if (trimmed !== "" && !COPILOT_TOKEN_INVALID_RE.test(trimmed)) genericValues.add(trimmed)
  }
  if (genericValues.size > 1) return { kind: "conflict" }
  const [genericName] = genericValues
  if (genericName === undefined) return explicit
  if (explicit.kind === "found") {
    return copilotToolNameMatches(genericName, explicit.server, explicit.tool)
      ? explicit
      : { kind: "conflict" }
  }
  if (explicit.kind === "partial") {
    if (explicit.tool !== undefined) {
      return { kind: "partial", tool: explicit.tool, genericToolName: genericName }
    }
    if (explicit.server !== undefined) {
      const parsedDouble = parseDoubleUnderscoreMcpName(genericName)
      if (parsedDouble !== undefined) {
        return normalizeCopilotToken(parsedDouble.server) === normalizeCopilotToken(explicit.server)
          ? { kind: "found", server: explicit.server, tool: parsedDouble.tool }
          : { kind: "conflict" }
      }
      return { kind: "found", server: explicit.server, tool: genericName }
    }
  }
  const parsedDouble = parseDoubleUnderscoreMcpName(genericName)
  if (parsedDouble !== undefined) {
    return { kind: "found", server: parsedDouble.server, tool: parsedDouble.tool }
  }
  return { kind: "partial", genericToolName: genericName }
}

const canonicalizeCopilotMcpRecord = (
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const parsed = parseCopilotStructuredMcp(input)
  if (parsed.kind !== "found") return input
  const explicit = parseStructuredMcpOperands(input, COPILOT_SPELLINGS.mcpServer, COPILOT_EXPLICIT_MCP_TOOL_KEYS)
  if (explicit.kind !== "found") return input
  let changed = false
  const cleaned: Record<string, unknown> = { ...input }
  for (const key of COPILOT_GENERIC_TOOL_NAME_KEYS) {
    const raw = input[key]
    if (typeof raw !== "string") continue
    const trimmed = raw.trim()
    if (trimmed === "" || COPILOT_TOKEN_INVALID_RE.test(raw)) continue
    if (copilotToolNameMatches(trimmed, explicit.server, explicit.tool)) {
      delete cleaned[key]
      changed = true
    }
  }
  return changed ? cleaned : input
}

const stripConsistentCopilotQualifiedToolName = (
  call: ForeignToolCall,
): ForeignToolCall => {
  const input = asInputRecord(call.rawInput)
  if (input === undefined) return call
  const cleaned = canonicalizeCopilotMcpRecord(input)
  return cleaned === input ? call : { ...call, rawInput: cleaned }
}

const extractCopilotMcpCall = (call: ForeignToolCall): McpCallEvidence => {
  const input = asInputRecord(call.rawInput)
  const metaRec = asPlainRecord(call._meta)
  const copilotMeta = asPlainRecord(metaRec?.["github.com/copilot"])
  const directName = nonBlankString(call.name)
  const metaName = nonBlankString(copilotMeta?.toolName)
  const directNativeRole = directName !== undefined && Object.hasOwn(COPILOT_TOOL_ROLES, directName)
    ? COPILOT_TOOL_ROLES[directName]
    : undefined
  const metaNativeRole = metaName !== undefined && Object.hasOwn(COPILOT_TOOL_ROLES, metaName)
    ? COPILOT_TOOL_ROLES[metaName]
    : undefined
  const structuredInput = parseCopilotStructuredMcp(input)
  const structuredMeta = parseCopilotStructuredMcp(copilotMeta)
  const directPrefixed = parseDoubleUnderscoreMcpName(directName)
  const metaPrefixed = parseDoubleUnderscoreMcpName(metaName)
  if (directNativeRole !== undefined || metaNativeRole !== undefined) {
    const metaOnlyNativeToolName =
      structuredMeta.kind === "partial" &&
      structuredMeta.server === undefined &&
      structuredMeta.tool === undefined &&
      structuredMeta.genericToolName !== undefined &&
      structuredMeta.genericToolName === metaName &&
      metaNativeRole !== undefined
    return structuredInput.kind === "none" &&
      (structuredMeta.kind === "none" || metaOnlyNativeToolName) &&
      directPrefixed === undefined &&
      metaPrefixed === undefined
      ? { kind: "none" }
      : { kind: "conflict", reason: "native-role-shadowing" }
  }
  if (
    directName !== undefined &&
    metaName !== undefined &&
    directName !== metaName &&
    (directPrefixed !== undefined ||
      metaPrefixed !== undefined ||
      structuredInput.kind !== "none" ||
      structuredMeta.kind !== "none")
  ) {
    return { kind: "conflict", reason: "conflicting-copilot-direct-and-meta-name" }
  }
  if (structuredInput.kind === "conflict" || structuredMeta.kind === "conflict") {
    return { kind: "conflict", reason: "conflicting-copilot-mcp-operands" }
  }
  const routeUri = parseMcpRouteUriEvidence(input, metaRec, copilotMeta)
  const servers = new Set<string>()
  const tools = new Set<string>()
  const genericToolNames: string[] = []
  for (const prefixed of [directPrefixed, metaPrefixed]) {
    if (prefixed !== undefined) {
      servers.add(prefixed.server)
      tools.add(prefixed.tool)
    }
  }
  for (const operand of [structuredInput, structuredMeta]) {
    if (operand.kind === "found") {
      servers.add(operand.server)
      tools.add(operand.tool)
    } else if (operand.kind === "partial") {
      if (operand.server !== undefined) servers.add(operand.server)
      if (operand.tool !== undefined) tools.add(operand.tool)
      if (operand.genericToolName !== undefined) genericToolNames.push(operand.genericToolName)
    }
  }
  if (tools.size === 0 && genericToolNames.length > 0) {
    const uniqueGeneric = new Set(genericToolNames)
    if (uniqueGeneric.size > 1) return { kind: "conflict", reason: "conflicting-copilot-mcp-operands" }
    const [only] = uniqueGeneric
    if (only !== undefined) tools.add(only)
  }
  if (servers.size > 1 || tools.size > 1) {
    return { kind: "conflict", reason: "conflicting-copilot-mcp-operands" }
  }
  if (servers.size === 1 && tools.size === 1) {
    const [server] = servers
    const [tool] = tools
    if (server !== undefined && tool !== undefined) {
      if (genericToolNames.some((candidate) => !copilotToolNameMatches(candidate, server, tool))) {
        return { kind: "conflict", reason: "conflicting-copilot-mcp-operands" }
      }
      const source = directPrefixed !== undefined
        ? "name"
        : structuredInput.kind === "found"
          ? "structured"
          : "meta"
      return buildMcpCallEvidence({
        server,
        tool,
        routeUri,
        source,
      })
    }
  }
  return { kind: "none" }
}

const decodeCopilotViewRange = (raw: unknown): ForeignToolLine | undefined => {
  if (!Array.isArray(raw) || raw.length < 1) return undefined
  const start = asNumber(raw[0])
  if (start === undefined || !Number.isSafeInteger(start) || start < 1) return undefined
  const end = asNumber(raw[1])
  if (end !== undefined && Number.isSafeInteger(end) && end >= start) {
    return { offset: start, limit: end - start + 1 }
  }
  return { offset: start }
}

const enrichCopilotFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const input = asInputRecord(call.rawInput) ?? {}
  const title = asString(call.title) ?? ""
  let toolRole = base.toolRole
  let line = base.line
  let options = base.options
  let observationTarget = base.observationTarget
  let planText = base.planText
  let mcpServer = base.mcpServer
  let mcpTool = base.mcpTool
  const parsedMcp = extractCopilotMcpCall(call)
  if (parsedMcp.kind === "conflict") {
    mcpServer = undefined
    mcpTool = undefined
  } else if (parsedMcp.kind === "tool-call") {
    mcpServer = parsedMcp.server
    mcpTool = parsedMcp.tool
  }

  if (call.name === "str_replace_editor") {
    const cmd = asString(input.command)
    if (cmd === "view") toolRole = "read"
    else if (cmd === "create") toolRole = "write"
    else if (cmd === "str_replace" || cmd === "insert") toolRole = "edit"
  }

  // Copilot CLI `--acp` omits `name` on `tool_call` unless enriched from `tool.execution_start`.
  if (call.name === undefined && toolRole === undefined) {
    if (typeof input.file_text === "string" && base.path !== undefined) {
      toolRole = "write"
    } else if (typeof input.old_str === "string" && typeof input.new_str === "string" && base.path !== undefined) {
      toolRole = "edit"
    } else if (Array.isArray(input.view_range) && base.path !== undefined) {
      toolRole = "read"
    } else if (nonBlankString(input.agent_type) !== undefined && nonBlankString(input.prompt) !== undefined) {
      toolRole = "subagent"
    } else if (base.pattern !== undefined) {
      const looksGlob = call.kind === "read" || /^(?:finding files|glob)\b/i.test(title)
      toolRole = looksGlob ? "glob" : "grep"
    } else if (base.url !== undefined && (call.kind === "fetch" || input.raw !== undefined || input.max_length !== undefined)) {
      toolRole = "webfetch"
    } else if (base.query !== undefined && input.repo === undefined && (call.kind === "fetch" || call.kind === "search")) {
      toolRole = "websearch"
    } else if (call.kind === "edit" && base.path === undefined && typeof input.input === "string" && hasPatchHeaders(input.input)) {
      toolRole = "patch"
    } else if (options?.skill !== undefined) {
      toolRole = "skill"
    }
  }

  if (line === undefined && input.view_range !== undefined) {
    line = decodeCopilotViewRange(input.view_range)
  }

  const mode = asString(input.mode)
  if ((toolRole === "shell" || call.name === "bash" || call.name === "powershell")) {
    const bg = options?.background ?? (mode === "async" || input.detach === true ? true : undefined)
    const initialWait = asNumber(input.initial_wait)
    const timeout = options?.timeout ?? (initialWait !== undefined && initialWait >= 0 ? Math.round(initialWait * 1000) : undefined)
    if (bg !== options?.background || timeout !== options?.timeout) {
      options = { ...(options ?? {}), ...opt("background", bg), ...opt("timeout", timeout) }
    }
  }
  if (toolRole === "subagent" && options?.background === undefined && mode === "background") {
    options = { ...(options ?? {}), background: true }
  }

  switch (call.name) {
    case "update_todo": {
      const todosText = nonBlankString(input.todos)
      if (todosText !== undefined) {
        planText ??= todosText
        const total = todosText.split("\n").filter((l) => l.trim().startsWith("-")).length
        observationTarget ??= total > 0 ? `${total} todos` : "todos"
      }
      break
    }
    case "read_agent":
    case "write_agent":
      observationTarget ??= firstNonBlank(input, ["agent_id", "agentId"])
      break
    case "read_bash":
    case "write_bash":
    case "stop_bash":
    case "bash_shutdown":
    case "read_powershell":
    case "write_powershell":
    case "stop_powershell":
    case "powershell_shutdown":
      observationTarget ??= firstNonBlank(input, ["shellId", "shell_id"])
      break
    case "sql":
    case "session_store_sql":
      observationTarget ??= firstNonBlank(input, ["description"])
      break
    case "ask_user":
      observationTarget ??= firstNonBlank(input, ["question", "message"])
      break
    case "read_resource":
      observationTarget ??= firstNonBlank(input, ["uri", "server"])
      break
    default:
      break
  }

  if (
    toolRole === base.toolRole &&
    line === base.line &&
    options === base.options &&
    observationTarget === base.observationTarget &&
    planText === base.planText &&
    mcpServer === base.mcpServer &&
    mcpTool === base.mcpTool
  ) {
    return base
  }
  const { mcpServer: _dropS, mcpTool: _dropT, ...restBase } = base
  return {
    ...restBase,
    ...opt("toolRole", toolRole),
    ...opt("line", line),
    ...opt("options", options),
    ...opt("observationTarget", observationTarget),
    ...opt("planText", planText),
    ...opt("mcpServer", mcpServer),
    ...opt("mcpTool", mcpTool),
  }
}

const COPILOT_LOST_SESSION_MARKERS = ["session not found", "unknown session", "session does not exist"] as const
const COPILOT_LOCK_RE = /\bsession lock unavailable\b/i
const COPILOT_AUTH_RE = /\b(?:unauthorized|authentication required|auth required|login required|authentication failed|not authenticated|token expired|copilot subscription)\b/i
const COPILOT_QUOTA_RE = /\b(?:rate limit|quota exceeded|too many requests|premium request limit|subscription limit)\b/i

export const copilotDialect: WireDialect = {
  id: "github-copilot",
  displayName: "GitHub Copilot",
  clientCapabilities: () => ({
    meta: {
      "github.com/copilot": {
        events: [
          "subagent.started",
          "subagent.completed",
          "subagent.failed",
          "assistant.message_delta",
          "assistant.reasoning_delta",
          "session.compaction_complete",
          "tool.execution_start",
        ],
      },
    },
  }),
  toolRole: (name) => (Object.hasOwn(COPILOT_TOOL_ROLES, name) ? COPILOT_TOOL_ROLES[name] : undefined),
  permissionSpellings: COPILOT_PERMISSION_SPELLINGS,
  extractMcpCall: extractCopilotMcpCall,
  canonicalizeMcpRawInput: canonicalizeCopilotMcpRecord,
  subagentCardOperands: (name) => (name === "task" || name === "run_subagent" || name === "subagent" ? "full" : undefined),
  toolFacts: (call) => enrichCopilotFacts(call, copilotBaseToolFacts(call)),
  parseToolCall: (call) => {
    const res = copilotBaseParseToolCall(stripConsistentCopilotQualifiedToolName(call))
    return res.ok ? { ...res, facts: enrichCopilotFacts(call, res.facts) } : res
  },
  updateMeta: (update) => {
    const rec = asPlainRecord(update)
    if (rec === undefined) return {}
    const meta = asPlainRecord(rec._meta)
    const copilotMeta = asPlainRecord(meta?.["github.com/copilot"]) ?? meta
    const started = asPlainRecord(copilotMeta?.subagentStarted) ?? asPlainRecord(meta?.subagentStarted)
    const completed = asPlainRecord(copilotMeta?.subagentCompleted) ?? asPlainRecord(meta?.subagentCompleted)
    const topId = firstNonBlank(copilotMeta ?? {}, ["agentId", "subagentId"]) ?? firstNonBlank(meta ?? {}, ["agentId", "subagentId"])
    const explicitParent = nonBlankString(copilotMeta?.parentAgentId) ?? nonBlankString(copilotMeta?.subagentParent) ?? nonBlankString(meta?.subagentParent)
    const sessionUpdate = asString(rec.sessionUpdate)
    const isChildAttributedFrame =
      (sessionUpdate === "agent_message_chunk" ||
        sessionUpdate === "agent_thought_chunk" ||
        sessionUpdate === "tool_call" ||
        sessionUpdate === "tool_call_update") &&
      started === undefined &&
      completed === undefined &&
      explicitParent === undefined
    const parent = explicitParent ?? (isChildAttributedFrame ? topId : undefined)
    const compactionCompleted =
      asBoolean(copilotMeta?.compactionComplete) === true ||
      copilotMeta?.eventType === "session.compaction_complete" ||
      rec.sessionUpdate === "compaction_update"
    return {
      ...opt("cwd", nonBlankString(copilotMeta?.cwd ?? meta?.cwd)),
      ...opt("toolName", nonBlankString(copilotMeta?.toolName)),
      ...opt("mcpServer", firstNonBlank(copilotMeta ?? {}, ["mcpServerName", "mcpConfigServerName", "mcp_server_name", "mcpServer", "mcp_server"])),
      ...opt("mcpTool", firstNonBlank(copilotMeta ?? {}, ["mcpToolName", "mcp_tool_name", "mcpTool", "mcp_tool"])),
      ...opt("subagentId", topId),
      ...opt("subagentStarted", buildSubagentStartedMeta(nonBlankString(started?.agentId), started ?? {}, ["title", "agentDisplayName", "agentName"], ["task"], ["profile", "agentType", "agent_type"])),
      ...opt("subagentCompleted", buildSubagentCompletedMeta(nonBlankString(completed?.agentId), asBoolean(completed?.success), completed ?? {}, ["summary"])),
      ...(parent !== undefined && parent !== "root" ? { subagentParent: parent } : {}),
      ...(compactionCompleted ? { compactionCompleted: true } : {}),
      ...opt("inputTokens", asNumber(copilotMeta?.inputTokens ?? meta?.inputTokens)),
      ...opt("outputTokens", asNumber(copilotMeta?.outputTokens ?? meta?.outputTokens)),
      ...opt("cachedReadTokens", asNumber(copilotMeta?.cachedReadTokens ?? meta?.cachedReadTokens)),
    }
  },
  refineError: (input) => {
    const { combined, rawKind, userMessage } = collectDialectErrorText(input.message, input.data)
    const base: ErrorRefinement = { ...opt("rawKind", rawKind), ...opt("userMessage", userMessage) }
    if (COPILOT_LOCK_RE.test(combined)) {
      return { ...base, retryable: true, failureClass: "retryable" }
    }
    if (COPILOT_LOST_SESSION_MARKERS.some((marker) => combined.toLowerCase().includes(marker))) {
      return { ...base, retryable: false, failureClass: "invalid", loadFailure: "not-found" }
    }
    if (COPILOT_QUOTA_RE.test(combined)) return { ...base, retryable: false, failureClass: "quota" }
    if (COPILOT_AUTH_RE.test(combined)) return { ...base, retryable: false, failureClass: "auth" }
    return base
  },
}
