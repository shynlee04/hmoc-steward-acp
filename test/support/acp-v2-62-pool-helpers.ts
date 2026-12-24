import { spyOn } from "bun:test"
import { createServer, request as httpRequest, Server as HttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createConnection, type Socket } from "node:net"
import { join } from "node:path"
import type { PooledMcpRouteLease, PooledMcpRouteRegistration } from "../../src/opencode/mcp-bridge/pool"
import { startSessionMcpBridge } from "../../src/opencode/mcp-bridge/server"
import type { OpenCodeSubagentCallInput, OpenCodeSubagentPort, SessionMcpBridge } from "../../src/opencode/provider-types"

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const isFunction = (value: unknown): value is (...args: readonly unknown[]) => unknown =>
  typeof value === "function"

export const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export const getPoolBag = (): unknown => Reflect.get(globalThis, "__hmocStewardMcpBridgePoolV1")

export const setPoolBag = (value: unknown): void => {
  Reflect.set(globalThis, "__hmocStewardMcpBridgePoolV1", value)
}

export const getPoolGate = (): unknown => Reflect.get(globalThis, "__hmocStewardMcpBridgePoolGateV1")

export const setPoolGate = (value: unknown): void => {
  Reflect.set(globalThis, "__hmocStewardMcpBridgePoolGateV1", value)
}

export const withTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export const routeIdFromUrl = (url: string): string => {
  const match = /^http:\/\/127\.0\.0\.1:\d+\/mcp\/([A-Za-z0-9_-]+)$/.exec(url)
  return match?.[1] ?? ""
}

export interface StagedBodyHttpCall {
  readonly sentFirstChunk: Promise<void>
  readonly response: Promise<{
    readonly status: number
    readonly connection: string | undefined
    readonly raw: string
  }>
  readonly finishBody: (rest: string) => void
  readonly abort: () => void
}

export const openStagedBodyRequest = (input: {
  readonly port: number
  readonly path: string
  readonly token: string
  readonly firstChunk: string
  readonly totalLength: number
}): StagedBodyHttpCall => {
  const sent = deferred<void>()
  const done = deferred<{ readonly status: number; readonly connection: string | undefined; readonly raw: string }>()
  let settled = false
  const req = httpRequest(
    {
      host: "127.0.0.1",
      port: input.port,
      method: "POST",
      path: input.path,
      headers: {
        host: `127.0.0.1:${input.port}`,
        authorization: `Bearer ${input.token}`,
        "content-type": "application/json",
        "content-length": String(input.totalLength),
      },
    },
    (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () => {
        if (settled) return
        settled = true
        const conn = res.headers.connection
        done.resolve({
          status: res.statusCode ?? 0,
          connection: Array.isArray(conn) ? conn.join(", ") : conn,
          raw: Buffer.concat(chunks).toString("utf8"),
        })
      })
    },
  )
  req.on("error", (error) => {
    if (settled) return
    settled = true
    done.reject(error)
  })
  req.write(input.firstChunk, () => sent.resolve())
  return {
    sentFirstChunk: sent.promise,
    response: done.promise,
    finishBody: (rest: string) => {
      if (!req.destroyed && !req.writableEnded) {
        try {
          req.end(rest)
        } catch {}
      }
    },
    abort: () => {
      if (!req.destroyed) req.destroy()
    },
  }
}

export interface DistinctPoolModuleHandle {
  readonly poolObject: unknown
  readonly registerRoute: (registration: PooledMcpRouteRegistration) => Promise<PooledMcpRouteLease>
}

export const importDistinctPoolModule = async (tag: string): Promise<DistinctPoolModuleHandle> => {
  const poolPath = join(import.meta.dir, "..", "..", "src", "opencode", "mcp-bridge", "pool.ts")
  const mod: unknown = await import(`${poolPath}?snapshot=${tag}`)
  const poolObject = isRecord(mod) ? mod["SharedMcpBridgePool"] : undefined
  const registerFn = isRecord(poolObject) ? poolObject["registerRoute"] : undefined
  if (!isFunction(registerFn)) {
    throw new Error(`pool snapshot ${tag} did not export SharedMcpBridgePool.registerRoute`)
  }
  return {
    poolObject,
    registerRoute: async (registration) => {
      const leaseRaw = await Reflect.apply(registerFn, poolObject, [registration])
      if (
        !isRecord(leaseRaw) ||
        typeof leaseRaw["routeId"] !== "string" ||
        typeof leaseRaw["port"] !== "number" ||
        typeof leaseRaw["url"] !== "string" ||
        !isFunction(leaseRaw["release"])
      ) {
        throw new Error(`pool snapshot ${tag} returned invalid lease`)
      }
      const releaseFn = leaseRaw["release"]
      return {
        routeId: leaseRaw["routeId"],
        port: leaseRaw["port"],
        url: leaseRaw["url"],
        release: async () => {
          await Reflect.apply(releaseFn, leaseRaw, [])
        },
      }
    },
  }
}

export const startSnapshotServerBridge = async (
  tag: string,
  label: string,
): Promise<{ readonly url: string; readonly token: string; readonly port: number; readonly close: () => Promise<void> }> => {
  const serverPath = join(import.meta.dir, "..", "..", "src", "opencode", "mcp-bridge", "server.ts")
  const mod: unknown = await import(`${serverPath}?snapshot=${tag}`)
  const startFn = isRecord(mod) ? mod["startSessionMcpBridge"] : undefined
  if (!isFunction(startFn)) throw new Error(`server snapshot ${tag} missing startSessionMcpBridge`)
  const raw = await Reflect.apply(startFn, undefined, [
    {
      parentSessionID: `ses_parent_${label}`,
      harnessProviderID: "harness-a",
      internalAgent: "harness-a-delegate",
      resolveBridge: () => true,
      subagentPort: makeSubagentPort(label),
    },
  ])
  if (
    !isRecord(raw) ||
    typeof raw["url"] !== "string" ||
    typeof raw["token"] !== "string" ||
    typeof raw["port"] !== "number" ||
    !isFunction(raw["close"])
  ) {
    throw new Error(`server snapshot ${tag} returned invalid bridge`)
  }
  const closeFn = raw["close"]
  return {
    url: raw["url"],
    token: raw["token"],
    port: raw["port"],
    close: async () => {
      await Reflect.apply(closeFn, raw, [])
    },
  }
}

export const runPoolExitChildProbe = async (): Promise<{ readonly exitCode: number; readonly stdout: string }> => {
  const serverEntry = join(import.meta.dir, "..", "..", "src", "opencode", "mcp-bridge", "server.ts")
  const childCode = [
    `import { startSessionMcpBridge } from ${JSON.stringify(serverEntry)};`,
    `const b = await startSessionMcpBridge({`,
    `  parentSessionID: "ses_proc_exit", harnessProviderID: "harness-a", internalAgent: "harness-a-delegate", resolveBridge: () => true,`,
    `  subagentPort: { listAgents: async () => [], executeSubagent: async () => ({ sessionID: "s", status: "running", output: "ok" }) },`,
    `});`,
    `const r = await fetch(b.url, { method: "POST", headers: { authorization: "Bearer " + b.token, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });`,
    `if (r.status !== 200) process.exit(2);`,
    `console.log("OK:" + b.port);`,
  ].join("\n")
  const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", childCode], { stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => proc.kill(), 5_000)
  const exitCode = await proc.exited
  clearTimeout(timer)
  return { exitCode, stdout: (await new Response(proc.stdout).text()).trim() }
}

export const postMcp = async (
  url: string,
  token: string,
  body: unknown,
  options?: {
    readonly accept?: string
    readonly contentType?: string | null
    readonly authorization?: string | null
    readonly method?: string
  },
): Promise<{
  readonly status: number
  readonly contentType: string
  readonly allow: string | null
  readonly raw: string
  readonly json?: unknown
}> => {
  const headers: Record<string, string> = {}
  if (options?.authorization !== null) {
    headers["authorization"] = options?.authorization ?? `Bearer ${token}`
  }
  if (options?.contentType !== null) {
    headers["content-type"] = options?.contentType ?? "application/json"
  }
  if (options?.accept !== undefined) {
    headers["accept"] = options.accept
  }
  const method = options?.method ?? "POST"
  const response = await fetch(url, {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  })
  const raw = await response.text()
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    json = undefined
  }
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    allow: response.headers.get("allow"),
    raw,
    json,
  }
}

export const rawLoopbackRequest = (input: {
  readonly port: number
  readonly method: string
  readonly path: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
}): Promise<{ readonly status: number; readonly allow: string | undefined; readonly raw: string }> =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: input.port,
        method: input.method,
        path: input.path,
        headers: input.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const allowHeader = res.headers.allow
          resolve({
            status: res.statusCode ?? 0,
            allow: Array.isArray(allowHeader) ? allowHeader.join(", ") : allowHeader,
            raw: Buffer.concat(chunks).toString("utf8"),
          })
        })
      },
    )
    req.on("error", reject)
    if (input.body !== undefined) req.write(input.body)
    req.end()
  })

export const parseToolJson = (
  rpcBody: unknown,
): { readonly isError: boolean; readonly text: string; readonly parsed?: unknown } => {
  if (!isRecord(rpcBody) || !isRecord(rpcBody["result"])) {
    return { isError: true, text: JSON.stringify(rpcBody) }
  }
  const result = rpcBody["result"]
  const content = Array.isArray(result["content"]) ? result["content"] : []
  const text = content
    .flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : []))
    .join("\n")
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  return { isError: result["isError"] === true, text, parsed }
}

export const bindTestLoopbackServer = async (
  onRequest?: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly server: Server; readonly port: number; readonly sockets: Set<Socket> }> => {
  const sockets = new Set<Socket>()
  const server = createServer((req, res) => {
    if (onRequest !== undefined) {
      onRequest(req, res)
      return
    }
    res.writeHead(418)
    res.end("stub")
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject)
    server.once("listening", () => {
      const address = server.address()
      if (address === null || typeof address === "string") {
        reject(new Error("failed to bind loopback test server"))
        return
      }
      resolve(address.port)
    })
    server.listen(0, "127.0.0.1")
  })
  return { server, port, sockets }
}

export const makeSubagentPort = (
  label: string,
  options?: {
    readonly onListAgents?: () => Promise<readonly {
      readonly id: string
      readonly mode: string
      readonly hidden: boolean
      readonly description?: string
    }[]>
    readonly onExecute?: (input: OpenCodeSubagentCallInput, signal: AbortSignal) => Promise<{
      readonly sessionID: string
      readonly status: "running" | "completed" | "error"
      readonly output: string
    }>
    readonly withCancel?: boolean
  },
): OpenCodeSubagentPort => ({
  listAgents: async () => {
    if (options?.onListAgents !== undefined) return [...(await options.onListAgents())]
    return [{ id: `helper-${label}`, mode: "subagent", hidden: false, description: `Helper for ${label}` }]
  },
  executeSubagent: async (input, signal) => {
    if (options?.onExecute !== undefined) return options.onExecute(input, signal)
    return {
      sessionID: `ses_child_${label}`,
      status: "running",
      output: `running:${label}:${input.prompt}`,
    }
  },
  ...(options?.withCancel === true
    ? {
        cancelSubagents: async ({ sessionIDs }) => ({
          status: "cancelled",
          children: sessionIDs.map((sessionID) => ({
            sessionID,
            status: "interrupted",
            output: `interrupted:${sessionID}`,
            active: false,
            phase: "idle",
            elapsedSeconds: 0,
            lastActivitySecondsAgo: 0,
            stepCount: 0,
            activeTools: [],
            completedToolCount: 0,
            totalToolCount: 0,
            reasoningCount: 0,
            textChars: 0,
          })),
        }),
      }
    : {}),
})

export const startSimpleBridge = (
  label: string,
  options?: {
    readonly onListAgents?: () => Promise<readonly {
      readonly id: string
      readonly mode: string
      readonly hidden: boolean
      readonly description?: string
    }[]>
    readonly onExecute?: (input: OpenCodeSubagentCallInput, signal: AbortSignal) => Promise<{
      readonly sessionID: string
      readonly status: "running" | "completed" | "error"
      readonly output: string
    }>
    readonly withCancel?: boolean
  },
): Promise<SessionMcpBridge> =>
  startSessionMcpBridge({
    parentSessionID: `ses_parent_${label}`,
    harnessProviderID: "harness-a",
    internalAgent: "harness-a-delegate",
    resolveBridge: () => true,
    subagentPort: makeSubagentPort(label, options),
  })

export const makeEchoPoolRoute = (
  tag: string,
  token: string,
  onClosed?: () => void,
): PooledMcpRouteRegistration => ({
  token,
  handleRequest: async (_req, res) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: tag, result: { tag } })
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) })
    res.end(body)
  },
  cancelInFlight: () => {},
  closeRoute: () => {
    onClosed?.()
  },
})

export const createMinimalV1Bag = async (): Promise<{
  readonly bag: Record<string, unknown>
  readonly routes: Map<string, unknown>
  readonly server: Server
  readonly port: number
}> => {
  const routes = new Map<string, unknown>()
  const bag: Record<string, unknown> = {
    version: 1,
    routes,
    closing: undefined,
    impl: { handleRequest: async (_req: IncomingMessage, res: ServerResponse) => { res.writeHead(500); res.end() } },
  }
  const srv = await bindTestLoopbackServer((req, res) => {
    const currentImpl = bag["impl"]
    if (isRecord(currentImpl) && isFunction(currentImpl["handleRequest"])) void currentImpl["handleRequest"](req, res)
  })
  bag["server"] = srv.server
  bag["port"] = srv.port
  return { bag, routes, server: srv.server, port: srv.port }
}

export const postRawLoopback = (
  port: number,
  path: string,
  token: string,
  body: string,
  extraHeaders?: Readonly<Record<string, string>>,
) =>
  rawLoopbackRequest({
    port,
    method: "POST",
    path,
    headers: {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body,
  })

export const BAD_CONTENT_TYPES = [
  "text/plain; charset=utf-8",
  "application/x-www-form-urlencoded",
  "multipart/form-data; boundary=abc",
  "application/json; charset=utf-16",
] as const

export const startBlockingExecBridge = async (
  label: string,
  cleanups: Array<() => void | Promise<void>>,
  options?: { readonly waitForRelease?: boolean },
): Promise<{
  readonly bridge: SessionMcpBridge
  readonly entered: Promise<void>
  readonly release: () => void
  readonly getState: () => { readonly abortCount: number; readonly signal: AbortSignal | undefined }
}> => {
  const entered = deferred<void>()
  const gate = deferred<void>()
  let abortCount = 0
  let capturedSignal: AbortSignal | undefined
  const bridge = await startSimpleBridge(label, {
    onExecute: async (_input, signal) => {
      capturedSignal = signal
      signal.addEventListener("abort", () => {
        abortCount += 1
      })
      entered.resolve()
      if (options?.waitForRelease === true) {
        await gate.promise
        return { sessionID: `ses_${label}_ok`, status: "running", output: `ok-${label}` }
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener("abort", () => resolve(), { once: true })
      })
      return { sessionID: `ses_${label}_aborted`, status: "error", output: `aborted-${label}` }
    },
  })
  cleanups.push(() => gate.resolve(), () => bridge.close())
  return {
    bridge,
    entered: entered.promise,
    release: () => gate.resolve(),
    getState: () => ({ abortCount, signal: capturedSignal }),
  }
}

export const attachConnectedClientSocket = async (
  port: number,
  cleanups: Array<() => void | Promise<void>>,
): Promise<Socket> => {
  const sock = createConnection({ host: "127.0.0.1", port })
  cleanups.push(() => {
    if (!sock.destroyed) sock.destroy()
  })
  await new Promise<void>((resolve, reject) => {
    sock.once("error", reject)
    sock.once("connect", () => {
      sock.off("error", reject)
      sock.on("error", () => {})
      resolve()
    })
  })
  await new Promise<void>((resolve, reject) => {
    sock.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n", (err) => err ? reject(err) : resolve())
  })
  return sock
}

export const setupDelayedIncompatibleDrainBag = async (
  cleanups: Array<() => void | Promise<void>>,
  delayMs = 25,
): Promise<{ readonly events: string[]; readonly server: Server; readonly port: number }> => {
  const events: string[] = []
  const v2 = await bindTestLoopbackServer()
  cleanups.push(() => {
    if (v2.server.listening) {
      v2.server.close()
      v2.server.closeAllConnections()
    }
  })
  const accepted = new Promise<Socket>((resolve) => {
    v2.server.once("connection", resolve)
  })
  await attachConnectedClientSocket(v2.port, cleanups)
  const trackedSock = await withTimeout(accepted, 2_000, "loopback drain server connection")
  const origDestroy = trackedSock.destroy.bind(trackedSock)
  const sockSpy = spyOn(trackedSock, "destroy").mockImplementation((...args) => {
    events.push("socket:destroy")
    return origDestroy(...args)
  })
  cleanups.push(() => sockSpy.mockRestore())
  const closeAllSpy = spyOn(v2.server, "closeAllConnections").mockImplementation(() => {
    events.push("closeAllConnections")
  })
  const origClose = v2.server.close.bind(v2.server)
  const closeSpy = spyOn(v2.server, "close").mockImplementation((cb?: (err?: Error) => void) => {
    events.push("server:close:start")
    return origClose((err?: Error) => {
      setTimeout(() => {
        events.push("server:close:cb")
        cb?.(err)
      }, delayMs)
    })
  })
  cleanups.push(() => {
    closeAllSpy.mockRestore()
    closeSpy.mockRestore()
  })
  setPoolBag({
    version: 2,
    server: v2.server,
    port: v2.port,
    routes: new Map(),
    sockets: v2.sockets,
    closing: undefined,
    impl: { handleRequest: async () => {} },
  })
  return { events, server: v2.server, port: v2.port }
}

export const runInvalidAddressBindProbe = async (
  cleanups: Array<() => void | Promise<void>>,
): Promise<{ readonly error: Error | undefined; readonly server: HttpServer | undefined }> => {
  let capturedServer: HttpServer | undefined
  const addrSpy = spyOn(HttpServer.prototype, "address").mockImplementation(function (this: HttpServer) {
    capturedServer = this
    return null
  })
  cleanups.push(() => addrSpy.mockRestore())
  try {
    await startSimpleBridge("invalidAddr")
    return { error: undefined, server: capturedServer }
  } catch (err) {
    return { error: err instanceof Error ? err : new Error(String(err)), server: capturedServer }
  } finally {
    addrSpy.mockRestore()
  }
}

export const installTrampolineCounter = (bag: Record<string, unknown>): { readonly getHits: () => number } => {
  const impl = bag["impl"]
  if (!isRecord(impl) || !isFunction(impl["handleRequest"])) {
    throw new Error("pool bag missing impl.handleRequest")
  }
  const origHandle = impl["handleRequest"]
  let hits = 0
  bag["impl"] = {
    handleRequest: async (req: unknown, res: unknown) => {
      hits += 1
      await origHandle(req, res)
    },
  }
  return { getHits: () => hits }
}

export const probeBagExitOrder = async (
  port: number,
  cleanups: Array<() => void | Promise<void>>,
): Promise<{ readonly events: readonly string[]; readonly listening: boolean }> => {
  const events: string[] = []
  const bag = getPoolBag()
  if (!isRecord(bag) || !(bag["server"] instanceof HttpServer) || !isFunction(bag["exitListener"])) {
    throw new Error("expected active pool bag before exit check")
  }
  const bagServer = bag["server"]
  const exitListener = bag["exitListener"]
  const accepted = new Promise<Socket>((resolve) => {
    bagServer.once("connection", resolve)
  })
  await attachConnectedClientSocket(port, cleanups)
  await withTimeout(accepted, 2_000, "pool exit probe server connection")
  const srvCloseOrig = bagServer.close.bind(bagServer)
  const exitCloseSpy = spyOn(bagServer, "close").mockImplementation((cb?: (err?: Error) => void) => {
    events.push("exit:close")
    return srvCloseOrig(cb)
  })
  const exitCloseAllSpy = spyOn(bagServer, "closeAllConnections").mockImplementation(() => {
    events.push("exit:closeAll")
  })
  cleanups.push(() => {
    exitCloseSpy.mockRestore()
    exitCloseAllSpy.mockRestore()
  })
  Reflect.apply(process.off, process, ["exit", exitListener])
  exitListener(0)
  return { events, listening: bagServer.listening }
}

export const runPooledBatchCalls = (bridges: readonly SessionMcpBridge[]) =>
  Promise.all(
    bridges.map(async (bridge, i) => {
      const label = `r${i}`
      const listRes = await postMcp(bridge.url, bridge.token, { jsonrpc: "2.0", id: `list-${i}`, method: "tools/list", params: {} })
      const useSse = i % 2 === 1
      const accept = useSse ? "text/event-stream" : i % 4 === 0 ? "application/json, text/event-stream" : "application/json"
      const callRes = await postMcp(
        bridge.url,
        bridge.token,
        {
          jsonrpc: "2.0",
          id: `call-${i}`,
          method: "tools/call",
          params: { name: "opencode_subagent", arguments: { agent: `helper-${label}`, prompt: `task-${label}`, background: false } },
        },
        { accept },
      )
      return { i, label, useSse, listRes, callRes }
    }),
  )

export const cleanupLeftoverPoolBag = async (): Promise<void> => {
  setPoolGate(undefined)
  const leftover = getPoolBag()
  if (!isRecord(leftover)) return
  const exitListener = leftover["exitListener"]
  if (isFunction(exitListener)) {
    Reflect.apply(process.off, process, ["exit", exitListener])
  }
  const server = leftover["server"]
  const closeFn = isRecord(server) ? server["close"] : undefined
  let closeWait: Promise<void> | undefined
  if (isRecord(server) && isFunction(closeFn) && server["listening"] === true) {
    closeWait = new Promise<void>((resolve) => {
      Reflect.apply(closeFn, server, [() => resolve()])
    })
  }
  const sockets = leftover["sockets"]
  if (sockets instanceof Set) {
    for (const sock of [...sockets]) {
      if (isRecord(sock) && isFunction(sock["destroy"])) {
        Reflect.apply(sock["destroy"], sock, [])
      }
    }
    sockets.clear()
  }
  if (closeWait !== undefined) await closeWait
  setPoolBag(undefined)
}
