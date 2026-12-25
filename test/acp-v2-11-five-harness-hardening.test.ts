import { afterEach, describe, expect, test } from "bun:test"
import { testToken } from "./support/test-tokens"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../index"
import {
  Acp,
  AcpError,
  devinDialect,
  scrubSpawnEnv,
  type AcpEvents,
  type PermissionRequestParams,
} from "../src/acp"
import { resolveModelSelection } from "../src/acp-model-selection"
import { copilotDialect, cursorDialect } from "../src/wire-dialect"
import { selectPermissionMode } from "../src/core/mode-policy"
import { normalizeForeignPermissionCall } from "../src/core/permission-policy"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { createCatalogPublisher } from "../src/delegation/catalog-publish"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../src/harness-profile"
import { resolveLaunch } from "../src/launch-resolution"
import {
  readAntigravityInbox,
  resolveAntigravityDataRoot,
} from "../src/harnesses/antigravity/child-disk"
import { processAntigravityTranscriptLine, type TranscriptLineState } from "../src/harnesses/antigravity/child-events"
import { createAntigravityChildWatcher } from "../src/harnesses/antigravity/child-work"
import * as claudeAcpModule from "../src/harnesses/claude-acp/index"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { projectHistory } from "../src/opencode/inputs/history"
import { readAuthState } from "../src/opencode/harness-auth-state"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  runSyncedCompaction,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
} from "../src/opencode/provider-adapter"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { createProviderSettingsStore, type SecretStore } from "../src/opencode/provider-settings-store"
import { createForeignSubagentReplayRegistry } from "../src/opencode/foreign-subagent-replay"
import {
  createForeignSubagentTracker,
  type ForeignSubagentBindingMutation,
  type ForeignSubagentBindingRead,
  type NativeForeignChildrenPort,
} from "../src/opencode/native-subagent-children"
import type { SessionBinding } from "../src/opencode/provider-types"
import type { DetachedSubagentWatcherEvent } from "../src/core/detached-subagent-watcher"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage, pluginHostDouble, setHostAppVersion } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix = "acp-v2-11-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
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

const memorySecrets = (): SecretStore & { readonly map: Map<string, string> } => {
  const map = new Map<string, string>()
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

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const partErrorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

const partText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const writeJson = async (filePath: string, value: unknown): Promise<void> => {
  await mkdir(join(filePath, ".."), { recursive: true })
  await writeFile(filePath, JSON.stringify(value), "utf8")
}

const writeLines = async (filePath: string, lines: readonly unknown[]): Promise<void> => {
  await mkdir(join(filePath, ".."), { recursive: true })
  await writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8")
}

const waitUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 2_500): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(15)
  }
  throw new Error("timed out waiting for expected state")
}

const makeTrackerHarness = () => {
  const storage = new Map<string, SessionBinding>()
  const created: Array<{ readonly id: string; readonly parentID: string; readonly title?: string }> = []
  const prompts: Array<{ readonly sessionID: string; readonly text: string }> = []
  const journal: Array<Record<string, unknown>> = []
  const replay = createForeignSubagentReplayRegistry()
  const partsByChild = new Map<string, LanguageModelV3StreamPart[]>()
  const pumpPromises: Promise<void>[] = []

  const attachChild = (sessionID: string): void => {
    const channel = replay.get(sessionID)
    if (channel === undefined || channel.hasAttached()) return
    const parts: LanguageModelV3StreamPart[] = []
    partsByChild.set(sessionID, parts)
    replay.markAttached(sessionID)
    const stream = channel.attach(new AbortController().signal, {
      onDrained: () => replay.markDrained(sessionID),
    })
    pumpPromises.push(
      (async () => {
        const reader = stream.getReader()
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          parts.push(next.value)
        }
      })(),
    )
  }

  const port: NativeForeignChildrenPort = {
    create: async (input) => {
      created.push({ id: input.id, parentID: input.parentID, ...(input.title === undefined ? {} : { title: input.title }) })
      return { id: input.id, parentID: input.parentID, ...(input.metadata === undefined ? {} : { metadata: { ...input.metadata } }) }
    },
    prompt: async (input) => {
      prompts.push({ sessionID: input.sessionID, text: input.text })
      attachChild(input.sessionID)
    },
  }
  const read = (raw: unknown): ForeignSubagentBindingRead => readSessionBindingDocument(raw)
  const persist = async (key: string, mutation: ForeignSubagentBindingMutation): Promise<void> => {
    const next = mutation(read(storage.get(key)))
    if (next !== undefined) storage.set(key, next)
  }
  return { storage, created, prompts, journal, replay, partsByChild, drainPumps: () => Promise.all(pumpPromises), port, read, persist }
}

const writeJsonRpcPeerScript = (dir: string, name: string, scriptBody: string): string => {
  const scriptPath = join(dir, name)
  writeFileSync(
    scriptPath,
    [
      "const lines = process.stdin;",
      "let buf = '';",
      "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      scriptBody,
      "lines.setEncoding('utf8');",
      "lines.on('data', async (chunk) => {",
      "  buf += chunk;",
      "  for (;;) {",
      "    const nl = buf.indexOf('\\n');",
      "    if (nl < 0) break;",
      "    const raw = buf.slice(0, nl).trim();",
      "    buf = buf.slice(nl + 1);",
      "    if (!raw) continue;",
      "    await onFrame(JSON.parse(raw), send);",
      "  }",
      "});",
      "",
    ].join("\n"),
    "utf8",
  )
  return scriptPath
}

describe("ACP-V2-11: Five-harness dialect, auth vault, permission, watcher & multimodal hardening", () => {
  describe("1. GitHub Copilot (github-copilot-acp)", () => {
    test("scrubSpawnEnv preserves GH_TOKEN/GITHUB_TOKEN/GH_COPILOT_TOKEN/GITHUB_COPILOT_TOKEN/COPILOT_GITHUB_TOKEN for copilotDialect and strips them for devinDialect", () => {
      const env: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        GH_TOKEN: testToken("ghp", "_ok1"),
        GITHUB_TOKEN: testToken("gho", "_ok2"),
        GH_COPILOT_TOKEN: testToken("ghc", "_ok3"),
        GITHUB_COPILOT_TOKEN: testToken("ghcp", "_ok4"),
        COPILOT_GITHUB_TOKEN: testToken("cgh", "_ok5"),
        DEVIN_API_KEY: testToken("dev", "_ok6"),
      }
      const copilotEnv = scrubSpawnEnv(env, copilotDialect)
      expect(copilotEnv["GH_TOKEN"]).toBe("ghp_ok1")
      expect(copilotEnv["GITHUB_TOKEN"]).toBe("gho_ok2")
      expect(copilotEnv["GH_COPILOT_TOKEN"]).toBe("ghc_ok3")
      expect(copilotEnv["GITHUB_COPILOT_TOKEN"]).toBe("ghcp_ok4")
      expect(copilotEnv["COPILOT_GITHUB_TOKEN"]).toBe("cgh_ok5")
      expect(copilotEnv["DEVIN_API_KEY"]).toBeUndefined()

      const devinEnv = scrubSpawnEnv(env, devinDialect)
      expect(devinEnv["GH_TOKEN"]).toBeUndefined()
      expect(devinEnv["GITHUB_TOKEN"]).toBeUndefined()
      expect(devinEnv["GH_COPILOT_TOKEN"]).toBeUndefined()
      expect(devinEnv["GITHUB_COPILOT_TOKEN"]).toBeUndefined()
      expect(devinEnv["COPILOT_GITHUB_TOKEN"]).toBeUndefined()
      expect(devinEnv["DEVIN_API_KEY"]).toBe("dev_ok6")
    })

    test("Copilot MCP tool call with kind='read' and mcpServer/mcpTool routes through MCP permission mediation instead of malformed-operand", async () => {
      const classified = normalizeForeignPermissionCall({
        kind: "read",
        rawInput: { mcpServer: "github", mcpTool: "get_issue", number: 42 },
        permissionPrefix: "github-copilot-",
        cwd: "/workspace",
        env: resolveCrossOsEnv({ platform: "linux", arch: "x64", env: {} }),
      })
      expect(classified).toMatchObject({
        kind: "normalized",
        classificationKind: "mcp",
        action: "github_get_issue",
        resources: ["github/get_issue"],
        op: "other",
      })

      const dir = scratchDir("acp-v2-11-copilot-mcp-")
      const asks: Array<{ readonly action: string; readonly resources: readonly string[] }> = []
      const bridge: NativePermissionBridge = {
        ask: async (input) => {
          asks.push({ action: input.action, resources: input.resources })
          return { kind: "decided", id: input.id, effect: "allow", source: "policy" }
        },
      }
      let permOutcome: unknown
      const spawnEngine = async (input: { readonly events: AcpEvents }): Promise<HarnessEngine> => ({
        alive: true,
        newSession: async () => ({
          sessionId: "copilot-ses-1",
          modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
          configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5", options: [{ value: "gpt-5", name: "GPT-5" }] }],
        }),
        loadSession: async () => ({}),
        prompt: async (sessionId) => {
          permOutcome = await input.events.onPermission?.({
            sessionId,
            requestId: 1,
            toolCall: {
              toolCallId: "tc-mcp-read-1",
              kind: "read",
              title: "GitHub MCP get_issue",
              rawInput: { mcpServer: "github", mcpTool: "get_issue", number: 42 },
            },
            options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
          })
          input.events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
          return { stopReason: "end_turn", text: "done", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      })
      const driver = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd: dir,
        storage: memoryStore(),
        permissionBridge: bridge,
        spawnEngine,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())

      const stamp = simulatedNativeIds(githubCopilotProfile.provider)
      const res = await driver.doStream(
        stamp.call(
          {
            prompt: [userMsg("Call MCP read tool")],
            headers: {
              "x-opencode-session-id": "ses_copilot_mcp_read",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "gpt-5",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parts = await collect(res.stream)
      expect(partErrorText(parts)).toBe("")
      expect(asks.some((a) => a.action === "github_get_issue" && a.resources.includes("github/get_issue"))).toBe(true)
      expect(permOutcome).toEqual({ outcome: "selected", optionId: "allow_once" })
    })

    test("subagent mode='delta' tokens arriving on both github.com/copilot/sessionEvent and agent_message_chunk are deduplicated", async () => {
      const dir = scratchDir("acp-v2-11-copilot-dedup-")
      let capturedChildSessionId: string | undefined
      let childPartsPromise: Promise<LanguageModelV3StreamPart[]> | undefined
      let driverRef: NativeDelegationDriver | undefined
      const stamp = simulatedNativeIds(githubCopilotProfile.provider)
      const foreignChildren: NativeForeignChildrenPort = {
        create: async (input) => {
          capturedChildSessionId = input.id
          return {
            id: input.id,
            parentID: input.parentID,
            ...(input.metadata === undefined ? {} : { metadata: { ...input.metadata } }),
          }
        },
        prompt: async (input) => {
          const childRes = await driverRef!.doStream({
            prompt: [userMsg(input.text)],
            headers: {
              "x-opencode-session-id": input.sessionID,
              "x-opencode-parent-session-id": "ses_copilot_dedup",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "gpt-5",
            },
            providerOptions: {
              [githubCopilotProfile.provider]: {
                [NATIVE_CONSUMED_KEY]: {
                  v: 1,
                  rows: [{ id: input.id ?? "msg_fsub_dedup", kind: "user", text: input.text }],
                  system: [],
                  evidence: "verified",
                  role: { agent: "build", system: "", updates: [] },
                },
              },
            },
          })
          childPartsPromise = collect(childRes.stream)
        },
      }
      const spawnEngine = async (input: { readonly events: AcpEvents }): Promise<HarnessEngine> => ({
        alive: true,
        newSession: async () => ({
          sessionId: "copilot-ses-dedup",
          modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
          configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5", options: [{ value: "gpt-5", name: "GPT-5" }] }],
        }),
        loadSession: async () => ({}),
        prompt: async (sessionId) => {
          input.events.onNotification?.("github.com/copilot/sessionEvent", {
            type: "subagent.started",
            sessionId,
            agentId: "ag-dedup-1",
            data: {
              toolCallId: "tc-sub-dedup",
              agentName: "Reviewer",
              agentDescription: "Review PR",
            },
          })
          await Bun.sleep(25)
          input.events.onNotification?.("github.com/copilot/sessionEvent", {
            type: "assistant.message_delta",
            sessionId,
            agentId: "ag-dedup-1",
            data: { deltaContent: "unique-token " },
          })
          input.events.onUpdate?.(
            sessionId,
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unique-token " } },
            { subagentParent: "ag-dedup-1" },
          )
          input.events.onNotification?.("github.com/copilot/sessionEvent", {
            type: "subagent.completed",
            sessionId,
            agentId: "ag-dedup-1",
            data: {
              toolCallId: "tc-sub-dedup",
              summary: "",
            },
          })
          input.events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
          return { stopReason: "end_turn", text: "ok", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      })
      const driver = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd: dir,
        storage: memoryStore(),
        spawnEngine,
        foreignChildren,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: async (sessionID) =>
          sessionID.startsWith("ses_fsub")
            ? { kind: "child", parentID: "ses_copilot_dedup", verified: true }
            : { kind: "root" },
      })
      driverRef = driver
      cleanups.push(() => driver.close())

      const res = await driver.doStream(
        stamp.call(
          {
            prompt: [userMsg("Run subagent")],
            headers: {
              "x-opencode-session-id": "ses_copilot_dedup",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "gpt-5",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      await collect(res.stream)
      await waitUntil(() => capturedChildSessionId !== undefined && childPartsPromise !== undefined)
      const childParts = await childPartsPromise!
      const streamedText = partText(childParts)
      expect(streamedText).toBe("unique-token ")
    })

    test("session.compaction_complete with failed or cancelled event.outcome does NOT resolve as succeeded compaction", async () => {
      const dir = scratchDir("acp-v2-11-copilot-compact-")
      const store = memoryStore()
      const spawnEngine = async (input: { readonly events: AcpEvents }): Promise<HarnessEngine> => ({
        alive: true,
        newSession: async () => ({
          sessionId: "copilot-ses-compact",
          modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
          configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5", options: [{ value: "gpt-5", name: "GPT-5" }] }],
        }),
        loadSession: async () => ({
          modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
          configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5", options: [{ value: "gpt-5", name: "GPT-5" }] }],
        }),
        prompt: async (sessionId, content) => {
          const text = typeof content === "string" ? content : ""
          if (text.trim() === "/compact") {
            input.events.onNotification?.("github.com/copilot/sessionEvent", {
              type: "session.compaction_complete",
              sessionId,
              data: {
                outcome: "cancelled",
                summaryContent: "stale partial summary",
              },
            })
            return { stopReason: "end_turn", text: "", thoughts: "" }
          }
          input.events.onUpdate?.(
            sessionId,
            {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "compact", description: "Compact session" }],
            },
            {},
          )
          input.events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "bound" } }, {})
          return { stopReason: "end_turn", text: "bound", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      })
      const driver = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd: dir,
        storage: store,
        spawnEngine,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())

      const sessionID = "ses_copilot_compact"
      const stamp = simulatedNativeIds(githubCopilotProfile.provider)
      const t1 = await driver.doStream(
        stamp.call(
          {
            prompt: [userMsg("bind first")],
            headers: {
              "x-opencode-session-id": sessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "gpt-5",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      await collect(t1.stream)

      const result = await runSyncedCompaction(driver, { sessionID, pendingInputs: [] })
      expect(result.kind).toBe("fallback")
    })

    test("Copilot forwards stdio MCP servers on session/new alongside http/sse MCP entries", async () => {
      const dir = scratchDir("acp-v2-11-copilot-stdio-")
      const logPath = join(dir, "new-session.json")
      const peer = writeJsonRpcPeerScript(
        dir,
        "copilot-peer.mjs",
        `const fs = await import('node:fs');
        const logPath = ${JSON.stringify(logPath)};
        const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { mcpCapabilities: { http: true, sse: true } },
              },
            });
            return;
          }
          if (msg.method === 'session/new') {
            fs.writeFileSync(logPath, JSON.stringify(msg.params));
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-mcp-1' } });
            return;
          }
        };`,
      )
      const acp = await Acp.spawn({
        argv: [process.execPath, peer],
        cwd: dir,
        dialect: copilotDialect,
        autoApprove: false,
      })
      cleanups.push(() => acp.close())

      await acp.newSession(dir, [
        { name: "stdio-server", command: "node", args: ["server.js"] },
        { name: "http-server", type: "http", url: "http://127.0.0.1:8123/mcp" },
        { name: "sse-server", type: "sse", url: "http://127.0.0.1:8124/sse" },
      ])
      const rawParams: unknown = JSON.parse(await Bun.file(logPath).text())
      const mcpServers = Reflect.get(typeof rawParams === "object" && rawParams !== null ? rawParams : {}, "mcpServers")
      expect(Array.isArray(mcpServers)).toBe(true)
      const names = Array.isArray(mcpServers)
        ? mcpServers.map((entry) => (typeof entry === "object" && entry !== null ? Reflect.get(entry, "name") : undefined))
        : []
      expect(names).toEqual(expect.arrayContaining(["stdio-server", "http-server", "sse-server"]))
      const stdio = Array.isArray(mcpServers)
        ? mcpServers.find((entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "name") === "stdio-server")
        : undefined
      expect(stdio).toMatchObject({ name: "stdio-server", command: "node", args: ["server.js"] })
    })
  })

  describe("2. Auth vault, signInAction & account binding isolation", () => {
    test("AccountIsolationSpec stores canonical vendor env vars per accountId without <HARNESS>_API_KEY corruption and revokes on logout", async () => {
      const dir = scratchDir("acp-v2-11-auth-vault-")
      const kv = hostStorage()
      const secrets = memorySecrets()
      const osEnv = resolveCrossOsEnv({ homedir: dir, env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir } })
      const profiles: readonly HarnessProfile[] = [
        claudeAcpProfile,
        cursorProfile,
        githubCopilotProfile,
        devinProfile,
        antigravityProfile,
      ]
      const settingsStore = createProviderSettingsStore({
        storage: kv,
        secretStore: secrets,
        osEnv,
        knownHarnessIds: profiles.map((p) => p.id),
      })
      const oauth = createOAuthIntegrationController({
        profiles,
        storage: kv,
        settingsStore,
        cwd: dir,
        resolveBinary: () => null,
        probeManualAuth: async () => {},
        onAuthChanged: async () => {},
        osEnv,
        accountsRoot: join(dir, "accounts"),
      })
      cleanups.push(() => oauth.dispose())

      const expectedVars = [
        { harnessId: "claude-acp", canonicalVar: "ANTHROPIC_API_KEY", forbiddenVar: "CLAUDE_ACP_API_KEY" },
        { harnessId: "cursor", canonicalVar: "XAI_API_KEY", forbiddenVar: "CURSOR_ACP_API_KEY" },
        { harnessId: "github-copilot", canonicalVar: "COPILOT_GITHUB_TOKEN", forbiddenVar: "GITHUB_COPILOT_API_KEY" },
        { harnessId: "devin", canonicalVar: "WINDSURF_API_KEY", forbiddenVar: undefined },
        { harnessId: "antigravity", canonicalVar: "GEMINI_API_KEY", forbiddenVar: "ANTIGRAVITY_API_KEY" },
      ] as const

      for (const spec of expectedVars) {
        const start1 = await oauth.start({ harnessId: spec.harnessId, methodId: "api-key", apiKey: `key-1-${spec.harnessId}`, label: "Work" })
        const acct1 = start1.account?.accountId
        expect(acct1).toBeDefined()
        expect(await settingsStore.getAccountSecret(spec.harnessId, acct1!, spec.canonicalVar)).toBe(`key-1-${spec.harnessId}`)
        const envAfter1 = await settingsStore.resolveHarnessEnv(spec.harnessId)
        expect(envAfter1[spec.canonicalVar]).toBeUndefined()
        if (spec.forbiddenVar !== undefined) {
          expect(await settingsStore.getAccountSecret(spec.harnessId, acct1!, spec.forbiddenVar)).toBeUndefined()
          expect(envAfter1[spec.forbiddenVar]).toBeUndefined()
        }
        expect(secrets.map.has(`account\0${spec.harnessId}\0${acct1!}\0${spec.canonicalVar}`)).toBe(true)

        const start2 = await oauth.start({ harnessId: spec.harnessId, methodId: "api-key", apiKey: `key-2-${spec.harnessId}`, label: "Personal" })
        const acct2 = start2.account?.accountId
        expect(acct2).toBeDefined()
        expect(acct2).not.toBe(acct1)
        expect(await settingsStore.getAccountSecret(spec.harnessId, acct2!, spec.canonicalVar)).toBe(`key-2-${spec.harnessId}`)
        expect(await settingsStore.getAccountSecret(spec.harnessId, acct1!, spec.canonicalVar)).toBe(`key-1-${spec.harnessId}`)
        const envAfter2 = await settingsStore.resolveHarnessEnv(spec.harnessId)
        expect(envAfter2[spec.canonicalVar]).toBeUndefined()

        await oauth.switchAccount({ harnessId: spec.harnessId, accountId: acct1! })
        const authAfterSwitch = await readAuthState(kv, spec.harnessId)
        expect(authAfterSwitch?.activeAccountId).toBe(acct1)
        expect(await settingsStore.getAccountSecret(spec.harnessId, acct1!, spec.canonicalVar)).toBe(`key-1-${spec.harnessId}`)
        expect(await settingsStore.getAccountSecret(spec.harnessId, acct2!, spec.canonicalVar)).toBe(`key-2-${spec.harnessId}`)
        expect((await settingsStore.resolveHarnessEnv(spec.harnessId))[spec.canonicalVar]).toBeUndefined()

        await oauth.logout({ harnessId: spec.harnessId, accountId: acct1! })
        expect(await settingsStore.getAccountSecret(spec.harnessId, acct1!, spec.canonicalVar)).toBeUndefined()
        expect(await settingsStore.getAccountSecret(spec.harnessId, acct2!, spec.canonicalVar)).toBe(`key-2-${spec.harnessId}`)

        await oauth.logout({ harnessId: spec.harnessId })
        expect(await settingsStore.getAccountSecret(spec.harnessId, acct2!, spec.canonicalVar)).toBeUndefined()
        expect((await settingsStore.resolveHarnessEnv(spec.harnessId))[spec.canonicalVar]).toBeUndefined()
        expect([...secrets.map.keys()].filter((k) => k.startsWith(`account:${spec.harnessId}:`))).toEqual([])
      }
    })

    test("all 5 profiles declare structured signInAction and emit accurate runnable sign-in argv", async () => {
      const dir = scratchDir("acp-v2-11-signin-action-")
      const kv = hostStorage()
      const secrets = memorySecrets()
      const osEnv = resolveCrossOsEnv({ homedir: dir, env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir } })
      const profiles: readonly HarnessProfile[] = [
        devinProfile,
        antigravityProfile,
        claudeAcpProfile,
        cursorProfile,
        githubCopilotProfile,
      ]

      for (const profile of profiles) {
        const signInAction = Reflect.get(profile, "signInAction")
        expect(signInAction).toBeDefined()
      }

      const settingsStore = createProviderSettingsStore({
        storage: kv,
        secretStore: secrets,
        osEnv,
        knownHarnessIds: profiles.map((p) => p.id),
      })
      const resolvedBins: Record<string, string | null> = {
        antigravity: "/opt/bin/agy",
        devin: "/opt/bin/devin",
        "claude-acp": "/opt/bin/claude-agent-acp",
        cursor: "/opt/bin/cursor-agent",
        "github-copilot": "/opt/bin/copilot",
      }
      const oauth = createOAuthIntegrationController({
        profiles,
        storage: kv,
        settingsStore,
        cwd: dir,
        resolveBinary: (id) => resolvedBins[id] ?? null,
        onAuthChanged: async () => {},
        osEnv,
        accountsRoot: join(dir, "accounts"),
      })
      cleanups.push(() => oauth.dispose())

      const agyCliCmd = await oauth.start({ harnessId: "antigravity", methodId: "command" })
      expect(agyCliCmd.command?.slice(0, 3)).toEqual(["/opt/bin/agy", "acp", "--gemini-dir"])
      expect(agyCliCmd.command?.slice(4)).toEqual(["--app-data-dir", "antigravity-acp", "--login"])
      await oauth.cancel({ harnessId: "antigravity", attemptId: agyCliCmd.attemptId })

      const agyGlobalCmd = await oauth.start({ harnessId: "antigravity", methodId: "command", isolatedProfile: false })
      expect(agyGlobalCmd.command).toEqual(["/opt/bin/agy", "acp", "--login"])
      await oauth.cancel({ harnessId: "antigravity", attemptId: agyGlobalCmd.attemptId })

      resolvedBins["antigravity"] = "/opt/bin/agy_acp_server.par"
      const agyParCmd = await oauth.start({ harnessId: "antigravity", methodId: "command" })
      expect(agyParCmd.command).toEqual(["/opt/bin/agy_acp_server.par", "--login"])
      await oauth.cancel({ harnessId: "antigravity", attemptId: agyParCmd.attemptId })

      const claudeCmd = await oauth.start({ harnessId: "claude-acp", methodId: "command" })
      expect(claudeCmd.command).toEqual(["claude", "auth", "login"])
      await oauth.cancel({ harnessId: "claude-acp", attemptId: claudeCmd.attemptId })

      const copilotCliCmd = await oauth.start({ harnessId: "github-copilot", methodId: "command" })
      expect(copilotCliCmd.command).toEqual(["/opt/bin/copilot", "login"])
      await oauth.cancel({ harnessId: "github-copilot", attemptId: copilotCliCmd.attemptId })

      resolvedBins["github-copilot"] = null
      const copilotNpxCmd = await oauth.start({ harnessId: "github-copilot", methodId: "command" })
      expect(copilotNpxCmd.command).toEqual(["npx", "-y", "@github/copilot@1.0.129", "login"])
      await oauth.cancel({ harnessId: "github-copilot", attemptId: copilotNpxCmd.attemptId })

      const devinCmd = await oauth.start({ harnessId: "devin", methodId: "command" })
      expect(devinCmd.command).toEqual(["/opt/bin/devin", "auth", "login"])
      await oauth.cancel({ harnessId: "devin", attemptId: devinCmd.attemptId })

      const cursorCmd = await oauth.start({ harnessId: "cursor", methodId: "command" })
      expect(cursorCmd.command).toEqual(["/opt/bin/cursor-agent", "login"])
      await oauth.cancel({ harnessId: "cursor", attemptId: cursorCmd.attemptId })
    })

    test("SessionBinding.accountId binds active account at creation and isolates active sessions across switchAccount", async () => {
      const dir = scratchDir("acp-v2-11-account-binding-")
      const peerScript = writeJsonRpcPeerScript(
        dir,
        "devin-acct-peer.mjs",
        `const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
            return;
          }
          if (msg.method === 'session/new') {
            globalThis.__sesSeq = (globalThis.__sesSeq ?? 0) + 1;
            const acctTag = process.env.WINDSURF_API_KEY === 'acct-1-ok' ? 'a1' : 'a2';
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'devin-acct-ses-' + acctTag + '-' + globalThis.__sesSeq,
                modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits' }] },
                configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'swe-2-high', options: [{ value: 'swe-2-high', name: 'SWE-2' }] }],
              },
            });
            return;
          }
          if (msg.method === 'session/load') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits' }] },
                configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'swe-2-high', options: [{ value: 'swe-2-high', name: 'SWE-2' }] }],
              },
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acct-ok:' + (process.env.WINDSURF_API_KEY ?? 'none') } },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }
        };`,
      )
      const bin = join(dir, "devin")
      writeFileSync(bin, `#!/usr/bin/env bun\nawait import(${JSON.stringify(peerScript)})\n`, { mode: 0o755 })

      const storage = hostStorage()
      const host = pluginHostDouble({
        directory: dir,
        storage,
        options: { harnesses: { devin: { bin } } },
      })
      setHostAppVersion(host.context, "2.4.5")
      const session1 = "ses_account_pinned_1"
      const session2 = "ses_account_pinned_2"
      const sessionsMap = new Map<string, Record<string, unknown>>([
        [session1, { id: session1, permissions: [], model: { providerID: "devin", id: "swe-2-high" } }],
        [session2, { id: session2, permissions: [], model: { providerID: "devin", id: "swe-2-high" } }],
      ])
      Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => {
        const row = sessionsMap.get(id)
        if (row === undefined) throw new Error(`Session not found: ${id}`)
        return row
      })
      const cleanup = await plugin.setup(host.context)
      if (typeof cleanup === "function") cleanups.push(async () => { await cleanup() })

      const reg = host.rpcRegistrations.get("hmoc-steward.providers")
      const startHandler = reg?.handlers["providers.auth.start"]
      expect(startHandler).toBeDefined()
      const startRes1 = await startHandler?.(
        {
          harnessId: "devin",
          methodId: "api-key",
          apiKey: testToken("acct-1", "-ok"),
          label: "Acct 1",
        },
        { signal: new AbortController().signal, error: undefined },
      )
      const acctObj1 = typeof startRes1 === "object" && startRes1 !== null ? Reflect.get(startRes1, "account") : undefined
      const acct1Id = typeof acctObj1 === "object" && acctObj1 !== null ? Reflect.get(acctObj1, "accountId") : undefined
      expect(typeof acct1Id).toBe("string")

      const driver = host.languages.get("devin")
      expect(driver).toBeDefined()
      const stamp = simulatedNativeIds(devinProfile.provider)
      const turn1Parts = await collect(
        (
          await driver!.doStream(
            stamp.call(
              {
                prompt: [userMsg("hello acct 1")],
                headers: {
                  "x-opencode-session-id": session1,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { ids: ["msg_acct_1"], role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partText(turn1Parts)).toContain("acct-ok:acct-1-ok")
      const decoded1 = readSessionBindingDocument(storage.map.get(`${ROOT_BINDING_PREFIX}${session1}`))
      expect(decoded1.kind).toBe("ok")
      if (decoded1.kind === "ok") {
        expect(Reflect.get(decoded1.binding, "accountId")).toBe(acct1Id)
      }

      // Switch to a second Devin account mid-session
      const startRes2 = await startHandler?.(
        {
          harnessId: "devin",
          methodId: "api-key",
          apiKey: testToken("acct-2", "-ok"),
          label: "Acct 2",
        },
        { signal: new AbortController().signal, error: undefined },
      )
      const acctObj2 = typeof startRes2 === "object" && startRes2 !== null ? Reflect.get(startRes2, "account") : undefined
      const acct2Id = typeof acctObj2 === "object" && acctObj2 !== null ? Reflect.get(acctObj2, "accountId") : undefined
      expect(typeof acct2Id).toBe("string")
      expect(acct2Id).not.toBe(acct1Id)

      // New session uses Acct 2 without disturbing Acct 1's binding or running secret
      const turn2Parts = await collect(
        (
          await driver!.doStream(
            stamp.call(
              {
                prompt: [userMsg("hello acct 2")],
                headers: {
                  "x-opencode-session-id": session2,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partText(turn2Parts)).toContain("acct-ok:acct-2-ok")
      const decoded2 = readSessionBindingDocument(storage.map.get(`${ROOT_BINDING_PREFIX}${session2}`))
      expect(decoded2.kind).toBe("ok")
      if (decoded2.kind === "ok") {
        expect(Reflect.get(decoded2.binding, "accountId")).toBe(acct2Id)
      }

      // Continuing session 1 after switchAccount to acct 2 rotates fresh onto Acct 2 (ADR-18C A-1)
      const turn1ContinueCall = stamp.call(
        {
          prompt: [userMsg("hello acct 1"), { role: "assistant", content: [{ type: "text", text: "acct-ok:acct-1-ok" }] }, userMsg("follow up after account switch")],
          headers: {
            "x-opencode-session-id": session1,
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
          },
        },
        {
          ids: ["msg_acct_1", "msg_acct_1_a", "msg_acct_2"],
          evidence: "verified",
          role: { agent: "build", system: "" },
        },
      )
      const continueProv = turn1ContinueCall.providerOptions?.[devinProfile.provider]
      const continueStamp = typeof continueProv === "object" && continueProv !== null ? Reflect.get(continueProv, NATIVE_CONSUMED_KEY) : undefined
      if (typeof continueStamp === "object" && continueStamp !== null) {
        Reflect.set(continueStamp, "history", [
          { id: "msg_acct_1", kind: "user", text: "hello acct 1" },
          { id: "msg_acct_1_a", kind: "assistant", text: "acct-ok:acct-1-ok" },
          { id: "msg_acct_2", kind: "user", text: "follow up after account switch" },
        ])
      }
      const turn1ContinueParts = await collect((await driver!.doStream(turn1ContinueCall)).stream)
      expect(partErrorText(turn1ContinueParts)).toBe("")
      expect(partText(turn1ContinueParts)).toContain("acct-ok:acct-2-ok")
      const decoded1After = readSessionBindingDocument(storage.map.get(`${ROOT_BINDING_PREFIX}${session1}`))
      expect(decoded1After.kind).toBe("ok")
      if (decoded1After.kind === "ok") {
        expect(Reflect.get(decoded1After.binding, "accountId")).toBe(acct2Id)
      }
    })
  })

  describe("3. Devin, Cursor & Claude ACP hardening", () => {
    test("Devin mapOutcome excludes optionId === 'plan_bypass' on allow_once (refuses if only plan_bypass exists)", async () => {
      const dir = scratchDir("acp-v2-11-devin-plan-bypass-")
      const store = memoryStore()
      const bridge: NativePermissionBridge = {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      }
      const outcomes: unknown[] = []
      const spawnEngine = async (input: { readonly events: AcpEvents }): Promise<HarnessEngine> => ({
        alive: true,
        newSession: async () => ({
          sessionId: "devin-bypass-1",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "SWE-2" }] }],
        }),
        loadSession: async () => ({}),
        prompt: async (sessionId) => {
          outcomes.push(
            await input.events.onPermission?.({
              sessionId,
              requestId: 1,
              toolCall: { toolCallId: "tc-bp-1", kind: "execute", rawInput: { command: "echo hi" } },
              options: [
                { optionId: "plan_bypass", kind: "allow_once", name: "Bypass plan" },
                { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
              ],
            }),
          )
          outcomes.push(
            await input.events.onPermission?.({
              sessionId,
              requestId: 2,
              toolCall: { toolCallId: "tc-bp-2", kind: "execute", rawInput: { command: "echo two" } },
              options: [{ optionId: "plan_bypass", kind: "allow_once", name: "Bypass plan" }],
            }),
          )
          input.events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
          return { stopReason: "end_turn", text: "ok", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      })
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: dir,
        storage: store,
        permissionBridge: bridge,
        spawnEngine,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())

      const stamp = simulatedNativeIds(devinProfile.provider)
      await collect(
        (
          await driver.doStream(
            stamp.call(
              {
                prompt: [userMsg("check plan_bypass")],
                headers: {
                  "x-opencode-session-id": "ses_devin_bypass",
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(outcomes[0]).toEqual({ outcome: "selected", optionId: "allow_once" })
      expect(outcomes[1]).toEqual({ outcome: "cancelled" })
    })

    test("Cursor declares askingMode, agent command alias, dynamic thinkingFacet + parameterizedModelPicker, quota classification, and -32602 load fallback", async () => {
      // Single-source posture: no profile askingMode shadow — the metadata
      // default-interactive posture derives asking mode "agent".
      expect(cursorProfile.askingMode).toBeUndefined()
      expect(selectPermissionMode({
        harness: cursorProfile.id,
        metadata: cursorProfile.permissionMetadata,
        delegatedMode: cursorProfile.delegatedMode,
        delegatedModes: cursorProfile.delegatedModes,
        planMode: cursorProfile.planMode,
        planModes: cursorProfile.planModes,
        intent: { posture: "resolved", agent: "build" },
        admittedRestrictions: new Map([["edit", { hasDeny: false, hasAsk: true }]]),
        explicitRestrictions: new Map([["edit", { hasDeny: false, hasAsk: true }]]),
        editRule: "ask",
        permissionMediationAvailable: true,
        planCapacityAvailable: true,
      })).toMatchObject({ kind: "asking", mode: "agent", regime: "asking" })
      expect(Reflect.get(cursorProfile, "parameterizedModelPicker")).toBe(true)
      const launchCommands = Reflect.get(cursorProfile.launch, "commands")
      expect(Array.isArray(launchCommands) ? launchCommands : [cursorProfile.launch.defaultCommand]).toContain("agent")

      // resolveLaunch resolves the standalone "agent" binary via LaunchSpec.commands
      const agentBinDir = scratchDir("acp-v2-11-cursor-agent-bin-")
      const agentExe = join(agentBinDir, "agent")
      writeFileSync(agentExe, "#!/bin/sh\necho ok\n", { mode: 0o755 })
      const resolvedAgent = resolveLaunch(cursorProfile.launch, {}, agentBinDir, { PATH: agentBinDir, HOME: agentBinDir }, { homedir: agentBinDir })
      expect(resolvedAgent.outcome.kind).toBe("resolved")
      if (resolvedAgent.outcome.kind === "resolved") {
        expect(resolvedAgent.outcome.executable).toBe(realpathSync(agentExe))
        expect(resolvedAgent.outcome.resolvedViaFallbackCommand).toBe(true)
      }

      // parameterizedModelPicker resolves bracketed Cursor model IDs without explicit effortVocabulary
      const parameterized = resolveModelSelection(
        cursorProfile,
        "claude-4-sonnet",
        "high",
        ["claude-4-sonnet[thinking=high]"],
      )
      expect(parameterized.kind).toBe("alias")
      if (parameterized.kind === "alias") {
        expect(parameterized.wireModelId).toBe("claude-4-sonnet[thinking=high]")
        expect(parameterized.resolvedEffort).toBe("high")
      }

      // Dynamic thinkingFacet admission writes the session's thought_level config option
      const facetDir = scratchDir("acp-v2-11-cursor-facet-")
      const setConfigCalls: Array<{ readonly configId: string; readonly value: string }> = []
      let currentModel = "claude-4-sonnet"
      let currentEffort = "medium"
      const facetConfigOptions = () => [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: currentModel,
          options: [{ value: "claude-4-sonnet", name: "Claude 4 Sonnet" }],
        },
        {
          id: "effort",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: currentEffort,
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ]
      const facetDriver = createNativeDelegationDriver({
        profile: cursorProfile,
        cwd: facetDir,
        storage: memoryStore(),
        spawnEngine: async (input) => ({
          alive: true,
          newSession: async () => ({
            sessionId: "cursor-facet-ses-1",
            modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] },
            configOptions: facetConfigOptions(),
          }),
          loadSession: async () => ({}),
          prompt: async (sessionId) => {
            input.events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "facet-ok" } }, {})
            return { stopReason: "end_turn", text: "facet-ok", thoughts: "" }
          },
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async (_sesId, configId, value) => {
            const textValue = String(value)
            setConfigCalls.push({ configId, value: textValue })
            if (configId === "model") currentModel = textValue
            if (configId === "effort") currentEffort = textValue
            return { configOptions: facetConfigOptions() }
          },
          close: async () => {},
        }),
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => facetDriver.close())
      const facetStamp = simulatedNativeIds(cursorProfile.provider)
      const facetParts = await collect(
        (
          await facetDriver.doStream(
            facetStamp.call(
              {
                prompt: [userMsg("use high effort")],
                headers: {
                  "x-opencode-session-id": "ses_cursor_dynamic_facet",
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "claude-4-sonnet#high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(facetParts)).toBe("")
      expect(setConfigCalls).toContainEqual({ configId: "effort", value: "high" })

      const quotaRefinement = cursorDialect.refineError?.({ code: -32000, message: "Your Cursor usage quota has been exceeded" })
      expect(quotaRefinement?.failureClass).toBe("quota")

      // Act On #3: -32602 fallback triggers ONLY on never-prompted Cursor sessions
      // (turn === 0 && phase === "bound" && foreignAck === null), and fails closed on
      // prompted/sent sessions (turn > 0 or foreignAck !== null) AND non-Cursor harnesses.
      const dir = scratchDir("acp-v2-11-cursor-32602-")
      const store = memoryStore()
      let newSessionCount = 0
      const mkEngine = (input: { readonly events: AcpEvents }): HarnessEngine => ({
        alive: true,
        newSession: async () => {
          newSessionCount += 1
          return {
            sessionId: `cursor-ses-${newSessionCount}`,
            modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] },
            configOptions: [
              { id: "model", name: "Model", category: "model", type: "select", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] },
            ],
          }
        },
        loadSession: async () => {
          throw new AcpError(-32602, "Session not found or never initialized", undefined, "session/load", cursorDialect)
        },
        prompt: async (sessionId) => {
          input.events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered-turn" } }, {})
          return { stopReason: "end_turn", text: "recovered-turn", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      })
      const makeCursorDriver = (
        targetStore: ReturnType<typeof memoryStore>,
        engineFactory: (input: { readonly events: AcpEvents }) => HarnessEngine = mkEngine,
      ) =>
        createNativeDelegationDriver({
          profile: cursorProfile,
          cwd: dir,
          storage: targetStore,
          spawnEngine: async (input) => engineFactory(input),
          roleScope: async () => ({
            kind: "resolved",
            agent: "build",
            rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
            complete: true,
          }),
          sessionParentage: rootParentage,
        })

      const sessionID = "ses_cursor_never_prompted"
      const stamp = simulatedNativeIds(cursorProfile.provider)
      const m1 = userMsg("turn 1 fails pre-prompt creation admission")
      const driver1 = makeCursorDriver(store)
      const r1 = await collect(
        (
          await driver1.doStream(
            stamp.call(
              {
                prompt: [m1],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "nonexistent-cursor-model",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(r1).length).toBeGreaterThan(0)
      await driver1.close()

      // Verify the binding is genuinely never-prompted (turn === 0, phase === "bound", foreignAck === null).
      const beforeFallback = readSessionBindingDocument(store.map.get(`${ROOT_BINDING_PREFIX}${sessionID}`))
      expect(beforeFallback.kind).toBe("ok")
      if (beforeFallback.kind === "ok") {
        expect(beforeFallback.binding.turn).toBe(0)
        expect(beforeFallback.binding.phase).toBe("bound")
        expect(beforeFallback.binding.foreignAck).toBeNull()
      }

      // Cold restart onto never-prompted Cursor session: -32602 load falls back to fresh session/new.
      const driver1b = makeCursorDriver(store)
      const r2 = await collect(
        (
          await driver1b.doStream(
            stamp.call(
              {
                prompt: [m1],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "auto",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(r2)).toBe("")
      expect(partText(r2)).toContain("recovered-turn")
      expect(newSessionCount).toBe(2)
      await driver1b.close()

      // Negative control 1: once turn 1 has completed (turn > 0, foreignAck !== null), -32602 MUST fail closed.
      const driver2 = makeCursorDriver(store)
      cleanups.push(() => driver2.close())
      const r3 = await collect(
        (
          await driver2.doStream(
            stamp.call(
              {
                prompt: [m1, { role: "assistant", content: [{ type: "text", text: "recovered-turn" }] }, userMsg("turn 2 must fail")],
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "auto",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(r3).length).toBeGreaterThan(0)
      expect(newSessionCount).toBe(2)

      // Negative control 2: prompted-but-unacknowledged Cursor session (turn === 1, phase === "sent", foreignAck === null)
      // MUST fail closed on -32602 instead of silently replacing the ambiguous trajectory.
      const sentStore = memoryStore()
      let sentNewSessionCount = 0
      const sentDriver = makeCursorDriver(sentStore, () => ({
        alive: true,
        newSession: async () => {
          sentNewSessionCount += 1
          return {
            sessionId: `cursor-sent-${sentNewSessionCount}`,
            modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] },
            configOptions: [
              { id: "model", name: "Model", category: "model", type: "select", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] },
            ],
          }
        },
        loadSession: async () => {
          throw new AcpError(-32602, "Session not found", undefined, "session/load", cursorDialect)
        },
        prompt: async () => {
          throw new Error("simulated crash mid-prompt")
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }))
      cleanups.push(() => sentDriver.close())
      const sentSessionID = "ses_cursor_sent_ambiguous"
      const sentMsg = userMsg("turn 1 crashes during prompt")
      const rSent1 = await collect(
        (
          await sentDriver.doStream(
            stamp.call(
              {
                prompt: [sentMsg],
                headers: {
                  "x-opencode-session-id": sentSessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "auto",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(rSent1).length).toBeGreaterThan(0)
      const sentRead = readSessionBindingDocument(sentStore.map.get(`${ROOT_BINDING_PREFIX}${sentSessionID}`))
      expect(sentRead.kind).toBe("ok")
      if (sentRead.kind === "ok") {
        expect(sentRead.binding.turn).toBe(1)
        expect(sentRead.binding.phase).toBe("sent")
        expect(sentRead.binding.foreignAck).toBeNull()
      }
      const rSent2 = await collect(
        (
          await sentDriver.doStream(
            stamp.call(
              {
                prompt: [sentMsg],
                headers: {
                  "x-opencode-session-id": sentSessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "auto",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(rSent2)).toContain("-32602")
      expect(sentNewSessionCount).toBe(1)

      // Negative control 3: non-Cursor harness (Devin) never falls back on -32602 even when never prompted.
      const devinStore = memoryStore()
      let devinNewSessionCount = 0
      const makeDevinDriver = () =>
        createNativeDelegationDriver({
          profile: devinProfile,
          cwd: dir,
          storage: devinStore,
          spawnEngine: async () => ({
            alive: true,
            newSession: async () => {
              devinNewSessionCount += 1
              return {
                sessionId: `devin-never-prompted-${devinNewSessionCount}`,
                modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
                configOptions: [
                  { id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "SWE-2" }] },
                ],
              }
            },
            loadSession: async () => {
              throw new AcpError(-32602, "Session not found", undefined, "session/load", devinDialect)
            },
            prompt: async () => ({ stopReason: "end_turn", text: "ok", thoughts: "" }),
            cancel: async () => {},
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => {},
          }),
          roleScope: async () => ({
            kind: "resolved",
            agent: "build",
            rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
            complete: true,
          }),
          sessionParentage: rootParentage,
        })
      const devinStamp = simulatedNativeIds(devinProfile.provider)
      const devinSessionID = "ses_devin_never_prompted"
      const devinMsg = userMsg("devin never-prompted check")
      const devinDriver1 = makeDevinDriver()
      await collect(
        (
          await devinDriver1.doStream(
            devinStamp.call(
              {
                prompt: [devinMsg],
                headers: {
                  "x-opencode-session-id": devinSessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "nonexistent-devin-model",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      await devinDriver1.close()
      const devinBefore = readSessionBindingDocument(devinStore.map.get(`${ROOT_BINDING_PREFIX}${devinSessionID}`))
      expect(devinBefore.kind).toBe("ok")
      if (devinBefore.kind === "ok") {
        expect(devinBefore.binding.turn).toBe(0)
        expect(devinBefore.binding.phase).toBe("bound")
        expect(devinBefore.binding.foreignAck).toBeNull()
      }
      const devinDriver2 = makeDevinDriver()
      cleanups.push(() => devinDriver2.close())
      const devinRetry = await collect(
        (
          await devinDriver2.doStream(
            devinStamp.call(
              {
                prompt: [devinMsg],
                headers: {
                  "x-opencode-session-id": devinSessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(devinRetry)).toContain("-32602")
      expect(devinNewSessionCount).toBe(1)
    })

    test("Claude ACP: removes dead claudeAcpExperimentalV2Enabled, handles session_message in idleUpdate, and holds provisional Agent/Task calls with empty rawInput", async () => {
      expect("claudeAcpExperimentalV2Enabled" in claudeAcpModule).toBe(false)

      const h = makeTrackerHarness()
      const tracker = createForeignSubagentTracker("ses_claude_parent", "claude-foreign-1", {
        port: h.port,
        profile: claudeAcpProfile,
        storage: { get: async (key) => h.storage.get(key) },
        journal: (entry) => h.journal.push(entry),
        read: h.read,
        persist: h.persist,
        bindingKey: (id) => `binding:${id}`,
        replay: h.replay,
      })

      // 1. Provisional Agent call with empty rawInput must be held until arguments arrive
      tracker.observe(
        {
          event: "call",
          toolCallId: "tc-agent-empty",
          name: "Agent",
          status: "pending",
          data: { kind: "other", title: "Agent", rawInput: {} },
        },
        { subagentId: "ag_claude_1" },
      )
      await Bun.sleep(25)
      expect(h.created).toHaveLength(0)

      // 2. Arguments arrive on tool_call_update -> spawns cleanly with populated description/prompt
      tracker.observe(
        {
          event: "update",
          toolCallId: "tc-agent-empty",
          name: "Agent",
          status: "in_progress",
          data: {
            kind: "other",
            title: "Explore module",
            rawInput: { subagent_type: "Explore", description: "Inspect auth module", prompt: "Inspect auth.ts" },
          },
        },
        { subagentId: "ag_claude_1" },
      )
      await waitUntil(() => h.created.length === 1)
      expect(h.created[0]?.title).toContain("Inspect auth module")

      // 3. After foreground flush (completed/idle), idleUpdate receives session_message cleanly
      tracker.observe(
        {
          event: "update",
          toolCallId: "tc-agent-empty",
          name: "Agent",
          status: "completed",
          data: { kind: "other", rawOutput: { isAsync: true } },
        },
        { subagentId: "ag_claude_1", subagentAsync: true },
      )
      tracker.flush()
      tracker.idleUpdate(
        {
          sessionUpdate: "session_message",
          messageId: "msg_claude_idle_1",
          content: { type: "text", text: "Async findings ready" },
        },
        { subagentParent: "ag_claude_1" },
      )
      await h.drainPumps()
      const childId = h.created[0]!.id
      const childText = partText(h.partsByChild.get(childId) ?? [])
      expect(childText).toContain("Async findings ready")
    })
  })

  describe("4. Antigravity Watcher, ctx.session.form, Mode B & Multimodal (ADR-F)", () => {
    test("elicitation/create routes user questions to ctx.session.form (async FormState) and cancels/degrades cleanly", async () => {
      const dir = scratchDir("acp-v2-11-form-")
      const peerScript = writeJsonRpcPeerScript(
        dir,
        "form-peer.mjs",
        `const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            globalThis.__seenElicitationCap = msg.params?.clientCapabilities?.elicitation;
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
            return;
          }
          if (msg.method === 'session/new') {
            globalThis.__sesSeq = (globalThis.__sesSeq ?? 0) + 1;
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'agy-form-ses-' + globalThis.__sesSeq,
                modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
                configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] }],
              },
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            send({
              jsonrpc: '2.0',
              id: 901,
              method: 'elicitation/create',
              params: {
                sessionId: msg.params.sessionId,
                message: 'Choose deployment target',
                requestedSchema: {
                  type: 'object',
                  properties: { target: { type: 'string', enum: ['staging', 'prod'] } },
                  required: ['target'],
                },
              },
            });
            globalThis.__promptId = msg.id;
            globalThis.__promptSessionId = msg.params.sessionId;
            return;
          }
          if (msg.method === 'session/cancel') {
            if (globalThis.__promptId !== undefined) {
              send({ jsonrpc: '2.0', id: globalThis.__promptId, result: { stopReason: 'cancelled' } });
              globalThis.__promptId = undefined;
            }
            return;
          }
          if (msg.id === 901) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: globalThis.__promptSessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: 'cap:' + JSON.stringify(globalThis.__seenElicitationCap ?? null) + '|elicit:' + JSON.stringify(msg.result ?? msg.error),
                  },
                },
              },
            });
            send({ jsonrpc: '2.0', id: globalThis.__promptId, result: { stopReason: 'end_turn' } });
            globalThis.__promptId = undefined;
          }
        };`,
      )
      const bin = join(dir, "agy")
      writeFileSync(bin, `#!/usr/bin/env bun\nawait import(${JSON.stringify(peerScript)})\n`, { mode: 0o755 })

      const formCalls: unknown[] = []
      const cancelCalls: unknown[] = []
      const storage = hostStorage()
      const host = pluginHostDouble({
        directory: dir,
        storage,
        options: { harnesses: { antigravity: { bin } } },
      })
      setHostAppVersion(host.context, "2.4.5")
      const formSessions = new Map<string, Record<string, unknown>>([
        ["ses_form_1", { id: "ses_form_1", permissions: [], model: { providerID: "antigravity", id: "gemini-4-carbon" } }],
        ["ses_form_abort", { id: "ses_form_abort", permissions: [], model: { providerID: "antigravity", id: "gemini-4-carbon" } }],
        ["ses_form_absent", { id: "ses_form_absent", permissions: [], model: { providerID: "antigravity", id: "gemini-4-carbon" } }],
      ])
      Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => {
        const row = formSessions.get(id)
        if (row === undefined) throw new Error(`Session not found: ${id}`)
        return row
      })

      let formSeq = 0
      const formDetails = new Map<string, Record<string, unknown>>()
      Reflect.set(host.context.session, "form", {
        list: async () => [],
        create: async (input: Record<string, unknown>) => {
          formSeq += 1
          formCalls.push(input)
          const id = `form_${formSeq}`
          const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : "ses_form_1"
          const info = {
            id,
            sessionID,
            title: input["title"] ?? "Question",
            fields: input["fields"] ?? [],
          }
          formDetails.set(id, { ...info, state: { status: "pending" } })
          if (sessionID === "ses_form_1") {
            setTimeout(() => {
              formDetails.set(id, { ...info, state: { status: "answered", answer: { target: "staging" } } })
              void host.emitEvent({ type: "form.replied", data: { id, sessionID, answer: { target: "staging" } } })
            }, 25)
          }
          return info
        },
        get: async ({ formID }: { readonly formID: string }) => formDetails.get(formID) ?? { id: formID, state: { status: "pending" } },
        reply: async () => {},
        cancel: async (input: { readonly formID: string }) => {
          cancelCalls.push(input)
          const existing = formDetails.get(input.formID)
          if (existing !== undefined) formDetails.set(input.formID, { ...existing, state: { status: "cancelled" } })
        },
      })
      const cleanup = await plugin.setup(host.context)
      if (typeof cleanup === "function") cleanups.push(async () => { await cleanup() })

      const driver = host.languages.get("antigravity")
      expect(driver).toBeDefined()
      const stamp = simulatedNativeIds(antigravityProfile.provider)
      const res = await driver!.doStream(
        stamp.call(
          {
            prompt: [userMsg("Ask form question")],
            headers: {
              "x-opencode-session-id": "ses_form_1",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parts = await collect(res.stream)
      expect(partErrorText(parts)).toBe("")
      expect(formCalls.length).toBeGreaterThan(0)
      expect(partText(parts)).toContain('cap:{"form":{}}')
      expect(partText(parts)).toContain("staging")

      // Turn abort while FormInfo stays pending -> triggers form.cancel on the open form
      const abortController = new AbortController()
      const abortedRes = await driver!.doStream(
        stamp.call(
          {
            prompt: [userMsg("Ask form that gets aborted")],
            abortSignal: abortController.signal,
            headers: {
              "x-opencode-session-id": "ses_form_abort",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      setTimeout(() => abortController.abort(), 45)
      await collect(abortedRes.stream).catch(() => [])
      await waitUntil(() => cancelCalls.length > 0)
      expect(cancelCalls.length).toBeGreaterThan(0)

      // Graceful degradation when ctx.session.form is absent
      Reflect.deleteProperty(host.context.session, "form")
      const res2 = await driver!.doStream(
        stamp.call(
          {
            prompt: [userMsg("Ask form without form domain")],
            headers: {
              "x-opencode-session-id": "ses_form_absent",
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const parts2 = await collect(res2.stream)
      expect(partErrorText(parts2)).toBe("")
    }, 20_000)

    test("Antigravity session/request_permission with interaction_* toolCallId routes through ctx.session.form and maps selected/cancelled", async () => {
      const prevHostApi = process.env["ND_HOST_API"]
      process.env["ND_HOST_API"] = ""
      try {
        const dir = scratchDir("acp-v2-11-agy-interaction-")
      const peerScript = writeJsonRpcPeerScript(
        dir,
        "interaction-peer.mjs",
        `const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
            return;
          }
          if (msg.method === 'session/new') {
            globalThis.__sesSeq = (globalThis.__sesSeq ?? 0) + 1;
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'agy-interact-' + globalThis.__sesSeq,
                modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
                configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }] }],
              },
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            globalThis.__promptId = msg.id;
            globalThis.__promptSessionId = msg.params.sessionId;
            send({
              jsonrpc: '2.0',
              id: 902,
              method: 'session/request_permission',
              params: {
                sessionId: msg.params.sessionId,
                toolCall: {
                  toolCallId: 'interaction_clarify_1',
                  title: 'Proceed with staging deploy?',
                },
                options: [
                  { optionId: 'opt_yes', name: 'Yes, deploy staging', kind: 'allow_once' },
                  { optionId: 'opt_no', name: 'No, hold', kind: 'reject_once' },
                ],
              },
            });
            return;
          }
          if (msg.id === 902) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: globalThis.__promptSessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'perm:' + JSON.stringify(msg.result ?? msg.error) },
                },
              },
            });
            send({ jsonrpc: '2.0', id: globalThis.__promptId, result: { stopReason: 'end_turn' } });
            globalThis.__promptId = undefined;
          }
        };`,
      )
      const bin = join(dir, "agy")
      writeFileSync(bin, `#!/usr/bin/env bun\nawait import(${JSON.stringify(peerScript)})\n`, { mode: 0o755 })

      const formInputs: unknown[] = []
      const permissionAsked: unknown[] = []
      const storage = hostStorage()
      const host = pluginHostDouble({
        directory: dir,
        storage,
        options: { harnesses: { antigravity: { bin } } },
      })
      setHostAppVersion(host.context, "2.4.5")
      const sessions = new Map<string, Record<string, unknown>>([
        ["ses_interact_accept", { id: "ses_interact_accept", permissions: [], model: { providerID: "antigravity", id: "gemini-4-carbon" } }],
        ["ses_interact_cancel", { id: "ses_interact_cancel", permissions: [], model: { providerID: "antigravity", id: "gemini-4-carbon" } }],
        ["ses_interact_absent", { id: "ses_interact_absent", permissions: [], model: { providerID: "antigravity", id: "gemini-4-carbon" } }],
      ])
      Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => {
        const row = sessions.get(id)
        if (row === undefined) throw new Error(`Session not found: ${id}`)
        return row
      })
      Reflect.set(host.context.permission, "assert", async (input: unknown) => {
        permissionAsked.push(input)
        return { effect: "allow" }
      })
      let formSeq = 0
      const formDetails = new Map<string, Record<string, unknown>>()
      Reflect.set(host.context.session, "form", {
        list: async () => [],
        create: async (input: Record<string, unknown>) => {
          formSeq += 1
          formInputs.push(input)
          const id = `interact_form_${formSeq}`
          const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : ""
          const info = { id, sessionID, title: input["title"] ?? "", fields: input["fields"] ?? [] }
          formDetails.set(id, { ...info, state: { status: "pending" } })
          setTimeout(() => {
            if (sessionID === "ses_interact_accept") {
              formDetails.set(id, { ...info, state: { status: "answered", answer: { choice: "opt_yes" } } })
              void host.emitEvent({ type: "form.replied", data: { id, sessionID, answer: { choice: "opt_yes" } } })
            } else {
              formDetails.set(id, { ...info, state: { status: "cancelled" } })
              void host.emitEvent({ type: "form.cancelled", data: { id, sessionID } })
            }
          }, 20)
          return info
        },
        get: async ({ formID }: { readonly formID: string }) => formDetails.get(formID) ?? { id: formID, state: { status: "pending" } },
        cancel: async () => {},
      })

      const cleanup = await plugin.setup(host.context)
      if (typeof cleanup === "function") cleanups.push(async () => { await cleanup() })
      const driver = host.languages.get("antigravity")
      expect(driver).toBeDefined()
      const stamp = simulatedNativeIds(antigravityProfile.provider)

      const runTurn = async (sessionID: string) => {
        const res = await driver!.doStream(
          stamp.call(
            {
              prompt: [userMsg("Clarify question")],
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon",
              },
            },
            { role: { agent: "build", system: "" } },
          ),
        )
        return collect(res.stream)
      }

      const acceptParts = await runTurn("ses_interact_accept")
      expect(partErrorText(acceptParts)).toBe("")
      expect(partText(acceptParts)).toContain('perm:{"outcome":{"outcome":"selected","optionId":"opt_yes"}}')
      expect(permissionAsked).toHaveLength(0)
      expect(formInputs).toHaveLength(1)
      expect(formInputs[0]).toMatchObject({
        sessionID: "ses_interact_accept",
        title: "Proceed with staging deploy?",
        fields: [
          expect.objectContaining({
            key: "choice",
            type: "string",
            options: [
              { value: "opt_yes", label: "Yes, deploy staging" },
              { value: "opt_no", label: "No, hold" },
            ],
          }),
        ],
      })

      const cancelParts = await runTurn("ses_interact_cancel")
      expect(partErrorText(cancelParts)).toBe("")
      expect(partText(cancelParts)).toContain('perm:{"outcome":{"outcome":"cancelled"}}')
      expect(permissionAsked).toHaveLength(0)

      Reflect.deleteProperty(host.context.session, "form")
      const absentParts = await runTurn("ses_interact_absent")
      expect(partErrorText(absentParts)).toBe("")
      expect(partText(absentParts)).toContain('perm:{"outcome":{"outcome":"cancelled"}}')
      expect(permissionAsked).toHaveLength(0)
      } finally {
        if (prevHostApi === undefined) delete process.env["ND_HOST_API"]
        else process.env["ND_HOST_API"] = prevHostApi
      }
    }, 20_000)

    test("Antigravity watcher: non-FIFO tool matching matches completed tool ID/name instead of pendingTools.shift()", () => {
      const events: DetachedSubagentWatcherEvent[] = []
      const state: TranscriptLineState = {
        childId: "child-nonfifo",
        resetGen: 1,
        pendingTools: [],
        backgroundTasks: new Map(),
        lastAssistantText: "",
        lastErrorText: "",
        transcriptCanceled: false,
      }
      processAntigravityTranscriptLine(
        state,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 1,
          tool_calls: [
            { id: "call-read-1", name: "read_file", args: { path: "a.ts" } },
            { id: "call-cmd-2", name: "run_command", args: { command: "echo fast" } },
          ],
        }),
        (ev) => events.push(ev),
      )
      // Out-of-order completion for run_command (2nd tool) arrives BEFORE read_file (1st tool)
      processAntigravityTranscriptLine(
        state,
        JSON.stringify({
          type: "GENERIC",
          step_index: 2,
          status: "COMPLETED",
          tool_call_id: "call-cmd-2",
          name: "run_command",
          content: "fast done",
        }),
        (ev) => events.push(ev),
      )
      const firstResult = events.find((e) => e.kind === "tool-result")
      expect(firstResult).toBeDefined()
      if (firstResult?.kind === "tool-result") {
        expect(firstResult.name).toBe("run_command")
      }
    })

    test("Antigravity watcher: parked swarm workers (wake_mode='mentions'|'anything') stay watchable after idle", async () => {
      const geminiHome = scratchDir("acp-v2-11-swarm-parked-")
      const dataRoot = join(geminiHome, "antigravity-cli")
      const rootId = "root-swarm-parked"
      const childId = "worker-parked-1"
      await mkdir(join(dataRoot, "brain", childId, ".system_generated", "messages"), { recursive: true })
      await mkdir(join(dataRoot, "brain", rootId, ".system_generated", "swarm"), { recursive: true })
      await mkdir(join(dataRoot, "brain", childId, ".system_generated", "logs"), { recursive: true })

      await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "m1.json"), {
        id: "m1",
        sender: rootId,
        timestamp: "2026-12-05T10:00:00Z",
        content: "Start worker",
        sourceMetadata: {
          conversationId: rootId,
          tool: { toolCall: { id: "call_swarm_1", name: "swarm" }, conversationId: rootId },
        },
      })
      await writeJson(join(dataRoot, "brain", rootId, ".system_generated", "swarm", "members.json"), {
        members: {
          researcher: { conversation_id: childId, role: "worker", wake_mode: "mentions", desired_state: "IDLE", phase: "IDLE" },
        },
      })
      await writeLines(join(dataRoot, "brain", childId, ".system_generated", "logs", "transcript.jsonl"), [
        { type: "PLANNER_RESPONSE", step_index: 1, status: "COMPLETED", content: "parked ready" },
      ])

      const seen: DetachedSubagentWatcherEvent[] = []
      const watcher = createAntigravityChildWatcher({
        rootSessionId: rootId,
        geminiHome,
        pollMs: 15,
        onEvent: (ev) => seen.push(ev),
      })
      cleanups.push(async () => watcher.stop())
      watcher.track("call_swarm_1", { title: "Swarm worker", background: true })
      await watcher.pollNow()
      expect(seen.some((e) => e.kind === "correlated" && e.childId === childId)).toBe(true)

      // Later wake activates the parked swarm worker and writes a new transcript line -> watcher still tails it!
      await writeLines(join(dataRoot, "brain", childId, ".system_generated", "logs", "transcript.jsonl"), [
        { type: "PLANNER_RESPONSE", step_index: 1, status: "COMPLETED", content: "parked ready" },
        { type: "PLANNER_RESPONSE", step_index: 2, status: "COMPLETED", content: "woke on mention" },
      ])
      await watcher.pollNow()
      expect(seen.some((e) => e.kind === "progress" && e.text.includes("woke on mention"))).toBe(true)
    })

    test("Antigravity child-disk: >256 inbox files do not blind active-child polling & dynamic --app-data-dir resolves custom DATA_DIRS", async () => {
      const geminiHome = scratchDir("acp-v2-11-inbox-260-")
      const customRoot = join(geminiHome, "custom-agy-app-data")
      const convId = "conv-over-256"
      const msgDir = join(customRoot, "brain", convId, ".system_generated", "messages")
      await mkdir(msgDir, { recursive: true })
      const writes: Promise<void>[] = []
      for (let i = 0; i < 260; i += 1) {
        writes.push(
          writeJson(join(msgDir, `m_${String(i).padStart(4, "0")}.json`), {
            id: `m_${i}`,
            sender: "user",
            timestamp: `2026-12-05T10:00:${String(i % 60).padStart(2, "0")}Z`,
            content: `msg ${i}`,
          }),
        )
      }
      await Promise.all(writes)

      const inbox = await readAntigravityInbox(realpathSync(customRoot), convId, "darwin")
      expect(inbox.kind).toBe("ok")
      if (inbox.kind === "ok") {
        expect(inbox.messages.length).toBeGreaterThanOrEqual(260)
      }

      const customEnv = resolveCrossOsEnv({
        homedir: geminiHome,
        env: {
          ...process.env,
          GEMINI_HOME: geminiHome,
          AGY_APP_DATA_DIR: "custom-agy-app-data",
          AGY_CLI_DIR_NAME: "custom-agy-app-data",
        },
      })
      const resolvedRoot = await resolveAntigravityDataRoot(convId, customEnv)
      expect(resolvedRoot).toBe(realpathSync(customRoot))
    })

    test("A4/A5: Acp toolCallFacts merge ignores null/undefined/empty kind overwrites & Mode B child tools get toolCallHints/ToolBridge enrichment", async () => {
      const dir = scratchDir("acp-v2-11-facts-modeb-")
      const peer = writeJsonRpcPeerScript(
        dir,
        "facts-peer.mjs",
        `const onFrame = async (msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
            return;
          }
          if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses-facts-1' } });
            return;
          }
          if (msg.method === 'session/prompt') {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'tool_call', toolCallId: 'tc-a4', kind: 'edit', title: 'Edit src/app.ts' },
              },
            });
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-a4', kind: null, status: 'in_progress' },
              },
            });
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-a4', kind: '', status: 'in_progress' },
              },
            });
            send({
              jsonrpc: '2.0',
              id: 77,
              method: 'session/request_permission',
              params: {
                sessionId: msg.params.sessionId,
                toolCall: { toolCallId: 'tc-a4', rawInput: { path: 'src/app.ts' } },
                options: [{ optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' }],
              },
            });
            globalThis.__promptId = msg.id;
            return;
          }
          if (msg.id === 77) {
            send({ jsonrpc: '2.0', id: globalThis.__promptId, result: { stopReason: 'end_turn' } });
          }
        };`,
      )
      const receivedPerms: PermissionRequestParams[] = []
      const acp = await Acp.spawn({
        argv: [process.execPath, peer],
        cwd: dir,
        dialect: devinDialect,
        autoApprove: false,
        events: {
          onPermission: async (req) => {
            receivedPerms.push(req)
            return { outcome: "selected", optionId: "allow_once" }
          },
        },
      })
      cleanups.push(() => acp.close())
      const ses = await acp.newSession(dir)
      await acp.prompt(ses.sessionId, "test toolCallFacts merge")
      expect(receivedPerms).toHaveLength(1)
      expect(receivedPerms[0]?.toolCall?.kind).toBe("edit")

      // A5: Mode B child tool update enriched via toolCallHints / ToolBridge
      let spawnedChildId: string | undefined
      let modeBChildParts: Promise<LanguageModelV3StreamPart[]> | undefined
      let modeBDriverRef: NativeDelegationDriver | undefined
      const stamp = simulatedNativeIds(githubCopilotProfile.provider)
      const driver = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd: dir,
        storage: memoryStore(),
        foreignChildren: {
          create: async (input) => {
            spawnedChildId = input.id
            return {
              id: input.id,
              parentID: input.parentID,
              ...(input.metadata === undefined ? {} : { metadata: { ...input.metadata } }),
            }
          },
          prompt: async (input) => {
            const childRes = await modeBDriverRef!.doStream({
              prompt: [userMsg(input.text)],
              headers: {
                "x-opencode-session-id": input.sessionID,
                "x-opencode-parent-session-id": "ses_modeb_enrich",
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "gpt-5",
              },
              providerOptions: {
                [githubCopilotProfile.provider]: {
                  [NATIVE_CONSUMED_KEY]: {
                    v: 1,
                    rows: [{ id: input.id ?? "msg_fsub_modeb", kind: "user", text: input.text }],
                    system: [],
                    evidence: "verified",
                    role: { agent: "build", system: "", updates: [] },
                  },
                },
              },
            })
            modeBChildParts = collect(childRes.stream)
          },
        },
        spawnEngine: async (input) => ({
          alive: true,
          newSession: async () => ({
            sessionId: "copilot-modeb-1",
            modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
            configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gpt-5", options: [{ value: "gpt-5", name: "GPT-5" }] }],
          }),
          loadSession: async () => ({}),
          prompt: async (sessionId) => {
            input.events.onNotification?.("github.com/copilot/sessionEvent", {
              type: "subagent.started",
              sessionId,
              agentId: "ag-modeb",
              data: { toolCallId: "tc-modeb-sub", agentName: "Worker" },
            })
            await Bun.sleep(25)
            input.events.onNotification?.("github.com/copilot/sessionEvent", {
              type: "tool.execution_start",
              sessionId,
              agentId: "ag-modeb",
              data: { toolCallId: "tc-modeb-tool", toolName: "read_file", mcpServerName: "docs", mcpToolName: "search" },
            })
            input.events.onUpdate?.(
              sessionId,
              { sessionUpdate: "tool_call", toolCallId: "tc-modeb-tool", title: "Search docs", status: "in_progress" },
              { subagentParent: "ag-modeb" },
            )
            input.events.onUpdate?.(
              sessionId,
              { sessionUpdate: "tool_call_update", toolCallId: "tc-modeb-tool", status: "completed", rawOutput: { ok: true } },
              { subagentParent: "ag-modeb" },
            )
            input.events.onNotification?.("github.com/copilot/sessionEvent", {
              type: "subagent.completed",
              sessionId,
              agentId: "ag-modeb",
              data: { toolCallId: "tc-modeb-sub", summary: "done" },
            })
            return { stopReason: "end_turn", text: "done", thoughts: "" }
          },
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }),
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
          complete: true,
        }),
        sessionParentage: async (sessionID) =>
          sessionID.startsWith("ses_fsub")
            ? { kind: "child", parentID: "ses_modeb_enrich", verified: true }
            : { kind: "root" },
      })
      modeBDriverRef = driver
      cleanups.push(() => driver.close())

      await collect(
        (
          await driver.doStream(
            stamp.call(
              {
                prompt: [userMsg("Mode B tool enrichment")],
                headers: {
                  "x-opencode-session-id": "ses_modeb_enrich",
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "gpt-5",
                },
              },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      await waitUntil(() => spawnedChildId !== undefined && modeBChildParts !== undefined)
      const childParts = await modeBChildParts!
      const toolCalls = childParts.filter((p) => p.type === "tool-call")
      expect(toolCalls.length).toBeGreaterThan(0)
      const firstTool = toolCalls[0]
      if (firstTool !== undefined && firstTool.type === "tool-call") {
        expect(firstTool.input).toContain("docs")
      }
    })

    test("ADR-F / A6: published capabilities.input stays strictly ['text'] and non-text history parts do not poison subsequent turns", () => {
      const identity = {
        path: "/fixture/devin",
        realpath: "/fixture/devin",
        sha256: "b".repeat(64),
        dependencies: [] as const,
      }
      const publisher = createCatalogPublisher({
        profile: devinProfile,
        catalog: {
          scope: () => ({
            harness: devinProfile.id,
            acpBinary: { path: identity.path, version: null, identity },
            authEpoch: 0,
            cwd: "/tmp/proj",
          }),
        },
        provider: () => undefined,
        journalDrift: () => {},
      })
      const models = publisher.inventory()
      expect(models.length).toBeGreaterThan(0)
      for (const model of models) {
        expect(model.capabilities.input).toEqual(["text"])
      }

      const history = projectHistory([
        {
          id: "msg_user_1",
          type: "user",
          text: "Look at this screenshot",
          files: [
            {
              mime: "image/png",
              data: "iVBORw0KGgo=",
              source: { type: "inline" },
              name: "shot.png",
            },
          ],
        },
        {
          id: "msg_user_1b",
          type: "user",
          content: [
            { type: "text", text: "Mixed content" },
            { type: "file", mime: "image/png", url: "file:///tmp/shot.png" },
          ],
        },
        {
          id: "msg_asst_1",
          type: "assistant",
          content: [
            { type: "text", text: "Analyzed" },
            { type: "patch", hash: "abc123", files: ["src/a.ts"] },
          ],
        },
        {
          id: "msg_user_2",
          type: "user",
          text: "Follow up question",
        },
      ])
      expect(history).not.toBe("invalid")
      if (history !== "invalid") {
        expect(history.some((row) => row.id === "msg_user_1b" && row.text === "Mixed content")).toBe(true)
        expect(history.some((row) => row.id === "msg_user_2")).toBe(true)
      }
    })
  })
})
