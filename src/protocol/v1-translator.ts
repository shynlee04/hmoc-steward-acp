import { preserveOpenStateUpdate, preserveOpenTypeVariant } from "./canonical"
import { decodeV1DiffContent } from "./v1-diff"
import { applyV1ModeChange } from "./v1-mode"
import {
  buildV1LoadSessionRequest,
  buildV1NewSessionRequest,
  buildV1ResumeSessionRequest,
} from "./mcp-bridge-types"
import type { V1ContinuationParams, V1ContinuationRequest, V1NewSessionParams } from "./mcp-bridge-types"
import {
  v1ConfigOptionsToCanonical,
  type V1ConfigOptionTranslation,
  type V1TranslationIssue,
} from "./config-projection"
import type {
  CanonicalAvailableCommand, CanonicalBackgroundWork, CanonicalConfigOption, CanonicalContentBlock,
  CanonicalHostCallbacks, CanonicalHostTerminalRequest, CanonicalNewSessionRequest, CanonicalPlanEntry,
  CanonicalPlanUpdateContent, CanonicalPromptRequest, CanonicalResumeSessionRequest, CanonicalSessionUpdate,
  CanonicalSetConfigOptionRequest, CanonicalStateUpdate, CanonicalToolCallContent, CanonicalToolCallUpdate,
  CanonicalTurnSettlement,
} from "./canonical"

export type V1HostMethod = "fs/read_text_file" | "fs/write_text_file" | "terminal/create" | "terminal/output" | "terminal/wait_for_exit" | "terminal/kill" | "terminal/release"

export type V1TranslationMethod = V1HostMethod | "session/prompt"

export type V1TranslationFailure =
  | { readonly kind: "unsupported-capability"; readonly method: V1HostMethod }
  | { readonly kind: "invalid-params"; readonly method: V1TranslationMethod }

export class V1TranslationError extends Error {
  readonly failure: V1TranslationFailure
  constructor(failure: V1TranslationFailure) {
    super(`ACP v1 translation refused: ${failure.kind} (${failure.method})`)
    this.name = "V1TranslationError"
    this.failure = failure
  }
}
export { v1ConfigOptionsToCanonical, type V1ConfigOptionTranslation, type V1TranslationIssue }

export type V1UpdateTranslation =
  | { readonly kind: "translated"; readonly update: CanonicalSessionUpdate; readonly issues: readonly V1TranslationIssue[] }
  | { readonly kind: "skipped"; readonly issue: V1TranslationIssue }

const invalid = (method: V1TranslationMethod): V1TranslationError => new V1TranslationError({ kind: "invalid-params", method })
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined => (isRecord(value) ? value : undefined)
const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
const requireRecord = (value: unknown, method: V1TranslationMethod): Readonly<Record<string, unknown>> =>
  recordOf(value) ?? (() => { throw invalid(method) })()
const requireString = (record: Readonly<Record<string, unknown>>, key: string, method: V1TranslationMethod): string =>
  stringOf(record[key]) ?? (() => { throw invalid(method) })()
const optionalString = (record: Readonly<Record<string, unknown>>, key: string, method: V1TranslationMethod): string | undefined => {
  const value = record[key]
  return value == null ? undefined : stringOf(value) ?? (() => { throw invalid(method) })()
}
const optionalNumber = (record: Readonly<Record<string, unknown>>, key: string, method: V1TranslationMethod): number | undefined => {
  const value = record[key]
  if (value == null) return undefined
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(method)
  return value
}
const stringArrayOf = (value: unknown, method: V1TranslationMethod): readonly string[] | undefined => {
  if (value == null) return undefined
  if (!Array.isArray(value)) throw invalid(method)
  return value.map((item) => stringOf(item) ?? (() => { throw invalid(method) })())
}
const envArrayOf = (value: unknown, method: V1TranslationMethod): readonly { readonly name: string; readonly value: string }[] | undefined => {
  if (value == null) return undefined
  if (!Array.isArray(value)) throw invalid(method)
  return value.map((item) => {
    const record = requireRecord(item, method)
    return { name: requireString(record, "name", method), value: requireString(record, "value", method) }
  })
}

export interface V1HostBindings {
  readonly readTextFile: (params: unknown) => Promise<{ readonly content: string }>
  readonly writeTextFile: (params: unknown) => Promise<Record<never, never>>
  readonly createTerminal: (params: unknown) => Promise<{ readonly terminalId: string }>
  readonly terminalOutput: (params: unknown) => Promise<{ readonly output: string; readonly truncated: boolean; readonly exitStatus?: { readonly exitCode?: number | null; readonly signal?: string | null } | null }>
  readonly waitForTerminalExit: (params: unknown) => Promise<{ readonly exitCode: number | null; readonly signal: string | null }>
  readonly killTerminal: (params: unknown) => Promise<Record<never, never>>
  readonly releaseTerminal: (params: unknown) => Promise<Record<never, never>>
}
const capabilityOf = <T>(callback: T | undefined, method: V1HostMethod): T => {
  if (callback === undefined) throw new V1TranslationError({ kind: "unsupported-capability", method })
  return callback
}

export const bindV1HostCallbacks = (host: CanonicalHostCallbacks): V1HostBindings => {
  const terminalParams = (params: unknown, method: V1HostMethod): CanonicalHostTerminalRequest => {
    const record = requireRecord(params, method)
    return { sessionId: requireString(record, "sessionId", method), terminalId: requireString(record, "terminalId", method) }
  }
  const terminalCall = <T>(callback: ((request: CanonicalHostTerminalRequest) => Promise<T>) | undefined, method: V1HostMethod, params: unknown): Promise<T> =>
    capabilityOf(callback, method)(terminalParams(params, method))
  return {
    readTextFile: async (params) => {
      const method = "fs/read_text_file", record = requireRecord(params, method)
      const line = optionalNumber(record, "line", method), limit = optionalNumber(record, "limit", method)
      const result = await capabilityOf(host.readTextFile, method)({ sessionId: requireString(record, "sessionId", method), path: requireString(record, "path", method), ...(line === undefined ? {} : { line }), ...(limit === undefined ? {} : { limit }) })
      return { content: result.content }
    },
    writeTextFile: async (params) => {
      const method = "fs/write_text_file", record = requireRecord(params, method)
      await capabilityOf(host.writeTextFile, method)({ sessionId: requireString(record, "sessionId", method), path: requireString(record, "path", method), content: requireString(record, "content", method) })
      return {}
    },
    createTerminal: async (params) => {
      const method = "terminal/create", record = requireRecord(params, method)
      const args = stringArrayOf(record["args"], method), env = envArrayOf(record["env"], method)
      const cwd = optionalString(record, "cwd", method), outputByteLimit = optionalNumber(record, "outputByteLimit", method)
      const result = await capabilityOf(host.createTerminal, method)({ sessionId: requireString(record, "sessionId", method), command: requireString(record, "command", method), ...(args === undefined ? {} : { args }), ...(env === undefined ? {} : { env }), ...(cwd === undefined ? {} : { cwd }), ...(outputByteLimit === undefined ? {} : { outputByteLimit }) })
      return { terminalId: result.terminalId }
    },
    terminalOutput: async (params) => {
      const result = await terminalCall(host.terminalOutput, "terminal/output", params)
      return { output: result.output, truncated: result.truncated, ...(result.exitStatus === undefined ? {} : { exitStatus: result.exitStatus }) }
    },
    waitForTerminalExit: async (params) => {
      const result = await terminalCall(host.waitForTerminalExit, "terminal/wait_for_exit", params)
      return { exitCode: result.exitCode, signal: result.signal }
    },
    killTerminal: async (params) => {
      await terminalCall(host.killTerminal, "terminal/kill", params)
      return {}
    },
    releaseTerminal: async (params) => {
      await terminalCall(host.releaseTerminal, "terminal/release", params)
      return {}
    },
  }
}
const CONTENT_TYPES = ["text", "image", "audio", "resource_link", "resource"] as const
const decodeContent = (value: unknown): CanonicalContentBlock | undefined => {
  const record = recordOf(value)
  const type = record === undefined ? undefined : stringOf(record["type"])
  if (record === undefined || type === undefined) return undefined
  if (type === "text") {
    const text = stringOf(record["text"])
    return text === undefined ? undefined : { type, text }
  }
  if (type === "image" || type === "audio") {
    const data = stringOf(record["data"]), mimeType = stringOf(record["mimeType"])
    if (data === undefined || mimeType === undefined) return undefined
    const uri = type === "image" ? stringOf(record["uri"]) : undefined
    return type === "image" ? { type, data, mimeType, ...(uri === undefined ? {} : { uri }) } : { type, data, mimeType }
  }
  if (type === "resource_link") {
    const uri = stringOf(record["uri"]), name = stringOf(record["name"])
    if (uri === undefined || name === undefined) return undefined
    const mimeType = stringOf(record["mimeType"]), description = stringOf(record["description"])
    return { type, uri, name, ...(mimeType === undefined ? {} : { mimeType }), ...(description === undefined ? {} : { description }), ...(typeof record["size"] === "number" ? { size: record["size"] } : {}) }
  }
  if (type === "resource") {
    const resource = recordOf(record["resource"])
    const uri = resource === undefined ? undefined : stringOf(resource["uri"])
    const text = resource === undefined ? undefined : stringOf(resource["text"]), blob = resource === undefined ? undefined : stringOf(resource["blob"])
    if (uri === undefined || (text === undefined && blob === undefined)) return undefined
    const mimeType = resource === undefined ? undefined : stringOf(resource["mimeType"])
    return { type, resource: { uri, ...(mimeType === undefined ? {} : { mimeType }), ...(text === undefined ? {} : { text }), ...(blob === undefined ? {} : { blob }) } }
  }
  return preserveOpenTypeVariant({ ...record, type })
}
const decodeAll = <T>(value: unknown, decode: (item: unknown) => T | undefined): T[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const decoded: T[] = []
  for (const item of value) {
    const entry = decode(item)
    if (entry === undefined) return undefined
    decoded.push(entry)
  }
  return decoded
}
// ACP v1 schema marks `availableCommands` with `x-deserialize-skip-invalid-items: true`.
const decodeSkippingInvalid = <T>(value: unknown, decode: (item: unknown) => T | undefined): T[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const decoded: T[] = []
  for (const item of value) {
    const entry = decode(item)
    if (entry !== undefined) decoded.push(entry)
  }
  return decoded
}
const decodeToolContent = (value: unknown): CanonicalToolCallContent | undefined => {
  const record = recordOf(value)
  const type = record === undefined ? undefined : stringOf(record["type"])
  if (record === undefined || type === undefined) return undefined
  if (type === "content") {
    const content = decodeContent(record["content"])
    return content === undefined ? undefined : { type, content }
  }
  if (type === "diff") return decodeV1DiffContent(record)
  if (type === "terminal" || type === "session") {
    const id = stringOf(record[type === "terminal" ? "terminalId" : "sessionId"])
    return id === undefined ? undefined : type === "terminal" ? { type, terminalId: id } : { type, sessionId: id }
  }
  return preserveOpenTypeVariant({ ...record, type })
}
const decodeContentList = (value: unknown): readonly CanonicalContentBlock[] | undefined => decodeAll(value, decodeContent)
const decodeToolContents = (value: unknown): readonly CanonicalToolCallContent[] | undefined => decodeAll(value, decodeToolContent)

export { v1ModeChangeToConfigOption, v1ModesToCanonicalConfigOption } from "./v1-mode"
const decodePlanEntry = (item: unknown): CanonicalPlanEntry | undefined => {
  const record = recordOf(item)
  const content = record === undefined ? undefined : stringOf(record["content"]), priority = record === undefined ? undefined : stringOf(record["priority"]), status = record === undefined ? undefined : stringOf(record["status"])
  return content === undefined || priority === undefined || status === undefined ? undefined : { content, priority, status }
}

const isAbsPath = (value: string): boolean => !value.includes("\0") && (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value))
const decodeStructuredPlan = (value: unknown): CanonicalPlanUpdateContent | undefined => {
  const rec = recordOf(value)
  if (rec === undefined) return undefined
  const type = stringOf(rec["type"]), planId = stringOf(rec["planId"])
  if (planId === undefined || planId.trim() === "") return undefined
  if (type === "markdown") {
    const content = stringOf(rec["content"])
    if (content === undefined) return undefined
    const rawPath = rec["path"]
    if (rawPath !== undefined && rawPath !== null && (typeof rawPath !== "string" || !isAbsPath(rawPath))) return undefined
    return { type: "markdown", planId, content, ...(typeof rawPath === "string" ? { path: rawPath } : {}) }
  }
  if (type === "items") {
    const decoded = decodeAll(rec["entries"], decodePlanEntry)
    return decoded === undefined ? undefined : { type: "items", planId, entries: decoded }
  }
  return undefined
}
const decodeLegacyPlan = (record: Readonly<Record<string, unknown>>): CanonicalPlanUpdateContent | undefined => {
  const decoded = decodeAll(record["entries"], decodePlanEntry)
  return decoded === undefined ? undefined : { type: "items", planId: "v1", entries: decoded }
}
const decodeBackgroundWork = (item: unknown): CanonicalBackgroundWork | undefined => {
  const record = recordOf(item)
  const type = record === undefined ? undefined : stringOf(record["type"])
  if (record === undefined || type === undefined) return undefined
  if (type === "terminal" || type === "tool_call" || type === "subagent") {
    const id = stringOf(record[type === "terminal" ? "terminalId" : type === "tool_call" ? "toolCallId" : "sessionId"])
    return id === undefined ? undefined : type === "terminal" ? { type, terminalId: id } : type === "tool_call" ? { type, toolCallId: id } : { type, sessionId: id }
  }
  return preserveOpenTypeVariant({ ...record, type })
}
const decodeChildState = (value: unknown): CanonicalStateUpdate | undefined => {
  const record = recordOf(value)
  const state = record === undefined ? undefined : stringOf(record["state"])
  if (record === undefined || state === undefined) return undefined
  const background = decodeAll(record["background"], decodeBackgroundWork)
  const carried = background === undefined ? {} : { background }
  if (state === "running") return { state, ...carried }
  if (state === "requires_action") return { state, ...carried }
  if (state === "unknown") return { state, ...carried }
  if (state === "idle") return { state, ...carried, stopReason: stringOf(record["stopReason"]) ?? null }
  return preserveOpenStateUpdate({ ...record, state })
}
const decodeAvailableCommand = (item: unknown): CanonicalAvailableCommand | undefined => {
  const record = recordOf(item)
  const name = record === undefined ? undefined : stringOf(record["name"])
  if (record === undefined || name === undefined || name.trim() === "") return undefined
  const rawDesc = record["description"]
  if (rawDesc !== undefined && rawDesc !== null && typeof rawDesc !== "string") return undefined
  // Tolerant peer compatibility (not a schema requirement): default omitted description to "".
  const description = typeof rawDesc === "string" ? rawDesc : ""
  const input = recordOf(record["input"])
  const hint = input === undefined ? undefined : stringOf(input["hint"])
  return { name, description, ...(hint === undefined ? {} : { input: { type: "text", hint } }) }
}
const nullableStringField = (
  record: Readonly<Record<string, unknown>>,
  key: string,
): { readonly ok: true; readonly value: string | null | undefined } | { readonly ok: false } => {
  const value = record[key]
  if (value === undefined) return { ok: true, value: undefined }
  if (value === null) return { ok: true, value: null }
  return typeof value === "string" ? { ok: true, value } : { ok: false }
}

const decodeToolCallUpdate = (record: Readonly<Record<string, unknown>>): CanonicalToolCallUpdate | undefined => {
  const toolCallId = stringOf(record["toolCallId"])
  const name = nullableStringField(record, "name")
  if (toolCallId === undefined || !name.ok) return undefined
  const content = decodeToolContents(record["content"])
  const locations = decodeAll(record["locations"], (item) => {
    const location = recordOf(item)
    const path = location === undefined ? undefined : stringOf(location["path"])
    const line = location === undefined ? undefined : location["line"]
    return path === undefined ? undefined : { path, ...(typeof line === "number" ? { line } : {}) }
  })
  const title = stringOf(record["title"]), kind = stringOf(record["kind"]), status = stringOf(record["status"])
  return {
    toolCallId,
    ...(name.value === undefined ? {} : { name: name.value }),
    ...(title === undefined ? {} : { title }),
    ...(kind === undefined ? {} : { kind }),
    ...(status === undefined ? {} : { status }),
    ...(content === undefined ? {} : { content }),
    ...(locations === undefined || locations.length === 0 ? {} : { locations }),
    ...(record["rawInput"] === undefined ? {} : { rawInput: record["rawInput"] }),
    ...(record["rawOutput"] === undefined ? {} : { rawOutput: record["rawOutput"] }),
  }
}
type ContentChunkTag = "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk"
const CONTENT_CHUNK_UPDATES: { readonly [Tag in ContentChunkTag]: (messageId: string | null, content: CanonicalContentBlock) => CanonicalSessionUpdate } = {
  user_message_chunk: (messageId, content) => ({ sessionUpdate: "user_message_chunk", messageId, content }),
  agent_message_chunk: (messageId, content) => ({ sessionUpdate: "agent_message_chunk", messageId, content }),
  agent_thought_chunk: (messageId, content) => ({ sessionUpdate: "agent_thought_chunk", messageId, content }),
}
const chunkOf = (record: Readonly<Record<string, unknown>>, tag: ContentChunkTag): CanonicalSessionUpdate | undefined => {
  const content = decodeContent(record["content"])
  return content === undefined ? undefined : CONTENT_CHUNK_UPDATES[tag](stringOf(record["messageId"]) ?? null, content)
}
const toolCallUpdateOf = (record: Readonly<Record<string, unknown>>): CanonicalSessionUpdate | undefined => {
  const mapped = decodeToolCallUpdate(record)
  return mapped === undefined ? undefined : { sessionUpdate: "tool_call_update", ...mapped }
}
const legacyPlanOf = (record: Readonly<Record<string, unknown>>): CanonicalSessionUpdate | undefined => {
  const plan = decodeLegacyPlan(record)
  return plan === undefined ? undefined : { sessionUpdate: "plan_update", plan }
}
const structuredPlanOf = (record: Readonly<Record<string, unknown>>): CanonicalSessionUpdate | undefined => {
  const plan = decodeStructuredPlan(record["plan"])
  return plan === undefined ? undefined : { sessionUpdate: "plan_update", plan }
}
const UPDATE_DECODERS: { readonly [tag: string]: (record: Readonly<Record<string, unknown>>) => CanonicalSessionUpdate | undefined } = {
  user_message_chunk: (record) => chunkOf(record, "user_message_chunk"),
  agent_message_chunk: (record) => chunkOf(record, "agent_message_chunk"),
  agent_thought_chunk: (record) => chunkOf(record, "agent_thought_chunk"),
  tool_call: toolCallUpdateOf,
  tool_call_update: toolCallUpdateOf,
  plan: legacyPlanOf,
  plan_update: structuredPlanOf,
  plan_removed: (record) => {
    const planId = stringOf(record["planId"])
    return planId === undefined || planId.trim() === "" ? undefined : { sessionUpdate: "plan_removed", planId }
  },

  available_commands_update: (record) => {
    const availableCommands = decodeSkippingInvalid(record["availableCommands"], decodeAvailableCommand)
    return availableCommands === undefined ? undefined : { sessionUpdate: "available_commands_update", availableCommands }
  },
  session_info_update: (record) => ({ sessionUpdate: "session_info_update", ...(stringOf(record["title"]) === undefined ? {} : { title: stringOf(record["title"]) }), ...(stringOf(record["updatedAt"]) === undefined ? {} : { updatedAt: stringOf(record["updatedAt"]) }) }),
  usage_update: (record) => {
    const used = record["used"], size = record["size"]
    if (typeof used !== "number" || !Number.isFinite(used) || typeof size !== "number" || !Number.isFinite(size)) return undefined
    const rawCost = record["cost"]
    if (rawCost === undefined) return { sessionUpdate: "usage_update", used, size }
    if (rawCost === null) return { sessionUpdate: "usage_update", used, size, cost: null }
    const costRecord = recordOf(rawCost)
    const amount = costRecord?.["amount"], currency = costRecord === undefined ? undefined : stringOf(costRecord["currency"])
    if (typeof amount !== "number" || !Number.isFinite(amount) || currency === undefined) return undefined
    return { sessionUpdate: "usage_update", used, size, cost: { amount, currency } }
  },
  notice: (record) => {
    const severity = stringOf(record["severity"]), title = stringOf(record["title"]), description = stringOf(record["description"])
    return severity === undefined || title === undefined ? undefined : { sessionUpdate: "notice", severity, title, ...(description === undefined ? {} : { description }) }
  },
  compaction_update: (record) => {
    const compactionId = stringOf(record["compactionId"])
    if (compactionId === undefined) return undefined
    const status = stringOf(record["status"]), error = stringOf(record["error"]), summary = decodeContentList(record["summary"])
    return { sessionUpdate: "compaction_update", compactionId, ...(status === undefined ? {} : { status }), ...(error === undefined ? {} : { error }), ...(summary === undefined ? {} : { summary }) }
  },
  compaction_summary_chunk: (record) => {
    const compactionId = stringOf(record["compactionId"])
    const content = decodeContent(record["content"])
    return compactionId === undefined || content === undefined ? undefined : { sessionUpdate: "compaction_summary_chunk", compactionId, content }
  },
  subagent_update: (record) => {
    const sessionId = stringOf(record["sessionId"])
    if (sessionId === undefined) return undefined
    const title = stringOf(record["title"]), description = stringOf(record["description"]), state = decodeChildState(record["state"])
    const capabilities = recordOf(record["capabilities"])
    const cancel = capabilities === undefined ? undefined : typeof capabilities["cancel"] === "boolean" ? capabilities["cancel"] : undefined
    return { sessionUpdate: "subagent_update", sessionId, ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }), ...(state === undefined ? {} : { state }), ...(cancel === undefined ? {} : { capabilities: { cancel } }) }
  },
  session_message: (record) => {
    const messageId = stringOf(record["messageId"])
    const senderSessionId = nullableStringField(record, "senderSessionId")
    const recipientSessionId = nullableStringField(record, "recipientSessionId")
    const senderMessageId = nullableStringField(record, "senderMessageId")
    const recipientMessageId = nullableStringField(record, "recipientMessageId")
    if (messageId === undefined || !senderSessionId.ok || !recipientSessionId.ok || !senderMessageId.ok || !recipientMessageId.ok) {
      return undefined
    }
    const rawContent = record["content"]
    const content = rawContent === undefined ? undefined : rawContent === null ? null : decodeContentList(rawContent)
    if (rawContent !== undefined && content === undefined) return undefined
    return {
      sessionUpdate: "session_message",
      messageId,
      ...(senderSessionId.value === undefined ? {} : { senderSessionId: senderSessionId.value }),
      ...(recipientSessionId.value === undefined ? {} : { recipientSessionId: recipientSessionId.value }),
      ...(senderMessageId.value === undefined ? {} : { senderMessageId: senderMessageId.value }),
      ...(recipientMessageId.value === undefined ? {} : { recipientMessageId: recipientMessageId.value }),
      ...(content === undefined ? {} : { content }),
    }
  },
  session_message_chunk: (record) => {
    const messageId = stringOf(record["messageId"])
    const content = decodeContent(record["content"])
    return messageId === undefined || content === undefined ? undefined : { sessionUpdate: "session_message_chunk", messageId, content }
  },
}
const skipped = (issue: V1TranslationIssue): V1UpdateTranslation => ({ kind: "skipped", issue })

export const translateV1SessionUpdate = (
  update: unknown,
  priorConfigOptions: readonly CanonicalConfigOption[] = [],
): V1UpdateTranslation => {
  const record = recordOf(update)
  const tag = record === undefined ? undefined : stringOf(record["sessionUpdate"])
  if (record === undefined || tag === undefined) return skipped({ kind: "malformed-update", tag: null })
  if (tag === "current_mode_update") {
    const currentModeId = stringOf(record["currentModeId"])
    return currentModeId === undefined
      ? skipped({ kind: "malformed-update", tag })
      : { kind: "translated", update: { sessionUpdate: "config_option_update", configOptions: applyV1ModeChange(currentModeId, priorConfigOptions) }, issues: [] }
  }
  if (tag === "config_option_update") {
    const translated = v1ConfigOptionsToCanonical(record["configOptions"])
    if (translated.options.length === 0 && translated.issues.length > 0) return skipped(translated.issues[0] ?? { kind: "invalid-config-options" })
    return { kind: "translated", update: { sessionUpdate: "config_option_update", configOptions: translated.options }, issues: translated.issues }
  }
  if (!Object.hasOwn(UPDATE_DECODERS, tag)) return skipped({ kind: "unsupported-update", tag })
  const decoded = UPDATE_DECODERS[tag]?.(record)
  return decoded === undefined ? skipped({ kind: "malformed-update", tag }) : { kind: "translated", update: decoded, issues: [] }
}
export const v1StopReasonToSettlement = (stopReason: unknown): CanonicalTurnSettlement => {
  if (typeof stopReason !== "string") throw invalid("session/prompt")
  return { state: "idle", stopReason }
}

export type { V1ContinuationParams, V1ContinuationRequest, V1NewSessionParams }
export const v1NewSessionRequest = (request: CanonicalNewSessionRequest): V1NewSessionParams =>
  buildV1NewSessionRequest(request)
export const v1ResumeSessionRequest = (request: CanonicalResumeSessionRequest): V1ContinuationRequest =>
  buildV1ResumeSessionRequest(request)
export const v1LoadSessionRequest = (request: CanonicalResumeSessionRequest): V1ContinuationRequest =>
  buildV1LoadSessionRequest(request)
export type V1ContentBlock = { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string; readonly uri?: string | null }
  | { readonly type: "audio"; readonly data: string; readonly mimeType: string }
  | { readonly type: "resource_link"; readonly uri: string; readonly name: string; readonly mimeType?: string | null; readonly description?: string | null; readonly size?: number | null }
  | { readonly type: "resource"; readonly resource: { readonly uri: string; readonly mimeType?: string | null; readonly text: string } | { readonly uri: string; readonly mimeType?: string | null; readonly blob: string } }
export interface V1PromptParams { readonly sessionId: string; readonly prompt: V1ContentBlock[] }

type NamedCanonicalContent = Extract<CanonicalContentBlock, { readonly type: (typeof CONTENT_TYPES)[number] }>
const isNamedCanonicalContent = (block: CanonicalContentBlock): block is NamedCanonicalContent => CONTENT_TYPES.some((type) => type === block.type)
const toV1Content = (block: NamedCanonicalContent): V1ContentBlock => {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text }
    case "image":
      return { type: "image", data: block.data, mimeType: block.mimeType, ...(block.uri === undefined ? {} : { uri: block.uri }) }
    case "audio":
      return { type: "audio", data: block.data, mimeType: block.mimeType }
    case "resource_link":
      return { type: "resource_link", uri: block.uri, name: block.name, ...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }), ...(block.description === undefined ? {} : { description: block.description }), ...(block.size === undefined ? {} : { size: block.size }) }
    case "resource": {
      const { resource } = block
      const tail = resource.mimeType === undefined ? {} : { mimeType: resource.mimeType }
      if (typeof resource.text === "string") return { type: "resource", resource: { uri: resource.uri, ...tail, text: resource.text } }
      if (typeof resource.blob === "string") return { type: "resource", resource: { uri: resource.uri, ...tail, blob: resource.blob } }
      throw invalid("session/prompt")
    }
  }
}
export const v1PromptRequest = (request: CanonicalPromptRequest): V1PromptParams => ({
  sessionId: request.sessionId,
  prompt: request.prompt.map((block) => {
    if (!isNamedCanonicalContent(block)) throw invalid("session/prompt")
    return toV1Content(block)
  }),
})
export const v1CancelNotification = (sessionId: string): { readonly sessionId: string } => ({ sessionId })

export type V1SetConfigOptionParams =
  | { readonly sessionId: string; readonly configId: string; readonly value: string }
  | { readonly sessionId: string; readonly configId: string; readonly type: "boolean"; readonly value: boolean }

export type V1ConfigWrite =
  | { readonly method: "session/set_mode"; readonly params: { readonly sessionId: string; readonly modeId: string } }
  | { readonly method: "session/set_config_option"; readonly params: V1SetConfigOptionParams }

export const v1ConfigWrite = (request: CanonicalSetConfigOptionRequest): V1ConfigWrite =>
  request.configId === "mode" && request.type === "id"
    ? { method: "session/set_mode", params: { sessionId: request.sessionId, modeId: request.value } }
    : {
        method: "session/set_config_option",
        params: request.type === "boolean"
          ? { sessionId: request.sessionId, configId: request.configId, type: "boolean", value: request.value }
          : { sessionId: request.sessionId, configId: request.configId, value: request.value },
      }
