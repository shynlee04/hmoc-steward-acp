// Registry & quarantined ACP wire dialects (`claude-acp`, `cursor`,
// `github-copilot`, `freebuff`) plus shared pure dialect helper utilities.
// Re-exported through `src/wire-dialect.ts` so callers keep a single import seam.
import {
  asBoolean,
  asNumber,
  asRecord,
  asString,
  parseToolCallFor,
  STANDARD_SPELLINGS,
  toolFactsFor,
  type ErrorRefinement,
  type FactSpellings,
  type ForeignToolCall,
  type ForeignToolFacts,
  type ForeignToolLine,
  type ForeignToolOptions,
  type ForeignToolRole,
  type WireDialect,
} from "./wire-dialect-core"

import { asPlainRecord } from "./protocol/plain-record"
export { asPlainRecord }

export const nonBlankString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export const firstNonBlank = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const val = nonBlankString(record[key])
    if (val !== undefined) return val
  }
  return undefined
}

export const asJsonArray = (value: unknown): readonly unknown[] | undefined => {
  if (Array.isArray(value)) return value
  if (typeof value !== "string") return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export const asInputRecord = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw !== "string") return asPlainRecord(raw)
  try {
    return asPlainRecord(JSON.parse(raw))
  } catch {
    return undefined
  }
}

const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => {
  if (value === undefined) return {}
  const out: Partial<Record<K, V>> = {}
  out[key] = value
  return out
}

const stepMarker = (status: string | undefined): string => {
  const norm = (status ?? "").trim().toLowerCase()
  if (norm === "done" || norm === "completed" || norm === "complete") return "x"
  if (norm === "in_progress" || norm === "running" || norm === "active") return "~"
  if (norm === "failed" || norm === "error") return "!"
  if (norm === "cancelled" || norm === "canceled" || norm === "skipped") return "-"
  return " "
}

export const decodeChecklistItems = (
  raw: unknown,
  unitLabel: string,
): { readonly target: string; readonly planText: string } | undefined => {
  const items = asJsonArray(raw)
  if (items === undefined || items.length === 0) return undefined
  const lines: string[] = []
  let done = 0
  let failed = 0
  for (const item of items) {
    const rec = asPlainRecord(item)
    if (rec === undefined) continue
    const title = firstNonBlank(rec, ["title", "Title", "content", "Content", "text", "label", "description", "subject"])
    if (title === undefined) continue
    const marker = stepMarker(asString(rec.status) ?? asString(rec.Status))
    if (marker === "x") done += 1
    else if (marker === "!") failed += 1
    lines.push(`- [${marker}] ${title}`)
  }
  if (lines.length === 0) return undefined
  return {
    target: `${done}/${lines.length} ${unitLabel}${failed > 0 ? ` (${failed} failed)` : ""}`,
    planText: lines.join("\n"),
  }
}

export const decodeQuestionsTarget = (raw: unknown): string | undefined => {
  const rawQuestions = asJsonArray(raw)
  if (rawQuestions === undefined || rawQuestions.length === 0) return undefined
  const prompts = rawQuestions
    .map((q) => {
      const rec = asPlainRecord(q)
      return rec === undefined ? undefined : firstNonBlank(rec, ["question", "Question", "header", "prompt", "Prompt"])
    })
    .filter((value): value is string => value !== undefined)
  if (prompts.length === 0) return undefined
  return prompts.length === 1 ? prompts[0] : `${prompts[0]} (+${prompts.length - 1})`
}

export const formatMultiEditPlanText = (
  edits: readonly unknown[],
  oldKeys: readonly string[],
  newKeys: readonly string[],
): string | undefined => {
  const sections: string[] = []
  let idx = 0
  for (const item of edits) {
    const rec = asPlainRecord(item)
    if (rec === undefined) continue
    const oldStr = oldKeys.map((k) => asString(rec[k])).find((v): v is string => v !== undefined)
    const newStr = newKeys.map((k) => asString(rec[k])).find((v): v is string => v !== undefined)
    if (oldStr === undefined && newStr === undefined) continue
    idx += 1
    const oldLines = (oldStr ?? "").replaceAll("\r\n", "\n").split("\n").map((l) => `-${l}`).join("\n")
    const newLines = (newStr ?? "").replaceAll("\r\n", "\n").split("\n").map((l) => `+${l}`).join("\n")
    sections.push(`@@ edit ${idx} @@\n${oldStr === undefined ? "" : `${oldLines}\n`}${newStr === undefined ? "" : newLines}`.trimEnd())
  }
  return sections.length === 0 ? undefined : sections.join("\n\n")
}

export const collectDialectErrorText = (
  message: string,
  data: Readonly<Record<string, unknown>> | undefined,
): { readonly combined: string; readonly rawKind?: string; readonly userMessage?: string } => {
  const parts: string[] = [message]
  let rawKind: string | undefined
  let userMessage: string | undefined
  if (data !== undefined) {
    const errorInfo = asPlainRecord(data["errorInfo"]) ?? asPlainRecord(data["error_info"])
    for (const candidate of [asString(data["reason"]), asString(data["errorKind"]), asString(data["status"]), asString(data["code"]), asString(errorInfo?.["reason"])]) {
      if (candidate !== undefined && candidate.trim() !== "") { rawKind ??= candidate; parts.push(candidate) }
    }
    const um = asString(data["user_message"]) ?? asString(data["userMessage"])
    if (um !== undefined && um.trim() !== "") { userMessage = um; parts.push(um) }
    for (const candidate of [asString(data["message"]), asString(data["detail"]), asString(data["details"]), asString(errorInfo?.["domain"])]) {
      if (candidate !== undefined && candidate.trim() !== "") parts.push(candidate)
    }
  }
  return { combined: parts.join(" "), ...opt("rawKind", rawKind), ...opt("userMessage", userMessage) }
}

const buildSubagentStartedMeta = (
  agentId: string | undefined,
  src: Readonly<Record<string, unknown>>,
  titleKeys: readonly string[],
  taskKeys: readonly string[],
  profileKeys: readonly string[],
) => agentId === undefined ? undefined : {
  agentId,
  ...opt("title", firstNonBlank(src, titleKeys)),
  ...opt("task", firstNonBlank(src, taskKeys)),
  ...opt("profile", firstNonBlank(src, profileKeys)),
  ...opt("model", asString(src.model)),
  ...opt("isBackground", asBoolean(src.isBackground)),
}

const buildSubagentCompletedMeta = (
  agentId: string | undefined,
  success: boolean | undefined,
  src: Readonly<Record<string, unknown>>,
  summaryKeys: readonly string[],
) => agentId === undefined || success === undefined ? undefined : {
  agentId,
  success,
  ...opt("summary", firstNonBlank(src, summaryKeys)),
}

// ── Claude Agent ACP dialect (`@agentclientprotocol/claude-agent-acp`) ──────

const CLAUDE_ACP_TOOL_ROLES: Readonly<Record<string, ForeignToolRole>> = {
  Agent: "subagent",
  Task: "subagent",
  agent: "subagent",
  task: "subagent",
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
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

const parseClaudeMcpToolName = (name: string | undefined): { readonly server: string; readonly tool: string } | undefined => {
  if (name === undefined || !name.startsWith("mcp__")) return undefined
  const rest = name.slice("mcp__".length)
  const sep = rest.indexOf("__")
  if (sep <= 0 || sep + 2 >= rest.length) return undefined
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) }
}

const enrichClaudeFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const input = asInputRecord(call.rawInput)
  let options = base.options
  let observationTarget = base.observationTarget
  let planText = base.planText
  let recipient = base.recipient
  let mcpServer = base.mcpServer
  let mcpTool = base.mcpTool
  const parsedMcp = parseClaudeMcpToolName(call.name)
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
          planText ??= formatMultiEditPlanText(edits, ["old_string"], ["new_string"])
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
  envPreserve: /^(?:ANTHROPIC_|CLAUDE_)/i,
  clientCapabilities: () => ({
    subagents: {},
    meta: { "subagent-transcript": true },
  }),
  toolRole: (name) => (Object.hasOwn(CLAUDE_ACP_TOOL_ROLES, name) ? CLAUDE_ACP_TOOL_ROLES[name] : undefined),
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
    const usage = asPlainRecord(meta?.usage)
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
      ...opt("inputTokens", asNumber(usage?.input_tokens ?? meta?.inputTokens)),
      ...opt("outputTokens", asNumber(usage?.output_tokens ?? meta?.outputTokens)),
      ...opt("cachedReadTokens", asNumber(usage?.cache_read_input_tokens ?? meta?.cachedReadTokens)),
    }
  },
  refineError: (input) => {
    const { combined, rawKind, userMessage } = collectDialectErrorText(input.message, input.data)
    const base: ErrorRefinement = { ...opt("rawKind", rawKind), ...opt("userMessage", userMessage) }
    if (CLAUDE_ACP_AUTH_RE.test(combined)) return { ...base, retryable: false, failureClass: "auth" }
    if (CLAUDE_ACP_QUOTA_RE.test(combined)) return { ...base, retryable: false, failureClass: "quota" }
    return base
  },
}

// ── Cursor ACP dialect (`cursor-agent acp`, 2026.12.02+) ────────────────────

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
}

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
  toolRoles: CURSOR_TOOL_ROLES,
}

const cursorBaseToolFacts = toolFactsFor(CURSOR_SPELLINGS, false)
const cursorBaseParseToolCall = parseToolCallFor(CURSOR_SPELLINGS, false)

const decodeCursorRawOutput = (raw: unknown): string | undefined => {
  const rec = asPlainRecord(raw)
  if (rec === undefined) return undefined
  const stdout = asString(rec.stdout)
  const stderr = asString(rec.stderr)
  if (stdout !== undefined || stderr !== undefined) {
    const combined = [stdout, stderr].filter((part): part is string => part !== undefined && part !== "").join("\n")
    if (combined !== "") return combined
    const exitCode = asNumber(rec.exitCode)
    if (exitCode !== undefined) return `exit code ${exitCode}`
  }
  const error = nonBlankString(rec.error)
  if (error !== undefined) return error
  if (rec.rejected === true) return nonBlankString(rec.reason) ?? "rejected"
  if (rec.permissionDenied === true) return "permission denied"
  const totalMatches = asNumber(rec.totalMatches)
  if (totalMatches !== undefined) return `${totalMatches} matches${rec.truncated === true ? " (truncated)" : ""}`
  const totalFiles = asNumber(rec.totalFiles)
  const totalDiagnostics = asNumber(rec.totalDiagnostics)
  if (totalDiagnostics !== undefined) return `${totalDiagnostics} diagnostics across ${totalFiles ?? 0} files`
  if (totalFiles !== undefined) return `${totalFiles} files${rec.truncated === true ? " (truncated)" : ""}`
  const referenceCount = asNumber(rec.referenceCount)
  if (referenceCount !== undefined) return `${referenceCount} references`
  const resultCount = asNumber(rec.resultCount)
  if (resultCount !== undefined) return `${resultCount} results`
  return undefined
}

const cursorSingleNullOldDiff = (diffs: unknown): { readonly path: string; readonly newText: string } | undefined => {
  if (!Array.isArray(diffs) || diffs.length !== 1) return undefined
  const rec = asPlainRecord(diffs[0])
  if (rec === undefined || (rec.type !== undefined && rec.type !== "diff")) return undefined
  if (rec.oldText !== null) return undefined
  const path = nonBlankString(rec.path)
  const newText = asString(rec.newText)
  return path !== undefined && newText !== undefined ? { path, newText } : undefined
}

const firstLocationLine = (locations: unknown): number | undefined => {
  if (!Array.isArray(locations) || locations.length !== 1) return undefined
  const line = asNumber(asPlainRecord(locations[0])?.line)
  return line !== undefined && Number.isSafeInteger(line) && line >= 1 ? line : undefined
}

const enrichCursorFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const input = asInputRecord(call.rawInput) ?? {}
  const title = asString(call.title) ?? ""
  const toolNameTag = asString(input._toolName) ?? call.name
  let toolRole = base.toolRole
  let query = base.query
  let pattern = base.pattern
  let line: ForeignToolLine | undefined = base.line
  let options = base.options
  let observationTarget = base.observationTarget
  let planText = base.planText
  const output = base.output ?? decodeCursorRawOutput(call.rawOutput)

  if (toolNameTag === "task") {
    toolRole = "subagent"
  } else if (toolNameTag === "updateTodos") {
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
    const created = cursorSingleNullOldDiff(call.diffs)
    if (created !== undefined) {
      toolRole = "write"
      options = { ...(options ?? {}), content: created.newText }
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
    ...opt("line", line),
    ...opt("output", output),
    ...opt("options", options),
    ...opt("observationTarget", observationTarget),
    ...opt("planText", planText),
  }
}

const CURSOR_AUTH_RE = /(?:grok\.com|xai\.api_key|\b(?:cursor_login|cached_token|no auth method|not authenticated|authentication required|authRequired|unauthorized|login required)\b)/i

export const cursorDialect: WireDialect = {
  id: "cursor",
  displayName: "Cursor / Grok Build",
  envPreserve: /^(?:CURSOR_|AGENT_CLI_|GROK_|XAI_)/i,
  defaultSpawnEnv: { GROK_DISABLE_AUTOUPDATER: "1" },
  clientCapabilities: () => ({ subagents: {} }),
  deferNamelessEditObservation: true,
  toolRole: (name) => (Object.hasOwn(CURSOR_TOOL_ROLES, name) ? CURSOR_TOOL_ROLES[name] : undefined),
  subagentCardOperands: (name) => (name === "task" || name === "subagent" ? "full" : undefined),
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
      ...opt("toolName", nonBlankString(meta?.["x.ai/toolName"]) ?? nonBlankString(xaiMeta?.toolName)),
      ...opt("cwd", nonBlankString(meta?.["x.ai/cwd"]) ?? nonBlankString(xaiMeta?.cwd)),
      ...opt("inputTokens", asNumber(xaiUsage?.inputTokens)),
      ...opt("outputTokens", asNumber(xaiUsage?.outputTokens)),
      ...opt("cachedReadTokens", asNumber(xaiUsage?.cachedReadTokens)),
    }
  },
  refineError: (input) => {
    const { combined, rawKind, userMessage } = collectDialectErrorText(input.message, input.data)
    const base: ErrorRefinement = { ...opt("rawKind", rawKind), ...opt("userMessage", userMessage) }
    if (CURSOR_AUTH_RE.test(combined)) return { ...base, retryable: false, failureClass: "auth" }
    if (/\b(?:rate limit|quota(?: exceeded)?|usage quota|usage limit|limit reached|too many requests)\b/i.test(combined)) {
      return { ...base, retryable: false, failureClass: "quota" }
    }
    return base
  },
}

// ── GitHub Copilot ACP dialect (`@github/copilot` + language-server) ────────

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
  mcpServer: ["mcpServerName", "mcpConfigServerName", "mcp_server_name", "server_name", ...STANDARD_SPELLINGS.mcpServer],
  mcpTool: ["mcpToolName", "mcp_tool_name", "tool_name", ...STANDARD_SPELLINGS.mcpTool],
  command: ["command", "cmd"],
}

const copilotBaseToolFacts = toolFactsFor(COPILOT_SPELLINGS, false)
const copilotBaseParseToolCall = parseToolCallFor(COPILOT_SPELLINGS, false)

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

const COPILOT_LOST_SESSION_MARKERS = ["session not found", "session lock unavailable", "unknown session", "session does not exist"] as const
const COPILOT_AUTH_RE = /\b(?:unauthorized|authentication failed|not authenticated|token expired|copilot subscription)\b/i
const COPILOT_QUOTA_RE = /\b(?:rate limit|quota exceeded|too many requests|premium request limit)\b/i

export const copilotDialect: WireDialect = {
  id: "github-copilot",
  displayName: "GitHub Copilot",
  envPreserve: /^(?:COPILOT_|GITHUB_COPILOT_|GH_COPILOT_|GH_TOKEN$|GITHUB_TOKEN$)/i,
  omitStdioMcpServers: true,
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
    // Copilot 1.0.106-3+ stamps child chunks and child tool calls on root sessionId
    // with `_meta["github.com/copilot"].agentId` (without a separate parentAgentId).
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
  notification: (method, params) => {
    if (method !== "github.com/copilot/sessionEvent" && method !== "_github.com/copilot/sessionEvent") return undefined
    const rec = asPlainRecord(params)
    const eventType = nonBlankString(rec?.type)
    if (rec === undefined || eventType === undefined) return undefined
    const data = asPlainRecord(rec.data) ?? {}
    return {
      type: "copilotEvent",
      event: {
        eventType,
        ...opt("sessionId", nonBlankString(rec.sessionId)),
        ...opt("agentId", nonBlankString(rec.agentId) ?? firstNonBlank(data, ["agentId", "agent_id"])),
        ...opt("agentName", firstNonBlank(data, ["agentDisplayName", "agentName", "agent_name"])),
        ...opt("agentType", firstNonBlank(data, ["agentType", "agent_type"])),
        ...opt("agentDescription", nonBlankString(data.agentDescription)),
        ...opt("executionMode", nonBlankString(data.executionMode)),
        ...opt("model", nonBlankString(data.model)),
        ...opt("cancelled", asBoolean(data.cancelled)),
        ...opt("parentAgentId", firstNonBlank(data, ["parentAgentId", "parent_agent_id", "parentId", "parentToolCallId"])),
        ...opt("delta", asString(data.deltaContent)),
        ...opt("toolCallId", nonBlankString(data.toolCallId)),
        ...opt("toolName", firstNonBlank(data, ["toolName", "tool_name"])),
        ...opt("mcpServerName", firstNonBlank(data, ["mcpServerName", "mcpConfigServerName", "mcp_server_name"])),
        ...opt("mcpToolName", firstNonBlank(data, ["mcpToolName", "mcp_tool_name"])),
        ...opt("summary", asString(data.summary)),
        ...opt("summaryContent", asString(data.summaryContent)),
        ...opt("error", asString(data.error)),
        ...opt("success", asBoolean(data.success)),
        ...opt("outcome", nonBlankString(data.outcome)),
      },
    }
  },
  refineError: (input) => {
    const { combined, rawKind, userMessage } = collectDialectErrorText(input.message, input.data)
    const base: ErrorRefinement = { ...opt("rawKind", rawKind), ...opt("userMessage", userMessage) }
    if (COPILOT_LOST_SESSION_MARKERS.some((marker) => combined.toLowerCase().includes(marker))) {
      return { ...base, retryable: false, failureClass: "invalid", loadFailure: "not-found" }
    }
    if (COPILOT_AUTH_RE.test(combined)) return { ...base, retryable: false, failureClass: "auth" }
    if (COPILOT_QUOTA_RE.test(combined)) return { ...base, retryable: false, failureClass: "quota" }
    return base
  },
}
