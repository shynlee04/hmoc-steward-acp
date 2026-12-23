import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CanonicalHostCallbacks, CanonicalSessionUpdate } from "../../src/protocol/canonical"
import {
  V1TranslationError,
  bindV1HostCallbacks,
  translateV1SessionUpdate,
  v1CancelNotification,
  v1ConfigOptionsToCanonical,
  v1ConfigWrite,
  v1LoadSessionRequest,
  v1ModesToCanonicalConfigOption,
  v1NewSessionRequest,
  v1PromptRequest,
  v1ResumeSessionRequest,
  v1StopReasonToSettlement,
} from "../../src/protocol/v1-translator"
import { connectV1SdkClient, spawnScriptedV1Peer } from "../support/canonical-peer"
import type { PeerProcess } from "../support/canonical-peer"
import { asPlainRecord, isPlainRecord } from "../../src/protocol/plain-record"
import { V2TransportError, type V2RequestFailure } from "../../src/protocol/transport-error"

test("transport errors retain every failure without embedding RPC codes in messages", () => {
  const failures = {
    "session-not-found": { kind: "session-not-found" },
    "auth-required": { kind: "auth-required" },
    "request-cancelled": { kind: "request-cancelled" },
    "invalid-params": { kind: "invalid-params" },
    "unsupported-method": { kind: "unsupported-method" },
    "connection-closed": { kind: "connection-closed" },
    "schema-mismatch": { kind: "schema-mismatch" },
    "protocol-error": { kind: "protocol-error" },
    "json-rpc": { kind: "json-rpc", code: -32602 },
  } satisfies Record<V2RequestFailure["kind"], V2RequestFailure>
  for (const [kind, failure] of Object.entries(failures)) {
    const error = new V2TransportError(Object.freeze(failure))
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("V2TransportError")
    expect(error.failure).toBe(failure)
    expect(error.message).toBe(`ACP v2 transport refused: ${kind}`)
  }
})

test("record admission preserves identity without reading fields or accepting arrays", () => {
  for (const value of [null, undefined, false, true, 0, "", 1n, Symbol(), () => 1, []]) {
    expect(isPlainRecord(value)).toBe(false)
    expect(asPlainRecord(value)).toBeUndefined()
  }
  for (const value of [{}, Object.create(null), Object.create({ key: 1 }), new Date(0), {
    get key() { throw new Error("unexpected property access") },
  }]) {
    expect(isPlainRecord(value)).toBe(true)
    expect(asPlainRecord(value)).toBe(value)
  }
})

test("config translation preserves boolean false and reports malformed record indexes", () => {
  const valid = { id: "flag", name: "Flag", type: "boolean", currentValue: false }
  const array = Object.assign([], valid)
  expect(v1ConfigOptionsToCanonical([null, array, 0, valid, "text", true, {}, { ...valid, currentValue: "false" }])).toEqual({
    options: [{ configId: "flag", name: "Flag", type: "boolean", currentValue: false }],
    issues: [0, 1, 2, 4, 5, 6, 7].map(index => ({ kind: "invalid-config-option", index })),
  })
})

test("OpenCode keeps empty select lists distinct from malformed records", () => {
  const select = { id: "mode", name: "Mode", type: "select", currentValue: "on" }
  const expected = { configId: "mode", name: "Mode", type: "select", currentValue: "on" } as const
  expect(v1ConfigOptionsToCanonical([
    { ...select, options: [] },
    { ...select, options: [{ groupId: "g", name: "Group", options: [] }] },
    { ...select, options: [{ value: "on", name: "On" }] },
  ])).toEqual({
    options: [
      { ...expected, options: [] },
      { ...expected, options: [{ groupId: "g", name: "Group", options: [] }] },
      { ...expected, options: [{ value: "on", name: "On" }] },
    ],
    issues: [],
  })
})

const peers: PeerProcess[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const peer of peers.splice(0)) await peer.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scriptedHost = (calls: string[]): CanonicalHostCallbacks => ({
  readTextFile: async (request) => {
    calls.push(`read:${request.path}:${String(request.line)}:${String(request.limit)}`)
    return { content: "line-content" }
  },
  writeTextFile: async (request) => {
    calls.push(`write:${request.path}:${request.content}`)
  },
  createTerminal: async (request) => {
    calls.push(`create:${request.command}:${(request.args ?? []).join(",")}:${String(request.cwd)}`)
    return { terminalId: "host-term-1" }
  },
  terminalOutput: async (request) => {
    calls.push(`output:${request.terminalId}`)
    return { output: "terminal-out", truncated: false, exitStatus: { exitCode: 0, signal: null } }
  },
  waitForTerminalExit: async (request) => {
    calls.push(`wait:${request.terminalId}`)
    return { exitCode: 0, signal: null }
  },
  killTerminal: async (request) => {
    calls.push(`kill:${request.terminalId}`)
  },
  releaseTerminal: async (request) => {
    calls.push(`release:${request.terminalId}`)
  },
})

describe("v1 translator — the seven host callbacks bind through HarnessHost", () => {
  test("answers fs/read_text_file, fs/write_text_file and every terminal method through the port", async () => {
    const calls: string[] = []
    const bindings = bindV1HostCallbacks(scriptedHost(calls))

    expect(await bindings.readTextFile({ sessionId: "s1", path: "/tmp/a.txt", line: 2, limit: 3 })).toEqual({
      content: "line-content",
    })
    expect(await bindings.writeTextFile({ sessionId: "s1", path: "/tmp/a.txt", content: "written" })).toEqual({})
    expect(await bindings.createTerminal({
      sessionId: "s1",
      command: "echo",
      args: ["hi"],
      env: [{ name: "A", value: "1" }],
      cwd: "/tmp",
      outputByteLimit: 64,
    })).toEqual({ terminalId: "host-term-1" })
    expect(await bindings.terminalOutput({ sessionId: "s1", terminalId: "host-term-1" })).toEqual({
      output: "terminal-out",
      truncated: false,
      exitStatus: { exitCode: 0, signal: null },
    })
    expect(await bindings.waitForTerminalExit({ sessionId: "s1", terminalId: "host-term-1" })).toEqual({
      exitCode: 0,
      signal: null,
    })
    expect(await bindings.killTerminal({ sessionId: "s1", terminalId: "host-term-1" })).toEqual({})
    expect(await bindings.releaseTerminal({ sessionId: "s1", terminalId: "host-term-1" })).toEqual({})

    expect(calls).toEqual([
      "read:/tmp/a.txt:2:3",
      "write:/tmp/a.txt:written",
      "create:echo:hi:/tmp",
      "output:host-term-1",
      "wait:host-term-1",
      "kill:host-term-1",
      "release:host-term-1",
    ])
  })

  test("a missing host capability is a typed refusal, never a silent empty answer", async () => {
    const bindings = bindV1HostCallbacks({})
    for (const [method, call] of [
      ["fs/read_text_file", () => bindings.readTextFile({ sessionId: "s", path: "/tmp/a" })],
      ["fs/write_text_file", () => bindings.writeTextFile({ sessionId: "s", path: "/tmp/a", content: "" })],
      ["terminal/create", () => bindings.createTerminal({ sessionId: "s", command: "echo" })],
      ["terminal/output", () => bindings.terminalOutput({ sessionId: "s", terminalId: "t" })],
      ["terminal/wait_for_exit", () => bindings.waitForTerminalExit({ sessionId: "s", terminalId: "t" })],
      ["terminal/kill", () => bindings.killTerminal({ sessionId: "s", terminalId: "t" })],
      ["terminal/release", () => bindings.releaseTerminal({ sessionId: "s", terminalId: "t" })],
    ] as const) {
      const failure = await call().then(() => undefined).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(V1TranslationError)
      expect(failure instanceof V1TranslationError ? failure.failure : undefined).toEqual({
        kind: "unsupported-capability",
        method,
      })
    }
  })

  test("malformed v1 params refuse with a typed invalid-params failure", async () => {
    const bindings = bindV1HostCallbacks(scriptedHost([]))
    const failure = await bindings.readTextFile({ path: 7 }).then(() => undefined).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(V1TranslationError)
    expect(failure instanceof V1TranslationError ? failure.failure : undefined).toEqual({
      kind: "invalid-params",
      method: "fs/read_text_file",
    })
  })
})

const translated = (update: unknown): CanonicalSessionUpdate => {
  const result = translateV1SessionUpdate(update)
  if (result.kind !== "translated") throw new Error(`update skipped: ${JSON.stringify(result.issue)}`)
  return result.update
}

describe("v1 translator — non-lossless canonical mapping", () => {
  test("maps config id to configId, group to groupId, keeps boolean options, and reports dropped selects", () => {
    const translation = v1ConfigOptionsToCanonical([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "m1",
        options: [
          { value: "m1", name: "M1" },
          { value: "m2", name: "M2", description: "second" },
        ],
      },
      {
        id: "effort",
        name: "Effort",
        type: "select",
        currentValue: "high",
        options: [{ group: "tiers", name: "Tiers", options: [{ value: "high", name: "High" }] }],
      },
      { id: "verbose", name: "Verbose", type: "boolean", currentValue: true },
    ])
    expect(translation).toEqual({
      options: [
        {
          configId: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "m1",
          options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2", description: "second" }],
        },
        {
          configId: "effort",
          name: "Effort",
          type: "select",
          currentValue: "high",
          options: [{ groupId: "tiers", name: "Tiers", options: [{ value: "high", name: "High" }] }],
        },
        { configId: "verbose", name: "Verbose", type: "boolean", currentValue: true },
      ],
      issues: [],
    })

    const broken = v1ConfigOptionsToCanonical([
      null,
      { id: "empty", name: "Empty", type: "select", currentValue: "", options: [] },
      { id: "verbose", name: "Verbose", type: "boolean", currentValue: true },
    ])
    expect(broken.options).toEqual([{ configId: "verbose", name: "Verbose", type: "boolean", currentValue: true }])
    expect(broken.issues).toEqual([
      { kind: "invalid-config-option", index: 0 },
      { kind: "invalid-config-option", index: 1 },
    ])
    expect(v1ConfigOptionsToCanonical("not-a-list")).toEqual({
      options: [],
      issues: [{ kind: "invalid-config-options" }],
    })
  })

  test("maps v1 modes to a canonical mode config option where possible", () => {
    expect(v1ModesToCanonicalConfigOption({
      currentModeId: "plan",
      availableModes: [{ id: "plan", name: "Plan" }, { id: "default", name: "Default" }],
    })).toEqual({
      configId: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "plan",
      options: [{ value: "plan", name: "Plan" }, { value: "default", name: "Default" }],
    })
    expect(v1ModesToCanonicalConfigOption(undefined)).toBeUndefined()
    expect(v1ModesToCanonicalConfigOption({ currentModeId: "", availableModes: [] })).toBeUndefined()
  })

  test("maps v1-only tags without inventing a root state_update", () => {
    expect(translated({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })).toEqual({
      sessionUpdate: "agent_message_chunk",
      messageId: null,
      content: { type: "text", text: "hi" },
    })
    expect(translated({
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: "hi" },
    })).toEqual({
      sessionUpdate: "agent_message_chunk",
      messageId: "m1",
      content: { type: "text", text: "hi" },
    })
    expect(translated({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "Run",
      kind: "execute",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "x" } }],
    })).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      title: "Run",
      kind: "execute",
      status: "in_progress",
      content: [{ type: "content", content: { type: "text", text: "x" } }],
    })
    const nativeDiff = translated({
      sessionUpdate: "tool_call",
      toolCallId: "diff1",
      content: [{ type: "diff", path: "/repo/a.ts", oldText: "before", newText: "after" }],
    })
    expect(nativeDiff).toMatchObject({
      sessionUpdate: "tool_call_update",
      toolCallId: "diff1",
      content: [{ type: "diff", path: "/repo/a.ts", oldText: "before", newText: "after" }],
    })
    expect(translated({
      sessionUpdate: "plan",
      entries: [{ content: "Understand", priority: "high", status: "pending" }],
    })).toEqual({
      sessionUpdate: "plan_update",
      plan: { type: "items", planId: "v1", entries: [{ content: "Understand", priority: "high", status: "pending" }] },
    })
    expect(translated({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "plan-structured-1",
        entries: [{ content: "Verify", priority: "medium", status: "in_progress" }],
      },
    })).toEqual({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "plan-structured-1",
        entries: [{ content: "Verify", priority: "medium", status: "in_progress" }],
      },
    })
    expect(translated({
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "plan-md-1", content: "# Plan\n- Step 1" },
    })).toEqual({
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "plan-md-1", content: "# Plan\n- Step 1" },
    })
    expect(translated({ sessionUpdate: "plan_removed", planId: "plan-1" })).toEqual({
      sessionUpdate: "plan_removed",
      planId: "plan-1",
    })
    expect(translated({ sessionUpdate: "current_mode_update", currentModeId: "plan" })).toEqual({
      sessionUpdate: "config_option_update",
      configOptions: [
        { configId: "mode", name: "Mode", category: "mode", type: "select", currentValue: "plan", options: [{ value: "plan", name: "plan" }] },
      ],
    })
    const prior = v1ConfigOptionsToCanonical([
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
      { id: "verbose", name: "Verbose", type: "boolean", currentValue: false },
    ]).options
    expect(translateV1SessionUpdate({ sessionUpdate: "current_mode_update", currentModeId: "plan" }, prior)).toEqual({
      kind: "translated",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [
          { configId: "mode", name: "Mode", category: "mode", type: "select", currentValue: "plan", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
          { configId: "verbose", name: "Verbose", type: "boolean", currentValue: false },
        ],
      },
      issues: [],
    })
    expect(translated({
      sessionUpdate: "config_option_update",
      configOptions: [{ id: "verbose", name: "Verbose", type: "boolean", currentValue: false }],
    })).toEqual({
      sessionUpdate: "config_option_update",
      configOptions: [{ configId: "verbose", name: "Verbose", type: "boolean", currentValue: false }],
    })
    expect(translated({ sessionUpdate: "usage_update", used: 10, size: 100 })).toEqual({
      sessionUpdate: "usage_update",
      used: 10,
      size: 100,
    })
  })

  test("reports unsupported and malformed v1 updates instead of dropping them", () => {
    expect(translateV1SessionUpdate({ sessionUpdate: "state_update", state: "idle" })).toEqual({
      kind: "skipped",
      issue: { kind: "unsupported-update", tag: "state_update" },
    })
    expect(translateV1SessionUpdate({ sessionUpdate: "not_a_real_update" })).toEqual({
      kind: "skipped",
      issue: { kind: "unsupported-update", tag: "not_a_real_update" },
    })
    expect(translateV1SessionUpdate({ sessionUpdate: "constructor" })).toEqual({
      kind: "skipped",
      issue: { kind: "unsupported-update", tag: "constructor" },
    })
    expect(translateV1SessionUpdate({ sessionUpdate: "agent_message_chunk", content: "nope" })).toEqual({
      kind: "skipped",
      issue: { kind: "malformed-update", tag: "agent_message_chunk" },
    })
    expect(translateV1SessionUpdate({ sessionUpdate: "plan_removed" })).toEqual({
      kind: "skipped",
      issue: { kind: "malformed-update", tag: "plan_removed" },
    })
    expect(translateV1SessionUpdate({ sessionUpdate: "plan_removed", planId: "   " })).toEqual({
      kind: "skipped",
      issue: { kind: "malformed-update", tag: "plan_removed" },
    })
    // Legacy `plan` rejects identified `plan` payloads; `plan_update` rejects legacy `entries` and relative markdown paths (Finding #7B).
    expect(translateV1SessionUpdate({
      sessionUpdate: "plan",
      plan: { type: "markdown", planId: "p1", content: "# Plan" },
    })).toEqual({
      kind: "skipped",
      issue: { kind: "malformed-update", tag: "plan" },
    })
    expect(translateV1SessionUpdate({
      sessionUpdate: "plan_update",
      entries: [{ content: "step", priority: "high", status: "pending" }],
    })).toEqual({
      kind: "skipped",
      issue: { kind: "malformed-update", tag: "plan_update" },
    })
    expect(translateV1SessionUpdate({
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "p1", content: "# Plan", path: "relative/plan.md" },
    })).toEqual({
      kind: "skipped",
      issue: { kind: "malformed-update", tag: "plan_update" },
    })
    expect(translateV1SessionUpdate({
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "p1", content: "# Plan", path: "/abs/plan.md" },
    })).toEqual({
      kind: "translated",
      update: {
        sessionUpdate: "plan_update",
        plan: { type: "markdown", planId: "p1", content: "# Plan", path: "/abs/plan.md" },
      },
      issues: [],
    })
    expect(translateV1SessionUpdate("not-a-frame")).toEqual({
      kind: "skipped",
      issue: { kind: "malformed-update", tag: null },
    })
    expect(translateV1SessionUpdate({
      sessionUpdate: "config_option_update",
      configOptions: [{ id: "verbose", name: "Verbose", type: "boolean", currentValue: false }, null],
    })).toEqual({
      kind: "translated",
      update: {
        sessionUpdate: "config_option_update",
        configOptions: [{ configId: "verbose", name: "Verbose", type: "boolean", currentValue: false }],
      },
      issues: [{ kind: "invalid-config-option", index: 1 }],
    })
  })

  test("maps v1 stopReason to canonical idle settlement and refuses a missing reason", () => {
    expect(v1StopReasonToSettlement("end_turn")).toEqual({ state: "idle", stopReason: "end_turn" })
    expect(v1StopReasonToSettlement("cancelled")).toEqual({ state: "idle", stopReason: "cancelled" })
    expect(() => v1StopReasonToSettlement(undefined)).toThrow(V1TranslationError)
  })

  test("separates resume snapshot continuation from load replay continuation", () => {
    const resume = v1ResumeSessionRequest({ sessionId: "s1", cwd: "/tmp/work", replayFrom: { type: "start" } })
    expect(resume).toEqual({
      method: "session/resume",
      replay: false,
      params: { sessionId: "s1", cwd: "/tmp/work", mcpServers: [] },
    })
    const load = v1LoadSessionRequest({ sessionId: "s1", cwd: "/tmp/work" })
    expect(load).toEqual({
      method: "session/load",
      replay: true,
      params: { sessionId: "s1", cwd: "/tmp/work", mcpServers: [] },
    })
    expect(v1NewSessionRequest({ cwd: "/tmp/work" })).toEqual({ cwd: "/tmp/work", mcpServers: [] })
    expect(v1PromptRequest({ sessionId: "s1", prompt: [{ type: "text", text: "hello" }] })).toEqual({
      sessionId: "s1",
      prompt: [{ type: "text", text: "hello" }],
    })
    expect(v1CancelNotification("s1")).toEqual({ sessionId: "s1" })
  })

  test("builds literal new, resume, and load requests with omitted keys, retained directories, and preserved prompt", () => {
    const stdioServer = { name: "stdio-srv", command: "bun", args: ["run"] }
    const httpServer = { type: "http" as const, name: "http-srv", url: "https://example.test/mcp" }
    const dirs = ["/extra"]

    const minimal = v1NewSessionRequest({ cwd: "/repo" })
    expect(minimal).toEqual({ cwd: "/repo", mcpServers: [] })
    expect(Object.keys(minimal).sort()).toEqual(["cwd", "mcpServers"])
    expect(Object.hasOwn(minimal, "additionalDirectories")).toBe(false)
    expect(Object.hasOwn(minimal, "systemPrompt")).toBe(false)

    const newParams = v1NewSessionRequest({
      cwd: "/repo",
      additionalDirectories: dirs,
      systemPrompt: "",
      mcpServers: [stdioServer, httpServer],
      _meta: { trace: "new" },
    })
    expect(newParams).toEqual({
      cwd: "/repo",
      additionalDirectories: ["/extra"],
      systemPrompt: "",
      mcpServers: [stdioServer, httpServer],
    })
    expect(Object.keys(newParams).sort()).toEqual(["additionalDirectories", "cwd", "mcpServers", "systemPrompt"])
    expect(Object.hasOwn(newParams, "_meta")).toBe(false)
    expect(v1NewSessionRequest({ cwd: "/repo", additionalDirectories: [] })).toEqual({
      cwd: "/repo",
      additionalDirectories: [],
      mcpServers: [],
    })
    expect(v1NewSessionRequest({ cwd: "/repo", systemPrompt: "Stay concise" })).toEqual({
      cwd: "/repo",
      systemPrompt: "Stay concise",
      mcpServers: [],
    })

    const continuation = {
      sessionId: "s1",
      cwd: "/repo",
      additionalDirectories: dirs,
      systemPrompt: "",
      mcpServers: [stdioServer, httpServer],
      replayFrom: { type: "start" as const },
      _meta: { trace: "resume" },
    }
    const resumed = v1ResumeSessionRequest(continuation)
    expect(resumed).toEqual({
      method: "session/resume",
      replay: false,
      params: {
        sessionId: "s1",
        cwd: "/repo",
        additionalDirectories: ["/extra"],
        systemPrompt: "",
        mcpServers: [stdioServer, httpServer],
      },
    })
    expect(Object.keys(resumed).sort()).toEqual(["method", "params", "replay"])
    expect(Object.keys(resumed.params).sort()).toEqual([
      "additionalDirectories",
      "cwd",
      "mcpServers",
      "sessionId",
      "systemPrompt",
    ])
    expect(Object.hasOwn(resumed.params, "replayFrom")).toBe(false)
    expect(Object.hasOwn(resumed.params, "_meta")).toBe(false)

    const loaded = v1LoadSessionRequest(continuation)
    expect(loaded).toEqual({
      method: "session/load",
      replay: true,
      params: {
        sessionId: "s1",
        cwd: "/repo",
        systemPrompt: "",
        mcpServers: [stdioServer, httpServer],
      },
    })
    expect(Object.keys(loaded.params).sort()).toEqual(["cwd", "mcpServers", "sessionId", "systemPrompt"])
    expect(Object.hasOwn(loaded.params, "additionalDirectories")).toBe(false)
    expect(Object.hasOwn(loaded.params, "replayFrom")).toBe(false)
    expect(Object.hasOwn(loaded.params, "_meta")).toBe(false)

    const minimalResume = v1ResumeSessionRequest({ sessionId: "s1", cwd: "/repo" })
    expect(minimalResume).toEqual({
      method: "session/resume",
      replay: false,
      params: { sessionId: "s1", cwd: "/repo", mcpServers: [] },
    })
    expect(Reflect.ownKeys(minimalResume).map(String).sort()).toEqual(["method", "params", "replay"])
    expect(Reflect.ownKeys(minimalResume.params).map(String).sort()).toEqual(["cwd", "mcpServers", "sessionId"])
    expect(v1ResumeSessionRequest({ sessionId: "s1", cwd: "/repo", additionalDirectories: [] })).toEqual({
      method: "session/resume",
      replay: false,
      params: { sessionId: "s1", cwd: "/repo", additionalDirectories: [], mcpServers: [] },
    })
    expect(v1ResumeSessionRequest({ sessionId: "s1", cwd: "/repo", systemPrompt: "Stay concise" })).toEqual({
      method: "session/resume",
      replay: false,
      params: { sessionId: "s1", cwd: "/repo", systemPrompt: "Stay concise", mcpServers: [] },
    })

    const minimalLoad = v1LoadSessionRequest({ sessionId: "s1", cwd: "/repo" })
    expect(minimalLoad).toEqual({
      method: "session/load",
      replay: true,
      params: { sessionId: "s1", cwd: "/repo", mcpServers: [] },
    })
    expect(Reflect.ownKeys(minimalLoad).map(String).sort()).toEqual(["method", "params", "replay"])
    expect(Reflect.ownKeys(minimalLoad.params).map(String).sort()).toEqual(["cwd", "mcpServers", "sessionId"])
    const emptyDirsLoad = v1LoadSessionRequest({ sessionId: "s1", cwd: "/repo", additionalDirectories: [] })
    expect(emptyDirsLoad).toEqual({
      method: "session/load",
      replay: true,
      params: { sessionId: "s1", cwd: "/repo", mcpServers: [] },
    })
    expect(Reflect.ownKeys(emptyDirsLoad.params).map(String).sort()).toEqual(["cwd", "mcpServers", "sessionId"])
    expect(v1LoadSessionRequest({ sessionId: "s1", cwd: "/repo", systemPrompt: "Stay concise" })).toEqual({
      method: "session/load",
      replay: true,
      params: { sessionId: "s1", cwd: "/repo", systemPrompt: "Stay concise", mcpServers: [] },
    })
  })

  test("returns fresh server and directory arrays while preserving server order after caller mutation", () => {
    const servers = [
      { name: "first", command: "bun", args: ["run"] },
      { type: "sse" as const, name: "second", url: "https://example.test/sse" },
      { type: "http" as const, name: "third", url: "https://example.test/mcp" },
    ]
    const dirs = ["/first-extra", "/second-extra"]

    const defaultNew = v1NewSessionRequest({ cwd: "/repo" })
    const defaultNewAgain = v1NewSessionRequest({ cwd: "/repo" })
    const defaultResume = v1ResumeSessionRequest({ sessionId: "s1", cwd: "/repo" })
    const defaultResumeAgain = v1ResumeSessionRequest({ sessionId: "s1", cwd: "/repo" })
    const defaultLoad = v1LoadSessionRequest({ sessionId: "s1", cwd: "/repo" })
    const defaultLoadAgain = v1LoadSessionRequest({ sessionId: "s1", cwd: "/repo" })
    const defaultServerArrays = [
      defaultNew.mcpServers,
      defaultNewAgain.mcpServers,
      defaultResume.params.mcpServers,
      defaultResumeAgain.params.mcpServers,
      defaultLoad.params.mcpServers,
      defaultLoadAgain.params.mcpServers,
    ]
    expect(new Set(defaultServerArrays).size).toBe(6)
    expect(defaultServerArrays).toEqual([[], [], [], [], [], []])

    const newResult = v1NewSessionRequest({ cwd: "/repo", additionalDirectories: dirs, mcpServers: servers })
    const resumeResult = v1ResumeSessionRequest({ sessionId: "s1", cwd: "/repo", additionalDirectories: dirs, mcpServers: servers })
    const loadResult = v1LoadSessionRequest({ sessionId: "s1", cwd: "/repo", additionalDirectories: dirs, mcpServers: servers })
    expect(newResult.mcpServers).not.toBe(servers)
    expect(resumeResult.params.mcpServers).not.toBe(servers)
    expect(loadResult.params.mcpServers).not.toBe(servers)
    expect(newResult.mcpServers).not.toBe(resumeResult.params.mcpServers)
    expect(resumeResult.params.mcpServers).not.toBe(loadResult.params.mcpServers)
    expect(newResult.mcpServers).not.toBe(loadResult.params.mcpServers)
    expect(newResult.additionalDirectories).not.toBe(dirs)
    expect(resumeResult.params.additionalDirectories).not.toBe(dirs)

    servers.reverse()
    servers.pop()
    dirs.reverse()
    dirs.push("/mutated")

    const expectedServers = [
      { name: "first", command: "bun", args: ["run"] },
      { type: "sse" as const, name: "second", url: "https://example.test/sse" },
      { type: "http" as const, name: "third", url: "https://example.test/mcp" },
    ]
    expect(newResult.mcpServers).toEqual(expectedServers)
    expect(resumeResult.params.mcpServers).toEqual(expectedServers)
    expect(loadResult.params.mcpServers).toEqual(expectedServers)
    expect(newResult.additionalDirectories).toEqual(["/first-extra", "/second-extra"])
    expect(resumeResult.params.additionalDirectories).toEqual(["/first-extra", "/second-extra"])
    expect(Object.hasOwn(loadResult.params, "additionalDirectories")).toBe(false)
  })

  test("maps a canonical mode write to session/set_mode and keeps other config writes on set_config_option", () => {
    expect(v1ConfigWrite({ sessionId: "s1", configId: "mode", type: "id", value: "plan" })).toEqual({
      method: "session/set_mode",
      params: { sessionId: "s1", modeId: "plan" },
    })
    expect(v1ConfigWrite({ sessionId: "s1", configId: "verbose", type: "boolean", value: true })).toEqual({
      method: "session/set_config_option",
      params: { sessionId: "s1", configId: "verbose", type: "boolean", value: true },
    })
    expect(v1ConfigWrite({ sessionId: "s1", configId: "model", type: "id", value: "m1" })).toEqual({
      method: "session/set_config_option",
      params: { sessionId: "s1", configId: "model", value: "m1" },
    })
  })
})

describe("v1 translator — the scripted fake answers through HarnessHost", () => {
  test("fs/read_text_file, fs/write_text_file and terminal/* ride the real v1 wire", async () => {
    const peer = spawnScriptedV1Peer({ FAKE_ACP_SCENARIO: "basic" })
    peers.push(peer)
    const calls: string[] = []
    const connection = connectV1SdkClient(peer, bindV1HostCallbacks(scriptedHost(calls)))
    const workdir = mkdtempSync(join(tmpdir(), "v1-translator-"))
    dirs.push(workdir)

    await connection.agent.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      clientInfo: { name: "v1-translator-test", version: "0.0.1" },
    })
    const session = await connection.agent.request("session/new", { cwd: workdir, mcpServers: [] })

    const read = await connection.agent.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: `ND-FS-OP:${JSON.stringify({ op: "read", path: "/tmp/inside" })}` }],
    })
    expect(read.stopReason).toBe("end_turn")
    expect(calls).toContain("read:/tmp/inside:undefined:undefined")

    const write = await connection.agent.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{
        type: "text",
        text: `ND-FS-OP:${JSON.stringify({ op: "write", path: "/tmp/inside", content: "payload" })}`,
      }],
    })
    expect(write.stopReason).toBe("end_turn")
    expect(calls).toContain("write:/tmp/inside:payload")

    const terminal = await connection.agent.request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "ND-TERM-OP" }],
    })
    expect(terminal.stopReason).toBe("end_turn")
    expect(calls).toContain("create:echo:hi:/tmp")
    expect(calls).toContain("output:host-term-1")
    expect(calls).toContain("wait:host-term-1")
    expect(calls).toContain("kill:host-term-1")
    expect(calls).toContain("release:host-term-1")

    const resultText = peer
      .rows()
      .filter((row) => row["method"] === "session/update")
      .map((row) => row["params"])
      .filter((params): params is Record<string, unknown> => params !== null && typeof params === "object")
      .map((params) => params["update"])
      .filter((update): update is Record<string, unknown> => update !== null && typeof update === "object")
      .filter((update) => update["sessionUpdate"] === "agent_message_chunk")
      .map((update) => JSON.stringify(update["content"]))
      .join(" ")
    expect(resultText).toContain("ND-TERM-RESULT")
    expect(resultText).toContain("host-term-1")

    connection.close()
  }, 15_000)
})
