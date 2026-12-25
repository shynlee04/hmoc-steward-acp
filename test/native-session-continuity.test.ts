import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { NATIVE_CONSUMED_KEY, roleMarkerDigest, type HistoryRow } from "../src/opencode/native-inputs"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile, type HarnessProfile } from "../src/harness-profile"
import { fakeEngineSpawn, type FakeEngineOptions } from "./support/engine"
import { AGY_CATALOG } from "./support/dialect-fixtures"
import { deliveryRowTexts, simulatedNativeIds, splitDelivery } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

// Session continuity: one lost settle write and a mid-session harness
// switch must both converge instead of bricking the child. These tests drive
// the real fake ACP process over the admission/stream seam and assert the wire
// frames as evidence — no engine mocks, no fabricated settlements.

const CHILD = "ses_continuity0000000000000001"
const PARENT = "ses_continuity_parent000000001"
const DEVIN_FOREIGN = "foreign-devin-continuity"
// Storage contract for the preserved row: a switched-out row lives under this
// keyspace keyed by the replaced trajectory's own foreign session — one row per
// preserved generation, never under the canonical binding key it was replaced
// from.
const SWITCHED_OUT_PREFIX = "switched-out/"

const unrestrictedScope: NativeRoleScope = { kind: "resolved", agent: "devin-delegate", rules: [{ action: "*", resource: "*", effect: "allow" }] }

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

const newDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "nd-continuity-"))
  dirs.push(dir)
  return dir
}

const logPath = (): string => join(newDir(), "wire.ndjson")

// Supply the pinned Antigravity catalog fixture so switches exercise the
// measured Antigravity models and mode options rather than generic fake defaults.
const agyCatalogFile = (): string => {
  const path = join(newDir(), "agy-catalog.json")
  writeFileSync(path, JSON.stringify(AGY_CATALOG))
  return path
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

interface Frame {
  readonly direction: string
  readonly msg?: {
    readonly id?: number | string
    readonly method?: string
    readonly params?: unknown
    readonly result?: unknown
  }
}

const parseFrame = (line: string): Frame | undefined => {
  const raw: unknown = JSON.parse(line)
  if (!isRecord(raw)) return undefined
  const direction = raw["direction"]
  if (typeof direction !== "string") return undefined
  const rawMsg = raw["msg"]
  if (!isRecord(rawMsg)) return { direction }
  const id = rawMsg["id"]
  const method = rawMsg["method"]
  return {
    direction,
    msg: {
      ...(typeof id === "number" || typeof id === "string" ? { id } : {}),
      ...(typeof method === "string" ? { method } : {}),
      ...(rawMsg["params"] === undefined ? {} : { params: rawMsg["params"] }),
      ...(rawMsg["result"] === undefined ? {} : { result: rawMsg["result"] }),
    },
  }
}

const readLog = (path: string): Frame[] => {
  try {
    const frames: Frame[] = []
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue
      const frame = parseFrame(line)
      if (frame !== undefined) frames.push(frame)
    }
    return frames
  } catch {
    return []
  }
}

const sentMethods = (path: string): string[] => {
  const methods: string[] = []
  for (const frame of readLog(path)) {
    if (frame.direction !== "in") continue
    const msg = frame.msg
    if (msg === undefined || msg.method === undefined) continue
    methods.push(msg.method)
  }
  return methods
}

const sentParams = (path: string, method: string): Record<string, unknown>[] => {
  const params: Record<string, unknown>[] = []
  for (const frame of readLog(path)) {
    if (frame.direction !== "in") continue
    const msg = frame.msg
    if (msg === undefined || msg.method !== method) continue
    if (isRecord(msg.params)) params.push(msg.params)
  }
  return params
}

const promptTexts = (path: string): string[] => {
  const texts: string[] = []
  for (const params of sentParams(path, "session/prompt")) {
    const prompt = params["prompt"]
    if (!Array.isArray(prompt)) continue
    for (const block of prompt) {
      if (!isRecord(block)) continue
      const text = block["text"]
      if (block["type"] === "text" && typeof text === "string") texts.push(text)
    }
  }
  return texts
}

// ND-37: the flat row sequence each delivered prompt used to carry, read
// back out of the canonical <native-delivery> envelope.
const deliveryTexts = (path: string): string[] =>
  promptTexts(path).map((text) => {
    const { head, tail } = splitDelivery(text)
    return [head, ...deliveryRowTexts(text), tail].filter((part) => part !== "").join("\n\n")
  })

interface MemoryStore extends NativeDelegationStore {
  readonly data: Map<string, unknown>
  readonly writes: Array<{ readonly key: string; readonly value: unknown }>
}

const memoryStore = (): MemoryStore => {
  const data = new Map<string, unknown>()
  const writes: Array<{ readonly key: string; readonly value: unknown }> = []
  return {
    data,
    writes,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value)
      writes.push({ key, value })
    },
    remove: async (key) => {
      data.delete(key)
    },
  }
}

const persistedRows = (store: MemoryStore, key: string): Record<string, unknown>[] =>
  store.writes.flatMap((write) => (write.key === key && isRecord(write.value) ? [write.value] : []))

const bindingAt = (store: MemoryStore): Record<string, unknown> | undefined => {
  const row = store.data.get(`bindings/${CHILD}`)
  return isRecord(row) ? row : undefined
}

const switchedOutKeys = (store: MemoryStore): string[] =>
  [...store.data.keys()].filter((key) => key.startsWith(`${SWITCHED_OUT_PREFIX}${CHILD}/`)).sort()

const makeDriver = (
  store: NativeDelegationStore,
  options: FakeEngineOptions & {
    log: string
    profile?: HarnessProfile
    journal?: (entry: Record<string, unknown>) => void
  },
): NativeDelegationDriver => {
  const profile = options.profile ?? devinProfile
  const driver = createNativeDelegationDriver({
    profile,
    roleScope: async () => unrestrictedScope,
    cwd: process.cwd(),
    storage: store,
    spawnEngine: fakeEngineSpawn({
      scenario: options.scenario,
      dialect: options.dialect,
      env: {
        FAKE_ACP_LOG: options.log,
        ...(profile === devinProfile ? { FAKE_ACP_INITIAL_MODE: "accept-edits" } : {}),
        ...(options.env ?? {}),
      },
    }),
    sessionParentage: verifiedChildParentage(PARENT),
    ...(options.journal === undefined ? {} : { bridgeJournal: options.journal }),
  })
  drivers.push(driver)
  return driver
}

const childHeaders = (): Record<string, string> => ({
  "x-opencode-session-id": CHILD,
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
  "x-opencode-parent-session-id": PARENT,
  "x-parent-session-id": PARENT,
  "x-session-affinity": PARENT,
  "x-opencode-session": PARENT,
  "x-opencode-project": "/tmp/nd",
})

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })
const assistantMsg = (text: string): LanguageModelV3Message => ({ role: "assistant", content: [{ type: "text", text }] })

const callOptions = (
  sim: ReturnType<typeof simulatedNativeIds>,
  provider: string,
  prompt: LanguageModelV3Message[],
  overrides: { readonly ids?: readonly string[]; readonly history?: readonly HistoryRow[] },
): LanguageModelV3CallOptions => {
  const stamp = sim.stamp(prompt, overrides.ids === undefined ? {} : { ids: overrides.ids })
  const history = overrides.history?.map((row) => ({ id: row.id, kind: row.kind, text: row.text }))
  return {
    prompt,
    headers: childHeaders(),
    providerOptions: {
      [provider]: {
        [NATIVE_CONSUMED_KEY]: history === undefined ? stamp : { ...stamp, history },
      },
    },
  }
}

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (; ;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const partTypes = (parts: readonly LanguageModelV3StreamPart[]): string[] => parts.map((part) => part.type)

const errorText = (parts: readonly LanguageModelV3StreamPart[]): string => {
  for (const part of parts) {
    if (part.type !== "error") continue
    return part.error instanceof Error ? part.error.message : String(part.error)
  }
  return ""
}

const textDeltas = (parts: readonly LanguageModelV3StreamPart[]): string[] => {
  const deltas: string[] = []
  for (const part of parts) {
    if (part.type === "text-delta") deltas.push(part.delta)
  }
  return deltas
}

const replayFile = (foreignSessionID: string, updates: readonly Record<string, unknown>[], attempts = 1): string => {
  const path = join(newDir(), "replay.ndjson")
  const loadRounds: Record<string, unknown>[] = []
  for (let id = 1; id <= attempts; id += 1) {
    loadRounds.push(
      { direction: "send", msg: { jsonrpc: "2.0", id, method: "session/load", params: { sessionId: foreignSessionID, cwd: process.cwd(), mcpServers: [] } } },
      ...updates.map((update) => ({
        direction: "receive",
        msg: { jsonrpc: "2.0", method: "session/update", params: { sessionId: foreignSessionID, update } },
      })),
      {
        direction: "receive",
        msg: {
          jsonrpc: "2.0",
          id,
          result: { modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] } },
        },
      },
    )
  }
  const lines: Record<string, unknown>[] = [
    ...loadRounds,
    // A healed recovery still continues on the same trajectory: the fake
    // serves every method from rounds once a replay fixture is active, so the
    // continuation prompt needs its own round or the repaired turn would look
    // broken for a fixture reason.
    { direction: "send", msg: { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: foreignSessionID, prompt: [] } } },
    {
      direction: "receive",
      msg: { jsonrpc: "2.0", method: "session/update", params: { sessionId: foreignSessionID, update: assistantChunk("continuation answer") } },
    },
    { direction: "receive", msg: { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } } },
  ]
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`)
  return path
}

const echo = (text: string): Record<string, unknown> => ({
  sessionUpdate: "user_message_chunk",
  content: { type: "text", text },
})

const assistantChunk = (text: string): Record<string, unknown> => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
})

const roleDelivery = { agent: "devin-delegate", digest: roleMarkerDigest({ agent: "devin-delegate", system: "", updates: [] }) }

const seedAccepted = (store: MemoryStore, sentText: string, consumed: readonly string[]): void => {
  store.data.set(`bindings/${CHILD}`, {
    version: 1,
    harness: "devin",
    childSessionID: CHILD,
    foreignSessionID: DEVIN_FOREIGN,
    turn: 1,
    phase: "accepted",
    digest: "delivered-digest",
    foreignAck: null,
    sentText,
    consumedInputs: consumed,
    roleDelivery,
  })
}

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("session continuity: recovery of a lost settlement", () => {
  test("accepted + assistant tail stays accepted and pauses visibly on initial and repeated recovery (ADR-008 Decision 28)", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    seedAccepted(store, "delivered turn", ["msg_delivered"])
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_REPLAY: replayFile(DEVIN_FOREIGN, [echo("delivered turn"), assistantChunk("earlier answer")], 2) },
    })

    const prompt = [userMsg("delivered turn"), userMsg("new work")]
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const parts = await collect((await driver.doStream(callOptions(sim, "devin", prompt, { ids: ["msg_delivered", "msg_new"] }))).stream)
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      expect(errorText(parts)).toContain("ambiguous and paused")
      expect(errorText(parts)).toContain('phase: "accepted"')
      expect(bindingAt(store)).toMatchObject({ phase: "accepted", turn: 1, foreignAck: null })
      expect(bindingAt(store)).not.toHaveProperty("recoveredAt")
    }
    expect(sentMethods(log)).toEqual(["initialize", "session/load", "session/load"])
    expect(sentParams(log, "session/load").map((p) => p["sessionId"])).toEqual([DEVIN_FOREIGN, DEVIN_FOREIGN])
    expect(sentParams(log, "session/prompt")).toEqual([])
    expect(journal.filter((entry) => entry["event"] === "reconcile")).toEqual([
      expect.objectContaining({ event: "reconcile", outcome: "paused", reason: "echo-verified-settlement-unproven", phase: "accepted", turn: 1 }),
      expect.objectContaining({ event: "reconcile", outcome: "paused", reason: "echo-verified-settlement-unproven", phase: "accepted", turn: 1 }),
    ])
  })

  test("accepted + empty tail stays accepted and pauses visibly on initial and repeated recovery (ADR-008 Decision 28)", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    seedAccepted(store, "delivered turn", ["msg_delivered"])
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_REPLAY: replayFile(DEVIN_FOREIGN, [echo("delivered turn")], 2) },
    })

    const prompt = [userMsg("delivered turn"), userMsg("new work")]
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const parts = await collect((await driver.doStream(callOptions(sim, "devin", prompt, { ids: ["msg_delivered", "msg_new"] }))).stream)
      expect(partTypes(parts)).toEqual(["stream-start", "error"])
      expect(errorText(parts)).toContain("ambiguous and paused")
      expect(errorText(parts)).toContain('phase: "accepted"')
      expect(bindingAt(store)).toMatchObject({ phase: "accepted", turn: 1, foreignAck: null })
      expect(bindingAt(store)).not.toHaveProperty("recoveredAt")
    }
    expect(sentMethods(log)).toEqual(["initialize", "session/load", "session/load"])
    expect(sentParams(log, "session/prompt")).toEqual([])
    expect(journal.filter((entry) => entry["event"] === "reconcile")).toEqual([
      expect.objectContaining({ event: "reconcile", outcome: "paused", reason: "echo-verified-settlement-unproven", phase: "accepted", turn: 1 }),
      expect.objectContaining({ event: "reconcile", outcome: "paused", reason: "echo-verified-settlement-unproven", phase: "accepted", turn: 1 }),
    ])
  })

  test("tail-mismatch still pauses with its named reason and does not advance the binding", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    seedAccepted(store, "delivered turn", ["msg_delivered"])
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_REPLAY: replayFile(DEVIN_FOREIGN, [echo("some other prompt"), assistantChunk("not ours")]) },
    })

    const prompt = [userMsg("delivered turn"), userMsg("new work")]
    const parts = await collect((await driver.doStream(callOptions(sim, "devin", prompt, { ids: ["msg_delivered", "msg_new"] }))).stream)

    expect(partTypes(parts)).toContain("error")
    expect(errorText(parts)).toContain("ambiguous and paused")
    expect(journal).toContainEqual(expect.objectContaining({ event: "reconcile", outcome: "paused", reason: "tail-mismatch", turn: 1 }))
    expect(bindingAt(store)).toMatchObject({ phase: "accepted", turn: 1 })
    expect(sentMethods(log)).toEqual(["initialize", "session/load"])
  })

  test("no-user-echo still pauses — an unprovable echo is never a recovery", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    seedAccepted(store, "delivered turn", ["msg_delivered"])
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_REPLAY: replayFile(DEVIN_FOREIGN, [assistantChunk("answer without any echo")]) },
    })

    const prompt = [userMsg("delivered turn"), userMsg("new work")]
    const parts = await collect((await driver.doStream(callOptions(sim, "devin", prompt, { ids: ["msg_delivered", "msg_new"] }))).stream)

    expect(partTypes(parts)).toContain("error")
    expect(errorText(parts)).toContain("ambiguous and paused")
    expect(journal).toContainEqual(expect.objectContaining({ event: "reconcile", outcome: "paused", reason: "no-user-echo" }))
    expect(bindingAt(store)).toMatchObject({ phase: "accepted", turn: 1 })
    expect(sentMethods(log)).toEqual(["initialize", "session/load"])
  })

  test("reconcile sends no prompt and no cancel on any path", async () => {
    for (const scenario of ["tail-mismatch", "no-user-echo"] as const) {
      const log = logPath()
      const store = memoryStore()
      seedAccepted(store, "delivered turn", ["msg_delivered"])
      const sim = simulatedNativeIds("devin")
      const updates = scenario === "tail-mismatch" ? [echo("wrong echo")] : [assistantChunk("no echo here")]
      const driver = makeDriver(store, {
        log,
        env: { FAKE_ACP_REPLAY: replayFile(DEVIN_FOREIGN, updates) },
      })

      const prompt = [userMsg("delivered turn"), userMsg("new work")]
      await collect((await driver.doStream(callOptions(sim, "devin", prompt, { ids: ["msg_delivered", "msg_new"] }))).stream)

      const methods = sentMethods(log)
      expect(methods).toEqual(["initialize", "session/load"])
      expect(methods).not.toContain("session/prompt")
      expect(methods).not.toContain("session/cancel")
      expect(methods).not.toContain("session/new")
    }
  })
})

describe("session continuity: harness switch", () => {
  const seedSwitchHistory = (store: MemoryStore): void => {
    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: DEVIN_FOREIGN,
      turn: 1,
      phase: "acknowledged",
      digest: "devin-digest",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      sentText: "old task",
      consumedInputs: ["msg_old"],
      roleDelivery: { agent: "devin-delegate", digest: roleMarkerDigest({ agent: "devin-delegate", system: "", updates: [] }) },
    })
  }

  const switchHistory: readonly HistoryRow[] = [
    { id: "msg_old", kind: "user", text: "old task" },
    { id: "msg_old_answer", kind: "assistant", text: "old answer" },
    { id: "msg_new", kind: "user", text: "new task" },
  ]

  test("a devin binding followed by the antigravity driver starts one fresh trajectory with the full history", async () => {
    const log = logPath()
    const store = memoryStore()
    seedSwitchHistory(store)
    const sim = simulatedNativeIds("antigravity")
    const driver = makeDriver(store, { log, profile: antigravityProfile, dialect: "antigravity", env: { FAKE_ACP_CONFIG: agyCatalogFile() } })

    const prompt = [userMsg("old task"), assistantMsg("old answer"), userMsg("new task")]
    const parts = await collect(
      (await driver.doStream(callOptions(sim, "antigravity", prompt, { ids: ["msg_old", "msg_old_answer", "msg_new"], history: switchHistory }))).stream,
    )

    expect(partTypes(parts)).not.toContain("error")
    expect(partTypes(parts).at(-1)).toBe("finish")
    expect(sentMethods(log).filter((method) => method === "session/new")).toHaveLength(1)
    expect(sentMethods(log)).not.toContain("session/load")
    expect(sentMethods(log)).not.toContain("session/cancel")
    expect(promptTexts(log).join("\n")).toContain("old task")
    expect(promptTexts(log).join("\n")).toContain("old answer")
    expect(promptTexts(log).join("\n")).toContain("new task")
    expect(bindingAt(store)).toMatchObject({ harness: "antigravity", turn: 1, phase: "acknowledged" })
    const preserved = store.data.get(`${SWITCHED_OUT_PREFIX}${CHILD}/devin/${DEVIN_FOREIGN}`)
    expect(isRecord(preserved) ? preserved["foreignSessionID"] : undefined).toBe(DEVIN_FOREIGN)
    expect(isRecord(preserved) ? preserved["harness"] : undefined).toBe("devin")
    expect(textDeltas(parts)).toContain("[switched] harness devin -> antigravity; new trajectory started, prior trajectory preserved")
  })

  test("a switch refuses named before any foreign work when the old row cannot be preserved", async () => {
    const log = logPath()
    const store = memoryStore()
    seedSwitchHistory(store)
    const sim = simulatedNativeIds("antigravity")
    const driver = makeDriver({
      get: store.get,
      set: async (key, value) => {
        if (key.startsWith(SWITCHED_OUT_PREFIX)) throw new Error("simulated preserve write failure")
        await store.set(key, value)
      },
      remove: store.remove,
    }, { log, profile: antigravityProfile, dialect: "antigravity", env: { FAKE_ACP_CONFIG: agyCatalogFile() } })

    const prompt = [userMsg("old task"), assistantMsg("old answer"), userMsg("new task")]
    const parts = await collect(
      (await driver.doStream(callOptions(sim, "antigravity", prompt, { ids: ["msg_old", "msg_old_answer", "msg_new"], history: switchHistory }))).stream,
    )

    expect(errorText(parts)).toContain("cannot preserve")
    expect(sentMethods(log)).toEqual([])
    expect(bindingAt(store)).toMatchObject({ harness: "devin", foreignSessionID: DEVIN_FOREIGN, turn: 1 })
    expect(switchedOutKeys(store)).toEqual([])
    expect(textDeltas(parts)).not.toContain("[switched] harness devin -> antigravity; new trajectory started, prior trajectory preserved")
  })

  // A stale candidate from the previous harness's own interrupted switch:
  // kind-ok but never verifiable by THIS driver (its harness is not the
  // current one), so it is preserved untouched — and that preserve's storage
  // work must be signal-aware and attributable like the canonical siblings.
  const stalePendingCandidate = {
    version: 1,
    harness: "devin",
    childSessionID: CHILD,
    foreignSessionID: "foreign-devin-stale-candidate",
    turn: 1,
    phase: "acknowledged",
    digest: "stale-candidate-digest",
    foreignAck: { turn: 1, stopReason: "end_turn" },
    sentText: "stale switch task",
    consumedInputs: ["msg_stale"],
    roleDelivery,
    switchPredecessor: { foreignSessionID: DEVIN_FOREIGN, turn: 1 },
  }

  test("a leftover pending candidate whose preserve write fails refuses named before any foreign work", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    seedSwitchHistory(store)
    store.data.set(`pending-switch/${CHILD}`, stalePendingCandidate)
    const sim = simulatedNativeIds("antigravity")
    const driver = makeDriver({
      get: store.get,
      set: async (key, value) => {
        if (key.startsWith(SWITCHED_OUT_PREFIX)) throw new Error("simulated pending preserve failure")
        await store.set(key, value)
      },
      remove: store.remove,
    }, { log, profile: antigravityProfile, dialect: "antigravity", env: { FAKE_ACP_CONFIG: agyCatalogFile() }, journal: (entry) => journal.push(entry) })

    const prompt = [userMsg("old task"), assistantMsg("old answer"), userMsg("new task")]
    const parts = await collect(
      (await driver.doStream(callOptions(sim, "antigravity", prompt, { ids: ["msg_old", "msg_old_answer", "msg_new"], history: switchHistory }))).stream,
    )

    expect(errorText(parts)).toContain("cannot preserve")
    expect(errorText(parts)).toContain("pending-devin")
    expect(sentMethods(log)).toEqual([])
    expect(bindingAt(store)).toMatchObject({ harness: "devin", foreignSessionID: DEVIN_FOREIGN, turn: 1 })
    expect(store.data.get(`pending-switch/${CHILD}`)).toEqual(stalePendingCandidate)
    expect(switchedOutKeys(store)).toEqual([])
    expect(journal).toContainEqual(expect.objectContaining({ event: "switch", outcome: "preserve-refused" }))
  })

  // The 0.6.1 wedge (live run 2026-11-06): a devin-minted candidate left by
  // an interrupted switch paused the still-healthy cursor incumbent forever —
  // `candidate.harness !== profile.id` read unverifiable and the reconcile
  // paused every continuation. A candidate this driver never minted is
  // preserved untouched for its minting profile's next admission; the
  // incumbent's own verifiable bound keeps serving.
  test("a foreign-harness leftover candidate defers to its minting profile — the incumbent still serves its own bound", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    seedSwitchHistory(store)
    const foreignLeftover = {
      ...stalePendingCandidate,
      harness: "antigravity",
      foreignSessionID: "foreign-agy-leftover",
      switchPredecessor: { foreignSessionID: DEVIN_FOREIGN, turn: 1 },
    }
    store.data.set(`pending-switch/${CHILD}`, foreignLeftover)
    const sim = simulatedNativeIds("devin")
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry) })

    const prompt = [userMsg("old task"), assistantMsg("old answer"), userMsg("new task")]
    const parts = await collect(
      (await driver.doStream(callOptions(sim, "devin", prompt, { ids: ["msg_old", "msg_old_answer", "msg_new"], history: switchHistory }))).stream,
    )

    expect(partTypes(parts).at(-1)).toBe("finish")
    expect(sentMethods(log)).toEqual(["initialize", "session/load", "session/prompt"])
    expect(sentParams(log, "session/load")[0]?.["sessionId"]).toBe(DEVIN_FOREIGN)
    expect(store.data.get(`pending-switch/${CHILD}`)).toEqual(foreignLeftover)
    expect(store.data.get(`${SWITCHED_OUT_PREFIX}${CHILD}/pending-antigravity/foreign-agy-leftover`)).toBeUndefined()
    expect(bindingAt(store)).toMatchObject({ harness: "devin", foreignSessionID: DEVIN_FOREIGN })
    expect(journal).toContainEqual(expect.objectContaining({ event: "deferred-pending-switch", harness: "antigravity", session: CHILD }))
    expect(journal.filter((entry) => entry["reason"] === "unverifiable-pending-switch")).toEqual([])
  })

  test("an aborted admission never hangs on a blocked pending-candidate preserve read", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    seedSwitchHistory(store)
    store.data.set(`pending-switch/${CHILD}`, stalePendingCandidate)
    const sim = simulatedNativeIds("antigravity")
    const controller = new AbortController()
    const driver = makeDriver({
      get: async (key) => (key.startsWith(SWITCHED_OUT_PREFIX) ? new Promise<unknown>(() => { }) : store.get(key)),
      set: store.set,
      remove: store.remove,
    }, { log, profile: antigravityProfile, dialect: "antigravity", env: { FAKE_ACP_CONFIG: agyCatalogFile() }, journal: (entry) => journal.push(entry) })

    const prompt = [userMsg("old task"), assistantMsg("old answer"), userMsg("new task")]
    const options = callOptions(sim, "antigravity", prompt, { ids: ["msg_old", "msg_old_answer", "msg_new"], history: switchHistory })
    setTimeout(() => controller.abort(), 50)
    const parts = await collect((await driver.doStream({ ...options, abortSignal: controller.signal })).stream)

    // The abort races the hanging preserve read: the stream cancels silently
    // (no finish, no switch note) but the refusal still journals — and without
    // the signal-aware get this collect would hang forever.
    expect(partTypes(parts)).not.toContain("finish")
    expect(textDeltas(parts)).toEqual([])
    expect(journal).toContainEqual(expect.objectContaining({ event: "switch", outcome: "preserve-refused" }))
    expect(sentMethods(log)).toEqual([])
    expect(bindingAt(store)).toMatchObject({ harness: "devin", foreignSessionID: DEVIN_FOREIGN, turn: 1 })
    expect(store.data.get(`pending-switch/${CHILD}`)).toEqual(stalePendingCandidate)
  })

  test("harness takeover preserves a leftover pending candidate once without double-journaling", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    seedSwitchHistory(store)
    store.data.set(`pending-switch/${CHILD}`, stalePendingCandidate)
    const sim = simulatedNativeIds("antigravity")
    const driver = makeDriver(store, {
      log,
      profile: antigravityProfile,
      dialect: "antigravity",
      env: { FAKE_ACP_CONFIG: agyCatalogFile() },
      journal: (entry) => journal.push(entry),
    })

    const prompt = [userMsg("old task"), assistantMsg("old answer"), userMsg("new task")]
    const parts = await collect(
      (await driver.doStream(callOptions(sim, "antigravity", prompt, { ids: ["msg_old", "msg_old_answer", "msg_new"], history: switchHistory }))).stream,
    )

    expect(errorText(parts)).toBe("")
    expect(partTypes(parts).at(-1)).toBe("finish")
    expect(store.data.get(`${SWITCHED_OUT_PREFIX}${CHILD}/pending-devin/${stalePendingCandidate.foreignSessionID}`)).toEqual(stalePendingCandidate)
    expect(journal.filter((entry) => entry["event"] === "pending-switch-preserved")).toEqual([
      expect.objectContaining({
        event: "pending-switch-preserved",
        session: CHILD,
        reason: "foreign-harness-switch",
        harness: "devin",
      }),
    ])
  })

  test("switching back starts another fresh trajectory, never the preserved foreign session", async () => {
    const agyLog = logPath()
    const devinLog = logPath()
    const store = memoryStore()
    seedSwitchHistory(store)
    const agySim = simulatedNativeIds("antigravity")
    const agyDriver = makeDriver(store, { log: agyLog, profile: antigravityProfile, dialect: "antigravity", env: { FAKE_ACP_CONFIG: agyCatalogFile() } })

    const firstPrompt = [userMsg("old task"), assistantMsg("old answer"), userMsg("new task")]
    await collect(
      (await agyDriver.doStream(callOptions(agySim, "antigravity", firstPrompt, { ids: ["msg_old", "msg_old_answer", "msg_new"], history: switchHistory }))).stream,
    )

    const agyForeign = bindingAt(store)?.["foreignSessionID"]
    expect(typeof agyForeign).toBe("string")
    expect(agyForeign).not.toBe(DEVIN_FOREIGN)

    const history: readonly HistoryRow[] = [
      ...switchHistory,
      { id: "msg_agy_answer", kind: "assistant", text: "antigravity answer" },
      { id: "msg_back", kind: "user", text: "back to devin" },
    ]
    const devinSim = simulatedNativeIds("devin")
    const devinDriver = makeDriver(store, { log: devinLog })
    const secondPrompt = [userMsg("old task"), assistantMsg("old answer"), userMsg("new task"), assistantMsg("antigravity answer"), userMsg("back to devin")]
    const parts = await collect(
      (await devinDriver.doStream(
        callOptions(devinSim, "devin", secondPrompt, {
          ids: ["msg_old", "msg_old_answer", "msg_new", "msg_agy_answer", "msg_back"],
          history,
        }),
      )).stream,
    )

    expect(partTypes(parts)).not.toContain("error")
    expect(sentMethods(devinLog).filter((method) => method === "session/new")).toHaveLength(1)
    expect(sentMethods(devinLog)).not.toContain("session/load")
    expect(promptTexts(devinLog).join("\n")).toContain("back to devin")
    expect(bindingAt(store)).toMatchObject({ harness: "devin", turn: 1 })
    expect(bindingAt(store)?.["foreignSessionID"]).not.toBe(DEVIN_FOREIGN)
    expect(bindingAt(store)?.["foreignSessionID"]).not.toBe(agyForeign)
    const preserved = store.data.get(`${SWITCHED_OUT_PREFIX}${CHILD}/devin/${DEVIN_FOREIGN}`)
    expect(isRecord(preserved) ? preserved["foreignSessionID"] : undefined).toBe(DEVIN_FOREIGN)
  })

  // MH-42: a switched-out row is the immutable record of one replaced
  // trajectory — the owner contract requires every generation preserved, so a
  // devin->antigravity->devin->antigravity->devin round-trip across reseated
  // drivers must keep FOUR rows keyed by each trajectory's own foreign session,
  // never two harness rows where a later overwrite buries the first devin or
  // the first antigravity generation.
  test("a repeated round-trip preserves EVERY switched-out generation under its own foreign session", async () => {
    const store = memoryStore()
    seedSwitchHistory(store)
    const seededRow = store.data.get(`bindings/${CHILD}`)

    const history: HistoryRow[] = [...switchHistory]
    const promptFrom = (rows: readonly HistoryRow[]): LanguageModelV3Message[] =>
      rows.map((row) => (row.kind === "user" ? userMsg(row.text) : assistantMsg(row.text)))

    // Each step runs on a freshly seated driver — a new per-lifetime
    // preservation ledger — so only durable storage carries the history.
    const step = async (
      harness: "devin" | "antigravity",
      rows: readonly HistoryRow[],
    ): Promise<{ readonly foreign: unknown; readonly replacedRow: unknown; readonly log: string }> => {
      const log = logPath()
      const provider = harness === "devin" ? "devin" : "antigravity"
      const driver = makeDriver(
        store,
        harness === "devin"
          ? { log }
          : { log, profile: antigravityProfile, dialect: "antigravity", env: { FAKE_ACP_CONFIG: agyCatalogFile() } },
      )
      const replacedRow = store.data.get(`bindings/${CHILD}`)
      const sim = simulatedNativeIds(provider)
      const prompt = promptFrom(rows)
      const parts = await collect(
        (await driver.doStream(callOptions(sim, provider, prompt, { ids: rows.map((row) => row.id), history: rows }))).stream,
      )
      expect(partTypes(parts)).not.toContain("error")
      expect(partTypes(parts).at(-1)).toBe("finish")
      return { foreign: bindingAt(store)?.["foreignSessionID"], replacedRow, log }
    }

    const foreign1 = await step("antigravity", history)
    const agyForeign1 = foreign1.foreign
    history.push(
      { id: "msg_agy1_answer", kind: "assistant", text: "first antigravity answer" },
      { id: "msg_back1", kind: "user", text: "back to devin" },
    )
    const foreign2 = await step("devin", history)
    const devinForeign2 = foreign2.foreign
    history.push(
      { id: "msg_devin2_answer", kind: "assistant", text: "second devin answer" },
      { id: "msg_to_agy2", kind: "user", text: "to antigravity again" },
    )
    const foreign3 = await step("antigravity", history)
    const agyForeign2 = foreign3.foreign
    history.push(
      { id: "msg_agy2_answer", kind: "assistant", text: "second antigravity answer" },
      { id: "msg_back2", kind: "user", text: "back to devin again" },
    )
    const foreign4 = await step("devin", history)
    const devinForeign3 = foreign4.foreign

    expect(new Set([DEVIN_FOREIGN, agyForeign1, devinForeign2, agyForeign2, devinForeign3]).size).toBe(5)
    expect(switchedOutKeys(store)).toEqual(
      [
        `${SWITCHED_OUT_PREFIX}${CHILD}/antigravity/${String(agyForeign1)}`,
        `${SWITCHED_OUT_PREFIX}${CHILD}/antigravity/${String(agyForeign2)}`,
        `${SWITCHED_OUT_PREFIX}${CHILD}/devin/${DEVIN_FOREIGN}`,
        `${SWITCHED_OUT_PREFIX}${CHILD}/devin/${String(devinForeign2)}`,
      ].sort(),
    )
    // Every preserved row is the exact canonical record that step replaced —
    // the FIRST devin generation survives instead of reading back the newest.
    expect(store.data.get(`${SWITCHED_OUT_PREFIX}${CHILD}/devin/${DEVIN_FOREIGN}`)).toEqual(seededRow)
    expect(store.data.get(`${SWITCHED_OUT_PREFIX}${CHILD}/antigravity/${String(agyForeign1)}`)).toEqual(foreign2.replacedRow)
    expect(store.data.get(`${SWITCHED_OUT_PREFIX}${CHILD}/devin/${String(devinForeign2)}`)).toEqual(foreign3.replacedRow)
    expect(store.data.get(`${SWITCHED_OUT_PREFIX}${CHILD}/antigravity/${String(agyForeign2)}`)).toEqual(foreign4.replacedRow)

    // No prior trajectory was prompted, loaded or cancelled anywhere: each
    // switch's prompt rides its OWN fresh foreign session.
    for (const switched of [foreign1, foreign2, foreign3, foreign4]) {
      const methods = sentMethods(switched.log)
      expect(methods).not.toContain("session/cancel")
      expect(methods).not.toContain("session/load")
      expect(sentParams(switched.log, "session/prompt").map((params) => params["sessionId"])).toEqual([switched.foreign])
    }
  })

  test("recovery pause and switch note carry no nonce or foreign answer text", async () => {
    const recoverLog = logPath()
    const recoverStore = memoryStore()
    seedAccepted(recoverStore, "delivered turn", ["msg_delivered"])
    const recoverSim = simulatedNativeIds("devin")
    const recoverDriver = makeDriver(recoverStore, {
      log: recoverLog,
      env: { FAKE_ACP_REPLAY: replayFile(DEVIN_FOREIGN, [echo("delivered turn"), assistantChunk("prior answer")]) },
    })
    const recoverParts = await collect(
      (await recoverDriver.doStream(
        callOptions(recoverSim, "devin", [userMsg("delivered turn"), userMsg("new work")], {
          ids: ["msg_delivered", "msg_new"],
        }),
      )).stream,
    )
    expect(partTypes(recoverParts)).toEqual(["stream-start", "error"])
    const pauseMsg = errorText(recoverParts)
    expect(pauseMsg).toContain("ambiguous and paused")
    expect(pauseMsg).not.toContain("prior answer")
    expect(pauseMsg).not.toContain("delivered turn")
    expect(pauseMsg).not.toContain("msg_")

    const switchLog = logPath()
    const switchStore = memoryStore()
    seedSwitchHistory(switchStore)
    const switchSim = simulatedNativeIds("antigravity")
    const switchDriver = makeDriver(switchStore, { log: switchLog, profile: antigravityProfile, dialect: "antigravity", env: { FAKE_ACP_CONFIG: agyCatalogFile() } })
    const switched = textDeltas(
      await collect(
        (await switchDriver.doStream(
          callOptions(switchSim, "antigravity", [userMsg("old task"), assistantMsg("old answer"), userMsg("new task")], {
            ids: ["msg_old", "msg_old_answer", "msg_new"],
            history: switchHistory,
          }),
        )).stream,
      ),
    ).filter((delta) => delta.startsWith("[switched]"))

    expect(switched).toEqual(["[switched] harness devin -> antigravity; new trajectory started, prior trajectory preserved"])
    for (const delta of switched) {
      expect(delta).not.toContain("old answer")
      expect(delta).not.toContain("old task")
      expect(delta).not.toContain("msg_")
    }
  })
})
