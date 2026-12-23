import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdtempSync } from "node:fs"
import plugin from "../index"
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { projectHistory, planSeed, NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { createNativeDelegationDriver, NATIVE_DELEGATION_KIND_HEADER } from "../src/opencode/provider-adapter"
import type { NativeDelegationDriver } from "../src/opencode/provider-adapter"
import { devinProfile } from "../src/harness-profile"
import { fakeEngineSpawn } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"
import { admitHostDouble } from "./support/plugin-host"

type Context = Parameters<typeof plugin.setup>[0]
type HookEvent = Parameters<Parameters<Context["session"]["hook"]>[1]>[0]

type StoredCall = { readonly op: "get" | "set" | "remove"; readonly key: string }

const hostDouble = (stored: Record<string, unknown>, listing: Record<string, unknown>[] = []) => {
  const hooks: Array<{ name: string; callback: (event: unknown) => void | Promise<void>; scope?: { providerID?: string } }> = []
  const storageCalls: StoredCall[] = []
  const kv = new Map(Object.entries(stored))
  const registration = { dispose: async () => {} }
  const context = {
    app: { version: "2.0.25" }, location: { directory: mkdtempSync(join(tmpdir(), "ncomp-")) }, options: {},
    storage: {
      get: async (key: string) => { storageCalls.push({ op: "get", key }); return kv.get(key) },
      set: async (key: string, value: unknown) => { storageCalls.push({ op: "set", key }); kv.set(key, value) },
      remove: async (key: string) => { storageCalls.push({ op: "remove", key }); kv.delete(key) },
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) => { callback({ get: () => ({ input: { type: "object" }, output: { type: "object" }, execute: async () => ({}) }), add: () => {} }); return registration },
      hook: async () => registration,
    },
    provider: { transform: async (callback: (editor: unknown) => void) => { callback({ get: () => undefined, add: () => {} }); return registration }, get: async () => ({ data: undefined }) },
    model: { list: async () => ({ data: [] }) },
    agent: {
      transform: async (callback: (editor: unknown) => void) => { callback({ get: () => undefined, update: (_id: string, mutate: (row: object) => void) => mutate({}) }); return registration },
      get: async () => ({ data: undefined }),
      list: async () => ({ data: [] }),
    },
    aisdk: { hook: async () => registration },
    command: {},
    session: {
      hook: async (name: string, callback: (event: unknown) => void | Promise<void>, scope?: { providerID?: string }) => { hooks.push({ name, callback, scope }); return registration },
      get: async () => { throw new Error("session not found") },
      // The durable context listing — what the host's session.context API
      // would return pre-fold. Mutating `listing` between calls mirrors the
      // fold: rows behind a completed barrier disappear.
      context: async () => listing,
    },
    event: { subscribe: ({ signal }: { signal: AbortSignal }) => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ done: true }), { once: true })) }) }) },
  } as unknown as Context
  admitHostDouble(context)
  return { context, hooks, storageCalls, kv, listing }
}

interface CompactionEvent {
  sessionID: string
  messages?: readonly unknown[]
  result?: { summary: string; metadata?: Record<string, unknown> }
}

const compactionEvent = (sessionID: string, providerID: string, agent = "devin-delegate"): CompactionEvent =>
  ({
    sessionID,
    agent,
    model: { providerID, id: "nd-delegate" },
    kind: "compaction",
    system: [],
    messages: [],
    options: {},
    tools: {},
    result: undefined,
  }) as CompactionEvent

// The host fires a scoped hook only when the resolved model's providerID
// matches; unscoped hooks fire for every provider. Reproduce that dispatch.
const fireCompaction = async (
  hooks: Array<{ name: string; callback: (event: unknown) => void | Promise<void>; scope?: { providerID?: string } }>,
  event: CompactionEvent,
  providerID: string,
) => {
  for (const hook of hooks.filter((hook) => hook.name === "compaction" && (hook.scope === undefined || hook.scope.providerID === providerID))) {
    await hook.callback(event)
  }
  return event
}

const binding = (over: Record<string, unknown>) => ({
  version: 1,
  childSessionID: "ses_child",
  foreignSessionID: "devin-foreign-1",
  turn: 2,
  phase: "acknowledged",
  digest: "d".repeat(64),
  foreignAck: { turn: 2, stopReason: "end_turn" },
  ...over,
})

test("bound+acknowledged child gets a supplied checkpoint with genuine provenance and zero foreign effects", async () => {
  const host = hostDouble({ "bindings/ses_child": binding({ sentText: "do not leak this prompt body" }) })
  const cleanup = await plugin.setup(host.context)
  // Setup-time reads (policy snapshot init, reconcile scans) are not the
  // compaction event's effects — count only what the event itself does.
  host.storageCalls.splice(0)
  try {
    const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
    const summary = event.result?.summary
    expect(summary).toBeDefined()
    expect(summary).toContain("ses_child")
    expect(summary).toContain("devin-foreign-1")
    expect(summary).toContain("2")
    expect(summary).toContain("acknowledged")
    expect(summary).toContain("end_turn")
    expect(event.result?.metadata?.source).toBe("native-delegation")
    // Privacy + bounds: no prompt text, no raw bodies, bounded size.
    expect(summary).not.toContain("do not leak this prompt body")
    expect(summary!.length).toBeLessThanOrEqual(1200)
    // Zero foreign effects and zero pendingCompaction KV writes on cold fold (BUG-9).
    expect(host.storageCalls.slice(0, 3)).toEqual([
      { op: "get", key: "root-bindings/ses_child" },
      { op: "get", key: "bindings/ses_child" },
      { op: "get", key: "pending-switch/ses_child" },
    ])
    expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
    // Continuity: the durable binding retains its identity and idempotent second fire skips redundant writes.
    const doc = host.kv.get("bindings/ses_child")
    const second = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
    expect(second.result?.summary).toBe(summary)
    expect(host.kv.get("bindings/ses_child")).toBe(doc)
  } finally { await cleanup?.() }
})

test("delivered-but-unacknowledged binding is checkpointed with honest ambiguity, no invented ack", async () => {
  for (const [phase, marker] of [["sent", "unconfirmed"], ["accepted", "unconfirmed"]] as const) {
    const host = hostDouble({ "bindings/ses_child": binding({ phase, foreignAck: null }) })
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result?.summary).toContain(marker)
      expect(event.result?.summary).not.toContain("end_turn")
      expect(event.result?.summary).toContain("devin-foreign-1")
    } finally { await cleanup?.() }
  }
})

test("bound-not-sent child is checkpointed without delivered turns", async () => {
  const host = hostDouble({ "bindings/ses_child": binding({ phase: "bound", turn: 0, digest: undefined, foreignAck: null }) })
  const cleanup = await plugin.setup(host.context)
  try {
    const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
    expect(event.result?.summary).toContain("bound")
    expect(event.result?.summary).toContain("0")
  } finally { await cleanup?.() }
})

test("a pre-existing event.result wins and is never read past — zero KV reads", async () => {
  const host = hostDouble({ "bindings/ses_child": binding({}) })
  const cleanup = await plugin.setup(host.context)
  host.storageCalls.splice(0)
  try {
    const event = compactionEvent("ses_child", "devin")
    event.result = { summary: "earlier hook's supplied summary" }
    await fireCompaction(host.hooks, event, "devin")
    expect(event.result).toEqual({ summary: "earlier hook's supplied summary" })
    expect(host.storageCalls).toEqual([])
  } finally { await cleanup?.() }
})

test("a schema-valid record under a different child's key is corrupt — result unset", async () => {
  const host = hostDouble({ "bindings/ses_child": binding({ childSessionID: "ses_other" }) })
  const cleanup = await plugin.setup(host.context)
  try {
    const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
    expect(event.result).toBeUndefined()
    expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
  } finally { await cleanup?.() }
})

test("hostile ids and wire-derived stopReason stay bounded, sanitized, explicitly truncated", async () => {
  const longForeign = `devin-${"f".repeat(2000)}\n\x00more`
  const host = hostDouble({
    "bindings/ses_child": binding({
      foreignSessionID: longForeign,
      foreignAck: { turn: 2, stopReason: `end_turn\n\x00${"s".repeat(500)}` },
    }),
  })
  const cleanup = await plugin.setup(host.context)
  try {
    const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
    const summary = event.result?.summary
    expect(summary).toBeDefined()
    expect(summary!.length).toBeLessThanOrEqual(1200)
    expect(summary).not.toContain("\x00")
    expect(summary).toContain("truncated")
    // Genuine identity preserved as the real prefix — never an invented full value.
    expect(summary).toContain(longForeign.slice(0, 100))
    expect(summary).not.toContain(longForeign)
  } finally { await cleanup?.() }
})

test("unbound or corrupt session leaves result unset and is honestly labelled by the read API", async () => {
  for (const stored of [{}, { "bindings/ses_child": { not: "a binding" } }]) {
    const host = hostDouble(stored)
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result).toBeUndefined()
      expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
    } finally { await cleanup?.() }
  }
})

test("other providers' compaction is untouched", async () => {
  const host = hostDouble({ "bindings/ses_child": binding({}) })
  const cleanup = await plugin.setup(host.context)
  host.storageCalls.splice(0)
  try {
    const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "anthropic"), "anthropic")
    expect(event.result).toBeUndefined()
    expect(host.storageCalls).toEqual([])
  } finally { await cleanup?.() }
})

// The historical `devin-native` spelling is read compatibility for stored
// values only — registration, dispatch and every scoped native hook answer to
// the canonical `devin` provider. Both controls run on the same fixture so the
// alias's silence can never pass for an unregistered plugin.
test("the historical devin-native alias drives neither the compaction nor the context hook", async () => {
  const host = hostDouble({ "bindings/ses_child": binding({}) })
  const cleanup = await plugin.setup(host.context)
  host.storageCalls.splice(0)
  try {
    const contextEvent = (providerID: string) => ({
      sessionID: "ses_child",
      agent: "devin-delegate",
      model: { providerID, id: "nd-delegate" },
      system: [],
      messages: [],
      options: {} as Record<string, unknown>,
    })
    const fireContext = async (providerID: string) => {
      const event = contextEvent(providerID)
      for (const hook of host.hooks.filter((hook) =>
        hook.name === "context" && (hook.scope === undefined || hook.scope.providerID === providerID))) {
        await hook.callback(event)
      }
      return event.options
    }

    const legacy = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin-native"), "devin-native")
    expect(legacy.result).toBeUndefined()
    expect(await fireContext("devin-native")).toEqual({})
    // No hook ran for the alias: not one KV probe or stamp was produced.
    expect(host.storageCalls).toEqual([])

    const canonical = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
    expect(canonical.result?.metadata?.source).toBe("native-delegation")
    expect((await fireContext("devin"))["nd-consumed"]).toBeDefined()
  } finally { await cleanup?.() }
})

test("the driver read API reports bound/unbound/corrupt without inventing an ack", async () => {
  const hostileAgent = `review\n\x00\x7f\u0085${"r".repeat(2000)}`
  const host = hostDouble({
    "bindings/ses_ack": binding({ childSessionID: "ses_ack" }),
    "bindings/ses_role": binding({
      childSessionID: "ses_role",
      roleDelivery: { agent: "review", digest: "e".repeat(64) },
    }),
    "bindings/ses_hostile_role": binding({
      childSessionID: "ses_hostile_role",
      roleDelivery: { agent: hostileAgent, digest: "e".repeat(64) },
      sentText: "PRIVATE TASK PROMPT",
      system: "PRIVATE SYSTEM TEXT",
      creationCatalog: { source: "session/new", model: "PRIVATE MODEL CLAIM", thinking: "PRIVATE THINKING CLAIM" },
    }),
    "bindings/ses_sent": binding({ childSessionID: "ses_sent", phase: "sent", foreignAck: null }),
    "bindings/ses_agy": binding({ childSessionID: "ses_agy", foreignSessionID: "agy-foreign-1", harness: "antigravity" }),
    "bindings/ses_corrupt": "garbage",
    "bindings/ses_mismatch": binding({ childSessionID: "ses_other" }),
  })
  const languages = new Map<string, LanguageModelV3>()
  const ctx = host.context as unknown as { aisdk: { hook: (n: string, cb: (e: { language?: LanguageModelV3 }) => void, scope?: { providerID?: string }) => Promise<unknown> } }
  ctx.aisdk.hook = async (_n, cb, scope) => { const e: { language?: LanguageModelV3 } = {}; cb(e); if (e.language !== undefined && scope?.providerID !== undefined) languages.set(scope.providerID, e.language); return { dispose: async () => {} } }
  const cleanup = await plugin.setup(host.context)
  const language = languages.get("devin")
  try {
    const driver = language as LanguageModelV3 & {
      childCheckpoint: (id: string) => Promise<{ kind: string; summary?: string }>
    }
    const ack = await driver.childCheckpoint("ses_ack")
    expect(ack.kind).toBe("bound")
    expect(ack.summary).toContain("end_turn")
    expect(ack.summary).not.toContain("retained role:")
    // MH-33: the checkpoint label names the bound Harness — the Devin
    // binding keeps its "Devin" label; a bound Antigravity child must name
    // Antigravity, never Devin.
    expect(ack.summary).toContain("Devin delegation checkpoint")
    const agyDriver = languages.get("antigravity") as typeof driver
    const agy = await agyDriver.childCheckpoint("ses_agy")
    expect(agy.kind).toBe("bound")
    expect(agy.summary).toContain("Antigravity delegation checkpoint")
    expect(agy.summary).not.toContain("Devin delegation checkpoint")
    const role = await driver.childCheckpoint("ses_role")
    expect(role.kind).toBe("bound")
    expect(role.summary).toContain("retained role: review")
    const hostile = await driver.childCheckpoint("ses_hostile_role")
    expect(hostile.kind).toBe("bound")
    expect(hostile.summary).toContain(`retained role: review${"r".repeat(114)}…[+1886 chars truncated]`)
    expect(hostile.summary!.length).toBeLessThanOrEqual(1200)
    expect(hostile.summary).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/)
    for (const privateText of ["PRIVATE TASK PROMPT", "PRIVATE SYSTEM TEXT", "PRIVATE MODEL CLAIM", "PRIVATE THINKING CLAIM", "e".repeat(64), "d".repeat(64)]) {
      expect(hostile.summary).not.toContain(privateText)
    }
    expect(hostile.summary).not.toContain(hostileAgent)
    const sent = await driver.childCheckpoint("ses_sent")
    expect(sent.kind).toBe("bound")
    expect(sent.summary).toContain("unconfirmed")
    expect(await driver.childCheckpoint("ses_missing")).toEqual({ kind: "unbound" })
    expect(await driver.childCheckpoint("ses_corrupt")).toMatchObject({ kind: "corrupt", key: "bindings/ses_corrupt" })
    expect(await driver.childCheckpoint("ses_mismatch")).toMatchObject({ kind: "corrupt", key: "bindings/ses_mismatch" })
  } finally { await cleanup?.() }
})

// ND-28 folded-input capture (REQ-NDEL-18): at compaction time the hook
// carries genuinely unconsumed durable `user` `msg_*` rows onto the
// completed barrier's metadata as `pendingInputs`. A pre-ND-28 binding —
// delivered turns and no durable cursor — keeps the bare checkpoint.
describe("folded-input capture", () => {
  const fresh = () => binding({ turn: 0, phase: "bound", digest: undefined, foreignAck: null })

  test("a bound child folds its unconsumed user rows into pendingInputs, consumed ids excluded", async () => {
    const host = hostDouble(
      { "bindings/ses_child": binding({ consumedInputs: ["msg_u1"] }) },
      [
        { id: "msg_u1", type: "user", text: "already delivered" },
        { id: "msg_u2", type: "user", text: "owed input" },
        { id: "msg_a1", type: "assistant", text: "mid reply" },
        { id: "msg_u3", type: "user", text: "second owed" },
      ],
    )
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result?.metadata).toEqual({
        source: "native-delegation",
        pendingInputs: [
          { id: "msg_u2", text: "owed input" },
          { id: "msg_u3", text: "second owed" },
        ],
      })
      // Cold fold writes zero pendingCompaction onto `bindings/ses_child` (BUG-9).
      expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
    } finally { await cleanup?.() }
  })

  test("nothing owed folds to the bare checkpoint — no pendingInputs key", async () => {
    const host = hostDouble({ "bindings/ses_child": fresh() }, [
      { id: "msg_a1", type: "assistant", text: "reply" },
    ])
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result?.metadata).toEqual({ source: "native-delegation", fold: "bare" })
    } finally { await cleanup?.() }
  })

  test("carry-forward: still-owed ids from the newest completed barrier lead the next envelope", async () => {
    const host = hostDouble(
      { "bindings/ses_child": binding({ consumedInputs: ["msg_u1"] }) },
      [
        { id: "msg_cp1", type: "compaction", status: "completed", summary: "S1", recent: "", metadata: { source: "native-delegation", pendingInputs: [{ id: "msg_u2", text: "u2" }, { id: "msg_u1", text: "already delivered" }] } },
        { id: "msg_u3", type: "user", text: "u3" },
      ],
    )
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      // msg_u1 already consumed — dropped from the carry; owed order first.
      expect(event.result?.metadata).toEqual({
        source: "native-delegation",
        pendingInputs: [
          { id: "msg_u2", text: "u2" },
          { id: "msg_u3", text: "u3" },
        ],
      })
    } finally { await cleanup?.() }
  })

  test("duplicate ids coalesce once on equal text and refuse on differing text", async () => {
    const equal = hostDouble(
      { "bindings/ses_child": binding({ consumedInputs: [] }) },
      [
        { id: "msg_cp1", type: "compaction", status: "completed", summary: "S1", recent: "", metadata: { source: "native-delegation", pendingInputs: [{ id: "msg_u2", text: "u2" }] } },
        { id: "msg_u2", type: "user", text: "u2" },
      ],
    )
    const cleanup = await plugin.setup(equal.context)
    try {
      const event = await fireCompaction(equal.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result?.metadata?.pendingInputs).toEqual([{ id: "msg_u2", text: "u2" }])
    } finally { await cleanup?.() }

    const differing = hostDouble(
      { "bindings/ses_child": binding({ consumedInputs: [] }) },
      [
        { id: "msg_cp1", type: "compaction", status: "completed", summary: "S1", recent: "", metadata: { source: "native-delegation", pendingInputs: [{ id: "msg_u2", text: "u2" }] } },
        { id: "msg_u2", type: "user", text: "u2 — tampered" },
      ],
    )
    const cleanup2 = await plugin.setup(differing.context)
    try {
      const event = await fireCompaction(differing.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result).toBeUndefined()
    } finally { await cleanup2?.() }
  })

  test("compaction-capture-shape-guard: sidecar-bearing user rows refuse the fold, payload retained, cursor untouched", async () => {
    for (const row of [
      { id: "msg_u2", type: "user", text: "see attached", files: [{ mime: "image/png", source: { type: "inline", data: "AAAA" } }] },
      { id: "msg_u2", type: "user", text: "use this skill", skills: [{ id: "review", text: "SKILL BODY" }] },
      { id: "msg_u2", type: "user", text: "use this skill", skills: [{ id: "review", text: "" }] },
      { id: "msg_u2", type: "user", text: "x", skills: "not-an-array" },
      { id: "msg_u2", type: "user", text: "x", files: { 0: {} } },
      { id: "msg_u2", type: "user", text: "x", agents: "not-an-array" },
      { id: "msg_u2", type: "user", text: "x", agents: [42] },
      // An empty-text row still projects a file body — the guard cannot
      // skip it before checking sidecars.
      { id: "msg_u2", type: "user", text: "", files: [{ mime: "text/plain", source: { type: "inline", data: "eA==" } }] },
      // Text without a canonical durable id cannot be tracked once-only.
      { type: "user", text: "no durable id" },
      { id: "user-1", type: "user", text: "noncanonical id" },
    ]) {
      const doc = fresh()
      const host = hostDouble({ "bindings/ses_child": doc }, [row])
      const cleanup = await plugin.setup(host.context)
      try {
        const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
        // No supplied result: the host's own path fails loudly for a
        // devin child, and nothing was ever marked consumed.
        expect(event.result).toBeUndefined()
        expect(host.kv.get("bindings/ses_child")).toBe(doc)
        expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
        // The durable user payload is still visible — a later non-folded
        // request can still stamp and deliver it.
        expect(host.listing).toContain(row)
      } finally { await cleanup?.() }
    }

    // Clean sidecars are not a refusal: empty `files`/`skills`/`agents`
    // arrays and skill entries without `text` fold the row's own `text`.
    const clean = hostDouble({ "bindings/ses_child": fresh() }, [
      { id: "msg_u2", type: "user", text: "clean", files: [], skills: [{ id: "review" }], agents: [] },
    ])
    const cleanup = await plugin.setup(clean.context)
    try {
      const event = await fireCompaction(clean.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result?.metadata?.pendingInputs).toEqual([{ id: "msg_u2", text: "clean" }])
    } finally { await cleanup?.() }
  })

  test("the composed envelope refuses overflow — a fresh capture over the limit withholds", async () => {
    const host = hostDouble(
      { "bindings/ses_child": fresh() },
      Array.from({ length: 65 }, (_, i) => ({ id: `msg_u${i}`, type: "user", text: `owed ${i}` })),
    )
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result).toBeUndefined()
    } finally { await cleanup?.() }
  })

  test("agents-only rows fold normally; malformed or oversized prior envelopes withhold the result", async () => {
    const agentsOnly = hostDouble({ "bindings/ses_child": fresh() }, [
      { id: "msg_u2", type: "user", text: "with agent mention", agents: [{ id: "devin" }] },
    ])
    const cleanup = await plugin.setup(agentsOnly.context)
    try {
      const event = await fireCompaction(agentsOnly.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result?.metadata?.pendingInputs).toEqual([{ id: "msg_u2", text: "with agent mention" }])
    } finally { await cleanup?.() }

    for (const metadata of [
      { source: "other-plugin", pendingInputs: [{ id: "msg_u2", text: "u2" }] },
      { pendingInputs: [{ id: "msg_u2", text: "u2" }] },
      { source: "native-delegation", pendingInputs: "not-an-array" },
      { source: "native-delegation", pendingInputs: [{ id: "msg_u2" }] },
      {
        source: "native-delegation",
        pendingInputs: Array.from({ length: 65 }, (_, i) => ({ id: `msg_x${i}`, text: "x" })),
      },
    ]) {
      const host = hostDouble({ "bindings/ses_child": fresh() }, [
        { id: "msg_cp1", type: "compaction", status: "completed", summary: "S1", recent: "", metadata },
        { id: "msg_u3", type: "user", text: "u3" },
      ])
      const cleanup2 = await plugin.setup(host.context)
      try {
        const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
        expect(event.result).toBeUndefined()
      } finally { await cleanup2?.() }
    }
  })

  test("a failed listing lookup withholds the checkpoint result", async () => {
    const host = hostDouble({ "bindings/ses_child": fresh() })
    ;(host.context.session as { context?: unknown }).context = async () => { throw new Error("listing unavailable") }
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result).toBeUndefined()
      expect(host.kv.get("bindings/ses_child")).toBeDefined()
    } finally { await cleanup?.() }
  })

  test("a legacy binding — delivered turns, no durable cursor — keeps the bare checkpoint", async () => {
    const host = hostDouble({ "bindings/ses_child": binding({}) }, [
      { id: "msg_u2", type: "user", text: "never folded for legacy" },
    ])
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result?.metadata).toEqual({ source: "native-delegation", fold: "bare" })
      expect(event.result?.metadata?.pendingInputs).toBeUndefined()
    } finally { await cleanup?.() }
  })

  test("unconsumed native background-result synthetics fold with kind:\"synthetic\" while ses_fsub... notices are skipped", async () => {
    const bgResult = '<background-result kind="subagent" sessionID="ses_rev2" agent="reviewer-2" state="completed">done</background-result>'
    const fsubNotice = '<background-result kind="subagent" sessionID="ses_fsub0123456789abcdef0123" state="completed">foreign done</background-result>'
    const host = hostDouble(
      { "bindings/ses_child": binding({ consumedInputs: ["msg_u1"] }) },
      [
        { id: "msg_u1", type: "user", text: "already delivered" },
        { id: "msg_bg1", type: "synthetic", text: bgResult, metadata: { source: "subagent", childID: "ses_rev2", agent: "reviewer-2", state: "completed" } },
        { id: "msg_fsub1", type: "synthetic", text: fsubNotice, metadata: { source: "subagent", childID: "ses_fsub0123456789abcdef0123", state: "completed" } },
        { id: "msg_fsub0123456789abcdef_done", type: "synthetic", text: "foreign done id", metadata: { source: "subagent", childID: "ses_other", state: "completed" } },
      ],
    )
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, compactionEvent("ses_child", "devin"), "devin")
      expect(event.result?.metadata).toEqual({
        source: "native-delegation",
        pendingInputs: [
          { id: "msg_bg1", text: bgResult, kind: "synthetic" },
        ],
      })
    } finally { await cleanup?.() }
  })
})

// NBR-06: the context hook stamps the verified ordered transcript
// (`nd-consumed.history`) alongside the fold rows. Completed compaction rows
// survive the projection as folded text; pre-barrier rows do not.
describe("NBR-06 context-hook transcript stamping", () => {
  const contextEvent = () => ({
    sessionID: "ses_child",
    agent: "devin-delegate",
    model: { providerID: "devin", id: "nd-delegate" },
    system: [],
    messages: [],
    options: {} as Record<string, unknown>,
  })
  const fireContext = async (host: ReturnType<typeof hostDouble>) => {
    const event = contextEvent()
    for (const hook of host.hooks.filter((hook) => hook.name === "context" && hook.scope?.providerID === "devin")) {
      await hook.callback(event)
    }
    return (event.options["nd-consumed"] as Record<string, unknown> | undefined)
  }

  test("the stamp's history carries post-barrier rows only — the completed barrier itself projects as folded text", async () => {
    const host = hostDouble({ "bindings/ses_child": { version: 1 } }, [
      { id: "msg_h1", type: "user", text: "folded behind the barrier" },
      { id: "msg_c1", type: "compaction", status: "completed", summary: "earlier work summary" },
      { id: "msg_h2", type: "user", text: "after the barrier" },
      { id: "msg_h3", type: "assistant", text: "answer after the barrier" },
    ])
    const cleanup = await plugin.setup(host.context)
    try {
      const stamp = await fireContext(host)
      expect(stamp?.history).toEqual([
        { id: "msg_c1", kind: "compaction", text: "earlier work summary" },
        { id: "msg_h2", kind: "user", text: "after the barrier" },
        { id: "msg_h3", kind: "assistant", text: "answer after the barrier" },
      ])
    } finally { await cleanup?.() }
  })

  test("an unbarriered verified listing projects every textual row in order", async () => {
    const host = hostDouble({ "bindings/ses_child": { version: 1 } }, [
      { id: "msg_u1", type: "user", text: "u1" },
      { id: "msg_a1", type: "assistant", text: "a1" },
      { id: "msg_u2", type: "user", text: "u2" },
    ])
    const cleanup = await plugin.setup(host.context)
    try {
      const stamp = await fireContext(host)
      expect(stamp?.history).toEqual([
        { id: "msg_u1", kind: "user", text: "u1" },
        { id: "msg_a1", kind: "assistant", text: "a1" },
        { id: "msg_u2", kind: "user", text: "u2" },
      ])
    } finally { await cleanup?.() }
  })

  test("a running compaction, unknown row type, or sidecar-bearing user row invalidates the whole history projection", async () => {
    for (const bad of [
      [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_c1", type: "compaction", status: "running" }],
      [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_x", type: "synthetic", text: "injected" }],
      [{ id: "msg_u1", type: "user", text: "u1", files: [{ path: "/tmp/f" }] }],
    ]) {
      const host = hostDouble({ "bindings/ses_child": { version: 1 } }, bad)
      const cleanup = await plugin.setup(host.context)
      try {
        const stamp = await fireContext(host)
        expect(stamp?.history).toBe("invalid")
      } finally { await cleanup?.() }
    }
  })
})

// ND-36 portable context fold (REQ-NDEL-23, ADR-009): a fulfilled compaction
// carries a bounded model-facing summary plus the durable verbatim transcript
// of the visible native window — bound and unbound alike, zero model calls,
// zero foreign turns. `projectHistory` re-exposes the fold to `planSeed`, and
// a leftover kind:"compaction" stream that arrives with no supplied result
// hits an explicit driver fence instead of an empty auxiliary answer.
//
// Fixtures use the host's own lowered wire shapes: `messages` entries are the
// to-llm Message rows (`role` + part-array `content`, durable `msg_*` ids);
// the lowered compaction barrier is the `<conversation-checkpoint>` text row
// with `<summary>`/`<recent-context>` tags; durable barrier rows carry
// `metadata.keepID` with the rebuilt tail under `metadata.recent`.
describe("ND-36 portable context fold", () => {
  const userRow = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] })
  const assistantRow = (id: string, text: string) => ({ id, role: "assistant", content: [{ type: "text", text }] })
  const mediaRow = (id: string, name: string) => ({
    id, role: "user",
    content: [
      { type: "media", media: { source: { type: "base64", data: "AAAA", mediaType: "image/png" } }, filename: name },
      { type: "text", text: "what is in this file" },
    ],
  })
  const toolCall = (id: string, name: string, input: unknown) => ({ type: "tool-call", id, name, input })
  const toolResult = (id: string, name: string, value: unknown) => ({ type: "tool-result", id, name, result: { type: "json", value } })
  const assistantWithTools = (id: string) => ({
    id, role: "assistant",
    content: [{ type: "reasoning", text: "thinking about the fix" }, toolCall("call_1", "read", { file: "a.ts" }), { type: "text", text: "I will read a.ts" }],
  })
  const toolRow = (id: string) => ({ id, role: "tool", content: [toolResult("call_1", "read", { lines: 42 })] })
  // The host's own lowered checkpoint row — one user-role message whose single
  // text part is the <conversation-checkpoint> blob.
  const checkpointRow = (id: string, summary: string, recent?: string) => ({
    id, role: "user",
    content: [{
      type: "text",
      text: `<conversation-checkpoint>\n<summary>\n${summary}\n</summary>${recent === undefined ? "" : `\n<recent-context>\n${recent}\n</recent-context>`}\n</conversation-checkpoint>`,
    }],
  })
  const eventWith = (sessionID: string, messages: readonly unknown[]): CompactionEvent =>
    ({ ...compactionEvent(sessionID, "devin"), messages })
  // The durable fold transcript is a string when the barrier is ours — the
  // test fails loudly here rather than smuggling an unchecked cast.
  const transcriptOf = (result: CompactionEvent["result"]): string => {
    const transcript = result?.metadata?.["transcript"]
    if (typeof transcript !== "string" || transcript === "") throw new Error("expected a fold transcript on the result")
    return transcript
  }
  // The durable barrier row the host persists for a supplied result: keepID
  // marked, the rebuilt tail injected under metadata.recent (host `withRecentText`).
  const durableBarrier = (id: string, result: { summary: string; metadata?: Record<string, unknown> }, keepID: string, recent: string) => ({
    id, type: "compaction", status: "completed", summary: result.summary,
    metadata: { ...result.metadata, keepID, recent },
  })

  test("compaction-fold-fulfill: bound child folds the window — provenance kept, transcript verbatim, zero foreign effects", async () => {
    const host = hostDouble({ "bindings/ses_child": binding({ sentText: "PRIVATE PROMPT BODY", consumedInputs: ["msg_u1"] }) }, [
      { id: "msg_u1", type: "user", text: "first goal" },
      { id: "msg_u2", type: "user", text: "owed input" },
    ])
    const cleanup = await plugin.setup(host.context)
    host.storageCalls.splice(0)
    try {
      const event = await fireCompaction(host.hooks, eventWith("ses_child", [
        userRow("msg_u1", "first goal"),
        assistantWithTools("msg_a1"),
        toolRow("msg_t1"),
        mediaRow("msg_u2", "chart.png"),
      ]), "devin")
      const metadata = event.result?.metadata
      expect(metadata?.source).toBe("native-delegation")
      expect(metadata?.fold).toBe("bound")
      // Bound leg keeps REQ-NDEL-09 provenance and the pendingInputs capture.
      expect(event.result?.summary).toContain("ses_child")
      expect(event.result?.summary).toContain("devin-foreign-1")
      expect(metadata?.pendingInputs).toEqual([{ id: "msg_u2", text: "owed input" }])
      const transcript = transcriptOf(event.result)
      expect(typeof transcript).toBe("string")
      for (const piece of ["first goal", "thinking about the fix", "I will read a.ts", "call_1", "read", "chart.png", "what is in this file"]) {
        expect(transcript).toContain(piece)
      }
      // Verbatim, bounded, private: the binding's prompt text never folds,
      // the summary stays inside its bound, media bytes never serialize.
      expect(transcript).not.toContain("AAAA")
      expect(event.result!.summary.length).toBeLessThanOrEqual(4096)
      expect(event.result?.summary).not.toContain("PRIVATE PROMPT BODY")
      expect(transcript).not.toContain("PRIVATE PROMPT BODY")
      // Zero model calls, zero foreign turns, and zero pendingCompaction writes (BUG-9).
      expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
    } finally { await cleanup?.() }
  })

  test("compaction-fold-fulfill: bound antigravity child folds locally with zero foreign turns and Antigravity checkpoint provenance", async () => {
    const host = hostDouble(
      {
        "bindings/ses_agy": binding({
          childSessionID: "ses_agy",
          foreignSessionID: "agy-foreign-1",
          harness: "antigravity",
          sentText: "PRIVATE AGY PROMPT",
          consumedInputs: ["msg_u1"],
        }),
      },
      [
        { id: "msg_u1", type: "user", text: "first agy goal" },
        { id: "msg_u2", type: "user", text: "owed agy input" },
      ],
    )
    const cleanup = await plugin.setup(host.context)
    host.storageCalls.splice(0)
    try {
      const event = await fireCompaction(
        host.hooks,
        {
          ...compactionEvent("ses_agy", "antigravity", "antigravity-delegate"),
          messages: [
            userRow("msg_u1", "first agy goal"),
            assistantWithTools("msg_a1"),
            toolRow("msg_t1"),
            userRow("msg_u2", "owed agy input"),
          ],
        },
        "antigravity",
      )
      const metadata = event.result?.metadata
      expect(metadata?.source).toBe("native-delegation")
      expect(metadata?.fold).toBe("bound")
      expect(event.result?.summary).toContain("Antigravity delegation checkpoint")
      expect(event.result?.summary).not.toContain("Devin delegation checkpoint")
      expect(event.result?.summary).toContain("ses_agy")
      expect(event.result?.summary).toContain("agy-foreign-1")
      expect(metadata?.pendingInputs).toEqual([{ id: "msg_u2", text: "owed agy input" }])
      const transcript = transcriptOf(event.result)
      expect(transcript).toContain("first agy goal")
      expect(transcript).toContain("owed agy input")
      expect(transcript).not.toContain("PRIVATE AGY PROMPT")
      expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
    } finally { await cleanup?.() }
  })

  test("compaction-fold-fulfill: unbound child folds with an honest label and no invented provenance", async () => {
    const host = hostDouble({}, [])
    const cleanup = await plugin.setup(host.context)
    host.storageCalls.splice(0)
    try {
      const event = await fireCompaction(host.hooks, eventWith("ses_solo", [
        userRow("msg_u1", "the user's first goal"),
        assistantRow("msg_a1", "the latest progress report"),
      ]), "devin")
      const metadata = event.result?.metadata
      expect(metadata?.source).toBe("native-delegation")
      expect(metadata?.fold).toBe("unbound")
      const transcript = transcriptOf(event.result)
      expect(transcript).toContain("the user's first goal")
      expect(transcript).toContain("the latest progress report")
      // The unbound summary names what it is — never a borrowed bound
      // provenance claim (no foreign session was ever bound here).
      expect(event.result?.summary).toContain("unbound")
      expect(event.result?.summary).not.toContain("devin-foreign-1")
      expect(metadata?.pendingInputs).toBeUndefined()
      expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
    } finally { await cleanup?.() }
  })

  test("fold-chaining: the second fold carries forward the prior compact summary linearly without re-nesting the first transcript verbatim (ADR-020)", async () => {
    const first = hostDouble({}, [])
    const cleanup = await plugin.setup(first.context)
    try {
      const fold1 = await fireCompaction(first.hooks, eventWith("ses_solo", [
        userRow("msg_u1", "tail-question one"),
        assistantRow("msg_a1", "answer one"),
      ]), "devin")
      const t1 = transcriptOf(fold1.result)
      const s1 = fold1.result?.summary
      if (typeof s1 !== "string") throw new Error("expected a fold summary")
      expect(t1).toContain("tail-question one")

      // Host shape for the second compaction: the durable listing holds the
      // completed barrier; the lowered window is the checkpoint row (summary +
      // host-rebuilt recent tail) plus the new rows.
      const second = hostDouble({}, [
        durableBarrier("msg_c1", { summary: s1, metadata: fold1.result?.metadata }, "msg_a1", "tail-question one\nanswer one"),
        { id: "msg_u2", type: "user", text: "second window question" },
      ])
      const cleanup2 = await plugin.setup(second.context)
      try {
        const fold2 = await fireCompaction(second.hooks, eventWith("ses_solo", [
          checkpointRow("msg_c1", s1, "tail-question one\nanswer one"),
          userRow("msg_u2", "second window question"),
          assistantRow("msg_a2", "second window answer"),
        ]), "devin")
        const t2 = transcriptOf(fold2.result)
        // ADR-020 bounded linear chain: carry forward the prior compact summary
        // and this window's rows without verbatim prior-transcript re-nesting.
        expect(t2.startsWith(t1)).toBe(false)
        expect(t2).toContain("second window question")
        expect(t2).toContain("second window answer")
        expect(t2).toContain(s1)
        // The prior fold barrier's rebuilt tail must not re-expand on top of
        // the carried-forward compact summary.
        expect(t2).not.toContain("<recent-context>")
        expect(t2).not.toContain("tail-question one\nanswer one")
      } finally { await cleanup2?.() }
    } finally { await cleanup?.() }
  })

  test("fold-chaining: a legacy (transcript-less) prior barrier keeps its re-expanded recent exactly once", async () => {
    const host = hostDouble({}, [
      { id: "msg_c0", type: "compaction", status: "completed", summary: "model-summarized history", metadata: { keepID: "msg_k", recent: "legacy tail row" } },
      { id: "msg_u2", type: "user", text: "new question" },
    ])
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, eventWith("ses_solo", [
        checkpointRow("msg_c0", "model-summarized history", "legacy tail row"),
        userRow("msg_u2", "new question"),
      ]), "devin")
      const transcript = transcriptOf(event.result)
      // No prior transcript exists — the recent text is the only surviving
      // copy of those rows and must be preserved verbatim inside the fold.
      expect(transcript).toContain("legacy tail row")
      expect(transcript).toContain("model-summarized history")
      expect(transcript).toContain("new question")
    } finally { await cleanup?.() }
  })

  test("first-writer: an earlier hook's supplied result stands — the fold never overwrites or double-writes", async () => {
    for (const stored of [{}, { "bindings/ses_child": binding({}) }]) {
      const host = hostDouble(stored, [])
      const cleanup = await plugin.setup(host.context)
      host.storageCalls.splice(0)
      try {
        const event = eventWith("ses_child", [userRow("msg_u1", "visible")])
        event.result = { summary: "earlier hook's supplied summary" }
        await fireCompaction(host.hooks, event, "devin")
        expect(event.result).toEqual({ summary: "earlier hook's supplied summary" })
        expect(host.storageCalls).toEqual([])
      } finally { await cleanup?.() }
    }
  })

  test("degenerate windows: bound keeps the bare checkpoint, unbound withholds loudly", async () => {
    // Bound: delivered turns but nothing foldable in the window — today's
    // bare/envelope checkpoint stands, no transcript is fabricated.
    const bound = hostDouble({ "bindings/ses_child": binding({ consumedInputs: [] }) }, [
      { id: "msg_u1", type: "user", text: "owed" },
    ])
    const cleanup = await plugin.setup(bound.context)
    try {
      const event = await fireCompaction(bound.hooks, eventWith("ses_child", []), "devin")
      expect(event.result?.summary).toContain("ses_child")
      expect(event.result?.metadata).toEqual({
        source: "native-delegation",
        pendingInputs: [{ id: "msg_u1", text: "owed" }],
      })
      expect(event.result?.metadata?.transcript).toBeUndefined()
      expect(event.result?.metadata?.fold).toBeUndefined()
    } finally { await cleanup?.() }

    // Unbound: an empty or tool-only window has nothing truthfully foldable —
    // result stays unset so the host's own path fails loudly.
    for (const messages of [
      [] as readonly unknown[],
      [toolRow("msg_t1")],
      [assistantRow("msg_a1", "")],
    ]) {
      const host = hostDouble({}, [])
      const cleanup2 = await plugin.setup(host.context)
      try {
        const event = await fireCompaction(host.hooks, eventWith("ses_solo", messages), "devin")
        expect(event.result).toBeUndefined()
      } finally { await cleanup2?.() }
    }
  })

  test("a durable-read failure withholds the unbound fold only when a prior checkpoint row is visible", async () => {
    for (const messages of [
      [userRow("msg_u1", "no checkpoint row — folds freely")],
      [checkpointRow("msg_c9", "prior barrier summary", "tail"), userRow("msg_u1", "new")],
    ]) {
      const host = hostDouble({}, [])
      ;(host.context.session as { context?: unknown }).context = async () => { throw new Error("listing unavailable") }
      const cleanup = await plugin.setup(host.context)
      try {
        const event = await fireCompaction(host.hooks, eventWith("ses_solo", messages), "devin")
        const chained = messages.length === 2
        expect(event.result === undefined).toBe(chained)
      } finally { await cleanup?.() }
    }
  })

  test("single-counted-tail: projectHistory drops metadata.recent when the fold transcript carries those rows", async () => {
    const transcript = "## native context fold — unbound · Devin · ses_solo\n\n### user msg_u1\nkept-tail question\n\n### assistant msg_a1\nnewest progress"
    const rows = projectHistory([
      {
        id: "msg_c1", type: "compaction", status: "completed",
        summary: "bounded fold summary",
        metadata: { source: "native-delegation", fold: "unbound", transcript, keepID: "msg_a1", recent: "kept-tail question\nnewest progress" },
      },
      { id: "msg_u2", type: "user", text: "after the barrier" },
    ])
    expect(rows).toEqual([
      { id: "msg_c1", kind: "compaction", text: `bounded fold summary\n\n${transcript}` },
      { id: "msg_u2", kind: "user", text: "after the barrier" },
    ])
    // The transcript already contains the kept tail — projecting recent on top
    // would double-count it.
    expect((rows as readonly { text: string }[])[0]!.text.split("kept-tail question").length - 1).toBe(1)
    // A fold marker without a usable transcript falls through to the normal
    // summary + recent projection — real text is never dropped to summary-only.
    for (const transcript2 of [undefined, "", 42] as const) {
      const degraded = projectHistory([
        {
          id: "msg_c1", type: "compaction", status: "completed",
          summary: "bounded fold summary",
          metadata: { source: "native-delegation", fold: "unbound", ...(transcript2 === undefined ? {} : { transcript: transcript2 }), recent: "kept tail" },
        },
      ])
      expect(degraded).toEqual([{ id: "msg_c1", kind: "compaction", text: "bounded fold summary\n\nkept tail" }])
    }
    // A fold-less native-delegation barrier stays bookkeeping — never a row.
    expect(projectHistory([
      { id: "msg_c0", type: "compaction", status: "completed", summary: "provenance", metadata: { source: "native-delegation", pendingInputs: [] } },
      { id: "msg_u1", type: "user", text: "survives" },
    ])).toEqual([{ id: "msg_u1", kind: "user", text: "survives" }])
  })

  test("goal-preserving-summary: earliest goal and newest progress survive the bound", async () => {
    const goal = `THE GOAL: ${"g".repeat(2000)}`
    const filler = Array.from({ length: 40 }, (_, i) => userRow(`msg_f${i}`, `filler request ${i} ${"x".repeat(300)}`))
    const host = hostDouble({}, [])
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, eventWith("ses_solo", [
        userRow("msg_u1", goal),
        ...filler,
        assistantRow("msg_a9", "NEWEST PROGRESS: finished the migration"),
      ]), "devin")
      const summary = event.result!.summary
      expect(summary.length).toBeLessThanOrEqual(4096)
      expect(summary).toContain("THE GOAL:")
      expect(summary).toContain("NEWEST PROGRESS: finished the migration")
      expect(summary).toContain("truncated")
      // The full verbatim window lives in the transcript — the summary is a
      // bounded view over it, never the only copy.
      const transcript = transcriptOf(event.result)
      expect(transcript).toContain(`filler request 39`)
      expect(transcript.length).toBeGreaterThan(summary.length)
    } finally { await cleanup?.() }
  })

  test("hook → barrier → projectHistory → planSeed: the fold seeds a fresh trajectory losslessly", async () => {
    const host = hostDouble({}, [])
    const cleanup = await plugin.setup(host.context)
    try {
      const fold = await fireCompaction(host.hooks, eventWith("ses_solo", [
        userRow("msg_u1", "the original goal"),
        assistantRow("msg_a1", "progress so far"),
      ]), "devin")
      if (fold.result === undefined) throw new Error("expected a fold result")
      const barrier = durableBarrier("msg_c1", fold.result, "msg_a1", "the original goal\nprogress so far")
      const projected = projectHistory([barrier, { id: "msg_u2", type: "user", text: "still owed" }])
      expect(projected).not.toBe("invalid")
      if (projected === "invalid") throw new Error("expected a valid projection")
      const rows = projected
      expect(rows[0]!.text).toContain("the original goal")
      expect(rows[0]!.text).toContain("progress so far")
      // planSeed consumes the projection directly — the fold row enters the
      // transcript section verbatim and still-owed rows stay pending.
      const plan = planSeed({
        stamp: { v: 1, rows: [], system: [], role: { agent: "devin-delegate", system: "", updates: [] }, history: projected },
        prompt: [],
        priorCursor: [],
        requireHistory: true,
      })
      expect(plan.kind).toBe("deliver")
      if (plan.kind !== "deliver") throw new Error("seed refused")
      expect(plan.text).toContain("the original goal")
      expect(plan.text).toContain("still owed")
      expect(plan.consumedInputs).toEqual(["msg_c1", "msg_u2"])
    } finally { await cleanup?.() }
  })

  test("an oversized fold seed pauses explicitly before any foreign effect", async () => {
    const store = new Map<string, unknown>()
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: process.cwd(),
      storage: {
        get: async (key: string) => store.get(key),
        set: async (key: string, value: unknown) => { store.set(key, value) },
        remove: async (key: string) => { store.delete(key) },
      },
      sessionParentage: verifiedChildParentage(),
      creationPolicy: { contextLimits: { "nd-delegate": 8 } },
      spawnEngine: fakeEngineSpawn({ env: {} }),
    })
    try {
      // A bound child whose verified history is one giant fold row — the seed
      // estimate exceeds the configured bound and the driver pauses rather
      // than auto-summarizing or discarding the goal text.
      const transcript = "## fold\n\n### user msg_u1\n" + "g".repeat(4096)
      const projected = projectHistory([
        { id: "msg_c1", type: "compaction", status: "completed", summary: "fold", metadata: { source: "native-delegation", fold: "bound", transcript } },
      ])
      const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "continue" }] }]
      const sim = simulatedNativeIds("devin")
      const stamp = sim.stamp(prompt, { ids: ["msg_u9"] })
      const parts: LanguageModelV3StreamPart[] = []
      const reader = (await driver.doStream({
        prompt,
        headers: { "x-opencode-session-id": "ses_bound", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: { "devin": { [NATIVE_CONSUMED_KEY]: { ...stamp, history: projected } } },
      } as LanguageModelV3CallOptions)).stream.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        parts.push(value)
      }
      const errors = parts.flatMap((part) => part.type === "error" ? [String(part.error instanceof Error ? part.error.message : part.error)] : [])
      expect(errors.join("\n")).toContain("paused")
      expect(store.get("bindings/ses_bound")).toBeUndefined()
    } finally { await driver.close().catch(() => {}) }
  })

  test("the driver fences a leftover kind:compaction stream that arrives with no supplied result", async () => {
    const store = new Map<string, unknown>()
    for (const [sessionID, bindingRow, expectation] of [
      ["ses_unbound", undefined, "unbound"],
      ["ses_bound", binding({ childSessionID: "ses_bound", consumedInputs: [] }), "durable context unavailable"],
    ] as const) {
      if (bindingRow !== undefined) store.set(`bindings/${sessionID}`, bindingRow)
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: process.cwd(),
        storage: {
          get: async (key: string) => store.get(key),
          set: async (key: string, value: unknown) => { store.set(key, value) },
          remove: async (key: string) => { store.delete(key) },
        },
        sessionParentage: verifiedChildParentage(),
        spawnEngine: fakeEngineSpawn({ env: {} }),
      })
      try {
        const parts: LanguageModelV3StreamPart[] = []
        const reader = (await driver.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "x" }] }],
          headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "compaction" },
        } as LanguageModelV3CallOptions)).stream.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          parts.push(value)
        }
        const errors = parts.flatMap((part) => part.type === "error" ? [String(part.error instanceof Error ? part.error.message : part.error)] : [])
        const text = errors.join("\n")
        expect(text).toContain("compaction")
        expect(text).toContain(sessionID)
        expect(text).toContain(expectation)
      } finally { await driver.close().catch(() => {}) }
    }
  })

  test("fold-chaining: a foreign barrier's transcript key is never re-supplied — its checkpoint row stays whole", async () => {
    // A barrier this plugin did not author may carry a `transcript` key —
    // re-supplying it would claim a verbatim chain we cannot vouch for. The
    // checkpoint row serializes verbatim instead, exactly once.
    const host = hostDouble({}, [
      {
        id: "msg_c0", type: "compaction", status: "completed", summary: "foreign summary",
        metadata: { source: "other-plugin", fold: "foreign", transcript: "FOREIGN-TRANSCRIPT-MARKER", keepID: "msg_k", recent: "foreign tail" },
      },
      { id: "msg_u2", type: "user", text: "new question" },
    ])
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, eventWith("ses_solo", [
        checkpointRow("msg_c0", "foreign summary", "foreign tail"),
        userRow("msg_u2", "new question"),
      ]), "devin")
      const transcript = transcriptOf(event.result)
      expect(transcript).not.toContain("FOREIGN-TRANSCRIPT-MARKER")
      expect(transcript).toContain("foreign summary")
      expect(transcript).toContain("foreign tail")
      expect(transcript).toContain("new question")
    } finally { await cleanup?.() }
  })

  test("legacy bound — delivered turns, no cursor — still folds the window with provenance, never an envelope", async () => {
    const host = hostDouble({ "bindings/ses_child": binding({}) }, [
      { id: "msg_u9", type: "user", text: "cannot fold without a cursor" },
    ])
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, eventWith("ses_child", [
        userRow("msg_u1", "legacy goal"),
        assistantRow("msg_a1", "legacy progress"),
      ]), "devin")
      expect(event.result?.metadata?.fold).toBe("bound")
      expect(event.result?.summary).toContain("devin-foreign-1")
      const transcript = transcriptOf(event.result)
      expect(transcript).toContain("legacy goal")
      expect(transcript).toContain("legacy progress")
      expect(event.result?.metadata?.pendingInputs).toBeUndefined()
    } finally { await cleanup?.() }

    // A prior barrier whose chain cannot be verified (durable read failed)
    // keeps the bare checkpoint — a bound degenerate, never a fold claim.
    const broken = hostDouble({ "bindings/ses_child": binding({}) })
    ;(broken.context.session as { context?: unknown }).context = async () => { throw new Error("listing unavailable") }
    const cleanup2 = await plugin.setup(broken.context)
    try {
      const event = await fireCompaction(broken.hooks, eventWith("ses_child", [
        checkpointRow("msg_c0", "prior", "tail"),
        userRow("msg_u1", "new"),
      ]), "devin")
      expect(event.result?.metadata).toEqual({ source: "native-delegation" })
      expect(event.result?.summary).toContain("ses_child")
    } finally { await cleanup2?.() }
  })

  test("system effort rows and binary media fold with their identity preserved", async () => {
    const host = hostDouble({}, [])
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, eventWith("ses_solo", [
        userRow("msg_u1", "switch to the fast model"),
        { role: "system", content: [{ type: "effort", previous: "low", effort: "high" }] },
        mediaRow("msg_u2", "chart.png"),
        assistantRow("msg_a1", "acknowledged"),
      ]), "devin")
      const transcript = transcriptOf(event.result)
      expect(transcript).toContain("[effort low→high]")
      expect(transcript).toContain("chart.png (image/png)")
      expect(transcript).toContain("switch to the fast model")
      expect(transcript).toContain("acknowledged")
    } finally { await cleanup?.() }
  })

  test("a multi-part user row that merely starts with the checkpoint literal keeps its media — it is not the barrier", async () => {
    const host = hostDouble({}, [])
    const cleanup = await plugin.setup(host.context)
    try {
      const event = await fireCompaction(host.hooks, eventWith("ses_solo", [
        {
          id: "msg_u1", role: "user",
          content: [
            { type: "text", text: "<conversation-checkpoint>\npasted for reference\n</conversation-checkpoint>" },
            { type: "media", media: { source: { type: "base64", data: "AAAA", mediaType: "image/png" } }, filename: "ref.png" },
          ],
        },
        assistantRow("msg_a1", "noted"),
      ]), "devin")
      const transcript = transcriptOf(event.result)
      // The pasted text stays a user row — classified as `### user`, media ref
      // preserved — never re-headed as a barrier or stripped of its parts.
      expect(transcript).toContain("### user msg_u1")
      expect(transcript).toContain("ref.png (image/png)")
      expect(transcript).not.toContain("### compaction")
    } finally { await cleanup?.() }
  })

  test("degenerate-window: a row the fold cannot represent withholds the whole result — never a partial transcript", async () => {
    const host = hostDouble({}, [])
    const cleanup = await plugin.setup(host.context)
    try {
      // A native assistant compaction part is provider state, not text the fold
      // can carry. Representing the rest and dropping this row would silently
      // lose window content, so the whole fold must withhold instead.
      const event = await fireCompaction(host.hooks, eventWith("ses_solo", [
        userRow("msg_u1", "goal"),
        { id: "msg_a1", role: "assistant", content: [{ type: "compaction", provider: "devin", text: "native blob" }] },
      ]), "devin")
      expect(event.result).toBeUndefined()
      // The same window without that row folds: the withhold is caused by the
      // unrepresentable row, not by the fixture or the session.
      const control = await fireCompaction(host.hooks, eventWith("ses_solo", [
        userRow("msg_u1", "goal"),
        assistantRow("msg_a1", "progress"),
      ]), "devin")
      expect(control.result?.metadata?.["fold"]).toBe("unbound")
      expect(host.storageCalls.filter((c) => c.op !== "get")).toEqual([])
    } finally { await cleanup?.() }
  })
})
