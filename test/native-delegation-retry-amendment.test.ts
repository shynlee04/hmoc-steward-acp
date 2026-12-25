import { verifiedChildParentage } from "./support/parentage"
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, devinDialect } from "../src/acp"
import { createNativeDelegationDriver, type NativeDelegationDriverOptions } from "../src/opencode/provider-adapter"
import { fakeEngineSpawn } from "./support/engine"
import { stampCallNative } from "./support/native-inputs"
import { devinProfile } from "../src/harness-profile"
import { DEVIN_WIRE } from "./support/dialect-fixtures"

const SCRATCH = tmpdir()
const CHILD = "ses_retry-amendment"
const expectedWaits = [1000, 2000, 3000, 5000, 10000, 10000, 10000, 10000]

const fixture = (scenario: "retry" | "observations", overrides: Partial<NativeDelegationDriverOptions> = {}) => {
  const dir = mkdtempSync(join(SCRATCH, "retry-amendment-"))
  const wire = join(dir, "wire.ndjson")
  const updates = join(dir, "updates.json")
  const records = new Map<string, unknown>()
  const journal: Record<string, unknown>[] = []
  const abort = new AbortController()
  const waits: number[] = []
  let now = 0
  const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
    profile: devinProfile,
    cwd: dir,
    storage: {
      get: async (key) => records.get(key),
      set: async (key, value) => { records.set(key, value) },
      remove: async (key) => { records.delete(key) },
    },
    spawnEngine: fakeEngineSpawn({ scenario, requestTimeoutMs: 500, env: {
      FAKE_ACP_LOG: wire, FAKE_ACP_RETRY_FAILURES: "8", FAKE_ACP_OBSERVATIONS: updates, FAKE_ACP_INITIAL_MODE: "accept-edits",
    } }),
    // Scripted-fake contract only: retry scenario rejects before execution.
    // Observed acceptance must still override this deliberately narrow proof.
    assessFailure: ({ error }) => ({ delivery: error instanceof AcpError && error.wireMessage === "test admission rejected before execution"
      ? { kind: "rejected", response: error, evidence: "scripted retry fake rejects before recording the turn" }
      : { kind: "unknown" } }),
    retryClock: { now: () => now, wait: async (ms, signal) => {
      signal.throwIfAborted()
      if (waits.length >= expectedWaits.length) {
        const error = new Error("test safety stop: unexpected extra retry")
        abort.abort(error)
        throw error
      }
      waits.push(ms)
      now += ms
    } },
    bridgeJournal: (entry) => journal.push(entry),
    ...overrides,
  })
  const collect = async (text = "one owned task", signal = abort.signal) => {
    const response = await driver.doStream(stampCallNative({
      headers: { "x-opencode-session-id": CHILD, "x-steward-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text }] }],
      abortSignal: signal,
    }))
    const reader = response.stream.getReader()
    let timer: ReturnType<typeof setTimeout> | undefined
    const bounded = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error("test safety stop: stream did not settle within 2 seconds")
        abort.abort(error)
        reject(error)
      }, 2000)
    })
    const drain = (async () => {
      const parts: LanguageModelV3StreamPart[] = []
      for (;;) {
        const next = await reader.read()
        if (next.done) return parts
        parts.push(next.value)
      }
    })()
    try { return await Promise.race([drain, bounded]) }
    finally {
      clearTimeout(timer)
      await reader.cancel()
      reader.releaseLock()
    }
  }
  return { dir, wire, updates, waits, abort, records, journal, collect, close: async () => {
    abort.abort()
    try { await driver.close() }
    finally { rmSync(dir, { recursive: true, force: true }) }
  } }
}

const text = (parts: LanguageModelV3StreamPart[]) => parts.flatMap((part) => part.type === "text-delta" ? [part.delta] : []).join("")
const reasoning = (parts: LanguageModelV3StreamPart[]) => parts.flatMap((part) => part.type === "reasoning-delta" ? [part.delta] : []).join("")
const requests = (wire: string) => readFileSync(wire, "utf8").trim().split("\n").flatMap((line) => {
  const frame: unknown = JSON.parse(line)
  if (frame === null || typeof frame !== "object" || !("direction" in frame) || frame.direction !== "in" || !("msg" in frame)) return []
  const msg = frame.msg
  if (msg === null || typeof msg !== "object" || !("method" in msg) || typeof msg.method !== "string") return []
  const params = "params" in msg ? msg.params : undefined
  const sid = params !== null && typeof params === "object" && "sessionId" in params ? params.sessionId : undefined
  return [{ method: msg.method, sessionId: typeof sid === "string" ? sid : undefined }]
})

test("ND-22 amendment: default retries need no policy/accounting and retain one foreign session through the repeated 10s tail", async () => {
  const f = fixture("retry")
  try {
    const parts = await f.collect()
    expect(f.waits).toEqual(expectedWaits)
    const physical = requests(f.wire)
    expect(physical.filter((frame) => frame.method === "session/new")).toHaveLength(1)
    const prompts = physical.filter((frame) => frame.method === "session/prompt")
    expect(prompts).toHaveLength(9)
    expect(prompts[0]?.sessionId).toEqual(expect.stringContaining("fake-session-"))
    expect(prompts.map((frame) => frame.sessionId)).toEqual(Array(9).fill(prompts[0]?.sessionId))
    expect(parts.at(-1)?.type).toBe("finish")
    expect(f.journal.filter((entry) => entry.event === "retry")).toHaveLength(8)
    expect(f.journal.filter((entry) => entry.event === "retry").map((entry) => entry.baseWaitMs)).toEqual(expectedWaits)
    expect(f.journal.filter((entry) => entry.event === "retry").every((entry) =>
      typeof entry.provenance === "string" && entry.provenance.includes("test admission rejected before execution"))).toBe(true)
    expect(reasoning(parts)).toBe("Thinking about the request…")
    expect(text(parts)).toBe("pong: one owned task")
  } finally { await f.close() }
}, 5000)

test("ND-22 N5: abort during the sent-marker write restores the safe binding and the same child continues once", async () => {
  const records = new Map<string, unknown>()
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let entered = false
  let hold = true
  const f = fixture("observations", { storage: {
    get: async (key) => records.get(key),
    set: async (key, value) => {
      records.set(key, value)
      // Narrow the binding/evidence union by shape, not a cast: only a
      // ChildBinding carries a delivery `phase`.
      if (hold && "phase" in value && value.phase === "sent") { hold = false; entered = true; await held }
    },
    remove: async (key) => { records.delete(key) },
  } })
  writeFileSync(f.updates, "[]")
  const freshSignal = new AbortController().signal
  try {
    const pending = f.collect()
    for (let attempt = 0; attempt < 100 && !entered; attempt++) await Bun.sleep(5)
    expect(entered).toBe(true)
    f.abort.abort()
    await pending
    release()
    let cleaned = false
    for (let attempt = 0; attempt < 100; attempt++) {
      const idle = await f.collect("", freshSignal)
      if (idle.some((part) => part.type === "finish" && part.finishReason.raw === "empty-prompt")) { cleaned = true; break }
      await Bun.sleep(5)
    }
    expect(cleaned).toBe(true)
    expect(requests(f.wire).filter((frame) => frame.method === "session/prompt")).toEqual([])
    const binding = records.get(`bindings/${CHILD}`)
    expect(binding).toMatchObject({ childSessionID: CHILD, turn: 0, phase: "bound", foreignAck: null })
    const resumed = await f.collect("continue this same child", freshSignal)
    expect(resumed.at(-1)?.type).toBe("finish")
    const physical = requests(f.wire)
    expect(physical.filter((frame) => frame.method === "session/new")).toHaveLength(1)
    const prompts = physical.filter((frame) => frame.method === "session/prompt")
    expect(prompts).toHaveLength(1)
    expect(binding).toMatchObject({ foreignSessionID: prompts[0]?.sessionId })
  } finally { release(); await f.close() }
}, 5000)

test("ND-23 amendment: genuine thoughts and answer survive foreign tools without telemetry supplements", async () => {
  const f = fixture("observations")
  try {
    writeFileSync(f.updates, JSON.stringify([
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Genuine thought before the call. " } },
      { sessionUpdate: "tool_call", toolCallId: "foreign-amendment#1", status: "pending", rawInput: { command: "printf foreign-output" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "tool_call_update", toolCallId: "foreign-amendment#1", status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: "foreign-output before settlement" } }] },
      { sessionUpdate: "tool_call_update", toolCallId: "foreign-amendment#1", status: "completed", rawOutput: { exit: 0 } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Genuine thought after the result." } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Devin's actual answer." } },
    ]))
    const parts = await f.collect()
    expect(parts.at(-1)?.type).toBe("finish")
    expect(parts.filter((part) => part.type === "tool-call")).toMatchObject([
      { toolCallId: "foreign-amendment#1", toolName: "shell", providerExecuted: true },
    ])
    expect(parts.filter((part) => part.type === "tool-result")).toMatchObject([
      { toolCallId: "foreign-amendment#1", toolName: "shell", result: { type: "text", value: "foreign-output before settlement" },
        providerMetadata: { "devin": { devin: { rawOutputChars: JSON.stringify({ exit: 0 }).length } } } },
    ])
    expect(reasoning(parts)).toBe("Genuine thought before the call. Genuine thought after the result.")
    expect(parts.filter((part) => part.type === "tool-result")[0]).toMatchObject({ providerMetadata: { "devin": { devin: {
      blocks: [{ type: "text", textChars: "foreign-output before settlement".length }],
      lifecycle: [{ event: "call", status: "pending" }, { event: "update", status: "in_progress" }, { event: "update", status: "completed" }],
    } } } })
    expect(text(parts)).toBe("Devin's actual answer.")
  } finally { await f.close() }
}, 5000)

test("ND-23 cards-only: admission and prompt retries retain diagnostics/attempts/binding without polluting genuine content", async () => {
  let spawns = 0
  let prompts = 0
  const rejected = new AcpError(-32099, "test admission rejected before execution", { [DEVIN_WIRE.meta.errorKind]: "RateLimited" }, "session/prompt", devinDialect)
  const f = fixture("observations", { spawnEngine: async (input) => {
    if (++spawns === 1) throw new Error("local admission unavailable")
    const base = await fakeEngineSpawn({ scenario: "observations", env: {
      FAKE_ACP_LOG: join(input.cwd, "wire.ndjson"), FAKE_ACP_OBSERVATIONS: join(input.cwd, "updates.json"), FAKE_ACP_INITIAL_MODE: "accept-edits",
    } })(input)
    const prompt = base.prompt.bind(base)
    base.prompt = async (sid, content, signal) => {
      if (++prompts === 1) throw rejected
      return prompt(sid, content, signal)
    }
    return base
  } })
  try {
    writeFileSync(f.updates, JSON.stringify([
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Only this thought. " } },
      { sessionUpdate: "tool_call", toolCallId: "retried-read", status: "pending", rawInput: { file_path: "/foreign/retry.ts" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "read" } },
      { sessionUpdate: "tool_call_update", toolCallId: "retried-read", status: "completed", rawOutput: "real read result" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Only this answer." } },
      { sessionUpdate: "tool_call", toolCallId: "retried-unsettled", rawInput: { command: "still running" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "tool_call_update", toolCallId: "retried-unsettled", status: "in_progress" },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "And this final thought." } },
    ]))
    const parts = await f.collect()
    expect(spawns).toBe(2)
    expect(prompts).toBe(2)
    expect(f.waits).toEqual([1000, 1000])
    const retries = f.journal.filter((entry) => entry.event === "retry")
    expect(retries).toMatchObject([
      { childSession: CHILD, physicalAttempt: 1, baseWaitMs: 1000, effectiveWaitMs: 1000, provenance: expect.stringContaining("local failure local admission unavailable") },
      { childSession: CHILD, physicalAttempt: 4, baseWaitMs: 1000, effectiveWaitMs: 1000, provenance: expect.stringContaining("foreign code -32099; kind RateLimited") },
    ])
    expect(retries[0]?.invocationID).toBe(retries[1]?.invocationID)
    const physical = requests(f.wire)
    expect(physical.filter((frame) => frame.method === "session/new")).toHaveLength(1)
    expect(physical.filter((frame) => frame.method === "session/load" || frame.method === "session/cancel")).toEqual([])
    const foreign = physical.find((frame) => frame.method === "session/prompt")?.sessionId
    expect(f.records.get(`bindings/${CHILD}`)).toMatchObject({ childSessionID: CHILD, foreignSessionID: foreign, turn: 1, phase: "acknowledged", foreignAck: { turn: 1, stopReason: "end_turn" } })
    expect(parts.filter((part) => part.type === "tool-call").map((part) => [part.toolCallId, part.providerExecuted])).toEqual([["retried-read", true], ["retried-unsettled", true]])
    expect(parts.filter((part) => part.type === "tool-result")).toMatchObject([
      {
        toolCallId: "retried-read",
        result: { type: "text", value: "real read result" },
        providerMetadata: { "devin": { devin: { rawOutputChars: "real read result".length } } },
      },
      {
        toolCallId: "retried-unsettled",
        isError: true,
        result: { type: "error", value: "foreign turn ended without a terminal tool_call_update" },
        providerMetadata: {
          "devin": {
            terminalReason: "turn_end_without_terminal_update",
            rawStatus: "in_progress",
            devin: {
              status: "in_progress",
              rawStatus: "in_progress",
              terminalReason: "turn_end_without_terminal_update",
              foreignToolCallId: "retried-unsettled",
              foreignToolName: "exec",
            },
          },
        },
      },
    ])
    expect(reasoning(parts)).toBe("Only this thought. And this final thought.")
    expect(text(parts)).toBe("Only this answer.")
    expect(parts.at(-1)?.type).toBe("finish")
  } finally { await f.close() }
})

for (const source of ["foreign", "local"] as const) {
  test(`ND-23 cards-only: ${source} turn errors retain their actual object/cause/data, never a synthetic thought or answer`, async () => {
    const failure = source === "foreign"
      ? new AcpError(-32602, "actual foreign unsupported request", { [DEVIN_WIRE.meta.errorKind]: "InvalidRequest", detail: { retained: [1, false, null] } }, "session/prompt", devinDialect)
      : Object.assign(new Error("actual local transport failure"), { code: "ECONNRESET", data: { socket: "controlled foreign boundary", retained: [1, false, null] } })
    const f = fixture("observations", { spawnEngine: async (input) => {
      const base = await fakeEngineSpawn({ scenario: "observations", env: {
        FAKE_ACP_LOG: join(input.cwd, "wire.ndjson"), FAKE_ACP_OBSERVATIONS: join(input.cwd, "updates.json"), FAKE_ACP_INITIAL_MODE: "accept-edits",
      } })(input)
      const prompt = base.prompt.bind(base)
      base.prompt = async (sid, content, signal) => { await prompt(sid, content, signal); throw failure }
      return base
    } })
    try {
      writeFileSync(f.updates, JSON.stringify([
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Genuine thought before failure." } },
        { sessionUpdate: "tool_call", toolCallId: "error-read", rawInput: { file_path: "/foreign/error.ts" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "read" } },
        { sessionUpdate: "tool_call_update", toolCallId: "error-read", status: "failed", rawOutput: { error: "actual tool error" } },
        { sessionUpdate: "tool_call", toolCallId: "error-unsettled", rawInput: { command: "unfinished" }, _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      ]))
      const parts = await f.collect()
      const errors = parts.flatMap((part) => part.type === "error" ? [part.error] : [])
      expect(errors).toHaveLength(1)
      if (source === "foreign") {
        expect(errors[0]).toBe(failure)
        expect(f.waits).toEqual([])
      } else {
        expect(errors[0]).toMatchObject({ message: expect.stringContaining("delivery possibly accepted"), cause: failure })
        if (!(errors[0] instanceof Error)) throw new Error("expected native error object")
        expect(errors[0].cause).toBe(failure)
        expect(errors[0].cause).toMatchObject({ code: "ECONNRESET", data: { retained: [1, false, null] } })
        expect(f.waits).toEqual([1000])
      }
      expect(parts.filter((part) => part.type === "finish")).toEqual([])
      expect(reasoning(parts)).toBe("Genuine thought before failure.")
      expect(text(parts)).toBe("")
      expect(parts.filter((part) => part.type === "tool-call").map((part) => [part.toolCallId, part.providerExecuted])).toEqual([
        ["error-read", true],
        ["error-unsettled", true],
      ])
      expect(parts.filter((part) => part.type === "tool-result")).toMatchObject([
        {
          toolCallId: "error-read",
          toolName: "read",
          isError: true,
          result: { type: "error", value: "actual tool error" },
          providerMetadata: {
            "devin": {
              devin: {
                rawOutputChars: JSON.stringify({ error: "actual tool error" }).length,
                status: "failed",
                foreignToolName: "read",
                lifecycle: [{ event: "call" }, { event: "update", status: "failed" }],
              },
            },
          },
        },
        {
          toolCallId: "error-unsettled",
          toolName: "shell",
          isError: true,
          result: { type: "error", value: "foreign turn failed before a terminal tool_call_update" },
          providerMetadata: {
            "devin": {
              terminalReason: "turn_failed_without_terminal_update",
              rawStatus: null,
              foreignToolCallId: "error-unsettled",
              devin: {
                terminalReason: "turn_failed_without_terminal_update",
                rawStatus: null,
                foreignToolCallId: "error-unsettled",
                foreignToolName: "exec",
                missing: ["status not reported", "result not reported"],
                lifecycle: [{ event: "call" }],
              },
            },
          },
        },
      ])
      expect(parts.at(-1)?.type).toBe("error")
      const unsettledResultIdx = parts.findIndex((part) => part.type === "tool-result" && part.toolCallId === "error-unsettled")
      const terminalErrorIdx = parts.findIndex((part) => part.type === "error")
      expect(unsettledResultIdx).toBeGreaterThan(-1)
      expect(terminalErrorIdx).toBeGreaterThan(unsettledResultIdx)
      expect(requests(f.wire).filter((frame) => frame.method === "session/new")).toHaveLength(1)
      expect(requests(f.wire).filter((frame) => frame.method === "session/prompt")).toHaveLength(1)
      expect(f.records.get(`bindings/${CHILD}`)).toMatchObject({ turn: 1, phase: "sent", foreignAck: null })
    } finally { await f.close() }
  })
}
