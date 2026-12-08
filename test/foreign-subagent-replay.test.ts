import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { JSONValue, LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { AcpEvents, SessionUpdate, UpdateMeta } from "../src/acp"
import { scopeRuleEffect, type NativePermissionRule } from "../src/core/permission-policy"
import { createDispatchCell } from "../src/delegation/dispatch-cell"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { makeRoleScopePort } from "../src/delegation/role-scope"
import { antigravityProfile } from "../src/harness-antigravity"
import { createAntigravityChildWatcher } from "../src/harnesses/antigravity/child-work"
import { devinProfile } from "../src/harness-profile"
import { NATIVE_CONSUMED_KEY, consumedStamp } from "../src/opencode/native-inputs"
import { foreignChildDigest, foreignChildPromptID, foreignChildSessionID } from "../src/opencode/native-subagent-children"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
  type OpenHarnessSession,
} from "../src/opencode/provider-adapter"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const writeJson = async (filePath: string, value: unknown): Promise<void> => {
  await mkdir(join(filePath, ".."), { recursive: true })
  await writeFile(filePath, JSON.stringify(value), "utf8")
}

const writeLines = async (filePath: string, lines: readonly unknown[]): Promise<void> => {
  await mkdir(join(filePath, ".."), { recursive: true })
  await writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8")
}

const waitUntil = async (predicate: () => boolean, timeoutMs = 2_500): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error("timed out waiting for expected replay state")
}

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const makeStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => { map.set(key, value) },
    remove: async (key) => { map.delete(key) },
  }
}

interface RecordedChildCreate {
  readonly id: string
  readonly parentID: string
  readonly title?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string }
  readonly metadata?: Record<string, unknown>
}

interface RecordedChildPrompt {
  readonly sessionID: string
  readonly id?: string
  readonly text: string
  readonly metadata?: Record<string, unknown>
  readonly delivery?: "steer" | "queue"
  readonly resume?: boolean
}

const makeChildPort = (opts?: {
  readonly onPrompt?: (input: RecordedChildPrompt) => Promise<void> | void
}) => {
  const creates: RecordedChildCreate[] = []
  const prompts: RecordedChildPrompt[] = []
  const port = {
    create: async (input: RecordedChildCreate) => {
      creates.push(input)
      return {
        id: input.id,
        parentID: input.parentID,
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      }
    },
    prompt: async (input: RecordedChildPrompt) => {
      prompts.push(input)
      await opts?.onPrompt?.(input)
      return { id: input.id ?? "msg_prompt" }
    },
  }
  return { creates, prompts, port }
}

const asJsonValue = (value: unknown): JSONValue => JSON.parse(JSON.stringify(value))

const replayCall = (input: {
  readonly provider: string
  readonly sessionID: string
  readonly agent: string
  readonly promptId: string
  readonly promptText: string
  readonly extraRows?: readonly { readonly id: string; readonly kind: "user" | "other" | "synthetic"; readonly text: string }[]
  readonly folded?: readonly { readonly id: string; readonly text: string; readonly kind?: "user" | "synthetic" }[]
  readonly history?: readonly { readonly id: string; readonly kind: "user" | "assistant" | "compaction"; readonly text: string }[]
  readonly abortSignal?: AbortSignal
}): LanguageModelV3CallOptions => {
  const rows = [
    { id: input.promptId, kind: "user" as const, text: input.promptText },
    ...(input.extraRows ?? []),
  ]
  const prompt: LanguageModelV3Message[] = rows.map((row) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text: row.text }],
  }))
  const stamp = consumedStamp({
    rows,
    role: { agent: input.agent, system: "", updates: [] },
    ...(input.folded === undefined ? {} : { folded: input.folded }),
    ...(input.history === undefined ? {} : { history: input.history }),
  })
  return {
    prompt,
    headers: {
      "x-opencode-session-id": input.sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
    },
    providerOptions: {
      [input.provider]: {
        [NATIVE_CONSUMED_KEY]: asJsonValue(stamp),
      },
    },
    ...(input.abortSignal === undefined ? {} : { abortSignal: input.abortSignal }),
  }
}

const unrestrictedScope = (agent: string): NativeRoleScope => ({
  kind: "resolved",
  agent,
  rules: [{ action: "*", resource: "*", effect: "allow" }],
})

const makeMockOpenSession = (config: {
  readonly sessionId: string
  readonly modelId: string
  readonly modelName: string
  readonly onTurn?: (emit: (update: SessionUpdate, meta?: UpdateMeta) => void, sid: string, promptText: string) => Promise<void>
  readonly onEvents?: (events: AcpEvents) => void
  readonly onCancelSession?: (sid: string) => void
  readonly counts?: { newSessions: number; prompts: number }
}): OpenHarnessSession => async (input) => {
  config.onEvents?.(input.events)
  let seq = 0
  let activePromptText = ""
  let activeSid = config.sessionId
  const opts = [
    {
      configId: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: config.modelId,
      options: [{ value: config.modelId, name: config.modelName }],
    },
  ]
  const wireOpts = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: config.modelId,
      options: [{ value: config.modelId, name: config.modelName }],
    },
  ]
  return {
    alive: true,
    provenance: {
      path: "/mock/acp",
      version: "1.5.23",
      identity: { path: "/mock/acp", realpath: "/mock/acp", sha256: "a".repeat(64), dependencies: [] },
    },
    capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
    client: {
      newSession: async () => {
        if (config.counts !== undefined) config.counts.newSessions += 1
        activeSid = seq === 0 ? config.sessionId : `${config.sessionId}-${seq}`
        seq += 1
        return {
          sessionId: activeSid,
          configOptions: opts,
          observation: {
            configOptions: wireOpts,
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept edits" }] },
          },
        }
      },
      resumeSession: async () => ({ configOptions: opts, observation: { configOptions: wireOpts } }),
      setConfigOption: async () => opts,
      prompt: async (request, _signal) => {
        if (config.counts !== undefined) config.counts.prompts += 1
        activePromptText = request.prompt
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n")
        return { kind: "dispatched" as const }
      },
      nextUpdate: async () => { throw new Error("unused") },
      settleTurn: async (sid) => {
        const emit = (update: SessionUpdate, meta: UpdateMeta = {}) =>
          input.events.onUpdate?.(sid, update, meta)
        await config.onTurn?.(emit, sid, activePromptText)
        return { state: "idle" as const, stopReason: "end_turn", observation: { text: "", thoughts: "" } }
      },
      cancelSession: async (sid) => { config.onCancelSession?.(sid) },
      close: async () => {},
    },
    close: async () => {},
  }
}

const primaryCall = (provider: string, sessionID: string, text: string, model?: string): LanguageModelV3CallOptions => {
  const seq = simulatedNativeIds(provider)
  const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text }] }]
  return {
    prompt,
    headers: {
      "x-opencode-session-id": sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      ...(model === undefined ? {} : { [NATIVE_DELEGATION_MODEL_HEADER]: model }),
    },
    providerOptions: seq.providerOptions(prompt, { role: { agent: "build", system: "" } }),
  }
}

describe("Slice 2 UAT-1 ForeignSubagentReplayChannel", () => {
  test("1. Antigravity detached child streams live reasoning, providerExecuted tools, text, and stop finish through doStream with zero extra ACP prompts", async () => {
    const geminiHome = await makeTempDir("agy-replay-live-")
    const prevGeminiHome = process.env.GEMINI_HOME
    process.env.GEMINI_HOME = geminiHome
    try {
      const dataRoot = join(geminiHome, "antigravity-cli")
      const rootSessionId = "root-replay-agy-1"
      const childConvId = "11111111-1111-4111-8111-111111111111"
      const parentID = "ses_parent_agy_live"
      const store = makeStore()
      const counts = { newSessions: 0, prompts: 0 }
      const releaseTurn = Promise.withResolvers<void>()
      const childPort = makeChildPort()

      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: "/tmp/repo",
        storage: store,
        foreignChildren: childPort.port,
        detachedChildWatcher: createAntigravityChildWatcher,
        antigravityChildPollMs: 15,
        sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
        roleScope: async ({ agentID }) => unrestrictedScope(agentID),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: makeMockOpenSession({
          sessionId: rootSessionId,
          modelId: "gemini-4-neon",
          modelName: "Gemini 4 Neon",
          counts,
          onTurn: async (emit) => {
            emit(
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_agy_live",
                title: "Run invoke_subagent",
                kind: "other",
                status: "in_progress",
                rawInput: { Role: "Standards Reviewer", TypeName: "reviewer", Prompt: "Check files" },
              },
              { toolName: "invoke_subagent" },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "call_agy_live", kind: "other", status: "completed" },
              { toolName: "invoke_subagent" },
            )
            await releaseTurn.promise
          },
        }),
      })
      cleanups.push(() => driver.close())

      const parentPartsPromise = collectStream((await driver.doStream(primaryCall(antigravityProfile.provider, parentID, "Delegate review", "gemini-4-neon"))).stream)

      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childConvId}.json`), {
        conversationId: childConvId,
        subagentDescriptor: { typeName: "reviewer", role: "Standards Reviewer" },
        state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", childConvId, ".system_generated", "messages", "launch.json"), {
        id: "launch-agy-1",
        sender: rootSessionId,
        recipient: childConvId,
        content: "Check files",
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_agy_live", name: "invoke_subagent" } } },
      })

      await waitUntil(() => childPort.prompts.length === 1)
      const digest = foreignChildDigest(parentID, rootSessionId, "call_agy_live")
      const expectedChildID = foreignChildSessionID(digest)
      const expectedPromptID = foreignChildPromptID(digest)

      expect(childPort.creates).toHaveLength(1)
      expect(childPort.creates[0]).toMatchObject({
        id: expectedChildID,
        parentID,
        agent: antigravityProfile.internalAgent,
        title: "Standards Reviewer (reviewer)",
      })
      expect(childPort.prompts[0]).toEqual({
        sessionID: expectedChildID,
        id: expectedPromptID,
        text: "Check files",
        metadata: { source: "native-delegation", kind: "foreign-subagent-task" },
        delivery: "steer",
        resume: true,
      })

      // Attach OpenCode's child replay stream live while child is still executing.
      const childPartsPromise = collectStream(
        (await driver.doStream(replayCall({
          provider: antigravityProfile.provider,
          sessionID: expectedChildID,
          agent: antigravityProfile.internalAgent,
          promptId: expectedPromptID,
          promptText: "Check files",
        }))).stream,
      )

      // Stream Antigravity transcript thinking, tool calls, content, and parent inbox completion.
      await writeLines(join(dataRoot, "brain", childConvId, ".system_generated", "logs", "transcript.jsonl"), [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: "Inspecting CODING_STANDARDS.md first.",
          tool_calls: [
            { name: "read_file", args: { Path: "\"/repo/CODING_STANDARDS.md\"", StartLine: "1", EndLine: "20" } },
            { name: "run_command", args: { CommandLine: "\"git status --short\"" } },
          ],
        },
        { step_index: 2, type: "GENERIC", status: "DONE", content: "Created At: 2026-12-03T10:00:00Z\nRule CS-ARCH-01" },
        { step_index: 3, type: "GENERIC", status: "DONE", content: "Created At: 2026-12-03T10:00:01Z\nM src/a.ts" },
        { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "Reviewing findings now." },
      ])
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "done-1.json"), {
        id: "done-1",
        sender: childConvId,
        recipient: rootSessionId,
        content: "PASS: standards clean.",
      })

      const childParts = await childPartsPromise
      releaseTurn.resolve()
      await parentPartsPromise

      const reasoning = childParts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")
      const text = childParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
      const toolCalls = childParts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call")
      const toolResults = childParts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> => p.type === "tool-result")
      const finish = childParts.find((p) => p.type === "finish")

      expect(reasoning).toBe("Inspecting CODING_STANDARDS.md first.")
      expect(text).toContain("Reviewing findings now.")
      expect(text).toContain("PASS: standards clean.")
      expect(toolCalls).toHaveLength(2)
      expect(toolCalls.every((tc) => tc.providerExecuted === true)).toBe(true)
      for (const tc of toolCalls) expect(() => JSON.parse(tc.input)).not.toThrow()
      expect(toolResults).toHaveLength(2)
      expect(toolResults.every((tr) => tr.isError === false)).toBe(true)
      expect(finish?.type === "finish" ? finish.finishReason : undefined).toEqual({
        unified: "stop",
        raw: "foreign-subagent-completed",
      })
      // Zero extra ACP sessions or prompts for the replayed child!
      expect(counts).toEqual({ newSessions: 1, prompts: 1 })
      expect(readSessionBindingDocument(store.map.get(`bindings/${expectedChildID}`))).toMatchObject({
        kind: "ok",
        binding: {
          foreignExecuted: true,
          consumedInputs: [expectedPromptID],
          foreignSubagent: { status: "idle", replayPromptId: expectedPromptID },
        },
      })
    } finally {
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME
      else process.env.GEMINI_HOME = prevGeminiHome
    }
  })

  test("2. Fast-child pre-attach buffering drains all buffered parts and holds inFlight until reader finishes", async () => {
    const parentID = "ses_parent_fast"
    const foreignID = "devin-fast-1"
    const store = makeStore()
    const childPort = makeChildPort()

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "fast-call", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-fast", title: "Fast Scout", task: "Quick check" } },
          )
          emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Fast thinking" } }, { subagentParent: "ag-fast" })
          emit(
            { sessionUpdate: "tool_call", toolCallId: "fast-read", kind: "read", status: "in_progress", rawInput: { file_path: "/repo/a.ts" } },
            { toolName: "read", subagentParent: "ag-fast" },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "fast-read", status: "completed", rawOutput: "file body" },
            { toolName: "read", subagentParent: "ag-fast" },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "fast-call", status: "completed" },
            { subagentCompleted: { agentId: "ag-fast", success: true, summary: "Fast done." } },
          )
        },
      }),
    })
    cleanups.push(() => driver.close())

    // Parent finishes and child settles COMPLETELY before doStream ever attaches!
    const parentParts = await collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "run fast", "swe-2"))).stream)
    expect(parentParts.at(-1)?.type).toBe("finish")

    const digest = foreignChildDigest(parentID, foreignID, "fast-call")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)
    expect(childPort.prompts[0]?.id).toBe(promptId)

    const { stream } = await driver.doStream(replayCall({
      provider: devinProfile.provider,
      sessionID: childID,
      agent: devinProfile.internalAgent,
      promptId,
      promptText: "Quick check",
    }))
    const reader = stream.getReader()
    const parts: LanguageModelV3StreamPart[] = []
    const first = await reader.read()
    expect(first.done).toBe(false)
    if (!first.done) parts.push(first.value)
    // Pause after reading the first part: pull-driven forwarding must keep inFlight held until EOF!
    await Bun.sleep(15)
    expect(driver.inFlightClaim(childID)).toBe("executing")
    const second = await reader.read()
    expect(second.done).toBe(false)
    if (!second.done) parts.push(second.value)
    await Bun.sleep(15)
    expect(driver.inFlightClaim(childID)).toBe("executing")

    for (;;) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
    }
    expect(driver.inFlightClaim(childID)).toBeUndefined()
    expect(parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")).toBe("Fast thinking")
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1)
    expect(parts.filter((p) => p.type === "tool-result")).toHaveLength(1)
    expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("Fast done.")
    expect(parts.at(-1)?.type).toBe("finish")
  })

  test("3. Devin parity: repeated delta tokens are never dropped, inner read/edit(diff)/exec project natively, and is_background keeps KV running across launch-ack until idleUpdate", async () => {
    const parentID = "ses_parent_devin_parity"
    const foreignID = "devin-parity-replay"
    const store = makeStore()
    const childPort = makeChildPort()
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onEvents: (events) => { capturedEvents = events },
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "bg-devin", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "bg-ag", title: "BG Worker", task: "Edit and test", isBackground: true } },
          )
          // Launch-ack completes parent spawn tool while background child continues running!
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "bg-devin", status: "completed", rawOutput: "Background launched." },
            { toolName: "run_subagent" },
          )
          // Repeated identical delta tokens (spaces, "the", newlines) MUST NOT be deduplicated!
          for (const tok of ["Check", " ", "the", " ", "code", " ", "in", " ", "the", "\n", "repo"]) {
            emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: tok } }, { subagentParent: "bg-ag" })
          }
          for (const tok of ["the", " ", "the", "\n", " ", "end"]) {
            emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tok } }, { subagentParent: "bg-ag" })
          }
          emit(
            { sessionUpdate: "tool_call", toolCallId: "c-read", kind: "read", status: "in_progress", rawInput: { file_path: "/repo/a.ts" } },
            { toolName: "read", subagentParent: "bg-ag" },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "c-read", status: "completed", rawOutput: "const a = 1" },
            { toolName: "read", subagentParent: "bg-ag" },
          )
          emit(
            {
              sessionUpdate: "tool_call",
              toolCallId: "c-edit",
              kind: "edit",
              status: "in_progress",
              rawInput: { file_path: "/repo/a.ts" },
            },
            { toolName: "edit", subagentParent: "bg-ag" },
          )
          emit(
            {
              sessionUpdate: "tool_call_update",
              toolCallId: "c-edit",
              status: "completed",
              ...Object.fromEntries([
                ["content", [{ type: "diff", path: "/repo/a.ts", oldText: "const a = 1\n", newText: "const a = 2\n" }]],
              ]),
            },
            { toolName: "edit", subagentParent: "bg-ag" },
          )
          emit(
            { sessionUpdate: "tool_call", toolCallId: "c-exec", kind: "execute", status: "in_progress", rawInput: { command: "bun test" } },
            { toolName: "exec", subagentParent: "bg-ag" },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "c-exec", status: "completed", rawOutput: "all green" },
            { toolName: "exec", subagentParent: "bg-ag" },
          )
        },
      }),
    })
    cleanups.push(() => driver.close())

    await collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "run bg", "swe-2"))).stream)

    const digest = foreignChildDigest(parentID, foreignID, "bg-devin")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)

    // Interrogate A #3: launch-acknowledged MUST keep KV status === "running"!
    expect(readSessionBindingDocument(store.map.get(`bindings/${childID}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "running", replayPromptId: promptId } },
    })

    const childPartsPromise = collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Edit and test",
      }))).stream,
    )

    // Deliver post-turn idleUpdate chunks + completion!
    capturedEvents?.onUpdate?.(foreignID, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "!" } }, { subagentParent: "bg-ag" })
    capturedEvents?.onUpdate?.(foreignID, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "!" } }, { subagentParent: "bg-ag" })
    capturedEvents?.onUpdate?.(
      foreignID,
      { sessionUpdate: "tool_call_update", toolCallId: "bg-devin", status: "completed" },
      { subagentCompleted: { agentId: "bg-ag", success: true, summary: "Background edit verified." } },
    )

    const childParts = await childPartsPromise
    expect(childParts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")).toBe("Check the code in the\nrepo")
    const text = childParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(text).toContain("the the\n end")
    expect(text).toContain("!!")
    expect(text).toContain("Background edit verified.")
    const toolCalls = childParts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call")
    expect(toolCalls.map((tc) => tc.toolCallId)).toEqual(["c-read", "c-edit", "c-exec"])
    expect(toolCalls.every((tc) => tc.providerExecuted === true)).toBe(true)
    const editCall = toolCalls.find((tc) => tc.toolCallId === "c-edit")
    expect(editCall).toBeDefined()
    expect(editCall?.toolName).toBe("edit")
    expect(JSON.parse(editCall!.input)).toMatchObject({
      path: "/repo/a.ts",
      oldString: expect.stringContaining("const a = 1"),
      newString: expect.stringContaining("const a = 2"),
    })
    const editResult = childParts.find((p) => p.type === "tool-result" && p.toolCallId === "c-edit")
    expect(editResult).toBeDefined()
    expect(editResult?.type === "tool-result" ? editResult.toolName : "").toBe("edit")
    expect(childParts.at(-1)?.type).toBe("finish")

    await waitUntil(() => {
      const read = readSessionBindingDocument(store.map.get(`bindings/${childID}`))
      return read.kind === "ok" && read.binding.kind === "foreign-observed-child" && read.binding.foreignSubagent.status === "idle"
    })
  })

  test("4. Error/cancel flushes open inner tools with isError and scrubs credentialed URLs from taskPrompt, reasoning, text, tools, and error", async () => {
    const geminiHome = await makeTempDir("agy-replay-scrub-")
    const prevGeminiHome = process.env.GEMINI_HOME
    process.env.GEMINI_HOME = geminiHome
    try {
      const dataRoot = join(geminiHome, "antigravity-cli")
      const rootSessionId = "root-scrub-1"
      const childConvId = "22222222-2222-4222-8222-222222222222"
      const parentID = "ses_parent_scrub"
      const canary = "https://alice:hunter2@api.example.test/v1?token=SECRET_Q#access_token=SECRET_H"
      const store = makeStore()
      const childPort = makeChildPort()
      const releaseTurn = Promise.withResolvers<void>()

      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: "/tmp/repo",
        storage: store,
        foreignChildren: childPort.port,
        detachedChildWatcher: createAntigravityChildWatcher,
        antigravityChildPollMs: 15,
        sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
        roleScope: async ({ agentID }) => unrestrictedScope(agentID),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: makeMockOpenSession({
          sessionId: rootSessionId,
          modelId: "gemini-4-neon",
          modelName: "Gemini 4 Neon",
          onTurn: async (emit) => {
            // Leave rawInput prompt omitted so launchMsg.content from disk supplies taskPrompt!
            emit(
              { sessionUpdate: "tool_call", toolCallId: "call_scrub", kind: "other", status: "in_progress", rawInput: { Role: "Auditor", TypeName: "reviewer" } },
              { toolName: "invoke_subagent" },
            )
            await releaseTurn.promise
          },
        }),
      })
      cleanups.push(() => driver.close())

      const parentPromise = collectStream((await driver.doStream(primaryCall(antigravityProfile.provider, parentID, "audit", "gemini-4-neon"))).stream)

      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childConvId}.json`), {
        conversationId: childConvId,
        subagentDescriptor: { typeName: "reviewer", role: "Auditor" },
        state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", childConvId, ".system_generated", "messages", "launch.json"), {
        id: "launch-scrub",
        sender: rootSessionId,
        recipient: childConvId,
        content: `Inspect ${canary}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_scrub", name: "invoke_subagent" } } },
      })
      await writeLines(join(dataRoot, "brain", childConvId, ".system_generated", "logs", "transcript.jsonl"), [
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: `Thinking about ${canary}`,
          tool_calls: [{ name: "search_web", args: { query: JSON.stringify(`fetch ${canary}`) } }],
          content: `Mid text ${canary}`,
        },
      ])
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "err-scrub.json"), {
        id: "err-scrub",
        sender: "system",
        recipient: rootSessionId,
        sourceMetadata: { conversationId: childConvId },
        renderDetails: { messageTitle: "Error from Auditor" },
        content: `Subagent encountered an error while reaching ${canary}`,
      })

      await waitUntil(() => childPort.prompts.length === 1)
      const digest = foreignChildDigest(parentID, rootSessionId, "call_scrub")
      const childID = foreignChildSessionID(digest)
      const promptId = foreignChildPromptID(digest)

      const childParts = await collectStream(
        (await driver.doStream(replayCall({
          provider: antigravityProfile.provider,
          sessionID: childID,
          agent: antigravityProfile.internalAgent,
          promptId,
          promptText: childPort.prompts[0]!.text,
        }))).stream,
      )
      releaseTurn.resolve()
      await parentPromise

      // Open search_web tool was flushed with an error tool-result, and terminal is error (not finish)!
      const flushedResult = childParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> => p.type === "tool-result")
      expect(flushedResult?.isError).toBe(true)
      const errPart = childParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
      expect(errPart).toBeDefined()
      expect(childParts.some((p) => p.type === "finish")).toBe(false)

      const serialized = JSON.stringify({
        creates: childPort.creates,
        prompts: childPort.prompts,
        parts: childParts.map((p) => (p.type === "error" ? { type: "error", message: p.error instanceof Error ? p.error.message : String(p.error) } : p)),
      })
      for (const secret of ["alice", "hunter2", "SECRET_Q", "SECRET_H"]) {
        expect(serialized).not.toContain(secret)
      }
      expect(serialized).toContain("token=REDACTED")
      expect(serialized).toContain("access_token=REDACTED")
    } finally {
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME
      else process.env.GEMINI_HOME = prevGeminiHome
    }
  })

  test("5. Host call.abortSignal detaches only ses_fsub without aborting parent turn, journals late drops, and handles pre-aborted signals cleanly", async () => {
    const parentID = "ses_parent_abort_iso"
    const foreignID = "devin-abort-iso"
    const store = makeStore()
    const journal: Array<Record<string, unknown>> = []
    const childPort = makeChildPort()
    const afterChildAbort = Promise.withResolvers<void>()

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      bridgeJournal: (entry) => journal.push(entry),
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "sub-abort-1", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-abort", title: "Long Worker", task: "Work long" } },
          )
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "step 1" } }, { subagentParent: "ag-abort" })
          await afterChildAbort.promise
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late after detach" } }, { subagentParent: "ag-abort" })
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "sub-abort-1", status: "completed" },
            { subagentCompleted: { agentId: "ag-abort", success: true, summary: "Finished on foreign side" } },
          )
          emit(
            { sessionUpdate: "tool_call", toolCallId: "sub-abort-2", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-abort-2", title: "PreAborted Worker", task: "Fast second child" } },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "sub-abort-2", status: "completed" },
            { subagentCompleted: { agentId: "ag-abort-2", success: true, summary: "Done before pre-abort attach" } },
          )
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent still succeeded." } })
        },
      }),
    })
    cleanups.push(() => driver.close())

    const parentPromise = collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "run long", "swe-2"))).stream)
    await waitUntil(() => childPort.prompts.length === 1)
    const digest = foreignChildDigest(parentID, foreignID, "sub-abort-1")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)

    const childAbort = new AbortController()
    const { stream: childStream } = await driver.doStream(replayCall({
      provider: devinProfile.provider,
      sessionID: childID,
      agent: devinProfile.internalAgent,
      promptId,
      promptText: "Work long",
      abortSignal: childAbort.signal,
    }))
    const reader = childStream.getReader()
    // Read stream-start + step 1 delta
    const p1 = await reader.read()
    const p2 = await reader.read()
    const p3 = await reader.read()
    expect([p1.done, p2.done, p3.done]).toEqual([false, false, false])
    expect(driver.inFlightClaim(childID)).toBe("executing")

    // Abort ONLY the child replay stream!
    childAbort.abort(new Error("user stopped child view"))
    for (;;) {
      const next = await reader.read()
      if (next.done) break
    }
    expect(driver.inFlightClaim(childID)).toBeUndefined()

    // While foreign child is still running, an independent human turn is still refused (not stranded!).
    const refusedParts = await collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Work long",
        extraRows: [{ id: "msg_human_1", kind: "user", text: "take over early" }],
      }))).stream,
    )
    expect(refusedParts.some((p) => p.type === "error" && String(p.error).includes("still running"))).toBe(true)

    // Resume parent turn -> late child event journals detached drop, child settles, parent finishes cleanly!
    afterChildAbort.resolve()
    const parentParts = await parentPromise
    expect(parentParts.at(-1)?.type).toBe("finish")
    expect(parentParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toContain("Parent still succeeded.")
    expect(journal.some((e) => e.event === "foreign-subagent-replay-detached" && e.childSession === childID)).toBe(true)
    await waitUntil(() => !driver.ownsChild(childID))
    expect(readSessionBindingDocument(store.map.get(`bindings/${childID}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "idle" } },
    })

    // Verify pre-aborted signal on a genuine fresh second registered unattached child
    // emits stream-start only, leaks zero inFlight, and detaches/unregisters the channel immediately!
    const digest2 = foreignChildDigest(parentID, foreignID, "sub-abort-2")
    const childID2 = foreignChildSessionID(digest2)
    const promptId2 = foreignChildPromptID(digest2)
    await waitUntil(() => childPort.prompts.some((p) => p.sessionID === childID2))
    expect(driver.ownsChild(childID2)).toBe(true)
    const preAborted = new AbortController()
    preAborted.abort(new Error("already aborted"))
    const preAbortParts = await collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID2,
        agent: devinProfile.internalAgent,
        promptId: promptId2,
        promptText: "Fast second child",
        abortSignal: preAborted.signal,
      }))).stream,
    )
    expect(preAbortParts).toEqual([{ type: "stream-start", warnings: [] }])
    expect(driver.inFlightClaim(childID2)).toBeUndefined()
    await waitUntil(() => !driver.ownsChild(childID2) && driver.isIdle())
  })

  test("6. closeDriver and parent eviction settle open replay streams with parent-evicted: flush open tools, ZERO finish, ZERO error", async () => {
    const parentID = "ses_parent_evict"
    const foreignID = "devin-evict-1"
    const store = makeStore()
    const childPort = makeChildPort()

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "bg-evict", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-evict", title: "Evictable", task: "Stay open", isBackground: true } },
          )
          emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Open thinking" } }, { subagentParent: "ag-evict" })
          emit(
            { sessionUpdate: "tool_call", toolCallId: "open-inner-tool", kind: "read", status: "in_progress", rawInput: { file_path: "/repo/open.ts" } },
            { toolName: "read", subagentParent: "ag-evict" },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "bg-evict", status: "completed", rawOutput: "Started" },
            { toolName: "run_subagent" },
          )
        },
      }),
    })
    cleanups.push(() => driver.close())

    await collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "start bg", "swe-2"))).stream)

    const digest = foreignChildDigest(parentID, foreignID, "bg-evict")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)

    const childPartsPromise = collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Stay open",
      }))).stream,
    )
    await waitUntil(() => driver.inFlightClaim(childID) === "executing")

    // Closing the driver (or evicting parent binding) settles with parent-evicted.
    await driver.close()
    const childParts = await childPartsPromise

    expect(childParts.some((p) => p.type === "tool-call" && p.toolCallId === "open-inner-tool")).toBe(true)
    const flushed = childParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> =>
      p.type === "tool-result" && p.toolCallId === "open-inner-tool",
    )
    expect(flushed?.isError).toBe(true)
    expect(childParts.some((p) => p.type === "finish")).toBe(false)
    expect(childParts.some((p) => p.type === "error")).toBe(false)
  })

  test("7. port.prompt failure journals foreign-subagent-replay-prompt-failed, unregisters channel, persists failed, and never hangs", async () => {
    const parentID = "ses_parent_prompt_fail"
    const foreignID = "devin-prompt-fail"
    const store = makeStore()
    const journal: Array<Record<string, unknown>> = []
    const childPort = makeChildPort({
      onPrompt: async () => {
        throw new Error("host prompt rejected")
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      bridgeJournal: (entry) => journal.push(entry),
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "fail-sub", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-pf", title: "PF", task: "Will fail prompt" } },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "fail-sub", status: "completed" },
            { subagentCompleted: { agentId: "ag-pf", success: true, summary: "Done" } },
          )
        },
      }),
    })
    cleanups.push(() => driver.close())

    const parentParts = await collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "run", "swe-2"))).stream)
    expect(parentParts.at(-1)?.type).toBe("finish")

    const digest = foreignChildDigest(parentID, foreignID, "fail-sub")
    const childID = foreignChildSessionID(digest)

    expect(journal.some((e) => e.event === "foreign-subagent-replay-prompt-failed" && e.childSession === childID)).toBe(true)
    expect(driver.ownsChild(childID)).toBe(false)
    expect(driver.isIdle()).toBe(true)
    expect(readSessionBindingDocument(store.map.get(`bindings/${childID}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "failed" } },
    })
  })

  test("8. Restart crash guard prevents ghost session/new across mid-replay, post-settle, and launch-acknowledged crashes, while real user follow-up resumes cleanly", async () => {
    const parentID = "ses_parent_crash"
    const digestA = foreignChildDigest(parentID, "foreign-old", "call-mid-crash")
    const childMid = foreignChildSessionID(digestA)
    const promptMid = foreignChildPromptID(digestA)

    const digestB = foreignChildDigest(parentID, "foreign-old", "call-settled-restart")
    const childSettled = foreignChildSessionID(digestB)
    const promptSettled = foreignChildPromptID(digestB)

    const store = makeStore()
    store.map.set(`bindings/${childMid}`, {
      version: 1,
      harness: "devin",
      childSessionID: childMid,
      foreignSessionID: "foreign-old",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      consumedInputs: [promptMid],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        foreignSessionId: "foreign-old",
        toolCallId: "call-mid-crash",
        status: "running",
        replayPromptId: promptMid,
      },
    })
    store.map.set(`bindings/${childSettled}`, {
      version: 1,
      harness: "devin",
      childSessionID: childSettled,
      foreignSessionID: "foreign-old",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      consumedInputs: [promptSettled],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        foreignSessionId: "foreign-old",
        toolCallId: "call-settled-restart",
        status: "idle",
        replayPromptId: promptSettled,
      },
    })

    const journal: Array<Record<string, unknown>> = []
    const counts = { newSessions: 0, prompts: 0 }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      bridgeJournal: (entry) => journal.push(entry),
      sessionParentage: async () => ({ kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: "foreign-fresh",
        modelId: "swe-2",
        modelName: "SWE-2",
        counts,
      }),
    })
    cleanups.push(() => driver.close())

    // 8a. Mid-replay crash woken by SessionRestart (msg_fsub...task + non-deliverable restart notice): ZERO ghost session/new!
    const crashParts = await collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childMid,
        agent: devinProfile.internalAgent,
        promptId: promptMid,
        promptText: "Original task",
        extraRows: [{ id: "msg_restart_1", kind: "other", text: "Session restarted" }],
      }))).stream,
    )
    expect(crashParts.some((p) => p.type === "error" && String(p.error).includes("interrupted before completion"))).toBe(true)
    expect(counts).toEqual({ newSessions: 0, prompts: 0 })
    expect(journal.some((e) => e.event === "foreign-subagent-stranded" && e.session === childMid)).toBe(true)
    expect(journal.some((e) => e.event === "foreign-subagent-stranded-replay-aborted" && e.session === childMid)).toBe(true)
    expect(readSessionBindingDocument(store.map.get(`bindings/${childMid}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "failed" } },
    })

    // 8b. Post-settle restart wake with only msg_fsub...task: returns foreign-executed-idle with ZERO ghost session/new!
    const idleParts = await collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childSettled,
        agent: devinProfile.internalAgent,
        promptId: promptSettled,
        promptText: "Settled task",
      }))).stream,
    )
    const finish = idleParts.find((p) => p.type === "finish")
    expect(finish?.type === "finish" ? finish.finishReason.raw : undefined).toBe("foreign-executed-idle")
    expect(counts).toEqual({ newSessions: 0, prompts: 0 })

    // 8c. Real user follow-up on childMid resumes cleanly on a fresh foreign session and clears foreignExecuted!
    const resumeParts = await collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childMid,
        agent: devinProfile.internalAgent,
        promptId: promptMid,
        promptText: "Original task",
        extraRows: [{ id: "msg_followup_1", kind: "user", text: "Please finish the job" }],
        history: [
          { id: promptMid, kind: "user", text: "Original task" },
          { id: "msg_a_1", kind: "assistant", text: "Partial work" },
          { id: "msg_followup_1", kind: "user", text: "Please finish the job" },
        ],
      }))).stream,
    )
    expect(resumeParts.at(-1)?.type).toBe("finish")
    expect(counts).toEqual({ newSessions: 1, prompts: 1 })
    const rebound = readSessionBindingDocument(store.map.get(`bindings/${childMid}`))
    expect(rebound.kind === "ok" && rebound.binding.kind === "owned-trajectory" && !("foreignExecuted" in rebound.binding)).toBe(true)
    expect(rebound.kind === "ok" && rebound.binding.foreignSessionID === "foreign-fresh").toBe(true)
  })

  test("9. registerHarnessDelegation inherits parent agent + session permission rules onto created ses_fsub children", async () => {
    const dir = await makeTempDir("reg-perm-inherit-")
    const storage = hostStorage()
    const parentID = "ses_plan_parent"
    const createdPayloads: Array<Record<string, unknown>> = []
    const promptedPayloads: Array<Record<string, unknown>> = []
    const host = pluginHostDouble({
      storage,
      directory: dir,
      agentGet: async ({ agentID }) => {
        if (agentID === "plan") {
          return {
            data: {
              id: "plan",
              permissions: [
                { action: "*", resource: "*", effect: "allow" as const },
                { action: "edit", resource: "*", effect: "deny" as const },
              ],
            },
          }
        }
        return {
          data: {
            id: agentID,
            permissions: [{ action: "*", resource: "*", effect: "allow" as const }],
          },
        }
      },
    })
    Reflect.set(host.context.session, "get", async (input: { readonly sessionID: string }) => {
      if (input.sessionID === parentID) {
        return {
          id: parentID,
          agent: "plan",
          permissions: [{ action: "shell", resource: "rm *", effect: "deny" as const }],
        }
      }
      return { id: input.sessionID, parentID, permissions: [] }
    })
    Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
      createdPayloads.push(input)
      return { id: String(input["id"]), parentID: String(input["parentID"]), metadata: input["metadata"] }
    })
    Reflect.set(host.context.session, "prompt", async (input: Record<string, unknown>) => {
      promptedPayloads.push(input)
      return { id: String(input["id"] ?? "msg_p") }
    })

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: devinProfile,
      foreignCoverage: {
        channels: [
          {
            id: "host-perm",
            actions: ["edit", "shell", "read", "grep", "webfetch", "external_directory"],
            evidence: "test",
            askMediation: "host-owned",
          },
        ],
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: "devin-perm-parent",
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "perm-sub", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-perm", title: "Scoped Scout", task: "Inspect" } },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "perm-sub", status: "completed" },
            { subagentCompleted: { agentId: "ag-perm", success: true, summary: "Done" } },
          )
        },
      }),
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    // Admit parent turn with agent "build" (unrestricted for turn itself) while parent session row carries plan+session denies.
    const parentParts = await collectStream((await reg.driver.doStream(primaryCall(devinProfile.provider, parentID, "run scoped", "swe-2"))).stream)
    const parentErr = parentParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(parentErr?.error).toBeUndefined()
    expect(parentParts.at(-1)?.type).toBe("finish")

    expect(createdPayloads).toHaveLength(1)
    expect(createdPayloads[0]).toMatchObject({
      parentID,
      agent: devinProfile.internalAgent,
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "rm *", effect: "deny" },
      ],
    })
    expect(promptedPayloads).toHaveLength(1)
    expect(promptedPayloads[0]).toMatchObject({
      sessionID: createdPayloads[0]!["id"],
      text: "Inspect",
      delivery: "steer",
      resume: true,
    })
  })

  test("10. Unattached settled channel reaps after foreignReplayUnattachedTimeoutMs, journals timeout, and transitions driver to idle", async () => {
    const parentID = "ses_parent_timeout"
    const foreignID = "devin-timeout-1"
    const store = makeStore()
    const journal: Array<Record<string, unknown>> = []
    const childPort = makeChildPort()

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      foreignReplayUnattachedTimeoutMs: 25,
      bridgeJournal: (entry) => journal.push(entry),
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "timeout-sub", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-to", title: "Unattached", task: "Never attached" } },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "timeout-sub", status: "completed" },
            { subagentCompleted: { agentId: "ag-to", success: true, summary: "Done without attach" } },
          )
        },
      }),
    })
    cleanups.push(() => driver.close())

    await collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "run", "swe-2"))).stream)

    const childID = foreignChildSessionID(foreignChildDigest(parentID, foreignID, "timeout-sub"))
    // Channel stays registered (non-idle) until timeout fires, then reaps and lets driver become idle!
    expect(driver.ownsChild(childID)).toBe(true)
    expect(driver.isIdle()).toBe(false)

    await waitUntil(() => driver.isIdle())
    expect(driver.ownsChild(childID)).toBe(false)
    expect(journal.some((e) => e.event === "foreign-subagent-replay-unattached-timeout" && e.session === childID)).toBe(true)
  })

  test("11. Options-only reload in createDispatchCell routes doStream(ses_fsub...) to retired owning generation via ownsChild", async () => {
    const parentID = "ses_parent_reload"
    const foreignID = "devin-reload-1"
    const store = makeStore()
    const childPort = makeChildPort()
    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    const token1 = {}
    const token2 = {}
    const cellDeps = { resolveEndpoint: async () => undefined }

    const gen1 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      onQuiescent: cell.noteQuiescence,
      onClosed: () => cell.forget(token1),
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "reload-sub", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-rel", title: "Reload Child", task: "Run across reload" } },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "reload-sub", status: "completed" },
            { subagentCompleted: { agentId: "ag-rel", success: true, summary: "Owned by gen1!" } },
          )
        },
      }),
    })
    cleanups.push(() => gen1.close())
    cell.adopt({ driver: gen1 }, token1, cellDeps)

    await collectStream((await cell.language.doStream(primaryCall(devinProfile.provider, parentID, "run gen1", "swe-2"))).stream)

    const digest = foreignChildDigest(parentID, foreignID, "reload-sub")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)

    // Options-only reload: adopt Gen 2 and retire Gen 1 while Gen 1 still owns childID's replay channel!
    const gen2Counts = { newSessions: 0, prompts: 0 }
    const gen2 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      sessionParentage: async () => ({ kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      onQuiescent: cell.noteQuiescence,
      onClosed: () => cell.forget(token2),
      openSession: makeMockOpenSession({
        sessionId: "devin-reload-2",
        modelId: "swe-2",
        modelName: "SWE-2",
        counts: gen2Counts,
      }),
    })
    cleanups.push(() => gen2.close())
    cell.adopt({ driver: gen2 }, token2, cellDeps)
    await cell.retire(token1)

    // Gen 1 MUST remain owned until childID drains, and cell routes childID to Gen 1!
    expect(gen1.ownsChild(childID)).toBe(true)
    expect(cell.driverFor(childID)).toBe(gen1)

    const childParts = await collectStream(
      (await cell.language.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Run across reload",
      }))).stream,
    )
    expect(childParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("Owned by gen1!")
    expect(childParts.at(-1)?.type).toBe("finish")
    expect(gen2Counts).toEqual({ newSessions: 0, prompts: 0 })

    // Once childID finishes draining, retired Gen 1 reaches quiescence and forgets itself from the cell!
    await waitUntil(() => !cell.owners().includes(gen1))
    expect(cell.owners()).toEqual([gen2])
  })

  test("12. Parent binding eviction on switch promotion settles open child replay stream with parent-evicted (flushes open tool, zero finish/error)", async () => {
    const parentID = "ses_parent_switch_evict"
    const foreignOld = "devin-sw-old"
    const foreignNew = "devin-sw-new"
    const store = makeStore()
    const childPort = makeChildPort()

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignOld,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit, sid) => {
          if (sid === foreignOld) {
            emit(
              { sessionUpdate: "tool_call", toolCallId: "sw-bg", kind: "other", status: "in_progress" },
              { toolName: "run_subagent", subagentStarted: { agentId: "ag-sw", title: "BG", task: "Stay open", isBackground: true } },
            )
            emit(
              { sessionUpdate: "tool_call", toolCallId: "sw-open-tool", kind: "read", status: "in_progress", rawInput: { file_path: "/repo/f.ts" } },
              { toolName: "read", subagentParent: "ag-sw" },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "sw-bg", status: "completed", rawOutput: "Started" },
              { toolName: "run_subagent" },
            )
          }
        },
      }),
    })
    cleanups.push(() => driver.close())

    await collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "turn 1", "swe-2"))).stream)
    const digest = foreignChildDigest(parentID, foreignOld, "sw-bg")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)

    const childPartsPromise = collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Stay open",
      }))).stream,
    )
    await waitUntil(() => driver.inFlightClaim(childID) === "executing")

    // Plant an acknowledged pending-switch candidate so turn 2 promotes and calls evictForeignBinding(foreignOld, parentID)!
    const prior = readSessionBindingDocument(store.map.get(`root-bindings/${parentID}`))
    expect(prior.kind).toBe("ok")
    if (prior.kind !== "ok") return
    store.map.set(`pending-switch/${parentID}`, {
      ...prior.binding,
      foreignSessionID: foreignNew,
      switchPredecessor: { foreignSessionID: foreignOld, turn: prior.binding.turn },
    })

    const turn2Stamp = consumedStamp({
      rows: [
        { id: prior.binding.consumedInputs![0]!, kind: "user", text: "turn 1" },
        { id: "msg_turn2", kind: "user", text: "turn 2 on replacement" },
      ],
      role: { agent: "build", system: "", updates: [] },
      history: [
        { id: prior.binding.consumedInputs![0]!, kind: "user", text: "turn 1" },
        { id: "msg_a1", kind: "assistant", text: "ok" },
        { id: "msg_turn2", kind: "user", text: "turn 2 on replacement" },
      ],
    })
    await collectStream((await driver.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "turn 2 on replacement" }] },
      ],
      headers: {
        "x-opencode-session-id": parentID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2",
      },
      providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: asJsonValue(turn2Stamp) } },
    })).stream)

    const childParts = await childPartsPromise
    const flushed = childParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> =>
      p.type === "tool-result" && p.toolCallId === "sw-open-tool",
    )
    expect(flushed?.isError).toBe(true)
    expect(childParts.some((p) => p.type === "finish")).toBe(false)
    expect(childParts.some((p) => p.type === "error")).toBe(false)
  })

  test("13. Settled-in-memory child with in-flight KV persist accepts independent human follow-up without false foreign-subagent-stranded", async () => {
    const parentID = "ses_parent_race"
    const foreignID = "devin-race-1"
    const baseStore = makeStore()
    const holdPersist = Promise.withResolvers<void>()
    const enteredTerminalPersist = Promise.withResolvers<void>()
    const digest = foreignChildDigest(parentID, foreignID, "race-sub")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)
    let heldOnce = false
    const store: NativeDelegationStore = {
      get: (key) => baseStore.get(key),
      remove: (key) => baseStore.remove(key),
      set: async (key, value) => {
        if (
          !heldOnce &&
          key === `bindings/${childID}` &&
          typeof value === "object" &&
          value !== null &&
          "foreignSubagent" in value &&
          typeof value.foreignSubagent === "object" &&
          value.foreignSubagent !== null &&
          "status" in value.foreignSubagent &&
          value.foreignSubagent.status === "idle"
        ) {
          heldOnce = true
          enteredTerminalPersist.resolve()
          await holdPersist.promise
        }
        await baseStore.set(key, value)
      },
    }
    const journal: Array<Record<string, unknown>> = []
    const childPort = makeChildPort()
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      bridgeJournal: (entry) => journal.push(entry),
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onEvents: (events) => { capturedEvents = events },
        onTurn: async (emit, sid) => {
          if (sid === foreignID) {
            emit(
              { sessionUpdate: "tool_call", toolCallId: "race-sub", kind: "other", status: "in_progress" },
              { toolName: "run_subagent", subagentStarted: { agentId: "ag-race", title: "Race", task: "Do work", isBackground: true } },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "race-sub", status: "completed", rawOutput: "BG started" },
              { toolName: "run_subagent" },
            )
          }
        },
      }),
    })
    cleanups.push(async () => {
      holdPersist.resolve()
      await driver.close()
    })

    await collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "start race", "swe-2"))).stream)

    // Settle background child: channel settles synchronously, while KV status:"idle" write is stalled!
    capturedEvents?.onUpdate?.(
      foreignID,
      { sessionUpdate: "tool_call_update", toolCallId: "race-sub", status: "completed" },
      { subagentCompleted: { agentId: "ag-race", success: true, summary: "Done fast" } },
    )
    await enteredTerminalPersist.promise
    // Confirm KV still reads "running" while channel is already settled!
    expect(readSessionBindingDocument(baseStore.map.get(`bindings/${childID}`))).toMatchObject({
      kind: "ok",
      binding: { foreignSubagent: { status: "running" } },
    })

    // Unblock KV persist right after launching the independent human resume (serialized via runtime.bindingWrites!).
    const resumePromise = collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Do work",
        extraRows: [{ id: "msg_human_race", kind: "user", text: "Continue now" }],
        history: [
          { id: promptId, kind: "user", text: "Do work" },
          { id: "msg_human_race", kind: "user", text: "Continue now" },
        ],
      }))).stream,
    )
    holdPersist.resolve()
    const resumeParts = await resumePromise
    expect(resumeParts.at(-1)?.type).toBe("finish")
    expect(journal.some((e) => e.event === "foreign-subagent-stranded")).toBe(false)
    const rebound = readSessionBindingDocument(baseStore.map.get(`bindings/${childID}`))
    expect(rebound.kind === "ok" && rebound.binding.kind === "owned-trajectory" && !("foreignExecuted" in rebound.binding)).toBe(true)
  })

  test("14. registerHarnessDelegation strips trailing host-availability browser/skill denies while preserving real parent restrictions and allowing foreignResume", async () => {
    const dir = await makeTempDir("reg-perm-avail-")
    const storage = hostStorage()
    const parentID = "ses_avail_parent"
    const createdSessions = new Map<string, { readonly id: string; readonly parentID: string; readonly permissions?: unknown }>()
    const host = pluginHostDouble({
      storage,
      directory: dir,
      agentGet: async ({ agentID }) => {
        if (agentID === "plan") {
          return {
            data: {
              id: "plan",
              permissions: [
                { action: "*", resource: "*", effect: "allow" as const },
                { action: "edit", resource: "*", effect: "deny" as const },
                { action: "browser", resource: "*", effect: "deny" as const },
                { action: "skill", resource: "browser", effect: "deny" as const },
              ],
            },
          }
        }
        return {
          data: {
            id: agentID,
            permissions: [
              { action: "*", resource: "*", effect: "allow" as const },
              { action: "browser", resource: "*", effect: "deny" as const },
              { action: "skill", resource: "browser", effect: "deny" as const },
            ],
          },
        }
      },
    })
    Reflect.set(host.context.session, "get", async (input: { readonly sessionID: string }) => {
      if (input.sessionID === parentID) {
        return { id: parentID, agent: "plan", permissions: [] }
      }
      const child = createdSessions.get(input.sessionID)
      if (child !== undefined) return child
      throw new Error(`Session not found: ${input.sessionID}`)
    })
    Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
      const row = {
        id: String(input["id"]),
        parentID: String(input["parentID"]),
        ...(input["permissions"] === undefined ? {} : { permissions: input["permissions"] }),
        ...(input["metadata"] === undefined ? {} : { metadata: input["metadata"] }),
      }
      createdSessions.set(row.id, row)
      return row
    })
    Reflect.set(host.context.session, "prompt", async (input: Record<string, unknown>) => ({ id: String(input["id"] ?? "msg_p") }))

    const counts = { newSessions: 0, prompts: 0 }
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: devinProfile,
      foreignCoverage: {
        channels: [
          { id: "host-perm", actions: ["edit", "shell", "read", "grep", "webfetch", "external_directory"], evidence: "test", askMediation: "host-owned" },
        ],
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: "devin-avail-parent",
        modelId: "swe-2",
        modelName: "SWE-2",
        counts,
        onTurn: async (emit, sid) => {
          if (sid === "devin-avail-parent") {
            emit(
              { sessionUpdate: "tool_call", toolCallId: "avail-sub", kind: "other", status: "in_progress" },
              { toolName: "run_subagent", subagentStarted: { agentId: "ag-avail", title: "Avail Scout", task: "Inspect" } },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "avail-sub", status: "completed" },
              { subagentCompleted: { agentId: "ag-avail", success: true, summary: "Done" } },
            )
          }
        },
      }),
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const parentParts = await collectStream((await reg.driver.doStream(primaryCall(devinProfile.provider, parentID, "run scoped", "swe-2"))).stream)
    expect(parentParts.at(-1)?.type).toBe("finish")

    const digest = foreignChildDigest(parentID, "devin-avail-parent", "avail-sub")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)

    const created = createdSessions.get(childID)
    expect(created).toBeDefined()
    expect(created?.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }])

    // Resuming the settled child MUST succeed without `scoped-role-uncovered: [browser, skill]`!
    const resumeParts = await collectStream(
      (await reg.driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Inspect",
        extraRows: [{ id: "msg_followup_avail", kind: "user", text: "Continue after replay" }],
        history: [
          { id: promptId, kind: "user", text: "Inspect" },
          { id: "msg_a_avail", kind: "assistant", text: "Done" },
          { id: "msg_followup_avail", kind: "user", text: "Continue after replay" },
        ],
      }))).stream,
    )
    const resumeErr = resumeParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(resumeErr?.error).toBeUndefined()
    expect(resumeParts.at(-1)?.type).toBe("finish")
    expect(counts.newSessions).toBe(2)
  })

  test("15. registerHarnessDelegation fails closed on transient session.get / agent.get errors without creating unrestricted ses_fsub children", async () => {
    for (const failTarget of ["session", "agent"] as const) {
      const dir = await makeTempDir(`reg-failclosed-${failTarget}-`)
      const storage = hostStorage()
      const parentID = `ses_fc_${failTarget}`
      const createdPayloads: Array<Record<string, unknown>> = []
      const journal: Array<Record<string, unknown>> = []
      let parentSessionReads = 0
      const host = pluginHostDouble({
        storage,
        directory: dir,
        agentGet: async ({ agentID }) => {
          if (failTarget === "agent" && agentID === "plan") {
            throw new Error("transient agent store outage")
          }
          return {
            data: { id: agentID, permissions: [{ action: "*", resource: "*", effect: "allow" as const }] },
          }
        },
      })
      Reflect.set(host.context.session, "get", async (input: { readonly sessionID: string }) => {
        if (input.sessionID === parentID) {
          parentSessionReads += 1
          // First reads serve parent turn admission (parentage + roleScope); later read is inside foreignChildren.create!
          if (failTarget === "session" && parentSessionReads >= 3) {
            throw new Error("transient sqlite busy")
          }
          return { id: parentID, agent: failTarget === "agent" ? "plan" : "build", permissions: [] }
        }
        throw new Error(`Session not found: ${input.sessionID}`)
      })
      Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
        createdPayloads.push(input)
        return { id: String(input["id"]), parentID: String(input["parentID"]), metadata: input["metadata"] }
      })
      Reflect.set(host.context.session, "prompt", async () => ({ id: "msg_p" }))

      const reg = await registerHarnessDelegation({
        ctx: host.context,
        pluginId: "test-plugin",
        profile: devinProfile,
        bridgeJournal: (entry) => journal.push(entry),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: makeMockOpenSession({
          sessionId: `devin-fc-${failTarget}`,
          modelId: "swe-2",
          modelName: "SWE-2",
          onTurn: async (emit) => {
            emit(
              { sessionUpdate: "tool_call", toolCallId: `fc-sub-${failTarget}`, kind: "other", status: "in_progress" },
              { toolName: "run_subagent", subagentStarted: { agentId: `ag-fc-${failTarget}`, title: "FC", task: "Work" } },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: `fc-sub-${failTarget}`, status: "completed" },
              { subagentCompleted: { agentId: `ag-fc-${failTarget}`, success: true, summary: "Done" } },
            )
          },
        }),
      })
      cleanups.push(async () => {
        await reg.driver.close()
        for (const d of reg.disposables) await d.dispose()
      })

      await collectStream((await reg.driver.doStream(primaryCall(devinProfile.provider, parentID, "run fc", "swe-2"))).stream)

      const childID = foreignChildSessionID(foreignChildDigest(parentID, `devin-fc-${failTarget}`, `fc-sub-${failTarget}`))
      expect(createdPayloads).toHaveLength(0)
      expect(storage.map.get(`bindings/${childID}`)).toBeUndefined()
      expect(journal.some((e) => e.event === "foreign-subagent-carrier-failed")).toBe(true)
    }
  })

  test("16. driver.close() while port.create is pending writes ZERO KV binding and ZERO port.prompt, and slow port.prompt never expires unattachedTimer prematurely", async () => {
    // 16a. Release/close during pending port.create -> zero KV write, zero port.prompt!
    const parentID = "ses_parent_close_create"
    const foreignID = "devin-close-create"
    const store = makeStore()
    const createStarted = Promise.withResolvers<void>()
    const releaseCreate = Promise.withResolvers<void>()
    const prompts: RecordedChildPrompt[] = []
    const slowCreatePort = {
      create: async (input: RecordedChildCreate) => {
        createStarted.resolve()
        await releaseCreate.promise
        return { id: input.id, parentID: input.parentID, metadata: input.metadata }
      },
      prompt: async (input: RecordedChildPrompt) => {
        prompts.push(input)
        return { id: input.id ?? "msg_p" }
      },
    }
    const releaseTurn = Promise.withResolvers<void>()
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: slowCreatePort,
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "cc-sub", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-cc", title: "Slow Create", task: "Work" } },
          )
          await releaseTurn.promise
        },
      }),
    })
    cleanups.push(async () => {
      releaseCreate.resolve()
      releaseTurn.resolve()
      await driver.close()
    })

    const parentPromise = collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "run cc", "swe-2"))).stream)
    await createStarted.promise

    const closePromise = driver.close()
    releaseTurn.resolve()
    releaseCreate.resolve()
    await Promise.all([closePromise, parentPromise])

    const childID = foreignChildSessionID(foreignChildDigest(parentID, foreignID, "cc-sub"))
    expect(store.map.get(`bindings/${childID}`)).toBeUndefined()
    expect(prompts).toHaveLength(0)

    // 16b. Fast-settled child with port.prompt slower than unattachedTimeoutMs MUST NOT time out before port.prompt resolves!
    const parentID2 = "ses_parent_slow_prompt"
    const foreignID2 = "devin-slow-prompt"
    const store2 = makeStore()
    const journal2: Array<Record<string, unknown>> = []
    const slowPromptPort = makeChildPort({
      onPrompt: async () => { await Bun.sleep(60) },
    })
    const driver2 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store2,
      foreignChildren: slowPromptPort.port,
      foreignReplayUnattachedTimeoutMs: 25,
      bridgeJournal: (entry) => journal2.push(entry),
      sessionParentage: async (sid) => (sid === parentID2 ? { kind: "root" } : { kind: "child", parentID: parentID2 }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID2,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "sp-sub", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-sp", title: "Fast", task: "Fast work" } },
          )
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "sp-sub", status: "completed" },
            { subagentCompleted: { agentId: "ag-sp", success: true, summary: "Finished before prompt resolved" } },
          )
        },
      }),
    })
    cleanups.push(() => driver2.close())

    await collectStream((await driver2.doStream(primaryCall(devinProfile.provider, parentID2, "run sp", "swe-2"))).stream)
    const digest2 = foreignChildDigest(parentID2, foreignID2, "sp-sub")
    const childID2 = foreignChildSessionID(digest2)
    const promptId2 = foreignChildPromptID(digest2)
    expect(journal2.some((e) => e.event === "foreign-subagent-replay-unattached-timeout")).toBe(false)

    const childParts2 = await collectStream(
      (await driver2.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID2,
        agent: devinProfile.internalAgent,
        promptId: promptId2,
        promptText: "Fast work",
      }))).stream,
    )
    expect(childParts2.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("Finished before prompt resolved")
    expect(childParts2.at(-1)?.type).toBe("finish")
  })

  test("17. Slow storage.set (> foreignReplayUnattachedTimeoutMs) during doStream attach does NOT expire unattachedTimer and drains all buffered parts + finish", async () => {
    const parentID = "ses_parent_toctou"
    const foreignID = "devin-toctou-1"
    const baseStore = makeStore()
    const digest = foreignChildDigest(parentID, foreignID, "toctou-sub")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)
    let delayAttachPersist = false
    const store: NativeDelegationStore = {
      get: (key) => baseStore.get(key),
      remove: (key) => baseStore.remove(key),
      set: async (key, value) => {
        if (delayAttachPersist && key === `bindings/${childID}`) {
          delayAttachPersist = false
          await Bun.sleep(75)
        }
        await baseStore.set(key, value)
      },
    }
    const journal: Array<Record<string, unknown>> = []
    const childPort = makeChildPort()

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      foreignReplayUnattachedTimeoutMs: 25,
      bridgeJournal: (entry) => journal.push(entry),
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "toctou-sub", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-toc", title: "Fast TOCTOU", task: "Quick" } },
          )
          emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Buffered thought" } }, { subagentParent: "ag-toc" })
          emit(
            { sessionUpdate: "tool_call_update", toolCallId: "toctou-sub", status: "completed" },
            { subagentCompleted: { agentId: "ag-toc", success: true, summary: "Buffered answer" } },
          )
        },
      }),
    })
    cleanups.push(() => driver.close())

    await collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "run toctou", "swe-2"))).stream)
    delayAttachPersist = true

    const childParts = await collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Quick",
      }))).stream,
    )
    expect(journal.some((e) => e.event === "foreign-subagent-replay-unattached-timeout")).toBe(false)
    expect(childParts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")).toBe("Buffered thought")
    expect(childParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("Buffered answer")
    expect(childParts.at(-1)?.type).toBe("finish")
  })

  test("18. Cross-harness doStream against a running antigravity ses_fsub refuses closed with ZERO KV mutation, ZERO stranded journal, and ZERO session/new", async () => {
    const parentID = "ses_parent_xharn"
    const digest = foreignChildDigest(parentID, "agy-live-1", "agy-running-call")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)
    const store = makeStore()
    store.map.set(`bindings/${childID}`, {
      version: 1,
      harness: "antigravity",
      childSessionID: childID,
      foreignSessionID: "agy-live-1",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      consumedInputs: [promptId],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        foreignSessionId: "agy-live-1",
        toolCallId: "agy-running-call",
        status: "running",
        replayPromptId: promptId,
      },
    })

    const journal: Array<Record<string, unknown>> = []
    const counts = { newSessions: 0, prompts: 0 }
    const devinDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      bridgeJournal: (entry) => journal.push(entry),
      sessionParentage: async () => ({ kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: "devin-should-not-start",
        modelId: "swe-2",
        modelName: "SWE-2",
        counts,
      }),
    })
    cleanups.push(() => devinDriver.close())

    const parts = await collectStream(
      (await devinDriver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Running on Antigravity",
        extraRows: [{ id: "msg_xharn_takeover", kind: "user", text: "Switch to Devin mid-run" }],
        history: [
          { id: promptId, kind: "user", text: "Running on Antigravity" },
          { id: "msg_xharn_takeover", kind: "user", text: "Switch to Devin mid-run" },
        ],
      }))).stream,
    )

    expect(parts.some((p) => p.type === "error" && String(p.error).includes("still running"))).toBe(true)
    expect(journal.some((e) => e.event === "foreign-subagent-stranded")).toBe(false)
    expect(journal.some((e) => e.event === "refused" && e.reason === "foreign-subagent-running" && e.session === childID)).toBe(true)
    expect(counts).toEqual({ newSessions: 0, prompts: 0 })
    expect(readSessionBindingDocument(store.map.get(`bindings/${childID}`))).toMatchObject({
      kind: "ok",
      binding: { harness: "antigravity", foreignSubagent: { status: "running" } },
    })
  })

  test("19. driver.close() cancels active non-replay parent ACP stream synchronously before awaiting reconcile or replay drain grace", async () => {
    const parentID = "ses_parent_sync_cancel"
    const foreignID = "devin-sync-cancel"
    const store = makeStore()
    const childPort = makeChildPort()
    const releaseParentTurn = Promise.withResolvers<void>()
    const holdReconcile = Promise.withResolvers<void>()
    let cancelSessionCalls = 0

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      foreignChildren: childPort.port,
      permissionBridge: {
        ask: async () => { throw new Error("unexpected permission ask") },
        reconcile: () => holdReconcile.promise,
      },
      sessionParentage: async (sid) => (sid === parentID ? { kind: "root" } : { kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: foreignID,
        modelId: "swe-2",
        modelName: "SWE-2",
        onCancelSession: () => {
          cancelSessionCalls += 1
          releaseParentTurn.resolve()
        },
        onTurn: async (emit) => {
          emit(
            { sessionUpdate: "tool_call", toolCallId: "sync-sub", kind: "other", status: "in_progress" },
            { toolName: "run_subagent", subagentStarted: { agentId: "ag-sync", title: "Live Child", task: "Run live", isBackground: true } },
          )
          emit(
            { sessionUpdate: "tool_call", toolCallId: "sync-inner", kind: "read", status: "in_progress", rawInput: { file_path: "/repo/x.ts" } },
            { toolName: "read", subagentParent: "ag-sync" },
          )
          await releaseParentTurn.promise
        },
      }),
    })
    cleanups.push(async () => {
      holdReconcile.resolve()
      releaseParentTurn.resolve()
      await driver.close()
    })

    const parentPartsPromise = collectStream((await driver.doStream(primaryCall(devinProfile.provider, parentID, "run both", "swe-2"))).stream)
    await waitUntil(() => childPort.prompts.length === 1)

    const digest = foreignChildDigest(parentID, foreignID, "sync-sub")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)

    const { stream: childStream } = await driver.doStream(replayCall({
      provider: devinProfile.provider,
      sessionID: childID,
      agent: devinProfile.internalAgent,
      promptId,
      promptText: "Run live",
    }))
    await waitUntil(() => driver.inFlightClaim(childID) === "executing")

    // Invoke close() while reconcile() is blocked and child replay stream is attached:
    // non-replay parent stream MUST cancel synchronously before reconcile() or the 50ms replay grace!
    const closePromise = driver.close()
    await waitUntil(() => cancelSessionCalls === 1)
    expect(cancelSessionCalls).toBe(1)

    // Unblock reconcile and drain child replay stream -> flushes open tool with zero finish/error!
    holdReconcile.resolve()
    const childParts = await collectStream(childStream)
    await Promise.all([closePromise, parentPartsPromise])

    const flushed = childParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> =>
      p.type === "tool-result" && p.toolCallId === "sync-inner",
    )
    expect(flushed?.isError).toBe(true)
    expect(childParts.some((p) => p.type === "finish")).toBe(false)
    expect(childParts.some((p) => p.type === "error")).toBe(false)
  })

  test("20. Settled ses_fsub with compacted human follow-up in stamp.folded resumes on a fresh session/new delivering the folded input", async () => {
    const parentID = "ses_parent_folded_resume"
    const digest = foreignChildDigest(parentID, "foreign-folded-old", "call-folded-1")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)
    const store = makeStore()
    store.map.set(`bindings/${childID}`, {
      version: 1,
      harness: "devin",
      childSessionID: childID,
      foreignSessionID: "foreign-folded-old",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      consumedInputs: [promptId],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        foreignSessionId: "foreign-folded-old",
        toolCallId: "call-folded-1",
        status: "idle",
        replayPromptId: promptId,
      },
    })

    const counts = { newSessions: 0, prompts: 0 }
    const sentPrompts: string[] = []
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      sessionParentage: async () => ({ kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: "foreign-folded-new",
        modelId: "swe-2",
        modelName: "SWE-2",
        counts,
        onTurn: async (_emit, _sid, promptText) => {
          sentPrompts.push(promptText)
        },
      }),
    })
    cleanups.push(() => driver.close())

    const parts = await collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Original task",
        folded: [{ id: "msg_u2", text: "follow up" }],
        history: [{ id: "msg_cmp1", kind: "compaction", text: "Prior work summary" }],
      }))).stream,
    )

    expect(parts.at(-1)?.type).toBe("finish")
    expect(counts).toEqual({ newSessions: 1, prompts: 1 })
    expect(sentPrompts[0]).toContain("follow up")
    const rebound = readSessionBindingDocument(store.map.get(`bindings/${childID}`))
    expect(rebound.kind === "ok" && rebound.binding.kind === "owned-trajectory" && !("foreignExecuted" in rebound.binding)).toBe(true)
    expect(rebound.kind === "ok" && rebound.binding.foreignSessionID === "foreign-folded-new").toBe(true)
  })

  test("21. Unrestricted build parent never overrides stricter internalAgent deny/ask restrictions on created ses_fsub children", async () => {
    const dir = await makeTempDir("reg-perm-narrow-build-")
    const storage = hostStorage()
    const parentID = "ses_build_parent"
    const createdSessions = new Map<string, { readonly id: string; readonly parentID: string; readonly permissions?: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }[] }>()
    const host = pluginHostDouble({
      storage,
      directory: dir,
      agentGet: async ({ agentID }) => {
        if (agentID === devinProfile.internalAgent) {
          return {
            data: {
              id: agentID,
              permissions: [
                { action: "*", resource: "*", effect: "allow" as const },
                { action: "edit", resource: "*", effect: "deny" as const },
                { action: "shell", resource: "*", effect: "ask" as const },
              ],
            },
          }
        }
        return {
          data: {
            id: agentID,
            permissions: [{ action: "*", resource: "*", effect: "allow" as const }],
          },
        }
      },
    })
    Reflect.set(host.context.session, "get", async (input: { readonly sessionID: string }) => {
      if (input.sessionID === parentID) return { id: parentID, agent: "build", permissions: [] }
      const child = createdSessions.get(input.sessionID)
      if (child !== undefined) return child
      throw new Error(`Session not found: ${input.sessionID}`)
    })
    Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
      const permissions = Array.isArray(input["permissions"]) ? input["permissions"] : undefined
      const row = {
        id: String(input["id"]),
        parentID: String(input["parentID"]),
        ...(permissions === undefined ? {} : { permissions }),
        ...(input["metadata"] === undefined ? {} : { metadata: input["metadata"] }),
      }
      createdSessions.set(row.id, row)
      return row
    })
    Reflect.set(host.context.session, "prompt", async (input: Record<string, unknown>) => ({ id: String(input["id"] ?? "msg_p") }))

    const counts = { newSessions: 0, prompts: 0 }
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: devinProfile,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: "devin-build-parent",
        modelId: "swe-2",
        modelName: "SWE-2",
        counts,
        onTurn: async (emit, sid) => {
          if (sid === "devin-build-parent") {
            emit(
              { sessionUpdate: "tool_call", toolCallId: "build-sub", kind: "other", status: "in_progress" },
              { toolName: "run_subagent", subagentStarted: { agentId: "ag-b", title: "Scoped Child", task: "Inspect" } },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "build-sub", status: "completed" },
              { subagentCompleted: { agentId: "ag-b", success: true, summary: "Done" } },
            )
          }
        },
      }),
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const parentParts = await collectStream((await reg.driver.doStream(primaryCall(devinProfile.provider, parentID, "run under build", "swe-2"))).stream)
    expect(parentParts.at(-1)?.type).toBe("finish")

    const digest = foreignChildDigest(parentID, "devin-build-parent", "build-sub")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)

    const created = createdSessions.get(childID)
    expect(created).toBeDefined()
    expect(created?.permissions).toBeUndefined()

    const scope = await makeRoleScopePort(host.context)({ sessionID: childID, agentID: devinProfile.internalAgent })
    expect(scope.kind).toBe("resolved")
    if (scope.kind === "resolved") {
      expect(scopeRuleEffect(scope.rules, "edit", "*")).toBe("deny")
      expect(scopeRuleEffect(scope.rules, "shell", "*")).toBe("ask")
      expect(scopeRuleEffect(scope.rules, "read", "*")).toBe("allow")
    }

    // Resuming without coverage for internalAgent's edit/shell restrictions must refuse fail-closed!
    const resumeParts = await collectStream(
      (await reg.driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Inspect",
        extraRows: [{ id: "msg_followup_b", kind: "user", text: "Try edit" }],
        history: [
          { id: promptId, kind: "user", text: "Inspect" },
          { id: "msg_a_b", kind: "assistant", text: "Done" },
          { id: "msg_followup_b", kind: "user", text: "Try edit" },
        ],
      }))).stream,
    )
    const errPart = resumeParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(errPart).toBeDefined()
    expect(String(errPart?.error)).toContain("edit")
    expect(String(errPart?.error)).toContain("shell")
    expect(counts.newSessions).toBe(1)
  })

  test("22. Allowlist-only and empty parent agents preserve implicit default-ask on created ses_fsub children without widening on foreignResume", async () => {
    for (const variant of [
      {
        name: "allowlist",
        parentRules: [{ action: "read", resource: "*", effect: "allow" as const }],
        childRules: [
          { action: "*", resource: "*", effect: "allow" as const },
          { action: "read", resource: "*.env", effect: "deny" as const },
        ],
        expectRead: "allow" as const,
        expectReadEnv: "deny" as const,
      },
      {
        name: "empty",
        parentRules: [] as const,
        childRules: [{ action: "*", resource: "*", effect: "allow" as const }],
        expectRead: "ask" as const,
        expectReadEnv: "ask" as const,
      },
    ]) {
      const dir = await makeTempDir(`reg-perm-default-ask-${variant.name}-`)
      const storage = hostStorage()
      const parentID = `ses_parent_${variant.name}`
      const createdSessions = new Map<string, { readonly id: string; readonly parentID: string; readonly permissions?: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }[] }>()
      const host = pluginHostDouble({
        storage,
        directory: dir,
        agentGet: async ({ agentID }) => {
          if (agentID === "scoped-parent") {
            return { data: { id: "scoped-parent", permissions: [...variant.parentRules] } }
          }
          if (agentID === devinProfile.internalAgent) {
            return { data: { id: agentID, permissions: [...variant.childRules] } }
          }
          return { data: { id: agentID, permissions: [{ action: "*", resource: "*", effect: "allow" as const }] } }
        },
      })
      Reflect.set(host.context.session, "get", async (input: { readonly sessionID: string }) => {
        if (input.sessionID === parentID) return { id: parentID, agent: "scoped-parent", permissions: [] }
        const child = createdSessions.get(input.sessionID)
        if (child !== undefined) return child
        throw new Error(`Session not found: ${input.sessionID}`)
      })
      Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
        const permissions = Array.isArray(input["permissions"]) ? input["permissions"] : undefined
        const row = {
          id: String(input["id"]),
          parentID: String(input["parentID"]),
          ...(permissions === undefined ? {} : { permissions }),
          ...(input["metadata"] === undefined ? {} : { metadata: input["metadata"] }),
        }
        createdSessions.set(row.id, row)
        return row
      })
      Reflect.set(host.context.session, "prompt", async (input: Record<string, unknown>) => ({ id: String(input["id"] ?? "msg_p") }))

      const counts = { newSessions: 0, prompts: 0 }
      const reg = await registerHarnessDelegation({
        ctx: host.context,
        pluginId: "test-plugin",
        profile: devinProfile,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: makeMockOpenSession({
          sessionId: `devin-${variant.name}-parent`,
          modelId: "swe-2",
          modelName: "SWE-2",
          counts,
          onTurn: async (emit, sid) => {
            if (sid === `devin-${variant.name}-parent`) {
              emit(
                { sessionUpdate: "tool_call", toolCallId: `sub-${variant.name}`, kind: "other", status: "in_progress" },
                { toolName: "run_subagent", subagentStarted: { agentId: `ag-${variant.name}`, title: "Scout", task: "Inspect" } },
              )
              emit(
                { sessionUpdate: "tool_call_update", toolCallId: `sub-${variant.name}`, status: "completed" },
                { subagentCompleted: { agentId: `ag-${variant.name}`, success: true, summary: "Done" } },
              )
            }
          },
        }),
      })
      cleanups.push(async () => {
        await reg.driver.close()
        for (const d of reg.disposables) await d.dispose()
      })

      const parentParts = await collectStream((await reg.driver.doStream(primaryCall(devinProfile.provider, parentID, "run", "swe-2"))).stream)
      expect(parentParts.at(-1)?.type).toBe("finish")

      const digest = foreignChildDigest(parentID, `devin-${variant.name}-parent`, `sub-${variant.name}`)
      const childID = foreignChildSessionID(digest)
      const promptId = foreignChildPromptID(digest)

      const scope = await makeRoleScopePort(host.context)({ sessionID: childID, agentID: devinProfile.internalAgent })
      expect(scope.kind).toBe("resolved")
      if (scope.kind === "resolved") {
        expect(scopeRuleEffect(scope.rules, "edit", "*")).toBe("ask")
        expect(scopeRuleEffect(scope.rules, "shell", "*")).toBe("ask")
        expect(scopeRuleEffect(scope.rules, "webfetch", "*")).toBe("ask")
        expect(scopeRuleEffect(scope.rules, "read", "src/a.ts")).toBe(variant.expectRead)
        expect(scopeRuleEffect(scope.rules, "read", "secret.env")).toBe(variant.expectReadEnv)
      }

      // Resuming child without coverage must refuse fail-closed (never widen default-ask to allow!).
      const resumeParts = await collectStream(
        (await reg.driver.doStream(replayCall({
          provider: devinProfile.provider,
          sessionID: childID,
          agent: devinProfile.internalAgent,
          promptId,
          promptText: "Inspect",
          extraRows: [{ id: `msg_follow_${variant.name}`, kind: "user", text: "Edit file" }],
          history: [
            { id: promptId, kind: "user", text: "Inspect" },
            { id: `msg_a_${variant.name}`, kind: "assistant", text: "Done" },
            { id: `msg_follow_${variant.name}`, kind: "user", text: "Edit file" },
          ],
        }))).stream,
      )
      expect(resumeParts.some((p) => p.type === "error")).toBe(true)
      expect(counts.newSessions).toBe(1)
    }
  })

  test("23. Legacy recorded-only foreignExecuted binding (no replayPromptId) returns foreign-executed-idle with zero session/new when woken without independent deliverable inputs", async () => {
    const parentID = "ses_parent_legacy_rec"
    const childID = foreignChildSessionID(foreignChildDigest(parentID, "foreign-legacy-rec", "call-legacy-rec"))
    const store = makeStore()
    store.map.set(`bindings/${childID}`, {
      version: 1,
      harness: "devin",
      childSessionID: childID,
      foreignSessionID: "foreign-legacy-rec",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      consumedInputs: [],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        foreignSessionId: "foreign-legacy-rec",
        toolCallId: "call-legacy-rec",
        status: "idle",
        recorded: ["msg_legacy_out_1"],
      },
    })

    const counts = { newSessions: 0, prompts: 0 }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      sessionParentage: async () => ({ kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: "foreign-ghost-should-not-start",
        modelId: "swe-2",
        modelName: "SWE-2",
        counts,
      }),
    })
    cleanups.push(() => driver.close())

    const stamp = consumedStamp({
      rows: [{ id: "msg_restart_legacy", kind: "other", text: "Session restarted" }],
      role: { agent: devinProfile.internalAgent, system: "You are a delegate.", updates: [] },
      history: [{ id: "msg_legacy_a1", kind: "assistant", text: "Legacy synthetic output" }],
    })
    const parts = await collectStream(
      (await driver.doStream({
        prompt: [
          { role: "system", content: "You are a delegate." },
          { role: "user", content: [{ type: "text", text: "Session restarted" }] },
        ],
        headers: {
          "x-opencode-session-id": childID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: {
          [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: asJsonValue(stamp) },
        },
      })).stream,
    )

    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.type === "finish" ? finish.finishReason.raw : undefined).toBe("foreign-executed-idle")
    expect(counts).toEqual({ newSessions: 0, prompts: 0 })
  })

  test("24. Concurrent settle-vs-resume race adopts KV status transitioned to idle before persistBinding runs without spurious foreign-subagent-stranded", async () => {
    const parentID = "ses_parent_settle_vs_resume"
    const digest = foreignChildDigest(parentID, "foreign-svr-old", "call-svr-1")
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)
    const baseStore = makeStore()
    const key = `bindings/${childID}`
    baseStore.map.set(key, {
      version: 1,
      harness: "devin",
      childSessionID: childID,
      foreignSessionID: "foreign-svr-old",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      consumedInputs: [promptId],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        foreignSessionId: "foreign-svr-old",
        toolCallId: "call-svr-1",
        status: "running",
        replayPromptId: promptId,
      },
    })

    // Simulate settleChild's persistStatus committing status:"idle" right after recoverBinding
    // reads the stale "running" snapshot and right before verifyConsumedInputs runs persistBinding!
    let reads = 0
    const store: NativeDelegationStore = {
      get: async (k) => {
        const value = await baseStore.get(k)
        if (k === key) {
          reads += 1
          if (reads === 1) {
            baseStore.map.set(key, {
              version: 1,
              harness: "devin",
              childSessionID: childID,
              foreignSessionID: "foreign-svr-old",
              turn: 0,
              phase: "bound",
              digest: "",
              foreignAck: null,
              consumedInputs: [promptId],
              foreignExecuted: true,
              foreignSubagent: {
                parentSessionID: parentID,
                foreignSessionId: "foreign-svr-old",
                toolCallId: "call-svr-1",
                status: "idle",
                replayPromptId: promptId,
              },
            })
          }
        }
        return value
      },
      set: (k, v) => baseStore.set(k, v),
      remove: (k) => baseStore.remove(k),
    }

    const journal: Array<Record<string, unknown>> = []
    const counts = { newSessions: 0, prompts: 0 }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: store,
      bridgeJournal: (entry) => journal.push(entry),
      sessionParentage: async () => ({ kind: "child", parentID }),
      roleScope: async ({ agentID }) => unrestrictedScope(agentID),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeMockOpenSession({
        sessionId: "foreign-svr-fresh",
        modelId: "swe-2",
        modelName: "SWE-2",
        counts,
      }),
    })
    cleanups.push(() => driver.close())

    const parts = await collectStream(
      (await driver.doStream(replayCall({
        provider: devinProfile.provider,
        sessionID: childID,
        agent: devinProfile.internalAgent,
        promptId,
        promptText: "Original task",
        extraRows: [{ id: "msg_human_svr", kind: "user", text: "Follow up after settle" }],
        history: [
          { id: promptId, kind: "user", text: "Original task" },
          { id: "msg_a_svr", kind: "assistant", text: "Finished." },
          { id: "msg_human_svr", kind: "user", text: "Follow up after settle" },
        ],
      }))).stream,
    )

    const errPart = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
    expect(errPart?.error).toBeUndefined()
    expect(parts.at(-1)?.type).toBe("finish")
    expect(counts).toEqual({ newSessions: 1, prompts: 1 })
    expect(journal.some((e) => e.event === "foreign-subagent-stranded")).toBe(false)
    const rebound = readSessionBindingDocument(baseStore.map.get(key))
    expect(rebound.kind === "ok" && rebound.binding.kind === "owned-trajectory" && !("foreignExecuted" in rebound.binding)).toBe(true)
    expect(rebound.kind === "ok" && rebound.binding.foreignSessionID === "foreign-svr-fresh").toBe(true)
  })

  test("25. Sound monotonic child permission narrowing holds across wildcard overlap, inclusion, and preservation cases", async () => {
    type Effect = NativePermissionRule["effect"]
    type Scenario = {
      readonly name: string
      readonly parentRules: readonly NativePermissionRule[]
      readonly childRules: readonly NativePermissionRule[]
      readonly checks: readonly { readonly action: string; readonly resource: string; readonly expected: Effect }[]
    }
    const scenarios: readonly Scenario[] = [
      {
        name: "ce1-parent-read-ask-vs-child-env-deny",
        parentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "ask" },
        ],
        childRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "*", resource: "*.env", effect: "deny" },
        ],
        checks: [
          { action: "read", resource: "secret.env", expected: "deny" },
          { action: "read", resource: "src/a.ts", expected: "ask" },
        ],
      },
      {
        name: "ce2a-parent-docs-allow-vs-child-edit-env-deny",
        parentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "edit", resource: "docs/*", effect: "allow" },
        ],
        childRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*.env", effect: "deny" },
        ],
        checks: [
          { action: "edit", resource: "docs/prod.env", expected: "deny" },
          { action: "edit", resource: "docs/readme.md", expected: "allow" },
          { action: "edit", resource: "src/a.ts", expected: "deny" },
        ],
      },
      {
        name: "ce2b-parent-docs-allow-vs-child-star-env-deny",
        parentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "edit", resource: "docs/*", effect: "allow" },
        ],
        childRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "*", resource: "*.env", effect: "deny" },
        ],
        checks: [
          { action: "edit", resource: "docs/prod.env", expected: "deny" },
          { action: "edit", resource: "docs/readme.md", expected: "allow" },
          { action: "edit", resource: "src/a.ts", expected: "deny" },
        ],
      },
      {
        name: "ce3-parent-read-allowlist-vs-child-env-ask",
        parentRules: [{ action: "read", resource: "*", effect: "allow" }],
        childRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "*", resource: "*.env", effect: "ask" },
        ],
        checks: [
          { action: "read", resource: "secret.env", expected: "ask" },
          { action: "read", resource: "src/a.ts", expected: "allow" },
          { action: "edit", resource: "src/a.ts", expected: "ask" },
        ],
      },
      {
        name: "ce4-parent-force-deny-vs-child-git-push-ask",
        parentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "ask" },
          { action: "shell", resource: "git *", effect: "allow" },
          { action: "shell", resource: "*--force*", effect: "deny" },
        ],
        childRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "git push*", effect: "ask" },
        ],
        checks: [
          { action: "shell", resource: "git push --force", expected: "deny" },
          { action: "shell", resource: "git push origin main", expected: "ask" },
          { action: "shell", resource: "git status", expected: "allow" },
        ],
      },
      {
        name: "ce5-parent-star-vs-child-question-mark-inclusion",
        parentRules: [{ action: "read", resource: "src/*", effect: "allow" }],
        childRules: [{ action: "read", resource: "src/?", effect: "allow" }],
        checks: [{ action: "read", resource: "src/secret.ts", expected: "ask" }],
      },
      {
        name: "preserve-plan-docs-allow-with-narrower-child-drafts-ask",
        parentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "edit", resource: "docs/*", effect: "allow" },
        ],
        childRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "docs/drafts/*", effect: "ask" },
        ],
        checks: [
          { action: "edit", resource: "docs/readme.md", expected: "allow" },
          { action: "edit", resource: "docs/drafts/a.md", expected: "ask" },
          { action: "edit", resource: "src/a.ts", expected: "deny" },
        ],
      },
    ]

    for (const scenario of scenarios) {
      const dir = await makeTempDir(`reg-perm-sound-${scenario.name}-`)
      const storage = hostStorage()
      const parentID = `ses_parent_${scenario.name}`
      const createdSessions = new Map<string, { readonly id: string; readonly parentID: string; readonly permissions?: readonly NativePermissionRule[] }>()
      const host = pluginHostDouble({
        storage,
        directory: dir,
        agentGet: async ({ agentID }) => {
          if (agentID === "scoped-parent") {
            return { data: { id: "scoped-parent", permissions: [...scenario.parentRules] } }
          }
          if (agentID === devinProfile.internalAgent) {
            return { data: { id: agentID, permissions: [...scenario.childRules] } }
          }
          return { data: { id: agentID, permissions: [{ action: "*", resource: "*", effect: "allow" }] } }
        },
      })
      Reflect.set(host.context.session, "get", async (input: { readonly sessionID: string }) => {
        if (input.sessionID === parentID) return { id: parentID, agent: "scoped-parent", permissions: [] }
        const child = createdSessions.get(input.sessionID)
        if (child !== undefined) return child
        throw new Error(`Session not found: ${input.sessionID}`)
      })
      Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
        const permissions = Array.isArray(input["permissions"]) ? input["permissions"] : undefined
        const row = {
          id: String(input["id"]),
          parentID: String(input["parentID"]),
          ...(permissions === undefined ? {} : { permissions }),
          ...(input["metadata"] === undefined ? {} : { metadata: input["metadata"] }),
        }
        createdSessions.set(row.id, row)
        return row
      })
      Reflect.set(host.context.session, "prompt", async (input: Record<string, unknown>) => ({ id: String(input["id"] ?? "msg_p") }))

      const foreignID = `devin-${scenario.name}`
      const toolCallId = `sub-${scenario.name}`
      const reg = await registerHarnessDelegation({
        ctx: host.context,
        pluginId: "test-plugin",
        profile: devinProfile,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: makeMockOpenSession({
          sessionId: foreignID,
          modelId: "swe-2",
          modelName: "SWE-2",
          onTurn: async (emit, sid) => {
            if (sid === foreignID) {
              emit(
                { sessionUpdate: "tool_call", toolCallId, kind: "other", status: "in_progress" },
                { toolName: "run_subagent", subagentStarted: { agentId: `ag-${scenario.name}`, title: "Scout", task: "Inspect" } },
              )
              emit(
                { sessionUpdate: "tool_call_update", toolCallId, status: "completed" },
                { subagentCompleted: { agentId: `ag-${scenario.name}`, success: true, summary: "Done" } },
              )
            }
          },
        }),
      })
      cleanups.push(async () => {
        await reg.driver.close()
        for (const d of reg.disposables) await d.dispose()
      })

      const parentParts = await collectStream((await reg.driver.doStream(primaryCall(devinProfile.provider, parentID, "run", "swe-2"))).stream)
      expect(parentParts.at(-1)?.type).toBe("finish")

      const childID = foreignChildSessionID(foreignChildDigest(parentID, foreignID, toolCallId))
      const scope = await makeRoleScopePort(host.context)({ sessionID: childID, agentID: devinProfile.internalAgent })
      expect(scope.kind).toBe("resolved")
      if (scope.kind === "resolved") {
        for (const check of scenario.checks) {
          expect(scopeRuleEffect(scope.rules, check.action, check.resource), `${scenario.name}: (${check.action}, ${check.resource})`).toBe(check.expected)
        }
      }
    }
  })

  test("26. Cancelling stream after admitStream rejects before pull() clears activeStreams, restores driver.isIdle(), and closes cleanly", async () => {
    let quiescentCalls = 0
    const failingStore: NativeDelegationStore = {
      get: async () => { throw new Error("kv read boom") },
      set: async () => {},
      remove: async () => {},
    }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: failingStore,
      onQuiescent: () => { quiescentCalls += 1 },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => driver.close())

    const { stream } = await driver.doStream({
      prompt: [],
      headers: {
        "x-opencode-session-id": "ses_admit_err_cancel",
        [NATIVE_DELEGATION_KIND_HEADER]: "compaction",
      },
    })

    // Wait a tick so admitStream rejects and arms hasAdmitError without pull() ever running.
    await Bun.sleep(20)
    expect(driver.isIdle()).toBe(false)

    await stream.cancel()
    expect(driver.isIdle()).toBe(true)
    expect(quiescentCalls).toBeGreaterThanOrEqual(1)

    await driver.close()
  })
})
