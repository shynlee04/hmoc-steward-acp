import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { verifyBearerToken, writeJson } from "./http-transport"

const MCP_BRIDGE_POOL_BAG_VERSION = 1 as const
const DRAIN_CLOSE_FALLBACK_MS = 5_000
const ROUTE_PATH_RE = /^\/mcp\/([A-Za-z0-9_-]{1,128})$/
const UNSAFE_URL_RE = /[\u0000-\u0020\u007f\\]|%2f|%5c|%00|%2e/i

export interface McpBridgeRouteEntry {
  readonly routeId: string
  readonly token: string
  readonly handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  readonly cancelInFlight?: (reason?: Error) => void
  readonly closeRoute?: () => void
}

export interface McpBridgePoolImpl {
  readonly handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>
}

export interface McpBridgePoolStateBag {
  readonly version: typeof MCP_BRIDGE_POOL_BAG_VERSION
  readonly server: HttpServer
  readonly port: number
  readonly routes: Map<string, McpBridgeRouteEntry>
  readonly sockets?: Set<Socket>
  closing: Promise<void> | undefined
  impl: McpBridgePoolImpl
  exitListener?: (code: number) => void
}

export interface PooledMcpRouteRegistration {
  readonly token: string
  readonly handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  readonly cancelInFlight: (reason?: Error) => void
  readonly closeRoute: () => void
}

export interface PooledMcpRouteLease {
  readonly routeId: string
  readonly port: number
  readonly url: string
  readonly release: () => Promise<void>
}

declare global {
  var __hmocStewardMcpBridgePoolV1: McpBridgePoolStateBag | undefined
  var __hmocStewardMcpBridgePoolGateV1: Promise<void> | undefined
}

type ParsedPoolRoute =
  | { readonly kind: "ok"; readonly routeId: string }
  | { readonly kind: "bad-request" }
  | { readonly kind: "not-found" }

const isValidPort = (port: unknown): port is number =>
  typeof port === "number" && Number.isSafeInteger(port) && port > 0 && port <= 65_535

const invokeMethodSafe = (target: unknown, key: string, args: readonly unknown[] = []): boolean => {
  if (typeof target !== "object" || target === null) return false
  const fn: unknown = Reflect.get(target, key)
  if (typeof fn !== "function") return false
  try {
    Reflect.apply(fn, target, args)
  } catch {}
  return true
}

const isHttpServerLike = (value: unknown): value is HttpServer =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "listen") === "function" &&
  typeof Reflect.get(value, "close") === "function" &&
  typeof Reflect.get(value, "address") === "function" &&
  typeof Reflect.get(value, "listening") === "boolean"

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  typeof Reflect.get(value, "then") === "function"

const isExitListener = (value: unknown): value is (code: number) => void => typeof value === "function"

const isRouteEntryLike = (value: unknown): value is McpBridgeRouteEntry =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "token") === "string" &&
  typeof Reflect.get(value, "handleRequest") === "function"

const isCompatiblePoolBag = (value: unknown): value is McpBridgePoolStateBag => {
  if (typeof value !== "object" || value === null) return false
  if (Reflect.get(value, "version") !== MCP_BRIDGE_POOL_BAG_VERSION) return false
  const server: unknown = Reflect.get(value, "server")
  if (!isHttpServerLike(server) || !server.listening) return false
  if (!isValidPort(Reflect.get(value, "port"))) return false
  if (!(Reflect.get(value, "routes") instanceof Map)) return false
  if (Reflect.get(value, "closing") !== undefined) return false
  const impl: unknown = Reflect.get(value, "impl")
  if (typeof impl !== "object" || impl === null || typeof Reflect.get(impl, "handleRequest") !== "function") return false
  const sockets: unknown = Reflect.get(value, "sockets")
  if (sockets !== undefined && !(sockets instanceof Set)) return false
  const exitListener: unknown = Reflect.get(value, "exitListener")
  return exitListener === undefined || typeof exitListener === "function"
}

const parsePoolRoute = (rawUrl: string | undefined): ParsedPoolRoute => {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/") || rawUrl.startsWith("//") || UNSAFE_URL_RE.test(rawUrl)) {
    return { kind: "bad-request" }
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl, "http://127.0.0.1")
  } catch {
    return { kind: "bad-request" }
  }
  // Reject query strings, fragments, dot-segment normalization, and duplicate slashes before route lookup.
  if (parsed.search.length > 0 || parsed.hash.length > 0 || parsed.pathname !== rawUrl || rawUrl.includes("//") || rawUrl.includes("/.")) {
    return { kind: "bad-request" }
  }
  const routeId = ROUTE_PATH_RE.exec(parsed.pathname)?.[1]
  return routeId === undefined ? { kind: "not-found" } : { kind: "ok", routeId }
}

const isLoopbackAuthority = (authority: string, port: number): boolean =>
  authority === `127.0.0.1:${port}` || authority === `localhost:${port}` || authority === `[::1]:${port}`

const isAllowedLoopbackHost = (hostHeader: string | string[] | undefined, port: number): boolean =>
  hostHeader === undefined || (typeof hostHeader === "string" && isLoopbackAuthority(hostHeader.trim().toLowerCase(), port))

const isAllowedLoopbackOrigin = (originHeader: string | string[] | undefined, port: number): boolean => {
  if (originHeader === undefined) return true
  if (typeof originHeader !== "string") return false
  const normalized = originHeader.trim().toLowerCase()
  return normalized.startsWith("http://") && isLoopbackAuthority(normalized.slice("http://".length), port)
}

const isJsonContentType = (header: string | string[] | undefined): boolean => {
  if (typeof header !== "string") return false
  const parts = header.split(/;/).map((part) => part.trim())
  if (parts[0]?.toLowerCase() !== "application/json") return false
  for (const param of parts.slice(1)) {
    if (param.length === 0) continue
    const eq = param.indexOf("=")
    if (eq <= 0) return false
    const key = param.slice(0, eq).trim().toLowerCase()
    const val = param.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1").toLowerCase()
    if (key === "charset" && val !== "utf-8" && val !== "utf8") return false
  }
  return true
}

const withPoolLock = async <T>(work: () => Promise<T>): Promise<T> => {
  const rawPrior: unknown = globalThis.__hmocStewardMcpBridgePoolGateV1
  const prior = isPromiseLike(rawPrior) ? rawPrior : undefined
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained =
    prior !== undefined
      ? Promise.resolve(prior).then(() => next, () => next)
      : Promise.resolve().then(() => next)
  globalThis.__hmocStewardMcpBridgePoolGateV1 = chained
  if (prior !== undefined) {
    try {
      await prior
    } catch {}
  }
  try {
    return await work()
  } finally {
    release()
    if (globalThis.__hmocStewardMcpBridgePoolGateV1 === chained) {
      globalThis.__hmocStewardMcpBridgePoolGateV1 = undefined
    }
  }
}

const clearGlobalSlotIfOwned = (candidate: unknown): void => {
  if (globalThis.__hmocStewardMcpBridgePoolV1 === candidate) {
    globalThis.__hmocStewardMcpBridgePoolV1 = undefined
  }
}

const destroySocketsSync = (sockets: unknown): void => {
  if (!(sockets instanceof Set)) return
  for (const socket of [...sockets]) invokeMethodSafe(socket, "destroy")
  sockets.clear()
}

const teardownRoutesAndExitSync = (raw: object, reason: Error): HttpServer | undefined => {
  clearGlobalSlotIfOwned(raw)
  const routes: unknown = Reflect.get(raw, "routes")
  if (routes instanceof Map) {
    for (const entry of [...routes.values()]) {
      if (!invokeMethodSafe(entry, "closeRoute")) invokeMethodSafe(entry, "cancelInFlight", [reason])
    }
    routes.clear()
  }
  const exitListener: unknown = Reflect.get(raw, "exitListener")
  if (isExitListener(exitListener)) {
    process.off("exit", exitListener)
    try {
      Reflect.set(raw, "exitListener", undefined)
    } catch {}
  }
  const server: unknown = Reflect.get(raw, "server")
  return isHttpServerLike(server) ? server : undefined
}

const closeServerBeforeConnections = (
  server: HttpServer | undefined,
  sockets: unknown,
  onClosed?: () => void,
): void => {
  // Initiate server.close before connection teardown so no new sockets are accepted mid-drain.
  if (server !== undefined && server.listening) {
    try {
      if (onClosed !== undefined) server.close(onClosed)
      else server.close()
    } catch {
      onClosed?.()
    }
    destroySocketsSync(sockets)
    invokeMethodSafe(server, "closeAllConnections")
    return
  }
  destroySocketsSync(sockets)
  if (server !== undefined) invokeMethodSafe(server, "closeAllConnections")
  onClosed?.()
}

const installFreshExitListener = (bag: McpBridgePoolStateBag): void => {
  if (bag.exitListener !== undefined) {
    process.off("exit", bag.exitListener)
    bag.exitListener = undefined
  }
  const listener = (): void => {
    bag.closing ??= Promise.resolve()
    const server = teardownRoutesAndExitSync(bag, new Error("Shared MCP bridge pool closed on process exit"))
    closeServerBeforeConnections(server, bag.sockets)
  }
  bag.exitListener = listener
  process.once("exit", listener)
}

const buildPoolImpl = (bag: McpBridgePoolStateBag): McpBridgePoolImpl => ({
  handleRequest: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host, bag.port) || !isAllowedLoopbackOrigin(req.headers.origin, bag.port)) {
        writeJson(res, 403, { error: "forbidden" }, true)
        return
      }
      const routeMatch = parsePoolRoute(req.url)
      if (routeMatch.kind === "bad-request") {
        writeJson(res, 400, { error: "bad_request" }, true)
        return
      }
      if (routeMatch.kind === "not-found") {
        writeJson(res, 404, { error: "not_found" }, true)
        return
      }
      const rawRoute: unknown = bag.routes.get(routeMatch.routeId)
      if (rawRoute === undefined) {
        writeJson(res, 404, { error: "not_found" }, true)
        return
      }
      if (!isRouteEntryLike(rawRoute)) {
        writeJson(res, 500, { error: "internal_error" }, true)
        return
      }
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined
      if (!verifyBearerToken(authHeader, rawRoute.token)) {
        writeJson(res, 401, { error: "unauthorized" }, true)
        return
      }
      if (req.method !== "POST") {
        res.setHeader("allow", "POST")
        writeJson(res, 405, { error: "method_not_allowed" })
        return
      }
      if (!isJsonContentType(req.headers["content-type"])) {
        writeJson(res, 415, { error: "unsupported_media_type" }, true)
        return
      }
      await rawRoute.handleRequest(req, res)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      writeJson(res, 500, { error: "internal_error", message }, true)
    }
  },
})

const drainUnknownPoolBag = async (
  raw: unknown,
  reason = new Error("Shared MCP bridge pool drained"),
): Promise<void> => {
  if (typeof raw !== "object" || raw === null) {
    clearGlobalSlotIfOwned(raw)
    return
  }
  const existingClosing: unknown = Reflect.get(raw, "closing")
  if (isPromiseLike(existingClosing)) {
    try {
      await existingClosing
    } catch {}
    clearGlobalSlotIfOwned(raw)
    return
  }
  let resolveDrain!: () => void
  const drainPromise = new Promise<void>((resolve) => {
    resolveDrain = resolve
  })
  try {
    Reflect.set(raw, "closing", drainPromise)
  } catch {}
  try {
    const server = teardownRoutesAndExitSync(raw, reason)
    const sockets: unknown = Reflect.get(raw, "sockets")
    await new Promise<void>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        resolve()
      }
      if (server !== undefined && server.listening) {
        timer = setTimeout(done, DRAIN_CLOSE_FALLBACK_MS)
        timer.unref?.()
      }
      closeServerBeforeConnections(server, sockets, done)
    })
  } finally {
    clearGlobalSlotIfOwned(raw)
    resolveDrain()
  }
}

const bindNewPoolBag = async (): Promise<McpBridgePoolStateBag> => {
  const sockets = new Set<Socket>()
  const routes = new Map<string, McpBridgeRouteEntry>()
  let bagRef: McpBridgePoolStateBag | undefined
  let closingDuringBind = false

  // Permanent trampoline listener: every HTTP request delegates to current-snapshot bag.impl.
  const server = createServer((req, res) => {
    const activeBag = bagRef
    if (activeBag === undefined) {
      writeJson(res, 503, { error: "service_unavailable" }, true)
      return
    }
    void activeBag.impl.handleRequest(req, res)
  })
  server.requestTimeout = 0
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 5_000

  server.on("connection", (socket) => {
    if (closingDuringBind || bagRef?.closing !== undefined) {
      if (!socket.destroyed) socket.destroy()
      return
    }
    sockets.add(socket)
    socket.on("error", () => {
      if (!socket.destroyed) socket.destroy()
    })
    socket.on("close", () => {
      sockets.delete(socket)
    })
  })

  const onLifetimeError = (error: Error): void => {
    console.error(`[hmoc-steward-acp] Shared MCP bridge pool server error: ${error.message}`)
    const activeBag = bagRef
    if (activeBag !== undefined) {
      if (activeBag.closing === undefined) void drainUnknownPoolBag(activeBag, error)
      return
    }
    if (!closingDuringBind) {
      closingDuringBind = true
      closeServerBeforeConnections(server, sockets, () => {})
    }
  }

  const port = await new Promise<number>((resolve, reject) => {
    const onBindError = (error: Error): void => {
      server.off("listening", onListening)
      closingDuringBind = true
      closeServerBeforeConnections(server, sockets, () => reject(error))
    }
    const onListening = (): void => {
      server.off("error", onBindError)
      server.on("error", onLifetimeError)
      const address = server.address()
      if (address === null || typeof address === "string" || !isValidPort(address.port)) {
        closingDuringBind = true
        const bindErr = new Error("Shared MCP bridge pool failed to bind a TCP port on 127.0.0.1")
        closeServerBeforeConnections(server, sockets, () => reject(bindErr))
        return
      }
      resolve(address.port)
    }
    server.once("error", onBindError)
    server.once("listening", onListening)
    server.listen(0, "127.0.0.1")
  })
  server.unref()

  const bag: McpBridgePoolStateBag = {
    version: MCP_BRIDGE_POOL_BAG_VERSION,
    server,
    port,
    routes,
    sockets,
    closing: undefined,
    impl: {
      handleRequest: async (_req, res) => {
        writeJson(res, 503, { error: "service_unavailable" }, true)
      },
    },
  }
  bag.impl = buildPoolImpl(bag)
  bagRef = bag
  installFreshExitListener(bag)
  globalThis.__hmocStewardMcpBridgePoolV1 = bag
  return bag
}

const acquirePoolBagLocked = async (): Promise<McpBridgePoolStateBag> => {
  const existing: unknown = globalThis.__hmocStewardMcpBridgePoolV1
  if (existing !== undefined) {
    if (isCompatiblePoolBag(existing)) {
      existing.impl = buildPoolImpl(existing)
      installFreshExitListener(existing)
      return existing
    }
    await drainUnknownPoolBag(existing)
  }
  return bindNewPoolBag()
}

export const SharedMcpBridgePool = {
  registerRoute: async (registration: PooledMcpRouteRegistration): Promise<PooledMcpRouteLease> => {
    const routeId = randomBytes(16).toString("hex")
    const entry: McpBridgeRouteEntry = {
      routeId,
      token: registration.token,
      handleRequest: registration.handleRequest,
      cancelInFlight: registration.cancelInFlight,
      closeRoute: registration.closeRoute,
    }
    const owningBag = await withPoolLock(async () => {
      const bag = await acquirePoolBagLocked()
      bag.routes.set(routeId, entry)
      return bag
    })

    let releasePromise: Promise<void> | undefined
    const release = (): Promise<void> => {
      releasePromise ??= withPoolLock(async () => {
        if (owningBag.routes.get(routeId) === entry) {
          owningBag.routes.delete(routeId)
        }
        if (owningBag.routes.size === 0 && owningBag.closing === undefined) {
          await drainUnknownPoolBag(owningBag)
        }
      })
      return releasePromise
    }

    return {
      routeId,
      port: owningBag.port,
      url: `http://127.0.0.1:${owningBag.port}/mcp/${routeId}`,
      release,
    }
  },
} as const
