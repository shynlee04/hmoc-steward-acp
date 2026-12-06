// Regression: host-valid durable rows must never be reported as a corrupt
// transcript.
//
// Owner-visible symptom under repair:
//   native delegation: the durable transcript could not be verified — a
//   corrupt, incomplete or unsupported row pauses seeding — paused with no
//   foreign effects
// `planSeed` emits that pause only when the context hook projected
// `history: "invalid"`, and one host-valid row is enough to poison every later
// fresh-trajectory seed of that session. The seam driven here is the real one:
// `projectHistory` (the hook's durable listing projection) composed with
// `planSeed` (the driver's seeding plan).
//
// Fixture shapes and expected semantics come from the pinned host source,
// never from a user's store and never from a live-session inference:
//   packages/schema/src/session-message.ts:297-321   SessionMessage.Info union
//   @opencode/client@2.1.4 generated types.d.ts:3436  installed host union
//   packages/core/src/session/instructions.ts:74-78   instruction synthetic
//   packages/core/src/session/runner/llm.ts:35-36,284 continuation synthetic
//   packages/core/src/session/runner/llm.ts:299-327  stale barrier → failed
//   packages/core/src/session/runner/to-llm-message.ts:287-288  synthetic.text
//     lowers as user-role model context carrying its durable id
//   packages/core/src/session/runner/to-llm-message.ts:269-283  user skills
//     text rides model context before the turn text; files lower per mime;
//     agents ride message metadata only
//   packages/core/src/session/runner/to-llm-message.ts:306-307  a non-completed
//     compaction lowers to no model context at all
//   packages/core/src/session/history.ts:78-91 + session/store.ts:179  the
//     context listing starts at the latest completed compaction, so
//     pre-barrier rows are never visible
//   packages/schema/src/prompt.ts:27-43              Prompt.FileAttachment
//
// Which single row the reporting user's session actually holds is being
// established separately. These tests claim only that each shape below is
// host-valid and that the projection must not call it corrupt nor drop the
// content the host itself would send.
//
// Deliberately not asserted, because the safe behavior is unresolved:
//   - a `running` compaction barrier (session-message.ts:247-254) is
//     transient: the host settles stale ones to `failed` at runner start, so
//     the existing "invalid" pin for it is left alone.
//   - `running`/`streaming` tool parts are settled by the host at restart
//     (runner/llm.ts:329-354), so they are not durable history.
//   - no "a completed barrier supersedes an earlier invalid row" case: the
//     host already bounds the listing at the latest completed compaction, so
//     that row is not visible here at all.

import { describe, expect, test } from "bun:test"

import { consumedStamp, planSeed, projectHistory, type HistoryRow } from "../src/opencode/native-inputs"
import { deliveryRowTexts } from "./support/native-inputs"

const TRANSCRIPT_PAUSE =
  "the durable transcript could not be verified — a corrupt, incomplete or unsupported row pauses seeding"

const liveRow = { id: "msg_live", kind: "user", text: "next" } as const

// The exact composition the context hook and `planSeed` perform on a rebind:
// the hook projects the whole durable listing into the stamp, the driver seeds
// a fresh trajectory from it with the binding's consumed cursor riding along.
const seededPlan = (listing: readonly unknown[], priorCursor: readonly string[] = ["msg_u1"]) =>
  planSeed({
    stamp: consumedStamp({
      rows: [liveRow],
      role: { agent: "devin-delegate", system: "", updates: [] },
      history: projectHistory(listing),
    }),
    prompt: [
      { role: "system", text: "" },
      { role: "user", text: liveRow.text },
    ],
    priorCursor,
    requireHistory: true,
  })

const delivered = (plan: ReturnType<typeof seededPlan>) => {
  if (plan.kind !== "deliver") throw new Error(`expected a seeded delivery, got ${JSON.stringify(plan)}`)
  // ND-37: the wire text is the canonical envelope; the flat row join these
  // assertions were written against is its transcript+pending text sequence.
  return { ...plan, text: deliveryRowTexts(plan.text).join("\n\n") }
}

const projectedRows = (listing: readonly unknown[]): readonly HistoryRow[] => {
  const projected = projectHistory(listing)
  if (projected === "invalid") throw new Error("host-valid rows must not project as an unverifiable transcript")
  return projected
}

const userRow = (id: string, text: string, sidecars: Record<string, unknown> = {}) => ({
  id,
  type: "user",
  text,
  time: { created: 1_750_000_000_000 },
  ...sidecars,
})

const assistantRow = (id: string, text: string) => ({
  id,
  type: "assistant",
  agent: "build",
  model: { providerID: "devin-native", id: "nd-delegate" },
  content: [{ type: "text", text }],
  time: { created: 1_750_000_000_001 },
})

const idleRow = (id: string) => ({ id, type: "idle", outcome: "succeeded", time: { created: 1_750_000_000_002 } })

const PNG_BASE64 = ["iVBORw0KGgo", "AAAANSUhEUg=="].join("")
const ulid = (prefix: "msg" | "sh", ...parts: readonly string[]) => `${prefix}_${parts.join("")}`

// Act On #2: unsupported binary media attachments (images/PDFs) are rewritten
// using `unsupportedMediaText` so the transcript never leaks base64, preserves
// user prose, and keeps attachment-only prompts non-empty for cold rebind.
const assertBinaryRewrittenWithoutPoisoning = (
  listing: readonly unknown[],
  expectedText: string,
  priorCursor: readonly string[] = [],
) => {
  const projected = projectHistory(listing)
  expect(projected).not.toBe("invalid")
  if (projected === "invalid") return
  expect(projected.length).toBeGreaterThan(0)
  expect(projected.map((row) => row.text).join("\n")).toBe(expectedText)
  expect(projected.map((row) => row.text).join("\n")).not.toContain(PNG_BASE64)
  const plan = delivered(seededPlan(listing, priorCursor))
  expect(plan.text).toBe(`${expectedText}\n\nnext`)
  return plan
}

describe("host-valid durable rows keep the transcript verifiable", () => {
  test("an AGENTS.md instruction synthetic is host user context, preserved with its durable id", () => {
    // instructions.ts:74-78 publishes text "Instructions from: <path>" plus
    // metadata.instruction.paths; message-updater.ts:164 projects it to this
    // exact synthetic row, and to-llm-message.ts:287-288 lowers it as user-role
    // model context under its own id. Every session that loads instruction
    // files has one.
    const instruction = {
      id: ulid("msg", "01HX9K2M4P6R", "8T0V2W4Y6Z8A"),
      type: "synthetic",
      text: "Instructions from: /repo/AGENTS.md\n# Repo rules\n\nRun bun test from the repository root.",
      description: "Loaded AGENTS.md",
      metadata: { instruction: { paths: ["/repo/AGENTS.md"] } },
      time: { created: 1_750_000_000_003 },
    }
    const listing = [
      userRow("msg_u1", "first question"),
      assistantRow("msg_a1", "first answer"),
      instruction,
      idleRow("msg_idle_1"),
      userRow("msg_u2", "second question"),
    ]

    expect(projectHistory(listing)).toEqual([
      { id: "msg_u1", kind: "user", text: "first question" },
      { id: "msg_a1", kind: "assistant", text: "first answer" },
      { id: instruction.id, kind: "user", text: instruction.text },
      { id: "msg_u2", kind: "user", text: "second question" },
    ])

    const plan = delivered(seededPlan(listing))
    expect(plan.text).toBe(
      `first question\n\nfirst answer\n\n${instruction.text}\n\nsecond question\n\nnext`,
    )
    expect(plan.consumedInputs).toEqual(["msg_u1", "msg_a1", instruction.id, "msg_u2", "msg_live"])
  })

  test("the interrupted-stream continuation synthetic is host user context, preserved with its durable id", () => {
    // runner/llm.ts:284 publishes this literal with no metadata at all, and
    // to-llm-message.ts:287-288 lowers it as user-role model context.
    const continuation = {
      id: ulid("msg", "01J0A2B4C6D8", "E0F2G4H6J8K0"),
      type: "synthetic",
      text: "The previous response was interrupted. Continue from where you left off without repeating completed content.",
      time: { created: 1_750_000_000_003 },
    }
    const listing = [
      userRow("msg_u1", "first question"),
      assistantRow("msg_a1", "first answer"),
      continuation,
      userRow("msg_u2", "second question"),
    ]

    expect(projectHistory(listing)).toEqual([
      { id: "msg_u1", kind: "user", text: "first question" },
      { id: "msg_a1", kind: "assistant", text: "first answer" },
      { id: continuation.id, kind: "user", text: continuation.text },
      { id: "msg_u2", kind: "user", text: "second question" },
    ])

    const plan = delivered(seededPlan(listing))
    expect(plan.text).toBe(
      `first question\n\nfirst answer\n\n${continuation.text}\n\nsecond question\n\nnext`,
    )
    expect(plan.consumedInputs).toEqual(["msg_u1", "msg_a1", continuation.id, "msg_u2", "msg_live"])
  })

  test("a failed compaction barrier lowers to no model context and is never a fabricated summary", () => {
    // runner/llm.ts:299-327 settles any stale `running` barrier to this exact
    // failed row after a process death, so this shape is normal, permanent
    // history. to-llm-message.ts:306-307 lowers a non-completed barrier to no
    // model context: it carries no summary, so it can neither seed nor fold.
    const failedBarrier = {
      id: ulid("msg", "01K1B3C5D7E9", "F1G3H5J7K9M1"),
      type: "compaction",
      status: "failed",
      reason: "auto",
      error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
      time: { created: 1_750_000_000_003 },
    }
    const listing = [
      userRow("msg_u1", "before the barrier"),
      assistantRow("msg_a1", "answer before the barrier"),
      failedBarrier,
      userRow("msg_u2", "after the barrier"),
    ]

    expect(projectHistory(listing)).toEqual([
      { id: "msg_u1", kind: "user", text: "before the barrier" },
      { id: "msg_a1", kind: "assistant", text: "answer before the barrier" },
      { id: "msg_u2", kind: "user", text: "after the barrier" },
    ])

    const plan = delivered(seededPlan(listing))
    expect(plan.text).toBe("before the barrier\n\nanswer before the barrier\n\nafter the barrier\n\nnext")
    expect(plan.consumedInputs).toEqual(["msg_u1", "msg_a1", "msg_u2", "msg_live"])
  })

  test("host shell notices keep their durable id and exact notice text as user context", () => {
    // session/session.ts:186-195 writes the start failure (description =
    // command); session/session.ts:210-218 and shell/result.ts:48-84 write the
    // completion notice. Both are `source:"shell"` synthetics whose text the
    // host lowers as user content under their own id
    // (runner/to-llm-message.ts:287-288).
    const shellID = ulid("sh", "01J8ZK4Q2M6P", "0R4T6V8X0Z2B")
    const completed = {
      id: ulid("msg", "01J8ZK5A2M6P", "0R4T6V8X0Z2B"),
      type: "synthetic",
      text: `The following shell command was executed by the user:\n<shell id="${shellID}" state="completed" command="bun test">\nbun test v1.4.4\n\n 4 pass\n 0 fail\n</shell>`,
      metadata: { source: "shell", shellID, state: "completed", truncated: false, exit: 0 },
      time: { created: 1_750_000_000_003 },
    }
    const failedStart = {
      id: ulid("msg", "01J8ZK6B2M6P", "0R4T6V8X0Z2B"),
      type: "synthetic",
      text: "User shell command failed to start:\nrg --files\n\nspawn rg ENOENT",
      description: "rg --files",
      metadata: { source: "shell", state: "error" },
      time: { created: 1_750_000_000_004 },
    }
    const listing = [
      userRow("msg_u1", "first question"),
      completed,
      failedStart,
      userRow("msg_u2", "second question"),
    ]

    expect(projectHistory(listing)).toEqual([
      { id: "msg_u1", kind: "user", text: "first question" },
      { id: completed.id, kind: "user", text: completed.text },
      { id: failedStart.id, kind: "user", text: failedStart.text },
      { id: "msg_u2", kind: "user", text: "second question" },
    ])

    const plan = delivered(seededPlan(listing))
    expect(plan.text).toBe(["first question", completed.text, failedStart.text, "second question", "next"].join("\n\n"))
    expect(plan.consumedInputs).toEqual(["msg_u1", completed.id, failedStart.id, "msg_u2", "msg_live"])
  })

  test("no-metadata host notices survive by their real dynamic text, not as disposable markers", () => {
    // plugin/plan.ts:14-26 defines both Plan reminders; plan.ts:57-70 and
    // plan.ts:75-90 persist them through ctx.session.synthetic with no
    // metadata. session/session.ts:442-462 persists the background notice with
    // dynamic job lines and no metadata. The host lowers each as user context.
    const planDirectory = "/Users/alice/.opencode/plan"
    const enterPlan = `<system-reminder>
You are in Plan mode. Discuss the plan with the user directly in the conversation. Do not create or update plan files unless the user explicitly asks you to; when they do, write them only in:
${planDirectory}

Do not modify any other files or ask a subagent to do so.

You remain in Plan mode until the user switches agents. If the user asks you to implement changes, do not do so. Tell them they need to switch agents.
</system-reminder>`
    const leavePlan = `<system-reminder>
You are NO LONGER in Plan mode. The previous Plan restrictions no longer apply. Any Plan mode instructions from earlier in this conversation are no longer active.
</system-reminder>`
    const backgrounded = [
      "User requested that active blocking work be moved to the background.",
      "",
      "Backgrounded work:",
      "- shell: bun run dev",
      "- subagent: explore the transcript projection",
      "",
      "The backgrounded work is still unfinished. Move on to other work if you can. If there is nothing else useful to do, finish your response. Do not wait, sleep, poll, or report the backgrounded work as complete until a later completion notification is added to the conversation.",
    ].join("\n")
    const enterRow = { id: ulid("msg", "01J9A0B2C4D6", "E8F0G2H4J6K8"), type: "synthetic", text: enterPlan, time: { created: 1_750_000_000_003 } }
    const leaveRow = { id: ulid("msg", "01J9A1B3C5D7", "E9F1G3H5J7K9"), type: "synthetic", text: leavePlan, time: { created: 1_750_000_000_005 } }
    const backgroundRow = { id: ulid("msg", "01J9A2B4C6D8", "E0F2G4H6J8K0"), type: "synthetic", text: backgrounded, time: { created: 1_750_000_000_006 } }
    const listing = [
      userRow("msg_u1", "make a plan"),
      enterRow,
      assistantRow("msg_a1", "here is the plan"),
      leaveRow,
      backgroundRow,
      userRow("msg_u2", "start now"),
    ]

    expect(projectHistory(listing)).toEqual([
      { id: "msg_u1", kind: "user", text: "make a plan" },
      { id: enterRow.id, kind: "user", text: enterPlan },
      { id: "msg_a1", kind: "assistant", text: "here is the plan" },
      { id: leaveRow.id, kind: "user", text: leavePlan },
      { id: backgroundRow.id, kind: "user", text: backgrounded },
      { id: "msg_u2", kind: "user", text: "start now" },
    ])

    const plan = delivered(seededPlan(listing))
    expect(plan.text).toBe(
      ["make a plan", enterPlan, "here is the plan", leavePlan, backgrounded, "start now", "next"].join("\n\n"),
    )
    expect(plan.consumedInputs).toEqual([
      "msg_u1",
      enterRow.id,
      "msg_a1",
      leaveRow.id,
      backgroundRow.id,
      "msg_u2",
      "msg_live",
    ])
  })

  test("a completed barrier supersedes earlier unverifiable rows while a malformed visible tail still pauses", () => {
    // Host window: SessionStore.context reads through SessionHistory.load(...,
    // "latest"), which starts at the latest completed barrier
    // (session/store.ts:179, session/history.ts:78-91). Pre-barrier rows can
    // never reach this projection from the host; they are included here only to
    // pin the fold's documented invariant. Cursor safety: the superseded id
    // rides `priorCursor` once and is neither re-delivered nor dropped.
    const barrier = {
      id: ulid("msg", "01J9B0C2D4E6", "F8G0H2J4K6M8"),
      type: "compaction",
      status: "completed",
      reason: "auto",
      summary: "## Goal\n- seed one durable transcript",
      time: { created: 1_750_000_000_003 },
    }
    const listing = [
      userRow("msg_u1", "before the barrier"),
      { id: "msg_legacy", type: "legacy-unknown-row" },
      barrier,
      userRow("msg_u2", "after the barrier"),
      assistantRow("msg_a2", "after answer"),
    ]

    expect(projectHistory(listing)).toEqual([
      { id: barrier.id, kind: "compaction", text: barrier.summary },
      { id: "msg_u2", kind: "user", text: "after the barrier" },
      { id: "msg_a2", kind: "assistant", text: "after answer" },
    ])

    const plan = delivered(seededPlan(listing, ["msg_u1"]))
    expect(plan.text).toBe("## Goal\n- seed one durable transcript\n\nafter the barrier\n\nafter answer\n\nnext")
    expect(plan.consumedInputs).toEqual(["msg_u1", barrier.id, "msg_u2", "msg_a2", "msg_live"])

    const malformedTail = [...listing, { id: "msg_corrupt", type: "legacy-unknown-row", text: "?" }]
    expect(projectHistory(malformedTail)).toBe("invalid")
    expect(seededPlan(malformedTail, ["msg_u1"])).toEqual({ kind: "pause", reason: TRANSCRIPT_PAUSE })
  })

  test("prompt sidecars follow the host lowering: decoded text stays, agents stay metadata, skill text stays in order", () => {
    // to-llm-message.ts:81-84 is the model-visible contract this projection
    // must not contradict: a `text/plain` file's decoded body is model
    // content, a skill attachment's text rides context BEFORE the turn text,
    // the turn text always rides, and agent attachments ride message metadata
    // only. Binary media has no faithful text transport and is covered below.
    const textBase64 = "aW5saW5lIGNvbnRlbnQ="
    const skillBody = "# Review\n\nRead the diff before commenting."
    const listing = [
      userRow("msg_u1", "first question"),
      assistantRow("msg_a1", "first answer"),
      userRow("msg_u2", "what does this file contain?", {
        files: [{ data: textBase64, mime: "text/plain", source: { type: "inline" }, name: "inline.txt" }],
      }),
      userRow("msg_u3", "@plan review this diff", {
        agents: [{ name: "plan", mention: { start: 0, end: 5, text: "@plan" } }],
      }),
      userRow("msg_u4", "use the review skill", {
        skills: [{ id: "sk_review", name: "review", text: skillBody, mention: { start: 0, end: 7, text: "review" } }],
      }),
    ]

    const projected = projectedRows(listing)
    expect(projected.map((row) => [row.id, row.kind])).toEqual([
      ["msg_u1", "user"],
      ["msg_a1", "assistant"],
      ["msg_u2", "user"],
      ["msg_u3", "user"],
      ["msg_u4", "user"],
    ])
    expect(projected[2]!.text).toContain("what does this file contain?")
    expect(projected[2]!.text).toContain("inline content")
    expect(projected[2]!.text).not.toContain(textBase64)
    expect(projected[3]!.text).toContain("@plan review this diff")
    expect(projected[4]!.text).toContain(skillBody)
    expect(projected[4]!.text).toContain("use the review skill")
    expect(projected[4]!.text.indexOf(skillBody)).toBeLessThan(projected[4]!.text.indexOf("use the review skill"))

    const plan = delivered(seededPlan(listing))
    expect(plan.text).toContain("what does this file contain?")
    expect(plan.text).toContain("inline content")
    expect(plan.text).toContain(skillBody)
    expect(plan.text).not.toContain(textBase64)
    expect(plan.consumedInputs).toEqual(["msg_u1", "msg_a1", "msg_u2", "msg_u3", "msg_u4", "msg_live"])
  })

  test("a restart resume notice is a real host carrier, not an unknown synthetic provenance", () => {
    // restart.ts:15-16 holds the literal; restart.ts:92-96 persists it with
    // description "Continuing after restart" and metadata { notice: "restart" }
    // (no `source`); to-llm-message.ts:287-288 lowers it as user context under
    // its durable id.
    const restart = {
      id: ulid("msg", "01J9C0D2E4F6", "G8H0J2K4M6N8"),
      type: "synthetic",
      text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
      description: "Continuing after restart",
      metadata: { notice: "restart" },
      time: { created: 1_750_000_000_003 },
    }
    const listing = [userRow("msg_u1", "first question"), restart, userRow("msg_u2", "second question")]

    expect(projectHistory(listing)).toEqual([
      { id: "msg_u1", kind: "user", text: "first question" },
      { id: restart.id, kind: "user", text: restart.text },
      { id: "msg_u2", kind: "user", text: "second question" },
    ])

    const plan = delivered(seededPlan(listing))
    expect(plan.text).toBe(["first question", restart.text, "second question", "next"].join("\n\n"))
    expect(plan.consumedInputs).toEqual(["msg_u1", restart.id, "msg_u2", "msg_live"])
  })

  test("text and directory attachments preserve their decoded host content", () => {
    // to-llm-message.ts:62-84 inlines a `text/plain` file's decoded body and a
    // directory attachment's decoded listing (mime application/x-directory,
    // produced by session/prompt.ts:180-191); the host's own fixtures pin the
    // content at session-runner-message.test.ts:372-397 and :403-434.
    const listing = [
      userRow("msg_u1", "review these attachments", {
        files: [
          { data: "aW5saW5lIGNvbnRlbnQ=", mime: "text/plain", source: { type: "inline" }, name: "inline.txt" },
          {
            data: "bGliLwppbmRleC50cw==",
            mime: "application/x-directory",
            source: { type: "uri", uri: "file:///project/src" },
            name: "src",
          },
        ],
      }),
    ]

    const projected = projectedRows(listing)
    expect(projected.map((row) => [row.id, row.kind])).toEqual([["msg_u1", "user"]])
    expect(projected[0]!.text).toContain("review these attachments")
    expect(projected[0]!.text).toContain("inline content")
    expect(projected[0]!.text).toContain("lib/\nindex.ts")
    expect(projected[0]!.text).not.toContain("aW5saW5lIGNvbnRlbnQ=")

    const plan = delivered(seededPlan(listing))
    expect(plan.text).toContain("inline content")
    expect(plan.text).toContain("lib/\nindex.ts")
    expect(plan.consumedInputs).toEqual(["msg_u1", "msg_live"])
  })

  test("an attachment-only text prompt preserves its decoded body", () => {
    const listing = [
      userRow("msg_u2", "", {
        files: [{ data: "c2Vjb25kIGJvZHk=", mime: "text/plain", source: { type: "inline" }, name: "notes.txt" }],
      }),
    ]

    const projected = projectedRows(listing)
    expect(projected.map((row) => [row.id, row.kind])).toEqual([["msg_u2", "user"]])
    expect(projected[0]!.text).toContain("second body")
    expect(projected[0]!.text).not.toContain("c2Vjb25kIGJvZHk=")
    expect(delivered(seededPlan(listing, [])).text).toContain("second body")
  })

  test("an empty user prompt lowers to no content, never to a fabricated row", () => {
    // runner/to-llm-message.ts:275 drops a user row whose parts all lower to
    // nothing; the projection mirrors that and still seeds without pausing.
    const listing = [userRow("msg_u3", "")]
    expect(projectHistory(listing)).toEqual([])
    expect(delivered(seededPlan(listing, [])).text).toBe("next")
  })

  test("binary media rewrites via unsupportedMediaText without poisoning text or leaking base64 (Act On #2)", () => {
    const shotNotice = 'ERROR: Cannot read "shot.png" (this model does not support image input). Inform the user.'
    const pdfNotice = 'ERROR: Cannot read "spec.pdf" (this model does not support pdf input). Inform the user.'
    assertBinaryRewrittenWithoutPoisoning(
      [
        userRow("msg_u1", "what does this screenshot show?", {
          files: [
            { data: PNG_BASE64, mime: "image/png", source: { type: "inline" }, name: "shot.png" },
            { data: PNG_BASE64, mime: "application/pdf", source: { type: "inline" }, name: "spec.pdf" },
          ],
        }),
      ],
      `what does this screenshot show?\n\n${shotNotice}\n\n${pdfNotice}`,
    )
  })

  test("an attachment-only binary prompt produces a non-empty HistoryRow so cold rebind with priorCursor succeeds cleanly (Act On #2)", () => {
    const shotNotice = 'ERROR: Cannot read "shot.png" (this model does not support image input). Inform the user.'
    const listing = [
      userRow("msg_u2", "", {
        files: [{ data: PNG_BASE64, mime: "image/png", source: { type: "inline" }, name: "shot.png" }],
      }),
    ]
    const projected = projectedRows(listing)
    expect(projected).toEqual([{ id: "msg_u2", kind: "user", text: shotNotice }])
    const plan = assertBinaryRewrittenWithoutPoisoning(listing, shotNotice, ["msg_u2"])
    expect(plan?.consumedInputs).toEqual(["msg_u2", "msg_live"])
  })

  test("a malformed base64 attachment is never silently decoded as text", () => {
    // Prompt.FileAttachment requires Base64; decoding garbage would fabricate
    // content the host never admitted.
    const malformed = [
      {
        id: "msg_x",
        type: "user",
        text: "x",
        files: [{ data: "not base64!", mime: "text/plain", source: { type: "inline" }, name: "x.txt" }],
      },
    ]
    expect(projectHistory(malformed)).toBe("invalid")
    expect(seededPlan(malformed, [])).toEqual({ kind: "pause", reason: TRANSCRIPT_PAUSE })
  })
})

describe("corrupt and unknown rows still pause the seed", () => {
  test("malformed sidecars, unknown types and unowned synthetic frames fail closed", () => {
    const corrupt: ReadonlyArray<readonly unknown[]> = [
      [{ id: "msg_x", type: "nonsense-type", text: "?" }],
      [{ id: "msg_x", type: "user", text: "x", files: "not-an-array" }],
      [{ id: "msg_x", type: "user", text: "x", files: [null] }],
      [{ id: "msg_x", type: "synthetic", text: "injected", metadata: { source: "someone-else" } }],
      [{ type: "user", text: "no durable id" }],
    ]
    for (const bad of corrupt) {
      expect(projectHistory(bad)).toBe("invalid")
      expect(seededPlan(bad, [])).toEqual({ kind: "pause", reason: TRANSCRIPT_PAUSE })
    }
  })

  test("foreign-subagent notices project as foreign-subagent while native OpenCode subagent completions project as user", () => {
    const fsubSession = "ses_fsub0123456789abcdef0123"
    const fsubDone = "msg_fsub0123456789abcdef_done"
    const listing = [
      userRow("msg_u1", "delegate this"),
      {
        id: "msg_foreign",
        type: "synthetic",
        text: "foreign child output",
        metadata: { source: "native-delegation", kind: "foreign-subagent" },
        time: { created: 1_750_000_000_003 },
      },
      {
        id: "msg_fsub_report",
        type: "synthetic",
        text: `<background-result kind="subagent" sessionID="${fsubSession}" state="completed">\nforeign report\n</background-result>`,
        metadata: { source: "subagent", childID: fsubSession, state: "completed" },
        time: { created: 1_750_000_000_004 },
      },
      {
        id: fsubDone,
        type: "synthetic",
        text: '<subagent state="completed">\nforeign completion id\n</subagent>',
        metadata: { source: "subagent", childID: "ses_other", state: "completed" },
        time: { created: 1_750_000_000_005 },
      },
      {
        id: "msg_done",
        type: "synthetic",
        text: '<subagent sessionID="ses_c" state="completed" description="explore">\nfound it\n</subagent>',
        metadata: { source: "subagent", childID: "ses_c", state: "completed" },
        time: { created: 1_750_000_000_006 },
      },
    ]

    expect(projectHistory(listing)).toEqual([
      { id: "msg_u1", kind: "user", text: "delegate this" },
      { id: "msg_foreign", kind: "foreign-subagent", text: "foreign child output" },
      { id: "msg_fsub_report", kind: "foreign-subagent", text: `<background-result kind="subagent" sessionID="${fsubSession}" state="completed">\nforeign report\n</background-result>` },
      { id: fsubDone, kind: "foreign-subagent", text: '<subagent state="completed">\nforeign completion id\n</subagent>' },
      { id: "msg_done", kind: "user", text: '<subagent sessionID="ses_c" state="completed" description="explore">\nfound it\n</subagent>' },
    ])
  })
})
