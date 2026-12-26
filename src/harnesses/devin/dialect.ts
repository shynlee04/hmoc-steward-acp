import {
  asBoolean,
  asNumber,
  asRecord,
  asString,
  decodeTokenUsage,
  parseToolCallFor,
  permissionSpellingsOf,
  STANDARD_SPELLINGS,
  toolFactsFor,
  type AgentStopped,
  type ErrorRefinement,
  type FactSpellings,
  type FailureClass,
  type ForeignToolCall,
  type ForeignToolFacts,
  type ForeignToolOptions,
  type ForeignToolRole,
  type TurnStats,
  type UsageDimension,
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
  asJsonArray,
  asPlainRecord,
  collectDialectErrorText,
  decodeChecklistItems,
  decodeQuestionsTarget,
  firstNonBlank,
  nonBlankString,
} from "../../wire-dialect-output"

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

const DEVIN_SPELLINGS: FactSpellings = {
  ...STANDARD_SPELLINGS,
  command: [...STANDARD_SPELLINGS.command, "cmd"],
  path: [...STANDARD_SPELLINGS.path, "notebook_path"],
  include: ["include", "glob_pattern"],
  caseInsensitive: ["case_insensitive"],
  limit: ["limit", "max_results"],
  background: ["background", "run_in_background"],
  patchText: ["patchText", "patch_text", "PatchText", "raw_patch", "patch"],
  toolRoles: DEVIN_TOOL_ROLES,
}

const DEVIN_PERMISSION_SPELLINGS = permissionSpellingsOf(DEVIN_SPELLINGS)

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

const extractDevinMcpCall = (call: ForeignToolCall): McpCallEvidence => {
  const input = asInputRecord(call.rawInput)
  const metaRec = asPlainRecord(call._meta)
  const nativeRole = call.name !== undefined && Object.hasOwn(DEVIN_TOOL_ROLES, call.name)
    ? DEVIN_TOOL_ROLES[call.name]
    : undefined
  const structured = parseStructuredMcpOperands(input)
  if (nativeRole !== undefined) {
    return structured.kind === "none"
      ? { kind: "none" }
      : { kind: "conflict", reason: "native-role-shadowing" }
  }
  const routeUri = parseMcpRouteUriEvidence(input, metaRec)
  if (call.name === "mcp_list_tools") {
    if (structured.kind === "conflict") return { kind: "conflict", reason: "conflicting-list-tools-server" }
    const serverName = input === undefined ? undefined : firstNonBlank(input, ["server_name"])
    if (serverName === undefined) return { kind: "none" }
    if (
      (structured.kind === "found" || structured.kind === "partial") &&
      structured.server !== undefined &&
      structured.server !== serverName
    ) {
      return { kind: "conflict", reason: "conflicting-list-tools-server" }
    }
    return buildMcpCallEvidence({
      kind: "list-tools",
      server: serverName,
      tool: "mcp_list_tools",
      routeUri,
      source: "wrapper",
    })
  }
  if (structured.kind === "conflict") return { kind: "conflict", reason: "conflicting-structured-mcp-operands" }
  const isMcpEvent = metaRec?.["cognition.ai/eventType"] === "mcp_tool_call"
  const metaStructured = isMcpEvent ? parseStructuredMcpOperands(metaRec) : { kind: "none" as const }
  if (metaStructured.kind === "conflict") return { kind: "conflict", reason: "conflicting-meta-mcp-operands" }
  const prefixed = parseDoubleUnderscoreMcpName(call.name)

  const servers = new Set<string>()
  const tools = new Set<string>()
  if (prefixed !== undefined) {
    servers.add(prefixed.server)
    tools.add(prefixed.tool)
  }
  for (const operand of [structured, metaStructured]) {
    if (operand.kind === "found") {
      servers.add(operand.server)
      tools.add(operand.tool)
    } else if (operand.kind === "partial") {
      if (operand.server !== undefined) servers.add(operand.server)
      if (operand.tool !== undefined) tools.add(operand.tool)
    }
  }
  if (servers.size > 1 || tools.size > 1) {
    return { kind: "conflict", reason: "conflicting-devin-mcp-operands" }
  }
  if (prefixed !== undefined) {
    return buildMcpCallEvidence({
      server: prefixed.server,
      tool: prefixed.tool,
      routeUri,
      source: "name",
    })
  }
  if (servers.size === 1 && tools.size === 1) {
    const [server] = servers
    const [tool] = tools
    if (server !== undefined && tool !== undefined) {
      return buildMcpCallEvidence({
        server,
        tool,
        routeUri,
        source: structured.kind === "found" ? "structured" : "meta",
      })
    }
  }
  return { kind: "none" }
}

const enrichDevinFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const parsedMcp = extractDevinMcpCall(call)
  const mcpEnriched: ForeignToolFacts = (() => {
    if (parsedMcp.kind === "conflict") {
      const { mcpServer: _dropS, mcpTool: _dropT, ...cleanBase } = base
      return cleanBase
    }
    if (parsedMcp.kind === "tool-call") {
      return {
        ...base,
        mcpServer: parsedMcp.server,
        mcpTool: parsedMcp.tool,
      }
    }
    return base
  })()
  const input = asInputRecord(call.rawInput)
  if (input === undefined) return mcpEnriched
  if (call.name === "get_output" || call.name === "kill_shell" || call.name === "write_to_process") {
    const target = firstNonBlank(input, ["shell_id", "shellId", "terminal_id", "terminalId", "id"])
    return target === undefined || mcpEnriched.observationTarget !== undefined ? mcpEnriched : { ...mcpEnriched, observationTarget: target }
  }
  if (call.name === "read_subagent") {
    const target = firstNonBlank(input, ["agent_id", "agentId", "id"])
    return target === undefined || mcpEnriched.observationTarget !== undefined ? mcpEnriched : { ...mcpEnriched, observationTarget: target }
  }
  if (call.name === "todo_write" || call.name === "update_plan") {
    const list = decodeChecklistItems(input.todos ?? input.plan, "todos")
    if (list === undefined) return mcpEnriched
    return { ...mcpEnriched, observationTarget: mcpEnriched.observationTarget ?? list.target, planText: mcpEnriched.planText ?? list.planText }
  }
  if (call.name === "ask_user_question") {
    const target = decodeQuestionsTarget(input.questions)
    return target === undefined || mcpEnriched.observationTarget !== undefined ? mcpEnriched : { ...mcpEnriched, observationTarget: target }
  }
  if (call.name === "write_plan") {
    const target = firstNonBlank(input, ["title", "summary"])
    return target === undefined || mcpEnriched.observationTarget !== undefined ? mcpEnriched : { ...mcpEnriched, observationTarget: target }
  }
  if (call.name === "mcp_read_resource") {
    const target = firstNonBlank(input, ["resource_uri", "uri"])
    return target === undefined || mcpEnriched.observationTarget !== undefined ? mcpEnriched : { ...mcpEnriched, observationTarget: target }
  }
  if (call.name === "skill") {
    if (
      nonBlankString(input.skill) === undefined &&
      nonBlankString(input.id) === undefined &&
      (input.command === "search" || nonBlankString(input.search) !== undefined)
    ) {
      const kw = asJsonArray(input.keywords)?.filter((item): item is string => typeof item === "string" && item.trim() !== "")
      const searchQuery = nonBlankString(input.search)
      const target = mcpEnriched.path ?? searchQuery ?? (kw !== undefined && kw.length > 0 ? kw.join(", ") : firstNonBlank(input, ["source"]))
      const { command: _dropSearchCmd, toolRole: _dropSkillRole, options: rawOpts, ...rest } = mcpEnriched
      const { skill: _dropSkillOpt, ...keptOpts } = rawOpts ?? {}
      return {
        ...rest,
        ...(Object.keys(keptOpts).length === 0 ? {} : { options: keptOpts }),
        ...(target === undefined ? {} : { observationTarget: rest.observationTarget ?? target }),
        ...(searchQuery === undefined ? {} : { query: rest.query ?? searchQuery }),
      }
    }
    if (mcpEnriched.options?.id === undefined) {
      const skillName = firstNonBlank(input, ["name"])
      if (skillName !== undefined) {
        return { ...mcpEnriched, toolRole: "skill", options: { ...(mcpEnriched.options ?? {}), id: skillName } }
      }
    }
  }
  if (call.name !== "run_subagent") return mcpEnriched
  const subagentType = mcpEnriched.options?.subagentType ?? firstNonBlank(input, ["profile"])
  const description = mcpEnriched.options?.description ?? firstNonBlank(input, ["title"])
  const prompt = mcpEnriched.options?.prompt ?? firstNonBlank(input, ["task"])
  const background = mcpEnriched.options?.background ?? asBoolean(input.is_background)
  const subagentChildId = mcpEnriched.subagentChildId ?? firstNonBlank(input, ["resume"])
  if (
    subagentType === mcpEnriched.options?.subagentType &&
    description === mcpEnriched.options?.description &&
    prompt === mcpEnriched.options?.prompt &&
    background === mcpEnriched.options?.background &&
    subagentChildId === mcpEnriched.subagentChildId
  ) {
    return mcpEnriched
  }
  const options: ForeignToolOptions = {
    ...(mcpEnriched.options ?? {}),
    ...(subagentType === undefined ? {} : { subagentType }),
    ...(description === undefined ? {} : { description }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(background === undefined ? {} : { background }),
  }
  return { ...mcpEnriched, ...(subagentChildId === undefined ? {} : { subagentChildId }), options }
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
    sessionId: asString(rec.sessionId),
    cause: asString(rec.cause),
    stats: stats ? {
      toolCalls: asNumber(stats.toolCalls), filesChanged: asNumber(stats.filesChanged), commandsRun: asNumber(stats.commandsRun),
      inputTokens: asNumber(stats.inputTokens), outputTokens: asNumber(stats.outputTokens), ttftMs: asNumber(stats.ttftMs),
      tokensPerSec: asNumber(stats.tokensPerSec), totalTimeMs: asNumber(stats.totalTimeMs),
      requestId: asString(stats.requestId), modelLabel: asString(stats.modelLabel), dimensions: toDimensions(stats.responseDimensions),
    } : undefined,
  }
}

const devinKindClass = (kind: string): FailureClass | undefined => {
  const normalized = kind.replace(/[^a-z0-9]/gi, "").toLowerCase()
  if (/^(quotaexhausted|resourceexhausted|subscriptionlimitreached)$/.test(normalized)) return "quota"
  if (/^(serverrefusal|serversiderefusal|serverrefused|requestrefused|requestrefusal|refusal|refused|contentfilter)$/.test(normalized)) {
    return "refusal"
  }
  if (/^(unauthenticated|authflowerror|authexpired|expiredauthentication|credentialsexpired|authrequired)$/.test(normalized)) {
    return "auth"
  }
  if (/^(permissiondenied|invalidrequest|unsupportedrequest|unsupportedpolicy|unsupportedoperation)$/.test(normalized)) {
    return "invalid"
  }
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

export const devinDialect: WireDialect = {
  id: "devin",
  displayName: "Devin",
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
  toolRole: (name) => (Object.hasOwn(DEVIN_TOOL_ROLES, name) ? DEVIN_TOOL_ROLES[name] : undefined),
  permissionSpellings: DEVIN_PERMISSION_SPELLINGS,
  extractMcpCall: extractDevinMcpCall,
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
  denialText: () => undefined,
}
