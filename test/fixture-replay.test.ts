import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Acp, devinDialect, type SessionUpdate } from "../src/acp"
import { DEVIN_WIRE } from "./support/dialect-fixtures"

const FAKE = new URL("./fake-acp.ts", import.meta.url).pathname
const FIXTURE_TRANSCRIPT = new URL("./fixtures/transcript.ndjson", import.meta.url).pathname

const dirs: string[] = []
const clients: Acp[] = []

afterEach(async () => {
  for (const acp of clients.splice(0)) await acp.close().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("fixture replay (dev-only — captured sessions stay out of the public export)", () => {
  test("replay mode replays transcript.ndjson recv-frames in order (E16 pass-through)", async () => {
    const kinds: string[] = []
    const notifications: string[] = []
    const acp = await Acp.spawn({
    dialect: devinDialect,
      argv: [FAKE, "acp"],
      cwd: process.cwd(),
      autoApprove: false,
      requestTimeoutMs: 5_000,
      env: { FAKE_ACP_REPLAY: FIXTURE_TRANSCRIPT },
      events: {
        onUpdate: (_sid, update: SessionUpdate) => kinds.push(update.sessionUpdate),
        onNotification: (method) => notifications.push(method),
      },
    })
    clients.push(acp)
    const session = await acp.newSession(process.cwd())
    expect(session.sessionId).toBe("opposite-ellipse")
    const outcome = await acp.prompt(session.sessionId, "replay me")
    expect(outcome.stopReason).toBe("end_turn")
    expect(outcome.text).toContain("hello-from-acp")
    for (const kind of [
      "config_option_update",
      "current_mode_update",
      "available_commands_update",
      "session_info_update",
      "agent_thought_chunk",
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
      "usage_update",
    ]) {
      expect(kinds).toContain(kind)
    }
    expect(notifications).toContain(DEVIN_WIRE.method.mcpServersChanged)
  })

})
