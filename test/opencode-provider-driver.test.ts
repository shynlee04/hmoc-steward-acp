import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { HostCallbackRefused } from "../src/core/tool-bridge"
import { AcpError, antigravityDialect, devinDialect, type AcpEvents } from "../src/acp"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { claudeAcpProfile, devinProfile } from "../src/harness-profile"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import {
  admitOpenCodeHost,
  CANONICAL_HARNESS_ADAPTERS,
  canonicalSessionOpenerFor,
  createNativeDelegationDriver,
  type NativeDelegationDriver,
} from "../src/opencode/plugin"
import {
  BINDING_PREFIX,
  NATIVE_CLAIM_REQUEST_KEY,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  PENDING_SWITCH_PREFIX,
  readSessionBindingDocument,
  type NativeDelegationStore,
  type NativePrepareEngine,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { readWire, sentMethods, sentParams } from "./journeys/support"
import { FAKE_BIN, fakeEngineSpawn, type FakeEngineOptions } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"

const CHILD = "ses_child0000000000000000001"
const PARENT = "ses_parent000000000000000001"
const cwd = import.meta.dir
const FAKE_LAUNCHED = realPathOf(FAKE_BIN)
const FAKE_STAMP = { path: FAKE_LAUNCHED, version: null, identity: readArtifactIdentity(FAKE_LAUNCHED) }

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "oc-driver-"))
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

const prepareFake = (
  options: FakeEngineOptions = {},
  channels: PreparedEngineLaunch["foreignCoverage"]["channels"] = [],
): NativePrepareEngine =>
  (input) => ({
    acpBinaryProvenance: FAKE_STAMP,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    foreignCoverage: { channels, notes: [] },
    spawn: () => fakeEngineSpawn(options)(input),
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
  agent: "devin-delegate",
  rules: [{ action: "*", resource: "*", effect: "allow" }],
}

describe("OpenCode provider driver cutover (Phase 3 + M8 active providers)", () => {
  test("admitOpenCodeHost admits/refuses cleanly and canonical opener covers all 5 active Harnesses", () => {
    expect(CANONICAL_HARNESS_ADAPTERS.map((adapter) => adapter.id)).toEqual([
      "devin",
      "antigravity",
      "claude-acp",
      "cursor",
      "github-copilot",
    ])
    expect(admitOpenCodeHost({ location: { directory: cwd } })).toEqual({
      kind: "refused",
      missingContract: "permission.assert",
    })
    expect(admitOpenCodeHost({
      permission: { async assert() {} },
      location: { directory: cwd },
    })).toEqual({
      kind: "refused",
      missingContract: "permission.hook",
    })
    const admitted = admitOpenCodeHost({
      permission: { async assert() {}, async hook() { return { dispose: async () => {} } } },
      location: { directory: cwd },
    })
    expect(admitted.kind).toBe("admitted")
    const prepareEngine = prepareFake()
    for (const id of ["devin", "antigravity", "claude-acp", "cursor", "github-copilot"]) {
      expect(typeof canonicalSessionOpenerFor(id, prepareEngine)).toBe("function")
    }
    expect(canonicalSessionOpenerFor("unknown", prepareEngine)).toBeUndefined()
  })

  test("unrestricted Devin turn runs through canonical Devin session opener with zero set_mode frames and pins harnessPolicy", async () => {
    const dir = scratchDir()
    const logPath = join(dir, "wire.ndjson")
    const store = memoryStore()
    const prepareEngine = prepareFake({ env: { FAKE_ACP_INITIAL_MODE: "accept-edits", FAKE_ACP_LOG: logPath } })
    const openSession = canonicalSessionOpenerFor("devin", prepareEngine)
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      prepareEngine,
      ...(openSession === undefined ? {} : { openSession }),
      spawnEngine: (input) => prepareEngine(input).spawn(),
      roleScope: async () => unrestrictedScope,
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("devin")
    const prompt = [userMsg("hello through canonical devin")]
    const result = await driver.doStream(stamp.call({ prompt, headers: headersFor(CHILD) }))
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
        harness: "devin",
        acpBinary: expect.objectContaining({ sha256: FAKE_STAMP.identity.sha256 }),
        version: "0.0.0-fake",
      })
    }
  })

  test("explicit shell: deny restriction refuses before session/new or session/prompt", async () => {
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
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      prepareEngine,
      openSession: canonicalSessionOpenerFor("devin", prepareEngine),
      spawnEngine: (input) => prepareEngine(input).spawn(),
      roleScope: async () => ({
        kind: "resolved",
        agent: "devin-delegate",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "deny" },
        ],
      }),
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("devin")
    const prompt = [userMsg("blocked shell turn")]
    const result = await driver.doStream(stamp.call({ prompt, headers: headersFor(CHILD) }))
    const parts = await collect(result.stream)
    expect(parts.some((part) => part.type === "error")).toBe(true)
    expect(spawns).toBe(0)
    expect(existsSync(logPath)).toBe(false)
  })

  test("strict wire evidence parser fails closed on malformed NDJSON instead of returning empty", () => {
    const dir = scratchDir()
    const corrupt = join(dir, "corrupt.ndjson")
    writeFileSync(corrupt, "{not valid json\n")
    expect(() => readWire(corrupt)).toThrow(/malformed wire evidence/)
  })

  test("explicit edit: ask writes claude-acp askingMode 'default' via canonical config write", async () => {
    const dir = scratchDir()
    const logPath = join(dir, "wire.ndjson")
    const cfgPath = join(dir, "config.json")
    writeFileSync(cfgPath, JSON.stringify([
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "acceptEdits",
        options: [
          { value: "default", name: "Manual" },
          { value: "acceptEdits", name: "Accept edits" },
          { value: "plan", name: "Plan" },
          { value: "auto", name: "Auto" },
          { value: "bypassPermissions", name: "Bypass permissions" },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "default",
        options: [{ value: "default", name: "Default" }],
      },
    ]))
    const prepareEngine = prepareFake(
      { env: { FAKE_ACP_NO_MODES: "1", FAKE_ACP_CONFIG: cfgPath, FAKE_ACP_LOG: logPath } },
      [{ id: "client-fs", actions: ["edit"], askMediation: "host-owned", evidence: "fs/write_text_file" }],
    )
    const driver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: memoryStore(),
      foreignCoverage: {
        channels: [{ id: "client-fs", actions: ["edit"], askMediation: "host-owned", evidence: "fs/write_text_file" }],
        notes: [],
      },
      spawnEngine: (input) => prepareEngine(input).spawn(),
      roleScope: async () => ({
        kind: "resolved",
        agent: "claude-acp-delegate",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("claude-acp")
    const prompt = [userMsg("ask edit turn")]
    const result = await driver.doStream(stamp.call({ prompt, headers: headersFor(CHILD) }))
    const parts = await collect(result.stream)
    expect(parts.some((part) => part.type === "error")).toBe(false)
    const modeWrites = sentParams(logPath, "session/set_config_option").filter((params) => params["configId"] === "mode")
    const modeSwitches = sentParams(logPath, "session/set_mode").map((params) => params["modeId"])
    expect({ configWrites: modeWrites.map((params) => params["value"]), modeSwitches }).toEqual({
      configWrites: ["default"],
      modeSwitches: [],
    })
  })

  test("explicit edit: ask on Devin refuses fail-closed before any mode write or prompt", async () => {
    const dir = scratchDir()
    const logPath = join(dir, "wire.ndjson")
    const prepareEngine = prepareFake(
      { env: { FAKE_ACP_LOG: logPath } },
      [{ id: "client-fs", actions: ["edit"], askMediation: "host-owned", evidence: "fs/write_text_file" }],
    )
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      foreignCoverage: {
        channels: [{ id: "client-fs", actions: ["edit"], askMediation: "host-owned", evidence: "fs/write_text_file" }],
        notes: [],
      },
      spawnEngine: (input) => prepareEngine(input).spawn(),
      roleScope: async () => ({
        kind: "resolved",
        agent: "devin-delegate",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("devin")
    const result = await driver.doStream(stamp.call({ prompt: [userMsg("ask edit turn")], headers: headersFor(CHILD) }))
    const parts = await collect(result.stream)
    const errors = parts.flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    expect(errors.join("\n")).toContain("devin-acp-lacks-edit-asking-mode")
    expect(errors.join("\n")).toContain("accept-edits, smart, plan, or read-only ask")
    expect(existsSync(logPath)).toBe(false)
  })

  test("model and effort selection plus session/load continuation work through canonical Devin session opener", async () => {
    const dir = scratchDir()
    const logPath = join(dir, "wire.ndjson")
    const persistedCfg = join(dir, "persisted-config.json")
    writeFileSync(persistedCfg, JSON.stringify([
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        type: "select",
        currentValue: "accept-edits",
        options: [
          { value: "accept-edits", name: "Code" },
          { value: "ask", name: "Ask" },
        ],
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "swe-1-7-lightning-medium",
        options: [
          { value: "adaptive", name: "Adaptive" },
          { value: "swe-2-high", name: "SWE-2" },
          { value: "swe-1-7-lightning-medium", name: "SWE-1.7 Lightning" },
          { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ]))
    const store = memoryStore()
    const makeDriver = (configFile?: string) => {
      const prepareEngine = prepareFake({
        env: {
          FAKE_ACP_LOG: logPath,
          ...(configFile === undefined ? {} : { FAKE_ACP_CONFIG: configFile }),
        },
      })
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: store,
        prepareEngine,
        openSession: canonicalSessionOpenerFor("devin", prepareEngine),
        spawnEngine: (input) => prepareEngine(input).spawn(),
        roleScope: async () => unrestrictedScope,
        sessionParentage: verifiedChildParentage(PARENT),
      })
      drivers.push(driver)
      return driver
    }

    const stamp = simulatedNativeIds("devin")
    const driver1 = makeDriver()
    const firstPrompt = [userMsg("turn one")]
    const turn1 = await driver1.doStream(
      stamp.call({ prompt: firstPrompt, headers: headersFor(CHILD, "swe-1-7-lightning-medium#high") }),
    )
    expect((await collect(turn1.stream)).some((part) => part.type === "error")).toBe(false)
    await driver1.close()

    expect(
      sentParams(logPath, "session/set_config_option").map((params) => [params["configId"], params["value"]]),
    ).toEqual([
      ["model", "swe-1-7-lightning-medium"],
      ["thought_level", "high"],
    ])

    const driver2 = makeDriver(persistedCfg)
    const secondPrompt = [
      ...firstPrompt,
      { role: "assistant" as const, content: [{ type: "text" as const, text: "ack 1" }] },
      userMsg("turn two"),
    ]
    const turn2 = await driver2.doStream(
      stamp.call({ prompt: secondPrompt, headers: headersFor(CHILD, "swe-1-7-lightning-medium#high") }),
    )
    expect((await collect(turn2.stream)).some((part) => part.type === "error")).toBe(false)
    const methods = sentMethods(logPath)
    expect(methods).toContain("session/load")
    expect(methods.filter((method) => method === "session/prompt").length).toBe(2)
  })

  test("live driver guards client-fs callbacks with HostCallbackRefused when unbound, serializes overlapping writes, and projects sparse tool updates via ToolBridge", async () => {
    const dir = scratchDir()
    const targetFile = join(dir, "shared.txt")
    writeFileSync(targetFile, "seed")
    const captured: { events?: AcpEvents } = {}
    const asserts: string[] = []
    let releasePrompt: (() => void) | undefined
    const promptHeld = new Promise<void>((resolve) => { releasePrompt = resolve })
    let promptRunning: (() => void) | undefined
    const promptStarted = new Promise<void>((resolve) => { promptRunning = resolve })

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: "foreign-fs-guard-1", modes: { availableModes: [{ id: "accept-edits", name: "Accept" }], currentModeId: "accept-edits" } }),
      loadSession: async () => ({}),
      prompt: async () => {
        promptRunning?.()
        await promptHeld
        return { text: "ok", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => { releasePrompt?.() },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: memoryStore(),
      openSession: async (input: EngineLaunchInput) => {
        captured.events = input.events
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unexpected spawnEngine") },
      assertPermission: async (input) => {
        asserts.push(`${input.action}:${input.resources.join(",")}`)
        if (asserts.length === 2) await new Promise((resolve) => setTimeout(resolve, 10))
      },
      roleScope: async () => unrestrictedScope,
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("devin")
    const turn = await driver.doStream(stamp.call({ prompt: [userMsg("hold fs turn")], headers: headersFor(CHILD) }))
    const collecting = collect(turn.stream)
    await promptStarted

    await expect(
      captured.events!.onReadTextFile!({ sessionId: "unbound-foreign", path: targetFile }),
    ).rejects.toBeInstanceOf(HostCallbackRefused)
    expect(asserts).toEqual([])

    const w1 = captured.events!.onWriteTextFile!({ sessionId: "foreign-fs-guard-1", path: targetFile, content: "A".repeat(262_144) })
    const w2 = captured.events!.onWriteTextFile!({ sessionId: "foreign-fs-guard-1", path: targetFile, content: "second" })
    await Promise.all([w1, w2])
    expect(readFileSync(targetFile, "utf8")).toBe("second")
    expect(asserts).toEqual(["edit:shared.txt", "edit:shared.txt"])

    captured.events!.onUpdate?.("foreign-fs-guard-1", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-bridge-1",
      title: "Inspect README",
      kind: "read",
      status: "in_progress",
      rawInput: { path: "README.md" },
    }, {})
    captured.events!.onUpdate?.("foreign-fs-guard-1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-bridge-1",
      status: "completed",
      rawOutput: { content: "hello" },
    }, {})
    captured.events!.onUpdate?.("foreign-fs-guard-1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "bridged reply" },
    }, {})

    releasePrompt?.()
    const parts = await collecting
    expect(parts.some((part) => part.type === "error")).toBe(false)
    expect(parts.some((part) => part.type === "tool-call" && part.toolCallId === "tc-bridge-1")).toBe(true)
    expect(parts.some((part) => part.type === "tool-result" && part.toolCallId === "tc-bridge-1")).toBe(true)
    expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")).toBe("bridged reply")
  })

  test("R1-03: reader.cancel() during presentForeignError finalizes cleanly without leaking inFlight, claims, or hung promises", async () => {
    const dir = scratchDir()
    const baseStore = memoryStore()
    let throwCheckpointAuth = true
    const store: NativeDelegationStore = {
      get: async (key) => {
        if (throwCheckpointAuth && key === `${BINDING_PREFIX}${CHILD}`) {
          throw new Error("checkpoint read auth failure", {
            cause: new AcpError(-32000, "authentication required", undefined, "session/new", antigravityDialect),
          })
        }
        return baseStore.get(key)
      },
      set: (key, value) => baseStore.set(key, value),
      remove: (key) => baseStore.remove(key),
    }

    let authPresentationEntered!: () => void
    const enteredAuthPresentation = new Promise<void>((resolve) => {
      authPresentationEntered = resolve
    })
    let releaseAuthPresentation!: () => void
    const holdAuthPresentation = new Promise<void>((resolve) => {
      releaseAuthPresentation = resolve
    })
    let quiescentCalls = 0
    let quiescentResolved!: () => void
    const quiescent = new Promise<void>((resolve) => {
      quiescentResolved = resolve
    })
    const releasedClaims: Array<{ readonly sessionID: string; readonly requestID?: string }> = []

    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: dir,
      storage: store,
      spawnEngine: async () => {
        throw new Error("unexpected spawnEngine")
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "antigravity-delegate",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      sessionParentage: verifiedChildParentage(PARENT),
      releaseClaim: (sessionID, requestID) => {
        releasedClaims.push({ sessionID, requestID })
      },
      onAuthEpochChange: async () => {
        authPresentationEntered()
        await holdAuthPresentation
      },
      onQuiescent: () => {
        quiescentCalls += 1
        quiescentResolved()
      },
    })
    drivers.push(driver)

    const result = await driver.doStream({
      headers: {
        ...headersFor(CHILD),
        [NATIVE_DELEGATION_KIND_HEADER]: "compaction",
      },
      prompt: [userMsg("compact checkpoint")],
      providerOptions: {
        antigravity: {
          [NATIVE_CLAIM_REQUEST_KEY]: "req-r1-03-compaction",
        },
      },
    })
    const reader = result.stream.getReader()
    await enteredAuthPresentation

    let cancelSettled = false
    const cancelPromise = reader.cancel().then(() => {
      cancelSettled = true
    })
    await Promise.resolve()
    // Cancellation during doStream's presentingError waits for admissionPromise + finalize().
    expect(cancelSettled).toBe(false)
    expect(quiescentCalls).toBe(0)

    releaseAuthPresentation()
    await cancelPromise
    await quiescent

    expect(cancelSettled).toBe(true)
    expect(quiescentCalls).toBe(1)
    expect(driver.inFlightClaim(CHILD)).toBeUndefined()
    expect(driver.ownsChild(CHILD)).toBe(false)
    expect(driver.isIdle()).toBe(true)
    expect(releasedClaims).toContainEqual({ sessionID: CHILD, requestID: "req-r1-03-compaction" })
    expect(await reader.read()).toEqual({ done: true, value: undefined })

    // Also verify primary session/new auth failure cancelled mid-presentForeignError finalizes and allows subsequent turns.
    throwCheckpointAuth = false
    let failNewSessionWithAuth = true
    let secondPresentationEntered!: () => void
    const enteredSecondPresentation = new Promise<void>((resolve) => {
      secondPresentationEntered = resolve
    })
    let releaseSecondPresentation!: () => void
    const holdSecondPresentation = new Promise<void>((resolve) => {
      releaseSecondPresentation = resolve
    })
    let secondQuiescentResolved!: () => void
    const secondQuiescent = new Promise<void>((resolve) => {
      secondQuiescentResolved = resolve
    })
    let authHookPhase: "compaction" | "primary" | "done" = "primary"
    const primaryReleasedClaims: Array<{ readonly sessionID: string; readonly requestID?: string }> = []

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => {
        if (failNewSessionWithAuth) {
          throw new AcpError(-32000, "authentication required", undefined, "session/new", antigravityDialect)
        }
        return {
          sessionId: "foreign-after-cancel-1",
          modes: { availableModes: [{ id: "default", name: "Default" }], currentModeId: "default" },
        }
      },
      loadSession: async () => ({}),
      prompt: async () => ({ text: "recovered ok", thoughts: "", stopReason: "end_turn" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const driver2 = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: dir,
      storage: memoryStore(),
      openSession: async () => {
        const client = createV1CanonicalClient(engine, "antigravity")
        return {
          client,
          get alive() {
            return engine.alive
          },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => {
        throw new Error("unexpected spawnEngine")
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "antigravity-delegate",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      sessionParentage: verifiedChildParentage(PARENT),
      releaseClaim: (sessionID, requestID) => {
        primaryReleasedClaims.push({ sessionID, requestID })
      },
      onAuthEpochChange: async () => {
        if (authHookPhase === "primary") {
          authHookPhase = "done"
          secondPresentationEntered()
          await holdSecondPresentation
        }
      },
      onQuiescent: () => {
        secondQuiescentResolved()
      },
    })
    drivers.push(driver2)

    const stamp = simulatedNativeIds("antigravity")
    const primaryCall = stamp.call({ prompt: [userMsg("first attempt")], headers: headersFor(CHILD) })
    const result2 = await driver2.doStream({
      ...primaryCall,
      providerOptions: {
        antigravity: {
          ...(primaryCall.providerOptions?.["antigravity"] ?? {}),
          [NATIVE_CLAIM_REQUEST_KEY]: "req-r1-03-primary",
        },
      },
    })
    const reader2 = result2.stream.getReader()
    await enteredSecondPresentation

    expect(driver2.inFlightClaim(CHILD)).toBeUndefined()
    expect(primaryReleasedClaims).toContainEqual({ sessionID: CHILD, requestID: "req-r1-03-primary" })

    const cancel2 = reader2.cancel()
    releaseSecondPresentation()
    await cancel2
    await secondQuiescent

    expect(driver2.inFlightClaim(CHILD)).toBeUndefined()
    expect(driver2.ownsChild(CHILD)).toBe(false)
    expect(driver2.isIdle()).toBe(true)

    failNewSessionWithAuth = false
    const retryParts = await collect(
      (await driver2.doStream(stamp.call({ prompt: [userMsg("retry after cancel")], headers: headersFor(CHILD) }))).stream,
    )
    expect(retryParts.some((part) => part.type === "error")).toBe(false)
    expect(retryParts.some((part) => part.type === "finish")).toBe(true)
  })

  test("R1-04: pre-turn persistBinding failure rolls back newly claimed foreignToChild while preserving prior durable bindings", async () => {
    const dir = scratchDir()
    const CHILD_UNBOUND = "ses_child_rollback_unbound_01"
    const CHILD_BOUND = "ses_child_rollback_bound_0002"
    const CHILD_OTHER = "ses_child_rollback_other_0003"

    const baseStore = memoryStore()
    let failSetKeys = new Set<string>([`${BINDING_PREFIX}${CHILD_UNBOUND}`])
    const store: NativeDelegationStore = {
      get: (key) => baseStore.get(key),
      set: async (key, value) => {
        if (failSetKeys.has(key)) {
          throw new Error(`injected storage failure for ${key}`)
        }
        await baseStore.set(key, value)
      },
      remove: (key) => baseStore.remove(key),
    }

    const mintedIds = ["foreign-unbound-1", "foreign-unbound-1", "foreign-prior-1", "foreign-switch-cand-1", "foreign-switch-cand-1"]
    const promptedForeignIds: string[] = []
    const loadedForeignIds: string[] = []

    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => {
        const nextId = mintedIds.shift()
        if (nextId === undefined) throw new Error("unexpected extra newSession call")
        return {
          sessionId: nextId,
          modes: {
            availableModes: [{ id: "accept-edits", name: "Accept" }],
            currentModeId: "accept-edits",
          },
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "swe-2-high",
              options: [
                { value: "swe-2-high", name: "SWE-2" },
                { value: "swe-1-7-lightning-medium", name: "SWE-1.7 Lightning" },
              ],
            },
            {
              id: "thought_level",
              name: "Thinking",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [{ value: "high", name: "High" }],
            },
          ],
        }
      },
      loadSession: async (sessionId) => {
        loadedForeignIds.push(sessionId)
        return {
          modes: {
            availableModes: [{ id: "accept-edits", name: "Accept" }],
            currentModeId: "accept-edits",
          },
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "swe-2-high",
              options: [
                { value: "swe-2-high", name: "SWE-2" },
                { value: "swe-1-7-lightning-medium", name: "SWE-1.7 Lightning" },
              ],
            },
            {
              id: "thought_level",
              name: "Thinking",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [{ value: "high", name: "High" }],
            },
          ],
        }
      },
      prompt: async (sessionId) => {
        promptedForeignIds.push(sessionId)
        return { text: `ok:${sessionId}`, thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => {
        throw new AcpError(-32601, "unsupported", undefined, "session/set_config_option", devinDialect)
      },
      close: async () => {},
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: store,
      openSession: async () => {
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() {
            return engine.alive
          },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => {
        throw new Error("unexpected spawnEngine")
      },
      roleScope: async () => unrestrictedScope,
      sessionParentage: verifiedChildParentage(PARENT),
    })
    drivers.push(driver)

    const stamp = simulatedNativeIds("devin")

    // 1. Unbound child: initial persistBinding throws -> foreignToChild must roll back completely.
    const failedParts = await collect(
      (await driver.doStream(stamp.call({ prompt: [userMsg("unbound persist fails")], headers: headersFor(CHILD_UNBOUND) }))).stream,
    )
    expect(failedParts.some((part) => part.type === "error")).toBe(true)
    expect(promptedForeignIds).toEqual([])
    expect(driver.ownsChild(CHILD_UNBOUND)).toBe(false)
    expect(driver.inFlightClaim(CHILD_UNBOUND)).toBeUndefined()
    expect(await store.get(`${BINDING_PREFIX}${CHILD_UNBOUND}`)).toBeUndefined()

    // Re-enabling storage and minting the exact same foreign session ID ("foreign-unbound-1") succeeds with no orphan conflict.
    failSetKeys.clear()
    const recoveredUnbound = await collect(
      (await driver.doStream(stamp.call({ prompt: [userMsg("unbound retry succeeds")], headers: headersFor(CHILD_UNBOUND) }))).stream,
    )
    expect(recoveredUnbound.some((part) => part.type === "error")).toBe(false)
    expect(promptedForeignIds).toEqual(["foreign-unbound-1"])
    expect(driver.ownsChild(CHILD_UNBOUND)).toBe(true)

    // 2. Prior completed turn on CHILD_BOUND + failed pre-turn persistBinding on a model switch:
    //    switch candidate ID must roll back while prior durable binding ("foreign-prior-1") stays intact.
    const boundTurn1Prompt = [userMsg("turn 1 bound")]
    const boundTurn1 = await collect(
      (await driver.doStream(stamp.call({ prompt: boundTurn1Prompt, headers: headersFor(CHILD_BOUND) }))).stream,
    )
    expect(boundTurn1.some((part) => part.type === "error")).toBe(false)
    expect(driver.ownsChild(CHILD_BOUND)).toBe(true)
    const savedBeforeSwitch = readSessionBindingDocument(await store.get(`${BINDING_PREFIX}${CHILD_BOUND}`))
    expect(savedBeforeSwitch.kind).toBe("ok")
    if (savedBeforeSwitch.kind !== "ok") return
    expect(savedBeforeSwitch.binding.foreignSessionID).toBe("foreign-prior-1")
    expect(savedBeforeSwitch.binding.turn).toBe(1)

    // Inject failure on pending-switch persist (simulating failed pre-turn binding persistence on a switch).
    failSetKeys.add(`${PENDING_SWITCH_PREFIX}${CHILD_BOUND}`)
    const switchTurnPrompt = [
      ...boundTurn1Prompt,
      { role: "assistant" as const, content: [{ type: "text" as const, text: "ack" }] },
      userMsg("attempt model switch"),
    ]
    const switchBaseStamp = stamp.stamp(switchTurnPrompt)
    const failedSwitch = await collect(
      (
        await driver.doStream({
          prompt: switchTurnPrompt,
          headers: headersFor(CHILD_BOUND, "swe-1-7-lightning-medium#high"),
          providerOptions: {
            devin: {
              [NATIVE_CONSUMED_KEY]: {
                ...switchBaseStamp,
                evidence: "verified" as const,
                history: [
                  { id: switchBaseStamp.rows[0]!.id, kind: "user" as const, text: "turn 1 bound" },
                  { id: switchBaseStamp.rows[1]!.id, kind: "assistant" as const, text: "ack" },
                  { id: switchBaseStamp.rows[2]!.id, kind: "user" as const, text: "attempt model switch" },
                ],
              },
            },
          },
        })
      ).stream,
    )
    expect(failedSwitch.some((part) => part.type === "error")).toBe(true)
    expect(await store.get(`${PENDING_SWITCH_PREFIX}${CHILD_BOUND}`)).toBeUndefined()

    // Prior durable binding on CHILD_BOUND is completely preserved and ownsChild stays true.
    const savedAfterFailedSwitch = readSessionBindingDocument(await store.get(`${BINDING_PREFIX}${CHILD_BOUND}`))
    expect(savedAfterFailedSwitch.kind).toBe("ok")
    if (savedAfterFailedSwitch.kind === "ok") {
      expect(savedAfterFailedSwitch.binding.foreignSessionID).toBe("foreign-prior-1")
      expect(savedAfterFailedSwitch.binding.turn).toBe(1)
    }
    expect(driver.ownsChild(CHILD_BOUND)).toBe(true)

    // Prove "foreign-switch-cand-1" was NOT left orphaned in runtime.foreignToChild by reusing it on CHILD_OTHER.
    failSetKeys.clear()
    const otherChildResult = await collect(
      (await driver.doStream(stamp.call({ prompt: [userMsg("other child reuses id")], headers: headersFor(CHILD_OTHER) }))).stream,
    )
    expect(otherChildResult.some((part) => part.type === "error")).toBe(false)
    expect(promptedForeignIds).toContain("foreign-switch-cand-1")

    // Prove CHILD_BOUND can still continue cleanly on its preserved durable binding ("foreign-prior-1").
    const continuedBound = await collect(
      (
        await driver.doStream(
          stamp.call({
            prompt: [
              ...boundTurn1Prompt,
              { role: "assistant" as const, content: [{ type: "text" as const, text: "ack" }] },
              userMsg("continue on preserved binding"),
            ],
            headers: headersFor(CHILD_BOUND),
          }),
        )
      ).stream,
    )
    expect(continuedBound.some((part) => part.type === "error")).toBe(false)
    expect(promptedForeignIds.at(-1)).toBe("foreign-prior-1")
    expect(loadedForeignIds).not.toContain("foreign-switch-cand-1")
  })
})
