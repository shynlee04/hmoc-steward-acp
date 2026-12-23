import { describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { Message, ToolCallPart, ToolResultPart } from "@opencode/ai/effect"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { sanitizeCompactionReplay, sanitizeContextReplay } from "../../src/delegation/context-replay"
import { classifyDivergence, planDelivery, planSeed } from "../../src/opencode/inputs/delivery"
import { projectHistory } from "../../src/opencode/inputs/history"
import { nativeDelivery, readBridgeResults } from "../../src/opencode/inputs/pairing"
import { consumedStamp, roleMarkerDigest } from "../../src/opencode/inputs/stamp"
import {
  classifyContextRow,
  classifySyntheticRow,
  collectFoldablePendingInputs,
  type ConsumedRow,
  type HistoryRow,
} from "../../src/opencode/inputs/wire-text"
import { foldWindow } from "../../src/opencode/native-checkpoint"

const modelRef = (providerID: string, id = "model-1"): Model.Ref => ({
  providerID: Provider.ID.make(providerID),
  id: Model.ID.make(id),
})

const replayEvent = (providerID: string, messages: SessionContext["messages"]): Pick<SessionContext, "model" | "messages"> => ({
  model: modelRef(providerID),
  messages,
})

const splitDelivery = (text: string): {
  readonly transcript?: readonly { readonly id: string; readonly kind: string; readonly text: string }[]
  readonly pending: readonly { readonly id: string; readonly kind: string; readonly text: string }[]
  readonly latest?: string
} => {
  const match = /<native-delivery>\n([\s\S]*)\n<\/native-delivery>/.exec(text)
  if (match === null) throw new Error(`missing native-delivery block in: ${text}`)
  const parsed: unknown = JSON.parse(match[1]!)
  if (typeof parsed !== "object" || parsed === null) throw new Error("expected object envelope")
  const transcript = Reflect.get(parsed, "transcript")
  const pending = Reflect.get(parsed, "pending")
  const latest = Reflect.get(parsed, "latest")
  if (!Array.isArray(pending)) throw new Error("expected pending array")
  return {
    ...(Array.isArray(transcript) ? { transcript } : {}),
    pending,
    ...(typeof latest === "string" ? { latest } : {}),
  }
}

describe("R2 history, replay & catch-up codecs", () => {
  test("sanitizeContextReplay replaces stripped providerExecuted pairs with readable plain-text summaries and zero raw tool parts (TRAP-1 / ADR-20A)", () => {
    const executedCall = ToolCallPart.make({
      id: "call_1",
      name: "read",
      input: { path: "README.md" },
      providerExecuted: true,
      providerMetadata: { antigravity: { sig: "s1" } },
    })
    const executedResult = ToolResultPart.make({
      id: "call_1",
      name: "read",
      result: { type: "text", value: "ok" },
      providerExecuted: true,
      providerMetadata: { antigravity: { sig: "s1" } },
    })
    const userMsg = Message.make({ id: "msg_u1", role: "user", content: "hello" })
    const emptiedAssistant = Message.make({ id: "msg_a1", role: "assistant", content: [executedCall, executedResult] })
    const mixedAssistant = Message.make({
      id: "msg_a2",
      role: "assistant",
      content: [{ type: "text", text: "kept text" }, executedCall, executedResult],
    })
    const event = replayEvent("google", [userMsg, emptiedAssistant, mixedAssistant])

    sanitizeContextReplay(event)
    expect(event.messages).toHaveLength(3)
    expect(event.messages[0]?.id).toBe("msg_u1")
    expect(event.messages[1]?.id).toBe("msg_a1")
    expect(event.messages[1]?.content).toEqual([{ type: "text", text: "[Prior tool activity: read(README.md) -> ok]" }])
    expect(event.messages[2]?.id).toBe("msg_a2")
    expect(event.messages[2]?.content).toEqual([
      { type: "text", text: "kept text" },
      { type: "text", text: "[Prior tool activity: read(README.md) -> ok]" },
    ])

    // Strictly idempotent and identical through sanitizeCompactionReplay.
    const snapshot = JSON.stringify(event.messages)
    sanitizeContextReplay(event)
    expect(JSON.stringify(event.messages)).toBe(snapshot)

    const compactionEvent = {
      ...replayEvent("openai", [userMsg, emptiedAssistant]),
      result: { summary: "compacted" },
    }
    sanitizeCompactionReplay(compactionEvent)
    expect(compactionEvent.messages.map((m) => m.id)).toEqual(["msg_u1", "msg_a1"])
    expect(compactionEvent.messages[1]?.content).toEqual([
      { type: "text", text: "[Prior tool activity: read(README.md) -> ok]" },
    ])
  })

  test("projectHistory serializes empty tool outputs, file outputs, errors, and interrupted tools totally without poisoning (BUG-11)", () => {
    const projected = projectHistory([
      { id: "msg_u1", type: "user", text: "inspect" },
      {
        id: "msg_a1",
        type: "assistant",
        finish: "tool-calls",
        content: [
          { type: "tool", id: "t_empty", name: "bash", state: { status: "completed", input: { command: "true" }, content: [] } },
          { type: "tool", id: "t_file", name: "read", state: { status: "completed", input: { path: "a.png" }, content: [{ type: "file", uri: "file:///a.png", mime: "image/png", name: "a.png" }] } },
          { type: "tool", id: "t_err", name: "edit", state: { status: "error", input: { path: "b.ts" }, error: { type: "tool.error", message: "denied" } } },
          { type: "tool", id: "t_stream", name: "bash", state: { status: "streaming", input: "{\"command\":\"sleep" } },
          { type: "tool", id: "t_run", name: "bash", state: { status: "running", input: { command: "pwd" } } },
        ],
      },
    ])
    expect(projected).not.toBe("invalid")
    if (projected === "invalid") return
    expect(projected).toHaveLength(2)
    const assistantText = projected[1]!.text
    expect(assistantText).toContain("[completed with empty output]")
    expect(assistantText).toContain("[file: a.png (image/png)]")
    expect(assistantText).toContain("[tool error: denied (tool.error)]")
    expect(assistantText).toContain("[tool interrupted before completion]")
  })

  test("projectHistory projects foreign native compaction providerContext/native windows when summary is empty (TRAP-2)", () => {
    for (const field of ["providerContext", "native"] as const) {
      const barrier = {
        id: "msg_cp_native",
        type: "compaction",
        status: "completed",
        summary: "",
        [field]: {
          messages: [
            { role: "user", content: [{ type: "text", text: "summarize repo" }] },
            {
              role: "assistant",
              content: [
                { type: "compaction", provider: "openai", encrypted: "enc_blob" },
                { type: "tool-call", id: "c1", name: "read", input: { path: "src/index.ts" } },
              ],
            },
            {
              role: "tool",
              content: [
                { type: "tool-result", id: "c1", name: "read", result: { type: "error-text", value: "missing" } },
              ],
            },
          ],
        },
      }
      const projected = projectHistory([
        { id: "msg_old", type: "user", text: "superseded" },
        barrier,
        { id: "msg_u2", type: "user", text: "after native compact" },
      ])
      expect(projected).not.toBe("invalid")
      if (projected === "invalid") return
      expect(projected).toHaveLength(2)
      expect(projected[0]?.kind).toBe("compaction")
      expect(projected[0]?.id).toBe("msg_cp_native")
      expect(projected[0]?.text).toContain("summarize repo")
      expect(projected[0]?.text).toContain("[encrypted provider compaction state]")
      expect(projected[0]?.text).toContain("[tool error: missing]")
      expect(projected[1]).toEqual({ id: "msg_u2", kind: "user", text: "after native compact" })
    }
  })

  test("promoted ses_fsub* children deliver <background-result> while unpromoted remain suppressed (BUG-13)", () => {
    const fsubID = "ses_fsub0123456789abcdef0123"
    const row = {
      id: "msg_sub1",
      type: "synthetic",
      text: `<background-result kind="subagent" sessionID="${fsubID}" state="completed">done</background-result>`,
      metadata: { source: "subagent", childID: fsubID, state: "completed" },
    }
    expect(classifySyntheticRow(row)).toBe("foreign-subagent")
    expect(classifyContextRow(row)).toBe("foreign-notice")
    expect(projectHistory([row])).toEqual([{ id: "msg_sub1", kind: "foreign-subagent", text: row.text }])
    expect(collectFoldablePendingInputs([row], new Set())).toEqual([])

    const promoted = new Set([fsubID])
    expect(classifySyntheticRow(row, promoted)).toBe("deliverable-background")
    expect(classifyContextRow(row, promoted)).toBe("synthetic")
    expect(projectHistory([row], promoted)).toEqual([{ id: "msg_sub1", kind: "user", text: row.text }])
    expect(collectFoldablePendingInputs([row], new Set(), promoted)).toEqual([
      { id: "msg_sub1", text: row.text, kind: "synthetic" },
    ])

    // BUG-13: pre-promotion notice IDs remain suppressed even after childID enters promotedChildIDs.
    const suppressed = new Set(["msg_sub1"])
    expect(classifySyntheticRow(row, promoted, suppressed)).toBe("foreign-subagent")
    expect(classifyContextRow(row, promoted, suppressed)).toBe("foreign-notice")
    expect(projectHistory([row], promoted, suppressed)).toEqual([{ id: "msg_sub1", kind: "foreign-subagent", text: row.text }])
    expect(collectFoldablePendingInputs([row], new Set(), promoted, suppressed)).toEqual([])
  })

  test("non-background !shell and multi-message batches catch up in chronological order and break after assistant response (BUG-19, BUG-20)", () => {
    const shellText = "The following shell command was executed by the user:\n\nCommand:\ngit status\n\nOutput:\nclean"
    const shellInfo = {
      id: "msg_sh1",
      type: "shell",
      command: "git status",
      status: "exited",
      output: { output: "clean" },
    }
    const bgShellInfo = {
      id: "msg_sh_bg",
      type: "shell",
      command: "sleep 1",
      status: "exited",
      metadata: { background: true },
    }
    expect(classifyContextRow(shellInfo)).toBe("user")
    expect(classifyContextRow(bgShellInfo)).toBe("other")

    const history = projectHistory([
      { id: "msg_u1", type: "user", text: "u1" },
      { id: "msg_a1", type: "assistant", text: "a1" },
      { id: "msg_u2", type: "user", text: "u2" },
      { id: "msg_u3", type: "user", text: "u3" },
      shellInfo,
      { id: "msg_a2", type: "assistant", text: "a2" },
      { id: "msg_u4", type: "user", text: "u4" },
    ])
    expect(history).not.toBe("invalid")
    if (history === "invalid") return
    expect(history[4]).toEqual({ id: "msg_sh1", kind: "shell", text: shellText })

    const stampRows: readonly ConsumedRow[] = [
      { id: "msg_u1", kind: "user", text: "u1" },
      { id: "msg_a1", kind: "other", text: "a1" },
      { id: "msg_u2", kind: "user", text: "u2" },
      { id: "msg_u3", kind: "user", text: "u3" },
      { id: "msg_sh1", kind: "user", text: shellText },
      { id: "msg_a2", kind: "other", text: "a2" },
      { id: "msg_u4", kind: "user", text: "u4" },
    ]
    const role = { agent: "build", system: "", updates: [] }
    const stamp = consumedStamp({ rows: stampRows, role, history })
    const divergence = classifyDivergence({ stamp, delivered: ["msg_u1"], caughtUp: new Set() })
    expect(divergence).toEqual({
      kind: "classified",
      catchUp: [
        { id: "msg_u2", kind: "user", text: "u2" },
        { id: "msg_u3", kind: "user", text: "u3" },
        { id: "msg_sh1", kind: "shell", text: shellText },
        { id: "msg_a2", kind: "assistant", text: "a2" },
      ],
      catchUpIds: ["msg_u2", "msg_u3", "msg_sh1"],
      rewound: [],
    })

    const plan = planDelivery({
      stamp,
      prompt: [
        { role: "user", text: "u1" },
        { role: "assistant", text: "a1" },
        { role: "user", text: "u2" },
        { role: "user", text: "u3" },
        { role: "user", text: shellText },
        { role: "assistant", text: "a2" },
        { role: "user", text: "u4" },
      ],
      delivered: ["msg_u1"],
      roleDelivery: { agent: "build", digest: roleMarkerDigest(role) },
    })
    expect(plan.kind).toBe("deliver")
    if (plan.kind !== "deliver") return
    const envelope = splitDelivery(plan.text)
    expect(envelope.transcript?.map((row) => row.id)).toEqual(["msg_u2", "msg_u3", "msg_sh1", "msg_a2"])
    expect(envelope.pending).toEqual([{ id: "msg_u4", kind: "user", text: "u4" }])
    expect(plan.catchUpRows).toEqual(["msg_u2", "msg_u3", "msg_sh1"])
    expect(plan.consumedInputs).toEqual(["msg_u1", "msg_u4"])

    // BUG-20: classifyDivergence & planDelivery surface newest completed compaction barrier ID even for providerContext.messages with summary: "".
    const nativeHistory: readonly HistoryRow[] = [
      { id: "msg_cp_native", kind: "compaction", text: "[user]\nprior" },
      { id: "msg_u5", kind: "user", text: "after compact" },
    ]
    const barrierStamp = consumedStamp({
      rows: [
        { id: "msg_cp_native", kind: "other", text: "[user]\nprior" },
        { id: "msg_u5", kind: "user", text: "after compact" },
      ],
      role,
      history: nativeHistory,
    })
    const barrierDiv = classifyDivergence({ stamp: barrierStamp, delivered: ["msg_u1"], caughtUp: new Set() })
    expect(barrierDiv).toEqual({
      kind: "classified",
      catchUp: [],
      catchUpIds: [],
      rewound: [],
      latestBarrierId: "msg_cp_native",
    })
    const barrierPlan = planDelivery({
      stamp: barrierStamp,
      prompt: [
        { role: "user", text: "[user]\nprior" },
        { role: "user", text: "after compact" },
      ],
      delivered: ["msg_u1"],
      roleDelivery: { agent: "build", digest: roleMarkerDigest(role) },
    })
    expect(barrierPlan.kind).toBe("deliver")
    if (barrierPlan.kind === "deliver") {
      expect(barrierPlan.latestBarrierId).toBe("msg_cp_native")
    }

    // planSeed also accepts empty-summary providerContext compaction rows cleanly.
    const seed = planSeed({
      stamp: barrierStamp,
      prompt: [
        { role: "user", text: "[user]\nprior" },
        { role: "user", text: "after compact" },
      ],
      priorCursor: ["msg_u1"],
      requireHistory: true,
    })
    expect(seed.kind).toBe("deliver")

    // Shard B CS-SEAM-05: an unpromoted ses_fsub* notice between an answered outside turn
    // and its assistant response must be excluded from catchUp so it never leaks into transcript.
    const fsubID = "ses_fsub0123456789abcdef0123"
    const fsubNoticeText = `<background-result kind="subagent" sessionID="${fsubID}" state="completed">suppressed</background-result>`
    const fsubHistory = projectHistory([
      { id: "msg_u1", type: "user", text: "u1" },
      { id: "msg_a1", type: "assistant", text: "a1" },
      { id: "msg_u2", type: "user", text: "outside turn" },
      {
        id: "msg_fsub1",
        type: "synthetic",
        text: fsubNoticeText,
        metadata: { source: "subagent", childID: fsubID, state: "completed" },
      },
      { id: "msg_a2", type: "assistant", text: "outside answer" },
      { id: "msg_u3", type: "user", text: "fresh follow-up" },
    ])
    expect(fsubHistory).not.toBe("invalid")
    if (fsubHistory === "invalid") return
    const fsubStamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: "u1" },
        { id: "msg_a1", kind: "other", text: "a1" },
        { id: "msg_u2", kind: "user", text: "outside turn" },
        { id: "msg_fsub1", kind: "foreign-notice", text: fsubNoticeText },
        { id: "msg_a2", kind: "other", text: "outside answer" },
        { id: "msg_u3", kind: "user", text: "fresh follow-up" },
      ],
      role,
      history: fsubHistory,
    })
    const fsubDiv = classifyDivergence({ stamp: fsubStamp, delivered: ["msg_u1"], caughtUp: new Set() })
    expect(fsubDiv).toEqual({
      kind: "classified",
      catchUp: [
        { id: "msg_u2", kind: "user", text: "outside turn" },
        { id: "msg_a2", kind: "assistant", text: "outside answer" },
      ],
      catchUpIds: ["msg_u2"],
      rewound: [],
    })
    const fsubPlan = planDelivery({
      stamp: fsubStamp,
      prompt: [
        { role: "user", text: "u1" },
        { role: "assistant", text: "a1" },
        { role: "user", text: "outside turn" },
        { role: "user", text: fsubNoticeText },
        { role: "assistant", text: "outside answer" },
        { role: "user", text: "fresh follow-up" },
      ],
      delivered: ["msg_u1"],
      roleDelivery: { agent: "build", digest: roleMarkerDigest(role) },
    })
    expect(fsubPlan.kind).toBe("deliver")
    if (fsubPlan.kind !== "deliver") return
    const fsubEnvelope = splitDelivery(fsubPlan.text)
    expect(fsubEnvelope.transcript?.map((row) => row.id)).toEqual(["msg_u2", "msg_a2"])
    expect(fsubEnvelope.pending).toEqual([{ id: "msg_u3", kind: "user", text: "fresh follow-up" }])
  })

  test("foldWindow and readBridgeResults handle all AI SDK v6 error and content tool result variants (BUG-11)", () => {
    const folded = foldWindow({
      sessionID: "ses_fold_variants",
      kind: "unbound",
      harness: "devin",
      messages: [
        { id: "msg_u1", role: "user", content: [{ type: "text", text: "run tools" }] },
        {
          id: "msg_t1",
          role: "tool",
          content: [
            { type: "tool-result", id: "c1", name: "t1", result: { type: "error-text", value: "text failure" } },
            { type: "tool-result", id: "c2", name: "t2", result: { type: "error-json", value: { code: 42 } } },
            { type: "tool-result", id: "c3", name: "t3", result: { type: "execution-denied", reason: "policy" } },
            { type: "tool-result", id: "c4", name: "t4", result: { type: "content", value: [] } },
            { type: "tool-result", id: "c5", name: "t5", result: { type: "content", value: [{ type: "file", uri: "file:///x.txt", mime: "text/plain", name: "x.txt" }] } },
          ],
        },
        { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "done" }] },
      ],
    })
    expect(folded.kind).toBe("folded")
    if (folded.kind === "folded") {
      expect(folded.transcript).toContain("[tool t1 (c1)] error: text failure")
      expect(folded.transcript).toContain('[tool t2 (c2)] error: {"code":42}')
      expect(folded.transcript).toContain("[tool t3 (c3)] denied: policy")
      expect(folded.transcript).toContain("[tool t4 (c4)] result: [completed with empty output]")
      expect(folded.transcript).toContain("[file: x.txt (text/plain)]")
    }

    const mediaContent: Array<{ type: "text"; text: string }> = []
    Reflect.set(mediaContent, 0, { type: "media", media: { mediaType: "image/png" }, filename: "shot.png" })
    const bridgePrompt: LanguageModelV3Prompt = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "b1",
            toolName: "hivemind-delegate",
            output: { type: "error-text", value: "boom" },
          },
          {
            type: "tool-result",
            toolCallId: "b2",
            toolName: "hivemind-delegate",
            output: { type: "execution-denied", reason: "blocked" },
          },
          {
            type: "tool-result",
            toolCallId: "b3",
            toolName: "hivemind-delegate",
            output: { type: "json", value: { ok: true } },
          },
          {
            type: "tool-result",
            toolCallId: "b4",
            toolName: "hivemind-delegate",
            output: { type: "content", value: [] },
          },
          {
            type: "tool-result",
            toolCallId: "b5",
            toolName: "hivemind-delegate",
            output: {
              type: "content",
              value: mediaContent,
            },
          },
        ],
      },
    ]
    expect(readBridgeResults(bridgePrompt)).toEqual([
      { callId: "b1", toolName: "hivemind-delegate", text: "boom", failed: true },
      { callId: "b2", toolName: "hivemind-delegate", text: "blocked", failed: true },
      { callId: "b3", toolName: "hivemind-delegate", text: '{"ok":true}', failed: false },
      { callId: "b4", toolName: "hivemind-delegate", text: "[completed with empty output]", failed: false },
      { callId: "b5", toolName: "hivemind-delegate", text: "[media image/png shot.png]", failed: false },
    ])
  })

  test("classifyDivergence excludes foreign-subagent history rows even when omitted from stamp.rows", () => {
    const fsubID = "ses_fsub0123456789abcdef0123"
    const fsubText = `<background-result kind="subagent" sessionID="${fsubID}" state="completed">suppressed</background-result>`
    const history = projectHistory([
      { id: "msg_u1", type: "user", text: "u1" },
      { id: "msg_a1", type: "assistant", text: "a1" },
      { id: "msg_u2", type: "user", text: "outside turn" },
      { id: "msg_fsub_unlisted", type: "synthetic", text: fsubText, metadata: { source: "subagent", childID: fsubID, state: "completed" } },
      { id: "msg_a2", type: "assistant", text: "outside answer" },
      { id: "msg_u3", type: "user", text: "fresh" },
    ])
    expect(history).not.toBe("invalid")
    if (history === "invalid") return
    const stamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: "u1" },
        { id: "msg_a1", kind: "other", text: "a1" },
        { id: "msg_u2", kind: "user", text: "outside turn" },
        { id: "msg_a2", kind: "other", text: "outside answer" },
        { id: "msg_u3", kind: "user", text: "fresh" },
      ],
      role: { agent: "build", system: "", updates: [] },
      history,
    })
    const divergence = classifyDivergence({ stamp, delivered: ["msg_u1"], caughtUp: new Set() })
    expect(divergence).toEqual({
      kind: "classified",
      catchUp: [
        { id: "msg_u2", kind: "user", text: "outside turn" },
        { id: "msg_a2", kind: "assistant", text: "outside answer" },
      ],
      catchUpIds: ["msg_u2"],
      rewound: [],
    })
  })

  test("nativeDelivery escapes slash-command tokens via RFC 8259 \\/ while preserving file paths and lossless JSON round-trip", () => {
    const slashText = 'try /compact or\n/teamwork and (/plan) ["/boost"] "/swarm" in src/foo/bar.ts'
    const transcriptText = "previous /compact note at src/opencode/inputs/pairing.ts"
    const rendered = nativeDelivery({
      transcript: [{ id: "msg_t1", kind: "user", text: transcriptText }],
      pending: [{ id: "msg_p1", kind: "user", text: slashText }],
      latest: "msg_p1",
    })
    const body = rendered.slice("<native-delivery>\n".length, rendered.length - "\n</native-delivery>".length)
    expect(body).toContain("\\/compact")
    expect(body).toContain("\\n\\/teamwork")
    expect(body).toContain("(\\/plan)")
    expect(body).toContain('[\\"\\/boost\\"]')
    expect(body).toContain('\\"\\/swarm\\"')
    expect(body).toContain("src/foo/bar.ts")
    expect(body).toContain("src/opencode/inputs/pairing.ts")
    expect(body).not.toMatch(/(?<=\\n|[\s"'(\[])\/(?=(?:compact|teamwork|plan|boost|swarm)\b)/)
    const parsed = splitDelivery(rendered)
    expect(parsed.transcript).toEqual([{ id: "msg_t1", kind: "user", text: transcriptText }])
    expect(parsed.pending).toEqual([{ id: "msg_p1", kind: "user", text: slashText }])
    expect(parsed.latest).toBe("msg_p1")

    const unescaped = nativeDelivery({
      transcript: [{ id: "msg_t1", kind: "user", text: transcriptText }],
      pending: [{ id: "msg_p1", kind: "user", text: slashText }],
      latest: "msg_p1",
      escapeSlashCommands: false,
    })
    expect(unescaped).not.toContain("\\/compact")
    expect(unescaped).toContain("/compact")
  })
})
