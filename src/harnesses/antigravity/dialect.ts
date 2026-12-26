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
  type DialectPermissionRequest,
  type ErrorRefinement,
  type FactSpellings,
  type ForeignToolCall,
  type ForeignToolFacts,
  type ForeignToolOptions,
  type SessionVendorCatalogDecode,
  type WireDialect,
} from "../../wire-dialect-core"
import {
  BRIDGE_MCP_SERVER_ALIASES,
  BRIDGE_MCP_SERVER_NAME,
  buildMcpCallEvidence,
  parseMcpRouteUriEvidence,
  parsePrefixedUnderscoreMcpName,
  parseStructuredMcpOperands,
  STANDARD_MCP_SERVER_KEYS,
  STANDARD_MCP_TOOL_KEYS,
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
  formatMultiEditPlanText,
  nonBlankString,
  opt,
} from "../../wire-dialect-output"

const ANTIGRAVITY_SPELLINGS: FactSpellings = {
  command: ["command", "command_line", "commandLine", "CommandLine", "Command"],
  workdir: ["workdir", "cwd", "working_dir", "workingDir", "WorkingDir", "working_directory", "workingDirectory", "WorkingDirectory", "Cwd"],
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
  mcpServer: STANDARD_SPELLINGS.mcpServer,
  mcpTool: STANDARD_SPELLINGS.mcpTool,
  subagentChildId: ["conversationId", ...STANDARD_SPELLINGS.subagentChildId],
  recipient: ["recipient", "Recipient"],
  timeout: [...STANDARD_SPELLINGS.timeout, "WaitMsBeforeAsync"],
  background: ["background", "IsDaemon", "RunPersistent"],
  subagentType: ["agent", "TypeName", "typeName"],
  description: ["description", "Description"],
  prompt: ["prompt", "Prompt"],
  model: ["model", "Model"],
  toolRoles: {
    read_file: "read", view_file: "read", write_file: "write", create_file: "write", write_to_file: "write",
    edit_file: "edit", replace_file_content: "edit", multi_replace_file_content: "edit",
    run_command: "shell", grep_search: "grep", find_by_name: "glob", list_dir: "list",
    read_url_content: "webfetch", search_web: "websearch",
    invoke_subagent: "subagent", run_workflow: "subagent", swarm: "subagent", skill: "skill",
  },
}

const CAPACITY_REASON_TOKENS = ["MODEL_CAPACITY_EXHAUSTED", "OVERLOADED_TOO_MANY_RETRIES_PER_REQUEST", "PREFILL_QUEUE_OVERLOADED"] as const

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
  if (hasCapacityReasonToken(combined)) {
    return { ...base, retryable: false, failureClass: "unknown" }
  }
  if (ANTIGRAVITY_QUOTA_TOKEN_RE.test(combined) || ANTIGRAVITY_QUOTA_PHRASE_RE.test(combined)) {
    return { ...base, retryable: false, failureClass: "quota" }
  }
  return base
}

const capacityFailureClass = (output: string | undefined): "capacity" | undefined =>
  output !== undefined && hasCapacityReasonToken(output) ? "capacity" : undefined

const antigravityToolFacts = toolFactsFor(ANTIGRAVITY_SPELLINGS, false)
const antigravityParseToolCall = parseToolCallFor(ANTIGRAVITY_SPELLINGS, false)
const ANTIGRAVITY_PERMISSION_SPELLINGS = permissionSpellingsOf(ANTIGRAVITY_SPELLINGS, {
  path: [...ANTIGRAVITY_SPELLINGS.path, "target_file", "targetFile", "search_path", "search_directory", "directory_path", "directory", "Directory", "dir"],
  paths: ["paths", "Paths"],
  url: [...ANTIGRAVITY_SPELLINGS.url, "uri", "Uri"],
})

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
  return {
    ...existing,
    description: desc,
    ...(existing?.subagentType === undefined && types.size === 1 ? { subagentType: [...types][0] } : {}),
  }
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

const ANTIGRAVITY_MCP_WRAPPER_SERVER_KEYS: readonly string[] = [...STANDARD_MCP_SERVER_KEYS, "server", "Server"]
const ANTIGRAVITY_MCP_WRAPPER_TOOL_KEYS: readonly string[] = [...STANDARD_MCP_TOOL_KEYS, "tool", "Tool"]
const AGY_BRIDGE_SERVER_ALIAS_RE = /^opencode[-_]bridge_[0-9a-f]{8,16}$/i
const AGY_PREFIXED_BRIDGE_CALL_RE = /^mcp_(opencode[-_]bridge_[0-9a-f]{8,16})_(.+)$/i

const normalizeAgyServerToken = (
  raw: string,
): { readonly server: string; readonly rawServer?: string } =>
  AGY_BRIDGE_SERVER_ALIAS_RE.test(raw)
    ? { server: BRIDGE_MCP_SERVER_NAME, rawServer: raw }
    : { server: raw }

const parseAgyPrefixedMcpName = (
  name: string | undefined,
): { readonly server: string; readonly rawServer?: string; readonly tool: string } | undefined => {
  if (name === undefined || !name.startsWith("mcp_")) return undefined
  const suffixed = AGY_PREFIXED_BRIDGE_CALL_RE.exec(name)
  if (suffixed !== null) {
    const rawServer = suffixed[1]!
    const tool = suffixed[2]!.trim()
    if (tool === "" || /[\s\p{Cc}]/u.test(tool)) return undefined
    return { server: BRIDGE_MCP_SERVER_NAME, rawServer, tool }
  }
  return parsePrefixedUnderscoreMcpName(name, BRIDGE_MCP_SERVER_ALIASES)
}

const agyServerTokensCompatible = (
  a: { readonly server: string; readonly rawServer?: string },
  b: { readonly server: string; readonly rawServer?: string },
): boolean => {
  if (a.rawServer !== undefined && b.rawServer !== undefined) {
    return a.rawServer.toLowerCase().replaceAll("-", "_") === b.rawServer.toLowerCase().replaceAll("-", "_")
  }
  return a.server.replaceAll("-", "_") === b.server.replaceAll("-", "_")
}

const extractAntigravityMcpCall = (call: ForeignToolCall): McpCallEvidence => {
  const input = asInputRecord(call.rawInput)
  const metaRec = asPlainRecord(call._meta)
  const isWrapper = call.name === "call_mcp_tool"
  const structured = parseStructuredMcpOperands(
    input,
    isWrapper ? ANTIGRAVITY_MCP_WRAPPER_SERVER_KEYS : STANDARD_MCP_SERVER_KEYS,
    isWrapper ? ANTIGRAVITY_MCP_WRAPPER_TOOL_KEYS : STANDARD_MCP_TOOL_KEYS,
  )
  const nativeRole =
    call.name !== undefined &&
    ANTIGRAVITY_SPELLINGS.toolRoles !== undefined &&
    Object.hasOwn(ANTIGRAVITY_SPELLINGS.toolRoles, call.name)
      ? ANTIGRAVITY_SPELLINGS.toolRoles[call.name]
      : undefined
  if (nativeRole !== undefined) {
    return structured.kind === "none"
      ? { kind: "none" }
      : { kind: "conflict", reason: "native-role-shadowing" }
  }
  if (structured.kind === "conflict") return { kind: "conflict", reason: "conflicting-structured-mcp-operands" }
  const routeUri = parseMcpRouteUriEvidence(input, metaRec)
  const prefixed = parseAgyPrefixedMcpName(call.name)

  if (structured.kind === "found") {
    const normStruct = normalizeAgyServerToken(structured.server)
    if (call.name !== undefined && call.name.startsWith("mcp_")) {
      const rawServerToken = normStruct.rawServer ?? normStruct.server
      const exactMatch =
        call.name === `mcp_${rawServerToken}_${structured.tool}` ||
        call.name === `mcp_${rawServerToken.replaceAll("-", "_")}_${structured.tool}`
      const compatiblePrefixed =
        prefixed !== undefined &&
        agyServerTokensCompatible(prefixed, normStruct) &&
        prefixed.tool === structured.tool
      if (!exactMatch && !compatiblePrefixed) {
        return { kind: "conflict", reason: "conflicting-prefixed-and-structured-mcp" }
      }
    }
    const rawServer = normStruct.rawServer ?? prefixed?.rawServer
    return buildMcpCallEvidence({
      server: normStruct.server,
      ...(rawServer === undefined ? {} : { rawServer }),
      tool: structured.tool,
      routeUri,
      source: isWrapper ? "wrapper" : "structured",
    })
  }

  if (structured.kind === "partial" && prefixed !== undefined) {
    if (structured.server !== undefined) {
      const normStruct = normalizeAgyServerToken(structured.server)
      const serverMatches =
        agyServerTokensCompatible(prefixed, normStruct) ||
        call.name?.startsWith(`mcp_${structured.server}_`) === true ||
        call.name?.startsWith(`mcp_${structured.server.replaceAll("-", "_")}_`) === true
      if (!serverMatches) return { kind: "conflict", reason: "conflicting-partial-mcp-server" }
      if (structured.tool !== undefined && prefixed.tool !== structured.tool) {
        return { kind: "conflict", reason: "conflicting-partial-mcp-tool" }
      }
      const rawServer = prefixed.rawServer ?? normStruct.rawServer
      return buildMcpCallEvidence({
        server: prefixed.server,
        ...(rawServer === undefined ? {} : { rawServer }),
        tool: prefixed.tool,
        routeUri,
        source: "name",
      })
    }
    if (structured.tool !== undefined && prefixed.tool !== structured.tool) {
      return { kind: "conflict", reason: "conflicting-partial-mcp-tool" }
    }
  }

  if (prefixed !== undefined) {
    return buildMcpCallEvidence({
      server: prefixed.server,
      ...(prefixed.rawServer === undefined ? {} : { rawServer: prefixed.rawServer }),
      tool: prefixed.tool,
      routeUri,
      source: "name",
    })
  }
  return { kind: "none" }
}

const enrichAntigravityFacts = (call: ForeignToolCall, base: ForeignToolFacts): ForeignToolFacts => {
  const input = asInputRecord(call.rawInput)
  let pattern = base.pattern
  let options = base.options
  let observationTarget = base.observationTarget
  let planText = base.planText
  let editHunkCount = base.editHunkCount
  let mcpServer = base.mcpServer
  let mcpTool = base.mcpTool
  if (base.toolRole === undefined) {
    const parsedMcp = extractAntigravityMcpCall(call)
    if (parsedMcp.kind === "conflict") {
      mcpServer = undefined
      mcpTool = undefined
    } else if (parsedMcp.kind === "tool-call") {
      mcpServer = parsedMcp.server
      mcpTool = parsedMcp.tool
    }
  }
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
    mcpServer === base.mcpServer &&
    mcpTool === base.mcpTool &&
    failureClass === undefined
  ) {
    return base
  }
  const { mcpServer: _dropMcpServer, mcpTool: _dropMcpTool, ...restBase } = base
  return {
    ...restBase,
    ...(mcpServer === undefined ? {} : { mcpServer }),
    ...(mcpTool === undefined ? {} : { mcpTool }),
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
  if (tc.locations !== undefined && tc.locations !== null && (!Array.isArray(tc.locations) || tc.locations.length > 0)) return false
  if (tc.content !== undefined && tc.content !== null && (!Array.isArray(tc.content) || tc.content.length > 0)) return false
  if (tc.rawInput !== undefined && tc.rawInput !== null) {
    const parsed = antigravityParseToolCall({ kind: tc.kind, title: tc.title, rawInput: tc.rawInput, locations: tc.locations })
    if (!parsed.ok || parsed.paths.length > 0 || parsed.facts.path !== undefined || parsed.facts.workdir !== undefined || parsed.facts.command !== undefined || parsed.facts.url !== undefined) return false
    const rawRec = asInputRecord(tc.rawInput)
    if (rawRec === undefined || ANTIGRAVITY_OPERAND_KEYS.some((key) => rawRec[key] !== undefined && rawRec[key] !== null)) return false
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

export const antigravityDialect: WireDialect = {
  id: "antigravity",
  displayName: "Antigravity",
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
    const hasConflict = topId.kind === "conflict" || startedId.kind === "conflict" || completedId.kind === "conflict" || resolvedIds.size > 1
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
            ...opt("title", asString(started.title)),
            ...opt("task", asString(started.task)),
            ...opt("profile", firstNonBlank(started, ["profile", "typeName", "TypeName", "agent"])),
            ...opt("model", asString(started.model)),
            ...opt("isBackground", asBoolean(started.isBackground)),
          },
        }
        : {}),
      ...(!hasConflict && completedValid
        ? { subagentCompleted: { agentId: completedId.value, success: completedSuccess, ...opt("summary", asString(completed.summary)) } }
        : {}),
      ...(parent !== undefined && parent !== "root" ? { subagentParent: parent } : {}),
    }
  },
  sessionVendorCatalog: decodeAntigravityVendorCatalog,
  acceptsUnadvertisedHttpMcp: true,
  escapeSlashCommands: true,
  syntheticMcpInputKeys: ["toolSummary", "toolAction"],
  toolRole: (name) =>
    ANTIGRAVITY_SPELLINGS.toolRoles !== undefined && Object.hasOwn(ANTIGRAVITY_SPELLINGS.toolRoles, name)
      ? ANTIGRAVITY_SPELLINGS.toolRoles[name]
      : undefined,
  sessionSystemPromptMeta: (systemPrompt) => ({ antigravity: { systemPrompt: { append: systemPrompt } } }),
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
    return warning === undefined ? undefined : {
      securityWarning: {
        severity: asString(warning.severity), risk: asString(warning.risk),
        title: asString(warning.title), message: asString(warning.message),
      },
    }
  },
  permissionSpellings: ANTIGRAVITY_PERMISSION_SPELLINGS,
  extractMcpCall: extractAntigravityMcpCall,
  toolFacts: (call) => enrichAntigravityFacts(call, antigravityToolFacts(call)),
  parseToolCall: (call) => {
    const res = antigravityParseToolCall(call)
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
