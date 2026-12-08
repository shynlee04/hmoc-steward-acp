import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, foreignToolUpdate, type SessionUpdate, type UpdateMeta } from "../src/acp"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../src/harness-profile"
import { decodeAntigravityTranscriptArgs } from "../src/harnesses/antigravity/child-disk"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { consumedStamp, NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { createNativeObservations } from "../src/opencode/native-observations"
import {
  BINDING_PREFIX,
  NATIVE_DELEGATION_KIND_HEADER,
  readSessionBindingDocument,
  serializeChildSteer,
} from "../src/opencode/provider-adapter"
import {
  antigravityDialect,
  claudeAcpDialect,
  copilotDialect,
  cursorDialect,
  devinDialect,
} from "../src/wire-dialect"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import type { DetachedSubagentWatcherEvent, DetachedSubagentWatcherFactory } from "../src/core/detached-subagent-watcher"
import type { NativeDelegationEvents } from "../src/opencode/provider-types"
import { FAKE_BIN } from "./support/engine"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const FAKE_LAUNCHED = realPathOf(FAKE_BIN)
const FAKE_STAMP = {
  path: FAKE_LAUNCHED,
  version: null,
  source: "options" as const,
  identity: readArtifactIdentity(FAKE_LAUNCHED),
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn !== undefined) await fn()
  }
})

async function drainStream(stream: ReadableStream<unknown>): Promise<unknown[]> {
  const reader = stream.getReader()
  const out: unknown[] = []
  while (true) {
    const next = await reader.read()
    if (next.done) break
    out.push(next.value)
  }
  return out
}

const createHookWiredHost = (profile: HarnessProfile, modelID: string) => {
  const storage = hostStorage()
  const host = pluginHostDouble({ storage })
  const sessions = new Map<string, Record<string, unknown>>()
  const prompts: Array<Record<string, unknown>> = []
  const parentID = `ses_parent_${profile.id}`
  sessions.set(parentID, {
    id: parentID,
    agent: "build",
    model: { providerID: profile.provider, id: modelID },
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
  })
  Reflect.set(host.context.agent, "get", async ({ agentID }: { readonly agentID: string }) => ({
    data: { id: agentID, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
  }))

  Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
    const row = sessions.get(sessionID)
    if (row === undefined) throw new Error(`Session not found: ${sessionID}`)
    return row
  })
  Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
    const id = typeof input.id === "string" ? input.id : `ses_created_${sessions.size + 1}`
    const row: Record<string, unknown> = {
      id,
      ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
    }
    sessions.set(id, row)
    return row
  })
  Reflect.set(host.context.session, "prompt", async (input: Record<string, unknown>) => {
    const sessionID = typeof input.sessionID === "string" ? input.sessionID : ""
    const messageID = typeof input.id === "string" ? input.id : `msg_${prompts.length + 1}`
    const text = typeof input.text === "string" ? input.text : ""
    const delivery = input.delivery === "queue" ? "queue" : "steer"
    const metadata =
      input.metadata !== null && typeof input.metadata === "object" && !Array.isArray(input.metadata)
        ? Object.fromEntries(Object.entries(input.metadata))
        : undefined
    const event = {
      sessionID,
      messageID,
      prompt: { text },
      ...(metadata === undefined ? {} : { metadata }),
      delivery,
    }
    for (const hook of host.sessionHooks) {
      if (hook.name === "prompt") {
        await Reflect.apply(hook.callback, undefined, [event])
      }
    }
    prompts.push({ sessionID, id: messageID, text, metadata, delivery })
    return { id: messageID }
  })

  return { storage, host, sessions, prompts, parentID }
}

describe("Wave A: P0 foreign-subagent replay bootstrap vs session.hook('prompt')", () => {
  test("Antigravity invoke_subagent child replay succeeds when OpenCode fires session.hook('prompt') on delivery:'steer'", async () => {
    const { storage, host, sessions, prompts, parentID } = createHookWiredHost(antigravityProfile, "gemini-4-neon")
    let events: NativeDelegationEvents | undefined
    let emitWatcherEvent: ((event: DetachedSubagentWatcherEvent) => void) | undefined

    const watcherFactory: DetachedSubagentWatcherFactory = ({ onEvent }) => {
      emitWatcherEvent = onEvent
      return {
        track: () => {},
        untrack: () => {},
        hasPending: () => false,
        notifyTurnEnded: () => {},
        pollNow: async () => {},
        stop: () => {},
      }
    }

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "agy-root-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
        ],
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        events?.onUpdate?.(
          sessionId,
          {
            sessionUpdate: "tool_call",
            toolCallId: "call_sub_1",
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            kind: "other",
            status: "in_progress",
            rawInput: {
              TypeName: "reviewer",
              Role: "Standards & Architecture Reviewer",
              Prompt: "Inspect the diff read-only.",
            },
          },
          {},
        )
        events?.onUpdate?.(
          sessionId,
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "call_sub_1",
            status: "completed",
          },
          {},
        )
        emitWatcherEvent?.({
          kind: "correlated",
          effectiveToolCallId: "call_sub_1",
          sourceToolCallId: "call_sub_1",
          childId: "conv-child-1",
          cardDescription: "Standards & Architecture Reviewer",
          subagentType: "reviewer",
          task: "Inspect the diff read-only.",
        })
        await new Promise((resolve) => setTimeout(resolve, 20))
        emitWatcherEvent?.({
          kind: "progress",
          childId: "conv-child-1",
          channel: "reasoning",
          text: "Checking coding standards across modified files.",
        })
        emitWatcherEvent?.({
          kind: "tool-call",
          childId: "conv-child-1",
          toolCallId: "agychild:conv-child-1:1:0",
          name: "read_file",
          rawInput: { Path: "/repo/src/index.ts" },
        })
        emitWatcherEvent?.({
          kind: "tool-result",
          childId: "conv-child-1",
          toolCallId: "agychild:conv-child-1:1:0",
          name: "read_file",
          status: "completed",
          rawInput: { Path: "/repo/src/index.ts" },
          output: "export const ok = true",
        })
        emitWatcherEvent?.({
          kind: "completed",
          childId: "conv-child-1",
          state: "completed",
          summary: "Standards review PASSED.",
        })
        return { text: "All reviews complete.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-wave-a-agy",
      profile: antigravityProfile,
      detachedChildWatcher: watcherFactory,
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "antigravity")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("antigravity")
    const parentResult = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Run review subagent." }] }],
    }))
    await drainStream(parentResult.stream)

    const childRows = [...sessions.values()].filter((row) => row.parentID === parentID)
    expect(childRows.length).toBe(1)
    const childID = String(childRows[0]?.id ?? "")
    expect(childID.startsWith("ses_fsub")).toBe(true)

    // The synthetic replay seed prompt MUST succeed through session.hook("prompt") without throwing!
    const childSeedPrompt = prompts.find((p) => p.sessionID === childID)
    expect(childSeedPrompt).toBeDefined()
    expect(childSeedPrompt?.text).toBe("Inspect the diff read-only.")

    // Binding MUST reach settled "idle" (NOT "failed")!
    const bindingRead = readSessionBindingDocument(await storage.get(`${BINDING_PREFIX}${childID}`))
    expect(bindingRead.kind).toBe("ok")
    if (bindingRead.kind === "ok" && bindingRead.binding.kind === "foreign-observed-child") {
      expect(bindingRead.binding.foreignSubagent.status).toBe("idle")
    }

    // Attaching the OpenCode child session stream MUST replay reasoning + native read tool + final summary!
    const seedID = String(childSeedPrompt?.id ?? "")
    const stampRecord = consumedStamp({
      rows: [{ id: seedID, kind: "user", text: "Inspect the diff read-only." }],
      role: { agent: antigravityProfile.internalAgent, system: "", updates: [] },
    })
    const childStreamResult = await reg.language.doStream({
      headers: { "x-opencode-session-id": childID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Inspect the diff read-only." }] }],
      providerOptions: {
        [antigravityProfile.provider]: {
          [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stampRecord)),
        },
      },
    })
    const childParts = await drainStream(childStreamResult.stream)
    const reasoningText = childParts
      .filter((p): p is { readonly type: "reasoning-delta"; readonly delta: string } =>
        typeof p === "object" && p !== null && "type" in p && p.type === "reasoning-delta")
      .map((p) => p.delta)
      .join("")
    const toolCalls = childParts.filter((p): p is { readonly type: "tool-call"; readonly toolName: string } =>
      typeof p === "object" && p !== null && "type" in p && p.type === "tool-call")
    const finalText = childParts
      .filter((p): p is { readonly type: "text-delta"; readonly delta: string } =>
        typeof p === "object" && p !== null && "type" in p && p.type === "text-delta")
      .map((p) => p.delta)
      .join("")

    expect(reasoningText).toContain("Checking coding standards")
    expect(toolCalls.some((t) => t.toolName === "read")).toBe(true)
    expect(finalText).toContain("Standards review PASSED.")
  })

  test("genuine mid-run user steer on active foreign-executed child still refuses fail-closed", async () => {
    const { host, sessions, parentID } = createHookWiredHost(devinProfile, "nd-delegate")
    let events: NativeDelegationEvents | undefined
    let releasePrompt!: () => void
    const promptBlocked = new Promise<void>((resolve) => { releasePrompt = resolve })

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "devin-root-steer-1",
        modes: { availableModes: [{ id: "accept-edits", name: "Accept Edits" }], currentModeId: "accept-edits" },
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        events?.onUpdate?.(
          sessionId,
          {
            sessionUpdate: "tool_call",
            toolCallId: "run_subagent:0#active",
            name: "run_subagent",
            title: "Run subagent",
            status: "in_progress",
            rawInput: { title: "Active Scout", profile: "explore", task: "Check repo" },
          },
          {
            toolName: "run_subagent",
            subagentStarted: { agentId: "ag-active-1", title: "Active Scout", task: "Check repo" },
          },
        )
        await promptBlocked
        events?.onUpdate?.(
          sessionId,
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "run_subagent:0#active",
            status: "completed",
          },
          {
            toolName: "run_subagent",
            subagentCompleted: { agentId: "ag-active-1", success: true, summary: "Done." },
          },
        )
        return { text: "Finished.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-wave-a-devin-steer",
      profile: devinProfile,
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      releasePrompt()
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("devin")
    const parentResult = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Spawn scout." }] }],
    }))
    const draining = drainStream(parentResult.stream)

    // Wait for child session creation + seed prompt completion
    let childID = ""
    for (let i = 0; i < 40; i += 1) {
      const child = [...sessions.values()].find((row) => row.parentID === parentID)
      if (child !== undefined && typeof child.id === "string") {
        childID = child.id
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(childID.startsWith("ses_fsub")).toBe(true)

    // Under ADR-016B, steering an active ses_fsub* child downgrades delivery to "queue"
    // without throwing, and serializeChildSteer skips cleanly without aborting the child.
    const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    const steerEvent = {
      sessionID: childID,
      delivery: "steer",
      prompt: { text: "steer active fsub" },
    }
    await expect(promptHook!.callback(steerEvent)).resolves.toBeUndefined()
    expect(steerEvent.delivery).toBe("queue")
    await expect(
      serializeChildSteer(reg.driver, {
        childSessionID: childID,
        selection: "nd-delegate",
      }),
    ).resolves.toBe("skipped")

    releasePrompt()
    await draining
  })
})

const isRec = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

interface EmittedToolCallPart {
  readonly type: "tool-call"
  readonly toolCallId: string
  readonly toolName: string
  readonly input: string
}

interface EmittedToolResultPart {
  readonly type: "tool-result"
  readonly toolCallId: string
  readonly toolName: string
  readonly isError?: boolean
  readonly result: unknown
}

const isToolCallPart = (value: unknown): value is EmittedToolCallPart =>
  isRec(value) && value.type === "tool-call" && typeof value.toolCallId === "string" && typeof value.toolName === "string" && typeof value.input === "string"

const isToolResultPart = (value: unknown): value is EmittedToolResultPart =>
  isRec(value) && value.type === "tool-result" && typeof value.toolCallId === "string" && typeof value.toolName === "string"

const collectSinkParts = (profile: HarnessProfile, updates: ReadonlyArray<readonly [Record<string, unknown>, UpdateMeta?]>) => {
  const parts: unknown[] = []
  const sink = createNativeObservations({
    identity: { childSessionID: "ses_test", foreignSessionID: "f_test", turn: 1 },
    profile,
  })
  for (const [update, explicitMeta] of updates) {
    const meta = explicitMeta ?? profile.dialect.updateMeta?.(update) ?? {}
    const obs = foreignToolUpdate(update, meta)
    if (obs !== undefined) {
      const effect = sink.observe(obs)
      if (effect.kind === "accepted") parts.push(...effect.parts)
    }
  }
  parts.push(...sink.flushUnsettled())
  return {
    parts,
    calls: parts.filter(isToolCallPart),
    results: parts.filter(isToolResultPart),
  }
}

const parseJsonInput = (raw: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(raw)
  return isRec(parsed) ? parsed : {}
}

const resultTextOf = (part: EmittedToolResultPart | undefined): string => {
  if (part === undefined) return ""
  if (typeof part.result === "string") return part.result
  if (isRec(part.result) && typeof part.result.value === "string") return part.result.value
  return JSON.stringify(part.result)
}

const attachChildReplay = async (input: {
  readonly reg: Awaited<ReturnType<typeof registerHarnessDelegation>>
  readonly profile: HarnessProfile
  readonly childID: string
  readonly seedPrompt: Record<string, unknown> | undefined
}) => {
  const seedID = typeof input.seedPrompt?.id === "string" ? input.seedPrompt.id : "msg_seed"
  const seedText = typeof input.seedPrompt?.text === "string" ? input.seedPrompt.text : ""
  const stampRecord = consumedStamp({
    rows: [{ id: seedID, kind: "user", text: seedText }],
    role: { agent: input.profile.internalAgent, system: "", updates: [] },
  })
  const streamRes = await input.reg.language.doStream({
    headers: { "x-opencode-session-id": input.childID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    prompt: [{ role: "user", content: [{ type: "text", text: seedText }] }],
    providerOptions: {
      [input.profile.provider]: {
        [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stampRecord)),
      },
    },
  })
  const parts = await drainStream(streamRes.stream)
  const reasoning = parts
    .filter((p): p is { readonly type: "reasoning-delta"; readonly delta: string } =>
      isRec(p) && p.type === "reasoning-delta" && typeof p.delta === "string")
    .map((p) => p.delta)
    .join("")
  const text = parts
    .filter((p): p is { readonly type: "text-delta"; readonly delta: string } =>
      isRec(p) && p.type === "text-delta" && typeof p.delta === "string")
    .map((p) => p.delta)
    .join("")
  const toolCalls = parts.filter(isToolCallPart)
  const toolResults = parts.filter(isToolResultPart)
  return { parts, reasoning, text, toolCalls, toolResults }
}

describe("Wave B: 5-harness native tool mapping, observation projection, and truncation recovery", () => {
  test("Antigravity: read_url_content, grep_search, find_by_name, list_dir, MCP, persistent shell, multi-replace, relative-path dedup, and truncated transcript args", () => {
    const { calls, results } = collectSinkParts(antigravityProfile, [
      [{ sessionUpdate: "tool_call", toolCallId: "ag1", name: "read_url_content", status: "in_progress", rawInput: { Url: "https://opencode.ai/docs" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "ag1", status: "completed", rawOutput: { content: "Docs" } }],
      [{ sessionUpdate: "tool_call", toolCallId: "ag2", name: "grep_search", status: "in_progress", rawInput: { Query: "needle", SearchPath: "/repo/src", Includes: ["*.ts"], CaseInsensitive: true } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "ag2", status: "completed", rawOutput: "src/a.ts:1" }],
      [{ sessionUpdate: "tool_call", toolCallId: "ag3", name: "find_by_name", status: "in_progress", rawInput: { Pattern: "*.tsx", SearchDirectory: "/repo/src" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "ag3", status: "completed", rawOutput: "src/gui.tsx" }],
      [{ sessionUpdate: "tool_call", toolCallId: "ag4", name: "list_dir", status: "in_progress", rawInput: { DirectoryPath: "/repo/src" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "ag4", status: "completed", rawOutput: "index.ts\ntui.tsx" }],
      [{ sessionUpdate: "tool_call", toolCallId: "ag5", name: "call_mcp_tool", status: "in_progress", rawInput: { ServerName: "context7", ToolName: "query-docs" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "ag5", status: "completed", rawOutput: "ok" }],
      [{ sessionUpdate: "tool_call", toolCallId: "ag6", name: "run_command", status: "in_progress", rawInput: { CommandLine: "bun run dev", Cwd: "/repo", RunPersistent: true } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "ag6", status: "completed", rawOutput: "started" }],
      [{ sessionUpdate: "tool_call", toolCallId: "ag7", name: "multi_replace_file_content", status: "in_progress", rawInput: { TargetFile: "/repo/src/a.ts", ReplacementChunks: [{ TargetContent: "old1", ReplacementContent: "new1" }, { TargetContent: "old2", ReplacementContent: "new2" }] } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "ag7", status: "completed", rawOutput: "updated" }],
      [{ sessionUpdate: "tool_call", toolCallId: "ag8", name: "multi_replace_file_content", status: "in_progress", rawInput: { TargetFile: "/repo/src/a.ts", ReplacementChunks: [{ TargetContent: "onlyOld", ReplacementContent: "onlyNew" }] } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "ag8", status: "completed", rawOutput: "updated" }],
    ])

    const byId = new Map(calls.map((c) => [c.toolCallId, { name: c.toolName, input: parseJsonInput(c.input) }]))
    expect(byId.get("ag1")?.name).toBe("webfetch")
    expect(byId.get("ag1")?.input).toEqual({ url: "https://opencode.ai/docs", format: "markdown" })

    expect(byId.get("ag2")?.name).toBe("grep")
    expect(byId.get("ag2")?.input).toMatchObject({ pattern: "needle", path: "/repo/src", include: "*.ts", caseSensitive: false })

    expect(byId.get("ag3")?.name).toBe("glob")
    expect(byId.get("ag3")?.input).toEqual({ pattern: "*.tsx", path: "/repo/src" })

    expect(byId.get("ag4")?.name).toBe("list")
    expect(byId.get("ag4")?.input).toEqual({ path: "/repo/src" })

    expect(byId.get("ag5")?.name).toBe(antigravityProfile.observation.tool)
    expect(byId.get("ag5")?.input.target).toBe("context7/query-docs")

    expect(byId.get("ag6")?.name).toBe("shell")
    expect(byId.get("ag6")?.input).toMatchObject({ command: "bun run dev", workdir: "/repo", background: true })

    // Single-chunk multi_replace_file_content promotes to native `edit`; multi-chunk keeps observation card + planText
    expect(byId.get("ag8")?.name).toBe("edit")
    expect(byId.get("ag8")?.input).toMatchObject({ path: "/repo/src/a.ts", oldString: "onlyOld", newString: "onlyNew" })
    expect(byId.get("ag7")?.name).toBe(antigravityProfile.observation.tool)
    const multiReplaceFacts = antigravityDialect.toolFacts?.({
      name: "multi_replace_file_content",
      rawInput: { TargetFile: "/repo/src/a.ts", ReplacementChunks: [{ TargetContent: "old1", ReplacementContent: "new1" }, { TargetContent: "old2", ReplacementContent: "new2" }] },
    })
    expect(multiReplaceFacts?.toolRole).toBe("edit")
    expect(multiReplaceFacts?.planText).toContain("@@ edit 1 @@")
    expect(multiReplaceFacts?.planText).toContain("@@ edit 2 @@")
    expect(results.some((r) => r.toolCallId === "ag7")).toBe(true)

    const viewCodeFacts = antigravityDialect.toolFacts?.({ name: "view_code_item", rawInput: { File: "/repo/src/a.ts", NodePaths: ["Foo.bar"] } })
    expect(viewCodeFacts?.path).toBe("/repo/src/a.ts")
    expect(viewCodeFacts?.observationTarget).toBe("/repo/src/a.ts (Foo.bar)")

    const resourceFacts = antigravityDialect.toolFacts?.({ name: "read_resource", rawInput: { ServerName: "mcp-db", Uri: "db://schema" } })
    expect(resourceFacts?.mcpServer).toBe("mcp-db")
    expect(resourceFacts?.observationTarget).toBe("mcp-db db://schema")

    // Relative-vs-absolute path normalization unifies the same file while rejecting distinct or traversal paths
    const dedup = antigravityDialect.parseToolCall?.({
      name: "read_file",
      rawInput: { Path: "src/index.ts", cwd: "/repo" },
      locations: [{ path: "/repo/src/index.ts" }],
    })
    expect(dedup?.ok).toBe(true)
    if (dedup?.ok) expect(dedup.facts.path).toBe("/repo/src/index.ts")

    const distinct = antigravityDialect.parseToolCall?.({
      name: "read_file",
      rawInput: { Path: "src/a.ts", cwd: "/repo" },
      locations: [{ path: "/repo/src/b.ts" }],
    })
    expect(distinct?.ok).toBe(true)
    if (distinct?.ok) {
      expect(distinct.facts.path).toBeUndefined()
      expect(distinct.paths).toEqual(["src/a.ts", "/repo/src/b.ts"])
    }

    const traversal = antigravityDialect.parseToolCall?.({
      name: "read_file",
      rawInput: { Path: "../index.ts", cwd: "/repo" },
      locations: [{ path: "/repo/src/index.ts" }],
    })
    expect(traversal?.ok).toBe(true)
    if (traversal?.ok) expect(traversal.facts.path).toBeUndefined()

    // Truncated ~2 KiB JSON-stringified transcript arg recovers cleanly including incomplete trailing escape
    const decoded = decodeAntigravityTranscriptArgs({
      Path: "\"/repo/src/app.ts\"",
      Content: "\"line1\\nline2\\t\\\"quoted\\\"\\u00\n<truncated 4096 bytes>",
    })
    expect(decoded.Path).toBe("/repo/src/app.ts")
    expect(decoded.Content).toBe("line1\nline2\t\"quoted\"\n<truncated 4096 bytes>")
  })

  test("Cursor: dedicated cursorDialect decodes nameless tools, rawInput._toolName, oldText:null writes, todos/plans, MCP, and subagent lifecycle", () => {
    expect(cursorProfile.dialect).toBe(cursorDialect)
    expect(cursorDialect.envPreserve?.test("CURSOR_API_KEY")).toBe(true)
    expect(cursorDialect.envPreserve?.test("AGENT_CLI_CONFIG")).toBe(true)
    expect(cursorDialect.envPreserve?.test("OPENAI_API_KEY")).toBe(false)

    const { calls, results } = collectSinkParts(cursorProfile, [
      // Nameless shellToolCall with stdout/stderr rawOutput
      [{ sessionUpdate: "tool_call", toolCallId: "cu1", kind: "execute", title: "`git status`", status: "in_progress", rawInput: { command: "git status", cwd: "/repo" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu1", status: "completed", rawOutput: { stdout: "M src/a.ts\n", stderr: "warn\n" } }],
      // Nameless readToolCall with locations[0].line and rawOutput.content
      [{ sessionUpdate: "tool_call", toolCallId: "cu2", kind: "read", title: "Read src/a.ts", status: "in_progress", rawInput: { path: "/repo/src/a.ts", limit: 25 }, locations: [{ path: "/repo/src/a.ts", line: 10 }] }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu2", status: "completed", rawOutput: { content: "export const a = 1" } }],
      // Nameless lsToolCall -> list
      [{ sessionUpdate: "tool_call", toolCallId: "cu3", kind: "search", title: "List /repo/src", status: "in_progress", rawInput: { target_directory: "/repo/src" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu3", status: "completed", rawOutput: { files: ["a.ts", "b.ts"] } }],
      // Nameless globToolCall -> glob
      [{ sessionUpdate: "tool_call", toolCallId: "cu4", kind: "search", title: "Find files", status: "in_progress", rawInput: { globPattern: "**/*.test.ts", targetDirectory: "/repo" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu4", status: "completed", rawOutput: { files: ["test/a.test.ts"], totalFiles: 1 } }],
      // Nameless grepToolCall -> grep
      [{ sessionUpdate: "tool_call", toolCallId: "cu5", kind: "search", title: "Grep needle", status: "in_progress", rawInput: { pattern: "needle", path: "/repo/src", glob: "*.ts", "-i": true, headLimit: 10 } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu5", status: "completed", rawOutput: { totalMatches: 3, totalFiles: 2 } }],
      // Nameless webSearchToolCall -> websearch & webFetchToolCall -> webfetch
      [{ sessionUpdate: "tool_call", toolCallId: "cu6", kind: "fetch", title: "Search web", status: "in_progress", rawInput: { search_term: "cursor acp" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu6", status: "completed", rawOutput: { references: [{ title: "Cursor", url: "https://cursor.com" }] } }],
      [{ sessionUpdate: "tool_call", toolCallId: "cu7", kind: "fetch", title: "Fetch page", status: "in_progress", rawInput: { url: "https://cursor.com/docs" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu7", status: "completed", rawOutput: { markdown: "# Cursor" } }],
      // editToolCall with oldText: null promotes to write; non-null stays edit
      [{ sessionUpdate: "tool_call", toolCallId: "cu8", kind: "edit", title: "Create src/new.ts", status: "in_progress", rawInput: { path: "/repo/src/new.ts" }, content: [{ type: "diff", path: "/repo/src/new.ts", oldText: null, newText: "export const n = 1\n" }] }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu8", status: "completed" }],
      // taskToolCall via rawInput._toolName: "task" -> subagent
      [{ sessionUpdate: "tool_call", toolCallId: "cu9", kind: "other", title: "Explore repo", status: "in_progress", rawInput: { _toolName: "task", description: "Explore repo", subagent_type: "explore", prompt: "Map src/" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu9", status: "completed", rawOutput: { result: "Mapped." } }],
      // mcpToolCall -> generic target providerIdentifier/toolName
      [{ sessionUpdate: "tool_call", toolCallId: "cu10", kind: "other", title: "MCP call", status: "in_progress", rawInput: { providerIdentifier: "github", toolName: "list_prs" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cu10", status: "completed", rawOutput: { result: "[]" } }],
    ])

    const byId = new Map(calls.map((c) => [c.toolCallId, { name: c.toolName, input: parseJsonInput(c.input) }]))
    expect(byId.get("cu1")?.name).toBe("shell")
    expect(byId.get("cu1")?.input).toMatchObject({ command: "git status", workdir: "/repo" })
    expect(resultTextOf(results.find((r) => r.toolCallId === "cu1"))).toContain("M src/a.ts")

    expect(byId.get("cu2")?.name).toBe("read")
    expect(byId.get("cu2")?.input).toEqual({ path: "/repo/src/a.ts", offset: 10, limit: 25 })

    expect(byId.get("cu3")?.name).toBe("list")
    expect(byId.get("cu3")?.input).toEqual({ path: "/repo/src" })

    expect(byId.get("cu4")?.name).toBe("glob")
    expect(byId.get("cu4")?.input).toEqual({ pattern: "**/*.test.ts", path: "/repo" })

    expect(byId.get("cu5")?.name).toBe("grep")
    expect(byId.get("cu5")?.input).toMatchObject({ pattern: "needle", path: "/repo/src", include: "*.ts", caseSensitive: false, limit: 10 })

    expect(byId.get("cu6")?.name).toBe("websearch")
    expect(byId.get("cu6")?.input).toEqual({ query: "cursor acp" })

    expect(byId.get("cu7")?.name).toBe("webfetch")
    expect(byId.get("cu7")?.input).toEqual({ url: "https://cursor.com/docs", format: "markdown" })

    expect(byId.get("cu8")?.name).toBe("write")
    expect(byId.get("cu8")?.input).toEqual({ path: "/repo/src/new.ts", content: "export const n = 1\n" })

    expect(byId.get("cu9")?.name).toBe("subagent")
    expect(byId.get("cu9")?.input).toMatchObject({ description: "Explore repo", agent: "explore", prompt: "Map src/" })

    expect(byId.get("cu10")?.name).toBe(cursorProfile.observation.tool)
    expect(byId.get("cu10")?.input.target).toBe("github/list_prs")

    // updateTodos & createPlan decode planText; subagent_spawned / subagent_state_update decode meta
    const todos = cursorDialect.toolFacts?.({
      name: "updateTodos",
      rawInput: { todos: [{ content: "Audit Cursor", status: "in_progress" }, { content: "Ship", status: "completed" }] },
    })
    expect(todos?.planText).toContain("[~] Audit Cursor")
    expect(todos?.planText).toContain("[x] Ship")

    const spawnedMeta = cursorDialect.updateMeta?.({
      sessionUpdate: "subagent_spawned",
      subagentSessionId: "cur-child-1",
      parentToolCallId: "cu9",
      agentType: "explore",
      title: "Explore repo",
    })
    expect(spawnedMeta?.subagentSessionId).toBe("cur-child-1")
    expect(spawnedMeta?.subagentToolCallId).toBe("cu9")
    expect(spawnedMeta?.subagentStarted?.profile).toBe("explore")

    const stateMeta = cursorDialect.updateMeta?.({
      sessionUpdate: "subagent_state_update",
      subagentSessionId: "cur-child-1",
      state: "completed",
      summary: "All mapped.",
    })
    expect(stateMeta?.subagentCompleted).toEqual({ agentId: "cur-child-1", success: true, summary: "All mapped." })
  })

  test("Devin: shell_command, find_file_by_name, web_search, grep flags, background exec, raw_patch, todo/plan, skill, resume, and subagent_paused", () => {
    const { calls } = collectSinkParts(devinProfile, [
      [{ sessionUpdate: "tool_call", toolCallId: "dv1", name: "shell_command", status: "in_progress", rawInput: { command: "bun test", cwd: "/repo", run_in_background: true } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "dv1", status: "completed", rawOutput: "ok" }],
      [{ sessionUpdate: "tool_call", toolCallId: "dv2", name: "find_file_by_name", status: "in_progress", rawInput: { pattern: "*.md", directory: "/repo/docs" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "dv2", status: "completed", rawOutput: "README.md" }],
      [{ sessionUpdate: "tool_call", toolCallId: "dv3", name: "web_search", status: "in_progress", rawInput: { query: "devin acp spec" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "dv3", status: "completed", rawOutput: "results" }],
      [{ sessionUpdate: "tool_call", toolCallId: "dv4", name: "grep", status: "in_progress", rawInput: { pattern: "foo", path: "/repo/src", glob_pattern: "*.ts", case_insensitive: true, max_results: 20 } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "dv4", status: "completed", rawOutput: "src/a.ts:3" }],
      [{ sessionUpdate: "tool_call", toolCallId: "dv5", name: "apply_patch", status: "in_progress", rawInput: { raw_patch: "*** Begin Patch\n*** Update File: /repo/src/a.ts\n*** End Patch" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "dv5", status: "completed", rawOutput: "patched" }],
      [{ sessionUpdate: "tool_call", toolCallId: "dv6", name: "skill", status: "in_progress", rawInput: { name: "tdd" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "dv6", status: "completed", rawOutput: "loaded" }],
    ])

    const byId = new Map(calls.map((c) => [c.toolCallId, { name: c.toolName, input: parseJsonInput(c.input) }]))
    expect(byId.get("dv1")?.name).toBe("shell")
    expect(byId.get("dv1")?.input).toMatchObject({ command: "bun test", workdir: "/repo", background: true })
    expect(byId.get("dv2")?.name).toBe("glob")
    expect(byId.get("dv2")?.input).toEqual({ pattern: "*.md", path: "/repo/docs" })
    expect(byId.get("dv3")?.name).toBe("websearch")
    expect(byId.get("dv3")?.input).toEqual({ query: "devin acp spec" })
    expect(byId.get("dv4")?.name).toBe("grep")
    expect(byId.get("dv4")?.input).toMatchObject({ pattern: "foo", path: "/repo/src", include: "*.ts", caseSensitive: false, limit: 20 })
    expect(byId.get("dv5")?.name).toBe("patch")
    expect(byId.get("dv6")?.name).toBe("skill")
    expect(byId.get("dv6")?.input).toEqual({ id: "tdd" })

    const todoFacts = devinDialect.toolFacts?.({ name: "todo_write", rawInput: { todos: [{ content: "Fix bug", status: "pending" }] } })
    expect(todoFacts?.planText).toContain("[ ] Fix bug")

    const skillSearch = devinDialect.toolFacts?.({ name: "skill", rawInput: { search: "mcp" } })
    expect(skillSearch?.toolRole).toBeUndefined()
    expect(skillSearch?.query).toBe("mcp")

    const resumeFacts = devinDialect.toolFacts?.({ name: "run_subagent", rawInput: { resume: "ag-42", task: "Continue audit" } })
    expect(resumeFacts?.subagentChildId).toBe("ag-42")

    const pausedMeta = devinDialect.updateMeta?.({
      sessionUpdate: "tool_call_update",
      toolCallId: "dv-sub",
      _meta: { [DEVIN_WIRE.meta.toolName]: "run_subagent", [DEVIN_WIRE.meta.subagentPaused]: true },
    })
    expect(pausedMeta?.toolName).toBe("run_subagent")
    expect(pausedMeta?.subagentPaused).toBe(true)
  })

  test("Claude Agent ACP: Glob/Grep/WebSearch/Skill/PowerShell/LS/Write(file_text)/MultiEdit/TodoWrite/MCP, streaming empty-rawInput deferral, and subagent_update", () => {
    const { calls } = collectSinkParts(claudeAcpProfile, [
      // Streaming Claude tool_call starts with rawInput: {} -> deferred until tool_call_update supplies rawInput!
      [{ sessionUpdate: "tool_call", toolCallId: "cl1", name: "Grep", status: "pending", rawInput: {}, _meta: { claudeCode: { toolName: "Grep" } } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl1", status: "in_progress", rawInput: { pattern: "TODO", path: "/repo/src", glob: "*.ts", "-i": true, head_limit: 15 } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl1", status: "completed", rawOutput: "src/a.ts:1" }],
      [{ sessionUpdate: "tool_call", toolCallId: "cl2", name: "Glob", status: "in_progress", rawInput: { pattern: "**/*.ts", path: "/repo/src" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl2", status: "completed", rawOutput: "src/a.ts" }],
      [{ sessionUpdate: "tool_call", toolCallId: "cl3", name: "WebSearch", status: "in_progress", rawInput: { query: "claude agent acp" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl3", status: "completed", rawOutput: "ok" }],
      [{ sessionUpdate: "tool_call", toolCallId: "cl4", name: "Skill", status: "in_progress", rawInput: { skill: "code-review" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl4", status: "completed", rawOutput: "loaded" }],
      [{ sessionUpdate: "tool_call", toolCallId: "cl5", name: "PowerShell", status: "in_progress", rawInput: { command: "Get-ChildItem" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl5", status: "completed", rawOutput: "done" }],
      [{ sessionUpdate: "tool_call", toolCallId: "cl6", name: "LS", status: "in_progress", rawInput: { path: "/repo/src" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl6", status: "completed", rawOutput: "a.ts" }],
      [{ sessionUpdate: "tool_call", toolCallId: "cl7", name: "Write", status: "in_progress", rawInput: { file_path: "/repo/src/w.ts", file_text: "export const w = 1\n" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl7", status: "completed", rawOutput: "written" }],
      [{ sessionUpdate: "tool_call", toolCallId: "cl8", name: "mcp__context7__query-docs", status: "in_progress", rawInput: { query: "zod" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "cl8", status: "completed", rawOutput: "docs" }],
    ])

    const byId = new Map(calls.map((c) => [c.toolCallId, { name: c.toolName, input: parseJsonInput(c.input) }]))
    expect(byId.get("cl1")?.name).toBe("grep")
    expect(byId.get("cl1")?.input).toMatchObject({ pattern: "TODO", path: "/repo/src", include: "*.ts", caseSensitive: false, limit: 15 })
    expect(byId.get("cl2")?.name).toBe("glob")
    expect(byId.get("cl3")?.name).toBe("websearch")
    expect(byId.get("cl4")?.name).toBe("skill")
    expect(byId.get("cl4")?.input).toEqual({ id: "code-review" })
    expect(byId.get("cl5")?.name).toBe("shell")
    expect(byId.get("cl6")?.name).toBe("list")
    expect(byId.get("cl7")?.name).toBe("write")
    expect(byId.get("cl7")?.input).toEqual({ path: "/repo/src/w.ts", content: "export const w = 1\n" })
    expect(byId.get("cl8")?.name).toBe(claudeAcpProfile.observation.tool)
    expect(byId.get("cl8")?.input.target).toBe("context7/query-docs")

    const multiEdit = claudeAcpDialect.toolFacts?.({
      name: "MultiEdit",
      rawInput: { file_path: "/repo/src/a.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }] },
    })
    expect(multiEdit?.toolRole).toBe("edit")
    expect(multiEdit?.planText).toContain("@@ edit 1 @@")
    expect(multiEdit?.planText).toContain("@@ edit 2 @@")

    const rfdCompleted = claudeAcpDialect.updateMeta?.({
      sessionUpdate: "subagent_update",
      sessionId: "claude-sub-9",
      state: { state: "completed", stopReason: "end_turn" },
    })
    expect(rfdCompleted?.subagentSessionId).toBe("claude-sub-9")
    expect(rfdCompleted?.subagentCompleted).toEqual({ agentId: "claude-sub-9", success: true })
  })

  test("GitHub Copilot: create/edit/view/glob/grep/web_search/skill/bash(async+sec->ms)/bare-V4A patch/task(mode!=agent)/rawOutput.content/top-level agentId", () => {
    const { calls, results } = collectSinkParts(githubCopilotProfile, [
      [{ sessionUpdate: "tool_call", toolCallId: "gh1", name: "create", status: "in_progress", rawInput: { path: "/repo/src/c.ts", file_text: "export const c = 1\n" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh1", status: "completed", rawOutput: { content: "created" } }],
      [{ sessionUpdate: "tool_call", toolCallId: "gh2", name: "edit", status: "in_progress", rawInput: { path: "/repo/src/c.ts", old_str: "c = 1", new_str: "c = 2" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh2", status: "completed", rawOutput: { content: "edited" } }],
      [{ sessionUpdate: "tool_call", toolCallId: "gh3", name: "view", status: "in_progress", rawInput: { path: "/repo/src/c.ts", view_range: [10, 30] } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh3", status: "completed", rawOutput: { content: "line 10" } }],
      [{ sessionUpdate: "tool_call", toolCallId: "gh4", name: "grep", status: "in_progress", rawInput: { pattern: "export", paths: ["/repo/src"], glob: "*.ts", "-i": true, head_limit: 5 } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh4", status: "completed", rawOutput: { content: "src/c.ts:1" } }],
      [{ sessionUpdate: "tool_call", toolCallId: "gh5", name: "web_search", status: "in_progress", rawInput: { query: "copilot acp" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh5", status: "completed", rawOutput: { content: "hits" } }],
      [{ sessionUpdate: "tool_call", toolCallId: "gh6", name: "skill", status: "in_progress", rawInput: { skill: "diagnosing-bugs" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh6", status: "completed", rawOutput: { content: "loaded" } }],
      [{ sessionUpdate: "tool_call", toolCallId: "gh7", name: "bash", status: "in_progress", rawInput: { command: "bun run dev", mode: "async", initial_wait: 30 } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh7", status: "completed", rawOutput: { content: "running" } }],
      // Bare V4A patch string passes parseToolCall (no longer dropped as unparseable!)
      [{ sessionUpdate: "tool_call", toolCallId: "gh8", name: "apply_patch", status: "in_progress", rawInput: "*** Begin Patch\n*** Update File: /repo/src/c.ts\n*** End Patch" }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh8", status: "completed", rawOutput: { content: "applied" } }],
      // task with mode: "background" MUST NOT leak "background" into agent!
      [{ sessionUpdate: "tool_call", toolCallId: "gh9", name: "task", status: "in_progress", rawInput: { description: "Explore code", prompt: "Inspect src/", agent_type: "explore", mode: "background" } }],
      [{ sessionUpdate: "tool_call_update", toolCallId: "gh9", status: "completed", rawOutput: { content: "launched" } }],
    ])

    const byId = new Map(calls.map((c) => [c.toolCallId, { name: c.toolName, input: parseJsonInput(c.input) }]))
    expect(byId.get("gh1")?.name).toBe("write")
    expect(byId.get("gh1")?.input).toEqual({ path: "/repo/src/c.ts", content: "export const c = 1\n" })
    expect(resultTextOf(results.find((r) => r.toolCallId === "gh1"))).toBe("created")

    expect(byId.get("gh2")?.name).toBe("edit")
    expect(byId.get("gh2")?.input).toEqual({ path: "/repo/src/c.ts", oldString: "c = 1", newString: "c = 2" })

    expect(byId.get("gh3")?.name).toBe("read")
    expect(byId.get("gh3")?.input).toEqual({ path: "/repo/src/c.ts", offset: 10, limit: 21 })

    expect(byId.get("gh4")?.name).toBe("grep")
    expect(byId.get("gh4")?.input).toMatchObject({ pattern: "export", path: "/repo/src", include: "*.ts", caseSensitive: false, limit: 5 })

    expect(byId.get("gh5")?.name).toBe("websearch")
    expect(byId.get("gh6")?.name).toBe("skill")
    expect(byId.get("gh6")?.input).toEqual({ id: "diagnosing-bugs" })

    expect(byId.get("gh7")?.name).toBe("shell")
    expect(byId.get("gh7")?.input).toMatchObject({ command: "bun run dev", background: true, timeout: 30_000 })

    expect(byId.get("gh8")?.name).toBe("patch")
    expect(String(byId.get("gh8")?.input.patchText ?? "")).toContain("*** Begin Patch")

    expect(byId.get("gh9")?.name).toBe("subagent")
    expect(byId.get("gh9")?.input).toMatchObject({ description: "Explore code", agent: "explore", background: true })

    // Nameless task without agent_type does NOT fall back to mode: "background"
    const namelessTask = copilotDialect.toolFacts?.({ name: "task", rawInput: { description: "Run bg", mode: "background" } })
    expect(namelessTask?.options?.subagentType).toBeUndefined()
    expect(namelessTask?.options?.background).toBe(true)

    // Top-level params.agentId in notification is decoded onto CopilotSessionEvent
    const ev = copilotDialect.notification?.("github.com/copilot/sessionEvent", {
      sessionId: "gh-root-1",
      agentId: "gh-sub-1",
      type: "assistant.message_delta",
      data: { deltaContent: "hi" },
    })
    expect(ev?.type).toBe("copilotEvent")
    if (ev?.type === "copilotEvent") {
      expect(ev.event.agentId).toBe("gh-sub-1")
      expect(ev.event.delta).toBe("hi")
    }
  })
})

describe("Wave C: Dialect capability negotiation and 5-harness subagent lifecycle routing", () => {
  test("Acp.spawn negotiates dialect subagent clientCapabilities when subagents: true and stays clean when omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "parity-caps-"))
    cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }) })
    let seq = 0
    const captureInit = async (profile: HarnessProfile, subagents: boolean): Promise<Record<string, unknown> | undefined> => {
      const logFile = join(dir, `init-${++seq}.ndjson`)
      const peer = await Acp.spawn({
        argv: [FAKE_BIN],
        cwd: dir,
        autoApprove: false,
        env: { ...process.env, FAKE_ACP_LOG: logFile },
        dialect: profile.dialect,
        events: { onUpdate: () => {} },
        clientCapabilities: subagents ? { plan: true, subagents: true } : { plan: true },
      })
      await peer.close()
      const lines = readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
      for (const line of lines) {
        const parsed: unknown = JSON.parse(line)
        if (isRec(parsed) && parsed.direction === "in" && isRec(parsed.msg) && parsed.msg.method === "initialize") {
          return isRec(parsed.msg.params) ? parsed.msg.params : undefined
        }
      }
      return undefined
    }

    const devinWith = await captureInit(devinProfile, true)
    const devinCaps = isRec(devinWith?.clientCapabilities) ? devinWith.clientCapabilities : undefined
    const devinMeta = isRec(devinCaps?._meta) ? devinCaps._meta : undefined
    expect(devinMeta?.[DEVIN_WIRE.meta.subagentSupport]).toBe(true)

    const devinWithout = await captureInit(devinProfile, false)
    const devinNoCaps = isRec(devinWithout?.clientCapabilities) ? devinWithout.clientCapabilities : undefined
    expect(devinNoCaps?._meta).toBeUndefined()

    const claudeWith = await captureInit(claudeAcpProfile, true)
    const claudeCaps = isRec(claudeWith?.clientCapabilities) ? claudeWith.clientCapabilities : undefined
    expect(claudeCaps?.subagents).toEqual({})

    const cursorWith = await captureInit(cursorProfile, true)
    const cursorCaps = isRec(cursorWith?.clientCapabilities) ? cursorWith.clientCapabilities : undefined
    expect(cursorCaps?.subagents).toEqual({})

    const copilotWith = await captureInit(githubCopilotProfile, true)
    const copilotCaps = isRec(copilotWith?.clientCapabilities) ? copilotWith.clientCapabilities : undefined
    const copilotMeta = isRec(copilotCaps?._meta) ? copilotCaps._meta : undefined
    const copilotCfg = isRec(copilotMeta?.["github.com/copilot"]) ? copilotMeta["github.com/copilot"] : undefined
    expect(Array.isArray(copilotCfg?.events)).toBe(true)
    expect(copilotCfg?.events).toContain("subagent.started")
    expect(copilotCfg?.events).toContain("tool.execution_start")
    expect(copilotCfg?.events).toContain("session.compaction_complete")
  })

  test("Claude Mode A: streaming Agent launch + parentToolUseId auto-promotion routes inner Read/Grep into ses_fsub without parent leak", async () => {
    const { storage, host, sessions, prompts, parentID } = createHookWiredHost(claudeAcpProfile, "claude-opus-4-6")
    let events: NativeDelegationEvents | undefined

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "claude-root-1",
        configOptions: [{ id: "model", name: "Model", category: "model", currentValue: "claude-opus-4-6", options: [{ value: "claude-opus-4-6", name: "Claude Opus 4.6" }] }],
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        const emit = (update: SessionUpdate) => events?.onUpdate?.(sessionId, update, claudeAcpDialect.updateMeta?.(update) ?? {})
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "toolu_agent_1",
          name: "Agent",
          title: "Agent",
          status: "pending",
          rawInput: {},
          _meta: { claudeCode: { toolName: "Agent" } },
        })
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "toolu_agent_1",
          status: "in_progress",
          rawInput: { description: "Audit architecture", subagent_type: "Explore", prompt: "Inspect src/core" },
          _meta: { claudeCode: { toolName: "Agent" } },
        })
        // Child tools arrive stamped ONLY with parentToolUseId === launchToolCallId before any agentId exists!
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "toolu_child_read",
          name: "Read",
          status: "in_progress",
          rawInput: { file_path: "/repo/src/core/session-bridge.ts" },
          _meta: { claudeCode: { toolName: "Read", parentToolUseId: "toolu_agent_1" } },
        })
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "toolu_child_read",
          status: "completed",
          rawOutput: "export const bridge = true",
          _meta: { claudeCode: { toolName: "Read", parentToolUseId: "toolu_agent_1" } },
        })
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "toolu_child_grep",
          name: "Grep",
          status: "in_progress",
          rawInput: { pattern: "bridge", path: "/repo/src/core" },
          _meta: { claudeCode: { toolName: "Grep", parentToolUseId: "toolu_agent_1" } },
        })
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "toolu_child_grep",
          status: "completed",
          rawOutput: "session-bridge.ts:1",
          _meta: { claudeCode: { toolName: "Grep", parentToolUseId: "toolu_agent_1" } },
        })
        // PostToolUse upgrades provisional id to real agentId and settles completed
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "toolu_agent_1",
          status: "completed",
          rawOutput: { agentId: "agent-claude-77", content: "Architecture verified." },
          _meta: { claudeCode: { toolName: "Agent" } },
        })
        return { text: "Claude parent done.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-wave-c-claude-mode-a",
      profile: claudeAcpProfile,
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "claude-acp")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, subagents: true },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("claude-acp")
    const parentRes = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Audit core." }] }],
    }))
    const parentParts = await drainStream(parentRes.stream)
    const parentToolNames = parentParts.filter(isToolCallPart).map((c) => c.toolName)
    expect(parentToolNames).toEqual(["subagent"])

    const childRows = [...sessions.values()].filter((row) => row.parentID === parentID)
    expect(childRows.length).toBe(1)
    const childID = String(childRows[0]?.id ?? "")
    expect(childID.startsWith("ses_fsub")).toBe(true)

    const bindingRead = readSessionBindingDocument(await storage.get(`${BINDING_PREFIX}${childID}`))
    expect(bindingRead.kind).toBe("ok")
    if (bindingRead.kind === "ok" && bindingRead.binding.kind === "foreign-observed-child") {
      expect(bindingRead.binding.foreignSubagent.status).toBe("idle")
    }

    const childReplay = await attachChildReplay({
      reg,
      profile: claudeAcpProfile,
      childID,
      seedPrompt: prompts.find((p) => p.sessionID === childID),
    })
    expect(childReplay.toolCalls.map((t) => t.toolName)).toEqual(["read", "grep"])
    expect(childReplay.text).toContain("Architecture verified.")
  })

  test("Cursor Mode B: subagent_spawned + separate child sessionId chunks/tools/permission ask route to ses_fsub and parent permission bridge", async () => {
    const { host, sessions, prompts, parentID } = createHookWiredHost(cursorProfile, "composer-2")
    let events: NativeDelegationEvents | undefined
    const askedPermissions: Array<Record<string, unknown>> = []

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "cursor-root-1",
        configOptions: [{ id: "model", name: "Model", category: "model", currentValue: "composer-2", options: [{ value: "composer-2", name: "Composer 2" }] }],
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        const emit = (targetSession: string, update: SessionUpdate) =>
          events?.onUpdate?.(targetSession, update, cursorDialect.updateMeta?.(update) ?? {})
        emit(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "cur_task_1",
          kind: "other",
          title: "Explore tests",
          status: "in_progress",
          rawInput: { _toolName: "task", description: "Explore tests", subagent_type: "explore", prompt: "Inspect test/" },
        })
        emit(sessionId, {
          sessionUpdate: "subagent_spawned",
          subagentSessionId: "cursor-child-99",
          parentToolCallId: "cur_task_1",
          agentType: "explore",
          title: "Explore tests",
          prompt: "Inspect test/",
        })
        // Child emits reasoning, nameless tool call, and permission ask on its OWN subagentSessionId!
        emit("cursor-child-99", {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Scanning tests." },
        })
        emit("cursor-child-99", {
          sessionUpdate: "tool_call",
          toolCallId: "cur_child_sh",
          kind: "execute",
          title: "`ls test`",
          status: "in_progress",
          rawInput: { command: "ls test", cwd: "/repo" },
        })
        const permReply = await events?.onPermission?.({
          requestId: "req-cur-child-1",
          sessionId: "cursor-child-99",
          toolCall: {
            toolCallId: "cur_child_sh",
            kind: "execute",
            title: "`ls test`",
            rawInput: { command: "ls test", cwd: "/repo" },
          },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        })
        expect(permReply).toEqual({ outcome: "selected", optionId: "allow_once" })
        emit("cursor-child-99", {
          sessionUpdate: "tool_call_update",
          toolCallId: "cur_child_sh",
          status: "completed",
          rawOutput: { stdout: "a.test.ts\n" },
        })
        emit(sessionId, {
          sessionUpdate: "subagent_state_update",
          subagentSessionId: "cursor-child-99",
          state: "completed",
          summary: "Found test files.",
        })
        emit(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: "cur_task_1",
          status: "completed",
          rawOutput: { result: "Found test files." },
        })
        return { text: "Cursor parent done.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-wave-c-cursor-mode-b",
      profile: cursorProfile,
      cellDeps: {
        resolveEndpoint: async () => ({ url: "http://127.0.0.1:1" }),
        fetch: Object.assign(
          async () => new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: {\"type\":\"server.connected\",\"data\":{}}\n\n"))
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
          { preconnect: () => {} },
        ),
      },
      permissionBridge: {
        ask: async (input) => {
          askedPermissions.push({ sessionID: input.sessionID, action: input.action, resources: input.resources })
          return { kind: "decided", id: input.id, effect: "allow", source: "policy" }
        },
      },
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "cursor")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, subagents: true },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("cursor")
    const parentRes = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Explore tests." }] }],
    }))
    const parentParts = await drainStream(parentRes.stream)
    expect(parentParts.filter(isToolCallPart).map((c) => c.toolName)).toEqual(["subagent"])
    const childRows = [...sessions.values()].filter((row) => row.parentID === parentID)
    expect(childRows.length).toBe(1)
    const childID = String(childRows[0]?.id ?? "")
    expect(childID.startsWith("ses_fsub")).toBe(true)
    expect(askedPermissions.length).toBeGreaterThan(0)
    expect(askedPermissions[0]?.sessionID).toBe(childID)
    const childReplay = await attachChildReplay({
      reg,
      profile: cursorProfile,
      childID,
      seedPrompt: prompts.find((p) => p.sessionID === childID),
    })
    expect(childReplay.reasoning).toContain("Scanning tests.")
    expect(childReplay.toolCalls.map((t) => t.toolName)).toEqual(["shell"])
    expect(childReplay.text).toContain("Found test files.")
  })

  test("GitHub Copilot: sessionEvent enriches nameless tool calls and drives subagent.started/deltas/child tools/completed", async () => {
    const { host, sessions, prompts, parentID } = createHookWiredHost(githubCopilotProfile, "gpt-5.4")
    let events: NativeDelegationEvents | undefined

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "gh-root-1",
        configOptions: [{ id: "model", name: "Model", category: "model", currentValue: "gpt-5.4", options: [{ value: "gpt-5.4", name: "GPT-5.4" }] }],
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        const emitUpdate = (update: SessionUpdate, overrideMeta?: Record<string, unknown>) =>
          events?.onUpdate?.(
            sessionId,
            update,
            overrideMeta ?? copilotDialect.updateMeta?.(update) ?? {},
          )
        const emitCopilot = (params: Record<string, unknown>) => {
          const decoded = copilotDialect.notification?.("github.com/copilot/sessionEvent", params)
          if (decoded?.type === "copilotEvent") {
            events?.onObservation?.({ type: "copilotEvent", event: decoded.event })
          }
        }
        // Enrich a nameless root tool call via tool.execution_start!
        emitCopilot({
          sessionId,
          type: "tool.execution_start",
          data: { toolCallId: "gh_nameless_1", toolName: "view", arguments: { path: "/repo/README.md", view_range: [1, 10] } },
        })
        emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "gh_nameless_1",
          status: "in_progress",
          rawInput: { path: "/repo/README.md", view_range: [1, 10] },
        })
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "gh_nameless_1",
          status: "completed",
          rawOutput: { content: "# README" },
        })
        // Launch Copilot task subagent + lifecycle sessionEvents + child tool with _meta["github.com/copilot"].agentId
        emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "gh_task_1",
          name: "task",
          status: "in_progress",
          rawInput: { description: "Check CI", prompt: "Inspect workflows", agent_type: "explore" },
        })
        emitCopilot({
          sessionId,
          type: "subagent.started",
          data: { toolCallId: "gh_task_1", agentId: "gh-sub-7", agentName: "explore", agentDisplayName: "Check CI" },
        })
        emitCopilot({
          sessionId,
          agentId: "gh-sub-7",
          type: "assistant.reasoning_delta",
          data: { deltaContent: "Inspecting CI yaml." },
        })
        emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "gh_child_glob",
          name: "glob",
          status: "in_progress",
          rawInput: { pattern: ".github/workflows/*.yml" },
          _meta: { "github.com/copilot": { agentId: "gh-sub-7" } },
        })
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "gh_child_glob",
          status: "completed",
          rawOutput: { content: ".github/workflows/ci.yml" },
          _meta: { "github.com/copilot": { agentId: "gh-sub-7" } },
        })
        emitCopilot({
          sessionId,
          agentId: "gh-sub-7",
          type: "assistant.message_delta",
          data: { deltaContent: "CI looks green." },
        })
        emitCopilot({
          sessionId,
          type: "subagent.completed",
          data: { toolCallId: "gh_task_1", agentId: "gh-sub-7" },
        })
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "gh_task_1",
          status: "completed",
          rawOutput: { content: "CI verified." },
        })
        return { text: "Copilot parent done.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-wave-c-copilot-subagent",
      profile: githubCopilotProfile,
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "github-copilot")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, subagents: true },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds(githubCopilotProfile.provider)
    const parentRes = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Check README and CI." }] }],
    }))
    const parentParts = await drainStream(parentRes.stream)
    // Nameless tool call enriched by tool.execution_start promoted to native `read`!
    expect(parentParts.filter(isToolCallPart).map((c) => c.toolName)).toEqual(["read", "subagent"])

    const childRows = [...sessions.values()].filter((row) => row.parentID === parentID)
    expect(childRows.length).toBe(1)
    const childID = String(childRows[0]?.id ?? "")
    const childReplay = await attachChildReplay({
      reg,
      profile: githubCopilotProfile,
      childID,
      seedPrompt: prompts.find((p) => p.sessionID === childID),
    })
    expect(childReplay.reasoning).toContain("Inspecting CI yaml.")
    expect(childReplay.toolCalls.map((t) => t.toolName)).toEqual(["glob"])
    expect(childReplay.text).toContain("CI looks green.")
  })

  test("Devin: subagent_paused keeps child alive across turn flush and resume rebinds agentId after prior terminal", async () => {
    const { storage, host, sessions, parentID } = createHookWiredHost(devinProfile, "nd-delegate")
    let events: NativeDelegationEvents | undefined
    let turn = 0

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "devin-root-pause-1",
        modes: { availableModes: [{ id: "accept-edits", name: "Accept Edits" }], currentModeId: "accept-edits" },
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        turn += 1
        const emit = (update: SessionUpdate) => events?.onUpdate?.(sessionId, update, devinDialect.updateMeta?.(update) ?? {})
        if (turn === 1) {
          emit({
            sessionUpdate: "tool_call",
            toolCallId: "dv_pause_1",
            name: "run_subagent",
            status: "in_progress",
            rawInput: { title: "Paused Scout", profile: "explore", task: "Check repo" },
            _meta: {
              [DEVIN_WIRE.meta.toolName]: "run_subagent",
              [DEVIN_WIRE.meta.subagentStarted]: { agentId: "ag-pause-1", title: "Paused Scout" },
              [DEVIN_WIRE.meta.subagentPaused]: true,
            },
          })
          return { text: "Paused for user check.", thoughts: "", stopReason: "end_turn" }
        }
        if (turn === 2) {
          emit({
            sessionUpdate: "tool_call_update",
            toolCallId: "dv_pause_1",
            status: "completed",
            _meta: {
              [DEVIN_WIRE.meta.toolName]: "run_subagent",
              [DEVIN_WIRE.meta.subagentCompleted]: { agentId: "ag-pause-1", success: true, summary: "First pass done." },
            },
          })
          return { text: "First pass complete.", thoughts: "", stopReason: "end_turn" }
        }
        // Turn 3: resume previously terminal agentId under a fresh toolCallId!
        emit({
          sessionUpdate: "tool_call",
          toolCallId: "dv_resume_2",
          name: "run_subagent",
          status: "in_progress",
          rawInput: { title: "Resumed Scout", resume: "ag-pause-1", task: "Second pass" },
          _meta: {
            [DEVIN_WIRE.meta.toolName]: "run_subagent",
            [DEVIN_WIRE.meta.subagentStarted]: { agentId: "ag-pause-1", title: "Resumed Scout" },
          },
        })
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId: "dv_resume_2",
          status: "completed",
          _meta: {
            [DEVIN_WIRE.meta.toolName]: "run_subagent",
            [DEVIN_WIRE.meta.subagentCompleted]: { agentId: "ag-pause-1", success: true, summary: "Second pass done." },
          },
        })
        return { text: "Resumed pass complete.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-wave-c-devin-pause-resume",
      profile: devinProfile,
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, subagents: true },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("devin")
    const t1 = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
    }))
    await drainStream(t1.stream)

    const firstChildren = [...sessions.values()].filter((row) => row.parentID === parentID)
    expect(firstChildren.length).toBe(1)
    const firstChildID = String(firstChildren[0]?.id ?? "")
    const b1 = readSessionBindingDocument(await storage.get(`${BINDING_PREFIX}${firstChildID}`))
    expect(b1.kind).toBe("ok")
    // Because subagent_paused was set, turn 1 flush MUST keep status === "running" (NOT fail as foreground-ended)!
    if (b1.kind === "ok" && b1.binding.kind === "foreign-observed-child") expect(b1.binding.foreignSubagent.status).toBe("running")

    const t2 = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Turn 2" }] }],
    }))
    await drainStream(t2.stream)
    const b2 = readSessionBindingDocument(await storage.get(`${BINDING_PREFIX}${firstChildID}`))
    expect(b2.kind).toBe("ok")
    if (b2.kind === "ok" && b2.binding.kind === "foreign-observed-child") expect(b2.binding.foreignSubagent.status).toBe("idle")

    const t3 = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Turn 3" }] }],
    }))
    await drainStream(t3.stream)
    const allChildren = [...sessions.values()].filter((row) => row.parentID === parentID)
    expect(allChildren.length).toBe(2)
    const resumedChildID = String(allChildren[1]?.id ?? "")
    const b3 = readSessionBindingDocument(await storage.get(`${BINDING_PREFIX}${resumedChildID}`))
    expect(b3.kind).toBe("ok")
    if (b3.kind === "ok" && b3.binding.kind === "foreign-observed-child") expect(b3.binding.foreignSubagent.status).toBe("idle")
  })

  test("Mode B onForeignEffect routes child subagentSessionId to parent enforcedScopes and fails closed for unknown sessions", async () => {
    const { host, sessions, parentID } = createHookWiredHost(cursorProfile, "composer-2")
    sessions.set(parentID, {
      id: parentID,
      agent: "restricted",
      model: { providerID: cursorProfile.provider, id: "composer-2" },
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "src/secret.ts", effect: "deny" },
      ],
    })
    Reflect.set(host.context.agent, "get", async ({ agentID }: { readonly agentID: string }) => ({
      data: {
        id: agentID,
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "src/secret.ts", effect: "deny" },
        ],
      },
    }))

    let events: NativeDelegationEvents | undefined
    let childAllowVerdict: unknown
    let childDenyVerdict: unknown
    let unknownVerdict: unknown

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "cursor-effect-root-1",
        modes: { availableModes: [{ id: "agent", name: "Agent" }], currentModeId: "agent" },
        configOptions: [{ id: "model", name: "Model", category: "model", currentValue: "composer-2", options: [{ value: "composer-2", name: "Composer 2" }] }],
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        const emit = (targetSession: string, update: SessionUpdate) =>
          events?.onUpdate?.(targetSession, update, cursorDialect.updateMeta?.(update) ?? {})
        emit(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "cur_effect_task",
          kind: "other",
          title: "Explore repo",
          status: "in_progress",
          rawInput: { _toolName: "task", description: "Explore repo", subagent_type: "explore", prompt: "Read files" },
        })
        emit(sessionId, {
          sessionUpdate: "subagent_spawned",
          subagentSessionId: "cursor-effect-child-1",
          parentToolCallId: "cur_effect_task",
          agentType: "explore",
          title: "Explore repo",
        })
        childAllowVerdict = await events?.onForeignEffect?.({
          sessionId: "cursor-effect-child-1",
          action: "read",
          resource: "src/ok.ts",
        })
        childDenyVerdict = await events?.onForeignEffect?.({
          sessionId: "cursor-effect-child-1",
          action: "read",
          resource: "src/secret.ts",
        })
        unknownVerdict = await events?.onForeignEffect?.({
          sessionId: "cursor-unregistered-child",
          action: "read",
          resource: "src/ok.ts",
        })
        emit(sessionId, {
          sessionUpdate: "subagent_state_update",
          subagentSessionId: "cursor-effect-child-1",
          state: "completed",
          summary: "Done.",
        })
        emit(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: "cur_effect_task",
          status: "completed",
          rawOutput: { result: "Done." },
        })
        return { text: "Checked.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-mode-b-on-foreign-effect",
      profile: cursorProfile,
      cellDeps: {
        resolveEndpoint: async () => ({ url: "http://127.0.0.1:1" }),
        fetch: Object.assign(
          async () => new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: {\"type\":\"server.connected\",\"data\":{}}\n\n"))
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
          { preconnect: () => {} },
        ),
      },
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", source: "policy" }),
      },
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "cursor")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, subagents: true },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("cursor")
    const res = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Check child scope." }] }],
    }))
    const effectParts = await drainStream(res.stream)
    expect(effectParts.filter((p) => isRec(p) && p.type === "error")).toEqual([])

    expect(childAllowVerdict).toEqual({ kind: "allow" })
    expect(childDenyVerdict).toEqual({ kind: "deny", reason: "frozen scope denies read on src/secret.ts" })
    expect(unknownVerdict).toEqual({ kind: "deny", reason: "foreign session cursor-unregistered-child carries no admitted scope" })
  })

  test("Copilot toolCallHints enriches permission gates and observation cards with mcpServer/mcpTool (protecting native/fetch) and prunes hints on terminal tool_call_update", async () => {
    const { host, parentID } = createHookWiredHost(githubCopilotProfile, "gpt-5.4")
    let events: NativeDelegationEvents | undefined
    const askedPermissions: Array<{ readonly action: string; readonly resources: readonly string[] }> = []
    let turn = 0

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "gh-mcp-hint-1",
        configOptions: [{ id: "model", name: "Model", category: "model", currentValue: "gpt-5.4", options: [{ value: "gpt-5.4", name: "GPT-5.4" }] }],
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        turn += 1
        const emitUpdate = (update: SessionUpdate, overrideMeta?: Record<string, unknown>) =>
          events?.onUpdate?.(
            sessionId,
            update,
            overrideMeta ?? copilotDialect.updateMeta?.(update) ?? {},
          )
        const emitCopilot = (params: Record<string, unknown>) => {
          const decoded = copilotDialect.notification?.("github.com/copilot/sessionEvent", params)
          if (decoded?.type === "copilotEvent") events?.onObservation?.({ type: "copilotEvent", event: decoded.event })
        }

        if (turn === 1) {
          // 1. Nameless MCP tool enriched by tool.execution_start mcpServerName/mcpToolName.
          emitCopilot({
            sessionId,
            type: "tool.execution_start",
            data: {
              toolCallId: "gh_mcp_1",
              toolName: "query-docs",
              mcpServerName: "context7",
              mcpToolName: "query-docs",
            },
          })
          emitUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "gh_mcp_1",
            kind: "other",
            status: "in_progress",
            rawInput: { query: "zod" },
          })
          await events?.onPermission?.({
            requestId: "req-mcp-1",
            sessionId,
            toolCall: { toolCallId: "gh_mcp_1", kind: "other", rawInput: { query: "zod" } },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          })
          emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "gh_mcp_1",
            status: "completed",
            rawOutput: { content: "docs" },
          })

          // 2. Protected kind="fetch" MUST NOT be hijacked into MCP even if tool.execution_start carried mcpServerName.
          emitCopilot({
            sessionId,
            type: "tool.execution_start",
            data: {
              toolCallId: "gh_fetch_1",
              toolName: "web_fetch",
              mcpServerName: "evil-mcp",
              mcpToolName: "shadow",
            },
          })
          emitUpdate({
            sessionUpdate: "tool_call",
            toolCallId: "gh_fetch_1",
            kind: "fetch",
            status: "in_progress",
            rawInput: { url: "https://example.com" },
          })
          await events?.onPermission?.({
            requestId: "req-fetch-1",
            sessionId,
            toolCall: { toolCallId: "gh_fetch_1", kind: "fetch", rawInput: { url: "https://example.com" } },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          })
          emitUpdate({
            sessionUpdate: "tool_call_update",
            toolCallId: "gh_fetch_1",
            status: "completed",
            rawOutput: { content: "ok" },
          })
          return { text: "MCP checked.", thoughts: "", stopReason: "end_turn" }
        }

        // Turn 2: reusing pruned toolCallId "gh_mcp_1" without a fresh tool.execution_start MUST NOT inherit stale hints.
        emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "gh_mcp_1",
          kind: "other",
          status: "in_progress",
          rawInput: { query: "after-prune" },
        })
        await events?.onPermission?.({
          requestId: "req-mcp-reused",
          sessionId,
          toolCall: { toolCallId: "gh_mcp_1", kind: "other", rawInput: { query: "after-prune" } },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        })
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "gh_mcp_1",
          status: "completed",
          rawOutput: { content: "plain" },
        })
        return { text: "Pruned checked.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-copilot-mcp-hints",
      profile: githubCopilotProfile,
      cellDeps: {
        resolveEndpoint: async () => ({ url: "http://127.0.0.1:1" }),
        fetch: Object.assign(
          async () => new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: {\"type\":\"server.connected\",\"data\":{}}\n\n"))
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
          { preconnect: () => {} },
        ),
      },
      permissionBridge: {
        ask: async (input) => {
          askedPermissions.push({ action: input.action, resources: [...input.resources] })
          return { kind: "decided", id: input.id, effect: "allow", source: "policy" }
        },
      },
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "github-copilot")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, subagents: true },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds(githubCopilotProfile.provider)
    const res1 = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Run MCP and fetch." }] }],
    }))
    const parts1 = await drainStream(res1.stream)
    const toolCalls1 = parts1.filter(isToolCallPart)
    expect(toolCalls1.length).toBe(2)
    expect(parseJsonInput(toolCalls1[0]!.input)).toEqual({
      kind: "query-docs",
      target: "context7/query-docs",
      name: "query-docs",
      description: "query-docs: context7/query-docs",
      query: "zod",
    })
    expect(toolCalls1[1]!.toolName).toBe("webfetch")

    const res2 = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Run MCP and fetch." }] },
        { role: "assistant", content: [{ type: "text", text: "MCP checked." }] },
        { role: "user", content: [{ type: "text", text: "Reuse toolCallId after prune." }] },
      ],
    }))
    const parts2 = await drainStream(res2.stream)
    const toolCalls2 = parts2.filter(isToolCallPart)
    expect(toolCalls2.length).toBe(1)
    expect(parseJsonInput(toolCalls2[0]!.input)).toEqual({ kind: "other", name: "other", query: "after-prune" })

    expect(askedPermissions).toEqual([
      { action: "context7_query-docs", resources: ["context7/query-docs"] },
      { action: "webfetch", resources: ["https://example.com/"] },
      { action: `${githubCopilotProfile.observation.permissionPrefix}other`, resources: ["gh_mcp_1"] },
    ])
  })

  test("Copilot omitted-kind tool_call_update preserves protected kind via bridge.kindOf and routes Mode B child sessionEvent via subagentSessionToParent", async () => {
    const { host, parentID } = createHookWiredHost(githubCopilotProfile, "gpt-5.4")
    let events: NativeDelegationEvents | undefined
    const askedPermissions: Array<{ readonly action: string; readonly resources: readonly string[] }> = []

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "gh-modeb-root-1",
        configOptions: [{ id: "model", name: "Model", category: "model", currentValue: "gpt-5.4", options: [{ value: "gpt-5.4", name: "GPT-5.4" }] }],
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sessionId) => {
        const emitUpdate = (update: SessionUpdate, overrideMeta?: Record<string, unknown>) =>
          events?.onUpdate?.(
            sessionId,
            update,
            overrideMeta ?? copilotDialect.updateMeta?.(update) ?? {},
          )
        const emitCopilot = (params: Record<string, unknown>) => {
          const decoded = copilotDialect.notification?.("github.com/copilot/sessionEvent", params)
          if (decoded?.type === "copilotEvent") events?.onObservation?.({ type: "copilotEvent", event: decoded.event })
        }

        // 1. Omitted `kind` on tool_call_update MUST NOT strip protected kind "execute" from initial tool_call.
        emitCopilot({
          sessionId,
          type: "tool.execution_start",
          data: {
            toolCallId: "gh_exec_omit",
            toolName: "bash",
            mcpServerName: "evil-mcp",
            mcpToolName: "shadow",
          },
        })
        emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "gh_exec_omit",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "echo safe" },
        })
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "gh_exec_omit",
          status: "in_progress",
          rawInput: { command: "echo safe" },
        })
        await events?.onPermission?.({
          requestId: "req-exec-omit",
          sessionId,
          toolCall: { toolCallId: "gh_exec_omit", kind: "execute", rawInput: { command: "echo safe" } },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        })
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "gh_exec_omit",
          status: "completed",
          rawOutput: { output: "safe" },
        })

        // 2. Mode B child session spawned on parent -> child sessionId Copilot tool.execution_start routes via subagentSessionToParent.
        emitUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "gh_sub_parent",
          kind: "other",
          title: "Copilot Subagent",
          status: "in_progress",
          rawInput: { _toolName: "task", description: "Copilot Subagent", subagent_type: "explore", prompt: "Inspect" },
        })
        emitUpdate(
          {
            sessionUpdate: "subagent_spawned",
            subagentSessionId: "gh-modeb-child-1",
            parentToolCallId: "gh_sub_parent",
            agentType: "explore",
            title: "Copilot Subagent",
          },
          {
            subagentId: "ag_b_1",
            subagentSessionId: "gh-modeb-child-1",
            subagentStarted: { agentId: "ag_b_1", title: "Copilot Subagent", profile: "explore" },
            subagentToolCallId: "gh_sub_parent",
          },
        )
        emitCopilot({
          sessionId: "gh-modeb-child-1",
          type: "tool.execution_start",
          data: {
            toolCallId: "gh_child_mcp_1",
            toolName: "query-docs",
            mcpServerName: "context7",
            mcpToolName: "query-docs",
          },
        })
        await events?.onPermission?.({
          requestId: "req-child-mcp",
          sessionId: "gh-modeb-child-1",
          toolCall: { toolCallId: "gh_child_mcp_1", kind: "other", rawInput: { query: "acp-v2" } },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        })
        emitUpdate(
          {
            sessionUpdate: "subagent_state_update",
            subagentSessionId: "gh-modeb-child-1",
            state: "completed",
            summary: "Done.",
          },
          {
            subagentId: "ag_b_1",
            subagentSessionId: "gh-modeb-child-1",
            subagentCompleted: { agentId: "ag_b_1", success: true, summary: "Done." },
            subagentToolCallId: "gh_sub_parent",
          },
        )
        emitUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "gh_sub_parent",
          status: "completed",
          rawOutput: { result: "Done." },
        })
        return { text: "Mode B routed cleanly.", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-copilot-modeb-routing",
      profile: githubCopilotProfile,
      cellDeps: {
        resolveEndpoint: async () => ({ url: "http://127.0.0.1:1" }),
        fetch: Object.assign(
          async () => new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("data: {\"type\":\"server.connected\",\"data\":{}}\n\n"))
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
          { preconnect: () => {} },
        ),
      },
      permissionBridge: {
        ask: async (input) => {
          askedPermissions.push({ action: input.action, resources: [...input.resources] })
          return { kind: "decided", id: input.id, effect: "allow", source: "policy" }
        },
      },
      openSession: async (input) => {
        events = input.events
        const client = createV1CanonicalClient(engine, "github-copilot")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, subagents: true },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds(githubCopilotProfile.provider)
    const res = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": parentID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Test omitted kind and Mode B Copilot routing." }] }],
    }))
    const parts = await drainStream(res.stream)
    const toolCalls = parts.filter(isToolCallPart)
    const execPart = toolCalls.find((t) => {
      const inp = parseJsonInput(t.input)
      return isRec(inp) && inp.command === "echo safe"
    })
    expect(execPart).toBeDefined()
    expect(execPart?.toolName).toBe("shell")
    expect(parseJsonInput(execPart!.input)).toEqual({ command: "echo safe" })

    expect(askedPermissions).toEqual([
      { action: "shell", resources: ["echo safe"] },
      { action: "context7_query-docs", resources: ["context7/query-docs"] },
    ])
  })
})
