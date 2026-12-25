import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  antigravityDialect,
  Acp,
  AcpError,
  devinDialect,
  foreignToolUpdate,
  scrubSpawnEnv,
  standardDialect,
  stripLoaderEnv,
  type AcpClientCapabilities,
  type ReadTextFileParams,
  type SessionUpdate,
  type UpdateMeta,
  type WireDialect,
  type WriteTextFileParams,
} from "../src/acp"
import { composeSpawnEnv, parseInitializeResult } from "../src/acp-frames"
import { decodeSessionUpdate } from "../src/acp-requests"
import type { EngineSpawnInput } from "../src/engine-port"
import { listProcessGroupMembers, probeProcess, probeProcessGroup, signalProcessGroup } from "../src/cross-os-platform"
import {
  createProcessOwnership,
  type OwnedProcessReport,
} from "../src/process-ownership"
import { until } from "./support/drive"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { readCapturedEnv, restoreSavedEnv, setEnv, SPAWN_ENV_FIXTURE } from "./support/spawn-env"
import { testToken } from "./support/test-tokens"

const FAKE = new URL("./fake-acp.ts", import.meta.url).pathname

interface SpawnOptions {
  readonly scenario?: string
  readonly env?: Record<string, string>
  readonly requestTimeoutMs?: number
  readonly autoApprove?: boolean
  readonly events?: Parameters<typeof Acp.spawn>[0]["events"]
  readonly clientCapabilities?: Parameters<typeof Acp.spawn>[0]["clientCapabilities"]
  readonly dialect?: WireDialect
}

interface Frame {
  readonly direction: "in" | "out" | "meta"
  readonly msg?: {
    readonly id?: number | string
    readonly method?: string
    readonly params?: Record<string, unknown>
    readonly result?: unknown
    readonly error?: { code: number; message: string; data?: unknown }
  }
  readonly event?: string
}

const dirs: string[] = []
const clients: Acp[] = []

function logPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "fake-acp-"))
  dirs.push(dir)
  return join(dir, "wire.ndjson")
}

function readLog(path: string): Frame[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Frame)
}

function sentMethods(path: string): string[] {
  return readLog(path)
    .filter((f) => f.direction === "in" && f.msg?.method)
    .map((f) => f.msg!.method!)
}

async function spawnFake(path: string, options: SpawnOptions = {}): Promise<Acp> {
  const acp = await Acp.spawn({
    argv: [FAKE, "acp"],
    cwd: process.cwd(),
    autoApprove: options.autoApprove ?? false,
    requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
    env: {
      FAKE_ACP_LOG: path,
      FAKE_ACP_SCENARIO: options.scenario ?? "basic",
      ...(options.env ?? {}),
    },
    events: options.events,
    ...(options.clientCapabilities === undefined ? {} : { clientCapabilities: options.clientCapabilities }),
    dialect: options.dialect ?? devinDialect,
  })
  clients.push(acp)
  return acp
}

afterEach(async () => {
  for (const acp of clients.splice(0)) await acp.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  restoreSavedEnv()
})

describe("Acp over scripted fake", () => {
  test("handshake emits initialize → session/new → session/prompt in order, once each (REQ-LIFE-01)", async () => {
    const log = logPath()
    const acp = await spawnFake(log)
    const session = await acp.newSession(process.cwd())
    expect(session.sessionId).toContain("fake-session")
    expect(session.configOptions?.map((o) => o.id)).toEqual(["mode", "model", "thought_level"])

    const outcome = await acp.prompt(session.sessionId, "say hi")
    expect(outcome.stopReason).toBe("end_turn")
    expect(outcome.text).toContain("say hi")

    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
  })

  test("closes the probe session only when the peer advertises session/close", async () => {
    for (const [container, capability, advertised] of [
      ["sessionCapabilities", {}, true],
      ["sessionCapabilities", undefined, false],
      ["sessionCapabilities", null, false],
      ["sessionCapabilities", true, true],
      ["sessionCapabilities", [], false],
      ["session", {}, true],
      ["session", true, true],
      ["session", false, false],
    ] as const) {
      const log = logPath()
      const acp = await spawnFake(log, {
        env: { FAKE_ACP_INIT_CAPS: JSON.stringify({ [container]: { close: capability } }) },
      })
      const session = await acp.newSession(process.cwd())
      expect(await acp.closeSessionIfAdvertised(session.sessionId)).toBe(advertised)
      expect(sentMethods(log)).toEqual(advertised
        ? ["initialize", "session/new", "session/close"]
        : ["initialize", "session/new"])
      if (advertised) {
        expect(readLog(log).find((frame) => frame.msg?.method === "session/close")?.msg?.params)
          .toEqual({ sessionId: session.sessionId })
      }
    }
  }, 15_000)

  test("treats resource-not-found as a settled close", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      env: {
        FAKE_ACP_INIT_CAPS: JSON.stringify({ sessionCapabilities: { close: {} } }),
        FAKE_ACP_CLOSE_NOT_FOUND: "1",
      },
    })
    const session = await acp.newSession(process.cwd())
    expect(await acp.closeSessionIfAdvertised(session.sessionId)).toBe(true)
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/close"])
  }, 15_000)

  test("rejects a malformed close acknowledgement", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      env: {
        FAKE_ACP_INIT_CAPS: JSON.stringify({ sessionCapabilities: { close: {} } }),
        FAKE_ACP_CLOSE_MALFORMED: "1",
      },
    })
    const session = await acp.newSession(process.cwd())
    await expect(acp.closeSessionIfAdvertised(session.sessionId)).rejects.toThrow("no valid result")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/close"])
  }, 15_000)

  test("a second session/prompt while one is in flight never reaches the wire (PROH-05)", async () => {
    const log = logPath()
    const acp = await spawnFake(log, { env: { FAKE_ACP_DELAY_MS: "150" } })
    const session = await acp.newSession(process.cwd())
    const first = acp.prompt(session.sessionId, "first")
    await expect(acp.prompt(session.sessionId, "second")).rejects.toThrow(/prompt in flight/)
    await first
    const prompts = sentMethods(log).filter((m) => m === "session/prompt")
    expect(prompts).toHaveLength(1)
  })

  test("process exit mid-prompt rejects the pending request and flips alive (E9)", async () => {
    const log = logPath()
    const acp = await spawnFake(log, { scenario: "crash" })
    const session = await acp.newSession(process.cwd())
    await expect(acp.prompt(session.sessionId, "boom")).rejects.toThrow(/exited/)
    await Bun.sleep(30)
    expect(acp.alive).toBe(false)
  })

  test("malformed stdout lines are ignored; pending requests unaffected (E13)", async () => {
    const log = logPath()
    const acp = await spawnFake(log)
    // The fake emits the noise line in the same handler tick as the initialize
    // response, but pipe delivery can wake this process first — poll the log
    // rather than racing the child's append.
    await until(() => readLog(log).some((f) => f.direction === "out" && f.event === "noise"))
    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(session.sessionId, "still works")
    expect(outcome.text).toContain("still works")
  })

  test("permission request round-trips the user's optionId before the prompt resolves (REQ-PERM-01)", async () => {
    const log = logPath()
    const seen: string[] = []
    const acp = await spawnFake(log, {
      scenario: "permission",
      events: {
        onPermission: async (params) => {
          seen.push(params.toolCall?.title ?? "")
          return { outcome: "selected", optionId: params.options?.[0]?.optionId ?? "" }
        },
      },
    })
    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(session.sessionId, "needs approval")
    expect(outcome.stopReason).toBe("end_turn")
    expect(seen).toEqual(["Delete node_modules"])

    const frames = readLog(log)
    const answerIdx = frames.findIndex(
      (f) =>
        f.direction === "in" &&
        f.msg?.id === "srv-perm-1" &&
        (f.msg?.result as { outcome?: { optionId?: string } } | undefined)?.outcome?.optionId === "perm-allow-once",
    )
    const promptResultIdx = frames.findIndex(
      (f) => f.direction === "out" && f.msg?.result && (f.msg.result as { stopReason?: string }).stopReason === "end_turn",
    )
    expect(answerIdx).toBeGreaterThan(-1)
    expect(promptResultIdx).toBeGreaterThan(answerIdx)
  })

  test("autoApprove:false without a handler answers cancelled, never auto-selected (PROH-03)", async () => {
    const log = logPath()
    const acp = await spawnFake(log, { scenario: "permission", autoApprove: false })
    const session = await acp.newSession(process.cwd())
    await acp.prompt(session.sessionId, "needs approval")
    const answer = readLog(log).find((f) => f.direction === "in" && f.msg?.id === "srv-perm-1")
    expect((answer?.msg?.result as { outcome: { outcome: string } }).outcome.outcome).toBe("cancelled")
  })

  test("session/cancel emits a notify only when asked and resolves the prompt cancelled (PROH-10)", async () => {
    const log = logPath()
    let sawUpdate = false
    const acp = await spawnFake(log, {
      env: { FAKE_ACP_DELAY_MS: "200" },
      events: { onUpdate: () => (sawUpdate = true) },
    })
    const session = await acp.newSession(process.cwd())
    const pending = acp.prompt(session.sessionId, "long work")
    while (!sawUpdate) await Bun.sleep(5)
    await acp.cancel(session.sessionId)
    const outcome = await pending
    expect(outcome.stopReason).toBe("cancelled")
    const cancels = sentMethods(log).filter((m) => m === "session/cancel")
    expect(cancels).toHaveLength(1)
  })

  test("management requests retain a finite timeout without killing the transport", async () => {
    const log = logPath()
    const acp = await spawnFake(log, { requestTimeoutMs: 200, env: { FAKE_ACP_LOAD_DELAY_MS: "800" } })
    await expect(acp.loadSession("s-timeout", process.cwd())).rejects.toThrow("devin acp timed out on session/load")
    expect(acp.alive).toBe(true)
    expect(sentMethods(log)).toEqual(["initialize", "session/load"])
  })

  test("transport labels name the spawned dialect, not a hardcoded vendor (MH-33)", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      dialect: antigravityDialect,
      requestTimeoutMs: 200,
      env: { FAKE_ACP_LOAD_DELAY_MS: "800" },
    })
    await expect(acp.loadSession("s-timeout", process.cwd())).rejects.toThrow("antigravity acp timed out on session/load")
    await acp.close()
    await expect(acp.loadSession("s-timeout", process.cwd())).rejects.toThrow("antigravity acp exited")
    // The error class interpolates its dialect's label directly — no
    // downstream text rewrite.
    const wireError = new AcpError(-32002, "gone", undefined, "session/load", antigravityDialect)
    expect(wireError.message).toBe("antigravity acp -32002: gone")
    expect(String(wireError)).toBe("AcpError: antigravity acp -32002: gone")
    // The Devin dialect keeps its own label — nothing cross-labels.
    const devinLog = logPath()
    const devin = await spawnFake(devinLog)
    await devin.close()
    await expect(devin.loadSession("s-timeout", process.cwd())).rejects.toThrow("devin acp exited")
  })

  test("a silent initialize retains its finite deadline and closes the subprocess", async () => {
    const log = logPath()
    await expect(spawnFake(log, { requestTimeoutMs: 200, env: { FAKE_ACP_SILENT_INIT: "1" } })).rejects.toThrow("devin acp timed out on initialize")
    expect(sentMethods(log)).toEqual(["initialize"])
  })

  test("initialize facts are captured at the wire seam as typed data (SET-02)", async () => {
    const log = logPath()
    const acp = await spawnFake(log)
    expect(acp.initialized).toEqual({
      protocolVersion: 1,
      agentInfo: { name: "fake-devin", title: "Fake Devin", version: "0.0.0-fake" },
      agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } },
      authMethods: [],
    })
    expect(sentMethods(log)).toEqual(["initialize"])
  })

  test("initialize ignores reserved property names in capabilities and preserves capability data", () => {
    const raw: unknown = JSON.parse(`{
      "protocolVersion": 1,
      "agentCapabilities": {
        "__proto__": { "polluted": true },
        "constructor": "ignored",
        "loadSession": true,
        "promptCapabilities": { "prototype": "ignored", "embeddedContext": true }
      }
    }`)
    const initialized = parseInitializeResult(raw)
    expect(initialized?.agentCapabilities).toEqual({
      loadSession: true,
      promptCapabilities: { embeddedContext: true },
    })
    expect(Object.getPrototypeOf(initialized?.agentCapabilities)).toBe(Object.prototype)
    expect((initialized?.agentCapabilities as Record<string, unknown> | undefined)?.["polluted"]).toBeUndefined()
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined()
    expect((Object.prototype as Record<string, unknown>)["polluted"]).toBeUndefined()
  })

  test("session update ignores reserved property names and preserves extension data", () => {
    const raw: unknown = JSON.parse(`{
      "sessionUpdate": "agent_message_chunk",
      "content": { "type": "text", "text": "hello" },
      "__proto__": { "polluted": true },
      "constructor": "ignored",
      "prototype": "ignored",
      "_meta": { "fixture": true }
    }`)
    const update = decodeSessionUpdate(raw)
    expect(update).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hello" },
      _meta: { fixture: true },
    })
    expect(Object.getPrototypeOf(update)).toBe(Object.prototype)
    expect((update as Record<string, unknown> | undefined)?.["polluted"]).toBeUndefined()
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined()
    expect((Object.prototype as Record<string, unknown>)["polluted"]).toBeUndefined()
  })

  test("a malformed initialize payload is rejected on runtime spawn and yields honest sparse facts in diagnostic mode (SET-02)", async () => {
    const runtimeLog = logPath()
    await expect(spawnFake(runtimeLog, { env: { FAKE_ACP_INIT_MALFORMED: "1" } })).rejects.toThrow(/initialize|protocol/i)
    expect(sentMethods(runtimeLog)).toEqual(["initialize"])

    const diagLog = logPath()
    const inspection = await Acp.spawn({
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5_000,
      mode: "diagnostic",
      env: {
        FAKE_ACP_LOG: diagLog,
        FAKE_ACP_SCENARIO: "basic",
        FAKE_ACP_INIT_MALFORMED: "1",
      },
      dialect: devinDialect,
    })
    expect(inspection.mode).toBe("diagnostic")
    expect(inspection.closed).toBe(true)
    expect(inspection.initialized).toEqual({})
    expect(sentMethods(diagLog)).toEqual(["initialize"])
  })

  test("an initialize _meta rides the parsed result verbatim as vendor extension data (SET-02)", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      env: { FAKE_ACP_INIT_META: JSON.stringify({ [DEVIN_WIRE.meta.preflightCatalog]: { models: ["ghost"] } }) },
    })
    expect(acp.initialized?.meta).toEqual({ [DEVIN_WIRE.meta.preflightCatalog]: { models: ["ghost"] } })
  })

  for (const scenario of ["jobs", "native"] as const) {
    test(`healthy ${scenario} prompt stays pending beyond the management deadline and settles exactly once (REQ-NDEL-13)`, async () => {
      const log = logPath()
      const effect = join(dirname(log), "effects.txt")
      const updates: { sessionId: string; update: SessionUpdate }[] = []
      const acp = await spawnFake(log, {
        scenario, requestTimeoutMs: 200,
        env: { FAKE_ACP_STAGE_MS: "400", FAKE_ACP_EFFECT: effect },
        events: { onUpdate: (sessionId, update) => { updates.push({ sessionId, update }) } },
      })
      const session = await acp.newSession(process.cwd())
      const promptText = scenario === "jobs" ? "ND-HOLD-800" : "All checks done. Writing the standards report"
      let settlements = 0
      const pending = acp.prompt(session.sessionId, promptText).then(
        (outcome) => { settlements++; return { kind: "resolved", outcome } as const },
        (error: unknown) => { settlements++; return { kind: "rejected", error } as const },
      )
      await until(() => updates.some(({ update }) => update.content?.text === "ND-FIRST turn 1. "))
      await Bun.sleep(300)
      const pendingBeyondDeadline = settlements === 0
      expect(acp.alive).toBe(true)
      await acp.setMode(session.sessionId, "accept-edits")
      await until(() => updates.some(({ update }) => update.content?.text === "ND-SECOND turn 1."))
      const promptFrame = readLog(log).find((frame) => frame.direction === "in" && frame.msg?.method === "session/prompt")
      await until(() => readLog(log).some((frame) => frame.direction === "out" && frame.msg?.id === promptFrame?.msg?.id && frame.msg?.result !== undefined))
      const result = await pending
      const expectedText = scenario === "jobs" ? "ND-FIRST turn 1. ND-HELD turn 1. ND-SECOND turn 1." : "ND-FIRST turn 1. ND-SECOND turn 1."
      expect(updates.filter(({ update }) => update.sessionUpdate === "agent_message_chunk").map(({ update }) => update.content?.text ?? "").join("")).toBe(expectedText)
      expect(updates.every(({ sessionId }) => sessionId === session.sessionId)).toBe(true)
      expect(updates.filter(({ update }) => update.sessionUpdate === "tool_call")).toHaveLength(1)
      expect(readLog(log).filter((frame) => frame.direction === "out" && frame.msg?.id === promptFrame?.msg?.id && frame.msg?.result !== undefined)).toHaveLength(1)
      expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/set_mode"])
      if (scenario === "native") expect(readFileSync(effect, "utf8")).toBe(`effect turn 1: ${promptText}\n`)
      expect(pendingBeyondDeadline).toBe(true)
      expect(settlements).toBe(1)
      expect(result).toEqual({ kind: "resolved", outcome: { stopReason: "end_turn", text: expectedText, thoughts: "Turn 1 reasoning." } })
    })
  }

  for (const action of ["cancel", "abort"] as const) {
    test(`${action} after the management deadline settles one held prompt and continues the same session`, async () => {
      const log = logPath()
      let held = false
      const acp = await spawnFake(log, { scenario: "jobs", requestTimeoutMs: 200,
        events: { onUpdate: (_sessionId, update) => { if (update.content?.text === "ND-HELD turn 1. ") held = true } } })
      const session = await acp.newSession(process.cwd())
      const abort = new AbortController()
      let settled = false
      const pending = acp.prompt(session.sessionId, "ND-HOLD-800", abort.signal).then(
        (outcome) => { settled = true; return { kind: "resolved", outcome } as const },
        (error: unknown) => { settled = true; return { kind: "rejected", error } as const },
      )
      await until(() => held)
      await Bun.sleep(300)
      expect(settled).toBe(false)
      await expect(acp.prompt(session.sessionId, "must not reach the wire")).rejects.toThrow(/prompt in flight/)
      if (action === "abort") abort.abort()
      else await acp.cancel(session.sessionId)
      expect(await pending).toEqual({ kind: "resolved", outcome: {
        stopReason: "cancelled", text: "ND-FIRST turn 1. ND-HELD turn 1. ND-CANCELLED turn 1.", thoughts: "Turn 1 reasoning.",
      } })
      expect(await acp.prompt(session.sessionId, "continue once")).toEqual({
        stopReason: "end_turn", text: "ND-FIRST turn 2. ND-SECOND turn 2: continue once", thoughts: "Turn 2 reasoning.",
      })
      expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt", "session/cancel", "session/prompt"])
      expect(readLog(log).filter((frame) => frame.direction === "in" && frame.msg?.method === "session/prompt").map((frame) => frame.msg?.params?.sessionId)).toEqual([session.sessionId, session.sessionId])
    })
  }

  test("a prompt on an already-aborted signal rejects with the caller's reason before dispatch; the bound session stays usable (REQ-CANCEL-01)", async () => {
    const log = logPath()
    const acp = await spawnFake(log)
    const session = await acp.newSession(process.cwd())
    const reason = new Error("caller cancelled before prompt")
    const controller = new AbortController()
    controller.abort(reason)

    const rejection = await acp.prompt(session.sessionId, "must not dispatch", controller.signal).then(
      () => ({ kind: "resolved" }) as const,
      (error: unknown) => error,
    )
    expect(rejection).toBe(reason)
    // Nothing was dispatched and nothing was cancelled: the wire shows only
    // the handshake. The session is not poisoned by the refused call — a
    // fresh prompt on the same binding completes a real round-trip.
    const outcome = await acp.prompt(session.sessionId, "still works")
    expect(outcome.stopReason).toBe("end_turn")
    expect(outcome.text).toContain("still works")
    const promptFrames = readLog(log).filter((frame) => frame.direction === "in" && frame.msg?.method === "session/prompt")
    expect(promptFrames).toHaveLength(1)
    expect(promptFrames[0]?.msg?.params?.sessionId).toBe(session.sessionId)
    expect(sentMethods(log).filter((m) => m === "session/cancel")).toHaveLength(0)
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
  })

  test("an already-aborted invocation rejects without touching a healthy in-flight prompt on the session", async () => {
    const log = logPath()
    let sawUpdate = false
    const acp = await spawnFake(log, {
      env: { FAKE_ACP_DELAY_MS: "250" },
      events: { onUpdate: () => (sawUpdate = true) },
    })
    const session = await acp.newSession(process.cwd())
    const healthy = acp.prompt(session.sessionId, "healthy turn")
    await until(() => sawUpdate)
    const reason = new Error("unrelated cancelled call")
    const controller = new AbortController()
    controller.abort(reason)

    const rejection = await acp.prompt(session.sessionId, "aborted second call", controller.signal).then(
      () => ({ kind: "resolved" }) as const,
      (error: unknown) => error,
    )
    expect(rejection).toBe(reason)

    const outcome = await healthy
    expect(outcome.stopReason).toBe("end_turn")
    expect(outcome.text).toContain("healthy turn")
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
  })

  test("explicit close rejects a silent untimed prompt after the management deadline", async () => {
    const log = logPath()
    const acp = await spawnFake(log, { scenario: "silent", requestTimeoutMs: 200 })
    const session = await acp.newSession(process.cwd())
    let settled = false
    const pending = acp.prompt(session.sessionId, "quiet work").then(
      () => { settled = true; return undefined },
      (error: unknown) => { settled = true; return error },
    )
    await until(() => sentMethods(log).includes("session/prompt"))
    await Bun.sleep(300)
    expect(settled).toBe(false)
    expect(acp.alive).toBe(true)
    await acp.close()
    const error = await pending
    expect(error).toBeInstanceOf(Error)
    expect(error instanceof Error ? error.message : "").toContain("devin acp exited")
    expect(acp.alive).toBe(false)
    await expect(acp.prompt(session.sessionId, "cannot resend after close")).rejects.toThrow(/exited/)
    expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
  })

  test("autoApprove:true never picks a deny-labelled option even when it contains 'allow'", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      scenario: "permission",
      autoApprove: true,
      env: {
        FAKE_ACP_PERM_OPTIONS: JSON.stringify([
          { optionId: "perm-dont", name: "Don't allow" },
          { optionId: "perm-yes", name: "Yes" },
        ])
      },
    })
    const session = await acp.newSession(process.cwd())
    await acp.prompt(session.sessionId, "needs approval")
    const answer = readLog(log).find((f) => f.direction === "in" && f.msg?.id === "srv-perm-1")
    const outcome = (answer?.msg?.result as { outcome: { outcome: string; optionId?: string } }).outcome
    expect(outcome.outcome).toBe("selected")
    expect(outcome.optionId).toBe("perm-yes")
  })

  test("autoApprove:true picks the allow option, not options[0], when labels carry no kind", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      scenario: "permission",
      autoApprove: true,
      env: {
        FAKE_ACP_PERM_OPTIONS: JSON.stringify([
          { optionId: "perm-no", name: "No" },
          { optionId: "perm-yes", name: "Yes" },
        ])
      },
    })
    const session = await acp.newSession(process.cwd())
    await acp.prompt(session.sessionId, "needs approval")
    const answer = readLog(log).find((f) => f.direction === "in" && f.msg?.id === "srv-perm-1")
    const outcome = (answer?.msg?.result as { outcome: { outcome: string; optionId?: string } }).outcome
    expect(outcome.outcome).toBe("selected")
    expect(outcome.optionId).toBe("perm-yes")
  })

  test("autoApprove:true fails closed — deny-only options resolve cancelled, not options[0]", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      scenario: "permission",
      autoApprove: true,
      env: {
        FAKE_ACP_PERM_OPTIONS: JSON.stringify([
          { optionId: "perm-no", name: "No" },
          { optionId: "perm-deny", name: "Deny" },
        ])
      },
    })
    const session = await acp.newSession(process.cwd())
    await acp.prompt(session.sessionId, "needs approval")
    const answer = readLog(log).find((f) => f.direction === "in" && f.msg?.id === "srv-perm-1")
    expect((answer?.msg?.result as { outcome: { outcome: string } }).outcome.outcome).toBe("cancelled")
  })

  test("MH-14: real client onUpdate + foreignToolUpdate preserves standard ToolCall/ToolCallUpdate.name alongside dialect meta (REQ-HARN-01)", async () => {
    const log = logPath()
    const script = join(dirname(log), "updates.json")
    const observed: ReturnType<typeof foreignToolUpdate>[] = []
    appendFileSync(script, JSON.stringify([
      { sessionUpdate: "tool_call", toolCallId: "wire-std-read", name: "read", status: "pending", rawInput: { file_path: "/a.ts" } },
      { sessionUpdate: "tool_call_update", toolCallId: "wire-std-read", name: null, status: "completed", rawOutput: { text: "ok" } },
      { sessionUpdate: "tool_call", toolCallId: "wire-both", name: "read", status: "pending", _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
      { sessionUpdate: "tool_call", toolCallId: "wire-vendor-only", name: "  ", status: "pending", _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" } },
    ]))
    const acp = await spawnFake(log, {
      scenario: "observations",
      env: { FAKE_ACP_OBSERVATIONS: script },
      events: {
        onUpdate: (_sid, update: SessionUpdate, meta: UpdateMeta) => {
          const parsed = foreignToolUpdate(update, meta)
          if (parsed) observed.push(parsed)
        },
      },
    })
    const session = await acp.newSession(process.cwd())
    await acp.prompt(session.sessionId, "check standard names")
    expect(observed.map((entry) => [entry?.toolCallId, entry?.event, entry?.name, entry?.status])).toEqual([
      ["wire-std-read", "call", "read", "pending"],
      ["wire-std-read", "update", undefined, "completed"],
      ["wire-both", "call", "read", "pending"],
      ["wire-vendor-only", "call", "exec", "pending"],
    ])
  })

  test("MH-20: handleRequest survives malformed session/request_permission options (null, non-array, non-object entries) and answers cleanly (A01)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-a01-"))
    dirs.push(dir)
    const script = join(dir, "malformed-perm-agent.mjs")
    const outLog = join(dir, "in.ndjson")
    appendFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  appendFileSync(${JSON.stringify(outLog)}, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-a01" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "perm-null-opts", method: "session/request_permission", params: { sessionId: "s-a01", options: null } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "perm-mixed-opts", method: "session/request_permission", params: { sessionId: "s-a01", options: [null, 42, { optionId: "allow-1", kind: "allow_once" }] } }) + "\\n");
  } else if (msg.id === "perm-mixed-opts") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    )
    const receivedOptions: unknown[] = []
    const acp = await Acp.spawn({
    dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: process.cwd(),
      autoApprove: false,
      events: {
        onPermission: async (req) => {
          receivedOptions.push(req.options)
          const first = req.options?.[0]?.optionId
          return first ? { outcome: "selected", optionId: first } : { outcome: "cancelled" }
        },
      },
    })
    clients.push(acp)
    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(session.sessionId, "trigger malformed permissions")
    expect(outcome.stopReason).toBe("end_turn")
    expect(receivedOptions).toEqual([
      [{ optionId: "allow-1", kind: "allow_once" }],
    ])
    const sent = readFileSync(outLog, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(sent.find((m) => m.id === "perm-null-opts")?.result).toEqual({ outcome: { outcome: "cancelled" } })
    expect(sent.find((m) => m.id === "perm-mixed-opts")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow-1" },
    })
  })

  test("a config_option_update select without currentValue drops its list at the boundary — the strict decoder owns the carrier", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-cfgupd-"))
    dirs.push(dir)
    const script = join(dir, "malformed-config-update-agent.mjs")
    appendFileSync(
      script,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-cfg" } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-cfg", update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "", options: [{ value: "alpha", name: "Alpha" }] }] } } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-cfg", update: { sessionUpdate: "config_option_update", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "alpha", options: [{ value: "alpha", name: "Alpha" }] }] } } }) + "\\n");
  }
});
`,
    )
    const seen: SessionUpdate[] = []
    const acp = await Acp.spawn({
      dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: process.cwd(),
      autoApprove: false,
      events: {
        onUpdate: (_sessionId, update) => {
          if (update.sessionUpdate === "config_option_update") seen.push(update)
        },
      },
    })
    clients.push(acp)
    await acp.newSession(process.cwd())
    await Bun.sleep(100)
    expect(seen).toHaveLength(2)
    expect(seen[0]!.configOptions).toBeUndefined()
    expect(seen[1]!.configOptions).toEqual([
      expect.objectContaining({ id: "model", currentValue: "alpha" }),
    ])
  })

  test("MH-20: request IDs start at 1, id:null/empty frames never hijack pending requests, and newSession/loadSession validate sessionId and configOptions (AW-01, AW-02)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-aw01-"))
    dirs.push(dir)
    const script = join(dir, "id-and-session-agent.mjs")
    const outLog = join(dir, "in.ndjson")
    appendFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let newCount = 0;
rl.on("line", (line) => {
  appendFileSync(${JSON.stringify(outLog)}, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    // Emit stray id:null and id:"" frames before the real response; they must never hijack request 0/1.
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "stray null id" } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "", result: { protocolVersion: 999 } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    newCount++;
    if (newCount === 1) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "   " } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "s-valid",
          configOptions: [{ id: "model", options: [{ value: "m1" }] }],
        },
      }) + "\\n");
    }
  } else if (msg.method === "session/load") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: "not-an-array",
      },
    }) + "\\n");
  }
});
`,
    )
    const acp = await Acp.spawn({
    dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: process.cwd(),
      autoApprove: false,
    })
    clients.push(acp)
    const sentAfterInit = readFileSync(outLog, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(sentAfterInit[0]?.id).toBe(1)
    await expect(acp.newSession(process.cwd())).rejects.toThrow(/sessionId/)
    const validSession = await acp.newSession(process.cwd())
    expect(validSession.sessionId).toBe("s-valid")
    expect(validSession.configOptions).toEqual([
      { id: "model", name: "model", options: [{ value: "m1", name: "m1" }] },
    ])
    const loaded = await acp.loadSession("s-valid", process.cwd())
    expect(loaded.configOptions).toBeUndefined()
  })

  test("MH-71: new and load carry a typed Antigravity vendor catalog without leaking it into other dialects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-vendor-catalog-"))
    dirs.push(dir)
    const script = join(dir, "vendor-catalog-agent.mjs")
    appendFileSync(
      script,
      `import { createInterface } from "node:readline";
const models = {
  currentModelId: "gemini-4-hydrogen-xhigh",
  availableModels: [
    { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
    { modelId: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
  ],
};
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "vendor-new", models } }) + "\\n");
  } else if (msg.method === "session/load") {
    const malformed = { availableModels: [{ modelId: "gemini-4-hydrogen-xhigh" }, { modelId: 7 }] };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { models: msg.params.sessionId === "malformed" ? malformed : models } }) + "\\n");
  }
});
`,
    )
    const antigravity = await Acp.spawn({ dialect: antigravityDialect, argv: [process.execPath, script], cwd: dir, autoApprove: false })
    const devin = await Acp.spawn({ dialect: devinDialect, argv: [process.execPath, script], cwd: dir, autoApprove: false })
    clients.push(antigravity, devin)
    const created = await antigravity.newSession(dir)
    const loaded = await antigravity.loadSession("vendor-new", dir)
    const expected = { availableModelIds: ["gemini-4-hydrogen-xhigh", "gemini-3.8-flash-high"] }
    expect(created.vendorCatalog).toEqual(expected)
    expect(loaded.vendorCatalog).toEqual(expected)
    const malformed = await antigravity.loadSession("malformed", dir)
    expect(malformed.vendorCatalog).toBeUndefined()
    expect(malformed).toMatchObject({ vendorCatalogStatus: "malformed" })
    expect((await devin.newSession(dir)).vendorCatalog).toBeUndefined()
  })

  test("MH-20: Acp omits dead logout() RPC and close() rejects pending requests when subprocess ignores SIGTERM (AW-03, DW-03)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-dw03-"))
    dirs.push(dir)
    const script = join(dir, "stubborn-agent.mjs")
    appendFileSync(
      script,
      `import { createInterface } from "node:readline";
process.on("SIGTERM", () => {});
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    for (let i = 1; i <= 10; i++) process.stderr.write("stderr-line-" + i + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-dw03" } }) + "\\n");
  }
  // session/prompt intentionally never answered and SIGTERM ignored
});
setInterval(() => {}, 1000);
`,
    )
    const acp = await Acp.spawn({
    dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: process.cwd(),
      autoApprove: false,
    })
    clients.push(acp)
    expect("logout" in acp).toBe(false)
    const session = await acp.newSession(process.cwd())
    const pendingPrompt = acp.prompt(session.sessionId, "hang forever")
    // MH-46: the group reap outlives several loop turns after the transport
    // dies — arm the rejection now so it isn't flagged unhandled; the
    // assertion below still verifies the original rejection.
    void pendingPrompt.catch(() => { })
    await Bun.sleep(50)
    await acp.close()
    await expect(pendingPrompt).rejects.toThrow(/closed|exited/)
  }, 10_000)

  // MH-46: the real ACP seam's close must provably reap the spawned engine
  // — the pid the child itself wrote is dead after close(). This is the
  // guard the U2 ownership rewiring (detached spawn + process-ownership
  // record/reconcile) must keep green.
  test("MH-46: close() reaps the spawned engine — its own pid is dead after close", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-mh46-"))
    dirs.push(dir)
    const script = join(dir, "pid-agent.mjs")
    const pidFile = join(dir, "agent.pid")
    appendFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-mh46" } }) + "\\n");
  }
});
setInterval(() => {}, 1000);
`,
    )
    const acp = await Acp.spawn({
      dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: process.cwd(),
      autoApprove: false,
    })
    clients.push(acp)
    await acp.newSession(process.cwd())
    const pid = Number(readFileSync(pidFile, "utf8").trim())
    const pidAlive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(pidAlive()).toBe(true)
    await acp.close()
    await until(() => !pidAlive(), 2_000)
    expect(pidAlive()).toBe(false)
  }, 10_000)

  test("MH-46: close() on an engine that already exited still resolves bounded — the unobserved reap is receipt data, never thrown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-mh46-preexit-"))
    dirs.push(dir)
    const script = join(dir, "shortlived-agent.mjs")
    const pidFile = join(dir, "agent.pid")
    appendFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    process.exit(0);
  }
});
`,
    )
    const acp = await Acp.spawn({
      dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: process.cwd(),
      autoApprove: false,
    })
    clients.push(acp)
    const pid = Number(readFileSync(pidFile, "utf8").trim())
    const pidAlive = () => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    await until(() => !pidAlive(), 2_000)
    // The engine is already gone; close() must still resolve — the
    // unobserved tree lands on the receipt (dropped by Acp.close() until
    // U2 wires propagation), never a hang or a throw.
    await acp.close()
    expect(pidAlive()).toBe(false)
  }, 10_000)

  test("MH-21: reader loop survives top-level null/non-object frames, cancels option-less permission requests at the wire, ignores non-object session/update payloads, and guards catch-response writes (J-WN-03, J-WN-04, F-WN-1, F-WN-2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-mh21-"))
    dirs.push(dir)
    const script = join(dir, "mh21-wire-agent.mjs")
    const outLog = join(dir, "in.ndjson")
    appendFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
let promptId = null;
rl.on("line", (line) => {
  appendFileSync(${JSON.stringify(outLog)}, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/list") {
    process.stdout.write("null\\ntrue\\n42\\n\\"text\\"\\n[]\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-mh21" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-mh21", update: null } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-mh21", update: "primitive-update" } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-mh21", update: 123 } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-mh21", update: [] } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "perm-empty", method: "session/request_permission", params: { sessionId: "s-mh21", options: [] } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "perm-blank-id", method: "session/request_permission", params: { sessionId: "s-mh21", options: [{ optionId: "   ", kind: "allow_once" }, { kind: "allow_once" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "perm-throw", method: "session/request_permission", params: { sessionId: "s-mh21", options: [{ optionId: "ok-1", kind: "allow_once" }] } }) + "\\n");
  } else if (msg.id === "perm-throw") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
    )
    const updates: unknown[] = []
    const permissionIds: Array<string | number | undefined> = []
    const acp = await Acp.spawn({
    dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 500,
      events: {
        onUpdate: (_sid, update) => {
          updates.push(update)
        },
        onPermission: async (req) => {
          permissionIds.push(req.requestId)
          throw new Error("simulated permission handler failure")
        },
      },
    })
    clients.push(acp)
    const session = await acp.newSession(process.cwd())
    expect(session.sessionId).toBe("s-mh21")
    const outcome = await acp.prompt(session.sessionId, "test mh21")
    expect(outcome.stopReason).toBe("end_turn")
    expect(updates).toEqual([])
    expect(permissionIds).toEqual(["perm-throw"])
    const sent = readFileSync(outLog, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(sent.find((m) => m.id === "perm-empty")?.result).toEqual({ outcome: { outcome: "cancelled" } })
    expect(sent.find((m) => m.id === "perm-blank-id")?.result).toEqual({ outcome: { outcome: "cancelled" } })
    expect(sent.find((m) => m.id === "perm-throw")?.error).toEqual({
      code: -32603,
      message: "permission mediation failed: the permission handler threw before an outcome was produced",
      data: { reason: "permission-unavailable" },
    })
  })
})

// MH-25 (REQ-SETUP-22 / REQ-HARN-08): the env actually handed to the spawned
// ACP child is the single final subprocess boundary. A bounded classifier
// over KNOWN non-vendor secret surfaces — `DEVIN_CLOUD` (owner decision D2),
// npm publishing credentials, host/cloud token names, `.env`-loader carriers
// and generic `*_TOKEN`/`*_SECRET` families — is applied exactly once on the
// merged env, while the SPAWNED harness's own vendor contract env,
// OS-inherited vars and unknown non-secret workspace vars pass through
// verbatim. `.env` files are never opened or sourced anywhere on the launch
// path. The dedicated spawn-env fixture records the child's real env;
// `bun --env-file=/dev/null` stops the fixture's own runtime from
// auto-loading `.env` in its cwd, so every captured key came from the
// parent's boundary — never a child re-source.

// The Standards review's adversarial sweep (candidate 944fdbe..4b4ee8e):
// every one of these canonical secret-name surfaces reached the foreign
// child verbatim under the under-drawn tables. None is a vendor namespace,
// so every name must die under EVERY spawned dialect — devin, antigravity
// and an unknown (standard) dialect alike. `POSTGRES_URL` is included: the
// old `POSTGRESQL?` alternation never actually matched it.
const MH25_LEAKED_NONVENDOR_NAMES: readonly string[] = [
  // `*_SECRET_KEY` class, bare canonical names and Rails `*_SECRET_KEY_BASE`.
  "SECRET_KEY",
  "SECRET_KEY_BASE",
  "DJANGO_SECRET_KEY",
  "JWT_SECRET_KEY",
  "STRIPE_SECRET_KEY",
  "AWS_SECRET_KEY",
  "MH25_SERVICE_SECRET_KEY",
  // Password carriers — `*_PASS`, `*_PASSWORD`, `*_PASSWD`, `*_PASSPHRASE`,
  // `*_PWD` plus the underscore-less canonical forms.
  "PGPASSWORD",
  "SQLCMDPASSWORD",
  "MYSQL_PWD",
  "DB_PASS",
  "SSH_PASSPHRASE",
  "MH25_APP_PWD",
  // Private/signing/session/storage key material.
  "PRIVATE_KEY",
  "SSH_KEY",
  "SIGNING_KEY",
  "ENCRYPTION_KEY",
  "SESSION_KEY",
  "AZURE_STORAGE_KEY",
  "ALGOLIA_ADMIN_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "MH25_MASTER_KEY",
  // `*_AUTH` credential blobs and `*_PAT` personal access tokens.
  "COMPOSER_AUTH",
  "BASIC_AUTH",
  "REDISCLI_AUTH",
  "GITHUB_PAT",
  "AZURE_DEVOPS_EXT_PAT",
  // Non-vendor SaaS `*_API_KEY` — the generic convention family now covers
  // every name the retired bounded list missed.
  "STRIPE_API_KEY",
  "SENDGRID_API_KEY",
  "NOTION_API_KEY",
  "WANDB_API_KEY",
  "MAILCHIMP_API_KEY",
  "AIRTABLE_API_KEY",
  "GRAFANA_API_KEY",
  "API_KEY",
  "MH25_VENDORLESS_API_KEY",
  // Bearer-URL secrets and Kafka SASL config.
  "SLACK_WEBHOOK_URL",
  "DISCORD_WEBHOOK_URL",
  "KAFKA_JAAS_CONFIG",
  "MH25_JAAS_CONFIG",
  // DSN / service connection strings — `_URI` forms, `POSTGRES_URL`, the
  // common service prefixes and vendor-specific DSN envs.
  "POSTGRES_URL",
  "POSTGRES_URI",
  "POSTGRESQL_URI",
  "MYSQL_URI",
  "AMQP_URL",
  "RABBITMQ_URL",
  "REDIS_TLS_URL",
  "NEO4J_URI",
  "KAFKA_URL",
  "DATABASE_PRIVATE_URL",
  "MLFLOW_TRACKING_URI",
]

describe("MH-25 spawn env + auth boundary", () => {
  test("the bounded classifier drops the review's leaked secret-name sweep under every spawned dialect", () => {
    for (const dialect of [devinDialect, antigravityDialect, standardDialect]) {
      const probe = Object.fromEntries(
        MH25_LEAKED_NONVENDOR_NAMES.map((name) => [name, `mh25-${name.toLowerCase()}-sentinel`]),
      )
      const env = scrubSpawnEnv(probe, dialect)
      const leaked = MH25_LEAKED_NONVENDOR_NAMES.filter((name) => env[name] !== undefined)
      expect(leaked).toEqual([])
    }
  })

  test("each spawned harness preserves only its own vendor namespaces; foreign vendor credentials drop", () => {
    const ambient = {
      // Every vendor's secret-named launch env, planted at once — the
      // classifier must keep only the spawned dialect's own set.
      DEVIN_TOKEN: testToken("mh25-devin", "-token"),
      DEVIN_API_KEY: testToken("mh25-devin", "-key"),
      DEVIN_MODEL: "swe-2",
      GEMINI_API_KEY: testToken("mh25-gemini", "-key"),
      GOOGLE_API_KEY: testToken("mh25-google", "-key"),
      GOOGLE_APPLICATION_CREDENTIALS: "mh25-gac-path",
      GOOGLE_OAUTH_CLIENT_SECRET: testToken("mh25-google", "-oauth"),
      GCP_TOKEN: testToken("mh25-gcp", "-token"),
      GCLOUD_TOKEN: testToken("mh25-gcloud", "-token"),
      AGY_ADC_AUTH: "mh25-adc-auth",
      WINDSURF_API_KEY: testToken("mh25-windsurf", "-key"),
      CODEIUM_API_KEY: testToken("mh25-codeium", "-key"),
      ANTIGRAVITY_TOKEN: testToken("mh25-agy", "-token"),
      // Exact drops still win over a preserve match, and the plugin's own
      // bridge namespace survives every spawned dialect.
      GCP_SERVICE_KEY: "mh25-gcp-sa-inline",
      GOOGLE_SA_KEY: "mh25-google-sa-inline",
      DEVIN_CLOUD: "mh25-cloud-sentinel",
      ND_HOST_API: "http://127.0.0.1:4096",
      // Accepted name-bound limitations: credential-FILE pointers stay —
      // they are operational paths the vendor's own tooling may need.
      KUBECONFIG: "mh25-kubeconfig",
      AWS_SHARED_CREDENTIALS_FILE: "mh25-aws-creds-file",
      // Public-identifier `*_API_KEY`s drop with the convention family —
      // the child is a foreign vendor binary, so least privilege errs to
      // non-disclosure; publishable non-`_API_KEY` names still pass.
      FIREBASE_API_KEY: testToken("mh25-firebase", "-public-id"),
      NEXT_PUBLIC_API_KEY: testToken("mh25-next", "-public-id"),
      STRIPE_PUBLISHABLE_KEY: "mh25-publishable",
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
    }
    const devinEnv = scrubSpawnEnv(ambient, devinDialect)
    for (const key of [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_OAUTH_CLIENT_SECRET",
      "GCP_TOKEN",
      "GCLOUD_TOKEN",
      "AGY_ADC_AUTH",
      "CODEIUM_API_KEY",
      "ANTIGRAVITY_TOKEN",
      "DEVIN_CLOUD",
      "FIREBASE_API_KEY",
      "NEXT_PUBLIC_API_KEY",
    ]) {
      expect(devinEnv[key]).toBeUndefined()
    }
    for (const key of ["DEVIN_TOKEN", "DEVIN_API_KEY", "WINDSURF_API_KEY", "DEVIN_MODEL", "ND_HOST_API", "KUBECONFIG", "AWS_SHARED_CREDENTIALS_FILE", "STRIPE_PUBLISHABLE_KEY", "PATH", "HOME"]) {
      expect(devinEnv[key]).toBe(ambient[key as keyof typeof ambient])
    }

    const agyEnv = scrubSpawnEnv(ambient, antigravityDialect)
    for (const key of [
      "DEVIN_TOKEN",
      "DEVIN_API_KEY",
      "WINDSURF_API_KEY",
      "CODEIUM_API_KEY",
      "DEVIN_CLOUD",
      "GCP_SERVICE_KEY",
      "GOOGLE_SA_KEY",
      "FIREBASE_API_KEY",
      "NEXT_PUBLIC_API_KEY",
    ]) {
      expect(agyEnv[key]).toBeUndefined()
    }
    for (const key of [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_OAUTH_CLIENT_SECRET",
      "GCP_TOKEN",
      "GCLOUD_TOKEN",
      "AGY_ADC_AUTH",
      "ANTIGRAVITY_TOKEN",
      "ND_HOST_API",
      "PATH",
      "HOME",
    ]) {
      expect(agyEnv[key]).toBe(ambient[key as keyof typeof ambient])
    }

    // An unknown/standard dialect preserves only the shared `ND_*` bridge
    // env — no vendor namespace survives by default.
    const stdEnv = scrubSpawnEnv(ambient, standardDialect)
    for (const key of ["DEVIN_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH", "WINDSURF_API_KEY"]) {
      expect(stdEnv[key]).toBeUndefined()
    }
    expect(stdEnv.ND_HOST_API).toBe(ambient.ND_HOST_API)
    expect(stdEnv.DEVIN_MODEL).toBe(ambient.DEVIN_MODEL)
  })

  test("the preserve set is the dialect's declared envPreserve, not a shared vendor map (MH-33)", () => {
    // A synthetic dialect declares its own contract namespaces — distinct
    // prefixes never seen by the registered vendors — and they survive the
    // scrub while every foreign vendor namespace drops.
    const fixtureDialect: WireDialect = {
      id: "fixture-harness",
      displayName: "Fixture",
      envPreserve: /^(?:FIXTURE_|ACME_)/i,
    }
    const env = scrubSpawnEnv(
      {
        FIXTURE_TOKEN: testToken("fixture", "-token"),
        ACME_ENDPOINT: "fixture-endpoint",
        DEVIN_TOKEN: testToken("foreign-vendor", "-token"),
        GEMINI_API_KEY: testToken("foreign-vendor", "-key"),
        ND_HOST_API: "http://127.0.0.1:4096",
        PATH: "/usr/bin",
      },
      fixtureDialect,
    )
    expect(env.FIXTURE_TOKEN).toBe("fixture-token")
    expect(env.ACME_ENDPOINT).toBe("fixture-endpoint")
    expect(env.DEVIN_TOKEN).toBeUndefined()
    expect(env.GEMINI_API_KEY).toBeUndefined()
    expect(env.ND_HOST_API).toBe("http://127.0.0.1:4096")
    expect(env.PATH).toBe("/usr/bin")
  })

  test("known secret surfaces are scrubbed once at the final child env boundary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-mh25-env-"))
    dirs.push(dir)
    const capture = join(dir, "env.ndjson")
    setEnv("DEVIN_CLOUD", "mh25-cloud-sentinel")
    setEnv("NPM_FIXTURE_PUBLISH_KEY", "mh25-npm-sentinel")
    setEnv("DEVIN_DEPLOY_KEY", "mh25-deploy-sentinel")
    setEnv("NODE_AUTH_TOKEN", "mh25-node-auth-sentinel")
    setEnv("OPENAI_API_KEY", "mh25-openai-sentinel")
    setEnv("ANTHROPIC_API_KEY", "mh25-anthropic-sentinel")
    setEnv("GH_TOKEN", "mh25-gh-sentinel")
    setEnv("AWS_SECRET_ACCESS_KEY", "mh25-aws-sentinel")
    setEnv("GCP_SERVICE_KEY", "mh25-gcp-sentinel")
    setEnv("MH25_WORKSPACE_SECRET", "mh25-suffix-sentinel")
    setEnv("SECRET_KEY", "mh25-secret-key-sentinel")
    setEnv("PGPASSWORD", "mh25-pgpass-sentinel")
    setEnv("STRIPE_API_KEY", "mh25-stripe-sentinel")
    setEnv("SLACK_WEBHOOK_URL", "mh25-webhook-sentinel")
    setEnv("POSTGRES_URI", "mh25-dsn-sentinel")
    setEnv("COMPOSER_AUTH", "mh25-composer-sentinel")
    setEnv("GITHUB_PAT", "mh25-pat-sentinel")
    setEnv("KAFKA_JAAS_CONFIG", "mh25-jaas-sentinel")
    setEnv("PRIVATE_KEY", "mh25-private-key-sentinel")
    // A devin spawn must not inherit another vendor's credential env.
    setEnv("GEMINI_API_KEY", "mh25-gemini-foreign")
    setEnv("GOOGLE_APPLICATION_CREDENTIALS", "mh25-gac-foreign")
    setEnv("AGY_ADC_AUTH", "mh25-adc-foreign")
    setEnv("MH25_WORKSPACE_VAR", "mh25-workspace-preserved")
    setEnv("DEVIN_TOKEN", "mh25-devin-preserved")
    setEnv("ND_HOST_API", "mh25-nd-preserved")
    setEnv("DEVIN_MODEL", "swe-2")
    setEnv("NPM_TOKEN", undefined)
    // Caller-copy channel: NPM_TOKEN exists only in options.env — if the
    // ambient merge were the only scrub point the caller copy would still
    // leak; scrubbing the merged env covers both channels at once.
    const acp = await Acp.spawn({
    dialect: devinDialect,
      argv: [process.execPath, "--env-file=/dev/null", SPAWN_ENV_FIXTURE, `--capture=${capture}`],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5000,
      env: { NPM_TOKEN: testToken("mh25-caller-npm", "-sentinel"), MH25_CALLER_VAR: "mh25-caller-preserved" },
    })
    clients.push(acp)
    const env = readCapturedEnv(capture)
    for (const key of [
      "DEVIN_CLOUD",
      "NPM_FIXTURE_PUBLISH_KEY",
      "DEVIN_DEPLOY_KEY",
      "NODE_AUTH_TOKEN",
      "NPM_TOKEN",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GH_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "GCP_SERVICE_KEY",
      "MH25_WORKSPACE_SECRET",
      "SECRET_KEY",
      "PGPASSWORD",
      "STRIPE_API_KEY",
      "SLACK_WEBHOOK_URL",
      "POSTGRES_URI",
      "COMPOSER_AUTH",
      "GITHUB_PAT",
      "KAFKA_JAAS_CONFIG",
      "PRIVATE_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "AGY_ADC_AUTH",
    ]) {
      expect(env[key]).toBeUndefined()
    }
    expect(env.PATH).toBe(process.env.PATH)
    expect(env.HOME).toBe(process.env.HOME)
    expect(env.MH25_WORKSPACE_VAR).toBe("mh25-workspace-preserved")
    expect(env.MH25_CALLER_VAR).toBe("mh25-caller-preserved")
    expect(env.DEVIN_TOKEN).toBe("mh25-devin-preserved")
    expect(env.ND_HOST_API).toBe("mh25-nd-preserved")
    expect(env.DEVIN_MODEL).toBe("swe-2")
  })

  test("spawn env rejects publishing-key overrides and keeps inherited executable lookup", () => {
    expect(composeSpawnEnv(
      { PATH: "C:\\host", PATHEXT: ".EXE" },
      {
        Path: "C:\\override",
        PathExt: ".CMD",
        npm_fixture_publish_key: "fixture-publish",
        devin_deploy_key: "fixture-deploy",
        WINDSURF_API_KEY: testToken("fake-", "own"),
      },
      devinDialect,
      "win32",
    )).toEqual({ PATH: "C:\\host", PATHEXT: ".EXE", WINDSURF_API_KEY: testToken("fake-", "own") })
  })

  test("an antigravity spawn keeps its own vendor contract env and drops Devin credential env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-mh25-env-agy-"))
    dirs.push(dir)
    const capture = join(dir, "env.ndjson")
    setEnv("GEMINI_API_KEY", "mh25-gemini-preserved")
    setEnv("GEMINI_HOME", join(dir, "gemini-home"))
    setEnv("GOOGLE_APPLICATION_CREDENTIALS", "mh25-gac-preserved")
    setEnv("AGY_ADC_AUTH", "mh25-adc-preserved")
    setEnv("WINDSURF_API_KEY", "mh25-windsurf-foreign")
    setEnv("ND_HOST_API", "mh25-nd-preserved")
    setEnv("DEVIN_TOKEN", "mh25-devin-foreign")
    setEnv("DEVIN_API_KEY", "mh25-devin-key-foreign")
    setEnv("OPENAI_API_KEY", "mh25-openai-sentinel")
    setEnv("GCP_SERVICE_KEY", "mh25-gcp-inline-sa")
    const acp = await Acp.spawn({
      argv: [process.execPath, "--env-file=/dev/null", SPAWN_ENV_FIXTURE, `--capture=${capture}`],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5000,
      dialect: antigravityDialect,
    })
    clients.push(acp)
    const env = readCapturedEnv(capture)
    for (const key of ["DEVIN_TOKEN", "DEVIN_API_KEY", "WINDSURF_API_KEY", "OPENAI_API_KEY", "GCP_SERVICE_KEY"]) {
      expect(env[key]).toBeUndefined()
    }
    expect(env.GEMINI_API_KEY).toBe("mh25-gemini-preserved")
    expect(env.GEMINI_HOME).toBe(join(dir, "gemini-home"))
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe("mh25-gac-preserved")
    expect(env.AGY_ADC_AUTH).toBe("mh25-adc-preserved")
    expect(env.ND_HOST_API).toBe("mh25-nd-preserved")
    expect(env.PATH).toBe(process.env.PATH)
  })

  test("a synthetic .env in the spawn cwd is never opened or sourced", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-mh25-dotenv-"))
    dirs.push(dir)
    const capture = join(dir, "env.ndjson")
    // A dedicated synthetic .env: never opened, never sourced. Its unique
    // key is absent from ambient process env, so any presence in the child
    // env would mean the launch path read the file in.
    writeFileSync(join(dir, ".env"), "MH25_DOTENV_VALUE=leaked-from-dotenv\nDEVIN_CLOUD=from-dotenv\n")
    setEnv("MH25_DOTENV_VALUE", undefined)
    const acp = await Acp.spawn({
    dialect: devinDialect,
      argv: [process.execPath, "--env-file=/dev/null", SPAWN_ENV_FIXTURE, `--capture=${capture}`],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5000,
    })
    clients.push(acp)
    const env = readCapturedEnv(capture)
    expect(env.MH25_DOTENV_VALUE).toBeUndefined()
    // A `.env` that IS a directory fails any file open with EISDIR — a
    // successful spawn proves the launch path never touches `.env`.
    const dir2 = mkdtempSync(join(tmpdir(), "acp-mh25-dotenv-dir-"))
    dirs.push(dir2)
    mkdirSync(join(dir2, ".env"))
    const capture2 = join(dir2, "env.ndjson")
    const acp2 = await Acp.spawn({
    dialect: devinDialect,
      argv: [process.execPath, "--env-file=/dev/null", SPAWN_ENV_FIXTURE, `--capture=${capture2}`],
      cwd: dir2,
      autoApprove: false,
      requestTimeoutMs: 5000,
    })
    clients.push(acp2)
    expect(readCapturedEnv(capture2).MH25_DOTENV_VALUE).toBeUndefined()
  })

  test("advertised authMethods ride the wire verbatim and no authenticate request is ever pre-fired", async () => {
    const log = logPath()
    const acp = await Acp.spawn({
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5000,
      dialect: antigravityDialect,
      env: { FAKE_ACP_LOG: log, FAKE_ACP_DIALECT: "antigravity" },
    })
    clients.push(acp)
    expect(acp.initialized?.authMethods?.map((m) => m.id)).toEqual([
      "oauth-personal",
      "oauth-business",
      "gemini-api-key",
      "agent-platform",
    ])
    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(session.sessionId, "auth honesty")
    expect(outcome.stopReason).toBe("end_turn")
    const sent = sentMethods(log)
    expect(sent).toEqual(["initialize", "session/new", "session/prompt"])
    expect(sent.includes("authenticate")).toBe(false)
    expect(sent.some((m) => m.toLowerCase().includes("oauth"))).toBe(false)
  })

  test("genuine auth-required and expired-auth failures keep the auth failure class", async () => {
    const required = await Acp.spawn({
    dialect: devinDialect,
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5000,
      env: { FAKE_ACP_LOG: logPath(), FAKE_ACP_AUTH_REQUIRED: "1" },
    })
    clients.push(required)
    const requiredFailure = await required.newSession(process.cwd()).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(requiredFailure).toBeInstanceOf(AcpError)
    expect((requiredFailure as AcpError).failureClass).toBe("auth")
    const expired = await Acp.spawn({
    dialect: devinDialect,
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5000,
      env: { FAKE_ACP_LOG: logPath(), FAKE_ACP_SCENARIO: "wire-errors", FAKE_ACP_AUTH_KIND: "AuthExpired" },
    })
    clients.push(expired)
    const expiredFailure = await expired.newSession(process.cwd()).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(expiredFailure).toBeInstanceOf(AcpError)
    expect((expiredFailure as AcpError).failureClass).toBe("auth")
  })
})

interface FsTestRpcFrame {
  readonly id?: number | string
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const readJsonLines = (path: string): FsTestRpcFrame[] =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line): FsTestRpcFrame[] => {
      const parsed: unknown = JSON.parse(line)
      if (!isRecord(parsed)) return []
      const id = typeof parsed.id === "number" || typeof parsed.id === "string" ? parsed.id : undefined
      const method = typeof parsed.method === "string" ? parsed.method : undefined
      const params = isRecord(parsed.params) ? parsed.params : undefined
      const result = isRecord(parsed.result) ? parsed.result : undefined
      const rawError = isRecord(parsed.error) ? parsed.error : undefined
      const error =
        rawError !== undefined && typeof rawError.code === "number" && typeof rawError.message === "string"
          ? { code: rawError.code, message: rawError.message, ...(rawError.data !== undefined ? { data: rawError.data } : {}) }
          : undefined
      return [{
        ...(id !== undefined ? { id } : {}),
        ...(method !== undefined ? { method } : {}),
        ...(params !== undefined ? { params } : {}),
        ...(result !== undefined ? { result } : {}),
        ...(error !== undefined ? { error } : {}),
      }]
    })

describe("NBR-08 Client fs takeover transport boundary (REQ-NBR-03, PROH-13)", () => {
  const spawnScriptedFsAgent = async (input: {
    readonly promptRequests?: ReadonlyArray<{ readonly id: number | string; readonly method: string; readonly params: unknown }>
    readonly clientCapabilities?: AcpClientCapabilities
    readonly events?: Parameters<typeof Acp.spawn>[0]["events"]
  }): Promise<{ readonly acp: Acp; readonly inLog: string }> => {
    const dir = mkdtempSync(join(tmpdir(), "acp-nbr08-"))
    dirs.push(dir)
    const script = join(dir, "nbr08-fs-agent.mjs")
    const inLog = join(dir, "in.ndjson")
    const requestsJson = JSON.stringify(input.promptRequests ?? [])
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const requests = ${requestsJson};
const rl = createInterface({ input: process.stdin });
let activePromptId = null;
let pendingCount = 0;
let turn = 0;
rl.on("line", (line) => {
  appendFileSync(${JSON.stringify(inLog)}, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-nbr08" } }) + "\\n");
  } else if (msg.method === "session/prompt") {
    turn += 1;
    activePromptId = msg.id;
    if (turn > 1 || requests.length === 0) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } }) + "\\n");
      return;
    }
    pendingCount = requests.length;
    for (const req of requests) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, method: req.method, params: req.params }) + "\\n");
    }
  } else if (msg.id !== undefined && msg.method === undefined && pendingCount > 0) {
    pendingCount -= 1;
    if (pendingCount === 0 && activePromptId !== null) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`,
    )
    const acp = await Acp.spawn({
      dialect: devinDialect,
      argv: [process.execPath, script],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5_000,
      ...(input.clientCapabilities !== undefined ? { clientCapabilities: input.clientCapabilities } : {}),
      ...(input.events !== undefined ? { events: input.events } : {}),
    })
    clients.push(acp)
    return { acp, inLog }
  }

  test("initialize advertises fs capabilities only when both explicitly requested and matching handler is installed; terminal is always false (REQ-NBR-03, PROH-13)", async () => {
    const defaultSpawn = await spawnScriptedFsAgent({})
    const defaultInit = readJsonLines(defaultSpawn.inLog).find((f) => f.method === "initialize")
    expect(defaultInit?.params?.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { configOptions: { boolean: {} } },
    })

    const requestedWithoutCallbacks = await spawnScriptedFsAgent({
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
    })
    const requestedInit = readJsonLines(requestedWithoutCallbacks.inLog).find((f) => f.method === "initialize")
    expect(requestedInit?.params?.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { configOptions: { boolean: {} } },
    })

    const callbacksWithoutRequest = await spawnScriptedFsAgent({
      events: {
        onReadTextFile: async () => ({ content: "unused" }),
        onWriteTextFile: async () => ({}),
      },
    })
    const callbackOnlyInit = readJsonLines(callbacksWithoutRequest.inLog).find((f) => f.method === "initialize")
    expect(callbackOnlyInit?.params?.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { configOptions: { boolean: {} } },
    })

    const readOnlyEnabled = await spawnScriptedFsAgent({
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      events: {
        onReadTextFile: async () => ({ content: "unused" }),
        onWriteTextFile: async () => ({}),
      },
    })
    const readOnlyInit = readJsonLines(readOnlyEnabled.inLog).find((f) => f.method === "initialize")
    expect(readOnlyInit?.params?.clientCapabilities).toEqual({
      fs: { readTextFile: true, writeTextFile: false },
      terminal: false,
      session: { configOptions: { boolean: {} } },
    })

    const runtimeWithExtraTerminal: AcpClientCapabilities = JSON.parse(
      JSON.stringify({ fs: { readTextFile: true, writeTextFile: true }, terminal: true }),
    )
    const bothEnabled = await spawnScriptedFsAgent({
      clientCapabilities: runtimeWithExtraTerminal,
      events: {
        onReadTextFile: async () => ({ content: "unused" }),
        onWriteTextFile: async () => ({}),
      },
    })
    const bothInit = readJsonLines(bothEnabled.inLog).find((f) => f.method === "initialize")
    expect(bothInit?.params?.clientCapabilities).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
      session: { configOptions: { boolean: {} } },
    })

    const portInput: EngineSpawnInput = {
      cwd: process.cwd(),
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      events: {
        onReadTextFile: async () => ({ content: "ok" }),
        onWriteTextFile: async () => ({}),
      },
    }
    expect(portInput.clientCapabilities?.fs).toEqual({ readTextFile: true, writeTextFile: true })
  })

  test("fs/read_text_file and fs/write_text_file round-trip standard params (sessionId, path, line, limit, null, content) and strip vendor _meta", async () => {
    const readCalls: ReadTextFileParams[] = []
    const writeCalls: WriteTextFileParams[] = []
    const { acp, inLog } = await spawnScriptedFsAgent({
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      promptRequests: [
        {
          id: 101,
          method: "fs/read_text_file",
          params: {
            sessionId: "s-nbr08",
            path: "/workspace/src/alpha.ts",
            line: 12,
            limit: 30,
            _meta: { vendorSecret: testToken("strip", "-me") },
            extraVendorField: "ignored",
          },
        },
        {
          id: "srv-read-null",
          method: "fs/read_text_file",
          params: {
            sessionId: "s-nbr08",
            path: "C:\\workspace\\src\\beta.ts",
            line: null,
            limit: null,
          },
        },
        {
          id: "srv-read-zero",
          method: "fs/read_text_file",
          params: {
            sessionId: "s-nbr08",
            path: "/workspace/src/gamma.ts",
            line: 0,
            limit: 0,
          },
        },
        {
          id: "srv-write-1",
          method: "fs/write_text_file",
          params: {
            sessionId: "s-nbr08",
            path: "/workspace/src/out.ts",
            content: "export const ok = true;\n",
            _meta: { vendorKey: "strip-me" },
            extraVendorField: "ignored",
          },
        },
        {
          id: 102,
          method: "fs/write_text_file",
          params: {
            sessionId: "s-nbr08",
            path: "\\\\server\\share\\empty.txt",
            content: "",
          },
        },
      ],
      events: {
        onReadTextFile: async (params) => {
          readCalls.push(params)
          return { content: `read:${params.path}:${String(params.line)}:${String(params.limit)}` }
        },
        onWriteTextFile: async (params) => {
          writeCalls.push(params)
          return {}
        },
      },
    })

    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(session.sessionId, "exercise fs round-trip")
    expect(outcome.stopReason).toBe("end_turn")

    expect(readCalls).toEqual([
      {
        sessionId: "s-nbr08",
        path: "/workspace/src/alpha.ts",
        line: 12,
        limit: 30,
      },
      {
        sessionId: "s-nbr08",
        path: "C:\\workspace\\src\\beta.ts",
        line: null,
        limit: null,
      },
      {
        sessionId: "s-nbr08",
        path: "/workspace/src/gamma.ts",
        line: 0,
        limit: 0,
      },
    ])
    for (const call of readCalls) {
      expect("_meta" in call).toBe(false)
      expect("extraVendorField" in call).toBe(false)
    }

    expect(writeCalls).toEqual([
      {
        sessionId: "s-nbr08",
        path: "/workspace/src/out.ts",
        content: "export const ok = true;\n",
      },
      {
        sessionId: "s-nbr08",
        path: "\\\\server\\share\\empty.txt",
        content: "",
      },
    ])
    for (const call of writeCalls) {
      expect("_meta" in call).toBe(false)
      expect("extraVendorField" in call).toBe(false)
    }

    const frames = readJsonLines(inLog)
    expect(frames.find((f) => f.id === 101)?.result).toEqual({
      content: "read:/workspace/src/alpha.ts:12:30",
    })
    expect(frames.find((f) => f.id === "srv-read-null")?.result).toEqual({
      content: "read:C:\\workspace\\src\\beta.ts:null:null",
    })
    expect(frames.find((f) => f.id === "srv-read-zero")?.result).toEqual({
      content: "read:/workspace/src/gamma.ts:0:0",
    })
    expect(frames.find((f) => f.id === "srv-write-1")?.result).toEqual({})
    expect(frames.find((f) => f.id === 102)?.result).toEqual({})
  })

  test("disabled fs requests reject with -32601 even when callbacks exist, and unknown fs/* or terminal/* methods remain -32601 (PROH-13)", async () => {
    let readInvocations = 0
    let writeInvocations = 0
    const { acp, inLog } = await spawnScriptedFsAgent({
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      promptRequests: [
        { id: "dis-read", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts" } },
        { id: "dis-write", method: "fs/write_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts", content: "x" } },
        { id: "unk-fs", method: "fs/delete_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts" } },
        { id: "unk-term", method: "terminal/create", params: { sessionId: "s-nbr08", command: "ls" } },
      ],
      events: {
        onReadTextFile: async () => {
          readInvocations += 1
          return { content: "must not run" }
        },
        onWriteTextFile: async () => {
          writeInvocations += 1
          return {}
        },
      },
    })

    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(session.sessionId, "disabled fs check")
    expect(outcome.stopReason).toBe("end_turn")
    expect(readInvocations).toBe(0)
    expect(writeInvocations).toBe(0)

    const frames = readJsonLines(inLog)
    for (const id of ["dis-read", "dis-write", "unk-fs", "unk-term"]) {
      expect(frames.find((f) => f.id === id)?.error?.code).toBe(-32601)
    }

    let asymReadCalls = 0
    let asymWriteCalls = 0
    const asym = await spawnScriptedFsAgent({
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } },
      promptRequests: [
        { id: "asym-read", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts" } },
        { id: "asym-write", method: "fs/write_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts", content: "x" } },
        { id: "asym-unk-fs", method: "fs/list_directory", params: { sessionId: "s-nbr08", path: "/workspace" } },
        { id: "asym-unk-term", method: "terminal/release", params: { sessionId: "s-nbr08", terminalId: "t-1" } },
      ],
      events: {
        onReadTextFile: async () => {
          asymReadCalls += 1
          return { content: "allowed-read" }
        },
        onWriteTextFile: async () => {
          asymWriteCalls += 1
          return {}
        },
      },
    })
    const asymSession = await asym.acp.newSession(process.cwd())
    expect((await asym.acp.prompt(asymSession.sessionId, "asymmetric check")).stopReason).toBe("end_turn")
    expect(asymReadCalls).toBe(1)
    expect(asymWriteCalls).toBe(0)
    const asymFrames = readJsonLines(asym.inLog)
    expect(asymFrames.find((f) => f.id === "asym-read")?.result).toEqual({ content: "allowed-read" })
    for (const id of ["asym-write", "asym-unk-fs", "asym-unk-term"]) {
      expect(asymFrames.find((f) => f.id === id)?.error?.code).toBe(-32601)
    }
  })

  test("malformed fs/read_text_file and fs/write_text_file params reject with -32602 before invoking callbacks", async () => {
    let readInvocations = 0
    let writeInvocations = 0
    const fileUriSample = ["file:", "//", "/workspace/a.ts"].join("")
    const { acp, inLog } = await spawnScriptedFsAgent({
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      promptRequests: [
        { id: "r-null-params", method: "fs/read_text_file", params: null },
        { id: "r-arr-params", method: "fs/read_text_file", params: [] },
        { id: "r-wrong-sid-case", method: "fs/read_text_file", params: { sessionID: "s-nbr08", path: "/workspace/a.ts" } },
        { id: "r-blank-sid", method: "fs/read_text_file", params: { sessionId: "   ", path: "/workspace/a.ts" } },
        { id: "r-rel-path", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "relative/a.ts" } },
        { id: "r-dot-path", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "./a.ts" } },
        { id: "r-tilde-path", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "~/a.ts" } },
        { id: "r-uri-path", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: fileUriSample } },
        { id: "r-neg-line", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts", line: -1 } },
        { id: "r-float-limit", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts", limit: 2.5 } },
        { id: "r-u32-overflow", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts", line: 4_294_967_296 } },
        { id: "r-str-limit", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts", limit: "10" } },
        { id: "w-wrong-sid-case", method: "fs/write_text_file", params: { sessionID: "s-nbr08", path: "/workspace/a.ts", content: "x" } },
        { id: "w-rel-path", method: "fs/write_text_file", params: { sessionId: "s-nbr08", path: "../escape.ts", content: "x" } },
        { id: "w-missing-content", method: "fs/write_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts" } },
        { id: "w-null-content", method: "fs/write_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts", content: null } },
        { id: "w-num-content", method: "fs/write_text_file", params: { sessionId: "s-nbr08", path: "/workspace/a.ts", content: 123 } },
      ],
      events: {
        onReadTextFile: async () => {
          readInvocations += 1
          return { content: "must not run" }
        },
        onWriteTextFile: async () => {
          writeInvocations += 1
          return {}
        },
      },
    })

    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(session.sessionId, "malformed fs params check")
    expect(outcome.stopReason).toBe("end_turn")
    expect(readInvocations).toBe(0)
    expect(writeInvocations).toBe(0)

    const frames = readJsonLines(inLog)
    for (const id of [
      "r-null-params",
      "r-arr-params",
      "r-wrong-sid-case",
      "r-blank-sid",
      "r-rel-path",
      "r-dot-path",
      "r-tilde-path",
      "r-uri-path",
      "r-neg-line",
      "r-float-limit",
      "r-u32-overflow",
      "r-str-limit",
      "w-wrong-sid-case",
      "w-rel-path",
      "w-missing-content",
      "w-null-content",
      "w-num-content",
    ]) {
      expect(frames.find((f) => f.id === id)?.error?.code).toBe(-32602)
    }
  })

  test("callback errors surface standard JSON-RPC errors on the original request id without poisoning the transport", async () => {
    const { acp, inLog } = await spawnScriptedFsAgent({
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      promptRequests: [
        { id: "read-blocked", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "/workspace/.env" } },
        { id: "write-corrected", method: "fs/write_text_file", params: { sessionId: "s-nbr08", path: "/workspace/cfg.json", content: "{}" } },
        { id: "unk-terminal", method: "terminal/output", params: { sessionId: "s-nbr08", terminalId: "t-1" } },
        { id: "read-recovered", method: "fs/read_text_file", params: { sessionId: "s-nbr08", path: "/workspace/ok.txt" } },
      ],
      events: {
        onReadTextFile: async (params) => {
          if (params.path.endsWith(".env")) {
            throw Object.assign(new Error("Permission blocked: read denied on /workspace/.env"), {
              _tag: "Tool.Error",
              error: new Error("Permission.BlockedError"),
            })
          }
          return { content: "healthy file body" }
        },
        onWriteTextFile: async () => {
          throw Object.assign(new Error("User rejected edit with feedback: update schema first"), {
            code: -32000,
          })
        },
      },
    })

    const session = await acp.newSession(process.cwd())
    const firstTurn = await acp.prompt(session.sessionId, "first turn with errors")
    expect(firstTurn.stopReason).toBe("end_turn")
    expect(acp.alive).toBe(true)

    const secondTurn = await acp.prompt(session.sessionId, "second turn after error")
    expect(secondTurn.stopReason).toBe("end_turn")

    const frames = readJsonLines(inLog)
    expect(frames.find((f) => f.id === "read-blocked")?.error).toEqual({
      code: -32603,
      message: "Permission blocked: read denied on /workspace/.env",
    })
    expect(frames.find((f) => f.id === "write-corrected")?.error).toEqual({
      code: -32000,
      message: "User rejected edit with feedback: update schema first",
    })
    expect(frames.find((f) => f.id === "unk-terminal")?.error?.code).toBe(-32601)
    expect(frames.find((f) => f.id === "read-recovered")?.result).toEqual({
      content: "healthy file body",
    })
  })
})

const ORPHAN_AGENT = new URL("./support/orphan-agent.mjs", import.meta.url).pathname
const POSIX_HOST = process.platform === "darwin" || process.platform === "linux"
const pidAlive = (pid: number) => probeProcess(pid) === "alive"
const groupAlive = (pgid: number) => probeProcessGroup(pgid) === "alive"

const spawnOrphan = async (dir: string, env: Record<string, string>, ownership: ReturnType<typeof createProcessOwnership>): Promise<{ acp: Acp; leaderPid: number; grandchildPid: number }> => {
  const pidFile = join(dir, "pids")
  const acp = await Acp.spawn({
    argv: [ORPHAN_AGENT, "acp"],
    cwd: process.cwd(),
    autoApprove: false,
    requestTimeoutMs: 5_000,
    env: { ORPHAN_AGENT_PID_FILE: pidFile, ...env },
    ownership,
    dialect: devinDialect,
  })
  clients.push(acp)
  await until(() => existsSync(pidFile))
  const [leaderPid, grandchildPid] = readFileSync(pidFile, "utf8").trim().split(/\s+/).map(Number) as [number, number]
  return { acp, leaderPid, grandchildPid }
}

// MH-46 U2: the seam the measured Antigravity orphan proved missing — every
// POSIX engine spawn owns a detached process group, is durably recorded, and
// closes through reapOwnedProcess so the whole tree dies together.
describe("Acp owned process tree (MH-46)", () => {
  test("a POSIX spawn leads its own group — real pgid is the leader pid — and the record proves it", async () => {
    if (!POSIX_HOST) return
    const dir = mkdtempSync(join(tmpdir(), "mh46-acp-"))
    dirs.push(dir)
    const reports: OwnedProcessReport[] = []
    const ownership = createProcessOwnership({ dataDir: dir, runId: "u2-detached", report: (r) => reports.push(r) })
    const { acp, leaderPid, grandchildPid } = await spawnOrphan(dir, {}, ownership)

    expect(pidAlive(leaderPid)).toBe(true)
    // setsid evidence: a detached child's group id IS its own pid, so a
    // census keyed on it returns the leader and its grandchild — a shared
    // host group would return nothing (no group is led by the child).
    const members = await listProcessGroupMembers(leaderPid)
    expect(members).toContain(leaderPid)
    expect(members).toContain(grandchildPid)

    const recordPath = join(ownership.storeDir, `${leaderPid}.json`)
    await until(() => existsSync(recordPath))
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>
    expect(record.leaderPid).toBe(leaderPid)
    expect(record.processGroupId).toBe(leaderPid)
    expect(record.harness).toBe("devin")
    expect(record.hostPid).toBe(process.pid)

    await acp.close()
    expect(pidAlive(leaderPid)).toBe(false)
    expect(pidAlive(grandchildPid)).toBe(false)
    expect(groupAlive(leaderPid)).toBe(false)
    expect(reports).toEqual([])
  }, 20_000)

  test("close reaps the whole owned group — a grandchild orphaned mid-session does not survive", async () => {
    if (!POSIX_HOST) return
    const dir = mkdtempSync(join(tmpdir(), "mh46-acp-"))
    dirs.push(dir)
    const ownership = createProcessOwnership({ dataDir: dir, runId: "u2-orphan" })
    const { acp, leaderPid, grandchildPid } = await spawnOrphan(dir, { ORPHAN_AGENT_EXIT: "1" }, ownership)

    await until(() => !pidAlive(leaderPid))
    // The leader is gone but its group lives on in the orphan — a
    // census rooted at the dead leader would see nothing (the old defect).
    expect(pidAlive(grandchildPid)).toBe(true)
    expect(groupAlive(leaderPid)).toBe(true)

    await acp.close()
    expect(pidAlive(grandchildPid)).toBe(false)
    expect(groupAlive(leaderPid)).toBe(false)
  }, 20_000)

  test("a close that cannot prove clearance reports the survivor once — the receipt is never swallowed", async () => {
    if (!POSIX_HOST) return
    const dir = mkdtempSync(join(tmpdir(), "mh46-acp-"))
    dirs.push(dir)
    const reports: OwnedProcessReport[] = []
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "u2-survivor",
      report: (r) => reports.push(r),
      ops: {
        // Real signals still fire — only the group probe lies and the census
        // names pid 1, so the receipt can never clear while the child dies
        // for real.
        probeGroup: () => "alive",
        listGroupMembers: async () => [1],
      },
    })
    const { acp, leaderPid, grandchildPid } = await spawnOrphan(dir, {}, ownership)

    await acp.close()
    expect(pidAlive(leaderPid)).toBe(false)
    expect(pidAlive(grandchildPid)).toBe(false)
    const reaps = reports.filter((r) => r.kind === "reap")
    expect(reaps).toHaveLength(1)
    expect(reaps[0]?.receipt.cleared).toBe(false)
    expect(reaps[0]?.receipt.survivors).toContain(1)
    expect(reaps[0]?.leaderPid).toBe(leaderPid)
  }, 20_000)

  test("a second close resolves without another signal — close is idempotent", async () => {
    if (!POSIX_HOST) return
    const dir = mkdtempSync(join(tmpdir(), "mh46-acp-"))
    dirs.push(dir)
    const groupSignals: Array<readonly [number, unknown]> = []
    const ownership = createProcessOwnership({
      dataDir: dir,
      runId: "u2-idem",
      ops: {
        signalGroup: (pgid, signal) => {
          groupSignals.push([pgid, signal])
          signalProcessGroup(pgid, signal)
        },
      },
    })
    const { acp, leaderPid } = await spawnOrphan(dir, {}, ownership)

    await acp.close()
    const afterFirst = groupSignals.length
    expect(afterFirst).toBeGreaterThan(0)
    await acp.close()
    expect(groupSignals.length).toBe(afterFirst)
    expect(groupAlive(leaderPid)).toBe(false)
  }, 20_000)
})

// MH-49 (REQ-HARN-29): the session/request_permission outcome boundary is a
// validated seam — only a standard v1 outcome may go on the wire. A consumer
// callback returning an optionId the card never offered, an unknown outcome
// kind, a malformed `selected` or a non-record resolves to the fail-closed
// `{outcome:"cancelled"}`, never a verbatim passthrough. The `permission`
// scenario's card offers `perm-allow-once`/`perm-allow-always`/`perm-reject`
// by default; the prompt still resolves after any reply.
describe("MH-49: permission-outcome boundary validation", () => {
  const wireOutcome = (log: string, id = "srv-perm-1") =>
    (readLog(log).find((f) => f.direction === "in" && f.msg?.id === id)?.msg?.result as
      | { outcome?: { outcome?: string; optionId?: string } }
      | undefined)?.outcome

  for (const { label, produced } of [
    { label: "an optionId the card never offered", produced: { outcome: "selected", optionId: "perm-not-offered" } },
    { label: "an unknown outcome kind", produced: { outcome: "maybe" } },
    { label: "a selected outcome missing optionId", produced: { outcome: "selected" } },
    { label: "a half-formed error sentinel missing reason/message", produced: { outcome: "error" } },
    { label: "a non-record outcome (undefined)", produced: undefined },
    { label: "a non-record outcome (string)", produced: "allow" },
  ]) {
    test(`onPermission returning ${label} carries cancelled on the wire`, async () => {
      const log = logPath()
      const acp = await spawnFake(log, {
        scenario: "permission",
        events: { onPermission: async () => produced },
      })
      const session = await acp.newSession(process.cwd())
      await acp.prompt(session.sessionId, "needs approval")
      expect(wireOutcome(log)).toEqual({ outcome: "cancelled" })
    })
  }

  test("ND-44: a thrown onPermission handler answers one JSON-RPC -32603 with the named outage reason — never a user-skip cancelled (REQ-NDEL-06)", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      scenario: "permission",
      events: {
        onPermission: async () => {
          throw new Error("consumer blew up reaching https://agent:sekret@perm.internal:8443/ask")
        },
      },
    })
    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(session.sessionId, "needs approval")
    expect(outcome.stopReason).toBe("end_turn")
    const answers = readLog(log).filter((f) => f.direction === "in" && f.msg?.id === "srv-perm-1")
    expect(answers).toHaveLength(1)
    expect(answers[0]?.msg?.result).toBeUndefined()
    expect(answers[0]?.msg?.error).toEqual({
      code: -32603,
      message: "permission mediation failed: the permission handler threw before an outcome was produced",
      data: { reason: "permission-unavailable" },
    })
    expect(answers[0]?.msg?.error?.message).not.toContain("sekret")
    expect(answers[0]?.msg?.error?.message).not.toContain("perm.internal")
  })

  test("a valid offered selection round-trips verbatim — the boundary never rewrites a good outcome", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      scenario: "permission",
      events: { onPermission: async (params) => ({ outcome: "selected", optionId: params.options?.[1]?.optionId ?? "" }) },
    })
    const session = await acp.newSession(process.cwd())
    await acp.prompt(session.sessionId, "needs approval")
    expect(wireOutcome(log)).toEqual({ outcome: "selected", optionId: "perm-allow-always" })
  })

  test("ND-43: a mediation-outage produced error answers one JSON-RPC -32603 carrying only the named reason (REQ-NDEL-06)", async () => {
    const log = logPath()
    const acp = await spawnFake(log, {
      scenario: "permission",
      events: {
        onPermission: async () => ({
          outcome: "error",
          reason: "permission-unavailable",
          message: "permission mediation failed: the endpoint transport failed",
        }),
      },
    })
    const session = await acp.newSession(process.cwd())
    await acp.prompt(session.sessionId, "needs approval")
    const frame = readLog(log).find((f) => f.direction === "in" && f.msg?.id === "srv-perm-1")
    expect(frame?.msg?.result).toBeUndefined()
    expect(frame?.msg?.error).toEqual({
      code: -32603,
      message: "permission mediation failed: the endpoint transport failed",
      data: { reason: "permission-unavailable" },
    })
  })

  test("Finding #7B: initialize advertises clientCapabilities.plan only when plan:true and events.onUpdate are both wired", async () => {
    const readCaps = (log: string) => {
      const init = readLog(log).find((f) => f.direction === "in" && f.msg?.method === "initialize")
      return (init?.msg?.params as { clientCapabilities?: Record<string, unknown> } | undefined)?.clientCapabilities
    }
    const logDefault = logPath()
    const a1 = await spawnFake(logDefault, {})
    expect(a1.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false } })
    expect(readCaps(logDefault)).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { configOptions: { boolean: {} } } })

    const logPlanNoHandler = logPath()
    const a2 = await spawnFake(logPlanNoHandler, { clientCapabilities: { plan: true } })
    expect(a2.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false } })
    expect(readCaps(logPlanNoHandler)).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { configOptions: { boolean: {} } } })

    const logPlanWired = logPath()
    const a3 = await spawnFake(logPlanWired, {
      clientCapabilities: { plan: true },
      events: { onUpdate: () => {} },
    })
    expect(a3.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, plan: true })
    expect(readCaps(logPlanWired)).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { configOptions: { boolean: {} } }, plan: {} })
  })

  test("stripLoaderEnv removes interpreter and dynamic-linker injection variables while preserving safe env", () => {
    const cleaned = stripLoaderEnv({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/example",
      NODE_OPTIONS: "--require /tmp/evil.js",
      BUN_OPTIONS: "--preload=/tmp/evil.ts",
      BASH_ENV: "/tmp/evil.sh",
      ENV: "/tmp/sh-env",
      PYTHONSTARTUP: "/tmp/evil.py",
      GLIBC_TUNABLES: "glibc.malloc.check=1",
      LD_PRELOAD: "/tmp/evil.so",
      LD_LIBRARY_PATH: "/tmp/lib",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      DYLD_LIBRARY_PATH: "/tmp/dylib",
    })
    expect(cleaned).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/example",
    })
  })
})
