// Nested bridge reproduction: a foreign CHILD session bound under `bindings/`
// emits a seeded `hivemind-bridge` directive at its own turn's finish
// boundary. The observed live event (2026-10-27): a child's `delegate` fence
// finished `stop` with no tool-call and no grandchild — archive inspection
// showed the fence was UNTERMINATED (truncated upstream), which REQ-NBR-22
// keeps inert by contract. This file drives the real `doStream` seam for
// both binding kinds on one bridge-enabled driver: a complete directive
// dispatches, the truncated shape stays text-and-journal-only.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
  type NativeSessionParentage,
} from "../src/opencode/provider-adapter"
import { BRIDGE_CALL_PREFIX, BRIDGE_FOREIGN_TOOL, isBridgeEmittedCallId, resolveGrant, type BridgeCatalog, type BridgeContinuationRead } from "../src/opencode/bridge/request"
import { BRIDGE_CAPABILITIES } from "../src/opencode/bridge/directive"
import { fakeEngineSpawn } from "./support/engine"
import { nativeProviderOptionsNative } from "./support/native-inputs"
import { rootParentage, verifiedChildParentage } from "./support/parentage"
import { devinProfile } from "../src/harness-profile"

const PARENT = "ses_parent000000000000000001"
const MAIN = "ses_main00000000000000000001"
const CHILD = "ses_child0000000000000000001"
const GRAND = "ses_grand000000000000000001"

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []
afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface MemoryStore extends NativeDelegationStore {
  readonly data: Map<string, unknown>
}
const memoryStore = (): MemoryStore => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value)
    },
    remove: async (key) => {
      data.delete(key)
    },
  }
}

const unrestrictedScope: NativeRoleScope = {
  kind: "resolved",
  agent: "devin-delegate",
  rules: [{ action: "*", resource: "*", effect: "allow" }],
}

// Mirrors the production `bridgeCatalogPort` projection: the plugin's own
// registered bridge tools plus the host-visible profiles/agents/models.
const catalog: BridgeCatalog = {
  profiles: [devinProfile],
  agents: [{ id: "devin-delegate", mode: "subagent" }],
  models: [{ providerID: devinProfile.provider, id: "swe-2-high", enabled: true }],
  tools: [
    { name: BRIDGE_FOREIGN_TOOL, input: {} },
  ],
}

const makeDriver = (
  store: NativeDelegationStore,
  opts: {
    log: string
    journal?: (entry: Record<string, unknown>) => void
    sessionParentage?: (sessionID: string) => Promise<NativeSessionParentage>
    env?: Record<string, string>
    bridge?: boolean
    bridgeMaxDepth?: number | (() => number | undefined)
    continuation?: (sessionID: string) => Promise<BridgeContinuationRead>
  },
): NativeDelegationDriver => {
  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    roleScope: async () => unrestrictedScope,
    cwd: process.cwd(),
    storage: store,
    spawnEngine: fakeEngineSpawn({
      env: {
        FAKE_ACP_LOG: opts.log,
        FAKE_ACP_NATIVE_POLICY: "1",
        FAKE_ACP_INITIAL_MODE: "accept-edits",
        ...(opts.env ?? {}),
      },
    }),
    sessionParentage: opts.sessionParentage ?? verifiedChildParentage(PARENT),
    bridge: opts.bridge ?? true,
    ...(opts.bridgeMaxDepth === undefined ? {} : { bridgeMaxDepth: opts.bridgeMaxDepth }),
    bridgeCatalog: async () => catalog,
    ...(opts.journal === undefined ? {} : { bridgeJournal: opts.journal }),
    ...(opts.continuation === undefined ? {} : { bridgeContinuation: opts.continuation }),
  })
  drivers.push(driver)
  return driver
}

const headers = (sessionID: string): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-parent-session-id": PARENT,
  "x-parent-session-id": PARENT,
  "x-session-affinity": PARENT,
  "x-opencode-session": PARENT,
  "x-opencode-project": "/tmp/nd",
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
})

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const callOptions = (sessionID: string, prompt: LanguageModelV3Message[]): LanguageModelV3CallOptions => ({
  prompt,
  headers: headers(sessionID),
  providerOptions: nativeProviderOptionsNative(prompt),
})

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

const logPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "nd-nested-"))
  dirs.push(dir)
  return join(dir, "wire.ndjson")
}

describe("nested bridge: a foreign child's seeded directive at its own finish", () => {
  test("child binding emits the same tool-call a root main emits", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    // The fake emits a {harness:"devin"} delegate fence — no bound-selection
    // dependency, so a miss cannot hide behind `self-selection-unavailable`.
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({ target: { harness: "devin" } }) },
      sessionParentage: async (sessionID) =>
        sessionID === MAIN || sessionID === PARENT ? { kind: "root" } : { kind: "child", parentID: PARENT },
    })

    // Control: a foreign MAIN's seeded fence emits the bridge tool call.
    const mainParts = await collect((await driver.doStream(callOptions(MAIN, [userMsg("main task")]))).stream)
    const mainCalls = mainParts.filter((part) => part.type === "tool-call")
    expect(mainCalls.map((part) => (part as { toolName?: string }).toolName)).toEqual([BRIDGE_FOREIGN_TOOL])

    // The nested path: a foreign CHILD bound under `bindings/` emits the
    // identical seeded directive at its own finish boundary.
    const childParts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    const childCalls = childParts.filter((part) => part.type === "tool-call")
    expect(childCalls.map((part) => (part as { toolName?: string }).toolName)).toEqual([BRIDGE_FOREIGN_TOOL])
  })

  test("an unterminated child fence: text visible, zero side effects, one [bridge] note, one journal row", async () => {
    // The exact live incident shape (REQ-NBR-22 as amended): the child's
    // reply ended inside the fence — complete directive body, no closing
    // fence. The driver leaves the text as ordinary assistant output,
    // emits no tool call, and journals exactly one `bridge-unparsed` entry
    // naming the grammar reason — never the nonce, never the text. The
    // amendment adds the once-visible `[bridge]` note: the fence-shaped
    // failure is actionable, not silent.
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_BRIDGE_UNTERMINATED: "1" },
    })

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("")
    expect(text).toContain("hivemind-bridge")
    const notes = text.match(/\[bridge\][^\n]*/g) ?? []
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("[bridge] unparsed: unterminated — ")
    const finish = parts.find((part) => part.type === "finish") as { finishReason?: { unified?: string } } | undefined
    expect(finish?.finishReason?.unified).toBe("stop")
    const unparsed = journal.filter((entry) => entry.event === "bridge-unparsed")
    expect(unparsed).toEqual([expect.objectContaining({ session: CHILD, reason: "unterminated" })])
    expect(unparsed.some((entry) => "nonce" in entry)).toBe(false)
  })

  test("a fence glued to preceding prose journals its misplacement — never dispatches", async () => {
    // The second live wire shape: prose chunk ending `…self target:` then the
    // complete fence as its own chunk — the joined turn text opens the marker
    // mid-line, which is NOT a fenced block. Chunk boundaries carry no block
    // semantics, so the driver must keep the bytes verbatim (no synthesized
    // newline), never dispatch, and leave exactly one journal note — today it
    // leaves none. If a newline were ever injected at a chunk boundary this
    // test red-flags it as a dispatched tool-call.
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_BRIDGE_GLUED: "1" },
    })

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("")
    expect(text).toContain("self target:```hivemind-bridge")
    expect(text).not.toContain("[bridge]")
    const finish = parts.find((part) => part.type === "finish") as { finishReason?: { unified?: string } } | undefined
    expect(finish?.finishReason?.unified).toBe("stop")
    const unparsed = journal.filter((entry) => entry.event === "bridge-unparsed")
    expect(unparsed).toEqual([expect.objectContaining({ session: CHILD, reason: "misplaced-fence" })])
    expect(unparsed.some((entry) => "nonce" in entry)).toBe(false)
  })

  test("an emitted continuation call carries bridge provenance in its own toolCallId", async () => {
    // Emit→execute chain at public seams only. The driver mints
    // `call_bridge_` on the continuation shape (the carrier plus a declared
    // `sessionID` and `agent`); the pinned host (opencode v2.1.4,
    // packages/ai/src/tool-runtime.ts) executes every tool with
    // `id: call.id`, so this emitted toolCallId IS the execute-time
    // context.id verbatim — no fixture re-mapping and no shared store.
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, {
      log,
      env: {
        FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({
          target: { agent: "devin-delegate" },
          sessionID: "ses_continuedchild00000001",
          prompt: "resume the owned child",
        }),
      },
      // The referenced child's own identity: a continuation emits no model, so
      // this read is what proves the pointer names the same Harness role.
      continuation: async () => ({
        kind: "identified",
        identity: { agent: devinProfile.internalAgent, parentID: CHILD, model: { providerID: devinProfile.provider, id: "swe-2-high" } },
      }),
    })

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    const calls = parts.filter((part) => part.type === "tool-call")
    expect(calls).toHaveLength(1)
    const call = calls[0] as { toolName?: string; toolCallId?: string; input?: string }
    expect(call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    expect(call.toolCallId).toStartWith(BRIDGE_CALL_PREFIX)
    expect(JSON.parse(call.input ?? "{}")).toMatchObject({
      agent: "devin-delegate",
      sessionID: "ses_continuedchild00000001",
    })
    expect(isBridgeEmittedCallId(call.toolCallId ?? "")).toBe(true)
  })

  test("a non-continuation bridge emit keeps a plain call id", async () => {
    // The prefix discriminates only the continuation shape: a spawn stays a
    // plain `call_` id, so ordinary host-minted call ids can never read as
    // bridge-originated.
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log })

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    const calls = parts.filter((part) => part.type === "tool-call")
    expect(calls).toHaveLength(1)
    const call = calls[0] as { toolName?: string; toolCallId?: string }
    expect(call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    expect(call.toolCallId).toStartWith("call_")
    expect(call.toolCallId).not.toStartWith(BRIDGE_CALL_PREFIX)
    expect(isBridgeEmittedCallId(call.toolCallId ?? "")).toBe(false)
  })

  test("an ordinary turn without a fence emits no bridge note", async () => {
    // Grant disabled → no instruction block, no nonce — the fake answers
    // plainly and the finish must carry zero bridge annotation.
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, { log, journal: (entry) => journal.push(entry), bridge: false })

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(
      parts.some(
        (part) => part.type === "text-delta" && String((part as { delta?: unknown }).delta).includes("[bridge]"),
      ),
    ).toBe(false)
    expect(journal.some((entry) => entry.event === "bridge-unparsed" || entry.event === "bridge-refused")).toBe(false)
  })

  test("a fence that failed structurally after naming its capability journals the capability", async () => {
    // The post-parse `extra-field` failure carries the declared capability
    // into the bounded journal row so a dead-end turn names what it tried;
    // the visible note still names only the structural reason and remedy.
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({ extraField: true }) },
    })

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("")
    const notes = text.match(/\[bridge\][^\n]*/g) ?? []
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("[bridge] unparsed: extra-field — ")
    const unparsed = journal.filter((entry) => entry.event === "bridge-unparsed")
    expect(unparsed).toEqual([expect.objectContaining({ session: CHILD, reason: "extra-field", capability: "delegate" })])
    expect(unparsed.some((entry) => "nonce" in entry)).toBe(false)
  })
})

// REQ-NBR-30: honest ancestry for the depth walk — `links[id]` is the
// host's recorded parent, a roots member is the parentless root, anything
// else an unreadable record. Depth counts `parentID` hops to that root.
const lineage = (links: Readonly<Record<string, string>>, roots: readonly string[] = [PARENT]) =>
  async (sessionID: string): Promise<NativeSessionParentage> =>
    Object.hasOwn(links, sessionID)
      ? { kind: "child", parentID: links[sessionID]! }
      : roots.includes(sessionID)
        ? { kind: "root" }
        : { kind: "unknown", reason: `no host session record for ${sessionID}` }

const boundBridge = (store: MemoryStore, sessionID: string): Record<string, unknown> | undefined =>
  (store.data.get(`bindings/${sessionID}`) as { readonly bridge?: Record<string, unknown> } | undefined)?.bridge

const sentPromptTexts = (log: string): readonly string[] =>
  readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as {
      readonly direction?: string
      readonly msg?: { readonly method?: string; readonly params?: { readonly prompt?: readonly { readonly text?: string }[] } }
    })
    .filter((row) => row.direction === "in" && row.msg?.method === "session/prompt")
    .flatMap((row) => (row.msg?.params?.prompt ?? []).map((part) => part.text ?? ""))
    .filter((text) => text !== "")

const turnText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .filter((part) => part.type === "text-delta")
    .map((part) => (part as { delta: string }).delta)
    .join("")

describe("NBR-15 bounded bridge depth (REQ-NBR-30)", () => {
  test("a session one hop from root keeps its one active capability", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, sessionParentage: lineage({ [CHILD]: PARENT }) })
    await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    const bridge = boundBridge(store, CHILD)
    expect(bridge?.capabilities).toEqual(["delegate"])
    expect(bridge?.depth).toBe(1)
    // ACP-V2-01B: a new grant never mints the retired target or capability.
    expect(bridge?.allowedTargets).toContain("self")
    expect(bridge?.allowedTargets).not.toContain("child_status")
  })

  test("a session two host-parent hops from root mints no active capability, and the seeded block advertises none", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, { log, sessionParentage: lineage({ [CHILD]: MAIN, [MAIN]: PARENT }) })
    await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    const bridge = boundBridge(store, CHILD)
    expect(bridge?.capabilities).toEqual([])
    expect(bridge?.depth).toBe(2)
    const seeded = sentPromptTexts(log).find((text) => text.includes("## hivemind bridge"))
    expect(seeded).toContain("Capabilities: none")
    expect(seeded).not.toContain("delegate:")
    expect(seeded).not.toContain("child_status")
  })

  test("a delegate directive at the bound refuses depth-exceeded — visible, journaled, undispatched", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      sessionParentage: lineage({ [CHILD]: MAIN, [MAIN]: PARENT }),
    })
    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    const text = turnText(parts)
    expect(text).toContain("[bridge] refused: depth-exceeded — ")
    // REQ-NBR-29: the refused well-formed fence stays hidden behind the note.
    expect(text).not.toContain("```hivemind-bridge")
    expect(journal.filter((entry) => entry.event === "bridge-refused")).toEqual([
      expect.objectContaining({ session: CHILD, reason: "depth-exceeded" }),
    ])
  })

  test("a historical child_status directive refuses as retired — never an active capability", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      env: { FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({ capability: "child_status" }) },
      sessionParentage: lineage({ [CHILD]: MAIN, [MAIN]: PARENT }),
    })
    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    // The depth-bound grant carries no capability and ACP-V2-01B removed the
    // child-status transport: no tool call of any name exists, and the text
    // directive decodes only as the named retired refusal.
    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ bridge: { capabilities: [], depth: 2 } })
    expect(turnText(parts)).toContain("[bridge] unparsed: retired-capability — ")
    expect(journal.filter((entry) => entry.event === "bridge-unparsed")).toEqual([
      expect.objectContaining({ session: CHILD, reason: "retired-capability" }),
    ])
  })

  test("the bound is configurable — 1 binds sooner, 3 delegates at depth 2, 0 disables", async () => {
    const logTight = logPath()
    const storeTight = memoryStore()
    const tight = makeDriver(storeTight, {
      log: logTight,
      bridgeMaxDepth: 1,
      sessionParentage: lineage({ [CHILD]: PARENT }),
    })
    await collect((await tight.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(boundBridge(storeTight, CHILD)?.capabilities).toEqual([])

    const logLoose = logPath()
    const storeLoose = memoryStore()
    const loose = makeDriver(storeLoose, {
      log: logLoose,
      bridgeMaxDepth: 3,
      sessionParentage: lineage({ [CHILD]: MAIN, [MAIN]: PARENT }),
    })
    const looseParts = await collect((await loose.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(boundBridge(storeLoose, CHILD)?.capabilities).toContain("delegate")
    expect(looseParts.some((part) => part.type === "tool-call")).toBe(true)

    const logZero = logPath()
    const storeZero = memoryStore()
    const zero = makeDriver(storeZero, {
      log: logZero,
      bridgeMaxDepth: 0,
      sessionParentage: lineage({ [CHILD]: PARENT }),
    })
    await collect((await zero.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(boundBridge(storeZero, CHILD)?.capabilities).toEqual([])
  })

  test("a deeper session past the bound stays capability-free", async () => {
    const log = logPath()
    const store = memoryStore()
    const driver = makeDriver(store, {
      log,
      sessionParentage: lineage({ [GRAND]: CHILD, [CHILD]: MAIN, [MAIN]: PARENT }),
    })
    await collect((await driver.doStream(callOptions(GRAND, [userMsg("grandchild task")]))).stream)
    expect(boundBridge(store, GRAND)?.capabilities).toEqual([])
    expect(boundBridge(store, GRAND)?.depth).toBe(3)
  })

  test("a lineage read failure mints no active capability and journals the reason", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      sessionParentage: async (sessionID) =>
        sessionID === CHILD
          ? { kind: "child", parentID: PARENT }
          : { kind: "unknown", reason: "host session read refused" },
    })
    await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(boundBridge(store, CHILD)?.capabilities).toEqual([])
    expect(journal.filter((entry) => entry.event === "bridge-depth")).toEqual([
      expect.objectContaining({ session: CHILD, outcome: "delegate-omitted", reason: "host session read refused" }),
    ])
  })

  test("a parentage cycle fails closed instead of walking forever", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      sessionParentage: async (sessionID) =>
        sessionID === PARENT ? { kind: "child", parentID: CHILD } : { kind: "child", parentID: PARENT },
    })
    // Reaching the assertion at all is half the proof: the walk terminates.
    await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(boundBridge(store, CHILD)?.capabilities).toEqual([])
    expect(journal.filter((entry) => entry.event === "bridge-depth")).toHaveLength(1)
  })
})

// R1 repair pins: the binding re-read and the request-side admission share
// one grant decode (REQ-NBR-29/30), and the depth bound resolves per mint —
// never a driver-construction snapshot (REQ-NBR-30).
describe("bridge grant durability and the live depth bound", () => {
  const NONCE = "80cfe8dd-20e6-4112-8de8-07e05aabc7f9"
  const FOREIGN = "foreign-resumed"

  const resumedRecord = (bridge: Record<string, unknown>) => ({
    version: 1,
    childSessionID: CHILD,
    foreignSessionID: FOREIGN,
    turn: 1,
    phase: "sent",
    digest: "turn-digest",
    sentText: "the seeded first turn",
    bridge,
  })

  const liveIndex = (nonce: string) => ({
    owner: (candidate: string) => (candidate === nonce ? CHILD : undefined),
    consumed: () => false,
    consume: () => { },
  })

  const resolve = (bridge: unknown) =>
    resolveGrant({
      id: CHILD,
      foreignSessionID: FOREIGN,
      harness: "devin",
      record: bridge,
      nonce: NONCE,
      index: liveIndex(NONCE),
      now: 1_700_000_000_001,
    })

  test("a persisted grant re-read keeps its minted selection — the resumed binding still admits self", () => {
    // The two decode paths diverged: `readGrantRecord` carried `selection`,
    // `readSessionBindingDocument` dropped it, so a driver restart rebuilt a grant that
    // refused `self` as self-selection-unavailable even though the bound
    // catalog receipt had confirmed the selection at mint.
    const read = readSessionBindingDocument(
      resumedRecord({
        enabled: true,
        nonce: NONCE,
        allowedTargets: ["self", "child_status"],
        issuedAt: 1_700_000_000_000,
        seeded: true,
        selection: "devin-native/swe-2#max",
        capabilities: ["delegate", "child_status"],
        depth: 1,
      }),
    )
    if (read.kind !== "ok" || read.binding.kind !== "owned-trajectory") {
      throw new Error(`expected an ok owned-trajectory read, got ${read.kind}`)
    }
    expect(read.binding.bridge?.selection).toBe("devin-native/swe-2#max")
    const verdict = resolve(read.binding.bridge)
    if (verdict.kind !== "granted") throw new Error(`expected a granted verdict, got ${verdict.kind}`)
    expect(verdict.grant.selection).toBe("devin-native/swe-2#max")
    // The historical record's retired capability is dropped, its live one kept.
    expect(verdict.grant.capabilities).toEqual(["delegate"])
  })

  test("a pre-NBR-15 grant record without capabilities or depth keeps the one live capability", () => {
    // Compatibility boundary: mint-frozen means a record minted before the
    // fields existed is never recomputed under today's bound — the absent
    // capabilities field reads as the live set until the binding rebinds.
    const read = readSessionBindingDocument(
      resumedRecord({
        enabled: true,
        nonce: NONCE,
        allowedTargets: ["self", "child_status"],
        issuedAt: 1_700_000_000_000,
        seeded: true,
      }),
    )
    if (read.kind !== "ok" || read.binding.kind !== "owned-trajectory") {
      throw new Error(`expected an ok owned-trajectory read, got ${read.kind}`)
    }
    const verdict = resolve(read.binding.bridge)
    if (verdict.kind !== "granted") throw new Error(`expected a granted verdict, got ${verdict.kind}`)
    expect(verdict.grant.capabilities).toEqual(BRIDGE_CAPABILITIES)
    expect(verdict.grant.capabilities).toEqual(["delegate"])
  })

  test("the depth bound resolves at each grant mint — the next bind sees the new setting", async () => {
    // The driver option is a bound SOURCE, not a snapshot: the registration
    // wires a live resolver so a committed `bridge.maxDepth` write governs
    // the next delegation.
    const log = logPath()
    const store = memoryStore()
    let bound: number | undefined = 3
    const driver = makeDriver(store, {
      log,
      bridgeMaxDepth: () => bound,
      sessionParentage: lineage({ [CHILD]: MAIN, [GRAND]: MAIN, [MAIN]: PARENT }),
    })
    await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(boundBridge(store, CHILD)?.capabilities).toEqual(["delegate"])
    bound = 1
    await collect((await driver.doStream(callOptions(GRAND, [userMsg("grandchild task")]))).stream)
    expect(boundBridge(store, GRAND)?.capabilities).toEqual([])
  })

  test("an out-of-contract bound fails closed and the bridge-depth row names the option", async () => {
    const log = logPath()
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = makeDriver(store, {
      log,
      journal: (entry) => journal.push(entry),
      bridgeMaxDepth: 1.5,
      sessionParentage: lineage({ [CHILD]: PARENT }),
    })
    await collect((await driver.doStream(callOptions(CHILD, [userMsg("child task")]))).stream)
    expect(boundBridge(store, CHILD)?.capabilities).toEqual([])
    expect(journal.filter((entry) => entry.event === "bridge-depth")).toEqual([
      expect.objectContaining({ session: CHILD, outcome: "delegate-omitted", reason: "bridgeMaxDepth 1.5 is not an integer >= 0" }),
    ])
  })
})
