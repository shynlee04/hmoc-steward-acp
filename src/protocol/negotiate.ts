// Phase 4 fixture/conformance-only ACP v2 Preview module — excluded from npm
// payloads until REQ-HM-02 live v2 activation; active vendor runtime uses ACP v1.
import { ndJsonStream } from "@agentclientprotocol/sdk/experimental/v2"
import { CANONICAL_PROTOCOL_VERSION } from "./canonical"
import type {
  CanonicalAgentCapabilities,
  CanonicalAuthMethod,
  CanonicalCapabilityObject,
  CanonicalImplementation,
  CanonicalInitializeRequest,
  CanonicalInitializeResponse,
  CanonicalMcpCapabilities,
  CanonicalPromptCapabilities,
  CanonicalSessionCapabilities,
} from "./canonical"

export const V1_PROTOCOL_VERSION = 1

export type InitializeTransportFault = "timeout" | "eof" | "closed" | "decode" | "framing"

export type InitializeObservation =
  | { readonly kind: "frame"; readonly value: unknown }
  | { readonly kind: "transport-fault"; readonly fault: InitializeTransportFault }

export interface InitializeExchange {
  readonly request: unknown
  readonly observation: InitializeObservation
}

export type InitializeRefusalReason =
  | "request-version-mismatch"
  | "malformed-frame"
  | "schema-mismatch"
  | "unsupported-protocol-version"
  | "invalid-initialize-request"
  | "auth-required"
  | "json-rpc-error"
  | "transport-timeout"
  | "transport-eof"
  | "transport-closed"
  | "transport-decode"
  | "transport-framing"

export type V1DowngradeEvidence =
  | { readonly kind: "v1-initialize-response"; readonly response: V1InitializeResponse }
  | { readonly kind: "unsupported-protocol-version"; readonly supported: readonly number[] }
  | { readonly kind: "invalid-initialize-request"; readonly receivedProtocolVersion: 1 }

export type InitializeVerdict =
  | { readonly kind: "v2"; readonly response: CanonicalInitializeResponse }
  | { readonly kind: "v1-downgrade"; readonly evidence: V1DowngradeEvidence }
  | { readonly kind: "refused"; readonly reason: InitializeRefusalReason }

export interface V1ClientCapabilities {
  readonly fs?: { readonly readTextFile?: boolean; readonly writeTextFile?: boolean } | null
  readonly terminal?: boolean | null
}

export interface V1InitializeRequest {
  readonly protocolVersion: 1
  readonly clientCapabilities: V1ClientCapabilities
  readonly clientInfo: CanonicalImplementation
}

export interface V1PromptCapabilities { readonly image: boolean | null; readonly audio: boolean | null; readonly embeddedContext: boolean | null }
export interface V1McpCapabilities { readonly http: boolean | null; readonly sse: boolean | null }
export interface V1AgentCapabilities { readonly loadSession: boolean; readonly prompt: V1PromptCapabilities | null; readonly mcp: V1McpCapabilities | null }

export interface V1InitializeResponse {
  readonly protocolVersion: 1
  readonly agentCapabilities: V1AgentCapabilities | null
  readonly agentInfo: CanonicalImplementation | null
  readonly authMethods: readonly CanonicalAuthMethod[]
}

export type ConnectionSelection =
  | {
      readonly kind: "use-connection"
      readonly protocolVersion: typeof CANONICAL_PROTOCOL_VERSION
      readonly response: CanonicalInitializeResponse
    }
  | {
      readonly kind: "open-fresh-connection"
      readonly protocolVersion: 1
      readonly evidence: V1DowngradeEvidence
      readonly request: V1InitializeRequest
    }
  | { readonly kind: "refuse"; readonly reason: InitializeRefusalReason }

export interface ConnectionSelectionInput {
  readonly client: CanonicalImplementation
  readonly v1Capabilities?: V1ClientCapabilities
}

type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false }

const FAILED: Parsed<never> = { ok: false }

const parsed = <T>(value: T): Parsed<T> => ({ ok: true, value })

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type RefusedVerdict = { readonly kind: "refused"; readonly reason: InitializeRefusalReason }
const refusal = (reason: InitializeRefusalReason): RefusedVerdict => ({ kind: "refused", reason })

const TRANSPORT_REFUSALS: Readonly<Record<InitializeTransportFault, InitializeRefusalReason>> = {
  timeout: "transport-timeout",
  eof: "transport-eof",
  closed: "transport-closed",
  decode: "transport-decode",
  framing: "transport-framing",
}

const parseImplementation = (value: unknown): Parsed<CanonicalImplementation> => {
  if (!isRecord(value)) return FAILED
  const name = value["name"]
  const version = value["version"]
  if (typeof name !== "string" || typeof version !== "string") return FAILED
  const title = value["title"]
  if (title !== undefined && title !== null && typeof title !== "string") return FAILED
  return parsed(typeof title === "string" ? { name, version, title } : { name, version })
}

const parseAuthMethod = (value: unknown, idKey: "id" | "methodId"): Parsed<CanonicalAuthMethod> => {
  if (!isRecord(value)) return FAILED
  const methodId = value[idKey]
  const name = value["name"]
  if (typeof methodId !== "string" || typeof name !== "string") return FAILED
  const description = value["description"]
  if (description !== undefined && description !== null && typeof description !== "string") return FAILED
  const type = value["type"]
  if (type !== undefined && type !== null && typeof type !== "string") return FAILED
  return parsed({
    methodId,
    name,
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof type === "string" ? { type } : {}),
  })
}

const parseOptionalAuthMethods = (
  value: unknown,
  idKey: "id" | "methodId",
): Parsed<readonly CanonicalAuthMethod[]> => {
  if (value === undefined) return parsed([])
  if (!Array.isArray(value)) return FAILED
  const items: readonly unknown[] = value
  const methods: CanonicalAuthMethod[] = []
  for (const item of items) {
    const method = parseAuthMethod(item, idKey)
    if (!method.ok) return FAILED
    methods.push(method.value)
  }
  return parsed(methods)
}

const parseOptionalBoolean = (value: unknown): Parsed<boolean | null> =>
  value === undefined || value === null ? parsed(null) : typeof value === "boolean" ? parsed(value) : FAILED

const parseOptionalMeta = (value: unknown): Parsed<Readonly<Record<string, unknown>> | null | undefined> =>
  value === undefined ? parsed(undefined) : value === null ? parsed(null) : isRecord(value) ? parsed(value) : FAILED

const parseCapabilityObject = (value: unknown): Parsed<CanonicalCapabilityObject | null> => {
  if (value === undefined || value === null) return parsed(null)
  if (!isRecord(value)) return FAILED
  const meta = parseOptionalMeta(value["_meta"])
  return meta.ok ? parsed({ supported: true, ...(meta.value === undefined ? {} : { _meta: meta.value }) }) : FAILED
}

const parsePromptCapabilities = (value: unknown): Parsed<CanonicalPromptCapabilities> => {
  if (!isRecord(value)) return FAILED
  const image = parseCapabilityObject(value["image"]), audio = parseCapabilityObject(value["audio"])
  const embeddedContext = parseCapabilityObject(value["embeddedContext"]), meta = parseOptionalMeta(value["_meta"])
  return image.ok && audio.ok && embeddedContext.ok && meta.ok
    ? parsed({ image: image.value, audio: audio.value, embeddedContext: embeddedContext.value, ...(meta.value === undefined ? {} : { _meta: meta.value }) })
    : FAILED
}

const parseMcpCapabilities = (value: unknown): Parsed<CanonicalMcpCapabilities> => {
  if (!isRecord(value)) return FAILED
  const stdio = parseCapabilityObject(value["stdio"]), http = parseCapabilityObject(value["http"]), meta = parseOptionalMeta(value["_meta"])
  return stdio.ok && http.ok && meta.ok
    ? parsed({ stdio: stdio.value, http: http.value, ...(meta.value === undefined ? {} : { _meta: meta.value }) })
    : FAILED
}

const parseV1PromptCapabilities = (value: unknown): Parsed<V1PromptCapabilities> => {
  if (!isRecord(value)) return FAILED
  const image = parseOptionalBoolean(value["image"]), audio = parseOptionalBoolean(value["audio"]), embeddedContext = parseOptionalBoolean(value["embeddedContext"])
  return image.ok && audio.ok && embeddedContext.ok ? parsed({ image: image.value, audio: audio.value, embeddedContext: embeddedContext.value }) : FAILED
}

const parseV1McpCapabilities = (value: unknown): Parsed<V1McpCapabilities> => {
  if (!isRecord(value)) return FAILED
  const http = parseOptionalBoolean(value["http"]), sse = parseOptionalBoolean(value["sse"])
  return http.ok && sse.ok ? parsed({ http: http.value, sse: sse.value }) : FAILED
}

const parseNullable = <T>(value: unknown, parse: (input: unknown) => Parsed<T>): Parsed<T | null> => {
  if (value === undefined || value === null) return parsed(null)
  return parse(value)
}

const parseObjectCapability = (value: unknown): Parsed<boolean> => {
  if (value === undefined || value === null) return parsed(false)
  return isRecord(value) ? parsed(true) : FAILED
}

const parseSessionCapabilities = (value: unknown): Parsed<CanonicalSessionCapabilities> => {
  if (!isRecord(value)) return FAILED
  const prompt = parseNullable(value["prompt"], parsePromptCapabilities)
  if (!prompt.ok) return FAILED
  const mcp = parseNullable(value["mcp"], parseMcpCapabilities)
  if (!mcp.ok) return FAILED
  const deleteCapability = parseObjectCapability(value["delete"])
  if (!deleteCapability.ok) return FAILED
  const additionalDirectories = parseObjectCapability(value["additionalDirectories"])
  if (!additionalDirectories.ok) return FAILED
  const systemPrompt = parseObjectCapability(value["systemPrompt"])
  if (!systemPrompt.ok) return FAILED
  return parsed({
    prompt: prompt.value,
    mcp: mcp.value,
    delete: deleteCapability.value,
    additionalDirectories: additionalDirectories.value,
    systemPrompt: systemPrompt.value,
  })
}

const parseV2AgentCapabilities = (value: unknown): Parsed<CanonicalAgentCapabilities | null> => {
  if (value === undefined) return parsed(null)
  if (!isRecord(value)) return FAILED
  const session = parseNullable(value["session"], parseSessionCapabilities)
  if (!session.ok) return FAILED
  const auth = value["auth"]
  if (auth !== undefined && auth !== null && !isRecord(auth)) return FAILED
  return parsed({ session: session.value, auth: isRecord(auth) })
}

const parseV1AgentCapabilities = (value: unknown): Parsed<V1AgentCapabilities> => {
  if (!isRecord(value)) return FAILED
  const loadSession = value["loadSession"]
  if (loadSession !== undefined && typeof loadSession !== "boolean") return FAILED
  const prompt = parseNullable(value["promptCapabilities"], parseV1PromptCapabilities)
  if (!prompt.ok) return FAILED
  const mcp = parseNullable(value["mcpCapabilities"], parseV1McpCapabilities)
  if (!mcp.ok) return FAILED
  return parsed({ loadSession: loadSession === true, prompt: prompt.value, mcp: mcp.value })
}

const parseV2InitializeResponse = (
  result: Readonly<Record<string, unknown>>,
): Parsed<CanonicalInitializeResponse> => {
  const info = parseImplementation(result["info"])
  if (!info.ok) return FAILED
  const capabilities = parseV2AgentCapabilities(result["capabilities"])
  if (!capabilities.ok) return FAILED
  const authMethods = parseOptionalAuthMethods(result["authMethods"], "methodId")
  if (!authMethods.ok) return FAILED
  return parsed({
    protocolVersion: CANONICAL_PROTOCOL_VERSION,
    info: info.value,
    capabilities: capabilities.value,
    authMethods: authMethods.value,
  })
}

const parseV1InitializeResponse = (
  result: Readonly<Record<string, unknown>>,
): Parsed<V1InitializeResponse> => {
  const capabilitiesValue = result["agentCapabilities"]
  const capabilities =
    capabilitiesValue === undefined
      ? parsed<V1AgentCapabilities | null>(null)
      : parseV1AgentCapabilities(capabilitiesValue)
  if (!capabilities.ok) return FAILED
  const infoValue = result["agentInfo"]
  const info =
    infoValue === undefined || infoValue === null
      ? parsed<CanonicalImplementation | null>(null)
      : parseImplementation(infoValue)
  if (!info.ok) return FAILED
  const authMethods = parseOptionalAuthMethods(result["authMethods"], "id")
  if (!authMethods.ok) return FAILED
  return parsed({
    protocolVersion: V1_PROTOCOL_VERSION,
    agentCapabilities: capabilities.value,
    agentInfo: info.value,
    authMethods: authMethods.value,
  })
}

const classifyUnsupportedVersion = (data: unknown): InitializeVerdict => {
  const raw = isRecord(data) ? data["supported"] : undefined
  if (!Array.isArray(raw)) return refusal("unsupported-protocol-version")
  const versions: readonly unknown[] = raw
  const supported: number[] = []
  for (const version of versions) {
    if (typeof version !== "number" || !Number.isFinite(version)) {
      return refusal("unsupported-protocol-version")
    }
    supported.push(version)
  }
  if (!supported.includes(V1_PROTOCOL_VERSION) || supported.includes(CANONICAL_PROTOCOL_VERSION)) {
    return refusal("unsupported-protocol-version")
  }
  return { kind: "v1-downgrade", evidence: { kind: "unsupported-protocol-version", supported } }
}

const classifyInvalidRequest = (data: unknown): InitializeVerdict => {
  const received = isRecord(data) ? data["receivedProtocolVersion"] : undefined
  if (received !== V1_PROTOCOL_VERSION) return refusal("invalid-initialize-request")
  return {
    kind: "v1-downgrade",
    evidence: { kind: "invalid-initialize-request", receivedProtocolVersion: V1_PROTOCOL_VERSION },
  }
}

const classifyError = (error: unknown): InitializeVerdict => {
  if (!isRecord(error)) return refusal("malformed-frame")
  const code = error["code"]
  if (typeof code !== "number" || !Number.isInteger(code)) return refusal("malformed-frame")
  if (typeof error["message"] !== "string") return refusal("malformed-frame")
  const data = error["data"]
  if (code === -32022) return classifyUnsupportedVersion(data)
  if (code === -32600) return classifyInvalidRequest(data)
  if (code === -32000) return refusal("auth-required")
  return refusal("json-rpc-error")
}

const classifyResult = (result: unknown): InitializeVerdict => {
  if (!isRecord(result)) return refusal("schema-mismatch")
  const version = result["protocolVersion"]
  if (version === CANONICAL_PROTOCOL_VERSION) {
    const response = parseV2InitializeResponse(result)
    return response.ok ? { kind: "v2", response: response.value } : refusal("schema-mismatch")
  }
  if (version === V1_PROTOCOL_VERSION) {
    const response = parseV1InitializeResponse(result)
    return response.ok
      ? {
          kind: "v1-downgrade",
          evidence: { kind: "v1-initialize-response", response: response.value },
        }
      : refusal("schema-mismatch")
  }
  return typeof version === "number" ? refusal("unsupported-protocol-version") : refusal("schema-mismatch")
}

const classifyFrame = (frame: unknown): InitializeVerdict => {
  if (!isRecord(frame)) return refusal("malformed-frame")
  if (frame["jsonrpc"] !== "2.0") return refusal("malformed-frame")
  const id = frame["id"]
  if (typeof id !== "number" && typeof id !== "string" && id !== null) return refusal("malformed-frame")
  const hasResult = Object.hasOwn(frame, "result")
  const hasError = Object.hasOwn(frame, "error")
  if (hasResult === hasError) return refusal("malformed-frame")
  return hasError ? classifyError(frame["error"]) : classifyResult(frame["result"])
}

export const classifyInitializeExchange = (exchange: InitializeExchange): InitializeVerdict => {
  const requestVersion = isRecord(exchange.request) ? exchange.request["protocolVersion"] : undefined
  if (requestVersion !== CANONICAL_PROTOCOL_VERSION) return refusal("request-version-mismatch")
  const observation = exchange.observation
  if (observation.kind === "transport-fault") return refusal(TRANSPORT_REFUSALS[observation.fault])
  return classifyFrame(observation.value)
}

export type V1InitializeVerdict =
  | { readonly kind: "accepted"; readonly response: V1InitializeResponse }
  | { readonly kind: "refused"; readonly reason: InitializeRefusalReason }

export interface V1InitializeExchange {
  readonly request: { readonly protocolVersion: number }
  readonly observation: InitializeObservation
}

export const classifyV1InitializeExchange = (exchange: V1InitializeExchange): V1InitializeVerdict => {
  if (exchange.request.protocolVersion !== V1_PROTOCOL_VERSION) return refusal("request-version-mismatch")
  const observation = exchange.observation
  if (observation.kind === "transport-fault") return refusal(TRANSPORT_REFUSALS[observation.fault])
  const verdict = classifyFrame(observation.value)
  if (verdict.kind === "refused") return verdict
  if (verdict.kind === "v2") return refusal("schema-mismatch")
  if (verdict.evidence.kind === "unsupported-protocol-version") return refusal("unsupported-protocol-version")
  if (verdict.evidence.kind === "invalid-initialize-request") return refusal("invalid-initialize-request")
  return { kind: "accepted", response: verdict.evidence.response }
}

export const v2InitializeRequest = (client: CanonicalImplementation): CanonicalInitializeRequest => ({
  protocolVersion: CANONICAL_PROTOCOL_VERSION,
  info: client,
})

export const v1InitializeRequest = (
  client: CanonicalImplementation,
  capabilities: V1ClientCapabilities = {},
): V1InitializeRequest => ({
  protocolVersion: V1_PROTOCOL_VERSION,
  clientCapabilities: capabilities,
  clientInfo: client,
})

export const selectConnection = (
  verdict: InitializeVerdict,
  input: ConnectionSelectionInput,
): ConnectionSelection => {
  if (verdict.kind === "v2") {
    return {
      kind: "use-connection",
      protocolVersion: CANONICAL_PROTOCOL_VERSION,
      response: verdict.response,
    }
  }
  if (verdict.kind === "refused") return { kind: "refuse", reason: verdict.reason }
  return {
    kind: "open-fresh-connection",
    protocolVersion: V1_PROTOCOL_VERSION,
    evidence: verdict.evidence,
    request: v1InitializeRequest(input.client, input.v1Capabilities),
  }
}

const V1_HANDSHAKE_TIMEOUT_MS = 8_000
const V1_INITIALIZE_FRAME_ID = 1

export interface V1HandshakeStreams {
  readonly input: ReadableStream<Uint8Array>
  readonly output: WritableStream<Uint8Array>
}

type HandshakeRead<Value> =
  | { readonly done: true; readonly value?: undefined }
  | { readonly done: false; readonly value: Value }

const readHandshakeFrame = async (
  reader: ReadableStreamDefaultReader<unknown>,
  deadline: number,
): Promise<HandshakeRead<unknown> | "timeout"> => {
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    await reader.cancel("timeout").catch(() => {})
    return "timeout"
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), remaining) })
  try {
    const result = await Promise.race([reader.read(), timeout])
    if (result === "timeout") await reader.cancel("timeout").catch(() => {})
    return result
  } finally {
    clearTimeout(timer)
  }
}

export const exchangeV1Initialize = async (
  connection: V1HandshakeStreams,
  request: V1InitializeRequest,
): Promise<V1InitializeVerdict> => {
  const stream = ndJsonStream(connection.output, connection.input)
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const deadline = Date.now() + V1_HANDSHAKE_TIMEOUT_MS
  try {
    await writer.write({ jsonrpc: "2.0", id: V1_INITIALIZE_FRAME_ID, method: "initialize", params: request })
    while (true) {
      const next = await readHandshakeFrame(reader, deadline)
      if (next === "timeout") return { kind: "refused", reason: "transport-timeout" }
      if (next.done) return { kind: "refused", reason: "transport-eof" }
      if (!isRecord(next.value) || next.value["id"] !== V1_INITIALIZE_FRAME_ID) continue
      return classifyV1InitializeExchange({ request, observation: { kind: "frame", value: next.value } })
    }
  } catch {
    return { kind: "refused", reason: "transport-framing" }
  } finally {
    await writer.close().catch(() => {})
    reader.releaseLock()
  }
}
