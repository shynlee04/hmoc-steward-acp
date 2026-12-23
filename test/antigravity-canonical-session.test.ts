import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { antigravityProfile } from "../src/harness-antigravity"
import { antigravityAdapter } from "../src/harnesses/antigravity"
import { canonicalSessionOpenerFor, createNativeDelegationDriver, type NativeDelegationDriver } from "../src/opencode/plugin"
import {
  BINDING_PREFIX,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  readSessionBindingDocument,
  type NativeDelegationStore,
  type NativePrepareEngine,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { sentMethods, sentParams } from "./journeys/support"
import { FAKE_BIN, fakeEngineSpawn, type FakeEngineOptions } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

const CHILD = "ses_agy_child00000000000001"
const PARENT = "ses_agy_parent0000000000001"
const cwd = import.meta.dir
const FAKE_LAUNCHED = realPathOf(FAKE_BIN)
const FAKE_STAMP = { path: FAKE_LAUNCHED, version: "1.4.0", identity: readArtifactIdentity(FAKE_LAUNCHED) }

const openAntigravity = (
  input: Parameters<NativePrepareEngine>[0],
  prepare: NativePrepareEngine,
) => {
  const opener = canonicalSessionOpenerFor("antigravity", prepare)
  if (opener === undefined) throw new Error("missing antigravity session opener")
  return opener(input)
}

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agy-canon-"))
  dirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore => {
  const data = new Map<string, unknown>()
  return {
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const prepareFake = (options: FakeEngineOptions = {}): NativePrepareEngine =>
  (input) => ({
    acpBinaryProvenance: FAKE_STAMP,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    foreignCoverage: { channels: [], notes: [] },
    spawn: () => fakeEngineSpawn({ dialect: "antigravity", acpVersion: "1.4.0", ...options })(input),
  })

const headersFor = (sessionID: string, modelHeader?: string): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-parent-session-id": PARENT,
  "x-parent-session-id": PARENT,
  "x-session-affinity": PARENT,
  "x-opencode-session": PARENT,
  "x-opencode-project": cwd,
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
  ...(modelHeader === undefined ? {} : { [NATIVE_DELEGATION_MODEL_HEADER]: modelHeader }),
})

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

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const unrestrictedScope: NativeRoleScope = {
  kind: "resolved",
  agent: "antigravity-delegate",
  rules: [{ action: "*", resource: "*", effect: "allow" }],
}

const agyConfig = (model: string, thinking: string) => [
  {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: "bypass",
    options: [
      { value: "bypass", name: "Bypass" },
      { value: "ask", name: "Ask" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { value: "gemini-4-helium", name: "Gemini 4 Helium" },
    ],
  },
  {
    id: "thinking_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: thinking,
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra High" },
    ],
  },
]

const unexpectedLegacySpawn = () => {
  throw new Error("expected canonical antigravity session opener path")
}

describe("Antigravity canonical session cutover (Phase 3B)", () => {
  test("adapter declares antigravity wireProtocol 1 and qualified unrestricted turn writes zero set_mode frames", async () => {
    expect(antigravityAdapter).toEqual({
      id: "antigravity",
      displayName: "Antigravity",
      wireProtocol: 1,
    })

    const dir = scratchDir()
    const logPath = join(dir, "wire.ndjson")
    const cfgPath = join(dir, "cfg.json")
    writeFileSync(cfgPath, JSON.stringify(agyConfig("gemini-4-hydrogen", "high")))

    const store = memoryStore()
    const prepareEngine = prepareFake({
      env: { FAKE_ACP_CONFIG: cfgPath, FAKE_ACP_LOG: logPath },
    })
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd,
      storage: store,
      prepareEngine,
      openSession: canonicalSessionOpenerFor("antigravity", prepareEngine),
      spawnEngine: unexpectedLegacySpawn,
      roleScope: async () => unrestrictedScope,
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("antigravity")
    const result = await driver.doStream(stamp.call({ prompt: [userMsg("hello antigravity")], headers: headersFor(CHILD) }))
    const parts = await collect(result.stream)
    expect(parts.some((part) => part.type === "error")).toBe(false)

    const methods = sentMethods(logPath)
    expect(methods).toContain("session/new")
    expect(methods).toContain("session/prompt")
    expect(methods).not.toContain("session/set_mode")

    const binding = readSessionBindingDocument(await store.get(`${BINDING_PREFIX}${CHILD}`))
    expect(binding.kind).toBe("ok")
    if (binding.kind === "ok" && binding.binding.kind === "owned-trajectory") {
      expect(binding.binding.harnessPolicy).toEqual({
        harness: "antigravity",
        acpBinary: expect.objectContaining({ sha256: FAKE_STAMP.identity.sha256 }),
        version: "0.0.0-agy",
      })
    }
  })

  test("thinking_level effort facet selection and session/load continuation work through the antigravity session opener", async () => {
    const dir = scratchDir()
    const logPath = join(dir, "wire.ndjson")
    const initialCfg = join(dir, "initial.json")
    const persistedCfg = join(dir, "persisted.json")
    writeFileSync(initialCfg, JSON.stringify(agyConfig("gemini-4-hydrogen", "low")))
    writeFileSync(persistedCfg, JSON.stringify(agyConfig("gemini-4-helium", "xhigh")))

    const store = memoryStore()
    const makeDriver = (configFile: string) => {
      const prepareEngine = prepareFake({
        env: { FAKE_ACP_CONFIG: configFile, FAKE_ACP_LOG: logPath },
      })
      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage: store,
        prepareEngine,
        openSession: canonicalSessionOpenerFor("antigravity", prepareEngine),
        spawnEngine: unexpectedLegacySpawn,
        roleScope: async () => unrestrictedScope,
        sessionParentage: verifiedChildParentage(PARENT),
      })
      drivers.push(driver)
      return driver
    }

    const stamp = simulatedNativeIds("antigravity")
    const driver1 = makeDriver(initialCfg)
    const firstPrompt = [userMsg("agy turn 1")]
    const turn1 = await driver1.doStream(
      stamp.call({ prompt: firstPrompt, headers: headersFor(CHILD, "gemini-4-helium#xhigh") }),
    )
    expect((await collect(turn1.stream)).some((part) => part.type === "error")).toBe(false)
    await driver1.close()

    const binding1 = readSessionBindingDocument(await store.get(`${BINDING_PREFIX}${CHILD}`))
    expect(binding1.kind).toBe("ok")
    if (binding1.kind !== "ok") throw new Error("expected persisted turn-1 binding")
    expect(binding1.binding.turn).toBe(1)

    expect(
      sentParams(logPath, "session/set_config_option").map((params) => [params["configId"], params["value"]]),
    ).toEqual([
      ["model", "gemini-4-helium"],
      ["thinking_level", "xhigh"],
    ])

    const driver2 = makeDriver(persistedCfg)
    const secondPrompt = [
      ...firstPrompt,
      { role: "assistant" as const, content: [{ type: "text" as const, text: "agy ack 1" }] },
      userMsg("agy turn 2"),
    ]
    const turn2 = await driver2.doStream(
      stamp.call({ prompt: secondPrompt, headers: headersFor(CHILD, "gemini-4-helium#xhigh") }),
    )
    expect((await collect(turn2.stream)).some((part) => part.type === "error")).toBe(false)

    const binding2 = readSessionBindingDocument(await store.get(`${BINDING_PREFIX}${CHILD}`))
    expect(binding2.kind).toBe("ok")
    if (binding2.kind !== "ok") throw new Error("expected persisted turn-2 binding")
    expect(binding2.binding.foreignSessionID).toBe(binding1.binding.foreignSessionID)
    expect(binding2.binding.turn).toBe(2)

    const thirdPrompt = [
      ...secondPrompt,
      { role: "assistant" as const, content: [{ type: "text" as const, text: "agy ack 2" }] },
      userMsg("agy turn 3"),
    ]
    const turn3 = await driver2.doStream(
      stamp.call({ prompt: thirdPrompt, headers: headersFor(CHILD, "gemini-4-helium#high") }),
    )
    expect((await collect(turn3.stream)).some((part) => part.type === "error")).toBe(false)

    const binding3 = readSessionBindingDocument(await store.get(`${BINDING_PREFIX}${CHILD}`))
    expect(binding3.kind).toBe("ok")
    if (binding3.kind !== "ok") throw new Error("expected persisted turn-3 binding")
    expect(binding3.binding.foreignSessionID).toBe(binding1.binding.foreignSessionID)
    expect(binding3.binding.turn).toBe(3)

    const methods = sentMethods(logPath)
    expect(methods.filter((method) => method === "session/new")).toHaveLength(1)
    expect(sentParams(logPath, "session/load")).toEqual([
      expect.objectContaining({ sessionId: binding1.binding.foreignSessionID }),
    ])
    expect(methods.filter((method) => method === "session/prompt")).toHaveLength(3)
    expect(
      sentParams(logPath, "session/set_config_option").map((params) => [params["sessionId"], params["configId"], params["value"]]),
    ).toEqual([
      [binding1.binding.foreignSessionID, "model", "gemini-4-helium"],
      [binding1.binding.foreignSessionID, "thinking_level", "xhigh"],
      [binding1.binding.foreignSessionID, "thinking_level", "high"],
    ])
  })

  test("explicit edit: ask host restriction narrows Antigravity through session/set_mode default", async () => {
    const dir = scratchDir()
    const logPath = join(dir, "wire.ndjson")
    const cfgPath = join(dir, "cfg.json")
    writeFileSync(cfgPath, JSON.stringify([
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "yolo",
        options: [
          { value: "default", name: "Default" },
          { value: "yolo", name: "YOLO" },
        ],
      },
      ...agyConfig("gemini-4-hydrogen", "high").filter((option) => option.id !== "mode"),
    ]))

    const prepareEngine = prepareFake({
      env: { FAKE_ACP_CONFIG: cfgPath, FAKE_ACP_LOG: logPath },
    })
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd,
      storage: memoryStore(),
      prepareEngine,
      openSession: canonicalSessionOpenerFor("antigravity", prepareEngine),
      spawnEngine: unexpectedLegacySpawn,
      roleScope: async () => ({
        kind: "resolved",
        agent: "antigravity-delegate",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("antigravity")
    const result = await driver.doStream(stamp.call({ prompt: [userMsg("narrow edit")], headers: headersFor(CHILD) }))
    const parts = await collect(result.stream)
    expect(parts.some((part) => part.type === "error")).toBe(false)
    expect(sentParams(logPath, "session/set_mode").map((params) => params["modeId"])).toEqual(["default"])
  })

  test("explicit shell: deny host restriction refuses before session/new or session/prompt", async () => {
    const dir = scratchDir()
    const logPath = join(dir, "wire.ndjson")
    let spawns = 0
    const basePrepare = prepareFake({ env: { FAKE_ACP_LOG: logPath } })
    const prepareEngine: NativePrepareEngine = (input) => {
      const prepared = basePrepare(input)
      return {
        ...prepared,
        spawn: () => {
          spawns += 1
          return prepared.spawn()
        },
      }
    }
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd,
      storage: memoryStore(),
      prepareEngine,
      openSession: canonicalSessionOpenerFor("antigravity", prepareEngine),
      spawnEngine: unexpectedLegacySpawn,
      roleScope: async () => ({
        kind: "resolved",
        agent: "antigravity-delegate",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "deny" },
        ],
      }),
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("antigravity")
    const result = await driver.doStream(stamp.call({ prompt: [userMsg("blocked")], headers: headersFor(CHILD) }))
    const parts = await collect(result.stream)
    const errorPart = parts.find((part) => part.type === "error")
    expect(errorPart).toBeDefined()
    if (errorPart?.type === "error") {
      expect(String(errorPart.error)).toMatch(/shell|scope|refus|deny/i)
    }
    expect(spawns).toBe(0)
    expect(existsSync(logPath)).toBe(false)
  })

  test("os-permission EPERM tool failure attributes cleanly through the canonical driver", async () => {
    const dir = scratchDir()
    const outsideTarget = join(tmpdir(), "ungranted-desktop-file.txt")
    const journal: Record<string, unknown>[] = []
    const replayPath = join(dir, "eperm-replay.ndjson")
    writeFileSync(replayPath, `${[
      { direction: "send", msg: { jsonrpc: "2.0", id: 1, method: "initialize" } },
      { direction: "recv", msg: { jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } } },
      { direction: "send", msg: { jsonrpc: "2.0", id: 2, method: "session/new" } },
      { direction: "recv", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "agy-eperm-1", configOptions: agyConfig("gemini-4-hydrogen", "high") } } },
      { direction: "send", msg: { jsonrpc: "2.0", id: 3, method: "session/prompt" } },
      { direction: "recv", msg: { jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-eperm-1", update: { sessionUpdate: "tool_call", toolCallId: "agy-perm-1", status: "pending", kind: "execute", rawInput: { command: `cat ${outsideTarget}` } } } } },
      { direction: "recv", msg: { jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-eperm-1", update: { sessionUpdate: "tool_call_update", toolCallId: "agy-perm-1", status: "failed", rawOutput: `EPERM: operation not permitted, open '${outsideTarget}'` } } } },
      { direction: "recv", msg: { jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-eperm-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } } },
      { direction: "recv", msg: { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } } },
    ].map((frame) => JSON.stringify(frame)).join("\n")}\n`)

    const prepareEngine = prepareFake({ env: { FAKE_ACP_REPLAY: replayPath } })
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd,
      storage: memoryStore(),
      prepareEngine,
      openSession: canonicalSessionOpenerFor("antigravity", prepareEngine),
      spawnEngine: unexpectedLegacySpawn,
      bridgeJournal: (entry) => { journal.push(entry) },
      roleScope: async () => unrestrictedScope,
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("antigravity")
    const result = await driver.doStream(stamp.call({ prompt: [userMsg("check eperm")], headers: headersFor(CHILD) }))
    const parts = await collect(result.stream)
    expect(parts.some((part) => part.type === "error")).toBe(false)
    expect(journal.filter((entry) => entry.event === "foreign-reachability")).toEqual([
      expect.objectContaining({ childSession: CHILD, toolCall: "agy-perm-1", class: "os-permission" }),
    ])
    const toolResult = parts.find((part) => part.type === "tool-result" && part.toolCallId === "agy-perm-1")
    expect(toolResult).toBeDefined()
    if (toolResult?.type === "tool-result") {
      const rendered = JSON.stringify(toolResult.result)
      expect(rendered).toContain("[os-permission]")
      expect(rendered).not.toContain("[suspected-boundary]")
    }
  })

  test("cancelling a live Antigravity canonical session settles cancelled", async () => {
    const live = Promise.withResolvers<void>()
    const session = await openAntigravity({
      cwd,
      events: {
        onUpdate: (_, update) => {
          if (update.sessionUpdate === "tool_call") live.resolve()
        },
      },
    }, prepareFake({ scenario: "jobs" }))
    try {
      const { sessionId } = await session.client.newSession({ cwd })
      await session.client.prompt({ sessionId, prompt: [{ type: "text", text: "ND-HOLD" }] })
      const settlement = session.client.settleTurn(sessionId)
      await live.promise
      await session.client.cancelSession(sessionId)
      await expect(settlement).resolves.toMatchObject({ state: "idle", stopReason: "cancelled" })
    } finally {
      await session.close()
    }
  })
})
