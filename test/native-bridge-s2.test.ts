import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { BRIDGE_FENCE } from "../src/opencode/bridge/directive"
import {
  BRIDGE_FOREIGN_TOOL,
  admit,
  createBridgePending,
  isBridgeOwnedTool,
  planTurnEmit,
  type BridgeCatalog,
  type BridgeNonceIndex,
  type BridgePending,
} from "../src/opencode/bridge/request"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { devinProfile } from "../src/harness-profile"
import { planDelivery, readBridgeResults } from "../src/opencode/native-inputs"
import { fakeEngineSpawn } from "./support/engine"
import { nativeProviderOptionsNative, splitDelivery } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

const fence = (body: unknown): string => `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify(body)}\n\`\`\``

const catalog = (): BridgeCatalog => ({
  profiles: [
    { id: "devin", provider: "devin-native", internalAgent: "devin-delegate", modelFamilies: [] },
    { id: "antigravity", provider: "antigravity-native", internalAgent: "antigravity-delegate", modelFamilies: [] },
    { id: "claude-acp", provider: "claude-acp", internalAgent: "claude-acp-delegate", modelFamilies: [] },
  ] as unknown as BridgeCatalog["profiles"],
  agents: [{ id: "researcher", mode: "subagent" }],
  models: [{ providerID: "anthropic", id: "claude-sonnet-4", enabled: true }],
  tools: [
    { name: BRIDGE_FOREIGN_TOOL, input: {} },
  ],
})

const index = (owners: Record<string, string> = { N1: "ses_parent", N2: "ses_parent" }, consumed: string[] = []): BridgeNonceIndex => ({
  owner: (nonce) => owners[nonce],
  consumed: (nonce) => consumed.includes(nonce),
  consume: () => {},
})

const grantRecord = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  nonce: "N1",
  allowedTargets: ["self", "devin", "antigravity", "claude-acp", "agent:researcher"],
  selection: "devin-native/swe-2#max",
  ...overrides,
})

const admitted = (body: unknown, overrides: Record<string, unknown> = {}) =>
  admit({
    text: fence(body),
    surface: "assistant-current",
    id: "ses_parent",
    foreignSessionID: "ses_foreign",
    harness: "devin",
    record: grantRecord(),
    index: index(),
    catalog: catalog(),
    now: 1_000,
    ...overrides,
  })

const toolMsg = (toolCallId: string, value: string, toolName: string = BRIDGE_FOREIGN_TOOL): LanguageModelV3Message =>
  ({
    role: "tool",
    content: [{ type: "tool-result", toolCallId, toolName, output: { type: "text", value } } as never],
  }) as LanguageModelV3Message

// The production continuation carrier: `readBridgeResults` projects the
// request's own tool-result parts and `planDelivery` delivers only owned and
// still-pending identities as literal `<bridge-result>` wire text. The stamp
// and row projection are the trivially-aligned fixture — its one user row is
// already consumed, so the bridge continuation alone decides deliver-or-idle.
const bridgeDelivery = (messages: LanguageModelV3Message[], pending: BridgePending) =>
  planDelivery({
    stamp: {
      v: 1,
      rows: [{ id: "m1", kind: "user", text: "u" }],
      system: [],
      role: { agent: "a", system: "", updates: [] },
    },
    prompt: [{ role: "user", text: "u" }],
    delivered: ["m1"],
    bridge: {
      results: readBridgeResults(messages),
      pending: (callId) => pending.pending(callId) !== undefined,
      owned: isBridgeOwnedTool,
    },
  })

const settleDelivered = (plan: ReturnType<typeof bridgeDelivery>, pending: BridgePending): void => {
  if (plan.kind === "deliver") for (const callId of plan.bridgeCalls ?? []) pending.settle(callId, "delivered")
}

describe("NBR-11 S2 turn emit and continuation", () => {
  test("bridge-tool-call-provider-executed-unset", () => {
    const admission = admitted({ capability: "delegate", nonce: "N1", target: "self", prompt: "go" })
    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "stop" })
    expect(emit.kind).toBe("emit")
    if (emit.kind !== "emit") return
    const [call] = emit.parts
    expect(call.type).toBe("tool-call")
    expect(call.toolCallId).toBe("call-1")
    // The provider must NOT claim execution: the host dispatcher owns it.
    expect("providerExecuted" in call).toBe(false)
    expect(call.providerExecuted).toBeUndefined()
    // And the seam never carries an executor or a minted context.
    expect(Object.keys(call).sort()).toEqual(["input", "providerMetadata", "toolCallId", "toolName", "type"])
  })

  test("bridge-finish-unified-tool-calls", () => {
    const admission = admitted({ capability: "delegate", nonce: "N1", target: "self", prompt: "go" })
    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "tool_use" })
    expect(emit.kind).toBe("emit")
    if (emit.kind !== "emit") return
    const finish = emit.parts[1]
    expect(finish.type).toBe("finish")
    expect(finish.finishReason).toEqual({ unified: "tool-calls", raw: "tool_use" })
  })

  test("bridge-refused-target-emits-one-named-note", () => {
    // A parseable directive the grant or catalog refuses is not silent: the
    // delegate sees one plain-text note naming the refusal and its remedy —
    // never the nonce, never the assistant text, never a fake tool call.
    const admission = admit({
      text: fence({ capability: "delegate", nonce: "N1", target: { harness: "antigravity" }, prompt: "go" }),
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: grantRecord({ allowedTargets: ["self"] }),
      index: index(),
      catalog: catalog(),
      now: 1_000,
    })
    expect(admission).toEqual({ kind: "refused", reason: "target-outside-grant" })
    const emit = planTurnEmit({ text: "assistant text stay-secret-9f3", surface: "assistant-current", admission, callId: "call-1", rawFinish: "end_turn" })
    expect(emit.kind).toBe("note")
    if (!("parts" in emit)) throw new Error("expected note parts")
    const [note, finish] = emit.parts
    expect(note).toMatchObject({ type: "text" })
    expect(JSON.stringify(note)).toContain("target-outside-grant")
    expect(JSON.stringify(emit.parts)).not.toContain("N1")
    expect(JSON.stringify(emit.parts)).not.toContain("stay-secret-9f3")
    expect(finish).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
  })

  test("bridge-remaining-refusal-classes-emit-one-named-note", () => {
    // Every refusal class this seam can still emit keeps its assistant-visible
    // note: the named reason plus its remedy, `finish{unified:"stop"}`, never
    // the nonce and never the assistant text.
    const remaining = [
      "nonce-replayed",
      "nonce-expired",
      "target-outside-grant",
      "agent-not-on-harness",
      "target-unknown",
      "tool-not-advertised",
      "model-not-advertised",
      "reader-target-invalid",
      "reader-model-override",
      "reader-unqualified",
      "self-selection-unavailable",
      "continuation-target-invalid",
      "continuation-model-override",
    ] as const
    for (const reason of remaining) {
      const emit = planTurnEmit({
        text: "assistant text stay-secret-9f3",
        surface: "assistant-current",
        admission: { kind: "refused", reason },
        callId: "call-1",
        rawFinish: "end_turn",
      })
      expect(emit.kind).toBe("note")
      if (emit.kind !== "note") continue
      const [note, finish] = emit.parts
      expect(note.text).toContain(`[bridge] refused: ${reason} — `)
      expect(note.text).not.toContain("re-emit one complete terminal")
      expect(JSON.stringify(emit.parts)).not.toContain("N1")
      expect(JSON.stringify(emit.parts)).not.toContain("stay-secret-9f3")
      expect(finish).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
    }
  })

  test("bridge-authority-refusal-emits-nothing", () => {
    // Nonce/grant refusals stay journal-only — a dead nonce is not an
    // actionable failure the delegate may retry against.
    const admission = admit({
      text: fence({ capability: "delegate", nonce: "N1", target: "self", prompt: "go" }),
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: grantRecord(),
      index: index({}),
      catalog: catalog(),
      now: 1_000,
    })
    expect(admission).toEqual({ kind: "refused", reason: "nonce-dead" })
    expect(planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "end_turn" }))
      .toEqual({ kind: "none" })
  })

  test("bridge-unparsed-with-capability-emits-one-named-note", () => {
    // The directive parsed far enough to name its capability — the failure
    // is actionable grammar, so the reason is said once, visibly.
    const admission = admit({
      text: fence({ capability: "delegate", nonce: "N1", target: { agent: 123 }, prompt: "g" }),
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: grantRecord(),
      index: index(),
      catalog: catalog(),
      now: 1_000,
    })
    expect(admission).toEqual({ kind: "unparsed", reason: "target-shape", capability: "delegate" })
    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "end_turn" })
    expect(emit.kind).toBe("note")
    if (!("parts" in emit)) throw new Error("expected note parts")
    const [note] = emit.parts
    expect(note).toMatchObject({ type: "text" })
    expect(JSON.stringify(note)).toContain("target-shape")
    expect(JSON.stringify(emit.parts)).not.toContain("N1")
  })

  test("bridge-unparsed-without-capability-earns-one-named-note", () => {
    // Amended REQ-NBR-22: a fence-shaped body that fails structurally earns
    // exactly one visible `[bridge]` note naming the reason and its remedy —
    // whether or not the capability gate was reached. That note is the whole
    // feedback: never the nonce, never the assistant text, never a tool call.
    const admission = admit({
      text: `\`\`\`${BRIDGE_FENCE}\n{ not json\n\`\`\``,
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: grantRecord(),
      index: index(),
      catalog: catalog(),
      now: 1_000,
    })
    expect(admission).toEqual({ kind: "unparsed", reason: "malformed-json" })
    const emit = planTurnEmit({ text: "assistant text stay-secret-4c1", surface: "assistant-current", admission, callId: "call-1", rawFinish: "end_turn" })
    expect(emit.kind).toBe("note")
    if (emit.kind !== "note") throw new Error("expected note")
    const [note, finish] = emit.parts
    expect(note).toMatchObject({ type: "text" })
    expect(note.text).toContain("[bridge] unparsed: malformed-json — ")
    expect(note.text).not.toContain("re-emit one complete terminal")
    expect(JSON.stringify(emit.parts)).not.toContain("N1")
    expect(JSON.stringify(emit.parts)).not.toContain("stay-secret-4c1")
    expect(finish).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
  })

  test("bridge-unparsed-no-directive-stays-invisible", () => {
    // The one silence the amendment keeps: a turn whose text opened no
    // hivemind-bridge fence is ordinary text — no diagnostic at all.
    const admission = admit({
      text: "ordinary assistant prose, no fence at all",
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: grantRecord(),
      index: index(),
      catalog: catalog(),
      now: 1_000,
    })
    expect(admission).toEqual({ kind: "unparsed", reason: "no-directive" })
    expect(planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "end_turn" }))
      .toEqual({ kind: "unparsed", reason: "no-directive" })
  })

  test("bridge-result-correlates-by-call-id", () => {
    const pending = createBridgePending()
    expect(pending.record({ callId: "call-1", capability: "delegate", target: "self", turn: 1, state: "pending" })).toBe(true)
    expect(pending.record({ callId: "call-1", capability: "delegate", target: "self", turn: 1, state: "pending" })).toBe(false)

    const plan = bridgeDelivery(
      [
        { role: "user", content: [{ type: "text", text: "unrelated" }] },
        toolMsg("call-other", "nope"),
        toolMsg("call-1", "the child result"),
      ],
      pending,
    )
    expect(plan.kind).toBe("deliver")
    if (plan.kind !== "deliver") return
    expect(plan.bridgeCalls).toEqual(["call-1"])
    // The delivered wire text IS the actual <bridge-result> envelope — call
    // identity, owned tool name, status and rendered text, nothing else. It
    // rides the ND-37 delivery envelope's tail.
    expect(splitDelivery(plan.text).tail).toBe(
      `<bridge-result>${JSON.stringify({ callId: "call-1", tool: BRIDGE_FOREIGN_TOOL, status: "ok", text: "the child result" })}</bridge-result>`,
    )
    settleDelivered(plan, pending)
    expect(pending.pending("call-1")).toBeUndefined()
  })

  test("unowned-tool-name-or-cold-call-id-delivers-nothing", () => {
    const pending = createBridgePending()
    pending.record({ callId: "call-exec", capability: "delegate", target: "ses_x1", turn: 1, state: "pending" })
    // An unowned tool name under a pending call identity: not a bridge result.
    expect(bridgeDelivery(
      [toolMsg("call-exec", "{}", "evil-sidechannel")],
      pending,
    )).toEqual({ kind: "idle", reason: "duplicate" })
    // The owned carrier name under a call identity the ledger never held.
    expect(bridgeDelivery(
      [toolMsg("call-unknown", "{}", BRIDGE_FOREIGN_TOOL)],
      pending,
    )).toEqual({ kind: "idle", reason: "duplicate" })
    expect(pending.pending("call-exec")).toBeDefined()
  })

  test("bridge-result-same-foreign-session-no-new-session", () => {
    const pending = createBridgePending()
    pending.record({ callId: "call-1", capability: "delegate", target: "self", turn: 1, state: "pending" })
    const plan = bridgeDelivery([toolMsg("call-1", "ok")], pending)
    expect(plan.kind).toBe("deliver")
    // The continuation is content for the SAME foreign session: the carrier
    // has no session-open, admission or reset path at all.
    for (const file of ["src/opencode/native-inputs.ts", "src/opencode/inputs/pairing.ts", "src/opencode/inputs/delivery.ts"]) {
      const source = readFileSync(join(import.meta.dir, "..", file), "utf8")
      for (const forbidden of ["session/new", "session/load", "newSession", "resetContext", "reAdmit"]) {
        expect(source).not.toContain(forbidden)
      }
    }
  })

  test("bridge-chained-calls-correlate-per-turn", () => {
    const pending = createBridgePending()
    pending.record({ callId: "call-1", capability: "delegate", target: "self", turn: 1, state: "pending" })
    pending.record({ callId: "call-2", capability: "delegate", target: "devin", turn: 2, state: "pending" })
    expect(pending.forTurn(1).map((call) => call.callId)).toEqual(["call-1"])
    expect(pending.forTurn(2).map((call) => call.callId)).toEqual(["call-2"])

    const first = bridgeDelivery([toolMsg("call-1", "one")], pending)
    expect(first.kind).toBe("deliver")
    settleDelivered(first, pending)
    // The chained second call is still pending and correlates on its own identity.
    const second = bridgeDelivery([toolMsg("call-2", "two")], pending)
    expect(second.kind).toBe("deliver")
    if (second.kind !== "deliver") return
    expect(second.bridgeCalls).toEqual(["call-2"])
  })

  test("bridge-no-duplicate-user-delivery", () => {
    const pending = createBridgePending()
    pending.record({ callId: "call-1", capability: "delegate", target: "self", turn: 1, state: "pending" })
    const messages = [toolMsg("call-1", "ok")]
    const first = bridgeDelivery(messages, pending)
    expect(first.kind).toBe("deliver")
    settleDelivered(first, pending)
    // A replay of the same result part is not a second delivery.
    expect(bridgeDelivery(messages, pending)).toEqual({ kind: "idle", reason: "duplicate" })
  })

  test("bridge-pending-settles-once-on-abandonment", () => {
    const pending = createBridgePending()
    pending.record({ callId: "call-1", capability: "delegate", target: "self", turn: 1, state: "pending" })
    expect(pending.settle("call-1", "cancelled")).toBe(true)
    // A late result must never turn a settled call into a false completion.
    expect(pending.settle("call-1", "delivered")).toBe(false)
    expect(bridgeDelivery([toolMsg("call-1", "late")], pending)).toEqual({ kind: "idle", reason: "duplicate" })

    const abandoned = createBridgePending()
    abandoned.record({ callId: "a", capability: "delegate", target: "self", turn: 1, state: "pending" })
    abandoned.record({ callId: "b", capability: "delegate", target: "self", turn: 1, state: "pending" })
    expect(abandoned.settleAll("failed").map((call) => call.callId).sort()).toEqual(["a", "b"])
    expect(abandoned.settleAll("failed")).toEqual([])
  })

  test("bridge-plugin-never-saves-or-auto-approves", () => {
    const root = join(import.meta.dir, "..")
    for (const file of [
      "src/opencode/bridge/directive.ts",
      "src/opencode/bridge/request.ts",
      "src/opencode/bridge/request-grant.ts",
      "src/opencode/bridge/request-plan.ts",
    ]) {
      const source = readFileSync(join(root, file), "utf8")
      for (const forbidden of ["permission.reply", "permission/request", "autoApprove", "auto-approve", '"always"', "grantPermission"]) {
        expect(source).not.toContain(forbidden)
      }
    }
    // The seam emits a request; the host's own permission path decides. The plan
    // carries no permission verdict at all.
    const admission = admitted({ capability: "delegate", nonce: "N1", target: "self", prompt: "go" })
    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "stop" })
    if (emit.kind !== "emit") throw new Error("expected emit")
    expect(JSON.stringify(emit.parts)).not.toContain("permission")
  })
})

describe("bridge visible refusal contract (live defect ses_e86ef86/9aaab23c)", () => {
  // Live dogfood: a bound main emitted a valid {agent:"researcher"} delegate
  // fence, the turn finished `stop` with no tool-call, no note and no child —
  // the caller believed it delegated. Every refusal that fires AFTER the nonce
  // is verified as this binding's own token is an own-actor operational
  // failure and MUST render exactly one visible note — same contract as
  // `bridge-refused-target-emits-one-named-note`. Refusals that fire BEFORE
  // ownership is established stay journal-only (attacker-shaped).
  const refusedEmit = (body: unknown, admitOverrides: Record<string, unknown> = {}) => {
    const admission = admitted(body, admitOverrides)
    if (admission.kind !== "refused") throw new Error(`expected refused admission, got ${JSON.stringify(admission)}`)
    const emit = planTurnEmit({
      text: "assistant text stay-secret-7d2",
      surface: "assistant-current",
      admission,
      callId: "call-1",
      rawFinish: "end_turn",
    })
    return { admission, emit }
  }

  test("bridge-owned-nonce-replayed-emits-one-named-note", () => {
    const { emit } = refusedEmit(
      { capability: "delegate", nonce: "N1", target: "self", prompt: "go" },
      { index: index({ N1: "ses_parent" }, ["N1"]) },
    )
    expect(emit.kind).toBe("note")
    if (emit.kind !== "note") return
    const [note, finish] = emit.parts
    expect(note.text).toContain("[bridge] refused: nonce-replayed — ")
    expect(JSON.stringify(emit.parts)).not.toContain("N1")
    expect(JSON.stringify(emit.parts)).not.toContain("stay-secret-7d2")
    expect(JSON.stringify(emit.parts)).not.toContain("tool-call")
    expect(finish).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
  })

  test("bridge-owned-nonce-expired-emits-one-named-note", () => {
    const { emit } = refusedEmit(
      { capability: "delegate", nonce: "N1", target: "self", prompt: "go" },
      { record: grantRecord({ expiresAt: 500 }), now: 1_000 },
    )
    expect(emit.kind).toBe("note")
    if (emit.kind !== "note") return
    const [note, finish] = emit.parts
    expect(note.text).toContain("[bridge] refused: nonce-expired — ")
    expect(JSON.stringify(emit.parts)).not.toContain("N1")
    expect(JSON.stringify(emit.parts)).not.toContain("stay-secret-7d2")
    expect(JSON.stringify(emit.parts)).not.toContain("tool-call")
    expect(finish).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
  })

  test("bridge-cross-binding-nonce-stays-invisible", () => {
    const { emit } = refusedEmit(
      { capability: "delegate", nonce: "N1", target: "self", prompt: "go" },
      { index: index({ N1: "ses_other" }) },
    )
    expect(emit.kind).toBe("none")
  })

  test("bridge-forged-nonce-stays-invisible", () => {
    const { emit } = refusedEmit(
      { capability: "delegate", nonce: "N1", target: "self", prompt: "go" },
      { record: grantRecord({ nonce: "N2" }) },
    )
    expect(emit.kind).toBe("none")
  })

  test("bridge-not-enabled-grant-stays-invisible", () => {
    const { emit } = refusedEmit(
      { capability: "delegate", nonce: "N1", target: "self", prompt: "go" },
      { record: { enabled: false } },
    )
    expect(emit.kind).toBe("none")
  })

  test("bridge-missing-nonce-is-grammar-note-not-authority-refusal", () => {
    // A fence that never carried a nonce dies at the grammar gate — the
    // capability was read, so `missing-field` is a visible actionable note.
    // Silent authority classes begin only after a nonce exists to judge.
    const admission = admitted({ capability: "delegate", target: "self", prompt: "go" })
    expect(admission).toEqual({ kind: "unparsed", reason: "missing-field", capability: "delegate" })
    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call-1", rawFinish: "end_turn" })
    expect(emit.kind).toBe("note")
    if (emit.kind !== "note") return
    expect(emit.parts[0].text).toContain("missing-field")
    expect(JSON.stringify(emit.parts)).not.toContain("tool-call")
  })
})

const PARENT = "ses_parent000000000000000001"
const CHILD = "ses_child0000000000000000001"
const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []
afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const memoryStore = (): NativeDelegationStore => {
  const data = new Map<string, unknown>()
  return {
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
const driverCatalog: BridgeCatalog = {
  profiles: [devinProfile],
  agents: [{ id: "devin-delegate", mode: "subagent" }],
  models: [{ providerID: devinProfile.provider, id: "swe-2-high", enabled: true }],
  tools: [{ name: BRIDGE_FOREIGN_TOOL, input: {} }],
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

const callOptions = (sessionID: string, prompt: LanguageModelV3Message[]): LanguageModelV3CallOptions => ({
  prompt,
  headers: {
    "x-opencode-session-id": sessionID,
    "x-opencode-parent-session-id": PARENT,
    "x-parent-session-id": PARENT,
    "x-session-affinity": PARENT,
    "x-opencode-session": PARENT,
    "x-opencode-project": "/tmp/nd",
    [NATIVE_DELEGATION_KIND_HEADER]: "primary",
  },
  providerOptions: nativeProviderOptionsNative(prompt),
})

describe("NBR-13 fence-shaped failure — fake-ACP native-bridge-s2 seam", () => {
  test("a complete fence followed by trailing text earns exactly one [bridge] note and zero calls", async () => {
    // The production-062 incident shape (REQ-NBR-22 as amended): grant
    // delivered, child wrote its reply, closed a well-formed directive
    // fence, then kept talking before a clean `end_turn`. The fence fails
    // the terminal grammar — zero tool calls — but the failure is no
    // longer silent: exactly one `[bridge]` note names `trailing-text` and
    // its remedy, the journal keeps the same structural row, and the
    // ordinary turn text — fence, nonce and trailing prose — stays fully
    // visible. The note itself never carries the nonce, grant, targets or
    // directive-body bytes.
    const dir = mkdtempSync(join(tmpdir(), "nbr13-trailing-"))
    dirs.push(dir)
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: store,
      spawnEngine: fakeEngineSpawn({
        env: {
          FAKE_ACP_LOG: join(dir, "wire.ndjson"),
          FAKE_ACP_NATIVE_POLICY: "1",
          FAKE_ACP_INITIAL_MODE: "accept-edits",
          FAKE_ACP_BRIDGE_TRAILING: "1",
        },
      }),
      sessionParentage: verifiedChildParentage(PARENT),
      bridge: true,
      bridgeCatalog: async () => driverCatalog,
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)

    const parts = await collect((await driver.doStream(callOptions(CHILD, [{ role: "user", content: [{ type: "text", text: "child task" }] }]))).stream)
    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("")
    // The foreign text stays visible in full — fence and trailing prose.
    expect(text).toContain("hivemind-bridge")
    expect(text).toContain("trailing prose after the fence")
    const nonce = text.match(/"nonce":"([^"]+)"/)?.[1]
    expect(nonce).toBeDefined()
    const notes = text.match(/\[bridge\][^\n]*/g) ?? []
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("[bridge] unparsed: trailing-text — ")
    if (nonce !== undefined) expect(notes[0]).not.toContain(nonce)
    expect(notes[0]).not.toContain("allowedTargets")
    const finish = parts.find((part) => part.type === "finish") as { finishReason?: { unified?: string } } | undefined
    expect(finish?.finishReason?.unified).toBe("stop")
    const unparsed = journal.filter((entry) => entry.event === "bridge-unparsed")
    expect(unparsed).toEqual([expect.objectContaining({ session: CHILD, reason: "trailing-text" })])
    expect(unparsed.some((entry) => "capability" in entry)).toBe(false)
    expect(unparsed.some((entry) => "nonce" in entry)).toBe(false)
  })
})

describe("NBR-14 the bridge fence is held out of the presentation stream", () => {
  const fenceDriver = (env: Record<string, string>, journal: Record<string, unknown>[]): NativeDelegationDriver => {
    const dir = mkdtempSync(join(tmpdir(), "nbr14-hold-"))
    dirs.push(dir)
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      roleScope: async () => unrestrictedScope,
      cwd: process.cwd(),
      storage: memoryStore(),
      spawnEngine: fakeEngineSpawn({
        env: { FAKE_ACP_LOG: join(dir, "wire.ndjson"), FAKE_ACP_NATIVE_POLICY: "1", FAKE_ACP_INITIAL_MODE: "accept-edits", ...env },
      }),
      sessionParentage: async (sessionID) => (sessionID === PARENT ? { kind: "root" } : { kind: "child", parentID: PARENT }),
      bridge: true,
      bridgeCatalog: async () => driverCatalog,
      bridgeJournal: (entry) => journal.push(entry),
    })
    drivers.push(driver)
    return driver
  }
  const deltas = (parts: readonly LanguageModelV3StreamPart[]): string[] =>
    parts.filter((part) => part.type === "text-delta").map((part) => (part as { delta: string }).delta)
  const childTurn = async (driver: NativeDelegationDriver): Promise<LanguageModelV3StreamPart[]> =>
    collect((await driver.doStream(callOptions(CHILD, [{ role: "user", content: [{ type: "text", text: "child task" }] }]))).stream)

  test("an admitted directive shows only the prose before it and the tool card; the journal keeps the fence", async () => {
    const journal: Record<string, unknown>[] = []
    const parts = await childTurn(fenceDriver({ FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({ target: { harness: "devin" } }) }, journal))
    expect(parts.filter((part) => part.type === "tool-call").map((part) => (part as { toolName: string }).toolName)).toEqual([BRIDGE_FOREIGN_TOOL])
    expect(deltas(parts).join("")).toBe("bridge turn\n")
    const held = journal.filter((entry) => entry.event === "bridge-held")
    expect(held).toEqual([expect.objectContaining({ session: CHILD, disposition: "dropped" })])
    expect(String(held[0]?.text)).toStartWith(`\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate"`)
  })

  test("a refused well-formed directive shows only its one-line refusal note", async () => {
    const journal: Record<string, unknown>[] = []
    const parts = await childTurn(fenceDriver({ FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({ target: { harness: "not-a-harness" } }) }, journal))
    expect(parts.some((part) => part.type === "tool-call")).toBe(false)
    const text = deltas(parts).join("")
    expect(text).not.toContain(BRIDGE_FENCE)
    expect(text).toStartWith("bridge turn\n")
    expect(text.match(/\[bridge\][^\n]*/g)).toEqual([expect.stringContaining("[bridge] refused: target-outside-grant — ")])
    expect(journal.filter((entry) => entry.event === "bridge-held")).toEqual([expect.objectContaining({ disposition: "dropped" })])
  })

  test("a malformed fence is released verbatim in its original place, ahead of its note", async () => {
    const journal: Record<string, unknown>[] = []
    const parts = await childTurn(fenceDriver({ FAKE_ACP_BRIDGE_TRAILING: "1" }, journal))
    const text = deltas(parts).join("")
    expect(text).toMatch(new RegExp(`^bridge turn\\n\`\`\`${BRIDGE_FENCE}\\n\\{"capability":"delegate".*\\n\`\`\`\\ntrailing prose after the fence\\[bridge\\] unparsed: trailing-text — `))
    expect(journal.filter((entry) => entry.event === "bridge-held")).toEqual([expect.objectContaining({ disposition: "released" })])
  })

  test("an opener split across chunks is still held while the prose before it streams incrementally", async () => {
    const journal: Record<string, unknown>[] = []
    const parts = await childTurn(fenceDriver({ FAKE_ACP_BRIDGE_CHUNK: "3", FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({ target: { harness: "devin" } }) }, journal))
    expect(parts.filter((part) => part.type === "tool-call")).toHaveLength(1)
    expect(deltas(parts)).toEqual(["bri", "dge", " tu", "rn\n"])
  })

  test("cancelling mid-fence releases the held text into the bridge journal", async () => {
    const journal: Record<string, unknown>[] = []
    const driver = fenceDriver({ FAKE_ACP_BRIDGE_HOLD: "1" }, journal)
    const result = await driver.doStream(callOptions(CHILD, [{ role: "user", content: [{ type: "text", text: "child task" }] }]))
    const reader = result.stream.getReader()
    const parts: LanguageModelV3StreamPart[] = []
    while (!parts.some((part) => part.type === "text-delta")) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
    }
    await reader.cancel()
    expect(deltas(parts).join("")).toBe("bridge turn\n")
    expect(journal.filter((entry) => entry.event === "bridge-held")).toEqual([
      expect.objectContaining({ session: CHILD, disposition: "released", reason: "interrupted", text: `\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate"` }),
    ])
  })
})
