import { describe, expect, test } from "bun:test"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { registerContextReplay, sanitizeContextReplay } from "../src/delegation/context-replay"

type Part = SessionContext["messages"][number]["content"][number]
type Message = SessionContext["messages"][number]

// Assembled-hook fixtures mirror what `to-llm-message.ts` emits: `id`/`name`
// fields, `providerExecuted` on both pair halves, and providerMetadata already
// re-keyed (or dropped) for the destination. The carrier live-emit shape
// (`toolCallId`/`toolName`) never reaches this seam.
const call = (id: string, provider?: string, executed = true): Part =>
  ({
    type: "tool-call",
    id,
    name: "read",
    input: { path: "/repo/file.ts" },
    providerExecuted: executed,
    ...(provider === undefined ? {} : { providerMetadata: { [provider]: { marker: { id } } } }),
  }) as Part

const result = (id: string, provider?: string, executed = true): Part =>
  ({
    type: "tool-result",
    id,
    name: "read",
    result: { type: "text", value: `observed ${id}` },
    providerExecuted: executed,
    ...(provider === undefined ? {} : { providerMetadata: { [provider]: { marker: { id } } } }),
  }) as Part

const assistant = (content: Part[]): Message => ({ id: "msg_a", role: "assistant", content }) as Message
const user = (text: string): Message => ({ id: "msg_u", role: "user", content: [{ type: "text", text }] }) as Message
const toolMessage = (id: string): Message =>
  ({ id: "msg_t", role: "tool", content: [result(id, undefined, false)] }) as Message

const eventFor = (providerID: string, messages: Message[]): SessionContext =>
  ({ model: { providerID, id: "deepseek-v4.1-flash", variant: "max" }, messages }) as unknown as SessionContext

const types = (message: Message): string[] => message.content.map((part) => part.type)
const ids = (message: Message): string[] => message.content.map((part) => (part as { id?: string }).id ?? "")
const textOf = (part: Part | undefined): string =>
  part !== undefined && (part.type === "text" || part.type === "reasoning") && typeof part.text === "string"
    ? part.text
    : ""

// Compact persisted observation shape (post-MH-50): bodies project to name +
// char-count descriptors under providerMetadata[<provider>][<metaKey>] —
// rawInputChars/rawOutputChars, textChars, and diff identity plus line counts.
// These rows pin that the strip verdict keeps reading the provider key alone.
const observationSnapshot = (): Record<string, unknown> => ({
  kind: "read",
  status: "completed",
  title: "read /repo/file.ts",
  foreignToolName: "read",
  childSessionID: "ses_child",
  foreignSessionID: "foreign-1",
  turn: 2,
  toolCallId: "obs#1",
  rawInputChars: 204800,
  rawOutputChars: 204800,
  blocks: [
    { type: "text", textChars: 204800 },
    { type: "diff", path: "/repo/file.ts", oldLines: 4, newLines: 9 },
  ],
  diffs: [{ type: "diff", path: "/repo/file.ts", oldLines: 4, newLines: 9 }],
  lifecycle: [
    { event: "call", status: "in_progress" },
    { event: "update", status: "completed" },
  ],
  missing: [],
})

const observationMeta = (provider: string, metaKey: string): Record<string, unknown> => ({
  [provider]: { [metaKey]: observationSnapshot() },
})

const observationCall = (id: string, providerMetadata: Record<string, unknown>, executed = true): Part =>
  ({
    type: "tool-call",
    id,
    name: "read",
    input: { path: "/repo/file.ts" },
    providerExecuted: executed,
    providerMetadata,
  }) as Part

const observationResult = (id: string, providerMetadata: Record<string, unknown>, executed = true): Part =>
  ({
    type: "tool-result",
    id,
    name: "read",
    result: { type: "text", value: `observed ${id}` },
    providerExecuted: executed,
    providerMetadata,
  }) as Part

describe("sanitizeContextReplay", () => {
  test("the failing shape: unmarked carrier pairs are stripped at a foreign destination", () => {
    const messages = [
      user("continue"),
      assistant([
        { type: "text", text: "calling the foreign tool" } as Part,
        { type: "reasoning", text: "thinking" } as Part,
        call("read:0#a"),
        result("read:0#a"),
        call("read:0#b"),
        result("read:0#b"),
      ]),
      assistant([call("bash:1#c"), result("bash:1#c", "anthropic")]),
      assistant([call("local:2#d", undefined, false)]),
      toolMessage("local:2#d"),
    ]
    const event = eventFor("opencode-go", messages)
    sanitizeContextReplay(event)
    const survivors = event.messages[1]!
    expect(types(survivors)).toEqual(["text", "reasoning", "text"])
    expect(textOf(survivors.content[2])).toContain("[Prior tool activity:")
    // Marked non-carrier hosted pair survives; local call + tool message stay.
    expect(types(event.messages[2]!)).toEqual(["tool-call", "tool-result"])
    expect(event.messages[3]!.content).toHaveLength(1)
    expect(event.messages[4]).toBe(messages[4])
    expect(event.messages[0]).toBe(messages[0])
  })

  test("same-carrier destination keeps every part untouched", () => {
    const messages = [
      assistant([call("read:0#a"), result("read:0#a"), call("x#b", "devin-native"), result("x#b", "devin-native")]),
      assistant([call("y#c"), result("y#c", "anthropic")]),
    ]
    const event = eventFor("devin-native", messages)
    sanitizeContextReplay(event)
    expect(event.messages[0]!.content).toHaveLength(4)
    expect(event.messages[1]!.content).toHaveLength(2)
  })

  test("a carrier-marked pair is stripped when the destination is a different provider and replaced by a readable text summary", () => {
    const event = eventFor("opencode-go", [assistant([call("x#a", "devin-native"), result("x#a", "devin-native")])])
    sanitizeContextReplay(event)
    expect(event.messages).toHaveLength(1)
    expect(types(event.messages[0]!)).toEqual(["text"])
    expect(textOf(event.messages[0]!.content[0])).toContain("[Prior tool activity:")
  })

  test("a carrier-marked pair is stripped at a different carrier destination and replaced by a readable text summary", () => {
    const event = eventFor("antigravity-native", [
      assistant([call("x#a", "devin-native"), result("x#a", "devin-native")]),
    ])
    sanitizeContextReplay(event)
    expect(event.messages).toHaveLength(1)
    expect(types(event.messages[0]!)).toEqual(["text"])
    expect(textOf(event.messages[0]!.content[0])).toContain("[Prior tool activity:")
  })

  test("a marked non-carrier pair is never touched", () => {
    const event = eventFor("opencode-go", [assistant([call("ws#1", "anthropic"), result("ws#1", "anthropic")])])
    sanitizeContextReplay(event)
    expect(event.messages[0]!.content).toHaveLength(2)
  })

  test("a stripped result never leaves its executed call orphaned", () => {
    const event = eventFor("opencode-go", [
      assistant([{ type: "text", text: "before" } as Part, call("o#1"), result("o#1"), call("lone#2"), { type: "text", text: "after" } as Part]),
    ])
    sanitizeContextReplay(event)
    expect(types(event.messages[0]!)).toEqual(["text", "text", "text"])
    expect(ids(event.messages[0]!)).toEqual(["", "", ""])
    const texts = event.messages[0]!.content.map((p) => textOf(p) || p.type)
    expect(texts[0]).toBe("before")
    expect(texts[1]).toBe("after")
    expect(texts[2]).toContain("[Prior tool activity:")
  })

  test("idempotent across repeated passes", () => {
    const event = eventFor("opencode-go", [assistant([call("a#1"), result("a#1"), { type: "text", text: "t" } as Part])])
    sanitizeContextReplay(event)
    const once = event.messages[0]!.content.length
    sanitizeContextReplay(event)
    sanitizeContextReplay(event)
    expect(event.messages[0]!.content).toHaveLength(once)
    expect(types(event.messages[0]!)).toEqual(["text", "text"])
  })

  test("never throws on malformed events", () => {
    expect(() => sanitizeContextReplay({} as SessionContext)).not.toThrow()
    expect(() => sanitizeContextReplay({ model: {}, messages: "nope" } as unknown as SessionContext)).not.toThrow()
    expect(() =>
      sanitizeContextReplay(
        eventFor("opencode-go", [
          { role: "assistant", content: null } as unknown as Message,
          { role: "assistant", content: [null, 5, { type: "tool-result" }] } as unknown as Message,
        ]),
      ),
    ).not.toThrow()
  })

  test("compact-shape marked pairs pass untouched at their own carrier destination", () => {
    const carriers: ReadonlyArray<readonly [provider: string, metaKey: string]> = [
      ["devin-native", "devin"],
      ["antigravity-native", "antigravity"],
      ["claude-acp", "claude-acp"],
    ]
    for (const [provider, metaKey] of carriers) {
      const callMeta = observationMeta(provider, metaKey)
      const resultMeta = observationMeta(provider, metaKey)
      const callPart = observationCall("obs#1", callMeta)
      const resultPart = observationResult("obs#1", resultMeta)
      const event = eventFor(provider, [assistant([{ type: "text", text: "ctx" } as Part, callPart, resultPart])])
      sanitizeContextReplay(event)
      const kept = event.messages[0]!.content
      expect(kept).toHaveLength(3)
      expect(kept[1]).toBe(callPart)
      expect(kept[2]).toBe(resultPart)
      expect((callPart as { input?: unknown }).input).toEqual({ path: "/repo/file.ts" })
      expect((resultPart as { result?: { value?: string } }).result?.value).toBe("observed obs#1")
      expect((callPart as { providerMetadata?: unknown }).providerMetadata).toBe(callMeta)
      expect((resultPart as { providerMetadata?: unknown }).providerMetadata).toBe(resultMeta)
    }
  })

  test("compact-shape marked pairs strip at mismatched carrier and foreign destinations", () => {
    const cases: ReadonlyArray<readonly [provider: string, metaKey: string, destination: string]> = [
      ["devin-native", "devin", "antigravity-native"],
      ["devin-native", "devin", "claude-acp"],
      ["devin-native", "devin", "opencode-go"],
      ["antigravity-native", "antigravity", "devin-native"],
      ["antigravity-native", "antigravity", "claude-acp"],
      ["antigravity-native", "antigravity", "opencode-go"],
      ["claude-acp", "claude-acp", "devin-native"],
      ["claude-acp", "claude-acp", "antigravity-native"],
      ["claude-acp", "claude-acp", "opencode-go"],
    ]
    for (const [provider, metaKey, destination] of cases) {
      const event = eventFor(destination, [
        assistant([
          { type: "text", text: "kept" } as Part,
          observationCall("x#1", observationMeta(provider, metaKey)),
          observationResult("x#1", observationMeta(provider, metaKey)),
        ]),
      ])
      sanitizeContextReplay(event)
      expect(types(event.messages[0]!)).toEqual(["text", "text"])
      expect(textOf(event.messages[0]!.content[1])).toContain("[Prior tool activity:")
    }
    // Unsettled results duplicate provenance siblings beside the metaKey; the
    // provider key still owns the verdict.
    const unsettledMeta = {
      "devin-native": {
        devin: {
          ...observationSnapshot(),
          foreignToolCallId: "foreign-call-9",
          rawStatus: "in_progress",
          terminalReason: "turn_end_without_terminal_update",
        },
        foreignToolCallId: "foreign-call-9",
        rawStatus: "in_progress",
        terminalReason: "turn_end_without_terminal_update",
      },
    }
    const foreign = eventFor("antigravity-native", [
      assistant([observationCall("u#9", unsettledMeta), observationResult("u#9", unsettledMeta)]),
    ])
    sanitizeContextReplay(foreign)
    expect(foreign.messages).toHaveLength(1)
    expect(types(foreign.messages[0]!)).toEqual(["text"])
    expect(textOf(foreign.messages[0]!.content[0])).not.toContain("foreign-1")
    const own = eventFor("devin-native", [
      assistant([observationCall("u#9", unsettledMeta), observationResult("u#9", unsettledMeta)]),
    ])
    sanitizeContextReplay(own)
    expect(own.messages[0]!.content).toHaveLength(2)
  })

  test("the strip verdict reads the registered provider key, not the persisted body", () => {
    // A devin-shaped snapshot under a non-provider top-level key is marked
    // foreign metadata, not a carrier mark. REQ-HARN-33 moved the canonical
    // Provider ID to the Harness id, which is also the observation metaKey —
    // so the "metaKey name alone" lookalike is now a genuine carrier key and
    // can no longer distinguish the two. A non-carrier provider key carrying
    // the same body keeps proving the body itself never marks a pair.
    const foreignKeyed = observationMeta("anthropic", "devin")
    const nonCarrierKeyed = { "opencode-go": observationSnapshot() }
    for (const destination of ["devin", "antigravity", "opencode-go"]) {
      const markedForeign = eventFor(destination, [
        assistant([observationCall("fk#1", foreignKeyed), observationResult("fk#1", foreignKeyed)]),
      ])
      sanitizeContextReplay(markedForeign)
      expect(markedForeign.messages[0]!.content).toHaveLength(2)
      const keyLookalike = eventFor(destination, [
        assistant([observationCall("lk#1", nonCarrierKeyed), observationResult("lk#1", nonCarrierKeyed)]),
      ])
      sanitizeContextReplay(keyLookalike)
      expect(keyLookalike.messages[0]!.content).toHaveLength(2)
    }
    // providerExecuted is the other observed gate: an unexecuted carrier-marked
    // pair survives even at a foreign destination.
    const unexecuted = eventFor("opencode-go", [
      assistant([
        observationCall("off#1", observationMeta("devin-native", "devin"), false),
        observationResult("off#1", observationMeta("devin-native", "devin"), false),
      ]),
    ])
    sanitizeContextReplay(unexecuted)
    expect(unexecuted.messages[0]!.content).toHaveLength(2)
  })
})

describe("registerContextReplay", () => {
  test("registers one handler for context, compaction and generate", async () => {
    const captured: { name: string; callback: (event: SessionContext) => void }[] = []
    const ctx = {
      session: {
        hook: async (name: string, callback: (event: SessionContext) => void) => {
          captured.push({ name, callback })
          return { dispose: async () => {} }
        },
      },
    }
    const registrations = await registerContextReplay(ctx as never)
    expect(captured.map((row) => row.name)).toEqual(["context", "compaction", "generate"])
    expect(registrations).toHaveLength(3)
    for (const row of captured) {
      const event = eventFor("opencode-go", [assistant([call("a#1"), result("a#1")])])
      expect(() => row.callback(event)).not.toThrow()
      expect(event.messages).toHaveLength(1)
      expect(types(event.messages[0]!)).toEqual(["text"])
      expect(textOf(event.messages[0]!.content[0])).toContain("[Prior tool activity:")
    }
  })
})
