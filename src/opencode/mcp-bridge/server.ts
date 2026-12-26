import { randomBytes, randomUUID } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { asPlainRecord } from "../../protocol/plain-record"
import { PACKAGE_VERSION } from "../../package-version"
import type {
  BridgedHostToolDefinition,
  OpenCodeSubagentPort,
  ParkedCloseReason,
  ParkedHostToolBridgeHooks,
  SessionMcpBridge,
} from "../provider-types"
import {
  negotiateEventStream,
  parseJsonRpcRequest,
  readBody,
  writeJson,
  writeSseJson,
  type JsonRpcRequest,
} from "./http-transport"
import { SharedMcpBridgePool } from "./pool"
import {
  createOpenCodeSubagentCancelHandler,
  OPENCODE_SUBAGENT_CANCEL_TOOL_DEFINITION,
  OPENCODE_SUBAGENT_CANCEL_TOOL_NAME,
  type OpenCodeSubagentCancelToolDefinition,
} from "./subagent-cancel-tool"
import {
  buildOpenCodeSubagentToolDefinition,
  createOpenCodeSubagentHandler,
  hasCustomSameProvider,
  OPENCODE_SUBAGENT_TOOL_DEFINITION,
  OPENCODE_SUBAGENT_TOOL_NAME,
  type OpenCodeSubagentToolDefinition,
  type SubagentToolContext,
} from "./subagent-tool"

const TCP_KEEPALIVE_MS = 15_000
const MCP_PROTOCOL_VERSION = "2024-11-05"
const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"])
const MCP_BRIDGE_INSTRUCTIONS =
  'opencode_subagent always launches OpenCode subagents asynchronously and returns immediately with { sessionID, status: "running", output }. OpenCode wakes this session automatically in a follow-up turn via <background-result kind="subagent"> when each child finishes. Do not poll or sleep waiting for completion — continue non-overlapping work or end your turn. Call opencode_subagent_cancel only when explicitly aborting a running child.'

export interface SessionMcpBridgeContext extends Omit<SubagentToolContext, "subagentPort"> {
  readonly subagentPort?: OpenCodeSubagentPort
  readonly parkedTools?: ParkedHostToolBridgeHooks
}

type AdvertisedToolDefinition =
  | OpenCodeSubagentToolDefinition
  | OpenCodeSubagentCancelToolDefinition
  | BridgedHostToolDefinition

const serializeToolArgs = (raw: unknown): string => {
  if (raw === undefined) return "{}"
  try {
    return JSON.stringify(raw) ?? "{}"
  } catch {
    return "{}"
  }
}

export const startSessionMcpBridge = async (
  ctx: SessionMcpBridgeContext,
): Promise<SessionMcpBridge> => {
  const token = randomBytes(32).toString("hex")
  const subagentCtx: SubagentToolContext | undefined =
    ctx.subagentPort === undefined ? undefined : { ...ctx, subagentPort: ctx.subagentPort }
  const handleSubagent = subagentCtx === undefined ? undefined : createOpenCodeSubagentHandler(subagentCtx)
  const handleSubagentCancel = subagentCtx === undefined ? undefined : createOpenCodeSubagentCancelHandler(subagentCtx)
  const inFlightCancels = new Set<AbortController>()
  const parkedResponses = new Set<(reason: ParkedCloseReason) => void>()
  const activeCloseWaiters = new Set<() => void>()
  let dynamicParkedTools: readonly BridgedHostToolDefinition[] | undefined
  let closed = false

  const raceWithRouteClose = <T, C>(
    work: Promise<T>,
    onClosed: () => C,
  ): Promise<T | C> => {
    if (closed) {
      work.then(() => undefined, () => undefined)
      return Promise.resolve(onClosed())
    }
    return new Promise<T | C>((resolve, reject) => {
      let settled = false
      const wakeOnClose = (): void => {
        if (settled) return
        settled = true
        activeCloseWaiters.delete(wakeOnClose)
        resolve(onClosed())
      }
      activeCloseWaiters.add(wakeOnClose)
      work.then(
        (value) => {
          if (settled) return
          settled = true
          activeCloseWaiters.delete(wakeOnClose)
          resolve(value)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          activeCloseWaiters.delete(wakeOnClose)
          reject(error)
        },
      )
    })
  }

  const isBridgeEnabled = (): boolean => {
    const mode = ctx.resolveBridge()
    return ctx.isEnabled?.() !== false && (mode === true || mode === "same-provider" || mode === "same-provider-auto")
  }

  const withToolMeta = <T extends AdvertisedToolDefinition>(tool: T): T =>
    ctx.toolMeta === undefined
      ? tool
      : { ...tool, _meta: tool._meta === undefined ? ctx.toolMeta : { ...ctx.toolMeta, ...tool._meta } }

  const activeParkedToolDefs = (): readonly BridgedHostToolDefinition[] => {
    if (!isBridgeEnabled()) return []
    const raw = dynamicParkedTools ?? ctx.parkedTools?.listTools() ?? []
    return raw.filter(
      (tool) =>
        tool.name !== OPENCODE_SUBAGENT_TOOL_NAME &&
        tool.name !== OPENCODE_SUBAGENT_CANCEL_TOOL_NAME &&
        tool.name.trim().length > 0,
    )
  }

  const writeClosedParkedResponse = (
    res: ServerResponse,
    rpcId: JsonRpcRequest["id"],
    useSse: boolean,
    reason: ParkedCloseReason,
  ): void => {
    if (res.writableEnded || res.destroyed) return
    const payload = {
      jsonrpc: "2.0",
      id: rpcId ?? null,
      result: {
        isError: true,
        content: [{ type: "text", text: `[TOOL_ERROR] Parked host tool call terminated (${reason}).` }],
      },
    }
    if (res.headersSent) {
      try {
        res.end()
      } catch {}
      if (!res.socket?.destroyed) res.socket?.destroy()
      return
    }
    if (useSse) {
      try {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "close",
        })
        res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, () => {
          if (!res.socket?.destroyed) res.socket?.destroy()
        })
      } catch {
        if (!res.socket?.destroyed) res.socket?.destroy()
      }
      return
    }
    writeJson(res, 200, payload, true)
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let parsedRpc: JsonRpcRequest | undefined
    let clientAborted = false
    let parkedDisconnectHandler: (() => void) | undefined
    const onReqAborted = (): void => {
      clientAborted = true
      parkedDisconnectHandler?.()
    }
    const onResClose = (): void => {
      if (!res.writableEnded) {
        clientAborted = true
        parkedDisconnectHandler?.()
      }
    }
    const endClosedRouteResponse = (): void => {
      if (clientAborted || req.aborted || res.writableEnded || res.destroyed || res.headersSent) return
      writeJson(res, 404, { error: "not_found" }, true)
    }
    const settleUnreadBody = (): void => {
      if (!req.complete && !req.destroyed) req.destroy(new Error("Route closed"))
    }
    req.once("aborted", onReqAborted)
    res.once("close", onResClose)
    try {
      if (closed) {
        endClosedRouteResponse()
        return
      }

      const bodyRead = await raceWithRouteClose(
        readBody(req),
        (): { readonly kind: "route-closed" } => ({ kind: "route-closed" }),
      )
      if (bodyRead.kind === "route-closed") {
        req.pause()
        if (clientAborted || req.aborted || res.writableEnded || res.destroyed || res.headersSent) {
          settleUnreadBody()
        } else {
          res.once("finish", settleUnreadBody)
          res.once("close", settleUnreadBody)
          writeJson(res, 404, { error: "not_found" }, true)
        }
        return
      }
      if (bodyRead.kind === "too-large") {
        writeJson(res, 413, { error: "payload_too_large" }, true)
        return
      }
      if (bodyRead.kind === "timeout") {
        writeJson(res, 408, { error: "request_timeout" }, true)
        return
      }
      if (bodyRead.kind === "aborted") return
      if (closed) {
        endClosedRouteResponse()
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
            instructions: MCP_BRIDGE_INSTRUCTIONS,
          },
        })
        return
      }

      if (rpc.method === "ping") {
        writeJson(res, 200, { jsonrpc: "2.0", id: rpc.id, result: {} })
        return
      }

      if (rpc.method === "tools/list") {
        if (isBridgeEnabled()) {
          try {
            ctx.parkedTools?.onHttpListToolsObserved?.()
          } catch {}
        }
        let toolDef: OpenCodeSubagentToolDefinition | undefined
        if (isBridgeEnabled() && subagentCtx !== undefined) {
          let agentsOutcome:
            | { readonly kind: "ok"; readonly agents: Awaited<ReturnType<typeof subagentCtx.subagentPort.listAgents>> }
            | { readonly kind: "error" }
            | { readonly kind: "closed" }
          try {
            agentsOutcome = await raceWithRouteClose(
              subagentCtx.subagentPort.listAgents(ctx.parentSessionID).then((agents) => ({ kind: "ok" as const, agents })),
              (): { readonly kind: "closed" } => ({ kind: "closed" }),
            )
          } catch {
            agentsOutcome = { kind: "error" }
          }
          if (agentsOutcome.kind === "closed" || closed) {
            endClosedRouteResponse()
            return
          }
          if (agentsOutcome.kind === "ok") {
            toolDef = buildOpenCodeSubagentToolDefinition(agentsOutcome.agents, subagentCtx)
          } else {
            toolDef =
              isBridgeEnabled() && ctx.resolveBridge() !== "same-provider-auto"
                ? OPENCODE_SUBAGENT_TOOL_DEFINITION
                : undefined
          }
        }
        if (closed) {
          endClosedRouteResponse()
          return
        }
        const tools: AdvertisedToolDefinition[] =
          toolDef === undefined
            ? []
            : subagentCtx?.subagentPort.cancelSubagents !== undefined
              ? [withToolMeta(toolDef), withToolMeta(OPENCODE_SUBAGENT_CANCEL_TOOL_DEFINITION)]
              : [withToolMeta(toolDef)]
        for (const parkedDef of activeParkedToolDefs()) {
          tools.push(withToolMeta(parkedDef))
        }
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
        const directSubagentHandler =
          toolName === OPENCODE_SUBAGENT_TOOL_NAME
            ? handleSubagent
            : toolName === OPENCODE_SUBAGENT_CANCEL_TOOL_NAME
              ? handleSubagentCancel
              : undefined
        if (directSubagentHandler !== undefined) {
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
          if (subagentCtx !== undefined && ctx.resolveBridge() === "same-provider-auto") {
            let agentsOutcome:
              | { readonly kind: "ok"; readonly agents: Awaited<ReturnType<typeof subagentCtx.subagentPort.listAgents>> }
              | { readonly kind: "error" }
              | { readonly kind: "closed" }
            try {
              agentsOutcome = await raceWithRouteClose(
                subagentCtx.subagentPort.listAgents(ctx.parentSessionID).then((agents) => ({ kind: "ok" as const, agents })),
                (): { readonly kind: "closed" } => ({ kind: "closed" }),
              )
            } catch {
              agentsOutcome = { kind: "error" }
            }
            if (agentsOutcome.kind === "closed" || closed) {
              endClosedRouteResponse()
              return
            }
            if (agentsOutcome.kind !== "ok" || !hasCustomSameProvider(agentsOutcome.agents, subagentCtx)) {
              writeJson(res, 200, {
                jsonrpc: "2.0",
                id: rpc.id,
                error: { code: -32601, message: `Unknown tool: ${toolName ?? "(missing)"}` },
              })
              return
            }
          }
          const useSse = negotiateEventStream(req.headers.accept)
          req.setTimeout(0)
          res.setTimeout(0)
          req.socket?.setKeepAlive(true, TCP_KEEPALIVE_MS)
          // Explicit cancellation (`cancelAbort`) aborts only in-flight pre-response
          // RPC handlers on parent Esc or bridge shutdown, never already-launched
          // async OpenCode child sessions.
          const cancelAbort = new AbortController()
          inFlightCancels.add(cancelAbort)
          try {
            const result = await directSubagentHandler(params?.arguments, cancelAbort.signal)
            const payload = { jsonrpc: "2.0", id: rpc.id, result }
            if (useSse) writeSseJson(res, payload)
            else writeJson(res, 200, payload, closed)
          } catch (toolError) {
            const message = toolError instanceof Error ? toolError.message : String(toolError)
            const payload = {
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32603, message: `Internal error: ${message}` },
            }
            if (useSse) writeSseJson(res, payload)
            else writeJson(res, 200, payload, closed)
          } finally {
            inFlightCancels.delete(cancelAbort)
          }
          return
        }

        const rawParked = dynamicParkedTools ?? ctx.parkedTools?.listTools() ?? []
        const matchedParked =
          toolName === undefined
            ? undefined
            : rawParked.find(
                (entry) =>
                  entry.name === toolName &&
                  entry.name !== OPENCODE_SUBAGENT_TOOL_NAME &&
                  entry.name !== OPENCODE_SUBAGENT_CANCEL_TOOL_NAME,
              )
        if (matchedParked === undefined || ctx.parkedTools === undefined) {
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
              content: [{ type: "text", text: "[TOOL_ERROR] OpenCode bridge is disabled (bridge: false)." }],
            },
          })
          return
        }
        const parkedDef = matchedParked

        const useSse = negotiateEventStream(req.headers.accept)
        req.setTimeout(0)
        res.setTimeout(0)
        req.socket?.setKeepAlive(true, TCP_KEEPALIVE_MS)

        const callId = `pk_${randomUUID().replaceAll("-", "").slice(0, 16)}`
        let settled = false
        let finishWait!: () => void
        const waitDone = new Promise<void>((resolve) => {
          finishWait = resolve
        })
        const closeHttpResponse = (reason: ParkedCloseReason): void => {
          if (settled) return
          settled = true
          parkedDisconnectHandler = undefined
          parkedResponses.delete(closeHttpResponse)
          writeClosedParkedResponse(res, rpc.id, useSse, reason)
          finishWait()
        }
        const resolveHttpResponse = (result: { readonly text: string; readonly isError: boolean }): void => {
          if (settled) return
          settled = true
          parkedDisconnectHandler = undefined
          parkedResponses.delete(closeHttpResponse)
          const payload = {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              ...(result.isError ? { isError: true } : {}),
              content: [{ type: "text", text: result.text }],
            },
          }
          if (!res.writableEnded && !res.destroyed) {
            if (useSse) writeSseJson(res, payload)
            else writeJson(res, 200, payload, closed)
          }
          finishWait()
        }
        const onPeerDisconnect = (): void => {
          if (settled) return
          settled = true
          parkedDisconnectHandler = undefined
          parkedResponses.delete(closeHttpResponse)
          try {
            ctx.parkedTools?.onClientDisconnect?.({ callId, toolName: parkedDef.name })
          } catch {}
          finishWait()
        }
        parkedDisconnectHandler = onPeerDisconnect
        if (clientAborted || req.aborted || res.destroyed) {
          onPeerDisconnect()
          return
        }
        parkedResponses.add(closeHttpResponse)
        try {
          await ctx.parkedTools.onToolCall({
            callId,
            toolName: parkedDef.name,
            arguments: params?.arguments,
            serializedInput: serializeToolArgs(params?.arguments),
            resolveHttpResponse,
            closeHttpResponse,
          })
        } catch (toolError) {
          const message = toolError instanceof Error ? toolError.message : String(toolError)
          resolveHttpResponse({ isError: true, text: `[TOOL_ERROR] ${message}` })
        }
        await waitDone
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
    } finally {
      req.off("aborted", onReqAborted)
      res.off("close", onResClose)
    }
  }

  const cancelInFlight = (reason = new Error("Parent turn cancelled")): void => {
    for (const ac of [...inFlightCancels]) {
      if (!ac.signal.aborted) ac.abort(reason)
    }
    for (const closeParked of [...parkedResponses]) {
      closeParked("cancelled")
    }
  }

  const closeRoute = (): void => {
    if (closed) return
    closed = true
    const waiters = [...activeCloseWaiters]
    activeCloseWaiters.clear()
    for (const wake of waiters) {
      try {
        wake()
      } catch {}
    }
    for (const ac of [...inFlightCancels]) {
      if (!ac.signal.aborted) ac.abort(new Error("Session MCP bridge closed"))
    }
    inFlightCancels.clear()
    for (const closeParked of [...parkedResponses]) {
      closeParked("closed")
    }
    parkedResponses.clear()
  }

  const lease = await SharedMcpBridgePool.registerRoute({
    token,
    handleRequest,
    cancelInFlight,
    closeRoute,
  })

  let closePromise: Promise<void> | undefined

  return {
    url: lease.url,
    port: lease.port,
    token,
    mcpServerEntry: {
      type: "http",
      name: "opencode-bridge",
      url: lease.url,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    },
    cancelInFlight,
    setParkedTools: (tools) => {
      dynamicParkedTools = [...tools]
    },
    listParkedToolNames: () => activeParkedToolDefs().map((tool) => tool.name),
    close: () => {
      closePromise ??= (async () => {
        closeRoute()
        await lease.release()
      })()
      return closePromise
    },
  }
}
