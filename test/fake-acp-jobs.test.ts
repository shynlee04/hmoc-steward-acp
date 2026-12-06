import { expect, test } from "bun:test"
import { Acp, devinDialect, type SessionUpdate } from "../src/acp"
import { until } from "./support/drive"

const FAKE = new URL("./fake-acp.ts", import.meta.url).pathname

test("jobs honors a hold marker after a role instruction block longer than 400 characters", async () => {
  const updates: { sessionId: string; update: SessionUpdate }[] = []
  const acp = await Acp.spawn({
    dialect: devinDialect,
    argv: [FAKE, "acp"],
    cwd: process.cwd(),
    autoApprove: false,
    requestTimeoutMs: 2_000,
    env: { FAKE_ACP_SCENARIO: "jobs" },
    events: { onUpdate: (sessionId, update) => { updates.push({ sessionId, update }) } },
  })
  try {
    const session = await acp.newSession(process.cwd())
    const prompt = `[Role instructions]\n${"Follow the selected role's instructions. ".repeat(30)}\n[Task]\nND-HOLD-100`
    expect(prompt.indexOf("ND-HOLD-100")).toBeGreaterThan(400)
    let settled = false
    const started = performance.now()
    const pending = acp.prompt(session.sessionId, prompt).then(
      (outcome) => { settled = true; return { kind: "resolved", outcome } as const },
      (error: unknown) => { settled = true; return { kind: "rejected", error } as const },
    )
    await until(() => settled || updates.some(({ update }) => update.toolCallId === "nd-hold-1" && update.status === "in_progress"), 2_000)
    expect(updates.filter(({ update }) => update.sessionUpdate === "tool_call").map(({ update }) => update.toolCallId)).toEqual(["nd-hold-1"])
    expect(updates.some(({ update }) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "nd-hold-1" && update.status === "in_progress")).toBe(true)
    expect(settled).toBe(false)
    expect(await pending).toEqual({ kind: "resolved", outcome: {
      stopReason: "end_turn",
      text: "ND-FIRST turn 1. ND-HELD turn 1. ND-SECOND turn 1.",
      thoughts: "Turn 1 reasoning.",
    } })
    expect(performance.now() - started).toBeGreaterThanOrEqual(90)
    expect(updates.filter(({ update }) => update.sessionUpdate === "tool_call_update" && update.toolCallId === "nd-hold-1").map(({ update }) => update.status)).toEqual(["in_progress", "completed"])
    expect(updates.every(({ sessionId }) => sessionId === session.sessionId)).toBe(true)
  } finally {
    await acp.close()
  }
}, 5_000)

test("jobs returns each 96000-byte ASCII task completely and once on the first and second turn", async () => {
  const updates: { sessionId: string; update: SessionUpdate }[] = []
  const acp = await Acp.spawn({
    dialect: devinDialect,
    argv: [FAKE, "acp"],
    cwd: process.cwd(),
    autoApprove: false,
    requestTimeoutMs: 2_000,
    env: { FAKE_ACP_SCENARIO: "jobs" },
    events: { onUpdate: (sessionId, update) => { updates.push({ sessionId, update }) } },
  })
  try {
    const session = await acp.newSession(process.cwd())
    const firstTask = `FIRST:${"A".repeat(95_994)}`
    const secondTask = `SECOND:${"B".repeat(95_993)}`
    const tasks = [firstTask, secondTask]
    expect(tasks.map((task) => Buffer.byteLength(task))).toEqual([96_000, 96_000])
    const outcomes = [await acp.prompt(session.sessionId, firstTask), await acp.prompt(session.sessionId, secondTask)]
    const expected = [
      `ND-FIRST turn 1. ND-SECOND turn 1: ${firstTask}`,
      `ND-FIRST turn 2. ND-SECOND turn 2: ${secondTask}`,
    ]
    expect(outcomes.map((outcome) => outcome.stopReason)).toEqual(["end_turn", "end_turn"])
    expect(outcomes.map((outcome) => Buffer.byteLength(outcome.text))).toEqual(expected.map((text) => Buffer.byteLength(text)))
    expect(outcomes.map((outcome) => outcome.text)).toEqual(expected)
    expect(outcomes.map((outcome, index) => outcome.text.split(tasks[index]!).length - 1)).toEqual([1, 1])
    expect(updates.filter(({ update }) => update.sessionUpdate === "agent_message_chunk").map(({ update }) => update.content?.text ?? "").join("")).toBe(expected.join(""))
    expect(updates.filter(({ update }) => update.sessionUpdate === "session_info_update").map(({ update }) => update.title)).toEqual(tasks.map((task) => task.slice(0, 400)))
    expect(updates.every(({ sessionId }) => sessionId === session.sessionId)).toBe(true)
  } finally {
    await acp.close()
  }
}, 5_000)
