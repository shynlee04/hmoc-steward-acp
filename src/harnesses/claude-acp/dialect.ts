import {
  asBoolean,
  asString,
  decodeTokenUsage,
  parseToolCallFor,
  permissionSpellingsOf,
  STANDARD_SPELLINGS,
  toolFactsFor,
  type ErrorRefinement,
  type FactSpellings,
  type ForeignToolCall,
  type ForeignToolFacts,
  type ForeignToolRole,
  type WireDialect,
} from "../../wire-dialect-core"
import {
  asInputRecord,
  asJsonArray,
  asPlainRecord,
  buildSubagentCompletedMeta,
  buildSubagentStartedMeta,
  collectDialectErrorText,
  decodeChecklistItems,
  decodeQuestionsTarget,
  firstNonBlank,
  formatMultiEditPlanText,
  nonBlankString,
  opt,
} from "../../wire-dialect-output"

const parseClaudeMcpName = (name: string | undefined): { readonly server: string; readonly tool: string } | undefined => {
  if (name === undefined || !name.startsWith("mcp__")) return undefined
  const rest = name.slice("mcp__".length)
  const sep = rest.indexOf("__")
  if (sep <= 0 || sep + 2 >= rest.length) return undefined
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) }
}

const CLAUDE_ACP_TOOL_ROLES: Readonly<Record<string, ForeignToolRole>> = {
  Agent: "subagent",
  Task: "subagent",
  agent: "subagent",
  task: "subagent",
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Write: "write",
  Bash: "shell",
  PowerShell: "shell",
  Glob: "glob",
  Grep: "grep",
  LS: "list",
  WebFetch: "webfetch",
  WebSearch: "websearch",
  Skill: "skill",
}

const CLAUDE_ACP_SPELLINGS: FactSpellings = {
  ...STANDARD_SPELLINGS,
  path: [...STANDARD_SPELLINGS.path, "notebook_path"],
  output: [...STANDARD_SPELLINGS.output, "content"],
  content: ["content", "file_text", "file_content"],
  include: ["include", "glob"],
  caseInsensitive: ["-i"],
  limit: ["limit", "head_limit"],
  toolRoles: CLAUDE_ACP_TOOL_ROLES,
  subagentType: ["subagent_type", ...STANDARD_SPELLINGS.subagentType],
  background: ["run_in_background", "background"],
  subagentChildId: ["agentId", "agent_id", "subagentId", "subagent_id", "task_id", "taskId"],
}

const claudeBaseToolFacts = toolFactsFor(CLAUDE_ACP_SPELLINGS, false)
const claudeBaseParseToolCall = parseToolCallFor(CLAUDE_ACP_SPELLINGS, false)
const CLAUDE_ACP_PERMISSION_SPELLINGS = permissionSpellingsOf(CLAUDE_ACP_SPELLINGS, {
  path: [...CLAUDE_ACP_SPELLINGS.path, "target_file", "targetFile", "target_directory", "search_directory"],
})

const enrichClaudeFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const input = asInputRecord(call.rawInput)
  let options = base.options
  let observationTarget = base.observationTarget
  let planText = base.planText
  let editHunkCount = base.editHunkCount
  let recipient = base.recipient
  let mcpServer = base.mcpServer
  let mcpTool = base.mcpTool
  const parsedMcp = parseClaudeMcpName(call.name)
  if (parsedMcp !== undefined) {
    mcpServer ??= parsedMcp.server
    mcpTool ??= parsedMcp.tool
  }
  if (input !== undefined) {
    switch (call.name) {
      case "MultiEdit": {
        const edits = asJsonArray(input.edits)
        if (edits !== undefined && edits.length === 1 && options?.oldString === undefined && options?.newString === undefined) {
          const one = asPlainRecord(edits[0])
          const oldString = asString(one?.old_string)
          const newString = asString(one?.new_string)
          if (oldString !== undefined && newString !== undefined) {
            const replaceAll = asBoolean(one?.replace_all)
            options = { ...options, oldString, newString, ...opt("replaceAll", replaceAll) }
          }
        } else if (edits !== undefined && edits.length > 1) {
          editHunkCount = edits.length
          planText ??= formatMultiEditPlanText(edits, ["old_string"], ["new_string"], base.path)
        }
        break
      }
      case "TodoWrite": {
        const list = decodeChecklistItems(input.todos, "todos")
        if (list !== undefined) {
          observationTarget = list.target
          planText = list.planText
        }
        break
      }
      case "AskUserQuestion":
        observationTarget ??= decodeQuestionsTarget(input.questions)
        break
      case "SendMessage":
        recipient ??= firstNonBlank(input, ["to", "recipient"])
        break
      case "TaskStop":
        observationTarget ??= firstNonBlank(input, ["task_id", "shell_id", "id"])
        break
      case "Monitor":
      case "TaskCreate":
      case "TaskUpdate":
      case "TaskGet":
        observationTarget ??= firstNonBlank(input, ["description", "subject", "taskId", "task_id"])
        break
      case "EnterWorktree":
      case "ExitWorktree":
        observationTarget ??= firstNonBlank(input, ["name", "path", "action"])
        break
      case "ExitPlanMode":
        observationTarget ??= firstNonBlank(input, ["planFilePath", "title"])
        planText ??= nonBlankString(input.plan)
        break
      case "ReadMcpResource":
      case "ListMcpResources":
        observationTarget ??= firstNonBlank(input, ["uri", "server"])
        break
      default:
        break
    }
  }
  if (
    options === base.options &&
    observationTarget === base.observationTarget &&
    planText === base.planText &&
    editHunkCount === base.editHunkCount &&
    recipient === base.recipient &&
    mcpServer === base.mcpServer &&
    mcpTool === base.mcpTool
  ) {
    return base
  }
  return {
    ...base,
    ...opt("options", options),
    ...opt("observationTarget", observationTarget),
    ...opt("planText", planText),
    ...opt("editHunkCount", editHunkCount),
    ...opt("recipient", recipient),
    ...opt("mcpServer", mcpServer),
    ...opt("mcpTool", mcpTool),
  }
}

const CLAUDE_ACP_AUTH_RE = /\b(?:authentication_error|invalid_api_key|api key.*invalid|not logged in|oauth.*(?:expired|required|failed)|unauthorized)\b/i
const CLAUDE_ACP_QUOTA_RE = /\b(?:rate_limit_error|credit balance is too low|usage limit reached|quota exceeded|spending limit)\b/i

export const claudeAcpDialect: WireDialect = {
  id: "claude-acp",
  displayName: "Claude Agent ACP",
  defaultSpawnEnv: { CLAUDE_CODE_ENTRYPOINT: "opencode" },
  authStatusAliases: ["_auth/status_update"],
  decodeAuthStatus: (method, params) => {
    if (method !== "_auth/status_update") return undefined
    const rec = asPlainRecord(params)
    if (rec === undefined) return undefined
    const raw = nonBlankString(rec.authStatus) ?? nonBlankString(rec.state)
    if (raw === undefined) return undefined
    if (raw !== "authenticated" && raw !== "unauthenticated" && raw !== "not_required") return undefined
    return { state: raw, source: method }
  },
  clientCapabilities: () => ({
    subagents: {},
    meta: { "subagent-transcript": true },
  }),
  toolRole: (name) => (Object.hasOwn(CLAUDE_ACP_TOOL_ROLES, name) ? CLAUDE_ACP_TOOL_ROLES[name] : undefined),
  permissionSpellings: CLAUDE_ACP_PERMISSION_SPELLINGS,
  extractMcpIdentity: (call) => parseClaudeMcpName(call.name),
  subagentCardOperands: (name) => (name === "Agent" || name === "Task" || name === "agent" || name === "task" ? "full" : undefined),
  toolFacts: (call) => enrichClaudeFacts(call, claudeBaseToolFacts(call)),
  parseToolCall: (call) => {
    const res = claudeBaseParseToolCall(call)
    return res.ok ? { ...res, facts: enrichClaudeFacts(call, res.facts) } : res
  },
  updateMeta: (update) => {
    const rec = asPlainRecord(update)
    if (rec === undefined) return {}
    const meta = asPlainRecord(rec._meta)
    const claudeCode = asPlainRecord(meta?.claudeCode)
    const toolResponse = asPlainRecord(claudeCode?.toolResponse)
    const isSubagentUpdate = rec.sessionUpdate === "subagent_update"
    const rfdState = asPlainRecord(rec.state)
    const rfdStateName = asString(rfdState?.state)?.toLowerCase()
    const rfdStopReason = asString(rfdState?.stopReason)?.toLowerCase()
    const rfdErrorMsg = nonBlankString(asPlainRecord(rfdState?.error)?.message)
    const started = asPlainRecord(meta?.subagentStarted)
    const completed = asPlainRecord(meta?.subagentCompleted)
    const rfdSessionId = isSubagentUpdate ? nonBlankString(rec.sessionId) : undefined
    const topId =
      rfdSessionId ??
      firstNonBlank(rec, ["subagentId", "agentId"]) ??
      firstNonBlank(meta ?? {}, ["subagentId", "agentId"]) ??
      nonBlankString(toolResponse?.agentId)
    const parent =
      nonBlankString(claudeCode?.parentToolUseId) ??
      firstNonBlank(meta ?? {}, ["subagentParent", "parentToolUseId", "parent_tool_use_id"]) ??
      nonBlankString(rec.parentToolCallId)
    const status = asString(rec.status)?.toLowerCase()
    const startedId =
      nonBlankString(started?.agentId) ??
      (isSubagentUpdate && (
        rfdStateName === "running" || rfdStateName === "requires_action" ||
        status === "running" || status === "started" || status === "pending"
      ) ? topId : undefined)
    const completedId =
      nonBlankString(completed?.agentId) ??
      (isSubagentUpdate && (
        rfdStateName === "idle" || rfdStateName === "completed" || rfdStateName === "failed" || rfdStateName === "cancelled" ||
        status === "completed" || status === "failed" || status === "cancelled"
      ) ? topId : undefined)
    const completedSuccess =
      asBoolean(completed?.success) ??
      (completedId !== undefined
        ? rfdStateName === "idle" || rfdStateName === "completed"
          ? (rfdStopReason !== "error" && rfdStopReason !== "cancelled" && rfdErrorMsg === undefined)
          : rfdStateName === "failed" || rfdStateName === "cancelled"
            ? false
            : status !== undefined
              ? status === "completed"
              : undefined
        : undefined)
    const completedSummarySource: Record<string, unknown> = completed ?? {
      ...rec,
      ...(rfdErrorMsg === undefined ? {} : { summary: rfdErrorMsg }),
    }
    const usage = { ...decodeTokenUsage(meta), ...decodeTokenUsage(meta?.usage) }
    const isAsync = asBoolean(toolResponse?.isAsync) ?? (rec.sessionUpdate === "session_message" ? asBoolean(meta?.isAsync) : undefined)
    return {
      ...opt("toolName", nonBlankString(claudeCode?.toolName)),
      ...opt("cwd", nonBlankString(meta?.cwd)),
      ...opt("subagentId", topId),
      ...opt("subagentSessionId", rfdSessionId),
      ...opt("subagentStarted", buildSubagentStartedMeta(startedId, started ?? rec, ["title", "name"], ["task", "prompt", "description"], ["profile", "subagentType", "subagent_type"])),
      ...opt("subagentCompleted", buildSubagentCompletedMeta(completedId, completedSuccess, completedSummarySource, ["summary", "result"])),
      ...(parent !== undefined && parent !== "root" ? { subagentParent: parent } : {}),
      ...opt("subagentAsync", isAsync),
      ...(rfdStopReason === "cancelled" || status === "cancelled" ? { canceled: true } : {}),
      ...usage,
    }
  },
  refineError: (input) => {
    const { combined, rawKind, userMessage } = collectDialectErrorText(input.message, input.data)
    const base: ErrorRefinement = { ...opt("rawKind", rawKind), ...opt("userMessage", userMessage) }
    if (CLAUDE_ACP_QUOTA_RE.test(combined)) return { ...base, retryable: false, failureClass: "quota" }
    if (CLAUDE_ACP_AUTH_RE.test(combined)) return { ...base, retryable: false, failureClass: "auth" }
    return base
  },
}
