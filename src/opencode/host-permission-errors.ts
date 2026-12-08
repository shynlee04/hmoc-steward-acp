export type ConsentPostFailureClass =
  | "connection-refused"
  | "connection-reset"
  | "timeout"
  | "dns"
  | "tls"
  | "aborted"
  | "http-status"
  | "endpoint-unresolved"
  | "transport-failed"
  | "unknown"

export class ConsentPostStatusError extends Error {
  readonly status: number
  constructor(status: number, message = `native permission create failed: HTTP ${status}`) {
    super(message)
    this.name = "ConsentPostStatusError"
    this.status = status
  }
}

export class ConsentEndpointUnresolvedError extends Error {
  constructor(message = "native permission create failed: host endpoint unavailable") {
    super(message)
    this.name = "ConsentEndpointUnresolvedError"
  }
}

const errorTag = (error: unknown): string | undefined => {
  if (typeof error !== "object" || error === null) return undefined
  const tag = Reflect.get(error, "_tag")
  return typeof tag === "string" && tag !== "" ? tag : undefined
}

const findErrorTag = (error: unknown, targets: readonly string[], maxDepth = 6): boolean => {
  const seen = new Set<unknown>()
  const queue: Array<{ readonly value: unknown; readonly depth: number }> = [{ value: error, depth: 0 }]
  while (queue.length > 0) {
    const entry = queue.shift()!
    if (entry.depth > maxDepth || typeof entry.value !== "object" || entry.value === null || seen.has(entry.value)) continue
    seen.add(entry.value)
    const tag = errorTag(entry.value)
    if (tag !== undefined && targets.includes(tag)) return true
    const inner = Reflect.get(entry.value, "error")
    const cause = Reflect.get(entry.value, "cause")
    if (inner !== undefined) queue.push({ value: inner, depth: entry.depth + 1 })
    if (cause !== undefined) queue.push({ value: cause, depth: entry.depth + 1 })
  }
  return false
}

const transportErrorCode = (error: Error): string | undefined => {
  const own = Reflect.get(error, "code")
  if (typeof own === "string" && own !== "") return own
  const nested = Reflect.get(error, "cause")
  const code = typeof nested === "object" && nested !== null ? Reflect.get(nested, "code") : undefined
  return typeof code === "string" && code !== "" ? code : undefined
}

export const classifyConsentPostError = (error: unknown): ConsentPostFailureClass => {
  if (!(error instanceof Error)) return "unknown"
  if (error instanceof ConsentEndpointUnresolvedError) return "endpoint-unresolved"
  if (error instanceof ConsentPostStatusError) return "http-status"
  if (error.name === "AbortError") return "aborted"
  if (error.name === "TimeoutError") return "timeout"
  const code = transportErrorCode(error)
  if (code !== undefined) {
    if (code === "ECONNREFUSED") return "connection-refused"
    if (code === "ECONNRESET" || code === "ECONNABORTED" || code === "ENETRESET" || code === "EPIPE") return "connection-reset"
    if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT" || code.endsWith("_TIMEOUT")) return "timeout"
    if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_FAIL") return "dns"
    if (code === "EPROTO" || code.startsWith("ERR_TLS") || code.startsWith("UNABLE_TO_") || code.includes("CERT") || code.includes("SSL")) return "tls"
    if (code === "ABORT_ERR" || code === "ERR_ABORTED") return "aborted"
    return "transport-failed"
  }
  return "transport-failed"
}

const SCRUB_SAFE_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "ENETRESET", "EPIPE",
  "ETIMEDOUT", "ESOCKETTIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EAI_FAIL",
  "EPROTO", "ABORT_ERR", "ERR_ABORTED",
])

export const consentPostErrorCode = (error: unknown): string | undefined => {
  if (!(error instanceof Error)) return undefined
  const code = transportErrorCode(error)
  return code !== undefined && SCRUB_SAFE_TRANSPORT_CODES.has(code) ? code : undefined
}

const OUTAGE_FAILURE_CLASSES: ReadonlySet<ConsentPostFailureClass> = new Set([
  "connection-refused", "connection-reset", "timeout", "dns", "tls", "aborted", "http-status", "endpoint-unresolved",
])

export const isHostPermissionOutageError = (error: unknown): boolean => {
  if (error instanceof ConsentEndpointUnresolvedError || error instanceof ConsentPostStatusError) return true
  if (findErrorTag(error, ["Session.NotFoundError", "NotFoundError"])) return true
  if (isTypedUserDeclineError(error) || isTypedUserCorrectionError(error) || isHostPolicyError(error)) return false
  if (error instanceof Error && transportErrorCode(error) !== undefined) return true
  return OUTAGE_FAILURE_CLASSES.has(classifyConsentPostError(error))
}

export const isTypedUserDeclineError = (error: unknown): boolean =>
  findErrorTag(error, ["Permission.DeclinedError"]) ||
  (error instanceof Error && error.name === "Permission.DeclinedError")

export const isTypedUserCorrectionError = (error: unknown): boolean =>
  findErrorTag(error, ["Permission.CorrectedError"]) ||
  (error instanceof Error && (error.name === "Permission.CorrectedError" || error.name === "CorrectedError"))

export const extractUserCorrectionFeedback = (error: unknown, maxDepth = 6): string | undefined => {
  const seen = new Set<unknown>()
  const queue: Array<{ readonly value: unknown; readonly depth: number }> = [{ value: error, depth: 0 }]
  while (queue.length > 0) {
    const entry = queue.shift()!
    if (entry.depth > maxDepth || typeof entry.value !== "object" || entry.value === null || seen.has(entry.value)) continue
    seen.add(entry.value)
    const fb = Reflect.get(entry.value, "feedback")
    if (typeof fb === "string" && fb.trim() !== "") return fb.trim()
    const inner = Reflect.get(entry.value, "error")
    const cause = Reflect.get(entry.value, "cause")
    if (inner !== undefined) queue.push({ value: inner, depth: entry.depth + 1 })
    if (cause !== undefined) queue.push({ value: cause, depth: entry.depth + 1 })
  }
  return error instanceof Error && error.message.trim() !== "" ? error.message.trim() : undefined
}

export const isHostPolicyError = (error: unknown): boolean => {
  if (findErrorTag(error, ["Permission.BlockedError"])) return true
  if (errorTag(error) === "Tool.Error") return true
  return error instanceof Error && error.name === "BlockedError"
}

export const isHostRequestAbsentError = (error: unknown): boolean => {
  if (findErrorTag(error, ["NotFoundError", "Permission.NotFoundError"])) return true
  if (error instanceof ConsentPostStatusError && error.status === 404) return true
  if (error instanceof Error && error.name === "NotFoundError") return true
  const status = typeof error === "object" && error !== null ? Reflect.get(error, "status") : undefined
  return status === 404
}
