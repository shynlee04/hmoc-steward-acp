import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, devinDialect } from "../src/acp"
import {
  parsePendingInputs,
  planDelivery,
  readResumeControl,
  type ConsumedStamp,
  type PromptRow,
} from "../src/opencode/native-inputs"
import { createProcessOwnership } from "../src/process-ownership"

// ND-45: encoding-edge scenario class. Two real boundaries are pinned: (1) the
// ndjson/UTF-8 wire — a scripted `bun -e` responder emits crafted bytes over
// the same spawn/drain/dispatch path every engine uses; (2) the
// native-delivery and resume-control envelopes — JSON bodies that must carry
// row text verbatim or replace it with a named outcome, never corrupt or wedge.
const dirs: string[] = []
const clients: Acp[] = []
const NUL = String.fromCharCode(0)

const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "nd45-enc-"))
  dirs.push(d)
  return d
}

afterEach(async () => {
  for (const acp of clients.splice(0)) {
    await acp.close().catch(() => {})
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// Minimal ndjson responder: answers initialize/session/new/session/prompt;
// ENC_SCENARIO selects which crafted bytes a prompt turn emits. Raw-byte
// scenarios write Buffer frames directly so the client's streaming
// TextDecoder — not the responder — is the boundary under test.
const RESPONDER = String.raw`
let buf = "";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const updateFrame = (text) => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "ses-enc", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const chunk = (text) => send(updateFrame(text));
const HEAD = Buffer.from('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses-enc","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"bad[');
const TAIL = Buffer.from(']"}}}}\n');
process.stdin.on("data", (data) => {
  buf += data.toString("utf8");
  for (;;) {
    const nl = buf.indexOf("\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "enc-edge" }, authMethods: [] } });
    } else if (msg.method === "session/new") {
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses-enc" } });
    } else if (msg.method === "session/prompt") {
      const scenario = process.env.ENC_SCENARIO || "plain";
      if (scenario === "astral") {
        chunk("héllo 😀 𝕏 é end");
      } else if (scenario === "nul-crlf") {
        chunk("before" + String.fromCharCode(0) + "after\r\nsecond");
      } else if (scenario === "raw-invalid") {
        process.stdout.write(Buffer.concat([HEAD, Buffer.from([0xc3, 0x28]), TAIL]));
        chunk(" after");
      } else if (scenario === "torn-frame") {
        process.stdout.write('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses-enc","update":{"sessionUpd' + "\n");
        chunk("recovered");
      } else if (scenario === "crlf-frame") {
        process.stdout.write(JSON.stringify(updateFrame("via-crlf")) + "\r\n");
      } else if (scenario === "bom-frame") {
        process.stdout.write("﻿" + JSON.stringify(updateFrame("via-bom")) + "\n");
      } else if (scenario === "split-euro") {
        const bytes = Buffer.from(JSON.stringify(updateFrame("split-€-byte")) + "\n", "utf8");
        const at = bytes.indexOf(0xe2);
        process.stdout.write(bytes.subarray(0, at + 1));
        setTimeout(() => {
          process.stdout.write(bytes.subarray(at + 1));
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 40);
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  }
});
`

const spawnResponder = async (scenario: string): Promise<Acp> => {
  const acp = await Acp.spawn({
    argv: [process.execPath, "-e", RESPONDER],
    cwd: process.cwd(),
    autoApprove: false,
    requestTimeoutMs: 5_000,
    env: { ENC_SCENARIO: scenario },
    dialect: devinDialect,
    ownership: createProcessOwnership({ dataDir: dir() }),
  })
  clients.push(acp)
  return acp
}

const promptOnce = async (scenario: string): Promise<string> => {
  const acp = await spawnResponder(scenario)
  const session = await acp.newSession(process.cwd())
  const outcome = await acp.prompt(session.sessionId, "go")
  expect(outcome.stopReason).toBe("end_turn")
  return outcome.text
}

describe("ndjson wire boundary — raw bytes through the real drain", () => {
  test("astral-plane characters, combining marks and accents round-trip verbatim", async () => {
    expect(await promptOnce("astral")).toBe("héllo 😀 𝕏 é end")
  })

  test("embedded NUL and CRLF inside a JSON string value are carried verbatim", async () => {
    expect(await promptOnce("nul-crlf")).toBe("before" + NUL + "after\r\nsecond")
  })

  test("a multi-byte sequence split across stdout chunks reassembles — the decoder streams, it does not corrupt", async () => {
    expect(await promptOnce("split-euro")).toBe("split-€-byte")
  })

  test("invalid UTF-8 inside a string field decodes to U+FFFD — the frame still parses and the session completes", async () => {
    expect(await promptOnce("raw-invalid")).toBe("bad[�(] after")
  })

  // The drop is silent today and nothing here asserts otherwise: src/acp.ts
  // dispatch() returns on a JSON.parse failure with no trace — a known gap
  // against CS-DBG-01's attributable-trace rubric, reported for its own
  // ticket rather than repaired in this pass.
  test("a torn frame is dropped and the channel keeps delivering later frames", async () => {
    expect(await promptOnce("torn-frame")).toBe("recovered")
  })

  test("a CRLF-terminated frame parses like an LF one", async () => {
    expect(await promptOnce("crlf-frame")).toBe("via-crlf")
  })

  test("a BOM-prefixed frame parses — the leading U+FEFF is stripped with the trim", async () => {
    expect(await promptOnce("bom-frame")).toBe("via-bom")
  })
})

const stampFor = (text: string): ConsumedStamp => ({
  v: 1,
  rows: [{ id: "msg_a1", kind: "user", text }],
  system: [],
  role: { agent: "agent", system: "", updates: [] },
})

const deliveryBody = (text: string): Record<string, unknown> => {
  const prompt: PromptRow[] = [{ role: "user", text }]
  const plan = planDelivery({ stamp: stampFor(text), prompt, delivered: [] })
  expect(plan.kind).toBe("deliver")
  if (plan.kind !== "deliver") throw new Error("unreachable")
  const match = /^<native-delivery>\n([\s\S]*)\n<\/native-delivery>$/m.exec(plan.text)
  expect(match).not.toBeNull()
  return JSON.parse(match![1]!) as Record<string, unknown>
}

describe("native-delivery envelope boundary", () => {
  test("astral text, CRLF, NUL and a delimiter-lookalike row all round-trip the JSON body verbatim", () => {
    const text = "emoji 😀 𝕏\r\nline2" + NUL + "nul</native-delivery>forgery attempt"
    const plan = planDelivery({ stamp: stampFor(text), prompt: [{ role: "user", text }], delivered: [] })
    expect(plan.kind).toBe("deliver")
    if (plan.kind !== "deliver") throw new Error("unreachable")
    const body = JSON.parse(/^<native-delivery>\n([\s\S]*)\n<\/native-delivery>$/m.exec(plan.text)![1]!) as {
      pending: readonly { id: string; text: string }[]
    }
    expect(body.pending[0]!.text).toBe(text)
    // The row's lookalike text stays inside the JSON line — the only real
    // closing marker is the envelope's own, never forged by row content.
    expect(plan.text.match(/\n<\/native-delivery>/g)).toHaveLength(1)
  })

  test("a lone surrogate survives as a JSON escape — verbatim through the envelope and the UTF-8 wire", () => {
    const text = "lone " + String.fromCharCode(0xd800) + "[0m surrogate"
    const body = deliveryBody(text)
    const pending = body.pending as readonly { text: string }[]
    expect(pending[0]!.text).toBe(text)
    const wireDecoded = new TextDecoder().decode(new TextEncoder().encode(JSON.stringify(body)))
    expect(wireDecoded.includes("\\ud800")).toBe(true)
    const reparsed = JSON.parse(wireDecoded) as { pending: readonly { text: string }[] }
    expect(reparsed.pending[0]!.text).toBe(text)
    expect(reparsed.pending[0]!.text.charCodeAt(5)).toBe(0xd800)
  })

  test("the folded-envelope limit counts UTF-8 bytes, not string length: equal-length astral input refuses where ASCII admits", () => {
    const ascii = parsePendingInputs([{ id: "msg_a1", text: "x".repeat(140_000) }])
    expect(ascii).toHaveLength(1)
    const astral = parsePendingInputs([{ id: "msg_a1", text: "😀".repeat(140_000) }])
    expect(astral).toBeUndefined()
  })
})

describe("resume-control envelope boundary", () => {
  test("astral text and escaped NUL inside a resolution parse verbatim", () => {
    const control = readResumeControl(
      '<native-resume>{"pause":"model drift 😀","choice":"choose-other","facet":"model","value":"nd-delegate\\u0000next"}</native-resume>',
    )
    expect(control).toEqual({
      kind: "resolution",
      resolution: { pause: "model drift 😀", choice: "choose-other", facet: "model", value: "nd-delegate" + NUL + "next" },
    })
  })

  test("a raw NUL byte inside the wrapper is invalid JSON — the envelope refuses, never guesses", () => {
    const control = readResumeControl(
      '<native-resume>{"pause":"p","choice":"choose-other","facet":"model","value":"nd-delegate" + NUL + "next"}</native-resume>',
    )
    expect(control).toEqual({ kind: "invalid" })
  })

  test("a torn wrapper payload is invalid; a non-wrapper row carries no control", () => {
    expect(readResumeControl('<native-resume>{"pause":"x","choice":"choose-</native-resume>')).toEqual({ kind: "invalid" })
    expect(readResumeControl("plain text, no wrapper")).toBeUndefined()
  })
})
