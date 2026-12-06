import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, devinDialect, type PermissionRequestParams, type SessionUpdate } from "../src/acp"
import { platformOfTarget, SUPPORTED_TARGETS } from "../src/cross-os-platform"
import { prepareProfileEngine } from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile } from "../src/harness-profile"
import { createV1CanonicalClient, wrapV1HarnessEngine } from "../src/harnesses/v1-session"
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

// A generated replay transcript drives session/list rounds the scripted fake
// cannot (it is hardcoded to two pages): each "send" line opens a method-keyed
// round consumed in file order, and the paired "recv" line is its verbatim
// response (fake-acp.ts loadReplay/replayRound).
const writeListTranscript = (path: string, pages: ReadonlyArray<{ rows: Record<string, unknown>[]; nextCursor?: string }>): void => {
  const lines: string[] = []
  pages.forEach((page, i) => {
    const cursor = i === 0 ? {} : { cursor: `pg-${i + 1}` }
    lines.push(JSON.stringify({ direction: "send", msg: { jsonrpc: "2.0", id: i + 1, method: "session/list", params: cursor } }))
    const result: Record<string, unknown> = { sessions: page.rows }
    if (page.nextCursor !== undefined) result.nextCursor = page.nextCursor
    lines.push(JSON.stringify({ direction: "recv", msg: { jsonrpc: "2.0", id: i + 1, result } }))
  })
  writeFileSync(path, `${lines.join("\n")}\n`)
}

const pageRow = (id: string): Record<string, unknown> => ({
  sessionId: id,
  title: id,
  cwd: "/w",
  updatedAt: "2026-10-01T00:00:00+00:00",
})

afterEach(async () => {
  for (const acp of clients.splice(0)) await acp.close().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("Acp session wire scaffold (REQ-PICK-01 wire half)", () => {
  test("session/list follows nextCursor to the terminal page — unioned descriptors, no _meta survives", async () => {
    const log = join(tempDir(), "wire.ndjson")
    const acp = await spawnFake(log, { scenario: "sessions" })
    const result = await acp.listSessions()

    // The fake serves two finite pages: a bare-{} first request, then one
    // cursor follow — the walk terminates when page two carries no cursor.
    const listFrames = sentFrames(log).filter((f) => f.msg!.method === "session/list")
    expect(listFrames).toHaveLength(2)
    expect(listFrames[0]!.msg!.params).toEqual({})
    expect(listFrames[1]!.msg!.params).toEqual({ cursor: "cursor-page-2" })

    expect(result.sessions.length).toBe(6)
    for (const descriptor of result.sessions) {
      expect("_meta" in descriptor).toBe(false)
      expect(typeof descriptor.sessionId).toBe("string")
      expect(descriptor.sessionId.length).toBeGreaterThan(0)
    }
    // Page two carried no cursor — nothing unfollowed remains.
    expect(result.nextCursor).toBeUndefined()
    // Rows from both halves of the scripted list made the union.
    const ids = result.sessions.map((d) => d.sessionId)
    expect(ids).toContain("repeated-plane")
    expect(ids).toContain("warped-sundial")
  })

  test("a server echoing an already-offered cursor rejects the walk — no third request", async () => {
    const log = join(tempDir(), "wire.ndjson")
    const acp = await spawnFake(log, { scenario: "sessions", env: { FAKE_ACP_LIST_LOOP: "1" } })
    // A cyclic cursor is a protocol violation, not a partial success: the
    // walk fails visibly instead of returning six rows as if complete.
    await expect(acp.listSessions()).rejects.toThrow(/cursor/)
    const listFrames = sentFrames(log).filter((f) => f.msg!.method === "session/list")
    expect(listFrames).toHaveLength(2)
  })

  test("descriptor translation: empty title stays empty, missing cwd undefined, unparsable updatedAt raw, lock fields typed (E21/E22)", async () => {
    const log = join(tempDir(), "wire.ndjson")
    const acp = await spawnFake(log, { scenario: "sessions" })
    const result = await acp.listSessions()
    const byId = new Map(result.sessions.map((d) => [d.sessionId, d]))

    const emptyTitle = byId.get("quiet-badger")
    expect(emptyTitle?.title).toBe("")

    const noCwd = byId.get("homeless-fern")
    expect(noCwd?.cwd).toBeUndefined()
    expect(noCwd?.requestingTabId).toBe("new-1790806213192-t6i9eofix")

    const mangledClock = byId.get("warped-sundial")
    expect(mangledClock?.updatedAt).toBe("not-a-timestamp")

    const locked = byId.get("repeated-plane")
    expect(locked?.isLocked).toBe(true)
    expect(locked?.lockHolderPid).toBe(95393)
    expect(locked?.createdAt).toBe("2026-09-30T16:19:10.000Z")

    const unlocked = byId.get("cherry-random")
    expect(unlocked?.isLocked).toBe(false)
    expect(unlocked?.lockHolderPid).toBeUndefined()
  })

  test("FAKE_ACP_SESSIONS file overrides the scripted page", async () => {
    const dir = tempDir()
    const log = join(dir, "wire.ndjson")
    const page = join(dir, "sessions.json")
    writeFileSync(
      page,
      JSON.stringify([
        { sessionId: "env-driven", cwd: "/tmp/env", title: "From the env file", updatedAt: "2026-10-02T00:00:00+00:00" },
      ]),
    )
    const acp = await spawnFake(log, { scenario: "sessions", env: { FAKE_ACP_SESSIONS: page } })
    const result = await acp.listSessions()
    expect(result.sessions.map((d) => d.sessionId)).toEqual(["env-driven"])
    expect(result.sessions[0]!.isLocked).toBe(false)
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
  test("session/list follows every genuine page — 12 pages unioned in wire order, no cap", async () => {
    const dir = tempDir()
    const log = join(dir, "wire.ndjson")
    const transcript = join(dir, "replay.ndjson")
    writeListTranscript(
      transcript,
      Array.from({ length: 12 }, (_, i) => ({
        rows: [pageRow(`sess-p${i + 1}`)],
        nextCursor: i < 11 ? `pg-${i + 2}` : undefined,
      })),
    )
    const acp = await spawnFake(log, { scenario: `replay:${transcript}` })
    const result = await acp.listSessions()

    // Independently expected: all twelve real ids in wire order.
    expect(result.sessions.map((d) => d.sessionId)).toEqual(
      Array.from({ length: 12 }, (_, i) => `sess-p${i + 1}`),
    )
    expect(result.nextCursor).toBeUndefined()
    const listFrames = sentFrames(log).filter((f) => f.msg!.method === "session/list")
    expect(listFrames).toHaveLength(12)
    expect(listFrames.map((f) => f.msg!.params)).toEqual(
      [{}, ...Array.from({ length: 11 }, (_, i) => ({ cursor: `pg-${i + 2}` }))],
    )
  })

  test("an empty intermediate page carrying a cursor still follows it", async () => {
    const dir = tempDir()
    const log = join(dir, "wire.ndjson")
    const transcript = join(dir, "replay.ndjson")
    writeListTranscript(transcript, [
      { rows: [pageRow("early-a"), pageRow("early-b")], nextCursor: "pg-2" },
      { rows: [], nextCursor: "pg-3" },
      { rows: [pageRow("late-c")] },
    ])
    const acp = await spawnFake(log, { scenario: `replay:${transcript}` })
    const result = await acp.listSessions()
    expect(result.sessions.map((d) => d.sessionId)).toEqual(["early-a", "early-b", "late-c"])
  })

  test("the whole page walk shares one requestTimeoutMs budget — slow pages exhaust it", async () => {
    const log = join(tempDir(), "wire.ndjson")
    const acp = await spawnFake(log, {
      scenario: "sessions",
      requestTimeoutMs: 400,
      env: { FAKE_ACP_LIST_DELAY_MS: "300" },
    })
    // Page one lands at ~300 ms of the 400 ms budget; page two's remaining
    // ~100 ms slice cannot cover another 300 ms delay — the walk rejects with
    // the same deadline error rather than granting each page a fresh budget.
    await expect(acp.listSessions()).rejects.toThrow("devin acp timed out on session/list")
  })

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

describe("MH-52 cwd-scoped session/list (decision 134)", () => {
  // CS-TEST-02: the scoped public seam runs on every supported target
  // tuple's cwd spellings — the shared lexical primitive is
  // target-invariant, so these are honest fixture spellings of ONE
  // semantics (POSIX rooted vs win32 drive-letter), NOT per-OS runtime
  // evidence for each target.
  for (const target of SUPPORTED_TARGETS) {
    const win = platformOfTarget(target) === "win32"
    const workspace = win ? "C:/work/lane-workspace" : "/work/lane-workspace"
    const foreign = win ? "D:/srv/other" : "/srv/other"
    const row = (id: string, cwd?: string): Record<string, unknown> => ({
      sessionId: id,
      title: id,
      ...(cwd === undefined ? {} : { cwd }),
      updatedAt: "2026-10-01T00:00:00+00:00",
    })

    test(`${target}: a scoped call sends its cwd on every wire page and keeps only rows that prove the workspace`, async () => {
      const dir = tempDir()
      const log = join(dir, "wire.ndjson")
      const transcript = join(dir, "replay.ndjson")
      // The fake ignores params on the served page — a vendor that honors
      // no wire scope still has every out-of-scope row dropped client-side.
      writeListTranscript(transcript, [
        { rows: [row("in-scope-a", workspace), row("foreign", foreign), row("cwd-less")], nextCursor: "pg-2" },
        { rows: [row("vendor-token", "proj-8823"), row("sibling", `${workspace}-sibling`), row("in-scope-b", `${workspace}/`)], nextCursor: "pg-3" },
        // win32 leg: the backslash spelling names the same directory after
        // lexical separator/case folding, while the `..` row stays
        // under-inclusive.
        { rows: [row("dotdot", `${workspace}/x/..`), ...(win ? [row("backslash", "C:\\work\\lane-workspace")] : [])] },
      ])
      const acp = await spawnFake(log, { scenario: `replay:${transcript}` })

      const scoped = await acp.listSessions(workspace)
      // Fail-closed per page through the shared lexical primitive: exact and
      // trailing-slash spellings prove the workspace; foreign, cwd-less,
      // vendor-token, sibling, `..` and foreign-drive spellings never do.
      // Survivors keep their recorded cwd verbatim.
      expect(scoped.sessions.map((d) => [d.sessionId, d.cwd])).toEqual([
        ["in-scope-a", workspace],
        ["in-scope-b", `${workspace}/`],
        ...(win ? [["backslash", "C:\\work\\lane-workspace"]] : []),
      ])
      const scopedCalls = sentFrames(log).filter((f) => f.msg!.method === "session/list")
      expect(scopedCalls.map((f) => f.msg!.params)).toEqual([
        { cwd: workspace },
        { cwd: workspace, cursor: "pg-2" },
        { cwd: workspace, cursor: "pg-3" },
      ])

      // Control leg — the same store under a cwd-less call stays the
      // unscoped verbatim walk the Devin picker's Other-workspaces section
      // needs: no cwd param, every row preserved (also the
      // served-but-dropped proof — the rejected rows really were on the
      // wire). A fresh client replays the same transcript (method-keyed
      // rounds are consumed once per spawn).
      const unscopedClient = await spawnFake(log, { scenario: `replay:${transcript}` })
      const unscoped = await unscopedClient.listSessions()
      expect(unscoped.sessions.map((d) => d.sessionId)).toEqual([
        "in-scope-a",
        "foreign",
        "cwd-less",
        "vendor-token",
        "sibling",
        "in-scope-b",
        "dotdot",
        ...(win ? ["backslash"] : []),
      ])
      const allCalls = sentFrames(log).filter((f) => f.msg!.method === "session/list")
      expect(allCalls.slice(3).map((f) => f.msg!.params)).toEqual([{}, { cursor: "pg-2" }, { cursor: "pg-3" }])
    })

    test(`${target}: a filtered foreign row never reserves its sessionId — the in-scope same-id descriptor still lands`, async () => {
      const dir = tempDir()
      const log = join(dir, "wire.ndjson")
      const transcript = join(dir, "replay.ndjson")
      writeListTranscript(transcript, [
        { rows: [{ sessionId: "dup", title: "foreign dup", cwd: foreign, updatedAt: "2026-10-01T00:00:00+00:00" }], nextCursor: "pg-2" },
        { rows: [{ sessionId: "dup", title: "workspace dup", cwd: workspace, updatedAt: "2026-10-02T00:00:00+00:00" }] },
      ])
      const acp = await spawnFake(log, { scenario: `replay:${transcript}` })

      const scoped = await acp.listSessions(workspace)
      expect(scoped.sessions.map((d) => [d.sessionId, d.cwd])).toEqual([["dup", workspace]])

      // Control: unscoped, the same store dedupes first-in-wire-order —
      // the foreign descriptor would have owned the id had the scope
      // filter run after dedupe instead of before it.
      const unscopedClient = await spawnFake(log, { scenario: `replay:${transcript}` })
      const unscoped = await unscopedClient.listSessions()
      expect(unscoped.sessions.map((d) => [d.sessionId, d.cwd])).toEqual([["dup", foreign]])
    })
  }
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
      listSessions: async () => ({ sessions: [] }),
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

  test("CS-SEC-04: subagentCompleted notification and clearToolCallFacts drop non-prompt Mode B toolCallFacts", async () => {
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
        `      update("sess-child-sub", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" }, _meta: { ${JSON.stringify(DEVIN_WIRE.meta.subagentCompleted)}: { agentId: "sub_b_1", success: true } } });`,
        '      return send({ jsonrpc: "2.0", id: "perm-sub-after", method: "session/request_permission", params: { sessionId: "sess-child-sub", toolCall: { toolCallId: "open-sub-1", _meta: { probe: "after-subagent-completed" } }, options: OPTIONS } });',
        "    }",
        '    if (text === "phase-seed-open") {',
        "      stage = 2;",
        '      update("sess-child-manual", { sessionUpdate: "tool_call", toolCallId: "open-manual-1", kind: "edit", title: "Open Edit", rawInput: { path: "a.ts" } });',
        '      return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });',
        "    }",
        '    if (text === "phase-ask-manual") {',
        "      stage = 3;",
        '      return send({ jsonrpc: "2.0", id: "perm-manual-after", method: "session/request_permission", params: { sessionId: "sess-child-manual", toolCall: { toolCallId: "open-manual-1", _meta: { probe: "after-manual-clear" } }, options: OPTIONS } });',
        "    }",
        "  }",
        '  if ((msg.id === "perm-sub-after" || msg.id === "perm-manual-after") && msg.result !== undefined) {',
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
    await acp.prompt(created.sessionId, "phase-subagent-completed")
    expect(seen[0]?.toolCall).toEqual({
      toolCallId: "open-sub-1",
      _meta: { probe: "after-subagent-completed" },
    })

    await acp.prompt(created.sessionId, "phase-seed-open")
    acp.clearToolCallFacts("sess-child-manual")
    await acp.prompt(created.sessionId, "phase-ask-manual")
    expect(seen[1]?.toolCall).toEqual({
      toolCallId: "open-manual-1",
      _meta: { probe: "after-manual-clear" },
    })
  })
})
