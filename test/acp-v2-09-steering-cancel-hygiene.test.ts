import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type {
  JSONObject,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import plugin from "../index"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import {
  BINDING_PREFIX,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { decodeNativeSelectionStamp, NATIVE_SELECTION_KEY } from "../src/opencode/selection-provenance"
import { FAKE_BIN, fakeEngineSpawn } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostDoubleCalls, hostStorage, pluginHostDouble, setHostAppVersion } from "./support/plugin-host"
import { restoreSavedEnv, setEnv } from "./support/spawn-env"

const FORK_HEADER = "x-steward-fork-session-id"
const FAKE_LAUNCHED = realPathOf(FAKE_BIN)
const FAKE_STAMP = { path: FAKE_LAUNCHED, version: null, identity: readArtifactIdentity(FAKE_LAUNCHED) }

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  restoreSavedEnv()
})

const scratchDir = (prefix = "acp-v2-09-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const parseJsonUnknown = (raw: string): unknown => JSON.parse(raw)

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  return parts
}

const waitUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(10)
  }
  throw new Error("waitUntil timed out")
}

const finishPartsOf = (parts: readonly LanguageModelV3StreamPart[]): LanguageModelV3FinishReason[] =>
  parts.flatMap((part) => (part.type === "finish" ? [part.finishReason] : []))

const partErrorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })
const assistantMsg = (text: string): LanguageModelV3Message => ({ role: "assistant", content: [{ type: "text", text }] })

const writeFakeRunnerBin = (directory: string, name: string, fixedEnv: Readonly<Record<string, string>> = {}): string => {
  const bin = join(directory, name)
  const body = [
    `#!${process.execPath}`,
    `Object.assign(process.env, ${JSON.stringify(fixedEnv)})`,
    `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
    "",
  ].join("\n")
  writeFileSync(bin, body, { mode: 0o755 })
  return bin
}

interface WireFrame {
  readonly direction: "in" | "out"
  readonly method?: string
  readonly params?: Record<string, unknown>
}

const readWireFrames = (logPath: string): WireFrame[] => {
  try {
    const lines = readFileSync(logPath, "utf8").split("\n").filter((line) => line.trim().length > 0)
    const frames: WireFrame[] = []
    for (const line of lines) {
      const parsed = parseJsonUnknown(line)
      if (!isRecord(parsed)) continue
      const direction = parsed["direction"]
      if (direction !== "in" && direction !== "out") continue
      const msg = isRecord(parsed["msg"]) ? parsed["msg"] : undefined
      frames.push({
        direction,
        ...(typeof msg?.["method"] === "string" ? { method: msg["method"] } : {}),
        ...(isRecord(msg?.["params"]) ? { params: msg["params"] } : {}),
      })
    }
    return frames
  } catch {
    return []
  }
}

const sentParams = (logPath: string, method: string): Record<string, unknown>[] =>
  readWireFrames(logPath).flatMap((frame) =>
    frame.direction === "in" && frame.method === method && frame.params !== undefined ? [frame.params] : [],
  )

const promptWireText = (params: Record<string, unknown>): string => {
  const prompt = params["prompt"]
  if (!Array.isArray(prompt)) return ""
  return prompt
    .flatMap((part) => (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string" ? [part["text"]] : []))
    .join("")
}

interface BootedPluginHost {
  readonly host: ReturnType<typeof pluginHostDouble>
  readonly sessions: Map<string, Record<string, unknown>>
  readonly listings: Map<string, Array<Record<string, unknown>>>
  readonly driver: NativeDelegationDriver
  readonly contextHook: (event: {
    readonly sessionID: string
    readonly agent: string
    readonly model: { readonly providerID: string; readonly id: string; readonly variant?: string }
    readonly system: Array<{ readonly text: string }>
    readonly messages: Array<Record<string, unknown>>
    readonly options: JSONObject
  }) => Promise<void>
  readonly stampCall: (
    sessionID: string,
    agent: string,
    model: { readonly providerID: string; readonly id: string; readonly variant?: string },
    messages: Array<{ readonly id?: string; readonly role: "user" | "assistant" | "system"; readonly content: unknown; readonly metadata?: Record<string, unknown> }>,
    prompt: LanguageModelV3Prompt,
    system?: Array<{ readonly text: string }>,
    extraHeaders?: Record<string, string>,
  ) => Promise<LanguageModelV3CallOptions>
}

const bootPluginHost = async (opts: {
  readonly dir: string
  readonly log: string
  readonly scenario?: string
  readonly extraEnv?: Readonly<Record<string, string>>
  readonly storage?: ReturnType<typeof hostStorage>
  readonly beforeSetup?: (host: ReturnType<typeof pluginHostDouble>) => void
}): Promise<BootedPluginHost> => {
  const storage = opts.storage ?? hostStorage()
  const agyDummy = writeFakeRunnerBin(opts.dir, "agy", { FAKE_ACP_DIALECT: "antigravity" })
  const claudeDummy = writeFakeRunnerBin(opts.dir, "claude-acp", { FAKE_ACP_DIALECT: "claude-acp" })
  const cursorDummy = writeFakeRunnerBin(opts.dir, "cursor-acp", { FAKE_ACP_DIALECT: "cursor" })
  const copilotDummy = writeFakeRunnerBin(opts.dir, "copilot-acp", { FAKE_ACP_DIALECT: "github-copilot" })
  const devinBin = writeFakeRunnerBin(opts.dir, "devin", {
    FAKE_ACP_LOG: opts.log,
    FAKE_ACP_SCENARIO: opts.scenario ?? "jobs",
    FAKE_ACP_INITIAL_MODE: "accept-edits",
    ...(opts.extraEnv ?? {}),
  })
  const host = pluginHostDouble({
    directory: opts.dir,
    storage,
    options: {
      harnesses: {
        devin: { bin: devinBin },
        antigravity: { bin: agyDummy },
        "claude-acp": { bin: claudeDummy },
        cursor: { bin: cursorDummy },
        "github-copilot": { bin: copilotDummy },
      },
    },
  })
  setHostAppVersion(host.context, "2.4.5")
  const sessions = new Map<string, Record<string, unknown>>()
  const listings = new Map<string, Array<Record<string, unknown>>>()
  Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
    const row = sessions.get(sessionID)
    if (row === undefined) throw new Error(`Session not found: ${sessionID}`)
    return row
  })
  Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) =>
    listings.get(sessionID) ?? [],
  )
  opts.beforeSetup?.(host)
  const cleanup = await plugin.setup(host.context)
  if (typeof cleanup === "function") cleanups.push(async () => { await cleanup() })

  const driver = host.languages.get("devin")
  if (driver === undefined) throw new Error("devin driver not registered")
  const contextHooks = host.sessionHooks.filter(
    (hook) => hook.name === "context" && isRecord(hook.options) && hook.options["providerID"] === "devin",
  )
  if (contextHooks.length === 0) throw new Error("devin context hook not registered")
  const modelRequestHooks = host.sessionHooks.filter(
    (hook) => hook.name === "model.request" && isRecord(hook.options) && hook.options["providerID"] === "devin",
  )

  const contextHook: BootedPluginHost["contextHook"] = async (event) => {
    for (const hook of contextHooks) await hook.callback(event)
  }

  const stampCall: BootedPluginHost["stampCall"] = async (
    sessionID,
    agent,
    model,
    messages,
    prompt,
    system = [],
    extraHeaders = {},
  ) => {
    const headers: Record<string, string> = {
      "x-opencode-session-id": sessionID,
      ...extraHeaders,
    }
    for (const hook of modelRequestHooks) {
      await hook.callback({ sessionID, agent, model, kind: "primary", headers })
    }
    const options: JSONObject = {}
    await contextHook({ sessionID, agent, model, system, messages, options })
    return {
      prompt,
      headers,
      providerOptions: { devin: options },
    }
  }

  return { host, sessions, listings, driver, contextHook, stampCall }
}

const unrestrictedScope: NativeRoleScope = {
  kind: "resolved",
  agent: "build",
  rules: [{ action: "*", resource: "*", effect: "allow" }],
}

describe("ACP-V2-09: Post-admit steering, cancellation fencing, lifecycle GC, and prompt hygiene", () => {
  test.each(["root", "child"] as const)(
    "ADR-B (%s): prompt hook only downgrades delivery while committed user delivery.changed steer in eventPump preempts, seals finish(stop, raw=cancelled), and advances to Turn 2",
    async (role) => {
      const dir = scratchDir()
      const log = join(dir, "wire.ndjson")
      const booted = await bootPluginHost({ dir, log, scenario: "jobs" })
      const parentID = "ses_adrb_parent"
      const sessionID = role === "root" ? "ses_adrb_root" : "ses_adrb_child"
      const model = { providerID: "devin", id: "swe-2-high" } as const
      if (role === "child") {
        booted.sessions.set(parentID, { id: parentID, permissions: [], model })
      }
      booted.sessions.set(sessionID, {
        id: sessionID,
        ...(role === "child" ? { parentID } : {}),
        permissions: [],
        model,
      })
      booted.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "ND-HOLD" }])

      const turn1Call = await booted.stampCall(
        sessionID,
        "build",
        model,
        [{ id: "msg_1", role: "user", content: [{ type: "text", text: "ND-HOLD" }] }],
        [userMsg("ND-HOLD")],
      )
      const turn1Stream = (await booted.driver.doStream(turn1Call)).stream
      const turn1Collecting = collect(turn1Stream)
      await waitUntil(() => sentParams(log, "session/prompt").length === 1)

      // 1. Pre-commit ctx.session.hook("prompt") only downgrades delivery; it MUST NOT session/cancel.
      const promptHook = booted.host.sessionHooks.find((hook) => hook.name === "prompt")
      expect(promptHook).toBeDefined()
      const promptEvent = {
        sessionID,
        messageID: "msg_2",
        delivery: "steer",
        prompt: { text: "steer before commit" },
      }
      await promptHook!.callback(promptEvent)
      expect(promptEvent.delivery).toBe("queue")
      await Bun.sleep(40)
      expect(sentParams(log, "session/cancel")).toHaveLength(0)
      expect(booted.driver.inFlightClaim(sessionID)).toBe("executing")

      // 2. Post-commit session.inbox.enqueued (queue AND raw steer) NEVER preempts;
      //    explicit confirmed-user session.inbox.delivery.changed -> "steer" preempts BOTH root and
      //    native-child sessions and seals Step.Ended with finish(stop, raw="cancelled").
      const queuedEnqueued = {
        type: "session.inbox.enqueued",
        durable: { aggregateID: sessionID, seq: 1, version: 1 },
        data: {
          sessionID,
          inboxID: "msg_2",
          item: { type: "user", delivery: "queue", payload: { text: "steer after commit" } },
        },
      }
      booted.host.emitEvent(queuedEnqueued)
      const rawSteerEnqueued = {
        type: "session.inbox.enqueued",
        durable: { aggregateID: sessionID, seq: 2, version: 1 },
        data: {
          sessionID,
          inboxID: "msg_2_raw_steer",
          item: { type: "user", delivery: "steer", payload: { text: "raw steer must wait" } },
        },
      }
      booted.host.emitEvent(rawSteerEnqueued)
      await Bun.sleep(50)
      expect(sentParams(log, "session/cancel")).toHaveLength(0)
      expect(booted.driver.inFlightClaim(sessionID)).toBe("executing")
      const steerDeliveryChanged = {
        type: "session.inbox.delivery.changed",
        durable: { aggregateID: sessionID, seq: 3, version: 1 },
        data: { sessionID, inboxID: "msg_2", delivery: "steer" },
      }
      booted.host.emitEvent(steerDeliveryChanged)

      const turn1Outcome = await Promise.race([
        turn1Collecting.then((parts) => ({ kind: "settled" as const, parts })),
        Bun.sleep(1_500).then(() => ({ kind: "timed-out" as const })),
      ])
      expect(turn1Outcome.kind).toBe("settled")
      if (turn1Outcome.kind !== "settled") return
      const turn1Parts = turn1Outcome.parts
      expect(partErrorText(turn1Parts)).toBe("")
      expect(sentParams(log, "session/cancel")).toHaveLength(1)
      expect(finishPartsOf(turn1Parts)).toEqual([{ unified: "stop", raw: "cancelled" }])

      // 3. Turn 2 advances cleanly on the same session without "foreign turn in flight".
      booted.listings.set(sessionID, [
        { id: "msg_1", type: "user", text: "ND-HOLD" },
        { id: "msg_a1", type: "assistant", text: "ND-HELD: ND-HOLD " },
        { id: "msg_2", type: "user", text: "steer after commit" },
      ])
      const turn2Call = await booted.stampCall(
        sessionID,
        "build",
        model,
        [
          { id: "msg_1", role: "user", content: [{ type: "text", text: "ND-HOLD" }] },
          { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "ND-HELD: ND-HOLD " }] },
          { id: "msg_2", role: "user", content: [{ type: "text", text: "steer after commit" }] },
        ],
        [userMsg("ND-HOLD"), assistantMsg("ND-HELD: ND-HOLD "), userMsg("steer after commit")],
      )
      const turn2Parts = await collect((await booted.driver.doStream(turn2Call)).stream)
      expect(partErrorText(turn2Parts)).toBe("")
      expect(finishPartsOf(turn2Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
      expect(sentParams(log, "session/prompt")).toHaveLength(2)
    },
  )

  test("ADR-B: confirmed-user session.inbox.delivery.changed preempts active root turn while synthetic, control, and queue deliveries never preempt", async () => {
    const dir = scratchDir()
    const log = join(dir, "wire.ndjson")
    const booted = await bootPluginHost({ dir, log, scenario: "jobs" })
    const sessionID = "ses_adrb_filter"
    const model = { providerID: "devin", id: "swe-2-high" } as const
    booted.sessions.set(sessionID, { id: sessionID, permissions: [], model })
    booted.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "ND-HOLD" }])

    const turn1Call = await booted.stampCall(
      sessionID,
      "build",
      model,
      [{ id: "msg_1", role: "user", content: [{ type: "text", text: "ND-HOLD" }] }],
      [userMsg("ND-HOLD")],
    )
    const turn1Collecting = collect((await booted.driver.doStream(turn1Call)).stream)
    await waitUntil(() => sentParams(log, "session/prompt").length === 1)

    // 1. type: "synthetic" with delivery: "steer" (<background-result>, !shell) NEVER preempts.
    const synthBgEvent = {
      id: "evt_synth_bg",
      type: "session.inbox.enqueued",
      created: Date.now(),
      durable: { aggregateID: sessionID, seq: 1, version: 1 },
      data: {
        sessionID,
        inboxID: "msg_bg",
        item: {
          type: "synthetic",
          delivery: "steer",
          payload: { text: "<background-result>subagent finished</background-result>" },
        },
      },
    }
    booted.host.emitEvent(synthBgEvent)
    // 2. Control row (type: "compaction") with delivery: "steer" NEVER preempts.
    const ctlCompactEvent = {
      id: "evt_ctl_compact",
      type: "session.inbox.enqueued",
      created: Date.now(),
      durable: { aggregateID: sessionID, seq: 2, version: 1 },
      data: {
        sessionID,
        inboxID: "msg_ctl",
        item: { type: "compaction", delivery: "steer", payload: {} },
      },
    }
    booted.host.emitEvent(ctlCompactEvent)
    // 3. delivery.changed for an unconfirmed / synthetic inboxID NEVER preempts.
    const synthPromotedEvent = {
      id: "evt_synth_promoted",
      type: "session.inbox.delivery.changed",
      created: Date.now(),
      durable: { aggregateID: sessionID, seq: 3, version: 1 },
      data: { sessionID, inboxID: "msg_bg", delivery: "steer" },
    }
    booted.host.emitEvent(synthPromotedEvent)
    // 4. User row enqueued with delivery: "queue" NEVER preempts.
    const userQueuedEvent = {
      id: "evt_user_queued",
      type: "session.inbox.enqueued",
      created: Date.now(),
      durable: { aggregateID: sessionID, seq: 4, version: 1 },
      data: {
        sessionID,
        inboxID: "msg_u_queue",
        item: { type: "user", delivery: "queue", payload: { text: "queued user message" } },
      },
    }
    booted.host.emitEvent(userQueuedEvent)
    await Bun.sleep(50)
    expect(sentParams(log, "session/cancel")).toHaveLength(0)
    expect(booted.driver.inFlightClaim(sessionID)).toBe("executing")

    // 5. Promoting that confirmed-user inboxID via session.inbox.delivery.changed -> "steer" DOES preempt!
    const userPromotedEvent = {
      id: "evt_user_promoted",
      type: "session.inbox.delivery.changed",
      created: Date.now(),
      durable: { aggregateID: sessionID, seq: 5, version: 1 },
      data: { sessionID, inboxID: "msg_u_queue", delivery: "steer" },
    }
    booted.host.emitEvent(userPromotedEvent)
    const turn1Outcome = await Promise.race([
      turn1Collecting.then((parts) => ({ kind: "settled" as const, parts })),
      Bun.sleep(1_500).then(() => ({ kind: "timed-out" as const })),
    ])
    expect(turn1Outcome.kind).toBe("settled")
    if (turn1Outcome.kind !== "settled") return
    const turn1Parts = turn1Outcome.parts
    expect(partErrorText(turn1Parts)).toBe("")
    expect(sentParams(log, "session/cancel")).toHaveLength(1)
    expect(finishPartsOf(turn1Parts)).toEqual([{ unified: "stop", raw: "cancelled" }])
  })

  test("ADR-B: active foreignExecuted child (ses_fsub*) downgrades steer to queue without throwing", async () => {
    const dir = scratchDir()
    const log = join(dir, "wire.ndjson")
    const storage = hostStorage()
    const booted = await bootPluginHost({ dir, log, scenario: "jobs", storage })
    const parentID = "ses_fsub_failclosed_parent"
    const fsubRunningID = "ses_fsub0123456789abcdef0999"
    const model = { providerID: "devin", id: "swe-2-high" } as const
    booted.sessions.set(parentID, { id: parentID, permissions: [], model })
    booted.sessions.set(fsubRunningID, { id: fsubRunningID, parentID, permissions: [], model })
    await storage.set(`${BINDING_PREFIX}${fsubRunningID}`, {
      version: 1,
      harness: "devin",
      childSessionID: fsubRunningID,
      foreignSessionID: "devin-parent-traj-9",
      turn: 1,
      phase: "acknowledged",
      digest: "digest-fsub-running",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_fsub_replay_9"],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        toolCallId: "tc-fsub-running",
        foreignSessionId: "devin-child-running",
        replayPromptId: "msg_fsub_replay_9",
        status: "running",
      },
    })

    const promptHook = booted.host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    const steerEvent = {
      sessionID: fsubRunningID,
      delivery: "steer",
      prompt: { text: "steer running fsub" },
    }
    await expect(promptHook!.callback(steerEvent)).resolves.toBeUndefined()
    expect(steerEvent.delivery).toBe("queue")
    expect(sentParams(log, "session/cancel")).toHaveLength(0)
  })

  test("A3 / Round 2 #2: peer ignoring session/cancel trips bounded SESSION_CANCEL_SETTLE_MS and recycles transport without deadlock", async () => {
    setEnv("ND_SESSION_CANCEL_SETTLE_MS", "100")
    setEnv("HMOC_CANCEL_SETTLE_MS", "100")

    let promptCount = 0
    let cancelCount = 0
    let closeCount = 0
    let promptEnteredResolve: (() => void) | undefined
    const promptEntered = new Promise<void>((resolve) => {
      promptEnteredResolve = resolve
    })
    let releaseWedgedPrompt: (() => void) | undefined
    let engineAlive = true
    const engine: HarnessEngine = {
      get alive() {
        return engineAlive
      },
      newSession: async () => ({
        sessionId: `devin-wedged-${promptCount + 1}`,
        modes: {
          availableModes: [{ id: "accept-edits", name: "Accept Edits" }],
          currentModeId: "accept-edits",
        },
      }),
      loadSession: async () => ({}),
      prompt: async () => {
        promptCount += 1
        if (promptCount === 1) {
          promptEnteredResolve?.()
          // Peer ignores session/cancel completely and never settles prompt #1.
          return new Promise((resolve) => {
            releaseWedgedPrompt = () => resolve({ text: "cleanup release", thoughts: "", stopReason: "cancelled" })
          })
        }
        return { text: "fresh transport recovered", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {
        cancelCount += 1
      },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {
        closeCount += 1
        engineAlive = false
      },
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: process.cwd(),
      storage: memoryStore(),
      sessionParentage: rootParentage,
      roleScope: async () => unrestrictedScope,
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession: async () => {
        engineAlive = true
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() {
            return engine.alive
          },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(() => driver.close())
    cleanups.push(async () => {
      releaseWedgedPrompt?.()
    })

    const stamp = simulatedNativeIds("devin")
    const sessionID = "ses_bounded_cancel_1"
    const call1 = stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [userMsg("hang forever")],
    })
    const stream1 = (await driver.doStream(call1)).stream
    const reader1 = stream1.getReader()
    await promptEntered

    const cancelResult = await Promise.race([
      reader1.cancel("user cancelled").then(() => "settled" as const),
      Bun.sleep(600).then(() => "timed-out" as const),
    ])
    expect(cancelResult).toBe("settled")
    expect(cancelCount).toBe(1)
    expect(closeCount).toBeGreaterThanOrEqual(1)
    expect(driver.inFlightClaim(sessionID)).toBeUndefined()
  })

  test("A3 / Round 2 #2: abort during admission tears down cleanly with zero leaked inFlight or v1-session flights, and rejected close() resets closing", async () => {
    // 1. v1-session flights & close() rejection recovery.
    let closeAttempts = 0
    let alive = true
    let releaseHungPrompt: (() => void) | undefined
    const v1Engine: HarnessEngine = {
      get alive() {
        return alive
      },
      newSession: async () => ({ sessionId: "v1-s1" }),
      loadSession: async () => ({}),
      prompt: async (_sid, _content, signal) =>
        new Promise((resolve, reject) => {
          releaseHungPrompt = () => resolve({ text: "late", thoughts: "", stopReason: "end_turn" })
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        }),
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {
        closeAttempts += 1
        if (closeAttempts === 1) throw new Error("transient close failure")
        alive = false
      },
    }
    const client = createV1CanonicalClient(v1Engine, "devin")

    // Early abort on prompt() without settleTurn() must NOT leave an unclaimed wedged flight.
    const promptAbort = new AbortController()
    await client.prompt({ sessionId: "v1-s1", prompt: [{ type: "text", text: "first" }] }, promptAbort.signal)
    promptAbort.abort(new Error("aborted before settleTurn"))
    await Bun.sleep(10)
    await expect(client.settleTurn("v1-s1")).rejects.toThrow(/has no dispatched prompt to settle/)
    // Subsequent prompt on the same sessionId succeeds without throwing "already has a prompt in flight".
    const secondAbort = new AbortController()
    await expect(
      client.prompt({ sessionId: "v1-s1", prompt: [{ type: "text", text: "second" }] }, secondAbort.signal),
    ).resolves.toEqual({ kind: "dispatched" })
    secondAbort.abort()
    await Bun.sleep(10)
    await expect(client.settleTurn("v1-s1")).rejects.toThrow(/has no dispatched prompt to settle/)
    releaseHungPrompt?.()

    // Rejected engine.close() resets closing = false so client stays usable/retryable until close() succeeds.
    await expect(client.close()).rejects.toThrow(/transient close failure/)
    await expect(client.newSession({ cwd: process.cwd() })).resolves.toMatchObject({ sessionId: "v1-s1" })
    await expect(client.close()).resolves.toBeUndefined()

    // 2. Driver admission abort during session/new clears inFlight cleanly and allows Turn 2.
    let newCalls = 0
    let releaseFirstNew: (() => void) | undefined
    let firstNewEntered: (() => void) | undefined
    const enteredNew = new Promise<void>((resolve) => {
      firstNewEntered = resolve
    })
    let driverEngineAlive = true
    const admissionEngine: HarnessEngine = {
      get alive() {
        return driverEngineAlive
      },
      newSession: async () => {
        newCalls += 1
        if (newCalls === 1) {
          firstNewEntered?.()
          await new Promise<void>((resolve) => {
            releaseFirstNew = resolve
          })
          return { sessionId: "admit-aborted-1", modes: { availableModes: [{ id: "accept-edits" }], currentModeId: "accept-edits" } }
        }
        return { sessionId: "admit-fresh-2", modes: { availableModes: [{ id: "accept-edits" }], currentModeId: "accept-edits" } }
      },
      loadSession: async () => ({}),
      prompt: async () => ({ text: "recovered after admission abort", thoughts: "", stopReason: "end_turn" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {
        driverEngineAlive = false
      },
    }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: process.cwd(),
      storage: memoryStore(),
      sessionParentage: rootParentage,
      roleScope: async () => unrestrictedScope,
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession: async () => {
        driverEngineAlive = true
        const c = createV1CanonicalClient(admissionEngine, "devin")
        return {
          client: c,
          get alive() {
            return admissionEngine.alive
          },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: c.close,
        }
      },
    })
    cleanups.push(() => driver.close())

    const stamp = simulatedNativeIds("devin")
    const sessionID = "ses_abort_admission"
    const ac1 = new AbortController()
    const stream1 = (
      await driver.doStream({
        ...stamp.call({
          headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          prompt: [userMsg("turn 1 aborted in newSession")],
        }),
        abortSignal: ac1.signal,
      })
    ).stream
    const collecting1 = collect(stream1)
    await enteredNew
    ac1.abort(new Error("Esc during admission"))
    await collecting1
    releaseFirstNew?.()
    await Bun.sleep(20)

    expect(driver.inFlightClaim(sessionID)).toBeUndefined()
    const turn2Parts = await collect(
      (
        await driver.doStream(
          stamp.call({
            headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            prompt: [userMsg("turn 2 after admission abort")],
          }),
        )
      ).stream,
    )
    expect(partErrorText(turn2Parts)).toBe("")
    expect(finishPartsOf(turn2Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
  })

  test("InputDisposition: rewinding/editing a cancelled turn proceeds without false classifyDivergence pause while completed turn rewind still pauses", async () => {
    const dir = scratchDir()
    const log = join(dir, "wire.ndjson")
    const booted = await bootPluginHost({ dir, log, scenario: "jobs" })
    const model = { providerID: "devin", id: "swe-2-high" } as const

    // 1. Cancelled Turn 1 followed by rewind (msg_cancel_1 removed, msg_edit_2 added) MUST succeed!
    const cancelledSessionID = "ses_rewind_cancelled"
    booted.sessions.set(cancelledSessionID, { id: cancelledSessionID, permissions: [], model })
    booted.listings.set(cancelledSessionID, [{ id: "msg_cancel_1", type: "user", text: "ND-HOLD" }])
    const turn1Call = await booted.stampCall(
      cancelledSessionID,
      "build",
      model,
      [{ id: "msg_cancel_1", role: "user", content: [{ type: "text", text: "ND-HOLD" }] }],
      [userMsg("ND-HOLD")],
    )
    const turn1Collecting = collect((await booted.driver.doStream(turn1Call)).stream)
    await waitUntil(() => sentParams(log, "session/prompt").length === 1)
    const rewindEnqueued = {
      type: "session.inbox.enqueued",
      durable: { aggregateID: cancelledSessionID, seq: 1, version: 1 },
      data: {
        sessionID: cancelledSessionID,
        inboxID: "msg_edit_2",
        item: { type: "user", delivery: "queue", payload: { text: "edited prompt" } },
      },
    }
    booted.host.emitEvent(rewindEnqueued)
    await Bun.sleep(50)
    expect(sentParams(log, "session/cancel")).toHaveLength(0)
    const rewindSteerChanged = {
      type: "session.inbox.delivery.changed",
      durable: { aggregateID: cancelledSessionID, seq: 2, version: 1 },
      data: { sessionID: cancelledSessionID, inboxID: "msg_edit_2", delivery: "steer" },
    }
    booted.host.emitEvent(rewindSteerChanged)
    const turn1Outcome = await Promise.race([
      turn1Collecting.then(() => "settled" as const),
      Bun.sleep(1_500).then(() => "timed-out" as const),
    ])
    expect(turn1Outcome).toBe("settled")

    // User rewinds/edits cancelled Turn 1: msg_cancel_1 is gone from host transcript, replaced by msg_edit_2.
    booted.listings.set(cancelledSessionID, [{ id: "msg_edit_2", type: "user", text: "edited prompt" }])
    const rewindCancelledCall = await booted.stampCall(
      cancelledSessionID,
      "build",
      model,
      [{ id: "msg_edit_2", role: "user", content: [{ type: "text", text: "edited prompt" }] }],
      [userMsg("edited prompt")],
    )
    const rewindCancelledParts = await collect((await booted.driver.doStream(rewindCancelledCall)).stream)
    expect(partErrorText(rewindCancelledParts)).toBe("")
    expect(finishPartsOf(rewindCancelledParts)).toEqual([{ unified: "stop", raw: "end_turn" }])

    // 2. Control: Completed Turn 1 whose msg_done_1 disappears from host transcript MUST still pause!
    const completedSessionID = "ses_rewind_completed"
    booted.sessions.set(completedSessionID, { id: completedSessionID, permissions: [], model })
    booted.listings.set(completedSessionID, [{ id: "msg_done_1", type: "user", text: "completed turn" }])
    const doneCall = await booted.stampCall(
      completedSessionID,
      "build",
      model,
      [{ id: "msg_done_1", role: "user", content: [{ type: "text", text: "completed turn" }] }],
      [userMsg("completed turn")],
    )
    const doneParts = await collect((await booted.driver.doStream(doneCall)).stream)
    expect(partErrorText(doneParts)).toBe("")

    booted.listings.set(completedSessionID, [{ id: "msg_done_2", type: "user", text: "rewound turn" }])
    const rewindCompletedCall = await booted.stampCall(
      completedSessionID,
      "build",
      model,
      [{ id: "msg_done_2", role: "user", content: [{ type: "text", text: "rewound turn" }] }],
      [userMsg("rewound turn")],
    )
    const rewindCompletedParts = await collect((await booted.driver.doStream(rewindCompletedCall)).stream)
    expect(partErrorText(rewindCompletedParts)).toMatch(/rewound turn cannot continue in place/)

    // 3. Cancelled + rewound session switching harnesses with operator instructions preserves
    //    both operator re-plan in prepareAdmissionSeed and inputDispositions across mintFreshTrajectory.
    const swStore = hostStorage()
    const swDir = scratchDir("acp-v2-09-sw-")
    const swLog = join(swDir, "sw.ndjson")
    const swSessionID = "ses_switch_rewind_cancelled"
    const swSpawn = fakeEngineSpawn({
      scenario: "jobs",
      env: { FAKE_ACP_LOG: swLog, FAKE_ACP_INITIAL_MODE: "accept-edits" },
    })
    const agyDriver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: swDir,
      storage: swStore,
      sessionParentage: rootParentage,
      roleScope: async () => unrestrictedScope,
      spawnEngine: swSpawn,
    })
    cleanups.push(() => agyDriver.close())

    const swStampA = simulatedNativeIds("antigravity")
    const swAbort1 = new AbortController()
    const swTurn1Collecting = collect(
      (
        await agyDriver.doStream(
          swStampA.call(
            {
              headers: { "x-opencode-session-id": swSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
              prompt: [userMsg("ND-HOLD")],
              abortSignal: swAbort1.signal,
            },
            { ids: ["msg_sw_cancel_1"], evidence: "verified" },
          ),
        )
      ).stream,
    )
    await waitUntil(() => sentParams(swLog, "session/prompt").length === 1)
    await agyDriver.preemptTurn?.(swSessionID, { emitCancelFinish: true })
    const swTurn1Parts = await swTurn1Collecting
    expect(finishPartsOf(swTurn1Parts)).toEqual([{ unified: "stop", raw: "cancelled" }])

    const devinSwitchDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: swDir,
      storage: swStore,
      sessionParentage: rootParentage,
      roleScope: async () => unrestrictedScope,
      creationPolicy: async () => ({ instructions: { project: "OPERATOR-SWITCH-RULE" } }),
      spawnEngine: swSpawn,
    })
    cleanups.push(() => devinSwitchDriver.close())

    const swStampB = simulatedNativeIds("devin")
    const swTurn2Prompt = [userMsg("edited prompt after switch")]
    const swTurn2Parts = await collect(
      (
        await devinSwitchDriver.doStream({
          headers: { "x-opencode-session-id": swSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          prompt: swTurn2Prompt,
          providerOptions: {
            devin: {
              [NATIVE_CONSUMED_KEY]: {
                ...swStampB.stamp(swTurn2Prompt, { ids: ["msg_sw_edit_2"], evidence: "verified" }),
                history: [],
              },
            },
          },
        })
      ).stream,
    )
    expect(partErrorText(swTurn2Parts)).toBe("")
    expect(finishPartsOf(swTurn2Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
    const swPrompts = sentParams(swLog, "session/prompt")
    expect(JSON.stringify(swPrompts[swPrompts.length - 1])).toContain("OPERATOR-SWITCH-RULE")

    const swTurn3Parts = await collect(
      (
        await devinSwitchDriver.doStream(
          swStampB.call(
            {
              headers: { "x-opencode-session-id": swSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
              prompt: [
                userMsg("edited prompt after switch"),
                assistantMsg("pong: edited prompt after switch"),
                userMsg("follow-up after switch"),
              ],
            },
            { ids: ["msg_sw_edit_2", undefined, "msg_sw_follow_3"], evidence: "verified" },
          ),
        )
      ).stream,
    )
    expect(partErrorText(swTurn3Parts)).toBe("")
    expect(finishPartsOf(swTurn3Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
  })

  test("Round 2 #4: session.deleted cleans up runtime binding/pending asks and dispatch-cell state without disturbing siblings", async () => {
    const encoder = new TextEncoder()
    const sseControllers = new Set<ReadableStreamDefaultController<Uint8Array>>()
    const sseServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const pathname = new URL(req.url).pathname
        if (pathname.endsWith("/event")) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              sseControllers.add(controller)
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: "evt_conn", type: "server.connected", data: {} })}\n\n`))
            },
            cancel() {},
          })
          return new Response(stream, {
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          })
        }
        return Response.json({ data: [] })
      },
    })
    cleanups.push(async () => {
      for (const c of sseControllers) {
        try { c.close() } catch {}
      }
      sseServer.stop(true)
    })
    setEnv("ND_HOST_API", sseServer.url.origin)

    const pluginDir = scratchDir()
    const pluginLog = join(pluginDir, "wire.ndjson")
    const delSessionID = "ses_deleted_live"
    const sibSessionID = "ses_deleted_sibling"
    const pendingAsserts = new Map<string, () => void>()
    const booted = await bootPluginHost({
      dir: pluginDir,
      log: pluginLog,
      scenario: "permissions",
      beforeSetup: (host) => {
        // Hold permission.assert pending for delSessionID just like a live host permission card waiting for user decision.
        const origAssert = Reflect.get(host.context.permission, "assert")
        Reflect.set(host.context.permission, "assert", async (input: Record<string, unknown>) => {
          if (typeof origAssert === "function") await Reflect.apply(origAssert, host.context.permission, [input])
          if (input["sessionID"] === delSessionID) {
            await new Promise<void>((resolve) => {
              pendingAsserts.set(delSessionID, resolve)
            })
          }
        })
      },
    })
    cleanups.push(async () => {
      for (const release of pendingAsserts.values()) release()
    })
    const model = { providerID: "devin", id: "swe-2-high" } as const
    booted.sessions.set(delSessionID, { id: delSessionID, permissions: [], model })
    booted.sessions.set(sibSessionID, { id: sibSessionID, permissions: [], model })
    booted.listings.set(delSessionID, [{ id: "msg_perm_1", type: "user", text: "ND-PERM-ALLOW" }])
    booted.listings.set(sibSessionID, [{ id: "msg_sib_1", type: "user", text: "hello sibling" }])

    const delCall = await booted.stampCall(
      delSessionID,
      "build",
      model,
      [{ id: "msg_perm_1", role: "user", content: [{ type: "text", text: "ND-PERM-ALLOW" }] }],
      [userMsg("ND-PERM-ALLOW")],
    )
    const delCollecting = collect((await booted.driver.doStream(delCall)).stream)
    await waitUntil(() => hostDoubleCalls(booted.host.context).permissionAsserts.length === 1)
    expect(booted.driver.ownsChild(delSessionID)).toBe(true)

    // Emit session.deleted for delSessionID while permission ask is pending!
    const deletedEvent = {
      id: "evt_deleted_1",
      type: "session.deleted",
      created: Date.now(),
      durable: { aggregateID: delSessionID, seq: 1, version: 2 },
      data: { sessionID: delSessionID },
    }
    booted.host.emitEvent(deletedEvent)

    const delSettled = await Promise.race([
      delCollecting.then(() => "settled" as const),
      Bun.sleep(1_500).then(() => "hung" as const),
    ])
    expect(delSettled).toBe("settled")
    expect(booted.driver.ownsChild(delSessionID)).toBe(false)
    expect(booted.driver.inFlightClaim(delSessionID)).toBeUndefined()

    // Sibling session continues working cleanly.
    const sibCall = await booted.stampCall(
      sibSessionID,
      "build",
      model,
      [{ id: "msg_sib_1", role: "user", content: [{ type: "text", text: "hello sibling" }] }],
      [userMsg("hello sibling")],
    )
    const sibParts = await collect((await booted.driver.doStream(sibCall)).stream)
    expect(partErrorText(sibParts)).toBe("")
  })

  test("FORK_HEADER & SDK Align: model.request stamps x-steward-fork-session-id for forked sessions, and NativeSelectionObserver works via model.request + session.model.selected/session.agent.selected without experimental.model.resolve", async () => {
    const dir = scratchDir()
    const log = join(dir, "wire.ndjson")
    const booted = await bootPluginHost({ dir, log, scenario: "basic" })

    // 1. NativeRegistration no longer relies on deprecated experimental.model.resolve.
    const sessionHookNames = booted.host.sessionHooks.map((hook) => hook.name)
    expect(sessionHookNames).not.toContain("experimental.model.resolve")
    expect(sessionHookNames).toContain("model.request")
    expect(sessionHookNames).toContain("fork")

    // 2. model.request stamps x-steward-fork-session-id when session is forked (via fork hook or SessionRow.fork).
    const parentID = "ses_fork_source"
    const forkedID = "ses_fork_child"
    const unhookedForkID = "ses_fork_row_only"
    const normalID = "ses_not_forked"
    const model = { providerID: "devin", id: "swe-2-high" } as const
    booted.sessions.set(parentID, { id: parentID, permissions: [], model })
    booted.sessions.set(forkedID, { id: forkedID, permissions: [], model, fork: { sessionID: parentID } })
    booted.sessions.set(unhookedForkID, { id: unhookedForkID, permissions: [], model, fork: { sessionID: parentID } })
    booted.sessions.set(normalID, { id: normalID, permissions: [], model })

    const forkHooks = booted.host.sessionHooks.filter((hook) => hook.name === "fork")
    for (const hook of forkHooks) await hook.callback({ sessionID: forkedID })

    const modelRequestHooks = booted.host.sessionHooks.filter(
      (hook) => hook.name === "model.request" && isRecord(hook.options) && hook.options["providerID"] === "devin",
    )
    const forkedHeaders: Record<string, string> = {}
    for (const hook of modelRequestHooks) {
      await hook.callback({ sessionID: forkedID, agent: "build", model, kind: "primary", headers: forkedHeaders })
    }
    expect(forkedHeaders[FORK_HEADER]).toBe(parentID)

    const rowForkHeaders: Record<string, string> = {}
    for (const hook of modelRequestHooks) {
      await hook.callback({ sessionID: unhookedForkID, agent: "build", model, kind: "primary", headers: rowForkHeaders })
    }
    expect(rowForkHeaders[FORK_HEADER]).toBe(parentID)

    const normalHeaders: Record<string, string> = {}
    for (const hook of modelRequestHooks) {
      await hook.callback({ sessionID: normalID, agent: "build", model, kind: "primary", headers: normalHeaders })
    }
    expect(normalHeaders[FORK_HEADER]).toBeUndefined()

    // 3. NativeSelectionObserver records selection via model.request + session.model.selected / session.agent.selected
    //    without calling deprecated experimental.model.resolve.
    const childSelID = "ses_sel_child"
    booted.sessions.set(childSelID, { id: childSelID, parentID: normalID, permissions: [], model })
    const agentSelEvent = {
      id: "evt_agent_sel",
      type: "session.agent.selected",
      created: Date.now(),
      durable: { aggregateID: childSelID, seq: 1, version: 1 },
      data: { sessionID: childSelID, agent: "build" },
    }
    booted.host.emitEvent(agentSelEvent)
    const modelSelEvent = {
      id: "evt_model_sel",
      type: "session.model.selected",
      created: Date.now(),
      durable: { aggregateID: childSelID, seq: 2, version: 1 },
      data: { sessionID: childSelID, model },
    }
    booted.host.emitEvent(modelSelEvent)
    await Bun.sleep(20)

    const callOptions = await booted.stampCall(
      childSelID,
      "build",
      model,
      [{ id: "msg_sel_1", role: "user", content: [{ type: "text", text: "selection probe" }] }],
      [userMsg("selection probe")],
    )
    const devinOpts = isRecord(callOptions.providerOptions) && isRecord(callOptions.providerOptions["devin"])
      ? callOptions.providerOptions["devin"]
      : undefined
    const selectionRead = decodeNativeSelectionStamp(devinOpts?.[NATIVE_SELECTION_KEY])
    expect(selectionRead.kind).toBe("ok")
    if (selectionRead.kind === "ok") {
      expect(selectionRead.stamp.requested).toBe("devin/swe-2-high")
      expect(selectionRead.stamp.resolved).toBe("devin/swe-2-high")
      expect(selectionRead.stamp.kind).toBe("primary")
      expect(selectionRead.stamp.origin).toBe("explicit-model")
      expect(selectionRead.stamp.evidence.some((e) => e.kind === "session.model.selected")).toBe(true)
    }

    // Also verify a forked session mints its own fresh foreign trajectory rather than colliding with parentID.
    booted.listings.set(parentID, [{ id: "msg_p1", type: "user", text: "parent turn" }])
    const parentCall = await booted.stampCall(
      parentID,
      "build",
      model,
      [{ id: "msg_p1", role: "user", content: [{ type: "text", text: "parent turn" }] }],
      [userMsg("parent turn")],
    )
    expect(partErrorText(await collect((await booted.driver.doStream(parentCall)).stream))).toBe("")

    booted.listings.set(forkedID, [
      { id: "msg_p1", type: "user", text: "parent turn" },
      { id: "msg_f2", type: "user", text: "forked branch" },
    ])
    const forkedCall = await booted.stampCall(
      forkedID,
      "build",
      model,
      [
        { id: "msg_p1", role: "user", content: [{ type: "text", text: "parent turn" }] },
        { id: "msg_f2", role: "user", content: [{ type: "text", text: "forked branch" }] },
      ],
      [userMsg("parent turn"), userMsg("forked branch")],
    )
    expect(forkedCall.headers?.[FORK_HEADER]).toBe(parentID)
    expect(partErrorText(await collect((await booted.driver.doStream(forkedCall)).stream))).toBe("")
    const parentBinding = readSessionBindingDocument(await booted.host.storage.get(`${ROOT_BINDING_PREFIX}${parentID}`))
    const forkedBinding = readSessionBindingDocument(await booted.host.storage.get(`${ROOT_BINDING_PREFIX}${forkedID}`))
    expect(parentBinding.kind).toBe("ok")
    expect(forkedBinding.kind).toBe("ok")
    if (parentBinding.kind === "ok" && forkedBinding.kind === "ok") {
      expect(forkedBinding.binding.foreignSessionID).not.toBe(parentBinding.binding.foreignSessionID)
    }
  })

  test("A7: Message.effort (role system with effort-only content) injects zero empty <system-update> into stamp.system", async () => {
    const dir = scratchDir()
    const log = join(dir, "wire.ndjson")
    const booted = await bootPluginHost({ dir, log, scenario: "basic" })
    const sessionID = "ses_hygiene_a7"
    const model = { providerID: "devin", id: "swe-2-high" } as const
    booted.sessions.set(sessionID, { id: sessionID, permissions: [], model })
    booted.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "hello effort" }])

    const callOptions = await booted.stampCall(
      sessionID,
      "build",
      model,
      [
        { role: "system", content: "You are a helpful coding agent." },
        // Effort-only Message.effort system row (zero text parts) -> MUST NOT produce empty <system-update>\n\n</system-update>.
        { role: "system", content: [{ type: "effort", effort: "low", previous: "high" }] },
        { id: "msg_1", role: "user", content: [{ type: "text", text: "hello effort" }] },
      ],
      [
        { role: "system", content: "You are a helpful coding agent." },
        userMsg("hello effort"),
      ],
      [{ text: "You are a helpful coding agent." }],
    )

    const devinOpts = isRecord(callOptions.providerOptions) && isRecord(callOptions.providerOptions["devin"])
      ? callOptions.providerOptions["devin"]
      : undefined
    const stampObj = isRecord(devinOpts?.[NATIVE_CONSUMED_KEY]) ? devinOpts?.[NATIVE_CONSUMED_KEY] : undefined
    const stampSystem = Array.isArray(stampObj?.["system"]) ? stampObj["system"] : []
    expect(
      stampSystem.some(
        (entry) => isRecord(entry) && typeof entry["text"] === "string" && entry["text"] === "<system-update>\n\n</system-update>",
      ),
    ).toBe(false)
  })

  test("A8: ## Code Mode tools (call only inside execute) block is stripped from foreign wire prompt and persisted sentText", async () => {
    const dir = scratchDir()
    const log = join(dir, "wire.ndjson")
    const booted = await bootPluginHost({ dir, log, scenario: "basic" })
    const sessionID = "ses_hygiene_a8"
    const model = { providerID: "devin", id: "swe-2-high" } as const
    booted.sessions.set(sessionID, { id: sessionID, permissions: [], model })
    booted.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "hello codemode" }])

    const codeModeSystem = [
      "You are a helpful coding agent.",
      "",
      "## Code Mode tools (call only inside execute)",
      "",
      "### fs",
      "- `fs.read(path)`: reads a file",
      "- `fs.write(path, content)`: writes a file",
      "",
      "## Project Conventions",
      "Follow repository standards.",
    ].join("\n")

    const callOptions = await booted.stampCall(
      sessionID,
      "build",
      model,
      [
        { role: "system", content: codeModeSystem },
        { id: "msg_1", role: "user", content: [{ type: "text", text: "hello codemode" }] },
      ],
      [
        { role: "system", content: codeModeSystem },
        userMsg("hello codemode"),
      ],
      [{ text: codeModeSystem }],
    )

    const parts = await collect((await booted.driver.doStream(callOptions)).stream)
    expect(partErrorText(parts)).toBe("")

    // Foreign prompt on wire AND persisted sentText exclude ## Code Mode tools while preserving real instructions.
    const wirePrompts = sentParams(log, "session/prompt").map(promptWireText)
    expect(wirePrompts).toHaveLength(1)
    expect(wirePrompts[0]).not.toContain("## Code Mode tools")
    expect(wirePrompts[0]).not.toContain("fs.read(path)")
    expect(wirePrompts[0]).toContain("You are a helpful coding agent.")
    expect(wirePrompts[0]).toContain("## Project Conventions")

    const stored = readSessionBindingDocument(await booted.host.storage.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
    expect(stored.kind).toBe("ok")
    if (stored.kind === "ok" && stored.binding.kind === "owned-trajectory") {
      expect(stored.binding.sentText).toBeDefined()
      expect(stored.binding.sentText).not.toContain("## Code Mode tools")
      expect(stored.binding.sentText).toContain("You are a helpful coding agent.")
    }
  })

  test("OutputLimit: max_tokens stopReason maps cleanly to finishReason unified length and continues cleanly", async () => {
    const dir = scratchDir()
    const outLimitReplay = join(dir, "output-limit.ndjson")
    const replayFrames = [
      { direction: "send", msg: { jsonrpc: "2.0", id: 1, method: "initialize" } },
      { direction: "recv", msg: { jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } } },
      { direction: "send", msg: { jsonrpc: "2.0", id: 2, method: "session/new" } },
      {
        direction: "recv",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          result: {
            sessionId: "devin-output-limit-1",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "swe-2-high",
                options: [{ value: "swe-2-high", name: "SWE-2 High" }],
              },
            ],
          },
        },
      },
      { direction: "send", msg: { jsonrpc: "2.0", id: 3, method: "session/prompt" } },
      {
        direction: "recv",
        msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "max_tokens" } },
      },
      { direction: "send", msg: { jsonrpc: "2.0", id: 4, method: "session/prompt" } },
      {
        direction: "recv",
        msg: { jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } },
      },
    ]
    writeFileSync(outLimitReplay, `${replayFrames.map((f) => JSON.stringify(f)).join("\n")}\n`)

    const outStore = memoryStore()
    const outDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: outStore,
      sessionParentage: rootParentage,
      roleScope: async () => unrestrictedScope,
      spawnEngine: fakeEngineSpawn({
        env: { FAKE_ACP_REPLAY: outLimitReplay, FAKE_ACP_INITIAL_MODE: "accept-edits" },
      }),
    })
    cleanups.push(() => outDriver.close())

    const outStamp = simulatedNativeIds("devin")
    const outSid = "ses_output_limit_1"
    const p1 = [userMsg("generate large output")]
    const outParts1 = await collect(
      (
        await outDriver.doStream(
          outStamp.call(
            {
              headers: {
                "x-opencode-session-id": outSid,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
              prompt: p1,
            },
            { evidence: "verified" },
          ),
        )
      ).stream,
    )
    expect(partErrorText(outParts1)).toBe("")
    expect(finishPartsOf(outParts1)).toEqual([{ unified: "length", raw: "max_tokens" }])
    const outBinding = readSessionBindingDocument(await outStore.get(`${ROOT_BINDING_PREFIX}${outSid}`))
    expect(outBinding.kind).toBe("ok")
    if (outBinding.kind === "ok") {
      expect(outBinding.binding.foreignAck).toEqual({ turn: 1, stopReason: "max_tokens" })
    }

    const p2 = [
      userMsg("generate large output"),
      assistantMsg("partial output"),
      userMsg("Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces."),
      userMsg("continue"),
    ]
    const outParts2 = await collect(
      (
        await outDriver.doStream(
          outStamp.call(
            {
              headers: {
                "x-opencode-session-id": outSid,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
              prompt: p2,
            },
            { evidence: "verified", unstamped: [2] },
          ),
        )
      ).stream,
    )
    expect(partErrorText(outParts2)).toBe("")
    expect(finishPartsOf(outParts2)).toEqual([{ unified: "stop", raw: "end_turn" }])
  })
})
