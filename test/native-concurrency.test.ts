import { verifiedChildParentage } from "./support/parentage"
import { afterEach, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError } from "../src/acp"
import type { AcpEvents, PromptContent, PromptOutcome, SessionUpdate } from "../src/acp"
import type { HarnessEngine } from "../src/engine-port"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationDriverOptions,
} from "../src/opencode/provider-adapter"
import { deliveryRowTexts, stampCallNative } from "./support/native-inputs"
import { devinProfile } from "../src/harness-profile"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { FAKE_DIALECTS, stubMeta, wireDialectFor, type FakeDialect } from "./support/engine"

// ND-24: two native children overlap through one driver. The engine below is a
// double for the ACP wire boundary only: it holds each `session/prompt` until
// the test releases it, so "both in flight before either settles" is observed,
// not assumed. Fixture IDs/outcomes are not native job or parent-delivery proof.

const drivers: NativeDelegationDriver[] = []
afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close()
})

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (error: unknown) => void
}
const deferred = <T>(): Deferred<T> => {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

interface WireCall {
  readonly method: string
  readonly sessionId?: string
  readonly text?: string
}

const promptText = (content: string | PromptContent[]): string =>
  typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? [part.text] : []).join("")

// ND-37: a recorded session/prompt text is the canonical <native-delivery>
// envelope — a query text matches when it IS the payload or one of the
// envelope's row texts (transcript/pending) verbatim.
const callRows = (text: string | undefined): readonly string[] => {
  if (text === undefined) return []
  if (!text.includes("<native-delivery>")) return [text]
  return deliveryRowTexts(text)
}
const callMatches = (call: WireCall, query: string): boolean => callRows(call.text).includes(query)

const controlledEngine = (options: {
  readonly promptFailures?: Readonly<Record<string, number>>
  readonly dialect?: FakeDialect
} = {}) => {
  const wire: WireCall[] = []
  const held = new Map<string, Deferred<PromptOutcome>>()
  const loads = new Map<string, Deferred<void>>()
  const failures = new Map(Object.entries(options.promptFailures ?? {}))
  let events: AcpEvents | undefined
  let created = 0
  const modes = { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }, { id: "default", name: "Default" }] }
  const engine: HarnessEngine = {
    alive: true,
    newSession: async () => {
      const sessionId = `foreign-session-${++created}`
      wire.push({ method: "session/new", sessionId })
      return { sessionId, modes }
    },
    loadSession: async (sessionId) => {
      wire.push({ method: "session/load", sessionId })
      await loads.get(sessionId)?.promise
      return { modes }
    },
    listSessions: async () => ({ sessions: [] }),
    prompt: async (sessionId, content) => {
      const text = promptText(content)
      wire.push({ method: "session/prompt", sessionId, text })
      const failureKey = callRows(text).find((row) => (failures.get(row) ?? 0) > 0)
      if (failureKey !== undefined) {
        failures.set(failureKey, failures.get(failureKey)! - 1)
        throw new AcpError(-32029, "test admission rejected before execution", undefined, "session/prompt", wireDialectFor(options.dialect ?? "devin"))
      }
      const turn = deferred<PromptOutcome>()
      held.set(sessionId, turn)
      return turn.promise
    },
    cancel: async (sessionId) => {
      wire.push({ method: "session/cancel", sessionId })
      held.get(sessionId)?.resolve({ stopReason: "cancelled", text: "", thoughts: "" })
    },
    setMode: async (sessionId) => { wire.push({ method: "session/set_mode", sessionId }); return {} },
    setConfigOption: async (sessionId) => { wire.push({ method: "session/set_config_option", sessionId }); return {} },
    close: async () => {},
  }
  return {
    wire,
    spawnEngine: async (input: { cwd: string; events: AcpEvents }) => { events = input.events; return engine },
    // Foreign traffic for one session, delivered the way the ACP client does.
    // Emit through the same typed seam the client uses — the dialect
    // decides what `update._meta` means, exactly like the real boundary.
    emit: (sessionId: string, update: SessionUpdate) =>
      events?.onUpdate?.(sessionId, update, stubMeta(options.dialect ?? "devin", update)),
    promptFor: (text: string) => wire.find((call) => call.method === "session/prompt" && callMatches(call, text))?.sessionId,
    inFlight: (sessionId: string) => held.has(sessionId),
    release: (sessionId: string) => held.get(sessionId)?.resolve({ stopReason: "end_turn", text: "", thoughts: "" }),
    holdLoad: (sessionId: string) => { const gate = deferred<void>(); loads.set(sessionId, gate); return () => gate.resolve() },
    calls: (sessionId: string) => wire.filter((call) => call.sessionId === sessionId).map((call) => call.method),
  }
}

const until = async (condition: () => boolean, label: string): Promise<void> => {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return
    await Bun.sleep(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const store = () => {
  const data = new Map<string, unknown>()
  return { data, storage: { get: async (key: string) => data.get(key), set: async (key: string, value: unknown) => { data.set(key, value) }, remove: async (key: string) => { data.delete(key) } } }
}

const request = (child: string, text: string) =>
  stampCallNative({
    headers: { "x-opencode-session-id": child, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text }] }],
  })

const open = async (driver: NativeDelegationDriver, child: string, text: string) => {
  const reader = (await driver.doStream(request(child, text))).stream.getReader()
  const parts: LanguageModelV3StreamPart[] = []
  const done = (async () => {
    for (;;) {
      const next = await reader.read()
      if (next.done) return
      parts.push(next.value)
    }
  })()
  return { parts, done, cancel: () => reader.cancel() }
}

const terminals = (parts: readonly LanguageModelV3StreamPart[]) => parts.filter((part) => part.type === "finish" || part.type === "error")
const toolIds = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.flatMap((part) => part.type === "tool-call" || part.type === "tool-result" ? [`${part.type}:${part.toolCallId}`] : [])
const answer = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.flatMap((part) => part.type === "text-delta" ? [part.delta] : []).join("")
const errorText = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.flatMap((part) => part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []).join("\n")

const driverWith = (engine: ReturnType<typeof controlledEngine>, overrides: Partial<NativeDelegationDriverOptions> = {}) => {
  const { data, storage } = store()
  const driver = createNativeDelegationDriver({ sessionParentage: verifiedChildParentage(), profile: devinProfile, cwd: process.cwd(), storage, spawnEngine: engine.spawnEngine, ...overrides })
  drivers.push(driver)
  return { driver, data }
}

const toolCall = (dialect: FakeDialect, toolCallId: string, command: string): SessionUpdate => ({
  sessionUpdate: "tool_call",
  toolCallId,
  status: "pending",
  rawInput: { command },
  // The antigravity wire is vendor-free: no `_meta` at all — the typed
  // boundary then reports no foreign tool name (REQ-HARN-01).
  ...(dialect === "devin" ? { _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } } : {}),
})
const toolDone = (toolCallId: string, output: string): SessionUpdate => ({
  sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: { output },
})
const say = (text: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })

for (const dialect of FAKE_DIALECTS) {
  test(`[${dialect}] ND-24: two children are in flight together; interleaved foreign work stays on each child's own IDs and binding`, async () => {
    const engine = controlledEngine({ dialect })
    const { driver, data } = driverWith(engine)
    const a = await open(driver, "ses_child-A", "task for A")
    const b = await open(driver, "ses_child-B", "task for B")
    await until(() => engine.promptFor("task for A") !== undefined && engine.promptFor("task for B") !== undefined, "both foreign prompts")
    const foreignA = engine.promptFor("task for A") ?? ""
    const foreignB = engine.promptFor("task for B") ?? ""
    // Barrier: both prompts are physically held before either is released.
    expect(engine.inFlight(foreignA) && engine.inFlight(foreignB)).toBe(true)
    expect(foreignA).not.toBe(foreignB)

    engine.emit(foreignA, toolCall(dialect, "a-tool-1", "echo A1"))
    engine.emit(foreignB, toolCall(dialect, "b-tool-1", "echo B1"))
    engine.emit(foreignA, toolDone("a-tool-1", "A1 out"))
    engine.emit(foreignB, say("B says hi"))
    engine.emit(foreignA, toolCall(dialect, "a-tool-2", "echo A2"))
    engine.emit(foreignB, toolDone("b-tool-1", "B1 out"))
    engine.emit(foreignA, toolDone("a-tool-2", "A2 out"))
    engine.emit(foreignA, say("A says done"))
    await until(() => answer(a.parts) === "A says done" && answer(b.parts) === "B says hi", "interleaved deliveries")

    // B settles while A is still running: no cross-child wait.
    engine.release(foreignB)
    await b.done
    expect(terminals(a.parts)).toEqual([])
    expect(engine.inFlight(foreignA)).toBe(true)
    engine.release(foreignA)
    await a.done

    expect(toolIds(a.parts)).toEqual(["tool-call:a-tool-1", "tool-result:a-tool-1", "tool-call:a-tool-2", "tool-result:a-tool-2"])
    expect(toolIds(b.parts)).toEqual(["tool-call:b-tool-1", "tool-result:b-tool-1"])
    for (const [parts, child, foreign] of [[a.parts, "ses_child-A", foreignA], [b.parts, "ses_child-B", foreignB]] as const) {
      for (const part of parts) {
        if (part.type !== "tool-call") continue
        // Both the emitted frame and the boundary normalization vary per
        // dialect: devin's `_meta` reports "exec" (adapted to the shell card);
        // the vendor-free wire reports no name and earns the generic card.
        expect(part.toolName).toBe(dialect === "devin" ? "shell" : "devin-observation")
        expect(part.providerMetadata).toMatchObject({ "devin": { devin: { childSessionID: child, foreignSessionID: foreign, turn: 1 } } })
        expect(JSON.parse(part.input)).not.toHaveProperty("devin")
      }
      expect(terminals(parts).map((part) => part.type)).toEqual(["finish"])
    }
    expect(data.get("bindings/ses_child-A")).toMatchObject({ childSessionID: "ses_child-A", foreignSessionID: foreignA, turn: 1, phase: "acknowledged" })
    expect(data.get("bindings/ses_child-B")).toMatchObject({ childSessionID: "ses_child-B", foreignSessionID: foreignB, turn: 1, phase: "acknowledged" })
    expect(engine.calls(foreignA).filter((method) => method === "session/prompt")).toHaveLength(1)
    expect(engine.calls(foreignB).filter((method) => method === "session/prompt")).toHaveLength(1)
  })

  test(`[${dialect}] ND-24: cancelling child A cancels only A's foreign turn while B keeps streaming to one outcome`, async () => {
    const engine = controlledEngine({ dialect })
    const { driver, data } = driverWith(engine)
    const a = await open(driver, "ses_cancel-A", "cancel me")
    const b = await open(driver, "ses_cancel-B", "keep going")
    await until(() => engine.promptFor("cancel me") !== undefined && engine.promptFor("keep going") !== undefined, "both foreign prompts")
    const foreignA = engine.promptFor("cancel me") ?? ""
    const foreignB = engine.promptFor("keep going") ?? ""
    expect(engine.inFlight(foreignA) && engine.inFlight(foreignB)).toBe(true)

    await a.cancel()
    await a.done
    engine.emit(foreignB, say("B still working"))
    await until(() => answer(b.parts) === "B still working", "B progress after A cancel")
    expect(terminals(b.parts)).toEqual([])
    engine.release(foreignB)
    await b.done

    expect(engine.calls(foreignA)).toContain("session/cancel")
    expect(engine.calls(foreignB)).not.toContain("session/cancel")
    expect(terminals(b.parts).map((part) => part.type)).toEqual(["finish"])
    expect(data.get("bindings/ses_cancel-A")).toMatchObject({ foreignSessionID: foreignA, foreignAck: { turn: 1, stopReason: "cancelled" } })
    expect(data.get("bindings/ses_cancel-B")).toMatchObject({ foreignSessionID: foreignB, foreignAck: { turn: 1, stopReason: "end_turn" } })
  })

  test(`[${dialect}] ND-24: child A's retry wait holds neither B's turn nor its independent progress`, async () => {
    const engine = controlledEngine({ promptFailures: { "retry A": 1 }, dialect })
    const waiting = deferred<void>()
    const resume = deferred<void>()
    const journal: Record<string, unknown>[] = []
    const { driver } = driverWith(engine, {
      assessFailure: ({ error }) => ({ delivery: error instanceof AcpError && error.wireMessage === "test admission rejected before execution"
        ? { kind: "rejected", response: error, evidence: "controlled engine rejects before recording a turn" }
        : { kind: "unknown" } }),
      retryClock: { now: () => 0, wait: async () => { waiting.resolve(); await resume.promise } },
      bridgeJournal: (entry) => journal.push(entry),
    })
    const a = await open(driver, "ses_retry-A", "retry A")
    await waiting.promise
    const b = await open(driver, "ses_retry-B", "progress B")
    await until(() => engine.promptFor("progress B") !== undefined, "B prompt during A retry wait")
    const foreignB = engine.promptFor("progress B") ?? ""
    engine.emit(foreignB, say("B progressed"))
    engine.release(foreignB)
    await b.done
    expect(answer(b.parts)).toBe("B progressed")
    expect(terminals(b.parts).map((part) => part.type)).toEqual(["finish"])
    expect(terminals(a.parts)).toEqual([])

    resume.resolve()
    await until(() => engine.wire.filter((call) => callMatches(call, "retry A")).length === 2, "A retried prompt")
    const foreignA = engine.promptFor("retry A") ?? ""
    engine.release(foreignA)
    await a.done
    expect(terminals(a.parts).map((part) => part.type)).toEqual(["finish"])
    expect(journal.filter((entry) => entry.event === "retry")).toMatchObject([
      { childSession: "ses_retry-A", baseWaitMs: 1000, effectiveWaitMs: 1000, reason: "retrying failed operation" },
    ])
    expect(a.parts.filter((part) => part.type === "reasoning-delta")).toEqual([])
    expect(b.parts.filter((part) => part.type === "reasoning-delta")).toEqual([])
    expect(engine.wire.filter((call) => callMatches(call, "progress B"))).toHaveLength(1)
    expect(engine.wire.filter((call) => callMatches(call, "retry A"))).toHaveLength(2)
    expect(foreignA).not.toBe(foreignB)
  })

  test(`[${dialect}] ND-24: child A paused on an ambiguous turn does not hold child B`, async () => {
    const engine = controlledEngine({ dialect })
    const { driver, data } = driverWith(engine)
    data.set("bindings/ses_paused-A", {
      version: 1, childSessionID: "ses_paused-A", foreignSessionID: "foreign-paused-A", turn: 1, phase: "sent",
      digest: "earlier", sentText: "earlier task", foreignAck: null,
    })
    const releaseLoad = engine.holdLoad("foreign-paused-A")
    const a = await open(driver, "ses_paused-A", "next task for A")
    await until(() => engine.calls("foreign-paused-A").includes("session/load"), "A reconcile load")
    const b = await open(driver, "ses_paused-B", "task for B")
    await until(() => engine.promptFor("task for B") !== undefined, "B prompt while A reconciles")
    const foreignB = engine.promptFor("task for B") ?? ""
    engine.release(foreignB)
    await b.done
    expect(terminals(b.parts).map((part) => part.type)).toEqual(["finish"])
    expect(terminals(a.parts)).toEqual([])
    releaseLoad()
    await a.done
    expect(errorText(a.parts)).toContain("ambiguous and paused")
    expect(engine.calls("foreign-paused-A")).not.toContain("session/prompt")
  })

  test(`[${dialect}] ND-24: a stored binding naming a different child is refused before any load, policy or prompt`, async () => {
    const engine = controlledEngine({ dialect })
    const { driver, data } = driverWith(engine)
    data.set("bindings/ses_victim-B", {
      version: 1, childSessionID: "ses_owner-A", foreignSessionID: "foreign-owned-by-A", turn: 1, phase: "acknowledged",
      digest: "earlier", foreignAck: { turn: 1, stopReason: "end_turn" }, consumedInputs: ["msg_prior_owner"],
    })
    const b = await open(driver, "ses_victim-B", "adopt someone else's trajectory")
    await b.done
    expect(terminals(b.parts).map((part) => part.type)).toEqual(["error"])
    expect(errorText(b.parts)).toContain("belongs to session ses_owner-A")
    expect(engine.calls("foreign-owned-by-A")).toEqual([])
    expect(engine.wire.filter((call) => call.method === "session/prompt")).toEqual([])
    expect(data.get("bindings/ses_victim-B")).toMatchObject({ childSessionID: "ses_owner-A", turn: 1 })
  })

  test(`[${dialect}] ND-24: a second writer for a trajectory another child owns is refused, not adopted, and the owner's stream is untouched`, async () => {
    const engine = controlledEngine({ dialect })
    const { driver, data } = driverWith(engine)
    const a = await open(driver, "ses_writer-A", "owner turn")
    await until(() => engine.promptFor("owner turn") !== undefined, "owner prompt")
    const foreign = engine.promptFor("owner turn") ?? ""
    // A copied/stale record for another child claims A's live trajectory.
    data.set("bindings/ses_writer-B", {
      version: 1, childSessionID: "ses_writer-B", foreignSessionID: foreign, turn: 1, phase: "acknowledged",
      digest: "copied", foreignAck: { turn: 1, stopReason: "end_turn" }, consumedInputs: ["msg_prior_writer"],
    })
    const before = engine.calls(foreign)
    const b = await open(driver, "ses_writer-B", "competing write")
    await b.done
    expect(terminals(b.parts).map((part) => part.type)).toEqual(["error"])
    expect(errorText(b.parts)).toContain(`foreign trajectory ${foreign} is owned by child ses_writer-A`)
    expect(engine.calls(foreign)).toEqual(before)
    expect(engine.wire.some((call) => callMatches(call, "competing write"))).toBe(false)

    engine.emit(foreign, say("owner still routed"))
    await until(() => answer(a.parts) === "owner still routed", "owner delivery after refusal")
    engine.release(foreign)
    await a.done
    expect(answer(b.parts)).toBe("")
    expect(terminals(a.parts).map((part) => part.type)).toEqual(["finish"])
    expect(data.get("bindings/ses_writer-B")).toMatchObject({ digest: "copied", turn: 1 })

    // Still refused once the owner's turn has settled: ownership is not a busy flag.
    const later = await open(driver, "ses_writer-B", "competing write again")
    await later.done
    expect(errorText(later.parts)).toContain(`foreign trajectory ${foreign} is owned by child ses_writer-A`)
    expect(engine.wire.filter((call) => call.method === "session/prompt" && call.sessionId === foreign)).toHaveLength(1)
  })
}
