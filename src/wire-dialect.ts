// Vendor wire dialects (Devin, Antigravity, Claude Agent ACP, Cursor, GitHub
// Copilot). All executable vendor string literals stay in this file so the
// wire-dialect boundary holds.
export * from "./wire-dialect-core"
export { claudeAcpDialect, copilotDialect, cursorDialect } from "./wire-dialect-registry"
import {
  asInputRecord,
  asJsonArray,
  asPlainRecord,
  collectDialectErrorText,
  decodeChecklistItems,
  decodeQuestionsTarget,
  firstNonBlank,
  formatMultiEditPlanText,
  nonBlankString,
} from "./wire-dialect-registry"
import {
  asBoolean,
  asNumber,
  asRecord,
  asString,
  decodeTokenUsage,
  parseToolCallFor,
  STANDARD_SPELLINGS,
  toolFactsFor,
  type AgentStopped,
  type DialectPermissionRequest,
  type ErrorRefinement,
  type FactSpellings,
  type FailureClass,
  type ForeignToolCall,
  type ForeignToolFacts,
  type ForeignToolOptions,
  type ForeignToolRole,
  type SessionVendorCatalogDecode,
  type TurnStats,
  type UsageDimension,
  type WireDialect,
} from "./wire-dialect-core"

// The typed read of a prompt response's `_meta` — the same boundary role
// `updateMeta` plays for session/update frames.

const ANTIGRAVITY_SPELLINGS: FactSpellings = {
  command: ["command", "command_line", "commandLine", "CommandLine", "Command"],
  workdir: ["workdir", "cwd", "working_dir", "workingDir", "WorkingDir", "WorkingDirectory", "Cwd"],
  path: [
    "path", "file_path", "filePath", "Path", "absolute_path", "absolutePath", "AbsolutePath", "TargetFile",
    "SearchPath", "SearchDirectory", "DirectoryPath", "File",
  ],
  pattern: ["Pattern", "pattern"],
  include: ["include", "Includes"],
  caseInsensitive: ["CaseInsensitive"],
  lineStart: ["offset", "start_line", "startLine", "StartLine"],
  lineEnd: ["end_line", "endLine", "EndLine"],
  output: ["output", "text", "combinedOutput", "combined_output", "CombinedOutput", "stdout", "imagePath", "ImagePath", "image_path"],
  content: ["content", "Content", "CodeContent"],
  oldString: [...STANDARD_SPELLINGS.oldString, "Target", "TargetContent"],
  newString: [...STANDARD_SPELLINGS.newString, "Replacement", "ReplacementContent"],
  replaceAll: [...STANDARD_SPELLINGS.replaceAll, "AllowMultiple"],
  query: ["query", "Query"],
  url: ["url", "Url", "URL"],
  mcpServer: [...STANDARD_SPELLINGS.mcpServer, "ServerName", "McpServer"],
  mcpTool: [...STANDARD_SPELLINGS.mcpTool, "ToolName", "McpTool"],
  subagentChildId: ["conversationId", ...STANDARD_SPELLINGS.subagentChildId],
  recipient: ["recipient", "Recipient"],
  timeout: [...STANDARD_SPELLINGS.timeout, "WaitMsBeforeAsync"],
  background: ["background", "IsDaemon", "RunPersistent"],
  subagentType: ["agent", "TypeName", "typeName"],
  description: ["description", "Description"],
  prompt: ["prompt", "Prompt"],
  model: ["model", "Model"],
  toolRoles: {
    read_file: "read",
    view_file: "read",
    write_file: "write",
    create_file: "write",
    write_to_file: "write",
    edit_file: "edit",
    replace_file_content: "edit",
    multi_replace_file_content: "edit",
    run_command: "shell",
    grep_search: "grep",
    find_by_name: "glob",
    list_dir: "list",
    read_url_content: "webfetch",
    search_web: "websearch",
    invoke_subagent: "subagent",
    run_workflow: "subagent",
    swarm: "subagent",
    skill: "skill",
  },
}

// Devin's vendor alias on top of the standard table: its exec arm reports
// the operand as `cmd` where the standard spelling is `command`.
const DEVIN_SPELLINGS: FactSpellings = {
  ...STANDARD_SPELLINGS,
  command: [...STANDARD_SPELLINGS.command, "cmd"],
  path: [...STANDARD_SPELLINGS.path, "notebook_path", "directory"],
  include: ["include", "glob_pattern"],
  caseInsensitive: ["case_insensitive"],
  limit: ["limit", "max_results"],
  background: ["background", "run_in_background"],
  patchText: ["patchText", "patch_text", "PatchText", "raw_patch"],
}

const DEVIN_CMD_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F]/u
const DEVIN_TOOL_ROLES: Readonly<Record<string, ForeignToolRole>> = {
  exec: "shell",
  bash: "shell",
  shell_command: "shell",
  read: "read",
  write: "write",
  edit: "edit",
  list: "list",
  webfetch: "webfetch",
  apply_patch: "patch",
  find_file_by_name: "glob",
  glob: "glob",
  grep: "grep",
  web_search: "websearch",
  skill: "skill",
  run_subagent: "subagent",
}
const devinToolFacts = toolFactsFor(DEVIN_SPELLINGS, true)
const devinParseToolCall = parseToolCallFor(DEVIN_SPELLINGS, true)

const validateDevinRunSubagent = (input: Readonly<Record<string, unknown>>): string | undefined => {
  for (const [key, field, ctrl] of [
    ["profile", "profile", /[\p{Cc}]/u],
    ["title", "title", DEVIN_CMD_CTRL_RE],
    ["task", "task", DEVIN_CMD_CTRL_RE],
    ["resume", "resume", /[\p{Cc}]/u],
  ] as const) {
    const val = input[key]
    if (val === undefined) continue
    if (typeof val !== "string") return `invalid ${field} operand`
    if (val.trim() === "") return `blank ${field} operand`
    if (ctrl.test(val)) return `control characters in ${field} operand`
  }
  if (input.is_background !== undefined && typeof input.is_background !== "boolean") return "invalid is_background operand"
  return undefined
}

const enrichDevinFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const input = asInputRecord(call.rawInput)
  if (input === undefined) return base
  if (call.name === "get_output" || call.name === "kill_shell" || call.name === "write_to_process") {
    const target = firstNonBlank(input, ["shell_id", "shellId", "terminal_id", "terminalId", "id"])
    return target === undefined || base.observationTarget !== undefined ? base : { ...base, observationTarget: target }
  }
  if (call.name === "read_subagent") {
    const target = firstNonBlank(input, ["agent_id", "agentId", "id"])
    return target === undefined || base.observationTarget !== undefined ? base : { ...base, observationTarget: target }
  }
  if (call.name === "todo_write" || call.name === "update_plan") {
    const list = decodeChecklistItems(input.todos ?? input.plan, "todos")
    if (list === undefined) return base
    return { ...base, observationTarget: base.observationTarget ?? list.target, planText: base.planText ?? list.planText }
  }
  if (call.name === "ask_user_question") {
    const target = decodeQuestionsTarget(input.questions)
    return target === undefined || base.observationTarget !== undefined ? base : { ...base, observationTarget: target }
  }
  if (call.name === "write_plan") {
    const target = firstNonBlank(input, ["title", "summary"])
    return target === undefined || base.observationTarget !== undefined ? base : { ...base, observationTarget: target }
  }
  if (call.name === "mcp_read_resource") {
    const target = firstNonBlank(input, ["resource_uri", "uri"])
    return target === undefined || base.observationTarget !== undefined ? base : { ...base, observationTarget: target }
  }
  if (call.name === "skill" && base.options?.skill === undefined && base.options?.id === undefined) {
    if (input.command === "search" || nonBlankString(input.search) !== undefined) {
      const kw = asJsonArray(input.keywords)?.filter((item): item is string => typeof item === "string" && item.trim() !== "")
      const searchQuery = nonBlankString(input.search)
      const target = base.path ?? searchQuery ?? (kw !== undefined && kw.length > 0 ? kw.join(", ") : firstNonBlank(input, ["source"]))
      const { command: _dropSearchCmd, toolRole: _dropSkillRole, ...rest } = base
      return {
        ...rest,
        ...(target === undefined ? {} : { observationTarget: rest.observationTarget ?? target }),
        ...(searchQuery === undefined ? {} : { query: rest.query ?? searchQuery }),
      }
    }
    const skillName = firstNonBlank(input, ["name"])
    if (skillName !== undefined) {
      return { ...base, toolRole: "skill", options: { ...(base.options ?? {}), id: skillName } }
    }
  }
  if (call.name !== "run_subagent") return base
  const subagentType = base.options?.subagentType ?? firstNonBlank(input, ["profile"])
  const description = base.options?.description ?? firstNonBlank(input, ["title"])
  const prompt = base.options?.prompt ?? firstNonBlank(input, ["task"])
  const background = base.options?.background ?? asBoolean(input.is_background)
  const subagentChildId = base.subagentChildId ?? firstNonBlank(input, ["resume"])
  if (
    subagentType === base.options?.subagentType &&
    description === base.options?.description &&
    prompt === base.options?.prompt &&
    background === base.options?.background &&
    subagentChildId === base.subagentChildId
  ) {
    return base
  }
  const options: ForeignToolOptions = {
    ...(base.options ?? {}),
    ...(subagentType === undefined ? {} : { subagentType }),
    ...(description === undefined ? {} : { description }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(background === undefined ? {} : { background }),
  }
  return { ...base, ...(subagentChildId === undefined ? {} : { subagentChildId }), options }
}


const toDimension = (raw: unknown): UsageDimension | undefined => {
  const rec = asRecord(raw)
  const kind = asRecord(rec?.kind)
  if (!rec || !kind) return undefined
  const uid = asString(rec.uid)
  const group = asString(rec.group_title) ?? asString(rec.groupTitle)
  const inner = asRecord(kind["CumulativeMetric"]) ?? asRecord(kind["Metric"])
  if (inner) {
    const value = asNumber(inner.value) ?? asString(inner.value)
    const label = asString(inner.label)
    if (value === undefined || label === undefined) return undefined
    return { uid, group, label, value, prefix: asString(inner.prefix), tail: asString(inner.tail), pluralTail: asString(inner.plural_tail) }
  }
  const type = asString(kind.type)
  if (type !== "metric" && type !== "cumulativeMetric") return undefined
  const value = asNumber(kind.value) ?? asString(kind.value)
  const label = asString(rec.label)
  if (value === undefined || label === undefined) return undefined
  return { uid, group, label, value, prefix: asString(kind.prefix), tail: asString(kind.tail), pluralTail: asString(kind.pluralTail) }
}

const toDimensions = (raw: unknown): readonly UsageDimension[] | undefined => {
  if (!Array.isArray(raw)) return undefined
  const dims = raw.map(toDimension).filter((dim): dim is UsageDimension => dim !== undefined)
  return dims.length ? dims : undefined
}

const turnStats = (params: unknown): TurnStats | undefined => {
  const rec = asRecord(params)
  return rec === undefined
    ? undefined
    : { sessionId: asString(rec.sessionId), turnClientMessageId: asString(rec.turnClientMessageId), turnRequestId: asString(rec.turnRequestId), dimensions: toDimensions(rec.responseDimensions) }
}

const agentStopped = (params: unknown): AgentStopped | undefined => {
  const rec = asRecord(params)
  if (!rec) return undefined
  const stats = asRecord(rec.stats)
  return {
    sessionId: asString(rec.sessionId), cause: asString(rec.cause),
    stats: stats ? {
      toolCalls: asNumber(stats.toolCalls), filesChanged: asNumber(stats.filesChanged), commandsRun: asNumber(stats.commandsRun),
      inputTokens: asNumber(stats.inputTokens), outputTokens: asNumber(stats.outputTokens), ttftMs: asNumber(stats.ttftMs),
      tokensPerSec: asNumber(stats.tokensPerSec), totalTimeMs: asNumber(stats.totalTimeMs),
      requestId: asString(stats.requestId), modelLabel: asString(stats.modelLabel), dimensions: toDimensions(stats.responseDimensions),
    } : undefined,
  }
}

// Kinds are normalized by deleting every non-alphanumeric character and
// lowercasing — "Server-Side Refusal" and "serversiderefusal" agree. The
// spellings are the Devin dialect's vendor vocabulary, not wire constants.
// The second spelling family is the CLI's snake_case enum (witnessed on the
// live `-32011` daily-quota refusal and the binary's own `/debug-echo`
// fixture): `resource_exhausted`/`subscription_limit_reached` are the quota
// family, `content_filter` a refusal, `auth_required` auth; the transient
// spellings (`unavailable`, `deadline_exceeded`, `session_busy`, `unknown`)
// stay unclassified so the vendor `retryable` flag carries their posture.
const devinKindClass = (kind: string): FailureClass | undefined => {
  const normalized = kind.replace(/[^a-z0-9]/gi, "").toLowerCase()
  if (/^(quotaexhausted|resourceexhausted|subscriptionlimitreached)$/.test(normalized)) return "quota"
  if (
    /^(serverrefusal|serversiderefusal|serverrefused|requestrefused|requestrefusal|refusal|refused|contentfilter)$/.test(normalized)
  ) return "refusal"
  if (/^(unauthenticated|authflowerror|authexpired|expiredauthentication|credentialsexpired|authrequired)$/.test(normalized))
    return "auth"
  if (/^(permissiondenied|invalidrequest|unsupportedrequest|unsupportedpolicy|unsupportedoperation)$/.test(normalized))
    return "invalid"
  return undefined
}

const devinErrorData = (data: Readonly<Record<string, unknown>>): ErrorRefinement => {
  const errorKind = data["cognition.ai/errorKind"]
  const userMessage = data["user_message"]
  const lockHolderPid = data["cognition.ai/lockHolderPid"]
  const rawKind = typeof errorKind === "string" ? errorKind : undefined
  const limit = data["contextLimitTokens"]
  const contextOverflowTokens =
    rawKind === "ContextOverflow" && typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0
      ? limit
      : undefined
  return {
    rawKind,
    userMessage: typeof userMessage === "string" ? userMessage : undefined,
    lockHolderPid: typeof lockHolderPid === "number" ? lockHolderPid : undefined,
    retryable: data["cognition.ai/retryable"] === true,
    failureClass: rawKind === undefined ? undefined : devinKindClass(rawKind),
    ...(contextOverflowTokens === undefined ? {} : { contextOverflowTokens }),
  }
}

const DEVIN_QUOTA_RE = /(?:quota|resource[_ ]exhausted|subscription limit|usage limit|rate limit|too many requests|out of credits?|insufficient (?:g1 )?credits?)/i
const DEVIN_AUTH_RE = /(?:unauthenticated|not logged in|sign[- ]in required|login required|auth(?:entication)? (?:required|expired|failed)|invalid api key|api key[^.]*invalid|unauthorized|credentials? expired)/i

// The Devin dialect: `cognition.ai/*` `_meta` keys on updates and session
// rows, `_cognition.ai/*` extension notifications, `terminal_exit` as a bare
// `_meta` key, and `error.data`'s `cognition.ai/errorKind`, `user_message`,
// `cognition.ai/lockHolderPid`, `cognition.ai/retryable` fields.
export const devinDialect: WireDialect = {
  id: "devin",
  displayName: "Devin",
  envPreserve: /^(?:DEVIN_|WINDSURF_)/i,
  clientCapabilities: () => ({
    meta: { "cognition.ai/subagentSupport": true },
  }),
  updateMeta: (update) => {
    const meta = asPlainRecord(asPlainRecord(update)?._meta)
    if (!meta) return {}
    const started = asPlainRecord(meta["cognition.ai/subagent_started"])
    const completed = asPlainRecord(meta["cognition.ai/subagent_completed"])
    const paused = meta["cognition.ai/subagent_paused"]
    const context = asPlainRecord(meta["cognition.ai/subagent_context"])
    const terminalExit = asPlainRecord(meta["terminal_exit"])
    const commandNames = meta["cognition.ai/commandNames"]
    const parent = nonBlankString(context?.parentAgentId)
    const startedAgentId = nonBlankString(started?.agentId)
    const completedAgentId = nonBlankString(completed?.agentId)
    const completedSuccess = asBoolean(completed?.success)
    const devinIdConflict =
      startedAgentId !== undefined && completedAgentId !== undefined && startedAgentId !== completedAgentId
    return {
      toolName: asString(meta["cognition.ai/inferenceToolName"]) ?? asString(meta["cognition.ai/toolName"]),
      cwd: asString(meta["cognition.ai/cwd"]),
      timeoutMs: asNumber(meta["cognition.ai/timeoutMs"]),
      canceled: asBoolean(meta["cognition.ai/canceled"]),
      ...(paused !== undefined && paused !== false && paused !== null ? { subagentPaused: true } : {}),
      commandNames: Array.isArray(commandNames)
        ? commandNames.filter((name): name is string => typeof name === "string")
        : undefined,
      terminalExit: terminalExit
        ? {
          terminalId: asString(terminalExit.terminal_id),
          exitCode: asNumber(terminalExit.exit_code),
          signal: asNumber(terminalExit.signal) ?? (terminalExit.signal === null ? null : undefined),
        }
        : undefined,
      ...(devinIdConflict ? { subagentIdConflict: true } : {}),
      subagentStarted: !devinIdConflict && started !== undefined && startedAgentId !== undefined
        ? {
          agentId: startedAgentId,
          title: asString(started.title),
          task: asString(started.task),
          ...(asString(started.profile) === undefined ? {} : { profile: asString(started.profile) }),
          model: asString(started.model),
          isBackground: asBoolean(started.isBackground),
        }
        : undefined,
      subagentCompleted: !devinIdConflict && completed !== undefined && completedAgentId !== undefined && completedSuccess !== undefined
        ? {
          agentId: completedAgentId,
          success: completedSuccess,
          summary: asString(completed.summary),
        }
        : undefined,
      subagentParent: parent !== undefined && parent !== "root" ? parent : undefined,
      ...decodeTokenUsage({
        inputTokens: meta["cognition.ai/inputTokens"],
        outputTokens: meta["cognition.ai/outputTokens"],
        cachedReadTokens: meta["cognition.ai/cachedReadTokens"],
        cachedWriteTokens: meta["cognition.ai/cachedWriteTokens"],
        reasoningTokens: meta["cognition.ai/reasoningTokens"],
      }),
      creditCost: asNumber(meta["cognition.ai/totalCreditCost"]),
      acuCost: asNumber(meta["cognition.ai/totalAcuCost"]),
      dimensions: toDimensions(meta["cognition.ai/responseDimensions"]),
    }
  },
  // Devin's vendor spellings on top of the standard table: `cmd` is its
  // exec alias for `command`, `query` is grep's `pattern`, and `run_subagent`
  // decodes `profile`/`title`/`task`/`is_background` without aliasing other tools.
  toolRole: (name) => (Object.hasOwn(DEVIN_TOOL_ROLES, name) ? DEVIN_TOOL_ROLES[name] : undefined),
  subagentCardOperands: (name) => (name === "run_subagent" ? "description-only" : undefined),
  toolFacts: (call) => enrichDevinFacts(call, devinToolFacts(call)),
  parseToolCall: (call) => {
    const res = devinParseToolCall(call)
    if (!res.ok) return res
    const input = asInputRecord(call.rawInput)
    if (call.name === "run_subagent") {
      const err = input === undefined ? undefined : validateDevinRunSubagent(input)
      if (err !== undefined) return { ok: false, reason: err, facts: {} }
    }
    return { ok: true, facts: enrichDevinFacts(call, res.facts), paths: res.paths }
  },
  notification: (method, params) => {
    if (method === "_cognition.ai/turn_stats") {
      const stats = turnStats(params)
      return stats === undefined ? undefined : { type: "turnStats", stats }
    }
    if (method === "_cognition.ai/agent_stopped") {
      const stop = agentStopped(params)
      return stop === undefined ? undefined : { type: "agentStopped", stop }
    }
    if (method === "_cognition.ai/output") {
      const rec = asRecord(params)
      if (!rec) return undefined
      return {
        type: "output",
        line: {
          channel: asString(rec.channel),
          level: asString(rec.level),
          message: asString(rec.message),
          sessionId: asString(rec.sessionId),
        },
      }
    }
    if (method === "_cognition.ai/mcp/serversChanged") {
      const rec = asRecord(params)
      const servers = Array.isArray(rec?.servers) ? rec.servers.length : undefined
      return {
        type: "output",
        line: {
          channel: "mcp",
          level: "info",
          message: servers === undefined ? "mcp servers changed" : `mcp servers changed (${servers})`,
          ...(rec === undefined ? {} : { sessionId: asString(rec.sessionId) }),
        },
      }
    }
    return undefined
  },
  errorData: devinErrorData,
  // Structured kinds stay authoritative through the shared errorData read;
  // quota-before-auth message heuristics only fill the message-only gap
  // (no structured `error.data`) on the same terms as sibling dialects.
  refineError: (input) => {
    const structured = input.data === undefined ? undefined : devinErrorData(input.data)
    if (structured?.failureClass !== undefined) return structured
    const { combined, rawKind, userMessage } = collectDialectErrorText(input.message, input.data)
    const base: ErrorRefinement = {
      ...(structured === undefined ? {} : { ...structured, failureClass: undefined }),
      ...(rawKind === undefined || structured?.rawKind !== undefined ? {} : { rawKind }),
      ...(userMessage === undefined || structured?.userMessage !== undefined ? {} : { userMessage }),
    }
    if (DEVIN_QUOTA_RE.test(combined)) return { ...base, retryable: structured?.retryable ?? false, failureClass: "quota" }
    if (DEVIN_AUTH_RE.test(combined)) return { ...base, retryable: false, failureClass: "auth" }
    return base
  },
  // NBR-10: unprobed — no consented Devin denial surface has been witnessed,
  // so the hook exists but answers undefined rather than guessing a phrase.
  denialText: () => undefined,
}

// Antigravity's upstream model-capacity condition on the tool-result
// carrier: the reason tokens the Google API error carries when the model
// tier has no serving capacity. The condition is named, never retried and
// never downgraded (ADR-009). `ForeignToolFacts` carries the tool-result
// channel's own classification, deliberately off the shared `FailureClass`
// enum — the DSH-17 ticket's Boundaries name the merge reconciliation.
export const CAPACITY_FAILURE_REMEDY = "model tier busy; retry shortly or choose another model"

const CAPACITY_REASON_TOKENS = [
  "MODEL_CAPACITY_EXHAUSTED",
  "OVERLOADED_TOO_MANY_RETRIES_PER_REQUEST",
  "PREFILL_QUEUE_OVERLOADED",
] as const

const hasCapacityReasonToken = (text: string): boolean => {
  const upper = text.toUpperCase()
  return CAPACITY_REASON_TOKENS.some((token) => upper.includes(token))
}

const ANTIGRAVITY_QUOTA_STOP_REASON_RE = /^(?:stop_reason_)?quota_exhausted$/i

const ANTIGRAVITY_QUOTA_TOKEN_RE = /\b(?:INSUFFICIENT_G1_CREDITS_BALANCE|OUT_OF_CREDITS|MODEL_QUOTA_EXHAUSTED|STOP_REASON_QUOTA_EXHAUSTED|ERROR_REASON_QUOTA_EXHAUSTED|QUOTA_EXHAUSTED|QUOTA_PRODUCT_EXHAUSTED|QUOTA_ENDPOINT_EXHAUSTED)\b/i

const ANTIGRAVITY_QUOTA_PHRASE_RE = /\b(?:exhausted your quota|quota exhausted|out of credits?|insufficient(?: g1)? credits|spend cap breached)\b/i

const validateAntigravityLineAliases = (
  input: Readonly<Record<string, unknown>>,
  field: string,
  keys: readonly string[],
): string | undefined => {
  const seen = new Set<string>()
  for (const key of keys) {
    const val = input[key]
    if (val === undefined) continue
    if (typeof val !== "string") return `invalid ${field} operand`
    if (val.trim() === "") return `blank ${field} operand`
    if (/[\p{Cc}]/u.test(val)) return `control characters in ${field} operand`
    seen.add(val)
  }
  return seen.size > 1 ? `conflicting ${field} aliases` : undefined
}

const refineAntigravityError = (input: { readonly code: number; readonly message: string; readonly data?: Readonly<Record<string, unknown>> }): ErrorRefinement => {
  const { combined, rawKind, userMessage } = collectDialectErrorText(input.message, input.data)
  const base: ErrorRefinement = { ...(rawKind === undefined ? {} : { rawKind }), ...(userMessage === undefined ? {} : { userMessage }) }
  // Recognized capacity is an explicit terminal unknown, never quota (no
  // failover/resend posture) and never the -32000 "auth" code default. The
  // tool-result carrier keeps its own named capacity class on outputs.
  if (hasCapacityReasonToken(combined)) {
    return { ...base, retryable: false, failureClass: "unknown" }
  }
  if (ANTIGRAVITY_QUOTA_TOKEN_RE.test(combined) || ANTIGRAVITY_QUOTA_PHRASE_RE.test(combined)) {
    return { ...base, retryable: false, failureClass: "quota" }
  }
  return base
}

// Carrier-bound by design: classification reads only the decoded `output`
// (the witnessed carrier is `rawOutput` text) — a capacity signal delivered
// purely as content blocks stays unclassified and the turn settles `stop`.
const capacityFailureClass = (output: string | undefined): "capacity" | undefined =>
  output !== undefined && hasCapacityReasonToken(output) ? "capacity" : undefined

const antigravityToolFacts = toolFactsFor(ANTIGRAVITY_SPELLINGS, false)

const decodeAntigravitySteps = (input: Readonly<Record<string, unknown>>): { readonly target: string; readonly planText: string } | undefined =>
  decodeChecklistItems(input.steps ?? input.Steps, "steps")

const decodeAntigravitySingleEdit = (
  input: Readonly<Record<string, unknown>>,
  existing: ForeignToolOptions | undefined,
): ForeignToolOptions | undefined => {
  if (existing?.oldString !== undefined || existing?.newString !== undefined) return existing
  const rawEdits = asJsonArray(input.Edits) ?? asJsonArray(input.edits)
  if (rawEdits === undefined || rawEdits.length !== 1) return existing
  const rec = asPlainRecord(rawEdits[0])
  if (rec === undefined) return existing
  const oldString = asString(rec.Target) ?? asString(rec.target) ?? asString(rec.TargetContent) ?? asString(rec.targetContent) ?? asString(rec.oldString) ?? asString(rec.old_string)
  const newString = asString(rec.Replacement) ?? asString(rec.replacement) ?? asString(rec.ReplacementContent) ?? asString(rec.replacementContent) ?? asString(rec.newString) ?? asString(rec.new_string)
  return oldString !== undefined && newString !== undefined ? { ...existing, oldString, newString } : existing
}

const decodeAntigravitySubagentBatch = (
  input: Readonly<Record<string, unknown>>,
  existing: ForeignToolOptions | undefined,
): ForeignToolOptions | undefined => {
  const rawBatch = asJsonArray(input.Subagents) ?? asJsonArray(input.subagents)
  if (rawBatch === undefined || rawBatch.length === 0) return existing
  const entries = rawBatch.flatMap((entry) => {
    const rec = asPlainRecord(entry)
    return rec === undefined ? [] : [rec]
  })
  if (entries.length === 0) return existing
  if (entries.length === 1) {
    const one = entries[0]!
    const desc = existing?.description === undefined ? firstNonBlank(one, ["Description", "description", "Role", "role"]) : undefined
    const prompt = existing?.prompt === undefined ? firstNonBlank(one, ["Prompt", "prompt"]) : undefined
    const subagentType = existing?.subagentType === undefined ? firstNonBlank(one, ["TypeName", "typeName", "agent"]) : undefined
    const model = existing?.model === undefined ? firstNonBlank(one, ["Model", "model"]) : undefined
    const next: ForeignToolOptions = {
      ...existing,
      ...(desc === undefined ? {} : { description: desc }),
      ...(prompt === undefined ? {} : { prompt }),
      ...(subagentType === undefined ? {} : { subagentType }),
      ...(model === undefined ? {} : { model }),
    }
    return Object.keys(next).length === 0 ? undefined : next
  }
  const roles = entries
    .map((entry) => firstNonBlank(entry, ["Role", "role", "Description", "description", "TypeName", "typeName"]))
    .filter((value): value is string => value !== undefined)
  const types = new Set(entries.map((entry) => firstNonBlank(entry, ["TypeName", "typeName", "agent"])).filter((v): v is string => v !== undefined))
  const desc = existing?.description ?? (roles.length > 0 ? `${entries.length} subagents: ${roles.join(", ")}` : `${entries.length} subagents`)
  const next: ForeignToolOptions = {
    ...existing,
    description: desc,
    ...(existing?.subagentType === undefined && types.size === 1 ? { subagentType: [...types][0] } : {}),
  }
  return next
}

const antigravityVendorTarget = (name: string | undefined, input: Readonly<Record<string, unknown>>): string | undefined => {
  switch (name) {
    case "manage_task": {
      const action = firstNonBlank(input, ["Action", "action"])
      const id = firstNonBlank(input, ["TaskId", "taskId", "task_id"])
      return [action, id].filter((part): part is string => part !== undefined).join(" ") || undefined
    }
    case "update_focus":
      return firstNonBlank(input, ["focus", "Focus", "TaskName", "taskName", "Summary", "summary", "Title", "title", "Description", "description"])
    case "schedule": {
      const cron = firstNonBlank(input, ["CronExpression", "cronExpression", "cron"])
      const secs = asNumber(input.DurationSeconds) ?? asNumber(input.durationSeconds)
      const timing = cron !== undefined ? `every ${cron}` : secs !== undefined && secs >= 0 ? `in ${secs}s` : undefined
      const promptHead = firstNonBlank(input, ["Prompt", "prompt"])?.split("\n", 1)[0]?.trim()
      if (timing !== undefined && promptHead !== undefined) return `${timing}: ${promptHead}`
      return timing ?? promptHead
    }
    case "define_subagent":
      return firstNonBlank(input, ["Name", "name", "TypeName", "typeName", "Role", "role"])
    case "manage_subagents": {
      const action = firstNonBlank(input, ["Action", "action"])
      const singular = firstNonBlank(input, ["ConversationId", "conversationId", "SubagentId", "subagentId", "AgentId", "agentId", "Id", "id", "Name", "name"])
      const rawIds = asJsonArray(input.ConversationIds) ?? asJsonArray(input.conversationIds) ?? asJsonArray(input.conversation_ids)
      const ids = rawIds?.map((item) => nonBlankString(item)).filter((v): v is string => v !== undefined)
      const target = singular ?? (ids !== undefined && ids.length > 0 ? ids.join(", ") : undefined)
      return [action, target].filter((part): part is string => part !== undefined).join(" ") || undefined
    }
    case "list_plugin_accounts":
      return firstNonBlank(input, ["Plugin", "plugin", "Provider", "provider", "Service", "service"])
    case "search_marketplace": {
      const singular = firstNonBlank(input, ["Query", "query"])
      const rawQueries = asJsonArray(input.queries) ?? asJsonArray(input.Queries)
      const list = rawQueries?.map((item) => nonBlankString(item)).filter((v): v is string => v !== undefined)
      const queryText = singular ?? (list !== undefined && list.length > 0 ? list.join(", ") : undefined)
      const kind = firstNonBlank(input, ["kind", "Kind", "Category", "category"])
      return queryText !== undefined && kind !== undefined && kind.toLowerCase() !== "all"
        ? `${kind}: ${queryText}`
        : queryText ?? kind
    }
    case "generate_image":
      return firstNonBlank(input, ["ImageName", "imageName", "image_name"]) ?? firstNonBlank(input, ["Prompt", "prompt"])?.split("\n", 1)[0]?.trim()
    case "ask_question":
      return decodeQuestionsTarget(input.questions ?? input.Questions)
    case "list_resources":
    case "read_resource": {
      const server = firstNonBlank(input, ["ServerName", "serverName", "server"])
      const uri = firstNonBlank(input, ["Uri", "uri"])
      return [server, uri].filter((part): part is string => part !== undefined).join(" ") || undefined
    }
    case "view_code_item": {
      const file = firstNonBlank(input, ["File", "file", "AbsolutePath", "path"])
      const nodes = asJsonArray(input.NodePaths ?? input.nodePaths)?.filter((n): n is string => typeof n === "string" && n.trim() !== "")
      if (file !== undefined && nodes !== undefined && nodes.length > 0) return `${file} (${nodes.join(", ")})`
      return file ?? nodes?.join(", ")
    }
    case "enter_plan_mode":
    case "exit_plan_mode":
      return firstNonBlank(input, ["reason", "Reason", "title", "Title"])
    default:
      return undefined
  }
}

const enrichAntigravityFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const input = asInputRecord(call.rawInput)
  let pattern = base.pattern
  let options = base.options
  let observationTarget = base.observationTarget
  let planText = base.planText
  let editHunkCount = base.editHunkCount
  if (input !== undefined) {
    if (call.name === "invoke_subagent") {
      const roleDesc = options?.description === undefined ? firstNonBlank(input, ["Role", "role"]) : undefined
      if (roleDesc !== undefined) options = { ...options, description: roleDesc }
      options = decodeAntigravitySubagentBatch(input, options)
    } else if (call.name === "swarm") {
      const action = firstNonBlank(input, ["action", "Action"])
      const name = firstNonBlank(input, ["name", "Name", "title", "Title"])
      const swarmDesc = [action, name].filter((p): p is string => p !== undefined).join(" ")
      if (options?.description === undefined && swarmDesc !== "") options = { ...options, description: swarmDesc }
      if (options?.prompt === undefined) {
        const brief = firstNonBlank(input, ["brief", "Brief"])
        if (brief !== undefined) options = { ...options, prompt: brief }
      }
    } else if (call.name === "grep_search") {
      pattern ??= base.query
    } else if (call.name === "edit_file") {
      const rawEdits = asJsonArray(input.Edits) ?? asJsonArray(input.edits)
      if (rawEdits !== undefined && rawEdits.length > 1) {
        editHunkCount = rawEdits.length
        planText ??= formatMultiEditPlanText(
          rawEdits,
          ["Target", "target", "TargetContent", "targetContent", "oldString", "old_string"],
          ["Replacement", "replacement", "ReplacementContent", "replacementContent", "newString", "new_string"],
          base.path,
        )
      } else {
        options = decodeAntigravitySingleEdit(input, options)
      }
    } else if (call.name === "multi_replace_file_content") {
      const chunks = asJsonArray(input.ReplacementChunks) ?? asJsonArray(input.replacementChunks)
      if (chunks !== undefined && chunks.length === 1 && options?.oldString === undefined && options?.newString === undefined) {
        const one = asPlainRecord(chunks[0])
        const oldString = asString(one?.TargetContent) ?? asString(one?.targetContent)
        const newString = asString(one?.ReplacementContent) ?? asString(one?.replacementContent)
        if (oldString !== undefined && newString !== undefined) {
          options = { ...options, oldString, newString }
        }
      } else if (chunks !== undefined && chunks.length > 1) {
        editHunkCount = chunks.length
        planText ??= formatMultiEditPlanText(chunks, ["TargetContent", "targetContent"], ["ReplacementContent", "replacementContent"], base.path)
      }
    } else if (call.name === "run_workflow" && options?.description === undefined) {
      const wfDesc =
        firstNonBlank(input, ["Name", "name", "Workflow", "workflow", "ScriptPath", "scriptPath", "script_path", "Path", "path"]) ??
        firstNonBlank(input, ["Script", "script"])?.split("\n", 1)[0]?.trim()
      if (wfDesc !== undefined && wfDesc !== "") options = { ...options, description: wfDesc }
    } else if (call.name === "update_steps") {
      const steps = decodeAntigravitySteps(input)
      if (steps !== undefined) {
        observationTarget = steps.target
        planText = steps.planText
      }
    } else if (call.name === "run_command" && base.command === undefined) {
      observationTarget = firstNonBlank(input, ["toolSummary", "ToolSummary"])
    } else {
      observationTarget = antigravityVendorTarget(call.name, input)
    }
  }
  const failureClass = capacityFailureClass(base.output)
  if (
    pattern === base.pattern &&
    options === base.options &&
    observationTarget === base.observationTarget &&
    planText === base.planText &&
    editHunkCount === base.editHunkCount &&
    failureClass === undefined
  ) {
    return base
  }
  return {
    ...base,
    ...(pattern === undefined ? {} : { pattern }),
    ...(options === undefined ? {} : { options }),
    ...(observationTarget === undefined ? {} : { observationTarget }),
    ...(planText === undefined ? {} : { planText }),
    ...(editHunkCount === undefined ? {} : { editHunkCount }),
    ...(failureClass === undefined ? {} : { failureClass }),
  }
}

const decodeAntigravityVendorCatalog = (result: Readonly<Record<string, unknown>>): SessionVendorCatalogDecode => {
  if (result.models === undefined) return { kind: "absent" }
  const models = asRecord(result.models)
  if (models === undefined || !Array.isArray(models.availableModels)) return { kind: "malformed" }
  const availableModelIds: string[] = []
  for (const entry of models.availableModels) {
    const model = asRecord(entry)
    if (model === undefined) return { kind: "malformed" }
    const modelId = asString(model.modelId)
    if (modelId === undefined || modelId.trim() === "") return { kind: "malformed" }
    if (model.name !== undefined && typeof model.name !== "string") return { kind: "malformed" }
    if (model.description !== undefined && typeof model.description !== "string") return { kind: "malformed" }
    availableModelIds.push(modelId)
  }
  return { kind: "catalog", catalog: { availableModelIds } }
}

// NBR-10: the outside-workspace denial markers witnessed in the pinned
// 1.4.0 localharness_external (probe 2026-10-19) — the refusal template's
// own phrase and the policy block reason. A bare `denied by pre-tool hook`
// marks any hook refusal, not a workspace boundary denial, so it never
// confirms alone.
const ANTIGRAVITY_DENIAL_MARKERS = ["outside the allowed workspace directories", "BLOCK_REASON_OUTSIDE_WORKSPACE"] as const

type UniqueSubagentId =
  | { readonly kind: "absent" }
  | { readonly kind: "id"; readonly value: string }
  | { readonly kind: "conflict" }

const uniqueAntigravitySubagentId = (
  record: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): UniqueSubagentId => {
  if (record === undefined) return { kind: "absent" }
  const values = new Set<string>()
  for (const key of keys) {
    const value = nonBlankString(record[key])
    if (value !== undefined) values.add(value)
  }
  if (values.size === 0) return { kind: "absent" }
  if (values.size > 1) return { kind: "conflict" }
  const [value] = values
  return value === undefined ? { kind: "absent" } : { kind: "id", value }
}

const ANTIGRAVITY_SECURITY_TOOL_KINDS = new Set(["execute", "edit", "write", "delete", "move", "read", "fetch", "search"])
const ANTIGRAVITY_OPERAND_KEYS = [
  ...ANTIGRAVITY_SPELLINGS.path,
  ...ANTIGRAVITY_SPELLINGS.workdir,
  ...ANTIGRAVITY_SPELLINGS.command,
  ...ANTIGRAVITY_SPELLINGS.url,
  "paths",
  "cmd",
] as const

const isAntigravityClarificationInteraction = (req: DialectPermissionRequest): boolean => {
  const tc = req.toolCall
  if (tc === undefined || typeof tc.toolCallId !== "string" || !tc.toolCallId.startsWith("interaction_")) return false
  if (typeof tc.kind === "string" && ANTIGRAVITY_SECURITY_TOOL_KINDS.has(tc.kind.trim().toLowerCase())) return false
  if (tc.locations !== undefined && tc.locations !== null) {
    if (!Array.isArray(tc.locations) || tc.locations.length > 0) return false
  }
  if (tc.content !== undefined && tc.content !== null) {
    if (!Array.isArray(tc.content) || tc.content.length > 0) return false
  }
  if (tc.rawInput !== undefined && tc.rawInput !== null) {
    const parsed = parseToolCallFor(ANTIGRAVITY_SPELLINGS, false)({
      kind: tc.kind,
      title: tc.title,
      rawInput: tc.rawInput,
      locations: tc.locations,
    })
    if (!parsed.ok) return false
    if (
      parsed.paths.length > 0 ||
      parsed.facts.path !== undefined ||
      parsed.facts.workdir !== undefined ||
      parsed.facts.command !== undefined ||
      parsed.facts.url !== undefined
    ) {
      return false
    }
    const rawRec = asInputRecord(tc.rawInput)
    if (rawRec === undefined) return false
    for (const key of ANTIGRAVITY_OPERAND_KEYS) {
      if (rawRec[key] !== undefined && rawRec[key] !== null) return false
    }
  }
  const options = req.options ?? []
  if (options.length === 0) return false
  for (const opt of options) {
    const optId = (typeof opt.optionId === "string" ? opt.optionId : typeof opt.id === "string" ? opt.id : "").trim()
    const optKind = typeof opt.kind === "string" ? opt.kind.trim().toLowerCase() : ""
    if (optKind === "allow_always" || optId === "allow_always" || optId === "plan_bypass") return false
  }
  return true
}

// Vendor session-model evidence and security warnings stay outside the standard
// ACP decoder and the host's permission policy.
export const antigravityDialect: WireDialect = {
  id: "antigravity",
  displayName: "Antigravity",
  envPreserve: /^(?:AGY_|ANTIGRAVITY_|GEMINI_|GOOGLE_|GCLOUD_|GCP_)/i,
  defaultSpawnEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  isClarificationInteractionRequest: isAntigravityClarificationInteraction,
  updateMeta: (update) => {
    const meta = asPlainRecord(asPlainRecord(update)?._meta)
    if (!meta) return {}
    const started = asPlainRecord(meta["subagentStarted"])
    const completed = asPlainRecord(meta["subagentCompleted"])
    const parent = nonBlankString(meta["subagentParent"])
    const topId = uniqueAntigravitySubagentId(meta, ["conversationId", "subagentId", "agentId"])
    const startedId = uniqueAntigravitySubagentId(started, ["agentId", "conversationId", "subagentId"])
    const completedId = uniqueAntigravitySubagentId(completed, ["agentId", "conversationId", "subagentId"])
    const completedSuccess = asBoolean(completed?.success)
    const startedValid = started !== undefined && startedId.kind === "id"
    const completedValid = completed !== undefined && completedId.kind === "id" && completedSuccess !== undefined
    const resolvedIds = new Set<string>([
      ...(topId.kind === "id" ? [topId.value] : []),
      ...(startedId.kind === "id" ? [startedId.value] : []),
      ...(completedId.kind === "id" ? [completedId.value] : []),
    ])
    const hasConflict =
      topId.kind === "conflict" ||
      startedId.kind === "conflict" ||
      completedId.kind === "conflict" ||
      resolvedIds.size > 1
    const subagentId = !hasConflict && topId.kind === "id" ? topId.value : undefined
    const antigravity = asPlainRecord(meta.antigravity)
    return {
      ...decodeTokenUsage(meta),
      ...decodeTokenUsage(meta.usage),
      ...decodeTokenUsage(antigravity),
      ...decodeTokenUsage(antigravity?.usage),
      ...(hasConflict ? { subagentIdConflict: true } : {}),
      ...(subagentId === undefined ? {} : { subagentId }),
      ...(!hasConflict && startedValid
        ? {
          subagentStarted: {
            agentId: startedId.value,
            ...(asString(started.title) === undefined ? {} : { title: asString(started.title) }),
            ...(asString(started.task) === undefined ? {} : { task: asString(started.task) }),
            ...(firstNonBlank(started, ["profile", "typeName", "TypeName", "agent"]) === undefined
              ? {}
              : { profile: firstNonBlank(started, ["profile", "typeName", "TypeName", "agent"]) }),
            ...(asString(started.model) === undefined ? {} : { model: asString(started.model) }),
            ...(asBoolean(started.isBackground) === undefined ? {} : { isBackground: asBoolean(started.isBackground) }),
          },
        }
        : {}),
      ...(!hasConflict && completedValid
        ? {
          subagentCompleted: {
            agentId: completedId.value,
            success: completedSuccess,
            ...(asString(completed.summary) === undefined ? {} : { summary: asString(completed.summary) }),
          },
        }
        : {}),
      ...(parent !== undefined && parent !== "root" ? { subagentParent: parent } : {}),
    }
  },
  sessionVendorCatalog: decodeAntigravityVendorCatalog,
  acceptsUnadvertisedHttpMcp: true,
  escapeSlashCommands: true,
  toolRole: (name) =>
    ANTIGRAVITY_SPELLINGS.toolRoles !== undefined && Object.hasOwn(ANTIGRAVITY_SPELLINGS.toolRoles, name)
      ? ANTIGRAVITY_SPELLINGS.toolRoles[name]
      : undefined,
  sessionSystemPromptMeta: (systemPrompt) => ({
    antigravity: { systemPrompt: { append: systemPrompt } },
  }),
  sessionMcpMeta: (mcpServers) => {
    const names = [...new Set(mcpServers.map((server) => server.name.trim()).filter((name) => name.length > 0))]
    return names.length === 0 ? undefined : { antigravity: { eagerMcpServers: names } }
  },
  persistsPreTokenCancelledPrompt: true,
  refineError: refineAntigravityError,
  isQuotaStopReason: (stopReason) => ANTIGRAVITY_QUOTA_STOP_REASON_RE.test(stopReason.trim()),
  denialText: (text) => ANTIGRAVITY_DENIAL_MARKERS.find((marker) => text.includes(marker)),
  permissionOptionMeta: (meta) => {
    const warning = asRecord(meta["agy.security.warning"])
    if (!warning) return undefined
    return {
      securityWarning: {
        severity: asString(warning.severity),
        risk: asString(warning.risk),
        title: asString(warning.title),
        message: asString(warning.message),
      },
    }
  },
  toolFacts: (call) => enrichAntigravityFacts(call, antigravityToolFacts(call)),
  parseToolCall: (call) => {
    const res = parseToolCallFor(ANTIGRAVITY_SPELLINGS, false)(call)
    if (!res.ok) return res
    const input = asInputRecord(call.rawInput)
    if (input !== undefined) {
      const extraErr =
        validateAntigravityLineAliases(input, "role", ["Role", "role"]) ??
        validateAntigravityLineAliases(input, "scriptPath", ["ScriptPath", "scriptPath", "script_path"])
      if (extraErr !== undefined) return { ok: false, reason: extraErr, facts: {} }
    }
    return { ok: true, facts: enrichAntigravityFacts(call, res.facts), paths: res.paths }
  },
}
