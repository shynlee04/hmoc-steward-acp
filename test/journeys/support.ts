import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type {
  JSONObject,
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import plugin from "../../index"
import { FAKE_BIN } from "../support/engine"
import {
  hostDoubleCalls,
  hostStorage,
  pluginHostDouble,
  setHostAppVersion,
  type HostStorage,
  type HostToolResult,
} from "../support/plugin-host"

const journeyDirs = new Set<string>()

export const tempJourneyDir = (prefix: string): string => {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  journeyDirs.add(directory)
  return directory
}

export const trackJourneyDir = (directory: string): void => {
  journeyDirs.add(directory)
}

export interface JourneyModel {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export interface JourneyAgentRow {
  readonly model?: JourneyModel
  readonly permissions?: ReadonlyArray<{ readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }>
}

export interface JourneySessionRow {
  readonly id: string
  readonly parentID?: string
  readonly agent?: string
  readonly model?: JourneyModel
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type WireFrame = { readonly direction: "in" | "out" } & (
  | { readonly kind: "method"; readonly id?: number | string; readonly method: string; readonly params: Record<string, unknown> }
  | { readonly kind: "result"; readonly id: number | string; readonly result: unknown }
  | { readonly kind: "error"; readonly id: number | string }
)

const isLifecycleRow = (row: Record<string, unknown>): boolean => {
  const keys = Object.keys(row).length
  return (row.event === "exit" && keys === 2 && Number.isInteger(row.code))
    || (row.event === "sigterm" && keys === 1)
    || (row.event === "noise" && keys === 2 && row.direction === "out")
}

const decodeWireRow = (row: unknown, location: string): WireFrame | undefined => {
  const malformed = new Error(`${location}: malformed wire evidence`)
  if (!isRecord(row)) throw malformed
  if (isLifecycleRow(row)) return undefined
  const { direction, msg } = row
  if (Object.keys(row).length !== 2 || (direction !== "in" && direction !== "out") || !isRecord(msg)) throw malformed
  const { id, method, params, error, result } = msg
  if (msg.jsonrpc !== "2.0" || (id !== undefined && typeof id !== "string" && !Number.isSafeInteger(id))) throw malformed
  const requestID = typeof id === "string" || typeof id === "number" ? id : undefined
  if ("method" in msg) {
    if (typeof method !== "string" || method === "" || !isRecord(params) || "result" in msg || "error" in msg) throw malformed
    return { kind: "method", direction, method, params, ...(requestID === undefined ? {} : { id: requestID }) }
  }
  if (requestID === undefined || "params" in msg || ("result" in msg) === ("error" in msg)) throw malformed
  if ("result" in msg) return { kind: "result", direction, id: requestID, result }
  if (!isRecord(error) || !Number.isInteger(error.code) || typeof error.message !== "string") throw malformed
  return { kind: "error", direction, id: requestID }
}

export const readWire = (path: string): WireFrame[] => {
  const text = readFileSync(path, "utf8")
  if (text.trim() === "") return []
  return text.trimEnd().split("\n").flatMap((line, index) => {
    const location = `${path}:${index + 1}`
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch (cause) {
      throw new Error(`${location}: malformed wire evidence`, { cause })
    }
    const frame = decodeWireRow(row, location)
    return frame === undefined ? [] : [frame]
  })
}

export const sentMethods = (path: string): string[] =>
  readWire(path).flatMap((frame) => frame.direction === "in" && frame.kind === "method" ? [frame.method] : [])

export const sentParams = (path: string, method: string): Record<string, unknown>[] =>
  readWire(path).flatMap((frame) =>
    frame.direction === "in" && frame.kind === "method" && frame.method === method ? [frame.params] : [],
  )

const scopedByProvider = (
  hooks: ReadonlyArray<{ readonly name: string; readonly callback: (event: unknown) => unknown; readonly options?: unknown }>,
  name: string,
  providerID: string,
) => hooks.filter((hook) => hook.name === name && isRecord(hook.options) && hook.options["providerID"] === providerID)

const textOf = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

export const errorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) =>
      part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : [],
    )
    .join("\n")

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

export interface JourneyTurn {
  readonly parts: readonly LanguageModelV3StreamPart[]
  readonly text: string
  readonly errors: string
  readonly headers: Readonly<Record<string, string>>
}

export interface JourneyTurnInput {
  readonly sessionID: string
  readonly prompt: string | readonly string[]
  readonly providerID?: string
  readonly agent?: string
  readonly headers?: Record<string, string>
  readonly messages?: readonly { readonly id?: string; readonly role: "user" | "assistant" | "system"; readonly text: string }[]
  readonly serve?: boolean
}

export type JourneyMessagePart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | {
    readonly type: "tool-call"
    readonly id: string
    readonly name: string
    readonly input: unknown
    readonly providerExecuted?: boolean
  }
  | {
    readonly type: "tool-result"
    readonly id: string
    readonly name: string
    readonly result: unknown
    readonly providerExecuted?: boolean
  }

export interface JourneyRequestMessage {
  readonly id?: string
  readonly role: "user" | "assistant" | "system"
  readonly content: string | readonly JourneyMessagePart[]
}

export interface JourneyHostTurnInput {
  readonly sessionID: string
  readonly model: JourneyModel
  readonly agent?: string
  readonly messages: readonly JourneyRequestMessage[]
}

export interface JourneyHostTurn {
  readonly messages: readonly JourneyRequestMessage[]
  readonly headers: Readonly<Record<string, string>>
  readonly options: Readonly<Record<string, unknown>>
}

export interface JourneyToolContext {
  readonly sessionID: string
  readonly signal: AbortSignal
  readonly agent?: string
  readonly id?: string
  readonly progress?: (update: Readonly<Record<string, unknown>>) => Promise<void>
}

export interface JourneySubagentContext {
  readonly sessionID: string
  readonly signal: AbortSignal
  readonly progress?: (update: Readonly<Record<string, unknown>>) => Promise<void>
}

type JourneyHarnessPaths = Readonly<Record<"devin" | "antigravity", string>>

interface JourneyExecutables {
  readonly directory: string
  readonly bins: JourneyHarnessPaths
  readonly wirePaths: JourneyHarnessPaths
}

export interface JourneyBoot {
  readonly context: object
  readonly storage: HostStorage
  readonly sessions: Map<string, JourneySessionRow>
  readonly listings: Map<string, Array<Record<string, unknown>>>
  readonly wirePath: string
  readonly wirePaths: JourneyHarnessPaths
  readonly executables: JourneyExecutables
  readonly languages: Readonly<Pick<ReturnType<typeof pluginHostDouble>["languages"], "get" | "has" | "keys">>
  readonly sessionHooks: ReadonlyArray<{
    readonly name: string
    readonly callback: (event: unknown) => unknown
    readonly options?: unknown
  }>
  readonly tool: (name: string) => {
    execute: (input: unknown, context: JourneyToolContext) => Promise<HostToolResult>
  }
  readonly turn: (input: JourneyTurnInput) => Promise<JourneyTurn>
  readonly hostTurn: (input: JourneyHostTurnInput) => Promise<JourneyHostTurn>
  readonly binding: (sessionID: string) => Record<string, unknown> | undefined
  readonly close: () => Promise<void>
}

const runCleanups = async (actions: Iterable<() => void | Promise<void>>): Promise<void> => {
  const errors: unknown[] = []
  for (const action of actions) {
    try {
      await action()
    } catch (cause) {
      errors.push(cause)
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "journey cleanup failed")
}

export const releaseJourney = (boots: JourneyBoot[]): Promise<void> =>
  runCleanups([
    ...boots.splice(0).map((boot) => () => boot.close()),
    ...Array.from(journeyDirs, (directory) => () => {
      rmSync(directory, { recursive: true, force: true })
      journeyDirs.delete(directory)
    }),
  ])

const writeFakeBin = (directory: string, name: string, env: Record<string, string>): string => {
  const bin = join(directory, name)
  const body = `#!${process.execPath}\nObject.assign(process.env, ${JSON.stringify(env)})\nawait import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})\n`
  writeFileSync(bin, body, { mode: 0o755 })
  return bin
}

const writeJourneyExecutables = (
  directory: string,
  env: Record<string, string> | undefined,
  harnesses: Partial<Record<keyof JourneyHarnessPaths, Record<string, string>>> | undefined,
  disableBridgeAuto = false,
): JourneyExecutables => {
  const wirePaths = {
    devin: join(directory, "devin-wire.ndjson"),
    antigravity: join(directory, "antigravity-wire.ndjson"),
  }
  const bridgeDefault: Record<string, string> = disableBridgeAuto ? { FAKE_ACP_DISABLE_BRIDGE_AUTO: "1" } : {}
  return {
    directory,
    wirePaths,
    bins: {
      devin: writeFakeBin(directory, "fake-acp-devin", {
        FAKE_ACP_SCENARIO: "basic",
        ...bridgeDefault,
        ...env,
        ...harnesses?.devin,
        FAKE_ACP_LOG: wirePaths.devin,
      }),
      antigravity: writeFakeBin(directory, "fake-acp-antigravity", {
        FAKE_ACP_SCENARIO: "basic",
        ...bridgeDefault,
        ...env,
        FAKE_ACP_DIALECT: "antigravity",
        ...harnesses?.antigravity,
        FAKE_ACP_LOG: wirePaths.antigravity,
      }),
    },
  }
}

const installSessionRows = (
  context: object,
  sessions: Map<string, JourneySessionRow>,
  listings: Map<string, Array<Record<string, unknown>>>,
): void => {
  const session: unknown = Reflect.get(context, "session")
  if (!isRecord(session)) throw new Error("journey host context has no session domain")
  Reflect.set(session, "get", async ({ sessionID }: { readonly sessionID: string }) => sessions.get(sessionID) ?? { id: sessionID })
  Reflect.set(session, "context", async ({ sessionID }: { readonly sessionID: string }) => listings.get(sessionID) ?? [])
}

const withRuntimeEnv = async <T>(
  env: Record<string, string> | undefined,
  run: () => Promise<T>,
): Promise<T> => {
  if (env === undefined) return run()
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const)
  try {
    Object.assign(process.env, env)
    return await run()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

export const bootJourney = async (
  spec: {
    readonly storage?: HostStorage
    readonly env?: Record<string, string>
    readonly harnesses?: {
      readonly devin?: Record<string, string>
      readonly antigravity?: Record<string, string>
    }
    readonly executables?: JourneyExecutables
    readonly runtimeEnv?: Record<string, string>
    readonly sessions?: readonly JourneySessionRow[]
    readonly appVersion?: string
    readonly agentGet?: (input: {
      readonly agentID: string
      readonly location: { readonly directory: string }
    }) => Promise<{ readonly data?: JourneyAgentRow }>
    readonly subagent?: (
      input: unknown,
      context: JourneySubagentContext,
    ) => Promise<Record<string, unknown>>
  } = {},
): Promise<JourneyBoot> => {
  if (spec.executables !== undefined && (spec.env !== undefined || spec.harnesses !== undefined)) {
    throw new Error("bootJourney: reused executables keep their baked environment; pass runtimeEnv instead")
  }
  const executables = spec.executables
    ?? writeJourneyExecutables(tempJourneyDir("vj-"), spec.env, spec.harnesses, spec.subagent === undefined)
  const { directory, bins, wirePaths } = executables
  const storage = spec.storage ?? hostStorage()
  const host = pluginHostDouble({
    directory,
    storage,
    options: { harnesses: { devin: { bin: bins.devin }, antigravity: { bin: bins.antigravity } } },
    ...(spec.agentGet === undefined ? {} : { agentGet: spec.agentGet }),
    ...(spec.subagent === undefined ? {} : { subagent: spec.subagent }),
  })
  const sessions = new Map<string, JourneySessionRow>((spec.sessions ?? []).map((row) => [row.id, row]))
  const listings = new Map<string, Array<Record<string, unknown>>>()

  setHostAppVersion(host.context, spec.appVersion)
  installSessionRows(host.context, sessions, listings)
  if (spec.subagent !== undefined) {
    await host.context.tool.transform((editor) => {
      const builtin = editor.get("subagent")
      if (builtin === undefined) throw new Error("journey host has no builtin subagent")
      editor.add(builtin)
    })
  }
  const cleanup = await withRuntimeEnv(spec.runtimeEnv, async () => plugin.setup(host.context))

  const turn = async (input: JourneyTurnInput): Promise<JourneyTurn> => {
    const row = sessions.get(input.sessionID)
    const bound: JourneyModel = row?.model ?? { providerID: input.providerID ?? "devin", id: "nd-delegate" }
    const providerID = input.providerID ?? bound.providerID
    const driver = host.languages.get(providerID)
    if (driver === undefined) throw new Error(`no registered language for ${providerID}`)
    const headers: Record<string, string> = { "x-opencode-session-id": input.sessionID, ...(input.headers ?? {}) }
    for (const hook of scopedByProvider(host.sessionHooks, "model.request", providerID)) {
      await hook.callback({ kind: "primary", model: bound, headers })
    }
    const texts = typeof input.prompt === "string" ? [input.prompt] : [...input.prompt]
    const declared = input.messages ?? texts.map((text, index) => ({ id: `msg_${index + 1}`, role: "user" as const, text }))
    const messages: JourneyRequestMessage[] = declared.map((message, index) =>
      message.role === "system"
        ? { role: "system", content: message.text }
        : {
            role: message.role,
            id: message.id ?? `msg_${index + 1}`,
            content: [{ type: "text", text: message.text }],
          },
    )
    const prompt: LanguageModelV3Message[] = []
    for (const message of messages) {
      if (message.role === "system") {
        prompt.push({ role: "system", content: typeof message.content === "string" ? message.content : "" })
        continue
      }
      prompt.push({
        role: message.role,
        content: typeof message.content === "string"
          ? [{ type: "text", text: message.content }]
          : message.content.flatMap((part) => part.type === "text" ? [{ type: "text" as const, text: part.text }] : []),
      })
    }
    const options: JSONObject = {}
    for (const hook of scopedByProvider(host.sessionHooks, "context", providerID)) {
      await hook.callback({
        sessionID: input.sessionID,
        options,
        messages,
        agent: input.agent ?? row?.agent ?? "build",
        model: bound,
        system: [],
      })
    }
    if (input.serve === false) {
      return { parts: [], text: "", errors: "", headers }
    }
    const call: LanguageModelV3CallOptions = { prompt, headers, providerOptions: { [providerID]: options } }
    const result = await driver.doStream(call)
    const parts = await collect(result.stream)
    return { parts, text: textOf(parts), errors: errorText(parts), headers }
  }

  // A host-owned request: only unscoped hooks may apply. The provider must
  // own no Steward language driver or provider-scoped hook; otherwise the
  // host would not be serving this turn itself.
  const hostTurn = async (input: JourneyHostTurnInput): Promise<JourneyHostTurn> => {
    if (host.languages.has(input.model.providerID)) {
      throw new Error(`host-owned turn refused: ${input.model.providerID} has a Steward language driver`)
    }
    const scoped = host.sessionHooks.filter((hook) =>
      isRecord(hook.options) && hook.options["providerID"] === input.model.providerID,
    )
    if (scoped.length > 0) {
      throw new Error(
        `host-owned turn refused: ${input.model.providerID} has Steward hooks ${scoped.map((hook) => hook.name).join(", ")}`,
      )
    }
    const headers: Record<string, string> = {}
    const options: JSONObject = {}
    const event = {
      sessionID: input.sessionID,
      agent: input.agent ?? "build",
      model: input.model,
      messages: [...input.messages],
      options,
      tools: {},
      system: [],
    }
    for (const hook of host.sessionHooks) {
      if (hook.name !== "model.request" || isRecord(hook.options)) continue
      await hook.callback({ kind: "primary", model: input.model, headers })
    }
    for (const hook of host.sessionHooks) {
      if (hook.name !== "context" || isRecord(hook.options)) continue
      await hook.callback(event)
    }
    return { messages: event.messages, headers, options }
  }

  const binding = (sessionID: string): Record<string, unknown> | undefined => {
    const root = storage.map.get(`root-bindings/${sessionID}`)
    if (isRecord(root)) return root
    const child = storage.map.get(`bindings/${sessionID}`)
    return isRecord(child) ? child : undefined
  }

  let closing: Promise<void> | undefined
  return {
    context: host.context,
    storage,
    sessions,
    listings,
    wirePath: wirePaths.devin,
    wirePaths,
    executables,
    languages: host.languages,
    sessionHooks: host.sessionHooks,
    tool: (name) => {
      const record = host.tools.get(name)
      if (record === undefined) throw new Error(`no registered tool ${name}`)
      return {
        execute: async (input, context) => {
          const event = {
            tool: name, input, codemode: false, sessionID: context.sessionID,
            agent: context.agent ?? "build", messageID: "msg_parent", id: context.id,
          }
          if (name === "subagent") {
            for (const hook of hostDoubleCalls(host.context).hooks) {
              if (hook.surface === "tool" && hook.name === "execute.before") await hook.callback(event)
            }
          }
          return record.execute(event.input, context)
        },
      }
    },
    turn,
    hostTurn,
    binding,
    close: () => closing ??= runCleanups([
      ...(typeof cleanup === "function" ? [cleanup] : []),
      ...Object.values(wirePaths).map((path) => () => rmSync(path, { force: true })),
    ]),
  }
}

// The host-assembled request shape at a non-carrier destination: a live tool
// pair persists as `id`/`name` with `providerExecuted` on both halves and no
// carrier provenance (test/context-replay.test.ts pins the failing shape).
export const assistantEventMessage = (
  id: string,
  parts: readonly LanguageModelV3StreamPart[],
): JourneyRequestMessage => ({
  id,
  role: "assistant",
  content: parts.flatMap((part): JourneyMessagePart[] => {
    if (part.type === "text-delta") return [{ type: "text", text: part.delta }]
    if (part.type === "reasoning-delta") return [{ type: "reasoning", text: part.delta }]
    if (part.type === "tool-call") {
      return [{ type: "tool-call", id: part.toolCallId, name: part.toolName, input: part.input, providerExecuted: true }]
    }
    if (part.type === "tool-result") {
      return [{ type: "tool-result", id: part.toolCallId, name: part.toolName, result: part.result, providerExecuted: true }]
    }
    return []
  }),
})
