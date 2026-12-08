import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, devinDialect, type AcpEvents } from "../src/acp"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { registerStewardProviderRpc } from "../src/delegation/provider-rpc"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, devinProfile } from "../src/harness-profile"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { createSwitchSupport } from "../src/opencode/native-switch"
import { NATIVE_DELEGATION_KIND_HEADER, readSessionBindingDocument, runSyncedCompaction, serializeChildSteer } from "../src/opencode/provider-adapter"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import type { ResolvedBridgeMode } from "../src/project-options"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { FAKE_BIN, fakeEngineSpawn } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const FAKE_LAUNCHED = realPathOf(FAKE_BIN)
const FAKE_STAMP = { path: FAKE_LAUNCHED, version: null, source: "options" as const, identity: readArtifactIdentity(FAKE_LAUNCHED) }

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  return parts
}

describe("R1–R3 Gate 2 Challenger regressions", () => {
  test("R1: doStream cancel() during admitStream presentForeignError awaits finalize() before resolving", async () => {
    const storage = hostStorage()
    let releaseAuthWrite!: () => void
    const authWritePaused = new Promise<void>((resolve) => { releaseAuthWrite = resolve })
    let authWriteStarted!: () => void
    const authWriteStartedPromise = new Promise<void>((resolve) => { authWriteStarted = resolve })
    const origSet = storage.set.bind(storage)
    storage.set = async (key: string, value: unknown) => {
      if (key.includes("auth")) {
        authWriteStarted()
        await authWritePaused
      }
      return origSet(key, value)
    }

    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      permissions: [],
      model: { providerID: "devin", id: "swe-2-high" },
    }))

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-r1-cancel-present",
      profile: devinProfile,
      spawnEngine: async () => {
        throw new AcpError(
          -32001,
          "unauthorized",
          { [DEVIN_WIRE.meta.errorKind]: DEVIN_WIRE.errorKindValues.authRequired },
          "initialize",
          devinDialect,
        )
      },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("devin")
    const { stream } = await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": "ses_r1_cancel_present", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    }))
    const reader = stream.getReader()
    await authWriteStartedPromise

    let cancelResolved = false
    const cancelPromise = reader.cancel().then(() => { cancelResolved = true })
    await Bun.sleep(20)
    expect(cancelResolved).toBe(false)
    releaseAuthWrite()
    await cancelPromise
    expect(reg.language.isIdle()).toBe(true)
  })

  test("R1: foreignHarness switch pause does not claim foreignSessionID in new harness foreignToChild", async () => {
    const storage = hostStorage()
    const sessionID = "ses_r1_switch_claim"
    await storage.set(`root-bindings/${sessionID}`, {
      version: 1,
      harness: "devin",
      childSessionID: sessionID,
      foreignSessionID: "devin-foreign-999",
      turn: 1,
      phase: "acknowledged",
      digest: "d".repeat(64),
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_1"],
    })

    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
      id,
      permissions: [],
      model: { providerID: "antigravity", id: "gemini-4-hydrogen" },
    }))

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-r1-switch-claim",
      profile: antigravityProfile,
      spawnEngine: async () => { throw new Error("should not spawn") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const parts = await collect((await reg.language.doStream({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      providerOptions: {
        antigravity: {
          [NATIVE_CONSUMED_KEY]: {
            v: 1,
            rows: [{ id: "msg_1", kind: "user", text: "hi" }],
            system: [],
            role: { agent: "antigravity-delegate", system: "", updates: [] },
            history: "invalid",
          },
        },
      },
    })).stream)

    expect(parts.some((p) => p.type === "error")).toBe(true)
    expect(reg.driver.ownsChild(sessionID)).toBe(false)
  })

  test("R2: dynamic providers.setBridgeMode('same-provider') mid-session blocks cross-harness @devin-delegate on the SAME bound session", async () => {
    const storage = hostStorage()
    const host = pluginHostDouble({ storage })
    const directory = host.context.location.directory
    const sessionID = "ses_r2_same_session_toggle"
    Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
      id,
      location: { directory },
      agent: "build",
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" },
      permissions: [],
    }))
    const listing: Array<Record<string, unknown>> = [{ id: "msg_1", type: "user", text: "turn 1" }]
    Reflect.set(host.context.session, "context", async () => listing)

    const settingsStore = createProviderSettingsStore({ storage, secretStore: createMemorySecretStore() })
    const liveBridgeModes = new Map<string, ResolvedBridgeMode>()
    const trackedSettingsStore: typeof settingsStore = {
      ...settingsStore,
      setBridgeMode: async (scope, harnessId, bridgeMode) => {
        const result = await settingsStore.setBridgeMode(scope, harnessId, bridgeMode)
        const effective = await settingsStore.getEffectiveOverride({ kind: "project", directory }, harnessId)
        if (effective.bridgeMode !== undefined) liveBridgeModes.set(harnessId, effective.bridgeMode)
        return result
      },
    }
    const oauth = createOAuthIntegrationController({
      profiles: [antigravityProfile],
      storage,
      settingsStore,
      cwd: directory,
      resolveBinary: () => FAKE_LAUNCHED,
      onAuthChanged: async () => {},
    })

    let capturedEvents: AcpEvents | undefined
    let rememberedNonce: string | undefined
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-r2-mid-toggle",
      profile: antigravityProfile,
      resolveBridge: () => liveBridgeModes.get("antigravity") ?? true,
      bridgeCatalog: async () => ({
        profiles: [antigravityProfile],
        agents: [
          { id: "build", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "devin-delegate", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" }, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "general", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
        ],
        models: [
          { providerID: "antigravity", id: "gemini-4-hydrogen", enabled: true },
          { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
        ],
        tools: [{ name: "subagent", input: {} }],
        parentSessionRules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      openSession: async (input) => {
        capturedEvents = input.events
        const client = createV1CanonicalClient({
          alive: true,
          newSession: async () => ({
            sessionId: "agy-mid-1",
            configOptions: [
              { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
              { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] },
            ],
          }),
          loadSession: async () => ({}),
          listSessions: async () => ({ sessions: [] }),
          prompt: async (sid, content) => {
            const raw = typeof content === "string" ? content : ""
            const nonceMatch = /([0-9a-f-]{36})/.exec(raw)
            if (nonceMatch?.[1] !== undefined) rememberedNonce = nonceMatch[1]
            const reply = `\`\`\`hivemind-bridge\n${JSON.stringify({ nonce: rememberedNonce ?? "unknown", capability: "delegate", target: { agent: "devin-delegate" }, prompt: "devin check" })}\n\`\`\``
            capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } }, {})
            return { text: reply, thoughts: "", stopReason: "end_turn" }
          },
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }, "antigravity")
        return {
          client,
          alive: true,
          provenance: FAKE_STAMP,
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } }, initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } } },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })

    const rpcDisp = await registerStewardProviderRpc({
      rpc: host.context.rpc,
      hostLabel: "test",
      cwd: directory,
      profiles: [antigravityProfile],
      settingsStore: trackedSettingsStore,
      oauth,
      storage,
      acpBinary: { antigravity: FAKE_STAMP },
      resolveBinaryFor: () => FAKE_STAMP,
      resolveDetectedFor: () => FAKE_LAUNCHED,
      resolveBridgeFor: (_p, override) => override ?? true,
      onCatalogInvalidate: async () => {},
      onProviderReload: async () => {},
    })
    cleanups.push(async () => {
      await rpcDisp.dispose()
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("antigravity")
    const t1 = await collect((await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
    }, { ids: ["msg_1"] }))).stream)
    expect(t1.some((p) => p.type === "tool-call" && p.toolName === "subagent")).toBe(true)

    const rpcReg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
    expect(rpcReg).toBeDefined()
    await rpcReg!.handlers["providers.setBridgeMode"]!(
      { scope: { kind: "project", directory }, harnessId: "antigravity", bridge: "same-provider" },
      { signal: new AbortController().signal, error: (kind: string, message: string) => ({ kind, message }) },
    )

    listing.push({ id: "msg_a1", type: "assistant", text: "ok" }, { id: "msg_2", type: "user", text: "turn 2" })
    const t2 = await collect((await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "turn 2" }] },
      ],
    }, { ids: ["msg_1", "msg_a1", "msg_2"] }))).stream)
    expect(t2.some((p) => p.type === "tool-call")).toBe(false)
  })

  test("R3: /compact timeout on slash-command harness cancels foreign prompt so next turn on live session does not wedge", async () => {
    const storage = hostStorage()
    const sessionID = "ses_r3_compact_timeout_live"
    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
      id,
      permissions: [],
      model: { providerID: "antigravity", id: "gemini-4-hydrogen" },
    }))
    Reflect.set(host.context.session, "context", async () => [
      { id: "msg_1", type: "user", text: "first" },
      { id: "msg_2", type: "assistant", text: "ok" },
      { id: "msg_3", type: "user", text: "after timeout" },
    ])

    let capturedEvents: AcpEvents | undefined
    let cancelledCalls = 0
    let releaseCompact!: (outcome: { text: string; thoughts: string; stopReason: string }) => void
    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "agy-wedge-1",
        configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }],
      }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sid, content) => {
        const text = typeof content === "string" ? content : ""
        if (text === "/compact") {
          return new Promise((resolve) => { releaseCompact = resolve })
        }
        capturedEvents?.onUpdate?.(sid, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] }, {})
        capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
        return { text: "ok", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {
        cancelledCalls += 1
        releaseCompact?.({ text: "", thoughts: "", stopReason: "cancelled" })
      },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {
        releaseCompact?.({ text: "", thoughts: "", stopReason: "cancelled" })
      },
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-r3-compact-wedge",
      profile: antigravityProfile,
      openSession: async (input) => {
        capturedEvents = input.events
        const client = createV1CanonicalClient(engine, "antigravity")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } }, initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } } },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("antigravity")
    await collect((await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }],
    }, { ids: ["msg_1"] }))).stream)

    const compactRes = await runSyncedCompaction(reg.driver, { sessionID, pendingInputs: [], timeoutMs: 25 })
    expect(compactRes).toEqual({ kind: "fallback", reason: "compaction-timeout" })
    expect(cancelledCalls).toBe(1)

    const nextTurnParts = await collect((await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "first" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "after timeout" }] },
      ],
    }, { ids: ["msg_1", "msg_2", "msg_3"] }))).stream)
    expect(nextTurnParts.some((p) => p.type === "error")).toBe(false)
  })

  test("R3: seedContextBound resolves operator contextLimits across #variant and provider/prefixed model selections", async () => {
    const sw = createSwitchSupport({
      profile: antigravityProfile,
      cwd: "/tmp/proj",
      evidenceKey: "catalog-evidence/antigravity",
      storage: { get: async () => undefined },
      journal: () => {},
      live: () => ({ running: false, boundAuthEpoch: 0, knownAuthEpoch: 0 }),
      sessionCatalogs: new Map(),
      writeEvidenceRow: () => {},
      evidenceQueue: async () => {},
    })

    expect(await sw.seedContextBound("ses_1", "gemini-4-neon", { contextLimits: { "gemini-4-neon": 50_000 } })).toEqual({
      tokens: 50_000,
      source: "operator-override",
    })
    expect(await sw.seedContextBound("ses_2", "gemini-4-neon#xhigh", { contextLimits: { "gemini-4-neon": 50_000 } })).toEqual({
      tokens: 50_000,
      source: "operator-override",
    })
    expect(await sw.seedContextBound("ses_3", "antigravity/gemini-4-neon#xhigh", { contextLimits: { "gemini-4-neon": 50_000 } })).toEqual({
      tokens: 50_000,
      source: "operator-override",
    })
  })

  test("R3: serializeChildSteer while prior turn is in phase:'admission' preempts/waits cleanly without failing steered doStream", async () => {
    const storage = hostStorage()
    const childID = "ses_r3_steer_adm"
    const host = pluginHostDouble({ storage })
    let delaySessionGet = false
    let releaseSessionGet!: () => void
    let sessionGetEntered!: () => void
    const sessionGetEnteredPromise = new Promise<void>((resolve) => { sessionGetEntered = resolve })
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      if (delaySessionGet && sessionID === childID) {
        sessionGetEntered()
        await new Promise<void>((resolve) => { releaseSessionGet = resolve })
      }
      return { id: sessionID, parentID: "ses_root", model: { providerID: "devin", id: "swe-2-high" } }
    })

    let promptCalls = 0
    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: "devin-adm-1", modes: { availableModes: [{ id: "accept-edits", name: "Accept Edits" }], currentModeId: "accept-edits" } }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async () => {
        promptCalls += 1
        return { text: `ok-${promptCalls}`, thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-r3-steer-adm",
      profile: devinProfile,
      openSession: async () => {
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } }, initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } } },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("devin")
    delaySessionGet = true
    const steer1StreamPromise = reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": childID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "steer 1" }] }],
    }))
    await sessionGetEnteredPromise
    delaySessionGet = false

    const prevSteerTimeout = process.env.ND_STEER_SETTLE_MS
    process.env.ND_STEER_SETTLE_MS = "100"
    try {
      const steer2Promise = serializeChildSteer(reg.driver, { childSessionID: childID })
      const steer2DoStreamPromise = reg.language.doStream(stamp.call({
        headers: { "x-opencode-session-id": childID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text: "steer 2" }] }],
      }))
      await Bun.sleep(30)
      releaseSessionGet()
      const [, s2Parts] = await Promise.all([
        steer1StreamPromise.then((r) => collect(r.stream)),
        steer2DoStreamPromise.then((r) => collect(r.stream)),
        steer2Promise,
      ])
      expect(s2Parts.some((p) => p.type === "error")).toBe(false)
    } finally {
      if (prevSteerTimeout === undefined) delete process.env.ND_STEER_SETTLE_MS
      else process.env.ND_STEER_SETTLE_MS = prevSteerTimeout
    }
  })

  test("R3: idle ses_fsub* promotes cleanly via createV1CanonicalClient + FAKE_BIN persisting consumedInputs, and active ses_fsub* mid-run steer refuses fail-closed", async () => {
    const storage = hostStorage()
    const fsubIdleID = "ses_fsub0123456789abcdef0199"
    const fsubRunningID = "ses_fsub0123456789abcdef0198"
    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      ...(sessionID === fsubIdleID || sessionID === fsubRunningID ? { parentID: "ses_parent" } : {}),
      model: { providerID: "devin", id: "swe-2-high" },
    }))
    const spawnFake = fakeEngineSpawn({ dialect: "devin" })
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-r3-fsub-consumed",
      profile: devinProfile,
      openSession: async (input) => {
        const engine = await spawnFake(input)
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: engine.clientCapabilities,
            initialized: engine.initialized,
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("devin")
    await collect((await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": "ses_parent", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "boot parent" }] }],
    }, { ids: ["msg_p1"] }))).stream)

    await storage.set(`bindings/${fsubIdleID}`, {
      version: 1,
      harness: "devin",
      childSessionID: fsubIdleID,
      foreignSessionID: "devin-parent-1",
      turn: 1,
      phase: "acknowledged",
      digest: "d".repeat(64),
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_p1", "msg_replay_1"],
      foreignExecuted: true,
      foreignSubagent: {
        toolCallId: "tc_1",
        parentSessionID: "ses_parent",
        foreignSessionId: "devin-child-1",
        status: "idle",
        replayPromptId: "msg_replay_1",
      },
    })

    const followUpPrompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "follow-up 1" }] }]
    const followUpBase = stamp.stamp(followUpPrompt, { ids: ["msg_followup_1"] })
    const followUpParts = await collect((await reg.language.doStream({
      headers: { "x-opencode-session-id": fsubIdleID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: followUpPrompt,
      providerOptions: {
        devin: {
          [NATIVE_CONSUMED_KEY]: {
            ...followUpBase,
            evidence: "verified",
            history: [{ id: "msg_followup_1", kind: "user", text: "follow-up 1" }],
          },
        },
      },
    })).stream)
    expect(followUpParts.some((p) => p.type === "error")).toBe(false)

    const updated = readSessionBindingDocument(await storage.get(`bindings/${fsubIdleID}`))
    expect(updated.kind).toBe("ok")
    if (updated.kind === "ok") {
      expect(updated.binding.childSessionID).toBe(fsubIdleID)
      expect(updated.binding.kind).toBe("owned-trajectory")
      expect(updated.binding).not.toHaveProperty("foreignExecuted")
      expect(updated.binding.consumedInputs).toContain("msg_followup_1")
    }

    await storage.set(`bindings/${fsubRunningID}`, {
      version: 1,
      harness: "devin",
      childSessionID: fsubRunningID,
      foreignSessionID: "devin-parent-2",
      turn: 1,
      phase: "acknowledged",
      digest: "e".repeat(64),
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_p1", "msg_replay_2"],
      foreignExecuted: true,
      foreignSubagent: {
        toolCallId: "tc_2",
        parentSessionID: "ses_parent",
        foreignSessionId: "devin-child-2",
        status: "running",
        replayPromptId: "msg_replay_2",
      },
    })

    // Under ADR-016B, prompt hook & serializeChildSteer downgrade/skip active ses_fsub* cleanly without throwing.
    const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    const steerEvent = { sessionID: fsubRunningID, delivery: "steer", prompt: { text: "steer running fsub" } }
    await expect(promptHook!.callback(steerEvent)).resolves.toBeUndefined()
    expect(steerEvent.delivery).toBe("queue")
    await expect(
      serializeChildSteer(reg.driver, { childSessionID: fsubRunningID }),
    ).resolves.toBe("skipped")
  })
})
