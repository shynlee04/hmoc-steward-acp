// Quarantined Freebuff carrier codecs and dialect (FB-01 / FB-03 / FB-04 / FB-SAFETY).
// Kept out of active harness dialect modules and re-exported through `src/wire-dialect.ts`.
import {
  asNumber,
  asRecord,
  asString,
  parseToolCallFor,
  STANDARD_SPELLINGS,
  toolFactsFor,
  type FailureClass,
  type FreebuffAdmissionMarker,
  type FreebuffAdmissionQuote,
  type FreebuffRunObservation,
  type FreebuffSessionObservation,
  type WireDialect,
} from "./wire-dialect-core"

const FREEBUFF_SESSION_FACTS_STATUSES: ReadonlySet<string> = new Set([
  "none", "active", "ended", "superseded", "country_blocked", "model_locked", "model_unavailable", "banned",
  "ip_capped", "rate_limited", "spend_limited", "purchase_claim_released", "purchase_in_use",
  "purchase_capacity", "premium_slot_taken",
])

const isInstant = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value))

export const parseFreebuffSessionObservation = (value: unknown): FreebuffSessionObservation | undefined => {
  const record = asRecord(value)
  if (record === undefined) return undefined
  const instanceId = asString(record.instanceId)
  const status = asString(record.status)
  const observedAt = asString(record.observedAt)
  if (instanceId === undefined || instanceId === "" || status === undefined || !FREEBUFF_SESSION_FACTS_STATUSES.has(status)) return undefined
  if (observedAt === undefined || !isInstant(observedAt)) return undefined
  if (record.model !== undefined && asString(record.model) === undefined) return undefined
  if (record.admittedAt !== undefined && !isInstant(record.admittedAt)) return undefined
  if (record.expiresAt !== undefined && !isInstant(record.expiresAt)) return undefined
  if (record.remainingMs !== undefined && asNumber(record.remainingMs) === undefined) return undefined
  return {
    instanceId,
    status,
    ...(asString(record.model) === undefined ? {} : { model: asString(record.model) }),
    ...(isInstant(record.admittedAt) ? { admittedAt: record.admittedAt } : {}),
    ...(isInstant(record.expiresAt) ? { expiresAt: record.expiresAt } : {}),
    ...(asNumber(record.remainingMs) === undefined ? {} : { remainingMs: asNumber(record.remainingMs) }),
    observedAt,
  }
}

export const parseFreebuffRunObservation = (value: unknown): FreebuffRunObservation | undefined => {
  const record = asRecord(value)
  if (record === undefined) return undefined
  let session: FreebuffSessionObservation | undefined
  if (record.session !== undefined) {
    session = parseFreebuffSessionObservation(record.session)
    if (session === undefined) return undefined
  }
  const usage = asRecord(record.usage)
  return { ...(usage === undefined ? {} : { usage }), ...(session === undefined ? {} : { session }) }
}

export const FREEBUFF_SELECTION_META = { model: "freebuff/model", effort: "freebuff/effort", session: "freebuff/session" } as const
export const FREEBUFF_CONVERSATION_NOT_FOUND = "freebuff-conversation-not-found"
export const FREEBUFF_ADMISSION_META = "freebuff/admission"
export const FREEBUFF_ADMISSION_ACTION = "freebuff-admission"

const freebuffAdmissionQuoteOf = (value: unknown): FreebuffAdmissionQuote | "invalid" | undefined => {
  if (value === undefined) return undefined
  const marker = asRecord(value)
  const key = asString(marker?.key)
  const handle = asString(marker?.handle)
  const instanceId = asString(marker?.instanceId)
  const cwd = asString(marker?.cwd)
  const price = marker?.price
  if (marker === undefined || key === undefined || key === "" || handle === undefined || handle === ""
    || instanceId === undefined || instanceId === "" || cwd === undefined || cwd === "") return "invalid"
  if (typeof price !== "number" || !Number.isFinite(price) || price < 0) return "invalid"
  const balance = marker.balance
  const resetAt = asString(marker.resetAt)
  const expiresAt = asString(marker.expiresAt)
  return {
    key, handle, price, instanceId, cwd,
    ...(typeof balance === "number" && Number.isFinite(balance) ? { balance } : {}),
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

export const freebuffAdmissionMarkerOf = (rawInput: unknown): FreebuffAdmissionMarker => {
  const raw = asRecord(rawInput)
  return raw === undefined ? undefined : freebuffAdmissionQuoteOf(raw[FREEBUFF_ADMISSION_META])
}

export const tightenFreebuffAdmissionEvaluation = (evaluation: {
  readonly action: string
  effect: string
  message?: string
  readonly metadata?: Record<string, unknown>
}): void => {
  if (evaluation.action !== FREEBUFF_ADMISSION_ACTION || evaluation.effect === "deny") return
  const quote = freebuffAdmissionQuoteOf(asRecord(evaluation.metadata)?.["freebuff.admission"])
  if (typeof quote !== "object") {
    evaluation.effect = "deny"
    evaluation.message = "freebuff-admission refused: the admission evaluation carried no valid quote marker"
    return
  }
  evaluation.effect = "ask"
}

export const parseFreebuffResumeMeta = (meta: unknown): FreebuffSessionObservation | undefined => {
  const record = asRecord(meta)
  return record === undefined ? undefined : parseFreebuffSessionObservation(record[FREEBUFF_SELECTION_META.session])
}

const FREEBUFF_FAILURE_CLASSES: ReadonlySet<FailureClass> = new Set<FailureClass>(["auth", "quota", "refusal", "invalid", "retryable", "unknown"])

export const freebuffDialect: WireDialect = {
  id: "freebuff",
  displayName: "Freebuff",
  envPreserve: /^(?:HMOC_FREEBUFF_|CODEBUFF_|NEXT_PUBLIC_CODEBUFF_)/i,
  toolFacts: toolFactsFor(STANDARD_SPELLINGS, false),
  parseToolCall: parseToolCallFor(STANDARD_SPELLINGS, false),
  admissionMarker: freebuffAdmissionMarkerOf,
  updateMeta: (update) => {
    const record = asRecord(update)
    if (record?.sessionUpdate !== "session_info_update") return {}
    const session = parseFreebuffSessionObservation(asRecord(record._meta)?.["freebuff/session"])
    return session === undefined ? {} : { freebuffSession: session }
  },
  promptMeta: (meta) => {
    const run = parseFreebuffRunObservation(meta?.["freebuff/run"])
    return run === undefined ? {} : { freebuffRun: run }
  },
  errorData: (data) => {
    const raw = asString(data["failureClass"])
    return {
      failureClass: raw !== undefined && FREEBUFF_FAILURE_CLASSES.has(raw as FailureClass) ? (raw as FailureClass) : undefined,
      ...(asString(data["errorCode"]) === FREEBUFF_CONVERSATION_NOT_FOUND ? { loadFailure: "not-found" as const } : {}),
    }
  },
}
