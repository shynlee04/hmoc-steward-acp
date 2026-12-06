import { describe, expect, test } from "bun:test"
import {
  CANONICAL_PROTOCOL_VERSION,
  CANONICAL_SESSION_UPDATE_TAGS,
  classifySessionUpdateTag,
  preserveCustomSessionUpdate,
  preserveOpenStateUpdate,
  preserveOpenTypeVariant,
  preserveUnknownSessionUpdate,
} from "../../src/protocol/canonical"
import type { CanonicalSessionUpdate } from "../../src/protocol/canonical"

const STABLE_TAGS = [
  "user_message_chunk",
  "user_message",
  "agent_message_chunk",
  "agent_message",
  "agent_thought_chunk",
  "agent_thought",
  "state_update",
  "tool_call_content_chunk",
  "tool_call_update",
  "terminal_update",
  "terminal_output_chunk",
  "plan_update",
  "plan_removed",
  "available_commands_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
  "notice",
  "compaction_update",
  "compaction_summary_chunk",
  "replay_complete",
  "subagent_update",
  "session_message",
  "session_message_chunk",
] as const

describe("canonical ACP v2 session update vocabulary", () => {
  test("pins the protocol version and the 24 stable tags in schema order", () => {
    expect(CANONICAL_PROTOCOL_VERSION).toBe(2)
    expect(CANONICAL_SESSION_UPDATE_TAGS).toEqual(STABLE_TAGS)
    expect(new Set(CANONICAL_SESSION_UPDATE_TAGS).size).toBe(24)
  })

  test("classifies every named stable tag", () => {
    for (const tag of STABLE_TAGS) expect(classifySessionUpdateTag(tag)).toBe("named")
  })

  test("preserves implementation and future tags as open branches", () => {
    expect(classifySessionUpdateTag("_vendor_extension")).toBe("custom")
    expect(classifySessionUpdateTag("future_session_update")).toBe("unknown")
    expect(classifySessionUpdateTag("")).toBe("unknown")
  })

  test("every named branch carries its tag and payload", () => {
    const samples = [
      { sessionUpdate: "user_message_chunk", messageId: "m-1", content: { type: "text", text: "hello" } },
      { sessionUpdate: "user_message", messageId: "m-1" },
      { sessionUpdate: "agent_message_chunk", messageId: "m-2", content: { type: "text", text: "hi" } },
      { sessionUpdate: "agent_message", messageId: "m-2" },
      { sessionUpdate: "agent_thought_chunk", messageId: "m-3", content: { type: "text", text: "why" } },
      { sessionUpdate: "agent_thought", messageId: "m-3" },
      { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      {
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: "tool-1",
        content: { type: "content", content: { type: "text", text: "out" } },
      },
      { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" },
      { sessionUpdate: "terminal_update", terminalId: "term-1" },
      { sessionUpdate: "terminal_output_chunk", terminalId: "term-1", data: "eA==" },
      { sessionUpdate: "plan_update", plan: { type: "markdown", planId: "plan-1", content: "# Plan" } },
      { sessionUpdate: "plan_removed", planId: "plan-1" },
      { sessionUpdate: "available_commands_update", availableCommands: [] },
      { sessionUpdate: "config_option_update", configOptions: [] },
      { sessionUpdate: "session_info_update" },
      { sessionUpdate: "usage_update", used: 10, size: 100 },
      { sessionUpdate: "notice", severity: "info", title: "Notice" },
      { sessionUpdate: "compaction_update", compactionId: "compact-1" },
      { sessionUpdate: "compaction_summary_chunk", compactionId: "compact-1", content: { type: "text", text: "sum" } },
      { sessionUpdate: "replay_complete" },
      { sessionUpdate: "subagent_update", sessionId: "child-1" },
      { sessionUpdate: "session_message", messageId: "m-4" },
      { sessionUpdate: "session_message_chunk", messageId: "m-4", content: { type: "text", text: "note" } },
    ] satisfies readonly CanonicalSessionUpdate[]

    expect(samples.map((sample) => sample.sessionUpdate)).toEqual([...STABLE_TAGS])
  })

  test("preserves open update values without collapsing named branches", () => {
    const custom = preserveCustomSessionUpdate({ sessionUpdate: "_vendor_extension", payload: { ok: true } })
    const unknown = preserveUnknownSessionUpdate({ sessionUpdate: "future_session_update" })
    const direct: CanonicalSessionUpdate = { sessionUpdate: "_direct_extension", payload: true }

    expect(custom).toMatchObject({ sessionUpdate: "_vendor_extension", payload: { ok: true } })
    expect(unknown).toMatchObject({ sessionUpdate: "future_session_update" })
    expect(direct.sessionUpdate).toBe("_direct_extension")
    expect(preserveCustomSessionUpdate({ sessionUpdate: "future_session_update" })).toBeUndefined()
    expect(preserveUnknownSessionUpdate({ sessionUpdate: "_vendor_extension" })).toBeUndefined()
    expect(preserveUnknownSessionUpdate({ sessionUpdate: "state_update" })).toBeUndefined()
    expect(preserveUnknownSessionUpdate({ sessionUpdate: 42 })).toBeUndefined()

    const updates: readonly CanonicalSessionUpdate[] = custom === undefined || unknown === undefined ? [] : [custom, unknown]
    expect(updates.map((update) => update.sessionUpdate)).toEqual(["_vendor_extension", "future_session_update"])
  })

  test("preserves open typed and state branches as branded evidence", () => {
    expect(preserveOpenTypeVariant({ type: "_vendor_block", payload: { ok: true } })).toMatchObject({
      type: "_vendor_block",
      payload: { ok: true },
    })
    expect(preserveOpenStateUpdate({ state: "throttled", retryAfterMs: 1000 })).toMatchObject({
      state: "throttled",
      retryAfterMs: 1000,
    })
    expect(preserveOpenTypeVariant({ type: 1 })).toBeUndefined()
    expect(preserveOpenStateUpdate({ state: null })).toBeUndefined()
  })
})
