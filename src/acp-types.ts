import { asPlainRecord } from "./protocol/plain-record"
import type { CatalogBinaryStamp } from "./core/catalog-evidence"
import type { LaunchSpec } from "./launch-resolution"
import type { ProcessOwnership } from "./process-ownership"
import { TERMINAL_FAILURE_CLASSES } from "./wire-dialect-core"
import type {
  AcpAuthStatusObservation,
  ErrorRefinement,
  FailureClass,
  ModelContextLimit,
  SecurityWarning,
  SessionVendorCatalog,
  UpdateMeta,
  TokenUsage,
  WireDialect,
  WireObservation,
} from "./wire-dialect-core"

export interface AvailableCommand {
  readonly name: string
  readonly description?: string
  readonly input?: { readonly hint?: string }
}

export interface SessionUpdate {
  readonly sessionUpdate: string
  readonly content?: {
    readonly type?: string
    readonly text?: string
    readonly name?: string
    readonly uri?: string
    readonly mimeType?: string
  }
  readonly availableCommands?: ReadonlyArray<AvailableCommand>
  readonly toolCallId?: string
  readonly title?: string
  readonly status?: string
  readonly kind?: string
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>
  readonly entries?: ReadonlyArray<{ readonly content?: string; readonly priority?: string; readonly status?: string }>
  readonly currentModeId?: string
  readonly configOptions?: ReadonlyArray<ConfigOption>
  readonly compactionId?: string
  readonly summary?: string
  readonly error?: string | null
  readonly [key: string]: unknown
}

export interface ConfigOptionChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly _meta?: Record<string, unknown> | null
}

export interface ConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly type?: string
  readonly currentValue?: string
  readonly options?: ReadonlyArray<ConfigOptionChoice>
  readonly _meta?: Record<string, unknown> | null
}

export interface SessionMode {
  readonly id: string
  readonly name?: string
}

export interface AcpSystemPromptInput {
  readonly mode: "append" | "override"
  readonly content: readonly { readonly type: "text"; readonly text: string }[]
}

export interface NewSessionResult {
  readonly sessionId: string
  readonly modes?: { readonly currentModeId?: string; readonly availableModes?: ReadonlyArray<SessionMode> }
  readonly configOptions?: ReadonlyArray<ConfigOption>
  readonly legacyModelFacet?: boolean
  readonly vendorCatalog?: SessionVendorCatalog
  readonly vendorCatalogStatus?: "malformed"
  readonly modelContextLimits?: readonly ModelContextLimit[]
  readonly latestAuthStatus?: AcpAuthStatusObservation
  // Standard ACP `_meta` carrier — the only standard place vendor
  // extensions may live on a session result. `null` on the wire stays `null`.
  readonly _meta?: AcpJsonObject | null
}

export type LoadSessionResult = Omit<NewSessionResult, "sessionId">

export type PromptContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "resource_link"; readonly uri: string; readonly name: string; readonly mimeType?: string }

export interface PermissionRequestParams {
  readonly sessionId: string
  readonly toolCall?: {
    readonly toolCallId?: string
    readonly name?: string
    readonly title?: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>
    readonly content?: ReadonlyArray<unknown> | null
    readonly _meta?: unknown
  }
  readonly options?: ReadonlyArray<PermissionOption>
  // The JSON-RPC id of this `session/request_permission` delivery — set by
  // the client, never sent on the wire. A redelivery of the same gated
  // action carries a fresh id, so consumers that dedupe must key on
  // `toolCall.toolCallId` instead; this exists for wire-log correlation.
  readonly requestId?: string | number
}

export interface PromptOutcome {
  // ACP v1 declares `PromptResponse.stopReason` REQUIRED, so absence is a
  // peer protocol violation — representable here, never invented. A default
  // value would fabricate a completion the wire never carried.
  readonly stopReason?: string
  readonly text: string
  readonly thoughts: string
  readonly usage?: TokenUsage
  // Standard ACP `_meta` carrier on the prompt response.
  readonly _meta?: AcpJsonObject | null
}

export interface AcpClientFsCapabilities {
  readonly readTextFile?: boolean
  readonly writeTextFile?: boolean
}

export interface AcpClientCapabilities {
  readonly fs?: AcpClientFsCapabilities
  readonly plan?: boolean
  readonly subagents?: boolean
  readonly session?: {
    readonly configOptions?: {
      readonly boolean?: Readonly<Record<string, never>>
    }
  }
}

export interface ReadTextFileParams {
  readonly sessionId: string
  readonly path: string
  readonly line?: number | null
  readonly limit?: number | null
}

export interface ReadTextFileResult {
  readonly content: string
}

export interface WriteTextFileParams {
  readonly sessionId: string
  readonly path: string
  readonly content: string
}

export type WriteTextFileResult = Record<string, never>

export interface ElicitationRequestParams {
  readonly sessionId: string
  readonly message: string
  readonly requestedSchema?: Readonly<Record<string, unknown>>
  readonly requestId?: number | string
}

export type AcpToolOwnerResolution =
  | { readonly kind: "owner"; readonly ownerKey: string }
  | { readonly kind: "ambiguous"; readonly reason?: string }
  | { readonly kind: "unattributed" }

export interface AcpToolOwnerInput {
  readonly sessionId: string
  readonly toolCallId?: string
  readonly subagentParent?: string
  readonly subagentSessionId?: string
  readonly meta?: unknown
}

export interface AcpEvents {
  readonly resolveToolOwner?: (input: AcpToolOwnerInput) => AcpToolOwnerResolution
  readonly onConfigResponse?: (sessionId: string, options: readonly ConfigOption[], response: object) => void
  // `meta` is the dialect's typed read of `update._meta` — vendor keys never
  // cross the client seam.
  readonly onUpdate?: (sessionId: string, update: SessionUpdate, meta: UpdateMeta) => void
  // Produced kinds: `{outcome:"selected",optionId}`, `{outcome:"cancelled"}`,
  // or the ND-43 mediation-outage sentinel `{outcome:"error",reason,message}`
  // which the handler answers as one JSON-RPC `-32603`. Anything else fails
  // closed to `cancelled` via `wirePermissionOutcome`.
  readonly onPermission?: (params: PermissionRequestParams) => Promise<unknown>
  readonly onElicitation?: (params: ElicitationRequestParams) => Promise<unknown>
  readonly onReadTextFile?: (params: ReadTextFileParams) => Promise<ReadTextFileResult>
  readonly onWriteTextFile?: (params: WriteTextFileParams) => Promise<WriteTextFileResult | void>
  // Typed extension observations (turn stats, agent stopped, output lines)
  // produced by the dialect's notification hook.
  readonly onObservation?: (observation: WireObservation) => void
  readonly onAvailableCommands?: (sessionId: string, commands: ReadonlyArray<AvailableCommand>) => void
  readonly onCompactionUpdate?: (sessionId: string, update: SessionUpdate) => void
  readonly onCompactionSummaryChunk?: (sessionId: string, update: SessionUpdate) => void
  // Raw method passthrough — diagnostics/fixtures only; consumers must not
  // branch on raw vendor method names.
  readonly onNotification?: (method: string, params: unknown) => void
}

export interface AcpOptions {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env?: Record<string, string>
  readonly autoApprove: boolean
  readonly requestTimeoutMs?: number
  readonly events?: AcpEvents
  readonly clientCapabilities?: AcpClientCapabilities
  // The bound Harness's wire dialect — required: a neutral ACP surface that
  // silently defaulted to one vendor would recreate the REQ-HARN-18 leak.
  readonly dialect: WireDialect
  // The bound Harness's launch contract — when present, spawn resolves a
  // bare command through its declared fallback candidates and names the
  // declared envOverride in launch-failure evidence.
  readonly spec?: LaunchSpec
  // The resolved binary fact this engine was spawned against (MH-28 S-2):
  // catalog-evidence rows stamp exactly this scope — never a later
  // re-resolution and never a document-inherited claim.
  readonly acpBinaryProvenance?: CatalogBinaryStamp
  // The process-ownership seam this spawn records into and closes through
  // (MH-46). Tests inject a store-rooted instance; production resolves the
  // shared singleton.
  readonly ownership?: ProcessOwnership
  // Pre-resolved verified Windows command processor (cmd.exe) pinned during
  // preflight when launching a .cmd/.bat wrapper.
  readonly commandProcessor?: string
  readonly mode?: "runtime"
}

export type AcpDiagnosticOptions = Omit<AcpOptions, "mode"> & {
  readonly mode: "diagnostic"
}

// MH-45 bare-ask context (Devin wire witness): a session/request_permission
// toolCall may carry only {toolCallId,_meta}. Facts observed on
// tool_call/tool_call_update during THIS session's in-flight prompt enrich a
// later bare ask on the same session — wire fields always win per field,
// terminal statuses evict, and the settled/cancelled prompt or closed client
// clears its slice. Writes happen only while a prompt owns the session, so a
// session/load replay never arms a live ask and ids never cross sessions.
export interface ToolCallFact {
  readonly title?: string
  readonly kind?: string
  readonly rawInput?: unknown
  readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>
  readonly content?: ReadonlyArray<unknown> | null
}

export interface PendingRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout> | undefined
  readonly onSettled?: () => void
  // Runs synchronously at wire settlement so attachment evidence lands in the
  // same order the peer emitted its response relative to later frames.
  readonly onResult?: (result: unknown) => void
}

// Wire-error taxonomy: the dialect refines `error.data` into typed fields
// (`errorKind` stays as raw provenance only, `userMessage`, `lockHolderPid`,
// vendor `retryable`) plus a normalized `failureClass` — the raw wire keys
// never cross into the lane (REQ-ERR-01, REQ-HARN-02).
export class AcpError extends Error {
  readonly code: number
  readonly wireMessage: string
  readonly errorKind?: string
  readonly userMessage?: string
  readonly lockHolderPid?: number
  readonly retryable: boolean
  readonly failureClass: FailureClass
  readonly terminal: boolean
  readonly data?: Readonly<Record<string, unknown>>
  readonly operation?: "connect" | "new" | "load" | "prompt" | "mode" | "model"
  readonly permanentFailure?: "authentication required" | "unsupported operation" | "invalid request"
  // FB-04: the owning dialect's positive verdict that a load failed because
  // the conversation is missing here, not because another account/store owns
  // it. Absent unless the dialect that speaks that wire declared it.
  readonly loadFailure?: "not-found"

  constructor(
    code: number,
    message: string,
    data: Record<string, unknown> | undefined,
    method: string | undefined,
    dialect: WireDialect,
    refinementOverride?: ErrorRefinement,
  ) {
    super(`${dialect.id} acp ${code}: ${message}`)
    this.name = "AcpError"
    this.code = code
    this.wireMessage = message
    this.data = data
    this.operation = method === "initialize" ? "connect"
      : method === "session/new" || method === "session/fork" ? "new"
        : method === "session/load" || method === "session/resume" ? "load"
          : method === "session/prompt" ? "prompt"
            : method === "session/set_mode" ? "mode"
              : method === "session/set_config_option" || method === "session/set_model" ? "model" : undefined
    const refine = refinementOverride ?? (
      dialect.refineError !== undefined
        ? dialect.refineError({ code, message, data })
        : (data === undefined ? {} : dialect.errorData?.(data) ?? {})
    )
    // Structured `dialect.errorData` kinds outrank generic RPC codes; `refineError`
    // heuristics never override `-32600..2`, and override `-32000` only for explicit
    // quota/refusal/invalid refinements so quota exhaustion never falsely writes
    // `"signed-out"` or wipes catalog.
    const codeClass: FailureClass | undefined = code === -32000 ? "auth"
      : code === -32601 || code === -32600 || code === -32602 ? "invalid" : undefined
    if (refine.rawKind !== undefined) this.errorKind = refine.rawKind
    if (refine.userMessage !== undefined) this.userMessage = refine.userMessage
    if (refine.lockHolderPid !== undefined) this.lockHolderPid = refine.lockHolderPid
    if (refine.loadFailure !== undefined) this.loadFailure = refine.loadFailure
    this.retryable = data?.["retryable"] === true || refine.retryable === true
    // An explicit dialect refinement (quota/refusal/invalid) outranks the
    // `-32000` code default; heuristics never override -32600..2.
    const refinedWinsOn32000 = code === -32000 &&
      (refine.failureClass === "quota" || refine.failureClass === "refusal" || refine.failureClass === "invalid" || refine.failureClass === "unknown")
    // A refinement that merely delegates the dialect's structured
    // `errorData` read keeps that structured kind's precedence over generic
    // RPC codes; pure `refineError` heuristics still never override
    // -32600..2 (antigravity/claude/cursor/copilot carry no `errorData`).
    const structuredClass =
      refinementOverride === undefined && data !== undefined ? dialect.errorData?.(data)?.failureClass : undefined
    const refinedClass = refinedWinsOn32000
      ? refine.failureClass
      : structuredClass !== undefined && refine.failureClass === structuredClass
        ? structuredClass
        : refinementOverride === undefined && codeClass !== undefined && dialect.refineError !== undefined
          ? codeClass
          : refine.failureClass ?? codeClass
    this.failureClass = refinedClass ?? (this.retryable ? "retryable" : "unknown")
    this.permanentFailure = this.failureClass === "quota"
      ? undefined
      : this.failureClass === "auth" ? "authentication required"
        : code === -32601 ? "unsupported operation"
          : this.failureClass === "invalid" || code === -32600 || code === -32602 ? "invalid request" : undefined
    this.terminal = codeClass !== undefined || TERMINAL_FAILURE_CLASSES.has(this.failureClass)
  }

  static fromQuotaStopReason(stopReason: string, dialect: WireDialect): AcpError {
    return new AcpError(
      -32011,
      `Prompt stopped with ${stopReason}`,
      undefined,
      "session/prompt",
      dialect,
      { rawKind: stopReason, failureClass: "quota", retryable: false },
    )
  }
}

export interface PendingPrompt {
  chunks: string[]
  thoughts: string[]
}

export interface PermissionOption {
  readonly optionId?: string
  readonly id?: string
  readonly name?: string
  readonly kind?: string
  readonly _meta?: unknown
  readonly securityWarning?: SecurityWarning
}

export { asPlainRecord as asRecord } from "./protocol/plain-record"

export const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
export const asNumber = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
export const asBoolean = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined)

export const systemPromptCapabilityOf = (
  agentCapabilities: AcpJsonObject | undefined,
): { readonly append: boolean; readonly override: boolean } => {
  const capabilities = asPlainRecord(agentCapabilities)
  const sessionCapabilities = asPlainRecord(capabilities?.sessionCapabilities)
  const systemPrompt = sessionCapabilities?.systemPrompt
  const append = systemPrompt === true || asPlainRecord(systemPrompt) !== undefined
  if (!append) return { append: false, override: false }
  const mode = asPlainRecord(asPlainRecord(systemPrompt)?.mode)
  const override = mode?.override === true || asPlainRecord(mode?.override) !== undefined
  return { append: true, override }
}

export const wireSystemPromptFor = (
  input: AcpSystemPromptInput | undefined,
  agentCapabilities: AcpJsonObject | undefined,
): AcpSystemPromptInput | undefined => {
  if (input === undefined) return undefined
  const capability = systemPromptCapabilityOf(agentCapabilities)
  if (!capability.append) throw new Error("session does not advertise systemPrompt capability")
  if (input.mode === "override" && !capability.override) throw new Error("session does not advertise systemPrompt override capability")
  if (!Array.isArray(input.content) || input.content.length === 0) throw new Error("systemPrompt content must be non-empty")
  return input
}


export interface ToolDiff {
  readonly type: "diff"
  readonly path: string
  readonly oldText?: string | null
  readonly newText: string
}

export interface ToolResourceBlock {
  readonly type: "resource"
  readonly uri?: string
  readonly name?: string
  readonly mimeType?: string
  readonly description?: string
  readonly sizeBytes?: number
  readonly text?: string
}

export interface ToolImageBlock {
  readonly type: "image"
  readonly mimeType?: string
  readonly uri?: string
  readonly dataBytes?: number
}

export interface ToolAudioBlock {
  readonly type: "audio"
  readonly mimeType?: string
  readonly dataBytes?: number
}

export interface ToolTerminalBlock {
  readonly type: "terminal"
  readonly terminalId: string
}

export type ToolBlock =
  | { readonly type: "text"; readonly text: string }
  | ToolDiff
  | ToolResourceBlock
  | ToolImageBlock
  | ToolAudioBlock
  | ToolTerminalBlock


export type AcpJson = null | string | number | boolean | AcpJson[] | { [key: string]: AcpJson }
export type AcpJsonObject = { [key: string]: AcpJson }

// SET-02 (REQ-SETUP-06): the initialize response is the bounded probe
// tier's only payload. It is parsed once at the wire seam into typed sparse
// data — every absent or wrong-typed field stays absent, never guessed;
// `meta` carries the raw `_meta` record verbatim so a caller can label
// vendor extensions without this module knowing them.
export interface InitializeAgentInfo {
  readonly name?: string
  readonly title?: string
  readonly version?: string
}

export interface InitializeAuthMethod {
  readonly id: string
  readonly name?: string
  readonly description?: string
}

export interface InitializeResult {
  readonly protocolVersion?: number
  readonly agentInfo?: InitializeAgentInfo
  readonly agentCapabilities?: AcpJsonObject
  // Vendor `_meta` keys found inside the capabilities subtree: path + value
  // shape only — the payloads themselves are stripped at this boundary and
  // never ride the typed result (a vendor can place secrets under `_meta`).
  readonly capabilitiesMeta?: readonly { readonly key: string; readonly shape: "record" | "array" | "scalar" }[]
  readonly authMethods?: readonly InitializeAuthMethod[]
  readonly meta?: AcpJsonObject
}


export interface ForeignToolUpdate {
  readonly event: "call" | "update"
  readonly toolCallId: string
  readonly name?: string
  readonly status?: string
  readonly data: AcpJsonObject
}

