// RED contract (Devin 3000.11.205 wire witness, .audit/2026-10-26-candidate-check/
// hmperm-write-findings.log): a `session/request_permission` toolCall may carry
// only {toolCallId, _meta} — no kind/title/rawInput. The SAME toolCallId appears
// earlier in `tool_call`/`tool_call_update` session/update notifications with the
// real kind ("execute"), title, rawInput, locations and content. The client must enrich a
// bare ask from facts it observed on THIS session during the CURRENT active
// prompt only: explicit wire fields always win, a never-observed id stays bare,
// ids never cross sessions, entries cached on a settled/cancelled prompt or a
// session/load replay never enrich, a post-terminal (completed) ask stays bare,
// and a missing kind is never guessed from the title.
import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, devinDialect, toolBlocks, type PermissionRequestParams } from "../src/acp"

const dirs: string[] = []
const clients: Acp[] = []

// One scripted agent serves every case; the prompt text drives it.
// Directives, `|`-separated:
//   call <id> <jsonUpdate>     emit session/update tool_call {toolCallId, ...json}
//   upd  <id> <jsonUpdate>     emit session/update tool_call_update {toolCallId, ...json}
//   ask  <permId> <id>         request_permission, toolCall = {toolCallId, _meta:{probe:"ctx"}}
//   askwire <permId> <id> <json>  request_permission, toolCall = {toolCallId, _meta:{...}, ...json}
//   hold                        keep the prompt open until the ask reply or a cancel
// Absent a pending ask/hold the prompt settles end_turn immediately; an ask reply
// settles it end_turn after emitting the real wire's failed tool_call_update.
const AGENT = `import { createInterface } from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const update = (sessionId, update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
const OPTIONS = [
  { optionId: "allow-1", name: "Allow once", kind: "allow_once" },
  { optionId: "rej-1", name: "Reject", kind: "reject_once" },
];
let newSeq = 0;
let promptId;
let promptSession;
let permId;
let permCall;
const settle = (stopReason) => {
  if (promptId === undefined) return;
  send({ jsonrpc: "2.0", id: promptId, result: { stopReason } });
  promptId = undefined;
  promptSession = undefined;
};
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.id === permId && msg.result !== undefined) {
    const call = permCall;
    permId = undefined;
    permCall = undefined;
    if (call !== undefined) update(promptSession, { sessionUpdate: "tool_call_update", toolCallId: call, status: "failed" });
    settle("end_turn");
    return;
  }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + ++newSeq } });
  if (msg.method === "session/load") {
    const sid = msg.params.sessionId;
    update(sid, { sessionUpdate: "tool_call", toolCallId: "exec:7#replayed", title: "Ran ls", kind: "execute", rawInput: { command: "ls" } });
    update(sid, { sessionUpdate: "tool_call_update", toolCallId: "exec:7#replayed", status: "completed" });
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/cancel") return settle("cancelled");
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    promptSession = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    let asked = false;
    let held = false;
    for (const segment of text.split(" | ")) {
      const sp = segment.indexOf(" ");
      const op = sp === -1 ? segment : segment.slice(0, sp);
      const rest = sp === -1 ? "" : segment.slice(sp + 1);
      if (op === "call" || op === "upd") {
        const gap = rest.indexOf(" ");
        const id = gap === -1 ? rest : rest.slice(0, gap);
        const extra = gap === -1 ? {} : JSON.parse(rest.slice(gap + 1));
        update(promptSession, { sessionUpdate: op === "call" ? "tool_call" : "tool_call_update", toolCallId: id, ...extra });
        continue;
      }
      if (op === "ask" || op === "askwire") {
        const gap = rest.indexOf(" ");
        const head = gap === -1 ? rest : rest.slice(0, gap);
        const tail = gap === -1 ? "" : rest.slice(gap + 1);
        const gap2 = tail.indexOf(" ");
        const id = gap2 === -1 ? tail : tail.slice(0, gap2);
        const extra = op === "askwire" && gap2 !== -1 ? JSON.parse(tail.slice(gap2 + 1)) : {};
        permId = head;
        permCall = id;
        asked = true;
        send({
          jsonrpc: "2.0",
          id: head,
          method: "session/request_permission",
          params: {
            sessionId: promptSession,
            toolCall: { toolCallId: id, _meta: { probe: "ctx" }, ...extra },
            options: OPTIONS,
          },
        });
        continue;
      }
      if (op === "hold") held = true;
    }
    if (!asked && !held) settle("end_turn");
    return;
  }
});
`

const writeAgent = (dir: string): string => {
  const path = join(dir, "context-agent.mjs")
  appendFileSync(path, AGENT)
  return path
}

const spawnAgent = async (events?: Parameters<typeof Acp.spawn>[0]["events"]): Promise<Acp> => {
  const dir = mkdtempSync(join(tmpdir(), "acp-perm-ctx-"))
  dirs.push(dir)
  const acp = await Acp.spawn({
    argv: [process.execPath, writeAgent(dir)],
    cwd: process.cwd(),
    autoApprove: false,
    requestTimeoutMs: 5_000,
    dialect: devinDialect,
    events,
  })
  clients.push(acp)
  return acp
}

// Collect every ask the client hands the consumer; resolves selected allow_once
// so the scripted turn can complete.
const captureAsks = () => {
  const seen: PermissionRequestParams[] = []
  return {
    seen,
    events: {
      onPermission: async (params: PermissionRequestParams) => {
        seen.push(params)
        return { outcome: "selected", optionId: "allow-1" }
      },
    },
  }
}

afterEach(async () => {
  for (const acp of clients.splice(0)) await acp.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("permission ask toolCall context (Devin bare-ask wire shape)", () => {
  test("a bare ask inherits kind/title/rawInput/locations from the observed tool_call on the same session", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    const outcome = await acp.prompt(
      session.sessionId,
      `call exec:0#a {"kind":"execute","title":"Ran printf","rawInput":{"command":"printf hi"},"locations":[{"path":"/abs/a.ts"}]}` +
        ` | upd exec:0#a {"status":"in_progress"} | ask perm-1 exec:0#a | hold`,
    )
    expect(outcome.stopReason).toBe("end_turn")
    expect(seen).toHaveLength(1)
    expect(seen[0]?.sessionId).toBe(session.sessionId)
    expect(seen[0]?.toolCall).toEqual({
      toolCallId: "exec:0#a",
      _meta: { probe: "ctx" },
      kind: "execute",
      title: "Ran printf",
      rawInput: { command: "printf hi" },
      locations: [{ path: "/abs/a.ts" }],
    })
  })

  test("facts a tool_call_update carries enrich the ask — the create frame is not required", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:1#b {"status":"pending"} | upd exec:1#b {"kind":"execute","title":"Ran ls","rawInput":{"command":"ls"},"status":"in_progress"} | ask perm-2 exec:1#b | hold`,
    )
    expect(seen[0]?.toolCall?.kind).toBe("execute")
    expect(seen[0]?.toolCall?.title).toBe("Ran ls")
    expect(seen[0]?.toolCall?.rawInput).toEqual({ command: "ls" })
  })

  test("explicit wire fields win over cached facts per field; absent fields still fill", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:2#c {"kind":"execute","title":"Ran printf","rawInput":{"command":"printf hi"},"locations":[{"path":"/abs/c.ts"}]}` +
        ` | askwire perm-3 exec:2#c {"kind":"fetch","rawInput":{"url":"https://example.test"}} | hold`,
    )
    expect(seen[0]?.toolCall?.kind).toBe("fetch")
    expect(seen[0]?.toolCall?.rawInput).toEqual({ url: "https://example.test" })
    expect(seen[0]?.toolCall?.title).toBe("Ran printf")
    expect(seen[0]?.toolCall?.locations).toEqual([{ path: "/abs/c.ts" }])
  })

  test("a never-observed toolCallId stays exactly what the wire sent", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(session.sessionId, `ask perm-4 exec:9#unseen | hold`)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolCall).toEqual({ toolCallId: "exec:9#unseen", _meta: { probe: "ctx" } })
    expect(Object.hasOwn(seen[0]?.toolCall ?? {}, "content")).toBe(false)
  })

  test("toolCall facts never cross sessions — the same id on a second session stays bare", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const first = await acp.newSession(process.cwd())
    const second = await acp.newSession(process.cwd())
    await acp.prompt(
      first.sessionId,
      `call exec:0#shared {"kind":"execute","title":"Ran printf","rawInput":{"command":"printf hi"},"content":[{"type":"diff","path":"/shared/a.ts","newText":"a"}]} | ask perm-5 exec:0#shared | hold`,
    )
    expect(seen[0]?.toolCall?.kind).toBe("execute")
    expect(seen[0]?.toolCall?.content).toEqual([{ type: "diff", path: "/shared/a.ts", newText: "a" }])
    await acp.prompt(second.sessionId, `ask perm-6 exec:0#shared | hold`)
    expect(seen).toHaveLength(2)
    expect(seen[1]?.sessionId).toBe(second.sessionId)
    expect(seen[1]?.toolCall).toEqual({ toolCallId: "exec:0#shared", _meta: { probe: "ctx" } })
    expect(Object.hasOwn(seen[1]?.toolCall ?? {}, "content")).toBe(false)
  })

  test("an id observed on a settled prompt does not enrich the next prompt's ask", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:3#done {"kind":"execute","title":"Ran printf","rawInput":{"command":"printf hi"}} | ask perm-7 exec:3#done | hold`,
    )
    expect(seen[0]?.toolCall?.kind).toBe("execute")
    await acp.prompt(session.sessionId, `ask perm-8 exec:3#done | hold`)
    expect(seen).toHaveLength(2)
    expect(seen[1]?.toolCall).toEqual({ toolCallId: "exec:3#done", _meta: { probe: "ctx" } })
  })

  test("a cancelled prompt releases its cached facts — the re-asked id stays bare", async () => {
    const { seen, events } = captureAsks()
    let callSeen = false
    const acp = await spawnAgent({
      ...events,
      onUpdate: (_sessionId, update) => {
        if (update.toolCallId === "exec:4#cancel" && update.status === "in_progress") callSeen = true
      },
    })
    const session = await acp.newSession(process.cwd())
    const cancelled = acp.prompt(
      session.sessionId,
      `call exec:4#cancel {"kind":"execute","title":"Ran rm","rawInput":{"command":"rm -rf x"}} | upd exec:4#cancel {"status":"in_progress"} | hold`,
    )
    while (!callSeen) await Bun.sleep(5)
    await acp.cancel(session.sessionId)
    expect((await cancelled).stopReason).toBe("cancelled")
    await acp.prompt(session.sessionId, `ask perm-9 exec:4#cancel | hold`)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolCall).toEqual({ toolCallId: "exec:4#cancel", _meta: { probe: "ctx" } })
  })

  test("tool_call facts streamed by a session/load replay never arm a later live ask", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.loadSession(session.sessionId, process.cwd())
    await acp.prompt(session.sessionId, `ask perm-10 exec:7#replayed | hold`)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolCall).toEqual({ toolCallId: "exec:7#replayed", _meta: { probe: "ctx" } })
  })

  test("an ask that lands after the call's terminal update stays bare", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:5#late {"kind":"execute","title":"Ran printf","rawInput":{"command":"printf hi"}}` +
        ` | upd exec:5#late {"status":"completed"} | ask perm-11 exec:5#late | hold`,
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolCall).toEqual({ toolCallId: "exec:5#late", _meta: { probe: "ctx" } })
  })

  test("a missing kind is never guessed from the title", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:6#vague {"title":"Ran printf","status":"pending","rawInput":{"command":"printf hi"}} | ask perm-12 exec:6#vague | hold`,
    )
    expect(seen[0]?.toolCall?.title).toBe("Ran printf")
    expect(seen[0]?.toolCall?.kind).toBeUndefined()
  })

  test("a bare ask inherits the observed tool_call content blocks on the same session (MH-68)", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:8#diff {"kind":"edit","title":"Edit /outside/x.ts","content":[{"type":"diff","path":"/outside/x.ts","newText":"export const x = 1"}]} | ask perm-13 exec:8#diff | hold`,
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolCall?.kind).toBe("edit")
    expect(seen[0]?.toolCall?.content).toEqual([{ type: "diff", path: "/outside/x.ts", newText: "export const x = 1" }])
  })

  test("explicit wire content wins over the observed content", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:8#wire {"kind":"edit","content":[{"type":"diff","path":"/a.ts","newText":"a"}]}` +
        ` | askwire perm-14 exec:8#wire {"content":[{"type":"diff","path":"/b.ts","newText":"b"}]} | hold`,
    )
    expect(seen[0]?.toolCall?.content).toEqual([{ type: "diff", path: "/b.ts", newText: "b" }])
  })

  test("a later tool_call_update replaces the observed content array", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:8#swap {"content":[{"type":"diff","path":"/a.ts","newText":"a"}]}` +
        ` | upd exec:8#swap {"content":[{"type":"diff","path":"/b.ts","newText":"b"}]} | ask perm-15 exec:8#swap | hold`,
    )
    expect(seen[0]?.toolCall?.content).toEqual([{ type: "diff", path: "/b.ts", newText: "b" }])
  })

  test("an update that omits content preserves the observed array", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:8#keep {"content":[{"type":"diff","path":"/a.ts","newText":"a"}]}` +
        ` | upd exec:8#keep {"status":"in_progress"} | ask perm-16 exec:8#keep | hold`,
    )
    expect(seen[0]?.toolCall?.content).toEqual([{ type: "diff", path: "/a.ts", newText: "a" }])
  })

  test("an empty content array clears the observed array", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:8#empty {"content":[{"type":"diff","path":"/a.ts","newText":"a"}]}` +
        ` | upd exec:8#empty {"content":[]} | ask perm-17 exec:8#empty | hold`,
    )
    expect(seen[0]?.toolCall?.content).toEqual([])
  })

  test("a null content update clears the observed content to null", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:8#null {"content":[{"type":"diff","path":"/a.ts","newText":"a"}]}` +
        ` | upd exec:8#null {"content":null} | ask perm-18 exec:8#null | hold`,
    )
    expect(seen[0]?.toolCall?.content).toBeNull()
  })

  test("unknown content block kinds round-trip verbatim and parse to no block", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:8#alien {"content":[{"type":"mystery","blob":{"a":1}}]} | ask perm-19 exec:8#alien | hold`,
    )
    expect(seen[0]?.toolCall?.content).toEqual([{ type: "mystery", blob: { a: 1 } }])
    expect(toolBlocks(seen[0]?.toolCall)).toEqual([])
  })

  test("content cached under one toolCallId never enriches a different id on the same session", async () => {
    const { seen, events } = captureAsks()
    const acp = await spawnAgent(events)
    const session = await acp.newSession(process.cwd())
    await acp.prompt(
      session.sessionId,
      `call exec:8#has {"kind":"execute","content":[{"type":"diff","path":"/a.ts","newText":"a"}]}` +
        ` | call exec:8#none {"kind":"fetch"} | ask perm-20 exec:8#none | hold`,
    )
    expect(seen).toHaveLength(1)
    expect(seen[0]?.toolCall?.kind).toBe("fetch")
    expect(Object.hasOwn(seen[0]?.toolCall ?? {}, "content")).toBe(false)
  })
})
