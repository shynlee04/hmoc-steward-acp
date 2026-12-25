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

const parseCursorContentMcp = (
  content: unknown,
): { readonly kind: "none" } | { readonly kind: "conflict" } | { readonly kind: "found"; readonly server: string; readonly tool: string } => {
  if (!Array.isArray(content)) return { kind: "none" }
  let found: { readonly server: string; readonly tool: string } | undefined
  for (const item of content) {
    const rec = asPlainRecord(item)
    if (rec === undefined) continue
    const server = firstNonBlank(rec, ["mcpServer", "mcp_server", "serverName", "server_name", "providerIdentifier", "server"])
    const tool = firstNonBlank(rec, ["mcpTool", "mcp_tool", "toolName", "tool_name", "tool"])
    if (server === undefined || tool === undefined) continue
    if (found !== undefined && (found.server !== server || found.tool !== tool)) return { kind: "conflict" }
    found = { server, tool }
  }
  return found === undefined ? { kind: "none" } : { kind: "found", ...found }
}

type CursorUseToolMcp =
  | { readonly kind: "none" }
  | { readonly kind: "conflict" }
  | { readonly kind: "found"; readonly server: string; readonly tool: string }

const parseCursorUseToolMcp = (
  name: string | undefined,
  record: Readonly<Record<string, unknown>>,
): CursorUseToolMcp => {
  if (name !== "use_tool" && record._toolName !== "use_tool") return { kind: "none" }
  let found: { readonly server: string; readonly tool: string } | undefined
  const plainToolAliases: string[] = []
  for (const key of ["tool", "toolName", "tool_name", "name"] as const) {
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
  const toolNameTag = asString(input._toolName) ?? call.name
  const roleName = call.name ?? toolNameTag
  let toolRole = base.toolRole ?? (roleName === undefined ? undefined : cursorToolRoleOf(roleName))
  let query = base.query
  let pattern = base.pattern
  let mcpServer = base.mcpServer
  let mcpTool = base.mcpTool
  let line: ForeignToolLine | undefined = base.line
  let options = base.options
  let observationTarget = base.observationTarget
  let planText = base.planText
  const output = base.output

  let useToolConflict = false
  if (toolNameTag === "use_tool") {
    const parsed = parseCursorUseToolMcp(call.name, input)
    if (parsed.kind === "conflict") {
      useToolConflict = true
      mcpServer = undefined
      mcpTool = undefined
    } else if (parsed.kind === "found") {
      mcpServer ??= parsed.server
      mcpTool ??= parsed.tool
    }
  }

  // Recover unambiguous MCP identity from title (`<server>-<tool>: <tool>`, strictly on
  // `other`/undefined kinds so native file/exec calls cannot be hijacked via title) or
  // structured content when rawInput carries no native tool role; conflicts stay unresolved.
  if (toolRole === undefined && !useToolConflict) {
    const titleMcp = call.kind === undefined || call.kind === "other" ? parseCursorTitleMcp(title) : undefined
    const contentMcp = parseCursorContentMcp(call.content)
    const candidates: Array<{ readonly server: string; readonly tool: string }> = []
    if (mcpServer !== undefined && mcpTool !== undefined) candidates.push({ server: mcpServer, tool: mcpTool })
    if (titleMcp !== undefined) candidates.push(titleMcp)
    if (contentMcp.kind === "found") candidates.push({ server: contentMcp.server, tool: contentMcp.tool })
    const hasConflict =
      contentMcp.kind === "conflict" ||
      candidates.some((c) => c.server !== candidates[0]?.server || c.tool !== candidates[0]?.tool)
    if (hasConflict) {
      mcpServer = undefined
      mcpTool = undefined
    } else if (candidates.length > 0) {
      mcpServer = candidates[0]!.server
      mcpTool = candidates[0]!.tool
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

  return {
    ...base,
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
  extractMcpIdentity: (call) => {
    const input = asInputRecord(call.rawInput)
    if (input === undefined) return undefined
    const parsed = parseCursorUseToolMcp(call.name, input)
    if (parsed.kind === "conflict") return { server: "", conflict: true }
    return parsed.kind === "found" ? { server: parsed.server, tool: parsed.tool } : undefined
  },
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
    const xaiUsage = asPlainRecord(meta?.["x.ai/usage"]) ?? xaiMeta
    return {
      ...opt(
        "toolName",
        nonBlankString(meta?.["x.ai/toolName"]) ??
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
