// Phase 4 fixture/conformance-only ACP v2 Preview module — excluded from npm
// payloads until REQ-HM-02 live v2 activation; active vendor runtime uses ACP v1.
import { RequestError, client, ndJsonStream } from "@agentclientprotocol/sdk/experimental/v2"
import type {
  AvailableCommand,
  BackgroundWork as SdkBackgroundWork,
  ClientConnection,
  ContentBlock,
  PlanUpdateContent,
  SessionConfigOption,
  SessionUpdate,
  SetSessionConfigOptionRequest,
  StateUpdate,
  Stream,
  ToolCallContent as SdkToolCallContent,
} from "@agentclientprotocol/sdk/experimental/v2"
import { classifySessionUpdateTag, preserveCustomSessionUpdate, preserveOpenStateUpdate, preserveOpenTypeVariant, preserveUnknownSessionUpdate } from "./canonical"
import type {
  CanonicalAvailableCommand, CanonicalBackgroundWork, CanonicalConfigOption,
  CanonicalContentBlock, CanonicalImplementation, CanonicalInitializeRequest, CanonicalInitializeResponse,
  CanonicalNamedSessionUpdate, CanonicalNamedSessionUpdateTag, CanonicalNewSessionRequest, CanonicalNewSessionResponse,
  CanonicalPlanUpdateContent, CanonicalPromptRequest, CanonicalPromptResponse, CanonicalResumeSessionRequest,
  CanonicalResumeSessionResponse, CanonicalSessionId, CanonicalSessionSnapshot, CanonicalSessionUpdate,
  CanonicalSetConfigOptionRequest, CanonicalStateUpdate, CanonicalToolCallContent, CanonicalTurnSettlement,
} from "./canonical"
import { classifyInitializeExchange, exchangeV1Initialize, selectConnection, v2InitializeRequest } from "./negotiate"
import { bindV2PermissionHandler } from "./v2-permission"
import { toCanonicalConfigOption, toCanonicalDiffChange, toCanonicalError, toSdkNewSessionRequest, toSdkResumeSessionRequest } from "./v2-request-bridge"
import { isPlainRecord } from "./plain-record"
import type { CanonicalPermissionHandler } from "./permission"
import type {
  InitializeObservation, InitializeRefusalReason, InitializeTransportFault, V1ClientCapabilities,
  V1DowngradeEvidence, V1HandshakeStreams, V1InitializeResponse,
} from "./negotiate"

import { V2TransportError, type V2RequestFailure } from "./transport-error"
export { V2TransportError, type V2RequestFailure } from "./transport-error"

const CLIENT_NAME = "hivemind-steward-oc-devin"
const INITIALIZE_TIMEOUT_MS = 8_000

type StreamFrame = Stream extends { readonly readable: ReadableStream<infer Frame> } ? Frame : never
type NamedSdkUpdate = Extract<SessionUpdate, { readonly sessionUpdate: CanonicalNamedSessionUpdateTag }>
type Waiter<T> = { readonly resolve: (value: T) => void; readonly reject: (error: unknown) => void }

const frameId = (frame: unknown): string | number | null | undefined => {
  const id = isPlainRecord(frame) ? frame["id"] : undefined
  return typeof id === "string" || typeof id === "number" || id === null ? id : undefined
}

const frameMethod = (frame: unknown): string | undefined => {
  const method = isPlainRecord(frame) ? frame["method"] : undefined
  return typeof method === "string" ? method : undefined
}

const isZodError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "name" in error && error.name === "ZodError" && "issues" in error
  && Array.isArray(error.issues) && "format" in error && typeof error.format === "function"

export const v2RequestFailureOf = (error: unknown, closed: boolean): V2RequestFailure => {
  if (error instanceof RequestError) {
    if (error.code === -32002) return { kind: "session-not-found" }
    if (error.code === -32000) return { kind: "auth-required" }
    if (error.code === -32800) return { kind: "request-cancelled" }
    if (error.code === -32602) return { kind: "invalid-params" }
    if (error.code === -32601) return { kind: "unsupported-method" }
    return { kind: "json-rpc", code: error.code }
  }
  if (closed) return { kind: "connection-closed" }
  return isZodError(error) ? { kind: "schema-mismatch" } : { kind: "protocol-error" }
}

const faultOf = (error: unknown, timedOut: boolean, closed: boolean): InitializeTransportFault => {
  if (timedOut) return "timeout"
  if (closed) return "closed"
  if (error instanceof SyntaxError) return "decode"
  return error === undefined ? "eof" : "framing"
}

export interface V2TransportOptions {
  readonly input: ReadableStream<Uint8Array>
  readonly output: WritableStream<Uint8Array>
  readonly client: CanonicalImplementation
  readonly onPermission?: CanonicalPermissionHandler
}

export type V2TransportResult =
  | { readonly kind: "ready"; readonly transport: V2Transport }
  | { readonly kind: "v1-downgrade"; readonly evidence: V1DowngradeEvidence }
  | { readonly kind: "refused"; readonly reason: InitializeRefusalReason }

export interface V2Transport {
  readonly initialize: CanonicalInitializeResponse
  newSession(request: CanonicalNewSessionRequest): Promise<CanonicalNewSessionResponse>
  resumeSession(request: CanonicalResumeSessionRequest): Promise<CanonicalResumeSessionResponse>
  prompt(request: CanonicalPromptRequest): Promise<CanonicalPromptResponse>
  cancelSession(sessionId: CanonicalSessionId): Promise<void>
  setConfigOption(request: CanonicalSetConfigOptionRequest): Promise<readonly CanonicalConfigOption[]>
  configOptions(sessionId: CanonicalSessionId): readonly CanonicalConfigOption[] | undefined
  nextUpdate(sessionId: CanonicalSessionId): Promise<CanonicalSessionUpdate>
  settleTurn(sessionId: CanonicalSessionId): Promise<CanonicalTurnSettlement>
  close(): Promise<void>
}

const unrepresentable = (): never => { throw new V2TransportError({ kind: "invalid-params" }) }

const hasNamed = <T extends { readonly type: string }, K extends string>(
  value: T,
  names: readonly K[],
): value is Extract<T, { readonly type: K }> => names.some((name) => name === value.type)

const CONTENT_TYPES = ["text", "image", "audio", "resource_link", "resource"] as const
const TOOL_CONTENT_TYPES = ["content", "diff", "terminal", "session"] as const
const PLAN_TYPES = ["items", "markdown"] as const
const STATE_NAMES = ["running", "idle", "requires_action", "unknown"] as const
const BACKGROUND_TYPES = ["terminal", "tool_call", "subagent"] as const

const toContent = (block: ContentBlock): CanonicalContentBlock =>
  hasNamed(block, CONTENT_TYPES) ? { ...block } : preserveOpenTypeVariant({ ...block }) ?? unrepresentable()

const toToolContent = (content: SdkToolCallContent): CanonicalToolCallContent => {
  if (!hasNamed(content, TOOL_CONTENT_TYPES)) return preserveOpenTypeVariant({ ...content }) ?? unrepresentable()
  switch (content.type) {
    case "content": return { type: "content", content: toContent(content.content) }
    case "diff": return { type: "diff", changes: content.changes.map(toCanonicalDiffChange), ...(content.patch == null ? {} : { patch: { format: content.patch.format, text: content.patch.text } }) }
    case "terminal": return { type: "terminal", terminalId: content.terminalId }
    case "session": return { type: "session", sessionId: content.sessionId }
  }
}

const toCommand = (command: AvailableCommand): CanonicalAvailableCommand => {
  const input: unknown = command.input
  const hint = isPlainRecord(input) && input["type"] === "text" && typeof input["hint"] === "string" ? input["hint"] : undefined
  return { name: command.name, description: command.description, ...(hint === undefined ? {} : { input: { type: "text" as const, hint } }) }
}

const toBackground = (work: SdkBackgroundWork): CanonicalBackgroundWork => {
  if (!hasNamed(work, BACKGROUND_TYPES)) return preserveOpenTypeVariant({ ...work }) ?? unrepresentable()
  switch (work.type) {
    case "terminal": return { type: "terminal", terminalId: work.terminalId }
    case "tool_call": return { type: "tool_call", toolCallId: work.toolCallId }
    case "subagent": return { type: "subagent", sessionId: work.sessionId }
  }
}

type NamedState = Extract<StateUpdate, { readonly state: (typeof STATE_NAMES)[number] }>

const isNamedState = (state: StateUpdate): state is NamedState => STATE_NAMES.some((name) => name === state.state)

const toState = (state: StateUpdate): CanonicalStateUpdate => {
  if (!isNamedState(state)) return preserveOpenStateUpdate({ ...state }) ?? unrepresentable()
  const carried = state.background == null ? {} : { background: state.background.map(toBackground) }
  if (state.state === "running") return { state: "running", ...carried }
  if (state.state === "requires_action") return { state: "requires_action", ...carried }
  if (state.state === "unknown") return { state: "unknown", ...carried }
  const error = state.stopReason === "error" && "error" in state ? toCanonicalError(state.error) : undefined
  return { state: "idle", stopReason: typeof state.stopReason === "string" ? state.stopReason : null, ...(error === undefined ? {} : { error }), ...carried }
}

const toPlan = (plan: PlanUpdateContent): CanonicalPlanUpdateContent => {
  if (!hasNamed(plan, PLAN_TYPES)) return preserveOpenTypeVariant({ ...plan }) ?? unrepresentable()
  return plan.type === "items"
    ? { type: "items", planId: plan.planId, entries: plan.entries }
    : { type: "markdown", planId: plan.planId, content: plan.content, ...(plan.path == null ? {} : { path: plan.path }) }
}

const isNamedUpdate = (update: SessionUpdate): update is NamedSdkUpdate =>
  classifySessionUpdateTag(update.sessionUpdate) === "named"

const mapList = <T, U>(value: readonly T[] | null | undefined, map: (item: T) => U): readonly U[] | null | undefined =>
  value == null ? value : value.map(map)

const toNamedUpdate = (update: NamedSdkUpdate): CanonicalNamedSessionUpdate => {
  switch (update.sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "compaction_summary_chunk":
    case "session_message_chunk":
      return { ...update, content: toContent(update.content) }
    case "user_message":
    case "agent_message":
    case "agent_thought":
    case "session_message":
      return { ...update, content: mapList(update.content, toContent) }
    case "tool_call_update":
      return { ...update, content: mapList(update.content, toToolContent) }
    case "compaction_update":
      return { ...update, summary: mapList(update.summary, toContent) }
    case "state_update":
      return { sessionUpdate: "state_update", ...toState(update) }
    case "tool_call_content_chunk":
      return { ...update, content: toToolContent(update.content) }
    case "terminal_update":
      return { ...update, size: update.size == null ? update.size : { columns: update.size.cols, rows: update.size.rows } }
    case "plan_update":
      return { ...update, plan: toPlan(update.plan) }
    case "available_commands_update":
      return { ...update, availableCommands: update.availableCommands.map(toCommand) }
    case "config_option_update":
      return { ...update, configOptions: update.configOptions.map(toCanonicalConfigOption) }
    case "subagent_update":
      return { ...update, state: update.state == null ? update.state : toState(update.state), capabilities: update.capabilities == null ? update.capabilities : { cancel: update.capabilities.cancel != null } }
    default:
      return { ...update }
  }
}

const toUpdate = (update: SessionUpdate): CanonicalSessionUpdate => {
  if (isNamedUpdate(update)) return toNamedUpdate(update)
  const record: Readonly<Record<string, unknown>> = { ...update }
  return classifySessionUpdateTag(update.sessionUpdate) === "custom"
    ? preserveCustomSessionUpdate(record) ?? preserveUnknownSessionUpdate(record) ?? unrepresentable()
    : preserveUnknownSessionUpdate(record) ?? unrepresentable()
}

type SettlementEntry = { readonly ok: true; readonly settlement: CanonicalTurnSettlement } | { readonly ok: false; readonly error: unknown }
interface PendingPromptEntry { readonly token: number; status: "sending" | "accepted"; earlyResult?: SettlementEntry }
interface SessionRoute {
  readonly updates: CanonicalSessionUpdate[]; readonly updateWaiters: Waiter<CanonicalSessionUpdate>[]
  readonly settlements: SettlementEntry[]; readonly settlementWaiters: Waiter<CanonicalTurnSettlement>[]
  readonly pendingPrompts: PendingPromptEntry[]; resumingCount: number; configOptions: readonly CanonicalConfigOption[] | undefined
}
interface TransportState { readonly routes: Map<string, SessionRoute>; nextPromptToken: number; closed: boolean }

const routeFor = (state: TransportState, sessionId: CanonicalSessionId): SessionRoute => {
  const existing = state.routes.get(sessionId)
  if (existing !== undefined) return existing
  const created: SessionRoute = { updates: [], updateWaiters: [], settlements: [], settlementWaiters: [], pendingPrompts: [], resumingCount: 0, configOptions: undefined }
  state.routes.set(sessionId, created)
  return created
}
const takeEntry = (route: SessionRoute, entry: PendingPromptEntry): void => {
  const idx = route.pendingPrompts.indexOf(entry)
  if (idx !== -1) route.pendingPrompts.splice(idx, 1)
}
const deliverSettlement = (route: SessionRoute, entry: SettlementEntry): void => {
  const waiter = route.settlementWaiters.shift()
  if (waiter === undefined) { route.settlements.push(entry); return }
  if (entry.ok) waiter.resolve(entry.settlement); else waiter.reject(entry.error)
}
const isTerminalIdleUpdate = (update: SessionUpdate): update is Extract<NamedSdkUpdate, { readonly sessionUpdate: "state_update" }> & { readonly state: "idle"; readonly stopReason: string } =>
  isNamedUpdate(update) && update.sessionUpdate === "state_update" && update.state === "idle" && typeof update.stopReason === "string" && update.stopReason !== ""
const recordTerminalSettlement = (route: SessionRoute, entry: SettlementEntry): void => {
  const target = route.pendingPrompts.find((item) => item.earlyResult === undefined)
  if (target === undefined) return
  if (target.status === "accepted") { takeEntry(route, target); deliverSettlement(route, entry) }
  else target.earlyResult = entry
}
const routeUpdate = (state: TransportState, sessionId: CanonicalSessionId, update: SessionUpdate): void => {
  const route = routeFor(state, sessionId)
  let canonical: CanonicalSessionUpdate
  try {
    if (isNamedUpdate(update) && update.sessionUpdate === "config_option_update") route.configOptions = update.configOptions.map(toCanonicalConfigOption)
    canonical = toUpdate(update)
  } catch (error) {
    const failure = error instanceof V2TransportError ? error : new V2TransportError({ kind: "schema-mismatch" })
    route.updateWaiters.shift()?.reject(failure)
    if (route.resumingCount === 0 && isTerminalIdleUpdate(update)) recordTerminalSettlement(route, { ok: false, error: failure })
    return
  }
  const waiter = route.updateWaiters.shift()
  if (waiter === undefined) route.updates.push(canonical)
  else waiter.resolve(canonical)
  if (route.resumingCount > 0 || !isTerminalIdleUpdate(update)) return
  const err = update.stopReason === "error" && "error" in update ? toCanonicalError(update.error) : undefined
  recordTerminalSettlement(route, { ok: true, settlement: { state: "idle", stopReason: update.stopReason, ...(err === undefined ? {} : { error: err }) } })
}

const toSdkContent = (block: CanonicalContentBlock): ContentBlock => {
  if (!hasNamed(block, CONTENT_TYPES)) return unrepresentable()
  if (block.type !== "resource") return { ...block }
  const { resource } = block
  const tail = resource.mimeType == null ? {} : { mimeType: resource.mimeType }
  if (typeof resource.text === "string") return { type: "resource", resource: { uri: resource.uri, ...tail, text: resource.text } }
  if (typeof resource.blob === "string") return { type: "resource", resource: { uri: resource.uri, ...tail, blob: resource.blob } }
  return unrepresentable()
}

const snapshotOf = (response: {
  readonly configOptions?: readonly SessionConfigOption[] | null
  readonly availableCommands?: readonly AvailableCommand[] | null
  readonly _meta?: { readonly [key: string]: unknown } | null
}): CanonicalSessionSnapshot => ({
  ...(response.configOptions == null ? {} : { configOptions: response.configOptions.map(toCanonicalConfigOption) }),
  ...(response.availableCommands == null ? {} : { availableCommands: response.availableCommands.map(toCommand) }),
  ...(response._meta == null ? {} : { _meta: response._meta }),
})

const transportOf = (connection: ClientConnection, state: TransportState, initialize: CanonicalInitializeResponse): V2Transport => {
  const invoke = async <T>(operation: () => Promise<T>): Promise<T> => {
    try { return await operation() } catch (error) {
      if (error instanceof V2TransportError) throw error
      const wrapped = new V2TransportError(v2RequestFailureOf(error, state.closed || connection.signal.aborted))
      if (error instanceof RequestError) {
        if (error.message.trim() !== "") wrapped.message = `${wrapped.message}: ${error.message}`
        Object.assign(wrapped, { cause: error, ...(error.data === undefined ? {} : { data: error.data }) })
      }
      throw wrapped
    }
  }
  const holdConfig = (sessionId: CanonicalSessionId, options: readonly SessionConfigOption[] | null | undefined): void => {
    routeFor(state, sessionId).configOptions = options == null ? undefined : options.map(toCanonicalConfigOption)
  }
  const failParked = (): void => {
    const failure = new V2TransportError({ kind: "connection-closed" })
    for (const route of state.routes.values()) {
      for (const waiter of route.updateWaiters.splice(0)) waiter.reject(failure)
      for (const waiter of route.settlementWaiters.splice(0)) waiter.reject(failure)
    }
  }
  const peerGone = (): void => { state.closed = true; failParked() }
  if (connection.signal.aborted) peerGone()
  else connection.signal.addEventListener("abort", peerGone, { once: true })
  const pull = <T>(queuedItems: T[], waiters: Waiter<T>[]): Promise<T> => {
    const queued = queuedItems.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (state.closed) return Promise.reject(new V2TransportError({ kind: "connection-closed" }))
    return new Promise<T>((resolve, reject) => { waiters.push({ resolve, reject }) })
  }

  return {
    initialize,
    newSession: async (request) => {
      const params = toSdkNewSessionRequest(request)
      const response = await invoke(() => connection.agent.request("session/new", params))
      holdConfig(response.sessionId, response.configOptions)
      return { sessionId: response.sessionId, ...snapshotOf(response) }
    },
    resumeSession: async (request) => {
      const route = routeFor(state, request.sessionId)
      route.resumingCount += 1
      try {
        const response = await invoke(() => connection.agent.request("session/resume", toSdkResumeSessionRequest(request)))
        holdConfig(request.sessionId, response.configOptions)
        return snapshotOf(response)
      } finally { route.resumingCount -= 1 }
    },
    prompt: async (request) => {
      const route = routeFor(state, request.sessionId)
      const entry: PendingPromptEntry = { token: ++state.nextPromptToken, status: "sending" }
      route.pendingPrompts.push(entry)
      try {
        const response = await invoke(() => connection.agent.request("session/prompt", { sessionId: request.sessionId, prompt: request.prompt.map(toSdkContent), ...(request.idempotencyKey == null ? {} : { idempotencyKey: request.idempotencyKey }) }))
        entry.status = "accepted"
        if (entry.earlyResult !== undefined) { takeEntry(route, entry); deliverSettlement(route, entry.earlyResult) }
        return { messageId: response.messageId }
      } catch (error) {
        takeEntry(route, entry)
        if (entry.earlyResult !== undefined) {
          const next = route.pendingPrompts.find((item) => item.earlyResult === undefined)
          if (next?.status === "accepted") { takeEntry(route, next); deliverSettlement(route, entry.earlyResult) }
          else if (next !== undefined) next.earlyResult = entry.earlyResult
        }
        throw error
      }
    },
    setConfigOption: async (request) => {
      const params: SetSessionConfigOptionRequest = request.type === "id"
        ? { sessionId: request.sessionId, configId: request.configId, type: "id", value: request.value }
        : { sessionId: request.sessionId, configId: request.configId, type: "boolean", value: request.value }
      const configOptions = (await invoke(() => connection.agent.request("session/set_config_option", params))).configOptions.map(toCanonicalConfigOption)
      routeFor(state, request.sessionId).configOptions = configOptions
      return configOptions
    },
    cancelSession: (sessionId) => invoke(() => connection.agent.notify("session/cancel", { sessionId })),
    configOptions: (sessionId) => state.routes.get(sessionId)?.configOptions,
    nextUpdate: (sessionId) => pull(routeFor(state, sessionId).updates, routeFor(state, sessionId).updateWaiters),
    settleTurn: (sessionId) => {
      const route = routeFor(state, sessionId)
      const queued = route.settlements.shift()
      if (queued !== undefined) return queued.ok ? Promise.resolve(queued.settlement) : Promise.reject(queued.error)
      if (state.closed) return Promise.reject(new V2TransportError({ kind: "connection-closed" }))
      return new Promise<CanonicalTurnSettlement>((resolve, reject) => { route.settlementWaiters.push({ resolve, reject }) })
    },
    close: async () => {
      state.closed = true
      connection.signal.removeEventListener("abort", peerGone)
      connection.close()
      failParked()
    },
  }
}

export interface InitializeFrameSnapshot { readonly inbound: readonly unknown[]; readonly outbound: readonly unknown[] }

export interface InitializeFrameTap {
  readonly writable: WritableStream<StreamFrame>
  readonly readable: ReadableStream<StreamFrame>
  release(): InitializeFrameSnapshot
}

export const createInitializeFrameTap = (stream: Stream): InitializeFrameTap => {
  let inbound: unknown[] = [], outbound: unknown[] = [], active = true
  const writer = stream.writable.getWriter()
  const writable = new WritableStream<StreamFrame>({
    write: (frame) => { if (active) outbound.push(frame); return writer.write(frame) },
    close: () => writer.close(),
    abort: (reason) => writer.abort(reason),
  })
  const readable = stream.readable.pipeThrough(new TransformStream<StreamFrame, StreamFrame>({
    transform: (frame, controller) => { if (active) inbound.push(frame); controller.enqueue(frame) },
  }))
  return {
    writable,
    readable,
    release: () => {
      active = false
      const snapshot = { inbound, outbound }
      inbound = []
      outbound = []
      return snapshot
    },
  }
}

const attemptInitialize = async (connection: ClientConnection, request: CanonicalInitializeRequest): Promise<{ readonly failure: unknown; readonly timedOut: boolean }> => {
  const timeout = new AbortController()
  let timedOut = false, failure: unknown
  const timer = setTimeout(() => { timedOut = true; timeout.abort() }, INITIALIZE_TIMEOUT_MS)
  try {
    await connection.agent.request("initialize", { ...request, capabilities: {} }, { cancellationSignal: timeout.signal, stopWaitingOnCancel: true })
  } catch (error) { failure = error } finally { clearTimeout(timer) }
  return { failure, timedOut }
}

const observationOf = (
  snapshot: InitializeFrameSnapshot,
  failure: unknown,
  timedOut: boolean,
  closed: boolean,
): InitializeObservation => {
  const sentId = frameId(snapshot.outbound.findLast((frame) => frameMethod(frame) === "initialize"))
  const initializeFrame = sentId === undefined ? undefined : snapshot.inbound.find((frame) => frameId(frame) === sentId)
  return initializeFrame === undefined
    ? { kind: "transport-fault", fault: faultOf(failure, timedOut, closed) }
    : { kind: "frame", value: initializeFrame }
}

export const openV2Transport = async (options: V2TransportOptions): Promise<V2TransportResult> => {
  const state: TransportState = { routes: new Map(), nextPromptToken: 0, closed: false }
  const frames = createInitializeFrameTap(ndJsonStream(options.output, options.input))
  const app = client({ name: CLIENT_NAME }).onNotification("session/update", (context) => {
    routeUpdate(state, context.params.sessionId, context.params.update)
  })
  if (options.onPermission !== undefined) bindV2PermissionHandler(app, options.onPermission)
  const connection = app.connect(frames)
  const request = v2InitializeRequest(options.client)
  const attempt = await attemptInitialize(connection, request)
  const observation = observationOf(frames.release(), attempt.failure, attempt.timedOut, connection.signal.aborted)
  const verdict = classifyInitializeExchange({ request, observation })
  if (verdict.kind === "v2") {
    return { kind: "ready", transport: transportOf(connection, state, verdict.response) }
  }
  state.closed = true
  connection.close()
  return verdict.kind === "v1-downgrade"
    ? { kind: "v1-downgrade", evidence: verdict.evidence }
    : { kind: "refused", reason: verdict.reason }
}

export interface NegotiatedTransportOptions extends V2TransportOptions {
  readonly v1Capabilities?: V1ClientCapabilities
  readonly openV1Connection: () => V1HandshakeStreams | Promise<V1HandshakeStreams>
}

export type NegotiatedTransportResult =
  | { readonly kind: "v2"; readonly transport: V2Transport }
  | { readonly kind: "v1"; readonly initialize: V1InitializeResponse }
  | { readonly kind: "refused"; readonly reason: InitializeRefusalReason }

export const openNegotiatedTransport = async (options: NegotiatedTransportOptions): Promise<NegotiatedTransportResult> => {
  const attempt = await openV2Transport(options)
  if (attempt.kind === "ready") return { kind: "v2", transport: attempt.transport }
  if (attempt.kind === "refused") return { kind: "refused", reason: attempt.reason }
  const selection = selectConnection({ kind: "v1-downgrade", evidence: attempt.evidence }, {
    client: options.client,
    ...(options.v1Capabilities === undefined ? {} : { v1Capabilities: options.v1Capabilities }),
  })
  if (selection.kind === "refuse") return { kind: "refused", reason: selection.reason }
  if (selection.kind !== "open-fresh-connection") return { kind: "refused", reason: "malformed-frame" }
  const verdict = await exchangeV1Initialize(await options.openV1Connection(), selection.request)
  return verdict.kind === "accepted" ? { kind: "v1", initialize: verdict.response } : { kind: "refused", reason: verdict.reason }
}
