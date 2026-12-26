import type { SessionVendorCatalog } from "./core/catalog-types"
import type { ForeignPermissionSpellings } from "./core/permission-action"
import { hasPatchHeaders } from "./core/permission-patch"
import { asPlainRecord as asRecord } from "./protocol/plain-record"
import {
  extractStandardMcpCall,
  parseStructuredMcpOperands,
  STANDARD_MCP_SERVER_KEYS,
  STANDARD_MCP_TOOL_KEYS,
  type McpCallEvidence,
  type McpCallEvidenceSource,
  type RouteUriEvidence,
} from "./wire-dialect-mcp"
import { asInputRecord, extractStructuredRawOutput, firstNonBlank, opt } from "./wire-dialect-output"

export type { McpCallEvidence, McpCallEvidenceSource, RouteUriEvidence }

export type WireJsonValue = null | string | number | boolean | WireJsonValue[] | { [key: string]: WireJsonValue }
export type WireJsonObject = { [key: string]: WireJsonValue }
export type FailureClass = "auth" | "quota" | "refusal" | "invalid" | "retryable" | "unknown"
export const TERMINAL_FAILURE_CLASSES: ReadonlySet<FailureClass> = new Set(["auth", "quota", "refusal", "invalid"])

export { asRecord }
export const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
export const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined
export const asBoolean = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined)

export type AcpAuthStatusState = "authenticated" | "unauthenticated" | "not_required" | "unknown"
export interface AcpAuthStatusAccount {
  readonly id?: string
  readonly email?: string
  readonly name?: string
  readonly authenticated?: boolean
}
export interface AcpAuthStatusObservation {
  readonly state: AcpAuthStatusState
  readonly source: string
  readonly accounts?: readonly AcpAuthStatusAccount[]
}
export interface ModelContextLimit { readonly modelId: string; readonly tokens: number }
export interface TerminalExit { readonly terminalId?: string; readonly exitCode?: number; readonly signal?: number | null }
export interface SubagentStarted {
  readonly agentId?: string
  readonly title?: string
  readonly task?: string
  readonly profile?: string
  readonly model?: string
  readonly isBackground?: boolean
}
export interface SubagentCompleted { readonly agentId?: string; readonly success?: boolean; readonly summary?: string }
export interface UsageDimension {
  readonly uid?: string
  readonly group?: string
  readonly label: string
  readonly value: number | string
  readonly prefix?: string
  readonly tail?: string
  readonly pluralTail?: string
}
export interface TokenUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
  readonly reasoningTokens?: number
}

const tokenCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined

export const decodeTokenUsage = (raw: unknown): TokenUsage => {
  const usage = asRecord(raw)
  return {
    ...opt("inputTokens", tokenCount(usage?.inputTokens ?? usage?.input_tokens)),
    ...opt("outputTokens", tokenCount(usage?.outputTokens ?? usage?.output_tokens)),
    ...opt("cachedReadTokens", tokenCount(usage?.cachedReadTokens ?? usage?.cached_read_tokens ?? usage?.cache_read_input_tokens)),
    ...opt("cachedWriteTokens", tokenCount(usage?.cachedWriteTokens ?? usage?.cached_write_tokens ?? usage?.cache_creation_input_tokens)),
    ...opt("reasoningTokens", tokenCount(usage?.reasoningTokens ?? usage?.thoughtTokens ?? usage?.reasoning_tokens ?? usage?.thought_tokens)),
  }
}

export interface UpdateMeta extends TokenUsage {
  readonly toolName?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly canceled?: boolean
  readonly commandNames?: readonly string[]
  readonly terminalExit?: TerminalExit
  readonly subagentId?: string
  readonly subagentIdConflict?: boolean
  readonly subagentStarted?: SubagentStarted
  readonly subagentCompleted?: SubagentCompleted
  readonly subagentParent?: string
  readonly creditCost?: number
  readonly acuCost?: number
  readonly dimensions?: readonly UsageDimension[]
  readonly subagentAsync?: boolean
  readonly subagentPaused?: boolean
  readonly subagentSessionId?: string
  readonly subagentToolCallId?: string
  readonly compactionCompleted?: boolean
}

export interface TurnStats {
  readonly sessionId?: string
  readonly turnClientMessageId?: string
  readonly turnRequestId?: string
  readonly dimensions?: readonly UsageDimension[]
}

export interface AgentStopped {
  readonly sessionId?: string
  readonly cause?: string
  readonly stats?: {
    readonly toolCalls?: number
    readonly filesChanged?: number
    readonly commandsRun?: number
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly ttftMs?: number
    readonly tokensPerSec?: number
    readonly totalTimeMs?: number
    readonly requestId?: string
    readonly modelLabel?: string
    readonly dimensions?: readonly UsageDimension[]
  }
}

export interface OutputLine { readonly channel?: string; readonly level?: string; readonly message?: string; readonly sessionId?: string }
export type WireObservation =
  | { readonly type: "turnStats"; readonly stats: TurnStats }
  | { readonly type: "agentStopped"; readonly stop: AgentStopped }
  | { readonly type: "output"; readonly line: OutputLine }
export interface ErrorRefinement {
  readonly contextOverflowTokens?: number
  readonly rawKind?: string
  readonly userMessage?: string
  readonly lockHolderPid?: number
  readonly retryable?: boolean
  readonly failureClass?: FailureClass
  readonly loadFailure?: "not-found"
}
export interface SecurityWarning { readonly severity?: string; readonly risk?: string; readonly title?: string; readonly message?: string }
export interface PermissionOptionWireMeta { readonly securityWarning?: SecurityWarning }
export type { SessionVendorCatalog }
export type SessionVendorCatalogDecode =
  | { readonly kind: "absent" }
  | { readonly kind: "malformed" }
  | { readonly kind: "catalog"; readonly catalog: SessionVendorCatalog }

export interface DialectPermissionRequest {
  readonly sessionId?: string
  readonly toolCall?: {
    readonly toolCallId?: string
    readonly name?: string
    readonly title?: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly locations?: ReadonlyArray<unknown>
    readonly content?: ReadonlyArray<unknown> | null
    readonly _meta?: unknown
  }
  readonly options?: ReadonlyArray<{
    readonly optionId?: string
    readonly id?: string
    readonly kind?: string
    readonly name?: string
  }>
}

export interface WireDialect {
  readonly id: string
  readonly displayName: string
  readonly defaultSpawnEnv?: Readonly<Record<string, string>>
  readonly neverPromptedLoad32602Fallback?: boolean
  readonly isClarificationInteractionRequest?: (req: DialectPermissionRequest) => boolean
  readonly updateMeta?: (update: unknown) => UpdateMeta
  readonly sessionVendorCatalog?: (result: Readonly<Record<string, unknown>>) => SessionVendorCatalogDecode
  readonly sessionModelContextLimits?: (result: Readonly<Record<string, unknown>>) => readonly ModelContextLimit[] | undefined
  readonly notification?: (method: string, params: unknown) => WireObservation | undefined
  readonly authStatusAliases?: readonly string[]
  readonly decodeAuthStatus?: (method: string, params: unknown) => AcpAuthStatusObservation | undefined
  readonly detectAssistantAuthFailure?: (input: {
    readonly assistantText: string
    readonly stopReason: string | undefined
    readonly hasToolCalls: boolean
    readonly hasReasoning: boolean
  }) => string | undefined
  readonly errorData?: (data: Readonly<Record<string, unknown>>) => ErrorRefinement
  readonly refineError?: (input: {
    readonly code: number
    readonly message: string
    readonly data?: Readonly<Record<string, unknown>>
  }) => ErrorRefinement
  readonly isQuotaStopReason?: (stopReason: string) => boolean
  readonly permissionOptionMeta?: (meta: Readonly<Record<string, unknown>>) => PermissionOptionWireMeta | undefined
  readonly permissionSpellings?: ForeignPermissionSpellings
  readonly extractMcpCall: (call: ForeignToolCall) => McpCallEvidence
  readonly canonicalizeMcpRawInput?: (rawInput: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>
  readonly toolFacts?: (call: ForeignToolCall) => ForeignToolFacts
  readonly parseToolCall?: (call: ForeignToolCall) => ForeignToolCallParseResult
  readonly toolRole?: (name: string) => ForeignToolRole | undefined
  readonly subagentCardOperands?: (name: string) => "full" | "background-only" | "description-only" | undefined
  readonly denialText?: (text: string) => string | undefined
  readonly clientCapabilities?: () => {
    readonly subagents?: Readonly<Record<string, unknown>>
    readonly meta?: Readonly<Record<string, unknown>>
  }
  readonly deferNamelessEditObservation?: boolean
  readonly acceptsUnadvertisedHttpMcp?: boolean
  readonly escapeSlashCommands?: boolean
  readonly syntheticMcpInputKeys?: readonly string[]
  readonly sessionSystemPromptMeta?: (systemPrompt: string) => WireJsonObject
  readonly sessionMcpMeta?: (mcpServers: readonly { readonly name: string }[]) => WireJsonObject | undefined
  readonly persistsPreTokenCancelledPrompt?: boolean
}

export type ForeignToolRole =
  | "read" | "write" | "edit" | "patch" | "shell" | "glob" | "grep" | "list"
  | "webfetch" | "websearch" | "skill" | "subagent"

export interface ForeignToolCall {
  readonly name?: string
  readonly kind?: unknown
  readonly title?: unknown
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: unknown
  readonly diffs?: unknown
  readonly content?: unknown
  readonly _meta?: unknown
}

export interface ForeignToolLine {
  readonly offset?: number
  readonly limit?: number
}

export interface ForeignToolOptions {
  readonly timeout?: number
  readonly background?: boolean
  readonly limit?: number
  readonly include?: string
  readonly literal?: boolean
  readonly caseSensitive?: boolean
  readonly hidden?: boolean
  readonly oldString?: string
  readonly newString?: string
  readonly replaceAll?: boolean
  readonly content?: string
  readonly patchText?: string
  readonly id?: string
  readonly skill?: string
  readonly subagentType?: string
  readonly description?: string
  readonly prompt?: string
  readonly model?: string
}

export interface ForeignToolFacts {
  readonly toolRole?: ForeignToolRole
  readonly command?: string
  readonly workdir?: string
  readonly path?: string
  readonly pattern?: string
  readonly query?: string
  readonly url?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly subagentChildId?: string
  readonly subagentIdConflict?: boolean
  readonly recipient?: string
  readonly line?: ForeignToolLine
  readonly output?: string
  readonly planText?: string
  readonly observationTarget?: string
  readonly editHunkCount?: number
  readonly failureClass?: "capacity"
  readonly options?: ForeignToolOptions
}

export type ForeignToolCallParseResult =
  | { readonly ok: true; readonly facts: ForeignToolFacts; readonly paths: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly facts: ForeignToolFacts }

const firstMatching = <T>(
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  match: (value: unknown) => T | undefined,
): T | undefined => {
  for (const key of keys) {
    const matched = match(record[key])
    if (matched !== undefined) return matched
  }
  return undefined
}

const firstString = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined =>
  firstMatching(record, keys, (v) => (typeof v === "string" && v !== "" ? v : undefined))
const firstText = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined =>
  firstMatching(record, keys, asString)
const firstInt = (record: Readonly<Record<string, unknown>>, keys: readonly string[], minimum: number): number | undefined =>
  firstMatching(record, keys, (v) => {
    const n = asNumber(v)
    return n !== undefined && Number.isSafeInteger(n) && n >= minimum ? n : undefined
  })
const firstBoolean = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean | undefined =>
  firstMatching(record, keys, asBoolean)

export interface FactSpellings {
  readonly command: readonly string[]
  readonly workdir: readonly string[]
  readonly path: readonly string[]
  readonly paths?: readonly string[]
  readonly lineStart: readonly string[]
  readonly lineEnd: readonly string[]
  readonly output: readonly string[]
  readonly content: readonly string[]
  readonly oldString: readonly string[]
  readonly newString: readonly string[]
  readonly replaceAll: readonly string[]
  readonly pattern?: readonly string[]
  readonly include?: readonly string[]
  readonly caseInsensitive?: readonly string[]
  readonly limit?: readonly string[]
  readonly patchText?: readonly string[]
  readonly query: readonly string[]
  readonly url: readonly string[]
  readonly mcpServer: readonly string[]
  readonly mcpTool: readonly string[]
  readonly subagentChildId: readonly string[]
  readonly recipient: readonly string[]
  readonly timeout: readonly string[]
  readonly background?: readonly string[]
  readonly subagentType: readonly string[]
  readonly description: readonly string[]
  readonly prompt: readonly string[]
  readonly model: readonly string[]
  readonly toolRoles?: Readonly<Record<string, ForeignToolRole>>
}

export const STANDARD_SPELLINGS: FactSpellings = {
  command: ["command"],
  workdir: ["workdir", "cwd", "working_directory", "workingDirectory"],
  path: ["path", "file_path", "filePath", "directory", "dir"],
  lineStart: ["offset", "start_line", "startLine"],
  lineEnd: ["end_line", "endLine"],
  output: ["output", "text"],
  content: ["content"],
  oldString: ["oldString", "old_string", "OldString"],
  newString: ["newString", "new_string", "NewString"],
  replaceAll: ["replaceAll", "replace_all", "ReplaceAll"],
  query: ["query"],
  url: ["url"],
  mcpServer: STANDARD_MCP_SERVER_KEYS,
  mcpTool: STANDARD_MCP_TOOL_KEYS,
  subagentChildId: ["subagentId", "agentId"],
  recipient: ["recipient"],
  timeout: ["timeout", "timeoutMs", "timeout_ms", "Timeout"],
  subagentType: ["agent", "typeName"],
  description: ["description", "role"],
  prompt: ["prompt"],
  model: ["model"],
}

interface ParsedDiffBlock {
  readonly path: string
  readonly oldText?: string
  readonly newText: string
}

const parseLocationPaths = (raw: unknown): readonly string[] =>
  !Array.isArray(raw)
    ? []
    : raw.flatMap((item) => {
        const path = asString(asRecord(item)?.path)
        return path !== undefined && path.trim() !== "" ? [path] : []
      })

const parseDiffBlocks = (raw: unknown): readonly ParsedDiffBlock[] =>
  !Array.isArray(raw)
    ? []
    : raw.flatMap((item): ParsedDiffBlock[] => {
        const rec = asRecord(item)
        const path = asString(rec?.path)
        const newText = asString(rec?.newText)
        if (!rec || (rec.type !== undefined && rec.type !== "diff") || path === undefined || path.trim() === "" || newText === undefined) {
          return []
        }
        return [{ path, newText, ...opt("oldText", asString(rec.oldText)) }]
      })

const firstIncludeString = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined =>
  firstMatching(record, keys, (value) => {
    if (typeof value === "string" && value !== "") return value
    if (!Array.isArray(value)) return undefined
    const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    return items.length > 0 ? items.join(", ") : undefined
  })

const extractMultiPaths = (record: Readonly<Record<string, unknown>>, keys: readonly string[] | undefined): readonly string[] =>
  (keys ?? []).flatMap((key) => {
    const value = record[key]
    if (typeof value === "string" && value.trim() !== "") return [value]
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : []
  })

const isAbsolutePathLike = (p: string): boolean => p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p)

const resolveUnifiedPath = (
  inputPaths: readonly string[],
  locationPaths: readonly string[],
  diffPaths: readonly string[],
): string | undefined => {
  const all = [...new Set([...inputPaths, ...locationPaths, ...diffPaths])]
  if (all.length === 1) return all[0]
  if (all.length === 0) return undefined
  const uniqueLocs = [...new Set(locationPaths)]
  if (uniqueLocs.length === 1 && diffPaths.length === 0 && isAbsolutePathLike(uniqueLocs[0]!)) {
    const abs = uniqueLocs[0]!.replace(/\\/g, "/")
    const allRelativeEquivalent = inputPaths.length > 0 && inputPaths.every((p) => {
      if (isAbsolutePathLike(p)) return p.replace(/\\/g, "/") === abs
      const norm = p.replace(/\\/g, "/")
      if (norm === ".." || norm.startsWith("../") || norm.includes("/../")) return false
      const tail = norm.replace(/^(?:\.\/)+/, "")
      return tail !== "" && (abs === `/${tail}` || abs.endsWith(`/${tail}`))
    })
    if (allRelativeEquivalent) return uniqueLocs[0]
  }
  return undefined
}

const isPatchToolCall = (
  call: ForeignToolCall, toolRole: ForeignToolRole | undefined, input: Readonly<Record<string, unknown>>,
  spellings: FactSpellings, barePatchText?: string,
): boolean => {
  if (toolRole === "patch" || call.name === "apply_patch") return true
  if (call.kind !== "edit") return false
  if (firstString(input, spellings.path) !== undefined || extractMultiPaths(input, spellings.paths).length > 0) return false
  if (barePatchText !== undefined && hasPatchHeaders(barePatchText)) return true
  return (spellings.patchText ?? PATCH_TEXT_KEYS).some((key) => typeof input[key] === "string" && hasPatchHeaders(input[key]))
}

const factOptions = (
  input: Readonly<Record<string, unknown>>,
  spellings: FactSpellings,
  singleDiff: ParsedDiffBlock | undefined,
  allowDiffWriteContent: boolean,
  barePatchText: string | undefined,
  toolRole: ForeignToolRole | undefined,
  isPatchTool: boolean,
): ForeignToolOptions | undefined => {
  const explicitCase = firstBoolean(input, ["caseSensitive", "case_sensitive", "CaseSensitive"])
  const ci = spellings.caseInsensitive === undefined ? undefined : firstBoolean(input, spellings.caseInsensitive)
  const inputOldString = firstText(input, spellings.oldString)
  const inputNewString = firstText(input, spellings.newString)
  const useDiffReplacement = inputOldString === undefined && inputNewString === undefined && singleDiff?.oldText !== undefined
  const content =
    firstText(input, spellings.content) ??
    (allowDiffWriteContent && inputOldString === undefined && inputNewString === undefined && singleDiff !== undefined && singleDiff.oldText === undefined
      ? singleDiff.newText
      : undefined)
  const options: ForeignToolOptions = {
    ...opt("timeout", firstInt(input, spellings.timeout, 0)),
    ...opt("background", firstBoolean(input, spellings.background ?? ["background"])),
    ...opt("limit", firstInt(input, spellings.limit ?? ["limit"], 1)),
    ...opt("include", firstIncludeString(input, spellings.include ?? ["include"])),
    ...opt("literal", firstBoolean(input, ["literal"])),
    ...opt("caseSensitive", explicitCase ?? (ci === undefined ? undefined : !ci)),
    ...opt("hidden", firstBoolean(input, ["hidden"])),
    ...opt("oldString", useDiffReplacement ? singleDiff.oldText : inputOldString),
    ...opt("newString", useDiffReplacement ? singleDiff.newText : inputNewString),
    ...opt("replaceAll", firstBoolean(input, spellings.replaceAll)),
    ...opt("content", content),
    ...opt("patchText", isPatchTool ? (firstText(input, spellings.patchText ?? PATCH_TEXT_KEYS) ?? barePatchText) : undefined),
    ...opt("id", firstString(input, ["id"])),
    ...opt("skill", firstString(input, ["skill"]) ?? (toolRole === "skill" ? firstString(input, ["name", "id", "search", "query"]) : undefined)),
    ...opt("subagentType", firstString(input, spellings.subagentType)),
    ...opt("description", firstString(input, spellings.description)),
    ...opt("prompt", firstString(input, spellings.prompt)),
    ...opt("model", firstString(input, spellings.model)),
  }
  return Object.keys(options).length === 0 ? undefined : options
}

const lineWindow = (input: Readonly<Record<string, unknown>>, spellings: FactSpellings): ForeignToolLine | undefined => {
  const offset = firstInt(input, spellings.lineStart, 0)
  const end = firstInt(input, spellings.lineEnd, 1)
  if (offset === undefined && end === undefined) return undefined
  const base = offset ?? 1
  return { ...opt("offset", offset), ...opt("limit", end !== undefined && end >= base ? end - base + 1 : undefined) }
}

const toolRoleOf = (spellings: FactSpellings, name: string | undefined): ForeignToolRole | undefined =>
  name !== undefined && spellings.toolRoles !== undefined && Object.hasOwn(spellings.toolRoles, name)
    ? spellings.toolRoles[name]
    : undefined

export const toolFactsFor = (spellings: FactSpellings, queryAsPattern: boolean) =>
  (call: ForeignToolCall): ForeignToolFacts => {
    const decodedInput = asInputRecord(call.rawInput)
    const input = decodedInput ?? {}
    const toolRole = toolRoleOf(spellings, call.name)
    const explicitPatchTool = toolRole === "patch" || call.name === "apply_patch"
    const barePatchText =
      decodedInput === undefined && typeof call.rawInput === "string" && call.rawInput.trim() !== "" &&
      (explicitPatchTool || (call.kind === "edit" && hasPatchHeaders(call.rawInput)))
        ? call.rawInput
        : undefined
    const isPatchTool = isPatchToolCall(call, toolRole, input, spellings, barePatchText)
    const inputPath = firstString(input, spellings.path)
    const allInputPaths = [...(inputPath === undefined ? [] : [inputPath]), ...extractMultiPaths(input, spellings.paths)]
    const parsedDiffs = parseDiffBlocks(call.diffs)
    const path = resolveUnifiedPath(allInputPaths, parseLocationPaths(call.locations), parsedDiffs.map((diff) => diff.path))
    const singleDiff = path !== undefined && parsedDiffs.length === 1 ? parsedDiffs[0] : undefined
    const allowDiffWriteContent =
      toolRole === "write" || toolRole === "edit" || call.name === "write" || call.name === "edit" || call.kind === "edit"
    const query = firstString(input, spellings.query)
    const pattern = firstString(input, spellings.pattern ?? ["pattern"]) ?? (queryAsPattern && call.name === "grep" ? query : undefined)
    const outputRecord = asRecord(call.rawOutput)
    const subagentIds = outputRecord === undefined
      ? []
      : [...new Set(spellings.subagentChildId.flatMap((key) => {
          const val = outputRecord[key]
          return typeof val === "string" && val.trim() !== "" ? [val.trim()] : []
        }))]
    return {
      ...opt("toolRole", toolRole),
      ...opt("command", firstString(input, spellings.command)),
      ...opt("workdir", firstString(input, spellings.workdir)),
      ...opt("path", path),
      ...opt("pattern", pattern),
      ...opt("query", query),
      ...opt("url", firstNonBlank(input, spellings.url)),
      ...opt("mcpServer", firstNonBlank(input, spellings.mcpServer)),
      ...opt("mcpTool", firstNonBlank(input, spellings.mcpTool)),
      ...opt("subagentChildId", subagentIds.length === 1 ? subagentIds[0] : undefined),
      ...(subagentIds.length > 1 ? { subagentIdConflict: true } : {}),
      ...opt("recipient", firstString(input, spellings.recipient)),
      ...opt("line", lineWindow(input, spellings)),
      ...opt("output", extractStructuredRawOutput(call.rawOutput, spellings.output)),
      ...opt("options", factOptions(input, spellings, singleDiff, allowDiffWriteContent, barePatchText, toolRole, isPatchTool)),
    }
  }

const CTRL_CHAR_RE = /[\p{Cc}]/u
const CMD_CTRL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F]/u
const PATCH_TEXT_KEYS = ["patchText", "patch_text", "PatchText", "patch"] as const
const BASELINE_PATH_KEYS = ["target_file", "targetFile", "absolute_path", "notebook_path", "directory", "dir"] as const
const BASELINE_PATHS_KEYS = ["paths", "Paths"] as const
const BASELINE_URL_KEYS = ["url", "Url", "URL", "uri", "Uri"] as const
const mergeKeys = (base: readonly string[], extra: readonly string[]): readonly string[] => [...new Set([...base, ...extra])]

export const permissionSpellingsOf = (
  spellings: FactSpellings,
  overrides?: Partial<ForeignPermissionSpellings>,
): ForeignPermissionSpellings =>
  Object.freeze({
    command: spellings.command,
    workdir: spellings.workdir,
    pattern: spellings.pattern ?? ["pattern"],
    query: spellings.query,
    patchText: spellings.patchText ?? PATCH_TEXT_KEYS,
    mcpServer: spellings.mcpServer,
    mcpTool: spellings.mcpTool,
    ...overrides,
    path: mergeKeys(overrides?.path ?? spellings.path, BASELINE_PATH_KEYS),
    paths: mergeKeys(overrides?.paths ?? spellings.paths ?? ["paths"], BASELINE_PATHS_KEYS),
    url: mergeKeys(overrides?.url ?? spellings.url, BASELINE_URL_KEYS),
  })

const validateAliasGroup = <T>(
  input: Readonly<Record<string, unknown>>,
  field: string,
  keys: readonly string[],
  check: (val: unknown) => { readonly ok: true; readonly value: T } | { readonly ok: false; readonly err: string },
): string | undefined => {
  const seen = new Set<T>()
  for (const key of keys) {
    const val = input[key]
    if (val === undefined) continue
    const res = check(val)
    if (!res.ok) return res.err
    seen.add(res.value)
  }
  return seen.size > 1 ? `conflicting ${field} aliases` : undefined
}

const validateStringGroup = (
  input: Readonly<Record<string, unknown>>,
  field: string,
  keys: readonly string[],
  opts: { readonly trim?: boolean; readonly allowBlank?: boolean; readonly ctrl?: RegExp } = {},
): string | undefined =>
  validateAliasGroup(input, field, keys, (val) => {
    if (typeof val !== "string") return { ok: false, err: `invalid ${field} operand` }
    if (!opts.allowBlank && val.trim() === "") return { ok: false, err: `blank ${field} operand` }
    if (opts.ctrl !== undefined && opts.ctrl.test(val)) return { ok: false, err: `control characters in ${field} operand` }
    return { ok: true, value: opts.trim ? val.trim() : val }
  })

const validateBoolGroup = (input: Readonly<Record<string, unknown>>, field: string, keys: readonly string[]): string | undefined =>
  validateAliasGroup(input, field, keys, (val) =>
    typeof val === "boolean" ? { ok: true, value: val } : { ok: false, err: `invalid ${field} operand` },
  )

const isValidPathToken = (val: unknown): val is string =>
  typeof val === "string" && val.trim() !== "" && !CTRL_CHAR_RE.test(val)

const validateMultiPathsGroup = (input: Readonly<Record<string, unknown>>, keys: readonly string[] | undefined): string | undefined => {
  for (const key of keys ?? []) {
    const val = input[key]
    if (val === undefined) continue
    if (isValidPathToken(val)) continue
    if (Array.isArray(val) && val.every(isValidPathToken)) continue
    return "invalid paths operand"
  }
  return undefined
}

const validateLocationsAndDiffs = (call: ForeignToolCall): string | undefined => {
  if (call.locations !== undefined) {
    if (!Array.isArray(call.locations) || call.locations.some((item) => !isValidPathToken(asRecord(item)?.path))) {
      return "malformed toolCall.locations row"
    }
  }
  if (call.diffs !== undefined) {
    const badDiff = (item: unknown): boolean => {
      const rec = asRecord(item)
      return (
        rec === undefined ||
        (rec.type !== undefined && rec.type !== "diff") ||
        !isValidPathToken(rec.path) ||
        typeof rec.newText !== "string" ||
        (rec.oldText !== undefined && rec.oldText !== null && typeof rec.oldText !== "string")
      )
    }
    if (!Array.isArray(call.diffs) || call.diffs.some(badDiff)) return "malformed toolCall.diffs block"
  }
  return undefined
}

export const parseToolCallFor = (spellings: FactSpellings, queryAsPattern: boolean) =>
  (call: ForeignToolCall): ForeignToolCallParseResult => {
    const fail = (reason: string): ForeignToolCallParseResult => ({ ok: false, reason, facts: {} })
    const toolRole = toolRoleOf(spellings, call.name)
    const explicitPatchTool = toolRole === "patch" || call.name === "apply_patch"
    let input: Readonly<Record<string, unknown>> = {}
    let barePatchText: string | undefined
    if (call.rawInput !== undefined) {
      if (typeof call.rawInput === "string") {
        if (call.rawInput.trim() !== "") {
          const parsed = asInputRecord(call.rawInput)
          if (parsed !== undefined) input = parsed
          else if ((explicitPatchTool || (call.kind === "edit" && hasPatchHeaders(call.rawInput))) && !CMD_CTRL_CHAR_RE.test(call.rawInput)) {
            barePatchText = call.rawInput
          } else {
            return fail("rawInput is not a valid JSON object")
          }
        }
      } else {
        const plain = asRecord(call.rawInput)
        if (plain === undefined) return fail("rawInput must be a JSON object")
        input = plain
      }
    }
    const structuralErr = validateLocationsAndDiffs(call)
    if (structuralErr !== undefined) return fail(structuralErr)
    const isPatchTool = isPatchToolCall(call, toolRole, input, spellings, barePatchText)
    const nestedMcpTool = input.variant === "MCPTool" ? asRecord(input.mcpTool) : undefined
    const hasValidNestedMcpTool =
      nestedMcpTool !== undefined &&
      parseStructuredMcpOperands(
        nestedMcpTool,
        [...STANDARD_MCP_SERVER_KEYS, "server", "providerIdentifier"],
        [...STANDARD_MCP_TOOL_KEYS, "tool", "name"],
      ).kind === "found"
    const mcpToolKeys = hasValidNestedMcpTool
      ? spellings.mcpTool.filter((k) => k !== "mcpTool")
      : spellings.mcpTool
    const checks: ReadonlyArray<readonly [string, readonly string[], { readonly trim?: boolean; readonly allowBlank?: boolean; readonly ctrl?: RegExp }]> = [
      ["command", spellings.command, { ctrl: CMD_CTRL_CHAR_RE }],
      ["workdir", spellings.workdir, { ctrl: CTRL_CHAR_RE }],
      ["path", spellings.path, { ctrl: CTRL_CHAR_RE }],
      ["url", spellings.url, { trim: true, ctrl: CTRL_CHAR_RE }],
      ["mcpServer", spellings.mcpServer, { trim: true, ctrl: CTRL_CHAR_RE }],
      ["mcpTool", mcpToolKeys, { trim: true, ctrl: CTRL_CHAR_RE }],
      ["recipient", spellings.recipient, { ctrl: CTRL_CHAR_RE }],
      ["pattern", spellings.pattern ?? ["pattern"], { ctrl: CTRL_CHAR_RE }],
      ["query", spellings.query, { ctrl: CTRL_CHAR_RE }],
      ["subagentType", spellings.subagentType, { ctrl: CTRL_CHAR_RE }],
      ["description", spellings.description, { ctrl: CMD_CTRL_CHAR_RE }],
      ["prompt", spellings.prompt, { ctrl: CMD_CTRL_CHAR_RE }],
      ...(isPatchTool ? [["patchText", spellings.patchText ?? PATCH_TEXT_KEYS, { allowBlank: true }] as const] : []),
    ]
    const err =
      validateMultiPathsGroup(input, spellings.paths) ??
      checks.reduce<string | undefined>((acc, [field, keys, opts]) => acc ?? validateStringGroup(input, field, keys, opts), undefined) ??
      validateBoolGroup(input, "background", spellings.background ?? ["background"])
    if (err !== undefined) return fail(err)
    const facts = toolFactsFor(spellings, queryAsPattern)(call)
    const inputPath = firstString(input, spellings.path)
    const paths = [...new Set([...(inputPath === undefined ? [] : [inputPath]), ...extractMultiPaths(input, spellings.paths), ...parseLocationPaths(call.locations), ...parseDiffBlocks(call.diffs).map((diff) => diff.path)])]
    return { ok: true, facts, paths }
  }

const STANDARD_TOOL_ROLES: Readonly<Record<string, ForeignToolRole>> = {
  apply_patch: "patch",
  subagent: "subagent",
  task: "subagent",
}

const decodeAuthStatusAccounts = (raw: unknown): readonly AcpAuthStatusAccount[] | undefined => {
  if (!Array.isArray(raw)) return undefined
  const accounts = raw.flatMap((item): AcpAuthStatusAccount[] => {
    if (typeof item === "string") return item.trim() === "" ? [] : [{ id: item.trim() }]
    const rec = asRecord(item)
    if (rec === undefined) return []
    const id = asString(rec.id)?.trim() || undefined
    const email = asString(rec.email)?.trim() || undefined
    const name = asString(rec.name)?.trim() || undefined
    return id === undefined && email === undefined && name === undefined
      ? []
      : [{ ...opt("id", id), ...opt("email", email), ...opt("name", name), ...opt("authenticated", asBoolean(rec.authenticated)) }]
  })
  return accounts.length > 0 ? accounts : undefined
}

export const decodeAuthStatusNotification = (
  method: string,
  params: unknown,
  dialect?: Pick<WireDialect, "authStatusAliases" | "decodeAuthStatus">,
): AcpAuthStatusObservation | undefined => {
  if (method !== "auth/status_update") {
    if (dialect?.decodeAuthStatus !== undefined) return dialect.decodeAuthStatus(method, params)
    if (!dialect?.authStatusAliases?.includes(method)) return undefined
  }
  const rec = asRecord(params)
  const state = asString(rec?.state)?.trim()
  if (!state) return undefined
  return {
    state: state === "authenticated" || state === "unauthenticated" || state === "not_required" ? state : "unknown",
    source: method,
    ...opt("accounts", decodeAuthStatusAccounts(rec?.accounts)),
  }
}

const asPositiveSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

export const decodeModelContextLimits = (
  record: Readonly<Record<string, unknown>> | undefined,
): readonly ModelContextLimit[] | undefined => {
  const models = asRecord(record?.models)
  if (models === undefined) return undefined
  const catalogTokens = asPositiveSafeInt(asRecord(models._meta)?.totalContextTokens)
  const available = Array.isArray(models.availableModels) ? models.availableModels : []
  const limits: ModelContextLimit[] = []
  const seen = new Set<string>()
  for (const raw of available) {
    const entry = asRecord(raw)
    const modelId = asString(entry?.modelId)?.trim()
    if (modelId === undefined || modelId === "" || seen.has(modelId)) continue
    const tokens = asPositiveSafeInt(asRecord(entry?._meta)?.totalContextTokens) ?? catalogTokens
    if (tokens === undefined) continue
    seen.add(modelId)
    limits.push({ modelId, tokens })
  }
  return limits.length > 0 ? limits : undefined
}

export const CAPACITY_FAILURE_REMEDY = "model tier busy; retry shortly or choose another model"

export const standardDialect: WireDialect = {
  id: "standard",
  displayName: "ACP",
  permissionSpellings: permissionSpellingsOf(STANDARD_SPELLINGS),
  extractMcpCall: (call) => {
    const role = call.name !== undefined && Object.hasOwn(STANDARD_TOOL_ROLES, call.name)
      ? STANDARD_TOOL_ROLES[call.name]
      : undefined
    if (role !== undefined) {
      const structured = parseStructuredMcpOperands(asInputRecord(call.rawInput))
      return structured.kind === "none" ? { kind: "none" } : { kind: "conflict", reason: "native-role-shadowing" }
    }
    return extractStandardMcpCall(call)
  },
  toolRole: (name) => (Object.hasOwn(STANDARD_TOOL_ROLES, name) ? STANDARD_TOOL_ROLES[name] : undefined),
  toolFacts: toolFactsFor(STANDARD_SPELLINGS, false),
  parseToolCall: parseToolCallFor(STANDARD_SPELLINGS, false),
}
