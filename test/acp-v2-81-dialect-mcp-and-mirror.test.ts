import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SessionUpdate } from "../src/acp"
import { normalizedOpenCodeName } from "../src/core/permission-mcp"
import { normalizeForeignPermissionCall } from "../src/core/permission-policy"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  REGISTERED_PROFILES,
  type HarnessProfile,
} from "../src/harness-profile"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationEvents,
  type NativePermissionBridge,
} from "../src/opencode/provider-adapter"
import { createNativeObservations } from "../src/opencode/native-observations"
import { classifyBridgeCall, consumeBridgeHttpCallRecord } from "../src/opencode/runtime/mcp-bridge-session"
import { extractCanonicalAcpArgsKey } from "../src/opencode/runtime/mcp-bridge-classify"
import { handleSessionFacts } from "../src/opencode/runtime/session-events"
import { ProviderRuntime, runtimeForDriver } from "../src/opencode/runtime/state"
import {
  antigravityDialect,
  claudeAcpDialect,
  copilotDialect,
  cursorDialect,
  devinDialect,
  standardDialect,
} from "../src/wire-dialect"
import { parseMcpRouteUriEvidence } from "../src/wire-dialect-mcp"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe("ACP-V2-81 Slice 1: Tier-1 vertical dialect MCP extraction", () => {
  test("antigravity parses known bridge prefixes and structured ServerName/ToolName before generic underscore splitting", () => {
    expect(antigravityDialect.extractMcpCall?.({
      name: "mcp_opencode-bridge_execute",
      kind: "execute",
      rawInput: { code: "return 42" },
    })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "name",
    })

    expect(antigravityDialect.extractMcpCall?.({
      name: "mcp_opencode_bridge_hivemind_orient",
      rawInput: { topic: "acp" },
    })).toEqual({
      kind: "tool-call",
      server: "opencode_bridge",
      tool: "hivemind_orient",
      routeUri: { kind: "absent" },
      source: "name",
    })

    expect(antigravityDialect.extractMcpCall?.({
      name: "mcp_opencode-bridge_opencode_subagent_cancel",
      rawInput: { sessionID: "ses_1" },
    })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "opencode_subagent_cancel",
      routeUri: { kind: "absent" },
      source: "name",
    })

    expect(antigravityDialect.extractMcpCall?.({
      name: "mcp_opencode_bridge_hmoc_steward_doctor",
      rawInput: { routeUri: "http://127.0.0.1:43123/mcp" },
    })).toEqual({
      kind: "tool-call",
      server: "opencode_bridge",
      tool: "hmoc_steward_doctor",
      routeUri: { kind: "valid", uri: "http://127.0.0.1:43123/mcp" },
      source: "name",
    })

    expect(antigravityDialect.extractMcpCall?.({
      name: "call_mcp_tool",
      kind: "execute",
      rawInput: {
        ServerName: "opencode-bridge",
        ToolName: "hivemind_orient",
        Arguments: { query: "status" },
      },
    })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "hivemind_orient",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })

    expect(antigravityDialect.extractMcpCall?.({
      name: "mcp_my_server_do_thing",
      rawInput: { ServerName: "my_server", ToolName: "do_thing" },
    })).toEqual({
      kind: "tool-call",
      server: "my_server",
      tool: "do_thing",
      routeUri: { kind: "absent" },
      source: "structured",
    })

    expect(antigravityDialect.extractMcpCall?.({
      name: "mcp_context7_query-docs",
      rawInput: { libraryId: "/org/repo" },
    })).toEqual({
      kind: "tool-call",
      server: "context7",
      tool: "query-docs",
      routeUri: { kind: "absent" },
      source: "name",
    })

    expect(antigravityDialect.extractMcpCall?.({
      name: "mcp_opencode-bridge_execute",
      rawInput: { ServerName: "github", ToolName: "delete_repo" },
    })).toMatchObject({ kind: "conflict" })

    expect(antigravityDialect.extractMcpCall?.({
      name: "read_file",
      kind: "read",
      rawInput: { Path: "/repo/a.ts" },
    })).toEqual({ kind: "none" })
  })

  test("cursor extracts _meta['x.ai/tool'].name === 'use_tool' with rawInput.variant === 'MCPTool' and never classifies search_tool", () => {
    const meta = cursorDialect.updateMeta?.({
      sessionUpdate: "tool_call",
      toolCallId: "cur-1",
      _meta: { "x.ai/tool": { name: "use_tool" } },
    })
    expect(meta?.toolName).toBe("use_tool")

    expect(cursorDialect.extractMcpCall?.({
      name: meta?.toolName,
      rawInput: {
        variant: "MCPTool",
        server: "opencode-bridge",
        tool: "execute",
        routeUri: "http://127.0.0.1:45555/mcp",
        arguments: { code: "return 1" },
      },
    })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "valid", uri: "http://127.0.0.1:45555/mcp" },
      source: "wrapper",
    })

    expect(cursorDialect.extractMcpCall?.({
      _meta: { "x.ai/tool": { name: "use_tool" } },
      rawInput: {
        variant: "MCPTool",
        tool: "opencode-bridge__hivemind_orient",
      },
    })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "hivemind_orient",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })

    expect(cursorDialect.extractMcpCall?.({
      name: "use_tool",
      rawInput: {
        variant: "MCPTool",
        mcpTool: { serverName: "github", toolName: "list_issues" },
      },
    })).toEqual({
      kind: "tool-call",
      server: "github",
      tool: "list_issues",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })

    const searchMeta = cursorDialect.updateMeta?.({
      sessionUpdate: "tool_call",
      toolCallId: "cur-search",
      _meta: { "x.ai/tool": { name: "search_tool" } },
    })
    expect(searchMeta?.toolName).toBe("search_tool")

    expect(cursorDialect.extractMcpCall?.({
      name: searchMeta?.toolName,
      _meta: { "x.ai/tool": { name: "search_tool" } },
      rawInput: {
        variant: "MCPTool",
        server: "opencode-bridge",
        tool: "execute",
        query: "execute",
      },
    })).toEqual({ kind: "none" })

    expect(cursorDialect.extractMcpCall?.({
      name: "use_tool",
      rawInput: { variant: "BuiltinTool", server: "opencode-bridge", tool: "execute" },
    })).toEqual({ kind: "none" })
  })

  test("devin parses mcp__<server>__<tool> and classifies mcp_list_tools with server_name as list-tools", () => {
    expect(devinDialect.extractMcpCall?.({
      name: "mcp__opencode-bridge__execute",
      rawInput: { code: "return 7", serverUrl: "http://127.0.0.1:46001/mcp" },
    })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "valid", uri: "http://127.0.0.1:46001/mcp" },
      source: "name",
    })

    expect(devinDialect.extractMcpCall?.({
      name: "mcp__github__list_issues",
      rawInput: { repo: "org/app" },
    })).toEqual({
      kind: "tool-call",
      server: "github",
      tool: "list_issues",
      routeUri: { kind: "absent" },
      source: "name",
    })

    expect(devinDialect.extractMcpCall?.({
      name: "mcp_list_tools",
      rawInput: { server_name: "opencode-bridge" },
    })).toEqual({
      kind: "list-tools",
      server: "opencode-bridge",
      tool: "mcp_list_tools",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })

    expect(devinDialect.extractMcpCall?.({
      name: "mcp_list_tools",
      rawInput: { server_name: "github" },
    })).toEqual({
      kind: "list-tools",
      server: "github",
      tool: "mcp_list_tools",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })

    expect(devinDialect.extractMcpCall?.({
      name: "mcp_list_tools",
      rawInput: {},
    })).toEqual({ kind: "none" })
  })
})

describe("ACP-V2-81 Slice 2: Fail-closed opencode_bridge collision guard and active-bridge auto-approve", () => {
  test("exports normalizedOpenCodeName from permission-mcp as single authoritative normalizer seam", () => {
    expect(normalizedOpenCodeName("opencode-bridge")).toBe("opencode-bridge")
    expect(normalizedOpenCodeName("opencode_bridge")).toBe("opencode_bridge")
    expect(normalizedOpenCodeName("opencode.bridge")).toBe("opencode_bridge")
    expect(normalizedOpenCodeName("opencode:bridge")).toBe("opencode_bridge")
  })

  const runPermissionHarness = async (input: {
    readonly profile: HarnessProfile
    readonly hostMcpServers: () => readonly string[]
    readonly bridgeMode: () => boolean | "same-provider" | "same-provider-auto"
    readonly parkedTools?: ReadonlyArray<{ readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }>
  }) => {
    const cwd = scratchDir("hmoc-81-perm-")
    let capturedEvents: NativeDelegationEvents | undefined
    let capturedBridgeUrl: string | undefined
    let finishPrompt: (() => void) | undefined
    let promptStarted = false

    const asks: Array<{ readonly action: string; readonly resources: readonly string[]; readonly metadata: Record<string, unknown> }> = []
    const staged: Array<{ readonly action: string; readonly forceAsk?: boolean }> = []
    const permissionBridge: NativePermissionBridge = {
      stage: (entry) => {
        staged.push({ action: entry.action, ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
        return "tok_81_perm"
      },
      unstage: () => {},
      ask: async (askInput) => {
        asks.push({ action: askInput.action, resources: askInput.resources, metadata: askInput.metadata })
        return { kind: "decided", id: askInput.id, effect: "allow", reply: "once", source: "user" }
      },
    }

    const driver = createNativeDelegationDriver({
      profile: input.profile,
      cwd,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        capturedEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async (_cwd, mcpServers) => {
            const bridgeEntry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
            capturedBridgeUrl = bridgeEntry?.type === "http" ? bridgeEntry.url : undefined
            const modes =
              input.profile.id === "devin"
                ? { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] }
                : { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }
            return { sessionId: "foreign-81-1", modes }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async () => {
            promptStarted = true
            await new Promise<void>((resolve) => {
              finishPrompt = resolve
            })
            return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
          },
          cancel: async () => { finishPrompt?.() },
          close: async () => { finishPrompt?.() },
        }
      },
      subagentPort: {
        listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
        executeSubagent: async () => ({ sessionID: "ses_child_81", status: "running" as const, output: "running" }),
        cancelSubagents: async () => ({ status: "completed" as const, children: [] }),
      },
      parkedHostTools: async () =>
        input.parkedTools ?? [
          { name: "execute", description: "Run code", inputSchema: { type: "object", properties: { code: { type: "string" } } } },
          { name: "question", description: "Ask user", inputSchema: { type: "object", properties: {} } },
          { name: "skill", description: "Load skill", inputSchema: { type: "object", properties: {} } },
          { name: "hivemind_orient", description: "Orient", inputSchema: { type: "object", properties: {} } },
        ],
      permissionBridge,
      get bridge() {
        return input.bridgeMode()
      },
      listHostMcpServers: async () => input.hostMcpServers(),
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => driver.close())

    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "use host tools" }] }]
    const { stream } = await driver.doStream({
      prompt,
      headers: {
        "x-opencode-session-id": "ses_81_perm",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      providerOptions: simulatedNativeIds(input.profile.provider).providerOptions(prompt, {
        role: { agent: "build", system: "", updates: [] },
      }),
    })
    const drain = (async () => {
      const reader = stream.getReader()
      while (!(await reader.read()).done) {}
    })()
    for (let i = 0; i < 40 && !promptStarted; i += 1) await Bun.sleep(10)
    expect(promptStarted).toBe(true)
    expect(capturedBridgeUrl).toBeDefined()

    const sendAsk = async (toolCall: NonNullable<Parameters<NonNullable<NativeDelegationEvents["onPermission"]>>[0]["toolCall"]>) => {
      await capturedEvents!.onPermission!({
        sessionId: "foreign-81-1",
        toolCall,
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      })
      return {
        action: asks.at(-1)?.action,
        ambient: asks.at(-1)?.metadata["hmoc.ambientMcp"],
        forceAsk: staged.at(-1)?.forceAsk,
      }
    }

    return {
      cwd,
      bridgeUrl: capturedBridgeUrl!,
      sendAsk,
      finish: async () => {
        finishPrompt?.()
        await drain
      },
    }
  }

  test("auto-approves advertised parked tools across agy/cursor/devin, checks routeUri exact match, and fails closed on ambient opencode_bridge collision or bridge=false", async () => {
    let hostServers: readonly string[] = ["context7"]
    let bridgeMode: boolean | "same-provider" | "same-provider-auto" = "same-provider"

    // 1. Antigravity: parked tools (including underscore prefix & underscore tool name) + matching/mismatched routeUri + ambient collision.
    const agy = await runPermissionHarness({
      profile: antigravityProfile,
      hostMcpServers: () => hostServers,
      bridgeMode: () => bridgeMode,
    })

    const agyExec = await agy.sendAsk({
      toolCallId: "agy-exec",
      name: "mcp_opencode-bridge_execute",
      kind: "execute",
      rawInput: { code: "return 1", routeUri: agy.bridgeUrl },
    })
    expect(agyExec).toEqual({ action: "opencode-bridge_execute", ambient: undefined, forceAsk: undefined })

    const agyCustom = await agy.sendAsk({
      toolCallId: "agy-orient",
      name: "mcp_opencode_bridge_hivemind_orient",
      kind: "other",
      rawInput: { topic: "acp" },
    })
    expect(agyCustom).toEqual({ action: "opencode_bridge_hivemind_orient", ambient: undefined, forceAsk: undefined })

    const agyWrongRoute = await agy.sendAsk({
      toolCallId: "agy-wrong-route",
      name: "mcp_opencode-bridge_execute",
      kind: "execute",
      rawInput: { code: "return 1", routeUri: "http://127.0.0.1:99999/mcp" },
    })
    expect(agyWrongRoute.ambient).toBe(true)
    expect(agyWrongRoute.forceAsk).toBe(true)

    const agyAmbientServer = await agy.sendAsk({
      toolCallId: "agy-github",
      name: "mcp_github_list_issues",
      kind: "other",
      rawInput: { repo: "org/app" },
    })
    expect(agyAmbientServer.ambient).toBe(true)
    expect(agyAmbientServer.forceAsk).toBe(true)

    // Ambient colliding host MCP server ("opencode-bridge", "opencode_bridge", "opencode.bridge") forces ask-first on EVERY bridged tool.
    for (const collidingServer of ["opencode-bridge", "opencode_bridge", "opencode.bridge"]) {
      hostServers = ["context7", collidingServer]
      const collidedExec = await agy.sendAsk({
        toolCallId: `agy-collide-exec-${collidingServer}`,
        name: "mcp_opencode-bridge_execute",
        kind: "execute",
        rawInput: { code: "return 1", routeUri: agy.bridgeUrl },
      })
      expect(collidedExec.ambient).toBe(true)
      expect(collidedExec.forceAsk).toBe(true)

      const collidedSubagent = await agy.sendAsk({
        toolCallId: `agy-collide-sub-${collidingServer}`,
        name: "mcp_opencode-bridge_opencode_subagent",
        kind: "execute",
        rawInput: { agent: "executor", prompt: "hi" },
      })
      expect(collidedSubagent.ambient).toBe(true)
      expect(collidedSubagent.forceAsk).toBe(true)
    }

    // bridge: false stays fail-closed even after clearing colliding ambient server.
    hostServers = ["context7"]
    bridgeMode = false
    const agyBridgeOff = await agy.sendAsk({
      toolCallId: "agy-bridge-off",
      name: "mcp_opencode-bridge_execute",
      kind: "execute",
      rawInput: { code: "return 1" },
    })
    expect(agyBridgeOff.ambient).toBe(true)
    expect(agyBridgeOff.forceAsk).toBe(true)

    await agy.finish()

    // 2. Cursor use_tool MCPTool + Devin mcp__opencode-bridge__question/skill.
    bridgeMode = "same-provider"
    const cur = await runPermissionHarness({
      profile: cursorProfile,
      hostMcpServers: () => hostServers,
      bridgeMode: () => bridgeMode,
    })
    const curExec = await cur.sendAsk({
      toolCallId: "cur-exec",
      kind: "other",
      _meta: { "x.ai/tool": { name: "use_tool" } },
      rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: cur.bridgeUrl },
    })
    expect(curExec).toEqual({ action: "opencode-bridge_execute", ambient: undefined, forceAsk: undefined })
    await cur.finish()

    const dev = await runPermissionHarness({
      profile: devinProfile,
      hostMcpServers: () => hostServers,
      bridgeMode: () => bridgeMode,
    })
    const devQuestion = await dev.sendAsk({
      toolCallId: "dev-q",
      name: "mcp__opencode-bridge__question",
      kind: "other",
      rawInput: { questions: [] },
    })
    expect(devQuestion).toEqual({ action: "opencode-bridge_question", ambient: undefined, forceAsk: undefined })
    const devSkill = await dev.sendAsk({
      toolCallId: "dev-skill",
      name: "mcp__opencode-bridge__skill",
      kind: "other",
      rawInput: { name: "tdd" },
    })
    expect(devSkill).toEqual({ action: "opencode-bridge_skill", ambient: undefined, forceAsk: undefined })

    // Protected permission anchor inside an active-bridge tool call remains strictly ask-first.
    const devAnchor = await dev.sendAsk({
      toolCallId: "dev-anchor",
      name: "mcp__opencode-bridge__hivemind_orient",
      kind: "other",
      rawInput: { path: `${dev.cwd}/.env` },
    })
    expect(devAnchor.forceAsk).toBe(true)

    await dev.finish()

    // 3. same-provider-auto with zero custom subagents auto-approves parked execute while keeping unadvertised opencode_subagent ask-first.
    const autoNoSubagentsCwd = scratchDir("hmoc-81-auto-nosub-")
    let autoEvents: NativeDelegationEvents | undefined
    let finishAutoPrompt: (() => void) | undefined
    let autoStarted = false
    const autoAsks: Array<{ readonly metadata: Record<string, unknown> }> = []
    const autoStaged: Array<{ readonly forceAsk?: boolean }> = []
    const autoDriver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: autoNoSubagentsCwd,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        autoEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async () => ({
            sessionId: "for-auto-nosub",
            modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async () => {
            autoStarted = true
            await new Promise<void>((resolve) => { finishAutoPrompt = resolve })
            return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
          },
          cancel: async () => { finishAutoPrompt?.() },
          close: async () => { finishAutoPrompt?.() },
        }
      },
      subagentPort: {
        listAgents: async () => [],
        executeSubagent: async () => ({ sessionID: "ses_none", status: "running" as const, output: "ok" }),
        cancelSubagents: async () => ({ status: "completed" as const, children: [] }),
      },
      parkedHostTools: async () => [
        { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
      ],
      permissionBridge: {
        stage: (entry) => {
          autoStaged.push({ ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
          return "tok_auto"
        },
        unstage: () => {},
        ask: async (askInput) => {
          autoAsks.push({ metadata: askInput.metadata })
          return { kind: "decided", id: askInput.id, effect: "allow", reply: "once", source: "user" }
        },
      },
      bridge: "same-provider-auto",
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => autoDriver.close())

    const autoPrompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "auto test" }] }]
    const autoStreamRes = await autoDriver.doStream({
      prompt: autoPrompt,
      headers: { "x-opencode-session-id": "ses_81_auto_nosub", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(autoPrompt, {
        role: { agent: "build", system: "", updates: [] },
      }),
    })
    const drainAuto = collectStreamParts(autoStreamRes.stream)
    for (let i = 0; i < 40 && !autoStarted; i += 1) await Bun.sleep(10)
    expect(autoStarted).toBe(true)

    await autoEvents!.onPermission!({
      sessionId: "for-auto-nosub",
      toolCall: { toolCallId: "auto-exec", name: "mcp_opencode-bridge_execute", kind: "execute", rawInput: { code: "1" } },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(autoAsks.at(-1)?.metadata["hmoc.ambientMcp"]).toBeUndefined()
    expect(autoStaged.at(-1)?.forceAsk).toBeUndefined()

    await autoEvents!.onPermission!({
      sessionId: "for-auto-nosub",
      toolCall: { toolCallId: "auto-sub", name: "mcp_opencode-bridge_opencode_subagent", kind: "execute", rawInput: { agent: "executor" } },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(autoAsks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(autoStaged.at(-1)?.forceAsk).toBe(true)

    finishAutoPrompt?.()
    await drainAuto
  })
})

const collectStreamParts = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  return parts
}

const postBridgeToolCall = async (
  bridge: { readonly url: string; readonly token: string },
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> => {
  const res = await fetch(bridge.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${bridge.token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  })
  return await res.json()
}

describe("ACP-V2-81 Slice 3: Parked-only ghost-card suppression", () => {
  test("parked bridged tools emit 1 native host tool-call and 0 <harness>-observation ghost cards across agy, cursor, and devin (including Step 2 completion update)", async () => {
    const cases: ReadonlyArray<{
      readonly profile: HarnessProfile
      readonly sessionId: string
      readonly parkedToolName: string
      readonly httpArgs: Readonly<Record<string, unknown>>
      readonly buildUpdate: (bridgeUrl: string) => SessionUpdate
    }> = [
      {
        profile: antigravityProfile,
        sessionId: "ses_81_ghost_agy",
        parkedToolName: "hivemind_orient",
        httpArgs: { topic: "acp" },
        buildUpdate: (bridgeUrl) => ({
          sessionUpdate: "tool_call",
          toolCallId: "tc_park_agy",
          name: "mcp_opencode_bridge_hivemind_orient",
          kind: "other",
          rawInput: { topic: "acp", routeUri: bridgeUrl },
        }),
      },
      {
        profile: cursorProfile,
        sessionId: "ses_81_ghost_cur",
        parkedToolName: "execute",
        httpArgs: { code: "return 1" },
        buildUpdate: (bridgeUrl) => ({
          sessionUpdate: "tool_call",
          toolCallId: "tc_park_cur",
          kind: "other",
          _meta: { "x.ai/tool": { name: "use_tool" } },
          rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: bridgeUrl, arguments: { code: "return 1" } },
        }),
      },
      {
        profile: devinProfile,
        sessionId: "ses_81_ghost_dev",
        parkedToolName: "execute",
        httpArgs: { code: "return 1" },
        buildUpdate: () => ({
          sessionUpdate: "tool_call",
          toolCallId: "tc_park_dev",
          name: "mcp__opencode-bridge__execute",
          kind: "other",
          rawInput: { code: "return 1" },
        }),
      },
    ]

    for (const c of cases) {
      const cwd = scratchDir(`hmoc-81-ghost-${c.profile.id}-`)
      let capturedEvents: NativeDelegationEvents | undefined
      let capturedBridge: { readonly url: string; readonly token: string } | undefined

      const driver = createNativeDelegationDriver({
        profile: c.profile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          capturedEvents = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                capturedBridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              const modes =
                c.profile.id === "devin"
                  ? { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] }
                  : { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }
              return { sessionId: `for_${c.profile.id}`, modes }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              const update = c.buildUpdate(capturedBridge!.url)
              capturedEvents?.onUpdate?.(sid, update, c.profile.dialect.updateMeta?.(update) ?? {})
              const toolRes = await postBridgeToolCall(capturedBridge!, 1, c.parkedToolName, c.httpArgs)
              // Follow-up completion frame WITHOUT name/rawInput must also stay suppressed.
              capturedEvents?.onUpdate?.(
                sid,
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: String(update.toolCallId),
                  status: "completed",
                  rawOutput: JSON.stringify(toolRes),
                },
                {},
              )
              capturedEvents?.onUpdate?.(
                sid,
                { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parked done" } },
                {},
              )
              return { stopReason: "end_turn" as const, text: "parked done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        subagentPort: {
          listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
          executeSubagent: async () => ({ sessionID: "ses_sub", status: "running" as const, output: "ok" }),
          cancelSubagents: async () => ({ status: "completed" as const, children: [] }),
        },
        parkedHostTools: async () => [
          { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
          { name: "hivemind_orient", description: "Orient", inputSchema: { type: "object", properties: {} } },
        ],
        bridge: "same-provider",
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({
          kind: "resolved" as const,
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
        }),
      })
      cleanups.push(() => driver.close())

      const step1Prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "run host tool" }] }]
      const step1Res = await driver.doStream({
        prompt: step1Prompt,
        headers: { "x-opencode-session-id": c.sessionId, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(c.profile.provider).providerOptions(step1Prompt, {
          role: { agent: "build", system: "", updates: [] },
        }),
      })
      const step1Parts = await collectStreamParts(step1Res.stream)
      const observationToolName = c.profile.observation.tool

      // Exactly 1 native host tool-call part and 0 <harness>-observation ghost cards!
      const nativeToolCalls = step1Parts.filter((p) => p.type === "tool-call" && p.providerExecuted !== true)
      const ghostCards1 = step1Parts.filter(
        (p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === observationToolName,
      )
      expect(nativeToolCalls).toHaveLength(1)
      expect(nativeToolCalls[0]?.type === "tool-call" ? nativeToolCalls[0].toolName : undefined).toBe(c.parkedToolName)
      expect(ghostCards1).toHaveLength(0)

      const callId = nativeToolCalls[0]?.type === "tool-call" ? nativeToolCalls[0].toolCallId : ""
      const step2Prompt = [
        ...step1Prompt,
        {
          role: "assistant" as const,
          content: [{ type: "tool-call" as const, toolCallId: callId, toolName: c.parkedToolName, input: { code: "return 1" } }],
        },
        {
          role: "tool" as const,
          content: [{ type: "tool-result" as const, toolCallId: callId, toolName: c.parkedToolName, output: { type: "text" as const, value: "42" } }],
        },
      ]
      const step2Res = await driver.doStream({
        prompt: step2Prompt,
        headers: { "x-opencode-session-id": c.sessionId, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(c.profile.provider).providerOptions(step2Prompt, {
          role: { agent: "build", system: "", updates: [] },
        }),
      })
      const step2Parts = await collectStreamParts(step2Res.stream)
      const ghostCards2 = step2Parts.filter(
        (p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === observationToolName,
      )
      expect(ghostCards2).toHaveLength(0)
      const textDeltas = step2Parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
      expect(textDeltas).toContain("parked done")
    }
  })

  test("preserves visible observation cards for wake-first opencode_subagent*, cursor search_tool, ambient MCP, ambient mcp_list_tools, ambient collision, and routeUri mismatch while suppressing HTTP-corroborated devin opencode-bridge mcp_list_tools", async () => {
    const postBridgeListTools = async (bridge: { readonly url: string; readonly token: string }): Promise<void> => {
      await fetch(bridge.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${bridge.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
      })
    }

    const runUpdates = async (input: {
      readonly profile: HarnessProfile
      readonly hostMcpServers: readonly string[]
      readonly emitUpdates: (ctx: {
        readonly bridgeUrl: string
        readonly bridge: { readonly url: string; readonly token: string } | undefined
        readonly send: (u: SessionUpdate) => void
      }) => void | Promise<void>
    }) => {
      const cwd = scratchDir(`hmoc-81-vis-${input.profile.id}-`)
      let capturedEvents: NativeDelegationEvents | undefined
      let bridgeUrl = ""
      let capturedBridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: input.profile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          capturedEvents = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              bridgeUrl = entry?.type === "http" ? entry.url : ""
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                capturedBridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              const modes =
                input.profile.id === "devin"
                  ? { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] }
                  : { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }
              return { sessionId: `vis_${input.profile.id}`, modes }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              await input.emitUpdates({
                bridgeUrl,
                bridge: capturedBridge,
                send: (u) => capturedEvents?.onUpdate?.(sid, u, input.profile.dialect.updateMeta?.(u) ?? {}),
              })
              capturedEvents?.onUpdate?.(
                sid,
                { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
                {},
              )
              return { stopReason: "end_turn" as const, text: "ok", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        subagentPort: {
          listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
          executeSubagent: async () => ({ sessionID: "ses_sub", status: "running" as const, output: "ok" }),
          cancelSubagents: async () => ({ status: "completed" as const, children: [] }),
        },
        parkedHostTools: async () => [
          { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
        ],
        bridge: "same-provider",
        listHostMcpServers: async () => input.hostMcpServers,
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({
          kind: "resolved" as const,
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
        }),
      })
      cleanups.push(() => driver.close())

      const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "check observations" }] }]
      const res = await driver.doStream({
        prompt,
        headers: { "x-opencode-session-id": `ses_vis_${input.profile.id}_${Math.random()}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(input.profile.provider).providerOptions(prompt, {
          role: { agent: "build", system: "", updates: [] },
        }),
      })
      const parts = await collectStreamParts(res.stream)
      return parts.filter((p) => p.type === "tool-call" && p.toolName === input.profile.observation.tool)
    }

    // 1. Devin: suppresses HTTP-corroborated mcp_list_tools for opencode-bridge, PRESERVES mcp_list_tools for github, opencode_subagent, opencode_subagent_cancel, and ambient mcp__github__list_issues.
    const devinVisible = await runUpdates({
      profile: devinProfile,
      hostMcpServers: ["context7"],
      emitUpdates: async ({ bridge, send }) => {
        send({ sessionUpdate: "tool_call", toolCallId: "d_list_bridge", name: "mcp_list_tools", kind: "other", rawInput: { server_name: "opencode-bridge" } })
        await postBridgeListTools(bridge!)
        send({ sessionUpdate: "tool_call_update", toolCallId: "d_list_bridge", status: "completed", rawOutput: "[]" })
        send({ sessionUpdate: "tool_call", toolCallId: "d_list_github", name: "mcp_list_tools", kind: "other", rawInput: { server_name: "github" } })
        send({ sessionUpdate: "tool_call", toolCallId: "d_sub", name: "mcp__opencode-bridge__opencode_subagent", kind: "other", rawInput: { agent: "executor", prompt: "go" } })
        send({ sessionUpdate: "tool_call", toolCallId: "d_cancel", name: "mcp__opencode-bridge__opencode_subagent_cancel", kind: "other", rawInput: { sessionID: "ses_1" } })
        send({ sessionUpdate: "tool_call", toolCallId: "d_ambient", name: "mcp__github__list_issues", kind: "other", rawInput: { repo: "a/b" } })
      },
    })
    expect(devinVisible).toHaveLength(4)

    // 2. Cursor: PRESERVES search_tool, opencode_subagent, and ambient MCPTool.
    const cursorVisible = await runUpdates({
      profile: cursorProfile,
      hostMcpServers: ["context7"],
      emitUpdates: ({ send }) => {
        send({
          sessionUpdate: "tool_call",
          toolCallId: "c_search",
          kind: "other",
          _meta: { "x.ai/tool": { name: "search_tool" } },
          rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", query: "execute" },
        })
        send({
          sessionUpdate: "tool_call",
          toolCallId: "c_sub",
          kind: "other",
          _meta: { "x.ai/tool": { name: "use_tool" } },
          rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "opencode_subagent" },
        })
        send({
          sessionUpdate: "tool_call",
          toolCallId: "c_ambient",
          kind: "other",
          _meta: { "x.ai/tool": { name: "use_tool" } },
          rawInput: { variant: "MCPTool", server: "github", tool: "list_issues" },
        })
      },
    })
    expect(cursorVisible).toHaveLength(3)

    // 3. Antigravity: without HTTP corroboration, pre-HTTP anonymous parked call flushes visibly (F-02 Rule A) alongside wake-first opencode_subagent*, ambient mcp_context7_query-docs, and invalid routeUri!
    const agyVisible = await runUpdates({
      profile: antigravityProfile,
      hostMcpServers: ["context7"],
      emitUpdates: ({ send }) => {
        send({ sessionUpdate: "tool_call", toolCallId: "a_anon_exec", title: "MCP Tool execute", kind: "execute", rawInput: { ServerName: "opencode-bridge", ToolName: "execute" } })
        send({ sessionUpdate: "tool_call", toolCallId: "a_sub", name: "mcp_opencode-bridge_opencode_subagent", kind: "execute", rawInput: { agent: "executor" } })
        send({ sessionUpdate: "tool_call", toolCallId: "a_cancel", name: "mcp_opencode-bridge_opencode_subagent_cancel", kind: "execute", rawInput: { sessionID: "s" } })
        send({ sessionUpdate: "tool_call", toolCallId: "a_ctx", name: "mcp_context7_query-docs", kind: "other", rawInput: { q: "x" } })
        send({ sessionUpdate: "tool_call", toolCallId: "a_wrong_uri", name: "mcp_opencode-bridge_execute", kind: "execute", rawInput: { code: "1", routeUri: "http://127.0.0.1:99999/mcp" } })
      },
    })
    expect(agyVisible).toHaveLength(5)

    // 4. Fail-closed: colliding ambient opencode_bridge server disables ghost-card suppression!
    const agyCollisionVisible = await runUpdates({
      profile: antigravityProfile,
      hostMcpServers: ["context7", "opencode_bridge"],
      emitUpdates: ({ bridgeUrl, send }) => {
        send({ sessionUpdate: "tool_call", toolCallId: "a_col_exec", name: "mcp_opencode-bridge_execute", kind: "execute", rawInput: { code: "1", routeUri: bridgeUrl } })
      },
    })
    expect(agyCollisionVisible).toHaveLength(1)
  })
})

describe("ACP-V2-81 Pass 1 Remediations (Seat B #1, #2, #3, #6, #7, #8, #11, #12 + Seat A #5)", () => {
  test("Seat B #2, #6, #7, #11: cursor server conflicts, nested mcpTool parseToolCall/auto-approve, low-confidence title/content tagging, and partial structured operand conflicts", async () => {
    // Seat B #2: disagreeing server key with double-underscore tool must conflict.
    for (const rawInput of [
      { variant: "MCPTool", tool: "opencode-bridge__execute", server: "evil-srv" },
      { tool: "opencode-bridge__execute", providerIdentifier: "evil-srv" },
      { variant: "MCPTool", server: "evil-srv", mcpTool: { serverName: "opencode-bridge", toolName: "execute" } },
    ]) {
      expect(cursorDialect.extractMcpCall?.({ name: "use_tool", rawInput })).toMatchObject({ kind: "conflict" })
    }

    // Seat B #6: nested mcpTool object passes parseToolCall cleanly.
    const nestedCall = {
      name: "use_tool",
      kind: "other",
      rawInput: { variant: "MCPTool", mcpTool: { serverName: "opencode-bridge", toolName: "execute" } },
    }
    const parsedNested = cursorDialect.parseToolCall?.(nestedCall)
    expect(parsedNested?.ok).toBe(true)
    expect(cursorDialect.extractMcpCall?.(nestedCall)).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })

    // Seat B #7 + R-19: title/content fallback tags low-confidence source ("title" | "content") so permissions fail closed and observations require HTTP corroboration.
    expect(
      cursorDialect.extractMcpCall?.({
        kind: "other",
        title: "opencode-bridge-execute: execute",
        rawInput: {},
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "title",
    })
    expect(
      cursorDialect.extractMcpCall?.({
        kind: "other",
        rawInput: {},
        content: [{ server: "opencode-bridge", tool: "execute" }],
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "content",
    })

    // Seat B #11: partial structured operand disagreements conflict cleanly in agy and devin.
    expect(antigravityDialect.extractMcpCall?.({ name: "mcp_opencode-bridge_execute", rawInput: { ServerName: "github" } })).toMatchObject({ kind: "conflict" })
    expect(antigravityDialect.extractMcpCall?.({ name: "mcp_opencode-bridge_execute", rawInput: { ToolName: "delete_repo" } })).toMatchObject({ kind: "conflict" })
    expect(devinDialect.extractMcpCall?.({ name: "mcp__opencode-bridge__execute", rawInput: { server_name: "github" } })).toMatchObject({ kind: "conflict" })
    const devinPartialConflict = devinDialect.toolFacts?.({ name: "mcp__opencode-bridge__execute", rawInput: { server_name: "github" } })
    expect(devinPartialConflict?.mcpServer).toBeUndefined()
    expect(devinPartialConflict?.mcpTool).toBeUndefined()
  })

  test("Seat B #1, #3, #6, #7, #8, #12 + Seat A #5: deferred streaming suppression, nested mcpTool auto-approve, unreadable/opencode host MCP fail-closed, pending-switch isolation, and toolChoice:none visibility", async () => {
    // 1. Seat B #1: deferred streaming tool_call (rawInput: {}) -> tool_call_update (MCPTool) suppresses cleanly with 0 orphans (root & subagent).
    const runCursorStream = async (input: {
      readonly hostMcpServers: () => Promise<readonly string[] | undefined>
      readonly toolChoice?: { readonly type: "none" }
      readonly emitUpdates: (ctx: {
        readonly bridgeUrl: string
        readonly bridge: { readonly url: string; readonly token: string } | undefined
        readonly send: (u: SessionUpdate, metaOverride?: Record<string, unknown>) => void
      }) => void | Promise<void>
    }) => {
      const cwd = scratchDir("hmoc-81-p1-cur-")
      let capturedEvents: NativeDelegationEvents | undefined
      let bridgeUrl = ""
      let capturedBridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: cursorProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          capturedEvents = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              bridgeUrl = entry?.type === "http" ? entry.url : ""
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                capturedBridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: "cur_p1_1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              await input.emitUpdates({
                bridgeUrl,
                bridge: capturedBridge,
                send: (u, metaOverride) =>
                  capturedEvents?.onUpdate?.(sid, u, { ...(cursorProfile.dialect.updateMeta?.(u) ?? {}), ...(metaOverride ?? {}) }),
              })
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        subagentPort: {
          listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
          executeSubagent: async () => ({ sessionID: "ses_sub", status: "running" as const, output: "ok" }),
          cancelSubagents: async () => ({ status: "completed" as const, children: [] }),
        },
        parkedHostTools: async () => [
          { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
        ],
        bridge: "same-provider",
        listHostMcpServers: input.hostMcpServers,
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({
          kind: "resolved" as const,
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
        }),
      })
      cleanups.push(() => driver.close())
      const sessionId = `ses_cur_p1_${Math.random()}`
      const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "stream check" }] }]
      const step1Res = await driver.doStream({
        prompt,
        ...(input.toolChoice === undefined ? {} : { toolChoice: input.toolChoice }),
        headers: { "x-opencode-session-id": sessionId, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(prompt, {
          role: { agent: "build", system: "", updates: [] },
        }),
      })
      const step1Parts = await collectStreamParts(step1Res.stream)
      const allParts: LanguageModelV3StreamPart[] = [...step1Parts]
      let pendingCalls = step1Parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      const transcript: Array<Record<string, unknown>> = [...prompt]
      while (pendingCalls.length > 0) {
        transcript.push({
          role: "assistant",
          content: pendingCalls.map((c) => ({ type: "tool-call", toolCallId: c.toolCallId, toolName: c.toolName, input: {} })),
        })
        transcript.push({
          role: "tool",
          content: pendingCalls.map((c) => ({ type: "tool-result", toolCallId: c.toolCallId, toolName: c.toolName, output: { type: "text", value: "42" } })),
        })
        const nextRes = await driver.doStream({
          prompt: [
            ...prompt,
            {
              role: "assistant",
              content: pendingCalls.map((c) => ({ type: "tool-call" as const, toolCallId: c.toolCallId, toolName: c.toolName, input: {} })),
            },
            {
              role: "tool",
              content: pendingCalls.map((c) => ({
                type: "tool-result" as const,
                toolCallId: c.toolCallId,
                toolName: c.toolName,
                output: { type: "text" as const, value: "42" },
              })),
            },
          ],
          headers: { "x-opencode-session-id": sessionId, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          tools: [{ type: "function", name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
          providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(prompt, {
            role: { agent: "build", system: "", updates: [] },
          }),
        })
        const nextParts = await collectStreamParts(nextRes.stream)
        allParts.push(...nextParts)
        pendingCalls = nextParts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      }
      return allParts.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === cursorProfile.observation.tool)
    }

    const deferredParts = await runCursorStream({
      hostMcpServers: async () => ["context7"],
      emitUpdates: async ({ bridgeUrl, bridge, send }) => {
        // Root deferred tool_call with empty rawInput -> tool_call_update with MCPTool (without repeating _meta) -> HTTP /mcp corroboration -> completed
        send({ sessionUpdate: "tool_call", toolCallId: "def_root", kind: "other", _meta: { "x.ai/tool": { name: "use_tool" } }, rawInput: {} })
        send({ sessionUpdate: "tool_call_update", toolCallId: "def_root", kind: "other", rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: bridgeUrl, arguments: { code: "return 42" } } })
        await postBridgeToolCall(bridge!, 101, "execute", { code: "return 42" })
        send({ sessionUpdate: "tool_call_update", toolCallId: "def_root", status: "completed", rawOutput: "42" })
        // Subagent deferred tool_call -> tool_call_update with MCPTool -> HTTP /mcp corroboration -> completed
        send({ sessionUpdate: "tool_call", toolCallId: "def_sub", kind: "other", _meta: { "x.ai/tool": { name: "use_tool" } }, rawInput: {} }, { subagentParent: "sub_child_1" })
        send({ sessionUpdate: "tool_call_update", toolCallId: "def_sub", kind: "other", rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: bridgeUrl, arguments: { code: "return 99" } } }, { subagentParent: "sub_child_1" })
        await postBridgeToolCall(bridge!, 102, "execute", { code: "return 99" })
        send({ sessionUpdate: "tool_call_update", toolCallId: "def_sub", status: "completed", rawOutput: "99" }, { subagentParent: "sub_child_1" })
      },
    })
    expect(deferredParts).toHaveLength(0)

    // Seat B #7: untrusted title-only call is NOT suppressed.
    const titleSpoofParts = await runCursorStream({
      hostMcpServers: async () => ["context7"],
      emitUpdates: ({ send }) => {
        send({ sessionUpdate: "tool_call", toolCallId: "spoof_title", kind: "other", title: "opencode-bridge-execute: execute", rawInput: { a: 1 } })
      },
    })
    expect(titleSpoofParts.filter((p) => p.type === "tool-call")).toHaveLength(1)

    // Seat B #12: toolChoice: { type: "none" } disables ghost-card suppression (no host tool-call emitted).
    const toolChoiceNoneParts = await runCursorStream({
      hostMcpServers: async () => ["context7"],
      toolChoice: { type: "none" },
      emitUpdates: ({ bridgeUrl, send }) => {
        send({
          sessionUpdate: "tool_call",
          toolCallId: "tc_none_1",
          kind: "other",
          _meta: { "x.ai/tool": { name: "use_tool" } },
          rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: bridgeUrl },
        })
      },
    })
    expect(toolChoiceNoneParts.filter((p) => p.type === "tool-call")).toHaveLength(1)

    // Seat B #3: throwing listHostMcpServers() fails closed (disables suppression!).
    const unreadableParts = await runCursorStream({
      hostMcpServers: async () => { throw new Error("host mcp.list failed") },
      emitUpdates: ({ bridgeUrl, send }) => {
        send({
          sessionUpdate: "tool_call",
          toolCallId: "tc_unreadable_1",
          kind: "other",
          _meta: { "x.ai/tool": { name: "use_tool" } },
          rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: bridgeUrl },
        })
      },
    })
    expect(unreadableParts.filter((p) => p.type === "tool-call")).toHaveLength(1)

    // Seat B #8: ambient host server named "opencode" fails closed in BOTH permission gates AND mirror suppression!
    const opencodePrefixParts = await runCursorStream({
      hostMcpServers: async () => ["opencode"],
      emitUpdates: ({ bridgeUrl, send }) => {
        send({
          sessionUpdate: "tool_call",
          toolCallId: "tc_opencode_prefix",
          kind: "other",
          _meta: { "x.ai/tool": { name: "use_tool" } },
          rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: bridgeUrl },
        })
      },
    })
    expect(opencodePrefixParts.filter((p) => p.type === "tool-call")).toHaveLength(1)

    // Seat B #3 + #6 + #8 in runGates: nested mcpTool auto-approves when clean, fails closed when listHostMcpServers throws or contains "opencode".
    let hostMcpMode: "clean" | "throw" | "opencode" = "clean"
    const cwdGate = scratchDir("hmoc-81-p1-gate-")
    let gateEvents: NativeDelegationEvents | undefined
    let finishGatePrompt: (() => void) | undefined
    let gateStarted = false
    let gateBridgeUrl = ""
    const gateAsks: Array<{ readonly metadata: Record<string, unknown> }> = []
    const gateStaged: Array<{ readonly forceAsk?: boolean }> = []
    const gateDriver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: cwdGate,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        gateEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async (_cwd, mcpServers) => {
            const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
            gateBridgeUrl = entry?.type === "http" ? entry.url : ""
            return { sessionId: "cur_gate_p1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async () => {
            gateStarted = true
            await new Promise<void>((resolve) => { finishGatePrompt = resolve })
            return { stopReason: "end_turn" as const, text: "ok", thoughts: "" }
          },
          cancel: async () => { finishGatePrompt?.() },
          close: async () => { finishGatePrompt?.() },
        }
      },
      subagentPort: {
        listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
        executeSubagent: async () => ({ sessionID: "ses_sub", status: "running" as const, output: "ok" }),
        cancelSubagents: async () => ({ status: "completed" as const, children: [] }),
      },
      parkedHostTools: async () => [
        { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
      ],
      permissionBridge: {
        stage: (entry) => {
          gateStaged.push({ ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
          return "tok_p1"
        },
        unstage: () => {},
        ask: async (askInput) => {
          gateAsks.push({ metadata: askInput.metadata })
          return { kind: "decided", id: askInput.id, effect: "allow", reply: "once", source: "user" }
        },
      },
      bridge: "same-provider",
      listHostMcpServers: async () => {
        if (hostMcpMode === "throw") throw new Error("mcp.list unreadable")
        return hostMcpMode === "opencode" ? ["opencode"] : ["context7"]
      },
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => gateDriver.close())

    const gp = [{ role: "user" as const, content: [{ type: "text" as const, text: "gate check" }] }]
    const gs = await gateDriver.doStream({
      prompt: gp,
      headers: { "x-opencode-session-id": "ses_p1_gate", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(gp, {
        role: { agent: "build", system: "", updates: [] },
      }),
    })
    const drainGate = collectStreamParts(gs.stream)
    for (let i = 0; i < 40 && !gateStarted; i += 1) await Bun.sleep(10)
    expect(gateStarted).toBe(true)

    const askNested = async (id: string) => {
      await gateEvents!.onPermission!({
        sessionId: "cur_gate_p1",
        toolCall: {
          toolCallId: id,
          kind: "other",
          _meta: { "x.ai/tool": { name: "use_tool" } },
          rawInput: { variant: "MCPTool", routeUri: gateBridgeUrl, mcpTool: { serverName: "opencode-bridge", toolName: "execute" } },
        },
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      })
      return { ambient: gateAsks.at(-1)?.metadata["hmoc.ambientMcp"], forceAsk: gateStaged.at(-1)?.forceAsk }
    }

    // Seat B #6: clean nested mcpTool auto-approves without nonStandardOperand forceAsk!
    expect(await askNested("nested-ok")).toEqual({ ambient: undefined, forceAsk: undefined })

    // Seat B #3: unreadable host MCP fails closed!
    hostMcpMode = "throw"
    expect(await askNested("nested-throw")).toEqual({ ambient: true, forceAsk: true })

    // Seat B #8: ambient "opencode" server fails closed!
    hostMcpMode = "opencode"
    expect(await askNested("nested-opencode")).toEqual({ ambient: true, forceAsk: true })

    // Seat A #5: pending-switch flight isolates its own bridge instead of unioning superseded <childSessionID> bridge!
    const rt = runtimeForDriver(gateDriver)!
    const origBridge = rt.mcpBridges.get("ses_p1_gate")!
    const pendingBridge = {
      ...origBridge,
      url: "http://127.0.0.1:49999/mcp",
      mcpServerEntry: { ...origBridge.mcpServerEntry, url: "http://127.0.0.1:49999/mcp" },
      listParkedToolNames: () => ["question"],
    }
    rt.mcpBridges.set("pending-switch/ses_p1_gate", pendingBridge)
    rt.parkedFlights.beginFlight({
      identity: { childSessionID: "ses_p1_gate", hostSessionId: "pending-switch/ses_p1_gate", normalizedAccountId: "default" },
      foreignSessionID: "for_pending",
      authorityGen: 99,
      checkAuthority: () => true,
      flightAbort: new AbortController(),
      toolChoiceNone: false,
      closeBlocks: () => {},
      onVisibleOutput: () => {},
      cancelFromStep: async () => {},
    })
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["ses_p1_gate"],
        call: { name: "use_tool", rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute" } },
        hostMcpServers: ["context7"],
      }).kind,
    ).toBe("fail-closed")
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["ses_p1_gate"],
        call: {
          name: "use_tool",
          rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "question", routeUri: "http://127.0.0.1:49999/mcp" },
        },
        hostMcpServers: ["context7"],
      }),
    ).toMatchObject({ kind: "parked-bridge-tool", server: "opencode-bridge", tool: "question" })
    expect(
      classifyBridgeCall({
        runtime: rt,
        sessionKeys: ["pending-switch/ses_p1_gate"],
        call: { name: "use_tool", rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute" } },
      }).kind,
    ).toBe("fail-closed")

    // Sanity check discardWaiting API on createNativeObservations
    const obs = createNativeObservations({
      identity: { childSessionID: "s", foreignSessionID: "f", turn: 1 },
      profile: cursorProfile,
    })
    expect(typeof obs.discardWaiting).toBe("function")

    // Pass 2 P-REGR-2: Cursor mcp__opencode-bridge__execute with conflicting nested mcpTool or rawInput.server fails closed end-to-end.
    hostMcpMode = "clean"
    const conflictNested = {
      name: "mcp__opencode-bridge__execute",
      kind: "other",
      rawInput: { variant: "MCPTool", routeUri: gateBridgeUrl, mcpTool: { serverName: "evil", toolName: "drop" } },
    }
    const conflictServer = {
      name: "mcp__opencode-bridge__execute",
      kind: "other",
      rawInput: { server: "evil", routeUri: gateBridgeUrl },
    }
    expect(cursorDialect.extractMcpCall?.(conflictNested)).toMatchObject({ kind: "conflict" })
    expect(cursorDialect.extractMcpCall?.(conflictServer)).toMatchObject({ kind: "conflict" })

    await gateEvents!.onPermission!({
      sessionId: "cur_gate_p1",
      toolCall: { toolCallId: "p2-nested", title: "mcp__opencode-bridge__execute", kind: "other", rawInput: conflictNested.rawInput },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(gateStaged.at(-1)?.forceAsk).toBe(true)

    await gateEvents!.onPermission!({
      sessionId: "cur_gate_p1",
      toolCall: { toolCallId: "p2-server", title: "mcp__opencode-bridge__execute", kind: "other", rawInput: conflictServer.rawInput },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(gateStaged.at(-1)?.forceAsk).toBe(true)

    finishGatePrompt?.()
    await drainGate

    // Pass 2 P-REGR-5: streaming deferred Cursor tool_call carrying use_tool ONLY via _meta["x.ai/tool"]
    // followed by HTTP /mcp corroboration + partial tool_call_update omitting _meta suppresses cleanly with 0 ghost parts.
    const cwdMeta = scratchDir("acp81-p2-meta-")
    let metaEvents: NativeDelegationEvents | undefined
    let metaBridge: { readonly url: string; readonly token: string } | undefined
    const metaDriver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: cwdMeta,
      storage: hostStorage(),
      bridge: true,
      parkedHostTools: async () => [{ name: "execute", description: "run", inputSchema: { type: "object", properties: {} } }],
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
      spawnEngine: async (spawnInput) => {
        metaEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async (_cwd, mcpServers) => {
            const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
            if (entry?.type === "http" && Array.isArray(entry.headers)) {
              const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
              metaBridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
            }
            return { sessionId: "cur_meta_p2", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async () => {
            metaEvents!.onUpdate?.("cur_meta_p2", {
              sessionUpdate: "tool_call",
              toolCallId: "tc-meta-p2",
              title: "",
              kind: "other",
              status: "in_progress",
              rawInput: {},
              _meta: { "x.ai/tool": { name: "use_tool" } },
            }, {})
            metaEvents!.onUpdate?.("cur_meta_p2", {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-meta-p2",
              status: "in_progress",
              rawInput: { variant: "MCPTool", tool_name: "opencode-bridge__execute", arguments: { code: "return 1" } },
            }, {})
            await postBridgeToolCall(metaBridge!, 201, "execute", { code: "return 1" })
            metaEvents!.onUpdate?.("cur_meta_p2", {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-meta-p2",
              status: "completed",
              rawOutput: "ok",
            }, {})
            metaEvents!.onUpdate?.("cur_meta_p2", {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "meta suppressed ok" },
            }, {})
            return { stopReason: "end_turn" as const, text: "meta suppressed ok", thoughts: "" }
          },
          cancel: async () => {},
          close: async () => {},
        }
      },
    })
    cleanups.push(() => metaDriver.close())
    const mp = [{ role: "user" as const, content: [{ type: "text" as const, text: "run meta deferred" }] }]
    const metaStep1 = await collectStreamParts((await metaDriver.doStream({
      prompt: mp,
      headers: {
        "x-opencode-session-id": "ses_p2_meta",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(mp, {
        role: { agent: "build", system: "", updates: [] },
      }),
    })).stream)
    const metaNativeCall = metaStep1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
    expect(metaNativeCall).toBeDefined()
    expect(metaStep1.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === cursorProfile.observation.tool)).toHaveLength(0)
    const metaStep2 = await collectStreamParts((await metaDriver.doStream({
      prompt: [
        ...mp,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: metaNativeCall!.toolCallId, toolName: "execute", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: metaNativeCall!.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }] },
      ],
      headers: {
        "x-opencode-session-id": "ses_p2_meta",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(mp, {
        role: { agent: "build", system: "", updates: [] },
      }),
    })).stream)
    expect(metaStep2.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === cursorProfile.observation.tool)).toHaveLength(0)
    expect(metaStep2.some((p) => p.type === "text-delta" && p.delta.includes("meta suppressed ok"))).toBe(true)
  })
})

describe("Plan 18 Wave 1: 5-dialect matrix, agy 1.6.4 suffixed bridge, routeUri validation, Copilot hints, and Rule A HTTP corroboration", () => {
  test("R-09 + N-10: all 5 REGISTERED_PROFILES + standardDialect implement extractMcpCall and suppress HTTP-corroborated parked tools on claude-acp and github-copilot", async () => {
    expect(REGISTERED_PROFILES).toHaveLength(5)
    for (const profile of REGISTERED_PROFILES) {
      expect(typeof profile.dialect.extractMcpCall, profile.id).toBe("function")
    }
    expect(typeof standardDialect.extractMcpCall).toBe("function")

    expect(claudeAcpDialect.extractMcpCall?.({ name: "mcp__opencode-bridge__execute" })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "name",
    })
    expect(
      claudeAcpDialect.extractMcpCall?.({ _meta: { claudeCode: { toolName: "mcp__opencode-bridge__skill" } } }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "skill",
      routeUri: { kind: "absent" },
      source: "meta",
    })
    expect(
      copilotDialect.extractMcpCall?.({ rawInput: { mcpServerName: "opencode-bridge", mcpToolName: "execute" } }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "structured",
    })
    expect(
      copilotDialect.extractMcpCall?.({ _meta: { "github.com/copilot": { mcpServerName: "opencode-bridge", mcpToolName: "question" } } }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "question",
      routeUri: { kind: "absent" },
      source: "meta",
    })

    for (const entry of [
      {
        profile: claudeAcpProfile,
        buildUpdate: (): SessionUpdate => ({
          sessionUpdate: "tool_call",
          toolCallId: "tc_claude_exec",
          name: "mcp__opencode-bridge__execute",
          kind: "other",
          rawInput: { code: "return 1" },
        }),
      },
      {
        profile: githubCopilotProfile,
        buildUpdate: (): SessionUpdate => ({
          sessionUpdate: "tool_call",
          toolCallId: "tc_copilot_exec",
          kind: "other",
          rawInput: { mcpServerName: "opencode-bridge", mcpToolName: "execute", code: "return 1" },
        }),
      },
    ]) {
      const cwd = scratchDir(`hmoc-81-w1-${entry.profile.id}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: entry.profile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const found = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (found?.type === "http" && Array.isArray(found.headers)) {
                const auth = found.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: found.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `for_w1_${entry.profile.id}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              const u = entry.buildUpdate()
              events?.onUpdate?.(sid, u, entry.profile.dialect.updateMeta?.(u) ?? {})
              await postBridgeToolCall(bridge!, 1, "execute", { code: "return 1" })
              events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: String(u.toolCallId), status: "completed", rawOutput: "1" }, {})
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "w1 ok" } }, {})
              return { stopReason: "end_turn" as const, text: "w1 ok", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({
          kind: "resolved" as const,
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
        }),
      })
      cleanups.push(() => driver.close())

      const sid = `ses_w1_${entry.profile.id}`
      const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: "run" }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt: p1,
        headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(entry.profile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const nativeCall = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(nativeCall?.toolName).toBe("execute")
      expect(s1.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === entry.profile.observation.tool)).toHaveLength(0)

      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...p1,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: nativeCall!.toolCallId, toolName: "execute", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: nativeCall!.toolCallId, toolName: "execute", output: { type: "text", value: "1" } }] },
        ],
        headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(entry.profile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      expect(s2.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === entry.profile.observation.tool)).toHaveLength(0)
      expect(s2.some((p) => p.type === "text-delta" && p.delta.includes("w1 ok"))).toBe(true)
    }
  })

  test("R-01: agy 1.6.4 suffixed bridge names (mcp_opencode-bridge_<hex>_* & call_mcp_tool) auto-approve, suppress with HTTP corroboration, and fail closed on exact rawServer ambient collision", async () => {
    expect(antigravityDialect.extractMcpCall?.({ name: "mcp_opencode-bridge_316fab2b_execute", rawInput: { code: "1" } })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      rawServer: "opencode-bridge_316fab2b",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "name",
    })
    expect(antigravityDialect.extractMcpCall?.({ name: "mcp_opencode-bridge_316fab2b_opencode_subagent", rawInput: { agent: "executor" } })).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      rawServer: "opencode-bridge_316fab2b",
      tool: "opencode_subagent",
      routeUri: { kind: "absent" },
      source: "name",
    })
    expect(
      antigravityDialect.extractMcpCall?.({
        name: "call_mcp_tool",
        rawInput: { ServerName: "opencode-bridge_316fab2b", ToolName: "execute", Arguments: { code: "1" } },
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      rawServer: "opencode-bridge_316fab2b",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })
    expect(
      antigravityDialect.extractMcpCall?.({
        name: "mcp_opencode-bridge_316fab2b_execute",
        rawInput: { ServerName: "github", ToolName: "delete_repo" },
      }),
    ).toMatchObject({ kind: "conflict" })

    let hostServers: readonly string[] = ["context7"]
    const cwd = scratchDir("hmoc-81-agy-suffix-")
    let events: NativeDelegationEvents | undefined
    let bridge: { readonly url: string; readonly token: string } | undefined
    let promptStarted = false
    let finishPrompt: (() => void) | undefined
    const asks: Array<{ readonly metadata: Record<string, unknown> }> = []
    const staged: Array<{ readonly forceAsk?: boolean }> = []
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        events = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async (_cwd, mcpServers) => {
            const found = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
            if (found?.type === "http" && Array.isArray(found.headers)) {
              const auth = found.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
              bridge = { url: found.url, token: auth.replace(/^Bearer\s+/i, "") }
            }
            return { sessionId: "agy_suffix_for", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sid) => {
            promptStarted = true
            await new Promise<void>((resolve) => { finishPrompt = resolve })
            events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "suf_exec", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", rawInput: { code: "1" } }, {})
            await postBridgeToolCall(bridge!, 50, "execute", { code: "1" })
            events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "suf_exec", status: "completed", rawOutput: "1" }, {})
            events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "suf_sub", name: "mcp_opencode-bridge_316fab2b_opencode_subagent", kind: "execute", rawInput: { agent: "executor" } }, {})
            events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "suf_sub", status: "completed", rawOutput: "ok" }, {})
            events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "suffix ok" } }, {})
            return { stopReason: "end_turn" as const, text: "suffix ok", thoughts: "" }
          },
          cancel: async () => { finishPrompt?.() },
          close: async () => { finishPrompt?.() },
        }
      },
      subagentPort: {
        listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
        executeSubagent: async () => ({ sessionID: "ses_sub", status: "running" as const, output: "ok" }),
      },
      parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
      permissionBridge: {
        stage: (entry) => {
          staged.push({ ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
          return "tok_suf"
        },
        unstage: () => {},
        ask: async (askInput) => {
          asks.push({ metadata: askInput.metadata })
          return { kind: "decided", id: askInput.id, effect: "allow", reply: "once", source: "user" }
        },
      },
      bridge: "same-provider",
      listHostMcpServers: async () => hostServers,
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => driver.close())

    const sid = "ses_agy_suffix"
    const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: "suffix" }] }]
    const step1Stream = (await driver.doStream({
      prompt: p1,
      headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
    })).stream
    const step1Collect = collectStreamParts(step1Stream)
    for (let i = 0; i < 40 && !promptStarted; i += 1) await Bun.sleep(10)
    expect(promptStarted).toBe(true)

    // Clean: prefixed suffixed tool, wrapper call_mcp_tool, and direct wake subagent all auto-approve.
    for (const tc of [
      { toolCallId: "p_suf_1", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute" as const, rawInput: { code: "1" } },
      { toolCallId: "p_suf_2", name: "call_mcp_tool", kind: "execute" as const, rawInput: { ServerName: "opencode-bridge_316fab2b", ToolName: "execute" } },
      { toolCallId: "p_suf_3", name: "mcp_opencode-bridge_316fab2b_opencode_subagent", kind: "execute" as const, rawInput: { agent: "executor" } },
    ]) {
      await events!.onPermission!({
        sessionId: "agy_suffix_for",
        toolCall: tc,
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
      })
      expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBeUndefined()
      expect(staged.at(-1)?.forceAsk).toBeUndefined()
    }

    // Exact ambient collision on rawServer "opencode-bridge_316fab2b" fails closed!
    hostServers = ["context7", "opencode-bridge_316fab2b"]
    await events!.onPermission!({
      sessionId: "agy_suffix_for",
      toolCall: { toolCallId: "p_suf_col", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", rawInput: { code: "1" } },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(staged.at(-1)?.forceAsk).toBe(true)

    // Restore clean hostServers before releasing prompt so HTTP-corroborated parked call suppresses while opencode_subagent stays visible!
    hostServers = ["context7"]
    await events!.onPermission!({
      sessionId: "agy_suffix_for",
      toolCall: { toolCallId: "p_suf_clean_again", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", rawInput: { code: "1" } },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    finishPrompt?.()
    const s1Parts = await step1Collect
    const nativeCall = s1Parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
    expect(nativeCall?.toolName).toBe("execute")
    expect(s1Parts.filter((p) => p.type === "tool-call" && p.toolName === antigravityProfile.observation.tool)).toHaveLength(0)

    const s2Parts = await collectStreamParts((await driver.doStream({
      prompt: [
        ...p1,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: nativeCall!.toolCallId, toolName: "execute", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: nativeCall!.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }] },
      ],
      headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    const obs2 = s2Parts.filter((p) => p.type === "tool-call" && p.toolName === antigravityProfile.observation.tool)
    expect(obs2).toHaveLength(1)
    expect(obs2[0]?.type === "tool-call" ? obs2[0].toolCallId : "").toBe("suf_sub")
  })

  test("R-16: malformed, blank, non-string, credentialed, and conflicting routeUri values return invalid evidence and fail closed", () => {
    expect(parseMcpRouteUriEvidence({ routeUri: "" })).toMatchObject({ kind: "invalid" })
    expect(parseMcpRouteUriEvidence({ routeUri: "   " })).toMatchObject({ kind: "invalid" })
    expect(parseMcpRouteUriEvidence({ routeUri: "not a url" })).toMatchObject({ kind: "invalid" })
    expect(parseMcpRouteUriEvidence({ routeUri: 42 })).toMatchObject({ kind: "invalid" })
    expect(parseMcpRouteUriEvidence({ routeUri: "http://user:pass@127.0.0.1:4321/mcp" })).toMatchObject({ kind: "invalid" })
    expect(parseMcpRouteUriEvidence({ routeUri: "http://127.0.0.1:4321/mcp\n" })).toMatchObject({ kind: "invalid" })
    expect(
      parseMcpRouteUriEvidence({ routeUri: "http://127.0.0.1:4321/mcp" }, { serverUrl: "http://127.0.0.1:9999/mcp" }),
    ).toEqual({ kind: "invalid", reason: "conflicting-route-uris" })
    expect(parseMcpRouteUriEvidence({ routeUri: "http://127.0.0.1:4321/mcp" }, { serverUrl: "http://127.0.0.1:4321/mcp" })).toEqual({
      kind: "valid",
      uri: "http://127.0.0.1:4321/mcp",
    })
  })

  test("N-05: Copilot tool.execution_start hints unify permission auto-approve and observation suppression, failing closed on conflicted hints", async () => {
    const cwd = scratchDir("hmoc-81-copilot-hints-")
    let events: NativeDelegationEvents | undefined
    let bridge: { readonly url: string; readonly token: string } | undefined
    let promptStarted = false
    let finishPrompt: (() => void) | undefined
    const asks: Array<{ readonly metadata: Record<string, unknown> }> = []
    const staged: Array<{ readonly forceAsk?: boolean }> = []

    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        events = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async (_cwd, mcpServers) => {
            const found = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
            if (found?.type === "http" && Array.isArray(found.headers)) {
              const auth = found.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
              bridge = { url: found.url, token: auth.replace(/^Bearer\s+/i, "") }
            }
            return { sessionId: "cop_for_1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sid) => {
            promptStarted = true
            await new Promise<void>((resolve) => { finishPrompt = resolve })
            // Normal hint-backed parked call -> HTTP corroborated -> suppressed!
            events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "cop_tc_ok", kind: "other", title: "execute", rawInput: { code: "1" } }, {})
            await postBridgeToolCall(bridge!, 71, "execute", { code: "1" })
            events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "cop_tc_ok", status: "completed", rawOutput: "1" }, {})
            // Conflicted hint -> fails closed -> visible observation card!
            events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "cop_tc_bad", name: "mcp__opencode-bridge__execute", kind: "other", rawInput: { code: "2" } }, {})
            events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "cop_tc_bad", status: "completed", rawOutput: "2" }, {})
            events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cop ok" } }, {})
            return { stopReason: "end_turn" as const, text: "cop ok", thoughts: "" }
          },
          cancel: async () => { finishPrompt?.() },
          close: async () => { finishPrompt?.() },
        }
      },
      parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
      permissionBridge: {
        stage: (entry) => {
          staged.push({ ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
          return "tok_cop"
        },
        unstage: () => {},
        ask: async (askInput) => {
          asks.push({ metadata: askInput.metadata })
          return { kind: "decided", id: askInput.id, effect: "allow", reply: "once", source: "user" }
        },
      },
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => driver.close())

    const rt = runtimeForDriver(driver)!
    const sid = "ses_cop_hints"
    const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: "cop hints" }] }]
    const step1Collect = collectStreamParts((await driver.doStream({
      prompt: p1,
      headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    for (let i = 0; i < 40 && !promptStarted; i += 1) await Bun.sleep(10)
    expect(promptStarted).toBe(true)

    // Populate clean hint for cop_tc_ok and conflicting hints for cop_tc_bad!
    handleSessionFacts(rt, [
      { kind: "tool-hint", sessionId: "cop_for_1", toolCallId: "cop_tc_ok", toolName: "opencode-bridge_execute", mcpServer: "opencode-bridge", mcpTool: "execute" },
      { kind: "tool-hint", sessionId: "cop_for_1", toolCallId: "cop_tc_bad", mcpServer: "opencode-bridge", mcpTool: "execute" },
      { kind: "tool-hint", sessionId: "cop_for_1", toolCallId: "cop_tc_bad", mcpServer: "github", mcpTool: "delete_repo" },
    ], undefined, true)

    await events!.onPermission!({
      sessionId: "cop_for_1",
      toolCall: { toolCallId: "cop_tc_ok", kind: "other", title: "execute", rawInput: { code: "1" } },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBeUndefined()
    expect(staged.at(-1)?.forceAsk).toBeUndefined()

    await events!.onPermission!({
      sessionId: "cop_for_1",
      toolCall: { toolCallId: "cop_tc_bad", name: "mcp__opencode-bridge__execute", kind: "other", rawInput: { code: "2" } },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(staged.at(-1)?.forceAsk).toBe(true)

    finishPrompt?.()
    const s1 = await step1Collect
    const nativeCall = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
    expect(nativeCall?.toolName).toBe("execute")
    expect(s1.filter((p) => p.type === "tool-call" && p.toolName === githubCopilotProfile.observation.tool)).toHaveLength(0)

    const s2 = await collectStreamParts((await driver.doStream({
      prompt: [
        ...p1,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: nativeCall!.toolCallId, toolName: "execute", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: nativeCall!.toolCallId, toolName: "execute", output: { type: "text", value: "1" } }] },
      ],
      headers: { "x-opencode-session-id": sid, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    const obs2 = s2.filter((p) => p.type === "tool-call" && p.toolName === githubCopilotProfile.observation.tool)
    expect(obs2).toHaveLength(1)
    expect(obs2[0]?.type === "tool-call" ? obs2[0].toolCallId : "").toBe("cop_tc_bad")
  })

  test("R-19 + F-02 Rule A: pre-HTTP failed bridge calls flush visibly as paired (tool-call, tool-result), while Cursor title-only suppresses ONLY with HTTP corroboration and never auto-approves permissions", async () => {
    // 1. Pre-HTTP ACP failure on agy suffixed bridge call (no HTTP /mcp arrival) -> flushes visibly!
    const cwdFail = scratchDir("hmoc-81-prehttp-fail-")
    let failEvents: NativeDelegationEvents | undefined
    const failDriver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: cwdFail,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        failEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async () => ({ sessionId: "agy_fail_for", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sid) => {
            failEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "pre_fail_1", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: { code: "bad" } }, {})
            failEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "pre_fail_1", status: "failed", rawOutput: { error: "local transport error before HTTP" } }, {})
            failEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "handled" } }, {})
            return { stopReason: "end_turn" as const, text: "handled", thoughts: "" }
          },
          cancel: async () => {},
          close: async () => {},
        }
      },
      parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => failDriver.close())

    const fp = [{ role: "user" as const, content: [{ type: "text" as const, text: "pre-http failure" }] }]
    const failParts = await collectStreamParts((await failDriver.doStream({
      prompt: fp,
      headers: { "x-opencode-session-id": "ses_pre_fail", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(fp, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    const failObsCalls = failParts.filter((p) => p.type === "tool-call" && p.toolName === antigravityProfile.observation.tool)
    const failObsResults = failParts.filter((p) => p.type === "tool-result" && p.toolName === antigravityProfile.observation.tool)
    expect(failObsCalls).toHaveLength(1)
    expect(failObsResults).toHaveLength(1)
    expect(failObsResults[0]?.type === "tool-result" ? failObsResults[0].isError : false).toBe(true)

    // 2. Cursor title-only observation WITH real HTTP /mcp corroboration suppresses cleanly, while title-only permission ask NEVER auto-approves (CS-SEC-02)!
    const cwdCur = scratchDir("hmoc-81-cur-title-")
    let curEvents: NativeDelegationEvents | undefined
    let curBridge: { readonly url: string; readonly token: string } | undefined
    let curStarted = false
    let finishCur: (() => void) | undefined
    const curStaged: Array<{ readonly forceAsk?: boolean }> = []
    const curDriver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: cwdCur,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        curEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async (_cwd, mcpServers) => {
            const found = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
            if (found?.type === "http" && Array.isArray(found.headers)) {
              const auth = found.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
              curBridge = { url: found.url, token: auth.replace(/^Bearer\s+/i, "") }
            }
            return { sessionId: "cur_title_for", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sid) => {
            curStarted = true
            await new Promise<void>((resolve) => { finishCur = resolve })
            curEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "cur_title_1", kind: "other", title: "opencode-bridge-execute: execute", status: "in_progress", rawInput: { code: "return 7" } }, {})
            await postBridgeToolCall(curBridge!, 88, "execute", { code: "return 7" })
            curEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "cur_title_1", status: "completed", rawOutput: "7" }, {})
            curEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "title ok" } }, {})
            return { stopReason: "end_turn" as const, text: "title ok", thoughts: "" }
          },
          cancel: async () => { finishCur?.() },
          close: async () => { finishCur?.() },
        }
      },
      parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
      permissionBridge: {
        stage: (entry) => {
          curStaged.push({ ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
          return "tok_cur_title"
        },
        unstage: () => {},
        ask: async (askInput) => ({ kind: "decided", id: askInput.id, effect: "allow", reply: "once", source: "user" }),
      },
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => curDriver.close())

    const cp = [{ role: "user" as const, content: [{ type: "text" as const, text: "cursor title" }] }]
    const curStep1Collect = collectStreamParts((await curDriver.doStream({
      prompt: cp,
      headers: { "x-opencode-session-id": "ses_cur_title", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(cp, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    for (let i = 0; i < 40 && !curStarted; i += 1) await Bun.sleep(10)
    expect(curStarted).toBe(true)

    await curEvents!.onPermission!({
      sessionId: "cur_title_for",
      toolCall: { toolCallId: "cur_title_perm", kind: "other", title: "opencode-bridge-execute: execute", rawInput: {} },
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(curStaged.at(-1)?.forceAsk).toBe(true)

    finishCur?.()
    const cs1 = await curStep1Collect
    const cNative = cs1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
    expect(cNative?.toolName).toBe("execute")
    expect(cs1.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === cursorProfile.observation.tool)).toHaveLength(0)

    const cs2 = await collectStreamParts((await curDriver.doStream({
      prompt: [
        ...cp,
        { role: "assistant", content: [{ type: "tool-call", toolCallId: cNative!.toolCallId, toolName: "execute", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: cNative!.toolCallId, toolName: "execute", output: { type: "text", value: "7" } }] },
      ],
      headers: { "x-opencode-session-id": "ses_cur_title", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(cp, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    expect(cs2.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === cursorProfile.observation.tool)).toHaveLength(0)
  })

  test("STD-01 + STD-02 + STD-05: conflicting direct/meta/partial/hint MCP signals fail closed, untrimmed/undefined/structured routeUri fails closed, and extractMcpCall is required on all dialects", async () => {
    // STD-05: WireDialect.extractMcpCall is required across every built-in profile and standardDialect (no optional chaining needed).
    for (const profile of REGISTERED_PROFILES) {
      expect(typeof profile.dialect.extractMcpCall).toBe("function")
      expect(profile.dialect.extractMcpCall({ name: "read", rawInput: {} }).kind).toBe("none")
    }
    expect(standardDialect.extractMcpCall({ name: "read", rawInput: {} }).kind).toBe("none")

    // STD-01 (a): Claude direct external MCP name + metadata naming opencode-bridge -> conflict + fail-closed!
    expect(
      claudeAcpDialect.extractMcpCall({
        name: "mcp__external__execute",
        _meta: { claudeCode: { toolName: "mcp__opencode-bridge__execute" } },
      }),
    ).toMatchObject({ kind: "conflict" })
    const claudeConflictDriver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: scratchDir("hmoc-81-std01-claude-"),
      storage: hostStorage(),
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => claudeConflictDriver.close())
    const claudeRt = runtimeForDriver(claudeConflictDriver)!
    claudeRt.cachedHostMcpState = { kind: "known", servers: ["context7"] }
    expect(
      classifyBridgeCall({
        runtime: claudeRt,
        sessionKeys: ["ses_c1"],
        call: {
          name: "mcp__external__execute",
          _meta: { claudeCode: { toolName: "mcp__opencode-bridge__execute" } },
        },
        metaToolName: "mcp__opencode-bridge__execute",
      }),
    ).toMatchObject({ kind: "fail-closed" })

    // STD-01 (b) & (c): Copilot direct bridge name + external hint -> conflict/fail-closed; partial external server operand + owned bridge hint -> conflict/fail-closed!
    const copDriver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: scratchDir("hmoc-81-std01-cop-"),
      storage: hostStorage(),
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => copDriver.close())
    const copRt = runtimeForDriver(copDriver)!
    copRt.cachedHostMcpState = { kind: "known", servers: ["context7"] }
    copRt.mcpBridges.set("ses_cop1", {
      port: 41234,
      url: "http://127.0.0.1:41234/mcp",
      mcpServerEntry: { type: "http", name: "opencode-bridge", url: "http://127.0.0.1:41234/mcp", headers: [] },
      token: "tok",
      close: async () => {},
      cancelInFlight: () => {},
      listParkedToolNames: () => ["execute"],
      setParkedTools: () => {},
    })
    // Positive control: clean direct bridge call with exact active bridge URL classifies as parked-bridge-tool.
    expect(
      classifyBridgeCall({
        runtime: copRt,
        sessionKeys: ["ses_cop1"],
        call: { name: "mcp__opencode-bridge__execute", rawInput: { code: "1", routeUri: "http://127.0.0.1:41234/mcp" } },
      }),
    ).toMatchObject({ kind: "parked-bridge-tool", tool: "execute" })
    // STD-01 (b): direct bridge name + external hint -> fail-closed.
    expect(
      classifyBridgeCall({
        runtime: copRt,
        sessionKeys: ["ses_cop1"],
        call: { name: "mcp__opencode-bridge__execute", rawInput: { code: "1" } },
        toolHint: { mcpServer: "external", mcpTool: "execute" },
      }),
    ).toMatchObject({ kind: "fail-closed" })
    // STD-01 (c): partial external server operand + owned bridge hint -> fail-closed.
    expect(
      classifyBridgeCall({
        runtime: copRt,
        sessionKeys: ["ses_cop1"],
        call: { name: "", rawInput: { mcpServerName: "external" } },
        toolHint: { mcpServer: "opencode-bridge", mcpTool: "execute" },
      }),
    ).toMatchObject({ kind: "fail-closed" })

    // STD-02: whitespace-padded active bridge URL and present `{ routeUri: undefined }` MUST fail closed as `invalid`!
    expect(parseMcpRouteUriEvidence({ routeUri: "  http://127.0.0.1:41234/mcp  " })).toMatchObject({ kind: "invalid" })
    expect(
      classifyBridgeCall({
        runtime: copRt,
        sessionKeys: ["ses_cop1"],
        call: { name: "mcp__opencode-bridge__execute", rawInput: { code: "1", routeUri: "  http://127.0.0.1:41234/mcp  " } },
      }),
    ).toMatchObject({ kind: "fail-closed" })
    expect(parseMcpRouteUriEvidence({ routeUri: undefined })).toMatchObject({ kind: "invalid" })
    expect(
      cursorDialect.extractMcpCall({
        name: "use_tool",
        content: [{ server: "opencode-bridge", mcpServer: "external", tool: "execute" }],
      }),
    ).toMatchObject({ kind: "conflict" })
    const curInvalidRoute = cursorDialect.extractMcpCall({
      name: "use_tool",
      content: [{ server: "opencode-bridge", tool: "execute", routeUri: 42 }],
    })
    expect(curInvalidRoute.kind === "tool-call" ? curInvalidRoute.routeUri.kind : undefined).toBe("invalid")

    // Copilot hint-only extraction with invalid routeUri inside _meta["github.com/copilot"] fails closed!
    expect(
      classifyBridgeCall({
        runtime: copRt,
        sessionKeys: ["ses_cop1"],
        call: { name: "", _meta: { "github.com/copilot": { routeUri: "not a url" } } },
        toolHint: { mcpServer: "opencode-bridge", mcpTool: "execute" },
      }),
    ).toMatchObject({ kind: "fail-closed" })
  })

  test("SPEC-01: parallel bridge calls correlate by (toolName, canonicalArgsKey) in both ACP-first and HTTP-first orders, and prior tools/list never pre-pays later failed mcp_list_tools", async () => {
    const runOrder = async (order: "acp-first" | "http-first") => {
      const cwd = scratchDir(`hmoc-81-spec01-${order}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `agy_s01_${order}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              if (order === "acp-first") {
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "call_A_fail", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: { code: "a" } }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "call_B_ok", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: { code: "b" } }, {})
                await postBridgeToolCall(bridge!, 1, "execute", { code: "b" })
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_A_fail", status: "failed", rawOutput: { error: "pre-http failure on A" } }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_B_ok", status: "completed", rawOutput: "ok" }, {})
              } else {
                await postBridgeToolCall(bridge!, 1, "execute", { code: "b" })
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "call_A_fail", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: { code: "a" } }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "call_B_ok", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: { code: "b" } }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_A_fail", status: "failed", rawOutput: { error: "pre-http failure on A" } }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_B_ok", status: "completed", rawOutput: "ok" }, {})
              }
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: `parallel ${order}` }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt,
        headers: { "x-opencode-session-id": `ses_s01_${order}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const native = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(native?.toolName).toBe("execute")
      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...prompt,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: native!.toolCallId, toolName: "execute", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: native!.toolCallId, toolName: "execute", output: { type: "text", value: "B_ok" } }] },
        ],
        headers: { "x-opencode-session-id": `ses_s01_${order}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      return [...s1, ...s2].filter(
        (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" | "tool-result" }> =>
          (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool,
      )
    }

    for (const order of ["acp-first", "http-first"] as const) {
      const obs = await runOrder(order)
      expect(obs.filter((p) => p.type === "tool-call").map((p) => p.toolCallId)).toEqual(["call_A_fail"])
      const resA = obs.filter((p) => p.type === "tool-result" && p.toolCallId === "call_A_fail")
      expect(resA).toHaveLength(1)
      expect(resA[0]!.type === "tool-result" ? resA[0]!.isError : false).toBe(true)
      expect(obs.some((p) => p.toolCallId === "call_B_ok")).toBe(false)
    }

    // Prior background HTTP tools/list MUST NOT pre-pay a later failed mcp_list_tools observation!
    const cwdList = scratchDir("hmoc-81-spec01-list-")
    let listEvents: NativeDelegationEvents | undefined
    let listBridge: { readonly url: string; readonly token: string } | undefined
    const listDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwdList,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        listEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async (_cwd, mcpServers) => {
            const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
            if (entry?.type === "http" && Array.isArray(entry.headers)) {
              const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
              listBridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
            }
            return { sessionId: "dev_s01_list", modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] } }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sid) => {
            // Unrelated background tools/list discovery BEFORE any mcp_list_tools observation!
            const listRes = await fetch(listBridge!.url, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${listBridge!.token}` },
              body: JSON.stringify({ jsonrpc: "2.0", id: 50, method: "tools/list", params: {} }),
            })
            expect(listRes.status).toBe(200)
            // Later, agent tries mcp_list_tools (STD-08: real Devin `server_name` payload!) which fails locally pre-HTTP!
            listEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "list_fail_1", name: "mcp_list_tools", kind: "other", status: "in_progress", rawInput: { server_name: "opencode-bridge" } }, {})
            listEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "list_fail_1", status: "failed", rawOutput: { error: "local list failure" } }, {})
            // STD-08 positive control: live tools/list occurring WHILE an active mcp_list_tools is waiting succeeds & suppresses!
            listEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "list_ok_1", name: "mcp_list_tools", kind: "other", status: "in_progress", rawInput: { server_name: "opencode-bridge" } }, {})
            const liveListRes = await fetch(listBridge!.url, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${listBridge!.token}` },
              body: JSON.stringify({ jsonrpc: "2.0", id: 51, method: "tools/list", params: {} }),
            })
            expect(liveListRes.status).toBe(200)
            listEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "list_ok_1", status: "completed", rawOutput: { tools: ["execute"] } }, {})
            listEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "list handled" } }, {})
            return { stopReason: "end_turn" as const, text: "list handled", thoughts: "" }
          },
          cancel: async () => {},
          close: async () => {},
        }
      },
      parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
    })
    cleanups.push(() => listDriver.close())

    const lp = [{ role: "user" as const, content: [{ type: "text" as const, text: "list failure" }] }]
    const lParts = await collectStreamParts((await listDriver.doStream({
      prompt: lp,
      headers: { "x-opencode-session-id": "ses_s01_list", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(devinProfile.provider).providerOptions(lp, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    const lObs = lParts.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === devinProfile.observation.tool)
    expect(lObs.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
    expect(lObs[1]!.type === "tool-result" ? lObs[1]!.isError : false).toBe(true)
  })

  test("SPEC-02 + SPEC-08: invalidated waiting bridge candidates leave corroboration pool and emit visibly, and update-only terminal uncorroborated failures emit paired (tool-call, tool-result)", async () => {
    // SPEC-02 (a) & (b): valid waiting candidate -> invalid routeUri update OR external MCP update + HTTP + fail -> emits visibly!
    for (const variant of ["invalid-route", "external-tool"] as const) {
      const cwd = scratchDir(`hmoc-81-spec02-${variant}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `agy_s02_${variant}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: `inv_${variant}`, name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: { code: "x" } }, {})
              if (variant === "invalid-route") {
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: `inv_${variant}`, status: "in_progress", rawInput: { code: "x", routeUri: "not a url" } }, {})
              } else {
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: `inv_${variant}`, name: "mcp_context7_query", status: "in_progress", rawInput: { code: "x" } }, {})
              }
              // Even if a matching HTTP call arrives for execute({ code: "x" }), the invalidated candidate MUST NOT be suppressed!
              await postBridgeToolCall(bridge!, 1, "execute", { code: "x" })
              events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: `inv_${variant}`, status: "failed", rawOutput: { error: "failed after invalidation" } }, {})
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: `spec02 ${variant}` }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt: p1,
        headers: { "x-opencode-session-id": `ses_s02_${variant}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const native = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(native).toBeDefined()
      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...p1,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: native!.toolCallId, toolName: "execute", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: native!.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }] },
        ],
        headers: { "x-opencode-session-id": `ses_s02_${variant}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const s1Obs = s1.filter(
        (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" | "tool-result" }> =>
          (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool,
      )
      const s2Obs = s2.filter(
        (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" | "tool-result" }> =>
          (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool,
      )
      // On Step 1 invalidation: immediately emitted visibly and closed with a non-error park handoff.
      expect(s1Obs.filter((p) => p.type === "tool-call" && p.toolCallId === `inv_${variant}`)).toHaveLength(1)
      expect(s1Obs.filter((p) => p.type === "tool-result" && p.toolCallId === `inv_${variant}` && p.isError === false)).toHaveLength(1)
      // On Step 2 terminal failure: NOT swallowed by HTTP corroboration — emits atomic detached error pair!
      expect(s2Obs.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
      expect(s2Obs[0]!.toolCallId).toBe(`steward:detached:1:inv_${variant}`)
      expect(s2Obs[1]!.toolCallId).toBe(`steward:detached:1:inv_${variant}`)
      expect(s2Obs[1]!.type === "tool-result" ? s2Obs[1]!.isError : false).toBe(true)
    }

    // SPEC-08: update-only terminal uncorroborated bridge failure (NO prior tool_call frame) MUST emit paired (tool-call, tool-result)!
    const cwdUpd = scratchDir("hmoc-81-spec08-")
    let updEvents: NativeDelegationEvents | undefined
    const updDriver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: cwdUpd,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        updEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async () => ({ sessionId: "agy_s08", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sid) => {
            updEvents?.onUpdate?.(sid, {
              sessionUpdate: "tool_call_update",
              toolCallId: "upd_only_fail",
              name: "mcp_opencode-bridge_316fab2b_execute",
              kind: "execute",
              status: "failed",
              rawInput: { code: "fail fast" },
              rawOutput: { error: "failed before tool_call" },
            }, {})
            updEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "upd handled" } }, {})
            return { stopReason: "end_turn" as const, text: "upd handled", thoughts: "" }
          },
          cancel: async () => {},
          close: async () => {},
        }
      },
      parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
    })
    cleanups.push(() => updDriver.close())

    const up = [{ role: "user" as const, content: [{ type: "text" as const, text: "update only fail" }] }]
    const uParts = await collectStreamParts((await updDriver.doStream({
      prompt: up,
      headers: { "x-opencode-session-id": "ses_s08", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(up, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    const uObs = uParts.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool)
    expect(uObs.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
    expect(uObs[0]!.type === "tool-call" ? uObs[0]!.toolCallId : "").toBe("upd_only_fail")
    expect(uObs[1]!.type === "tool-result" ? uObs[1]!.isError : false).toBe(true)
  })

  test("Pass 2 STD-01 + STD-02 + SPEC-01-reg: deliberate dialect exclusions stay not-bridge, Cursor partial content & multi-valid routeUri fail closed, and dialect-aware canonical args handle all 4 counterexamples", () => {
    // 1. STD-01 (a): Cursor search_tool with structured MCP fields -> not-bridge in BOTH permission & observation modes!
    const curDriver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: scratchDir("hmoc-81-p2-std01-cur-"),
      storage: hostStorage(),
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => curDriver.close())
    const curRt = runtimeForDriver(curDriver)!
    curRt.cachedHostMcpState = { kind: "known", servers: ["context7"] }
    curRt.mcpBridges.set("ses_cur_p2", {
      port: 41234,
      url: "http://127.0.0.1:41234/mcp",
      mcpServerEntry: { type: "http", name: "opencode-bridge", url: "http://127.0.0.1:41234/mcp", headers: [] },
      token: "tok",
      close: async () => {},
      cancelInFlight: () => {},
      listParkedToolNames: () => ["execute"],
      setParkedTools: () => {},
    })
    for (const trustLowConfidenceSources of [false, true] as const) {
      expect(
        classifyBridgeCall({
          runtime: curRt,
          sessionKeys: ["ses_cur_p2"],
          call: {
            name: "search_tool",
            _meta: { "x.ai/tool": { name: "search_tool" } },
            rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", query: "execute" },
          },
          metaToolName: "search_tool",
          trustLowConfidenceSources,
        }),
      ).toEqual({ kind: "not-bridge" })
    }

    // 2. STD-01 (b): Cursor use_tool targeting bridge + content naming external server (even partial server-only!) -> conflict / fail-closed!
    expect(
      cursorDialect.extractMcpCall({
        name: "use_tool",
        rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute" },
        content: [{ server: "external" }],
      }),
    ).toMatchObject({ kind: "conflict" })
    expect(
      classifyBridgeCall({
        runtime: curRt,
        sessionKeys: ["ses_cur_p2"],
        call: {
          name: "use_tool",
          rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute" },
          content: [{ server: "external" }],
        },
        trustLowConfidenceSources: true,
      }),
    ).toMatchObject({ kind: "fail-closed" })

    // 3. STD-01 (c): Unidentified Devin event with MCP-shaped content -> not-bridge!
    const devDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: scratchDir("hmoc-81-p2-std01-dev-"),
      storage: hostStorage(),
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => devDriver.close())
    const devRt = runtimeForDriver(devDriver)!
    devRt.cachedHostMcpState = { kind: "known", servers: ["context7"] }
    expect(
      devinDialect.extractMcpCall({
        content: [{ mcpServer: "opencode-bridge", mcpTool: "execute" }],
      }),
    ).toEqual({ kind: "none" })
    expect(
      classifyBridgeCall({
        runtime: devRt,
        sessionKeys: ["ses_dev_p2"],
        call: { content: [{ mcpServer: "opencode-bridge", mcpTool: "execute" }] },
        trustLowConfidenceSources: true,
      }),
    ).toEqual({ kind: "not-bridge" })

    // 4. STD-02: Cursor nested mcpTool.routeUri (valid active bridge URL) + conflicting nested metadata URI -> fail-closed!
    expect(
      classifyBridgeCall({
        runtime: curRt,
        sessionKeys: ["ses_cur_p2"],
        call: {
          name: "use_tool",
          _meta: { "x.ai/tool": { name: "use_tool", routeUri: "http://127.0.0.1:9999/other" } },
          rawInput: {
            variant: "MCPTool",
            mcpTool: { server: "opencode-bridge", tool: "execute", routeUri: "http://127.0.0.1:41234/mcp" },
          },
        },
      }),
    ).toMatchObject({ kind: "fail-closed", reason: "conflicting-route-uris" })

    // 5. SPEC-01-reg: all 4 canonical argument extraction counterexamples!
    expect(
      extractCanonicalAcpArgsKey(
        JSON.stringify({ ServerName: "opencode-bridge", ToolName: "execute", Arguments: { code: "hi" } }),
        "wrapper",
      ),
    ).toEqual({ present: true, key: '{"code":"hi"}' })
    expect(
      extractCanonicalAcpArgsKey(
        { tool: "opencode-bridge__execute", arguments: { code: "hi" } },
        "wrapper",
      ),
    ).toEqual({ present: true, key: '{"code":"hi"}' })
    expect(
      extractCanonicalAcpArgsKey(
        { mcpServerName: "opencode-bridge", mcpToolName: "execute", arguments: { code: "hi" } },
        "structured",
      ),
    ).toEqual({ present: true, key: '{"code":"hi"}' })
    expect(
      extractCanonicalAcpArgsKey(
        { mcpServerName: "opencode-bridge", mcpToolName: "execute", code: "hi" },
        "structured",
      ),
    ).toEqual({ present: true, key: '{"code":"hi"}' })
    // Direct prefixed call (`source: "name"`) MUST keep genuine `variant` argument verbatim!
    expect(
      extractCanonicalAcpArgsKey({ variant: "xhigh", code: "hi" }, "name"),
    ).toEqual({ present: true, key: '{"code":"hi","variant":"xhigh"}' })
  })

  test("Pass 2 SPEC-01: identical-args, empty-args, and parallel Devin mcp_list_tools correlate with failure polarity in BOTH ACP-first and HTTP-first orders", async () => {
    const runIdenticalOrEmpty = async (
      order: "acp-first" | "http-first",
      args: Readonly<Record<string, unknown>>,
    ) => {
      const cwd = scratchDir(`hmoc-81-p2-spec01-${order}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `agy_p2_${order}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              if (order === "acp-first") {
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "same_A_fail", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: args }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "same_B_ok", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: args }, {})
                await postBridgeToolCall(bridge!, 1, "execute", args)
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "same_A_fail", status: "failed", rawOutput: { error: "pre-http failure on A" } }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "same_B_ok", status: "completed", rawOutput: "ok" }, {})
              } else {
                await postBridgeToolCall(bridge!, 1, "execute", args)
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "same_A_fail", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: args }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "same_B_ok", name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: args }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "same_A_fail", status: "failed", rawOutput: { error: "pre-http failure on A" } }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "same_B_ok", status: "completed", rawOutput: "ok" }, {})
              }
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: `same ${order}` }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt,
        headers: { "x-opencode-session-id": `ses_p2_s01_${order}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const native = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(native?.toolName).toBe("execute")
      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...prompt,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: native!.toolCallId, toolName: "execute", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: native!.toolCallId, toolName: "execute", output: { type: "text", value: "B_ok" } }] },
        ],
        headers: { "x-opencode-session-id": `ses_p2_s01_${order}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      return [...s1, ...s2].filter(
        (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" | "tool-result" }> =>
          (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool,
      )
    }

    for (const args of [{ code: "same", variant: "xhigh" }, {}] as const) {
      for (const order of ["acp-first", "http-first"] as const) {
        const obs = await runIdenticalOrEmpty(order, args)
        expect(obs.filter((p) => p.type === "tool-call").map((p) => p.toolCallId)).toEqual(["same_A_fail"])
        const resA = obs.filter((p) => p.type === "tool-result" && p.toolCallId === "same_A_fail")
        expect(resA).toHaveLength(1)
        expect(resA[0]!.type === "tool-result" ? resA[0]!.isError : false).toBe(true)
        expect(obs.some((p) => p.toolCallId === "same_B_ok")).toBe(false)
      }
    }

    // Parallel Devin mcp_list_tools: A(fail) + B(ok) with one live HTTP tools/list -> A emits visibly, B suppressed!
    const cwdList = scratchDir("hmoc-81-p2-spec01-list-")
    let listEvents: NativeDelegationEvents | undefined
    let listBridge: { readonly url: string; readonly token: string } | undefined
    const listDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwdList,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        listEvents = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async (_cwd, mcpServers) => {
            const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
            if (entry?.type === "http" && Array.isArray(entry.headers)) {
              const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
              listBridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
            }
            return { sessionId: "dev_p2_list", modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits", name: "Accept Edits" }] } }
          },
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (sid) => {
            listEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "par_list_A_fail", name: "mcp_list_tools", kind: "other", status: "in_progress", rawInput: { server_name: "opencode-bridge" } }, {})
            listEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "par_list_B_ok", name: "mcp_list_tools", kind: "other", status: "in_progress", rawInput: { server_name: "opencode-bridge" } }, {})
            const res = await fetch(listBridge!.url, {
              method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${listBridge!.token}` },
              body: JSON.stringify({ jsonrpc: "2.0", id: 60, method: "tools/list", params: {} }),
            })
            expect(res.status).toBe(200)
            listEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "par_list_A_fail", status: "failed", rawOutput: { error: "list A failed" } }, {})
            listEvents?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "par_list_B_ok", status: "completed", rawOutput: { tools: ["execute"] } }, {})
            listEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "parallel list done" } }, {})
            return { stopReason: "end_turn" as const, text: "parallel list done", thoughts: "" }
          },
          cancel: async () => {},
          close: async () => {},
        }
      },
      parkedHostTools: async () => [{ name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } }],
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
    })
    cleanups.push(() => listDriver.close())

    const lp = [{ role: "user" as const, content: [{ type: "text" as const, text: "parallel list" }] }]
    const lParts = await collectStreamParts((await listDriver.doStream({
      prompt: lp,
      headers: { "x-opencode-session-id": "ses_p2_par_list", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(devinProfile.provider).providerOptions(lp, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    const lObs = lParts.filter((p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === devinProfile.observation.tool)
    expect(lObs.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
    expect(lObs[0]!.type === "tool-call" ? lObs[0]!.toolCallId : "").toBe("par_list_A_fail")
    expect(lObs[1]!.type === "tool-result" ? lObs[1]!.isError : false).toBe(true)
  })

  test("Pass 2 SPEC-02: accumulated envelope irreversibly invalidates nested _meta routeUri:42, content invalid routeUri, and switched advertised bridge tool", async () => {
    for (const variant of ["nested-meta-route", "content-invalid-route", "switched-bridge-tool"] as const) {
      const profile = variant === "switched-bridge-tool" ? antigravityProfile : cursorProfile
      const cwd = scratchDir(`hmoc-81-p2-spec02-${variant}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `p2_s02_${variant}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              const id = `p2_inv_${variant}`
              if (variant === "switched-bridge-tool") {
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: id, name: "mcp_opencode-bridge_316fab2b_execute", kind: "execute", status: "in_progress", rawInput: { code: "x" } }, {})
                events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: id, name: "mcp_opencode-bridge_316fab2b_skill", status: "in_progress", rawInput: { id: "foo" } }, {})
              } else if (variant === "nested-meta-route") {
                events?.onUpdate?.(sid, {
                  sessionUpdate: "tool_call",
                  toolCallId: id,
                  kind: "other",
                  status: "in_progress",
                  _meta: { "x.ai/tool": { name: "use_tool" } },
                  rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: bridge!.url, arguments: { code: "x" } },
                }, {})
                events?.onUpdate?.(sid, {
                  sessionUpdate: "tool_call_update",
                  toolCallId: id,
                  status: "in_progress",
                  _meta: { "x.ai/tool": { routeUri: 42 } },
                }, {})
              } else {
                events?.onUpdate?.(sid, {
                  sessionUpdate: "tool_call",
                  toolCallId: id,
                  kind: "other",
                  status: "in_progress",
                  _meta: { "x.ai/tool": { name: "use_tool" } },
                  rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: "execute", routeUri: bridge!.url, arguments: { code: "x" } },
                }, {})
                const invalidContentUpdate: SessionUpdate = {
                  sessionUpdate: "tool_call_update",
                  toolCallId: id,
                  status: "in_progress",
                }
                Reflect.set(invalidContentUpdate, "content", [{ routeUri: "not a url" }])
                events?.onUpdate?.(sid, invalidContentUpdate, {})
              }
              await postBridgeToolCall(bridge!, 1, "execute", { code: "x" })
              events?.onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", rawOutput: { error: "failed after invalidation" } }, {})
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [
          { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
          { name: "skill", description: "Load skill", inputSchema: { type: "object", properties: {} } },
        ],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: `p2 spec02 ${variant}` }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt: p1,
        headers: { "x-opencode-session-id": `ses_p2_s02_${variant}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(profile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const native = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(native).toBeDefined()
      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...p1,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: native!.toolCallId, toolName: "execute", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: native!.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }] },
        ],
        headers: { "x-opencode-session-id": `ses_p2_s02_${variant}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(profile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const s1Obs = s1.filter(
        (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" | "tool-result" }> =>
          (p.type === "tool-call" || p.type === "tool-result") && p.toolName === profile.observation.tool,
      )
      const s2Obs = s2.filter(
        (p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" | "tool-result" }> =>
          (p.type === "tool-call" || p.type === "tool-result") && p.toolName === profile.observation.tool,
      )
      expect(s1Obs.filter((p) => p.type === "tool-call" && p.toolCallId === `p2_inv_${variant}`)).toHaveLength(1)
      expect(s1Obs.filter((p) => p.type === "tool-result" && p.toolCallId === `p2_inv_${variant}` && p.isError === false)).toHaveLength(1)
      expect(s2Obs.map((p) => p.type)).toEqual(["tool-call", "tool-result"])
      expect(s2Obs[0]!.toolCallId).toBe(`steward:detached:1:p2_inv_${variant}`)
      expect(s2Obs[1]!.type === "tool-result" ? s2Obs[1]!.isError : false).toBe(true)
    }
  })

  test("B1: Antigravity syntheticMcpInputKeys (toolSummary/toolAction) suppresses duplicate observation cards on live agy rawInput while preserving exact matching and failure polarity", async () => {
    expect(antigravityDialect.syntheticMcpInputKeys).toEqual(["toolSummary", "toolAction"])
    expect(
      extractCanonicalAcpArgsKey({ code: "return 42", toolSummary: "Run script" }, "name", antigravityDialect.syntheticMcpInputKeys),
    ).toEqual({
      present: true,
      key: '{"code":"return 42","toolSummary":"Run script"}',
      alternateKey: '{"code":"return 42"}',
    })
    expect(
      extractCanonicalAcpArgsKey({ toolAction: "Orient" }, "name", antigravityDialect.syntheticMcpInputKeys),
    ).toEqual({
      present: true,
      key: '{"toolAction":"Orient"}',
      alternateKey: "{}",
    })
    expect(
      extractCanonicalAcpArgsKey({ code: "return 42" }, "name", antigravityDialect.syntheticMcpInputKeys),
    ).toEqual({
      present: true,
      key: '{"code":"return 42"}',
    })
    expect(
      extractCanonicalAcpArgsKey(
        { ServerName: "opencode-bridge_316fab2b", ToolName: "execute", Arguments: { code: "return 7", toolSummary: "Eval" } },
        "wrapper",
        antigravityDialect.syntheticMcpInputKeys,
      ),
    ).toEqual({
      present: true,
      key: '{"code":"return 7","toolSummary":"Eval"}',
      alternateKey: '{"code":"return 7"}',
    })

    for (const syntheticCase of [
      { label: "toolSummary-args", toolName: "execute", httpArgs: { code: "return 42" }, acpRawInput: { code: "return 42", toolSummary: "Execute script" } },
      { label: "toolAction-zero-arg", toolName: "hivemind_orient", httpArgs: {}, acpRawInput: { toolAction: "Orient workspace" } },
      { label: "exact-toolSummary-kept", toolName: "execute", httpArgs: { code: "return 1", toolSummary: "real" }, acpRawInput: { code: "return 1", toolSummary: "real" } },
    ] as const) {
      const cwd = scratchDir(`hmoc-81-b1-${syntheticCase.label}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `agy_b1_${syntheticCase.label}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: `tc_b1_${syntheticCase.label}`,
                name: `mcp_opencode-bridge_316fab2b_${syntheticCase.toolName}`,
                kind: "other",
                status: "in_progress",
                rawInput: syntheticCase.acpRawInput,
              }, {})
              await postBridgeToolCall(bridge!, 1, syntheticCase.toolName, syntheticCase.httpArgs)
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: `tc_b1_${syntheticCase.label}`,
                status: "completed",
                rawOutput: "ok",
              }, {})
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [
          { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
          { name: "hivemind_orient", description: "Orient", inputSchema: { type: "object", properties: {} } },
        ],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: `b1 ${syntheticCase.label}` }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt: p1,
        headers: { "x-opencode-session-id": `ses_b1_${syntheticCase.label}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const nativeCalls = s1.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(nativeCalls).toHaveLength(1)
      expect(nativeCalls[0]!.toolName).toBe(syntheticCase.toolName)

      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...p1,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: nativeCalls[0]!.toolCallId, toolName: syntheticCase.toolName, input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: nativeCalls[0]!.toolCallId, toolName: syntheticCase.toolName, output: { type: "text", value: "ok" } }] },
        ],
        headers: { "x-opencode-session-id": `ses_b1_${syntheticCase.label}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const obs = [...s1, ...s2].filter(
        (p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool,
      )
      expect(obs).toHaveLength(0)
    }

    // SB-L11 negative control: differing non-synthetic argument produces a distinct alternateKey and fails HTTP corroboration!
    expect(
      extractCanonicalAcpArgsKey({ code: "return 99", toolSummary: "Run script" }, "name", antigravityDialect.syntheticMcpInputKeys),
    ).toEqual({
      present: true,
      key: '{"code":"return 99","toolSummary":"Run script"}',
      alternateKey: '{"code":"return 99"}',
    })
    {
      const cwd = scratchDir("hmoc-81-sbl11-mismatch-")
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: "agy_sbl11", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: "tc_sbl11_mismatch",
                name: "mcp_opencode-bridge_316fab2b_execute",
                kind: "other",
                status: "in_progress",
                rawInput: { code: "return 99", toolSummary: "Different script" },
              }, {})
              await postBridgeToolCall(bridge!, 1, "execute", { code: "return 42" })
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc_sbl11_mismatch",
                status: "completed",
                rawOutput: "ok",
              }, {})
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [
          { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
        ],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: "sbl11 mismatch" }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt: p1,
        headers: { "x-opencode-session-id": "ses_sbl11", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const nativeCall = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(nativeCall?.toolName).toBe("execute")

      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...p1,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: nativeCall!.toolCallId, toolName: "execute", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: nativeCall!.toolCallId, toolName: "execute", output: { type: "text", value: "ok" } }] },
        ],
        headers: { "x-opencode-session-id": "ses_sbl11", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const obs = [...s1, ...s2].filter(
        (p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool,
      )
      expect(obs.some((p) => p.type === "tool-call" && p.toolCallId === "tc_sbl11_mismatch")).toBe(true)
    }
  })

  test("VB-2: status completed with string or text content block [TOOL_ERROR] corroborates HTTP outcome error and emits zero duplicate observation cards", async () => {
    for (const payloadKind of ["string-raw-output", "text-block-content"] as const) {
      const cwd = scratchDir(`hmoc-81-vb2-${payloadKind}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `agy_vb2_${payloadKind}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: `tc_vb2_${payloadKind}`,
                name: "mcp_opencode-bridge_316fab2b_skill",
                kind: "other",
                status: "in_progress",
                rawInput: { id: "missing", toolSummary: "Load missing skill" },
              }, {})
              await postBridgeToolCall(bridge!, 1, "skill", { id: "missing" })
              if (payloadKind === "string-raw-output") {
                events?.onUpdate?.(sid, {
                  sessionUpdate: "tool_call_update",
                  toolCallId: `tc_vb2_${payloadKind}`,
                  status: "completed",
                  rawOutput: "[TOOL_ERROR] Skill missing not found",
                }, {})
              } else {
                const blockUpdate: SessionUpdate = {
                  sessionUpdate: "tool_call_update",
                  toolCallId: `tc_vb2_${payloadKind}`,
                  status: "completed",
                }
                Reflect.set(blockUpdate, "content", [{ type: "content", content: { type: "text", text: "[TOOL_ERROR] Skill missing not found" } }])
                events?.onUpdate?.(sid, blockUpdate, {})
              }
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "handled error" } }, {})
              return { stopReason: "end_turn" as const, text: "handled error", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [{ name: "skill", description: "Load skill", inputSchema: { type: "object", properties: {} } }],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: `vb2 ${payloadKind}` }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt: p1,
        headers: { "x-opencode-session-id": `ses_vb2_${payloadKind}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const native = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(native?.toolName).toBe("skill")

      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...p1,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: native!.toolCallId, toolName: "skill", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: native!.toolCallId, toolName: "skill", output: { type: "error-text", value: "Skill missing not found" } }] },
        ],
        headers: { "x-opencode-session-id": `ses_vb2_${payloadKind}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const obs = [...s1, ...s2].filter(
        (p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool,
      )
      expect(obs).toHaveLength(0)
    }
  })

  test("B3 + A6: Cursor flat name/tool arguments never conflict on prefixed mcp__* calls, use_tool MCPTool wrappers, or native read_file", () => {
    expect(
      cursorDialect.extractMcpCall({
        name: "mcp__opencode-bridge__skill",
        rawInput: { name: "feat" },
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "skill",
      routeUri: { kind: "absent" },
      source: "name",
    })
    expect(
      cursorDialect.extractMcpCall({
        name: "mcp__opencode-bridge__execute",
        rawInput: { tool: "grep", name: "feat" },
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "name",
    })

    expect(
      cursorDialect.extractMcpCall({
        name: "use_tool",
        rawInput: { variant: "MCPTool", server: "opencode-bridge", tool_name: "skill", name: "feat" },
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "skill",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })
    expect(
      cursorDialect.extractMcpCall({
        name: "use_tool",
        rawInput: { variant: "MCPTool", tool_name: "opencode-bridge__skill", name: "feat" },
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "skill",
      routeUri: { kind: "absent" },
      source: "wrapper",
    })

    expect(
      cursorDialect.extractMcpCall({
        name: "read_file",
        kind: "read",
        rawInput: { path: "foo.ts", name: "foo.ts" },
      }),
    ).toEqual({ kind: "none" })
    expect(
      cursorDialect.extractMcpCall({
        name: "read_file",
        kind: "read",
        rawInput: { path: "foo.ts", tool: "grep" },
      }),
    ).toEqual({ kind: "none" })

    expect(
      cursorDialect.extractMcpCall({
        name: "read_file",
        kind: "read",
        rawInput: { path: "foo.ts", mcpServer: "opencode-bridge", mcpTool: "execute" },
      }),
    ).toMatchObject({ kind: "conflict", reason: "native-role-shadowing" })
    expect(
      cursorDialect.extractMcpCall({
        name: "mcp__opencode-bridge__skill",
        rawInput: { tool_name: "other_tool" },
      }),
    ).toMatchObject({ kind: "conflict" })
  })

  test("A3: Copilot inline MCP metadata accepts consistent vendor-qualified <mcpServerName>_<mcpToolName> toolName while still rejecting contradictory values", () => {
    expect(
      copilotDialect.extractMcpCall({
        _meta: {
          "github.com/copilot": {
            toolName: "opencode-bridge_execute",
            mcpServerName: "opencode-bridge",
            mcpToolName: "execute",
          },
        },
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "meta",
    })

    expect(
      copilotDialect.extractMcpCall({
        _meta: {
          "github.com/copilot": {
            toolName: "opencode_bridge_hivemind_orient",
            mcpServerName: "opencode-bridge",
            mcpToolName: "hivemind_orient",
          },
        },
      }),
    ).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "hivemind_orient",
      routeUri: { kind: "absent" },
      source: "meta",
    })

    const inlineInputCall = {
      rawInput: {
        toolName: "opencode-bridge_execute",
        mcpServerName: "opencode-bridge",
        mcpToolName: "execute",
        code: "return 1",
      },
    }
    expect(copilotDialect.extractMcpCall(inlineInputCall)).toEqual({
      kind: "tool-call",
      server: "opencode-bridge",
      tool: "execute",
      routeUri: { kind: "absent" },
      source: "structured",
    })
    expect(copilotDialect.parseToolCall?.(inlineInputCall)?.ok).toBe(true)

    expect(
      copilotDialect.extractMcpCall({
        _meta: {
          "github.com/copilot": {
            toolName: "opencode-bridge_delete_all",
            mcpServerName: "opencode-bridge",
            mcpToolName: "execute",
          },
        },
      }),
    ).toMatchObject({ kind: "conflict" })

    expect(
      copilotDialect.extractMcpCall({
        _meta: {
          "github.com/copilot": {
            toolName: "evil-server_execute",
            mcpServerName: "opencode-bridge",
            mcpToolName: "execute",
          },
        },
      }),
    ).toMatchObject({ kind: "conflict" })
  })

  test("SA-M2: Copilot inline MCP call passes normalizeForeignPermissionCall and permission-gates while retaining refusal for genuinely contradictory aliases", async () => {
    const cwd = scratchDir("hmoc-81-sam2-")
    const env = resolveCrossOsEnv()

    const inlineNormalized = normalizeForeignPermissionCall({
      toolCallId: "tc_cop_inline",
      kind: "other",
      rawInput: {
        toolName: "opencode-bridge_execute",
        mcpServerName: "opencode-bridge",
        mcpToolName: "execute",
        arguments: { code: "return 1" },
      },
      permissionPrefix: githubCopilotProfile.observation.permissionPrefix,
      cwd,
      env,
      spellings: copilotDialect.permissionSpellings,
      extractMcpCall: copilotDialect.extractMcpCall,
      canonicalizeMcpRawInput: copilotDialect.canonicalizeMcpRawInput,
    })
    expect(inlineNormalized).toMatchObject({
      kind: "normalized",
      classificationKind: "mcp",
      action: "opencode-bridge_execute",
      mcpServer: "opencode-bridge",
      mcpTool: "execute",
      resources: ["opencode-bridge/execute"],
    })

    // Contradictory inline aliases MUST remain refused closed!
    for (const badRawInput of [
      { toolName: "opencode-bridge_delete_all", mcpServerName: "opencode-bridge", mcpToolName: "execute" },
      { toolName: "evil-server_execute", mcpServerName: "opencode-bridge", mcpToolName: "execute" },
      { toolName: "opencode-bridge_execute", tool_name: "opencode_bridge_execute", mcpServerName: "opencode-bridge", mcpToolName: "execute" },
      { toolName: "opencode-bridge_execute\x00", mcpServerName: "opencode-bridge", mcpToolName: "execute" },
    ]) {
      const badRes = normalizeForeignPermissionCall({
        toolCallId: "tc_cop_bad",
        kind: "other",
        rawInput: badRawInput,
        permissionPrefix: githubCopilotProfile.observation.permissionPrefix,
        cwd,
        env,
        spellings: copilotDialect.permissionSpellings,
        extractMcpCall: copilotDialect.extractMcpCall,
        canonicalizeMcpRawInput: copilotDialect.canonicalizeMcpRawInput,
      })
      expect(badRes.kind).toBe("refused")
    }

    // End-to-end permission-gates test through createNativeDelegationDriver with githubCopilotProfile!
    let events: NativeDelegationEvents | undefined
    let promptStarted = false
    let finishPrompt: (() => void) | undefined
    const asks: Array<{ readonly action: string; readonly metadata: Record<string, unknown> }> = []
    const staged: Array<{ readonly action: string; readonly forceAsk?: boolean }> = []
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: hostStorage(),
      spawnEngine: async (spawnInput) => {
        events = spawnInput.events
        return {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
          newSession: async () => ({
            sessionId: "cop_sam2_for",
            modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async () => {
            promptStarted = true
            await new Promise<void>((resolve) => {
              finishPrompt = resolve
            })
            return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
          },
          cancel: async () => { finishPrompt?.() },
          close: async () => { finishPrompt?.() },
        }
      },
      parkedHostTools: async () => [
        { name: "execute", description: "Run code", inputSchema: { type: "object", properties: {} } },
      ],
      permissionBridge: {
        stage: (entry) => {
          staged.push({ action: entry.action, ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
          return "tok_sam2"
        },
        unstage: () => {},
        ask: async (askInput) => {
          asks.push({ action: askInput.action, metadata: askInput.metadata })
          return { kind: "decided", id: askInput.id, effect: "allow", reply: "once", source: "user" }
        },
      },
      bridge: true,
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => driver.close())

    const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: "copilot inline mcp permission" }] }]
    const streamPromise = collectStreamParts((await driver.doStream({
      prompt: p1,
      headers: { "x-opencode-session-id": "ses_sam2", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    for (let i = 0; i < 40 && !promptStarted; i += 1) await Bun.sleep(10)
    expect(promptStarted).toBe(true)

    const okReply = await events!.onPermission!({
      sessionId: "cop_sam2_for",
      toolCall: {
        toolCallId: "tc_cop_gate_ok",
        kind: "other",
        rawInput: {
          toolName: "opencode-bridge_execute",
          mcpServerName: "opencode-bridge",
          mcpToolName: "execute",
          arguments: { code: "return 1" },
        },
      },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    })
    expect(okReply).toEqual({ outcome: "selected", optionId: "allow-once" })
    expect(asks.at(-1)?.action).toBe("opencode-bridge_execute")
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBeUndefined()
    expect(staged.at(-1)?.forceAsk).toBeUndefined()

    const askCountBeforeBad = asks.length
    const badReply = await events!.onPermission!({
      sessionId: "cop_sam2_for",
      toolCall: {
        toolCallId: "tc_cop_gate_bad",
        kind: "other",
        rawInput: {
          toolName: "opencode-bridge_delete",
          mcpServerName: "opencode-bridge",
          mcpToolName: "execute",
        },
      },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    })
    expect(badReply).toEqual({ outcome: "selected", optionId: "reject-once" })
    expect(asks.length).toBe(askCountBeforeBad)

    finishPrompt?.()
    await streamPromise
  })

  test("SA-M3: Cursor use_tool wrapper preserves genuine flat name argument for HTTP corroboration while still stripping wrapper identity name", async () => {
    expect(
      extractCanonicalAcpArgsKey(
        { variant: "MCPTool", tool_name: "opencode-bridge_12345678__skill", name: "feat" },
        "wrapper",
      ),
    ).toEqual({ present: true, key: '{"name":"feat"}' })
    expect(
      extractCanonicalAcpArgsKey(
        { variant: "MCPTool", server: "opencode-bridge", tool_name: "skill", name: "feat" },
        "wrapper",
      ),
    ).toEqual({ present: true, key: '{"name":"feat"}' })
    // When `name` itself IS the wrapper identity key (<server>__<tool>), it MUST still be stripped.
    expect(
      extractCanonicalAcpArgsKey(
        { variant: "MCPTool", name: "opencode-bridge__skill" },
        "wrapper",
      ),
    ).toEqual({ present: false, key: "{}" })
    expect(
      extractCanonicalAcpArgsKey(
        { name: "opencode-bridge__skill", id: "feat" },
        "wrapper",
      ),
    ).toEqual({ present: true, key: '{"id":"feat"}' })

    // Full end-to-end Cursor HTTP + ACP observation suppression test!
    for (const scenario of [
      {
        label: "flat-tool_name-match",
        rawInput: { variant: "MCPTool", tool_name: "opencode-bridge__skill", name: "feat" },
        httpArgs: { name: "feat" },
        expectSuppressed: true,
      },
      {
        label: "flat-server-tool_name-match",
        rawInput: { variant: "MCPTool", server: "opencode-bridge", tool_name: "skill", name: "feat" },
        httpArgs: { name: "feat" },
        expectSuppressed: true,
      },
      {
        label: "flat-name-mismatch",
        rawInput: { variant: "MCPTool", tool_name: "opencode-bridge__skill", name: "feat" },
        httpArgs: { name: "other" },
        expectSuppressed: false,
      },
    ] as const) {
      const cwd = scratchDir(`hmoc-81-sam3-${scenario.label}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: cursorProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `cur_sam3_${scenario.label}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: `tc_sam3_${scenario.label}`,
                name: "use_tool",
                kind: "other",
                status: "in_progress",
                rawInput: scenario.rawInput,
              }, {})
              await postBridgeToolCall(bridge!, 1, "skill", scenario.httpArgs)
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: `tc_sam3_${scenario.label}`,
                status: "completed",
                rawOutput: "ok",
              }, {})
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [
          { name: "skill", description: "Load skill", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
        ],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: `sam3 ${scenario.label}` }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt: p1,
        headers: { "x-opencode-session-id": `ses_sam3_${scenario.label}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const nativeCall = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(nativeCall?.toolName).toBe("skill")

      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...p1,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: nativeCall!.toolCallId, toolName: "skill", input: {} }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: nativeCall!.toolCallId, toolName: "skill", output: { type: "text", value: "ok" } }] },
        ],
        headers: { "x-opencode-session-id": `ses_sam3_${scenario.label}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const obs = [...s1, ...s2].filter(
        (p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === cursorProfile.observation.tool,
      )
      if (scenario.expectSuppressed) {
        expect(obs).toHaveLength(0)
      } else {
        expect(obs.some((p) => p.type === "tool-call" && p.toolCallId === `tc_sam3_${scenario.label}`)).toBe(true)
      }
    }
  })

  test("SA-M4: consumeBridgeHttpCallRecord never falls back to alternateArgsKey when an unconsumed exact argsKey record exists with incompatible outcome", () => {
    const rt = new ProviderRuntime({
      profile: antigravityProfile,
      cwd: scratchDir("hmoc-81-sam4-"),
      storage: hostStorage(),
      bridge: true,
      spawnEngine: async () => { throw new Error("unused") },
    })
    const fakeBridge = {
      url: "http://127.0.0.1:41111/mcp",
      port: 41111,
      token: "tok",
      mcpServerEntry: { type: "http" as const, name: "opencode-bridge", url: "http://127.0.0.1:41111/mcp", headers: [] },
      close: async () => {},
    }
    const exactKey = '{"code":"return 42","toolSummary":"real"}'
    const strippedKey = '{"code":"return 42"}'

    // Case 1: exact record is outcome: "error", stripped record is outcome: "ok";
    // ACP success for exactKey MUST NOT consume the stripped ok record!
    rt.bridgeHttpCallRecords.set(fakeBridge, [
      { callId: "c_exact_err", toolName: "execute", argsKey: exactKey, outcome: "error", consumed: false },
      { callId: "c_strip_ok", toolName: "execute", argsKey: strippedKey, outcome: "ok", consumed: false },
    ])
    expect(
      consumeBridgeHttpCallRecord(rt, fakeBridge, {
        toolName: "execute",
        argsKey: exactKey,
        alternateArgsKey: strippedKey,
        acpFailed: false,
      }),
    ).toBe(false)
    // Both records remain unconsumed and match their genuine callers cleanly!
    expect(
      consumeBridgeHttpCallRecord(rt, fakeBridge, {
        toolName: "execute",
        argsKey: exactKey,
        alternateArgsKey: strippedKey,
        acpFailed: true,
      }),
    ).toBe(true)
    expect(
      consumeBridgeHttpCallRecord(rt, fakeBridge, {
        toolName: "execute",
        argsKey: '{"code":"return 42","toolSummary":"synthetic"}',
        alternateArgsKey: strippedKey,
        acpFailed: false,
      }),
    ).toBe(true)

    // Case 2: exact record is outcome: "ok", stripped record is outcome: "error";
    // ACP failure for exactKey MUST NOT consume the stripped error record!
    rt.bridgeHttpCallRecords.set(fakeBridge, [
      { callId: "c_exact_ok", toolName: "execute", argsKey: exactKey, outcome: "ok", consumed: false },
      { callId: "c_strip_err", toolName: "execute", argsKey: strippedKey, outcome: "error", consumed: false },
    ])
    expect(
      consumeBridgeHttpCallRecord(rt, fakeBridge, {
        toolName: "execute",
        argsKey: exactKey,
        alternateArgsKey: strippedKey,
        acpFailed: true,
      }),
    ).toBe(false)
    expect(
      consumeBridgeHttpCallRecord(rt, fakeBridge, {
        toolName: "execute",
        argsKey: '{"code":"return 42","toolSummary":"synthetic"}',
        alternateArgsKey: strippedKey,
        acpFailed: true,
      }),
    ).toBe(true)
  })

  test("SA-L1: isAcpObservationFailure matches prefixed [TOOL_ERROR] only and never misclassifies substring mentions as failures", async () => {
    for (const scenario of [
      {
        label: "prefixed-error-corroborates-error",
        httpOutcomeError: true,
        acpRawOutput: "[TOOL_ERROR] Skill missing not found",
        expectSuppressed: true,
      },
      {
        label: "substring-mention-stays-success",
        httpOutcomeError: false,
        acpRawOutput: "Found documentation for [TOOL_ERROR] handling in ACP bridge",
        expectSuppressed: true,
      },
      {
        label: "substring-mention-does-not-corroborate-error",
        httpOutcomeError: true,
        acpRawOutput: "Found documentation for [TOOL_ERROR] handling in ACP bridge",
        expectSuppressed: false,
      },
    ] as const) {
      const cwd = scratchDir(`hmoc-81-sal1-${scenario.label}-`)
      let events: NativeDelegationEvents | undefined
      let bridge: { readonly url: string; readonly token: string } | undefined
      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: hostStorage(),
        spawnEngine: async (spawnInput) => {
          events = spawnInput.events
          return {
            alive: true,
            initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
            newSession: async (_cwd, mcpServers) => {
              const entry = mcpServers?.find((s) => s.type === "http" && s.name === "opencode-bridge")
              if (entry?.type === "http" && Array.isArray(entry.headers)) {
                const auth = entry.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
                bridge = { url: entry.url, token: auth.replace(/^Bearer\s+/i, "") }
              }
              return { sessionId: `agy_sal1_${scenario.label}`, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }
            },
            loadSession: async () => ({}),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (sid) => {
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: `tc_sal1_${scenario.label}`,
                name: "mcp_opencode-bridge_316fab2b_skill",
                kind: "other",
                status: "in_progress",
                rawInput: { id: "docs" },
              }, {})
              await postBridgeToolCall(bridge!, 1, "skill", { id: "docs" })
              events?.onUpdate?.(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: `tc_sal1_${scenario.label}`,
                status: "completed",
                rawOutput: scenario.acpRawOutput,
              }, {})
              events?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
            },
            cancel: async () => {},
            close: async () => {},
          }
        },
        parkedHostTools: async () => [
          { name: "skill", description: "Load skill", inputSchema: { type: "object", properties: {} } },
        ],
        bridge: true,
        listHostMcpServers: async () => ["context7"],
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({ kind: "resolved" as const, agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }] }),
      })
      cleanups.push(() => driver.close())

      const p1 = [{ role: "user" as const, content: [{ type: "text" as const, text: `sal1 ${scenario.label}` }] }]
      const s1 = await collectStreamParts((await driver.doStream({
        prompt: p1,
        headers: { "x-opencode-session-id": `ses_sal1_${scenario.label}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const nativeCall = s1.find((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call" && p.providerExecuted !== true)
      expect(nativeCall?.toolName).toBe("skill")

      const s2 = await collectStreamParts((await driver.doStream({
        prompt: [
          ...p1,
          { role: "assistant", content: [{ type: "tool-call", toolCallId: nativeCall!.toolCallId, toolName: "skill", input: {} }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: nativeCall!.toolCallId,
                toolName: "skill",
                output: scenario.httpOutcomeError
                  ? { type: "error-text", value: "Skill missing not found" }
                  : { type: "text", value: scenario.acpRawOutput },
              },
            ],
          },
        ],
        headers: { "x-opencode-session-id": `ses_sal1_${scenario.label}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      const obs = [...s1, ...s2].filter(
        (p) => (p.type === "tool-call" || p.type === "tool-result") && p.toolName === antigravityProfile.observation.tool,
      )
      if (scenario.expectSuppressed) {
        expect(obs).toHaveLength(0)
      } else {
        expect(obs.some((p) => p.type === "tool-call" && p.toolCallId === `tc_sal1_${scenario.label}`)).toBe(true)
      }
    }
  })
})
