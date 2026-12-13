import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { asPlainRecord, isPlainRecord } from "../../protocol/plain-record"
import { PACKAGE_VERSION } from "../../package-version"
import type { SessionMcpBridge } from "../provider-types"
import {
  buildOpenCodeSubagentToolDefinition,
  createOpenCodeSubagentHandler,
  OPENCODE_SUBAGENT_TOOL_DEFINITION,
  OPENCODE_SUBAGENT_TOOL_NAME,
  type OpenCodeSubagentToolDefinition,
  type SubagentToolContext,
} from "./subagent-tool"

const MAX_BODY_BYTES = 1_048_576
const BODY_READ_TIMEOUT_MS = 15_000
const TCP_KEEPALIVE_MS = 15_000
const DEFAULT_SSE_KEEPALIVE_MS = 15_000
const MCP_PATH = "/mcp"
const MCP_PROTOCOL_VERSION = "2024-11-05"
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"])

const negotiateEventStream = (acceptHeader: string | string[] | undefined, foreground: boolean): boolean => {
  const raw = Array.isArray(acceptHeader) ? acceptHeader.join(",") : (acceptHeader ?? "")
  const mediaTypes = raw
    .split(",")
    .map((entry) => entry.split(/;/)[0]?.trim().toLowerCase() ?? "")
    .filter((entry) => entry !== "")
  return mediaTypes.includes("text/event-stream") && (foreground || !mediaTypes.includes("application/json"))
}

interface JsonRpcRequest {
  readonly id?: string | number | null
  readonly method: string
  readonly params?: unknown
}

const verifyBearerToken = (header: string | undefined, expectedToken: string): boolean => {
  if (typeof header !== "string") return false
  const prefixMatch = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (prefixMatch?.[1] === undefined) return false
  const actualBuf = Buffer.from(prefixMatch[1], "utf8")
  const expectedBuf = Buffer.from(expectedToken, "utf8")
  if (actualBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

const writeJson = (res: ServerResponse, status: number, payload: unknown, closeConnection = false): void => {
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

type BodyReadOutcome =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "too-large" }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted" }

const readBody = (req: IncomingMessage, timeoutMs = BODY_READ_TIMEOUT_MS): Promise<BodyReadOutcome> =>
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

const parseJsonRpcRequest = (raw: unknown): JsonRpcRequest | undefined => {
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

export interface SessionMcpBridgeOptions {
  readonly sseKeepaliveMs?: number
}

export const startSessionMcpBridge = async (
  ctx: SubagentToolContext,
  options?: SessionMcpBridgeOptions,
): Promise<SessionMcpBridge> => {
  const token = randomBytes(32).toString("hex")
  const handleSubagent = createOpenCodeSubagentHandler(ctx)
  const sseKeepaliveMs = options?.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS
  const sockets = new Set<Socket>()
  const inFlightAborts = new Set<AbortController>()
  let foregroundInFlight = 0
  let closed = false

  const isBridgeEnabled = (): boolean => {
    const mode = ctx.resolveBridge()
    return ctx.isEnabled?.() !== false && (mode === true || mode === "same-provider" || mode === "same-provider-auto")
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let parsedRpc: JsonRpcRequest | undefined
    try {
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined
      if (!verifyBearerToken(authHeader, token)) {
        writeJson(res, 401, { error: "unauthorized" }, true)
        return
      }
      let requestUrl: URL
      try {
        requestUrl = new URL(req.url ?? "/", "http://127.0.0.1")
      } catch {
        writeJson(res, 400, { error: "bad_request" }, true)
        return
      }
      if (requestUrl.pathname !== MCP_PATH) {
        writeJson(res, 404, { error: "not_found" })
        return
      }
      if (req.method !== "POST") {
        res.setHeader("allow", "POST")
        writeJson(res, 405, { error: "method_not_allowed" })
        return
      }

      const bodyRead = await readBody(req)
      if (bodyRead.kind === "too-large") {
        writeJson(res, 413, { error: "payload_too_large" }, true)
        return
      }
      if (bodyRead.kind === "timeout") {
        writeJson(res, 408, { error: "request_timeout" }, true)
        return
      }
      if (bodyRead.kind === "aborted" || closed) {
        return
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(bodyRead.text)
      } catch {
        writeJson(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, true)
        return
      }

      const rpc = parseJsonRpcRequest(parsed)
      if (rpc === undefined) {
        writeJson(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, true)
        return
      }
      parsedRpc = rpc

      // Notifications omit `id` and expect 202 Accepted with no JSON-RPC body.
      if (!Object.hasOwn(rpc, "id")) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(202)
          res.end()
        }
        return
      }

      if (rpc.method === "initialize") {
        const requestedVersion = asPlainRecord(rpc.params)?.protocolVersion
        const protocolVersion =
          typeof requestedVersion === "string" && SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requestedVersion)
            ? requestedVersion
            : MCP_PROTOCOL_VERSION
        writeJson(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "hivemind-steward-opencode-bridge", version: PACKAGE_VERSION },
          },
        })
        return
      }

      if (rpc.method === "ping") {
        writeJson(res, 200, { jsonrpc: "2.0", id: rpc.id, result: {} })
        return
      }

      if (rpc.method === "tools/list") {
        let toolDef: OpenCodeSubagentToolDefinition | undefined
        if (isBridgeEnabled()) {
          try {
            const agents = await ctx.subagentPort.listAgents(ctx.parentSessionID)
            toolDef = buildOpenCodeSubagentToolDefinition(agents, ctx)
          } catch {
            toolDef =
              isBridgeEnabled() && ctx.resolveBridge() !== "same-provider-auto"
                ? OPENCODE_SUBAGENT_TOOL_DEFINITION
                : undefined
          }
        }
        if (closed) return
        writeJson(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { tools: toolDef === undefined ? [] : [toolDef] },
        })
        return
      }

      if (rpc.method === "tools/call") {
        const params = asPlainRecord(rpc.params)
        const toolName = typeof params?.name === "string" ? params.name : undefined
        if (toolName !== OPENCODE_SUBAGENT_TOOL_NAME) {
          writeJson(res, 200, {
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: `Unknown tool: ${toolName ?? "(missing)"}` },
          })
          return
        }
        if (!isBridgeEnabled()) {
          writeJson(res, 200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              isError: true,
              content: [{ type: "text", text: "Delegation refused: OpenCode bridge is disabled (bridge: false)." }],
            },
          })
          return
        }
        const isForeground = isPlainRecord(params?.arguments) && params.arguments.background === false
        const useSse = negotiateEventStream(req.headers.accept, isForeground)
        req.setTimeout(0)
        res.setTimeout(0)
        req.socket?.setKeepAlive(true, TCP_KEEPALIVE_MS)
        const callAbort = new AbortController()
        inFlightAborts.add(callAbort)
        let sseKeepaliveTimer: ReturnType<typeof setInterval> | undefined
        const clearKeepalive = (): void => {
          if (sseKeepaliveTimer !== undefined) {
            clearInterval(sseKeepaliveTimer)
            sseKeepaliveTimer = undefined
          }
        }
        const onResClose = (): void => {
          clearKeepalive()
          if (!res.writableFinished) {
            callAbort.abort(new Error("MCP client connection closed"))
          }
        }
        res.on("close", onResClose)
        if (isForeground) foregroundInFlight += 1
        if (useSse && !res.writableEnded && !res.destroyed) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          })
          res.flushHeaders?.()
          if (sseKeepaliveMs > 0 && !res.writableEnded && !res.destroyed && !callAbort.signal.aborted) {
            sseKeepaliveTimer = setInterval(() => {
              if (res.writableEnded || res.destroyed) {
                clearKeepalive()
                return
              }
              res.write(": keepalive\n\n")
            }, sseKeepaliveMs)
            sseKeepaliveTimer.unref?.()
          }
        }
        try {
          const result = await handleSubagent(params?.arguments, callAbort.signal)
          clearKeepalive()
          if (useSse) {
            if (!res.writableEnded && !res.destroyed) {
              res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result })}\n\n`)
            }
          } else {
            writeJson(res, 200, { jsonrpc: "2.0", id: rpc.id, result })
          }
        } catch (toolError) {
          clearKeepalive()
          if (useSse && res.headersSent) {
            if (!res.writableEnded && !res.destroyed) {
              const message = toolError instanceof Error ? toolError.message : String(toolError)
              res.end(
                `event: message\ndata: ${JSON.stringify({
                  jsonrpc: "2.0",
                  id: rpc.id,
                  error: { code: -32603, message: `Internal error: ${message}` },
                })}\n\n`,
              )
            }
            return
          }
          throw toolError
        } finally {
          clearKeepalive()
          if (isForeground) foregroundInFlight = Math.max(0, foregroundInFlight - 1)
          res.off("close", onResClose)
          inFlightAborts.delete(callAbort)
        }
        return
      }

      writeJson(res, 200, {
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32601, message: `Method not found: ${rpc.method}` },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (parsedRpc !== undefined) {
        writeJson(res, 200, {
          jsonrpc: "2.0",
          id: parsedRpc.id ?? null,
          error: { code: -32603, message: `Internal error: ${message}` },
        })
      } else {
        writeJson(res, 500, { error: "internal_error", message })
      }
    }
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res)
  })
  server.requestTimeout = 0
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 5_000

  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("error", () => {
      if (!socket.destroyed) socket.destroy()
    })
    socket.on("close", () => {
      sockets.delete(socket)
    })
  })

  const port = await new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off("error", onError)
      const address = server.address()
      if (address === null || typeof address === "string") {
        reject(new Error("Session MCP bridge failed to bind a TCP port on 127.0.0.1"))
        return
      }
      resolve(address.port)
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(0, "127.0.0.1")
  })

  const url = `http://127.0.0.1:${port}${MCP_PATH}`
  let closePromise: Promise<void> | undefined

  return {
    url,
    port,
    token,
    mcpServerEntry: {
      type: "http",
      name: "opencode-bridge",
      url,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    },
    hasActiveForegroundCalls: () => foregroundInFlight > 0,
    // ADR-15A: `Esc` batches every in-flight foreground call without touching
    // the listener or its keep-alive sockets, so the same endpoint serves the
    // next turn.
    cancelInFlight: (reason = new Error("Parent turn cancelled")) => {
      for (const ac of [...inFlightAborts]) {
        if (!ac.signal.aborted) ac.abort(reason)
      }
    },
    close: () => {
      closePromise ??= (async () => {
        closed = true
        for (const ac of [...inFlightAborts]) {
          ac.abort(new Error("Session MCP bridge closed"))
        }
        inFlightAborts.clear()
        for (const socket of [...sockets]) {
          socket.destroy()
        }
        sockets.clear()
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
        })
      })()
      return closePromise
    },
  }
}
