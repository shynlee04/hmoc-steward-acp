import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { AGY_1_4_3_CATALOG, AGY_1_4_3_MODEL_THINKING } from "../support/host-route-fixtures"
import {
  hostDoubleCalls,
  hostStorage,
  pluginHostDouble,
  setHostAppVersion,
  type HostStorage,
} from "../support/plugin-host"
import { isRecord, sentMethods, sentParams } from "./support"

const MATRIX_TEST_TIMEOUT_MS = 30_000

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn()
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const writeFakeBin = (dir: string, name: string, env: Record<string, string>): string => {
  const bin = join(dir, name)
  const body = `#!${process.execPath}\nObject.assign(process.env, ${JSON.stringify(env)})\nawait import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})\n`
  writeFileSync(bin, body, { mode: 0o755 })
  return bin
}

interface MatrixModel {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

interface MatrixSessionRow {
  readonly id: string
  readonly parentID?: string
  readonly agent?: string
  readonly model?: MatrixModel
  readonly permissions?: ReadonlyArray<{ readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }>
  readonly location?: { readonly directory: string }
}

interface MatrixMessageInput {
  readonly id: string
  readonly role: "user" | "assistant" | "system"
  readonly text?: string
  readonly parts?: ReadonlyArray<Record<string, unknown>>
  readonly metadata?: Record<string, unknown>
  readonly agent?: string
  readonly summary?: boolean
}

const collectStream = async (
  stream: ReadableStream<LanguageModelV3StreamPart>,
  onPart?: (part: LanguageModelV3StreamPart) => void,
): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    onPart?.(value)
  }
  return parts
}

const streamText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

const streamErrors = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

const HARNESS_CATALOGS = {
  devin: [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "accept-edits", options: [{ value: "normal", name: "Normal" }, { value: "accept-edits", name: "Accept Edits" }, { value: "autonomous", name: "Autonomous" }, { value: "plan", name: "Plan" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "SWE 2 High" }, { value: "adaptive", name: "Adaptive" }] },
    { id: "thought_level", name: "Thought Level", category: "thought_level", type: "select", currentValue: "max", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "max", name: "Max" }] },
  ],
  "claude-acp": [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "acceptEdits", options: [{ value: "default", name: "Default" }, { value: "acceptEdits", name: "Accept Edits" }, { value: "plan", name: "Plan" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-sonnet-4-6", options: [{ value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }, { value: "claude-opus-4-6", name: "Claude Opus 4.6" }] },
    { id: "thought_level", name: "Thought Level", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "max", name: "Max" }] },
  ],
  cursor: [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "agent", options: [{ value: "ask", name: "Ask" }, { value: "agent", name: "Agent" }, { value: "plan", name: "Plan" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "composer-1", options: [{ value: "composer-1", name: "Composer 1" }, { value: "composer-1-5", name: "Composer 1.5" }] },
  ],
  "github-copilot": [
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }, { value: "autopilot", name: "Autopilot" }] },
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5.4", options: [{ value: "gpt-5.4", name: "GPT-5.4" }, { value: "claude-sonnet-4.6", name: "Claude Sonnet 4.6" }] },
  ],
} as const

type FiveHarnessId = "antigravity" | "devin" | "claude-acp" | "cursor" | "github-copilot"

const bootMatrixHost = async (spec: {
  readonly storage?: HostStorage
  readonly directory?: string
  readonly envByHarness?: Partial<Record<FiveHarnessId, Record<string, string>>>
  readonly agents?: ReadonlyArray<{
    readonly id: string
    readonly mode?: string
    readonly model?: MatrixModel
    readonly permissions?: ReadonlyArray<{ readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }>
  }>
  readonly models?: ReadonlyArray<{ readonly providerID: string; readonly id: string; readonly enabled: boolean }>
  readonly subagent?: (
    input: unknown,
    context: { readonly sessionID: string; readonly signal: AbortSignal },
  ) => Promise<Record<string, unknown>>
} = {}) => {
  const directory = spec.directory ?? makeTempDir("matrix-host-")
  const storage = spec.storage ?? hostStorage()

  const agyConfig = join(directory, "agy-config.json")
  writeFileSync(agyConfig, JSON.stringify(AGY_1_4_3_CATALOG))
  const devinConfig = join(directory, "devin-config.json")
  writeFileSync(devinConfig, JSON.stringify(HARNESS_CATALOGS.devin))
  const claudeConfig = join(directory, "claude-config.json")
  writeFileSync(claudeConfig, JSON.stringify(HARNESS_CATALOGS["claude-acp"]))
  const cursorConfig = join(directory, "cursor-config.json")
  writeFileSync(cursorConfig, JSON.stringify(HARNESS_CATALOGS.cursor))
  const copilotConfig = join(directory, "copilot-config.json")
  writeFileSync(copilotConfig, JSON.stringify(HARNESS_CATALOGS["github-copilot"]))

  const wirePaths: Record<FiveHarnessId, string> = {
    antigravity: join(directory, "wire-antigravity.ndjson"),
    devin: join(directory, "wire-devin.ndjson"),
    "claude-acp": join(directory, "wire-claude-acp.ndjson"),
    cursor: join(directory, "wire-cursor.ndjson"),
    "github-copilot": join(directory, "wire-github-copilot.ndjson"),
  }

  const bins: Record<FiveHarnessId, string> = {
    antigravity: writeFakeBin(directory, "bin-antigravity", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "antigravity",
      FAKE_ACP_CONFIG: agyConfig,
      FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
      FAKE_ACP_DISABLE_BRIDGE_AUTO: spec.subagent === undefined ? "1" : "0",
      ...spec.envByHarness?.antigravity,
      FAKE_ACP_LOG: wirePaths.antigravity,
    }),
    devin: writeFakeBin(directory, "bin-devin", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "devin",
      FAKE_ACP_CONFIG: devinConfig,
      FAKE_ACP_DISABLE_BRIDGE_AUTO: spec.subagent === undefined ? "1" : "0",
      ...spec.envByHarness?.devin,
      FAKE_ACP_LOG: wirePaths.devin,
    }),
    "claude-acp": writeFakeBin(directory, "bin-claude-acp", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "claude-acp",
      FAKE_ACP_CONFIG: claudeConfig,
      FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
      ...spec.envByHarness?.["claude-acp"],
      FAKE_ACP_LOG: wirePaths["claude-acp"],
    }),
    cursor: writeFakeBin(directory, "bin-cursor", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "cursor",
      FAKE_ACP_CONFIG: cursorConfig,
      FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
      ...spec.envByHarness?.cursor,
      FAKE_ACP_LOG: wirePaths.cursor,
    }),
    "github-copilot": writeFakeBin(directory, "bin-copilot", {
      FAKE_ACP_SCENARIO: "basic",
      FAKE_ACP_DIALECT: "github-copilot",
      FAKE_ACP_CONFIG: copilotConfig,
      FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
      ...spec.envByHarness?.["github-copilot"],
      FAKE_ACP_LOG: wirePaths["github-copilot"],
    }),
  }

  const sessions = new Map<string, MatrixSessionRow>()
  const listings = new Map<string, Array<Record<string, unknown>>>()
  const agentMap = new Map<string, {
    readonly id: string
    readonly mode: string
    readonly model?: MatrixModel
    readonly permissions: ReadonlyArray<{ readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }>
  }>([
    ["build", { id: "build", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
    ["plan", { id: "plan", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "deny" }] }],
    ["ultra", { id: "ultra", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
    ["orchestrator", { id: "orchestrator", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
    ["general", { id: "general", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
    ["explore", { id: "explore", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "subagent", resource: "*", effect: "deny" }] }],
    ...(spec.agents ?? []).map((agent) => [
      agent.id,
      {
        id: agent.id,
        mode: agent.mode ?? "subagent",
        ...(agent.model === undefined ? {} : { model: agent.model }),
        permissions: agent.permissions ?? [{ action: "*", resource: "*", effect: "allow" }],
      },
    ] as const),
  ])

  const host = pluginHostDouble({
    directory,
    storage,
    options: {
      harnesses: {
        antigravity: { bin: bins.antigravity },
        devin: { bin: bins.devin },
        "claude-acp": { bin: bins["claude-acp"] },
        cursor: { bin: bins.cursor },
        "github-copilot": { bin: bins["github-copilot"] },
      },
    },
    agentGet: async ({ agentID }) => {
      const found = agentMap.get(agentID)
      return found === undefined ? {} : { data: { permissions: found.permissions } }
    },
    ...(spec.subagent === undefined ? {} : { subagent: spec.subagent }),
  })

  setHostAppVersion(host.context, undefined)
  const sessionObj = Reflect.get(host.context, "session")
  if (!isRecord(sessionObj)) throw new Error("missing host session domain")
  Reflect.set(sessionObj, "get", async ({ sessionID }: { readonly sessionID: string }) => {
    const row = sessions.get(sessionID)
    if (row === undefined) return { id: sessionID, location: { directory } }
    return { ...row, location: row.location ?? { directory } }
  })
  Reflect.set(sessionObj, "context", async ({ sessionID }: { readonly sessionID: string }) => listings.get(sessionID) ?? [])

  const agentObj = Reflect.get(host.context, "agent")
  if (isRecord(agentObj)) {
    Reflect.set(agentObj, "list", async () => ({
      data: [...agentMap.values()],
    }))
  }

  const modelObj = Reflect.get(host.context, "model")
  if (isRecord(modelObj)) {
    Reflect.set(modelObj, "list", async () => ({
      data: spec.models ?? [
        { providerID: "antigravity", id: "gemini-4-neon", enabled: true },
        { providerID: "devin", id: "swe-2-high", enabled: true },
        { providerID: "claude-acp", id: "claude-sonnet-4-6", enabled: true },
        { providerID: "cursor", id: "composer-1", enabled: true },
        { providerID: "github-copilot-acp", id: "gpt-5.4", enabled: true },
        { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
      ],
    }))
  }

  if (spec.subagent !== undefined) {
    await host.context.tool.transform((editor) => {
      const builtin = editor.get("subagent")
      if (builtin !== undefined) editor.add(builtin)
    })
  }

  const stop = await plugin.setup(host.context)
  cleanups.push(async () => {
    await stop?.()
  })

  const runPromptHook = async (
    sessionID: string,
    delivery: "steer" | "queue",
    text: string,
    metadata?: Record<string, unknown>,
  ): Promise<{ readonly delivery: string }> => {
    const hook = host.sessionHooks.find((entry) => entry.name === "prompt")
    if (hook === undefined) throw new Error("missing prompt hook")
    const event = {
      sessionID,
      delivery,
      prompt: { text },
      ...(metadata === undefined ? {} : { metadata }),
    }
    await hook.callback(event)
    return { delivery: event.delivery }
  }

  const runHarnessTurn = async (input: {
    readonly sessionID: string
    readonly messages: readonly MatrixMessageInput[]
    readonly headers?: Record<string, string>
    readonly delivery?: "steer" | "queue"
    readonly agent?: string
    readonly model?: MatrixModel
    readonly onStreamPart?: (part: LanguageModelV3StreamPart) => void
  }) => {
    const row = sessions.get(input.sessionID)
    const model = input.model ?? row?.model ?? { providerID: "devin", id: "swe-2-high" }
    const agent = input.agent ?? row?.agent ?? "build"
    const promptState = await runPromptHook(
      input.sessionID,
      input.delivery ?? "steer",
      input.messages.at(-1)?.text ?? "",
      { agent },
    )

    const driver = host.languages.get(model.providerID)
    if (driver === undefined) throw new Error(`missing language driver for ${model.providerID}`)

    const headers: Record<string, string> = { "x-opencode-session-id": input.sessionID, ...(input.headers ?? {}) }
    for (const hook of host.sessionHooks) {
      if (hook.name !== "model.request") continue
      if (isRecord(hook.options) && hook.options["providerID"] !== model.providerID) continue
      await hook.callback({ kind: "primary", model, headers })
    }

    const hookMessages = input.messages.map((msg) =>
      msg.role === "system"
        ? { id: msg.id, role: "system" as const, content: msg.text ?? "" }
        : {
            id: msg.id,
            role: msg.role,
            content: msg.parts !== undefined ? [...msg.parts] : [{ type: "text", text: msg.text ?? "" }],
            ...(msg.metadata === undefined ? {} : { metadata: msg.metadata }),
            ...(msg.agent === undefined ? {} : { agent: msg.agent }),
            ...(msg.summary === undefined ? {} : { summary: msg.summary }),
          },
    )

    const options: JSONObject = {}
    for (const hook of host.sessionHooks) {
      if (hook.name !== "context") continue
      if (isRecord(hook.options) && hook.options["providerID"] !== model.providerID) continue
      await hook.callback({
        sessionID: input.sessionID,
        options,
        messages: hookMessages,
        agent,
        model,
        system: [],
      })
    }

    const prompt: LanguageModelV3Message[] = []
    for (const msg of input.messages) {
      if (msg.role === "system") {
        prompt.push({ role: "system", content: msg.text ?? "" })
      } else if (msg.role === "user") {
        prompt.push({ role: "user", content: [{ type: "text", text: msg.text ?? "" }] })
      } else {
        prompt.push({ role: "assistant", content: [{ type: "text", text: msg.text ?? "" }] })
      }
    }

    const call: LanguageModelV3CallOptions = {
      prompt,
      headers,
      providerOptions: { [model.providerID]: options },
    }
    const result = await driver.doStream(call)
    const parts = await collectStream(result.stream, input.onStreamPart)
    return {
      delivery: promptState.delivery,
      parts,
      text: streamText(parts),
      errors: streamErrors(parts),
      headers,
      options,
    }
  }

  const runNativeContext = async (input: {
    readonly sessionID: string
    readonly model: MatrixModel
    readonly messages: readonly MatrixMessageInput[]
    readonly agent?: string
  }) => {
    const existing = sessions.get(input.sessionID)
    const agent = input.agent ?? existing?.agent ?? "build"
    sessions.set(input.sessionID, { ...existing, id: input.sessionID, agent, model: input.model })
    await runPromptHook(input.sessionID, "steer", input.messages.at(-1)?.text ?? "", { agent })
    await host.emitEvent({ type: "session.execution.started", data: { sessionID: input.sessionID } })
    const headers: Record<string, string> = {}
    const options: JSONObject = {}
    const messages = input.messages.map((msg) =>
      msg.role === "system"
        ? { id: msg.id, role: "system" as const, content: msg.text ?? "" }
        : {
            id: msg.id,
            role: msg.role,
            content: msg.parts !== undefined ? [...msg.parts] : [{ type: "text", text: msg.text ?? "" }],
            ...(msg.metadata === undefined ? {} : { metadata: msg.metadata }),
            ...(msg.agent === undefined ? {} : { agent: msg.agent }),
            ...(msg.summary === undefined ? {} : { summary: msg.summary }),
          },
    )
    const event = {
      sessionID: input.sessionID,
      agent,
      model: input.model,
      messages,
      options,
      tools: {},
      system: [],
    }
    for (const hook of host.sessionHooks) {
      if (hook.name === "model.request" && !isRecord(hook.options)) {
        await hook.callback({ kind: "primary", model: input.model, headers })
      }
    }
    for (const hook of host.sessionHooks) {
      if (hook.name === "context" && !isRecord(hook.options)) {
        await hook.callback(event)
      }
    }
    await host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: input.sessionID } })
    return { messages: event.messages, headers, options }
  }

  const runCompactionHook = async (input: {
    readonly sessionID: string
    readonly model: MatrixModel
    readonly messages?: ReadonlyArray<Record<string, unknown>>
    readonly agent?: string
  }) => {
    const event: {
      sessionID: string
      agent: string
      model: MatrixModel
      kind: string
      system: unknown[]
      messages: ReadonlyArray<Record<string, unknown>>
      options: Record<string, unknown>
      tools: Record<string, unknown>
      result?: Record<string, unknown>
    } = {
      sessionID: input.sessionID,
      agent: input.agent ?? "build",
      model: input.model,
      kind: "compaction",
      system: [],
      messages: input.messages ?? [],
      options: {},
      tools: {},
      result: undefined,
    }
    for (const hook of host.sessionHooks) {
      if (hook.name !== "compaction") continue
      if (isRecord(hook.options) && hook.options["providerID"] !== input.model.providerID) continue
      await hook.callback(event)
    }
    return event
  }

  const bindingOf = (sessionID: string): Record<string, unknown> | undefined => {
    const root = storage.map.get(`root-bindings/${sessionID}`)
    if (isRecord(root)) return root
    const child = storage.map.get(`bindings/${sessionID}`)
    return isRecord(child) ? child : undefined
  }

  return {
    directory,
    storage,
    sessions,
    listings,
    wirePaths,
    host,
    runPromptHook,
    runHarnessTurn,
    runNativeContext,
    runCompactionHook,
    bindingOf,
  }
}

describe("Continuity & Compaction Matrix A–D acceptance (R1–R5, ADR-016A/B/C, BUG-1..21, TRAP-1..2)", () => {
  test("MH-88: a committed steer interrupts a running Antigravity child and continues its binding", async () => {
    const matrix = await bootMatrixHost({
      envByHarness: { antigravity: { FAKE_ACP_SCENARIO: "jobs", FAKE_ACP_HOLD_MS: "3000" } },
    })
    const parentID = "ses_runningParent"
    const sessionID = "ses_runningReviewer"
    const model = { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" }
    matrix.sessions.set(parentID, { id: parentID, agent: "build", model })
    matrix.sessions.set(sessionID, { id: sessionID, parentID, agent: "reviewer-2", model })
    const first = { id: "msg_first", type: "user", text: "ND-HOLD" }
    const next = { id: "msg_steer", type: "user", text: "Check the revised diff" }
    matrix.listings.set(sessionID, [first])
    const entered = Promise.withResolvers<void>()
    const active = matrix.runHarnessTurn({
      sessionID, messages: [{ ...first, role: "user" }],
      onStreamPart(part) {
        if (part.type === "text-delta" && part.delta.includes("ND-HELD")) entered.resolve()
      },
    })
    await Promise.race([entered.promise, active.then((turn) => { throw new Error(turn.errors || "child settled before steer") })])
    const wire = matrix.wirePaths.antigravity
    const bound = matrix.bindingOf(sessionID)?.foreignSessionID
    expect(bound).toBeString()
    expect((await matrix.runPromptHook(sessionID, "steer", next.text, { agent: "reviewer-2" })).delivery).toBe("queue")
    expect(sentParams(wire, "session/cancel")).toHaveLength(0)
    matrix.host.emitEvent({
      type: "session.inbox.enqueued",
      data: { sessionID, inboxID: next.id, item: { type: "user", delivery: "queue", payload: { text: next.text } } },
    })
    await Bun.sleep(25)
    expect(sentParams(wire, "session/cancel")).toHaveLength(0)
    matrix.host.emitEvent({
      type: "session.inbox.delivery.changed",
      data: { sessionID, inboxID: next.id, delivery: "steer" },
    })
    const interrupted = await active
    expect(interrupted.errors).toBe("")
    expect(sentParams(wire, "session/cancel")).toHaveLength(1)
    const response = { id: "msg_partial", type: "assistant", text: interrupted.text }
    matrix.listings.set(sessionID, [first, response, next])
    const turn = await matrix.runHarnessTurn({
      sessionID, messages: [{ ...first, role: "user" }, { ...response, role: "assistant" }, { ...next, role: "user" }],
    })
    expect(turn.errors).toBe("")
    expect(sentParams(wire, "session/new")).toHaveLength(1)
    const prompts = sentParams(wire, "session/prompt")
    expect(prompts.map((request) => request.sessionId)).toEqual([bound, bound])
    expect(JSON.stringify(prompts[1]?.prompt)).toContain(next.text)
    expect(JSON.stringify(prompts[1]?.prompt)).not.toContain(first.text)
  }, MATRIX_TEST_TIMEOUT_MS)

  test(
    "Matrix A/D: 5-harness + OpenCode Native round-trip, dual (model, effort) switching, TRAP-1/2 replay hygiene, and BUG-4 cold rotate-fresh",
    async () => {
      const storage = hostStorage()
      const matrix = await bootMatrixHost({ storage })
      const rootID = "ses_matrix_root_5h"
      const listing: Array<Record<string, unknown>> = []
      const transcript: MatrixMessageInput[] = []

      const pushUser = (id: string, text: string) => {
        listing.push({ id, type: "user", text })
        matrix.listings.set(rootID, [...listing])
        transcript.push({ id, role: "user", text })
      }
      const pushAssistantParts = (id: string, parts: readonly LanguageModelV3StreamPart[]) => {
        const text = streamText(parts)
        listing.push({ id, type: "assistant", text })
        matrix.listings.set(rootID, [...listing])
        transcript.push({
          id,
          role: "assistant",
          text,
          parts: parts.flatMap((part): Array<Record<string, unknown>> => {
            if (part.type === "text-delta") return [{ type: "text", text: part.delta }]
            if (part.type === "tool-call") {
              return [{
                type: "tool-call",
                id: part.toolCallId,
                name: part.toolName,
                input: part.input,
                providerExecuted: true,
                ...(part.providerMetadata === undefined ? {} : { providerMetadata: part.providerMetadata }),
              }]
            }
            if (part.type === "tool-result") {
              return [{
                type: "tool-result",
                id: part.toolCallId,
                name: part.toolName,
                result: part.result,
                providerExecuted: true,
                ...(part.providerMetadata === undefined ? {} : { providerMetadata: part.providerMetadata }),
              }]
            }
            return []
          }),
        })
      }

      // 1. Root round-trip + dual (model, effort) switch on Antigravity (BUG-3, BUG-18).
      matrix.sessions.set(rootID, { id: rootID, agent: "build", model: { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" } })
      pushUser("msg_1", "agy root default")
      const t1 = await matrix.runHarnessTurn({ sessionID: rootID, messages: [...transcript] })
      expect(t1.errors).toBe("")
      const agySid = String(matrix.bindingOf(rootID)?.["foreignSessionID"])
      pushAssistantParts("msg_2", t1.parts)

      matrix.sessions.set(rootID, { id: rootID, agent: "build", model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "low" } })
      pushUser("msg_3", "agy dual switch")
      const t2 = await matrix.runHarnessTurn({ sessionID: rootID, messages: [...transcript] })
      expect(t2.errors).toBe("")
      pushAssistantParts("msg_4", t2.parts)

      matrix.sessions.set(rootID, { id: rootID, agent: "build", model: { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" } })
      pushUser("msg_5", "agy round-trip back")
      const t3 = await matrix.runHarnessTurn({ sessionID: rootID, messages: [...transcript] })
      expect(t3.errors).toBe("")
      expect(matrix.bindingOf(rootID)?.["foreignSessionID"]).toBe(agySid)
      expect(matrix.bindingOf(rootID)?.["turn"]).toBe(3)
      expect(sentParams(matrix.wirePaths.antigravity, "session/new")).toHaveLength(1)
      expect(sentParams(matrix.wirePaths.antigravity, "session/set_config_option")).toEqual([
        { sessionId: agySid, configId: "model", value: "gemini-4-hydrogen" },
        { sessionId: agySid, configId: "thinking_level", value: "low" },
        { sessionId: agySid, configId: "model", value: "gemini-3.8-flash" },
      ])
      pushAssistantParts("msg_6", t3.parts)

      // 2. Cross-harness hops through devin -> claude-acp -> cursor -> github-copilot (BUG-2).
      const foreignByHarness = new Map<string, string>([["antigravity", agySid]])
      const hops: ReadonlyArray<{ readonly harness: FiveHarnessId; readonly model: MatrixModel; readonly prompt: string }> = [
        { harness: "devin", model: { providerID: "devin", id: "swe-2-high", variant: "max" }, prompt: "hop devin" },
        { harness: "claude-acp", model: { providerID: "claude-acp", id: "claude-sonnet-4-6", variant: "high" }, prompt: "hop claude" },
        { harness: "cursor", model: { providerID: "cursor", id: "composer-1" }, prompt: "hop cursor" },
        { harness: "github-copilot", model: { providerID: "github-copilot-acp", id: "gpt-5.4" }, prompt: "hop copilot" },
      ]
      for (let i = 0; i < hops.length; i++) {
        const hop = hops[i]!
        matrix.sessions.set(rootID, { id: rootID, agent: "build", model: hop.model })
        const uId = `msg_hop_u_${i}`
        const aId = `msg_hop_a_${i}`
        pushUser(uId, hop.prompt)
        const turn = await matrix.runHarnessTurn({ sessionID: rootID, messages: [...transcript] })
        expect(turn.errors).toBe("")
        expect(turn.text).toContain("[switched] harness")
        expect(JSON.stringify(sentParams(matrix.wirePaths[hop.harness], "session/prompt").at(-1))).toContain(hop.prompt)
        const sid = String(matrix.bindingOf(rootID)?.["foreignSessionID"])
        for (const [prevHarness, prevSid] of foreignByHarness) {
          expect(sid).not.toBe(prevSid)
          expect(turn.text).not.toContain(prevSid)
          expect(JSON.stringify(sentParams(matrix.wirePaths[hop.harness], "session/prompt"))).not.toContain(prevSid)
          expect(storage.map.get(`switched-out/${rootID}/${prevHarness}/${prevSid}`)).toBeDefined()
        }
        foreignByHarness.set(hop.harness, sid)
        pushAssistantParts(aId, turn.parts)
      }

      // 3. OpenCode Native provider hops (openai/*, google/*, anthropic/*, opencode-go/*) + TRAP-1 real AI SDK v6 providerExecuted tool-call/tool-result stripping + TRAP-2 projection.
      const toolOnlyAssistantId = "msg_tool_only_trap1"
      const mixedAssistantId = "msg_mixed_trap1"
      transcript.push(
        {
          id: toolOnlyAssistantId,
          role: "assistant",
          parts: [
            {
              type: "tool-call",
              id: "tc_1",
              name: "read",
              input: { path: "README.md" },
              providerExecuted: true,
              providerMetadata: { "github-copilot-acp": { sig: "s1" } },
            },
            {
              type: "tool-result",
              id: "tc_1",
              name: "read",
              result: { type: "text", value: "readme body" },
              providerExecuted: true,
              providerMetadata: { "github-copilot-acp": { sig: "s1" } },
            },
          ],
        },
        {
          id: mixedAssistantId,
          role: "assistant",
          text: "kept native text",
          parts: [
            { type: "text", text: "kept native text" },
            {
              type: "tool-call",
              id: "tc_2",
              name: "bash",
              input: { command: "pwd" },
              providerExecuted: true,
              providerMetadata: { "github-copilot-acp": { sig: "s2" } },
            },
            {
              type: "tool-result",
              id: "tc_2",
              name: "bash",
              result: { type: "text", value: "/repo" },
              providerExecuted: true,
              providerMetadata: { "github-copilot-acp": { sig: "s2" } },
            },
          ],
        },
      )
      const nativeHops: ReadonlyArray<MatrixModel> = [
        { providerID: "openai", id: "gpt-6.2-sol" },
        { providerID: "google", id: "gemini-3.0" },
        { providerID: "anthropic", id: "claude-opus-5" },
        { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
      ]
      for (let i = 0; i < nativeHops.length; i++) {
        const nativeModel = nativeHops[i]!
        const uId = `msg_native_u_${i}`
        pushUser(uId, `native hop ${nativeModel.providerID}`)
        const nativeOut = await matrix.runNativeContext({
          sessionID: rootID,
          model: nativeModel,
          messages: [...transcript],
        })
        // TRAP-1 / ADR-20A: providerExecuted tool-call/tool-result parts are stripped across provider switch
        // and replaced with a concise plain-text [Prior tool activity: ...] summary with zero empty assistant turns.
        const toolOnlyOut = nativeOut.messages.find((msg) => msg["id"] === toolOnlyAssistantId)
        expect(toolOnlyOut?.["content"]).toEqual([
          { type: "text", text: expect.stringContaining("[Prior tool activity:") },
        ])
        const mixedOut = nativeOut.messages.find((msg) => msg["id"] === mixedAssistantId)
        expect(mixedOut?.["content"]).toEqual([
          { type: "text", text: "kept native text" },
          { type: "text", text: expect.stringContaining("[Prior tool activity:") },
        ])
        for (const [, prevSid] of foreignByHarness) {
          expect(JSON.stringify(nativeOut.messages)).not.toContain(prevSid)
        }
        const aId = `msg_native_a_${i}`
        const replyText = `native answer from ${nativeModel.providerID}`
        listing.push({ id: aId, type: "assistant", text: replyText })
        matrix.listings.set(rootID, [...listing])
        transcript.push({ id: aId, role: "assistant", text: replyText })
      }
      const compactedTrap1 = await matrix.runCompactionHook({
        sessionID: rootID,
        model: { providerID: "openai", id: "gpt-6.2-sol" },
        messages: [
          { id: "mc_u", role: "user", content: [{ type: "text", text: "compact native" }] },
          {
            id: toolOnlyAssistantId,
            role: "assistant",
            content: [
              { type: "tool-call", id: "tc_1", name: "read", input: { path: "README.md" }, providerExecuted: true, providerMetadata: { "github-copilot-acp": { sig: "s1" } } },
              { type: "tool-result", id: "tc_1", name: "read", result: { type: "text", value: "readme body" }, providerExecuted: true, providerMetadata: { "github-copilot-acp": { sig: "s1" } } },
            ],
          },
          {
            id: mixedAssistantId,
            role: "assistant",
            content: [
              { type: "text", text: "kept native text" },
              { type: "tool-call", id: "tc_2", name: "bash", input: { command: "pwd" }, providerExecuted: true, providerMetadata: { "github-copilot-acp": { sig: "s2" } } },
              { type: "tool-result", id: "tc_2", name: "bash", result: { type: "text", value: "/repo" }, providerExecuted: true, providerMetadata: { "github-copilot-acp": { sig: "s2" } } },
            ],
          },
        ],
      })
      expect(compactedTrap1.messages.map((msg) => msg["id"])).toEqual(["mc_u", toolOnlyAssistantId, mixedAssistantId])
      expect(compactedTrap1.messages[1]?.["content"]).toEqual([
        { type: "text", text: expect.stringContaining("[Prior tool activity:") },
      ])
      expect(compactedTrap1.messages[2]?.["content"]).toEqual([
        { type: "text", text: "kept native text" },
        { type: "text", text: expect.stringContaining("[Prior tool activity:") },
      ])
      // Remove synthetic tool-only/mixed TRAP-1 rows before returning to ACP harnesses so transcript mirrors durable host listing.
      const cleanTranscript = transcript.filter((msg) => msg.id !== toolOnlyAssistantId && msg.id !== mixedAssistantId)

      // 3b. BUG-2 native eviction proof: prompt hook + session.execution.* evicted github-copilot's warm session cache without losing root-bindings/<rootID>.
      const copilotSid = foreignByHarness.get("github-copilot")
      expect(sentParams(matrix.wirePaths["github-copilot"], "session/load")).toHaveLength(0)
      matrix.sessions.set(rootID, { id: rootID, agent: "build", model: { providerID: "github-copilot-acp", id: "gpt-5.4" } })
      const reattachCopilotUser = "msg_reattach_copilot_after_native"
      listing.push({ id: reattachCopilotUser, type: "user", text: "reattach copilot after native eviction" })
      matrix.listings.set(rootID, [...listing])
      cleanTranscript.push({ id: reattachCopilotUser, role: "user", text: "reattach copilot after native eviction" })
      const reattachedCopilot = await matrix.runHarnessTurn({ sessionID: rootID, messages: [...cleanTranscript] })
      expect(reattachedCopilot.errors).toBe("")
      expect(sentParams(matrix.wirePaths["github-copilot"], "session/load")).toEqual([
        expect.objectContaining({ sessionId: copilotSid }),
      ])
      expect(sentParams(matrix.wirePaths["github-copilot"], "session/new")).toHaveLength(1)
      expect(matrix.bindingOf(rootID)?.["foreignSessionID"]).toBe(copilotSid)
      const reattachCopilotAssistant = "msg_reattach_copilot_after_native_a"
      listing.push({ id: reattachCopilotAssistant, type: "assistant", text: streamText(reattachedCopilot.parts) })
      matrix.listings.set(rootID, [...listing])
      cleanTranscript.push({ id: reattachCopilotAssistant, role: "assistant", text: streamText(reattachedCopilot.parts) })

      // 4. Return to devin after native hops -> carries native answers cleanly, switches back from github-copilot.
      matrix.sessions.set(rootID, { id: rootID, agent: "build", model: { providerID: "devin", id: "swe-2-high", variant: "max" } })
      const returnUser = "msg_return_devin"
      listing.push({ id: returnUser, type: "user", text: "back to devin" })
      matrix.listings.set(rootID, [...listing])
      cleanTranscript.push({ id: returnUser, role: "user", text: "back to devin" })
      const returned = await matrix.runHarnessTurn({ sessionID: rootID, messages: cleanTranscript })
      expect(returned.errors).toBe("")
      expect(JSON.stringify(sentParams(matrix.wirePaths.devin, "session/prompt").at(-1))).toContain("native answer from opencode-go")
      expect(matrix.bindingOf(rootID)?.["harness"]).toBe("devin")
      const devinSidBeforeCold = String(matrix.bindingOf(rootID)?.["foreignSessionID"])
      const returnReplyId = "msg_return_devin_a"
      listing.push({ id: returnReplyId, type: "assistant", text: streamText(returned.parts) })
      matrix.listings.set(rootID, [...listing])
      cleanTranscript.push({ id: returnReplyId, role: "assistant", text: streamText(returned.parts) })

      // 5. Cold restart + BUG-4 direct rotate-fresh when switching model + effort (swe-2-high#max -> adaptive#medium).
      await cleanups.splice(0).reduce((acc, fn) => acc.then(fn), Promise.resolve())
      const coldMatrix = await bootMatrixHost({ storage })
      const coldPromptId = "msg_cold_switch_u"
      listing.push({ id: coldPromptId, type: "user", text: "cold switch adaptive medium" })
      coldMatrix.listings.set(rootID, [...listing])
      coldMatrix.sessions.set(rootID, { id: rootID, agent: "build", model: { providerID: "devin", id: "adaptive", variant: "medium" } })
      const coldTurn = await coldMatrix.runHarnessTurn({
        sessionID: rootID,
        messages: [...cleanTranscript, { id: coldPromptId, role: "user", text: "cold switch adaptive medium" }],
      })
      expect(coldTurn.errors).toBe("")
      expect(sentParams(coldMatrix.wirePaths.devin, "session/load")).toHaveLength(0)
      expect(sentParams(coldMatrix.wirePaths.devin, "session/new")).toHaveLength(1)
      expect(coldMatrix.bindingOf(rootID)?.["foreignSessionID"]).not.toBe(devinSidBeforeCold)
      expect(coldMatrix.bindingOf(rootID)?.["currentTransportRef"]).toBe("adaptive#medium")
      expect(storage.map.get(`switched-out/${rootID}/devin/${devinSidBeforeCold}`)).toBeDefined()
    },
    MATRIX_TEST_TIMEOUT_MS,
  )

  test(
    "Matrix A/D: BUG-5 mint -32602 refusal, BUG-7 mode equivalence (plan <-> ultra/orchestrator), and BUG-1 / ADR-016B busy prompt downgrade",
    async () => {
      // 1. BUG-5: Cursor -32602 on configId="model" during mint refuses before session/prompt.
      const cursorMatrix = await bootMatrixHost({
        envByHarness: { cursor: { FAKE_ACP_REJECT_CONFIG: "model" } },
      })
      cursorMatrix.sessions.set("ses_cursor_rej", {
        id: "ses_cursor_rej",
        agent: "build",
        model: { providerID: "cursor", id: "composer-1-5" },
      })
      cursorMatrix.listings.set("ses_cursor_rej", [{ id: "m1", type: "user", text: "fail model set" }])
      const rejTurn = await cursorMatrix.runHarnessTurn({
        sessionID: "ses_cursor_rej",
        messages: [{ id: "m1", role: "user", text: "fail model set" }],
      })
      expect(rejTurn.errors).not.toBe("")
      expect(sentParams(cursorMatrix.wirePaths.cursor, "session/prompt")).toHaveLength(0)

      // 2. BUG-7: generalized primary execute equivalence (build <-> ultra <-> orchestrator) keeps ONE trajectory across devin.
      const devinMatrix = await bootMatrixHost()
      const eqSession = "ses_mode_equiv"
      devinMatrix.sessions.set(eqSession, { id: eqSession, agent: "build", model: { providerID: "devin", id: "swe-2-high", variant: "high" } })
      devinMatrix.listings.set(eqSession, [{ id: "m1", type: "user", text: "build step" }])
      const eq1 = await devinMatrix.runHarnessTurn({ sessionID: eqSession, agent: "build", messages: [{ id: "m1", role: "user", text: "build step" }] })
      expect(eq1.errors).toBe("")
      const eqSid = String(devinMatrix.bindingOf(eqSession)?.["foreignSessionID"])

      devinMatrix.sessions.set(eqSession, { id: eqSession, agent: "ultra", model: { providerID: "devin", id: "swe-2-high", variant: "high" } })
      devinMatrix.listings.set(eqSession, [
        { id: "m1", type: "user", text: "build step" },
        { id: "m1a", type: "assistant", text: eq1.text },
        { id: "m2", type: "user", text: "ultra step" },
      ])
      const eq2 = await devinMatrix.runHarnessTurn({
        sessionID: eqSession,
        agent: "ultra",
        messages: [
          { id: "m1", role: "user", text: "build step" },
          { id: "m1a", role: "assistant", text: eq1.text },
          { id: "m2", role: "user", text: "ultra step" },
        ],
      })
      expect(eq2.errors).toBe("")
      expect(devinMatrix.bindingOf(eqSession)?.["foreignSessionID"]).toBe(eqSid)
      devinMatrix.sessions.set(eqSession, { id: eqSession, agent: "plan", model: { providerID: "devin", id: "swe-2-high", variant: "high" } })
      devinMatrix.listings.set(eqSession, [
        { id: "m1", type: "user", text: "build step" },
        { id: "m1a", type: "assistant", text: eq1.text },
        { id: "m2", type: "user", text: "ultra step" },
        { id: "m2a", type: "assistant", text: eq2.text },
        { id: "m3", type: "user", text: "plan step" },
      ])
      const eq3 = await devinMatrix.runHarnessTurn({
        sessionID: eqSession,
        agent: "plan",
        messages: [
          { id: "m1", role: "user", text: "build step" },
          { id: "m1a", role: "assistant", text: eq1.text },
          { id: "m2", role: "user", text: "ultra step" },
          { id: "m2a", role: "assistant", text: eq2.text },
          { id: "m3", role: "user", text: "plan step" },
        ],
      })
      expect(eq3.errors).toBe("")
      expect(devinMatrix.bindingOf(eqSession)?.["foreignSessionID"]).toBe(eqSid)
      expect(sentParams(devinMatrix.wirePaths.devin, "session/new")).toHaveLength(1)
      expect(sentParams(devinMatrix.wirePaths.devin, "session/set_mode").map((p) => p["modeId"])).toContain("plan")

      // 3. BUG-1 / ADR-016B: active in-flight turn downgrades diverging steer -> queue cleanly with zero exceptions & zero session/cancel.
      const busyDir = makeTempDir("matrix-busy-")
      const busyEntered = Promise.withResolvers<void>()
      const busyMatrix = await bootMatrixHost({
        directory: busyDir,
        envByHarness: {
          devin: {
            FAKE_ACP_SCENARIO: "jobs",
            FAKE_ACP_HOLD_MS: "500",
          },
        },
      })
      const busyID = "ses_busy_adr016b"
      busyMatrix.sessions.set(busyID, { id: busyID, agent: "build", model: { providerID: "devin", id: "swe-2-high", variant: "max" } })
      busyMatrix.listings.set(busyID, [{ id: "m_busy_1", type: "user", text: "ND-HOLD" }])
      const inFlightPromise = busyMatrix.runHarnessTurn({
        sessionID: busyID,
        messages: [{ id: "m_busy_1", role: "user", text: "ND-HOLD" }],
        onStreamPart: (part) => {
          if (part.type === "tool-call" || (part.type === "text-delta" && part.delta.includes("ND-HELD"))) {
            busyEntered.resolve()
          }
        },
      })

      // Deterministic barrier latch: wait until the held turn emits its first live stream part.
      await busyEntered.promise
      expect(sentMethods(busyMatrix.wirePaths.devin)).toContain("session/prompt")

      // Diverging model/variant during active turn downgrades delivery to "queue" without throwing or cancelling.
      busyMatrix.sessions.set(busyID, { id: busyID, agent: "build", model: { providerID: "devin", id: "adaptive", variant: "medium" } })
      const steerRes = await busyMatrix.runPromptHook(busyID, "steer", "mid-turn switch", { agent: "build" })
      expect(steerRes.delivery).toBe("queue")
      expect(sentParams(busyMatrix.wirePaths.devin, "session/cancel")).toHaveLength(0)

      const finishedBusy = await inFlightPromise
      expect(finishedBusy.errors).toBe("")
    },
    MATRIX_TEST_TIMEOUT_MS,
  )

  test(
    "Matrix B: ADR-016A in-place /compact vs unsynced compaction rotation (BUG-8/9/10/20/21, TRAP-2) and history replay (BUG-11, BUG-19)",
    async () => {
      const storage = hostStorage()
      const matrix = await bootMatrixHost({
        storage,
        envByHarness: {
          devin: { FAKE_ACP_NATIVE_COMPACT: "1" },
        },
      })
      const sessionID = "ses_matrix_b_compact"
      matrix.sessions.set(sessionID, { id: sessionID, agent: "build", model: { providerID: "devin", id: "swe-2-high", variant: "max" } })
      matrix.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "turn one" }])

      const t1 = await matrix.runHarnessTurn({
        sessionID,
        messages: [{ id: "msg_1", role: "user", text: "turn one" }],
      })
      expect(t1.errors).toBe("")
      const foreign1 = String(matrix.bindingOf(sessionID)?.["foreignSessionID"])

      // 1. In-place /compact (even invoked as agent: "compaction") stamps stewardCompaction, supportsCompact: true, and never switches currentModeAgent to "compaction" (BUG-8, BUG-21).
      const cmp = await matrix.runCompactionHook({
        sessionID,
        agent: "compaction",
        model: { providerID: "devin", id: "swe-2-high", variant: "max" },
        messages: [{ role: "user", content: [{ type: "text", text: "turn one" }] }],
      })
      expect(cmp.result).toMatchObject({
        metadata: {
          source: "native-delegation",
          fold: "foreign-synced",
          foreignSessionID: foreign1,
          stewardCompaction: { mode: "in-place", harness: "devin", foreignSessionID: foreign1 },
        },
      })
      expect(matrix.bindingOf(sessionID)?.["foreignAck"]).toEqual({ turn: 1, stopReason: "compacted" })
      expect(matrix.bindingOf(sessionID)?.["supportsCompact"]).toBe(true)

      // 2. Post-synced-compaction continuation stays IN PLACE (stamps lastSyncedBarrierID on first post-compaction context hook).
      matrix.listings.set(sessionID, [
        { id: "msg_1", type: "user", text: "turn one" },
        {
          id: "msg_cmp_synced",
          type: "compaction",
          status: "completed",
          summary: "Native ACP compaction summary",
          metadata: { stewardCompaction: { mode: "in-place", harness: "devin", foreignSessionID: foreign1 } },
        },
        { id: "msg_2", type: "user", text: "post synced compact" },
      ])
      const t2 = await matrix.runHarnessTurn({
        sessionID,
        messages: [
          { id: "msg_1", role: "user", text: "turn one" },
          {
            id: "msg_cmp_synced",
            role: "assistant",
            text: "Native ACP compaction summary",
            summary: true,
            metadata: { stewardCompaction: { mode: "in-place", harness: "devin", foreignSessionID: foreign1 } },
          },
          { id: "msg_2", role: "user", text: "post synced compact" },
        ],
      })
      expect(t2.errors).toBe("")
      expect(matrix.bindingOf(sessionID)?.["foreignSessionID"]).toBe(foreign1)
      expect(matrix.bindingOf(sessionID)?.["lastSyncedBarrierID"]).toBe("msg_cmp_synced")
      expect(sentParams(matrix.wirePaths.devin, "session/new")).toHaveLength(1)

      // 3. Unsynced native compaction barrier (TRAP-2 summary:"" + native.messages) triggers ADR-016A rotate-fresh (BUG-8 agent:"compaction" ignored, BUG-9 zero pendingCompaction).
      // Mirror OpenCode 2.4.5 SessionHistory.load("latest"): ctx.session.context() stops at the native compaction barrier,
      // while event.messages still carries pre-compaction rows missing from infoById.
      expect([...storage.map.keys()].some((k) => k.includes("pendingCompaction"))).toBe(false)
      matrix.listings.set(sessionID, [
        {
          id: "msg_cmp_unsynced",
          type: "compaction",
          status: "completed",
          summary: "",
          native: {
            messages: [{ role: "assistant", content: [{ type: "text", text: "Unsynced host summary text." }] }],
          },
        },
        { id: "msg_3", type: "user", text: "after unsynced compact" },
      ])
      const t3 = await matrix.runHarnessTurn({
        sessionID,
        agent: "build",
        messages: [
          { id: "msg_1", role: "user", text: "turn one" },
          { id: "msg_2", role: "user", text: "post synced compact" },
          { id: "msg_2a", role: "assistant", text: t2.text },
          { id: "msg_cmp_unsynced", role: "assistant", text: "Unsynced host summary text.", summary: true, agent: "compaction" },
          { id: "msg_3", role: "user", text: "after unsynced compact" },
        ],
      })
      expect(t3.errors).toBe("")
      const foreign2 = String(matrix.bindingOf(sessionID)?.["foreignSessionID"])
      expect(foreign2).not.toBe(foreign1)
      expect(matrix.bindingOf(sessionID)?.["lastSyncedBarrierID"]).toBe("msg_cmp_unsynced")
      expect(matrix.bindingOf(sessionID)?.["currentModeAgent"]).toBe("build")
      expect(sentParams(matrix.wirePaths.devin, "session/new")).toHaveLength(2)
      const seedPrompt = JSON.stringify(sentParams(matrix.wirePaths.devin, "session/prompt").at(-1))
      expect(seedPrompt).toContain("Unsynced host summary text.")
      expect(seedPrompt).toContain("after unsynced compact")
      expect([...storage.map.keys()].some((k) => k.includes("pendingCompaction"))).toBe(false)

      // 4. BUG-11 & BUG-19: empty completed content: [], error tool, running tool, and real type: "shell" replay cleanly without poisoning.
      matrix.listings.set(sessionID, [
        {
          id: "msg_cmp_unsynced",
          type: "compaction",
          status: "completed",
          summary: "",
          native: {
            messages: [{ role: "assistant", content: [{ type: "text", text: "Unsynced host summary text." }] }],
          },
        },
        { id: "msg_3", type: "user", text: "after unsynced compact" },
        { id: "msg_3a", type: "assistant", text: t3.text },
        { id: "msg_4", type: "user", text: "missed user 1" },
        { id: "msg_6", type: "shell", command: "git status", status: "exited", output: { output: "clean" } },
        {
          id: "msg_5",
          type: "assistant",
          finish: "end-turn",
          content: [
            { type: "text", text: "missed assistant" },
            { type: "tool", id: "t_empty", name: "bash", state: { status: "completed", input: { command: "true" }, content: [] } },
            { type: "tool", id: "t_err", name: "read", state: { status: "error", input: { path: "missing" }, error: "ENOENT" } },
            { type: "tool", id: "t_running", name: "read", state: { status: "running", input: { path: "README.md" } } },
          ],
        },
        { id: "msg_7", type: "user", text: "after shell" },
      ])
      const t4 = await matrix.runHarnessTurn({
        sessionID,
        messages: [
          { id: "msg_cmp_unsynced", role: "assistant", text: "Unsynced host summary text.", summary: true },
          { id: "msg_3", role: "user", text: "after unsynced compact" },
          { id: "msg_3a", role: "assistant", text: t3.text },
          { id: "msg_4", role: "user", text: "missed user 1" },
          {
            id: "msg_5",
            role: "assistant",
            text: "missed assistant",
            parts: [
              { type: "text", text: "missed assistant" },
              { type: "tool", callID: "t_empty", tool: "bash", state: { status: "completed", input: { command: "true" }, content: [] } },
              { type: "tool", callID: "t_err", tool: "read", state: { status: "error", input: { path: "missing" }, error: "ENOENT" } },
              { type: "tool", callID: "t_running", tool: "read", state: { status: "running", input: { path: "README.md" } } },
            ],
          },
          { id: "msg_7", role: "user", text: "after shell" },
        ],
      })
      expect(t4.errors).toBe("")
      const lastPromptJson = JSON.stringify(sentParams(matrix.wirePaths.devin, "session/prompt").at(-1))
      expect(lastPromptJson).toContain("missed user 1")
      expect(lastPromptJson).toContain("missed assistant")
      expect(lastPromptJson).toContain("[completed with empty output]")
      expect(lastPromptJson).toContain("[tool error: ENOENT]")
      expect(lastPromptJson).toContain("[tool interrupted before completion]")
      expect(lastPromptJson).toContain("git status")
      expect(lastPromptJson).toContain("clean")
      expect(lastPromptJson).toContain("after shell")
    },
    MATRIX_TEST_TIMEOUT_MS,
  )

  test(
    "Matrix C: ses_fsub* lifecycle (BUG-12/13), ADR-016C child role narrowing/broadening, BUG-14..17",
    async () => {
      const storage = hostStorage()
      const subagentInvocations: Array<Record<string, unknown>> = []
      const matrix = await bootMatrixHost({
        storage,
        envByHarness: {
          "claude-acp": { FAKE_ACP_SUBAGENTS: "1" },
          antigravity: {
            FAKE_ACP_INIT_CAPS: JSON.stringify({ loadSession: true, mcpCapabilities: { http: false } }),
            FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({
              capability: "delegate",
              target: { agent: "explore" },
              prompt: "inspect subagent target",
            }),
          },
        },
        subagent: async (input) => {
          if (isRecord(input)) subagentInvocations.push(input)
          return {
            content: '<subagent sessionID="ses_matrix_child_1" state="completed">\nchild report\n</subagent>',
            output: { sessionID: "ses_matrix_child_1", status: "completed", output: "child report" },
            metadata: { sessionID: "ses_matrix_child_1", status: "completed" },
          }
        },
      })

      // 1. BUG-12 & BUG-13: claude-acp spawns foreign-observed-child (ses_fsub*), pre-promotion parent notices stay silent,
      // compaction ignores it, foreignResume promotes it, and post-promotion <background-result> wakes parent via promotedChildIDs.
      const claudeParent = "ses_matrix_claude_parent"
      matrix.sessions.set(claudeParent, {
        id: claudeParent,
        agent: "build",
        model: { providerID: "claude-acp", id: "claude-sonnet-4-6", variant: "high" },
      })
      matrix.listings.set(claudeParent, [{ id: "mc1", type: "user", text: "spawn child" }])
      const claudeTurn = await matrix.runHarnessTurn({
        sessionID: claudeParent,
        messages: [{ id: "mc1", role: "user", text: "spawn child" }],
      })
      expect(claudeTurn.errors).toBe("")
      const claudeParentForeignSid = String(matrix.bindingOf(claudeParent)?.["foreignSessionID"])
      const parentPrompts = () =>
        sentParams(matrix.wirePaths["claude-acp"], "session/prompt").filter(
          (params) => params["sessionId"] === claudeParentForeignSid,
        )
      const fsubID = "ses_fsub0123456789abcdef0123"
      await storage.set(`bindings/${fsubID}`, {
        version: 1,
        harness: "claude-acp",
        childSessionID: fsubID,
        foreignSessionID: claudeParentForeignSid,
        turn: 1,
        phase: "acknowledged",
        digest: "fsub-d1",
        foreignAck: { turn: 1, stopReason: "end_turn" },
        consumedInputs: ["mc_seed"],
        foreignExecuted: true,
        foreignSubagent: {
          parentSessionID: claudeParent,
          toolCallId: "sub-1",
          foreignSessionId: "sub-1",
          replayPromptId: "mc_seed",
          status: "idle",
        },
      })
      matrix.sessions.set(fsubID, {
        id: fsubID,
        parentID: claudeParent,
        agent: "general",
        model: { providerID: "claude-acp", id: "claude-sonnet-4-6", variant: "high" },
      })
      const fsubWakeNotice = `<background-result kind="subagent" sessionID="${fsubID}" state="completed">promoted fsub wake</background-result>`
      const fsubNoticeMeta = { source: "subagent", childID: fsubID, state: "completed" }
      matrix.listings.set(claudeParent, [
        { id: "mc1", type: "user", text: "spawn child" },
        { id: "mc1a", type: "assistant", text: claudeTurn.text },
        { id: "mc_fsub_wake", type: "synthetic", text: fsubWakeNotice, metadata: fsubNoticeMeta },
      ])
      const promptsBeforePromotion = parentPrompts().length
      const prePromotionWake = await matrix.runHarnessTurn({
        sessionID: claudeParent,
        messages: [
          { id: "mc1", role: "user", text: "spawn child" },
          { id: "mc1a", role: "assistant", text: claudeTurn.text },
          { id: "mc_fsub_wake", role: "user", text: fsubWakeNotice, metadata: fsubNoticeMeta },
        ],
      })
      expect(prePromotionWake.errors).toBe("")
      expect(prePromotionWake.text).toBe("")
      expect(parentPrompts()).toHaveLength(promptsBeforePromotion)

      // BUG-12: compaction hook skips foreign-observed-child without running /compact on parent's trajectory.
      const fsubCompact = await matrix.runCompactionHook({
        sessionID: fsubID,
        model: { providerID: "claude-acp", id: "claude-sonnet-4-6", variant: "high" },
      })
      expect(fsubCompact.result).toBeUndefined()

      // BUG-13: continuing idle ses_fsub* promotes it to an owned-trajectory with fresh foreignSessionID.
      matrix.listings.set(fsubID, [
        { id: "mc_seed", type: "user", text: "seed task" },
        { id: "mc_follow", type: "user", text: "follow up fsub" },
      ])
      const promotedTurn = await matrix.runHarnessTurn({
        sessionID: fsubID,
        agent: "general",
        messages: [
          { id: "mc_seed", role: "user", text: "seed task" },
          { id: "mc_follow", role: "user", text: "follow up fsub" },
        ],
      })
      expect(promotedTurn.errors).toBe("")
      expect(matrix.bindingOf(fsubID)?.["kind"]).toBe("owned-trajectory")
      expect(matrix.bindingOf(fsubID)?.["foreignExecuted"]).not.toBe(true)

      // Post-promotion parent <background-result> wake delivers via promotedChildIDs.
      const postPromotionWake = await matrix.runHarnessTurn({
        sessionID: claudeParent,
        messages: [
          { id: "mc1", role: "user", text: "spawn child" },
          { id: "mc1a", role: "assistant", text: claudeTurn.text },
          { id: "mc_fsub_wake", role: "user", text: fsubWakeNotice, metadata: fsubNoticeMeta },
        ],
      })
      expect(postPromotionWake.errors).toBe("")
      expect(parentPrompts()).toHaveLength(promptsBeforePromotion + 1)
      expect(JSON.stringify(parentPrompts().at(-1))).toContain("promoted fsub wake")

      // 2. ADR-016C: covered cross-agent role tightening rotates fresh, while broadening refuses fail-closed.
      const roleChild = "ses_matrix_role_child"
      const roleParent = "ses_matrix_role_parent"
      matrix.sessions.set(roleParent, {
        id: roleParent,
        agent: "build",
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      matrix.sessions.set(roleChild, {
        id: roleChild,
        parentID: roleParent,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high", variant: "max" },
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      matrix.listings.set(roleChild, [{ id: "mr1", type: "user", text: "start unrestricted" }])
      const r1 = await matrix.runHarnessTurn({
        sessionID: roleChild,
        agent: "build",
        messages: [{ id: "mr1", role: "user", text: "start unrestricted" }],
      })
      expect(r1.errors).toBe("")
      const roleSid1 = String(matrix.bindingOf(roleChild)?.["foreignSessionID"])

      // Covered cross-agent tightening (build -> explore denying subagent): rotates to fresh trajectory.
      matrix.sessions.set(roleChild, {
        id: roleChild,
        parentID: roleParent,
        agent: "explore",
        model: { providerID: "devin", id: "swe-2-high", variant: "max" },
        permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "subagent", resource: "*", effect: "deny" }],
      })
      matrix.listings.set(roleChild, [
        { id: "mr1", type: "user", text: "start unrestricted" },
        { id: "mr1a", type: "assistant", text: r1.text },
        { id: "mr2", type: "user", text: "tighten to explore" },
      ])
      const r2 = await matrix.runHarnessTurn({
        sessionID: roleChild,
        agent: "explore",
        messages: [
          { id: "mr1", role: "user", text: "start unrestricted" },
          { id: "mr1a", role: "assistant", text: r1.text },
          { id: "mr2", role: "user", text: "tighten to explore" },
        ],
      })
      expect(r2.errors).toBe("")
      const roleSid2 = String(matrix.bindingOf(roleChild)?.["foreignSessionID"])
      expect(roleSid2).not.toBe(roleSid1)

      // Broadening (explore -> build) MUST refuse fail-closed as role-broadened.
      matrix.sessions.set(roleChild, {
        id: roleChild,
        parentID: roleParent,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high", variant: "max" },
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      matrix.listings.set(roleChild, [
        { id: "mr1", type: "user", text: "start unrestricted" },
        { id: "mr1a", type: "assistant", text: r1.text },
        { id: "mr2", type: "user", text: "tighten to explore" },
        { id: "mr2a", type: "assistant", text: r2.text },
        { id: "mr3", type: "user", text: "broaden back" },
      ])
      const r3 = await matrix.runHarnessTurn({
        sessionID: roleChild,
        agent: "build",
        messages: [
          { id: "mr1", role: "user", text: "start unrestricted" },
          { id: "mr1a", role: "assistant", text: r1.text },
          { id: "mr2", role: "user", text: "tighten to explore" },
          { id: "mr2a", role: "assistant", text: r2.text },
          { id: "mr3", role: "user", text: "broaden back" },
        ],
      })
      expect(r3.errors).toContain("broadens restrictions")
      expect(matrix.bindingOf(roleChild)?.["foreignSessionID"]).toBe(roleSid2)

      // 3. BUG-15 & BUG-16 & BUG-17: Antigravity with mcpCapabilities.http: false emits hivemind-bridge fence -> subagent execute.before guard passes & runs tool.
      const agyBridgeRoot = "ses_matrix_agy_bridge"
      matrix.sessions.set(agyBridgeRoot, {
        id: agyBridgeRoot,
        agent: "build",
        model: { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" },
      })
      matrix.listings.set(agyBridgeRoot, [{ id: "mb1", type: "user", text: "delegate via bridge" }])
      const bridgeTurn = await matrix.runHarnessTurn({
        sessionID: agyBridgeRoot,
        messages: [{ id: "mb1", role: "user", text: "delegate via bridge" }],
      })
      expect(bridgeTurn.errors).toBe("")
      const bridgeCall = bridgeTurn.parts.find((part) => part.type === "tool-call" && part.toolName === "subagent")
      expect(bridgeCall).toBeDefined()
      if (bridgeCall?.type === "tool-call") {
        const event = {
          tool: "subagent",
          input: JSON.parse(bridgeCall.input),
          codemode: false,
          sessionID: agyBridgeRoot,
          agent: "build",
          messageID: "msg_parent_b",
          id: bridgeCall.toolCallId,
        }
        for (const hook of hostDoubleCalls(matrix.host.context).hooks) {
          if (hook.surface === "tool" && hook.name === "execute.before") {
            await hook.callback(event)
          }
        }
        const toolRecord = matrix.host.tools.get("subagent")
        expect(toolRecord).toBeDefined()
        if (toolRecord !== undefined) {
          const out = await toolRecord.execute(event.input, {
            sessionID: agyBridgeRoot,
            signal: new AbortController().signal,
            agent: "build",
          })
          expect(out.content).toContain("child report")
          expect(subagentInvocations.length).toBeGreaterThanOrEqual(1)
        }
      }
    },
    MATRIX_TEST_TIMEOUT_MS,
  )

  test(
    "Matrix A-dual: claude-acp warm dual (model, effort) switch across distinct per-model thinking choices (Shard C [M])",
    async () => {
      const storage = hostStorage()
      const dir = makeTempDir("matrix-claude-dual-")
      const claudeDualConfig = join(dir, "claude-dual-config.json")
      writeFileSync(
        claudeDualConfig,
        JSON.stringify([
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "acceptEdits",
            options: [
              { value: "default", name: "Default" },
              { value: "acceptEdits", name: "Accept Edits" },
              { value: "plan", name: "Plan" },
            ],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "claude-sonnet-4-6",
            options: [
              { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
              { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
            ],
          },
          {
            id: "thought_level",
            name: "Thought Level",
            category: "thought_level",
            type: "select",
            currentValue: "low",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
            ],
          },
        ]),
      )
      const matrix = await bootMatrixHost({
        storage,
        directory: dir,
        envByHarness: {
          "claude-acp": {
            FAKE_ACP_CONFIG: claudeDualConfig,
            FAKE_ACP_MODEL_THINKING: JSON.stringify({
              "claude-sonnet-4-6": {
                optionId: "thought_level",
                currentValue: "low",
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                ],
              },
              "claude-opus-4-6": {
                optionId: "thought_level",
                currentValue: "high",
                options: [
                  { value: "high", name: "High" },
                  { value: "max", name: "Max" },
                ],
              },
            }),
          },
        },
      })
      const sessionID = "ses_matrix_claude_dual"
      const listing: Array<Record<string, unknown>> = []
      const transcript: MatrixMessageInput[] = []

      matrix.sessions.set(sessionID, {
        id: sessionID,
        agent: "build",
        model: { providerID: "claude-acp", id: "claude-sonnet-4-6", variant: "low" },
      })
      listing.push({ id: "md1", type: "user", text: "claude M1 low" })
      matrix.listings.set(sessionID, [...listing])
      transcript.push({ id: "md1", role: "user", text: "claude M1 low" })
      const t1 = await matrix.runHarnessTurn({ sessionID, messages: [...transcript] })
      expect(t1.errors).toBe("")
      const claudeSid = String(matrix.bindingOf(sessionID)?.["foreignSessionID"])
      expect(matrix.bindingOf(sessionID)?.["currentTransportRef"]).toBe("claude-sonnet-4-6#low")
      listing.push({ id: "md1a", type: "assistant", text: t1.text })
      matrix.listings.set(sessionID, [...listing])
      transcript.push({ id: "md1a", role: "assistant", text: t1.text })

      // Warm dual switch from M1 (low/medium) -> M2 (high/max) defers effort check until post-model thinking choices refresh.
      matrix.sessions.set(sessionID, {
        id: sessionID,
        agent: "build",
        model: { providerID: "claude-acp", id: "claude-opus-4-6", variant: "max" },
      })
      listing.push({ id: "md2", type: "user", text: "claude M2 max" })
      matrix.listings.set(sessionID, [...listing])
      transcript.push({ id: "md2", role: "user", text: "claude M2 max" })
      const t2 = await matrix.runHarnessTurn({ sessionID, messages: [...transcript] })
      expect(t2.errors).toBe("")
      expect(matrix.bindingOf(sessionID)?.["foreignSessionID"]).toBe(claudeSid)
      expect(matrix.bindingOf(sessionID)?.["currentTransportRef"]).toBe("claude-opus-4-6#max")
      listing.push({ id: "md2a", type: "assistant", text: t2.text })
      matrix.listings.set(sessionID, [...listing])
      transcript.push({ id: "md2a", role: "assistant", text: t2.text })

      // Warm dual switch back M2 (high/max) -> M1 (low/medium).
      matrix.sessions.set(sessionID, {
        id: sessionID,
        agent: "build",
        model: { providerID: "claude-acp", id: "claude-sonnet-4-6", variant: "medium" },
      })
      listing.push({ id: "md3", type: "user", text: "claude M1 medium" })
      matrix.listings.set(sessionID, [...listing])
      transcript.push({ id: "md3", role: "user", text: "claude M1 medium" })
      const t3 = await matrix.runHarnessTurn({ sessionID, messages: [...transcript] })
      expect(t3.errors).toBe("")
      expect(matrix.bindingOf(sessionID)?.["foreignSessionID"]).toBe(claudeSid)
      expect(matrix.bindingOf(sessionID)?.["currentTransportRef"]).toBe("claude-sonnet-4-6#medium")
      expect(sentParams(matrix.wirePaths["claude-acp"], "session/new")).toHaveLength(1)
      expect(sentParams(matrix.wirePaths["claude-acp"], "session/set_config_option")).toEqual([
        { sessionId: claudeSid, configId: "model", value: "claude-opus-4-6" },
        { sessionId: claudeSid, configId: "thought_level", value: "max" },
        { sessionId: claudeSid, configId: "model", value: "claude-sonnet-4-6" },
        { sessionId: claudeSid, configId: "thought_level", value: "medium" },
      ])
    },
    MATRIX_TEST_TIMEOUT_MS,
  )

  test(
    "Matrix E: cursor & github-copilot-acp cold-attach, !shell replay (BUG-19), and ADR-016C role narrowing/broadening",
    async () => {
      const targets: ReadonlyArray<{
        readonly label: string
        readonly harness: "cursor" | "github-copilot"
        readonly model: MatrixModel
      }> = [
        { label: "cursor", harness: "cursor", model: { providerID: "cursor", id: "composer-1" } },
        { label: "github-copilot-acp", harness: "github-copilot", model: { providerID: "github-copilot-acp", id: "gpt-5.4" } },
      ]

      for (const target of targets) {
        const storage = hostStorage()
        const warmMatrix = await bootMatrixHost({ storage })
        const rootID = `ses_matrix_e_root_${target.harness}`
        warmMatrix.sessions.set(rootID, { id: rootID, agent: "build", model: target.model })
        warmMatrix.listings.set(rootID, [{ id: "me_u1", type: "user", text: `${target.label} warm turn 1` }])
        const warmTurn = await warmMatrix.runHarnessTurn({
          sessionID: rootID,
          messages: [{ id: "me_u1", role: "user", text: `${target.label} warm turn 1` }],
        })
        expect(warmTurn.errors).toBe("")
        const warmSid = String(warmMatrix.bindingOf(rootID)?.["foreignSessionID"])

        const warmNewsBefore = sentParams(warmMatrix.wirePaths[target.harness], "session/new").length
        const warmLoadsBefore = sentParams(warmMatrix.wirePaths[target.harness], "session/load").length
        const warmPromptsBefore = sentParams(warmMatrix.wirePaths[target.harness], "session/prompt").length

        // Cold restart + standalone !shell (BUG-19) replay via session/load on the same trajectory.
        // Note: persisted bindings pin `acpBinary` (`warmMatrix`'s binary), so coldMatrix reuses `warmMatrix.directory`.
        await cleanups.splice(0).reduce((acc, fn) => acc.then(fn), Promise.resolve())
        const coldMatrix = await bootMatrixHost({ storage, directory: warmMatrix.directory })
        coldMatrix.sessions.set(rootID, { id: rootID, agent: "build", model: target.model })
        coldMatrix.listings.set(rootID, [
          { id: "me_u1", type: "user", text: `${target.label} warm turn 1` },
          { id: "me_a1", type: "assistant", text: warmTurn.text },
          { id: "me_u_mid", type: "user", text: "missed before shell" },
          { id: "me_sh1", type: "shell", command: "git diff --stat", status: "exited", output: { output: "1 file changed" } },
          { id: "me_a_mid", type: "assistant", text: "missed after shell" },
          { id: "me_u2", type: "user", text: `${target.label} cold after shell` },
        ])
        const coldTurn = await coldMatrix.runHarnessTurn({
          sessionID: rootID,
          messages: [
            { id: "me_u1", role: "user", text: `${target.label} warm turn 1` },
            { id: "me_a1", role: "assistant", text: warmTurn.text },
            { id: "me_u_mid", role: "user", text: "missed before shell" },
            { id: "me_a_mid", role: "assistant", text: "missed after shell" },
            { id: "me_u2", role: "user", text: `${target.label} cold after shell` },
          ],
        })
        expect(coldTurn.errors).toBe("")
        expect(coldMatrix.bindingOf(rootID)?.["foreignSessionID"]).toBe(warmSid)
        expect(sentParams(coldMatrix.wirePaths[target.harness], "session/new").slice(warmNewsBefore)).toHaveLength(0)
        expect(sentParams(coldMatrix.wirePaths[target.harness], "session/load").slice(warmLoadsBefore)).toEqual([
          expect.objectContaining({ sessionId: warmSid }),
        ])
        const coldPromptJson = JSON.stringify(
          sentParams(coldMatrix.wirePaths[target.harness], "session/prompt").slice(warmPromptsBefore).at(-1),
        )
        expect(coldPromptJson).toContain("git diff --stat")
        expect(coldPromptJson).toContain("1 file changed")
        expect(coldPromptJson).toContain(`${target.label} cold after shell`)

        // ADR-016C role tightening rotates fresh while broadening refuses fail-closed.
        const parentID = `ses_matrix_e_parent_${target.harness}`
        const childID = `ses_matrix_e_child_${target.harness}`
        coldMatrix.sessions.set(parentID, {
          id: parentID,
          agent: "build",
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        coldMatrix.sessions.set(childID, {
          id: childID,
          parentID,
          agent: "build",
          model: target.model,
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        coldMatrix.listings.set(childID, [{ id: "mc_r1", type: "user", text: "child build start" }])
        const c1 = await coldMatrix.runHarnessTurn({
          sessionID: childID,
          agent: "build",
          messages: [{ id: "mc_r1", role: "user", text: "child build start" }],
        })
        expect(c1.errors).toBe("")
        const childSid1 = String(coldMatrix.bindingOf(childID)?.["foreignSessionID"])

        coldMatrix.sessions.set(childID, {
          id: childID,
          parentID,
          agent: "explore",
          model: target.model,
          permissions: [{ action: "*", resource: "*", effect: "allow" }, { action: "subagent", resource: "*", effect: "deny" }],
        })
        coldMatrix.listings.set(childID, [
          { id: "mc_r1", type: "user", text: "child build start" },
          { id: "mc_r1a", type: "assistant", text: c1.text },
          { id: "mc_r2", type: "user", text: "tighten to explore" },
        ])
        const c2 = await coldMatrix.runHarnessTurn({
          sessionID: childID,
          agent: "explore",
          messages: [
            { id: "mc_r1", role: "user", text: "child build start" },
            { id: "mc_r1a", role: "assistant", text: c1.text },
            { id: "mc_r2", role: "user", text: "tighten to explore" },
          ],
        })
        expect(c2.errors).toBe("")
        const childSid2 = String(coldMatrix.bindingOf(childID)?.["foreignSessionID"])
        expect(childSid2).not.toBe(childSid1)

        coldMatrix.sessions.set(childID, {
          id: childID,
          parentID,
          agent: "build",
          model: target.model,
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        })
        coldMatrix.listings.set(childID, [
          { id: "mc_r1", type: "user", text: "child build start" },
          { id: "mc_r1a", type: "assistant", text: c1.text },
          { id: "mc_r2", type: "user", text: "tighten to explore" },
          { id: "mc_r2a", type: "assistant", text: c2.text },
          { id: "mc_r3", type: "user", text: "broaden back" },
        ])
        const c3 = await coldMatrix.runHarnessTurn({
          sessionID: childID,
          agent: "build",
          messages: [
            { id: "mc_r1", role: "user", text: "child build start" },
            { id: "mc_r1a", role: "assistant", text: c1.text },
            { id: "mc_r2", role: "user", text: "tighten to explore" },
            { id: "mc_r2a", role: "assistant", text: c2.text },
            { id: "mc_r3", role: "user", text: "broaden back" },
          ],
        })
        expect(c3.errors).toContain("broadens restrictions")
        expect(coldMatrix.bindingOf(childID)?.["foreignSessionID"]).toBe(childSid2)

        await cleanups.splice(0).reduce((acc, fn) => acc.then(fn), Promise.resolve())
      }
    },
    MATRIX_TEST_TIMEOUT_MS,
  )
})
