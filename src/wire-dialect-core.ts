// Wire dialects (REQ-HARN-01/02): vendor extension surfaces (`_meta`, extension
// notifications, error `data`, default spawn env, clarification predicates).
// Failure classes normalize to one class; absent refinement -32000 -> auth and
// -32600/-32601/-32602 -> invalid. `retryable`/`unknown` are never terminal alone.

import { asPlainRecord as asRecord } from "./protocol/plain-record"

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

// usage_update `_meta.responseDimensions` serializes each metric as
// {uid, group_title, kind:{Metric:{label,value:string}|CumulativeMetric:{label,
// value:number,prefix,tail,plural_tail}}} — the Rust enum spelling. The
// turn_stats notification carries the same data in the TypeScript spelling
// ({label, kind:{type:"metric"|"cumulativeMetric",...}}); both normalize here
// so nothing downstream sees either wire shape.
export interface UsageDimension {
  readonly uid?: string
  readonly group?: string
  readonly label: string
  readonly value: number | string
  readonly prefix?: string
  readonly tail?: string
  readonly pluralTail?: string
}

// Every vendor `_meta` fact consumers may read, parsed once at the boundary.
export interface UpdateMeta {
  readonly toolName?: string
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
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedReadTokens?: number
  readonly creditCost?: number
  readonly acuCost?: number
  readonly dimensions?: readonly UsageDimension[]
  // M8: Claude Agent ACP async Task/Agent launch flag + Copilot compaction marker.
  readonly subagentAsync?: boolean
  readonly subagentPaused?: boolean
  readonly subagentSessionId?: string
  readonly subagentToolCallId?: string
  readonly compactionCompleted?: boolean
  // FB-03/F: the Freebuff `session_info_update` `_meta["freebuff/session"]`
  // lease observation — decoded only on that variant, absent elsewhere.
  readonly freebuffSession?: FreebuffSessionObservation
}

// Vendor facts a session-list descriptor row may carry in its `_meta`.
export interface SessionWireMeta {
  readonly isLocked?: boolean
  readonly lockHolderPid?: number
  readonly createdAt?: string
  readonly requestingTabId?: string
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

export interface CopilotSessionEvent {
  readonly eventType: string
  readonly sessionId?: string
  readonly agentId?: string
  readonly agentName?: string
  readonly agentType?: string
  readonly agentDescription?: string
  readonly executionMode?: string
  readonly model?: string
  readonly cancelled?: boolean
  readonly parentAgentId?: string
  readonly delta?: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly mcpServerName?: string
  readonly mcpToolName?: string
  readonly summary?: string
  readonly summaryContent?: string
  readonly error?: string
  readonly success?: boolean
  readonly outcome?: string
}

// Typed extension observations — what used to reach consumers as raw vendor
// method names. Consumers switch on `type`; an unrecognized method is
// dropped at the client, never forwarded as a name to match on.
export type WireObservation =
  | { readonly type: "turnStats"; readonly stats: TurnStats }
  | { readonly type: "agentStopped"; readonly stop: AgentStopped }
  | { readonly type: "output"; readonly line: OutputLine }
  | { readonly type: "copilotEvent"; readonly event: CopilotSessionEvent }

// What a dialect makes of `error.data`: the raw kind is kept for provenance
// only — consumers read the refined class, never the vendor string.
// `contextOverflowTokens` is the neutral typed fact a dialect decodes from
// a vendor-specific context-overflow payload; a dialect without a mapping
// reports it absent, never guessed.
export interface ErrorRefinement {
  readonly contextOverflowTokens?: number
  readonly rawKind?: string
  readonly userMessage?: string
  readonly lockHolderPid?: number
  readonly retryable?: boolean
  readonly failureClass?: FailureClass
  // FB-04: a dialect that can positively identify a load failure as a missing
  // conversation — rather than an account/store mismatch — declares it here.
  // Only the dialect owning the code sets it; absent everywhere else, so the
  // generic `-32002` store-mismatch shortcut keeps its other-harness meaning.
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

// FB-03/F: the Freebuff worker's own `_meta` carriers. `freebuff/session`
// rides a standard `session_info_update` — the last lease/session-facts
// observation for that foreign session; `freebuff/run` rides the prompt
// response `_meta` — usage plus the final session snapshot. Statuses are
// the upstream `SessionFactsStatus` union — a fixture port's facts are
// what the worker observed, never relabeled at this boundary.
// The observation is a closed lease record: account wallet facts never
// cross this boundary because the driver persists what it decodes into the
// child binding.
export type FreebuffSessionObservation = {
  readonly instanceId: string
  readonly status: string
  readonly model?: string
  readonly admittedAt?: string
  readonly expiresAt?: string
  readonly remainingMs?: number
  readonly observedAt: string
}

export type FreebuffRunObservation = {
  readonly usage?: Record<string, unknown>
  readonly session?: FreebuffSessionObservation
}

export interface FreebuffAdmissionQuote {
  readonly key: string
  readonly handle: string
  readonly price: number
  readonly balance?: number
  readonly resetAt?: string
  readonly expiresAt?: string
  readonly instanceId: string
  readonly cwd: string
}

export type FreebuffAdmissionMarker = FreebuffAdmissionQuote | "invalid" | undefined

// Closed status vocabulary kept local to the active wire dialect so active
// `src/` carries no import into quarantined `legacy/`.
export interface PromptWireMeta {
  readonly freebuffRun?: FreebuffRunObservation
}

export type SessionVendorCatalog = {
  readonly availableModelIds: readonly string[]
}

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
  readonly envPreserve?: RegExp
  readonly defaultSpawnEnv?: Readonly<Record<string, string>>
  readonly neverPromptedLoad32602Fallback?: boolean
  readonly isClarificationInteractionRequest?: (req: DialectPermissionRequest) => boolean
  readonly updateMeta?: (update: unknown) => UpdateMeta
  readonly promptMeta?: (meta: Readonly<Record<string, unknown>> | null | undefined) => PromptWireMeta
  readonly sessionMeta?: (meta: Readonly<Record<string, unknown>>) => SessionWireMeta
  readonly sessionVendorCatalog?: (result: Readonly<Record<string, unknown>>) => SessionVendorCatalogDecode
  readonly notification?: (method: string, params: unknown) => WireObservation | undefined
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
  readonly toolFacts?: (call: ForeignToolCall) => ForeignToolFacts
  readonly parseToolCall?: (call: ForeignToolCall) => ForeignToolCallParseResult
  // Vendor tool-name → canonical role / subagent card projection hooks so
  // OpenCode observation and subagent formatters stay free of vendor spellings.
  readonly toolRole?: (name: string) => ForeignToolRole | undefined
  readonly subagentCardOperands?: (name: string) => "full" | "background-only" | "description-only" | undefined
  // FB-SAFETY: decode the profile-owned paid-admission quote marker from a
  // permission ask's `toolCall.rawInput` — only a dialect that speaks the
  // marker declares this, so an ordinary tool ask under another profile can
  // never route itself as a purchase. `undefined` = no marker; `"invalid"` =
  // marker present but malformed (refuse before any host card).
  readonly admissionMarker?: (rawInput: unknown) => FreebuffAdmissionMarker
  // NBR-10 (REQ-NBR-21): the vendor's pinned outside-workspace denial
  // phrases — the only place they may be named. Returns the matched marker,
  // or undefined when the text carries no witnessed denial phrase. A
  // dialect without a probed denial surface omits the hook entirely.
  readonly denialText?: (text: string) => string | undefined
  // Dialect-owned optional ACP `initialize.clientCapabilities` extensions
  // (merged only when the host caller opts into subagent/extension capabilities).
  readonly clientCapabilities?: () => {
    readonly subagents?: Readonly<Record<string, unknown>>
    readonly meta?: Readonly<Record<string, unknown>>
  }
  // Cursor emits bare `kind: "edit"` tool calls without name/diff on initial
  // stream frames; defer synthetic observation until a diff or terminal frame lands.
  readonly deferNamelessEditObservation?: boolean
  // Dialects backed by harnesses whose ACP mode refuses local `stdio` MCP entries
  // (such as Copilot CLI) drop `stdio` while keeping `http`/`sse` entries.
  readonly omitStdioMcpServers?: boolean
  // Dialects backed by harnesses (such as Antigravity 1.5+) that accept HTTP MCP
  // servers on session/new / load / resume without advertising mcpCapabilities.http.
  readonly acceptsUnadvertisedHttpMcp?: boolean
  // Dialect-owned encoding of a canonical system prompt into session `_meta`.
  readonly sessionSystemPromptMeta?: (systemPrompt: string) => WireJsonObject
}

// ── Foreign tool facts (MH-14, REQ-NDEL-14/15) ──────────────────────────
// The typed operand read of one reported foreign tool call, decoded from the
// vendor `rawInput`/`rawOutput` spellings at this boundary. Every field is
// optional — absent means the wire never reported it, never guessed and
// never an empty-string stand-in. The caller consumes these to build native
// tool inputs and generic heading targets; the raw records stay verbatim
// provenance on the observation snapshot, never relabeled as facts.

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
  workdir: ["workdir", "cwd"],
  path: ["path", "file_path", "filePath"],
  lineStart: ["offset", "start_line", "startLine"],
  lineEnd: ["end_line", "endLine"],
  output: ["output", "text"],
  content: ["content"],
  oldString: ["oldString", "old_string", "OldString"],
  newString: ["newString", "new_string", "NewString"],
  replaceAll: ["replaceAll", "replace_all", "ReplaceAll"],
  query: ["query"],
  url: ["url"],
  mcpServer: ["mcpServer", "mcp_server", "serverName", "server_name"],
  mcpTool: ["mcpTool", "mcp_tool", "toolName", "tool_name"],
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

const factOptions = (
  input: Readonly<Record<string, unknown>>,
  spellings: FactSpellings,
  singleDiff: ParsedDiffBlock | undefined,
  allowDiffWriteContent: boolean,
  barePatchText: string | undefined,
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
    (allowDiffWriteContent && singleDiff !== undefined && singleDiff.oldText === undefined
      ? singleDiff.newText
      : undefined)
  const patchText = firstText(input, spellings.patchText ?? PATCH_TEXT_KEYS) ?? barePatchText
  const id = firstString(input, ["id"])
  const skill = firstString(input, ["skill"])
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

const factOutput = (raw: unknown, spellings: FactSpellings): string | undefined => {
  if (typeof raw === "string") return raw
  const record = asRecord(raw)
  if (record === undefined) return undefined
  return firstString(record, spellings.output)
}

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
    const isPatchTool = toolRole === "patch" || call.name === "apply_patch"
    const barePatchText =
      decodedInput === undefined && isPatchTool && typeof call.rawInput === "string" && call.rawInput.trim() !== ""
        ? call.rawInput
        : undefined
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
    const allowDiffWriteContent = effectiveToolRole === "write" || call.name === "write"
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
    const options = factOptions(input, spellings, singleDiff, allowDiffWriteContent, barePatchText)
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
const PATCH_TEXT_KEYS = ["patchText", "patch_text", "PatchText"] as const
const CASE_SENSITIVE_KEYS = ["caseSensitive", "case_sensitive", "CaseSensitive"] as const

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

const validateIntGroup = (
  input: Readonly<Record<string, unknown>>,
  field: string,
  keys: readonly string[],
  min: number,
): string | undefined => {
  const seen = new Set<number>()
  for (const key of keys) {
    const val = input[key]
    if (val === undefined) continue
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min) return `invalid ${field} operand`
    seen.add(val)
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

const validateIncludeGroup = (
  input: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): string | undefined => {
  const seen = new Set<string>()
  for (const key of keys) {
    const val = input[key]
    if (val === undefined) continue
    if (typeof val === "string") {
      if (val.trim() === "") return "blank include operand"
      if (CTRL_CHAR_RE.test(val)) return "control characters in include operand"
      seen.add(val)
      continue
    }
    if (Array.isArray(val)) {
      const parts: string[] = []
      for (const item of val) {
        if (typeof item !== "string" || item.trim() === "" || CTRL_CHAR_RE.test(item)) return "invalid include operand"
        parts.push(item)
      }
      if (parts.length > 0) seen.add(parts.join(", "))
      continue
    }
    return "invalid include operand"
  }
  return seen.size > 1 ? "conflicting include aliases" : undefined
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
    const isPatchTool = toolRole === "patch" || call.name === "apply_patch"
    let input: Readonly<Record<string, unknown>> = {}
    if (call.rawInput !== undefined) {
      if (typeof call.rawInput === "string") {
        let parsed: Record<string, unknown> | undefined
        try {
          parsed = asRecord(JSON.parse(call.rawInput))
        } catch {
          parsed = undefined
        }
        if (parsed !== undefined) {
          input = parsed
        } else if (isPatchTool && call.rawInput.trim() !== "" && !CMD_CTRL_CHAR_RE.test(call.rawInput)) {
          input = {}
        } else {
          return fail("rawInput is not a valid JSON object")
        }
      } else {
        const plain = asRecord(call.rawInput)
        if (plain === undefined) return fail("rawInput must be a JSON object")
        input = plain
      }
    }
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
          (rec.oldText !== undefined && typeof rec.oldText !== "string")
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
      validateIncludeGroup(input, spellings.include ?? ["include"]) ??
      validateStringGroup(input, "id", ["id"], { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "skill", ["skill"], { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "subagentType", spellings.subagentType, { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "description", spellings.description, { ctrl: CMD_CTRL_CHAR_RE }) ??
      validateStringGroup(input, "prompt", spellings.prompt, { ctrl: CMD_CTRL_CHAR_RE }) ??
      validateStringGroup(input, "model", spellings.model, { ctrl: CTRL_CHAR_RE }) ??
      validateStringGroup(input, "oldString", spellings.oldString, { allowBlank: true }) ??
      validateStringGroup(input, "newString", spellings.newString, { allowBlank: true }) ??
      validateStringGroup(input, "content", spellings.content, { allowBlank: true }) ??
      validateStringGroup(input, "patchText", spellings.patchText ?? PATCH_TEXT_KEYS, { allowBlank: true }) ??
      validateIntGroup(input, "lineStart", spellings.lineStart, 0) ??
      validateIntGroup(input, "lineEnd", spellings.lineEnd, 1) ??
      validateIntGroup(input, "timeout", spellings.timeout, 0) ??
      validateIntGroup(input, "limit", spellings.limit ?? ["limit"], 1) ??
      validateBoolGroup(input, "replaceAll", spellings.replaceAll) ??
      validateBoolGroup(input, "background", spellings.background ?? ["background"]) ??
      validateBoolGroup(input, "literal", ["literal"]) ??
      validateBoolGroup(input, "caseSensitive", CASE_SENSITIVE_KEYS) ??
      (spellings.caseInsensitive === undefined ? undefined : validateBoolGroup(input, "caseInsensitive", spellings.caseInsensitive)) ??
      validateBoolGroup(input, "hidden", ["hidden"])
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

// The standard dialect: a harness whose wire carries no vendor keys. Its
// `toolFacts` decodes the shared standard spellings — the canonical read is
// dialect-owned even when a vendor adds no spellings of its own.
export const standardDialect: WireDialect = {
  id: "standard",
  displayName: "ACP",
  toolRole: (name) => (Object.hasOwn(STANDARD_TOOL_ROLES, name) ? STANDARD_TOOL_ROLES[name] : undefined),
  toolFacts: toolFactsFor(STANDARD_SPELLINGS, false),
  parseToolCall: parseToolCallFor(STANDARD_SPELLINGS, false),
}
