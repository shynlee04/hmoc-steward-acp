import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, AcpError, type SessionUpdate, type UpdateMeta } from "../src/acp"
import { resolveModelSelection } from "../src/acp-model-selection"
import { extractSessionCatalog } from "../src/core/discovery"
import { evaluateTrustedQualification } from "../src/core/qualification-receipt"
import { realPathOf } from "../src/cross-os-platform"
import { prepareProfileEngine } from "../src/engine-launch"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import { antigravityProfile } from "../src/harnesses/antigravity"
import { claudeAcpProfile } from "../src/harnesses/claude-acp"
import { cursorProfile } from "../src/harnesses/cursor"
import { devinProfile } from "../src/harnesses/devin"
import { copilotSessionEventAdapter, githubCopilotProfile } from "../src/harnesses/github-copilot"
import { createNativeObservations } from "../src/opencode/native-observations"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  runSyncedCompaction,
} from "../src/opencode/provider-adapter"
import { detectForeignCompactionCapability } from "../src/opencode/runtime/compaction-sync"
import { handleSessionFacts, readToolHint, recordChildLaunch } from "../src/opencode/runtime/session-events"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { ownerScopeForChild, ownerScopeForRoot } from "../src/opencode/tool-owner"
import { decodeAuthStatusNotification } from "../src/wire-dialect-core"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = realPathOf(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
  const errorPart = parts.find((p) => p.type === "error")
  const errorText = errorPart?.type === "error" ? String(errorPart.error) : ""
  return { parts, text, errorPart, errorText }
}

const writeScriptedPeer = (filePath: string, bodyLines: readonly string[]): string => {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, [`#!${process.execPath}`, ...bodyLines, ""].join("\n"), { mode: 0o755 })
  chmodSync(filePath, 0o755)
  return filePath
}

describe("ACP-V2-70 Claude contract regressions", () => {
  test("fresh auto stays visible as auto, while a restricted route requiring default refuses an unconfirmed empty set_mode ack", async () => {
    const dir = scratchDir("acp-v2-70-claude-auto-")
    const seenMethods: string[] = []
    const peer = writeScriptedPeer(join(dir, "claude-auto-peer.mjs"), [
      `import { createInterface } from "node:readline"`,
      `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  if (!line.trim()) return`,
      `  const m = JSON.parse(line)`,
      `  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "claude", version: "0.118.1" } } })`,
      `  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_claude_auto", modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }, { id: "default", name: "Default" }, { id: "plan", name: "Plan" }] }, configOptions: [] } })`,
      `  if (m.method === "session/set_mode") return send({ jsonrpc: "2.0", id: m.id, result: {} })`,
      `  if (m.method === "session/prompt") {`,
      `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-in-auto" } } } })`,
      `    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
      `  }`,
      `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
      `})`,
    ])

    // 1. Unrestricted fresh turn keeps "auto" visible as "auto", never rewritten to "default".
    const openDriver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async (input) =>
        Acp.spawn({
          argv: [peer],
          cwd: input.cwd,
          autoApprove: false,
          dialect: claudeAcpProfile.dialect,
          events: input.events,
        }),
      sessionParentage: rootParentage,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    cleanups.push(() => openDriver.close())

    const p1 = [userMsg("hello unrestricted")]
    const r1 = await collectStream(
      (
        await openDriver.doStream({
          prompt: p1,
          headers: { "x-opencode-session-id": "ses_claude_auto_open", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(p1, {
            role: { agent: "build", system: "", updates: [] },
          }),
        })
      ).stream,
    )
    expect(r1.errorText).toBe("")
    expect(r1.text).toBe("ok-in-auto")
    const rtOpen = runtimeForDriver(openDriver)
    expect(rtOpen?.sessionCatalogs.getFor(undefined, "fses_claude_auto")?.mode?.currentModeId).toBe("auto")

    // 2. Restricted route requiring "default" MUST refuse when peer answers empty {} without confirmed readback leaving "auto".
    const restrictedDriver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async (input) =>
        Acp.spawn({
          argv: [peer],
          cwd: input.cwd,
          autoApprove: false,
          dialect: claudeAcpProfile.dialect,
          events: {
            ...input.events,
            onUpdate: (sid, u, meta) => {
              seenMethods.push(u.sessionUpdate)
              input.events.onUpdate?.(sid, u, meta)
            },
          },
        }),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "edit-ask",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
    })
    cleanups.push(() => restrictedDriver.close())

    const p2 = [userMsg("hello restricted")]
    const r2 = await collectStream(
      (
        await restrictedDriver.doStream({
          prompt: p2,
          headers: { "x-opencode-session-id": "ses_claude_auto_restricted", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(p2, {
            role: { agent: "edit-ask", system: "", updates: [] },
          }),
        })
      ).stream,
    )
    expect(r2.errorText).not.toBe("")
    expect(r2.text).toBe("")
    expect(seenMethods).not.toContain("agent_message_chunk")
  })

  test("decodes auth/status_update {state, accounts} and _auth/status_update {authStatus}; valid unauthenticated overrides session-ID fallback; malformed alias never erases valid state or invents accounts", async () => {
    const dir = scratchDir("acp-v2-70-claude-auth-")
    const validStd = decodeAuthStatusNotification(
      "auth/status_update",
      { state: "authenticated", accounts: [{ id: "acct_1", email: "a@example.com" }, { bad: true }] },
      claudeAcpProfile.dialect,
    )
    expect(validStd).toEqual({
      state: "authenticated",
      source: "auth/status_update",
      accounts: [{ id: "acct_1", email: "a@example.com" }],
    })

    const aliasUnauth = decodeAuthStatusNotification(
      "_auth/status_update",
      { authStatus: "unauthenticated" },
      claudeAcpProfile.dialect,
    )
    expect(aliasUnauth).toEqual({ state: "unauthenticated", source: "_auth/status_update" })

    // Malformed alias returns undefined -> never erases valid prior state or invents accounts.
    expect(decodeAuthStatusNotification("_auth/status_update", { authStatus: 42, accounts: "bad" }, claudeAcpProfile.dialect)).toBeUndefined()
    expect(decodeAuthStatusNotification("_auth/status_update", { authStatus: "nonsense-status" }, claudeAcpProfile.dialect)).toBeUndefined()

    // Live replay during startup and load: valid unauthenticated overrides sessionId fallback; malformed alias cannot erase it.
    const peer = writeScriptedPeer(join(dir, "claude-auth-peer.mjs"), [
      `import { createInterface } from "node:readline"`,
      `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  if (!line.trim()) return`,
      `  const m = JSON.parse(line)`,
      `  if (m.method === "initialize") {`,
      `    send({ jsonrpc: "2.0", method: "_auth/status_update", params: { authStatus: "unauthenticated" } })`,
      `    send({ jsonrpc: "2.0", method: "_auth/status_update", params: { authStatus: "totally-malformed", accounts: "invented" } })`,
      `    return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "claude", version: "0.118.1" } } })`,
      `  }`,
      `  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_unauth_1", configOptions: [] } })`,
      `  if (m.method === "session/load") return send({ jsonrpc: "2.0", id: m.id, result: { configOptions: [] } })`,
      `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
      `})`,
    ])
    const acp = await Acp.spawn({ argv: [peer], cwd: dir, autoApprove: false, dialect: claudeAcpProfile.dialect })
    cleanups.push(() => acp.close())
    const created = await acp.newSession(dir)
    expect(created.latestAuthStatus).toEqual({ state: "unauthenticated", source: "_auth/status_update" })
    const snap = extractSessionCatalog(created, "2026-12-24T12:00:00.000Z")
    expect(snap.sessionAuthVerified).toBe(false)
    const loaded = await acp.loadSession(created.sessionId, dir)
    expect(loaded.latestAuthStatus).toEqual({ state: "unauthenticated", source: "_auth/status_update" })
  })

  test("legacy Claude Compact conversation tool + chunks: bounded fallback on tool-only/empty/unsettled; syncs once only on correlated terminal + settled op + nonblank summary", async () => {
    const dir = scratchDir("acp-v2-70-claude-compact-")
    for (const mode of ["tool-only-empty", "unsettled-tool", "correlated-ok"] as const) {
      let compactPromptCount = 0
      const peer = writeScriptedPeer(join(dir, `claude-compact-${mode}.mjs`), [
        `import { createInterface } from "node:readline"`,
        `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.trim()) return`,
        `  const m = JSON.parse(line)`,
        `  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "claude", version: "0.118.1" } } })`,
        `  if (m.method === "session/new") {`,
        `    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_cc_${mode}", modes: { currentModeId: "default", availableModes: [{ id: "default" }] }, configOptions: [] } })`,
        `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fses_cc_${mode}", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact conversation" }] } } })`,
        `    return`,
        `  }`,
        `  if (m.method === "session/prompt") {`,
        `    const sid = m.params.sessionId`,
        `    const text = m.params.prompt[0]?.text ?? ""`,
        `    if (text === "/compact") {`,
        `      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_compact", title: "Compact conversation", kind: "other", status: "in_progress" } } })`,
        ...(mode === "tool-only-empty"
          ? [`      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_compact", status: "completed" } } })`]
          : mode === "unsettled-tool"
            ? [`      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Unsettled summary text" } } } })`]
            : [
                `      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc_compact", status: "completed" } } })`,
                `      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Correlated Claude summary." } } } })`,
              ]),
        `      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
        `    }`,
        `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } } } })`,
        `    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
        `  }`,
        `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
        `})`,
      ])
      const driver = createNativeDelegationDriver({
        profile: claudeAcpProfile,
        cwd: dir,
        storage: hostStorage(),
        spawnEngine: async (input) => {
          const client = await Acp.spawn({ argv: [peer], cwd: input.cwd, autoApprove: false, dialect: claudeAcpProfile.dialect, events: input.events })
          const origPrompt = client.prompt.bind(client)
          client.prompt = (sid, content, signal) => {
            if (typeof content === "string" && content === "/compact") compactPromptCount += 1
            else if (Array.isArray(content) && content.some((b) => b.type === "text" && b.text === "/compact")) compactPromptCount += 1
            return origPrompt(sid, content, signal)
          }
          return client
        },
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())

      const p1 = [userMsg("seed turn")]
      const r1 = await collectStream(
        (
          await driver.doStream({
            prompt: p1,
            headers: { "x-opencode-session-id": `ses_cc_${mode}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(p1),
          })
        ).stream,
      )
      expect(r1.errorText, mode).toBe("")

      const compacted = await runSyncedCompaction(driver, { sessionID: `ses_cc_${mode}`, pendingInputs: [], timeoutMs: 2_000 })
      expect(compactPromptCount, mode).toBe(1)
      if (mode === "correlated-ok") {
        expect(compacted.kind).toBe("synced")
        if (compacted.kind === "synced") expect(compacted.result.summary).toBe("Correlated Claude summary.")
        // Replay turn after synced compaction MUST NOT compact again.
        const p2 = [userMsg("seed turn"), { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] }, userMsg("follow-up after compact")]
        const r2 = await collectStream(
          (
            await driver.doStream({
              prompt: p2,
              headers: { "x-opencode-session-id": `ses_cc_${mode}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
              providerOptions: simulatedNativeIds(claudeAcpProfile.provider).providerOptions(p2),
            })
          ).stream,
        )
        expect(r2.errorText).toBe("")
        expect(compactPromptCount).toBe(1)
      } else {
        expect(compacted.kind, mode).toBe("fallback")
      }
    }
  })
})

describe("ACP-V2-70 Cursor contract regressions", () => {
  test("standard subagent_update normalizes minimal sessionId, patch/null-clear without terminalizing, duplicate merge, conflicting-parent rejection, and legacy aliases", async () => {
    const dir = scratchDir("acp-v2-70-cursor-subagent-")
    const seen: Array<{ readonly sid: string; readonly update: SessionUpdate; readonly meta: UpdateMeta }> = []
    const peer = writeScriptedPeer(join(dir, "cursor-subagent-peer.mjs"), [
      `import { createInterface } from "node:readline"`,
      `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
      `const u = (sid, update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } })`,
      `let seq = 0`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  if (!line.trim()) return`,
      `  const m = JSON.parse(line)`,
      `  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "cursor", version: "2026.12.10" } } })`,
      `  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_p" + (++seq), configOptions: [] } })`,
      `  if (m.method === "session/prompt") {`,
      `    const sid = m.params.sessionId`,
      `    if (sid === "fses_p1") {`,
      `      u(sid, { sessionUpdate: "subagent_update", sessionId: "child_c" })`,
      `      u(sid, { sessionUpdate: "subagent_update", sessionId: "child_c", title: "Scout", state: { state: "running" } })`,
      `      u(sid, { sessionUpdate: "subagent_update", sessionId: "child_c", state: null })`,
      `      u(sid, { sessionUpdate: "subagent_update", sessionId: "child_c", state: { state: "custom_unknown_state" } })`,
      `      u(sid, { sessionUpdate: "subagent_update", sessionId: "child_c", state: { state: "completed" }, summary: "done" })`,
      `    } else {`,
      `      u(sid, { sessionUpdate: "subagent_update", sessionId: "child_c", title: "Hijack attempt" })`,
      `    }`,
      `    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
      `  }`,
      `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
      `})`,
    ])

    const acp = await Acp.spawn({
      argv: [peer],
      cwd: dir,
      autoApprove: false,
      dialect: cursorProfile.dialect,
      events: {
        onUpdate: (sid, update, meta) => {
          seen.push({ sid, update, meta })
        },
      },
    })
    cleanups.push(() => acp.close())

    const s1 = await acp.newSession(dir)
    const s2 = await acp.newSession(dir)
    await acp.prompt(s1.sessionId, "run child lifecycle")
    await acp.prompt(s2.sessionId, "conflicting parent")

    const p1Updates = seen.filter((e) => e.sid === "fses_p1" && e.update.sessionUpdate === "subagent_update")
    expect(p1Updates).toHaveLength(5)
    // 1. Minimal {sessionUpdate:"subagent_update", sessionId:"child_c"} registers immediately!
    expect(p1Updates[0]?.meta.subagentSessionId).toBe("child_c")
    expect(p1Updates[0]?.meta.subagentStarted?.agentId).toBe("child_c")
    expect(p1Updates[0]?.meta.subagentCompleted).toBeUndefined()
    // 2. Patch preserves ownership and fills title.
    expect(p1Updates[1]?.meta.subagentStarted?.title).toBe("Scout")
    // 3. state: null clears state and NEVER implies completion!
    expect(p1Updates[2]?.meta.subagentCompleted).toBeUndefined()
    // 4. unknown state NEVER implies completion!
    expect(p1Updates[3]?.meta.subagentCompleted).toBeUndefined()
    // 5. explicit terminal completed settles child.
    expect(p1Updates[4]?.meta.subagentCompleted).toMatchObject({ agentId: "child_c", success: true, summary: "done" })

    // 6. Conflicting parent session MUST reject reparenting!
    const p2Updates = seen.filter((e) => e.sid === "fses_p2" && e.update.sessionUpdate === "subagent_update")
    expect(p2Updates).toHaveLength(1)
    expect(p2Updates[0]?.meta.subagentIdConflict).toBe(true)
    expect(p2Updates[0]?.meta.subagentStarted).toBeUndefined()
    expect(p2Updates[0]?.meta.subagentSessionId).toBeUndefined()
  })

  test("recovers unambiguous MCP identity without rawInput from title/content while rejecting conflicts; completed + explicit rawOutput error fails while benign error text succeeds", () => {
    // 1. Unambiguous title "<server>-<tool>: <tool>" including hyphenated server name.
    const fromTitle = cursorProfile.dialect.toolFacts?.({
      kind: "other",
      title: "my-mcp-srv-list_items: list_items",
    })
    expect(fromTitle?.mcpServer).toBe("my-mcp-srv")
    expect(fromTitle?.mcpTool).toBe("list_items")

    // 2. Unambiguous structured content without rawInput.
    const fromContent = cursorProfile.dialect.toolFacts?.({
      kind: "other",
      title: "Tool call",
      content: [{ type: "mcp", serverName: "github", toolName: "list_issues" }],
    })
    expect(fromContent?.mcpServer).toBe("github")
    expect(fromContent?.mcpTool).toBe("list_issues")

    // 3. Conflict between title and content stays unresolved (cannot authorize).
    const conflict = cursorProfile.dialect.toolFacts?.({
      kind: "other",
      title: "safe-srv-read_doc: read_doc",
      content: [{ type: "mcp", serverName: "other-srv", toolName: "delete_all" }],
    })
    expect(conflict?.mcpServer).toBeUndefined()
    expect(conflict?.mcpTool).toBeUndefined()

    // 4. completed + explicit rawOutput error fails; benign "error" word in text succeeds!
    const obs = createNativeObservations({
      profile: cursorProfile,
      identity: { childSessionID: "ses_cur", foreignSessionID: "fses_cur", turn: 1 },
    })
    const failEffect = obs.observe({
      toolCallId: "tc_err",
      event: "call",
      status: "completed",
      data: {
        kind: "read",
        title: "Read file",
        status: "completed",
        rawInput: { path: "a.txt" },
        rawOutput: { error: "ENOENT: file missing" },
      },
    })
    expect(failEffect.kind).toBe("accepted")
    if (failEffect.kind === "accepted") {
      const res = failEffect.parts.find((p) => p.type === "tool-result")
      expect(res?.type === "tool-result" && res.isError).toBe(true)
    }

    const okEffect = obs.observe({
      toolCallId: "tc_ok",
      event: "call",
      status: "completed",
      data: {
        kind: "read",
        title: "Read docs",
        status: "completed",
        rawInput: { path: "docs.md" },
        rawOutput: { output: "0 error lines found; see error handling section." },
      },
    })
    expect(okEffect.kind).toBe("accepted")
    if (okEffect.kind === "accepted") {
      const res = okEffect.parts.find((p) => p.type === "tool-result")
      expect(res?.type === "tool-result" && res.isError).toBe(false)
    }
  })

  test("split 'Please sign in to continue' across assistant chunks + end_turn reports auth failure ONLY for standalone Cursor auth prompt (never quoted/code/tools/reasoning/other vendors)", async () => {
    const dir = scratchDir("acp-v2-70-cursor-signin-")
    const runScenario = async (
      profile: typeof cursorProfile | typeof devinProfile,
      chunks: readonly string[],
      extra: { readonly withTool?: boolean; readonly withThought?: boolean } = {},
    ) => {
      const peer = writeScriptedPeer(join(dir, `peer-${profile.id}-${Math.random().toString(36).slice(2)}.mjs`), [
        `import { createInterface } from "node:readline"`,
        `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.trim()) return`,
        `  const m = JSON.parse(line)`,
        `  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "${profile.id}", version: "1.0.0" } } })`,
        `  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_auth", modes: { currentModeId: "${profile.delegatedMode}", availableModes: [{ id: "${profile.delegatedMode}" }] }, configOptions: [] } })`,
        `  if (m.method === "session/prompt") {`,
        `    const sid = m.params.sessionId`,
        ...(extra.withThought ? [`    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } } })`] : []),
        ...(extra.withTool ? [`    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t1", kind: "read", title: "Read", status: "completed", rawInput: { path: "a.txt" }, rawOutput: { output: "ok" } } } })`] : []),
        ...chunks.map((c) => `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${JSON.stringify(c)} } } } })`),
        `    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
        `  }`,
        `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
        `})`,
      ])
      const driver = createNativeDelegationDriver({
        profile,
        cwd: dir,
        storage: hostStorage(),
        spawnEngine: async (input) => Acp.spawn({ argv: [peer], cwd: input.cwd, autoApprove: false, dialect: profile.dialect, events: input.events }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver.close())
      const prompt = [userMsg("ping")]
      return collectStream(
        (
          await driver.doStream({
            prompt,
            headers: { "x-opencode-session-id": `ses_signin_${Math.random().toString(36).slice(2)}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            providerOptions: simulatedNativeIds(profile.provider).providerOptions(prompt),
          })
        ).stream,
      )
    }

    // 1. Split across chunks on Cursor -> auth failure!
    const failed = await runScenario(cursorProfile, ["Please ", "sign in ", "to continue."])
    expect(failed.errorText).toMatch(/sign in|auth|login/i)

    // 2. Quoted advice, code block, tool turn, reasoning turn, and other vendor (Devin) -> NOT auth failure!
    expect((await runScenario(cursorProfile, ['If you see "Please sign in to continue", run grok login.'])).errorText).toBe("")
    expect((await runScenario(cursorProfile, ["```\nPlease sign in to continue\n```"])).errorText).toBe("")
    expect((await runScenario(cursorProfile, ["Please sign in to continue"], { withTool: true })).errorText).toBe("")
    expect((await runScenario(cursorProfile, ["Please sign in to continue"], { withThought: true })).errorText).toBe("")
    expect((await runScenario(devinProfile, ["Please ", "sign in ", "to continue"])).errorText).toBe("")
  })

  test("exact executable and argv per qualified cursor-agent/agent/grok tuple; grok acp and grok agent stdio never inherit each other's evidence; opaque compound model IDs round-trip unchanged", () => {
    expect(cursorProfile.launch.argv("/usr/local/bin/cursor-agent")).toEqual(["/usr/local/bin/cursor-agent", "acp"])
    expect(cursorProfile.launch.argv("/usr/local/bin/agent")).toEqual(["/usr/local/bin/agent", "acp"])
    expect(cursorProfile.launch.argv("/usr/local/bin/grok")).toEqual(["/usr/local/bin/grok", "acp"])

    const grokAcp = buildSyntheticTrustedQualification({
      harnessId: cursorProfile.id,
      dialectId: cursorProfile.dialect.id,
      version: "2026.12.10",
      executableSha256: "a".repeat(64),
      resolvedBin: "/usr/local/bin/grok",
      argv: ["/usr/local/bin/grok", "acp"],
      cwd: "/repo",
      effectiveMode: "agent",
      rules: [],
      actions: [["edit", "deny"]],
    })
    const grokStdio = buildSyntheticTrustedQualification({
      harnessId: cursorProfile.id,
      dialectId: cursorProfile.dialect.id,
      version: "2026.12.10",
      executableSha256: "a".repeat(64),
      resolvedBin: "/usr/local/bin/grok",
      argv: ["/usr/local/bin/grok", "agent", "stdio"],
      cwd: "/repo",
      effectiveMode: "agent",
      rules: [],
      actions: [["edit", "deny"]],
    })
    expect(grokAcp.receipts[0]!.launchDigest).not.toBe(grokStdio.receipts[0]!.launchDigest)
    const crossAcpOnStdio = evaluateTrustedQualification(grokAcp.verifier, {
      ...grokStdio.routeContext,
      harnessId: cursorProfile.id,
      version: "2026.12.10",
      executableSha256: "a".repeat(64),
      dependencyDigest: grokStdio.receipts[0]!.dependencyDigest,
      launchDigest: grokStdio.receipts[0]!.launchDigest,
    })
    expect(crossAcpOnStdio.denyActions).toEqual([])
    const crossStdioOnAcp = evaluateTrustedQualification(grokStdio.verifier, {
      ...grokAcp.routeContext,
      harnessId: cursorProfile.id,
      version: "2026.12.10",
      executableSha256: "a".repeat(64),
      dependencyDigest: grokAcp.receipts[0]!.dependencyDigest,
      launchDigest: grokAcp.receipts[0]!.launchDigest,
    })
    expect(crossStdioOnAcp.denyActions).toEqual([])

    const compoundId = "claude-4.5-sonnet[thinking=high,context=1m]"
    const selected = resolveModelSelection(cursorProfile, compoundId, undefined, [compoundId, "gpt-5.2[reasoning=xhigh]"])
    expect(selected).toEqual({ kind: "exact", wireModelId: compoundId })
  })

  test("Cursor mediated child ask routes through minimal subagent_update and independent load/resume/compact capability toggles send only supported operations", async () => {
    const dir = scratchDir("acp-v2-70-cursor-toggles-")
    // 1. Minimal {sessionUpdate:"subagent_update",sessionId:"child_c"} registers one card and mediated route before follow-up ask.
    const askedSessions: string[] = []
    const createdChildren: string[] = []
    const childPeer = writeScriptedPeer(join(dir, "cursor-child-ask.mjs"), [
      `import { createInterface } from "node:readline"`,
      `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
      `let pendingPromptId = null`,
      `let pendingPromptSid = null`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  if (!line.trim()) return`,
      `  const m = JSON.parse(line)`,
      `  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "cursor", version: "2026.12.10" } } })`,
      `  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_cur_p", modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] }, configOptions: [] } })`,
      `  if (m.method === "session/prompt") {`,
      `    pendingPromptId = m.id`,
      `    pendingPromptSid = m.params.sessionId`,
      `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: pendingPromptSid, update: { sessionUpdate: "subagent_update", sessionId: "child_c" } } })`,
      `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: pendingPromptSid, update: { sessionUpdate: "subagent_spawned", subagentId: "child_c", title: "Scout" } } })`,
      `    send({ jsonrpc: "2.0", id: 901, method: "session/request_permission", params: { sessionId: "child_c", toolCall: { toolCallId: "tc_c1", kind: "read", rawInput: { path: "README.md" } }, options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }] } })`,
      `    return`,
      `  }`,
      `  if (m.id === 901 && pendingPromptId !== null) {`,
      `    const selected = m.result?.outcome?.optionId ?? m.result?.outcome?.outcome ?? "none"`,
      `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: pendingPromptSid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child-perm:" + selected } } } })`,
      `    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } })`,
      `    pendingPromptId = null`,
      `    return`,
      `  }`,
      `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
      `})`,
    ])
    let childSeq = 0
    const childDriver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async (input) => Acp.spawn({ argv: [childPeer], cwd: input.cwd, autoApprove: false, dialect: cursorProfile.dialect, events: input.events }),
      sessionParentage: rootParentage,
      foreignChildren: {
        create: async (input) => {
          const id = input.id || `ses_fsub_${++childSeq}`
          createdChildren.push(id)
          return { id, parentID: input.parentID }
        },
        prompt: async () => {},
      },
      permissionBridge: {
        ask: async (input) => {
          askedSessions.push(input.sessionID)
          return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
        },
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    cleanups.push(() => childDriver.close())
    const pChild = [userMsg("spawn child and ask")]
    const rChild = await collectStream(
      (
        await childDriver.doStream({
          prompt: pChild,
          headers: { "x-opencode-session-id": "ses_cur_p", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(pChild),
        })
      ).stream,
    )
    expect(rChild.errorText).toBe("")
    expect(rChild.text).toBe("child-perm:allow_once")
    expect(createdChildren).toHaveLength(1)
    expect(askedSessions).toEqual(["ses_cur_p"])

    // 2. Toggle loadSession / resume / compact independently.
    const seenOps: string[] = []
    const storage = hostStorage()
    const mkPeer = (name: string, caps: { readonly load: boolean; readonly resume: boolean }) =>
      writeScriptedPeer(join(dir, `${name}.mjs`), [
        `import { createInterface } from "node:readline"`,
        `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.trim()) return`,
        `  const m = JSON.parse(line)`,
        `  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: ${caps.load}${caps.resume ? `, sessionCapabilities: { resume: {} }` : ""} }, agentInfo: { name: "cursor", version: "2026.12.10" } } })`,
        `  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_cur_tog", modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] }, configOptions: [] } })`,
        `  if (m.method === "session/load") return send({ jsonrpc: "2.0", id: m.id, result: { modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] }, configOptions: [] } })`,
        `  if (m.method === "session/resume") return send({ jsonrpc: "2.0", id: m.id, result: { modes: { currentModeId: "agent", availableModes: [{ id: "agent" }] }, configOptions: [] } })`,
        `  if (m.method === "session/prompt") {`,
        `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } })`,
        `    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
        `  }`,
        `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
        `})`,
      ])
    const peerNoCaps = mkPeer("cursor-no-caps", { load: false, resume: false })
    const d1 = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: dir,
      storage,
      spawnEngine: async (input) => Acp.spawn({ argv: [peerNoCaps], cwd: input.cwd, autoApprove: false, dialect: cursorProfile.dialect, events: input.events }),
      sessionParentage: rootParentage,
    })
    cleanups.push(() => d1.close())
    const p1 = [userMsg("turn 1")]
    expect((await collectStream((await d1.doStream({ prompt: p1, headers: { "x-opencode-session-id": "ses_cur_tog", [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(p1) })).stream)).errorText).toBe("")
    // Absent compaction -> explicit fallback: unsupported.
    expect(await runSyncedCompaction(d1, { sessionID: "ses_cur_tog", pendingInputs: [], timeoutMs: 1_000 })).toEqual({ kind: "fallback", reason: "unsupported" })
    await d1.close()

    // Fresh driver with load:false, resume:false MUST refuse reattach without sending session/load or session/resume.
    const d2 = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: dir,
      storage,
      spawnEngine: async (input) => {
        const client = await Acp.spawn({ argv: [peerNoCaps], cwd: input.cwd, autoApprove: false, dialect: cursorProfile.dialect, events: input.events })
        const origLoad = client.loadSession.bind(client)
        const origResume = client.resumeSession.bind(client)
        client.loadSession = (sid, c, o) => { seenOps.push("load"); return origLoad(sid, c, o) }
        client.resumeSession = (sid, c, o) => { seenOps.push("resume"); return origResume(sid, c, o) }
        return client
      },
      sessionParentage: rootParentage,
    })
    cleanups.push(() => d2.close())
    const p2 = [userMsg("turn 1"), { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] }, userMsg("turn 2")]
    const r2 = await collectStream((await d2.doStream({ prompt: p2, headers: { "x-opencode-session-id": "ses_cur_tog", [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(p2) })).stream)
    expect(r2.errorText).toContain("loadSession")
    expect(seenOps).toEqual([])
    await d2.close()

    // Fresh driver with load:false, resume:true sends ONLY session/resume, never session/load.
    const peerResumeOnly = mkPeer("cursor-resume-only", { load: false, resume: true })
    const d3 = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: dir,
      storage,
      spawnEngine: async (input) => {
        const client = await Acp.spawn({ argv: [peerResumeOnly], cwd: input.cwd, autoApprove: false, dialect: cursorProfile.dialect, events: input.events })
        const origLoad = client.loadSession.bind(client)
        const origResume = client.resumeSession.bind(client)
        client.loadSession = (sid, c, o) => { seenOps.push("load"); return origLoad(sid, c, o) }
        client.resumeSession = (sid, c, o) => { seenOps.push("resume"); return origResume(sid, c, o) }
        return client
      },
      sessionParentage: rootParentage,
    })
    cleanups.push(() => d3.close())
    const r3 = await collectStream((await d3.doStream({ prompt: p2, headers: { "x-opencode-session-id": "ses_cur_tog", [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, providerOptions: simulatedNativeIds(cursorProfile.provider).providerOptions(p2) })).stream)
    expect(r3.errorText).toBe("")
    expect(seenOps).toEqual(["resume"])
  })
})

describe("ACP-V2-70 Copilot contract regressions", () => {
  test("session lock unavailable is transient/retryable (never not-found); Authentication required without -32000 maps to auth; CLI vs language-server variants stay distinct", () => {
    const lockErr = new AcpError(-32603, "session lock unavailable for session abc", undefined, "load", githubCopilotProfile.dialect)
    expect(lockErr.retryable).toBe(true)
    expect(lockErr.failureClass).toBe("retryable")
    expect(lockErr.loadFailure).toBeUndefined()

    const missingErr = new AcpError(-32603, "Session not found: abc", undefined, "load", githubCopilotProfile.dialect)
    expect(missingErr.retryable).toBe(false)
    expect(missingErr.loadFailure).toBe("not-found")

    const authErr = new AcpError(-32603, "Authentication required to access Copilot", undefined, "prompt", githubCopilotProfile.dialect)
    expect(authErr.failureClass).toBe("auth")
    expect(authErr.retryable).toBe(false)

    expect(githubCopilotProfile.launch.variantCommand?.("cli")).toBe("copilot")
    expect(githubCopilotProfile.launch.variantCommand?.("language-server")).toBe("copilot-language-server")
    expect(githubCopilotProfile.launch.variantArgv?.("/usr/bin/npx", "cli", "/usr/bin/npx")).toEqual([
      "/usr/bin/npx",
      "-y",
      `@github/copilot@${githubCopilotProfile.launch.acpVersion}`,
      "--acp",
    ])
    expect(githubCopilotProfile.launch.variantArgv?.("/usr/bin/npx", "language-server", "/usr/bin/npx")).toEqual([
      "/usr/bin/npx",
      "-y",
      "@github/copilot-language-server@1.582.0",
      "--acp",
    ])
  })

  test("permission mediation discloses vendor persistence before durable consent, rejects always-only under once, never selects allow_always when unsaveable, and never upgrades denial", async () => {
    const dir = scratchDir("acp-v2-70-copilot-perm-")
    const askedMeta: Array<Record<string, unknown>> = []
    let nextReply: "once" | "always" | "reject" = "once"
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async () => { throw new Error("unused") },
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => {
          askedMeta.push(input.metadata)
          if (nextReply === "reject") return { kind: "decided", id: input.id, effect: "deny", source: "user" }
          return { kind: "decided", id: input.id, effect: "allow", reply: nextReply, source: "user" }
        },
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "ask" }],
      }),
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)!
    runtime.foreignToChild.setFor(undefined, "fses_cp", "ses_cp")
    runtime.actingAgents.set("ses_cp", "build")
    const abort = new AbortController()
    runtime.activeForeignTurns.setFor(undefined, "fses_cp", {
      nativeSessionID: "ses_cp",
      agent: "build",
      cwd: dir,
      turnId: 1,
      signal: abort.signal,
    })

    // 1. Always-only offer under "once" rejects/cancels (error sentinel -> no-allow-once-option).
    nextReply = "once"
    const alwaysOnly = await runtime.events.onPermission?.({
      sessionId: "fses_cp",
      toolCall: { toolCallId: "tc_1", kind: "read", rawInput: { path: "README.md" } },
      options: [{ optionId: "allow_always_1", kind: "allow_always", name: "Allow always" }],
    })
    expect(alwaysOnly).toMatchObject({ outcome: "error", reason: "no-allow-once-option" })
    // Discloses possible vendor persistence in ask metadata when allow_always is offered on a saveable gate!
    expect(typeof askedMeta[0]?.["hmoc.vendorPersistenceDisclosure"]).toBe("string")

    // 2. Denial cannot upgrade to any allow option.
    nextReply = "reject"
    const denied = await runtime.events.onPermission?.({
      sessionId: "fses_cp",
      toolCall: { toolCallId: "tc_2", kind: "read", rawInput: { path: "README.md" } },
      options: [
        { optionId: "allow_once_1", kind: "allow_once", name: "Allow once" },
        { optionId: "allow_always_1", kind: "allow_always", name: "Allow always" },
        { optionId: "reject_once_1", kind: "reject_once", name: "Reject once" },
      ],
    })
    expect(denied).toEqual({ outcome: "selected", optionId: "reject_once_1" })

    // 3. Unsaveable scope (protected anchor) NEVER selects allow_always even if user says "always".
    nextReply = "always"
    const unsaveable = await runtime.events.onPermission?.({
      sessionId: "fses_cp",
      toolCall: { toolCallId: "tc_3", kind: "read", rawInput: { path: ".env" } },
      options: [
        { optionId: "allow_once_1", kind: "allow_once", name: "Allow once" },
        { optionId: "allow_always_1", kind: "allow_always", name: "Allow always" },
      ],
    })
    expect(unsaveable).toEqual({ outcome: "selected", optionId: "allow_once_1" })
  })

  test("delayed tool.execution_start resolves only on unique scoped evidence, rejects conflicting hints, and never reopens terminal observations; absent compaction returns fallback: unsupported", async () => {
    const dir = scratchDir("acp-v2-70-copilot-hints-")
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async () => { throw new Error("unused") },
      sessionParentage: rootParentage,
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)!
    runtime.foreignToChild.setFor(undefined, "fses_cp_h", "ses_cp_h")
    recordChildLaunch(runtime, "fses_cp_h", "ag_1", "spawn_1")

    const facts1 = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      type: "tool.execution_start",
      sessionId: "fses_cp_h",
      agentId: "ag_1",
      data: { toolCallId: "tc_mcp", toolName: "custom_mcp", mcpServerName: "srv_a", mcpToolName: "tool_a" },
    })
    handleSessionFacts(runtime, facts1)
    const childScope = ownerScopeForChild("default", "fses_cp_h", "spawn_1", "ag_1")
    const rootScope = ownerScopeForRoot("default", "fses_cp_h")
    expect(readToolHint(runtime, childScope, "tc_mcp")?.mcpServer).toBe("srv_a")
    expect(readToolHint(runtime, rootScope, "tc_mcp")).toBeUndefined()

    // Conflicting delayed tool.execution_start for same toolKey invalidates the ambiguous hint (never guesses privilege).
    const factsConflict = copilotSessionEventAdapter("github.com/copilot/sessionEvent", {
      type: "tool.execution_start",
      sessionId: "fses_cp_h",
      agentId: "ag_1",
      data: { toolCallId: "tc_mcp", toolName: "other_mcp", mcpServerName: "srv_b", mcpToolName: "tool_b" },
    })
    handleSessionFacts(runtime, factsConflict)
    expect(readToolHint(runtime, childScope, "tc_mcp")).toBeUndefined()

    // Without advertised method or command, compaction returns unsupported with zero frames.
    expect(detectForeignCompactionCapability(runtime, "fses_cp_h")).toEqual({ kind: "none" })

    // Delayed tool.execution_start after a terminal tool observation NEVER reopens the terminal observation.
    const obs = createNativeObservations({
      profile: githubCopilotProfile,
      identity: { childSessionID: "ses_cp_h", foreignSessionID: "fses_cp_h", turn: 1 },
    })
    const term = obs.observe({
      toolCallId: "tc_done",
      event: "call",
      status: "completed",
      data: { kind: "read", title: "Read", status: "completed", rawInput: { path: "a.txt" }, rawOutput: { output: "ok" } },
    })
    expect(term.kind).toBe("accepted")
    const reopened = obs.observe({
      toolCallId: "tc_done",
      event: "update",
      status: "in_progress",
      data: { kind: "read", title: "Late start", status: "in_progress" },
    })
    expect(reopened.kind).toBe("ignored")
  })

  test("Copilot live session lock unavailable on reattach preserves binding without reminting, and absent compaction sends zero frames", async () => {
    const dir = scratchDir("acp-v2-70-copilot-lock-")
    const storage = hostStorage()
    const agentMode = githubCopilotProfile.delegatedMode
    let newCallsOnSecond = 0
    const mkPeer = (lockOnLoad: boolean) =>
      writeScriptedPeer(join(dir, `cp-lock-${lockOnLoad}.mjs`), [
        `import { createInterface } from "node:readline"`,
        `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
        `let loadAttempts = 0`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.trim()) return`,
        `  const m = JSON.parse(line)`,
        `  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "copilot", version: "1.0.32" } } })`,
        `  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_cp_lock_1", modes: { currentModeId: ${JSON.stringify(agentMode)}, availableModes: [{ id: ${JSON.stringify(agentMode)} }] }, configOptions: [] } })`,
        `  if (m.method === "session/load") {`,
        `    loadAttempts += 1`,
        ...(lockOnLoad
          ? [`    if (loadAttempts <= 2) return send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "session lock unavailable for fses_cp_lock_1" } })`]
          : []),
        `    return send({ jsonrpc: "2.0", id: m.id, result: { modes: { currentModeId: ${JSON.stringify(agentMode)}, availableModes: [{ id: ${JSON.stringify(agentMode)} }] }, configOptions: [] } })`,
        `  }`,
        `  if (m.method === "session/prompt") {`,
        `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } })`,
        `    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
        `  }`,
        `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
        `})`,
      ])
    const d1 = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: dir,
      storage,
      spawnEngine: async (input) => Acp.spawn({ argv: [mkPeer(false)], cwd: input.cwd, autoApprove: false, dialect: githubCopilotProfile.dialect, events: input.events }),
      sessionParentage: rootParentage,
    })
    cleanups.push(() => d1.close())
    const p1 = [userMsg("turn 1")]
    expect((await collectStream((await d1.doStream({ prompt: p1, headers: { "x-opencode-session-id": "ses_cp_lock", [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(p1) })).stream)).errorText).toBe("")
    expect(await runSyncedCompaction(d1, { sessionID: "ses_cp_lock", pendingInputs: [], timeoutMs: 1_000 })).toEqual({ kind: "fallback", reason: "unsupported" })
    const savedBefore = storage.map.get("root-bindings/ses_cp_lock")
    await d1.close()

    let virtualNow = 0
    let loadCallsOnSecond = 0
    const d2 = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: dir,
      storage,
      retryClock: { now: () => virtualNow, wait: async (ms) => { virtualNow += ms } },
      spawnEngine: async (input) => {
        const client = await Acp.spawn({ argv: [mkPeer(true)], cwd: input.cwd, autoApprove: false, dialect: githubCopilotProfile.dialect, events: input.events })
        const origNew = client.newSession.bind(client)
        const origLoad = client.loadSession.bind(client)
        client.newSession = (c, o) => { newCallsOnSecond += 1; return origNew(c, o) }
        client.loadSession = (sid, c, o) => { loadCallsOnSecond += 1; return origLoad(sid, c, o) }
        return client
      },
      sessionParentage: rootParentage,
    })
    cleanups.push(() => d2.close())
    const p2 = [userMsg("turn 1"), { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }] }, userMsg("turn 2")]
    const r2 = await collectStream((await d2.doStream({ prompt: p2, headers: { "x-opencode-session-id": "ses_cp_lock", [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(p2) })).stream)
    expect(r2.errorText).toBe("")
    expect(loadCallsOnSecond).toBe(3)
    expect(newCallsOnSecond).toBe(0)
    const afterBinding = storage.map.get("root-bindings/ses_cp_lock")
    expect(typeof afterBinding === "object" && afterBinding !== null && Reflect.get(afterBinding, "foreignSessionID")).toBe("fses_cp_lock_1")
    expect(typeof savedBefore === "object" && savedBefore !== null && Reflect.get(savedBefore, "foreignSessionID")).toBe("fses_cp_lock_1")
  })
})

describe("ACP-V2-70 Devin & Antigravity contract regressions", () => {
  test("Devin: known agent card without bound child session grants nothing; unknown child ask expires without parent approval; no native session/compact without positive method evidence", async () => {
    const dir = scratchDir("acp-v2-70-devin-")
    const asked: string[] = []
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async () => { throw new Error("unused") },
      sessionParentage: rootParentage,
      subagentAskGraceMs: 25,
      permissionBridge: {
        ask: async (input) => {
          asked.push(input.sessionID)
          return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
        },
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)!
    runtime.foreignToChild.setFor(undefined, "fses_devin_p", "ses_devin_p")
    runtime.actingAgents.set("ses_devin_p", "build")
    recordChildLaunch(runtime, "fses_devin_p", "known_card_only", "spawn_card")

    // Unknown/unbound child session expires without prompting parent or approving!
    const orphanReply = await runtime.events.onPermission?.({
      sessionId: "fses_unbound_child",
      toolCall: { toolCallId: "tc_orphan", kind: "read", rawInput: { path: "a.txt" } },
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
    })
    expect(orphanReply).toMatchObject({ outcome: "error", reason: "orphan-session" })
    expect(asked).toEqual([])

    // An authenticated matching route still asks through the host permission bridge!
    const pAbort = new AbortController()
    runtime.activeForeignTurns.setFor(undefined, "fses_devin_p", {
      nativeSessionID: "ses_devin_p",
      agent: "build",
      cwd: dir,
      turnId: 1,
      signal: pAbort.signal,
    })
    const matchedReply = await runtime.events.onPermission?.({
      sessionId: "fses_devin_p",
      toolCall: { toolCallId: "tc_matched", kind: "read", rawInput: { path: ".env" } },
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
    })
    expect(matchedReply).toEqual({ outcome: "selected", optionId: "allow_once" })
    expect(asked).toEqual(["ses_devin_p"])

    // Generic updates-only compaction capability flag does NOT qualify native session/compact!
    const updatesOnlySlot = runtime.enginePool.slotFor(undefined)
    updatesOnlySlot.session = {
      alive: true,
      client: {
        newSession: async () => ({ sessionId: "x" }),
        resumeSession: async () => ({}),
        prompt: async () => ({ kind: "dispatched" as const }),
        nextUpdate: async () => { throw new Error("unused") },
        settleTurn: async () => ({ state: "idle", stopReason: "end_turn" }),
        cancelSession: async () => {},
        setConfigOption: async () => [],
        close: async () => {},
        compactSession: async () => ({ summary: "should never run" }),
      },
      capabilities: {
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        initialized: {
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { compaction: { updatesOnly: true } },
          },
        },
      },
      close: async () => {},
    }
    expect(detectForeignCompactionCapability(runtime, "fses_devin_p")).toEqual({ kind: "none" })
  })

  test("Antigravity: direct agy acp vs managed artifacts never exchange mounts/argv, auto-update suppressed, and Linux archive-only refuses fail-closed", () => {
    const mount = antigravityProfile.accountIsolation!.mountLayout!
    expect(antigravityProfile.dialect.defaultSpawnEnv?.["AGY_CLI_DISABLE_AUTO_UPDATE"]).toBe("true")

    expect(mount.classifyBinaryVariant("/opt/homebrew/bin/agy", "darwin")).toBe("agy-cli")
    expect(mount.classifyBinaryVariant("/opt/managed/agy_acp_server.par", "darwin")).toBe("agy-par")

    const crossCliOnPar = mount.resolveMount({
      accountDir: "/tmp/acct1",
      platform: "darwin",
      resolvedBin: "/opt/homebrew/bin/agy",
      variant: "agy-cli",
      storedVariant: "agy-par",
      accountLabel: "work",
    })
    expect(crossCliOnPar.ok).toBe(false)

    const crossParOnCli = mount.resolveMount({
      accountDir: "/tmp/acct1",
      platform: "darwin",
      resolvedBin: "/opt/managed/agy_acp_server.par",
      variant: "agy-par",
      storedVariant: "agy-cli",
      accountLabel: "work",
    })
    expect(crossParOnCli.ok).toBe(false)

    const cliMount = mount.resolveMount({
      accountDir: "/tmp/acct1",
      platform: "darwin",
      resolvedBin: "/opt/homebrew/bin/agy",
      variant: "agy-cli",
      storedVariant: "agy-cli",
    })
    expect(cliMount.ok).toBe(true)
    if (cliMount.ok) {
      expect(cliMount.extraArgs).toEqual(["--gemini-dir", "/tmp/acct1", "--app-data-dir", "antigravity-acp"])
    }

    const parMount = mount.resolveMount({
      accountDir: "/tmp/acct1",
      platform: "darwin",
      resolvedBin: "/opt/managed/agy_acp_server.par",
      variant: "agy-par",
      storedVariant: "agy-par",
    })
    expect(parMount.ok).toBe(true)
    if (parMount.ok) {
      expect(parMount.env["GEMINI_HOME"]).toBe("/tmp/acct1")
      expect(parMount.env["AGY_ACP_FORCE_FILE_STORAGE"]).toBe("1")
    }

    // Linux has no managed archive fallback -> refuses fail-closed when agy is absent.
    const emptyLinuxDir = scratchDir("acp-v2-70-agy-linux-")
    expect(() =>
      prepareProfileEngine(antigravityProfile, undefined, { PATH: emptyLinuxDir, HOME: emptyLinuxDir })({
        cwd: emptyLinuxDir,
        events: {},
        osTarget: { platform: "linux", arch: "x64", homedir: emptyLinuxDir },
      }),
    ).toThrow(/agy acp|AGY_ACP_BIN/)
  })

  test("Antigravity strict effort re-read after model switch surfaces silent substitution visibly", async () => {
    const dir = scratchDir("acp-v2-70-agy-effort-")
    const peer = writeScriptedPeer(join(dir, "agy-effort-sub.mjs"), [
      `import { createInterface } from "node:readline"`,
      `const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n")`,
      `let model = "gemini-4-neon"`,
      `let effort = "high"`,
      `const opts = () => [`,
      `  { id: "model", category: "model", type: "select", currentValue: model, options: [{ value: "gemini-4-neon", name: "Neon" }, { value: "gemini-4-hydrogen", name: "Hydrogen" }] },`,
      `  { id: "thinking_level", category: "thought_level", type: "select", currentValue: effort, options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }] },`,
      `]`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  if (!line.trim()) return`,
      `  const m = JSON.parse(line)`,
      `  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "antigravity", version: "1.6.4" } } })`,
      `  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fses_agy_eff", modes: { currentModeId: "default", availableModes: [{ id: "default" }] }, configOptions: opts() } })`,
      `  if (m.method === "session/set_config_option") {`,
      `    if (m.params.configId === "model") model = m.params.value`,
      `    // Silently substitute "medium" when caller asks for "xhigh" -> driver MUST refuse visibly!`,
      `    if (m.params.configId === "thinking_level") effort = m.params.value === "xhigh" ? "medium" : m.params.value`,
      `    return send({ jsonrpc: "2.0", id: m.id, result: { configOptions: opts() } })`,
      `  }`,
      `  if (m.method === "session/prompt") {`,
      `    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } })`,
      `    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })`,
      `  }`,
      `  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, result: {} })`,
      `})`,
    ])
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async (input) => Acp.spawn({ argv: [peer], cwd: input.cwd, autoApprove: false, dialect: antigravityProfile.dialect, events: input.events }),
      sessionParentage: rootParentage,
    })
    cleanups.push(() => driver.close())
    const p1 = [userMsg("try substituted effort")]
    const r1 = await collectStream(
      (
        await driver.doStream({
          prompt: p1,
          headers: {
            "x-opencode-session-id": "ses_agy_sub",
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen#xhigh",
          },
          providerOptions: simulatedNativeIds(antigravityProfile.provider).providerOptions(p1),
        })
      ).stream,
    )
    expect(r1.errorText).toMatch(/thinking_level|xhigh|medium|substitut|confirm/i)
    expect(r1.text).toBe("")
  })
})
