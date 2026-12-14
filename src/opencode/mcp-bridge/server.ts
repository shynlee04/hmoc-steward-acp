import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { asPlainRecord, isPlainRecord } from "../../protocol/plain-record"
import { PACKAGE_VERSION } from "../../package-version"
import type { SessionMcpBridge } from "../provider-types"
import {
  extractProgressToken,
  negotiateEventStream,
  parseJsonRpcRequest,
  readBody,
  startSseKeepalive,
  verifyBearerToken,
  writeJson,
  type JsonRpcRequest,
} from "./http-transport"
import {
  buildOpenCodeSubagentToolDefinition,
  createOpenCodeSubagentHandler,
  OPENCODE_SUBAGENT_TOOL_DEFINITION,
  OPENCODE_SUBAGENT_TOOL_NAME,
  type OpenCodeSubagentToolDefinition,
  type SubagentToolContext,
} from "./subagent-tool"
import {
  createOpenCodeSubagentWaitHandler,
  OPENCODE_SUBAGENT_WAIT_TOOL_DEFINITION,
  OPENCODE_SUBAGENT_WAIT_TOOL_NAME,
  resolveTransportWaitSliceMs,
  resolveWaitCeilingMs,
  type OpenCodeSubagentWaitToolDefinition,
} from "./subagent-wait-tool"

const TCP_KEEPALIVE_MS = 15_000
const DEFAULT_SSE_KEEPALIVE_MS = 15_000
const MCP_PATH = "/mcp"
const MCP_PROTOCOL_VERSION = "2024-11-05"
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"])

export interface SessionMcpBridgeOptions {
  readonly sseKeepaliveMs?: number
  readonly foregroundSliceMs?: number
  readonly onForegroundSettled?: () => void
}

export const startSessionMcpBridge = async (
  ctx: SubagentToolContext,
  options?: SessionMcpBridgeOptions,
): Promise<SessionMcpBridge> => {
  const token = randomBytes(32).toString("hex")
  const handleSubagent = createOpenCodeSubagentHandler(ctx)
  const handleSubagentWait = createOpenCodeSubagentWaitHandler(ctx)
  const sseKeepaliveMs = options?.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS
  const sockets = new Set<Socket>()
  const inFlightCancels = new Set<AbortController>()
  const detachedChildCancels = new Set<AbortController>()
  let foregroundInFlight = 0
  let closed = false

  const isBridgeEnabled = (): boolean => {
    const mode = ctx.resolveBridge()
    return ctx.isEnabled?.() !== false && (mode === true || mode === "same-provider" || mode === "same-provider-auto")
  }

  const hasActiveForeground = (): boolean => foregroundInFlight > 0 || detachedChildCancels.size > 0
  const notifyForegroundTransition = (wasActive: boolean): void => {
    if (wasActive && !hasActiveForeground() && !closed) {
      options?.onForegroundSettled?.()
    }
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
      if (bodyRead.kind === "aborted" || closed) return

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
        const tools: Array<OpenCodeSubagentToolDefinition | OpenCodeSubagentWaitToolDefinition> =
          toolDef === undefined
            ? []
            : ctx.subagentPort.waitSubagents !== undefined
              ? [toolDef, OPENCODE_SUBAGENT_WAIT_TOOL_DEFINITION]
              : [toolDef]
        writeJson(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { tools },
        })
        return
      }

      if (rpc.method === "tools/call") {
        const params = asPlainRecord(rpc.params)
        const toolName = typeof params?.name === "string" ? params.name : undefined
        const isLaunchTool = toolName === OPENCODE_SUBAGENT_TOOL_NAME
        const isWaitTool = toolName === OPENCODE_SUBAGENT_WAIT_TOOL_NAME
        if (!isLaunchTool && !isWaitTool) {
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
        const toolArgs = isPlainRecord(params?.arguments) ? params.arguments : undefined
        const isForeground = isLaunchTool
          ? toolArgs?.background === false
          : !(toolArgs?.waitSeconds === 0 || toolArgs?.cancel === true)
        const useSse = negotiateEventStream(req.headers.accept, isForeground)
        const progressToken = extractProgressToken(params)
        const sliceMs = resolveTransportWaitSliceMs({
          ...(ctx.waitSliceMs === undefined ? {} : { profileWaitSliceMs: ctx.waitSliceMs }),
          ...(options?.foregroundSliceMs === undefined ? {} : { overrideMs: options.foregroundSliceMs }),
        })
        const ceilingMs = resolveWaitCeilingMs({
          ...(ctx.waitSliceMs === undefined ? {} : { profileWaitSliceMs: ctx.waitSliceMs }),
          ...(ctx.waitCeilingMs === undefined ? {} : { profileWaitCeilingMs: ctx.waitCeilingMs }),
          hasProgressToken: progressToken !== undefined,
        })
        req.setTimeout(0)
        res.setTimeout(0)
        req.socket?.setKeepAlive(true, TCP_KEEPALIVE_MS)
        // Explicit cancellation (`cancelAbort`) is ONLY triggered by parent Esc
        // (`cancelInFlight`) or bridge shutdown (`close`). An HTTP transport
        // disconnect (`res.on("close")`) aborts `detachAbort` only so harness
        // MCP client timeouts never interrupt a live OpenCode child session.
        const cancelAbort = new AbortController()
        const detachAbort = new AbortController()
        inFlightCancels.add(cancelAbort)
        let clearKeepalive: () => void = () => {}
        const onResClose = (): void => {
          clearKeepalive()
          if (!res.writableFinished && !detachAbort.signal.aborted) {
            detachAbort.abort(new Error("MCP client connection closed"))
          }
        }
        res.on("close", onResClose)
        if (isForeground) foregroundInFlight += 1
        if (useSse) {
          clearKeepalive = startSseKeepalive({
            res,
            intervalMs: sseKeepaliveMs,
            progressToken,
            isStopped: () => cancelAbort.signal.aborted || detachAbort.signal.aborted,
          })
        }
        const trackDetachedPending = (pending: Promise<void>): void => {
          if (cancelAbort.signal.aborted) return
          detachedChildCancels.add(cancelAbort)
          void pending.finally(() => {
            const wasActive = hasActiveForeground()
            detachedChildCancels.delete(cancelAbort)
            notifyForegroundTransition(wasActive)
          })
        }
        try {
          const result = isLaunchTool
            ? await handleSubagent(params?.arguments, cancelAbort.signal, {
                signal: cancelAbort.signal,
                detachSignal: detachAbort.signal,
                ...(isForeground && sliceMs > 0 && Number.isFinite(sliceMs) ? { waitSliceMs: sliceMs } : {}),
                onDetachedPending: trackDetachedPending,
              })
            : await handleSubagentWait(params?.arguments, cancelAbort.signal, {
                signal: cancelAbort.signal,
                detachSignal: detachAbort.signal,
                defaultWaitMs: sliceMs,
                maxWaitMs: ceilingMs,
              })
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
          const wasActive = hasActiveForeground()
          if (isForeground) foregroundInFlight = Math.max(0, foregroundInFlight - 1)
          res.off("close", onResClose)
          inFlightCancels.delete(cancelAbort)
          notifyForegroundTransition(wasActive)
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
    hasActiveForegroundCalls: hasActiveForeground,
    // ADR-15A / ADR-19A: `Esc` batches every in-flight foreground call (including
    // any foreground-launched child that yielded/detached its HTTP waiter) without
    // touching the listener or its keep-alive sockets.
    cancelInFlight: (reason = new Error("Parent turn cancelled")) => {
      for (const ac of new Set([...inFlightCancels, ...detachedChildCancels])) {
        if (!ac.signal.aborted) ac.abort(reason)
      }
    },
    close: () => {
      closePromise ??= (async () => {
        closed = true
        for (const ac of new Set([...inFlightCancels, ...detachedChildCancels])) {
          if (!ac.signal.aborted) ac.abort(new Error("Session MCP bridge closed"))
        }
        inFlightCancels.clear()
        detachedChildCancels.clear()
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
