import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, devinDialect, type PermissionRequestParams, type SessionUpdate } from "../src/acp"
import { prepareProfileEngine } from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile } from "../src/harness-profile"
import { createV1CanonicalClient, wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { V2TransportError } from "../src/protocol/transport-error"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { FAKE_BIN } from "./support/engine"

const FAKE = new URL("./fake-acp.ts", import.meta.url).pathname

interface Frame {
  readonly direction: "in" | "out" | "meta"
  readonly msg?: {
    readonly id?: number | string
    readonly method?: string
    readonly params?: Record<string, unknown>
    readonly result?: unknown
    readonly error?: { code: number; message: string }
  }
  readonly event?: string
}

const dirs: string[] = []
const clients: Acp[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "acp-sessions-"))
  dirs.push(dir)
  return dir
}

function readLog(path: string): Frame[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Frame)
}

function sentFrames(path: string): Frame[] {
  return readLog(path).filter((f) => f.direction === "in" && f.msg?.method !== undefined)
}

async function spawnFake(path: string, options: { scenario?: string; env?: Record<string, string>; requestTimeoutMs?: number } = {}): Promise<Acp> {
  const acp = await Acp.spawn({
    dialect: devinDialect,
    argv: [FAKE, "acp"],
    cwd: process.cwd(),
    autoApprove: false,
    requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
    env: {
      FAKE_ACP_LOG: path,
      FAKE_ACP_SCENARIO: options.scenario ?? "basic",
      ...(options.env ?? {}),
    },
  })
  clients.push(acp)
  return acp
}

afterEach(async () => {
  for (const acp of clients.splice(0)) await acp.close().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("Acp session wire scaffold (REQ-PICK-01 wire half)", () => {
  test("V2TransportError distinguishes unsupported directories from a closed v1 client before dispatch", async () => {
    const cwd = tempDir()
    const log = join(cwd, "wire.ndjson")
    const client = createV1CanonicalClient(await spawnFake(log, { scenario: "sessions" }), "devin")
    const request = { cwd, additionalDirectories: [join(cwd, "extra")] }
    const refused = async (call: Promise<unknown>, kind: "invalid-params" | "connection-closed") => {
      const error: unknown = await call.then(() => undefined, cause => cause)
      expect(error).toBeInstanceOf(V2TransportError)
      expect(error).toMatchObject({ failure: { kind }, message: `ACP v2 transport refused: ${kind}` })
    }
    try {
      await refused(client.newSession(request), "invalid-params")
      await refused(client.resumeSession({ ...request, sessionId: "prior" }), "invalid-params")
    } finally {
      await client.close()
    }
    await refused(client.newSession({ cwd }), "connection-closed")
    await refused(client.resumeSession({ cwd, sessionId: "prior" }), "connection-closed")
    const methods = sentFrames(log).map(frame => frame.msg?.method)
    expect(methods).toContain("initialize")
    expect(methods.filter(method => method?.startsWith("session/"))).toEqual([])
  })

  test("session/load sends {sessionId, cwd, mcpServers:[]} and the replay arrives tagged to the request id before the response", async () => {
    const log = join(tempDir(), "wire.ndjson")
    const acp = await spawnFake(log, { scenario: "sessions" })
    const result = await acp.loadSession("cherry-random", "/tmp/lane-cwd")

    const frames = readLog(log)
    const loadIdx = frames.findIndex((f) => f.direction === "in" && f.msg?.method === "session/load")
    expect(loadIdx).toBeGreaterThan(-1)
    const loadId = frames[loadIdx]!.msg!.id!
    expect(frames[loadIdx]!.msg!.params).toEqual({ sessionId: "cherry-random", cwd: "/tmp/lane-cwd", mcpServers: [] })

    const responseIdx = frames.findIndex((f) => f.direction === "out" && f.msg?.id === loadId)
    expect(responseIdx).toBeGreaterThan(loadIdx)

    const replayIdx = frames.findIndex(
      (f) =>
        f.direction === "out" &&
        f.msg?.method === "session/update" &&
        (f.msg.params as { sessionId?: string }).sessionId === "cherry-random",
    )
    expect(replayIdx).toBeGreaterThan(loadIdx)
    expect(replayIdx).toBeLessThan(responseIdx)

    const kinds = frames
      .slice(loadIdx, responseIdx)
      .filter((f) => f.msg?.method === "session/update")
      .map((f) => (f.msg!.params as { update: { sessionUpdate: string } }).update.sessionUpdate)
    for (const kind of ["user_message_chunk", "agent_thought_chunk", "plan", "tool_call", "agent_message_chunk", "session_info_update", "available_commands_update"]) {
      expect(kinds).toContain(kind)
    }

    expect(result).not.toHaveProperty("sessionId")
    expect(result.modes?.currentModeId).toBe("accept-edits")
    expect(result.configOptions?.map((o) => o.id)).toEqual(["mode", "model", "thought_level"])
  })

  test("a prompt double-flight on a loaded session still rejects before the wire (PROH-05)", async () => {
    const log = join(tempDir(), "wire.ndjson")
    const acp = await spawnFake(log, { scenario: "sessions", env: { FAKE_ACP_DELAY_MS: "120" } })
    await acp.loadSession("cherry-random", "/tmp/lane-cwd")
    const first = acp.prompt("cherry-random", "first")
    await expect(acp.prompt("cherry-random", "second")).rejects.toThrow(/prompt in flight/)
    await first
    const prompts = sentFrames(log).filter((f) => f.msg!.method === "session/prompt")
    expect(prompts).toHaveLength(1)
  })
})

describe("session-management wire repairs", () => {
  test("session/cancel fires only for an owned in-flight prompt — never idle, wrong-session, pre-dispatch, or twice", async () => {
    const log = join(tempDir(), "wire.ndjson")
    const acp = await spawnFake(log, { scenario: "basic", env: { FAKE_ACP_DELAY_MS: "120" } })
    const cancels = () => sentFrames(log).filter((f) => f.msg!.method === "session/cancel")
    const session = await acp.newSession(process.cwd())
    const sid = session.sessionId

    // Idle, wrong-session, pre-dispatch: no owned prompt → zero wire frames.
    await acp.cancel(sid)
    await acp.cancel("not-a-session")
    expect(cancels()).toHaveLength(0)

    // In-flight: the first cancel emits; a second during the same flight does not.
    const prompt = acp.prompt(sid, "work")
    await acp.cancel(sid)
    await acp.cancel(sid)
    await prompt.catch(() => {})
    expect(cancels()).toHaveLength(1)

    // Post-settle stays silent; the NEXT real prompt earns its own cancel.
    await acp.cancel(sid)
    expect(cancels()).toHaveLength(1)
    const next = acp.prompt(sid, "more work")
    await acp.cancel(sid)
    await next.catch(() => {})
    expect(cancels()).toHaveLength(2)
  })

  test("abort-driven cancel and a manual cancel share one wire frame", async () => {
    const log = join(tempDir(), "wire.ndjson")
    const acp = await spawnFake(log, { scenario: "basic", env: { FAKE_ACP_DELAY_MS: "120" } })
    const session = await acp.newSession(process.cwd())
    const controller = new AbortController()
    const prompt = acp.prompt(session.sessionId, "work", controller.signal)
    controller.abort()
    await acp.cancel(session.sessionId)
    await prompt.catch(() => {})
    const cancels = sentFrames(log).filter((f) => f.msg!.method === "session/cancel")
    expect(cancels).toHaveLength(1)
  })
})

const isRec = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const readInitializeClientCapabilities = (logPath: string): Readonly<Record<string, unknown>> | undefined => {
  for (const frame of readLog(logPath)) {
    if (frame.direction === "in" && frame.msg?.method === "initialize") {
      const caps = frame.msg.params?.clientCapabilities
      return isRec(caps) ? caps : undefined
    }
  }
  return undefined
}

describe("R1.1 / R1.4 / R1.6: subagents capability, compactSession, and Mode B toolCallFacts", () => {
  test("R1.1: prepareProfileEngine preserves clientCapabilities.subagents and forwards dialect init capabilities for Devin, Claude ACP, Cursor, and GitHub Copilot", async () => {
    const dir = tempDir()
    const profiles = [devinProfile, claudeAcpProfile, cursorProfile, githubCopilotProfile] as const

    for (const profile of profiles) {
      const log = join(dir, `init-subagents-${profile.id}.ndjson`)
      const prepare = prepareProfileEngine(profile, FAKE_BIN, {
        ...process.env,
        FAKE_ACP_LOG: log,
        FAKE_ACP_DIALECT: profile.id,
      })
      const prepared = prepare({
        cwd: dir,
        events: { onUpdate: () => {} },
        clientCapabilities: { plan: true, subagents: true },
      })
      expect(prepared.clientCapabilities).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        plan: true,
        subagents: true,
      })

      const acp = await prepared.spawn()
      clients.push(acp)
      expect(acp.clientCapabilities.subagents).toBe(true)

      const caps = readInitializeClientCapabilities(log)
      expect(caps?.plan).toEqual({})
      if (profile.id === "claude-acp") {
        expect(caps?.subagents).toEqual({})
        const meta = isRec(caps?._meta) ? caps._meta : undefined
        expect(meta?.["subagent-transcript"]).toBe(true)
      } else if (profile.id === "cursor") {
        expect(caps?.subagents).toEqual({})
      } else if (profile.id === "devin") {
        const meta = isRec(caps?._meta) ? caps._meta : undefined
        expect(meta?.[DEVIN_WIRE.meta.subagentSupport]).toBe(true)
      } else if (profile.id === "github-copilot") {
        const meta = isRec(caps?._meta) ? caps._meta : undefined
        const copilot = isRec(meta?.["github.com/copilot"]) ? meta["github.com/copilot"] : undefined
        expect(Array.isArray(copilot?.events)).toBe(true)
      }
    }

    // Negative control: omitting subagents (or onUpdate) omits subagents and dialect _meta from initialize.
    const omittedLog = join(dir, "init-no-subagents.ndjson")
    const withoutSubagents = prepareProfileEngine(claudeAcpProfile, FAKE_BIN, {
      ...process.env,
      FAKE_ACP_LOG: omittedLog,
      FAKE_ACP_DIALECT: "claude-acp",
    })({
      cwd: dir,
      events: { onUpdate: () => {} },
      clientCapabilities: { plan: true },
    })
    expect(withoutSubagents.clientCapabilities.subagents).toBeUndefined()
    const omittedAcp = await withoutSubagents.spawn()
    clients.push(omittedAcp)
    expect(omittedAcp.clientCapabilities.subagents).toBeUndefined()
    const omittedCaps = readInitializeClientCapabilities(omittedLog)
    expect(omittedCaps?.subagents).toBeUndefined()
    expect(omittedCaps?._meta).toBeUndefined()
  })

  test("R1.4: createV1CanonicalClient exposes compactSession when engine.compact exists and sends session/compact via FAKE_ACP_NATIVE_COMPACT", async () => {
    const dir = tempDir()
    const log = join(dir, "compact.ndjson")
    const summaryChunks: string[] = []
    const compactionUpdates: SessionUpdate[] = []

    const acp = await Acp.spawn({
      dialect: devinDialect,
      argv: [FAKE_BIN, "acp"],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5_000,
      env: {
        ...process.env,
        FAKE_ACP_LOG: log,
        FAKE_ACP_NATIVE_COMPACT: "1",
      },
      events: {
        onCompactionSummaryChunk: (_sessionId, update) => {
          if (typeof update.content?.text === "string") summaryChunks.push(update.content.text)
        },
        onCompactionUpdate: (_sessionId, update) => {
          compactionUpdates.push(update)
        },
      },
    })
    clients.push(acp)

    const session = wrapV1HarnessEngine("devin", acp)
    expect(typeof session.client.compactSession).toBe("function")
    const created = await session.client.newSession({ cwd: dir })
    await session.client.compactSession!(created.sessionId)

    const compactFrames = sentFrames(log).filter((f) => f.msg?.method === "session/compact")
    expect(compactFrames).toHaveLength(1)
    expect(compactFrames[0]?.msg?.params).toEqual({ sessionId: created.sessionId })
    expect(summaryChunks).toEqual([`Native ACP compaction summary for ${created.sessionId}.`])
    expect(compactionUpdates.some((u) => u.status === "completed")).toBe(true)

    // Negative control: engine without `compact` omits `compactSession`.
    const minimalEngine: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: "s-1" }),
      loadSession: async () => ({}),
      prompt: async () => ({ text: "", thoughts: "" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }
    const minimalClient = createV1CanonicalClient(minimalEngine, "minimal")
    expect(minimalClient.compactSession).toBeUndefined()
  })

  test("R1.6: Mode B child session/update retains toolCallFacts before permission ask and prunes on terminal status without arming session/load replays", async () => {
    const dir = tempDir()
    const agentPath = join(dir, "mode-b-agent.mjs")
    writeFileSync(
      agentPath,
      [
        'import { createInterface } from "node:readline";',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });',
        'const OPTIONS = [{ optionId: "allow-1", name: "Allow once", kind: "allow_once" }];',
        "let promptId = null;",
        "let loadId = null;",
        'let childId = "sess-child-b";',
        "let stage = 0;",
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
        '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-parent" } });',
        '  if (msg.method === "session/load" && msg.params.sessionId === "other-session") {',
        "    loadId = msg.id;",
        '    update(childId, { sessionUpdate: "tool_call", toolCallId: "concurrent-tc", kind: "execute", rawInput: { command: "echo concurrent" } });',
        '    return send({ jsonrpc: "2.0", id: "perm-concurrent", method: "session/request_permission", params: { sessionId: childId, toolCall: { toolCallId: "concurrent-tc" }, options: OPTIONS } });',
        "  }",
        '  if (msg.method === "session/load") {',
        "    const sid = msg.params.sessionId;",
        '    update(sid, { sessionUpdate: "tool_call", toolCallId: "replayed-open", kind: "execute", title: "Replayed open", rawInput: { command: "id" } });',
        '    return send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        "  }",
        '  if (msg.method === "session/prompt") {',
        '    const text = msg.params.prompt?.[0]?.text ?? "";',
        '    if (text === "check-replay") {',
        "      promptId = msg.id;",
        '      return send({ jsonrpc: "2.0", id: "perm-replay", method: "session/request_permission", params: { sessionId: msg.params.sessionId, toolCall: { toolCallId: "replayed-open" }, options: OPTIONS } });',
        "    }",
        "    promptId = msg.id;",
        "    stage = 1;",
        '    update(childId, { sessionUpdate: "tool_call", toolCallId: "child-tc-1", kind: "execute", title: "Child bash", rawInput: { command: "echo child" }, locations: [{ path: "/tmp/child.ts" }] });',
        '    return send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: childId, toolCall: { toolCallId: "child-tc-1", _meta: { probe: "mode-b" } }, options: OPTIONS } });',
        "  }",
        '  if (msg.id === "perm-1" && msg.result !== undefined && stage === 1) {',
        "    stage = 2;",
        '    update(childId, { sessionUpdate: "tool_call_update", toolCallId: "child-tc-1", status: "completed" });',
        '    return send({ jsonrpc: "2.0", id: "perm-2", method: "session/request_permission", params: { sessionId: childId, toolCall: { toolCallId: "child-tc-1", _meta: { probe: "mode-b-post-terminal" } }, options: OPTIONS } });',
        "  }",
        '  if ((msg.id === "perm-2" || msg.id === "perm-replay" || msg.id === "perm-concurrent") && msg.result !== undefined) {',
        '    if (msg.id === "perm-concurrent") return send({ jsonrpc: "2.0", id: loadId, result: {} });',
          '    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });',
        "    promptId = null;",
        "  }",
        "});",
      ].join("\n"),
    )

    const seen: PermissionRequestParams[] = []
    const acp = await Acp.spawn({
      argv: [process.execPath, agentPath],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5_000,
      dialect: devinDialect,
      events: {
        onPermission: async (params) => {
          seen.push(params)
          return { outcome: "selected", optionId: "allow-1" }
        },
      },
    })
    clients.push(acp)

    const created = await acp.newSession(dir)
    const outcome = await acp.prompt(created.sessionId, "run-mode-b")
    expect(outcome.stopReason).toBe("end_turn")
    expect(seen).toHaveLength(2)

    // 1. Mode B child ask enriched from child session/update even though childId is not in acp.prompts.
    expect(seen[0]?.sessionId).toBe("sess-child-b")
    expect(seen[0]?.toolCall).toEqual({
      toolCallId: "child-tc-1",
      _meta: { probe: "mode-b" },
      kind: "execute",
      title: "Child bash",
      rawInput: { command: "echo child" },
      locations: [{ path: "/tmp/child.ts" }],
    })

    // 2. Post-terminal ask on childId arrives bare because terminal status pruned toolCallFacts.
    expect(seen[1]?.sessionId).toBe("sess-child-b")
    expect(seen[1]?.toolCall).toEqual({
      toolCallId: "child-tc-1",
      _meta: { probe: "mode-b-post-terminal" },
    })

    // 3. Non-terminal tool_call during session/load replay must still never enrich a later live ask.
    await acp.loadSession(created.sessionId, dir)
    await acp.prompt(created.sessionId, "check-replay")
    expect(seen).toHaveLength(3)
    expect(seen[2]?.toolCall).toEqual({ toolCallId: "replayed-open" })

    // Replay exclusion is scoped to the loading session, not its entire wire.
    await acp.loadSession("other-session", dir)
    expect(seen[3]?.toolCall).toEqual({ toolCallId: "concurrent-tc", kind: "execute", rawInput: { command: "echo concurrent" } })
  })

  test("CS-SEC-04 / S7: owner-scoped subagentCompleted and clearToolCallFacts drop non-prompt Mode B toolCallFacts without wiping siblings", async () => {
    const dir = tempDir()
    const agentPath = join(dir, "mode-b-cleanup-agent.mjs")
    writeFileSync(
      agentPath,
      [
        'import { createInterface } from "node:readline";',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });',
        'const OPTIONS = [{ optionId: "allow-1", name: "Allow once", kind: "allow_once" }];',
        "let promptId = null;",
        "let stage = 0;",
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });',
        '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-parent-cleanup" } });',
        '  if (msg.method === "session/prompt") {',
        '    const text = msg.params.prompt?.[0]?.text ?? "";',
        "    promptId = msg.id;",
        '    if (text === "phase-subagent-completed") {',
        "      stage = 1;",
        '      update("sess-child-sub", { sessionUpdate: "tool_call", toolCallId: "open-sub-1", kind: "execute", title: "Open Sub Tool", rawInput: { command: "ls" } });',
        '      update("sess-child-sibling", { sessionUpdate: "tool_call", toolCallId: "open-sib-1", kind: "read", title: "Sibling Read", rawInput: { path: "sibling.ts" } });',
        `      update("sess-child-sub", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "forged" }, _meta: { ${JSON.stringify(DEVIN_WIRE.meta.subagentCompleted)}: { agentId: "sub_forged", success: true } } });`,
        '      return send({ jsonrpc: "2.0", id: "perm-sub-forged", method: "session/request_permission", params: { sessionId: "sess-child-sub", toolCall: { toolCallId: "open-sub-1", _meta: { probe: "after-forged-completed" } }, options: OPTIONS } });',
        "    }",
        '    if (text === "phase-seed-open") {',
        "      stage = 4;",
        '      update("sess-child-manual", { sessionUpdate: "tool_call", toolCallId: "open-manual-1", kind: "edit", title: "Open Edit", rawInput: { path: "a.ts" } });',
        '      return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });',
        "    }",
        '    if (text === "phase-ask-manual") {',
        "      stage = 5;",
        '      return send({ jsonrpc: "2.0", id: "perm-manual-after", method: "session/request_permission", params: { sessionId: "sess-child-manual", toolCall: { toolCallId: "open-manual-1", _meta: { probe: "after-manual-clear" } }, options: OPTIONS } });',
        "    }",
        "  }",
        '  if (msg.id === "perm-sub-forged" && msg.result !== undefined && stage === 1) {',
        "    stage = 2;",
        `    update("sess-child-sub", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" }, _meta: { ${JSON.stringify(DEVIN_WIRE.meta.subagentCompleted)}: { agentId: "sub_b_1", success: true } } });`,
        '    return send({ jsonrpc: "2.0", id: "perm-sub-after", method: "session/request_permission", params: { sessionId: "sess-child-sub", toolCall: { toolCallId: "open-sub-1", _meta: { probe: "after-subagent-completed" } }, options: OPTIONS } });',
        "  }",
        '  if (msg.id === "perm-sub-after" && msg.result !== undefined && stage === 2) {',
        "    stage = 3;",
        '    return send({ jsonrpc: "2.0", id: "perm-sib-after", method: "session/request_permission", params: { sessionId: "sess-child-sibling", toolCall: { toolCallId: "open-sib-1", _meta: { probe: "sibling-preserved" } }, options: OPTIONS } });',
        "  }",
        '  if ((msg.id === "perm-sib-after" || msg.id === "perm-manual-after") && msg.result !== undefined) {',
        '    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });',
        "    promptId = null;",
        "  }",
        "});",
      ].join("\n"),
    )

    const childOwners = new Map<string, string>([
      ["sess-child-sub", "sub_b_1"],
      ["sess-child-sibling", "sub_b_2"],
      ["sess-child-manual", "sub_manual"],
    ])
    const seen: PermissionRequestParams[] = []
    const acp = await Acp.spawn({
      argv: [process.execPath, agentPath],
      cwd: dir,
      autoApprove: false,
      requestTimeoutMs: 5_000,
      dialect: devinDialect,
      events: {
        // S7 (ACP-V2-70 / ADR-23B): Mode B child sessions resolve to their
        // registered owner partition; conflicting agent attribution fails closed.
        resolveToolOwner: (input) => {
          const ownedAgent = childOwners.get(input.sessionId)
          if (ownedAgent !== undefined) {
            if (input.subagentParent !== undefined && input.subagentParent !== ownedAgent) {
              return { kind: "ambiguous", reason: "conflicting-subagent-owner" }
            }
            return { kind: "owner", ownerKey: JSON.stringify(["default", "sess-parent-cleanup", ownedAgent, ownedAgent]) }
          }
          return { kind: "owner", ownerKey: JSON.stringify(["default", input.sessionId, "root", null]) }
        },
        onPermission: async (params) => {
          seen.push(params)
          return { outcome: "selected", optionId: "allow-1" }
        },
      },
    })
    clients.push(acp)

    const created = await acp.newSession(dir)
    await acp.prompt(created.sessionId, "phase-subagent-completed")
    expect(seen).toHaveLength(3)
    // Conflicting subagentCompleted ("sub_forged") must not clear sub_b_1's facts.
    expect(seen[0]?.toolCall).toEqual({
      toolCallId: "open-sub-1",
      _meta: { probe: "after-forged-completed" },
      kind: "execute",
      title: "Open Sub Tool",
      rawInput: { command: "ls" },
    })
    // Matching owned subagentCompleted ("sub_b_1") clears sub_b_1's Mode B facts.
    expect(seen[1]?.toolCall).toEqual({
      toolCallId: "open-sub-1",
      _meta: { probe: "after-subagent-completed" },
    })
    // Sibling Mode B child facts survive sub_b_1's completion untouched.
    expect(seen[2]?.toolCall).toEqual({
      toolCallId: "open-sib-1",
      _meta: { probe: "sibling-preserved" },
      kind: "read",
      title: "Sibling Read",
      rawInput: { path: "sibling.ts" },
    })

    await acp.prompt(created.sessionId, "phase-seed-open")
    acp.clearToolCallFacts("sess-child-manual")
    await acp.prompt(created.sessionId, "phase-ask-manual")
    expect(seen).toHaveLength(4)
    expect(seen[3]?.toolCall).toEqual({
      toolCallId: "open-manual-1",
      _meta: { probe: "after-manual-clear" },
    })
  })
})
