import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"
import { assertNever } from "../../core/permission-policy"
import { asPlainRecord } from "../../protocol/plain-record"
import type { ParkedCloseReason, ParkedFlightTimingOptions } from "../provider-types"

export interface ParkedFlightIdentity {
  readonly childSessionID: string
  readonly hostSessionId: string
  readonly normalizedAccountId: string
}

export interface ParkedToolCall {
  readonly callId: string
  readonly toolName: string
  readonly input?: string
  readonly clientDisconnected?: boolean
  readonly resolveHttpResponse: (result: { readonly text: string; readonly isError: boolean }) => void
  readonly closeHttpResponse: (reason: ParkedCloseReason) => void
}

export type ParkedFlightState =
  | { readonly phase: "idle" }
  | { readonly phase: "streaming"; readonly identity: ParkedFlightIdentity; readonly authorityGen: number }
  | {
      readonly phase: "batch-collecting"
      readonly identity: ParkedFlightIdentity
      readonly authorityGen: number
      readonly calls: readonly ParkedToolCall[]
      readonly windowEndsAtMs: number
    }
  | {
      readonly phase: "parked"
      readonly identity: ParkedFlightIdentity
      readonly authorityGen: number
      readonly calls: readonly ParkedToolCall[]
      readonly queuedCalls: readonly ParkedToolCall[]
      readonly parkedAtMs: number
      readonly warnedAt120s: boolean
    }
  | { readonly phase: "cancelling"; readonly identity: ParkedFlightIdentity; readonly authorityGen: number; readonly deadlineMs: number }
  | { readonly phase: "tainted"; readonly identity: ParkedFlightIdentity; readonly authorityGen: number; readonly reason: string }

export interface ParkedFlightLongWaitInfo {
  readonly identity: ParkedFlightIdentity
  readonly authorityGen: number
  readonly parkedMs: number
  readonly calls: readonly ParkedToolCall[]
}

export interface ParkedFlightClientDisconnectInfo {
  readonly identity: ParkedFlightIdentity
  readonly authorityGen: number
  readonly callId: string
  readonly toolName: string
}

export interface ParkedFlightRegistryDeps {
  readonly timing?: ParkedFlightTimingOptions
  readonly onLongWaitWarning?: (info: ParkedFlightLongWaitInfo) => void
  readonly onClientDisconnect?: (info: ParkedFlightClientDisconnectInfo) => void
}

export interface ActiveParkedFlightSummary {
  readonly identity: ParkedFlightIdentity
  readonly foreignSessionID: string
  readonly authorityGen: number
  readonly phase: Exclude<ParkedFlightState["phase"], "idle" | "tainted">
}

export interface BeginParkedFlightInput {
  readonly identity: ParkedFlightIdentity
  readonly foreignSessionID: string
  readonly authorityGen: number
  readonly checkAuthority: () => boolean
  readonly flightAbort: AbortController
  readonly toolChoiceNone: boolean
  readonly closeBlocks: () => void
  readonly sealForStepPark?: () => readonly LanguageModelV3StreamPart[]
  readonly onVisibleOutput: () => void
  readonly onStepAttached?: () => void
  readonly cancelFromStep: () => Promise<void>
}

export interface ParkedFlightHandle {
  readonly identity: ParkedFlightIdentity
  readonly authorityGen: number
  createInitialStepStream(stepSignal: AbortSignal, onStart: () => void): ReadableStream<LanguageModelV3StreamPart>
  enqueue(part: LanguageModelV3StreamPart): boolean
  canAcceptParts(): boolean
  hasLiveStepController(): boolean
  closeActiveStepStream(): void
  state(): ParkedFlightState
}

export type IncomingStepDecision =
  | { readonly kind: "none" }
  | {
      readonly kind: "reject"
      readonly reason: "cancelling" | "tainted" | "terminated" | "reserved" | "consumed"
      readonly message: string
      readonly error?: unknown
    }
  | {
      readonly kind: "resume"
      readonly identity: ParkedFlightIdentity
      readonly authorityGen: number
      readonly parkEpoch: number
      readonly isReservationValid: () => boolean
      readonly releaseReservation: () => void
      readonly resume: (input: {
        readonly call: LanguageModelV3CallOptions
        readonly stepSignal: AbortSignal
        readonly erroredToolCallIds?: ReadonlySet<string>
        readonly eligibleToolNames?: ReadonlySet<string>
      }) => ReadableStream<LanguageModelV3StreamPart>
    }

export interface ParkedFlightRegistry {
  beginFlight(input: BeginParkedFlightInput): ParkedFlightHandle
  enqueueToolCall(childSessionID: string, hostSessionId: string | undefined, call: ParkedToolCall): "accepted" | "rejected-inline" | "no-flight"
  markClientDisconnected(childSessionID: string, hostSessionId: string | undefined, callId: string): boolean
  inspectIncomingStep(childSessionID: string, prompt: LanguageModelV3Prompt): IncomingStepDecision
  beginCancel(childSessionID: string, reason: ParkedCloseReason, deadlineMs: number, options?: { readonly abortFlight?: boolean }): boolean
  beginCancelAll(reason: ParkedCloseReason, deadlineMs: number): void
  markTainted(childSessionID: string, reason: string): void
  completeFlight(childSessionID: string, authorityGen: number, terminalError?: unknown): void
  forgetSession(childSessionID: string): void
  clearAll(): void
  stateOf(childSessionID: string): ParkedFlightState
  identityOf(childSessionID: string): ParkedFlightIdentity | undefined
  isActiveFor(childSessionID: string): boolean
  isParkedOrCollecting(childSessionID: string): boolean
  isToolChoiceNone(childSessionID: string): boolean
  isStepSignalActive(childSessionID: string, signal: AbortSignal): boolean
  hasAnyActive(): boolean
  activeEntries(): readonly ActiveParkedFlightSummary[]
}

export const isActivePhase = (phase: ParkedFlightState["phase"]): phase is Exclude<ParkedFlightState["phase"], "idle" | "tainted"> =>
  phase !== "idle" && phase !== "tainted"

export const waitingCallsOf = (state: ParkedFlightState): readonly ParkedToolCall[] =>
  state.phase === "batch-collecting" ? state.calls : state.phase === "parked" ? [...state.calls, ...state.queuedCalls] : []

export const closeCallsSafely = (calls: readonly ParkedToolCall[], reason: ParkedCloseReason): void => {
  for (const call of calls) {
    try { call.closeHttpResponse(reason) } catch {}
  }
}

export const isVisibleStreamPart = (part: LanguageModelV3StreamPart): boolean =>
  (part.type === "text-delta" && part.delta.trim().length > 0) ||
  part.type === "tool-input-start" ||
  part.type === "tool-call" ||
  part.type === "tool-result"

export const positiveFiniteOr = (value: number | undefined, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback

const TOOL_MEDIA_HEADER_EXACT = "Attached media from tool result:"
const AI_SDK_MEDIA_PART_TYPES: ReadonlySet<string> = new Set(["file"])
const RAW_MEDIA_PART_TYPES: ReadonlySet<string> = new Set(["file", "image"])

export interface ExtractedToolResult {
  readonly text: string
  readonly isError: boolean
}

export interface TrailingToolTurn {
  readonly trailingToolResultIds: ReadonlySet<string>
  readonly trailingResultsById: ReadonlyMap<string, ExtractedToolResult>
  readonly hasTrailingToolTurn: boolean
}

export interface RecentlyTerminatedRecord {
  readonly status: "cancelled" | "tainted"
  readonly reason: string
  readonly callIds: ReadonlySet<string>
  readonly error?: unknown
}

export type IncomingToolStepClassification =
  | { readonly kind: "no-trailing-tool-turn" }
  | { readonly kind: "current-pending"; readonly matchedIds: readonly string[] }
  | { readonly kind: "stale-consumed"; readonly matchedIds: readonly string[] }
  | {
      readonly kind: "stale-terminated"
      readonly matchedIds: readonly string[]
      readonly record: RecentlyTerminatedRecord
    }
  | { readonly kind: "unknown-tool-turn"; readonly trailingIds: readonly string[] }

export const formatToolErrorText = (raw: string): string => {
  const trimmed = raw.trim()
  if (trimmed.startsWith("[TOOL_ERROR]")) return trimmed
  return trimmed.length > 0 ? `[TOOL_ERROR] ${trimmed}` : "[TOOL_ERROR] Host tool execution failed."
}

const decodeToolResultOutput = (output: LanguageModelV3ToolResultOutput): ExtractedToolResult => {
  switch (output.type) {
    case "text":
      return { text: output.value, isError: false }
    case "json":
      return { text: typeof output.value === "string" ? output.value : JSON.stringify(output.value), isError: false }
    case "error-text":
      return { text: formatToolErrorText(output.value), isError: true }
    case "error-json": {
      const serialized = typeof output.value === "string" ? output.value : JSON.stringify(output.value)
      return { text: formatToolErrorText(serialized), isError: true }
    }
    case "execution-denied":
      return { text: formatToolErrorText(output.reason ?? "Tool execution denied by host."), isError: true }
    case "content": {
      const pieces: string[] = []
      for (const item of output.value) {
        switch (item.type) {
          case "text":
            pieces.push(item.text)
            break
          case "file-url":
            pieces.push(item.url)
            break
          case "file-data":
            pieces.push(`[file:${item.filename ?? item.mediaType}]`)
            break
          case "image-url":
            pieces.push(item.url)
            break
          case "image-data":
            pieces.push(`[image:${item.mediaType}]`)
            break
          case "file-id":
            pieces.push(`[file-id:${typeof item.fileId === "string" ? item.fileId : JSON.stringify(item.fileId)}]`)
            break
          case "image-file-id":
            pieces.push(
              `[image-file-id:${typeof item.fileId === "string" ? item.fileId : JSON.stringify(item.fileId)}]`,
            )
            break
          case "custom":
            pieces.push("[custom]")
            break
          default:
            return assertNever(item)
        }
      }
      return { text: pieces.join("\n"), isError: false }
    }
    default:
      return assertNever(output)
  }
}

// Matches exact OpenCode 2.6.7 `aisdk.ts:529-535` synthetic trailing user message
// `{ role: "user", content: [{ type: "text", text: "Attached media from tool result:" }, ...media] }`
// without misclassifying genuine file-only user turns or prose starting with that phrase.
const isSyntheticToolMediaMessage = (
  role: unknown,
  parts: readonly unknown[] | undefined,
  mediaPartTypes: ReadonlySet<string>,
): boolean => {
  if (role !== "user" || parts === undefined || parts.length < 2) return false
  const header = asPlainRecord(parts[0])
  if (header === undefined || header["type"] !== "text" || typeof header["text"] !== "string") {
    return false
  }
  if (header["text"].trim() !== TOOL_MEDIA_HEADER_EXACT) return false
  for (let i = 1; i < parts.length; i += 1) {
    const part = asPlainRecord(parts[i])
    if (part === undefined || typeof part["type"] !== "string" || !mediaPartTypes.has(part["type"])) {
      return false
    }
  }
  return true
}

const isTrailingToolMediaAttachment = (message: LanguageModelV3Message | undefined): boolean =>
  message !== undefined &&
  isSyntheticToolMediaMessage(
    message.role,
    Array.isArray(message.content) ? message.content : undefined,
    AI_SDK_MEDIA_PART_TYPES,
  )

export const parseTrailingToolTurn = (prompt: LanguageModelV3Prompt): TrailingToolTurn => {
  const trailingToolResultIds = new Set<string>()
  const trailingResultsById = new Map<string, ExtractedToolResult>()
  let i = prompt.length - 1
  while (i >= 0 && isTrailingToolMediaAttachment(prompt[i])) {
    i -= 1
  }
  if (i < 0 || prompt[i]?.role !== "tool") {
    return { trailingToolResultIds, trailingResultsById, hasTrailingToolTurn: false }
  }
  for (; i >= 0; i -= 1) {
    const message = prompt[i]
    if (message?.role !== "tool") break
    for (const part of message.content) {
      if (part.type !== "tool-result") continue
      trailingToolResultIds.add(part.toolCallId)
      if (!trailingResultsById.has(part.toolCallId)) {
        trailingResultsById.set(part.toolCallId, decodeToolResultOutput(part.output))
      }
    }
  }
  return { trailingToolResultIds, trailingResultsById, hasTrailingToolTurn: true }
}

export const classifyIncomingToolStep = (input: {
  readonly prompt: LanguageModelV3Prompt
  readonly currentPendingCallIds?: ReadonlySet<string>
  readonly consumedCallIds?: ReadonlySet<string>
  readonly terminatedRecords?: readonly RecentlyTerminatedRecord[]
}): {
  readonly trailing: TrailingToolTurn
  readonly classification: IncomingToolStepClassification
} => {
  const trailing = parseTrailingToolTurn(input.prompt)
  if (!trailing.hasTrailingToolTurn) {
    return { trailing, classification: { kind: "no-trailing-tool-turn" } }
  }
  const trailingIds = [...trailing.trailingToolResultIds]
  // SPEC-06: check terminated records before current pending IDs so mixed
  // `[stale, current]` trailing tool messages always reject fail-closed.
  if (input.terminatedRecords !== undefined) {
    for (let i = input.terminatedRecords.length - 1; i >= 0; i -= 1) {
      const record = input.terminatedRecords[i]!
      const matchedIds = trailingIds.filter((id) => record.callIds.has(id))
      if (matchedIds.length > 0) {
        return { trailing, classification: { kind: "stale-terminated", matchedIds, record } }
      }
    }
  }
  // STD-03: reject replayed already-consumed tool call IDs before falling back to
  // unknown-tool-turn so a replayed Step 2 never fails a newly re-parked call B.
  if (input.consumedCallIds !== undefined && input.consumedCallIds.size > 0) {
    const matchedIds = trailingIds.filter((id) => input.consumedCallIds!.has(id))
    if (matchedIds.length > 0) {
      return { trailing, classification: { kind: "stale-consumed", matchedIds } }
    }
  }
  if (input.currentPendingCallIds !== undefined && input.currentPendingCallIds.size > 0) {
    const matchedIds = trailingIds.filter((id) => input.currentPendingCallIds!.has(id))
    if (matchedIds.length > 0) {
      return { trailing, classification: { kind: "current-pending", matchedIds } }
    }
  }
  return { trailing, classification: { kind: "unknown-tool-turn", trailingIds } }
}

const isRawTrailingToolMediaAttachment = (rawMessage: unknown): boolean => {
  const rec = asPlainRecord(rawMessage)
  if (rec === undefined) return false
  const content = Array.isArray(rec["content"])
    ? rec["content"]
    : Array.isArray(rec["parts"])
      ? rec["parts"]
      : undefined
  return isSyntheticToolMediaMessage(rec["role"], content, RAW_MEDIA_PART_TYPES)
}

const isErroredRawToolPart = (part: Readonly<Record<string, unknown>>): boolean => {
  if (part["isError"] === true || part["status"] === "error") return true
  const result = asPlainRecord(part["result"])
  if (result !== undefined) {
    const rt = result["type"]
    if (rt === "error" || rt === "error-text" || rt === "error-json" || rt === "execution-denied") return true
  }
  const output = asPlainRecord(part["output"])
  if (output !== undefined) {
    const ot = output["type"]
    if (ot === "error" || ot === "error-text" || ot === "error-json" || ot === "execution-denied") return true
  }
  const state = asPlainRecord(part["state"])
  if (
    state !== undefined &&
    (state["status"] === "error" || (state["error"] !== undefined && state["error"] !== null && state["error"] !== false))
  ) {
    return true
  }
  return part["error"] !== undefined && part["error"] !== null && part["error"] !== false
}

const collectErroredIdsFromRawMessage = (
  msgRec: Readonly<Record<string, unknown>>,
  ids: string[],
  seen: Set<string>,
): void => {
  const content = Array.isArray(msgRec["content"])
    ? msgRec["content"]
    : Array.isArray(msgRec["parts"])
      ? msgRec["parts"]
      : undefined
  if (content === undefined) return
  for (const rawPart of content) {
    const part = asPlainRecord(rawPart)
    if (part === undefined) continue
    if (part["type"] !== "tool-result" && part["type"] !== "tool") continue
    if (!isErroredRawToolPart(part)) continue
    const rawId =
      typeof part["toolCallId"] === "string" && part["toolCallId"] !== ""
        ? part["toolCallId"]
        : typeof part["callID"] === "string" && part["callID"] !== ""
          ? part["callID"]
          : typeof part["id"] === "string" && part["id"] !== ""
            ? part["id"]
            : undefined
    if (rawId === undefined || seen.has(rawId)) continue
    seen.add(rawId)
    ids.push(rawId)
  }
}

export interface TerminatedCallRing {
  record(
    childSessionID: string,
    status: "cancelled" | "tainted",
    reason: string,
    callIds: ReadonlySet<string>,
    error?: unknown,
  ): void
  attachErrorToLatest(childSessionID: string, error: unknown): void
  get(childSessionID: string): readonly RecentlyTerminatedRecord[] | undefined
  delete(childSessionID: string): void
  clear(): void
}

const setsEqual = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

export const createTerminatedCallRing = (
  maxSessions = 128,
  maxRecordsPerSession = 8,
): TerminatedCallRing => {
  const bySession = new Map<string, RecentlyTerminatedRecord[]>()
  return {
    record(childSessionID, status, reason, callIds, error) {
      if (callIds.size === 0) return
      const existing = bySession.get(childSessionID) ?? []
      bySession.delete(childSessionID)
      if (bySession.size >= maxSessions) {
        const oldest = bySession.keys().next().value
        if (oldest !== undefined) bySession.delete(oldest)
      }
      const entry: RecentlyTerminatedRecord = {
        status,
        reason,
        callIds: new Set(callIds),
        ...(error === undefined ? {} : { error }),
      }
      const nextRing = [...existing]
      const tail = nextRing[nextRing.length - 1]
      if (tail !== undefined && setsEqual(tail.callIds, callIds)) {
        nextRing[nextRing.length - 1] = {
          ...entry,
          ...(entry.error === undefined && tail.error !== undefined ? { error: tail.error } : {}),
        }
      } else {
        nextRing.push(entry)
        while (nextRing.length > maxRecordsPerSession) nextRing.shift()
      }
      bySession.set(childSessionID, nextRing)
    },
    attachErrorToLatest(childSessionID, error) {
      const ring = bySession.get(childSessionID)
      const latest = ring?.[ring.length - 1]
      if (ring !== undefined && latest !== undefined && latest.error === undefined) {
        ring[ring.length - 1] = { ...latest, error }
      }
    },
    get: (childSessionID) => bySession.get(childSessionID),
    delete: (childSessionID) => { bySession.delete(childSessionID) },
    clear: () => { bySession.clear() },
  }
}

export const partitionQueuedTools = <T extends { readonly toolName: string; readonly clientDisconnected?: boolean }>(
  calls: readonly T[],
  options: { readonly toolChoiceNone: boolean; readonly eligibleToolNames?: ReadonlySet<string> },
): {
  readonly admitted: readonly T[]
  readonly rejected: readonly { readonly call: T; readonly text: string }[]
} => {
  const admitted: T[] = []
  const rejected: Array<{ readonly call: T; readonly text: string }> = []
  for (const call of calls) {
    if (call.clientDisconnected === true) continue
    if (options.toolChoiceNone) {
      rejected.push({
        call,
        text: formatToolErrorText(`Tool "${call.toolName}" is disabled on this step (toolChoice: none).`),
      })
    } else if (options.eligibleToolNames !== undefined && !options.eligibleToolNames.has(call.toolName)) {
      rejected.push({
        call,
        text: formatToolErrorText(`Tool "${call.toolName}" is no longer available on this turn.`),
      })
    } else {
      admitted.push(call)
    }
  }
  return { admitted, rejected }
}

export const resolvePriorToolResponses = (
  priorCalls: readonly {
    readonly callId: string
    readonly toolName: string
    readonly clientDisconnected?: boolean
    readonly resolveHttpResponse: (result: { readonly text: string; readonly isError: boolean }) => void
  }[],
  stepResults: ReadonlyMap<string, ExtractedToolResult>,
  erroredToolCallIds?: ReadonlySet<string>,
  shouldContinue?: () => boolean,
): void => {
  for (const priorCall of priorCalls) {
    if (shouldContinue !== undefined && !shouldContinue()) break
    if (priorCall.clientDisconnected === true) continue
    const extracted = stepResults.get(priorCall.callId)
    if (extracted !== undefined) {
      const isError = extracted.isError || erroredToolCallIds?.has(priorCall.callId) === true
      priorCall.resolveHttpResponse({
        text: isError ? formatToolErrorText(extracted.text) : extracted.text,
        isError,
      })
    } else {
      priorCall.resolveHttpResponse({
        isError: true,
        text: formatToolErrorText(`Missing host tool result for call "${priorCall.callId}" (${priorCall.toolName}).`),
      })
    }
  }
}

// Read-only trailing-turn scan of raw host context messages so historical errored
// tool results from earlier turns never bleed into subsequent steps (`N-09`).
export const extractTrailingErroredToolCallIds = (messages: readonly unknown[]): readonly string[] => {
  const ids: string[] = []
  const seen = new Set<string>()
  let i = messages.length - 1
  while (i >= 0 && isRawTrailingToolMediaAttachment(messages[i])) {
    i -= 1
  }
  if (i < 0) return ids
  const tail = asPlainRecord(messages[i])
  if (tail === undefined) return ids
  if (tail["role"] === "tool") {
    for (; i >= 0; i -= 1) {
      const rec = asPlainRecord(messages[i])
      if (rec === undefined || rec["role"] !== "tool") break
      collectErroredIdsFromRawMessage(rec, ids, seen)
    }
    return ids
  }
  if (tail["role"] === "assistant" && Array.isArray(tail["parts"])) {
    collectErroredIdsFromRawMessage(tail, ids, seen)
  }
  return ids
}
