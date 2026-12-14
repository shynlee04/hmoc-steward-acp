import { timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { asPlainRecord, isPlainRecord } from "../../protocol/plain-record"

const MAX_BODY_BYTES = 1_048_576
const BODY_READ_TIMEOUT_MS = 15_000

export interface JsonRpcRequest {
  readonly id?: string | number | null
  readonly method: string
  readonly params?: unknown
}

export type BodyReadOutcome =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "too-large" }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" }

export const negotiateEventStream = (acceptHeader: string | string[] | undefined, foreground: boolean): boolean => {
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(",") : (acceptHeader ?? "")
  const mediaTypes = raw
    .split(",")
    .map((entry) => entry.split(/;/)[0]?.trim().toLowerCase() ?? "")
    .filter((entry) => entry !== "")
  return mediaTypes.includes("text/event-stream") && (foreground || !mediaTypes.includes("application/json"))
}

export const verifyBearerToken = (header: string | undefined, expectedToken: string): boolean => {
  if (typeof header !== "string") return false
  const prefixMatch = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (prefixMatch?.[1] === undefined) return false
  const actualBuf = Buffer.from(prefixMatch[1], "utf8")
  const expectedBuf = Buffer.from(expectedToken, "utf8")
  if (actualBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

export const writeJson = (res: ServerResponse, status: number, payload: unknown, closeConnection = false): void => {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    ...(closeConnection ? { connection: "close" } : {}),
  })
  res.end(body, () => {
    if (closeConnection && !res.socket?.destroyed) res.socket?.destroy()
  })
}

export const readBody = (req: IncomingMessage, timeoutMs = BODY_READ_TIMEOUT_MS): Promise<BodyReadOutcome> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const timer = setTimeout(() => {
      chunks.length = 0
      req.pause()
      finish({ kind: "timeout" })
    }, timeoutMs)
    const finish = (outcome: BodyReadOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    req.on("data", (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        chunks.length = 0
        req.pause()
        finish({ kind: "too-large" })
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      finish({ kind: "ok", text: Buffer.concat(chunks).toString("utf8") })
    })
    req.on("error", () => finish({ kind: "aborted" }))
    req.on("aborted", () => finish({ kind: "aborted" }))
  })

export const parseJsonRpcRequest = (raw: unknown): JsonRpcRequest | undefined => {
  if (!isPlainRecord(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string" || raw.method.length === 0) {
    return undefined
  }
  const id = raw.id
  if (id !== undefined && id !== null && typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id))) {
    return undefined
  }
  return {
    ...(id === undefined ? {} : { id }),
    method: raw.method,
    ...(raw.params === undefined ? {} : { params: raw.params }),
  }
}

export const extractProgressToken = (params: Record<string, unknown> | undefined): string | number | undefined => {
  const meta = asPlainRecord(params?._meta)
  const token = meta?.progressToken
  if (typeof token === "string" && token.length > 0) return token
  if (typeof token === "number" && Number.isFinite(token)) return token
  return undefined
}

export const startSseKeepalive = (input: {
  readonly res: ServerResponse
  readonly intervalMs: number
  readonly progressToken: string | number | undefined
  readonly isStopped: () => boolean
}): (() => void) => {
  const { res, intervalMs, progressToken, isStopped } = input
  if (res.writableEnded || res.destroyed) return () => {}
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  })
  res.flushHeaders?.()
  if (intervalMs <= 0 || isStopped()) return () => {}
  let progressTick = 0
  let timer: ReturnType<typeof setInterval> | undefined
  const clear = (): void => {
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
  }
  timer = setInterval(() => {
    if (res.writableEnded || res.destroyed || isStopped()) {
      clear()
      return
    }
    res.write(": keepalive\n\n")
    if (progressToken !== undefined) {
      progressTick += 1
      res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: {
            progressToken,
            progress: progressTick,
            message: "Subagent active (working)",
          },
        })}\n\n`,
      )
    }
  }, intervalMs)
  timer.unref?.()
  return clear
}
