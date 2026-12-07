import { spawn } from "node:child_process"
import * as acpV1 from "@agentclientprotocol/sdk"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const SDK_PEER = fileURLToPath(new URL("../fixtures/acp-sdk-peer.ts", import.meta.url))
const FAKE_PEER = fileURLToPath(new URL("../fake-acp.ts", import.meta.url))

export interface PeerProcess {
  readonly child: ChildProcessWithoutNullStreams
  readonly input: ReadableStream<Uint8Array>
  readonly output: WritableStream<Uint8Array>
  readonly logPath: string
  rows(): ReadonlyArray<Record<string, unknown>>
  methods(): readonly string[]
  close(): Promise<void>
}

const byteStreams = (
  child: ChildProcessWithoutNullStreams,
): { readonly input: ReadableStream<Uint8Array>; readonly output: WritableStream<Uint8Array> } => {
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      child.stdout.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
      child.stdout.on("end", () => controller.close())
      child.stdout.on("error", (error: unknown) => controller.error(error))
    },
    cancel() {
      child.stdout.destroy()
    },
  })
  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      child.stdin.write(chunk)
    },
    close() {
      child.stdin.end()
    },
  })
  return { input, output }
}

const spawnPeer = (
  argv: readonly string[],
  env: Record<string, string>,
  logEnv: "ACP_SDK_PEER_LOG" | "FAKE_ACP_LOG",
): PeerProcess => {
  const dir = mkdtempSync(join(tmpdir(), "canonical-peer-"))
  const logPath = join(dir, "peer.ndjson")
  const child = spawn(process.execPath, [...argv], {
    cwd: dir,
    env: { ...process.env, [logEnv]: logPath, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  })
  void child.stderr.resume()
  const streams = byteStreams(child)
  const rows = (): ReadonlyArray<Record<string, unknown>> => {
    if (!existsSync(logPath)) return []
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => {
        const decoded: unknown = JSON.parse(line)
        if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
          throw new Error("peer log contains a non-object row")
        }
        const row = decoded as Record<string, unknown>
        const message = row["msg"]
        if (row["direction"] === undefined || message === null || typeof message !== "object" || Array.isArray(message)) {
          return row
        }
        return { direction: row["direction"], ...(message as Record<string, unknown>) }
      })
  }
  return {
    child,
    input: streams.input,
    output: streams.output,
    logPath,
    rows,
    methods: () => {
      const found: string[] = []
      for (const row of rows()) {
        const method = row["method"]
        if (typeof method === "string") found.push(method)
      }
      return found
    },
    close: async () => {
      child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) {
        const timer = setTimeout(() => child.kill("SIGKILL"), 3_000)
        try {
          await once(child, "exit")
        } finally {
          clearTimeout(timer)
        }
      }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export const spawnSdkPeer = (mode: string): PeerProcess => spawnPeer([SDK_PEER, mode], {}, "ACP_SDK_PEER_LOG")

export const spawnScriptedV1Peer = (env: Record<string, string> = {}): PeerProcess =>
  spawnPeer([FAKE_PEER], env, "FAKE_ACP_LOG")

export const connectV1SdkClient = (
  peer: PeerProcess,
  bindings: import("../../src/protocol/v1-translator").V1HostBindings,
  onUpdate: (params: unknown) => void = () => {},
): acpV1.ClientConnection => {
  const stream = acpV1.ndJsonStream(peer.output, peer.input)
  const app = acpV1.client({ name: "canonical-v1-peer" })
    .onRequest("fs/read_text_file", (context) => bindings.readTextFile(context.params))
    .onRequest("fs/write_text_file", (context) => bindings.writeTextFile(context.params))
    .onRequest("terminal/create", (context) => bindings.createTerminal(context.params))
    .onRequest("terminal/output", (context) => bindings.terminalOutput(context.params))
    .onRequest("terminal/wait_for_exit", (context) => bindings.waitForTerminalExit(context.params))
    .onRequest("terminal/kill", (context) => bindings.killTerminal(context.params))
    .onRequest("terminal/release", (context) => bindings.releaseTerminal(context.params))
  app.onNotification("session/update", (context) => onUpdate(context.params))
  return app.connect(stream)
}

import { writeFileSync } from "node:fs"
import type {
  CanonicalAuthMethod,
  CanonicalConfigOption,
  CanonicalImplementation,
  CanonicalNewSessionResponse,
  CanonicalPromptRequest,
  CanonicalResumeSessionRequest,
  CanonicalResumeSessionResponse,
  CanonicalSessionUpdate,
  CanonicalTurnSettlement,
} from "../../src/protocol/canonical"
import type { HarnessWireProtocol } from "../../src/core/harness-contract"
import { openV2Transport, V2TransportError } from "../../src/protocol/v2-transport"
import {
  bindV1HostCallbacks,
  translateV1SessionUpdate,
  v1ConfigOptionsToCanonical,
  v1ConfigWrite,
  v1ModeChangeToConfigOption,
  v1ModesToCanonicalConfigOption,
  v1NewSessionRequest,
  v1PromptRequest,
  v1ResumeSessionRequest,
  v1StopReasonToSettlement,
} from "../../src/protocol/v1-translator"
import type { V1TranslationIssue } from "../../src/protocol/v1-translator"

export type CanonicalPromptReceipt =
  | { readonly kind: "inserted"; readonly messageId: string }
  | { readonly kind: "dispatched" }

export type CanonicalPeerFailure =
  | { readonly kind: "session-not-found" }
  | { readonly kind: "json-rpc"; readonly code: number }
  | { readonly kind: "other" }

export class CanonicalPeerError extends Error {
  readonly failure: CanonicalPeerFailure

  constructor(failure: CanonicalPeerFailure) {
    super(`canonical peer refused: ${failure.kind}`)
    this.name = "CanonicalPeerError"
    this.failure = failure
  }
}

export interface CanonicalPeer {
  readonly wire: HarnessWireProtocol
  readonly info: CanonicalImplementation
  readonly authMethods: readonly CanonicalAuthMethod[]
  newSession(cwd: string): Promise<CanonicalNewSessionResponse>
  resumeSession(request: CanonicalResumeSessionRequest): Promise<CanonicalResumeSessionResponse>
  prompt(request: CanonicalPromptRequest): Promise<CanonicalPromptReceipt>
  cancelSession(sessionId: string): Promise<void>
  setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<readonly CanonicalConfigOption[]>
  nextUpdate(sessionId: string): Promise<CanonicalSessionUpdate>
  settleTurn(sessionId: string): Promise<CanonicalTurnSettlement>
  refusalOfResume(sessionId: string): Promise<CanonicalPeerFailure>
  methods(): readonly string[]
  translationIssues(): readonly V1TranslationIssue[]
  droppedTranslationIssues(): number
  close(): Promise<void>
}

interface PeerWaiter<T> {
  readonly resolve: (value: T) => void
  readonly reject: (error: unknown) => void
}

interface PeerRoute {
  readonly updates: CanonicalSessionUpdate[]
  readonly updateWaiters: PeerWaiter<CanonicalSessionUpdate>[]
  readonly settlements: CanonicalTurnSettlement[]
  readonly settlementWaiters: PeerWaiter<CanonicalTurnSettlement>[]
  failure?: CanonicalPeerFailure
}

const routeMap = (): Map<string, PeerRoute> => new Map()

const routeFor = (routes: Map<string, PeerRoute>, sessionId: string): PeerRoute => {
  const existing = routes.get(sessionId)
  if (existing !== undefined) return existing
  const created: PeerRoute = { updates: [], updateWaiters: [], settlements: [], settlementWaiters: [] }
  routes.set(sessionId, created)
  return created
}

const pushUpdate = (route: PeerRoute, update: CanonicalSessionUpdate): void => {
  const waiter = route.updateWaiters.shift()
  if (waiter === undefined) route.updates.push(update)
  else waiter.resolve(update)
}

const pushSettlement = (route: PeerRoute, settlement: CanonicalTurnSettlement): void => {
  const waiter = route.settlementWaiters.shift()
  if (waiter === undefined) route.settlements.push(settlement)
  else waiter.resolve(settlement)
}

const pullUpdate = (route: PeerRoute): Promise<CanonicalSessionUpdate> => {
  const queued = route.updates.shift()
  if (queued !== undefined) return Promise.resolve(queued)
  if (route.failure !== undefined) return Promise.reject(new CanonicalPeerError(route.failure))
  return new Promise<CanonicalSessionUpdate>((resolve, reject) => {
    route.updateWaiters.push({ resolve, reject })
  })
}

const pullSettlement = (route: PeerRoute): Promise<CanonicalTurnSettlement> => {
  const queued = route.settlements.shift()
  if (queued !== undefined) return Promise.resolve(queued)
  if (route.failure !== undefined) return Promise.reject(new CanonicalPeerError(route.failure))
  return new Promise<CanonicalTurnSettlement>((resolve, reject) => {
    route.settlementWaiters.push({ resolve, reject })
  })
}

const ISSUE_LIMIT = 16

const mergedConfigOptions = (
  modes: unknown,
  options: unknown,
  report: (issue: V1TranslationIssue) => void,
): readonly CanonicalConfigOption[] => {
  const translated = v1ConfigOptionsToCanonical(options)
  for (const issue of translated.issues) report(issue)
  if (translated.options.some((option) => option.configId === "mode")) return translated.options
  const mode = v1ModesToCanonicalConfigOption(modes)
  return mode === undefined ? translated.options : [mode, ...translated.options]
}

const v1Failure = (error: unknown): CanonicalPeerFailure =>
  error instanceof acpV1.RequestError
    ? error.code === -32002
      ? { kind: "session-not-found" }
      : { kind: "json-rpc", code: error.code }
    : { kind: "other" }

const v2Failure = (error: unknown): CanonicalPeerFailure => {
  if (!(error instanceof V2TransportError)) return { kind: "other" }
  if (error.failure.kind === "session-not-found") return { kind: "session-not-found" }
  if (error.failure.kind === "json-rpc") return { kind: "json-rpc", code: error.failure.code }
  return { kind: "other" }
}

const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined

const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

export interface ScriptedV1PeerOptions {
  readonly env?: Record<string, string>
  readonly config?: readonly unknown[]
}

export const openScriptedV1Peer = async (options: ScriptedV1PeerOptions = {}): Promise<CanonicalPeer> => {
  const configDir = mkdtempSync(join(tmpdir(), "canonical-v1-config-"))
  const configPath = join(configDir, "config.json")
  writeFileSync(configPath, JSON.stringify(options.config ?? [
    {
      id: "mode",
      name: "Session Mode",
      category: "mode",
      type: "select",
      currentValue: "accept-edits",
      options: [{ value: "accept-edits", name: "Code" }, { value: "plan", name: "Plan" }],
    },
    { id: "verbose", name: "Verbose", type: "boolean", currentValue: false },
  ]))
  const peer = spawnScriptedV1Peer({
    FAKE_ACP_SCENARIO: "basic",
    FAKE_ACP_CONFIG: configPath,
    FAKE_ACP_DELAY_MS: "400",
    ...(options.env ?? {}),
  })
  const routes = routeMap()
  const issues: V1TranslationIssue[] = []
  let droppedIssues = 0
  const report = (issue: V1TranslationIssue): void => {
    if (issues.length < ISSUE_LIMIT) issues.push(issue)
    else droppedIssues += 1
  }
  const connection = connectV1SdkClient(peer, bindV1HostCallbacks({}), (params) => {
    const record = recordOf(params)
    if (record === undefined) return
    const sessionId = stringOf(record["sessionId"])
    if (sessionId === undefined) return
    const translation = translateV1SessionUpdate(record["update"])
    if (translation.kind === "translated") {
      for (const issue of translation.issues) report(issue)
      pushUpdate(routeFor(routes, sessionId), translation.update)
    } else report(translation.issue)
  })
  const initialized = await connection.agent.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "canonical-contract", version: "0.1.0" },
  })
  const agentInfo = initialized.agentInfo
  const info: CanonicalImplementation = agentInfo === undefined || agentInfo === null
    ? { name: "unknown", version: "unknown" }
    : {
        name: agentInfo.name,
        version: agentInfo.version,
        ...(agentInfo.title === undefined || agentInfo.title === null ? {} : { title: agentInfo.title }),
      }
  const authMethods: CanonicalAuthMethod[] = (initialized.authMethods ?? []).map((method) => ({
    methodId: method.id,
    name: method.name,
    ...(method.description === undefined || method.description === null ? {} : { description: method.description }),
  }))

  return {
    wire: 1,
    info,
    authMethods,
    newSession: async (cwd) => {
      const request = v1NewSessionRequest({ cwd })
      const params: acpV1.NewSessionRequest = {
        cwd: request.cwd,
        mcpServers: [],
        ...(request.additionalDirectories === undefined ? {} : { additionalDirectories: [...request.additionalDirectories] }),
      }
      const response = await connection.agent.request("session/new", params)
      const configOptions = mergedConfigOptions(response.modes, response.configOptions, report)
      return { sessionId: response.sessionId, ...(configOptions.length === 0 ? {} : { configOptions }) }
    },
    resumeSession: async (request) => {
      const continuation = v1ResumeSessionRequest(request)
      const params: acpV1.ResumeSessionRequest = {
        sessionId: continuation.params.sessionId,
        cwd: continuation.params.cwd,
        mcpServers: [],
      }
      let response: acpV1.ResumeSessionResponse
      if (continuation.method === "session/resume") {
        response = await connection.agent.request("session/resume", params)
      } else {
        response = await connection.agent.request("session/load", params)
      }
      const configOptions = mergedConfigOptions(response.modes, response.configOptions, report)
      return configOptions.length === 0 ? {} : { configOptions }
    },
    prompt: (request) => {
      const { sessionId } = request
      const requestParams = v1PromptRequest(request)
      const params: acpV1.PromptRequest = { sessionId: requestParams.sessionId, prompt: requestParams.prompt }
      void connection.agent.request("session/prompt", params).then(
        (response) => pushSettlement(routeFor(routes, sessionId), v1StopReasonToSettlement(response.stopReason)),
        (error: unknown) => {
          const route = routeFor(routes, sessionId)
          route.failure = v1Failure(error)
          for (const waiter of route.settlementWaiters.splice(0)) waiter.reject(new CanonicalPeerError(route.failure))
        },
      )
      return Promise.resolve({ kind: "dispatched" as const })
    },
    cancelSession: async (sessionId) => {
      await connection.agent.notify("session/cancel", { sessionId })
    },
    setConfigOption: async (sessionId, configId, value) => {
      const write = v1ConfigWrite(
        typeof value === "boolean" ? { sessionId, configId, type: "boolean", value } : { sessionId, configId, type: "id", value },
      )
      if (write.method === "session/set_mode") {
        await connection.agent.request("session/set_mode", write.params)
        return [v1ModeChangeToConfigOption(write.params.modeId)]
      }
      const params: acpV1.SetSessionConfigOptionRequest = write.params
      const response = await connection.agent.request("session/set_config_option", params)
      return v1ConfigOptionsToCanonical(response.configOptions).options
    },
    nextUpdate: (sessionId) => pullUpdate(routeFor(routes, sessionId)),
    settleTurn: (sessionId) => pullSettlement(routeFor(routes, sessionId)),
    methods: () => peer.methods(),
    translationIssues: () => [...issues],
    droppedTranslationIssues: () => droppedIssues,
    refusalOfResume: async (sessionId) => {
      const continuation = v1ResumeSessionRequest({ sessionId, cwd: process.cwd() })
      try {
        const params: acpV1.ResumeSessionRequest = {
          sessionId: continuation.params.sessionId,
          cwd: continuation.params.cwd,
          mcpServers: [],
        }
        await connection.agent.request("session/resume", params)
        return { kind: "other" }
      } catch (error) {
        return v1Failure(error)
      }
    },
    close: async () => {
      connection.close()
      await peer.close()
      rmSync(configDir, { recursive: true, force: true })
    },
  }
}

export interface SdkV2PeerOptions {
  readonly onPermission?: import("../../src/protocol/permission").CanonicalPermissionHandler
}

export const openSdkV2Peer = async (options: SdkV2PeerOptions = {}): Promise<CanonicalPeer> => {
  const peer = spawnSdkPeer("v2")
  const opened = await openV2Transport({
    input: peer.input,
    output: peer.output,
    client: { name: "canonical-contract", version: "0.1.0" },
    ...(options.onPermission === undefined ? {} : { onPermission: options.onPermission }),
  })
  if (opened.kind !== "ready") {
    await peer.close()
    throw new Error(`canonical v2 peer did not initialize: ${opened.kind}`)
  }
  const transport = opened.transport
  return {
    wire: 2,
    info: transport.initialize.info,
    authMethods: transport.initialize.authMethods,
    newSession: (cwd) => transport.newSession({ cwd }),
    resumeSession: (request) => transport.resumeSession(request),
    prompt: async (request) => ({ kind: "inserted", messageId: (await transport.prompt(request)).messageId }),
    cancelSession: (sessionId) => transport.cancelSession(sessionId),
    setConfigOption: (sessionId, configId, value) => transport.setConfigOption(
      typeof value === "boolean"
        ? { sessionId, configId, type: "boolean", value }
        : { sessionId, configId, type: "id", value },
    ),
    nextUpdate: (sessionId) => transport.nextUpdate(sessionId),
    settleTurn: (sessionId) => transport.settleTurn(sessionId),
    methods: () => peer.methods(),
    translationIssues: () => [],
    droppedTranslationIssues: () => 0,
    refusalOfResume: async (sessionId) => {
      try {
        await transport.resumeSession({ sessionId, cwd: process.cwd() })
        return { kind: "other" }
      } catch (error) {
        return v2Failure(error)
      }
    },
    close: async () => {
      await transport.close()
      await peer.close()
    },
  }
}
