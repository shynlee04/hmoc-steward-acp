import { afterEach, describe, expect, spyOn, test } from "bun:test"

import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, devinDialect, type AcpEvents, type PromptOutcome } from "../src/acp"
import { BRIDGE_FENCE } from "../src/opencode/bridge/directive"
import {
  BRIDGE_FOREIGN_TOOL,
  type BridgeCatalog,
} from "../src/opencode/bridge/request"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import type { HarnessEngine, SpawnEngine } from "../src/engine-port"
import { devinProfile } from "../src/harness-profile"
import { nativeProviderOptionsNative } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

// ND-41: an aborted/errored turn whose collected text opened a
// `hivemind-bridge` fence dies silently today — no admission, no dispatch,
// no journal row. The record of a dead fence is exactly one row per turn:
// `bridge-held` when the presentation hold engaged (disposition, reason and
// bounded text), `bridge-dropped` for a marker that streamed through
// un-held — never both. This file stays deliberately disjoint from
// `native-bridge-s2.test.ts` (NBR-13's visible-note arm).

const PARENT = "ses_parent000000000000000001"
const CHILD = "ses_child0000000000000000001"
const FOREIGN = "foreign-bridge-dropped-1"

// The incident fragment (prod-062 §2): the opening fence plus a partial
// directive body was the turn's last output — never closed, never admitted.
const FENCE_FRAGMENT =
  `\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"80cfe8dd-20e6-4112-8de8-07e05aabc7f9",` +
  `"target":{"harness":"devin"},"prompt":"secret-directive-body`

const drivers: NativeDelegationDriver[] = []
afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
})

const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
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

// Mirrors the production `bridgeCatalogPort` projection (see
// `test/native-bridge-s2.test.ts`): the registered bridge tools plus the
// host-visible profiles/agents/models.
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

const partTypes = (parts: readonly LanguageModelV3StreamPart[]): string[] => parts.map((part) => part.type)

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

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

// The foreign "aborted" outcome the incident exported: a terminal wire
// refusal class (`invalid request`) so the retry lane treats it as terminal
// foreign failure — no reconcile pause, straight to the errored settle.
const stepInterrupted = (): AcpError =>
  new AcpError(-32602, "Step interrupted", undefined, "session/prompt", devinDialect)

const emitText = (captured: { events?: AcpEvents }, sid: string, text: string): void => {
  captured.events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, {})
}

// An in-memory engine in the `stubSpawn` style of native-delegation.test.ts:
// the prompt script owns whether the turn ends errored, held or clean.
const stubEngine = (
  captured: { events?: AcpEvents },
  script: {
    readonly prompt: (sid: string) => Promise<PromptOutcome>
    readonly onCancel?: () => void
    readonly calls?: string[]
  },
): SpawnEngine => {
  const engine: HarnessEngine = {
    alive: true,
    newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
    loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
    prompt: async (sid) => {
      script.calls?.push(`prompt:${sid}`)
      return script.prompt(sid)
    },
    cancel: async () => {
      script.onCancel?.()
    },
    setMode: async () => ({}),
    setConfigOption: async () => ({}),
    close: async () => { },
  }
  return async (input) => {
    captured.events = input.events
    return engine
  }
}

const makeDriver = (
  store: NativeDelegationStore,
  spawnEngine: SpawnEngine,
  journal?: (entry: Record<string, unknown>) => void,
  bridge = true,
): NativeDelegationDriver => {
  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    roleScope: async () => unrestrictedScope,
    cwd: process.cwd(),
    storage: store,
    spawnEngine,
    sessionParentage: verifiedChildParentage(PARENT),
    bridge,
    bridgeCatalog: async () => driverCatalog,
    ...(journal === undefined ? {} : { bridgeJournal: journal }),
  })
  drivers.push(driver)
  return driver
}

describe("ND-41 aborted bridge turn — one honest journal row per fence", () => {
  test("an errored turn whose text opened a hivemind-bridge fence journals exactly one row and dispatches nothing", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const calls: string[] = []
    const driver = makeDriver(store, stubEngine(captured, {
      calls,
      prompt: async (sid) => {
        emitText(captured, sid, "regardless of the grant.\n\n")
        emitText(captured, sid, FENCE_FRAGMENT)
        throw stepInterrupted()
      },
    }), (entry) => journal.push(entry))

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))).stream)

    // The turn failed visibly and dispatched nothing: no tool call, no
    // finish, no bridge-emitted parts — the fence fragment stays plain text.
    expect(partTypes(parts)).not.toContain("tool-call")
    expect(partTypes(parts)).not.toContain("finish")
    expect(parts.at(-1)?.type).toBe("error")
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("")
    expect(text).toContain(BRIDGE_FENCE)
    expect(calls.filter((call) => call.startsWith("prompt:"))).toHaveLength(1)

    // Exactly one row per fence per turn: the hold's own `bridge-held`
    // record carries the disposition, the reason and the bounded held text —
    // a second `bridge-dropped` row for the same fence would contradict it.
    const held = journal.filter((entry) => entry.event === "bridge-held")
    expect(held).toEqual([
      { t: "bridge", event: "bridge-held", session: CHILD, turn: 1, disposition: "released", reason: "errored", text: FENCE_FRAGMENT },
    ])
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
    // The existing turn-error row keeps landing — the diagnostic is additive.
    expect(journal.filter((entry) => entry.event === "turn-error").length).toBeGreaterThan(0)
  })

  test("an errored turn without a hivemind-bridge fence journals no bridge-dropped row", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, "ordinary failure output — no directive fence here")
        throw stepInterrupted()
      },
    }), (entry) => journal.push(entry))

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))).stream)

    expect(parts.at(-1)?.type).toBe("error")
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
    expect(journal.filter((entry) => entry.event === "turn-error").length).toBeGreaterThan(0)
  })

  test("a cancelled turn carrying a fence fragment journals its held release with reason interrupted", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const promptEntered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, FENCE_FRAGMENT)
        promptEntered.resolve()
        await released.promise
        return { stopReason: "cancelled", text: "", thoughts: "" }
      },
      onCancel: () => released.resolve(),
    }), (entry) => journal.push(entry))

    const result = await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))
    await promptEntered.promise
    expect(driver.inFlightClaim(CHILD)).toBe("executing")
    await result.stream.cancel()

    // The interruption is acknowledged and the held fence's release is
    // named — `interrupted`, not `errored`: the settle reached its durable
    // ack. One row: no stale `bridge-dropped` pairs it.
    expect(journal.filter((entry) => entry.event === "bridge-held")).toEqual([
      { t: "bridge", event: "bridge-held", session: CHILD, turn: 1, disposition: "released", reason: "interrupted", text: FENCE_FRAGMENT },
    ])
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      phase: "acknowledged",
      foreignAck: { turn: 1, stopReason: "cancelled" },
    })
  })

  test("a clean finish on the same fence fragment journals bridge-unparsed, never bridge-dropped", async () => {
    // Boundary control: `bridge-dropped` exists only for turns that died
    // BEFORE admission — a turn that reaches its finish boundary runs the
    // ordinary admission path and keeps its own journal rows.
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, FENCE_FRAGMENT)
        return { stopReason: "end_turn", text: "", thoughts: "" }
      },
    }), (entry) => journal.push(entry))

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))).stream)

    expect(parts.at(-1)?.type).toBe("finish")
    expect(partTypes(parts)).not.toContain("tool-call")
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
    expect(journal.filter((entry) => entry.event === "bridge-unparsed")).toHaveLength(1)
  })

  test("the duplicate answer is annotated: the recorded row names its drop in provider metadata and the journal carries the refused re-request", async () => {
    // ND-41 recorded disposition — ANNOTATED, not suppressed. The phantom
    // `finishedStream("duplicate")` row from prod-062 §2 step 8 lands as a
    // bare `content:[]` assistant message; the finish part's provider
    // metadata now names the drop so the recorded turn explains itself. The
    // stream shape (`stream-start` + `finish`, `raw:"duplicate"`) is
    // unchanged, so the dedup contract is untouched.
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const promptEntered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<PromptOutcome>()
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, FENCE_FRAGMENT)
        promptEntered.resolve()
        return gate.promise
      },
    }), (entry) => journal.push(entry))

    const options = callOptions(CHILD, [userMsg("delegate this task")])
    const first = await driver.doStream(options)
    await promptEntered.promise
    expect(driver.inFlightClaim(CHILD)).toBe("executing")

    try {
      // The host re-issue racing the held turn is the incident's phantom row.
      const dupe = await collect((await driver.doStream(options)).stream)
      expect(partTypes(dupe)).toEqual(["stream-start", "finish"])
      const dupeFinish = dupe.at(-1)
      expect(dupeFinish?.type === "finish" ? dupeFinish.finishReason : undefined).toEqual({ unified: "stop", raw: "duplicate" })
      expect(dupeFinish?.type === "finish" ? dupeFinish.providerMetadata : undefined).toEqual({
        [devinProfile.provider]: { droppedRequest: "duplicate" },
      })
      expect(journal).toContainEqual(
        expect.objectContaining({ t: "bridge", event: "refused", reason: "duplicate", session: CHILD }),
      )
    } finally {
      // Always release the held turn: a red assertion must not wedge close.
      gate.resolve({ stopReason: "end_turn", text: "", thoughts: "" })
    }
    const parts = await collect(first.stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
    expect(journal.filter((entry) => entry.event === "bridge-unparsed")).toHaveLength(1)
  })

  test("the bridge-dropped row lands unconditionally on the console fallback when no journal sink is wired (ND-40)", async () => {
    // Driven on a fence the hold never engaged: the marker opens mid-line,
    // so it streams through live and `bridge-dropped` remains the one record
    // of the dead attempt — the held-candidate path is covered above.
    const store = memoryStore()
    const captured: { events?: AcpEvents } = {}
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, `the answer:\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"80cfe8dd`)
        throw stepInterrupted()
      },
    }))

    const traced: string[] = []
    const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      traced.push(args.map(String).join(" "))
    })
    try {
      const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))).stream)
      expect(parts.at(-1)?.type).toBe("error")
    } finally {
      errorSpy.mockRestore()
    }
    const dropped = traced.filter((line) => line.includes('"event":"bridge-dropped"'))
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toContain(CHILD)
    expect(dropped[0]).toContain("[native delegation]")
    expect(dropped[0]).not.toContain("80cfe8dd")
    expect(dropped[0]).not.toContain("secret-directive-body")
  })

  test("a well-formed directive carrying a nonce the driver never owned releases verbatim and journals the real reason", async () => {
    // A fence the grammar read as a directive but the bridge could not
    // answer — its nonce names no live grant — is not "not-a-directive":
    // the release is honest about WHY the held text came back, and the
    // authority refusal keeps its own journal-only row.
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const deadNonce = "deadbeef-dead-4ead-8ead-deadbeefdead"
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, "wrapping up.\n")
        emitText(
          captured,
          sid,
          `\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"${deadNonce}","target":"self","prompt":"keep going"}\n\`\`\`\n`,
        )
        return { stopReason: "end_turn", text: "", thoughts: "" }
      },
    }), (entry) => journal.push(entry))

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))).stream)

    expect(partTypes(parts)).not.toContain("tool-call")
    expect(parts.at(-1)?.type).toBe("finish")
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("")
    expect(text).toContain(deadNonce)
    expect(journal.filter((entry) => entry.event === "bridge-held")).toEqual([
      expect.objectContaining({ session: CHILD, turn: 1, disposition: "released", reason: "unanswerable" }),
    ])
    expect(journal.filter((entry) => entry.event === "bridge-refused")).toEqual([
      expect.objectContaining({ session: CHILD, reason: "nonce-dead" }),
    ])
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
  })

  test("an errored turn whose fence never held still journals bridge-dropped", async () => {
    // The suppression is scoped to fences the hold already recorded: a
    // mid-line marker streams through live, so no `bridge-held` row exists
    // and `bridge-dropped` remains the one honest record of the attempt.
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, `the answer:\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"80cfe8dd`)
        throw stepInterrupted()
      },
    }), (entry) => journal.push(entry))

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))).stream)

    expect(parts.at(-1)?.type).toBe("error")
    expect(journal.filter((entry) => entry.event === "bridge-held")).toHaveLength(0)
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toEqual([
      { t: "bridge", event: "bridge-dropped", session: CHILD, turn: 1, reason: "errored" },
    ])
  })

  test("a partial fence opener at a settle fault releases its held prefix verbatim — nothing is swallowed", async () => {
    // The hold buffers a would-be opener prefix until the line proves or
    // breaks it; a turn that dies mid-prefix must hand those bytes back
    // untouched. Neither row applies: never a candidate, never a marker.
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, "the answer:\n\`\`\`hivemi")
        throw stepInterrupted()
      },
    }), (entry) => journal.push(entry))

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))).stream)

    expect(parts.at(-1)?.type).toBe("error")
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part as { delta: string }).delta)
      .join("")
    expect(text).toContain("```hivemi")
    expect(journal.filter((entry) => entry.event === "bridge-held")).toHaveLength(0)
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
  })

  test("a bridge-disabled driver whose errored turn carries the fence marker journals no bridge-dropped row", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, FENCE_FRAGMENT)
        throw stepInterrupted()
      },
    }), (entry) => journal.push(entry), false)

    const parts = await collect((await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))).stream)
    expect(parts.at(-1)?.type).toBe("error")
    expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
  })
})

describe("ACP-V2-71 S8 held-fence finalization across timeout, revoked, and errored closed streams", () => {
  test("a cancel timeout on a closed stream still journals the held fence once and never contradicts it", async () => {
    const prev = process.env.HMOC_CANCEL_SETTLE_MS
    process.env.HMOC_CANCEL_SETTLE_MS = "25"
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const promptEntered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<PromptOutcome>()
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, FENCE_FRAGMENT)
        promptEntered.resolve()
        return gate.promise
      },
    }), (entry) => journal.push(entry))
    try {
      const result = await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))
      await promptEntered.promise
      await result.stream.cancel()

      expect(journal.filter((entry) => entry.event === "bridge-held")).toEqual([
        { t: "bridge", event: "bridge-held", session: CHILD, turn: 1, disposition: "released", reason: "interrupted", text: FENCE_FRAGMENT },
      ])
      expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)

      gate.resolve({ stopReason: "cancelled", text: "", thoughts: "" })
      await driver.close()
      expect(journal.filter((entry) => entry.event === "bridge-held")).toHaveLength(1)
      expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
    } finally {
      gate.resolve({ stopReason: "cancelled", text: "", thoughts: "" })
      if (prev === undefined) delete process.env.HMOC_CANCEL_SETTLE_MS
      else process.env.HMOC_CANCEL_SETTLE_MS = prev
    }
  })

  test("a steered revoked turn whose reader is gone journals its dropped fence once and never bridge-dropped", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const promptEntered = Promise.withResolvers<void>()
    const cancelObserved = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<PromptOutcome>()
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, FENCE_FRAGMENT)
        promptEntered.resolve()
        return gate.promise
      },
      onCancel: () => cancelObserved.resolve(),
    }), (entry) => journal.push(entry))
    try {
      const result = await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))
      await promptEntered.promise
      const preempt = driver.preemptTurn?.(CHILD, { emitCancelFinish: true })
      expect(preempt).toBeDefined()
      await cancelObserved.promise
      const cancelled = result.stream.cancel()
      gate.resolve({ stopReason: "cancelled", text: "", thoughts: "" })
      await cancelled
      await preempt

      expect(journal.filter((entry) => entry.event === "bridge-held")).toEqual([
        { t: "bridge", event: "bridge-held", session: CHILD, turn: 1, disposition: "dropped", reason: "revoked", text: FENCE_FRAGMENT },
      ])
      expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
    } finally {
      gate.resolve({ stopReason: "cancelled", text: "", thoughts: "" })
    }
  })

  test("an errored turn after its reader is gone still journals the held fence's errored release once", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const promptEntered = Promise.withResolvers<void>()
    const cancelObserved = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<PromptOutcome>()
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, FENCE_FRAGMENT)
        promptEntered.resolve()
        return gate.promise
      },
      onCancel: () => cancelObserved.resolve(),
    }), (entry) => journal.push(entry))
    try {
      const result = await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))
      await promptEntered.promise
      const cancelled = result.stream.cancel()
      await cancelObserved.promise
      gate.reject(stepInterrupted())
      await cancelled

      expect(journal.filter((entry) => entry.event === "bridge-held")).toEqual([
        { t: "bridge", event: "bridge-held", session: CHILD, turn: 1, disposition: "released", reason: "errored", text: FENCE_FRAGMENT },
      ])
      expect(journal.filter((entry) => entry.event === "bridge-dropped")).toHaveLength(0)
    } finally {
      gate.resolve({ stopReason: "cancelled", text: "", thoughts: "" })
    }
  })

  test("a mid-line unheld bridge marker on a cancel timeout journals one interrupted bridge-dropped row", async () => {
    const prev = process.env.HMOC_CANCEL_SETTLE_MS
    process.env.HMOC_CANCEL_SETTLE_MS = "25"
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const captured: { events?: AcpEvents } = {}
    const promptEntered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<PromptOutcome>()
    const driver = makeDriver(store, stubEngine(captured, {
      prompt: async (sid) => {
        emitText(captured, sid, `the answer:\`\`\`${BRIDGE_FENCE}\n{"capability":"delegate","nonce":"80cfe8dd`)
        promptEntered.resolve()
        return gate.promise
      },
    }), (entry) => journal.push(entry))
    try {
      const result = await driver.doStream(callOptions(CHILD, [userMsg("delegate this task")]))
      await promptEntered.promise
      await result.stream.cancel()

      expect(journal.filter((entry) => entry.event === "bridge-held")).toHaveLength(0)
      expect(journal.filter((entry) => entry.event === "bridge-dropped")).toEqual([
        { t: "bridge", event: "bridge-dropped", session: CHILD, turn: 1, reason: "interrupted" },
      ])

      gate.resolve({ stopReason: "cancelled", text: "", thoughts: "" })
      await driver.close()
      expect(journal.filter((entry) => entry.event === "bridge-held")).toHaveLength(0)
      expect(journal.filter((entry) => entry.event === "bridge-dropped")).toEqual([
        { t: "bridge", event: "bridge-dropped", session: CHILD, turn: 1, reason: "interrupted" },
      ])
    } finally {
      gate.resolve({ stopReason: "cancelled", text: "", thoughts: "" })
      if (prev === undefined) delete process.env.HMOC_CANCEL_SETTLE_MS
      else process.env.HMOC_CANCEL_SETTLE_MS = prev
    }
  })
})
