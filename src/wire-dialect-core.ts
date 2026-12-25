// Wire dialects (REQ-HARN-01/02): vendor extension surfaces (`_meta`, extension
// notifications, error `data`, default spawn env, clarification predicates).
// Failure classes normalize to one class; absent refinement -32000 -> auth and
// -32600/-32601/-32602 -> invalid. `retryable`/`unknown` are never terminal alone.

import type { SessionVendorCatalog } from "./core/catalog-types"
import type { ForeignPermissionSpellings } from "./core/permission-action"
import type { ParsedMcpIdentity } from "./core/permission-mcp"
import { hasPatchHeaders } from "./core/permission-patch"
import { asPlainRecord as asRecord } from "./protocol/plain-record"
import { extractStructuredRawOutput } from "./wire-dialect-output"

export type WireJsonValue = null | string | number | boolean | WireJsonValue[] | { [key: string]: WireJsonValue }
export type WireJsonObject = { [key: string]: WireJsonValue }

export type FailureClass = "auth" | "quota" | "refusal" | "invalid" | "retryable" | "unknown"

export const TERMINAL_FAILURE_CLASSES: ReadonlySet<FailureClass> = new Set(["auth", "quota", "refusal", "invalid"])

// The standard boundary helpers, shared by the client and dialect adapters.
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

export interface ModelContextLimit {
  readonly modelId: string
  readonly tokens: number
}

export interface TerminalExit {
  readonly terminalId?: string
  readonly exitCode?: number
  readonly signal?: number | null
}

export interface SubagentStarted {
  readonly agentId?: string
  readonly title?: string
  readonly task?: string
  readonly profile?: string
  readonly model?: string
  readonly isBackground?: boolean
}

export interface SubagentCompleted {
  readonly agentId?: string
  readonly success?: boolean
  readonly summary?: string
}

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
  const inputTokens = tokenCount(usage?.inputTokens ?? usage?.input_tokens)
  const outputTokens = tokenCount(usage?.outputTokens ?? usage?.output_tokens)
  const cachedReadTokens = tokenCount(
    usage?.cachedReadTokens ?? usage?.cached_read_tokens ?? usage?.cache_read_input_tokens,
  )
  const cachedWriteTokens = tokenCount(
    usage?.cachedWriteTokens ?? usage?.cached_write_tokens ?? usage?.cache_creation_input_tokens,
  )
  const reasoningTokens = tokenCount(
    usage?.reasoningTokens ?? usage?.thoughtTokens ?? usage?.reasoning_tokens ?? usage?.thought_tokens,
  )
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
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
  // M8: Claude Agent ACP async Task/Agent launch flag + Copilot compaction marker.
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

export interface OutputLine {
  readonly channel?: string
  readonly level?: string
  readonly message?: string
  readonly sessionId?: string
}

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

export interface SecurityWarning {
  readonly severity?: string
  readonly risk?: string
  readonly title?: string
  readonly message?: string
}

export interface PermissionOptionWireMeta {
  readonly securityWarning?: SecurityWarning
}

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
  // Dialect-owned full RPC error classification when quota or vendor errors arrive
  // in `error.message` without `error.data` (or across both `message` and `data`).
  readonly refineError?: (input: {
    readonly code: number
    readonly message: string
    readonly data?: Readonly<Record<string, unknown>>
  }) => ErrorRefinement
  readonly isQuotaStopReason?: (stopReason: string) => boolean
  readonly permissionOptionMeta?: (meta: Readonly<Record<string, unknown>>) => PermissionOptionWireMeta | undefined
  readonly permissionSpellings?: ForeignPermissionSpellings
  readonly extractMcpIdentity?: (call: ForeignToolCall) => ParsedMcpIdentity | undefined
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
  readonly sessionSystemPromptMeta?: (systemPrompt: string) => WireJsonObject
  readonly sessionMcpMeta?: (mcpServers: readonly { readonly name: string }[]) => WireJsonObject | undefined
  readonly persistsPreTokenCancelledPrompt?: boolean
}

export type ForeignToolRole =
  | "read"
  | "write"
  | "edit"
  | "patch"
  | "shell"
  | "glob"
  | "grep"
  | "list"
  | "webfetch"
  | "websearch"
  | "skill"
  | "subagent"

export interface ForeignToolCall {
  // The reported foreign tool name (the validated `_meta` fact) — never the
  // ACP kind and never invented. Vendor spellings gated on a reported name
  // (e.g. Devin's grep `query`) apply only when this is present and trusted.
  readonly name?: string
  // The standard ACP `tool_call` kind — context for dialects that spell
  // operands differently per kind; never a substitute for the name.
  readonly kind?: unknown
  readonly title?: unknown
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: unknown
  readonly diffs?: unknown
  readonly content?: unknown
}

// Inclusive reported line bounds decoded to the host read input's
// `offset`/`limit` semantics (1-based offset, count-of-lines limit). A lone
// `end` decodes as a count from line 1; a contradictory range keeps the
// offset and decodes no invented count.
export interface ForeignToolLine {
  readonly offset?: number
  readonly limit?: number
}

// Secondary validated operands — the fields a native arm may copy once its
// required operands are present. `limit` is the verbatim key: the read
// arm reads it as a line cap, the grep arm as a result cap. `content`,
// `patchText` and `id`/`skill` carry the write, patch and skill arms.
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
  // A `query` is free text: reported verbatim for completeness, promoted to
  // `pattern` only inside the dialect's validated grep arm — never a generic
  // heading target.
  readonly query?: string
  readonly url?: string
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly subagentChildId?: string
  readonly subagentIdConflict?: boolean
  readonly recipient?: string
  readonly line?: ForeignToolLine
  // The readable foreign output decoded from the vendor `rawOutput`
  // spelling (a bare string, or a field inside the vendor's result record).
  readonly output?: string
  // Structured checklist text rendered for plan/step-update tools (e.g.
  // Antigravity's `update_steps`) when the wire omits `rawOutput`.
  readonly planText?: string
  // Dialect-decoded target label for explicitly named vendor-owned tools
  // (never populated for unknown tools or empty inputs).
  readonly observationTarget?: string
  // Number of edit hunks when a multi-hunk tool (e.g. Antigravity `edit_file`
  // `Edits[]`, `multi_replace_file_content`, Claude `MultiEdit`) carries >1 hunk.
  readonly editHunkCount?: number
  // A failure condition recognized inside the decoded `output` — currently
  // only upstream model-capacity exhaustion (`capacity`). Absent means the
  // output carried no recognized failure evidence.
  readonly failureClass?: "capacity"
  readonly options?: ForeignToolOptions
}

export type ForeignToolCallParseResult =
  | { readonly ok: true; readonly facts: ForeignToolFacts; readonly paths: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly facts: ForeignToolFacts }

// First valid value among the given spellings, in table order — a wrongly
// typed spelling does not shadow a well-typed alias. Operand strings must be
// non-empty; an empty operand spells nothing the caller could map.
const firstString = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

const firstTrimmedString = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string") {
      const trimmed = value.trim()
      if (trimmed !== "") return trimmed
    }
  }
  return undefined
}

// Verbatim first-hit for operands where "" is meaningful (an edit's
// old/new strings can spell a genuine insert or delete).
const firstText = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string") return value
  }
  return undefined
}

const firstInt = (record: Readonly<Record<string, unknown>>, keys: readonly string[], minimum: number): number | undefined => {
  for (const key of keys) {
    const value = asNumber(record[key])
    if (value !== undefined && Number.isSafeInteger(value) && value >= minimum) return value
  }
  return undefined
}

const firstBoolean = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean | undefined => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "boolean") return value
  }
  return undefined
}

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

// The standard spellings — shared ACP/JSON names every dialect decodes
// before its vendor aliases.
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
  mcpServer: ["mcpServer", "mcp_server", "serverName", "server_name", "ServerName", "McpServer"],
  mcpTool: ["mcpTool", "mcp_tool", "toolName", "tool_name", "ToolName", "McpTool"],
  subagentChildId: ["subagentId", "agentId"],
  recipient: ["recipient"],
  timeout: ["timeout", "timeoutMs", "timeout_ms", "Timeout"],
  subagentType: ["agent", "typeName"],
  description: ["description", "role"],
  prompt: ["prompt"],
  model: ["model"],
}

// Antigravity (S-04): the vendor spells operands casing-inconsistently —
// snake_case and PascalCase of the same operand were witnessed in one
// session, camelCase on result records. Every witnessed casing decodes.
interface ParsedDiffBlock {
  readonly path: string
  readonly oldText?: string
  readonly newText: string
}

const parseLocationPaths = (raw: unknown): readonly string[] => {
  if (!Array.isArray(raw)) return []
  const paths: string[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    const path = asString(rec?.path)
    if (path !== undefined && path.trim() !== "") paths.push(path)
  }
  return paths
}

const parseDiffBlocks = (raw: unknown): readonly ParsedDiffBlock[] => {
  if (!Array.isArray(raw)) return []
  const blocks: ParsedDiffBlock[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec || (rec.type !== undefined && rec.type !== "diff")) continue
    const path = asString(rec.path)
    const newText = asString(rec.newText)
    const oldText = asString(rec.oldText)
    if (path === undefined || path.trim() === "" || newText === undefined) continue
    blocks.push({
      path,
      newText,
      ...(oldText === undefined ? {} : { oldText }),
    })
  }
  return blocks
}

const firstIncludeString = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value !== "") return value
    if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "")
      if (items.length > 0) return items.join(", ")
    }
  }
  return undefined
}

const extractMultiPaths = (record: Readonly<Record<string, unknown>>, keys: readonly string[] | undefined): readonly string[] => {
  if (keys === undefined) return []
  const out: string[] = []
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim() !== "") out.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim() !== "") out.push(item)
      }
    }
  }
  return out
}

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
  const timeout = firstInt(input, spellings.timeout, 0)
  const background = firstBoolean(input, spellings.background ?? ["background"])
  const limit = firstInt(input, spellings.limit ?? ["limit"], 1)
  const include = firstIncludeString(input, spellings.include ?? ["include"])
  const literal = firstBoolean(input, ["literal"])
  const explicitCase = firstBoolean(input, ["caseSensitive", "case_sensitive", "CaseSensitive"])
  const ci = spellings.caseInsensitive === undefined ? undefined : firstBoolean(input, spellings.caseInsensitive)
  const caseSensitive = explicitCase ?? (ci === undefined ? undefined : !ci)
  const hidden = firstBoolean(input, ["hidden"])
  const inputOldString = firstText(input, spellings.oldString)
  const inputNewString = firstText(input, spellings.newString)
  const useDiffReplacement =
    inputOldString === undefined && inputNewString === undefined && singleDiff?.oldText !== undefined
  const oldString = useDiffReplacement ? singleDiff.oldText : inputOldString
  const newString = useDiffReplacement ? singleDiff.newText : inputNewString
  const replaceAll = firstBoolean(input, spellings.replaceAll)
  const inputContent = firstText(input, spellings.content)
  const content =
    inputContent ??
    (allowDiffWriteContent &&
    inputOldString === undefined &&
    inputNewString === undefined &&
    singleDiff !== undefined &&
    singleDiff.oldText === undefined
      ? singleDiff.newText
      : undefined)
  const patchText = isPatchTool ? (firstText(input, spellings.patchText ?? PATCH_TEXT_KEYS) ?? barePatchText) : undefined
  const id = firstString(input, ["id"])
  const skill = firstString(input, ["skill"]) ?? (toolRole === "skill" ? firstString(input, ["name", "id", "search", "query"]) : undefined)
  const subagentType = firstString(input, spellings.subagentType)
  const description = firstString(input, spellings.description)
  const prompt = firstString(input, spellings.prompt)
  const model = firstString(input, spellings.model)
  const options: ForeignToolOptions = {
    ...(timeout === undefined ? {} : { timeout }),
    ...(background === undefined ? {} : { background }),
    ...(limit === undefined ? {} : { limit }),
    ...(include === undefined ? {} : { include }),
    ...(literal === undefined ? {} : { literal }),
    ...(caseSensitive === undefined ? {} : { caseSensitive }),
    ...(hidden === undefined ? {} : { hidden }),
    ...(oldString === undefined ? {} : { oldString }),
    ...(newString === undefined ? {} : { newString }),
    ...(replaceAll === undefined ? {} : { replaceAll }),
    ...(content === undefined ? {} : { content }),
    ...(patchText === undefined ? {} : { patchText }),
    ...(id === undefined ? {} : { id }),
    ...(skill === undefined ? {} : { skill }),
    ...(subagentType === undefined ? {} : { subagentType }),
    ...(description === undefined ? {} : { description }),
    ...(prompt === undefined ? {} : { prompt }),
    ...(model === undefined ? {} : { model }),
  }
  return Object.keys(options).length === 0 ? undefined : options
}

const lineWindow = (input: Readonly<Record<string, unknown>>, spellings: FactSpellings): ForeignToolLine | undefined => {
  const offset = firstInt(input, spellings.lineStart, 0)
  const end = firstInt(input, spellings.lineEnd, 1)
  if (offset === undefined && end === undefined) return undefined
  const base = offset ?? 1
  const limit = end !== undefined && end >= base ? end - base + 1 : undefined
  return { ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) }
}

const factOutput = (raw: unknown, spellings: FactSpellings): string | undefined =>
  extractStructuredRawOutput(raw, spellings.output)

// ACP replay may serialize operands. Decode facts without changing raw provenance.
const factInput = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw !== "string") return asRecord(raw)
  try {
    return asRecord(JSON.parse(raw))
  } catch {
    return undefined
  }
}

// The typed decode every dialect shares. `queryAsPattern` gates the one
// name-dependent spelling: Devin's grep reports `query` where the host grep
// schema wants `pattern` — promoted only when the reported name is `grep`.
export const toolFactsFor = (spellings: FactSpellings, queryAsPattern: boolean) =>
  (call: ForeignToolCall): ForeignToolFacts => {
    const decodedInput = factInput(call.rawInput)
    const input = decodedInput ?? {}
    const toolRole =
      call.name !== undefined && spellings.toolRoles !== undefined && Object.hasOwn(spellings.toolRoles, call.name)
        ? spellings.toolRoles[call.name]
        : undefined
    const explicitPatchTool = toolRole === "patch" || call.name === "apply_patch"
    const barePatchText =
      decodedInput === undefined && typeof call.rawInput === "string" && call.rawInput.trim() !== "" &&
      (explicitPatchTool || (call.kind === "edit" && hasPatchHeaders(call.rawInput)))
        ? call.rawInput
        : undefined
    const isPatchTool = isPatchToolCall(call, toolRole, input, spellings, barePatchText)
    const command = firstString(input, spellings.command)
    const workdir = firstString(input, spellings.workdir)
    const inputPath = firstString(input, spellings.path)
    const extraPaths = extractMultiPaths(input, spellings.paths)
    const allInputPaths = [...(inputPath === undefined ? [] : [inputPath]), ...extraPaths]
    const locationPaths = parseLocationPaths(call.locations)
    const parsedDiffs = parseDiffBlocks(call.diffs)
    const path = resolveUnifiedPath(allInputPaths, locationPaths, parsedDiffs.map((diff) => diff.path))
    const singleDiff = path !== undefined && parsedDiffs.length === 1 ? parsedDiffs[0] : undefined
    const effectiveToolRole: ForeignToolRole | undefined = toolRole
    const allowDiffWriteContent =
      effectiveToolRole === "write" ||
      effectiveToolRole === "edit" ||
      call.name === "write" ||
      call.name === "edit" ||
      call.kind === "edit"
    const query = firstString(input, spellings.query)
    const pattern = firstString(input, spellings.pattern ?? ["pattern"]) ?? (queryAsPattern && call.name === "grep" ? query : undefined)
    const url = firstTrimmedString(input, spellings.url)
    const mcpServer = firstTrimmedString(input, spellings.mcpServer)
    const mcpTool = firstTrimmedString(input, spellings.mcpTool)
    const outputRecord = asRecord(call.rawOutput)
    const subagentIds = outputRecord === undefined
      ? []
      : [...new Set(spellings.subagentChildId.flatMap((key) => {
          const val = outputRecord[key]
          return typeof val === "string" && val.trim() !== "" ? [val.trim()] : []
        }))]
    const subagentIdConflict = subagentIds.length > 1
    const subagentChildId = subagentIds.length === 1 ? subagentIds[0] : undefined
    const recipient = firstString(input, spellings.recipient)
    const line = lineWindow(input, spellings)
    const output = factOutput(call.rawOutput, spellings)
    const options = factOptions(input, spellings, singleDiff, allowDiffWriteContent, barePatchText, toolRole, isPatchTool)
    return {
      ...(effectiveToolRole === undefined ? {} : { toolRole: effectiveToolRole }),
      ...(command === undefined ? {} : { command }),
      ...(workdir === undefined ? {} : { workdir }),
      ...(path === undefined ? {} : { path }),
      ...(pattern === undefined ? {} : { pattern }),
      ...(query === undefined ? {} : { query }),
      ...(url === undefined ? {} : { url }),
      ...(mcpServer === undefined ? {} : { mcpServer }),
      ...(mcpTool === undefined ? {} : { mcpTool }),
      ...(subagentChildId === undefined ? {} : { subagentChildId }),
      ...(subagentIdConflict ? { subagentIdConflict: true } : {}),
      ...(recipient === undefined ? {} : { recipient }),
      ...(line === undefined ? {} : { line }),
      ...(output === undefined ? {} : { output }),
      ...(options === undefined ? {} : { options }),
    }
  }


const CTRL_CHAR_RE = /[\p{Cc}]/u
// Permits \t, \n, \r in multiline shell commands while rejecting NUL/control/C1 escapes.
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

const validateStringGroup = (
  input: Readonly<Record<string, unknown>>,
  field: string,
  keys: readonly string[],
  opts: { readonly trim?: boolean; readonly allowBlank?: boolean; readonly ctrl?: RegExp } = {},
): string | undefined => {
  const seen = new Set<string>()
  for (const key of keys) {
    const val = input[key]
    if (val === undefined) continue
    if (typeof val !== "string") return `invalid ${field} operand`
    if (!opts.allowBlank && val.trim() === "") return `blank ${field} operand`
    if (opts.ctrl !== undefined && opts.ctrl.test(val)) return `control characters in ${field} operand`
    seen.add(opts.trim ? val.trim() : val)
  }
  return seen.size > 1 ? `conflicting ${field} aliases` : undefined
}

const validateBoolGroup = (
  input: Readonly<Record<string, unknown>>,
  field: string,
  keys: readonly string[],
): string | undefined => {
  const seen = new Set<boolean>()
  for (const key of keys) {
    const val = input[key]
    if (val === undefined) continue
    if (typeof val !== "boolean") return `invalid ${field} operand`
    seen.add(val)
  }
  return seen.size > 1 ? `conflicting ${field} aliases` : undefined
}

const validateMultiPathsGroup = (
  input: Readonly<Record<string, unknown>>,
  keys: readonly string[] | undefined,
): string | undefined => {
  if (keys === undefined) return undefined
  for (const key of keys) {
    const val = input[key]
    if (val === undefined) continue
    if (typeof val === "string") {
      if (val.trim() === "" || CTRL_CHAR_RE.test(val)) return "invalid paths operand"
      continue
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item !== "string" || item.trim() === "" || CTRL_CHAR_RE.test(item)) return "invalid paths operand"
      }
      continue
    }
    return "invalid paths operand"
  }
  return undefined
}

export const parseToolCallFor = (spellings: FactSpellings, queryAsPattern: boolean) =>
  (call: ForeignToolCall): ForeignToolCallParseResult => {
    const fail = (reason: string): ForeignToolCallParseResult => ({ ok: false, reason, facts: {} })
    const toolRole =
      call.name !== undefined && spellings.toolRoles !== undefined && Object.hasOwn(spellings.toolRoles, call.name)
        ? spellings.toolRoles[call.name]
        : undefined
    const explicitPatchTool = toolRole === "patch" || call.name === "apply_patch"
    let input: Readonly<Record<string, unknown>> = {}
    let barePatchText: string | undefined
    if (call.rawInput !== undefined) {
      if (typeof call.rawInput === "string") {
        if (call.rawInput.trim() === "") {
          input = {}
        } else {
          let parsed: Record<string, unknown> | undefined
          try {
            parsed = asRecord(JSON.parse(call.rawInput))
          } catch {
            parsed = undefined
          }
          if (parsed !== undefined) {
            input = parsed
          } else if ((explicitPatchTool || (call.kind === "edit" && hasPatchHeaders(call.rawInput))) && !CMD_CTRL_CHAR_RE.test(call.rawInput)) {
            input = {}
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
    const isPatchTool = isPatchToolCall(call, toolRole, input, spellings, barePatchText)
    if (call.locations !== undefined) {
      if (!Array.isArray(call.locations)) return fail("malformed toolCall.locations row")
      for (const item of call.locations) {
        const rec = asRecord(item)
        if (rec === undefined || typeof rec.path !== "string" || rec.path.trim() === "" || CTRL_CHAR_RE.test(rec.path)) {
          return fail("malformed toolCall.locations row")
        }
      }
    }
    if (call.diffs !== undefined) {
      if (!Array.isArray(call.diffs)) return fail("malformed toolCall.diffs block")
      for (const item of call.diffs) {
        const rec = asRecord(item)
        if (
          rec === undefined ||
          (rec.type !== undefined && rec.type !== "diff") ||
          typeof rec.path !== "string" ||
          rec.path.trim() === "" ||
          CTRL_CHAR_RE.test(rec.path) ||
          typeof rec.newText !== "string" ||
          (rec.oldText !== undefined && rec.oldText !== null && typeof rec.oldText !== "string")
        ) {
          return fail("malformed toolCall.diffs block")
        }
      }
    }
    const err =
      validateStringGroup(input, "command", spellings.command, { ctrl: CMD_CTRL_CHAR_RE }) ??
      validateStringGroup(input, "workdir", spellings.workdir, { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "path", spellings.path, { ctrl: CTRL_CHAR_RE }) ??
      validateMultiPathsGroup(input, spellings.paths) ??
      validateStringGroup(input, "url", spellings.url, { trim: true, ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "mcpServer", spellings.mcpServer, { trim: true, ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "mcpTool", spellings.mcpTool, { trim: true, ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "recipient", spellings.recipient, { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "pattern", spellings.pattern ?? ["pattern"], { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "query", spellings.query, { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "subagentType", spellings.subagentType, { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "description", spellings.description, { ctrl: CMD_CTRL_CHAR_RE }) ??
      validateStringGroup(input, "prompt", spellings.prompt, { ctrl: CMD_CTRL_CHAR_RE }) ??
      (isPatchTool ? validateStringGroup(input, "patchText", spellings.patchText ?? PATCH_TEXT_KEYS, { allowBlank: true }) : undefined) ??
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
  const accounts: AcpAuthStatusAccount[] = []
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim()
      if (trimmed !== "") accounts.push({ id: trimmed })
      continue
    }
    const rec = asRecord(item)
    if (rec === undefined) continue
    const id = asString(rec.id)?.trim() || undefined
    const email = asString(rec.email)?.trim() || undefined
    const name = asString(rec.name)?.trim() || undefined
    const authenticated = asBoolean(rec.authenticated)
    if (id === undefined && email === undefined && name === undefined) continue
    accounts.push({
      ...(id === undefined ? {} : { id }),
      ...(email === undefined ? {} : { email }),
      ...(name === undefined ? {} : { name }),
      ...(authenticated === undefined ? {} : { authenticated }),
    })
  }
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
  const accounts = decodeAuthStatusAccounts(rec?.accounts)
  return {
    state: state === "authenticated" || state === "unauthenticated" || state === "not_required" ? state : "unknown",
    source: method,
    ...(accounts === undefined ? {} : { accounts }),
  }
}

const asPositiveSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

// Vendor metadata spelling for model context limits: per-model
// `_meta.totalContextTokens`, with catalog-level `models._meta.totalContextTokens`
// applying only to models listed in `availableModels`.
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
  toolRole: (name) => (Object.hasOwn(STANDARD_TOOL_ROLES, name) ? STANDARD_TOOL_ROLES[name] : undefined),
  toolFacts: toolFactsFor(STANDARD_SPELLINGS, false),
  parseToolCall: parseToolCallFor(STANDARD_SPELLINGS, false),
}
