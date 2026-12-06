import { afterEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { DEVIN_WIRE } from "../support/dialect-fixtures"
import { AGY_1_4_3_CATALOG, AGY_1_4_3_MODEL_THINKING } from "../support/host-route-fixtures"
import { bootJourney, errorText, isRecord, releaseJourney, sentMethods, tempJourneyDir, type JourneyBoot, type JourneyTurn } from "./support"

const boots: JourneyBoot[] = []
afterEach(async () => {
  await releaseJourney(boots)
})

const toolCalls = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.filter((part) => part.type === "tool-call")
const toolResults = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.filter((part) => part.type === "tool-result")

const firstChildPrompt = "You are a subagent spawned by another session.\nc1"

const driveSubagent = async (env: Record<string, string> = { FAKE_ACP_SCENARIO: "rich" }) => {
  const parentID = "ses_vj3_parent"
  const childID = "ses_vj3_child"
  let runChild: (() => Promise<JourneyTurn>) | undefined
  const host = await bootJourney({
    env,
    subagent: async (input, context) => {
      if (!isRecord(input) || typeof input.agent !== "string" || input.prompt !== "c1"
        || typeof input.description !== "string" || input.model !== "devin/nd-delegate" || context.sessionID !== parentID) {
        throw new Error("unexpected builtin subagent input")
      }
      const { agent, description } = input
      host.sessions.set(childID, {
        id: childID,
        parentID: context.sessionID,
        agent,
        model: { providerID: "devin", id: "nd-delegate" },
      })
      await context.progress?.({ sessionID: childID, status: "running" })
      runChild = async () => {
        host.listings.set(childID, [{ id: "msg_1", type: "user", text: firstChildPrompt }])
        const turn = await host.turn({ sessionID: childID, prompt: firstChildPrompt, agent })
        if (turn.errors !== "") throw new Error(turn.errors)
        // OpenCode v2.4.2 delivers builtin job completion as a synthetic parent message.
        const notice = `<background-result kind="subagent" sessionID="${childID}" state="completed" description="${description}">\n${turn.text}\n</background-result>`
        const history = host.listings.get(context.sessionID)
        if (history === undefined) throw new Error("missing parent history")
        history.push({ id: "msg_vj3_terminal", type: "synthetic", text: notice })
        return turn
      }
      return {
        output: { sessionID: childID, status: "running", output: "Started background subagent." },
        content: "Started background subagent.",
        metadata: { sessionID: childID, status: "running" },
      }
    },
  })
  boots.push(host)
  host.sessions.set(parentID, { id: parentID })
  const history: Record<string, unknown>[] = []
  host.listings.set(parentID, history)
  const progress: Record<string, unknown>[] = []
  const receipt = await host.tool("subagent").execute(
    { agent: "devin-delegate", description: "universal results", prompt: "c1", model: "devin/nd-delegate" },
    {
      sessionID: parentID,
      id: "call_vj3",
      signal: new AbortController().signal,
      progress: async (update: Readonly<Record<string, unknown>>) => {
        progress.push({ ...update })
      },
    },
  )
  expect(receipt.metadata).toEqual({ sessionID: childID, status: "running" })
  expect(history).toEqual([])
  if (runChild === undefined) throw new Error("builtin subagent did not start a child")
  const { parts } = await runChild()
  return { host, parts, childID, progress, history }
}

const observationsPath = (frames: readonly Record<string, unknown>[]): string => {
  const directory = tempJourneyDir("vj3-observations-")
  const path = join(directory, "frames.json")
  writeFileSync(path, JSON.stringify(frames))
  return path
}

const callNamed = (parts: readonly LanguageModelV3StreamPart[], name: string) =>
  toolCalls(parts).find((part) => part.toolName === name)

const resultOf = (parts: readonly LanguageModelV3StreamPart[], toolCallId: string) =>
  toolResults(parts).find((part) => part.toolCallId === toolCallId)

const callInput = (input: string): Record<string, unknown> => {
  const decoded: unknown = JSON.parse(input)
  if (!isRecord(decoded)) throw new Error("expected object input in a child tool call")
  return decoded
}

describe("VJ-3 builtin subagent and universal results", () => {
  test("a subagent child on a Harness model bridges file, shell and Git parts and returns one terminal result", async () => {
    const { host, parts, childID, progress, history } = await driveSubagent()
    const calls = toolCalls(parts)
    const results = toolResults(parts)

    expect(errorText(parts)).toBe("")
    expect(calls.length).toBeGreaterThanOrEqual(4)
    expect(results).toHaveLength(calls.length)
    expect(new Set(calls.map((part) => part.toolCallId)).size).toBe(calls.length)
    expect(parts.filter((part) => part.type === "finish")).toHaveLength(1)

    const serialized = JSON.stringify(parts)
    expect(serialized).toContain("/repo/src/alpha.ts")
    expect(serialized).toContain("/repo/src/new.ts")
    const callInputs = calls.map((part) => callInput(part.input))
    expect(callInputs.some((input) => input["path"] === "/repo/src/alpha.ts" && input["newString"] === "alpha = 2")).toBe(true)
    expect(serialized).toContain('"diffs":[{"type":"diff","path":"/repo/src/alpha.ts"')
    expect(serialized).toContain("bun test v1.4.2")
    expect(serialized).toContain('"exitCode":0')

    expect(history).toEqual([expect.objectContaining({
      type: "synthetic",
      text: `<background-result kind="subagent" sessionID="${childID}" state="completed" description="universal results">\nDone.\n</background-result>`,
    })])
    expect(progress.some((update) => update["sessionID"] === childID && update["status"] === "running")).toBe(true)
    expect(host.storage.map.get(`root-bindings/${childID}`)).toBeUndefined()
    const binding = host.binding(childID)
    expect(binding?.["phase"]).toBe("acknowledged")
    expect(binding?.["foreignAck"]).toEqual({ turn: 1, stopReason: "end_turn" })
  })

  test("a continued child advances its binding without replaying the previous terminal result", async () => {
    const { host, parts, childID } = await driveSubagent()
    expect(errorText(parts)).toBe("")

    host.listings.set(childID, [
      { id: "msg_1", type: "user", text: firstChildPrompt },
      { id: "msg_2", type: "user", text: "c2" },
    ])
    const second = await host.turn({
      sessionID: childID,
      prompt: [firstChildPrompt, "c2"],
      agent: "devin-delegate",
      messages: [
        { id: "msg_1", role: "user", text: firstChildPrompt },
        { id: "msg_2", role: "user", text: "c2" },
      ],
    })

    expect(errorText(second.parts)).toBe("")
    expect(second.parts.filter((part) => part.type === "finish")).toHaveLength(1)
    const binding = host.binding(childID)
    expect(binding?.["turn"]).toBe(2)
    expect(binding?.["phase"]).toBe("acknowledged")
    expect(binding?.["foreignAck"]).toEqual({ turn: 2, stopReason: "end_turn" })
  })

  test("skill, file, shell and Git outcomes bridge into the child history and settle as one terminal result", async () => {
    const frames = observationsPath([
      {
        sessionUpdate: "tool_call",
        toolCallId: "skill:0#vj3",
        kind: "other",
        title: "Invoked skill playbook-authoring-a-skill",
        rawInput: { skill: "playbook-authoring-a-skill" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "skill" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "skill:0#vj3",
        status: "completed",
        rawOutput: { text: "Skill loaded" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "read:0#vj3",
        kind: "read",
        title: "Read file",
        rawInput: { file_path: "/repo/src/alpha.ts" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "read" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "read:0#vj3",
        status: "completed",
        rawOutput: { text: "export const alpha = 1" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "exec:git#vj3",
        kind: "execute",
        title: "Ran git status",
        rawInput: { command: "git status --short" },
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "exec" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "exec:git#vj3",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: " M src/alpha.ts" } }],
        _meta: {
          [DEVIN_WIRE.meta.inferenceToolName]: "exec",
          [DEVIN_WIRE.meta.terminalExit]: { terminal_id: "vj3-git", exit_code: 0, signal: null },
        },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "edit:0#vj3",
        kind: "edit",
        title: "Edited /repo/src/alpha.ts",
        rawInput: { file_path: "/repo/src/alpha.ts", old_string: "alpha = 1", new_string: "alpha = 2" },
        content: [{ type: "diff", path: "/repo/src/alpha.ts", oldText: "export const alpha = 1", newText: "export const alpha = 2" }],
        _meta: { [DEVIN_WIRE.meta.inferenceToolName]: "edit" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit:0#vj3",
        status: "completed",
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Outcomes done." },
      },
    ])
    const { parts, childID, history } = await driveSubagent({
      FAKE_ACP_SCENARIO: "observations",
      FAKE_ACP_OBSERVATIONS: frames,
    })
    const calls = toolCalls(parts)
    const outcomes = toolResults(parts)
    const names = calls.map((part) => part.toolName)

    expect(errorText(parts)).toBe("")
    expect(names).toEqual(expect.arrayContaining(["skill", "read", "shell", "edit"]))
    expect(outcomes).toHaveLength(calls.length)
    expect(parts.filter((part) => part.type === "finish")).toHaveLength(1)

    const skill = callNamed(parts, "skill")
    if (skill === undefined) throw new Error("missing child skill call")
    expect(callInput(skill.input)).toEqual({ id: "playbook-authoring-a-skill" })
    expect(resultOf(parts, skill.toolCallId)?.result).toEqual({ type: "text", value: "Skill loaded" })

    const git = callNamed(parts, "shell")
    if (git === undefined) throw new Error("missing child Git call")
    expect(callInput(git.input)).toEqual({ command: "git status --short" })
    expect(JSON.stringify(resultOf(parts, git.toolCallId)?.result)).toContain(" M src/alpha.ts")

    const serialized = JSON.stringify(parts)
    expect(serialized).toContain('"type":"diff","path":"/repo/src/alpha.ts"')
    expect(history).toEqual([expect.objectContaining({
      type: "synthetic",
      text: `<background-result kind="subagent" sessionID="${childID}" state="completed" description="universal results">\nOutcomes done.\n</background-result>`,
    })])
  })

  test("a background builtin receipt leaves a running hold and never claims terminal settlement", async () => {
    // The installed drive owns the host-side terminal carrier proof
    // (`test/native-host-routes.test.ts`, MH-73 background contract); this
    // fixture pins the plugin half: receipt is not completion.
    let forwarded: Record<string, unknown> | undefined
    const progress: Record<string, unknown>[] = []
    const childID = "ses_vj3_background_child"
    const host = await bootJourney({
      env: { FAKE_ACP_SCENARIO: "basic" },
      subagent: async (input, context) => {
        forwarded = isRecord(input) ? input : {}
        host.sessions.set(childID, {
          id: childID,
          parentID: context.sessionID,
          agent: typeof forwarded["agent"] === "string" ? forwarded["agent"] : "devin-delegate",
          model: { providerID: "devin", id: "swe-2-high" },
        })
        await context.progress?.({ sessionID: childID, status: "running" })
        return {
          output: { sessionID: childID, status: "running", output: "" },
          content: "Started background subagent; working in the background.",
          metadata: { sessionID: childID, status: "running" },
        }
      },
    })
    boots.push(host)
    host.sessions.set("ses_vj3_parent", { id: "ses_vj3_parent" })

    const result = await host.tool("subagent").execute(
      { agent: "devin-delegate", description: "background task", prompt: "c1", background: true, model: "devin/nd-delegate" },
      {
        sessionID: "ses_vj3_parent",
        id: "call_vj3_background",
        signal: new AbortController().signal,
        progress: async (update: Readonly<Record<string, unknown>>) => {
          progress.push({ ...update })
        },
      },
    )

    expect(forwarded?.["background"]).toBe(true)
    expect(forwarded?.["model"]).toBe("devin/nd-delegate")
    expect(result.metadata?.["status"]).toBe("running")
    const output = result.output
    expect(isRecord(output) ? output["status"] : undefined).toBe("running")
    expect(result.content).toContain("working in the background")
    expect(result.content).not.toContain("<subagent")
    expect(progress).toContainEqual({ sessionID: childID, status: "running" })
    expect(host.binding(childID)).toBeUndefined()

    expect([...host.storage.map.keys()].filter((key) => key.startsWith("delegate-mode/"))).toEqual([])
  })

  test("Antigravity builtin subagent child streams universal parts and delivers terminal completion on its own wire", async () => {
    const dir = tempJourneyDir("vj3-agy-")
    const configPath = join(dir, "agy-config.json")
    writeFileSync(configPath, JSON.stringify(AGY_1_4_3_CATALOG))
    const parentID = "ses_vj3_agy_parent"
    const childID = "ses_vj3_agy_child"
    let runChild: (() => Promise<JourneyTurn>) | undefined
    const host = await bootJourney({
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_NATIVE_POLICY: "1",
          FAKE_ACP_SCENARIO: "rich",
        },
      },
      subagent: async (input, context) => {
        if (!isRecord(input) || typeof input.agent !== "string" || typeof input.description !== "string") {
          throw new Error("unexpected builtin subagent input")
        }
        const { agent, description } = input
        host.sessions.set(childID, {
          id: childID,
          parentID: context.sessionID,
          agent,
          model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "high" },
        })
        await context.progress?.({ sessionID: childID, status: "running" })
        runChild = async () => {
          host.listings.set(childID, [{ id: "msg_1", type: "user", text: firstChildPrompt }])
          const turn = await host.turn({ sessionID: childID, prompt: firstChildPrompt, agent })
          if (turn.errors !== "") throw new Error(turn.errors)
          const notice = `<background-result kind="subagent" sessionID="${childID}" state="completed" description="${description}">\n${turn.text}\n</background-result>`
          const history = host.listings.get(context.sessionID)
          if (history === undefined) throw new Error("missing parent history")
          history.push({ id: "msg_vj3_agy_terminal", type: "synthetic", text: notice })
          return turn
        }
        return {
          output: { sessionID: childID, status: "running", output: "Started background subagent." },
          content: "Started background subagent.",
          metadata: { sessionID: childID, status: "running" },
        }
      },
    })
    boots.push(host)
    host.sessions.set(parentID, { id: parentID })
    const history: Record<string, unknown>[] = []
    host.listings.set(parentID, history)

    const receipt = await host.tool("subagent").execute(
      { agent: "antigravity-delegate", description: "agy subagent task", prompt: "c1", model: "antigravity/gemini-4-hydrogen#high" },
      { sessionID: parentID, id: "call_vj3_agy", signal: new AbortController().signal, progress: async () => {} },
    )
    expect(receipt.metadata?.["status"]).toBe("running")
    if (runChild === undefined) throw new Error("Antigravity child was not scheduled")
    const childTurn = await runChild()

    expect(errorText(childTurn.parts)).toBe("")
    expect(childTurn.parts.some((part) => part.type === "text-delta")).toBe(true)
    expect(childTurn.parts.some((part) => part.type === "reasoning-delta")).toBe(true)
    expect(toolCalls(childTurn.parts).length).toBeGreaterThan(0)
    expect(toolResults(childTurn.parts).length).toBe(toolCalls(childTurn.parts).length)
    expect(childTurn.parts.filter((part) => part.type === "finish")).toHaveLength(1)
    expect(sentMethods(host.wirePaths.antigravity)).toEqual(expect.arrayContaining(["initialize", "session/new", "session/prompt"]))
    expect(host.binding(childID)?.["harness"]).toBe("antigravity")
    expect(history).toEqual([expect.objectContaining({
      type: "synthetic",
      text: expect.stringContaining(`<background-result kind="subagent" sessionID="${childID}" state="completed" description="agy subagent task">`),
    })])
  })
})
