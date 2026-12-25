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
    planText === base.planText
  ) {
    return base
  }
  return {
    ...base,
    ...opt("toolRole", toolRole),
    ...opt("line", line),
    ...opt("options", options),
    ...opt("observationTarget", observationTarget),
    ...opt("planText", planText),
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
  subagentCardOperands: (name) => (name === "task" || name === "run_subagent" || name === "subagent" ? "full" : undefined),
  toolFacts: (call) => enrichCopilotFacts(call, copilotBaseToolFacts(call)),
  parseToolCall: (call) => {
    const res = copilotBaseParseToolCall(call)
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
