import { asPlainRecord } from "../protocol/plain-record"

export const HMOC_GATE_ID_META = "hmoc.gateId"
export const HMOC_GATE_SOURCE_PREFIX = "hmoc_gate:"

export type HostPermissionReplyKind = "once" | "always" | "reject"
export type HostPermissionReplyOrigin = "user" | "policy" | "auto"

export interface HostPermissionAskedInput {
  readonly sessionID: string
  readonly requestID: string
  readonly gateId?: string
  readonly sourceMessageID?: string
  readonly hostSaveAllowed?: boolean
  readonly hostRequiredFresh?: boolean
}

export interface DirectAlwaysCustodyInput {
  readonly evaluateObserved: boolean
  readonly hostSaveAllowed: boolean
  readonly hostRequiredFresh: boolean
  readonly evaluateWitnessDisarmed: boolean
  readonly autoResolved: boolean
  readonly saveRequested: boolean
  readonly reply?: HostPermissionReplyKind
  readonly replyOrigin?: HostPermissionReplyOrigin
}

export const isNonUserPermissionReplyOrigin = (
  origin: HostPermissionReplyOrigin | undefined,
): boolean => origin === "policy" || origin === "auto"

export const qualifiesForDirectAlways = (input: DirectAlwaysCustodyInput): boolean =>
  input.evaluateObserved &&
  input.hostSaveAllowed &&
  !input.hostRequiredFresh &&
  !input.evaluateWitnessDisarmed &&
  !input.autoResolved &&
  input.saveRequested &&
  input.reply === "always" &&
  !isNonUserPermissionReplyOrigin(input.replyOrigin)

export interface HostPermissionRepliedInput {
  readonly sessionID?: string
  readonly requestID: string
  readonly reply: HostPermissionReplyKind
  readonly origin?: HostPermissionReplyOrigin
}

export interface HostPermissionEventHandlers {
  readonly onAsked?: (event: HostPermissionAskedInput) => void
  readonly onReplied?: (event: HostPermissionRepliedInput) => void
}

export { asPlainRecord }

export const parseHostPermissionAskedEvent = (data: unknown): HostPermissionAskedInput | undefined => {
  const rec = asPlainRecord(data)
  if (rec === undefined) return undefined
  const requestID = typeof rec.id === "string" && rec.id !== "" ? rec.id : undefined
  const sessionID = typeof rec.sessionID === "string" && rec.sessionID !== "" ? rec.sessionID : undefined
  if (requestID === undefined || sessionID === undefined) return undefined
  const meta = asPlainRecord(rec.metadata)
  const gateId = typeof meta?.[HMOC_GATE_ID_META] === "string" && meta[HMOC_GATE_ID_META] !== ""
    ? meta[HMOC_GATE_ID_META]
    : undefined
  const src = asPlainRecord(rec.source)
  const sourceMessageID = typeof src?.messageID === "string" && src.messageID !== "" ? src.messageID : undefined
  const hostSaveAllowed = Array.isArray(rec.save) && rec.save.length > 0
  const hostRequiredFresh = meta?.required === true
  return {
    sessionID,
    requestID,
    ...(gateId === undefined ? {} : { gateId }),
    ...(sourceMessageID === undefined ? {} : { sourceMessageID }),
    hostSaveAllowed,
    hostRequiredFresh,
  }
}

export const parseHostPermissionRepliedEvent = (data: unknown): HostPermissionRepliedInput | undefined => {
  const rec = asPlainRecord(data)
  if (rec === undefined) return undefined
  const requestID = typeof rec.requestID === "string" && rec.requestID !== "" ? rec.requestID : undefined
  const reply = rec.reply
  if (requestID === undefined || (reply !== "once" && reply !== "always" && reply !== "reject")) return undefined
  const sessionID = typeof rec.sessionID === "string" && rec.sessionID !== "" ? rec.sessionID : undefined
  const origin = rec.origin === "user" || rec.origin === "policy" || rec.origin === "auto" ? rec.origin : undefined
  return {
    requestID,
    reply,
    ...(sessionID === undefined ? {} : { sessionID }),
    ...(origin === undefined ? {} : { origin }),
  }
}

export const dispatchHostPermissionEvent = (
  event: { readonly type: string; readonly data?: unknown },
  handlers: HostPermissionEventHandlers,
): boolean => {
  if (event.type === "permission.asked") {
    const asked = parseHostPermissionAskedEvent(event.data)
    if (asked !== undefined) handlers.onAsked?.(asked)
    return true
  }
  if (event.type === "permission.replied") {
    const replied = parseHostPermissionRepliedEvent(event.data)
    if (replied !== undefined) handlers.onReplied?.(replied)
    return true
  }
  return false
}
