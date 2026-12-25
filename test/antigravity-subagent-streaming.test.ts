import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { foreignToolUpdate, type ForeignToolUpdate, type SessionUpdate, type UpdateMeta } from "../src/acp"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { MAX_TRANSCRIPT_CHUNK_BYTES, readAntigravityTranscriptChunk } from "../src/harnesses/antigravity/child-disk"
import { createAntigravityChildWatcher } from "../src/harnesses/antigravity/child-work"
import {
  createForeignSubagentReplayRegistry,
} from "../src/opencode/foreign-subagent-replay"
import { consumedStamp, NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { createNativeObservations } from "../src/opencode/native-observations"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import {
  createForeignSubagentTracker,
  foreignChildDigest,
  foreignChildSessionID,
  type ForeignSubagentBindingMutation,
  type ForeignSubagentBindingRead,
  type NativeForeignChildrenPort,
} from "../src/opencode/native-subagent-children"
import type { SessionBinding } from "../src/opencode/provider-types"
import { simulatedNativeIds } from "./support/native-inputs"

const tempDirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => {})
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

const readRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined

const parseJsonRecord = (raw: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(raw)
  const record = readRecord(parsed)
  if (record === undefined) throw new Error(`expected JSON object, got: ${raw}`)
  return record
}

const makeHarness = (
  _profile: typeof antigravityProfile | typeof devinProfile,
  envOverrides?: Record<string, string>,
  opts?: { readonly autoAttach?: boolean },
) => {
  const storage = new Map<string, SessionBinding>()
  const created: Array<{
    readonly id: string
    readonly parentID: string
    readonly title?: string
    readonly agent?: string
    readonly metadata?: Record<string, unknown>
  }> = []
  const prompts: Array<{
    readonly sessionID: string
    readonly id?: string
    readonly text: string
    readonly metadata?: Record<string, unknown>
    readonly delivery?: "steer" | "queue"
    readonly resume?: boolean
  }> = []
  const journal: Array<Record<string, unknown>> = []
  const replay = createForeignSubagentReplayRegistry()
  const partsByChild = new Map<string, LanguageModelV3StreamPart[]>()
  const settledByChild = new Map<string, { readonly state: "completed" | "error" | "cancelled"; readonly text: string }>()
  const pumpPromises: Promise<void>[] = []

  const attachChild = (sessionID: string): void => {
    const channel = replay.get(sessionID)
    if (channel === undefined || channel.hasAttached()) return
    const parts: LanguageModelV3StreamPart[] = []
    partsByChild.set(sessionID, parts)
    replay.markAttached(sessionID)
    const stream = channel.attach(new AbortController().signal, {
      onDrained: () => {
        replay.markDrained(sessionID)
      },
    })
    const pump = (async () => {
      const reader = stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
      const errPart = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
      const finishPart = parts.find((p) => p.type === "finish")
      if (errPart !== undefined) {
        const message = errPart.error instanceof Error ? errPart.error.message : String(errPart.error)
        settledByChild.set(sessionID, {
          state: message.startsWith("Foreign subagent cancelled") ? "cancelled" : "error",
          text: message,
        })
      } else if (finishPart !== undefined) {
        settledByChild.set(sessionID, {
          state: "completed",
          text: parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join(""),
        })
      }
    })()
    pumpPromises.push(pump)
  }

  const port: NativeForeignChildrenPort = {
    create: async (input) => {
      const metadata = input.metadata === undefined ? undefined : { ...input.metadata }
      created.push({
        id: input.id,
        parentID: input.parentID,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(metadata === undefined ? {} : { metadata }),
      })
      return { id: input.id, parentID: input.parentID, ...(metadata === undefined ? {} : { metadata }) }
    },
    prompt: async (input) => {
      const metadata = input.metadata === undefined ? undefined : { ...input.metadata }
      prompts.push({
        sessionID: input.sessionID,
        ...(input.id === undefined ? {} : { id: input.id }),
        text: input.text,
        ...(metadata === undefined ? {} : { metadata }),
        ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
        ...(input.resume === undefined ? {} : { resume: input.resume }),
      })
      if (opts?.autoAttach !== false) attachChild(input.sessionID)
    },
  }
  const read = (raw: unknown): ForeignSubagentBindingRead => readSessionBindingDocument(raw)
  const persist = async (key: string, mutation: ForeignSubagentBindingMutation): Promise<void> => {
    const next = mutation(read(storage.get(key)))
    if (next !== undefined) storage.set(key, next)
  }
  const baseEnv = resolveCrossOsEnv()
  const env = envOverrides === undefined ? baseEnv : { ...baseEnv, env: { ...baseEnv.env, ...envOverrides } }
  const partsOf = (sessionID: string): readonly LanguageModelV3StreamPart[] => partsByChild.get(sessionID) ?? []
  const drainPumps = async (): Promise<void> => {
    await Promise.all(pumpPromises)
  }
  return { storage, created, prompts, journal, replay, partsByChild, settledByChild, partsOf, drainPumps, port, read, persist, env }
}

const writeJson = async (filePath: string, value: unknown): Promise<void> => {
  await mkdir(join(filePath, ".."), { recursive: true })
  await writeFile(filePath, JSON.stringify(value), "utf8")
}

const writeLines = async (filePath: string, lines: readonly unknown[]): Promise<void> => {
  await mkdir(join(filePath, ".."), { recursive: true })
  await writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8")
}

const waitUntil = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(15)
  }
  throw new Error("timed out waiting for expected subagent state")
}

describe("Antigravity 1.5.22 detached subagent streaming and child tool schema bridging", () => {
  test("correlates 4 parallel invoke_subagent calls via antigravity-cli disk proof, streams child thinking & mapped tool actions, and settles all 4 terminal modes", async () => {
    const geminiHome = await makeTempDir("agy-subagent-uat-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "87134ccb-9252-494e-ad11-4cdc94f1f5af"
    const owner = "ses_main_uat"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })
    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 20,
      detachedChildWatcher: createAntigravityChildWatcher,
    })

    const specs = [
      { callId: "call_std_1", childId: "d9062808-fc1a-4e65-b9f1-6c7a64397d81", role: "Standards Code Reviewer", typeName: "reviewer", prompt: "Audit standards" },
      { callId: "call_spec_2", childId: "a0d2d3d4-a20a-4cc6-8a25-b7c648b715d4", role: "Spec Compliance Reviewer", typeName: "reviewer", prompt: "Audit spec" },
      { callId: "call_res_3", childId: "52b81de7-2ffb-4604-9830-f5cfcb019347", role: "Promotion & Bridge Researcher", typeName: "researcher", prompt: "Check promotion" },
      { callId: "call_exec_4", childId: "c473bbf5-ad35-4c82-83ca-a4d0cc45f751", role: "Targeted Gate Verifier", typeName: "executor", prompt: "Run gates" },
    ] as const

    // 1. Wire delivers invoke_subagent tool_call + instant spawn-ack completed with NO childId / NO output.
    for (const s of specs) {
      tracker.observe(
        {
          event: "call",
          toolCallId: s.callId,
          name: "invoke_subagent",
          status: "pending",
          data: {
            kind: "other",
            title: "Run invoke_subagent",
            rawInput: { Model: "inherit", Prompt: s.prompt, Role: s.role, TypeName: s.typeName },
          },
        },
        {},
      )
      tracker.observe(
        {
          event: "update",
          toolCallId: s.callId,
          name: "invoke_subagent",
          status: "completed",
          data: { kind: "other", title: "Run invoke_subagent" },
        },
        {},
      )
    }

    // 2. Agy writes detached subagents/*.json + child inbox messages with exact toolCall.id proof.
    for (const s of specs) {
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${s.childId}.json`), {
        conversationId: s.childId,
        subagentDescriptor: { typeName: s.typeName, role: s.role },
        state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", s.childId, ".system_generated", "messages", "launch.json"), {
        id: `msg-${s.callId}`,
        sender: rootSessionId,
        recipient: s.childId,
        content: s.prompt,
        sourceMetadata: {
          tool: {
            conversationId: rootSessionId,
            toolCall: { id: s.callId, name: "invoke_subagent" },
          },
        },
      })
      // Ensure read.json is safely ignored.
      await writeJson(join(dataRoot, "brain", s.childId, ".system_generated", "messages", "read.json"), {
        [`msg-${s.callId}`]: true,
      })
    }

    // 3. Child 1 streams thinking + JSON-stringified tool_calls + GENERIC outputs (with timestamps + credentialed URL).
    const c1Transcript = join(dataRoot, "brain", specs[0].childId, ".system_generated", "logs", "transcript.jsonl")
    await writeLines(c1Transcript, [
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Checking CODING_STANDARDS.md and git diff.",
        tool_calls: [
          { name: "read_file", args: { Path: "\"/repo/CODING_STANDARDS.md\"", StartLine: "1", EndLine: "50" } },
          { name: "edit_file", args: { Path: "\"/repo/src/a.ts\"", Target: "\"old\"", Replacement: "\"new\"" } },
          { name: "run_command", args: { CommandLine: "\"git status --short\"", IsDaemon: "false", WaitMsBeforeAsync: "5000" } },
          {
            name: "update_steps",
            args: {
              steps: JSON.stringify([
                { title: "Read standards", status: "done" },
                { title: "Verify diff", status: "in_progress" },
              ]),
            },
          },
          { name: "search_web", args: { query: "\"https://alice:secret@example.com/docs?token=abc\"" } },
        ],
      },
      {
        step_index: 3,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-03T22:29:20+07:00\nCompleted At: 2026-12-03T22:29:22+07:00\nShowing lines 1-50",
      },
      {
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-03T22:29:22+07:00\nCompleted At: 2026-12-03T22:29:22+07:00\nEdited /repo/src/a.ts",
      },
      {
        step_index: 5,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-03T22:29:22+07:00\nCompleted At: 2026-12-03T22:29:23+07:00\nCommand exited with code 0.",
      },
      {
        step_index: 6,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-03T22:29:23+07:00\nCompleted At: 2026-12-03T22:29:23+07:00\n",
      },
      {
        step_index: 7,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-03T22:29:23+07:00\nCompleted At: 2026-12-03T22:29:24+07:00\nSearch ok",
      },
    ])

    // Child 2 writes assistant response in transcript.
    await writeLines(join(dataRoot, "brain", specs[1].childId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Spec check passed with 0 gaps." },
    ])

    // Child 4 cancels mid-step in transcript (like real live cancel in UAT).
    await writeLines(join(dataRoot, "brain", specs[3].childId, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 2, type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Stopping on user cancel." },
    ])

    await waitUntil(() => h.created.length === 4)
    await tracker.drain()

    // Every ses_fsub... child title starts with input.description so OpenCode taskSession links them!
    for (const s of specs) {
      const expectedChildId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, s.callId))
      const createdRow = h.created.find((c) => c.id === expectedChildId)
      expect(createdRow).toBeDefined()
      expect(createdRow?.parentID).toBe(owner)
      expect(createdRow?.title).toBe(`${s.role} (${s.typeName})`)
      expect(createdRow?.title?.startsWith(s.role)).toBe(true)
    }

    const c1SessionId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, specs[0].callId))
    const c2SessionId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, specs[1].callId))
    const c3SessionId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, specs[2].callId))
    const c4SessionId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, specs[3].callId))
    await waitUntil(() => h.partsOf(c1SessionId).filter((p) => p.type === "tool-result").length >= 5)
    await tracker.drain()

    const c1Parts = h.partsOf(c1SessionId)
    const c1Reasoning = c1Parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")
    const c1ToolCalls = c1Parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call")
    const c1ToolResults = c1Parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> => p.type === "tool-result")
    const c1Serialized = JSON.stringify(c1Parts)
    expect(c1Reasoning).toBe("Checking CODING_STANDARDS.md and git diff.")
    expect(c1ToolCalls).toHaveLength(5)
    expect(c1ToolCalls.every((tc) => tc.providerExecuted === true)).toBe(true)
    expect(c1Serialized).toContain("/repo/CODING_STANDARDS.md")
    expect(c1Serialized).toContain("Showing lines 1-50")
    expect(c1Serialized).not.toContain("Created At:")
    expect(c1Serialized).toContain("/repo/src/a.ts")
    expect(c1Serialized).toContain("git status --short")
    expect(c1Serialized).toContain("Read standards")
    expect(c1Serialized).toContain("https://example.com/docs?token=REDACTED")
    expect(c1Serialized).not.toContain("alice:secret")
    expect(c1Serialized).not.toContain("token=abc")
    expect(c1ToolResults.every((tr) => tr.isError === false)).toBe(true)

    // 4. Non-terminal progress (direct message / idle notice) never settles children; explicit terminal proof does.
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "reply-1.json"), {
      sender: specs[0].childId,
      recipient: rootSessionId,
      content: "PASS: 0 standards blockers.",
    })
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "idle-2.json"), {
      sender: "system",
      recipient: rootSessionId,
      content: "Subagent went idle",
      sourceMetadata: { conversationId: specs[1].childId },
    })
    await waitUntil(() =>
      h.partsOf(c1SessionId).some((p) => p.type === "text-delta" && p.delta.includes("PASS: 0 standards blockers.")) &&
      h.partsOf(c2SessionId).some((p) => p.type === "text-delta" && p.delta.includes("Subagent went idle")),
    )
    expect(h.settledByChild.has(c1SessionId)).toBe(false)
    expect(h.settledByChild.has(c2SessionId)).toBe(false)

    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${specs[0].childId}.json`), {
      conversationId: specs[0].childId,
      subagentDescriptor: { typeName: specs[0].typeName, role: specs[0].role },
      state: "SUBAGENT_STATE_COMPLETED",
    })
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${specs[1].childId}.json`), {
      conversationId: specs[1].childId,
      subagentDescriptor: { typeName: specs[1].typeName, role: specs[1].role },
      state: "SUBAGENT_STATE_COMPLETED",
    })
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${specs[2].childId}.json`), {
      conversationId: specs[2].childId,
      subagentDescriptor: { typeName: specs[2].typeName, role: specs[2].role },
      state: "SUBAGENT_STATE_KILLED",
    })

    await waitUntil(() => h.settledByChild.size === 4)
    await tracker.drain()

    expect(h.settledByChild.get(c1SessionId)).toMatchObject({ state: "completed", text: expect.stringContaining("PASS: 0 standards blockers.") })
    expect(h.settledByChild.get(c2SessionId)).toMatchObject({ state: "completed", text: expect.stringContaining("Spec check passed with 0 gaps.") })
    expect(h.settledByChild.get(c3SessionId)?.state).toBe("cancelled")
    expect(h.settledByChild.get(c4SessionId)?.state).toBe("cancelled")

    await tracker.release()
    await h.drainPumps()
    expect(h.replay.hasPendingOrActive()).toBe(false)
  })

  test("correlates multi-worker swarm under antigravity-acp fallback root into distinct ses_fsub children", async () => {
    const geminiHome = await makeTempDir("agy-swarm-")
    const dataRoot = join(geminiHome, "antigravity-acp")
    const rootSessionId = "root-swarm-1"
    const owner = "ses_swarm_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })
    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 20,
      detachedChildWatcher: createAntigravityChildWatcher,
    })

    tracker.observe(
      {
        event: "call",
        toolCallId: "call_swarm_batch",
        name: "swarm",
        status: "pending",
        data: { kind: "other", rawInput: { action: "add", n: 2 } },
      },
      {},
    )
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "swarm", "members.json"), {
      members: {
        coordinator: { conversation_id: rootSessionId, role: "coordinator" },
        "worker-a": { conversation_id: "swarm-child-a", role: "reviewer", killed: false },
        "worker-b": { conversation_id: "swarm-child-b", role: "executor", killed: false },
      },
    })
    for (const childId of ["swarm-child-a", "swarm-child-b"]) {
      await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
        sender: rootSessionId,
        content: `Task for ${childId}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_swarm_batch", name: "swarm" } } },
      })
    }

    await waitUntil(() => h.created.length === 2)
    await tracker.drain()
    expect(new Set(h.created.map((c) => c.id)).size).toBe(2)
    expect(h.created.map((c) => c.title).sort()).toEqual(["worker-a (reviewer)", "worker-b (executor)"])

    // Mark both workers finished via swarm roster.
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "swarm", "members.json"), {
      members: {
        "worker-a": { conversation_id: "swarm-child-a", role: "reviewer", desired_state: "STOPPED" },
        "worker-b": { conversation_id: "swarm-child-b", role: "executor", killed: true },
      },
    })
    await waitUntil(() => h.settledByChild.size === 2)
    await tracker.drain()
    expect([...h.settledByChild.values()].map((r) => r.state).sort()).toEqual([
      "cancelled",
      "completed",
    ])
    // Even while multi-child swarm stays in pending grace window, turn-end heldOutcome reports real terminal state (not running).
    const swarmHeld = tracker.heldOutcome?.("call_swarm_batch", false)
    expect(swarmHeld?.state).toBe("cancelled")
    expect(swarmHeld?.output).not.toContain("running in background")
    expect(swarmHeld?.childSessionIDs.length).toBe(2)
    await tracker.release()
  })

  test("REQ-HM-10 & symlink safety: creates zero children without disk proof and refuses symlinked inboxes escaping GEMINI_HOME", async () => {
    const geminiHome = await makeTempDir("agy-symlink-")
    const outsideDir = await makeTempDir("agy-outside-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-sec-1"
    const childId = "child-symlink-1"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })
    const tracker = createForeignSubagentTracker("ses_sec", rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })

    // Plant valid subagent file but symlink the child's inbox to an outside directory.
    await writeJson(join(outsideDir, "launch.json"), {
      sender: rootSessionId,
      content: "Escaped prompt",
      sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_sec_1", name: "invoke_subagent" } } },
    })
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
      conversationId: childId,
      state: "SUBAGENT_STATE_ALIVE",
    })
    await mkdir(join(dataRoot, "brain", childId, ".system_generated"), { recursive: true })
    await symlink(outsideDir, join(dataRoot, "brain", childId, ".system_generated", "messages"))

    tracker.observe(
      {
        event: "call",
        toolCallId: "call_sec_1",
        name: "invoke_subagent",
        status: "pending",
        data: { kind: "other", rawInput: { Role: "Spy", Prompt: "Nope" } },
      },
      {},
    )
    tracker.observe(
      {
        event: "call",
        toolCallId: "call_bare_unbacked",
        name: "invoke_subagent",
        status: "pending",
        data: { kind: "other", rawInput: { Role: "Ghost", Prompt: "No disk files" } },
      },
      {},
    )
    tracker.flush()
    await tracker.drain()
    expect(h.created).toEqual([])
    await tracker.release()
  })

  test("Devin correlated child tools bridge dialect schemas (cmd, path+line range, diff blocks) when title is absent or generic while preserving specific titles", async () => {
    const h = makeHarness(devinProfile)
    const tracker = createForeignSubagentTracker("ses_devin_parent", "devin-foreign-1", {
      port: h.port,
      profile: devinProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
    })

    tracker.observe(
      { event: "call", toolCallId: "devin-sub-1", name: "run_subagent", status: "running", data: { kind: "other" } },
      { subagentStarted: { agentId: "devin-child-1", title: "Inspector", task: "Check repo" } },
    )
    const childUpdates: readonly ForeignToolUpdate[] = [
      // 1. Generic title "Run exec" -> should bridge cmd operand
      {
        event: "call",
        toolCallId: "d-tool-exec",
        name: "exec",
        status: "running",
        data: { subagentParent: "devin-child-1", title: "Run exec", rawInput: { cmd: "bun run typecheck" } },
      },
      {
        event: "update",
        toolCallId: "d-tool-exec",
        name: "exec",
        status: "completed",
        data: { subagentParent: "devin-child-1", rawInput: { cmd: "bun run typecheck" }, rawOutput: { output: "0 errors" } },
      },
      // 2. Absent title on read -> should bridge path + line range
      {
        event: "call",
        toolCallId: "d-tool-read",
        name: "read",
        status: "running",
        data: { subagentParent: "devin-child-1", rawInput: { path: "/repo/src/acp.ts", offset: 10, end_line: 35 } },
      },
      {
        event: "update",
        toolCallId: "d-tool-read",
        name: "read",
        status: "completed",
        data: { subagentParent: "devin-child-1", rawInput: { path: "/repo/src/acp.ts", offset: 10, end_line: 35 }, rawOutput: "ok" },
      },
      // 3. Edit with ACP diff block -> should include formatted unified diff
      {
        event: "call",
        toolCallId: "d-tool-edit",
        name: "edit",
        status: "running",
        data: { subagentParent: "devin-child-1", rawInput: { path: "/repo/src/x.ts" } },
      },
      {
        event: "update",
        toolCallId: "d-tool-edit",
        name: "edit",
        status: "completed",
        data: {
          subagentParent: "devin-child-1",
          rawInput: { path: "/repo/src/x.ts" },
          blocks: [{ type: "diff", path: "/repo/src/x.ts", oldText: "a\n", newText: "b\n" }],
        },
      },
      // 4. Specific non-generic title -> must stay verbatim
      {
        event: "call",
        toolCallId: "d-tool-specific",
        name: "grep",
        status: "running",
        data: { subagentParent: "devin-child-1", title: "Search bridge", rawInput: { query: "bridge" } },
      },
    ]
    for (const obs of childUpdates) expect(tracker.observeTool(obs)).toBe(true)
    await tracker.drain()

    const childID = foreignChildSessionID(foreignChildDigest("ses_devin_parent", "devin-foreign-1", "devin-sub-1"))
    await waitUntil(() => h.partsOf(childID).filter((p) => p.type === "tool-call").length === 4 && h.partsOf(childID).filter((p) => p.type === "tool-result").length === 3)
    const parts = h.partsOf(childID)
    const serialized = JSON.stringify(parts)
    expect(serialized).toContain("bun run typecheck")
    expect(serialized).toContain("0 errors")
    expect(serialized).toContain("/repo/src/acp.ts")
    expect(serialized).toContain("/repo/src/x.ts")
    expect(serialized).toContain("-a")
    expect(serialized).toContain("+b")
    expect(serialized).toContain("Search bridge")

    await tracker.release()
    await h.drainPumps()
  })

  test("handles GENERIC RUNNING background run_command, SYSTEM_MESSAGE completion, historical vs new broadcast force-cancel (c473bbf5 UAT pattern)", async () => {
    const geminiHome = await makeTempDir("agy-c473-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-c473-uat"
    const childId = "c473bbf5-ad35-4c82-83ca-a4d0cc45f751"
    const owner = "ses_c473_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    // Pre-existing historical force-cancel notice from a prior turn must NOT cancel new children.
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "old-cancel.json"), {
      id: "old-cancel-1",
      sender: "system",
      recipient: rootSessionId,
      content: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation.",
    })
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
      conversationId: childId,
      subagentDescriptor: { typeName: "executor", role: "Targeted Gate Verifier" },
      state: "SUBAGENT_STATE_ALIVE",
    })
    await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
      id: "msg-launch-c473",
      sender: rootSessionId,
      recipient: childId,
      content: "Run verification gates",
      sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_exec_c473", name: "invoke_subagent" } } },
    })

    const transcriptPath = join(dataRoot, "brain", childId, ".system_generated", "logs", "transcript.jsonl")
    await writeLines(transcriptPath, [
      {
        step_index: 16,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "\"bun run typecheck\"", WaitMsBeforeAsync: "500" } }],
      },
      {
        step_index: 17,
        type: "GENERIC",
        status: "RUNNING",
        content: `Created At: 2026-12-03T22:30:00+07:00\nTool is running as a background task with task id: ${childId}/task-17`,
      },
      {
        step_index: 18,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: "\"/repo/package.json\"" } }],
      },
      {
        step_index: 19,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-03T22:30:01+07:00\n{\"name\":\"hivemind\"}",
      },
    ])

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })

    tracker.observe(
      {
        event: "call",
        toolCallId: "call_exec_c473",
        name: "invoke_subagent",
        status: "pending",
        data: { kind: "other", rawInput: { Role: "Targeted Gate Verifier", TypeName: "executor", Prompt: "Run gates" } },
      },
      {},
    )

    const childSessionId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_exec_c473"))
    await waitUntil(() => h.partsOf(childSessionId).some((p) => p.type === "tool-result" && JSON.stringify(p).includes("hivemind")))
    await tracker.drain()

    // Old force-cancel notice was ignored, background run_command is NOT falsely completed, and read_file stayed FIFO-aligned.
    expect(h.settledByChild.has(childSessionId)).toBe(false)
    const midResults = h.partsOf(childSessionId).filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> => p.type === "tool-result")
    expect(midResults.some((r) => JSON.stringify(r).includes("bun run typecheck"))).toBe(false)
    expect(midResults.some((r) => JSON.stringify(r).includes("hivemind"))).toBe(true)

    // SYSTEM_MESSAGE completes task-17, then a second background task-22 starts and user force-cancels (NO CANCELED step, subagent json stays ALIVE).
    await writeLines(transcriptPath, [
      {
        step_index: 16,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "\"bun run typecheck\"", WaitMsBeforeAsync: "500" } }],
      },
      {
        step_index: 17,
        type: "GENERIC",
        status: "RUNNING",
        content: `Created At: 2026-12-03T22:30:00+07:00\nTool is running as a background task with task id: ${childId}/task-17`,
      },
      {
        step_index: 18,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: "\"/repo/package.json\"" } }],
      },
      {
        step_index: 19,
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-03T22:30:01+07:00\n{\"name\":\"hivemind\"}",
      },
      {
        step_index: 20,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `[Message] sender=${childId}/task-17 content=Task id "${childId}/task-17" finished with result:\nCommand exited with code 0.\n0 type errors.`,
      },
      {
        step_index: 21,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "\"bun test\"", WaitMsBeforeAsync: "500" } }],
      },
      {
        step_index: 22,
        type: "GENERIC",
        status: "RUNNING",
        content: `Tool is running as a background task with task id: ${childId}/task-22`,
      },
    ])
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "new-cancel.json"), {
      id: "new-cancel-2",
      sender: "system",
      recipient: rootSessionId,
      content: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation.",
    })

    await waitUntil(() => h.settledByChild.has(childSessionId))
    await tracker.drain()

    const finalResults = h.partsOf(childSessionId).filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> => p.type === "tool-result")
    expect(finalResults.some((r) => !r.isError && JSON.stringify(r.result).includes("0 type errors."))).toBe(true)
    expect(finalResults.some((r) => r.isError && JSON.stringify(r.result).includes("force cancellation"))).toBe(true)
    expect(h.settledByChild.get(childSessionId)?.state).toBe("cancelled")
    await tracker.release()
    await h.drainPumps()
  })

  test("drains >512 KiB transcripts across chunks, skips single >512 KiB lines without deadlock, and keeps exact buffer offsets across invalid UTF-8 bytes", async () => {
    const geminiHome = await makeTempDir("agy-large-tx-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const childId = "child-large-tx-1"
    const transcriptPath = join(dataRoot, "brain", childId, ".system_generated", "logs", "transcript.jsonl")
    await mkdir(join(transcriptPath, ".."), { recursive: true })

    // Line 1: invalid UTF-8 bytes before newline (Buffer.byteLength on decoded U+FFFD would overcount!).
    const invalidUtf8Line = Buffer.concat([Buffer.from([0xff, 0xfe, 0x20]), Buffer.from("bad-utf8\n", "utf8")])
    // Line 2: single JSONL line exceeding MAX_TRANSCRIPT_CHUNK_BYTES (540 KiB) -> must skip without stalling.
    const oversizedLine = Buffer.from(`${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "A".repeat(MAX_TRANSCRIPT_CHUNK_BYTES + 20_000) })}\n`, "utf8")
    // Line 3: valid ~450 KiB line right after oversized line -> must NOT be mistakenly skipped!
    const validLargeLine = Buffer.from(`${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: `LARGE_OK_${"B".repeat(450_000)}` })}\n`, "utf8")
    // Line 4: trailing line past 1 MiB.
    const tailLine = Buffer.from(`${JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "FINAL_STEP_OK" })}\n`, "utf8")
    await writeFile(transcriptPath, Buffer.concat([invalidUtf8Line, oversizedLine, validLargeLine, tailLine]))

    const dataRootReal = await Bun.file(transcriptPath).exists() ? join(geminiHome, "antigravity-cli") : ""
    const realRoot = await import("node:fs/promises").then((fs) => fs.realpath(dataRootReal))
    const collected: string[] = []
    let offset = 0
    let skipping = false
    for (let i = 0; i < 16; i += 1) {
      const chunk = await readAntigravityTranscriptChunk(realRoot, childId, offset, false, skipping, process.platform)
      expect(chunk).toBeDefined()
      if (chunk === undefined) break
      offset = chunk.nextOffset
      skipping = chunk.skippingOversizedLine
      for (const l of chunk.lines) if (l.trim() !== "") collected.push(l)
      if (!chunk.hasMore) break
    }
    expect(collected.some((l) => l.includes("LARGE_OK_"))).toBe(true)
    expect(collected.some((l) => l.includes("FINAL_STEP_OK"))).toBe(true)
    expect(offset).toBe(invalidUtf8Line.length + oversizedLine.length + validLargeLine.length + tailLine.length)
  })

  test("isolates symlinked/partial sibling inboxes, avoids false missing-terminal on send_message flush race, and correlates batched Subagents fan-out", async () => {
    const geminiHome = await makeTempDir("agy-isolation-")
    const outsideDir = await makeTempDir("agy-outside-iso-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-iso-1"
    const owner = "ses_iso_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    // 1. Bad symlink sibling + valid batched pair (a, b) with partial JSON & non-message metadata in inbox.
    await writeJson(join(outsideDir, "launch.json"), {
      sender: rootSessionId,
      content: "Escaped",
      sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_batch_1", name: "invoke_subagent" } } },
    })
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", "child-symlink.json"), {
      conversationId: "child-symlink",
      state: "SUBAGENT_STATE_ALIVE",
    })
    await mkdir(join(dataRoot, "brain", "child-symlink", ".system_generated"), { recursive: true })
    await symlink(outsideDir, join(dataRoot, "brain", "child-symlink", ".system_generated", "messages"))

    for (const [childId, role] of [["child-batch-a", "Reviewer A"], ["child-batch-b", "Reviewer B"]] as const) {
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
        conversationId: childId,
        subagentDescriptor: { typeName: "reviewer", role },
        state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "cursor.json"), { cursor: 1 })
      await writeFile(join(dataRoot, "brain", childId, ".system_generated", "messages", "partial.json"), "{\"sender\":", "utf8")
      await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
        id: `launch-${childId}`,
        sender: rootSessionId,
        recipient: childId,
        content: `Task for ${role}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_batch_1", name: "invoke_subagent" } } },
      })
    }

    // child-batch-a calls send_message and parent inbox gets reply BEFORE transcript flushes GENERIC result!
    await writeLines(join(dataRoot, "brain", "child-batch-a", ".system_generated", "logs", "transcript.jsonl"), [
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "send_message", args: { Recipient: JSON.stringify(rootSessionId), Message: "\"All clean\"" } }],
      },
    ])
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "reply-a.json"), {
      id: "reply-a",
      sender: "child-batch-a",
      recipient: rootSessionId,
      content: "All clean",
    })

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })

    tracker.observe(
      {
        event: "call",
        toolCallId: "call_batch_1",
        name: "invoke_subagent",
        status: "pending",
        data: {
          kind: "other",
          rawInput: {
            Subagents: [
              { Role: "Reviewer A", TypeName: "reviewer", Prompt: "Check A" },
              { Role: "Reviewer B", TypeName: "reviewer", Prompt: "Check B" },
            ],
          },
        },
      },
      {},
    )

    await waitUntil(() => h.created.length === 2)
    const childASessionId = h.created.find((c) => c.title === "Reviewer A (reviewer)")!.id
    await waitUntil(() =>
      h.partsOf(childASessionId).some((p) => p.type === "tool-result" && !p.isError && JSON.stringify(p).includes("Message delivered to parent.")),
    )
    expect(h.settledByChild.has(childASessionId)).toBe(false)
    await tracker.drain()

    expect(h.created.map((c) => c.title).sort()).toEqual(["Reviewer A (reviewer)", "Reviewer B (reviewer)"])
    const childAResults = h.partsOf(childASessionId).filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> => p.type === "tool-result")
    expect(childAResults.some((r) => JSON.stringify(r).includes("without a terminal"))).toBe(false)
    expect(childAResults.some((r) => !r.isError && JSON.stringify(r).includes("Message delivered to parent."))).toBe(true)
    await tracker.release()
    await h.drainPumps()
  })

  test("holds parent invoke_subagent card across empty spawn-ack until detached child finishes, or reports background running at turn end", async () => {
    const geminiHome = await makeTempDir("agy-held-parent-")
    const prevGeminiHome = process.env.GEMINI_HOME
    process.env.GEMINI_HOME = geminiHome
    try {
      const dataRoot = join(geminiHome, "antigravity-cli")
      const rootSessionId = "root-held-1"
      const childMidId = "child-held-mid"
      const childBgId = "child-held-bg"
      const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome }, { autoAttach: false })
      const storageMap = new Map<string, unknown>()
      const storage: NativeDelegationStore = {
        get: async (key) => storageMap.get(key),
        set: async (key, value) => { storageMap.set(key, value) },
        remove: async (key) => { storageMap.delete(key) },
      }

      let releaseTurn!: () => void
      const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve })
      const observedParts: LanguageModelV3StreamPart[] = []

      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: "/tmp/repo",
        storage,
        foreignChildren: h.port,
        detachedChildPollMs: 15,
        detachedChildWatcher: createAntigravityChildWatcher,
        sessionParentage: async () => ({ kind: "root" }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async (input) => ({
          alive: true,
          provenance: {
            path: "/agy",
            version: "1.5.22",
            identity: { path: "/agy", realpath: "/agy", sha256: "4".repeat(64), dependencies: [] },
          },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
          client: {
            newSession: async () => ({
              sessionId: rootSessionId,
              configOptions: [
                {
                  configId: "model",
                  name: "Model",
                  category: "model",
                  type: "select" as const,
                  currentValue: "gemini-4-neon",
                  options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
                },
                {
                  configId: "thought_level",
                  name: "Thought Level",
                  category: "thought_level",
                  type: "select" as const,
                  currentValue: "xhigh",
                  options: [{ value: "xhigh", name: "XHigh" }],
                },
              ],
              observation: {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select" as const,
                    currentValue: "gemini-4-neon",
                    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
                  },
                  {
                    id: "thought_level",
                    name: "Thought Level",
                    category: "thought_level",
                    type: "select" as const,
                    currentValue: "xhigh",
                    options: [{ value: "xhigh", name: "XHigh" }],
                  },
                ],
              },
            }),
            resumeSession: async () => ({ configOptions: [], observation: { configOptions: [] } }),
            setConfigOption: async () => [],
            prompt: async () => ({ kind: "dispatched" as const }),
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              const emit = (update: SessionUpdate, toolName = "invoke_subagent") =>
                input.events.onUpdate?.(rootSessionId, update, { toolName })
              // Emit 3 invoke_subagent calls + instant empty spawn-acks: mid-turn completion, background-running, and uncorrelated.
              for (const [id, role] of [
                ["call_mid", "Mid Reviewer"],
                ["call_bg", "Background Executor"],
                ["call_uncorr", "Uncorrelated Probe"],
              ] as const) {
                emit({
                  sessionUpdate: "tool_call",
                  toolCallId: id,
                  title: "Run invoke_subagent",
                  kind: "other",
                  status: "in_progress",
                  rawInput: { Role: role, TypeName: "reviewer", Model: "inherit", Prompt: `Do ${role}` },
                })
                emit({
                  sessionUpdate: "tool_call_update",
                  toolCallId: id,
                  title: "Run invoke_subagent",
                  kind: "other",
                  status: "completed",
                })
              }
              await turnGate
              return { state: "idle" as const, stopReason: "end_turn", observation: { text: "", thoughts: "" } }
            },
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }),
      })
      drivers.push(driver)

      const seq = simulatedNativeIds(antigravityProfile.provider)
      const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "Run subagents" }] }]
      const call: LanguageModelV3CallOptions = {
        prompt,
        headers: {
          "x-opencode-session-id": "ses_parent_held",
          "x-opencode-project": "/tmp/repo",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh",
        },
        providerOptions: seq.providerOptions(prompt, { role: { agent: "build", system: "" } }),
      }

      const { stream } = await driver.doStream(call)
      const reader = stream.getReader()
      const pump = (async () => {
        for (; ;) {
          const next = await reader.read()
          if (next.done) break
          observedParts.push(next.value)
        }
      })()

      // Wait for all 3 tool-call parts to arrive; verify ZERO fake instant tool-results emitted yet!
      await waitUntil(() => observedParts.filter((p) => p.type === "tool-call").length === 3)
      await Bun.sleep(40)
      expect(observedParts.filter((p) => p.type === "tool-result")).toEqual([])

      // Write disk correlation for call_mid and call_bg (leave call_uncorr absent).
      for (const [callId, childId, role] of [
        ["call_mid", childMidId, "Mid Reviewer"],
        ["call_bg", childBgId, "Background Executor"],
      ] as const) {
        await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
          conversationId: childId,
          subagentDescriptor: { typeName: "reviewer", role },
          state: "SUBAGENT_STATE_ALIVE",
        })
        await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
          id: `launch-${callId}`,
          sender: rootSessionId,
          recipient: childId,
          content: `Do ${role}`,
          sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: callId, name: "invoke_subagent" } } },
        })
      }

      await writeLines(join(dataRoot, "brain", childMidId, ".system_generated", "logs", "transcript.jsonl"), [
        { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Mid Reviewer finished cleanly." },
      ])

      // Progress then explicit terminal: progress delivery alone never settles the child mid-turn!
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "reply-mid.json"), {
        id: "reply-mid",
        sender: childMidId,
        recipient: rootSessionId,
        content: "Halfway, still working.",
      })
      await Bun.sleep(80)
      expect(observedParts.some((p) => p.type === "tool-result" && p.toolCallId === "call_mid")).toBe(false)

      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childMidId}.json`), {
        conversationId: childMidId,
        subagentDescriptor: { typeName: "reviewer", role: "Mid Reviewer" },
        state: "SUBAGENT_STATE_COMPLETED",
      })

      // call_mid settles LIVE mid-turn while turnGate is still blocked!
      await waitUntil(() => observedParts.some((p) => p.type === "tool-result" && p.toolCallId === "call_mid"))
      const midRes = observedParts.find((p) => p.type === "tool-result" && p.toolCallId === "call_mid")
      expect(midRes?.type === "tool-result" && midRes.isError).toBe(false)
      expect(JSON.stringify(midRes)).toContain("Mid Reviewer finished cleanly.")
      expect(JSON.stringify(midRes)).toContain("ses_fsub")
      // call_bg and call_uncorr are still held open (spinning) until turn ends.
      expect(observedParts.some((p) => p.type === "tool-result" && p.toolCallId === "call_bg")).toBe(false)

      // End the turn while call_bg is still running in background.
      releaseTurn()
      await pump

      const bgRes = observedParts.find((p) => p.type === "tool-result" && p.toolCallId === "call_bg")
      expect(bgRes?.type === "tool-result" && bgRes.isError).toBe(false)
      expect(JSON.stringify(bgRes)).toContain("Subagent running in background")
      expect(JSON.stringify(bgRes)).toContain("ses_fsub")

      // Uncorrelated call_uncorr falls back cleanly to normal wire result with zero fabricated child session.
      const uncorrRes = observedParts.find((p) => p.type === "tool-result" && p.toolCallId === "call_uncorr")
      expect(uncorrRes?.type === "tool-result" && uncorrRes.isError).toBe(false)
      expect(h.created.length).toBe(2)
    } finally {
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME
      else process.env.GEMINI_HOME = prevGeminiHome
    }
  })

  test("skips tool_calls from CANCELED PLANNER_RESPONSE (a0d2d3d4 step 40) without bogus missing-terminal tool row", async () => {
    const geminiHome = await makeTempDir("agy-a0d2-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-a0d2-uat"
    const childId = "a0d2d3d4-a20a-4cc6-8a25-b7c648b715d4"
    const owner = "ses_a0d2_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
      conversationId: childId,
      subagentDescriptor: { typeName: "reviewer", role: "Spec Compliance Reviewer" },
      state: "SUBAGENT_STATE_ALIVE",
    })
    await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
      id: "launch-a0d2",
      sender: rootSessionId,
      recipient: childId,
      content: "Verify spec",
      sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_a0d2", name: "invoke_subagent" } } },
    })
    await writeLines(join(dataRoot, "brain", childId, ".system_generated", "logs", "transcript.jsonl"), [
      {
        step_index: 40,
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        thinking: "Checking host contract logic.",
        tool_calls: [{ name: "update_focus", args: { focus: "\"Verifying contracts\"" } }],
      },
    ])

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })
    tracker.observe(
      {
        event: "call",
        toolCallId: "call_a0d2",
        name: "invoke_subagent",
        status: "pending",
        data: { kind: "other", rawInput: { Role: "Spec Compliance Reviewer", TypeName: "reviewer", Prompt: "Verify spec" } },
      },
      {},
    )
    const childSessionId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_a0d2"))
    await waitUntil(() => h.settledByChild.has(childSessionId))
    await tracker.drain()

    const childParts = h.partsOf(childSessionId)
    expect(childParts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")).toBe("Checking host contract logic.")
    expect(childParts.filter((p) => p.type === "tool-call")).toEqual([])
    expect(h.settledByChild.get(childSessionId)?.state).toBe("cancelled")
    await tracker.release()
    await h.drainPumps()
  })

  test("settles Antigravity system error notices naming child ID (with or without sourceConversationId) as terminal error without affecting siblings", async () => {
    const geminiHome = await makeTempDir("agy-sys-err-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "067b5caf-2990-470a-8fbe-da91c2c64ae3"
    const errChildNoMeta = "190c28a6-9703-455c-8c84-8c1444be4cc3"
    const errChildWithMeta = "290c28a6-9703-455c-8c84-8c1444be4cc4"
    const healthyChild = "390c28a6-9703-455c-8c84-8c1444be4cc5"
    const owner = "ses_err_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    for (const [callId, childId, role, typeName] of [
      ["call_err_nometa", errChildNoMeta, "Driver Wave Implementer", "executor"],
      ["call_err_meta", errChildWithMeta, "Backup Reviewer", "reviewer"],
      ["call_ok_sibling", healthyChild, "Healthy Sibling", "researcher"],
    ] as const) {
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
        conversationId: childId,
        subagentDescriptor: { typeName, role },
        state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
        id: `launch-${callId}`,
        sender: rootSessionId,
        recipient: childId,
        content: `Run ${role}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: callId, name: "invoke_subagent" } } },
      })
    }

    // Real disk shape (1b33bd27): sender="system", NO sourceMetadata.conversationId, quotes childId in content.
    const quotaErrorText = `The subagent Driver Wave Implementer (self) with id "${errChildNoMeta}" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).`
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "1b33bd27.json"), {
      id: "1b33bd27-05db-4fe2-bded-31ec02d272c8",
      recipient: rootSessionId,
      sender: "system",
      timestamp: "2026-10-09T11:38:28.210637Z",
      content: quotaErrorText,
    })
    // Second error notice WITH sourceMetadata.conversationId must also settle as error (not completed).
    const startFailText = "Subagent failed to start execution: invalid model tier."
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "err-meta.json"), {
      id: "err-meta-1",
      recipient: rootSessionId,
      sender: "system",
      sourceMetadata: { conversationId: errChildWithMeta },
      content: startFailText,
    })

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })
    for (const [callId, role, typeName] of [
      ["call_err_nometa", "Driver Wave Implementer", "executor"],
      ["call_err_meta", "Backup Reviewer", "reviewer"],
      ["call_ok_sibling", "Healthy Sibling", "researcher"],
    ] as const) {
      tracker.observe(
        {
          event: "call",
          toolCallId: callId,
          name: "invoke_subagent",
          status: "pending",
          data: { kind: "other", rawInput: { Role: role, TypeName: typeName, Prompt: `Run ${role}` } },
        },
        {},
      )
    }

    const errNoMetaSession = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_err_nometa"))
    const errWithMetaSession = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_err_meta"))
    const healthySession = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_ok_sibling"))
    await waitUntil(() => h.settledByChild.size === 2)
    await tracker.drain()

    expect(h.settledByChild.get(errNoMetaSession)).toMatchObject({
      state: "error",
      text: expect.stringContaining("RESOURCE_EXHAUSTED (code 429)"),
    })
    expect(h.settledByChild.get(errWithMetaSession)).toMatchObject({
      state: "error",
      text: expect.stringContaining(startFailText),
    })
    // Healthy sibling was NOT settled by other children's error notices.
    expect(h.settledByChild.has(healthySession)).toBe(false)
    await tracker.release()
    await h.drainPumps()
  })

  test("pre-first-poll timestamp-less force-cancel cancels child launched earlier on disk, while omitting agent when UUID child has no role/typeName", async () => {
    const geminiHome = await makeTempDir("agy-prefirst-fc-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-prefirst-1"
    const childId = "490c28a6-9703-455c-8c84-8c1444be4cc6"
    const owner = "ses_prefirst_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
      conversationId: childId,
      state: "SUBAGENT_STATE_ALIVE",
    })
    await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
      id: "launch-prefirst",
      sender: rootSessionId,
      recipient: childId,
      content: "Do work",
      sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_prefirst", name: "invoke_subagent" } } },
    })
    await Bun.sleep(25)
    // Timestamp-less force-cancel arrives AFTER launch.json and BEFORE the very first watcher poll!
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "fc-before-poll.json"), {
      id: "fc-before-poll",
      sender: "system",
      recipient: rootSessionId,
      content: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation.",
    })

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })
    tracker.observe(
      {
        event: "call",
        toolCallId: "call_prefirst",
        name: "invoke_subagent",
        status: "pending",
        data: { kind: "other", rawInput: { Prompt: "Do work" } },
      },
      {},
    )
    const prefirstSession = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_prefirst"))
    await waitUntil(() => h.settledByChild.has(prefirstSession))
    await tracker.drain()

    expect(h.settledByChild.get(prefirstSession)?.state).toBe("cancelled")
    expect(h.created[0]?.agent).toBe(antigravityProfile.internalAgent)
    await tracker.release()
    await h.drainPumps()
  })

  test("Devin end-to-end parity: real subagent_started profile, generic Read/Edit file child tools with call-time diffs, background launch-ack progress, and parent stream isolation", async () => {
    const h = makeHarness(devinProfile, undefined, { autoAttach: false })
    const storageMap = new Map<string, unknown>()
    const storage: NativeDelegationStore = {
      get: async (key) => storageMap.get(key),
      set: async (key, value) => { storageMap.set(key, value) },
      remove: async (key) => { storageMap.delete(key) },
    }
    const foreignSessionId = "devin-parity-1"
    const observedParts: LanguageModelV3StreamPart[] = []

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage,
      foreignChildren: h.port,
      sessionParentage: async (sid) => (sid === "ses_devin_e2e" ? { kind: "root" } : { kind: "child", parentID: "ses_devin_e2e" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => ({
        alive: true,
        provenance: {
          path: "/devin",
          version: "3000.16.11",
          identity: { path: "/devin", realpath: "/devin", sha256: "5".repeat(64), dependencies: [] },
        },
        capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } },
        client: {
          newSession: async () => ({
            sessionId: foreignSessionId,
            configOptions: [
              {
                configId: "model",
                name: "Model",
                category: "model",
                type: "select" as const,
                currentValue: "swe-2",
                options: [{ value: "swe-2", name: "SWE-2" }],
              },
            ],
            observation: {
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select" as const,
                  currentValue: "swe-2",
                  options: [{ value: "swe-2", name: "SWE-2" }],
                },
              ],
            },
          }),
          resumeSession: async () => ({ configOptions: [], observation: { configOptions: [] } }),
          setConfigOption: async () => [],
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => { throw new Error("unused") },
          settleTurn: async () => {
            const emit = (update: SessionUpdate, meta: Record<string, unknown> = {}) =>
              input.events.onUpdate?.(foreignSessionId, update, meta)
            // 1. Captured Devin wire sequence: run_subagent call, then subagent_started on hex agentId tool_call_update.
            emit(
              {
                sessionUpdate: "tool_call",
                toolCallId: "run_subagent:0#e013",
                title: "Ran hm-planner subagent Complete ticket DAG",
                kind: "other",
                rawInput: { title: "Complete ticket DAG", profile: "hm-planner", task: "Write tickets", is_background: false },
              },
              { toolName: "run_subagent" },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "663179e6", status: "in_progress" },
              {
                subagentStarted: {
                  agentId: "663179e6",
                  title: "Complete ticket DAG",
                  task: "Write tickets",
                  profile: "hm-planner",
                  model: "SWE-2 Max",
                  isBackground: false,
                },
              },
            )
            // 2. Parent usage_update, then child thinking/message/usage_update (child usage MUST NOT overwrite parent usage!).
            emit({ sessionUpdate: "usage_update", used: 1500 }, { inputTokens: 1500, outputTokens: 250 })
            emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Private child thinking" } }, { subagentParent: "663179e6" })
            emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Private child prose" } }, { subagentParent: "663179e6" })
            emit({ sessionUpdate: "usage_update", used: 130757, size: 0 }, { inputTokens: 129517, outputTokens: 1240, subagentParent: "663179e6" })
            // 3. Real Devin generic-titled child read ("Read file"), edit ("Edit file" with call-time diff block),
            //    exec ("Ran command"), and get_output ("Read shell") with sparse completed updates.
            emit(
              {
                sessionUpdate: "tool_call",
                toolCallId: "read:0#1",
                title: "Read file",
                kind: "read",
                locations: [{ path: "/tmp/repo/SPEC.md" }],
                rawInput: { file_path: "/tmp/repo/SPEC.md" },
              },
              { toolName: "read", subagentParent: "663179e6" },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "read:0#1", status: "completed" },
              { toolName: "read", subagentParent: "663179e6" },
            )
            emit(
              {
                sessionUpdate: "tool_call",
                toolCallId: "edit:0#2",
                title: "Edit file",
                kind: "edit",
                locations: [{ path: "/tmp/repo/src/a.ts" }],
                rawInput: { file_path: "/tmp/repo/src/a.ts" },
                ...Object.fromEntries([
                  ["content", [{ type: "diff", path: "/tmp/repo/src/a.ts", oldText: "const a = 1\n", newText: "const a = 2\n" }]],
                ]),
              },
              { toolName: "edit", subagentParent: "663179e6" },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "edit:0#2", status: "completed" },
              { toolName: "edit", subagentParent: "663179e6" },
            )
            emit(
              {
                sessionUpdate: "tool_call",
                toolCallId: "exec:0#3",
                title: "Ran command",
                kind: "execute",
                rawInput: { command: "bun test test/wire-dialect.test.ts" },
              },
              { toolName: "exec", subagentParent: "663179e6" },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "exec:0#3", status: "completed", rawOutput: "pass" },
              { toolName: "exec", subagentParent: "663179e6" },
            )
            emit(
              {
                sessionUpdate: "tool_call",
                toolCallId: "get_output:0#4",
                title: "Read shell",
                rawInput: { shell_id: "98e1df", timeout: 120000 },
              },
              { toolName: "get_output", subagentParent: "663179e6" },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "get_output:0#4", status: "completed", rawOutput: "ok" },
              { toolName: "get_output", subagentParent: "663179e6" },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "663179e6", status: "completed" },
              { subagentCompleted: { agentId: "663179e6", success: true, summary: "Delivered 10 tickets." } },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "run_subagent:0#e013", status: "completed" },
              { toolName: "run_subagent" },
            )

            // 4. Devin background subagent: launch-ack transitions to launch-acknowledged, then child streams progress before subagentCompleted.
            emit(
              { sessionUpdate: "tool_call", toolCallId: "bg-devin-1", kind: "other", status: "in_progress" },
              {
                toolName: "run_subagent",
                subagentStarted: {
                  agentId: "abcdef01",
                  title: "Background Auditor",
                  task: "Audit async",
                  profile: "hm-code-reviewer",
                  isBackground: true,
                },
              },
            )
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "bg-devin-1", status: "completed", rawOutput: "Background subagent started." },
              { toolName: "run_subagent" },
            )
            emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Background audit step 1" } }, { subagentParent: "abcdef01" })
            emit(
              { sessionUpdate: "tool_call_update", toolCallId: "bg-devin-1", status: "completed" },
              { subagentCompleted: { agentId: "abcdef01", success: true, summary: "Background audit passed." } },
            )

            emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Parent summary done." } })
            return { state: "idle" as const, stopReason: "end_turn", observation: { text: "Parent summary done.", thoughts: "" } }
          },
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }),
    })
    drivers.push(driver)

    const seq = simulatedNativeIds(devinProfile.provider)
    const prompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "Run Devin subagents" }] }]
    const { stream } = await driver.doStream({
      prompt,
      headers: {
        "x-opencode-session-id": "ses_devin_e2e",
        "x-opencode-project": "/tmp/repo",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2",
      },
      providerOptions: seq.providerOptions(prompt, { role: { agent: "build", system: "" } }),
    })
    const reader = stream.getReader()
    for (; ;) {
      const next = await reader.read()
      if (next.done) break
      observedParts.push(next.value)
    }

    // Child prose, thinking & usage stayed isolated from parent stream (only root prelude + parent reply/usage land on parent).
    const parentText = observedParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    const parentReasoning = observedParts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")
    const finishPart = observedParts.find((p) => p.type === "finish")
    expect(parentText).toContain("Parent summary done.")
    expect(parentText).not.toContain("Private child prose")
    expect(parentText).not.toContain("Background audit step 1")
    expect(parentReasoning).toBe("")
    expect(finishPart?.type === "finish" ? finishPart.usage.inputTokens.total : undefined).toBe(1500)
    expect(finishPart?.type === "finish" ? finishPart.usage.outputTokens.total : undefined).toBe(250)

    // Both Devin children created with profile & model metadata and replay prompts.
    expect(h.created).toHaveLength(2)
    const fgChildId = foreignChildSessionID(foreignChildDigest("ses_devin_e2e", foreignSessionId, "663179e6"))
    const bgChildId = foreignChildSessionID(foreignChildDigest("ses_devin_e2e", foreignSessionId, "bg-devin-1"))
    const drainChild = async (childID: string) => {
      const p = h.prompts.find((row) => row.sessionID === childID)!
      const stamp = consumedStamp({
        rows: [{ id: p.id!, kind: "user", text: p.text }],
        role: { agent: devinProfile.internalAgent, system: "", updates: [] },
      })
      return collectStream(
        (await driver.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: p.text }] }],
          headers: {
            "x-opencode-session-id": childID,
            "x-opencode-project": "/tmp/repo",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
          providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)) } },
        })).stream,
      )
    }

    const fgParts = await drainChild(fgChildId)
    expect(fgParts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")).toBe("Private child thinking")
    const fgText = fgParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(fgText).toContain("Private child prose")
    expect(fgText).toContain("Delivered 10 tickets.")
    const fgSerialized = JSON.stringify(fgParts)
    expect(fgSerialized).toContain("/tmp/repo/SPEC.md")
    expect(fgSerialized).toContain("/tmp/repo/src/a.ts")
    const fgEditCall = fgParts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.toolCallId === "edit:0#2")
    expect(fgEditCall?.toolName).toBe("edit")
    expect(JSON.parse(fgEditCall!.input)).toMatchObject({ path: "/tmp/repo/src/a.ts", oldString: "const a = 1\n", newString: "const a = 2\n" })
    expect(fgSerialized).toContain("bun test test/wire-dialect.test.ts")
    expect(fgSerialized).toContain("98e1df")
    expect(fgParts.at(-1)?.type).toBe("finish")

    // Background child received progress streamed AFTER launch-ack and settled cleanly!
    const bgParts = await drainChild(bgChildId)
    expect(bgParts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("")).toBe("Background audit step 1")
    const bgText = bgParts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(bgText).toContain("Background subagent started.")
    expect(bgText).toContain("Background audit passed.")
    expect(bgParts.at(-1)?.type).toBe("finish")
  })

  test("Devin run_subagent populates child title, task, background, nested label, and notice actor from real wire rawInput when _meta only sends agentId", async () => {
    const h = makeHarness(devinProfile)
    const tracker = createForeignSubagentTracker("ses_devin_raw", "devin-foreign-raw", {
      port: h.port,
      profile: devinProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
    })

    tracker.observe(
      {
        event: "call",
        toolCallId: "devin-raw-sub",
        name: "run_subagent",
        status: "in_progress",
        data: {
          kind: "other",
          title: "Run run_subagent",
          rawInput: {
            profile: "hm-planner",
            title: "Planner: ticket slices",
            task: "Slice the SPEC into tickets",
            is_background: true,
          },
        },
      },
      { subagentStarted: { agentId: "7928d0d4" } },
    )
    // Launch ack before flush: is_background:true from rawInput must prevent foreground-ended false error on flush().
    tracker.observe(
      { event: "update", toolCallId: "devin-raw-sub", name: "run_subagent", status: "completed", data: { rawOutput: "Background launched" } },
      {},
    )
    tracker.flush()
    await tracker.drain()

    const childID = foreignChildSessionID(foreignChildDigest("ses_devin_raw", "devin-foreign-raw", "devin-raw-sub"))
    expect(h.created).toHaveLength(1)
    expect(h.created[0]?.title).toBe("Planner: ticket slices (hm-planner)")
    expect(h.settledByChild.has(childID)).toBe(false)
    expect(h.prompts[0]?.text).toBe("Slice the SPEC into tickets")

    // Nested run_subagent inside the child streams natively as a providerExecuted tool!
    expect(
      tracker.observeTool({
        event: "call",
        toolCallId: "nested-sub-1",
        name: "run_subagent",
        status: "running",
        data: {
          subagentParent: "7928d0d4",
          title: "Run run_subagent",
          rawInput: { profile: "hm-executor", title: "Execute T01", task: "Run T01", is_background: false },
        },
      }),
    ).toBe(true)
    expect(
      tracker.observeTool({
        event: "update",
        toolCallId: "nested-sub-1",
        name: "run_subagent",
        status: "completed",
        data: { subagentParent: "7928d0d4", rawOutput: "T01 done" },
      }),
    ).toBe(true)

    tracker.idleUpdate(
      { sessionUpdate: "tool_call_update", toolCallId: "devin-raw-sub", status: "completed" },
      { subagentCompleted: { agentId: "7928d0d4", success: true, summary: "All tickets sliced." } },
    )
    await tracker.drain()
    await waitUntil(() => h.settledByChild.has(childID))

    const childParts = h.partsOf(childID)
    expect(childParts.some((p) => p.type === "tool-call" && p.toolCallId === "nested-sub-1" && p.providerExecuted === true)).toBe(true)
    expect(childParts.some((p) => p.type === "tool-result" && p.toolCallId === "nested-sub-1" && JSON.stringify(p.result).includes("T01 done"))).toBe(true)
    expect(h.settledByChild.get(childID)).toMatchObject({
      state: "completed",
      text: expect.stringContaining("All tickets sliced."),
    })
    await tracker.release()
    await h.drainPumps()
  })

  test("Antigravity error notice with renderDetails.messageTitle classifies as error, while another child's sourceConversationId quoting sibling ID never leaks across children", async () => {
    const geminiHome = await makeTempDir("agy-err-title-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-err-title-1"
    const childA = "aaaa1111-1111-4111-8111-111111111111"
    const childB = "bbbb2222-2222-4222-8222-222222222222"
    const owner = "ses_err_title_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    for (const [callId, childId, role, typeName] of [
      ["call_a", childA, "Worker A", "executor"],
      ["call_b", childB, "Worker B", "reviewer"],
    ] as const) {
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
        conversationId: childId,
        subagentDescriptor: { typeName, role },
        state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
        id: `launch-${callId}`,
        sender: rootSessionId,
        recipient: childId,
        content: `Run ${role}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: callId, name: "invoke_subagent" } } },
      })
    }

    // Notice 1: belongs to childA via renderDetails.messageTitle ("Error from ...") even with generic body wording.
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "err-title-a.json"), {
      id: "err-title-a",
      sender: "system",
      recipient: rootSessionId,
      renderDetails: { messageTitle: "Error from Worker A (executor)" },
      content: `The subagent Worker A with id "${childA}" stopped unexpectedly: upstream stream closed.`,
    })
    // Notice 2: explicitly owned by an unrelated child via sourceConversationId, quoting childB's ID — MUST NOT settle childB!
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "other-child-quote.json"), {
      id: "other-child-quote",
      sender: "system",
      recipient: rootSessionId,
      sourceMetadata: { conversationId: "cccc3333-3333-4333-8333-333333333333" },
      content: `Unrelated diagnostic referencing subagent with id "${childB}" encountered an error.`,
    })

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })
    for (const [callId, role, typeName] of [
      ["call_a", "Worker A", "executor"],
      ["call_b", "Worker B", "reviewer"],
    ] as const) {
      tracker.observe(
        { event: "call", toolCallId: callId, name: "invoke_subagent", status: "pending", data: { kind: "other", rawInput: { Role: role, TypeName: typeName, Prompt: `Run ${role}` } } },
        {},
      )
    }

    const childASession = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_a"))
    const childBSession = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_b"))
    await waitUntil(() => h.settledByChild.size === 1)
    await tracker.drain()

    expect(h.settledByChild.get(childASession)).toMatchObject({
      state: "error",
      text: expect.stringContaining("upstream stream closed."),
    })
    expect(h.settledByChild.has(childBSession)).toBe(false)
    await tracker.release()
    await h.drainPumps()
  })

  test("Antigravity parent inbox selects chronologically latest notice even when newer UUID sorts earlier than older UUID", async () => {
    const geminiHome = await makeTempDir("agy-chrono-inbox-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-chrono-1"
    const childId = "dcda7b7f-5c2f-4805-883e-42ea4c38ac9c"
    const owner = "ses_chrono_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
      conversationId: childId,
      subagentDescriptor: { typeName: "executor", role: "Runtime Journey Author" },
      state: "SUBAGENT_STATE_ALIVE",
    })
    await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
      id: "launch-chrono",
      sender: rootSessionId,
      recipient: childId,
      content: "Run journey",
      sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_chrono", name: "invoke_subagent" } } },
    })
    // Mirrors real 067b5caf: newer message UUID (51b5...) sorts lexicographically BEFORE older UUID (9e86...).
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "9e86c08b.json"), {
      id: "9e86c08b",
      sender: "system",
      recipient: rootSessionId,
      timestamp: "2026-10-09T11:39:15.349922Z",
      renderDetails: { messageTitle: "Error from Runtime Journey Author" },
      content: `The subagent Runtime Journey Author with id "${childId}" encountered an error: OLD_ERROR_429`,
    })
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "51b56bdb.json"), {
      id: "51b56bdb",
      sender: "system",
      recipient: rootSessionId,
      timestamp: "2026-10-09T11:39:40.256168Z",
      renderDetails: { messageTitle: "Error from Runtime Journey Author" },
      content: `The subagent Runtime Journey Author with id "${childId}" encountered an error: NEW_ERROR_FINAL`,
    })

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port, profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read, persist: h.persist, bindingKey: (id) => `binding:${id}`, replay: h.replay,
      env: h.env, detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })
    tracker.observe(
      { event: "call", toolCallId: "call_chrono", name: "invoke_subagent", status: "pending", data: { kind: "other", rawInput: { Role: "Runtime Journey Author", TypeName: "executor", Prompt: "Run" } } },
      {},
    )
    const chronoSession = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_chrono"))
    await waitUntil(() => h.settledByChild.has(chronoSession))
    await tracker.drain()

    const outcome = h.settledByChild.get(chronoSession)!
    expect(outcome.state).toBe("error")
    expect(outcome.text).toContain("NEW_ERROR_FINAL")
    expect(outcome.text).not.toContain("OLD_ERROR_429")
    await tracker.release()
    await h.drainPumps()
  })

  test("Antigravity batch rawInput arriving on tool_call_update(completed) preserves expectedCount and correlates all children", async () => {
    const geminiHome = await makeTempDir("agy-update-batch-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-update-batch"
    const child1 = "11111111-1111-4111-8111-111111111111"
    const child2 = "22222222-2222-4222-8222-222222222222"
    const owner = "ses_batch_upd_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    for (const [cid, role, typeName] of [[child1, "Batch A", "reviewer"], [child2, "Batch B", "executor"]] as const) {
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${cid}.json`), {
        conversationId: cid, subagentDescriptor: { typeName, role }, state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", cid, ".system_generated", "messages", "launch.json"), {
        id: `launch-${cid}`, sender: rootSessionId, recipient: cid, content: `Work ${role}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_batch_upd", name: "invoke_subagent" } } },
      })
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", `done-${cid}.json`), {
        id: `done-${cid}`, sender: cid, recipient: rootSessionId, content: `Done ${role}`,
      })
    }

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port, profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read, persist: h.persist, bindingKey: (id) => `binding:${id}`, replay: h.replay,
      env: h.env, detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })
    // Initial call arrives without rawInput; batch Subagents arrives only on completed update!
    tracker.observe(
      { event: "call", toolCallId: "call_batch_upd", name: "invoke_subagent", status: "in_progress", data: { kind: "other" } },
      {},
    )
    tracker.observe(
      {
        event: "update",
        toolCallId: "call_batch_upd",
        name: "invoke_subagent",
        status: "completed",
        data: {
          kind: "other",
          rawInput: {
            Subagents: [
              { Role: "Batch A", TypeName: "reviewer", Prompt: "Work Batch A" },
              { Role: "Batch B", TypeName: "executor", Prompt: "Work Batch B" },
            ],
          },
        },
      },
      {},
    )

    await waitUntil(() => h.created.length === 2)
    expect(h.settledByChild.size).toBe(0)
    for (const [cid, role, typeName] of [[child1, "Batch A", "reviewer"], [child2, "Batch B", "executor"]] as const) {
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${cid}.json`), {
        conversationId: cid, subagentDescriptor: { typeName, role }, state: "SUBAGENT_STATE_COMPLETED",
      })
    }
    await waitUntil(() => h.settledByChild.size === 2)
    await tracker.drain()
    expect(h.created).toHaveLength(2)
    expect([...h.settledByChild.values()].every((v) => v.state === "completed")).toBe(true)
    await tracker.release()
    await h.drainPumps()
  })

  test("Antigravity watcher correlates subagent #65+ after 64 already-correlated historical subagents and handles GENERIC error fallback + transcript truncation", async () => {
    const geminiHome = await makeTempDir("agy-cap65-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-cap65"
    const owner = "ses_cap65_owner"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port, profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read, persist: h.persist, bindingKey: (id) => `binding:${id}`, replay: h.replay,
      env: h.env, detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })

    // Correlate 64 historical children first.
    for (let i = 0; i < 64; i += 1) {
      const cid = `child-hist-${String(i).padStart(3, "0")}`
      const callId = `call_hist_${i}`
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${cid}.json`), {
        conversationId: cid, subagentDescriptor: { typeName: "executor", role: `Hist ${i}` }, state: "SUBAGENT_STATE_COMPLETED",
      })
      await writeJson(join(dataRoot, "brain", cid, ".system_generated", "messages", "launch.json"), {
        id: `launch-${i}`, sender: rootSessionId, recipient: cid, content: `Hist ${i}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: callId, name: "invoke_subagent" } } },
      })
      tracker.observe(
        { event: "call", toolCallId: callId, name: "invoke_subagent", status: "pending", data: { kind: "other", rawInput: { Role: `Hist ${i}`, TypeName: "executor" } } },
        {},
      )
    }
    await waitUntil(() => h.created.length === 64, 5_000)

    // Now spawn child #65 (z-last) with a GENERIC ERROR step lacking content (only error field) + transcript truncation test.
    const child65 = "z-child-065"
    const transcriptPath = join(dataRoot, "brain", child65, ".system_generated", "logs", "transcript.jsonl")
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${child65}.json`), {
      conversationId: child65, subagentDescriptor: { typeName: "reviewer", role: "Child 65" }, state: "SUBAGENT_STATE_ALIVE",
    })
    await writeJson(join(dataRoot, "brain", child65, ".system_generated", "messages", "launch.json"), {
      id: "launch-65", sender: rootSessionId, recipient: child65, content: "Run 65",
      sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_65", name: "invoke_subagent" } } },
    })
    await mkdir(join(dataRoot, "brain", child65, ".system_generated", "logs"), { recursive: true })
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "read_file", args: { Path: "\"/repo/missing.ts\"" } }] }),
        JSON.stringify({ step_index: 2, type: "GENERIC", status: "ERROR", error: "file does not exist" }),
      ].join("\n") + "\n",
    )
    tracker.observe(
      { event: "call", toolCallId: "call_65", name: "invoke_subagent", status: "pending", data: { kind: "other", rawInput: { Role: "Child 65", TypeName: "reviewer" } } },
      {},
    )
    const child65Session = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_65"))
    await waitUntil(() => h.partsOf(child65Session).some((p) => p.type === "tool-result" && JSON.stringify(p).includes("file does not exist")), 3_000)
    const firstCall = h.partsOf(child65Session).find((part) => part.type === "tool-call")
    if (firstCall?.type !== "tool-call") throw new Error("missing initial tool call")

    await writeFile(transcriptPath, "")
    await Bun.sleep(80)
    await writeLines(transcriptPath, [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "read_file", args: { Path: "\"/repo/next.ts\"" } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "after reset" },
    ])
    await waitUntil(() => h.partsOf(child65Session).filter((part) => part.type === "tool-call").length === 2, 3_000)
    const nextCall = h.partsOf(child65Session).filter((part) => part.type === "tool-call")[1]!
    expect(nextCall.toolCallId).not.toBe(firstCall.toolCallId)
    expect(h.partsOf(child65Session).some((part) => part.type === "tool-result" && part.toolCallId === nextCall.toolCallId)).toBe(true)
    await tracker.release()
    await h.drainPumps()
  })

  test("R1.5: createAntigravityChildWatcher watches explicit geminiHome account directory even when env GEMINI_HOME is unset", async () => {
    const accountDir = await makeTempDir("agy-account-dir-")
    const dataRoot = join(accountDir, "antigravity-acp")
    const rootSessionId = "root-account-dir-1"
    const childId = "child-account-dir-1"
    const owner = "ses_account_dir_owner"
    const h = makeHarness(antigravityProfile)
    const envWithoutGeminiHome = {
      ...h.env,
      env: Object.fromEntries(Object.entries(h.env.env).filter(([k]) => k !== "GEMINI_HOME")),
    }
    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: envWithoutGeminiHome,
      detachedChildPollMs: 15,
      detachedChildWatcher: (opts) => createAntigravityChildWatcher({ ...opts, geminiHome: () => accountDir }),
    })

    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
      conversationId: childId,
      subagentDescriptor: { typeName: "executor", role: "Account Scoped Child" },
      state: "SUBAGENT_STATE_ALIVE",
    })
    await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
      id: "msg-acct-1",
      sender: rootSessionId,
      recipient: childId,
      content: "Verify scoped geminiHome",
      sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_acct_1", name: "invoke_subagent" } } },
    })

    tracker.observe(
      {
        event: "call",
        toolCallId: "call_acct_1",
        name: "invoke_subagent",
        status: "pending",
        data: { kind: "other", rawInput: { Role: "Account Scoped Child", TypeName: "executor", Prompt: "Verify" } },
      },
      {},
    )

    const expectedChildSessionId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_acct_1"))
    await waitUntil(() => h.created.some((c) => c.id === expectedChildSessionId))
    await tracker.drain()
    expect(h.created.find((c) => c.id === expectedChildSessionId)?.title).toBe("Account Scoped Child (executor)")

    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "messages", "done.json"), {
      sender: childId,
      recipient: rootSessionId,
      content: "Scoped watch complete",
    })
    await waitUntil(() =>
      h.partsOf(expectedChildSessionId).some((p) => p.type === "text-delta" && p.delta.includes("Scoped watch complete")),
    )
    expect(h.settledByChild.has(expectedChildSessionId)).toBe(false)
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${childId}.json`), {
      conversationId: childId,
      subagentDescriptor: { typeName: "executor", role: "Account Scoped Child" },
      state: "SUBAGENT_STATE_COMPLETED",
    })
    await waitUntil(() => h.settledByChild.get(expectedChildSessionId)?.state === "completed")
    expect(h.settledByChild.get(expectedChildSessionId)?.text).toContain("Scoped watch complete")

    await tracker.release()
    await h.drainPumps()
  })
})

describe("UAT-2 parent card description <-> child session title prefix alignment", () => {
  interface HostSessionSummary {
    readonly id: string
    readonly parentID?: string
    readonly title?: string
    readonly time: { readonly created?: number; readonly archived?: number }
  }

  // Exact OpenCode v2.4.4 GUI ToolRegistry.render("subagent") taskSession fallback matcher
  // (packages/session-ui/src/tools/tool-renderer.tsx:463-475).
  const openCodeV244TaskSession = (
    input: Record<string, unknown>,
    parentID: string | undefined,
    sessions: readonly HostSessionSummary[],
  ): string | undefined => {
    if (!parentID) return undefined
    const description = typeof input.description === "string" ? input.description : ""
    return sessions
      .filter((session) => session.parentID === parentID && !session.time.archived)
      .filter((session) => (description ? session.title?.startsWith(description) === true : true))
      .sort((a, b) => (b.time.created ?? 0) - (a.time.created ?? 0))[0]?.id
  }

  const assertNoSessionIdLeak = (part: Extract<LanguageModelV3StreamPart, { type: "tool-call" }>): void => {
    const parsed = parseJsonRecord(part.input)
    expect(parsed).not.toHaveProperty("sessionID")
    expect(part.input).not.toContain("ses_fsub")
    const metaJson = JSON.stringify(part.providerMetadata ?? {})
    expect(metaJson).not.toContain("ses_fsub")
    expect(metaJson).not.toContain("sessionID")
  }

  const emitPair = (
    observations: ReturnType<typeof createNativeObservations>,
    tracker: ReturnType<typeof createForeignSubagentTracker>,
    update: Record<string, unknown>,
    meta: UpdateMeta,
  ): Extract<LanguageModelV3StreamPart, { type: "tool-call" }> | undefined => {
    const obs = foreignToolUpdate(update, meta)!
    tracker.observe(obs, meta)
    const effect = observations.observe(obs, true)
    if (effect.kind !== "accepted") return undefined
    return effect.parts.find((part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => part.type === "tool-call")
  }

  test("aligns Antigravity invoke_subagent (Role+TypeName, >96-char URL/control Role, TypeName-only) and single-child run_workflow (Description & ScriptPath) with OpenCode v2.4.4 taskSession while keeping swarm/batched worker labels distinct and REQ-HM-10 clean", async () => {
    const geminiHome = await makeTempDir("agy-uat2-prefix-")
    const dataRoot = join(geminiHome, "antigravity-cli")
    const rootSessionId = "root-uat2-prefix"
    const owner = "ses_uat2_parent"
    const h = makeHarness(antigravityProfile, { GEMINI_HOME: geminiHome })

    const observations = createNativeObservations({
      identity: { childSessionID: owner, foreignSessionID: rootSessionId, turn: 1 },
      profile: antigravityProfile,
    })
    const tracker = createForeignSubagentTracker(owner, rootSessionId, {
      port: h.port,
      profile: antigravityProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
      env: h.env,
      detachedChildPollMs: 15,
      detachedChildWatcher: createAntigravityChildWatcher,
    })

    const longDirtyRole = `Review https://user:secret@host/api?token=1\n\tand audit ${"x".repeat(80)}`
    const expectedCleanLongPrefix = `Review https://host/api?token=REDACTED and audit ${"x".repeat(47)}`
    expect(Array.from(expectedCleanLongPrefix)).toHaveLength(96)

    const singleSpecs = [
      {
        callId: "call_role_type",
        toolName: "invoke_subagent",
        childId: "child-role-type-1",
        rawInput: { Role: "Standards Auditor", TypeName: "reviewer", Prompt: "Audit code", Model: "inherit" },
        diskDesc: { role: "Standards Auditor", typeName: "reviewer" },
      },
      {
        callId: "call_long_dirty",
        toolName: "invoke_subagent",
        childId: "child-long-dirty-2",
        rawInput: { Role: longDirtyRole, TypeName: "reviewer", Prompt: "Audit long URL" },
        diskDesc: { role: longDirtyRole, typeName: "reviewer" },
      },
      {
        callId: "call_typename_only",
        toolName: "invoke_subagent",
        childId: "child-typename-only-3",
        rawInput: { TypeName: "researcher", Prompt: "Map symbols" },
        diskDesc: { role: "Repo Scout", typeName: "researcher" },
      },
      {
        callId: "call_wf_desc",
        toolName: "run_workflow",
        childId: "child-wf-desc-4",
        rawInput: { Description: "Fan out lint checks", Script: "pass" },
        diskDesc: { role: "Lint Worker", typeName: "executor" },
      },
      {
        callId: "call_wf_path",
        toolName: "run_workflow",
        childId: "child-wf-path-5",
        rawInput: { ScriptPath: "/repo/workflows/ci.py", Cwd: "/repo" },
        diskDesc: { role: "CI Runner", typeName: "executor" },
      },
    ] as const

    const parentCards = new Map<string, Extract<LanguageModelV3StreamPart, { type: "tool-call" }>>()
    for (const spec of singleSpecs) {
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${spec.childId}.json`), {
        conversationId: spec.childId,
        subagentDescriptor: spec.diskDesc,
        state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", spec.childId, ".system_generated", "messages", "launch.json"), {
        id: `launch-${spec.callId}`,
        sender: rootSessionId,
        recipient: spec.childId,
        content: `Task for ${spec.callId}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: spec.callId, name: spec.toolName } } },
      })
      const card = emitPair(
        observations,
        tracker,
        {
          sessionUpdate: "tool_call",
          toolCallId: spec.callId,
          name: spec.toolName,
          kind: "other",
          title: `Run ${spec.toolName}`,
          status: "in_progress",
          rawInput: spec.rawInput,
        },
        { toolName: spec.toolName },
      )
      expect(card).toBeDefined()
      expect(card?.toolName).toBe("subagent")
      assertNoSessionIdLeak(card!)
      parentCards.set(spec.callId, card!)
    }

    // Multi-child swarm (with explicit Description) + batched Subagents must retain distinct readable worker labels.
    await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "swarm", "members.json"), {
      members: {
        coordinator: { conversation_id: rootSessionId, role: "coordinator" },
        "worker-a": { conversation_id: "swarm-uat2-a", role: "reviewer", killed: false },
        "worker-b": { conversation_id: "swarm-uat2-b", role: "executor", killed: false },
      },
    })
    for (const cid of ["swarm-uat2-a", "swarm-uat2-b"]) {
      await writeJson(join(dataRoot, "brain", cid, ".system_generated", "messages", "launch.json"), {
        id: `launch-${cid}`,
        sender: rootSessionId,
        recipient: cid,
        content: `Swarm task ${cid}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_swarm_uat2", name: "swarm" } } },
      })
    }
    const swarmCard = emitPair(
      observations,
      tracker,
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_swarm_uat2",
        name: "swarm",
        kind: "other",
        title: "Run swarm",
        status: "in_progress",
        rawInput: { Description: "Parallel review", action: "add", n: 2 },
      },
      { toolName: "swarm" },
    )
    expect(swarmCard?.toolName).toBe("subagent")
    assertNoSessionIdLeak(swarmCard!)

    for (const [cid, role] of [["batch-uat2-a", "Reviewer A"], ["batch-uat2-b", "Reviewer B"]] as const) {
      await writeJson(join(dataRoot, "brain", rootSessionId, ".system_generated", "subagents", `${cid}.json`), {
        conversationId: cid,
        subagentDescriptor: { role, typeName: "reviewer" },
        state: "SUBAGENT_STATE_ALIVE",
      })
      await writeJson(join(dataRoot, "brain", cid, ".system_generated", "messages", "launch.json"), {
        id: `launch-${cid}`,
        sender: rootSessionId,
        recipient: cid,
        content: `Batch task ${role}`,
        sourceMetadata: { tool: { conversationId: rootSessionId, toolCall: { id: "call_batch_uat2", name: "invoke_subagent" } } },
      })
    }
    const batchCard = emitPair(
      observations,
      tracker,
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_batch_uat2",
        name: "invoke_subagent",
        kind: "other",
        title: "Run invoke_subagent",
        status: "in_progress",
        rawInput: {
          Subagents: [
            { Role: "Reviewer A", TypeName: "reviewer", Prompt: "Check A" },
            { Role: "Reviewer B", TypeName: "reviewer", Prompt: "Check B" },
          ],
        },
      },
      { toolName: "invoke_subagent" },
    )
    expect(batchCard?.toolName).toBe("subagent")
    assertNoSessionIdLeak(batchCard!)

    await waitUntil(() => h.created.length === 9)
    await tracker.drain()

    const hostSessions: HostSessionSummary[] = [
      ...h.created.map((row, index) => ({
        id: row.id,
        parentID: row.parentID,
        title: row.title,
        time: { created: 100 + index },
      })),
      // Newer distractor sibling: proves TypeName-only & all other cards match by non-empty description prefix, never accidental newest-child fallback!
      { id: "ses_newer_distractor", parentID: owner, title: "Newer Unrelated Sibling (executor)", time: { created: 9_999 } },
    ]

    for (const spec of singleSpecs) {
      const expectedChildId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, spec.callId))
      const cardInput = parseJsonRecord(parentCards.get(spec.callId)!.input)
      const desc = cardInput.description
      expect(typeof desc).toBe("string")
      if (typeof desc !== "string") throw new Error("expected string description")
      expect(desc.length).toBeGreaterThan(0)
      const childRow = h.created.find((c) => c.id === expectedChildId)
      expect(childRow).toBeDefined()
      expect(childRow?.title?.startsWith(desc)).toBe(true)
      expect(openCodeV244TaskSession(cardInput, owner, hostSessions)).toBe(expectedChildId)
    }

    // Check specific >96-char URL/control scrubbing & truncation exactness.
    const longInput = parseJsonRecord(parentCards.get("call_long_dirty")!.input)
    const longChildId = foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_long_dirty"))
    const longChild = h.created.find((c) => c.id === longChildId)!
    expect(longInput.description).toBe(expectedCleanLongPrefix)
    expect(longChild.title).toBe(`${expectedCleanLongPrefix} (reviewer)`)
    for (const bad of ["user:secret", "token=1", "\n", "\t"]) {
      expect(String(longInput.description)).not.toContain(bad)
      expect(longChild.title ?? "").not.toContain(bad)
    }

    // Check TypeName-only parent card description and child title.
    expect(parseJsonRecord(parentCards.get("call_typename_only")!.input)).toMatchObject({ description: "researcher", agent: "researcher" })

    // Check single-child run_workflow child titles preserve cardDescription prefix AND detail.
    const wfDescChild = h.created.find((c) => c.id === foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_wf_desc")))!
    const wfPathChild = h.created.find((c) => c.id === foreignChildSessionID(foreignChildDigest(owner, rootSessionId, "call_wf_path")))!
    expect(wfDescChild.title).toBe("Fan out lint checks — Lint Worker (executor)")
    expect(wfPathChild.title).toBe("/repo/workflows/ci.py — CI Runner (executor)")

    // Check multi-child swarm & batched Subagents retain distinct readable worker labels.
    const subagentToolCallId = (metadata: Record<string, unknown> | undefined): string => {
      const sub = readRecord(metadata?.["foreignSubagent"])
      return typeof sub?.["toolCallId"] === "string" ? sub["toolCallId"] : ""
    }
    const swarmTitles = h.created
      .filter((c) => subagentToolCallId(c.metadata).startsWith("call_swarm_uat2"))
      .map((c) => c.title)
      .sort()
    expect(swarmTitles).toEqual(["worker-a (reviewer)", "worker-b (executor)"])
    const batchTitles = h.created
      .filter((c) => subagentToolCallId(c.metadata).startsWith("call_batch_uat2"))
      .map((c) => c.title)
      .sort()
    expect(batchTitles).toEqual(["Reviewer A (reviewer)", "Reviewer B (reviewer)"])

    await tracker.release()
    await h.drainPumps()
  })

  test("aligns Devin run_subagent (generic title, disagreeing data.title/rawInput.title/subagentStarted.title, and real split-toolCallId wire) with OpenCode v2.4.4 taskSession without leaking sessionID/ses_fsub", async () => {
    const owner = "ses_uat2_devin_parent"
    const foreignSessionId = "devin-uat2-1"
    const h = makeHarness(devinProfile)
    const observations = createNativeObservations({
      identity: { childSessionID: owner, foreignSessionID: foreignSessionId, turn: 1 },
      profile: devinProfile,
    })
    const tracker = createForeignSubagentTracker(owner, foreignSessionId, {
      port: h.port,
      profile: devinProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
    })

    // Case 5: generic data.title ("Run run_subagent") + rawInput { profile, title, task }.
    const genericCard = emitPair(
      observations,
      tracker,
      {
        sessionUpdate: "tool_call",
        toolCallId: "devin-gen-call",
        title: "Run run_subagent",
        kind: "other",
        status: "in_progress",
        rawInput: { profile: "hm-planner", title: "Planner: ticket slices", task: "Slice spec" },
      },
      { toolName: "run_subagent", subagentStarted: { agentId: "ag-gen-1" } },
    )
    expect(genericCard?.toolName).toBe("subagent")
    assertNoSessionIdLeak(genericCard!)

    // Case 6a: same toolCallId where data.title, rawInput.title, and _meta.subagentStarted.title all disagree!
    const disagreeCard = emitPair(
      observations,
      tracker,
      {
        sessionUpdate: "tool_call",
        toolCallId: "devin-disagree-call",
        title: "Ran hm-reviewer subagent Audit diff",
        kind: "other",
        status: "in_progress",
        rawInput: { profile: "hm-reviewer", title: "Audit diff", task: "Check standards" },
      },
      {
        toolName: "run_subagent",
        subagentStarted: { agentId: "ag-disagree-1", title: "Started audit pass", profile: "hm-reviewer", task: "Check standards" },
      },
    )
    expect(disagreeCard?.toolName).toBe("subagent")
    assertNoSessionIdLeak(disagreeCard!)

    // Case 6b: real Devin split-toolCallId wire (tool_call on run_subagent:0#split1, subagentStarted on separate hex agentId update).
    const splitCard = emitPair(
      observations,
      tracker,
      {
        sessionUpdate: "tool_call",
        toolCallId: "run_subagent:0#split1",
        title: "Ran hm-planner subagent Complete ticket DAG",
        kind: "other",
        status: "in_progress",
        rawInput: { profile: "hm-planner", title: "Complete ticket DAG", task: "Write tickets", is_background: false },
      },
      { toolName: "run_subagent" },
    )
    expect(splitCard?.toolName).toBe("subagent")
    assertNoSessionIdLeak(splitCard!)
    tracker.observe(
      foreignToolUpdate(
        { sessionUpdate: "tool_call_update", toolCallId: "663179e6", status: "in_progress" },
        {
          subagentStarted: {
            agentId: "663179e6",
            title: "Complete ticket DAG",
            task: "Write tickets",
            profile: "hm-planner",
            model: "SWE-2 Max",
            isBackground: false,
          },
        },
      )!,
      {
        subagentStarted: {
          agentId: "663179e6",
          title: "Complete ticket DAG",
          task: "Write tickets",
          profile: "hm-planner",
          model: "SWE-2 Max",
          isBackground: false,
        },
      },
    )

    await tracker.drain()
    expect(h.created).toHaveLength(3)

    const hostSessions: HostSessionSummary[] = [
      ...h.created.map((row, index) => ({
        id: row.id,
        parentID: row.parentID,
        title: row.title,
        time: { created: 100 + index },
      })),
      { id: "ses_devin_distractor", parentID: owner, title: "Unrelated Devin Sibling", time: { created: 9_999 } },
    ]

    const genChildId = foreignChildSessionID(foreignChildDigest(owner, foreignSessionId, "devin-gen-call"))
    const disagreeChildId = foreignChildSessionID(foreignChildDigest(owner, foreignSessionId, "devin-disagree-call"))
    const splitChildId = foreignChildSessionID(foreignChildDigest(owner, foreignSessionId, "663179e6"))

    const genInput = parseJsonRecord(genericCard!.input)
    expect(genInput).toEqual({ description: "Planner: ticket slices" })
    expect(h.created.find((c) => c.id === genChildId)?.title).toBe("Planner: ticket slices (hm-planner)")
    expect(openCodeV244TaskSession(genInput, owner, hostSessions)).toBe(genChildId)

    const disagreeInput = parseJsonRecord(disagreeCard!.input)
    expect(disagreeInput).toEqual({ description: "Audit diff" })
    expect(h.created.find((c) => c.id === disagreeChildId)?.title).toBe("Audit diff — Started audit pass (hm-reviewer)")
    expect(openCodeV244TaskSession(disagreeInput, owner, hostSessions)).toBe(disagreeChildId)

    const splitInput = parseJsonRecord(splitCard!.input)
    expect(splitInput).toEqual({ description: "Complete ticket DAG" })
    expect(h.created.find((c) => c.id === splitChildId)?.title).toBe("Complete ticket DAG (hm-planner)")
    expect(openCodeV244TaskSession(splitInput, owner, hostSessions)).toBe(splitChildId)

    await tracker.release()
    await h.drainPumps()
  })

  test("boundSummary trims trailing spaces after 96-char slice so child.title.startsWith(parentInput.description) holds idempotently", async () => {
    const owner = "ses_uat2_space_trim"
    const foreignSessionId = "devin-uat2-space"
    const h = makeHarness(devinProfile)
    const observations = createNativeObservations({
      identity: { childSessionID: owner, foreignSessionID: foreignSessionId, turn: 1 },
      profile: devinProfile,
    })
    const tracker = createForeignSubagentTracker(owner, foreignSessionId, {
      port: h.port,
      profile: devinProfile,
      storage: { get: async (key) => h.storage.get(key) },
      journal: (entry) => h.journal.push(entry),
      read: h.read,
      persist: h.persist,
      bindingKey: (id) => `binding:${id}`,
      replay: h.replay,
    })

    const cases = [
      { callId: "call_sp95", agentId: "ag-sp95", rawTitle: `${"a".repeat(95)} tail`, expectedPrefix: "a".repeat(95) },
      { callId: "call_sp94", agentId: "ag-sp94", rawTitle: `${"b".repeat(94)}  tail`, expectedPrefix: "b".repeat(94) },
    ] as const

    const cards = new Map<string, Extract<LanguageModelV3StreamPart, { type: "tool-call" }>>()
    for (const c of cases) {
      const card = emitPair(
        observations,
        tracker,
        {
          sessionUpdate: "tool_call",
          toolCallId: c.callId,
          title: "Run run_subagent",
          kind: "other",
          status: "in_progress",
          rawInput: { profile: "hm-reviewer", title: c.rawTitle, task: "Check boundary" },
        },
        { toolName: "run_subagent", subagentStarted: { agentId: c.agentId } },
      )
      expect(card).toBeDefined()
      cards.set(c.callId, card!)
    }

    await tracker.drain()
    const hostSessions: HostSessionSummary[] = h.created.map((row, index) => ({
      id: row.id,
      parentID: row.parentID,
      title: row.title,
      time: { created: 100 + index },
    }))

    for (const c of cases) {
      const expectedChildId = foreignChildSessionID(foreignChildDigest(owner, foreignSessionId, c.callId))
      const parentInput = parseJsonRecord(cards.get(c.callId)!.input)
      expect(parentInput.description).toBe(c.expectedPrefix)
      const child = h.created.find((row) => row.id === expectedChildId)
      expect(child).toBeDefined()
      expect(child?.title).toBe(`${c.expectedPrefix} (hm-reviewer)`)
      expect(typeof parentInput.description === "string" && child?.title?.startsWith(parentInput.description)).toBe(true)
      expect(openCodeV244TaskSession(parentInput, owner, hostSessions)).toBe(expectedChildId)
    }

    await tracker.release()
    await h.drainPumps()
  })
})
