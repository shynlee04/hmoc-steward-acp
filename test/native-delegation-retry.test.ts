import { verifiedChildParentage } from "./support/parentage"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, devinDialect } from "../src/acp"
import { createNativeDelegationDriver, type NativeDelegationDriver, type NativeDelegationDriverOptions } from "../src/opencode/provider-adapter"
import { FAKE_DIALECTS, fakeEngineSpawn, type FakeDialect } from "./support/engine"
import { deliveryRowTexts, stampCallNative } from "./support/native-inputs"
import { devinProfile } from "../src/harness-profile"
import type { HarnessProfile } from "../src/harness-profile"

// MH-87: these retry suites pin the legacy asserted-mode mechanics
// (bypass proof before the prompt), which a Harness-owned profile skips.
const legacyDevinProfile: HarnessProfile = { ...devinProfile, harnessOwnedPolicy: undefined }

const drivers: NativeDelegationDriver[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const call = (child = "ses_retry-child", prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "one owned task" }] }]) =>
  stampCallNative({
    headers: { "x-opencode-session-id": child, "x-steward-kind": "primary" },
    prompt,
  })
const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const reader = stream.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("test stream watchdog")), 2000) })
  try {
    return await Promise.race([(async () => {
      const parts: LanguageModelV3StreamPart[] = []
      for (;;) { const next = await reader.read(); if (next.done) return parts; parts.push(next.value) }
    })(), limit])
  } finally { clearTimeout(timer); await reader.cancel(); reader.releaseLock() }
}
const reasoning = (parts: LanguageModelV3StreamPart[]) => parts.flatMap((part) => part.type === "reasoning-delta" ? [part.delta] : []).join("")
// Evidence for this scripted fake only; never a live contract or retry setting.
const fakeRejection: NonNullable<NativeDelegationDriverOptions["assessFailure"]> = ({ error }) => ({
  delivery: error instanceof AcpError && error.wireMessage === "test admission rejected before execution"
    ? { kind: "rejected", response: error, evidence: "scripted retry fake rejects before recording the turn" }
    : { kind: "unknown" },
})
const fixture = (overrides: Partial<NativeDelegationDriverOptions> = {}, env: Record<string, string> = {}, dialect?: FakeDialect) => {
  const dir = mkdtempSync(join(tmpdir(), "nd22-"))
  dirs.push(dir)
  const log = join(dir, "wire.ndjson")
  const data = new Map<string, unknown>()
  const journal: Record<string, unknown>[] = []
  const waits: number[] = []
  let now = 0
  const cfgPath = join(dir, "devin-catalog.json")
  writeFileSync(cfgPath, JSON.stringify([
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: env.FAKE_ACP_INITIAL_MODE ?? "accept-edits",
      options: [
        { value: "accept-edits", name: "Accept Edits" },
        { value: "smart", name: "Smart" },
        { value: "ask", name: "Ask" },
        { value: "plan", name: "Plan" },
        { value: "bypass", name: "Bypass" },
      ],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "swe-2-high",
      options: [
        { value: "adaptive", name: "Adaptive" },
        { value: "swe-2-high", name: "SWE 2 High" },
        { value: "swe-1-7-lightning-medium", name: "SWE 1.7 Lightning Medium" },
        { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5 Medium" },
      ],
    },
    {
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: "max",
      options: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    },
  ]))
  const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
    profile: legacyDevinProfile,
    cwd: dir, storage: { get: async (key) => data.get(key), set: async (key, value) => { data.set(key, value) }, remove: async (key) => { data.delete(key) } },
    spawnEngine: fakeEngineSpawn({ scenario: "retry", dialect, requestTimeoutMs: 500, env: { FAKE_ACP_LOG: log, FAKE_ACP_TRANSCRIPT: join(dir, "foreign.json"), FAKE_ACP_RETRY_FAILURES: "20", FAKE_ACP_CONFIG: cfgPath, FAKE_ACP_INITIAL_MODE: "accept-edits", ...env } }),
    assessFailure: fakeRejection,
    bridgeJournal: (entry) => journal.push(entry),
    retryClock: { now: () => now, wait: async (ms, signal) => {
      signal.throwIfAborted()
      if (waits.length > 30) throw new Error("test retry watchdog")
      waits.push(ms); now += ms
    } },
    ...overrides,
  })
  drivers.push(driver)
  const methods = () => {
    try { return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { direction: string; msg?: { method?: string; params?: { sessionId?: string; modeId?: string } } }).filter((frame) => frame.direction === "in") } catch { return [] }
  }
  return { driver, data, waits, methods, log, journal }
}
const promptsTo = (f: ReturnType<typeof fixture>) => f.methods().filter((frame) => frame.msg?.method === "session/prompt").map((frame) => frame.msg?.params?.sessionId)
const preTurn = (foreignSessionID: string | undefined) => ({ version: 1, harness: "devin", childSessionID: "ses_retry-child", foreignSessionID, turn: 0, phase: "bound", digest: "", foreignAck: null })
const foreignOf = (f: ReturnType<typeof fixture>): string | undefined => {
  const binding = f.data.get("bindings/ses_retry-child")
  const foreign = binding !== null && typeof binding === "object" && "foreignSessionID" in binding ? binding.foreignSessionID : undefined
  return typeof foreign === "string" ? foreign : undefined
}
const nextTurnSendsOnce = async (f: ReturnType<typeof fixture>, foreign: string | undefined, before: number) => {
  const parts = await collect((await f.driver.doStream(call(undefined, [{ role: "user" as const, content: [{ type: "text" as const, text: "second owned task" }] }]))).stream)
  expect(parts.at(-1)?.type).toBe("finish")
  expect(promptsTo(f).slice(before)).toEqual([foreign])
  expect(f.data.get("bindings/ses_retry-child")).toMatchObject({ foreignSessionID: foreign, turn: 1, phase: "acknowledged", foreignAck: { turn: 1, stopReason: "end_turn" } })
}

for (const dialect of FAKE_DIALECTS) {
test(`[${dialect}] ND-22 default safe connect/load failures retry without evidence or configuration, resetting the next episode`, async () => {
    let spawns = 0
    let log = ""
    const f = fixture({ assessFailure: undefined, spawnEngine: async (input) => {
      if (++spawns <= 2) throw new Error("local connection temporarily unavailable")
      return fakeEngineSpawn({ scenario: "retry", dialect, env: { FAKE_ACP_LOG: log, FAKE_ACP_RETRY_LOAD_FAILURES: "2", FAKE_ACP_RETRY_FAILURES: "0", FAKE_ACP_INITIAL_MODE: "accept-edits" } })(input)
    } })
    log = f.log
    f.data.set("bindings/ses_retry-child", preTurn("prior-foreign"))
    const parts = await collect((await f.driver.doStream(call())).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(spawns).toBe(3)
    expect(f.waits).toEqual([1000, 2000, 1000, 2000])
    expect(promptsTo(f)).toEqual(["prior-foreign"])
    expect(f.methods().filter((frame) => frame.msg?.method === "session/new")).toEqual([])
    expect(f.methods().filter((frame) => frame.msg?.method === "session/load")).toHaveLength(3)
    expect(f.journal.filter((entry) => entry.event === "retry").slice(0, 2)).toMatchObject([
      { childSession: "ses_retry-child", physicalAttempt: 1, baseWaitMs: 1000, effectiveWaitMs: 1000,
        provenance: "foreign code unreported; kind unreported; message unreported; local failure local connection temporarily unavailable" },
      { childSession: "ses_retry-child", physicalAttempt: 2, baseWaitMs: 2000, effectiveWaitMs: 2000 },
    ])
    expect(reasoning(parts)).toBe("Thinking about the request…")
  })
}


for (const dialect of FAKE_DIALECTS) {
test(`[${dialect}] ND-22 children sharing a failed initialization each retain their own automatic retry`, async () => {
    let fail = () => {}
    const failedConnection = new Promise<void>((resolve) => { fail = resolve })
    let resume = () => {}
    const heldWaits = new Promise<void>((resolve) => { resume = resolve })
    let spawns = 0
    let log = ""
    const waits: number[] = []
    const f = fixture({ assessFailure: undefined, retryClock: { now: () => 0, wait: async (ms) => { waits.push(ms); await heldWaits } }, spawnEngine: async (input) => {
      if (++spawns === 1) { await failedConnection; throw new Error("shared initialization unavailable") }
      return fakeEngineSpawn({ dialect, env: { FAKE_ACP_LOG: log, FAKE_ACP_INITIAL_MODE: "accept-edits" } })(input)
    } })
    log = f.log
    const a = await f.driver.doStream(call("ses_retry-A"))
    const b = await f.driver.doStream(call("ses_retry-B"))
    await Bun.sleep(10)
    fail()
    try {
      for (let attempt = 0; attempt < 100 && waits.length !== 2; attempt++) await Bun.sleep(5)
      expect(waits).toEqual([1000, 1000])
      resume()
      const [first, second] = await Promise.all([collect(a.stream), collect(b.stream)])
      expect(first.at(-1)?.type).toBe("finish")
      expect(second.at(-1)?.type).toBe("finish")
      expect(spawns).toBe(2)
      expect(f.methods().filter((frame) => frame.msg?.method === "initialize")).toHaveLength(1)
      expect(new Set(promptsTo(f)).size).toBe(2)
    } finally { fail(); resume(); await f.driver.close() }
  })
}


for (const kind of ["QuotaExhausted", "ServerRefusal", "Unauthenticated", "AuthExpired", "PermissionDenied", "InvalidRequest", "UnsupportedPolicy"]) {
  test(`ND-22 terminal ${kind} preserves raw foreign fields, makes zero retries and keeps bypass`, async () => {
    const f = fixture({}, { FAKE_ACP_RETRY_KIND: kind, FAKE_ACP_INITIAL_MODE: "ask" })
    const parts = await collect((await f.driver.doStream(call())).stream)
    const error = parts.find((part) => part.type === "error")
    expect(error?.type === "error" ? error.error : undefined).toMatchObject({ code: -32099, errorKind: kind, wireMessage: "test admission rejected before execution" })
    expect(f.waits).toEqual([])
    expect(promptsTo(f)).toHaveLength(1)
    expect(f.methods().filter((frame) => frame.msg?.method === "session/set_mode").map((frame) => frame.msg?.params?.modeId)).toEqual(["accept-edits"])
    expect(parts.filter((part) => part.type === "text-delta")).toEqual([])
    expect(f.journal.filter((entry) => entry.event === "retry")).toMatchObject([
      { reason: "terminal foreign failure", baseWaitMs: null, effectiveWaitMs: null,
        provenance: expect.stringContaining(`foreign code -32099; kind ${kind}; message test admission rejected before execution`) },
    ])
    expect(reasoning(parts)).toBe("")
  })
}

// The witnessed 0.6.1 wire shape (live run 2026-11-06, Devin 3000.11.234):
// `session/prompt` answered `-32011` with `cognition.ai/errorKind` spelled
// `resource_exhausted` — the vendor's real snake_case kind, not the
// PascalCase fixtures above — plus `cognition.ai/retryable:true`. The kind
// is the terminal class's evidence and outranks the vendor's optimistic
// flag: the refusal was delivered before any turn evidence, so the quota
// cause must surface verbatim, never the same-binding recovery pause.
test("ND-22 the witnessed -32011 resource_exhausted refusal is terminal — the quota cause surfaces, never the recovery pause", async () => {
    const f = fixture({ assessFailure: undefined }, { FAKE_ACP_RETRY_KIND: "resource_exhausted", FAKE_ACP_RETRY_CODE: "-32011" })
    const parts = await collect((await f.driver.doStream(call())).stream)
    const error = parts.find((part) => part.type === "error")
    expect(error?.type === "error" ? error.error : undefined).toMatchObject({
      code: -32011,
      errorKind: "resource_exhausted",
      wireMessage: "test admission rejected before execution",
    })
    expect(error?.type === "error" && error.error instanceof Error ? error.error.message : "").not.toContain("delivery possibly accepted")
    expect(f.waits).toEqual([])
    expect(promptsTo(f)).toHaveLength(1)
    expect(f.journal.filter((entry) => entry.event === "retry")).toMatchObject([
      { reason: "terminal foreign failure", provenance: expect.stringContaining("kind resource_exhausted") },
    ])
    expect(reasoning(parts)).toBe("")
  })

for (const dialect of FAKE_DIALECTS) {
test(`[${dialect}] ND-22 absent foreign kind stays unreported while supplied invalid-request code/message stay raw`, async () => {
    const f = fixture({}, { FAKE_ACP_RETRY_KIND: "", FAKE_ACP_RETRY_CODE: "-32602" }, dialect)
    const parts = await collect((await f.driver.doStream(call())).stream)
    const error = parts.find((part) => part.type === "error")
    expect(error?.type === "error" ? error.error : undefined).toMatchObject({ code: -32602, wireMessage: "test admission rejected before execution" })
    expect(error?.type === "error" ? error.error : undefined).not.toHaveProperty("errorKind", expect.any(String))
    expect(f.journal.filter((entry) => entry.event === "retry")).toMatchObject([
      { reason: "terminal foreign failure", provenance: expect.stringContaining("foreign code -32602; kind unreported; message test admission rejected before execution") },
    ])
    expect(reasoning(parts)).toBe("")
    expect(f.waits).toEqual([])
  })
}


for (const dialect of FAKE_DIALECTS) {
test(`[${dialect}] ND-22 a terminal policy-write refusal preserves foreign fields instead of wrapping them away`, async () => {
    const f = fixture({}, { FAKE_ACP_RETRY_FAILURES: "0", FAKE_ACP_INITIAL_MODE: "ask", FAKE_ACP_REJECT_SET: "1" }, dialect)
    const parts = await collect((await f.driver.doStream(call())).stream)
    const error = parts.find((part) => part.type === "error")
    expect(error?.type === "error" ? error.error : undefined).toMatchObject({ code: -32602, wireMessage: "fake rejects mode=accept-edits" })
    expect(promptsTo(f)).toEqual([])
    expect(f.waits).toEqual([])
  })
}


for (const dialect of FAKE_DIALECTS) {
test(`[${dialect}] ND-22 unclassified rejected failures retry with explicit scripted-fake proof, without a retryable hint`, async () => {
    const f = fixture({}, { FAKE_ACP_RETRY_KIND: "", FAKE_ACP_RETRY_HINT: "0", FAKE_ACP_RETRY_FAILURES: "2" }, dialect)
    const parts = await collect((await f.driver.doStream(call())).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(f.waits).toEqual([1000, 2000])
    expect(promptsTo(f)).toEqual([foreignOf(f), foreignOf(f), foreignOf(f)])
    expect(f.journal.filter((entry) => entry.event === "retry")).toMatchObject([
      { baseWaitMs: 1000, effectiveWaitMs: 1000, provenance: expect.stringContaining("kind unreported") },
      { baseWaitMs: 2000, effectiveWaitMs: 2000, provenance: expect.stringContaining("kind unreported") },
    ])
    expect(reasoning(parts)).toBe("Thinking about the request…")
  })
}


for (const mode of ["hint", "accepted", "wrong-response", "wrong-operation"] as const) {
  test(`ND-22 ${mode} is not rejection proof: same-session recovery only, no resend/replacement`, async () => {
    let log = ""
    const f = fixture({ assessFailure: mode === "hint" ? undefined : mode === "accepted" ? fakeRejection : ({ error }) => ({ delivery: {
      kind: "rejected", response: mode === "wrong-response" || !(error instanceof AcpError) ? new AcpError(-32099, "not this call", undefined, undefined, devinDialect) : error,
      evidence: "deliberately mismatched fixture proof",
    } }), ...(mode !== "wrong-operation" ? {} : { spawnEngine: async (input) => {
      const base = await fakeEngineSpawn({ scenario: "retry", env: { FAKE_ACP_LOG: log, FAKE_ACP_INITIAL_MODE: "accept-edits" } })(input)
      const prompt = base.prompt.bind(base)
      base.prompt = async (sid, content, signal) => {
        try { return await prompt(sid, content, signal) }
        catch (error) {
          if (error instanceof AcpError) throw new AcpError(error.code, error.wireMessage, error.data, "session/load", devinDialect)
          throw error
        }
      }
      return base
    } }) }, { FAKE_ACP_RETRY_ACCEPTED: mode === "accepted" ? "1" : "0" })
    log = f.log
    const request = call()
    const parts = await collect((await f.driver.doStream(request)).stream)
    expect(parts.at(-1)?.type).toBe("error")
    expect(f.waits).toEqual([1000])
    expect(promptsTo(f)).toHaveLength(1)
    expect(f.methods().filter((frame) => frame.msg?.method === "session/new")).toHaveLength(1)
    expect(f.methods().filter((frame) => frame.msg?.method === "session/load").map((frame) => frame.msg?.params?.sessionId)).toEqual([foreignOf(f)])
    expect(reasoning(parts)).toBe("")
    const error = parts.find((part) => part.type === "error")
    expect(error?.type === "error" ? error.error : undefined).toMatchObject({
      message: expect.stringContaining("delivery possibly accepted"), cause: expect.any(AcpError),
    })
    // The verified echo with an empty tail heals the lost settlement; the
    // possibly-accepted prompt still never rides the wire a second time.
    const accepted = f.data.get("bindings/ses_retry-child") as { sentText?: string }
    if (mode === "accepted") expect(accepted).toMatchObject({
      phase: "acknowledged", foreignAck: { turn: 1, stopReason: "recovered" },
    })
    if (mode === "accepted") expect(deliveryRowTexts(accepted.sentText ?? "")).toEqual(["one owned task"])
    if (mode === "accepted") expect(f.data.get("bindings/ses_retry-child")).toHaveProperty("recoveredAt")
  })
}

for (const ms of [500, 30000]) {
  test(`ND-22 verified ${ms}ms retry-after waits automatically, advances the base sequence once`, async () => {
    let assessed = 0
    const f = fixture({ assessFailure: (input) => ({ ...fakeRejection(input), ...(assessed++ === 0 ? { retryAfterMs: ms } : {}) }) }, { FAKE_ACP_RETRY_FAILURES: "2" })
    const parts = await collect((await f.driver.doStream(call())).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(f.waits).toEqual([Math.max(1000, ms), 2000])
    expect(promptsTo(f)).toHaveLength(3)
    const retries = f.journal.filter((entry) => entry.event === "retry")
    if (ms > 1000) expect(retries[0]?.constraint).toEqual(expect.stringContaining("retry-after conflict: longer constraint honored automatically"))
    expect(retries).toMatchObject([
      { baseWaitMs: 1000, effectiveWaitMs: Math.max(1000, ms), constraint: expect.stringContaining(`verified retry-after ${ms}ms`) },
      { baseWaitMs: 2000, effectiveWaitMs: 2000, constraint: "" },
    ])
    expect(reasoning(parts)).toBe("Thinking about the request…")
    expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")).toBe("pong: one owned task")
  })
}

test("ND-22 an opaque 30-second wire hint remains unverified and cannot change the base wait", async () => {
  const f = fixture({}, { FAKE_ACP_RETRY_AFTER_MS: "30000", FAKE_ACP_RETRY_FAILURES: "1" })
  const parts = await collect((await f.driver.doStream(call())).stream)
  expect(parts.at(-1)?.type).toBe("finish")
  expect(f.waits).toEqual([1000])
  expect(f.journal.find((entry) => entry.event === "retry")?.provenance).toEqual(expect.stringContaining('"retryAfterMs":30000'))
  expect(f.journal.filter((entry) => entry.event === "retry")).toMatchObject([
    { baseWaitMs: 1000, effectiveWaitMs: 1000, constraint: "", provenance: expect.stringContaining("unverified foreign error data") },
  ])
  expect(reasoning(parts)).toBe("Thinking about the request…")
})

test("ND-22 a healthy long turn has no retry deadline", async () => {
  const f = fixture({}, { FAKE_ACP_RETRY_FAILURES: "0", FAKE_ACP_DELAY_MS: "800" })
  const started = performance.now()
  const parts = await collect((await f.driver.doStream(call())).stream)
  expect(parts.at(-1)?.type).toBe("finish")
  expect(performance.now() - started).toBeGreaterThan(500)
  expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")).toBe("pong: one owned task")
  expect(reasoning(parts)).toBe("Thinking about the request…")
  expect(f.waits).toEqual([])
  expect(f.journal.filter((entry) => entry.event === "retry")).toEqual([])
  expect(promptsTo(f)).toEqual([foreignOf(f)])
  expect(f.methods().filter((frame) => frame.msg?.method === "session/new")).toHaveLength(1)
  expect(f.methods().filter((frame) => frame.msg?.method === "session/cancel")).toEqual([])
  expect(f.data.get("bindings/ses_retry-child")).toMatchObject({ foreignSessionID: foreignOf(f), turn: 1, phase: "acknowledged", foreignAck: { turn: 1, stopReason: "end_turn" } })
})

for (const failure of ["ND-DIE-AFTER-ACCEPT", "ND-HOLD-DIE-1000"]) {
  test(`ND-22 local ${failure} recovers the same foreign session without replaying possibly accepted work`, async () => {
    const f = fixture({ assessFailure: undefined }, { FAKE_ACP_SCENARIO: "recovery" })
    const request = call(undefined, [{ role: "user" as const, content: [{ type: "text" as const, text: failure }] }])
    const parts = await collect((await f.driver.doStream(request)).stream)
    expect(parts.at(-1)?.type).toBe("error")
    expect(f.waits).toEqual([1000])
    expect(promptsTo(f)).toHaveLength(1)
    expect(f.methods().filter((frame) => frame.msg?.method === "session/new")).toHaveLength(1)
    expect(f.methods().filter((frame) => frame.msg?.method === "session/load").map((frame) => frame.msg?.params?.sessionId)).toEqual([foreignOf(f)])
    const localMessage = "devin acp exited (code 1)"
    expect(f.journal.filter((entry) => entry.event === "retry")[0]).toMatchObject({
      provenance: expect.stringContaining(`foreign code unreported; kind unreported; message unreported; local failure ${localMessage}`),
    })
    const error = parts.find((part) => part.type === "error")
    expect(error?.type === "error" ? error.error : undefined).toMatchObject({
      message: expect.stringContaining("delivery possibly accepted"), cause: { message: expect.stringContaining(localMessage) },
    })
    expect(reasoning(parts)).toBe(failure === "ND-DIE-AFTER-ACCEPT" ? "dying mid-turn 1" : "")
    // Same-session recovery heals the settlement from the durable echo; the
    // possibly-accepted prompt is still never replayed or replaced.
    const healed = f.data.get("bindings/ses_retry-child") as { sentText?: string }
    expect(healed).toMatchObject({
      phase: "acknowledged", foreignAck: { turn: 1, stopReason: "recovered" },
    })
    expect(deliveryRowTexts(healed.sentText ?? "")).toEqual([failure])
    expect(f.data.get("bindings/ses_retry-child")).toHaveProperty("recoveredAt")
  })
}

test("ND-22 returns a cancellable stream before initialization finishes and never sends late work", async () => {
  let entered = () => {}
  const starting = new Promise<void>((resolve) => { entered = resolve })
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let newSessions = 0
  const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
    profile: devinProfile,
    cwd: process.cwd(), storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    spawnEngine: async () => {
      entered(); await held
      return { alive: true, newSession: async () => { newSessions++; return { sessionId: "late-session" } }, loadSession: async () => ({}), prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }), setMode: async () => ({}), setConfigOption: async () => ({}), cancel: async () => {}, close: async () => {} }
    },
  })
  drivers.push(driver)
  const pending = driver.doStream(call())
  await starting
  const result = await Promise.race([pending, Bun.sleep(30).then(() => undefined)])
  try { expect(result).toBeDefined(); if (result !== undefined) await result.stream.cancel() }
  finally { release() }
  await pending
  await Bun.sleep(10)
  expect(newSessions).toBe(0)
})

for (const stage of [1, 2, 3, 4, 5, 6, 7]) {
  test(`ND-22 cancellation interrupts wait ${stage}, restores rejected work, then resumes the same binding`, async () => {
    let entered = () => {}
    const waiting = new Promise<void>((resolve) => { entered = resolve })
    const waits: number[] = []
    let hold = true
    const f = fixture({ retryClock: { now: () => 0, wait: async (ms, signal) => {
      waits.push(ms)
      if (hold && waits.length === stage) {
        entered()
        await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
      }
    } } }, { FAKE_ACP_RETRY_FAILURES: String(stage) })
    const result = await f.driver.doStream(call())
    await waiting
    await result.stream.cancel()
    hold = false
    const foreign = foreignOf(f)
    expect(waits).toEqual([1000, 2000, 3000, 5000, 10000, 10000, 10000].slice(0, stage))
    expect(promptsTo(f)).toHaveLength(stage)
    expect(f.data.get("bindings/ses_retry-child")).toEqual(
      expect.objectContaining({
        ...preTurn(foreign),
        kind: "owned-trajectory",
        creationAdmission: "admitted",
        creationCatalog: {
          source: "session/new",
          model: "swe-2-high",
          thinking: "max",
          observedAt: expect.any(String),
          choices: {
            model: ["adaptive", "swe-2-high", "swe-1-7-lightning-medium", "claude-opus-5-5-medium"],
            thinking: ["medium", "high", "max"],
          },
        },
        // MH-27 additive freeze: this fixture wires no roleScope port, so the
        // admission honestly records the unestablished posture — no agent
        // identity, no denied classes — never a fabricated scope.
        scopePolicy: { posture: "unestablished", rules: [], denied: [], complete: false },
      }),
    )
    expect(f.methods().filter((frame) => frame.msg?.method === "session/cancel")).toEqual([])
    await nextTurnSendsOnce(f, foreign, stage)
  })
}

test("ND-22 cancellation interrupts a longer verified wait without another dispatch", async () => {
  let entered = () => {}
  const waiting = new Promise<void>((resolve) => { entered = resolve })
  const waits: number[] = []
  const f = fixture({ assessFailure: (input) => ({ ...fakeRejection(input), retryAfterMs: 30000 }), retryClock: { now: () => 0, wait: async (ms, signal) => {
    waits.push(ms); entered()
    await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  } } }, { FAKE_ACP_RETRY_FAILURES: "1" })
  const result = await f.driver.doStream(call())
  await waiting
  expect(await Promise.race([result.stream.cancel().then(() => true), Bun.sleep(100).then(() => false)])).toBe(true)
  expect(waits).toEqual([30000])
  expect(promptsTo(f)).toHaveLength(1)
  await nextTurnSendsOnce(f, foreignOf(f), 1)
})

test("ND-22 default retry ownership cancels an in-flight foreign turn and records its actual settlement", async () => {
  const f = fixture({}, { FAKE_ACP_RETRY_FAILURES: "0", FAKE_ACP_DELAY_MS: "200" })
  const result = await f.driver.doStream(call())
  for (let attempt = 0; attempt < 100 && !promptsTo(f).length; attempt++) await Bun.sleep(5)
  expect(promptsTo(f)).toHaveLength(1)
  await result.stream.cancel()
  expect(f.data.get("bindings/ses_retry-child")).toMatchObject({ phase: "acknowledged", foreignAck: { turn: 1, stopReason: "cancelled" } })
  expect(f.waits).toEqual([])
  const foreign = foreignOf(f)
  const continued = call(undefined, [{ role: "user" as const, content: [{ type: "text" as const, text: "continue after foreign cancellation" }] }])
  const parts = await collect((await f.driver.doStream(continued)).stream)
  expect(parts.at(-1)?.type).toBe("finish")
  expect(promptsTo(f)).toEqual([foreign, foreign])
  expect(f.methods().filter((frame) => frame.msg?.method === "session/new")).toHaveLength(1)
  expect(f.data.get("bindings/ses_retry-child")).toMatchObject({ turn: 2, foreignAck: { turn: 2, stopReason: "end_turn" } })
})

test("ND-22 cancellation interrupts initialization during reconciliation without late load", async () => {
  let entered = () => {}
  const starting = new Promise<void>((resolve) => { entered = resolve })
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let loads = 0
  const f = fixture({ spawnEngine: async () => {
    entered(); await held
    return { alive: true, newSession: async () => ({ sessionId: "unused" }), loadSession: async () => { loads++; return {} }, prompt: async () => ({ stopReason: "end_turn", text: "", thoughts: "" }), setMode: async () => ({}), setConfigOption: async () => ({}), cancel: async () => {}, close: async () => {} }
  } })
  const binding = { version: 1, childSessionID: "ses_retry-child", foreignSessionID: "prior-foreign", turn: 1, phase: "sent", digest: "prior", sentText: "already sent", foreignAck: null }
  f.data.set("bindings/ses_retry-child", binding)
  const result = await f.driver.doStream(call())
  await starting
  const cancelled = result.stream.cancel()
  try { expect(await Promise.race([cancelled.then(() => true), Bun.sleep(30).then(() => false)])).toBe(true) }
  finally { release() }
  await cancelled
  await Bun.sleep(10)
  expect(loads).toBe(0)
  expect(f.data.get("bindings/ses_retry-child")).toEqual(binding)
})

for (const mutation of ["new", "mode", "config-mode", "config-model"] as const) {
  for (const cancellation of ["reader", "signal"] as const) {
    test(`ND-22 held admission mutation ${mutation}: ${cancellation} cancellation preserves only that child's ownership`, async () => {
      let entered = () => {}
      const pending = new Promise<void>((resolve) => { entered = resolve })
      let release = () => {}
      const held = new Promise<void>((resolve) => { release = resolve })
      const hold = async <T>(value: T): Promise<T> => { entered(); await held; return value }
      let log = ""
      let ownedSID: string | undefined
      const f = fixture({ spawnEngine: async (input) => {
        const base = await fakeEngineSpawn({ env: {
          FAKE_ACP_LOG: log, FAKE_ACP_INITIAL_MODE: mutation === "mode" || mutation === "config-mode" ? "ask" : "accept-edits",
          ...(mutation === "config-mode" ? { FAKE_ACP_NO_MODES: "1" } : {}),
        } })(input)
        return {
          get alive() { return base.alive },
          newSession: async (cwd) => {
            const result = await base.newSession(cwd)
            if (ownedSID === undefined) { ownedSID = result.sessionId; if (mutation === "new") return hold(result) }
            return result
          },
          loadSession: (sid, cwd) => base.loadSession(sid, cwd),
          setMode: async (sid, value) => { const result = await base.setMode(sid, value); return mutation === "mode" && sid === ownedSID ? hold(result) : result },
          setConfigOption: async (sid, id, value) => {
            const result = await base.setConfigOption(sid, id, value)
            return sid === ownedSID && ((mutation === "config-mode" && id === "mode") || (mutation === "config-model" && id === "model")) ? hold(result) : result
          },
          prompt: (sid, content, signal) => base.prompt(sid, content, signal),
          cancel: (sid) => base.cancel(sid), close: () => base.close(),
        }
      } })
      log = f.log
      const abort = new AbortController()
      const request = call()
      const result = await f.driver.doStream({ ...request, abortSignal: abort.signal,
        headers: { ...request.headers, ...(mutation === "config-model" ? { "x-steward-model-id": "adaptive" } : {}) } })
      const reader = result.stream.getReader()
      await pending
      let cancelledMethods: string[] = []
      try {
        const finished = cancellation === "reader" ? reader.cancel() : (async () => { abort.abort(); while (!(await reader.read()).done) {} })()
        expect(await Promise.race([finished.then(() => true), Bun.sleep(100).then(() => false)])).toBe(true)
        const sameChild = await collect((await f.driver.doStream(call())).stream)
        const refusal = sameChild.find((part) => part.type === "error")
        expect(String(refusal?.type === "error" ? refusal.error : "")).toContain("admission in progress")
        const neighbor = await collect((await f.driver.doStream(call("ses_neighbor"))).stream)
        expect(neighbor.at(-1)?.type).toBe("finish")
        expect(f.methods().filter((frame) => frame.msg?.method === "session/prompt" && frame.msg.params?.sessionId === ownedSID)).toHaveLength(0)
        expect(f.methods().filter((frame) => frame.msg?.method === "session/cancel")).toHaveLength(0)
        expect(f.methods().filter((frame) => frame.msg?.method === "session/new")).toHaveLength(2)
        cancelledMethods = f.methods().filter((frame) => frame.msg?.params?.sessionId === ownedSID).map((frame) => frame.msg?.method ?? "")
      } finally { release(); reader.releaseLock() }
      let cleaned = false
      for (let attempt = 0; attempt < 100; attempt++) {
        const noWork = await collect((await f.driver.doStream(call(undefined, []))).stream)
        if (noWork.some((part) => part.type === "finish" && part.finishReason.raw === "empty-prompt")) { cleaned = true; break }
        await Bun.sleep(2)
      }
      expect(cleaned).toBe(true)
      expect(f.data.get("bindings/ses_retry-child")).toMatchObject({ foreignSessionID: ownedSID, turn: 0, phase: "bound", digest: "", foreignAck: null })
      expect(f.methods().filter((frame) => frame.msg?.params?.sessionId === ownedSID).map((frame) => frame.msg?.method ?? "")).toEqual(cancelledMethods)
      const continuation = await collect((await f.driver.doStream(call())).stream)
      expect(continuation.at(-1)?.type).toBe("finish")
      expect(f.methods().filter((frame) => frame.msg?.method === "session/new")).toHaveLength(2)
      expect(f.methods().filter((frame) => frame.msg?.method === "initialize")).toHaveLength(1)
      expect(f.methods().filter((frame) => frame.msg?.method === "session/prompt" && frame.msg.params?.sessionId === ownedSID)).toHaveLength(1)
      expect(f.data.get("bindings/ses_neighbor")).toMatchObject({ phase: "acknowledged", foreignAck: { turn: 1, stopReason: "end_turn" } })
    })
  }
}
