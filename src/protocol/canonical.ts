// Canonical ACP v2 Preview contract from the installed stable v2 schema.
// Wire dialects terminate at the protocol edge, so canonical values carry no
// v1 method names, vendor keys, or active provider state.
import type { CanonicalMcpServerEntry, CanonicalSystemPrompt } from "./mcp-bridge-types"

export type {
  CanonicalMcpHeader, CanonicalMcpHeaderList, CanonicalMcpRemoteServer, CanonicalMcpServerEntry,
  CanonicalMcpStdioServer, CanonicalSystemPrompt,
} from "./mcp-bridge-types"

export const CANONICAL_PROTOCOL_VERSION = 2

export type CanonicalSessionId = string
export type CanonicalMessageId = string
export type CanonicalToolCallId = string
export type CanonicalTerminalId = string
export type CanonicalAbsolutePath = string

const CANONICAL_UNKNOWN_VARIANT: unique symbol = Symbol("canonical.unknown-variant")

export type CanonicalUnknownVariant<T> = T & { readonly [CANONICAL_UNKNOWN_VARIANT]: true }

export type CanonicalOpenTypeVariant = CanonicalUnknownVariant<{
  readonly type: string
  readonly [key: string]: unknown
}>

export type CanonicalOpenStateUpdate = CanonicalUnknownVariant<{
  readonly state: string
  readonly [key: string]: unknown
}>

export interface CanonicalError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface CanonicalImplementation {
  readonly name: string
  readonly version: string
  readonly title?: string | null
}

export interface CanonicalAuthMethod {
  readonly methodId: string
  readonly name: string
  readonly description?: string | null
  readonly type?: string | null
}

export interface CanonicalCapabilityObject {
  readonly supported: boolean
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export interface CanonicalPromptCapabilities {
  readonly image: CanonicalCapabilityObject | null
  readonly audio: CanonicalCapabilityObject | null
  readonly embeddedContext: CanonicalCapabilityObject | null
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export interface CanonicalMcpCapabilities {
  readonly stdio: CanonicalCapabilityObject | null
  readonly http: CanonicalCapabilityObject | null
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export interface CanonicalSessionCapabilities {
  readonly prompt: CanonicalPromptCapabilities | null
  readonly mcp: CanonicalMcpCapabilities | null
  readonly delete: boolean
  readonly additionalDirectories: boolean
  readonly systemPrompt: boolean
}

export interface CanonicalAgentCapabilities {
  readonly session: CanonicalSessionCapabilities | null
  readonly auth: boolean
}

export interface CanonicalInitializeRequest {
  readonly protocolVersion: typeof CANONICAL_PROTOCOL_VERSION
  readonly info: CanonicalImplementation
}

export interface CanonicalInitializeResponse {
  readonly protocolVersion: typeof CANONICAL_PROTOCOL_VERSION
  readonly info: CanonicalImplementation
  readonly capabilities: CanonicalAgentCapabilities | null
  readonly authMethods: readonly CanonicalAuthMethod[]
}

export type CanonicalContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string; readonly uri?: string | null }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | {
      readonly type: "resource_link"
      readonly uri: string
      readonly name: string
      readonly mimeType?: string | null
      readonly description?: string | null
      readonly size?: number | null
    }
  | {
      readonly type: "resource"
      readonly resource: {
        readonly uri: string
        readonly mimeType?: string | null
        readonly text?: string | null
        readonly blob?: string | null
      }
    }
  | CanonicalOpenTypeVariant

export type CanonicalDiffChange =
  | { readonly operation: "add" | "delete" | "modify"; readonly path: CanonicalAbsolutePath }
  | { readonly operation: "move" | "copy"; readonly oldPath: CanonicalAbsolutePath; readonly path: CanonicalAbsolutePath }
  | { readonly operation: string; readonly [key: string]: unknown }

export type CanonicalToolCallContent =
  | { readonly type: "content"; readonly content: CanonicalContentBlock }
  | { readonly type: "diff"; readonly changes: readonly CanonicalDiffChange[]; readonly patch?: { readonly format: string; readonly text: string } | null }
  | { readonly type: "terminal"; readonly terminalId: CanonicalTerminalId }
  | { readonly type: "session"; readonly sessionId: CanonicalSessionId }
  | CanonicalOpenTypeVariant

export interface CanonicalConfigSelectOption {
  readonly value: string
  readonly name: string
  readonly description?: string | null
}

export interface CanonicalConfigSelectGroup {
  readonly groupId: string
  readonly name: string
  readonly options: readonly CanonicalConfigSelectOption[]
}

export type CanonicalConfigSelectOptions =
  | readonly CanonicalConfigSelectOption[]
  | readonly CanonicalConfigSelectGroup[]

export interface CanonicalConfigOptionBase {
  readonly configId: string
  readonly name: string
  readonly description?: string | null
  readonly category?: string | null
}

export type CanonicalConfigOption =
  | ({ readonly type: "select"; readonly currentValue: string; readonly options: CanonicalConfigSelectOptions } & CanonicalConfigOptionBase)
  | ({ readonly type: "boolean"; readonly currentValue: boolean } & CanonicalConfigOptionBase)
  | (CanonicalOpenTypeVariant & CanonicalConfigOptionBase)

export interface CanonicalAvailableCommand {
  readonly name: string
  readonly description: string
  readonly input?: { readonly type: "text"; readonly hint: string } | null
}

export interface CanonicalNewSessionRequest {
  readonly cwd: CanonicalAbsolutePath
  readonly additionalDirectories?: readonly CanonicalAbsolutePath[]
  readonly mcpServers?: readonly CanonicalMcpServerEntry[]
  readonly systemPrompt?: CanonicalSystemPrompt
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export interface CanonicalSessionSnapshot {
  readonly configOptions?: readonly CanonicalConfigOption[]
  readonly availableCommands?: readonly CanonicalAvailableCommand[]
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export interface CanonicalNewSessionResponse extends CanonicalSessionSnapshot {
  readonly sessionId: CanonicalSessionId
}

export type CanonicalResumeSessionResponse = CanonicalSessionSnapshot

export type CanonicalReplayFrom =
  | { readonly type: "start" }
  | CanonicalOpenTypeVariant

export interface CanonicalResumeSessionRequest {
  readonly sessionId: CanonicalSessionId
  readonly cwd: CanonicalAbsolutePath
  readonly additionalDirectories?: readonly CanonicalAbsolutePath[]
  readonly replayFrom?: CanonicalReplayFrom | null
  readonly mcpServers?: readonly CanonicalMcpServerEntry[]
  readonly systemPrompt?: CanonicalSystemPrompt
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export interface CanonicalPromptRequest {
  readonly sessionId: CanonicalSessionId
  readonly prompt: readonly CanonicalContentBlock[]
  readonly idempotencyKey?: string | null
}

export interface CanonicalPromptResponse {
  readonly messageId: CanonicalMessageId
}

export interface CanonicalCancelSessionNotification {
  readonly sessionId: CanonicalSessionId
}

export type CanonicalBackgroundWork =
  | { readonly type: "terminal"; readonly terminalId: CanonicalTerminalId }
  | { readonly type: "tool_call"; readonly toolCallId: CanonicalToolCallId }
  | { readonly type: "subagent"; readonly sessionId: CanonicalSessionId }
  | CanonicalOpenTypeVariant

interface CanonicalBackgroundState {
  readonly background?: readonly CanonicalBackgroundWork[] | null
}

export type CanonicalStateUpdate =
  | (CanonicalBackgroundState & { readonly state: "running" })
  | (CanonicalBackgroundState & { readonly state: "idle"; readonly stopReason?: string | null; readonly error?: CanonicalError | null })
  | (CanonicalBackgroundState & { readonly state: "requires_action" })
  | (CanonicalBackgroundState & { readonly state: "unknown" })
  | CanonicalOpenStateUpdate

export interface CanonicalContentChunk {
  readonly messageId?: CanonicalMessageId | null
  readonly content: CanonicalContentBlock
}

export interface CanonicalMessageSnapshot {
  readonly messageId: CanonicalMessageId
  readonly content?: readonly CanonicalContentBlock[] | null
}

export interface CanonicalToolCallUpdate {
  readonly toolCallId: CanonicalToolCallId
  readonly name?: string | null
  readonly title?: string | null
  readonly kind?: string | null
  readonly status?: string | null
  readonly content?: readonly CanonicalToolCallContent[] | null
  readonly locations?: readonly { readonly path: CanonicalAbsolutePath; readonly line?: number | null }[] | null
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
}

export interface CanonicalTerminalExitStatus {
  readonly exitCode?: number | null
  readonly signal?: string | null
}

export interface CanonicalTerminalUpdate {
  readonly terminalId: CanonicalTerminalId
  readonly command?: string | null
  readonly cwd?: CanonicalAbsolutePath | null
  readonly output?: { readonly data: string } | null
  readonly exitStatus?: CanonicalTerminalExitStatus | null
  readonly size?: { readonly columns: number; readonly rows: number } | null
}

export interface CanonicalPlanEntry {
  readonly content: string
  readonly priority: string
  readonly status: string
}

export type CanonicalPlanUpdateContent =
  | { readonly type: "items"; readonly planId: string; readonly entries: readonly CanonicalPlanEntry[] }
  | {
      readonly type: "markdown"
      readonly planId: string
      readonly content: string
      readonly path?: CanonicalAbsolutePath | null
    }
  | CanonicalOpenTypeVariant

export const CANONICAL_SESSION_UPDATE_TAGS = [
  "user_message_chunk",
  "user_message",
  "agent_message_chunk",
  "agent_message",
  "agent_thought_chunk",
  "agent_thought",
  "state_update",
  "tool_call_content_chunk",
  "tool_call_update",
  "terminal_update",
  "terminal_output_chunk",
  "plan_update",
  "plan_removed",
  "available_commands_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
  "notice",
  "compaction_update",
  "compaction_summary_chunk",
  "replay_complete",
  "subagent_update",
  "session_message",
  "session_message_chunk",
] as const

export type CanonicalNamedSessionUpdateTag = (typeof CANONICAL_SESSION_UPDATE_TAGS)[number]

export interface CanonicalSessionUpdatePayloads {
  readonly user_message_chunk: CanonicalContentChunk
  readonly user_message: CanonicalMessageSnapshot
  readonly agent_message_chunk: CanonicalContentChunk
  readonly agent_message: CanonicalMessageSnapshot
  readonly agent_thought_chunk: CanonicalContentChunk
  readonly agent_thought: CanonicalMessageSnapshot
  readonly state_update: CanonicalStateUpdate
  readonly tool_call_content_chunk: {
    readonly toolCallId: CanonicalToolCallId
    readonly content: CanonicalToolCallContent
  }
  readonly tool_call_update: CanonicalToolCallUpdate
  readonly terminal_update: CanonicalTerminalUpdate
  readonly terminal_output_chunk: { readonly terminalId: CanonicalTerminalId; readonly data: string }
  readonly plan_update: { readonly plan: CanonicalPlanUpdateContent }
  readonly plan_removed: { readonly planId: string }
  readonly available_commands_update: { readonly availableCommands: readonly CanonicalAvailableCommand[] }
  readonly config_option_update: { readonly configOptions: readonly CanonicalConfigOption[] }
  readonly session_info_update: { readonly title?: string | null; readonly updatedAt?: string | null }
  readonly usage_update: {
    readonly used?: number | null
    readonly size?: number | null
    readonly cost?: { readonly amount: number; readonly currency: string } | null
  }
  readonly notice: { readonly severity: string; readonly title: string; readonly description?: string | null }
  readonly compaction_update: {
    readonly compactionId: string
    readonly status?: string | null
    readonly summary?: readonly CanonicalContentBlock[] | null
    readonly error?: string | null
  }
  readonly compaction_summary_chunk: { readonly compactionId: string; readonly content: CanonicalContentBlock }
  readonly replay_complete: Record<never, never>
  readonly subagent_update: {
    readonly sessionId: CanonicalSessionId
    readonly title?: string | null
    readonly description?: string | null
    readonly capabilities?: { readonly cancel: boolean } | null
    readonly state?: CanonicalStateUpdate | null
    readonly cwd?: CanonicalAbsolutePath | null
    readonly additionalDirectories?: readonly CanonicalAbsolutePath[] | null
  }
  readonly session_message: {
    readonly messageId: CanonicalMessageId
    readonly senderSessionId?: CanonicalSessionId | null
    readonly recipientSessionId?: CanonicalSessionId | null
    readonly senderMessageId?: CanonicalMessageId | null
    readonly recipientMessageId?: CanonicalMessageId | null
    readonly content?: readonly CanonicalContentBlock[] | null
  }
  readonly session_message_chunk: { readonly messageId: CanonicalMessageId; readonly content: CanonicalContentBlock }
}

export type CanonicalNamedSessionUpdate = {
  readonly [Tag in CanonicalNamedSessionUpdateTag]: {
    readonly sessionUpdate: Tag
  } & CanonicalSessionUpdatePayloads[Tag]
}[CanonicalNamedSessionUpdateTag]

export interface CanonicalCustomSessionUpdate {
  readonly sessionUpdate: `_${string}`
  readonly [key: string]: unknown
}

export type CanonicalUnknownSessionUpdate = CanonicalUnknownVariant<{
  readonly sessionUpdate: string
  readonly [key: string]: unknown
}>

export type CanonicalSessionUpdate =
  | CanonicalNamedSessionUpdate
  | CanonicalCustomSessionUpdate
  | CanonicalUnknownSessionUpdate

export const isCanonicalSessionUpdate = <Tag extends CanonicalNamedSessionUpdateTag>(
  update: CanonicalSessionUpdate,
  tag: Tag,
): update is Extract<CanonicalNamedSessionUpdate, { readonly sessionUpdate: Tag }> => update.sessionUpdate === tag

export interface CanonicalSessionNotification {
  readonly sessionId: CanonicalSessionId
  readonly update: CanonicalSessionUpdate
}

export type CanonicalSessionUpdateTagKind = "named" | "custom" | "unknown"

const NAMED_SESSION_UPDATE_TAGS: ReadonlySet<string> = new Set(CANONICAL_SESSION_UPDATE_TAGS)

const isCustomSessionUpdateTag = (tag: string): tag is `_${string}` => tag.startsWith("_")

export const classifySessionUpdateTag = (tag: string): CanonicalSessionUpdateTagKind => {
  if (NAMED_SESSION_UPDATE_TAGS.has(tag)) return "named"
  return isCustomSessionUpdateTag(tag) ? "custom" : "unknown"
}

export const preserveCustomSessionUpdate = (
  value: Readonly<Record<string, unknown>>,
): CanonicalCustomSessionUpdate | undefined => {
  const tag = value["sessionUpdate"]
  if (typeof tag !== "string" || !isCustomSessionUpdateTag(tag)) return undefined
  return { ...value, sessionUpdate: tag }
}

export const preserveUnknownSessionUpdate = (
  value: Readonly<Record<string, unknown>>,
): CanonicalUnknownSessionUpdate | undefined => {
  const tag = value["sessionUpdate"]
  if (typeof tag !== "string" || isCustomSessionUpdateTag(tag) || NAMED_SESSION_UPDATE_TAGS.has(tag)) {
    return undefined
  }
  return { ...value, sessionUpdate: tag, [CANONICAL_UNKNOWN_VARIANT]: true }
}

export const preserveOpenTypeVariant = (
  value: Readonly<Record<string, unknown>>,
): CanonicalOpenTypeVariant | undefined => {
  const type = value["type"]
  if (typeof type !== "string") return undefined
  return { ...value, type, [CANONICAL_UNKNOWN_VARIANT]: true }
}

export const preserveOpenStateUpdate = (
  value: Readonly<Record<string, unknown>>,
): CanonicalOpenStateUpdate | undefined => {
  const state = value["state"]
  if (typeof state !== "string") return undefined
  return { ...value, state, [CANONICAL_UNKNOWN_VARIANT]: true }
}

export interface CanonicalHostReadTextFileRequest { readonly sessionId: CanonicalSessionId; readonly path: CanonicalAbsolutePath; readonly line?: number | null; readonly limit?: number | null }
export interface CanonicalHostReadTextFileResult { readonly content: string }
export interface CanonicalHostWriteTextFileRequest { readonly sessionId: CanonicalSessionId; readonly path: CanonicalAbsolutePath; readonly content: string }
export interface CanonicalHostCreateTerminalRequest { readonly sessionId: CanonicalSessionId; readonly command: string; readonly args?: readonly string[]; readonly env?: readonly { readonly name: string; readonly value: string }[]; readonly cwd?: CanonicalAbsolutePath | null; readonly outputByteLimit?: number | null }
export interface CanonicalHostCreateTerminalResult { readonly terminalId: CanonicalTerminalId }
export interface CanonicalHostTerminalRequest { readonly sessionId: CanonicalSessionId; readonly terminalId: CanonicalTerminalId }
export interface CanonicalHostTerminalOutputResult { readonly output: string; readonly truncated: boolean; readonly exitStatus: CanonicalTerminalExitStatus | null }
export interface CanonicalHostWaitForTerminalExitResult { readonly exitCode: number | null; readonly signal: string | null }

export type CanonicalHostReadTextFile = (request: CanonicalHostReadTextFileRequest) => Promise<CanonicalHostReadTextFileResult>
export type CanonicalHostWriteTextFile = (request: CanonicalHostWriteTextFileRequest) => Promise<void>
export type CanonicalHostCreateTerminal = (request: CanonicalHostCreateTerminalRequest) => Promise<CanonicalHostCreateTerminalResult>
export type CanonicalHostTerminalOutput = (request: CanonicalHostTerminalRequest) => Promise<CanonicalHostTerminalOutputResult>
export type CanonicalHostWaitForTerminalExit = (request: CanonicalHostTerminalRequest) => Promise<CanonicalHostWaitForTerminalExitResult>
export type CanonicalHostKillTerminal = (request: CanonicalHostTerminalRequest) => Promise<void>
export type CanonicalHostReleaseTerminal = (request: CanonicalHostTerminalRequest) => Promise<void>

export interface CanonicalTurnSettlement {
  readonly state: "idle"
  readonly stopReason: string | null
  readonly error?: CanonicalError | null
}

export type CanonicalSetConfigOptionRequest =
  | { readonly sessionId: CanonicalSessionId; readonly configId: string; readonly type: "id"; readonly value: string }
  | { readonly sessionId: CanonicalSessionId; readonly configId: string; readonly type: "boolean"; readonly value: boolean }

export interface CanonicalHostCallbacks {
  readonly readTextFile?: CanonicalHostReadTextFile
  readonly writeTextFile?: CanonicalHostWriteTextFile
  readonly createTerminal?: CanonicalHostCreateTerminal
  readonly terminalOutput?: CanonicalHostTerminalOutput
  readonly waitForTerminalExit?: CanonicalHostWaitForTerminalExit
  readonly killTerminal?: CanonicalHostKillTerminal
  readonly releaseTerminal?: CanonicalHostReleaseTerminal
}
