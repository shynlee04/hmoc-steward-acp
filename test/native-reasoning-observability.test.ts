import { rootParentage, verifiedChildParentage } from "./support/parentage"
import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JSONObject, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { BRIDGE_FOREIGN_TOOL, type BridgeCatalog } from "../src/opencode/bridge/request"
import type { SessionUpdate } from "../src/acp"
import type { NativeSessionParentage } from "../src/core/permission-policy"
import { fakeEngineSpawn, stubMeta, type FakeDialect } from "./support/engine"
import { simulatedNativeIds, stampCallNative } from "./support/native-inputs"
import { devinProfile, type HarnessProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { AGY_CATALOG } from "./support/dialect-fixtures"

// MH-48: applied thinking effort must be observable while the turn runs. A
// confirmed effort receipt is a configuration fact; the wire's thought frames
// are a separate received fact. The driver emits one closed plain-text
// configuration receipt before `session/prompt`, keeps genuine reasoning frames
// verbatim, and preserves the existing standalone no-reasoning status only when
// confirmed effort arrived with zero non-empty frames. Nothing is fabricated.
// Host v2.1.4 text parts are single-open, so the receipt must close before any
// answer text starts; the block assertions reconstruct that visible topology
// and reject a reused id, a reopened id or a delta after a close.

const CHILD = "ses_reasoning_child"

// The AGY fixture gains the `thinking_level` effort facet the 1.4.x wire
// advertises — `effortOptionIds` resolves it ahead of category fallback.
const AGY_EFFORT_CATALOG = [
  ...AGY_CATALOG,
  {
    id: "thinking_level",
    name: "Thinking Effort",
    category: "thought_level",
    type: "select",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  },
]

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []
const initialVerbosePrelude = process.env.HMOC_VERBOSE_PRELUDE

afterEach(async () => {
  if (initialVerbosePrelude === undefined) delete process.env.HMOC_VERBOSE_PRELUDE
  else process.env.HMOC_VERBOSE_PRELUDE = initialVerbosePrelude
  for (const driver of drivers.splice(0)) await driver.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const waitFor = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for the expected state")
    await Bun.sleep(5)
  }
}

const open = async (
  updates: unknown[],
  opts: {
    readonly dialect?: FakeDialect
    readonly profile?: HarnessProfile
    readonly creationPolicy?: { readonly model?: string; readonly thinking?: string }
    readonly sessionParentage?: (sessionID: string) => Promise<NativeSessionParentage>
    readonly env?: Record<string, string>
    readonly scenario?: string
    readonly bridge?: boolean
    readonly bridgeCatalog?: (sessionID: string) => Promise<BridgeCatalog>
    readonly firstFrameOnPrompt?: string
    readonly configCatalog?: unknown[]
    readonly verbosePrelude?: boolean
  } = {},
) => {
  // ADR-20A / ACP-V2-58: routine [model]/[effort] prelude banners moved to
  // `journal` ("turn-prelude") + `response-metadata` by default; `HMOC_VERBOSE_PRELUDE=1`
  // opts into inline receipt blocks tested by MH-48 / MH-63 topology checks.
  if (opts.verbosePrelude === false) delete process.env.HMOC_VERBOSE_PRELUDE
  else process.env.HMOC_VERBOSE_PRELUDE = "1"
  const profile = opts.profile ?? devinProfile
  const dialect = opts.dialect ?? "devin"
  const dir = mkdtempSync(join(tmpdir(), "nd-reasoning-"))
  dirs.push(dir)
  const script = join(dir, "updates.json")
  const release = join(dir, "release")
  const wire = join(dir, "wire.ndjson")
  writeFileSync(script, JSON.stringify(updates))
  const config = join(dir, "config.json")
  writeFileSync(config, JSON.stringify(opts.configCatalog ?? AGY_EFFORT_CATALOG))
  const records = new Map<string, unknown>()
  const journal: Record<string, unknown>[] = []
  const store: NativeDelegationStore = {
    get: async (key) => records.get(key),
    set: async (key, value) => { records.set(key, value) },
    remove: async (key) => { records.delete(key) },
  }
  const spawn = fakeEngineSpawn({
    scenario: opts.scenario ?? "observations",
    dialect,
    env: {
      FAKE_ACP_LOG: wire,
      FAKE_ACP_INITIAL_MODE: "accept-edits",
      FAKE_ACP_OBSERVATIONS: script,
      FAKE_ACP_OBSERVATIONS_RELEASE: release,
      ...(profile === antigravityProfile || opts.configCatalog !== undefined ? { FAKE_ACP_CONFIG: config } : {}),
      ...(opts.env ?? {}),
    },
  })
  let spawnedEngine: Awaited<ReturnType<typeof spawn>> | undefined
  const driver = createNativeDelegationDriver({
    sessionParentage: opts.sessionParentage ?? verifiedChildParentage(),
    profile,
    cwd: dir,
    storage: store,
    spawnEngine: async (input) => {
      const engine = await spawn(input)
      spawnedEngine = engine
      const firstFrame = opts.firstFrameOnPrompt
      if (firstFrame === undefined) return engine
      const basePrompt = engine.prompt.bind(engine)
      engine.prompt = (sessionID, content) => {
        const update = { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: firstFrame } } satisfies SessionUpdate
        input.events.onUpdate?.(sessionID, update, stubMeta(dialect, update))
        return basePrompt(sessionID, content)
      }
      return engine
    },
    ...(opts.creationPolicy === undefined ? {} : { creationPolicy: opts.creationPolicy }),
    ...(opts.bridge === undefined ? {} : { bridge: opts.bridge }),
    ...(opts.bridgeCatalog === undefined ? {} : { bridgeCatalog: opts.bridgeCatalog }),
    bridgeJournal: (entry) => journal.push(entry),
  })
  drivers.push(driver)
  const stampFor = profile.provider === devinProfile.provider ? stampCallNative : simulatedNativeIds(profile.provider).call
  const response = await driver.doStream(stampFor({
    headers: { "x-opencode-session-id": CHILD, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    prompt: [{ role: "user", content: [{ type: "text", text: "do the scoped work" }] }],
  }))
  const parts: LanguageModelV3StreamPart[] = []
  const reader = response.stream.getReader()
  const drain = (async () => {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
    }
  })()
  return {
    dir,
    driver,
    parts,
    journal,
    records,
    wire,
    done: drain,
    release: async () => { writeFileSync(release, "release"); await drain },
    get engine() { return spawnedEngine },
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

const drive = async (driver: NativeDelegationDriver, profile: HarnessProfile, prompt: LanguageModelV3Message[]): Promise<LanguageModelV3StreamPart[]> => {
  const stampFor = profile.provider === devinProfile.provider ? stampCallNative : simulatedNativeIds(profile.provider).call
  const response = await driver.doStream(stampFor({
    headers: { "x-opencode-session-id": CHILD, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    prompt,
  }))
  return collect(response.stream)
}

const driveWithStamp = async (
  driver: NativeDelegationDriver,
  profile: HarnessProfile,
  prompt: LanguageModelV3Message[],
  opts: { readonly model: string; readonly stamp: JSONObject },
): Promise<LanguageModelV3StreamPart[]> => {
  const stampFor = profile.provider === devinProfile.provider ? stampCallNative : simulatedNativeIds(profile.provider).call
  const base = stampFor({
    headers: { "x-opencode-session-id": CHILD, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    prompt,
  })
  const response = await driver.doStream({
    ...base,
    headers: { ...base.headers, [NATIVE_DELEGATION_MODEL_HEADER]: opts.model },
    providerOptions: { [profile.provider]: { [NATIVE_CONSUMED_KEY]: opts.stamp } },
  })
  return collect(response.stream)
}

const EFFORT_RECEIPT = (effort: string): string =>
  `[effort] thinking effort "${effort}" confirmed applied; provider reasoning, if sent, streams separately`
const EFFORT_OBSERVED = (effort: string): string =>
  `[effort] observed foreign effort "${effort}" (no effort requested)`
const EFFORT_OBSERVED_UNKNOWN =
  `[effort] observed foreign effort unknown (no current evidence)`

// A devin catalog with model rows but no thinking/effort facet at all —
// the observation must say "unknown", never invent a default.
const DEVIN_NO_EFFORT_CATALOG = [
  { id: "mode", name: "Session Mode", category: "mode", type: "select", options: [
    { name: "accept-edits", value: "accept-edits" }, { name: "read-only", value: "read-only" },
  ], currentValue: "accept-edits" },
  { id: "model", name: "Model", category: "model", type: "select", options: [
    { name: "adaptive", value: "adaptive" }, { name: "swe-1-7-lightning-medium", value: "swe-1-7-lightning-medium" },
  ], currentValue: "adaptive" },
]
const NO_REASONING_STATUS = (effort: string): string =>
  `[reasoning] thinking effort "${effort}" confirmed applied; no reasoning stream was received for this turn`

type TextBlock = {
  readonly id: string
  readonly start: number
  readonly end: number | undefined
  readonly deltas: { readonly index: number; readonly delta: string }[]
  readonly text: string
}

// Same discipline the pinned host publisher enforces: one open text fragment,
// the id is dead after `text-end`, and a delta after end is a defect. A reused
// or reopened id fails here instead of collapsing into a silently merged block.
const textBlocks = (parts: LanguageModelV3StreamPart[]): TextBlock[] => {
  const blocks = new Map<string, { id: string; start: number; end: number | undefined; deltas: { index: number; delta: string }[]; text: string }>()
  const ended = new Set<string>()
  let open: string | undefined
  parts.forEach((part, index) => {
    if (part.type === "text-start") {
      if (open !== undefined) throw new Error(`text-start ${part.id} while ${open} is still open`)
      if (ended.has(part.id)) throw new Error(`text id reopened after end: ${part.id}`)
      blocks.set(part.id, { id: part.id, start: index, end: undefined, deltas: [], text: "" })
      open = part.id
      return
    }
    if (part.type === "text-delta") {
      if (open !== part.id) throw new Error(`text-delta on ${part.id} while ${open ?? "nothing"} is open`)
      const block = blocks.get(part.id)!
      block.deltas.push({ index, delta: part.delta })
      block.text += part.delta
      return
    }
    if (part.type === "text-end") {
      if (open !== part.id) throw new Error(`text-end on ${part.id} while ${open ?? "nothing"} is open`)
      blocks.get(part.id)!.end = index
      open = undefined
      ended.add(part.id)
    }
  })
  return [...blocks.values()]
}

const isReceipt = (block: TextBlock): boolean => block.text.startsWith("[effort] thinking effort ")
const isModelReceipt = (block: TextBlock): boolean => block.text.startsWith("[model] selection requested ")
const isNoReasoningStatus = (block: TextBlock): boolean =>
  block.text.startsWith("[reasoning] thinking effort ") && block.text.includes("no reasoning stream")
const isEffortObservation = (block: TextBlock): boolean => block.text.startsWith("[effort] observed foreign effort ")

const receiptBlocks = (parts: LanguageModelV3StreamPart[]) => textBlocks(parts).filter(isReceipt)
const modelReceiptBlocks = (parts: LanguageModelV3StreamPart[]) => textBlocks(parts).filter(isModelReceipt)
const statusBlocks = (parts: LanguageModelV3StreamPart[]) => textBlocks(parts).filter(isNoReasoningStatus)
const observationBlocks = (parts: LanguageModelV3StreamPart[]) => textBlocks(parts).filter(isEffortObservation)
const answerBlocks = (parts: LanguageModelV3StreamPart[]) =>
  textBlocks(parts).filter((block) => !isReceipt(block) && !isModelReceipt(block) && !isNoReasoningStatus(block) && !isEffortObservation(block))
const textTopology = (parts: LanguageModelV3StreamPart[]) => textBlocks(parts).map((block) => block.text)

const expectClosed = (block: TextBlock): void => {
  if (block.end === undefined) throw new Error(`text block ${block.id} was not closed`)
  expect(block.deltas.length).toBeGreaterThan(0)
  expect(block.start).toBeLessThan(block.deltas[0]!.index)
  expect(block.deltas.at(-1)!.index).toBeLessThan(block.end)
}

const expectSingleDelta = (block: TextBlock, text: string): void => {
  expectClosed(block)
  expect(block.deltas).toHaveLength(1)
  expect(block.text).toBe(text)
}

const expectReceipt = (parts: LanguageModelV3StreamPart[], effort = "high"): TextBlock => {
  const blocks = receiptBlocks(parts)
  expect(blocks).toHaveLength(1)
  expectSingleDelta(blocks[0]!, EFFORT_RECEIPT(effort))
  return blocks[0]!
}

const expectStatus = (parts: LanguageModelV3StreamPart[], effort = "high"): TextBlock => {
  const blocks = statusBlocks(parts)
  expect(blocks).toHaveLength(1)
  expectSingleDelta(blocks[0]!, NO_REASONING_STATUS(effort))
  return blocks[0]!
}

const wireContains = (wire: string, needle: string): boolean => {
  try { return readFileSync(wire, "utf8").includes(needle) } catch { return false }
}

type WireRequest = { readonly method: string; readonly params: Record<string, unknown> }

const wireRequests = (wire: string): WireRequest[] => {
  let rows: string[]
  try { rows = readFileSync(wire, "utf8").trim().split("\n").filter((line) => line !== "") } catch { return [] }
  const requests: WireRequest[] = []
  for (const line of rows) {
    const row: unknown = JSON.parse(line)
    if (typeof row !== "object" || row === null || !("direction" in row) || !("msg" in row)) continue
    const message = row.msg
    if (row.direction !== "in" || typeof message !== "object" || message === null || !("method" in message) || !("params" in message)) continue
    if (typeof message.method !== "string" || typeof message.params !== "object" || message.params === null || Array.isArray(message.params)) continue
    requests.push({ method: message.method, params: Object.fromEntries(Object.entries(message.params)) })
  }
  return requests
}

const configWrites = (wire: string, configId: string): WireRequest[] =>
  wireRequests(wire).filter((request) => request.method === "session/set_config_option" && request.params["configId"] === configId)

const bindingAt = (records: Map<string, unknown>) => {
  const read = readSessionBindingDocument(records.get(`bindings/${CHILD}`))
  return read.kind === "ok" && read.binding.kind === "owned-trajectory" ? read.binding : undefined
}

const rootBindingAt = (records: Map<string, unknown>) => {
  const read = readSessionBindingDocument(records.get(`root-bindings/${CHILD}`))
  return read.kind === "ok" && read.binding.kind === "owned-trajectory" ? read.binding : undefined
}

const thinkingReceiptOf = (records: Map<string, unknown>) =>
  bindingAt(records)?.creationApplied?.receipts?.thinking

const reasoningParts = (parts: LanguageModelV3StreamPart[]) =>
  parts.filter((part) => part.type === "reasoning-start" || part.type === "reasoning-delta" || part.type === "reasoning-end")
const reasoning = (parts: LanguageModelV3StreamPart[]) =>
  parts.flatMap((part) => (part.type === "reasoning-delta" ? [part.delta] : [])).join("")
const answer = (parts: LanguageModelV3StreamPart[]) => answerBlocks(parts).map((block) => block.text).join("")
const thoughtReceipts = (journal: Record<string, unknown>[]) =>
  journal.filter((entry) => entry.event === "turn-thoughts")
const preludeReceipts = (journal: Record<string, unknown>[]) =>
  journal.filter((entry) => entry.event === "turn-prelude")

test("ADR-20A: default clean prelude suppresses routine exact-match [model]/[effort] text banners while journaling turn-prelude and keeping misconfirmed warnings inline", async () => {
  const exact = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "quiet root answer" } }],
    {
      profile: devinProfile,
      sessionParentage: rootParentage,
      creationPolicy: { model: "adaptive", thinking: "high" },
      verbosePrelude: false,
    },
  )
  await exact.release()

  expect(modelReceiptBlocks(exact.parts)).toEqual([])
  expect(receiptBlocks(exact.parts)).toEqual([])
  expect(observationBlocks(exact.parts)).toEqual([])
  expect(answer(exact.parts)).toBe("quiet root answer")
  expect(exact.parts.some((part) => part.type === "response-metadata" && part.modelId === "adaptive")).toBe(true)
  expect(preludeReceipts(exact.journal)).toEqual([
    expect.objectContaining({
      event: "turn-prelude",
      modelId: "adaptive",
      verbose: false,
      model: { requested: "adaptive", applied: "adaptive", appliedState: "confirmed" },
      thinking: { requested: "high", applied: "high", appliedState: "confirmed" },
    }),
  ])

  const misconfirmed = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "misconfirmed answer" } }],
    {
      profile: devinProfile,
      sessionParentage: rootParentage,
      creationPolicy: { model: "adaptive" },
      env: { FAKE_ACP_SET_RESULT: "model:swe-2-high" },
      verbosePrelude: false,
    },
  )
  await misconfirmed.release()
  const parts2 = await drive(misconfirmed.driver, devinProfile, [
    { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
    { role: "assistant", content: [{ type: "text", text: "misconfirmed answer" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ])
  expect(modelReceiptBlocks(parts2)).toHaveLength(1)
  expect(observationBlocks(parts2)).toEqual([])
  expect(textTopology(parts2)).toEqual([
    '[model] selection requested "adaptive"; resolved "adaptive" (exact); confirmed "swe-2-high" (misconfirmed)',
    "misconfirmed answer",
  ])
})

test("MH-48: confirmed effort emits one closed configuration receipt before the first thought or answer", async () => {
  const first = "Weighing the request. "
  const second = "Two steps suffice."
  const session = await open(
    [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: first } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: second } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy answer" } },
    ],
    { dialect: "antigravity", profile: antigravityProfile, creationPolicy: { thinking: "high" } },
  )
  await session.release()

  expect(bindingAt(session.records)).toMatchObject({
    creationApplied: { receipts: { thinking: { requested: "high", applied: "high", appliedState: "confirmed" } } },
  })
  const receipt = expectReceipt(session.parts)
  const answerBlock = answerBlocks(session.parts)[0]!
  const reasoningStart = session.parts.findIndex((part) => part.type === "reasoning-start")
  expect(session.parts.slice(0, receipt.start).every((part) => part.type === "stream-start" || part.type === "response-metadata")).toBe(true)
  expect(receipt.end!).toBeLessThan(reasoningStart)
  expect(receipt.end!).toBeLessThan(answerBlock.start)
  expect(textTopology(session.parts)).toEqual([EFFORT_RECEIPT("high"), "agy answer"])

  expect(reasoningParts(session.parts).map((part) => part.type)).toEqual([
    "reasoning-start",
    "reasoning-delta",
    "reasoning-delta",
    "reasoning-end",
  ])
  expect(reasoning(session.parts)).toBe(first + second)
  expect(answer(session.parts)).toBe("agy answer")
  expect(statusBlocks(session.parts)).toEqual([])
  expect(thoughtReceipts(session.journal)).toEqual([
    expect.objectContaining({
      childSession: CHILD,
      turn: 1,
      thoughtChunks: 2,
      thoughtChars: first.length + second.length,
      thinking: { requested: "high", applied: "high", appliedState: "confirmed" },
    }),
  ])
})

test("MH-48: each confirmed-effort turn gets its own receipt id — the receipt is not reused", async () => {
  const script = [
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "first thought" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first answer" } },
  ]
  const session = await open(script, {
    dialect: "antigravity",
    profile: antigravityProfile,
    creationPolicy: { thinking: "high" },
  })
  await session.release()

  const first = receiptBlocks(session.parts)
  expect(first).toHaveLength(1)
  expectSingleDelta(first[0]!, EFFORT_RECEIPT("high"))

  const parts2 = await drive(session.driver, antigravityProfile, [
    { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
    { role: "assistant", content: [{ type: "text", text: "first answer" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ])
  const second = receiptBlocks(parts2)
  expect(second).toHaveLength(1)
  expectSingleDelta(second[0]!, EFFORT_RECEIPT("high"))
  expect(second[0]!.id).not.toBe(first[0]!.id)
  const reused = parts2.filter(
    (part) => (part.type === "text-start" || part.type === "text-delta" || part.type === "text-end") && part.id === first[0]!.id,
  )
  expect(reused).toEqual([])
  expect(textTopology(parts2)).toEqual([EFFORT_RECEIPT("high"), "first answer"])
  expect(reasoning(parts2)).toBe("first thought")
  expect(statusBlocks(parts2)).toEqual([])
  expect(answer(parts2)).toBe("first answer")
  expect(thoughtReceipts(session.journal).map((entry) => entry.turn)).toEqual([1, 2])
})

test("MH-48: a model-switch reset to turn 1 still mints an invocation-unique receipt id", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "switch answer" } }],
    { dialect: "antigravity", profile: antigravityProfile, creationPolicy: { thinking: "high" } },
  )
  await session.release()
  const first = expectReceipt(session.parts)
  expect(bindingAt(session.records)?.turn).toBe(1)
  const prior = bindingAt(session.records)?.consumedInputs?.[0]
  if (prior === undefined) throw new Error("the first turn must consume the user row")

  const stamp: JSONObject = {
    v: 1,
    rows: [
      { id: prior, kind: "user", text: "do the scoped work" },
      { id: "msg_switch_assistant", kind: "other", text: "switch answer" },
      { id: "msg_switch_continue", kind: "user", text: "continue" },
    ],
    system: [],
    evidence: "verified",
    role: { agent: "antigravity-delegate", system: "", updates: [] },
    history: [
      { id: prior, kind: "user", text: "do the scoped work" },
      { id: "msg_switch_assistant", kind: "assistant", text: "switch answer" },
    ],
  }
  const parts2 = await driveWithStamp(session.driver, antigravityProfile, [
    { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
    { role: "assistant", content: [{ type: "text", text: "switch answer" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ], { model: "claude-sonnet-4-5", stamp })

  // ND-54: the same-Harness model change applies in place — same session,
  // turn advances to 2, so the `effort-receipt-<turn>` identities differ.
  expect(bindingAt(session.records)?.turn).toBe(2)
  const second = expectReceipt(parts2)
  expect(second.id).not.toBe(first.id)
  expect(parts2.filter(
    (part) => (part.type === "text-start" || part.type === "text-delta" || part.type === "text-end") && part.id === first.id,
  )).toEqual([])
  expect(bindingAt(session.records)).toMatchObject({
    creationApplied: { receipts: { thinking: { requested: "high", applied: "high", appliedState: "confirmed" } } },
  })
})

test("MH-48: the receipt is already closed when session/prompt delivers its first frame", async () => {
  const first = "first frame at the prompt boundary"
  const session = await open([], {
    dialect: "antigravity",
    profile: antigravityProfile,
    creationPolicy: { thinking: "high" },
    firstFrameOnPrompt: first,
  })
  // The injected engine emits this frame synchronously from inside prompt(),
  // before the physical session/prompt is sent. The receipt must already be a
  // closed block at that boundary; a settlement-time receipt would arrive after
  // the reasoning part and fail the index comparison.
  await waitFor(() => reasoning(session.parts) === first)
  const receipt = expectReceipt(session.parts)
  const reasoningStart = session.parts.findIndex((part) => part.type === "reasoning-start")
  expect(receipt.end!).toBeLessThan(reasoningStart)
  expect(session.parts.some((part) => part.type === "finish")).toBe(false)
  expect(session.parts.filter((part) => part.type === "text-start")).toEqual([expect.objectContaining({ id: receipt.id })])
  expect(statusBlocks(session.parts)).toEqual([])
  expect(answer(session.parts)).toBe("")

  await session.release()
  expect(textTopology(session.parts)).toEqual([EFFORT_RECEIPT("high")])
  expect(reasoning(session.parts)).toBe(first)
  expect(statusBlocks(session.parts)).toEqual([])
  expect(thoughtReceipts(session.journal)).toEqual([
    expect.objectContaining({ turn: 1, thoughtChunks: 1, thoughtChars: first.length }),
  ])
})

test("MH-48: confirmed high effort with zero thought frames keeps the receipt and one standalone no-reasoning status", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "silent-effort answer" } }],
    { dialect: "antigravity", profile: antigravityProfile, creationPolicy: { thinking: "high" } },
  )
  await session.release()

  expect(bindingAt(session.records)).toMatchObject({
    creationApplied: { receipts: { thinking: { requested: "high", applied: "high", appliedState: "confirmed" } } },
  })
  expect(reasoningParts(session.parts)).toEqual([])
  expect(reasoning(session.parts)).toBe("")
  const receipt = expectReceipt(session.parts)
  const status = expectStatus(session.parts)
  expect(textTopology(session.parts)).toEqual([EFFORT_RECEIPT("high"), "silent-effort answer", NO_REASONING_STATUS("high")])
  expect(receipt.end!).toBeLessThan(answerBlocks(session.parts)[0]!.start)
  expect(answerBlocks(session.parts)[0]!.end!).toBeLessThan(status.start)
  expect(answer(session.parts)).toBe("silent-effort answer")
  expect(thoughtReceipts(session.journal)).toEqual([
    expect.objectContaining({
      childSession: CHILD,
      turn: 1,
      thoughtChunks: 0,
      thoughtChars: 0,
      thinking: { requested: "high", applied: "high", appliedState: "confirmed" },
    }),
  ])
})

test("MH-48: empty-text thought chunks never count — the receipt and honest status still fire once", async () => {
  const session = await open(
    [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "plain answer" } },
    ],
    { dialect: "antigravity", profile: antigravityProfile, creationPolicy: { thinking: "high" } },
  )
  await session.release()

  expect(reasoningParts(session.parts)).toEqual([])
  expectReceipt(session.parts)
  expectStatus(session.parts)
  expect(textTopology(session.parts)).toEqual([EFFORT_RECEIPT("high"), "plain answer", NO_REASONING_STATUS("high")])
  expect(answer(session.parts)).toBe("plain answer")
  expect(thoughtReceipts(session.journal)).toEqual([
    expect.objectContaining({ thoughtChunks: 0, thoughtChars: 0 }),
  ])
})

test("MH-48: a turn with no effort receipt emits neither the live receipt nor the final status", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "devin answer" } }],
    { profile: devinProfile },
  )
  await session.release()

  expect(bindingAt(session.records)?.creationApplied).toBeUndefined()
  expect(reasoningParts(session.parts)).toEqual([])
  expect(receiptBlocks(session.parts)).toEqual([])
  expect(statusBlocks(session.parts)).toEqual([])
  expect(textTopology(session.parts)).toEqual(["devin answer"])
  expect(answer(session.parts)).toBe("devin answer")
  expect(thoughtReceipts(session.journal)).toEqual([
    expect.objectContaining({ childSession: CHILD, turn: 1, thoughtChunks: 0, thoughtChars: 0 }),
  ])
  expect(thoughtReceipts(session.journal)[0]).not.toHaveProperty("thinking")
})

test("MH-48: an unconfigured effort keeps the foreign frames verbatim and adds no receipt", async () => {
  const thought = "a plain thought"
  const session = await open(
    [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thought } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "plain devin answer" } },
    ],
    { profile: devinProfile },
  )
  await session.release()

  expect(bindingAt(session.records)?.creationApplied).toBeUndefined()
  expect(receiptBlocks(session.parts)).toEqual([])
  expect(statusBlocks(session.parts)).toEqual([])
  expect(reasoningParts(session.parts).map((part) => part.type)).toEqual(["reasoning-start", "reasoning-delta", "reasoning-end"])
  expect(reasoning(session.parts)).toBe(thought)
  expect(textTopology(session.parts)).toEqual(["plain devin answer"])
  expect(answer(session.parts)).toBe("plain devin answer")
})

test("MH-48: confirmed devin effort also gets the receipt and the honest final status", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "devin quiet answer" } }],
    { profile: devinProfile, creationPolicy: { thinking: "high" } },
  )
  await session.release()

  expect(bindingAt(session.records)).toMatchObject({
    creationApplied: { receipts: { thinking: { requested: "high", applied: "high", appliedState: "confirmed" } } },
  })
  expect(reasoningParts(session.parts)).toEqual([])
  const receipt = expectReceipt(session.parts)
  const status = expectStatus(session.parts)
  expect(textTopology(session.parts)).toEqual([EFFORT_RECEIPT("high"), "devin quiet answer", NO_REASONING_STATUS("high")])
  expect(receipt.end!).toBeLessThan(answerBlocks(session.parts)[0]!.start)
  expect(answerBlocks(session.parts)[0]!.end!).toBeLessThan(status.start)
  expect(answer(session.parts)).toBe("devin quiet answer")
  expect(thoughtReceipts(session.journal)).toEqual([
    expect.objectContaining({ thoughtChunks: 0, thinking: { requested: "high", applied: "high", appliedState: "confirmed" } }),
  ])
})

test("MH-48: a cancelled confirmed-effort turn keeps the receipt but never fabricates the final no-reasoning status", async () => {
  const session = await open([], {
    dialect: "antigravity",
    profile: antigravityProfile,
    creationPolicy: { thinking: "high" },
  })
  await waitFor(() => wireContains(session.wire, "session/prompt"))
  await waitFor(() => receiptBlocks(session.parts).length === 1, 1500)
  expectReceipt(session.parts)

  const preempt = session.driver.preemptTurn
  if (preempt === undefined) throw new Error("the native driver must expose the steer preempt seam")
  await preempt.call(session.driver, CHILD)
  await session.done

  expect(textTopology(session.parts)).toEqual([EFFORT_RECEIPT("high")])
  expect(reasoningParts(session.parts)).toEqual([])
  expect(statusBlocks(session.parts)).toEqual([])
  expect(session.parts.some((part) => part.type === "finish")).toBe(false)
  expect(session.parts.some((part) => part.type === "error")).toBe(false)
  expect(answer(session.parts)).toBe("")
})

test("MH-48: a misconfirmed effort refuses before any prompt and prints neither receipt nor status", async () => {
  // The foreign side answers "max" to a "high" write: creation admission
  // refuses before `session/prompt`, freezing the misconfirmed receipt.
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unreachable answer" } }],
    {
      dialect: "antigravity",
      profile: antigravityProfile,
      creationPolicy: { thinking: "high" },
      env: { FAKE_ACP_SET_RESULT: "thinking_level:max" },
    },
  )
  await session.release()

  expect(session.parts.map((part) => part.type)).toEqual(["stream-start", "error"])
  expect(receiptBlocks(session.parts)).toEqual([])
  expect(statusBlocks(session.parts)).toEqual([])
  expect(answer(session.parts)).toBe("")
  expect(thinkingReceiptOf(session.records)).toEqual({ requested: "high", applied: "max", appliedState: "misconfirmed" })
  expect(thoughtReceipts(session.journal)).toEqual([])

  // The clean catalog refusal retains the foreign identity (ND-29), so a
  // plain continuation runs live on the retained misconfirmed receipt — the
  // live-turn proof that the gate reads `appliedState`, not the presence of
  // a receipt. Zero thought frames here still mint no no-reasoning status.
  const parts2 = await drive(session.driver, antigravityProfile, [
    { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
    { role: "assistant", content: [{ type: "text", text: "unreachable answer" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ])
  expect(receiptBlocks(parts2)).toEqual([])
  expect(statusBlocks(parts2)).toEqual([])
  expect(reasoningParts(parts2)).toEqual([])
  expect(answer(parts2)).toBe("unreachable answer")
  // The refused creation never incremented the binding's turn, so the
  // continuation is turn 1 on the retained record.
  expect(thoughtReceipts(session.journal).find((entry) => entry.turn === 1)).toEqual(
    expect.objectContaining({
      thoughtChunks: 0,
      thinking: { requested: "high", applied: "max", appliedState: "misconfirmed" },
    }),
  )
})

test("MH-48: an unconfirmed effort write refuses before any prompt and prints neither receipt nor status", async () => {
  // The write's complete response drops the effort facet entirely: the
  // receipt freezes `applied-unconfirmed` with no applied value at all.
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unreachable answer" } }],
    {
      dialect: "antigravity",
      profile: antigravityProfile,
      creationPolicy: { thinking: "high" },
      env: { FAKE_ACP_SET_REMOVE: "thinking_level:thinking_level" },
    },
  )
  await session.release()

  expect(session.parts.map((part) => part.type)).toEqual(["stream-start", "error"])
  expect(receiptBlocks(session.parts)).toEqual([])
  expect(statusBlocks(session.parts)).toEqual([])
  expect(answer(session.parts)).toBe("")
  expect(thinkingReceiptOf(session.records)).toMatchObject({ requested: "high", appliedState: "applied-unconfirmed" })
  expect(thinkingReceiptOf(session.records)).not.toHaveProperty("applied")
  expect(thoughtReceipts(session.journal)).toEqual([])
})

const CAPACITY_UPSTREAM =
  'Agent execution terminated due to error. ("agent executor error: Error 503, Message: No capacity available for model gemini-4-argon-high, Status: UNAVAILABLE, Details: [reason:MODEL_CAPACITY_EXHAUSTED, OVERLOADED_TOO_MANY_RETRIES_PER_REQUEST:true]")'

test("MH-48: the receipt never counts as produced answer text — a capacity-only turn still settles as a capacity failure", async () => {
  const session = await open(
    [
      {
        sessionUpdate: "tool_call",
        toolCallId: "cap-read",
        status: "pending",
        name: "view_file",
        kind: "read",
        rawInput: { AbsolutePath: "/repo/cap.ts" },
      },
      { sessionUpdate: "tool_call_update", toolCallId: "cap-read", status: "failed", rawOutput: CAPACITY_UPSTREAM },
    ],
    { dialect: "antigravity", profile: antigravityProfile, creationPolicy: { thinking: "high" } },
  )
  await session.release()

  expectReceipt(session.parts)
  expectStatus(session.parts)
  expect(reasoningParts(session.parts)).toEqual([])
  expect(answer(session.parts)).toBe("")
  expect(session.parts.at(-1)).toMatchObject({
    type: "finish",
    finishReason: { unified: "error", raw: "end_turn" },
    providerMetadata: { "antigravity": { failureClass: "capacity" } },
  })
  expect(thoughtReceipts(session.journal)).toEqual([
    expect.objectContaining({
      thoughtChunks: 0,
      thoughtChars: 0,
      thinking: { requested: "high", applied: "high", appliedState: "confirmed" },
    }),
  ])
})

const bridgeCatalogFor = (profile: HarnessProfile) => async (): Promise<BridgeCatalog> => ({
  profiles: [profile],
  agents: [],
  models: [],
  tools: [{ name: BRIDGE_FOREIGN_TOOL, input: undefined }],
})

test("MH-48: a confirmed-effort bridge directive parses from foreign answer text only — the receipt stays out of turnText, producedText and the call", async () => {
  const session = await open([], {
    profile: devinProfile,
    scenario: "basic",
    creationPolicy: { thinking: "high" },
    bridge: true,
    bridgeCatalog: bridgeCatalogFor(devinProfile),
  })
  await session.release()

  const receipt = expectReceipt(session.parts)
  expectStatus(session.parts)
  const nonce = bindingAt(session.records)?.bridge?.nonce
  if (nonce === undefined) throw new Error("the bridge grant must be minted")
  const directive = `\`\`\`hivemind-bridge\n${JSON.stringify({ capability: "delegate", nonce, target: "self", prompt: "go" })}\n\`\`\``
  expect(answer(session.parts)).toBe("bridge turn\n")
  expect(answer(session.parts)).not.toContain(directive)
  expect(answer(session.parts)).not.toContain("[effort]")
  expect(receipt.text).toBe(EFFORT_RECEIPT("high"))
  expect(session.journal.some((entry) => entry.event === "bridge-unparsed" || entry.event === "bridge-refused")).toBe(false)

  const call = session.parts.find((part) => part.type === "tool-call")
  if (call?.type !== "tool-call") throw new Error("the bridge directive must emit one tool-call part")
  expect(call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
  // The bound selection minted from this session's confirmed catalog
  // (`swe-2-high` carrier + confirmed `high` effort) emits the catalog's
  // advertised wire id verbatim — REQ-HARN-26: the exact advertised id wins
  // over the canonical `#variant` family spelling. Harness identity rides the
  // registered delegate agent plus the provider-qualified model; the builtin
  // input has no `harness` key.
  expect(call.input).toBe('{"agent":"devin-delegate","model":"devin/swe-2-high","description":"bridge delegate","prompt":"go"}')
  expect(call.input).not.toContain("[effort]")
  expect(call.providerMetadata).toEqual({ "hivemind-bridge": { capability: "delegate", target: "self" } })
  expect(typeof call.toolCallId).toBe("string")
  expect(session.parts.find((part) => part.type === "finish")).toEqual({
    type: "finish",
    finishReason: { unified: "tool-calls", raw: "end_turn" },
    usage: {
      inputTokens: { total: 1100, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 134, text: 134, reasoning: undefined },
    },
  })
})

test("MH-48: a receipt-only bridge turn emits no call — the receipt is not turnText or producedText", async () => {
  const session = await open([], {
    dialect: "antigravity",
    profile: antigravityProfile,
    creationPolicy: { thinking: "high" },
    bridge: true,
    bridgeCatalog: bridgeCatalogFor(antigravityProfile),
  })
  await session.release()

  expectReceipt(session.parts)
  expectStatus(session.parts)
  expect(answer(session.parts)).toBe("")
  expect(session.parts.some((part) => part.type === "tool-call")).toBe(false)
  expect(session.parts.find((part) => part.type === "finish")).toMatchObject({
    finishReason: { unified: "stop", raw: "end_turn" },
  })
})

test("MH-48: a confirmed stored-turn replay emits neither receipt nor status", async () => {
  const prompt: LanguageModelV3Message[] = [
    { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
  ]
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stored answer" } }],
    { profile: devinProfile, creationPolicy: { thinking: "high" } },
  )
  await session.release()
  expectReceipt(session.parts)
  expectStatus(session.parts)
  expect(bindingAt(session.records)?.turn).toBe(1)

  const replay = await drive(session.driver, devinProfile, prompt)
  expect(replay.map((part) => part.type)).toEqual(["stream-start", "finish"])
  expect(replay.find((part) => part.type === "finish")).toMatchObject({
    finishReason: { unified: "stop", raw: "duplicate" },
  })
  expect(receiptBlocks(replay)).toEqual([])
  expect(statusBlocks(replay)).toEqual([])
  expect(reasoningParts(replay)).toEqual([])
  expect(answer(replay)).toBe("")
  expect(bindingAt(session.records)?.turn).toBe(1)
  expect(thoughtReceipts(session.journal)).toHaveLength(1)
})

// MH-63 (REQ-HARN-26, GLOSSARY selection states): a primary root session has
// no inspect channel — `devin-children inspect` refuses parentless sessions —
// so the frozen model selection receipt must ride the root turn's own stream.
// The receipt names the three distinct truths verbatim: `requested` the
// caller's expressed intent, `resolved` the adjudicated wire outcome with its
// alias/substitution evidence, `confirmed` the positively observed foreign
// value plus the honest appliedState. A root-only seam: ordinary children
// already expose the same triple through `foreign.creationApplied` on inspect
// (REQ-NDEL-22), so their streams stay unchanged. Same annotation contract as
// MH-48: one closed text block before `session/prompt`, never answer text.

test("MH-63: a root first turn emits the model selection receipt naming the requested base id, resolved wire id and confirmed value", async () => {
  // `swe-2#high` splits into the requested base id `swe-2` plus the
  // deliberate `high` effort. The catalog serves that effort as
  // `swe-2-high`, so the receipt's fields must diverge — the base id the
  // caller expressed, the resolved advertised wire id with its evidence
  // (naming the encoded effort), and the confirmed effective value. The
  // explicit effort still settles on the selected session's own live facet
  // before the first prompt: exactly one confirmed `high` write and one
  // receipt, never an observation that says no effort was requested.
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    { profile: devinProfile, sessionParentage: rootParentage, creationPolicy: { model: "swe-2#high" } },
  )
  await session.release()

  expect(rootBindingAt(session.records)?.creationApplied?.receipts?.model).toEqual({
    requested: "swe-2",
    applied: "swe-2-high",
    appliedState: "confirmed",
    actualWireId: "swe-2-high",
    resolvedEffort: "high",
    aliasSource: "encoded-effort-normalization",
  })
  expect(rootBindingAt(session.records)?.creationApplied?.receipts?.thinking).toEqual({
    requested: "high",
    applied: "high",
    appliedState: "confirmed",
  })
  const blocks = modelReceiptBlocks(session.parts)
  expect(blocks).toHaveLength(1)
  expectSingleDelta(
    blocks[0]!,
    '[model] selection requested "swe-2"; resolved "swe-2-high" (alias via "encoded-effort-normalization"; effort "high"); confirmed "swe-2-high"',
  )
  expect(textTopology(session.parts)).toEqual([
    '[model] selection requested "swe-2"; resolved "swe-2-high" (alias via "encoded-effort-normalization"; effort "high"); confirmed "swe-2-high"',
    EFFORT_RECEIPT("high"),
    "root answer",
    NO_REASONING_STATUS("high"),
  ])
  const answerBlock = answerBlocks(session.parts)[0]!
  expect(blocks[0]!.end!).toBeLessThan(answerBlock.start)
  expect(answer(session.parts)).toBe("root answer")
  expectReceipt(session.parts, "high")
  expectStatus(session.parts, "high")
  expect(observationBlocks(session.parts)).toEqual([])
  // The explicit effort settles once, on the selected session, before the
  // first prompt — the facet was `max`, so the confirmed `high` is one write.
  const requests = wireRequests(session.wire)
  const foreignSessionID = rootBindingAt(session.records)?.foreignSessionID
  const effortWrites = configWrites(session.wire, "thought_level")
  expect(effortWrites).toEqual([
    { method: "session/set_config_option", params: { sessionId: foreignSessionID, configId: "thought_level", value: "high" } },
  ])
  const writeAt = requests.findIndex((request) => request.method === "session/set_config_option" && request.params["configId"] === "thought_level")
  const promptAt = requests.findIndex((request) => request.method === "session/prompt")
  expect(writeAt).toBeGreaterThanOrEqual(0)
  expect(promptAt).toBeGreaterThan(writeAt)
})

test("MH-63: an explicit id-encoded effort on a facetless row writes nothing and never claims no effort was requested", async () => {
  // The session advertises no effort facet at all: the requested `#high`
  // rides the advertised `swe-2-high` id, so there is no facet to write and
  // no confirmed receipt to mint. The request was still explicit — the root
  // stream must not fall back to the no-intent observation.
  const FACETLESS_SWE2_CATALOG = [
    { id: "mode", name: "Session Mode", category: "mode", type: "select", options: [
      { name: "accept-edits", value: "accept-edits" }, { name: "read-only", value: "read-only" },
    ], currentValue: "accept-edits" },
    { id: "model", name: "Model", category: "model", type: "select", options: [
      { name: "swe-2-high", value: "swe-2-high" },
    ], currentValue: "swe-2-high" },
  ]
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    {
      profile: devinProfile,
      sessionParentage: rootParentage,
      creationPolicy: { model: "swe-2-high#high" },
      configCatalog: FACETLESS_SWE2_CATALOG,
    },
  )
  await session.release()

  expect(rootBindingAt(session.records)?.creationApplied?.receipts?.thinking).toBeUndefined()
  expect(observationBlocks(session.parts)).toEqual([])
  expect(receiptBlocks(session.parts)).toEqual([])
  expect(statusBlocks(session.parts)).toEqual([])
  expect(textTopology(session.parts)).toEqual([
    '[model] selection requested "swe-2-high"; resolved "swe-2-high" (exact; effort "high"); confirmed "swe-2-high"',
    "root answer",
  ])
  expect(configWrites(session.wire, "thought_level")).toEqual([])
})

test("MH-63: an explicit id-encoded effort the selected row's live facet cannot express refuses before any prompt", async () => {
  // The selected `swe-2-high` row's own effort facet advertises only
  // `medium` and `max`: the requested `high` is unavailable, so the strict
  // creation refusal owns it — no clamp, no silent run at another effort.
  const UNEXPRESSIVE_FACET_CATALOG = [
    { id: "mode", name: "Session Mode", category: "mode", type: "select", options: [
      { name: "accept-edits", value: "accept-edits" }, { name: "read-only", value: "read-only" },
    ], currentValue: "accept-edits" },
    { id: "model", name: "Model", category: "model", type: "select", options: [
      { name: "swe-2-high", value: "swe-2-high" },
    ], currentValue: "swe-2-high" },
    { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", options: [
      { name: "Medium", value: "medium" }, { name: "Max", value: "max" },
    ], currentValue: "max" },
  ]
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    {
      profile: devinProfile,
      sessionParentage: rootParentage,
      creationPolicy: { model: "swe-2#high" },
      configCatalog: UNEXPRESSIVE_FACET_CATALOG,
    },
  )
  await session.release()

  const errors = session.parts.flatMap((part) => part.type === "error" ? [String(part.error instanceof Error ? part.error.message : part.error)] : [])
  expect(errors.join("\n")).toContain("thinking 'high'")
  expect(errors.join("\n")).toContain("not-advertised")
  expect(configWrites(session.wire, "thought_level")).toEqual([])
  expect(wireRequests(session.wire).some((request) => request.method === "session/prompt")).toBe(false)
})

test("MH-63: an exact root selection receipt reports the verbatim hit — no fabricated resolution evidence", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    { profile: devinProfile, sessionParentage: rootParentage, creationPolicy: { model: "adaptive" } },
  )
  await session.release()

  expect(rootBindingAt(session.records)?.creationApplied?.receipts?.model).toEqual({
    requested: "adaptive",
    applied: "adaptive",
    appliedState: "confirmed",
  })
  const blocks = modelReceiptBlocks(session.parts)
  expect(blocks).toHaveLength(1)
  expectSingleDelta(blocks[0]!, '[model] selection requested "adaptive"; resolved "adaptive" (exact); confirmed "adaptive"')
})

test("MH-63: a divergent root model readback refuses before any prompt and freezes the honest partial misconfirmed receipt", async () => {
  // The write targets `adaptive`; the foreign response's own currentValue
  // answers `swe-2-high`. The terminal slot names `misconfirmed` and creation
  // refuses before `session/prompt` — the frozen partial receipt records the
  // value the foreign side actually reported, never an optimistic
  // confirmation, and the failed turn streams no receipt of its own.
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    {
      profile: devinProfile,
      sessionParentage: rootParentage,
      creationPolicy: { model: "adaptive" },
      env: { FAKE_ACP_SET_RESULT: "model:swe-2-high" },
    },
  )
  await session.release()

  expect(session.parts.map((part) => part.type)).toEqual(["stream-start", "error"])
  expect(modelReceiptBlocks(session.parts)).toEqual([])
  expect(rootBindingAt(session.records)?.creationApplied?.receipts?.model).toEqual({
    requested: "adaptive",
    applied: "swe-2-high",
    appliedState: "misconfirmed",
  })

  // The retained bound record admits a plain first turn. The partial
  // misconfirmed receipt is the honest record, so the continuation names
  // that outcome on its root receipt — absence is never manufactured into a
  // confirmation of `adaptive`, and the divergence is never silently dropped.
  const parts2 = await drive(session.driver, devinProfile, [
    { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
    { role: "assistant", content: [{ type: "text", text: "root answer" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ])
  const blocks2 = modelReceiptBlocks(parts2)
  expect(blocks2).toHaveLength(1)
  expectSingleDelta(
    blocks2[0]!,
    '[model] selection requested "adaptive"; resolved "adaptive" (exact); confirmed "swe-2-high" (misconfirmed)',
  )
  expect(textTopology(parts2)).toEqual([
    '[model] selection requested "adaptive"; resolved "adaptive" (exact); confirmed "swe-2-high" (misconfirmed)',
    EFFORT_OBSERVED("max"),
    "root answer",
  ])
  expect(answer(parts2)).toBe("root answer")
})

test("MH-63: an unconfirmed root model write refuses before spawn and its retained receipt gates the continuation — never a silent turn", async () => {
  // The write response drops the model facet entirely — `applied-unconfirmed`
  // refuses creation before `session/prompt`, freezing the honest receipt.
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unreachable answer" } }],
    {
      profile: devinProfile,
      sessionParentage: rootParentage,
      creationPolicy: { model: "adaptive" },
      env: { FAKE_ACP_SET_REMOVE: "model:model" },
    },
  )
  await session.release()

  expect(session.parts.map((part) => part.type)).toEqual(["stream-start", "error"])
  expect(modelReceiptBlocks(session.parts)).toEqual([])
  expect(rootBindingAt(session.records)?.creationApplied?.receipts?.model).toEqual({
    requested: "adaptive",
    appliedState: "applied-unconfirmed",
  })

  // The retained record still cannot run a silent turn: the frozen facet is
  // not positively observed, so the next admission pauses for resolution
  // (abort only — accept-live withheld) instead of streaming any receipt.
  const parts2 = await drive(session.driver, devinProfile, [
    { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
    { role: "assistant", content: [{ type: "text", text: "unreachable answer" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ])
  expect(modelReceiptBlocks(parts2)).toEqual([])
  expect(textBlocks(parts2).some((block) => block.text.includes('model: frozen "adaptive"'))).toBe(true)
})

test("MH-63: a root turn with no model selection emits no model receipt — absence stays absence", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    { profile: devinProfile, sessionParentage: rootParentage },
  )
  await session.release()

  expect(modelReceiptBlocks(session.parts)).toEqual([])
  expect(textTopology(session.parts)).toEqual([EFFORT_OBSERVED("max"), "root answer"])
  expect(answer(session.parts)).toBe("root answer")
})

test("MH-63: an ordinary child turn with a model receipt emits no model block — the inspect channel already exposes it", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child answer" } }],
    { profile: devinProfile, creationPolicy: { model: "adaptive" } },
  )
  await session.release()

  expect(bindingAt(session.records)?.creationApplied?.receipts?.model).toEqual({
    requested: "adaptive",
    applied: "adaptive",
    appliedState: "confirmed",
  })
  expect(modelReceiptBlocks(session.parts)).toEqual([])
  expect(observationBlocks(session.parts)).toEqual([])
  expect(answer(session.parts)).toBe("child answer")
})

// MH-63 bound-turn carrier resolution (REQ-HARN-26): the same carrier-first
// semantics govern a deliberate `#variant` on an already-bound trajectory —
// the requested row's own facet choices adjudicate the effort, the verdict
// writes in place through the confirmed-write path BEFORE `session/prompt`,
// and the driver note names the requested spelling plus the actual
// resolution. A refusal pauses before any foreign effect; an exact hit on
// current state is an acknowledged no-call, never a dropped no-op.

// The wire log must exist and parse — a missing or corrupt log is a broken
// drive, never "zero foreign effects": every call site reads AFTER the
// creation turn already wrote frames.
const wireSent = (path: string): readonly { readonly method: string; readonly params: Record<string, unknown> }[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      const frame = JSON.parse(line) as { direction?: string; msg?: { method?: string; params?: Record<string, unknown> } }
      return frame.direction === "in" && typeof frame.msg?.method === "string"
        ? [{ method: frame.msg.method, params: frame.msg.params ?? {} }]
        : []
    })

const boundTurn = async (
  session: Awaited<ReturnType<typeof open>>,
  model: string,
): Promise<LanguageModelV3StreamPart[]> => {
  const call = stampCallNative({
    headers: {
      "x-opencode-session-id": CHILD,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      [NATIVE_DELEGATION_MODEL_HEADER]: model,
    },
    prompt: [
      { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
      { role: "assistant", content: [{ type: "text", text: "root answer" }] },
      { role: "user", content: [{ type: "text", text: "keep going" }] },
    ],
  })
  return collect((await session.driver.doStream(call)).stream)
}

test("MH-63: a bound-turn variant above the carrier ceiling writes the nearest-higher facet in place — set_config_option before the prompt, stream and record name the substitution", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    { profile: devinProfile, sessionParentage: rootParentage, creationPolicy: { model: "swe-2-high", thinking: "medium" } },
  )
  await session.release()
  expect(rootBindingAt(session.records)?.creationApplied?.receipts?.thinking).toMatchObject({
    applied: "medium",
    appliedState: "confirmed",
  })

  const parts = await boundTurn(session, "swe-2-high#xhigh")

  const sent = wireSent(session.wire)
  // One foreign session ever exists; the facet write to `max` lands on it
  // strictly BEFORE this turn's prompt — never post-prompt, never a mint.
  expect(sent.filter((frame) => frame.method === "session/new")).toHaveLength(1)
  const writes = sent.flatMap((frame, index) => (frame.method === "session/set_config_option" ? [{ index, ...frame.params }] : []))
  expect(writes.at(-1)).toMatchObject({ configId: "thought_level", value: "max" })
  const lastPrompt = sent.findLastIndex((frame) => frame.method === "session/prompt")
  expect(lastPrompt).toBeGreaterThan(writes.at(-1)!.index)

  const deltas = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : []))
  expect(deltas).toContain(
    '[switched] selection "swe-2-high#xhigh" applied in place on the same trajectory: model "swe-2-high", thinking "max"; substituted "nearest-higher-facet" — confirmed by the live catalog',
  )
  expect(rootBindingAt(session.records)?.currentApplied).toMatchObject({ thinking: "max" })
  expect(answer(parts)).toContain("root answer")
})

test("MH-63: a bound-turn variant outside the verified vocabulary refuses by name — zero foreign effects, no silent continuation", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unreachable answer" } }],
    { profile: devinProfile, sessionParentage: rootParentage, creationPolicy: { model: "swe-2-high" } },
  )
  await session.release()
  const sentBefore = wireSent(session.wire)
  // Positive wire control: the creation turn's frames must be on the log
  // before the zero-effect comparison means anything.
  expect(sentBefore.length).toBeGreaterThan(0)

  const parts = await boundTurn(session, "swe-2-high#bogus")

  expect(parts.map((part) => part.type)).toEqual(["stream-start", "error"])
  const errorPart = parts.find((part) => part.type === "error") as { error: unknown }
  const message = errorPart.error instanceof Error ? errorPart.error.message : String(errorPart.error)
  expect(message).toContain("unknown-effort")
  expect(message).toContain("swe-2-high#bogus")
  expect(wireSent(session.wire)).toEqual(sentBefore)
})

test("MH-63: a bound-turn variant resolving to the bound state acknowledges the no-call — named resolution, zero writes, the turn still serves", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    { profile: devinProfile, sessionParentage: rootParentage, creationPolicy: { model: "swe-2-high" } },
  )
  await session.release()
  const writesBefore = wireSent(session.wire).filter((frame) => frame.method === "session/set_config_option").length

  const parts = await boundTurn(session, "swe-2-high#max")

  const deltas = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : []))
  expect(deltas).toContain(
    '[switched] selection "swe-2-high#max" resolved "swe-2-high" (exact; effort "max") — already applied on the bound trajectory',
  )
  // The variant WAS an effort request — the "(no effort requested)"
  // observation must not contradict the acknowledged no-call note.
  expect(observationBlocks(parts)).toEqual([])
  expect(wireSent(session.wire).filter((frame) => frame.method === "session/set_config_option")).toHaveLength(writesBefore)
  expect(answer(parts)).toContain("root answer")
})

// MH-63 root-stream visibility: a bare carrier with no effort intent must
// name the live foreign default as an OBSERVATION — never a requested or
// confirmed receipt, never a silent ID-encoded claim.

test("MH-63: a bare carrier root turn names the observed foreign effort — the ID-encoded tier is not the applied effort", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    { profile: devinProfile, sessionParentage: rootParentage, creationPolicy: { model: "swe-1-7-lightning-medium" } },
  )
  await session.release()

  const receipts = rootBindingAt(session.records)?.creationApplied?.receipts
  expect(receipts?.model).toEqual({
    requested: "swe-1-7-lightning-medium",
    applied: "swe-1-7-lightning-medium",
    appliedState: "confirmed",
    resolvedEffort: "medium",
  })
  // No effort intent means no effort receipt — the ID-encoded tier is
  // resolution provenance, not a request or a confirmed write.
  expect(receipts?.thinking).toBeUndefined()
  expect(textTopology(session.parts)).toEqual([
    '[model] selection requested "swe-1-7-lightning-medium"; resolved "swe-1-7-lightning-medium" (exact; effort "medium"); confirmed "swe-1-7-lightning-medium"',
    EFFORT_OBSERVED("max"),
    "root answer",
  ])
  // Exactly one model write; no thought_level write ever leaves on a
  // no-intent turn.
  const writes = wireSent(session.wire).filter((frame) => frame.method === "session/set_config_option")
  expect(writes).toHaveLength(1)
  expect(writes[0]!.params).toMatchObject({ configId: "model", value: "swe-1-7-lightning-medium" })
})

test("MH-63: a root turn with no foreign effort evidence names unknown — never a guessed suffix", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    {
      profile: devinProfile,
      sessionParentage: rootParentage,
      creationPolicy: { model: "adaptive" },
      configCatalog: DEVIN_NO_EFFORT_CATALOG,
    },
  )
  await session.release()

  expect(rootBindingAt(session.records)?.creationApplied?.receipts?.thinking).toBeUndefined()
  expect(observationBlocks(session.parts).map((block) => block.text)).toEqual([EFFORT_OBSERVED_UNKNOWN])
  expect(answer(session.parts)).toBe("root answer")
})

test("MH-63: the observed effort reads the live catalog — a foreign change between turns names itself, never the creation stamp", async () => {
  const session = await open(
    [{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "root answer" } }],
    { profile: devinProfile, sessionParentage: rootParentage },
  )
  await session.release()
  expect(textTopology(session.parts)).toEqual([EFFORT_OBSERVED("max"), "root answer"])

  const foreignSessionID = rootBindingAt(session.records)?.foreignSessionID
  if (foreignSessionID === undefined || session.engine === undefined) {
    throw new Error("root binding or engine missing — drive setup failed")
  }
  // A real wire write on the bound session, exactly what a foreign-side
  // effort change looks like: config_option_update lands before the ack.
  await session.engine.setConfigOption(foreignSessionID, "thought_level", "high")

  const parts2 = await drive(session.driver, devinProfile, [
    { role: "user", content: [{ type: "text", text: "do the scoped work" }] },
    { role: "assistant", content: [{ type: "text", text: "root answer" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ])
  expect(textTopology(parts2)).toEqual([EFFORT_OBSERVED("high"), "root answer"])
})
