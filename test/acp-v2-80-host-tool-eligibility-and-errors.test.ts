import { afterEach, describe, expect, test } from "bun:test"
import type {
  JSONObject,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import type { AcpEvents, McpServerEntry, PromptOutcome } from "../src/acp"
import type { HarnessEngine } from "../src/engine-port"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { REQUIRED_SERVER_CONTRACTS, admitServerHost } from "../src/host-compatibility"
import { devinProfile } from "../src/harnesses/devin"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { dispatchCellFor } from "../src/delegation/dispatch-cell"
import { setupDelegation } from "../src/delegation/server"
import { createOpenCodeSubagentCancelHandler } from "../src/opencode/mcp-bridge/subagent-cancel-tool"
import { filterEligibleHostTools, hasCodeModeExecuteTool, readOptionalHostTools } from "../src/opencode/mcp-bridge/host-tool-filter"
import {
  createNativeDelegationDriver,
  extractTrailingErroredToolCallIds,
  NATIVE_DELEGATION_FORK_HEADER,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationEvents,
  type NativePermissionBridge,
} from "../src/opencode/provider-adapter"
import type { CanonicalHarnessSession, NativeDelegationStore, OpenCodeSubagentPort, OpenHarnessSession, OwnedTrajectoryBinding } from "../src/opencode/provider-types"
import { attachForeignSession } from "../src/opencode/runtime/binding-attach"
import {
  classifyBridgeCall,
  finalizeSessionParkedHostToolsPreview,
  openRuntimeSessionMcpBridge,
  readHostMcpServersState,
  resolveSessionParkedHostToolsPreview,
} from "../src/opencode/runtime/mcp-bridge-session"

const resolveSessionParkedHostTools = async (
  runtime: ProviderRuntime,
  input: Parameters<typeof resolveSessionParkedHostToolsPreview>[1],
) => finalizeSessionParkedHostToolsPreview(runtime, await resolveSessionParkedHostToolsPreview(runtime, input))
import { ProviderRuntime, runtimeForDriver } from "../src/opencode/runtime/state"
import { NATIVE_CONSUMED_KEY, readConsumedStamp } from "../src/opencode/native-inputs"
import { pairStampWire } from "../src/opencode/inputs/pairing"
import { promptProjection } from "../src/opencode/runtime/request-markers"
import { collectStream, defaultConfigOptionsForRow, deferred, PLAN_16_PROVIDER_ROWS, userMsg } from "./support/acp-v2-71-barriers"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

const fnTool = (name: string, description = `Tool ${name}`): LanguageModelV3FunctionTool => ({
  type: "function",
  name,
  description,
  inputSchema: {
    type: "object",
    properties: { input: { type: "string" } },
  },
})

const createMemoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const postBridgeRpc = async (
  entry: McpServerEntry,
  body: Record<string, unknown>,
): Promise<{ readonly status: number; readonly json: Record<string, unknown> }> => {
  if (entry.type !== "http") throw new Error("expected http MCP server entry")
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (Array.isArray(entry.headers)) {
    for (const h of entry.headers) headers[h.name] = h.value
  } else if (entry.headers !== undefined) {
    for (const [k, v] of Object.entries(entry.headers)) headers[k] = v
  }
  const res = await fetch(entry.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  const parsed: unknown = await res.json()
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected JSON object from MCP bridge")
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(parsed)) out[k] = v
  return { status: res.status, json: out }
}

const listedToolNames = async (entry: McpServerEntry): Promise<string[]> => {
  const res = await postBridgeRpc(entry, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
  const result = res.json["result"]
  if (typeof result !== "object" || result === null || Array.isArray(result)) return []
  const tools = Reflect.get(result, "tools")
  if (!Array.isArray(tools)) return []
  return tools.flatMap((t) => {
    if (typeof t !== "object" || t === null || Array.isArray(t)) return []
    const name = Reflect.get(t, "name")
    return typeof name === "string" ? [name] : []
  })
}

const createCapturingPeer = (input: {
  readonly onNewSession?: (mcpServers: readonly McpServerEntry[] | undefined) => void
  readonly onLoadSession?: (mcpServers: readonly McpServerEntry[] | undefined) => void
  readonly onPrompt?: (args: {
    readonly sessionId: string
    readonly content: string
    readonly bridge: McpServerEntry | undefined
    readonly events: AcpEvents
  }) => Promise<PromptOutcome>
} = {}) => {
  const row = PLAN_16_PROVIDER_ROWS[0]!
  let sessionSeq = 0
  let lastBridge: McpServerEntry | undefined

  const openSession: OpenHarnessSession = async ({ events }): Promise<CanonicalHarnessSession> => {
    let alive = true
    const bridgesBySession = new Map<string, McpServerEntry | undefined>()
    const engine: HarnessEngine = {
      get alive() {
        return alive
      },
      newSession: async (_cwd, mcpServers) => {
        const sessionId = `fs_acp80_${++sessionSeq}`
        const bridge = mcpServers?.find((entry) => entry.name === "opencode-bridge")
        bridgesBySession.set(sessionId, bridge)
        lastBridge = bridge
        input.onNewSession?.(mcpServers)
        return {
          sessionId,
          modes: { currentModeId: row.defaultMode, availableModes: [{ id: row.defaultMode, name: row.defaultMode }] },
          configOptions: defaultConfigOptionsForRow(row, row.defaultModel, row.defaultThinking),
        }
      },
      loadSession: async (sessionId, _cwd, mcpServers) => {
        const bridge = mcpServers?.find((entry) => entry.name === "opencode-bridge")
        bridgesBySession.set(sessionId, bridge)
        lastBridge = bridge
        input.onLoadSession?.(mcpServers)
        return {
          modes: { currentModeId: row.defaultMode, availableModes: [{ id: row.defaultMode, name: row.defaultMode }] },
          configOptions: defaultConfigOptionsForRow(row, row.defaultModel, row.defaultThinking),
        }
      },
      setConfigOption: async () => ({
        configOptions: defaultConfigOptionsForRow(row, row.defaultModel, row.defaultThinking),
      }),
      setMode: async (_sid, modeId) => ({ currentModeId: modeId }),
      prompt: async (sessionId, content) => {
        const text = typeof content === "string"
          ? content
          : content.map((block) => ("text" in block ? block.text : "")).join("")
        if (input.onPrompt !== undefined) {
          return await input.onPrompt({ sessionId, content: text, bridge: bridgesBySession.get(sessionId), events })
        }
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
        return { stopReason: "end_turn", text: "ok", thoughts: "" }
      },
      cancel: async () => {},
      close: async () => {
        alive = false
      },
    }
    const baseClient = createV1CanonicalClient(engine, row.profile.id, row.profile.dialect.sessionSystemPromptMeta)
    const client = {
      ...baseClient,
      forkSession: async () => {
        const sessionId = `fs_acp80_fork_${++sessionSeq}`
        return {
          sessionId,
          observation: {
            modes: { currentModeId: row.defaultMode, availableModes: [{ id: row.defaultMode, name: row.defaultMode }] },
            configOptions: defaultConfigOptionsForRow(row, row.defaultModel, row.defaultThinking),
          },
        }
      },
    }
    return {
      client,
      get alive() {
        return alive
      },
      provenance: { path: row.provenancePath, version: "1.0.0" },
      capabilities: {
        initialized: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { fork: {} },
            mcpCapabilities: { http: true },
          },
        },
      },
      close: async () => {
        await engine.close()
      },
    }
  }

  return { openSession, lastBridge: () => lastBridge }
}

describe("ACP-V2-80 Slice 1: Explicit host-tool eligibility & Seat C N-2 degradation", () => {
  test("Code-Mode-enabled call.tools admits execute, question, skill, and ctx.tool.list-verified codemode:false custom tools while rejecting unverified tools", () => {
    const tools: LanguageModelV3FunctionTool[] = [
      fnTool("execute", "Run Code Mode script"),
      fnTool("question", "Ask user a question"),
      fnTool("skill", "Load skill"),
      fnTool("hivemind_orient", "Orient in Substrate"),
      fnTool("desk_list", "List Gemini Desk jobs"),
      fnTool("hmoc_steward_doctor", "Run Steward doctor"),
      fnTool("codemode_wrapped_tool", "Only inside execute"),
      fnTool("unregistered_custom", "Not in ctx.tool.list"),
    ]

    const eligible = filterEligibleHostTools({
      tools,
      hostTools: [
        { id: "execute", codemode: false },
        { id: "question", codemode: false },
        { id: "skill", codemode: false },
        { id: "hivemind_orient", codemode: false },
        { id: "desk_list", codemode: false },
        { id: "hmoc_steward_doctor", codemode: false },
        { id: "codemode_wrapped_tool", codemode: true },
      ],
      hostMcpServers: [],
    })

    expect(eligible.map((t) => t.name)).toEqual([
      "execute",
      "question",
      "skill",
      "hivemind_orient",
      "desk_list",
      "hmoc_steward_doctor",
    ])
    expect(hasCodeModeExecuteTool(tools)).toBe(true)
    expect(hasCodeModeExecuteTool({ execute: { description: "Run", input: {} } })).toBe(true)
    expect(hasCodeModeExecuteTool({ question: { description: "Ask", input: {} } })).toBe(false)
  })

  test("Code-Mode-disabled call.tools rejects all 18 Tier-C overlapped built-in FS/shell/search/task tools even if marked codemode:false, while admitting question, skill, and verified custom tools", () => {
    const overlappedBuiltins = [
      "read",
      "edit",
      "write",
      "patch",
      "apply_patch",
      "multiedit",
      "shell",
      "bash",
      "glob",
      "grep",
      "ls",
      "list",
      "webfetch",
      "websearch",
      "codesearch",
      "todowrite",
      "todoread",
      "notebookedit",
    ] as const

    const tools: LanguageModelV3FunctionTool[] = [
      ...overlappedBuiltins.map((name) => fnTool(name)),
      fnTool("question"),
      fnTool("skill"),
      fnTool("hivemind_checkpoint"),
    ]

    const eligible = filterEligibleHostTools({
      tools,
      hostTools: [
        ...overlappedBuiltins.map((id) => ({ id, codemode: false })),
        { id: "question", codemode: false },
        { id: "skill", codemode: false },
        { id: "hivemind_checkpoint", codemode: false },
      ],
      hostMcpServers: [],
    })

    expect(eligible.map((t) => t.name)).toEqual(["question", "skill", "hivemind_checkpoint"])
    expect(hasCodeModeExecuteTool(tools)).toBe(false)
  })

  test("subagent, opencode_subagent*, and ambient host MCP server tools are always excluded", () => {
    const tools: LanguageModelV3FunctionTool[] = [
      fnTool("execute"),
      fnTool("subagent"),
      fnTool("opencode_subagent"),
      fnTool("opencode_subagent_cancel"),
      fnTool("opencode_subagent_custom"),
      fnTool("context7_query-docs"),
      fnTool("mcp_tavily_search"),
      fnTool("exa_code_web_search_exa"),
      fnTool("hivemind_orient"),
    ]

    const eligible = filterEligibleHostTools({
      tools,
      hostTools: [
        { id: "subagent", codemode: false },
        { id: "opencode_subagent", codemode: false },
        { id: "opencode_subagent_cancel", codemode: false },
        { id: "opencode_subagent_custom", codemode: false },
        { id: "context7_query-docs", codemode: false, namespace: "context7" },
        { id: "mcp_tavily_search", codemode: false },
        { id: "exa_code_web_search_exa", codemode: false },
        { id: "hivemind_orient", codemode: false },
      ],
      hostMcpServers: ["context7", "tavily", "exa-code"],
    })

    expect(eligible.map((t) => t.name)).toEqual(["execute", "hivemind_orient"])
  })

  test("Seat C N-2: minimal VJ-5 host stub lacking ctx.tool.list degrades cleanly to { execute, question, skill } without widening REQUIRED_SERVER_CONTRACTS", async () => {
    expect(REQUIRED_SERVER_CONTRACTS.some((c) => c.contract.includes("tool.list"))).toBe(false)

    const cwd = `/tmp/acp80-s1-n2-${Math.random().toString(36).slice(2)}`
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    Reflect.deleteProperty(host.context.tool, "list")
    expect(admitServerHost(host.context).kind).toBe("admitted")
    expect(await readOptionalHostTools(host.context)).toBeUndefined()

    const throwingCtx = { tool: { list: async () => { throw new Error("unsupported") } } }
    expect(await readOptionalHostTools(throwingCtx)).toBeUndefined()

    const sessionID = "ses_acp80_s1_n2"
    Reflect.set(host.context.session, "get", async () => ({
      id: sessionID,
      agent: "build",
      permissions: [],
    }))
    const peer = createCapturingPeer()
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "hmoc-steward-acp",
      profile: devinProfile,
      bridge: true,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds(devinProfile.provider)
    const prompt = [userMsg("check degraded host tools")]
    const call: LanguageModelV3CallOptions = {
      headers: {
        "x-opencode-session-id": sessionID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      prompt,
      tools: [
        fnTool("execute"),
        fnTool("question"),
        fnTool("skill"),
        fnTool("read"),
        fnTool("bash"),
        fnTool("subagent"),
        fnTool("unverified_plugin_tool"),
      ],
      providerOptions: {
        [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(prompt) },
      },
    }
    const out = await collectStream((await reg.driver.doStream(call)).stream)
    expect(out.errorPart).toBeUndefined()
    const bridge = peer.lastBridge()
    expect(bridge).toBeDefined()
    expect(await listedToolNames(bridge!)).toEqual(["execute", "question", "skill"])
  })

  test("snapshot-less attachForeignSession (mid-turn reconnect without callTools) exposes wake-first tools only (0 parked host tools)", async () => {
    const cwd = `/tmp/acp80-s1-snapless-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_s1_snapless"
    const store = createMemoryStore()
    const peer = createCapturingPeer()
    const runtime = new ProviderRuntime({
      profile: devinProfile,
      cwd,
      storage: store,
      bridge: true,
      subagentPort: {
        listAgents: async () => [{ id: "researcher", mode: "subagent", providerID: "openai", modelID: "gpt-6" }],
        executeSubagent: async () => ({ sessionID: "ses_c1", status: "running", output: "ok" }),
      },
      listHostTools: async () => [
        { id: "execute", codemode: false },
        { id: "hivemind_orient", codemode: false },
      ],
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(async () => {
      for (const b of runtime.mcpBridges.values()) await b.close().catch(() => {})
      runtime.mcpBridges.clear()
    })

    runtime.activeAdmissionCalls.set(sessionID, {
      prompt: [userMsg("active turn")],
      tools: [fnTool("execute"), fnTool("hivemind_orient")],
    })

    const session = await peer.openSession({ cwd, events: {} })
    const binding: OwnedTrajectoryBinding = {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: sessionID,
      foreignSessionID: "fs_existing_1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
    }
    const attached = await attachForeignSession({
      runtime,
      binding,
      sessionID,
      session: {
        provenance: session.provenance,
        capabilities: session.capabilities,
        resumeSession: async (_host, sid, dir, attachIn) =>
          session.client.resumeSession(
            {
              sessionId: sid,
              cwd: dir,
              ...(attachIn?.mcpServers === undefined ? {} : { mcpServers: attachIn.mcpServers }),
            },
            attachIn,
          ),
      },
      hostSessionId: sessionID,
    })
    expect(attached.kind).toBe("attached")
    const bridge = peer.lastBridge()
    expect(bridge).toBeDefined()
    expect(await listedToolNames(bridge!)).toEqual(["opencode_subagent"])
  })
})

const deepFreeze = <T>(value: T): T => {
  if (value === null || typeof value !== "object") return value
  Object.freeze(value)
  for (const key of Object.keys(value)) {
    deepFreeze(Reflect.get(value, key))
  }
  return value
}

const parseBridgeToolResult = (rpcBody: Record<string, unknown>): { readonly isError: boolean; readonly text: string } => {
  const result = rpcBody["result"]
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    return { isError: true, text: JSON.stringify(rpcBody) }
  }
  const content = Reflect.get(result, "content")
  const items = Array.isArray(content) ? content : []
  const text = items
    .flatMap((part) => {
      if (typeof part !== "object" || part === null || Array.isArray(part)) return []
      const t = Reflect.get(part, "text")
      return typeof t === "string" ? [t] : []
    })
    .join("\n")
  return { isError: Reflect.get(result, "isError") === true, text }
}

const toolCallParts = (parts: readonly LanguageModelV3StreamPart[]) =>
  parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call")

describe("ACP-V2-80 Slice 2: Single-source preserveCodeMode symmetry & non-interrupting Tool.Error stamping", () => {
  test("execute toggles (present -> absent -> present) keep pairStampWire baselineDiverged === false across Turn-1 mint, Turn-2 continuation, and fork", async () => {
    const cwd = `/tmp/acp80-s2-cm-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_s2_cm"
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const codeModeSystem = [
      "You are a helpful coding agent.",
      "",
      "## Code Mode tools",
      "Use execute(code) to call workspace helpers.",
      "",
      "## Repo Rules",
      "Keep modules acyclic.",
    ].join("\n")
    const codeModeUpdate = "The Code Mode tool catalog has changed. Updated tools are listed below."
    const infos: Array<Record<string, unknown>> = [
      { id: "msg_u1", type: "user", text: "turn 1" },
      { id: "msg_sys_1", type: "system", text: codeModeUpdate },
    ]
    Reflect.set(host.context.session, "context", async () => infos)
    Reflect.set(host.context.session, "get", async () => ({
      id: sessionID,
      agent: "build",
      permissions: [],
    }))

    const journalEntries: Array<Record<string, unknown>> = []
    const peer = createCapturingPeer()
    let bridgeMode: boolean | "same-provider" | "same-provider-auto" = true
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "hmoc-steward-acp",
      profile: devinProfile,
      resolveBridge: () => bridgeMode,
      bridgeJournal: (entry) => journalEntries.push(entry),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const contextHook = host.sessionHooks.find(
      (h) => h.name === "context" && typeof h.options === "object" && h.options !== null && Reflect.get(h.options, "providerID") === devinProfile.provider,
    )
    expect(contextHook).toBeDefined()

    const runContextStamp = async (
      turnTools: Record<string, { description: string; input: Record<string, unknown> }>,
      wireMessages: Array<Record<string, unknown>>,
    ): Promise<JSONObject> => {
      const options: JSONObject = {}
      await contextHook!.callback({
        sessionID,
        agent: "build",
        model: { providerID: devinProfile.provider, id: "swe-2-high" },
        system: [{ text: codeModeSystem }],
        tools: turnTools,
        messages: wireMessages,
        options,
      })
      return options
    }

    // Turn 1: execute PRESENT + bridge enabled -> preserveCodeMode: true -> Code Mode preserved, baselineDiverged === false!
    const opts1 = await runContextStamp(
      { execute: { description: "Run JS", input: {} }, question: { description: "Ask", input: {} } },
      [
        { id: "msg_u1", role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "system", content: [{ type: "text", text: codeModeUpdate }] },
      ],
    )
    const stamp1 = readConsumedStamp(opts1[NATIVE_CONSUMED_KEY])
    expect(stamp1.kind).toBe("ok")
    if (stamp1.kind !== "ok") return
    expect(stamp1.stamp.preserveCodeMode).toBe(true)
    expect(stamp1.stamp.role.system).toContain("## Code Mode tools")
    expect(stamp1.stamp.role.updates).toContain(codeModeUpdate)

    const prompt1: LanguageModelV3Message[] = [
      { role: "system", content: codeModeSystem },
      userMsg("turn 1"),
      userMsg(`<system-update>\n${codeModeUpdate}\n</system-update>`),
    ]
    const pair1 = pairStampWire(
      stamp1.stamp,
      promptProjection(prompt1, { preserveCodeMode: stamp1.stamp.preserveCodeMode }),
    )
    expect("paired" in pair1 && pair1.baselineDiverged).toBe(false)

    const out1 = await collectStream(
      (await reg.driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: prompt1,
        tools: [fnTool("execute"), fnTool("question")],
        providerOptions: { [devinProfile.provider]: opts1 },
      })).stream,
    )
    expect(out1.errorPart).toBeUndefined()

    // Turn 2: execute ABSENT -> preserveCodeMode: false -> Code Mode stripped, baselineDiverged === false!
    infos.push({ id: "msg_a1", type: "assistant", text: "ok" }, { id: "msg_u2", type: "user", text: "turn 2" })
    const opts2 = await runContextStamp(
      { question: { description: "Ask", input: {} } },
      [
        { id: "msg_u1", role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "system", content: [{ type: "text", text: codeModeUpdate }] },
        { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "ok" }] },
        { id: "msg_u2", role: "user", content: [{ type: "text", text: "turn 2" }] },
      ],
    )
    const stamp2 = readConsumedStamp(opts2[NATIVE_CONSUMED_KEY])
    expect(stamp2.kind).toBe("ok")
    if (stamp2.kind !== "ok") return
    expect(stamp2.stamp.preserveCodeMode ?? false).toBe(false)
    expect(stamp2.stamp.role.system).not.toContain("## Code Mode tools")
    expect(stamp2.stamp.role.updates).toEqual([])

    const prompt2: LanguageModelV3Message[] = [
      { role: "system", content: codeModeSystem },
      userMsg("turn 1"),
      userMsg(`<system-update>\n${codeModeUpdate}\n</system-update>`),
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      userMsg("turn 2"),
    ]
    const pair2 = pairStampWire(
      stamp2.stamp,
      promptProjection(prompt2, { preserveCodeMode: stamp2.stamp.preserveCodeMode }),
    )
    expect("paired" in pair2 && pair2.baselineDiverged).toBe(false)

    const out2 = await collectStream(
      (await reg.driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: prompt2,
        tools: [fnTool("question")],
        providerOptions: { [devinProfile.provider]: opts2 },
      })).stream,
    )
    expect(out2.errorPart).toBeUndefined()

    // Turn 3: execute PRESENT again -> preserveCodeMode: true -> baselineDiverged === false!
    infos.push({ id: "msg_a2", type: "assistant", text: "ok" }, { id: "msg_u3", type: "user", text: "turn 3" })
    const opts3 = await runContextStamp(
      { execute: { description: "Run JS", input: {} } },
      [
        { id: "msg_u1", role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "system", content: [{ type: "text", text: codeModeUpdate }] },
        { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "ok" }] },
        { id: "msg_u2", role: "user", content: [{ type: "text", text: "turn 2" }] },
        { id: "msg_a2", role: "assistant", content: [{ type: "text", text: "ok" }] },
        { id: "msg_u3", role: "user", content: [{ type: "text", text: "turn 3" }] },
      ],
    )
    const stamp3 = readConsumedStamp(opts3[NATIVE_CONSUMED_KEY])
    expect(stamp3.kind).toBe("ok")
    if (stamp3.kind !== "ok") return
    expect(stamp3.stamp.preserveCodeMode).toBe(true)
    const prompt3: LanguageModelV3Message[] = [
      ...prompt2,
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      userMsg("turn 3"),
    ]
    const out3 = await collectStream(
      (await reg.driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: prompt3,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: opts3 },
      })).stream,
    )
    expect(out3.errorPart).toBeUndefined()

    // Fork with execute PRESENT -> fork-session.ts threads preserveCodeMode: true -> baselineDiverged === false!
    const forkSessionID = "ses_acp80_s2_cm_fork"
    const forkInfos: Array<Record<string, unknown>> = [
      ...infos,
      { id: "msg_a3", type: "assistant", text: "ok" },
      { id: "msg_u4", type: "user", text: "fork turn" },
    ]
    Reflect.set(host.context.session, "context", async () => forkInfos)
    Reflect.set(host.context.session, "get", async ({ sessionID: sid }: { sessionID: string }) => ({
      id: sid,
      agent: "build",
      permissions: [],
    }))
    const forkOpts: JSONObject = {}
    await contextHook!.callback({
      sessionID: forkSessionID,
      agent: "build",
      model: { providerID: devinProfile.provider, id: "swe-2-high" },
      system: [{ text: codeModeSystem }],
      tools: { execute: { description: "Run JS", input: {} } },
      messages: [
        { id: "msg_u1", role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "system", content: [{ type: "text", text: codeModeUpdate }] },
        { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "ok" }] },
        { id: "msg_u2", role: "user", content: [{ type: "text", text: "turn 2" }] },
        { id: "msg_a2", role: "assistant", content: [{ type: "text", text: "ok" }] },
        { id: "msg_u3", role: "user", content: [{ type: "text", text: "turn 3" }] },
        { id: "msg_a3", role: "assistant", content: [{ type: "text", text: "ok" }] },
        { id: "msg_u4", role: "user", content: [{ type: "text", text: "fork turn" }] },
      ],
      options: forkOpts,
    })
    const forkPrompt: LanguageModelV3Message[] = [
      ...prompt3,
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      userMsg("fork turn"),
    ]
    const outFork = await collectStream(
      (await reg.driver.doStream({
        headers: {
          "x-opencode-session-id": forkSessionID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_FORK_HEADER]: sessionID,
        },
        prompt: forkPrompt,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: forkOpts },
      })).stream,
    )
    expect(outFork.errorPart).toBeUndefined()

    // Bridge disabled (bridge: false) MUST force preserveCodeMode: false even when execute is in tools!
    bridgeMode = false
    const optsDisabled = await runContextStamp(
      { execute: { description: "Run JS", input: {} } },
      [{ id: "msg_u1", role: "user", content: [{ type: "text", text: "turn 1" }] }],
    )
    const stampDisabled = readConsumedStamp(optsDisabled[NATIVE_CONSUMED_KEY])
    expect(stampDisabled.kind).toBe("ok")
    if (stampDisabled.kind === "ok") {
      expect(stampDisabled.stamp.preserveCodeMode ?? false).toBe(false)
      expect(stampDisabled.stamp.role.system).not.toContain("## Code Mode tools")
    }

    // Zero role-baseline-diverged journal events across all 3 turns!
    expect(journalEntries.filter((e) => e["event"] === "role-baseline-diverged")).toHaveLength(0)

    // Stamp validation rejects malformed preserveCodeMode and erroredToolCallIds.
    expect(readConsumedStamp({ ...stamp1.stamp, preserveCodeMode: "yes" }).kind).toBe("invalid")
    expect(readConsumedStamp({ ...stamp1.stamp, erroredToolCallIds: [123] }).kind).toBe("invalid")
    expect(readConsumedStamp({ ...stamp1.stamp, erroredToolCallIds: [""] }).kind).toBe("invalid")
  })

  test("frozen event.messages remain unmutated while non-interrupting Tool.Error stamps erroredToolCallIds and delivers isError:true + single [TOOL_ERROR] prefix across aisdk.ts flattening", async () => {
    const cwd = `/tmp/acp80-s2-err-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_s2_err"
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    Reflect.set(host.context.session, "context", async () => [
      { id: "msg_u1", type: "user", text: "run failing execute" },
    ])
    Reflect.set(host.context.session, "get", async () => ({
      id: sessionID,
      agent: "build",
      permissions: [],
    }))

    const observedHttpResults: Array<{ readonly isError: boolean; readonly text: string }> = []
    const peer = createCapturingPeer({
      onPrompt: async ({ sessionId, bridge, events }) => {
        const res1 = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "bad()" } },
        })
        observedHttpResults.push(parseBridgeToolResult(res1.json))
        const res2 = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "alreadyPrefixed()" } },
        })
        observedHttpResults.push(parseBridgeToolResult(res2.json))
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "handled errors" } }, {})
        return { stopReason: "end_turn", text: "handled errors", thoughts: "" }
      },
    })

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "hmoc-steward-acp",
      profile: devinProfile,
      bridge: true,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const contextHook = host.sessionHooks.find(
      (h) => h.name === "context" && typeof h.options === "object" && h.options !== null && Reflect.get(h.options, "providerID") === devinProfile.provider,
    )
    expect(contextHook).toBeDefined()

    // Step 1: parks on first execute call.
    const opts1: JSONObject = {}
    await contextHook!.callback({
      sessionID,
      agent: "build",
      model: { providerID: devinProfile.provider, id: "swe-2-high" },
      system: [{ text: "System prompt" }],
      tools: { execute: { description: "Run JS", input: {} } },
      messages: deepFreeze([{ id: "msg_u1", role: "user", content: [{ type: "text", text: "run failing execute" }] }]),
      options: opts1,
    })
    const step1Prompt: LanguageModelV3Message[] = [
      { role: "system", content: "System prompt" },
      userMsg("run failing execute"),
    ]
    const step1 = await collectStream(
      (await reg.driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: step1Prompt,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: opts1 },
      })).stream,
    )
    const calls1 = toolCallParts(step1.parts)
    expect(calls1).toHaveLength(1)
    const callId1 = calls1[0]!.toolCallId

    // Step 2: deeply frozen event.messages carries OpenCode native ToolResultPart with result.type === "error".
    // OpenCode aisdk.ts flattens it to output: { type: "text", value: "ReferenceError: bad is not defined" } on call.prompt!
    const frozenStep2Messages = deepFreeze([
      { id: "msg_u1", role: "user", content: [{ type: "text", text: "run failing execute" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", id: callId1, name: "execute", input: { code: "bad()" } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: callId1,
            name: "execute",
            result: { type: "error", value: "ReferenceError: bad is not defined" },
          },
        ],
      },
    ])
    const opts2: JSONObject = {}
    await contextHook!.callback({
      sessionID,
      agent: "build",
      model: { providerID: devinProfile.provider, id: "swe-2-high" },
      system: [{ text: "System prompt" }],
      tools: { execute: { description: "Run JS", input: {} } },
      messages: frozenStep2Messages,
      options: opts2,
    })
    const stamp2 = readConsumedStamp(opts2[NATIVE_CONSUMED_KEY])
    expect(stamp2.kind).toBe("ok")
    if (stamp2.kind !== "ok") return
    expect(stamp2.stamp.erroredToolCallIds).toEqual([callId1])

    const step2Prompt: LanguageModelV3Message[] = [
      ...step1Prompt,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: callId1, toolName: "execute", input: { code: "bad()" } }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: callId1,
            toolName: "execute",
            // Flattened to type: "text" exactly as OpenCode aisdk.ts:583-587 does!
            output: { type: "text", value: "ReferenceError: bad is not defined" },
          },
        ],
      },
    ]
    const step2 = await collectStream(
      (await reg.driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: step2Prompt,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: opts2 },
      })).stream,
    )
    const calls2 = toolCallParts(step2.parts)
    expect(calls2).toHaveLength(1)
    const callId2 = calls2[0]!.toolCallId

    // Step 3: already prefixed with [TOOL_ERROR] via error-text -> MUST NOT double-prefix!
    const step3Prompt: LanguageModelV3Message[] = [
      ...step2Prompt,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: callId2, toolName: "execute", input: { code: "alreadyPrefixed()" } }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: callId2,
            toolName: "execute",
            output: { type: "error-text", value: "[TOOL_ERROR] already tagged failure" },
          },
        ],
      },
    ]
    const step3 = await collectStream(
      (await reg.driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: step3Prompt,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: opts2 },
      })).stream,
    )
    expect(step3.errorPart).toBeUndefined()
    expect(step3.text).toBe("handled errors")
    expect(observedHttpResults).toEqual([
      { isError: true, text: "[TOOL_ERROR] ReferenceError: bad is not defined" },
      { isError: true, text: "[TOOL_ERROR] already tagged failure" },
    ])
  })
})

describe("ACP-V2-80 Slice 3: same-provider-auto activation, cold-restart Turn-2 forwarding & Turn-2+ -32601", () => {
  test("bridge: same-provider-auto with zero custom subagents opens opencode-bridge for eligible host tools (omitting opencode_subagent*) on Turn 1 AND cold-restarted Turn 2, while skipping when no eligible tools exist", async () => {
    const cwd = `/tmp/acp80-s3-auto-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_s3_auto"
    const store = createMemoryStore()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const rootParentage = async () => ({ kind: "root" as const })
    const allowAllScope = async () => ({
      kind: "resolved" as const,
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" as const }],
      complete: true,
    })
    // Subagent port has ONLY another foreign harness's agent (zero eligible same-provider/native custom agents!).
    const zeroSameProviderPort = {
      listAgents: async () => [{ id: "cursor-delegate", mode: "subagent" as const, providerID: "cursor", modelID: "grok-4.7" }],
      executeSubagent: async () => ({ sessionID: "ses_unused", status: "running" as const, output: "ok" }),
      cancelSubagents: async () => ({ status: "cancelled" as const, cancelled: [], alreadyFinished: [], notFound: [], children: [] }),
    }
    const listHostTools = async () => [
      { id: "execute", codemode: false },
      { id: "question", codemode: false },
      { id: "hivemind_orient", codemode: false },
    ]

    // 1. Turn 1 with eligible host tools -> opens opencode-bridge, advertises ONLY eligible host tools (NO opencode_subagent*).
    const peer1 = createCapturingPeer()
    const driver1 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      bridge: "same-provider-auto",
      subagentPort: zeroSameProviderPort,
      listHostTools,
      listHostMcpServers: async () => [],
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer1.openSession,
    })
    cleanups.push(() => driver1.close())

    const p1 = [userMsg("turn 1 auto")]
    const out1 = await collectStream(
      (await driver1.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p1,
        tools: [fnTool("execute"), fnTool("hivemind_orient"), fnTool("read"), fnTool("subagent")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p1) } },
      })).stream,
    )
    expect(out1.errorPart).toBeUndefined()
    const bridge1 = peer1.lastBridge()
    expect(bridge1).toBeDefined()
    expect(await listedToolNames(bridge1!)).toEqual(["execute", "hivemind_orient"])

    // 2. Cold restart (brand-new driver2 over the SAME persisted storage) -> Turn 2 continuation via admission-continuation.ts!
    // MUST forward input.call.tools into attachForeignSession so opencode-bridge opens at session/load immediately!
    let loadBridgeTools: string[] = []
    const peer2 = createCapturingPeer({
      onPrompt: async ({ sessionId, bridge, events }) => {
        if (bridge !== undefined) loadBridgeTools = await listedToolNames(bridge)
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cold_ok" } }, {})
        return { stopReason: "end_turn", text: "cold_ok", thoughts: "" }
      },
    })
    const driver2 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      bridge: "same-provider-auto",
      subagentPort: zeroSameProviderPort,
      listHostTools,
      listHostMcpServers: async () => [],
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer2.openSession,
    })
    cleanups.push(() => driver2.close())

    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      userMsg("turn 2 after cold restart"),
    ]
    const out2 = await collectStream(
      (await driver2.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p2,
        tools: [fnTool("question"), fnTool("hivemind_orient"), fnTool("bash")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p2) } },
      })).stream,
    )
    expect(out2.errorPart).toBeUndefined()
    expect(out2.text).toBe("cold_ok")
    expect(peer2.lastBridge()).toBeDefined()
    expect(loadBridgeTools).toEqual(["question", "hivemind_orient"])

    // 3. No eligible host tools and zero same-provider custom agents -> bridge NOT opened.
    const sidEmpty = "ses_acp80_s3_auto_empty"
    const peerEmpty = createCapturingPeer()
    const driverEmpty = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: `${cwd}-empty`,
      storage: createMemoryStore(),
      bridge: "same-provider-auto",
      subagentPort: zeroSameProviderPort,
      listHostTools,
      listHostMcpServers: async () => [],
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peerEmpty.openSession,
    })
    cleanups.push(() => driverEmpty.close())
    const pEmpty = [userMsg("no eligible tools")]
    const outEmpty = await collectStream(
      (await driverEmpty.doStream({
        headers: { "x-opencode-session-id": sidEmpty, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: pEmpty,
        tools: [fnTool("read"), fnTool("bash"), fnTool("subagent")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: simulatedNativeIds(devinProfile.provider).stamp(pEmpty) } },
      })).stream,
    )
    expect(outEmpty.errorPart).toBeUndefined()
    expect(peerEmpty.lastBridge()).toBeUndefined()
  })

  test("bridge: false stays strictly fail-closed even when eligible host tools are present", async () => {
    const cwd = `/tmp/acp80-s3-false-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_s3_false"
    const peer = createCapturingPeer()
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createMemoryStore(),
      bridge: false,
      listHostTools: async () => [{ id: "execute", codemode: false }, { id: "hivemind_orient", codemode: false }],
      sessionParentage: async () => ({ kind: "root" }),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }], complete: true }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("bridge disabled")]
    const out = await collectStream(
      (await driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p1,
        tools: [fnTool("execute"), fnTool("question"), fnTool("skill"), fnTool("hivemind_orient")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: simulatedNativeIds(devinProfile.provider).stamp(p1) } },
      })).stream,
    )
    expect(out.errorPart).toBeUndefined()
    expect(peer.lastBridge()).toBeUndefined()
  })

  test("Turn-2+ tool removal refreshes live bridge and fails closed with JSON-RPC -32601 (Unknown tool) when peer invokes a removed tool", async () => {
    const cwd = `/tmp/acp80-s3-32601-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_s3_32601"
    const stamp = simulatedNativeIds(devinProfile.provider)
    let turnNum = 0
    const turn2RemovedErrors: Array<Record<string, unknown>> = []
    let turn2ExecuteRes: { readonly isError: boolean; readonly text: string } | undefined
    let turn3RemovedError: Record<string, unknown> | undefined

    const peer = createCapturingPeer({
      onPrompt: async ({ sessionId, bridge, events }) => {
        turnNum += 1
        if (turnNum === 1) {
          events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "t1_ok" } }, {})
          return { stopReason: "end_turn", text: "t1_ok", thoughts: "" }
        }
        if (turnNum === 2) {
          // Invoke two tools that were present on Turn 1 but removed on Turn 2 -> BOTH MUST return -32601 without parking!
          const remQ = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: { name: "question", arguments: { prompt: "removed" } },
          })
          const remCustom = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: { name: "hivemind_orient", arguments: {} },
          })
          turn2RemovedErrors.push(remQ.json, remCustom.json)
          // Still-eligible execute MUST continue parking & resuming cleanly!
          const execRes = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: { name: "execute", arguments: { code: "2+2" } },
          })
          turn2ExecuteRes = parseBridgeToolResult(execRes.json)
          events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `t2:${turn2ExecuteRes.text}` } }, {})
          return { stopReason: "end_turn", text: `t2:${turn2ExecuteRes.text}`, thoughts: "" }
        }
        // Turn 3: all host tools removed -> execute MUST also return -32601!
        const remExec = await postBridgeRpc(bridge!, {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "3+3" } },
        })
        turn3RemovedError = remExec.json
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "t3_ok" } }, {})
        return { stopReason: "end_turn", text: "t3_ok", thoughts: "" }
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createMemoryStore(),
      bridge: true,
      listHostTools: async () => [
        { id: "execute", codemode: false },
        { id: "question", codemode: false },
        { id: "hivemind_orient", codemode: false },
      ],
      listHostMcpServers: async () => [],
      sessionParentage: async () => ({ kind: "root" }),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }], complete: true }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    // Turn 1: [execute, question, hivemind_orient]
    const p1 = [userMsg("turn 1")]
    const out1 = await collectStream(
      (await driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p1,
        tools: [fnTool("execute"), fnTool("question"), fnTool("hivemind_orient")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p1) } },
      })).stream,
    )
    expect(out1.errorPart).toBeUndefined()
    expect(await listedToolNames(peer.lastBridge()!)).toEqual(["execute", "question", "hivemind_orient"])

    // Turn 2: question and hivemind_orient removed; only execute remains!
    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "text", text: "t1_ok" }] },
      userMsg("turn 2"),
    ]
    const step1OfT2 = await collectStream(
      (await driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p2,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p2) } },
      })).stream,
    )
    const calls = toolCallParts(step1OfT2.parts)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.toolName).toBe("execute")
    expect(await listedToolNames(peer.lastBridge()!)).toEqual(["execute"])

    const p2Step2: LanguageModelV3Message[] = [
      ...p2,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: calls[0]!.toolCallId, toolName: "execute", input: { code: "2+2" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: calls[0]!.toolCallId, toolName: "execute", output: { type: "text", value: "4" } }] },
    ]
    const out2 = await collectStream(
      (await driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p2Step2,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p2) } },
      })).stream,
    )
    expect(out2.errorPart).toBeUndefined()
    expect(out2.text).toBe("t2:4")
    expect(turn2RemovedErrors).toEqual([
      { jsonrpc: "2.0", id: 10, error: { code: -32601, message: "Unknown tool: question" } },
      { jsonrpc: "2.0", id: 11, error: { code: -32601, message: "Unknown tool: hivemind_orient" } },
    ])
    expect(turn2ExecuteRes).toEqual({ isError: false, text: "4" })

    // Turn 3: ALL host tools removed (`tools: []`) -> execute returns -32601!
    const p3: LanguageModelV3Message[] = [
      ...p2,
      { role: "assistant", content: [{ type: "text", text: "t2:4" }] },
      userMsg("turn 3"),
    ]
    const out3 = await collectStream(
      (await driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p3,
        tools: [],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p3) } },
      })).stream,
    )
    expect(out3.errorPart).toBeUndefined()
    expect(out3.text).toBe("t3_ok")
    expect(await listedToolNames(peer.lastBridge()!)).toEqual([])
    expect(turn3RemovedError).toEqual({
      jsonrpc: "2.0",
      id: 20,
      error: { code: -32601, message: "Unknown tool: execute" },
    })
  })

  test("Seat A #3 + Seat B #15: same-provider-auto with zero custom agents rejects tools/call opencode_subagent* with -32601, enforces direct cancel handler, and refreshes warm Turn-2+ subagent exposure", async () => {
    const cwd = `/tmp/acp80-s3-autoguard-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_s3_autoguard"
    const stamp = simulatedNativeIds(devinProfile.provider)
    let customAgents: Array<{ readonly id: string; readonly mode: string; readonly hidden: boolean; readonly providerID: string; readonly modelID: string }> = [
      { id: "other-worker", mode: "subagent", hidden: false, providerID: "antigravity", modelID: "gemini-4-neon" },
    ]
    const subagentPort: OpenCodeSubagentPort = {
      listAgents: async () => customAgents,
      executeSubagent: async () => ({ sessionID: "ses_child", status: "running", output: "running" }),
      cancelSubagents: async () => ({ status: "completed", children: [] }),
    }

    const cancelDirect = createOpenCodeSubagentCancelHandler({
      parentSessionID: sessionID,
      harnessProviderID: devinProfile.provider,
      internalAgent: devinProfile.internalAgent,
      subagentPort,
      resolveBridge: () => "same-provider-auto",
      readContinuation: async () => ({ kind: "identified", identity: { parentID: sessionID, agent: "other-worker" } }),
    })
    const directRes = await cancelDirect({ sessionID: "ses_child" }, new AbortController().signal)
    expect(directRes.isError).toBe(true)
    expect(directRes.content[0]?.text).toContain("same-provider-auto")

    let turn = 0
    const turn1RpcErrors: Array<Record<string, unknown>> = []
    const peer = createCapturingPeer({
      onPrompt: async ({ sessionId, bridge, events }) => {
        turn += 1
        if (turn === 1) {
          const launchCall = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 31,
            method: "tools/call",
            params: { name: "opencode_subagent", arguments: { agent: "other-worker", prompt: "hi" } },
          })
          const cancelCall = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 32,
            method: "tools/call",
            params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_child" } },
          })
          turn1RpcErrors.push(launchCall.json, cancelCall.json)
        }
        events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok_${turn}` } }, {})
        return { stopReason: "end_turn", text: `ok_${turn}`, thoughts: "" }
      },
    })
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createMemoryStore(),
      bridge: "same-provider-auto",
      subagentPort,
      listHostTools: async () => [{ id: "execute", codemode: false }],
      sessionParentage: async () => ({ kind: "root" }),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }], complete: true }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())
    const rt = runtimeForDriver(driver)!

    const p1 = [userMsg("turn 1 zero custom agents")]
    const out1 = await collectStream(
      (await driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p1,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p1) } },
      })).stream,
    )
    expect(out1.errorPart).toBeUndefined()
    expect(turn1RpcErrors).toEqual([
      { jsonrpc: "2.0", id: 31, error: { code: -32601, message: "Unknown tool: opencode_subagent" } },
      { jsonrpc: "2.0", id: 32, error: { code: -32601, message: "Unknown tool: opencode_subagent_cancel" } },
    ])
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: [sessionID],
        call: { name: "mcp__opencode-bridge__opencode_subagent" },
      }).kind,
    ).toBe("fail-closed")

    customAgents = [
      { id: "devin-worker", mode: "subagent", hidden: false, providerID: devinProfile.provider, modelID: "swe-2" },
    ]
    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "text", text: "ok_1" }] },
      userMsg("turn 2 custom agent added"),
    ]
    const out2 = await collectStream(
      (await driver.doStream({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p2,
        tools: [fnTool("execute")],
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p2) } },
      })).stream,
    )
    expect(out2.errorPart).toBeUndefined()
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: [sessionID],
        call: { name: "mcp__opencode-bridge__opencode_subagent" },
      }),
    ).toMatchObject({ kind: "direct-wake-subagent", server: "opencode-bridge", tool: "opencode_subagent" })
  })

  test("Seat A #6: extractErroredToolCallIds prioritizes toolCallId/callID over part.id on type==='tool' parts", async () => {
    const cwd = `/tmp/acp80-s6-callid-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_s6"
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    Reflect.set(host.context.session, "context", async () => [{ id: "msg_u1", type: "user", text: "hi" }])
    Reflect.set(host.context.session, "get", async () => ({ id: sessionID, agent: "build", permissions: [] }))
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "hmoc-steward-acp",
      profile: devinProfile,
      bridge: true,
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })
    const contextHook = host.sessionHooks.find(
      (h) => h.name === "context" && typeof h.options === "object" && h.options !== null && Reflect.get(h.options, "providerID") === devinProfile.provider,
    )
    expect(contextHook).toBeDefined()
    const opts: JSONObject = {}
    await contextHook!.callback({
      sessionID,
      agent: "build",
      model: { providerID: devinProfile.provider, id: "swe-2-high" },
      system: [{ text: "System prompt" }],
      tools: { execute: { description: "Run JS", input: {} } },
      messages: deepFreeze([
        {
          id: "msg_a1",
          role: "assistant",
          parts: [
            {
              type: "tool",
              id: "prt_outer_999",
              callID: "pk_actual_call_77",
              tool: "execute",
              state: { status: "error", error: "failed" },
            },
          ],
        },
      ]),
      options: opts,
    })
    const stamp = readConsumedStamp(opts[NATIVE_CONSUMED_KEY])
    expect(stamp.kind).toBe("ok")
    if (stamp.kind === "ok") {
      expect(stamp.stamp.erroredToolCallIds).toEqual(["pk_actual_call_77"])
    }
  })
})

describe("Plan 18 Wave 1: R-04 fail-closed filter, R-18 dormant warm bridge, N-09 trailing errored call IDs, and N-11 runtime-owned state", () => {
  test("R-04 / F-03: unknown or rejecting listHostMcpServers fails closed to { execute, question, skill }, and normalizedOpenCodeName strips hyphenated/punctuated MCP prefixes", async () => {
    const tools: LanguageModelV3FunctionTool[] = [
      fnTool("execute"),
      fnTool("question"),
      fnTool("skill"),
      fnTool("hivemind_orient"),
      fnTool("my-mcp_v2_search"),
      fnTool("my_mcp_v2_fetch"),
    ]
    const hostTools = [
      { id: "execute", codemode: false },
      { id: "question", codemode: false },
      { id: "skill", codemode: false },
      { id: "hivemind_orient", codemode: false },
      { id: "my-mcp_v2_search", codemode: false },
      { id: "my_mcp_v2_fetch", codemode: false },
    ]

    // Omitted hostMcpServers -> fail closed to built-ins only!
    expect(filterEligibleHostTools({ tools, hostTools }).map((t) => t.name)).toEqual(["execute", "question", "skill"])
    // Explicit hostMcpServersKnown: false -> fail closed even if an array is supplied.
    expect(filterEligibleHostTools({ tools, hostTools, hostMcpServers: [], hostMcpServersKnown: false }).map((t) => t.name)).toEqual([
      "execute",
      "question",
      "skill",
    ])
    // Known hostMcpServers with punctuated name "my-mcp.v2" strips both hyphenated & underscored prefixes while admitting hivemind_orient!
    expect(filterEligibleHostTools({ tools, hostTools, hostMcpServers: ["my-mcp.v2"] }).map((t) => t.name)).toEqual([
      "execute",
      "question",
      "skill",
      "hivemind_orient",
    ])

    // Runtime resolveSessionParkedHostTools with rejecting listHostMcpServers fails closed to built-ins only!
    const rt = new ProviderRuntime({
      profile: devinProfile,
      cwd: `/tmp/acp80-w1-r04-${Math.random().toString(36).slice(2)}`,
      storage: createMemoryStore(),
      bridge: true,
      listHostTools: async () => hostTools,
      listHostMcpServers: async () => { throw new Error("mcp.list unavailable") },
      spawnEngine: async () => { throw new Error("unused") },
    })
    const resolved = await resolveSessionParkedHostTools(rt, { childSessionID: "ses_r04", tools })
    expect(resolved.map((t) => t.name)).toEqual(["execute", "question", "skill"])
    expect(rt.cachedHostMcpState).toEqual({ kind: "unreadable" })
  })

  test("R-18 / F-09: warm same-provider-auto session opened with zero eligible tools stays dormant on Turn 2 without hot-attaching a new bridge", async () => {
    const cwd = `/tmp/acp80-w1-r18-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_acp80_w1_r18"
    const stamp = simulatedNativeIds(devinProfile.provider)
    const peer = createCapturingPeer()
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: createMemoryStore(),
      bridge: "same-provider-auto",
      subagentPort: {
        listAgents: async () => [],
        executeSubagent: async () => ({ sessionID: "ses_none", status: "running", output: "ok" }),
      },
      listHostTools: async () => [{ id: "execute", codemode: false }],
      listHostMcpServers: async () => [],
      sessionParentage: async () => ({ kind: "root" }),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }], complete: true }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: peer.openSession,
    })
    cleanups.push(() => driver.close())

    const p1 = [userMsg("turn 1 zero tools")]
    const out1 = await collectStream((await driver.doStream({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: p1,
      tools: [fnTool("read")],
      providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p1) } },
    })).stream)
    expect(out1.errorPart).toBeUndefined()
    expect(peer.lastBridge()).toBeUndefined()

    const p2: LanguageModelV3Message[] = [
      ...p1,
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      userMsg("turn 2 warm with execute"),
    ]
    const out2 = await collectStream((await driver.doStream({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: p2,
      tools: [fnTool("execute")],
      providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p2) } },
    })).stream)
    expect(out2.errorPart).toBeUndefined()
    expect(peer.lastBridge()).toBeUndefined()
  })

  test("N-09: extractTrailingErroredToolCallIds ignores historical errored tool turns and captures trailing tool-turn errors past media attachment user messages", () => {
    // Historical error followed by a fresh user turn -> MUST return empty array!
    expect(
      extractTrailingErroredToolCallIds([
        { role: "tool", content: [{ type: "tool-result", toolCallId: "old_err_1", isError: true }] },
        { role: "assistant", content: [{ type: "text", text: "recovered" }] },
        { role: "user", content: [{ type: "text", text: "new question" }] },
      ]),
    ).toEqual([])

    // Trailing tool turn followed by OpenCode's synthetic media attachment user message -> captures ONLY trailing error!
    expect(
      extractTrailingErroredToolCallIds([
        { role: "tool", content: [{ type: "tool-result", toolCallId: "hist_err", isError: true }] },
        { role: "assistant", content: [{ type: "text", text: "earlier reply" }] },
        { role: "user", content: [{ type: "text", text: "turn 2" }] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "cur_err" }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "cur_err", output: { type: "error-text", value: "boom" } }] },
        {
          role: "user",
          content: [
            { type: "text", text: "Attached media from tool result:" },
            { type: "file", mediaType: "image/png", data: "abc" },
          ],
        },
      ]),
    ).toEqual(["cur_err"])
  })

  test("N-11: cachedHostMcpState is instance-scoped on ProviderRuntime with zero cross-runtime leakage", async () => {
    const rtA = new ProviderRuntime({
      profile: devinProfile,
      cwd: "/tmp/acp80-n11-a",
      storage: createMemoryStore(),
      listHostMcpServers: async () => ["opencode_bridge"],
      spawnEngine: async () => { throw new Error("unused") },
    })
    const rtB = new ProviderRuntime({
      profile: devinProfile,
      cwd: "/tmp/acp80-n11-b",
      storage: createMemoryStore(),
      listHostMcpServers: async () => ["context7"],
      spawnEngine: async () => { throw new Error("unused") },
    })
    await readHostMcpServersState(rtA)
    await readHostMcpServersState(rtB)
    expect(rtA.cachedHostMcpState).toEqual({ kind: "known", servers: ["opencode_bridge"] })
    expect(rtB.cachedHostMcpState).toEqual({ kind: "known", servers: ["context7"] })
  })

  test("STD-04 + SPEC-07: malformed ctx.mcp.list rows fail closed as unreadable inventory, and raw extractTrailingErroredToolCallIds matches exact 2.6.7 media envelope only", async () => {
    const tools = [fnTool("execute"), fnTool("question"), fnTool("skill"), fnTool("hivemind_orient"), fnTool("context7_query")]
    const hostTools = [
      { id: "execute", codemode: false },
      { id: "question", codemode: false },
      { id: "skill", codemode: false },
      { id: "hivemind_orient", codemode: false },
      { id: "context7_query", codemode: false },
    ]

    // 1. Server composition `listHostMcpServers` fails closed when ctx.mcp.list returns any malformed row!
    let nextRows: unknown[] = [{ name: "context7" }, { bad: true }]
    const dir = `/tmp/acp80-std04-${Math.random().toString(36).slice(2)}`
    const host = pluginHostDouble({
      directory: dir,
    })
    Reflect.set(host.context, "mcp", {
      list: async () => ({ data: nextRows }),
    })
    const teardown = await setupDelegation(host.context)
    cleanups.push(async () => {
      if (typeof teardown === "function") await teardown()
    })
    const cell = dispatchCellFor(devinProfile.provider, devinProfile.sentinelModel, host.context.location)
    const mountedDriver = cell.owners()[0]
    expect(mountedDriver).toBeDefined()
    const mountedRt = runtimeForDriver(mountedDriver!)
    expect(mountedRt).toBeDefined()
    expect(mountedRt!.options.listHostMcpServers).toBeDefined()

    // Malformed row alongside valid row throws -> unreadable -> built-ins only (no hivemind_orient leak)!
    await expect(mountedRt!.options.listHostMcpServers!()).rejects.toThrow(/malformed host mcp\.list row/)
    const malformedState1 = await readHostMcpServersState(mountedRt!)
    expect(malformedState1).toEqual({ kind: "unreadable" })

    // Null row and blank name row also fail closed!
    nextRows = [null]
    await expect(mountedRt!.options.listHostMcpServers!()).rejects.toThrow(/malformed host mcp\.list row/)
    nextRows = [{ name: "   " }]
    await expect(mountedRt!.options.listHostMcpServers!()).rejects.toThrow(/malformed host mcp\.list row/)

    // Direct ProviderRuntime filter with server.ts's listHostMcpServers fails closed to built-ins!
    const rtFailClosed = new ProviderRuntime({
      profile: devinProfile,
      cwd: dir,
      storage: createMemoryStore(),
      bridge: true,
      listHostTools: async () => hostTools,
      listHostMcpServers: mountedRt!.options.listHostMcpServers,
      spawnEngine: async () => { throw new Error("unused") },
    })
    expect((await resolveSessionParkedHostTools(rtFailClosed, { childSessionID: "ses_std04", tools })).map((t) => t.name)).toEqual([
      "execute",
      "question",
      "skill",
    ])
    expect(rtFailClosed.cachedHostMcpState).toEqual({ kind: "unreadable" })

    // Valid rows still resolve cleanly and admit custom codemode:false non-MCP tools!
    nextRows = [{ name: "context7" }]
    expect((await resolveSessionParkedHostTools(rtFailClosed, { childSessionID: "ses_std04", tools })).map((t) => t.name)).toEqual([
      "execute",
      "question",
      "skill",
      "hivemind_orient",
    ])
    expect(rtFailClosed.cachedHostMcpState).toEqual({ kind: "known", servers: ["context7"] })

    // 2. SPEC-07 negative controls for raw extractTrailingErroredToolCallIds:
    const rawToolErr = { role: "tool", content: [{ type: "tool-result", toolCallId: "cur_err", isError: true }] }
    expect(
      extractTrailingErroredToolCallIds([
        rawToolErr,
        { role: "user", content: [{ type: "file", mediaType: "image/png", data: "abc" }] },
      ]),
    ).toEqual([])
    expect(
      extractTrailingErroredToolCallIds([
        rawToolErr,
        { role: "user", content: [{ type: "text", text: "Attached media from tool result is missing, try again" }] },
      ]),
    ).toEqual([])
    expect(
      extractTrailingErroredToolCallIds([
        rawToolErr,
        {
          role: "user",
          content: [
            { type: "text", text: "Attached media from tool result is missing, try again" },
            { type: "file", mediaType: "image/png", data: "abc" },
          ],
        },
      ]),
    ).toEqual([])
    expect(
      extractTrailingErroredToolCallIds([
        rawToolErr,
        { role: "user", content: [{ type: "text", text: "Attached media from tool result:" }] },
      ]),
    ).toEqual([])
  })

  test("A1: concurrent out-of-order readHostMcpServersState returns the newer committed collision or unreadable state instead of discarded stale empty inventory", async () => {
    for (const newerKind of ["collision", "unreadable"] as const) {
      const slowEmpty = deferred<readonly string[]>()
      let callNum = 0
      const rt = new ProviderRuntime({
        profile: devinProfile,
        cwd: `/tmp/acp80-a1-${newerKind}-${Math.random().toString(36).slice(2)}`,
        storage: createMemoryStore(),
        bridge: true,
        listHostMcpServers: async () => {
          callNum += 1
          if (callNum === 1) return await slowEmpty.promise
          if (newerKind === "unreadable") throw new Error("mcp.list unreadable")
          return ["opencode-bridge"]
        },
        spawnEngine: async () => { throw new Error("unused") },
      })
      rt.mcpBridges.set("ses_a1", {
        port: 42345,
        url: "http://127.0.0.1:42345/mcp",
        token: "tok",
        mcpServerEntry: { type: "http", name: "opencode-bridge", url: "http://127.0.0.1:42345/mcp", headers: [] },
        listParkedToolNames: () => ["execute"],
        close: async () => {},
      })

      const olderRead = readHostMcpServersState(rt)
      const newerRead = await readHostMcpServersState(rt)
      const expectedState =
        newerKind === "unreadable"
          ? { kind: "unreadable" as const }
          : { kind: "known" as const, servers: ["opencode-bridge"] }
      expect(newerRead).toEqual(expectedState)

      slowEmpty.resolve([])
      const olderResult = await olderRead
      expect(olderResult).toEqual(expectedState)
      expect(rt.cachedHostMcpState).toEqual(expectedState)
      expect(
        classifyBridgeCall({
          runtime: rt,
          sessionKeys: ["ses_a1"],
          call: { name: "mcp__opencode-bridge__execute", rawInput: { code: "1" } },
          hostMcpState: olderResult,
        }),
      ).toMatchObject({ kind: "fail-closed", forceAsk: true })
    }
  })

  test("openRuntimeSessionMcpBridge wires optional isEnabled hook through to startSessionMcpBridge and classifyBridgeCall (SA-L2)", async () => {
    let enabled = true
    const rt = new ProviderRuntime({
      profile: devinProfile,
      cwd: `/tmp/acp80-isenabled-${Math.random().toString(36).slice(2)}`,
      storage: createMemoryStore(),
      bridge: true,
      isEnabled: () => enabled,
      subagentPort: {
        listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
        executeSubagent: async () => ({ sessionID: "ses_sub", status: "running", output: "ok" }),
        cancelSubagents: async () => ({ status: "completed", children: [] }),
      },
      parkedHostTools: () => [
        { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
      ],
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      for (const b of rt.mcpBridges.values()) await b.close().catch(() => {})
      rt.mcpBridges.clear()
    })

    const opened = await openRuntimeSessionMcpBridge(
      rt,
      { capabilities: { initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } } },
      { bridgeKey: "ses_enabled", parentSessionID: "ses_enabled" },
    )
    expect(opened.bridge).toBeDefined()
    const entry = opened.bridge!.mcpServerEntry
    expect(await listedToolNames(entry)).toEqual(["opencode_subagent", "opencode_subagent_cancel", "execute"])
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["ses_enabled"],
        call: { name: "mcp__opencode-bridge__opencode_subagent", rawInput: { agent: "executor" } },
      }),
    ).toMatchObject({ kind: "direct-wake-subagent", tool: "opencode_subagent" })
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["ses_enabled"],
        call: { name: "mcp__opencode-bridge__execute", rawInput: { code: "1" } },
      }),
    ).toMatchObject({ kind: "parked-bridge-tool", tool: "execute" })
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["ses_enabled"],
        call: { name: "mcp_list_tools", rawInput: { server_name: "opencode-bridge" } },
      }),
    ).toMatchObject({ kind: "bridge-list-tools" })

    enabled = false
    expect(await listedToolNames(entry)).toEqual([])
    const callRes = await postBridgeRpc(entry, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "execute", arguments: {} },
    })
    expect(parseBridgeToolResult(callRes.json)).toMatchObject({ isError: true })
    const subagentCallRes = await postBridgeRpc(entry, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "executor", prompt: "hi" } },
    })
    expect(parseBridgeToolResult(subagentCallRes.json)).toMatchObject({ isError: true })
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["ses_enabled"],
        call: { name: "mcp__opencode-bridge__opencode_subagent", rawInput: { agent: "executor" } },
      }),
    ).toEqual({ kind: "fail-closed", reason: "bridge-disabled", targetsBridgeServer: true, forceAsk: false })
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["ses_enabled"],
        call: { name: "mcp__opencode-bridge__execute", rawInput: { code: "1" } },
        allowPreviouslyAdvertisedTool: { bridge: opened.bridge!, server: "opencode-bridge", tool: "execute" },
      }),
    ).toEqual({ kind: "fail-closed", reason: "bridge-disabled", targetsBridgeServer: true, forceAsk: false })
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["ses_enabled"],
        call: { name: "mcp_list_tools", rawInput: { server_name: "opencode-bridge" } },
      }),
    ).toEqual({ kind: "fail-closed", reason: "bridge-disabled", targetsBridgeServer: true, forceAsk: false })
  })

  test("SA-H1: permission-gates reads authoritative committed cachedHostMcpState when a newer overlapping read commits on the same tick", async () => {
    for (const newerKind of ["collision", "unreadable"] as const) {
      const cwd = `/tmp/acp80-sah1-${newerKind}-${Math.random().toString(36).slice(2)}`
      const sid = `ses_sah1_${newerKind}`
      const stamp = simulatedNativeIds(devinProfile.provider)
      const permReadGate = deferred<readonly string[]>()
      const newerReadGate = deferred<readonly string[]>()
      let permPhaseReadNum = 0
      let capturedEvents: NativeDelegationEvents | undefined
      let promptStarted = false
      let finishPrompt: (() => void) | undefined
      const staged: Array<{ readonly action: string; readonly forceAsk?: boolean }> = []
      const asks: Array<{ readonly action: string; readonly metadata: Record<string, unknown> }> = []
      const permissionBridge: NativePermissionBridge = {
        stage: (entry) => {
          staged.push({ action: entry.action, ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
          return "tok_sah1"
        },
        unstage: () => {},
        ask: async (askInput) => {
          asks.push({ action: askInput.action, metadata: askInput.metadata })
          return { kind: "decided", id: askInput.id, effect: "allow", reply: "once", source: "user" }
        },
      }
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: createMemoryStore(),
        bridge: true,
        parkedHostTools: () => [
          { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
        ],
        listHostMcpServers: async () => {
          if (!promptStarted) return []
          permPhaseReadNum += 1
          if (permPhaseReadNum === 1) return await permReadGate.promise
          return await newerReadGate.promise
        },
        permissionBridge,
        sessionParentage: async () => ({ kind: "root" }),
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        spawnEngine: async (spawnInput) => {
          capturedEvents = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async () => ({
              sessionId: `for_sah1_${newerKind}`,
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] },
            }),
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async () => {
              promptStarted = true
              await new Promise<void>((resolve) => {
                finishPrompt = resolve
              })
              return { stopReason: "end_turn", text: "done", thoughts: "" }
            },
            cancel: async () => { finishPrompt?.() },
            close: async () => { finishPrompt?.() },
          }
        },
      })
      cleanups.push(() => driver.close())

      const runtime = runtimeForDriver(driver)!
      const p1 = [userMsg("trigger same-tick overlapping host MCP inventory read")]
      const { stream } = await driver.doStream({
        headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p1,
        providerOptions: stamp.providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })
      const drain = collectStream(stream)
      for (let i = 0; i < 40 && !promptStarted; i += 1) await Bun.sleep(5)
      expect(promptStarted).toBe(true)

      const permPromise = capturedEvents!.onPermission!({
        sessionId: `for_sah1_${newerKind}`,
        toolCall: {
          toolCallId: `tc_sah1_${newerKind}`,
          name: "mcp__opencode-bridge__execute",
          kind: "execute",
          rawInput: { code: "return 1" },
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      })
      for (let i = 0; i < 40 && permPhaseReadNum < 1; i += 1) await Bun.sleep(5)
      expect(permPhaseReadNum).toBe(1)

      const newerPromise = readHostMcpServersState(runtime)
      expect(permPhaseReadNum).toBe(2)

      // Resolve older empty fetch and newer colliding/unreadable fetch on the SAME tick:
      // read #2 commits [] and queues runGates; read #3 commits the newer state BEFORE runGates resumes.
      permReadGate.resolve([])
      if (newerKind === "unreadable") {
        newerReadGate.reject(new Error("mcp.list unreadable"))
      } else {
        newerReadGate.resolve(["opencode-bridge"])
      }

      await Promise.all([permPromise, newerPromise])
      expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
      expect(staged.at(-1)?.forceAsk).toBe(true)

      finishPrompt?.()
      await drain
    }
  })

  test("SA-H2: delayed older empty host MCP fetch loses monotonic commit to newer inventory on both initial attachment and Step 2 tool eligibility", async () => {
    const tools = [fnTool("execute"), fnTool("sync_item")]
    const hostTools = [
      { id: "execute", codemode: false },
      { id: "sync_item", codemode: false },
    ]

    // Part 1: Initial attachment (`resolveSessionParkedHostTools`) must compute eligibility from winning committed inventory.
    {
      const olderEmpty = deferred<readonly string[]>()
      let callNum = 0
      const rt = new ProviderRuntime({
        profile: devinProfile,
        cwd: `/tmp/acp80-sah2-init-${Math.random().toString(36).slice(2)}`,
        storage: createMemoryStore(),
        bridge: true,
        listHostTools: async () => hostTools,
        listHostMcpServers: async () => {
          callNum += 1
          if (callNum === 1) return await olderEmpty.promise
          return ["sync"]
        },
        spawnEngine: async () => { throw new Error("unused") },
      })

      const initPromise = resolveSessionParkedHostTools(rt, { childSessionID: "ses_sah2_init", tools })
      for (let i = 0; i < 40 && callNum < 1; i += 1) await Bun.sleep(5)
      expect(callNum).toBe(1)

      const newerState = await readHostMcpServersState(rt)
      expect(newerState).toEqual({ kind: "known", servers: ["sync"] })

      olderEmpty.resolve([])
      const resolved = await initPromise
      expect(rt.cachedHostMcpState).toEqual({ kind: "known", servers: ["sync"] })
      expect(resolved.map((t) => t.name)).toEqual(["execute"])
    }

    // Part 2: Step 2 parked-flight resume (`admission.ts`) must compute live eligibility from winning committed inventory.
    {
      const cwd = `/tmp/acp80-sah2-step2-${Math.random().toString(36).slice(2)}`
      const sid = "ses_acp80_sah2_step2"
      const stamp = simulatedNativeIds(devinProfile.provider)
      const step2OlderEmpty = deferred<readonly string[]>()
      let listCallNum = 0
      let step1Complete = false
      let step2FetchEntered = false
      let step2ToolsAdvertised: string[] = []
      const peer = createCapturingPeer({
        onPrompt: async ({ bridge }) => {
          const r1 = await postBridgeRpc(bridge!, {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute", arguments: { step: 1 } },
          })
          expect(parseBridgeToolResult(r1.json)).toMatchObject({ isError: false, text: "step1-ok" })
          step2ToolsAdvertised = await listedToolNames(bridge!)
          return { stopReason: "end_turn", text: "done", thoughts: "" }
        },
      })
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: createMemoryStore(),
        bridge: true,
        listHostTools: async () => hostTools,
        listHostMcpServers: async () => {
          listCallNum += 1
          if (!step1Complete) return []
          if (!step2FetchEntered) {
            step2FetchEntered = true
            return await step2OlderEmpty.promise
          }
          return ["sync"]
        },
        sessionParentage: async () => ({ kind: "root" }),
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" }],
          complete: true,
        }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: peer.openSession,
      })
      cleanups.push(() => driver.close())

      const runtime = runtimeForDriver(driver)!
      const p1 = [userMsg("step 1 parks execute")]
      const s1 = await collectStream(
        (await driver.doStream({
          headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          prompt: p1,
          tools,
          providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p1) } },
        })).stream,
      )
      const call1 = s1.parts.find(
        (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> =>
          p.type === "tool-call" && p.providerExecuted !== true,
      )
      expect(call1?.toolName).toBe("execute")
      step1Complete = true

      const p2: LanguageModelV3Message[] = [
        ...p1,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call1!.toolCallId, toolName: "execute", input: { step: 1 } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call1!.toolCallId, toolName: "execute", output: { type: "text", value: "step1-ok" } }] },
      ]
      const step2Promise = driver.doStream({
        headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: p2,
        tools,
        providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp.stamp(p2) } },
      })
      for (let i = 0; i < 40 && !step2FetchEntered; i += 1) await Bun.sleep(5)
      expect(step2FetchEntered).toBe(true)

      const newerState = await readHostMcpServersState(runtime)
      expect(newerState).toEqual({ kind: "known", servers: ["sync"] })

      step2OlderEmpty.resolve([])
      const s2 = await collectStream((await step2Promise).stream)
      expect(s2.errorPart).toBeUndefined()
      expect(runtime.cachedHostMcpState).toEqual({ kind: "known", servers: ["sync"] })
      expect(step2ToolsAdvertised).toEqual(["execute"])
    }

    // Part 3: Newer unsupported read clears stale non-bridge known inventory (so ambient MCP fails closed)
    // while escalating prior bridge-colliding known inventory to unreadable (so bridge collision stays fail-closed).
    {
      let nextServers: readonly string[] | undefined = ["ambient_srv_v1"]
      const rt = new ProviderRuntime({
        profile: devinProfile,
        cwd: `/tmp/acp80-sah2-unsup-${Math.random().toString(36).slice(2)}`,
        storage: createMemoryStore(),
        bridge: true,
        listHostMcpServers: async () => nextServers,
        spawnEngine: async () => { throw new Error("unused") },
      })
      expect(await readHostMcpServersState(rt)).toEqual({ kind: "known", servers: ["ambient_srv_v1"] })
      nextServers = undefined
      expect(await readHostMcpServersState(rt)).toEqual({ kind: "unsupported" })

      nextServers = ["opencode-bridge_316fab2b", "ambient_srv_v1"]
      expect(await readHostMcpServersState(rt)).toEqual({ kind: "known", servers: ["opencode-bridge_316fab2b", "ambient_srv_v1"] })
      nextServers = undefined
      expect(await readHostMcpServersState(rt)).toEqual({ kind: "unreadable" })
    }

    // Part 4 (Pass-2 H2): Publication-instant synchronization in openRuntimeSessionMcpBridge AND attachForeignSession.
    {
      let mcpCalls = 0
      const listAgentsGate = deferred<readonly { readonly id: string; readonly mode?: string; readonly hidden?: boolean }[]>()
      const rt = new ProviderRuntime({
        profile: devinProfile,
        cwd: `/tmp/acp80-p2-h2-open-${Math.random().toString(36).slice(2)}`,
        storage: createMemoryStore(),
        bridge: true,
        listHostTools: async () => hostTools,
        listHostMcpServers: async () => {
          mcpCalls += 1
          return mcpCalls === 1 ? [] : ["sync"]
        },
        subagentPort: {
          listAgents: async () => await listAgentsGate.promise,
          executeSubagent: async () => { throw new Error("unused") },
        },
        spawnEngine: async () => { throw new Error("unused") },
      })
      const openPromise = openRuntimeSessionMcpBridge(
        rt,
        {
          capabilities: {
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          },
        },
        {
          bridgeKey: "ses_p2_h2_open",
          parentSessionID: "ses_p2_h2_open",
          callTools: tools,
        },
      )
      for (let i = 0; i < 40 && mcpCalls < 1; i += 1) await Bun.sleep(5)
      expect(mcpCalls).toBe(1)

      // Commit newer inventory while openRuntimeSessionMcpBridge is suspended across async setup.
      expect(await readHostMcpServersState(rt)).toEqual({ kind: "known", servers: ["sync"] })
      listAgentsGate.resolve([{ id: "executor", mode: "subagent", hidden: false }])

      const opened = await openPromise
      expect(opened.bridge).toBeDefined()
      cleanups.push(() => opened.bridge!.close())
      expect(rt.cachedHostMcpState).toEqual({ kind: "known", servers: ["sync"] })
      expect(opened.bridge!.listParkedToolNames?.()).toEqual(["execute"])

      // Already-attached attachForeignSession fast path publishes synchronously after finalization.
      const attachOlderEmpty = deferred<readonly string[]>()
      let attachEntered = false
      const publishedAtSet: Array<{ readonly tools: readonly string[]; readonly inventory: unknown }> = []
      const rtAttach = new ProviderRuntime({
        profile: devinProfile,
        cwd: `/tmp/acp80-p2-h2-attach-${Math.random().toString(36).slice(2)}`,
        storage: createMemoryStore(),
        bridge: true,
        listHostTools: async () => hostTools,
        listHostMcpServers: async () => {
          if (!attachEntered) {
            attachEntered = true
            return await attachOlderEmpty.promise
          }
          return ["sync"]
        },
        spawnEngine: async () => { throw new Error("unused") },
      })
      rtAttach.attached.add("for_p2_h2")
      rtAttach.foreignToChild.setFor("default", "for_p2_h2", "ses_p2_h2_attach")
      rtAttach.mcpBridges.set("ses_p2_h2_attach", {
        url: "http://127.0.0.1:1/mcp/test",
        port: 1,
        token: "tok",
        mcpServerEntry: { type: "http", name: "opencode-bridge", url: "http://127.0.0.1:1/mcp/test", headers: [] },
        cancelInFlight: () => {},
        close: async () => {},
        setParkedTools: (published) => {
          publishedAtSet.push({
            tools: published.map((t) => t.name),
            inventory: rtAttach.cachedHostMcpState,
          })
        },
      })

      const attachPromise = attachForeignSession({
        runtime: rtAttach,
        sessionID: "ses_p2_h2_attach",
        hostSessionId: "ses_p2_h2_attach",
        binding: {
          kind: "owned-trajectory",
          version: 1,
          harness: devinProfile.id,
          accountId: "default",
          childSessionID: "ses_p2_h2_attach",
          foreignSessionID: "for_p2_h2",
          turn: 1,
          phase: "acknowledged",
          digest: "d1",
          foreignAck: { turn: 1, stopReason: "end_turn" },
        },
        callTools: tools,
      })
      for (let i = 0; i < 40 && !attachEntered; i += 1) await Bun.sleep(5)
      expect(attachEntered).toBe(true)

      expect(await readHostMcpServersState(rtAttach)).toEqual({ kind: "known", servers: ["sync"] })
      attachOlderEmpty.resolve([])
      const attached = await attachPromise
      expect(attached.kind).toBe("attached")
      expect(publishedAtSet).toEqual([
        { tools: ["execute"], inventory: { kind: "known", servers: ["sync"] } },
      ])
    }
  })
})
