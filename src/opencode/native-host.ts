import { Service } from "@opencode/client/service"

export interface SessionRow {
  readonly id: string
  readonly parentID?: string
  readonly fork?: { readonly sessionID: string; readonly boundary?: unknown }
  readonly agent?: string
  readonly title?: string
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly time: { readonly created: number; readonly updated: number; readonly idle?: number }
  readonly location?: { readonly directory?: string }
  readonly model?: { readonly providerID?: string }
}

export interface SameServiceClient {
  sessionList(
    input: { readonly parentID: string; readonly order: "desc"; readonly limit: number },
    signal?: AbortSignal,
  ): Promise<{ readonly data: readonly SessionRow[] }>
  sessionGet(sessionID: string, signal?: AbortSignal): Promise<SessionRow | undefined>
}

export const MALFORMED_RESPONSE = "SameServiceResponseError"
export const malformedResponse = (detail: string): Error =>
  Object.assign(new Error(`same-service malformed response: ${detail}`), { name: MALFORMED_RESPONSE })

// ND-27 same-service adapter (REQ-NDEL-17). Two supported resolutions:
//  1. explicit ND_HOST_API env pin + Basic `opencode:<password>` bridge — the
//     same pattern index.ts already uses for the permission bridge;
//  2. `Service.discover()` — reads the elected service registration file.
// Never `ensure`/`start`/`stop` a service. Transport is a plain safe fetch:
// `redirect:"manual"` so credentials are never forwarded to a followed
// redirect, and error text never carries the endpoint URL or secrets.

export interface DiscoveredEndpoint {
  readonly url: string
  readonly auth?: { readonly type: "basic"; readonly username: string; readonly password: string }
}

export interface NativeHostEnv {
  readonly ND_HOST_API?: string
  readonly OPENCODE_PASSWORD?: string
  readonly OPENCODE_SERVER_PASSWORD?: string
}

export interface NativeHostDeps {
  readonly env?: NativeHostEnv
  readonly discover?: () => Promise<DiscoveredEndpoint | undefined>
  readonly fetch?: typeof fetch
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const optionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string"

const parseSessionRow = (value: unknown): SessionRow | undefined => {
  if (!isRecord(value) || typeof value.id !== "string" || value.id === "") return undefined
  if (!optionalString(value.parentID) || !optionalString(value.agent) || !optionalString(value.title)) return undefined
  if (
    value.outcome !== undefined &&
    value.outcome !== "succeeded" &&
    value.outcome !== "failed" &&
    value.outcome !== "interrupted"
  ) {
    return undefined
  }
  if (!isRecord(value.time)) return undefined
  if (typeof value.time.created !== "number" || typeof value.time.updated !== "number") return undefined
  if (value.time.idle !== undefined && typeof value.time.idle !== "number") return undefined
  let fork: SessionRow["fork"]
  if (value.fork !== undefined) {
    if (!isRecord(value.fork) || typeof value.fork.sessionID !== "string") return undefined
    fork = {
      sessionID: value.fork.sessionID,
      ...("boundary" in value.fork ? { boundary: value.fork.boundary } : {}),
    }
  }
  let location: SessionRow["location"]
  if (value.location !== undefined) {
    if (!isRecord(value.location) || !optionalString(value.location.directory)) return undefined
    location = value.location.directory === undefined ? {} : { directory: value.location.directory }
  }
  let model: SessionRow["model"]
  if (value.model !== undefined) {
    if (!isRecord(value.model) || !optionalString(value.model.providerID)) return undefined
    model = value.model.providerID === undefined ? {} : { providerID: value.model.providerID }
  }
  return {
    id: value.id,
    ...(value.parentID === undefined ? {} : { parentID: value.parentID }),
    ...(fork === undefined ? {} : { fork }),
    ...(value.agent === undefined ? {} : { agent: value.agent }),
    ...(value.title === undefined ? {} : { title: value.title }),
    ...(value.outcome === undefined ? {} : { outcome: value.outcome }),
    time: {
      created: value.time.created,
      updated: value.time.updated,
      ...(value.time.idle === undefined ? {} : { idle: value.time.idle }),
    },
    ...(location === undefined ? {} : { location }),
    ...(model === undefined ? {} : { model }),
  }
}

const transport = (endpoint: DiscoveredEndpoint, fetchFn: typeof fetch): SameServiceClient => {
  const base = endpoint.url.replace(/\/+$/, "")
  const headers: Record<string, string> =
    endpoint.auth === undefined
      ? {}
      : { authorization: `Basic ${btoa(`${endpoint.auth.username}:${endpoint.auth.password}`)}` }

  const get = async (path: string, signal?: AbortSignal): Promise<{ status: number; body: unknown }> => {
    const response = await fetchFn(`${base}${path}`, { headers, signal, redirect: "manual" })
    let body: unknown
    try {
      body = await response.json()
    } catch {
      body = undefined
    }
    return { status: response.status, body }
  }

  const envelope = (body: unknown): unknown => {
    if (!isRecord(body) || !("data" in body)) {
      throw malformedResponse("response is not a {data} envelope")
    }
    return body.data
  }

  return {
    sessionList: async (input, signal) => {
      const { status, body } = await get(
        `/api/session?parentID=${encodeURIComponent(input.parentID)}&order=desc&limit=${input.limit}`,
        signal,
      )
      if (status < 200 || status >= 300) throw new Error(`same-service session list failed: HTTP ${status}`)
      const data = envelope(body)
      if (!Array.isArray(data)) throw malformedResponse("session list data is not an array")
      const rows: SessionRow[] = []
      for (const entry of data) {
        const parsed = parseSessionRow(entry)
        if (parsed === undefined) throw malformedResponse("session list row has invalid shape")
        rows.push(parsed)
      }
      return { data: rows }
    },
    sessionGet: async (sessionID, signal) => {
      const { status, body } = await get(`/api/session/${encodeURIComponent(sessionID)}`, signal)
      if (status === 404) return undefined
      if (status < 200 || status >= 300) throw new Error(`same-service session get failed: HTTP ${status}`)
      const parsed = parseSessionRow(envelope(body))
      if (parsed === undefined) throw malformedResponse("session get row has invalid shape")
      return parsed
    },
  }
}

export const resolveHostApiEndpoint = async (
  deps: {
    readonly env?: NativeHostEnv
    readonly discover?: () => Promise<DiscoveredEndpoint | undefined>
  } = {},
): Promise<DiscoveredEndpoint | undefined> => {
  const env = deps.env ?? process.env
  const hostApi = env.ND_HOST_API
  if (hostApi !== undefined) {
    if (hostApi === "") return undefined
    const password = env.OPENCODE_PASSWORD ?? env.OPENCODE_SERVER_PASSWORD
    return {
      url: hostApi,
      ...(password === undefined ? {} : { auth: { type: "basic" as const, username: "opencode", password } }),
    }
  }
  const discover = deps.discover ?? (() => Service.discover())
  const endpoint = await discover().catch(() => undefined)
  if (endpoint === undefined || typeof endpoint.url !== "string" || endpoint.url === "") return undefined
  if (endpoint.auth !== undefined && endpoint.auth.type !== "basic") return undefined
  return endpoint
}

export const createNativeHostResolver = (deps: NativeHostDeps = {}): (() => Promise<SameServiceClient | undefined>) => {
  const fetchFn = deps.fetch ?? fetch
  return async () => {
    const endpoint = await resolveHostApiEndpoint({
      ...(deps.env === undefined ? {} : { env: deps.env }),
      ...(deps.discover === undefined ? {} : { discover: deps.discover }),
    })
    if (endpoint === undefined) return undefined
    return transport(endpoint, fetchFn)
  }
}
