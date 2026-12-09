import { describe, expect, test } from "bun:test"
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import { createDispatchCell } from "../src/delegation/dispatch-cell"
import type { DispatchCellDeps, DispatchGeneration } from "../src/delegation/dispatch-cell"
import type { HostPermissionReply, NativeChildInspection, NativeDelegationDriver } from "../src/opencode/provider-adapter"

// The active dispatch seam: generation-stable dispatch, owner routing,
// retirement/forget, the work-owned terminal/quiescence channel, and the
// dormant compaction fence. The claim/reservation/steer-queue/alias surface
// this file used to pin lives in the quarantined custom-delegation facade.

const CHILD = "ses_child000000000000000001"
const OTHER = "ses_child000000000000000002"

const usage = (): LanguageModelV3Usage => ({
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
})

const settledStream = (raw: string): ReadableStream<LanguageModelV3StreamPart> =>
  new ReadableStream({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] })
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw }, usage: usage() })
      controller.close()
    },
  })

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const reader = stream.getReader()
  const parts: LanguageModelV3StreamPart[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

const until = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await settle()
  }
  throw new Error("condition not reached")
}

type FakeState = "busy" | "paused-ambiguous" | "settled"

// A minimal driver fake: the cell reads retire/isIdle/ownsChild/hold and
// dispatches doStream through it. `onClosed` is modeled by the test calling
// `cell.forget(token)` — the same seam the real driver reports on.
const fakeDriver = (provider: string) => {
  let retired = false
  let idle = true
  let hold = false
  let retireCalls = 0
  let droppedReplies = 0
  let cancels = 0
  const owned = new Set<string>()
  const inflight = new Map<string, "admission" | "executing">()
  const states = new Map<string, FakeState>()
  const replies: HostPermissionReply[] = []
  const streamed: LanguageModelV3CallOptions[] = []
  let retireGate: Promise<void> | undefined
  let retireEntered: (() => void) | undefined

  const inspection = (childSessionID: string): NativeChildInspection => {
    const state = states.get(childSessionID)
    if (state === undefined) return { kind: "unbound" }
    return {
      kind: "bound",
      foreignSessionID: `foreign_${childSessionID}`,
      phase: "acknowledged",
      turn: 1,
      busy: state === "busy",
      eligibleLocalAck: false,
      paused: state === "paused-ambiguous",
      correlation: { childSessionID, foreignSessionID: `foreign_${childSessionID}`, turn: 1 },
    }
  }

  const driver: NativeDelegationDriver = {
    specificationVersion: "v3",
    provider,
    modelId: "nd-delegate",
    supportedUrls: {},
    doStream: async (call) => {
      streamed.push(call)
      return { stream: settledStream("stop") }
    },
    doGenerate: async (): Promise<LanguageModelV3GenerateResult> => ({
      content: [],
      warnings: [],
      usage: usage(),
      finishReason: { unified: "stop", raw: "generate" },
    }),
    close: async () => {
      retired = true
    },
    hostPermissionReply: (reply) => {
      replies.push(reply)
    },
    childCheckpoint: async () => ({ kind: "unbound" }),
    childInspection: async (childSessionID) => inspection(childSessionID),
    childState: async (childSessionID) => states.get(childSessionID) ?? "unknown",
    inFlightClaim: (childSessionID) => inflight.get(childSessionID),
    ownsChild: (childSessionID) => owned.has(childSessionID),
    isIdle: () => idle,
    retire: async () => {
      retireCalls += 1
      retireEntered?.()
      if (retireGate !== undefined) await retireGate
      retired = true
    },
    hasRetirementHold: () => hold,
    dropPermissionReplies: () => {
      droppedReplies += 1
    },
    cancelWork: async () => {
      cancels += 1
    },
  }

  return {
    driver,
    owned,
    streamed,
    replies,
    isRetired: () => retired,
    retireCalls: () => retireCalls,
    droppedReplies: () => droppedReplies,
    cancels: () => cancels,
    setIdle: (value: boolean) => {
      idle = value
    },
    setHold: (value: boolean) => {
      hold = value
    },
    setInFlight: (childSessionID: string, phase: "admission" | "executing" | undefined) => {
      if (phase === undefined) inflight.delete(childSessionID)
      else inflight.set(childSessionID, phase)
    },
    setState: (childSessionID: string, state: FakeState) => {
      states.set(childSessionID, state)
    },
    // Suspend retire() mid-close: `entered` resolves once the close is in
    // flight and `release` lets it complete — the window between "retire
    // dispatched" and "onClosed → forget".
    gateRetire: () => {
      let releaseGate!: () => void
      let entered!: () => void
      retireGate = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
      const enteredPromise = new Promise<void>((resolve) => {
        entered = () => {
          retireEntered = undefined
          resolve()
        }
      })
      retireEntered = entered
      return {
        entered: enteredPromise,
        release: () => {
          retireGate = undefined
          releaseGate()
        },
      }
    },
  }
}

type FakeDriver = ReturnType<typeof fakeDriver>

const generation = (fake: FakeDriver): DispatchGeneration => ({ driver: fake.driver })

// The work-owned channel stays unresolved for the test's lifetime: a
// never-settling endpoint probe keeps `events` in "opening" rather than
// failing closed — dispatch ownership, not event delivery, is the seam here.
const cellDeps = (journal: (entry: Record<string, unknown>) => void): DispatchCellDeps => ({
  resolveEndpoint: () => new Promise(() => {}),
  journal,
})

const callFor = (childSessionID: string, kind = "primary"): LanguageModelV3CallOptions => ({
  prompt: [{ role: "user", content: [{ type: "text", text: "continue the work" }] }],
  headers: {
    "x-opencode-session-id": childSessionID,
    "x-steward-kind": kind,
  },
})

const errorMessageOf = (parts: readonly LanguageModelV3StreamPart[]): string => {
  const errorPart = parts.find((part) => part.type === "error")
  if (errorPart?.type !== "error") return ""
  return errorPart.error instanceof Error ? errorPart.error.message : String(errorPart.error)
}

describe("generation-stable dispatch and owner routing", () => {
  test("a retired-but-serving owner keeps the child's route across a successor generation", async () => {
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const b = fakeDriver("fixture-native")
    const tokenA = {}
    const tokenB = {}

    cell.adopt(generation(a), tokenA, cellDeps(() => {}))
    a.owned.add(CHILD)
    await cell.retire(tokenA)
    expect(a.isRetired()).toBe(true)
    cell.adopt(generation(b), tokenB, cellDeps(() => {}))

    // Same ses_id: the child's owner answers, never the successor.
    await cell.language.doStream(callFor(CHILD))
    expect(a.streamed).toHaveLength(1)
    expect(b.streamed).toHaveLength(0)

    await cell.language.doStream(callFor(OTHER))
    expect(b.streamed).toHaveLength(1)
    expect(cell.driverFor(CHILD)).toBe(a.driver)
  })

  test("a forgotten owner leaves no route; the current generation serves the dormant fallthrough", async () => {
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const tokenA = {}

    cell.adopt(generation(a), tokenA, cellDeps(() => {}))
    a.owned.add(CHILD)
    cell.forget(tokenA)

    expect(cell.owners()).toHaveLength(0)
    expect(cell.driverFor(CHILD)).toBeUndefined()
    const dormant = await collect((await cell.language.doStream(callFor(CHILD))).stream)
    expect(dormant.map((part) => part.type)).toEqual(["stream-start", "error"])
    expect(errorMessageOf(dormant)).toContain("no active generation owns this route")
    expect(a.streamed).toHaveLength(0)
  })

  test("dormant stateless and auxiliary requests keep their benign finish; only primary refuses", async () => {
    const cell = createDispatchCell("fixture-native", "nd-delegate")

    const stateless = await collect(
      (await cell.language.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })).stream,
    )
    expect(stateless.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "stateless" } })

    for (const kind of ["title", "generate"]) {
      const parts = await collect((await cell.language.doStream(callFor(CHILD, kind))).stream)
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "auxiliary" } })
    }

    const primary = await collect((await cell.language.doStream(callFor(CHILD, "primary"))).stream)
    expect(primary.map((part) => part.type)).toEqual(["stream-start", "error"])
    expect(errorMessageOf(primary)).toContain("dormant")
  })
})

describe("retirement and forget", () => {
  test("an idle owner closes on retire and forget drops it from the owner set, journaled", async () => {
    const entries: Record<string, unknown>[] = []
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const tokenA = {}

    cell.adopt(generation(a), tokenA, cellDeps((entry) => entries.push(entry)))
    expect(cell.owners()).toHaveLength(1)
    await cell.retire(tokenA)

    expect(a.isRetired()).toBe(true)
    expect(cell.owners()).toHaveLength(1)
    cell.forget(tokenA)
    expect(cell.owners()).toHaveLength(0)
    expect(cell.language.isIdle()).toBe(true)

    const events = entries.map((entry) => entry.event)
    expect(events).toContain("dispatch-cell.adopt")
    expect(events).toContain("dispatch-cell.retire")
    expect(events).toContain("dispatch-cell.forget")
  })

  test("a generation stays routable for the whole close, then forget removes the route", async () => {
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const tokenA = {}
    cell.adopt(generation(a), tokenA, cellDeps(() => {}))
    a.owned.add(CHILD)
    const gate = a.gateRetire()

    const closing = cell.retire(tokenA)
    await gate.entered
    expect(a.isRetired()).toBe(false)
    expect(cell.driverFor(CHILD)).toBe(a.driver)
    await cell.language.doStream(callFor(CHILD))
    expect(a.streamed).toHaveLength(1)

    gate.release()
    await closing
    expect(a.isRetired()).toBe(true)
    await cell.language.doStream(callFor(CHILD))
    expect(a.streamed).toHaveLength(2)

    cell.forget(tokenA)
    const dormant = await collect((await cell.language.doStream(callFor(CHILD))).stream)
    expect(errorMessageOf(dormant)).toContain("dormant")
  })

  test("a retirement hold defers the close until quiescence clears the hold", async () => {
    const entries: Record<string, unknown>[] = []
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const tokenA = {}
    a.setHold(true)

    cell.adopt(generation(a), tokenA, cellDeps((entry) => entries.push(entry)))
    await cell.retire(tokenA)
    expect(a.retireCalls()).toBe(0)
    expect(a.isRetired()).toBe(false)
    expect(entries.find((entry) => entry.event === "dispatch-cell.retire")).toMatchObject({ deferred: true })

    cell.noteQuiescence()
    await settle()
    expect(a.retireCalls()).toBe(0)

    a.setHold(false)
    cell.noteQuiescence()
    await until(() => a.isRetired())
    expect(a.retireCalls()).toBe(1)
  })
})

// The work-owned `/api/event` channel: permission replies and child terminals
// must reach the owners through the async cleanup gap, and its own loss must
// respect quiescence rather than fabricate a settlement.
const encoder = new TextEncoder()

const controlledSse = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let wake: (() => void) | undefined
  const stream = new ReadableStream<Uint8Array>({
    start: (inner) => {
      controller = inner
    },
    pull: () => new Promise<void>((resolve) => {
      wake = resolve
    }),
  })
  const release = (): void => {
    const pending = wake
    wake = undefined
    pending?.()
  }
  const send = (event: Record<string, unknown>): void => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
    release()
  }
  return {
    stream,
    connected: (): void => send({ id: "evt_connected", type: "server.connected", data: {} }),
    permissionReplied: (requestID: string, reply: string): void =>
      send({ id: `evt_${requestID}`, type: "permission.replied", data: { requestID, reply } }),
    terminal: (childSessionID: string): void =>
      send({
        id: `evt_term_${childSessionID}`,
        type: "session.execution.succeeded",
        data: { sessionID: childSessionID, parentID: null },
      }),
    end: (): void => {
      controller.close()
      release()
    },
  }
}

const readyDeps = (journal: (entry: Record<string, unknown>) => void, sse: ReturnType<typeof controlledSse>): DispatchCellDeps => ({
  resolveEndpoint: async () => ({ url: "http://127.0.0.1:4096" }),
  journal,
  fetch: Object.assign(
    async () => new Response(sse.stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    { preconnect: () => {} },
  ) as typeof globalThis.fetch,
})

const openReadyChannel = async (
  cell: ReturnType<typeof createDispatchCell>,
  sse: ReturnType<typeof controlledSse>,
): Promise<void> => {
  const opening = cell.ensureWorkEvents()
  sse.connected()
  await opening
}

describe("terminal delivery and quiescence", () => {
  test("deliverReply fans out to every live owner, retired generations included", () => {
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const b = fakeDriver("fixture-native")
    const tokenA = {}

    cell.adopt(generation(a), tokenA, cellDeps(() => {}))
    cell.adopt(generation(b), {}, cellDeps(() => {}))
    cell.deliverReply({ requestID: "ask_1", reply: "once" })

    const expected: HostPermissionReply[] = [{ requestID: "ask_1", reply: "once" }]
    expect(a.replies).toEqual(expected)
    expect(b.replies).toEqual(expected)
  })

  test("a permission reply on the work-owned channel reaches the owners", async () => {
    const sse = controlledSse()
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    a.setIdle(false)
    cell.adopt(generation(a), {}, readyDeps(() => {}, sse))
    await openReadyChannel(cell, sse)

    sse.permissionReplied("ask_channel", "reject")
    await until(() => a.replies.length === 1)
    expect(a.replies).toEqual([{ requestID: "ask_channel", reply: "reject" }])
  })

  test("a child terminal on the channel drains quiescence and releases a held deferred close", async () => {
    const sse = controlledSse()
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const tokenA = {}
    a.setHold(true)
    a.setIdle(false)
    cell.adopt(generation(a), tokenA, readyDeps(() => {}, sse))
    await cell.retire(tokenA)
    expect(a.retireCalls()).toBe(0)
    await openReadyChannel(cell, sse)

    a.setHold(false)
    sse.terminal(CHILD)
    await until(() => a.isRetired())
    expect(a.retireCalls()).toBe(1)
  })

  test("an established feed that dies drops replies and cancels its work owners", async () => {
    const entries: Record<string, unknown>[] = []
    const sse = controlledSse()
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    a.setIdle(false)
    cell.adopt(generation(a), {}, readyDeps((entry) => entries.push(entry), sse))
    await openReadyChannel(cell, sse)

    sse.end()
    await until(() => a.droppedReplies() === 1)
    expect(a.cancels()).toBe(1)
    expect(entries.find((entry) => entry.event === "dispatch-cell.events-failed")).toMatchObject({ feed: "established" })
  })

  test("an established loss strands asks in the named custody refusal until quiescence is restored", async () => {
    const sse = controlledSse()
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    a.setIdle(false)
    cell.adopt(generation(a), {}, readyDeps(() => {}, sse))
    await openReadyChannel(cell, sse)

    sse.end()
    await until(() => a.droppedReplies() === 1)
    const refusal = await cell.ensureWorkEvents().catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(Error)
    expect((refusal as Error).name).toBe("EstablishedFeedCustodyRefusal")
    expect((refusal as Error).message).toContain("established feed custody withdrawn")
  })

  test("a never-established failure is a local error and re-opens for a real caller past the cooldown", async () => {
    const sse = controlledSse()
    const behavior: { open: "fail" | "ready" } = { open: "fail" }
    let resolves = 0
    const deps: DispatchCellDeps = {
      resolveEndpoint: async () => {
        resolves += 1
        if (behavior.open === "fail") throw new Error(`endpoint transport failed ${resolves}`)
        return { url: "http://127.0.0.1:4096" }
      },
      fetch: Object.assign(
        async () => new Response(sse.stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
        { preconnect: () => {} },
      ) as typeof globalThis.fetch,
      eventsReopenCooldownMs: 25,
    }
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const busy = fakeDriver("fixture-native")
    busy.setIdle(false)
    cell.adopt(generation(busy), {}, deps)

    const first = await cell.ensureWorkEvents().catch((error: unknown) => error)
    expect((first as Error).message).toContain("endpoint transport failed 1")
    const replay = await cell.ensureWorkEvents().catch((error: unknown) => error)
    expect(replay).toBe(first)
    expect(resolves).toBe(1)

    behavior.open = "ready"
    await Bun.sleep(30)
    await openReadyChannel(cell, sse)
    expect(resolves).toBe(2)
  })
})

describe("ambiguous settlement is never fabricated", () => {
  test("childState reports the owning generation's paused-ambiguous verdict, the current generation otherwise", async () => {
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    expect(await cell.childState(CHILD)).toBe("unknown")

    const a = fakeDriver("fixture-native")
    const b = fakeDriver("fixture-native")
    a.setState(CHILD, "paused-ambiguous")
    b.setState(OTHER, "busy")
    cell.adopt(generation(a), {}, cellDeps(() => {}))
    a.owned.add(CHILD)
    cell.adopt(generation(b), {}, cellDeps(() => {}))

    expect(await cell.childState(CHILD)).toBe("paused-ambiguous")
    expect(await cell.childState(OTHER)).toBe("busy")
    expect(await cell.childInspection(CHILD)).toMatchObject({ kind: "bound", paused: true, busy: false })
  })

  test("inFlightClaim reads every owner's live claim, the same claim admission refuses", () => {
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const b = fakeDriver("fixture-native")
    a.setInFlight(CHILD, "executing")
    b.setInFlight(OTHER, "admission")
    cell.adopt(generation(a), {}, cellDeps(() => {}))
    cell.adopt(generation(b), {}, cellDeps(() => {}))

    expect(cell.language.inFlightClaim(CHILD)).toBe("executing")
    expect(cell.language.inFlightClaim(OTHER)).toBe("admission")
    expect(cell.language.inFlightClaim("ses_child000000000000000003")).toBeUndefined()
  })
})

// ND-38 (REQ-NDEL-23): a withheld kind:"compaction" request that reaches the
// dormant fallthrough has no driver to fence it — the cell itself refuses
// loudly, naming the session and the no-generation class, instead of the
// silent empty finish benign auxiliary kinds keep.
describe("ND-38 dormant compaction fence", () => {
  const kindCall = (childSessionID: string, kind: string): LanguageModelV3CallOptions => ({
    prompt: [{ role: "user", content: [{ type: "text", text: "summarize the work" }] }],
    headers: {
      "x-opencode-session-id": childSessionID,
      "x-steward-kind": kind,
    },
  })
  // A generation that adopted, served and closed leaves the real dormant
  // route — current and owners both empty — with the journal sink still
  // wired from its adopt.
  const dormantCell = async (entries: Record<string, unknown>[]) => {
    const cell = createDispatchCell("fixture-native", "nd-delegate")
    const a = fakeDriver("fixture-native")
    const tokenA = {}
    cell.adopt(generation(a), tokenA, cellDeps((entry) => entries.push(entry)))
    await cell.retire(tokenA)
    cell.forget(tokenA)
    expect(cell.owners()).toHaveLength(0)
    return { cell, a }
  }

  test("a dormant compaction request refuses loudly — session and no-generation fence named and journaled", async () => {
    const entries: Record<string, unknown>[] = []
    const { cell, a } = await dormantCell(entries)

    const parts = await collect((await cell.language.doStream(kindCall(CHILD, "compaction"))).stream)

    expect(parts.map((part) => part.type)).toEqual(["stream-start", "error"])
    const message = errorMessageOf(parts)
    expect(message).toContain("compaction")
    expect(message).toContain(CHILD)
    expect(message).toContain("no generation owns this route")
    expect(a.streamed).toHaveLength(0)
    expect(entries.find((entry) => entry.event === "dispatch-cell.refused")).toMatchObject({
      reason: "compaction-fence",
      childSessionID: CHILD,
      kind: "compaction",
      fence: "no-generation",
    })
  })

  test("title, generate and unmarked requests on the same dormant route keep the benign auxiliary finish", async () => {
    const entries: Record<string, unknown>[] = []
    const { cell } = await dormantCell(entries)

    for (const kind of ["title", "generate"]) {
      const parts = await collect((await cell.language.doStream(kindCall(CHILD, kind))).stream)
      expect(parts.map((part) => part.type)).toEqual(["stream-start", "finish"])
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "auxiliary" } })
    }
    const unmarked = await collect(
      (
        await cell.language.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "say hi" }] }],
          headers: { "x-opencode-session-id": CHILD },
        })
      ).stream,
    )
    expect(unmarked.map((part) => part.type)).toEqual(["stream-start", "finish"])
    expect(unmarked.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "auxiliary" } })
    expect(entries.some((entry) => entry.event === "dispatch-cell.refused")).toBe(false)
  })
})
