import { expect, test } from "bun:test"
import { type AcpEvents } from "../src/acp"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import { canonicalSessionOpenerFor } from "../src/harnesses/registry"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { FAKE_BIN, fakeEngineSpawn } from "./support/engine"

const openDevin = (
  input: EngineLaunchInput,
  prepare: (launch: EngineLaunchInput) => PreparedEngineLaunch,
) => {
  const opener = canonicalSessionOpenerFor("devin", prepare)
  if (opener === undefined) throw new Error("missing devin session opener")
  return opener(input)
}

const cwd = import.meta.dir
const prepareFake = (options: Parameters<typeof fakeEngineSpawn>[0]) =>
  (input: EngineLaunchInput): PreparedEngineLaunch => ({
    acpBinaryProvenance: { path: FAKE_BIN, version: null },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    foreignCoverage: { channels: [], notes: [] },
    spawn: () => fakeEngineSpawn(options)(input),
  })

test("the caller receives the live permission request once and its decision reaches the same turn", async () => {
  const permissionRequests: Parameters<NonNullable<AcpEvents["onPermission"]>>[0][] = []
  const updates: string[] = []
  const session = await openDevin({
    cwd,
    events: {
      onUpdate: (_, update) => { if (update.content?.text !== undefined) updates.push(update.content.text) },
      onPermission: async (request) => {
        permissionRequests.push(request)
        return { outcome: "selected", optionId: "perm-allow-once" }
      },
    },
  }, prepareFake({ scenario: "permission" }))
  try {
    const { sessionId } = await session.client.newSession({ cwd })
    expect(await session.client.prompt({ sessionId, prompt: [{ type: "text", text: "run fixture" }] })).toEqual({ kind: "dispatched" })
    await expect(session.client.settleTurn(sessionId)).resolves.toMatchObject({ state: "idle", stopReason: "end_turn" })
    expect(permissionRequests).toEqual([expect.objectContaining({ sessionId, toolCall: expect.objectContaining({ title: "Delete node_modules" }) })])
    expect(updates.join("")).toContain("Permission answered, continuing. Done.")
  } finally {
    await session.close()
  }
})

test("session/load replay reaches the caller's update callback before canonical resume returns", async () => {
  const updates: { sessionId: string; text: string }[] = []
  const session = await openDevin({
    cwd,
    events: {
      onUpdate: (sessionId, update) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.text !== undefined) {
          updates.push({ sessionId, text: update.content.text })
        }
      },
    },
  }, prepareFake({ scenario: "sessions" }))
  try {
    await session.client.resumeSession({ cwd, sessionId: "s-a01", replayFrom: { type: "start" } })
    expect(updates).toContainEqual({ sessionId: "s-a01", text: expect.stringContaining("package.json") })
  } finally {
    await session.close()
  }
})

test("cancelling a live turn settles it once across concurrent readers and evicts the flight after settlement", async () => {
  const live = Promise.withResolvers<void>()
  const session = await openDevin({
    cwd,
    events: { onUpdate: (_, update) => { if (update.sessionUpdate === "tool_call") live.resolve() } },
  }, prepareFake({ scenario: "jobs" }))
  try {
    const { sessionId } = await session.client.newSession({ cwd })
    await session.client.cancelSession(sessionId)
    await session.client.prompt({ sessionId, prompt: [{ type: "text", text: "ND-HOLD" }] })
    const pending = session.client.settleTurn(sessionId)
    expect(session.client.settleTurn(sessionId)).toBe(pending)
    await live.promise
    await session.client.cancelSession(sessionId)
    await expect(pending).resolves.toMatchObject({ state: "idle", stopReason: "cancelled" })
    await expect(session.client.settleTurn(sessionId)).rejects.toThrow(/no dispatched prompt to settle/)
  } finally {
    await session.close()
  }
})

test("a fast-settled prompt is readable once via settleTurn and immediately evicted", async () => {
  const engine: HarnessEngine = {
    alive: true,
    newSession: async () => ({ sessionId: "fast-1" }),
    loadSession: async () => ({}),
    prompt: async () => ({ text: "done", thoughts: "", stopReason: "end_turn" }),
    cancel: async () => {},
    setMode: async () => ({}),
    setConfigOption: async () => ({}),
    close: async () => {},
  }
  const client = createV1CanonicalClient(engine, "Devin")
  await client.prompt({ sessionId: "fast-1", prompt: [{ type: "text", text: "hi" }] })
  await Promise.resolve()
  await expect(client.settleTurn("fast-1")).resolves.toMatchObject({ state: "idle", stopReason: "end_turn" })
  await expect(client.settleTurn("fast-1")).rejects.toThrow(/no dispatched prompt to settle/)
})

test("a rejecting engine.close() still clears retained flights", async () => {
  const engine: HarnessEngine = {
    alive: true,
    newSession: async () => ({ sessionId: "close-err-1" }),
    loadSession: async () => ({}),
    prompt: async () => ({ text: "done", thoughts: "", stopReason: "end_turn" }),
    cancel: async () => {},
    setMode: async () => ({}),
    setConfigOption: async () => ({}),
    close: async () => { throw new Error("close boom") },
  }
  const client = createV1CanonicalClient(engine, "Devin")
  await client.prompt({ sessionId: "close-err-1", prompt: [{ type: "text", text: "hi" }] })
  await expect(client.close()).rejects.toThrow("close boom")
  await expect(client.settleTurn("close-err-1")).rejects.toThrow(/no dispatched prompt to settle/)
})

test("a v1 boolean write succeeds without blocking supported select writes", async () => {
  const session = await openDevin({ cwd, events: {} }, prepareFake({}))
  try {
    const created = await session.client.newSession({ cwd })
    const sessionId = created.sessionId
    const option = created.configOptions?.find((entry) => entry.configId === "model")
    if (option?.type !== "select" || typeof option.currentValue !== "string") throw new Error("fixture offered no model selector")
    await expect(session.client.setConfigOption({ sessionId, configId: "sandbox", type: "boolean", value: false })).resolves.toContainEqual(expect.objectContaining({ configId: "model", currentValue: option.currentValue }))
    await expect(session.client.setConfigOption({ sessionId, configId: "model", type: "id", value: option.currentValue })).resolves.toContainEqual(expect.objectContaining({ configId: "model", currentValue: option.currentValue }))
  } finally {
    await session.close()
  }
})
