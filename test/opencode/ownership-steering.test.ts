import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createDispatchCell } from "../../src/delegation/dispatch-cell"
import { createInboxSteerState, handleInboxSteerEvent } from "../../src/delegation/inbox-steering"
import {
  handleChildSteerPrompt,
  registerHarnessDelegation,
  type ChildSteerPromptEvent,
} from "../../src/delegation/native-registration"
import { createOpenCodeSubagentPort } from "../../src/delegation/subagent-port"
import type { AcpEvents } from "../../src/acp"
import type { HarnessEngine } from "../../src/engine-port"
import { antigravityProfile } from "../../src/harness-antigravity"
import { cursorProfile, devinProfile } from "../../src/harness-profile"
import { createV1CanonicalClient } from "../../src/harnesses/v1-session"
import { NATIVE_CONSUMED_KEY, readConsumedStamp } from "../../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  createNativeDelegationDriver,
  createSessionOwnershipRegistry,
  serializeChildSteer,
} from "../../src/opencode/provider-adapter"
import { inspectChild, readNativeCheckpoint } from "../../src/opencode/runtime/inspection"
import { evictSessionMaps } from "../../src/opencode/runtime/lifecycle"
import {
  normalizeSteerSelection,
  sameSteerSelection,
  shouldQueueSteer,
} from "../../src/opencode/runtime/session-ownership"
import { readSessionBindingDocument } from "../../src/opencode/runtime/binding-format"
import { runtimeForDriver } from "../../src/opencode/runtime/state"
import { clearTurnSinks } from "../../src/opencode/runtime/turn-sinks"
import { createForeignSubagentReplayChannel } from "../../src/opencode/foreign-subagent-replay"
import { AcpError } from "../../src/acp"
import { isPlainRecord } from "../../src/protocol/plain-record"
import { simulatedNativeIds } from "../support/native-inputs"
import { hostStorage, pluginHostDouble } from "../support/plugin-host"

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

const makeSimpleCanonicalSession = (harness: string, foreignSessionID: string) => {
  const eventsRef: { onUpdate?: AcpEvents["onUpdate"] } = {}
  const client = createV1CanonicalClient(
    {
      alive: true,
      newSession: async () => ({
        sessionId: foreignSessionID,
        modes: {
          currentModeId: harness === "devin" ? devinProfile.delegatedMode : antigravityProfile.delegatedMode,
          availableModes: [{ id: harness === "devin" ? devinProfile.delegatedMode : antigravityProfile.delegatedMode, name: "Default" }],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: harness === "devin" ? "swe-2-high" : "gemini-4-hydrogen",
            options: [
              { value: harness === "devin" ? "swe-2-high" : "gemini-4-hydrogen", name: "Default" },
            ],
          },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async (sid) => {
        eventsRef.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${harness} ok` } }, {})
        return { text: `${harness} ok`, thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    } satisfies HarnessEngine,
    harness,
  )
  return {
    client,
    setEvents: (onUpdate: AcpEvents["onUpdate"]) => {
      eventsRef.onUpdate = onUpdate
    },
  }
}

const withHistoryStamp = (
  call: ReturnType<ReturnType<typeof simulatedNativeIds>["call"]>,
  provider: string,
  history: ReadonlyArray<{ readonly id: string; readonly kind: "user" | "assistant" | "compaction"; readonly text: string }>,
) => {
  const rawProviderOpts = call.providerOptions?.[provider]
  const rawStamp = isPlainRecord(rawProviderOpts) ? rawProviderOpts[NATIVE_CONSUMED_KEY] : undefined
  if (isPlainRecord(rawStamp)) {
    Reflect.set(rawStamp, "evidence", "verified")
    Reflect.set(rawStamp, "history", history.map((h) => ({ id: h.id, kind: h.kind, text: h.text })))
  }
  return call
}

describe("M3 R1/R3: SessionOwnershipRegistry, cross-driver eviction, exception-free steering & ses_fsub* parity", () => {
  test("cross-harness settlement & un-scoped native execution evict stale driver caches while keeping durable KV (BUG-2)", async () => {
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const sessionID = "ses_bug2_evict"

    const devinDriver = createNativeDelegationDriver(
      {
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => ({ kind: "root" }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async ({ events }) => {
          const mock = makeSimpleCanonicalSession("devin", "devin-foreign-1")
          mock.setEvents(events.onUpdate)
          return {
            client: mock.client,
            alive: true,
            provenance: { source: "options", path: "/fake/devin", version: "1.0.0" },
            capabilities: {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            },
            close: mock.client.close,
          }
        },
      },
      { ownershipRegistry },
    )
    const agyDriver = createNativeDelegationDriver(
      {
        profile: antigravityProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => ({ kind: "root" }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async ({ events }) => {
          const mock = makeSimpleCanonicalSession("antigravity", "agy-foreign-1")
          mock.setEvents(events.onUpdate)
          return {
            client: mock.client,
            alive: true,
            provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
            capabilities: {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            },
            close: mock.client.close,
          }
        },
      },
      { ownershipRegistry },
    )
    cleanups.push(async () => {
      await devinDriver.close()
      await agyDriver.close()
    })

    const devinStamp = simulatedNativeIds("devin")
    await collect(
      (
        await devinDriver.doStream(
          devinStamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1 on devin" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )
    expect(devinDriver.ownsChild(sessionID)).toBe(true)
    expect(await storage.get(`root-bindings/${sessionID}`)).toBeDefined()

    const agyStamp = simulatedNativeIds("antigravity")
    await collect(
      (
        await agyDriver.doStream(
          withHistoryStamp(
            agyStamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1 on devin" }] },
                  { role: "assistant", content: [{ type: "text", text: "devin ok" }] },
                  { role: "user", content: [{ type: "text", text: "turn 2 on antigravity" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "antigravity",
            [
              { id: "msg_1", kind: "user", text: "turn 1 on devin" },
              { id: "msg_a1", kind: "assistant", text: "devin ok" },
              { id: "msg_2", kind: "user", text: "turn 2 on antigravity" },
            ],
          ),
        )
      ).stream,
    )
    expect(agyDriver.ownsChild(sessionID)).toBe(true)
    expect(devinDriver.ownsChild(sessionID)).toBe(false)
    expect(await storage.get(`root-bindings/${sessionID}`)).toBeDefined()

    ownershipRegistry.evictOtherDrivers(sessionID, { kind: "native", providerID: "openai" })
    expect(agyDriver.ownsChild(sessionID)).toBe(false)
    expect(devinDriver.ownsChild(sessionID)).toBe(false)
    expect(await storage.get(`root-bindings/${sessionID}`)).toBeDefined()

    ownershipRegistry.forgetSession(sessionID)
    expect(ownershipRegistry.activeStateOf(sessionID)).toBeUndefined()
  })

  test("handleChildSteerPrompt never throws and queues diverging variant/agent/provider/subagent steers (ADR-016B, BUG-1)", async () => {
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const devinDriver = createNativeDelegationDriver(
      { profile: devinProfile, cwd: "/tmp/repo", storage, spawnEngine: async () => { throw new Error("unused") } },
      { ownershipRegistry },
    )
    const agyDriver = createNativeDelegationDriver(
      { profile: antigravityProfile, cwd: "/tmp/repo", storage, spawnEngine: async () => { throw new Error("unused") } },
      { ownershipRegistry },
    )
    cleanups.push(async () => {
      await devinDriver.close()
      await agyDriver.close()
    })

    const sessionID = "ses_steer_queue"
    const host = pluginHostDouble({ storage })
    let currentSession: Record<string, unknown> = {
      id: sessionID,
      agent: "build",
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "high" },
    }
    Reflect.set(host.context.session, "get", async () => currentSession)
    const ctx = host.context
    const targets = [
      { profile: antigravityProfile, cell: createDispatchCell(antigravityProfile.provider, antigravityProfile.sentinelModel), driver: agyDriver },
      { profile: devinProfile, cell: createDispatchCell(devinProfile.provider, devinProfile.sentinelModel), driver: devinDriver },
    ]

    ownershipRegistry.beginTurn({
      sessionID,
      harness: "antigravity",
      turnId: "turn_1",
      transportRef: "gemini-4-hydrogen#high",
      modeAgent: "build",
      startedAt: Date.now(),
    })

    const matchingEvent: ChildSteerPromptEvent = { sessionID, delivery: "steer", messageID: "m1" }
    await handleChildSteerPrompt(ctx, matchingEvent, targets, ownershipRegistry)
    expect(matchingEvent.delivery).toBe("queue")

    currentSession = {
      id: sessionID,
      agent: "build",
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "low" },
    }
    const variantDiverge: ChildSteerPromptEvent = { sessionID, delivery: "steer", messageID: "m2" }
    await handleChildSteerPrompt(ctx, variantDiverge, targets, ownershipRegistry)
    expect(variantDiverge.delivery).toBe("queue")

    currentSession = {
      id: sessionID,
      agent: "plan",
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "high" },
    }
    const agentDiverge: ChildSteerPromptEvent = { sessionID, delivery: "steer", messageID: "m3" }
    await handleChildSteerPrompt(ctx, agentDiverge, targets, ownershipRegistry)
    expect(agentDiverge.delivery).toBe("queue")

    currentSession = {
      id: sessionID,
      agent: "build",
      model: { providerID: "openai", id: "gpt-6.2-sol", variant: "xhigh" },
    }
    const providerDiverge: ChildSteerPromptEvent = { sessionID, delivery: "steer", messageID: "m4" }
    await handleChildSteerPrompt(ctx, providerDiverge, targets, ownershipRegistry)
    expect(providerDiverge.delivery).toBe("queue")

    currentSession = {
      id: sessionID,
      agent: "build",
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "high" },
    }
    ownershipRegistry.setForegroundSubagent(sessionID, "call_fg_1", true)
    const fgEvent: ChildSteerPromptEvent = { sessionID, delivery: "steer", messageID: "m5" }
    await handleChildSteerPrompt(ctx, fgEvent, targets, ownershipRegistry)
    expect(fgEvent.delivery).toBe("queue")
    ownershipRegistry.setForegroundSubagent(sessionID, "call_fg_1", false)

    ownershipRegistry.endTurn(sessionID, "antigravity", "turn_1")
    const idleEvent: ChildSteerPromptEvent = { sessionID, delivery: "steer", messageID: "m_idle" }
    await handleChildSteerPrompt(ctx, idleEvent, targets, ownershipRegistry)
    expect(idleEvent.delivery).toBe("steer")
    const fsubID = "ses_fsub_active"
    ownershipRegistry.beginTurn({
      sessionID: fsubID,
      harness: "antigravity",
      turnId: "replay_tool_1",
      transportRef: "",
      modeAgent: "subagent",
      startedAt: Date.now(),
    })
    const fsubEvent: ChildSteerPromptEvent = { sessionID: fsubID, delivery: "steer", messageID: "m6" }
    await handleChildSteerPrompt(ctx, fsubEvent, targets, ownershipRegistry)
    expect(fsubEvent.delivery).toBe("queue")
  })

  test("handleInboxSteerEvent and serializeChildSteer skip evicted drivers and ForeignObservedChildBinding cleanly", async () => {
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const childID = "ses_fsub_steer_skip"
    await storage.set(`bindings/${childID}`, {
      kind: "foreign-observed-child",
      version: 1,
      harness: "devin",
      childSessionID: childID,
      foreignSessionID: "devin-parent-1",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: "ses_parent_1",
        foreignSessionId: "devin-parent-1",
        toolCallId: "tc_1",
        status: "running",
      },
    })
    const devinDriver = createNativeDelegationDriver(
      { profile: devinProfile, cwd: "/tmp/repo", storage, spawnEngine: async () => { throw new Error("unused") } },
      { ownershipRegistry },
    )
    cleanups.push(async () => devinDriver.close())

    expect(await serializeChildSteer(devinDriver, { childSessionID: childID, selection: "swe-2-high" })).toBe("skipped")

    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    const steerErrors: unknown[] = []
    ownershipRegistry.beginTurn({
      sessionID: childID,
      harness: "antigravity",
      turnId: "turn_agy",
      transportRef: "gemini-4-hydrogen",
      modeAgent: "build",
      startedAt: Date.now(),
    })
    const handled = handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        data: { sessionID: childID, inboxID: "msg_steer_1", item: { type: "user", delivery: "steer", payload: {} } },
      },
      [{ profile: devinProfile, cell, driver: devinDriver }],
      createInboxSteerState(),
      (_sid, err) => steerErrors.push(err),
      ownershipRegistry,
    )
    expect(handled).toBe(true)
    await Bun.sleep(15)
    expect(steerErrors).toEqual([])
  })

  test("readNativeCheckpoint and inspectChild report unbound for ForeignObservedChildBinding and bound after promotion (BUG-12)", async () => {
    const storage = hostStorage()
    const childID = "ses_fsub_inspect"
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage,
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => driver.close())
    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return

    await storage.set(`bindings/${childID}`, {
      kind: "foreign-observed-child",
      version: 1,
      harness: "devin",
      childSessionID: childID,
      foreignSessionID: "foreign-parent-1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      foreignExecuted: true,
      foreignSubagent: { parentSessionID: "ses_parent", foreignSessionId: "foreign-parent-1", toolCallId: "tc_1", status: "idle" },
    })
    expect(await readNativeCheckpoint(runtime, childID)).toEqual({ kind: "unbound" })
    expect(await inspectChild(runtime, childID)).toEqual({ kind: "unbound" })

    await storage.set(`bindings/${childID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: childID,
      foreignSessionID: "foreign-promoted-1",
      turn: 1,
      phase: "acknowledged",
      digest: "d2",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_1"],
      promotedFromForeignObserved: true,
    })
    const checkpoint = await readNativeCheckpoint(runtime, childID)
    expect(checkpoint.kind).toBe("bound")
    const inspection = await inspectChild(runtime, childID)
    expect(inspection.kind).toBe("bound")
  })

  test("parent context hook projects promoted ses_fsub* <background-result> rows while suppressing unpromoted ones (BUG-13)", async () => {
    const storage = hostStorage()
    const host = pluginHostDouble({ storage })
    const parentID = "ses_parent_wake"
    const promotedID = "ses_fsub00000000000000000001"
    const unpromotedID = "ses_fsub00000000000000000002"

    await storage.set(`bindings/${promotedID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: promotedID,
      foreignSessionID: "devin-promoted-1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      promotedFromForeignObserved: true,
    })
    await storage.set(`bindings/${unpromotedID}`, {
      kind: "foreign-observed-child",
      version: 1,
      harness: "devin",
      childSessionID: unpromotedID,
      foreignSessionID: "devin-parent-1",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      foreignExecuted: true,
      foreignSubagent: { parentSessionID: parentID, foreignSessionId: "devin-parent-1", toolCallId: "tc_idle", status: "idle" },
    })

    Reflect.set(host.context.session, "context", async () => [
      { id: "msg_1", type: "user", text: "delegate work" },
      {
        id: "msg_bg_promoted",
        type: "synthetic",
        text: `<background-result childID="${promotedID}">done promoted</background-result>`,
        metadata: { source: "subagent", childID: promotedID, state: "completed" },
      },
      {
        id: "msg_bg_unpromoted",
        type: "synthetic",
        text: `<background-result childID="${unpromotedID}">done unpromoted</background-result>`,
        metadata: { source: "subagent", childID: unpromotedID, state: "completed" },
      },
    ])

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-promoted-wake",
      profile: devinProfile,
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const options: Record<string, unknown> = {}
    const contextHooks = host.sessionHooks.filter((hook) => hook.name === "context")
    expect(contextHooks.length).toBeGreaterThan(0)
    await contextHooks[contextHooks.length - 1]!.callback({
      sessionID: parentID,
      agent: "build",
      model: { providerID: "devin", id: "swe-2-high" },
      system: [],
      options,
      messages: [
        { id: "msg_1", role: "user", content: [{ type: "text", text: "delegate work" }] },
        { id: "msg_bg_promoted", role: "user", content: [{ type: "text", text: "promoted notice" }] },
        { id: "msg_bg_unpromoted", role: "user", content: [{ type: "text", text: "unpromoted notice" }] },
      ],
    })

    const stamp = readConsumedStamp(options[NATIVE_CONSUMED_KEY])
    expect(stamp.kind).toBe("ok")
    if (stamp.kind !== "ok") return
    expect(stamp.stamp.rows.find((row) => row.id === "msg_bg_promoted")?.kind).toBe("synthetic")
    expect(stamp.stamp.rows.find((row) => row.id === "msg_bg_unpromoted")?.kind).toBe("foreign-notice")
    expect(Array.isArray(stamp.stamp.history) ? stamp.stamp.history.find((row) => row.id === "msg_bg_promoted")?.kind : undefined).toBe("user")
    expect(Array.isArray(stamp.stamp.history) ? stamp.stamp.history.find((row) => row.id === "msg_bg_unpromoted")?.kind : undefined).toBe("foreign-subagent")
  })

  test("subagentPort.registerSelectionObserver and execute.before invoke authorizeAndObserveSubagentToolCall (BUG-15)", async () => {
    const storage = hostStorage()
    const host = pluginHostDouble({ storage })
    let capturedBefore: ((event: { readonly tool: string; readonly sessionID?: string; readonly id?: string; readonly input: unknown }) => void | Promise<void>) | undefined
    const origToolHook = host.context.tool.hook.bind(host.context.tool)
    Reflect.set(host.context.tool, "hook", async (name: string, fn: (event: unknown) => unknown) => {
      if (name === "execute.before") {
        capturedBefore = async (ev) => {
          await fn(ev)
        }
      }
      return Reflect.apply(origToolHook, host.context.tool, [name, fn])
    })
    const subagentPort = createOpenCodeSubagentPort(host.context)
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-selection-observer",
      profile: devinProfile,
      subagentPort,
      registerSelectionObserver: subagentPort.registerSelectionObserver,
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    expect(capturedBefore).toBeDefined()
    if (capturedBefore === undefined) return

    let rejected: unknown
    try {
      await capturedBefore({
        tool: "subagent",
        sessionID: "ses_parent_obs",
        id: "call_bad",
        input: { agent: "devin-delegate", model: "devin-native/swe-2" },
      })
    } catch (error) {
      rejected = error
    }
    expect(rejected).toBeInstanceOf(Error)
    expect(rejected instanceof Error ? rejected.message : "").toContain("legacy-namespace-refused")

    await capturedBefore({
      tool: "subagent",
      sessionID: "ses_parent_obs",
      id: "call_good",
      input: { agent: "devin-delegate", model: "devin/swe-2-high", sessionID: "ses_child_obs" },
    })

    // Also prove subagentPort.executeSubagent runs the registered observer and guard.
    let observedPortArgs: Record<string, unknown> | undefined
    Reflect.set(host.context, "tool", {
      list: async () => [
        {
          id: "subagent",
          execute: async (input: unknown) => {
            observedPortArgs = isPlainRecord(input) ? input : {}
            return {
              content: "ok",
              metadata: { sessionID: "ses_child_from_port", status: "completed" },
            }
          },
        },
      ],
    })
    const result = await subagentPort.executeSubagent(
      {
        parentSessionID: "ses_parent_obs",
        agent: "devin-delegate",
        model: "devin/swe-2-high",
        description: "subtask",
        prompt: "run",
      },
      new AbortController().signal,
    )
    expect(observedPortArgs?.agent).toBe("devin-delegate")
    expect(result.sessionID).toBe("ses_child_from_port")
  })

  test("normalizeSteerSelection, sameSteerSelection & shouldQueueSteer handle #default, bare vs catalog default effort, and sentinel switches", () => {
    expect(normalizeSteerSelection("antigravity/gemini-4-neon#default")).toEqual({
      providerID: "antigravity",
      modelID: "gemini-4-neon",
    })
    expect(normalizeSteerSelection("gemini-4-neon#default", "antigravity")).toEqual({
      providerID: "antigravity",
      modelID: "gemini-4-neon",
    })
    expect(normalizeSteerSelection({ providerID: "antigravity", id: "gemini-4-neon", variant: "default" })).toEqual({
      providerID: "antigravity",
      modelID: "gemini-4-neon",
    })
    expect(normalizeSteerSelection({ providerID: "antigravity", id: "gemini-4-neon", variant: "high" })).toEqual({
      providerID: "antigravity",
      modelID: "gemini-4-neon",
      variant: "high",
    })

    const bare = normalizeSteerSelection("antigravity/gemini-4-neon")!
    const withDefault = normalizeSteerSelection("antigravity/gemini-4-neon#default")!
    const withHigh = normalizeSteerSelection("antigravity/gemini-4-neon#high")!
    const withLow = normalizeSteerSelection("antigravity/gemini-4-neon#low")!
    const sentinel = normalizeSteerSelection("antigravity/nd-delegate")!
    const otherProvider = normalizeSteerSelection("openai/gemini-4-neon")!

    expect(sameSteerSelection(bare, withDefault)).toBe(true)
    expect(sameSteerSelection(bare, withHigh, { defaultEffort: "high" })).toBe(true)
    expect(sameSteerSelection(withHigh, bare, { defaultEffort: "high" })).toBe(true)
    expect(sameSteerSelection(bare, withLow, { defaultEffort: "high" })).toBe(false)
    expect(sameSteerSelection(withHigh, withLow, { defaultEffort: "high" })).toBe(false)
    expect(sameSteerSelection(sentinel, bare, { sentinelModel: "nd-delegate" })).toBe(false)
    expect(sameSteerSelection(bare, sentinel, { sentinelModel: "nd-delegate" })).toBe(false)
    expect(sameSteerSelection(sentinel, sentinel, { sentinelModel: "nd-delegate" })).toBe(true)
    expect(sameSteerSelection(bare, otherProvider)).toBe(false)

    const registry = createSessionOwnershipRegistry()
    registry.beginTurn({
      sessionID: "ses_norm_1",
      harness: "antigravity",
      turnId: "turn_norm_1",
      transportRef: "gemini-4-neon#high",
      modeAgent: "build",
      startedAt: Date.now(),
      selection: bare,
      defaultEffort: "high",
    })
    const state = registry.activeStateOf("ses_norm_1")
    expect(shouldQueueSteer({
      ownership: state,
      activeProviderID: "antigravity",
      incomingSelection: withHigh,
      incomingAgent: "build",
      sentinelModel: "nd-delegate",
    })).toBe(false)
    expect(shouldQueueSteer({
      ownership: state,
      activeProviderID: "antigravity",
      incomingSelection: withDefault,
      incomingAgent: "build",
      sentinelModel: "nd-delegate",
    })).toBe(false)
    expect(shouldQueueSteer({
      ownership: state,
      activeProviderID: "antigravity",
      incomingSelection: withLow,
      incomingAgent: "build",
      sentinelModel: "nd-delegate",
    })).toBe(true)
    expect(shouldQueueSteer({
      ownership: state,
      activeProviderID: "antigravity",
      incomingSelection: sentinel,
      incomingAgent: "build",
      sentinelModel: "nd-delegate",
    })).toBe(true)
    expect(shouldQueueSteer({
      ownership: state,
      activeProviderID: "antigravity",
      incomingSelection: bare,
      incomingAgent: "plan",
      sentinelModel: "nd-delegate",
    })).toBe(true)
  })

  test("non-explicit serializeChildSteer strips #default and skips diverging steers, while handleInboxSteerEvent preempts only on confirmed delivery.changed steer", async () => {
    const startTurn = async (sessionID: string) => {
      const storage = hostStorage()
      const ownershipRegistry = createSessionOwnershipRegistry()
      let cancelCount = 0
      let releasePrompt: (() => void) | undefined
      let promptEntered: (() => void) | undefined
      const entered = new Promise<void>((resolve) => { promptEntered = resolve })
      const driver = createNativeDelegationDriver(
        {
          profile: devinProfile,
          cwd: "/tmp/repo",
          storage,
          sessionParentage: async () => ({ kind: "root" }),
          spawnEngine: async () => { throw new Error("unused") },
          openSession: async () => {
            const client = createV1CanonicalClient(
              {
                alive: true,
                newSession: async () => ({
                  sessionId: `devin-inbox-${sessionID}`,
                  modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Accept Edits" }] },
                  configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "SWE 2 High" }] }],
                }),
                loadSession: async () => ({}),
                prompt: async () => {
                  promptEntered?.()
                  await new Promise<void>((resolve) => { releasePrompt = resolve })
                  return { text: "cancelled", thoughts: "", stopReason: "cancelled" }
                },
                cancel: async () => {
                  cancelCount += 1
                  releasePrompt?.()
                },
                setMode: async () => ({}),
                setConfigOption: async () => ({}),
                close: async () => {},
              } satisfies HarnessEngine,
              "devin",
            )
            return {
              client,
              alive: true,
              provenance: { source: "options", path: "/fake/devin", version: "1.0.0" },
              capabilities: {
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
                initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
              },
              close: client.close,
            }
          },
        },
        { ownershipRegistry },
      )
      cleanups.push(() => driver.close())
      const stamp = simulatedNativeIds("devin")
      const stream = (await driver.doStream(
        stamp.call({
          headers: {
            "x-opencode-session-id": sessionID,
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
          },
          prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
        }),
      )).stream
      const collecting = collect(stream)
      await entered
      return { driver, ownershipRegistry, collecting, cancelCount: () => cancelCount }
    }

    // 1. Direct non-explicit serializeChildSteer locks diverging-model skip and #default normalization.
    const direct = await startTurn("ses_direct_sel")
    expect(
      await serializeChildSteer(direct.driver, {
        childSessionID: "ses_direct_sel",
        selection: { providerID: "devin", modelID: "swe-2-flash" },
      }),
    ).toBe("skipped")
    expect(direct.cancelCount()).toBe(0)
    expect(
      await serializeChildSteer(direct.driver, {
        childSessionID: "ses_direct_sel",
        selection: { providerID: "devin", modelID: "swe-2-high", variant: "default" },
      }),
    ).toBe("preempted")
    await direct.collecting
    expect(direct.cancelCount()).toBe(1)

    // 2. handleInboxSteerEvent never preempts on enqueued, and preempts explicitly on confirmed delivery.changed -> "steer".
    const inboxRun = await startTurn("ses_inbox_sel")
    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    cell.adopt({ driver: inboxRun.driver }, {}, { resolveEndpoint: async () => undefined })
    const targets = [{ profile: devinProfile, cell, driver: inboxRun.driver }]
    const inboxState = createInboxSteerState()

    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        durable: { seq: 1 },
        data: {
          sessionID: "ses_inbox_sel",
          inboxID: "msg_div_1",
          item: {
            type: "user",
            delivery: "steer",
            payload: { text: "switch model", model: { providerID: "devin", id: "swe-2-flash" } },
          },
        },
      },
      targets,
      inboxState,
      undefined,
      inboxRun.ownershipRegistry,
    )
    await Bun.sleep(20)
    expect(inboxRun.cancelCount()).toBe(0)

    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        durable: { seq: 2 },
        data: {
          sessionID: "ses_inbox_sel",
          inboxID: "msg_same_2",
          item: {
            type: "user",
            delivery: "queue",
            payload: { text: "same model", model: { providerID: "devin", id: "swe-2-high", variant: "default" } },
          },
        },
      },
      targets,
      inboxState,
      undefined,
      inboxRun.ownershipRegistry,
    )
    handleInboxSteerEvent(
      {
        type: "session.inbox.delivery.changed",
        durable: { seq: 3 },
        data: { sessionID: "ses_inbox_sel", inboxID: "msg_same_2", delivery: "steer" },
      },
      targets,
      inboxState,
      undefined,
      inboxRun.ownershipRegistry,
    )
    await inboxRun.collecting
    expect(inboxRun.cancelCount()).toBe(1)
  })

  test("mid-turn native eviction is refused while Steward turn or replay is active, and succeeds once idle", async () => {
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const sessionID = "ses_mid_turn_evict_guard"
    let releasePrompt: (() => void) | undefined
    let promptEntered: (() => void) | undefined
    const entered = new Promise<void>((resolve) => { promptEntered = resolve })

    const driver = createNativeDelegationDriver(
      {
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => ({ kind: "root" }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async () => {
          const client = createV1CanonicalClient(
            {
              alive: true,
              newSession: async () => ({
                sessionId: "devin-guard-1",
                modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Accept Edits" }] },
              }),
              loadSession: async () => ({}),
              prompt: async () => {
                promptEntered?.()
                await new Promise<void>((resolve) => { releasePrompt = resolve })
                return { text: "done", thoughts: "", stopReason: "end_turn" }
              },
              cancel: async () => { releasePrompt?.() },
              setMode: async () => ({}),
              setConfigOption: async () => ({}),
              close: async () => {},
            } satisfies HarnessEngine,
            "devin",
          )
          return {
            client,
            alive: true,
            provenance: { source: "options", path: "/fake/devin", version: "1.0.0" },
            capabilities: {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            },
            close: client.close,
          }
        },
      },
      { ownershipRegistry },
    )
    cleanups.push(() => driver.close())

    const runtime = runtimeForDriver(driver)!
    const stamp = simulatedNativeIds("devin")
    const stream = (await driver.doStream(
      stamp.call({
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text: "active turn" }] }],
      }),
    )).stream
    const collecting = collect(stream)
    await entered

    runtime.admittedKeys.set(sessionID, `root-bindings/${sessionID}`)
    runtime.actingAgents.set(sessionID, "build")
    runtime.steeringChildren.add(sessionID)
    const replayChannel = createForeignSubagentReplayChannel({
      childSessionID: sessionID,
      foreignSessionID: "devin-guard-1",
      toolCallId: "tc_guard",
      promptId: "msg_guard",
      profile: devinProfile,
    })
    runtime.foreignReplayChannels.register(sessionID, replayChannel)
    ownershipRegistry.setForegroundSubagent(sessionID, "ses_fg_child", true)

    ownershipRegistry.evictOtherDrivers(sessionID, { kind: "native", providerID: "openai" })

    expect(ownershipRegistry.activeStateOf(sessionID)?.activeTurn).toBeDefined()
    expect(ownershipRegistry.activeStateOf(sessionID)?.foregroundSubagents.has("ses_fg_child")).toBe(true)
    expect(runtime.foreignToChild.get("devin-guard-1")).toBe(sessionID)
    expect(runtime.admittedKeys.has(sessionID)).toBe(true)
    expect(runtime.actingAgents.has(sessionID)).toBe(true)
    expect(runtime.steeringChildren.has(sessionID)).toBe(true)
    expect(runtime.foreignReplayChannels.has(sessionID)).toBe(true)

    ownershipRegistry.setForegroundSubagent(sessionID, "ses_fg_child", false)
    runtime.foreignReplayChannels.unregister(sessionID)
    releasePrompt?.()
    await collecting

    ownershipRegistry.evictOtherDrivers(sessionID, { kind: "native", providerID: "openai" })
    expect(driver.ownsChild(sessionID)).toBe(false)
    expect(runtime.admittedKeys.has(sessionID)).toBe(false)
  })

  test("settleBoundedCancel, evictSessionMaps & closeDriver release ownership leases and clearTurnSinks guards Turn 2", async () => {
    const prevCancelMs = process.env.HMOC_CANCEL_SETTLE_MS
    process.env.HMOC_CANCEL_SETTLE_MS = "25"
    try {
      const storage = hostStorage()
      const ownershipRegistry = createSessionOwnershipRegistry()
      const sessionID = "ses_cancel_lease_cleanup"
      let releaseHungPrompt: (() => void) | undefined
      let promptEntered: (() => void) | undefined
      const entered = new Promise<void>((resolve) => { promptEntered = resolve })

      const driver = createNativeDelegationDriver(
        {
          profile: devinProfile,
          cwd: "/tmp/repo",
          storage,
          sessionParentage: async () => ({ kind: "root" }),
          spawnEngine: async () => { throw new Error("unused") },
          openSession: async () => {
            const client = createV1CanonicalClient(
              {
                alive: true,
                newSession: async () => ({
                  sessionId: "devin-cancel-1",
                  modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Accept Edits" }] },
                }),
                loadSession: async () => ({}),
                prompt: async () => {
                  promptEntered?.()
                  await new Promise<void>((resolve) => { releaseHungPrompt = resolve })
                  return { text: "late", thoughts: "", stopReason: "end_turn" }
                },
                cancel: async () => { /* intentionally unresponsive to trigger settleBoundedCancel */ },
                setMode: async () => ({}),
                setConfigOption: async () => ({}),
                close: async () => { releaseHungPrompt?.() },
              } satisfies HarnessEngine,
              "devin",
            )
            return {
              client,
              alive: true,
              provenance: { source: "options", path: "/fake/devin", version: "1.0.0" },
              capabilities: {
                clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
                initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
              },
              close: client.close,
            }
          },
        },
        { ownershipRegistry },
      )
      cleanups.push(() => driver.close())

      const runtime = runtimeForDriver(driver)!
      const stamp = simulatedNativeIds("devin")
      const stream = (await driver.doStream(
        stamp.call({
          headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          prompt: [{ role: "user", content: [{ type: "text", text: "hang" }] }],
        }),
      )).stream
      const reader = stream.getReader()
      await reader.read() // stream-start
      await entered
      expect(ownershipRegistry.activeStateOf(sessionID)?.activeTurn).toBeDefined()
      expect(runtime.activeOwnershipTurns.has("devin-cancel-1")).toBe(true)

      const activeLease = runtime.activeOwnershipTurns.get("devin-cancel-1")
      expect(activeLease).toBeDefined()
      if (activeLease === undefined) return
      // Timeout cleanup must release this turn's unsigned lease and sinks without touching a sibling.
      runtime.activeOwnershipTurns.set("devin-cancel-1", { childSessionID: sessionID, turnId: activeLease.turnId })
      runtime.sinks.setFor(undefined, "devin-sibling", () => {})
      runtime.turnAcceptance.setFor(undefined, "devin-sibling", () => {})
      runtime.noteCollectors.setFor(undefined, "devin-sibling", () => {})
      runtime.activeOwnershipTurns.setFor(undefined, "devin-sibling", {
        childSessionID: "ses_cancel_sibling",
        turnId: "turn_sibling",
        signal: new AbortController().signal,
      })
      ownershipRegistry.beginTurn({
        sessionID: "ses_cancel_sibling",
        harness: "devin",
        turnId: "turn_sibling",
        transportRef: "",
        modeAgent: "",
        startedAt: Date.now(),
      })

      await reader.cancel()
      expect(runtime.activeOwnershipTurns.has("devin-cancel-1")).toBe(false)
      expect(runtime.sinks.has("devin-cancel-1")).toBe(false)
      expect(runtime.turnAcceptance.has("devin-cancel-1")).toBe(false)
      expect(runtime.noteCollectors.has("devin-cancel-1")).toBe(false)
      expect(ownershipRegistry.activeStateOf(sessionID)?.activeTurn).toBeUndefined()
      expect(runtime.activeOwnershipTurns.getFor(undefined, "devin-sibling")?.turnId).toBe("turn_sibling")
      expect(runtime.sinks.has("devin-sibling")).toBe(true)
      expect(runtime.turnAcceptance.has("devin-sibling")).toBe(true)
      expect(runtime.noteCollectors.has("devin-sibling")).toBe(true)
      expect(ownershipRegistry.activeStateOf("ses_cancel_sibling")?.activeTurn?.turnId).toBe("turn_sibling")

      // Guarded clearTurnSinks: Turn 1's late cleanup must NOT clear Turn 2's active lease
      const emit1 = () => {}
      const emit2 = () => {}
      const collect1 = () => {}
      runtime.sinks.set("foreign-shared", emit2)
      runtime.activeOwnershipTurns.set("foreign-shared", { childSessionID: sessionID, turnId: "turn_2" })
      ownershipRegistry.beginTurn({
        sessionID,
        harness: "devin",
        turnId: "turn_2",
        transportRef: "swe-2-high",
        modeAgent: "build",
        startedAt: Date.now(),
      })
      clearTurnSinks(runtime, "foreign-shared", emit1, collect1, "turn_1")
      expect(runtime.activeOwnershipTurns.get("foreign-shared")?.turnId).toBe("turn_2")
      expect(ownershipRegistry.activeStateOf(sessionID)?.activeTurn?.turnId).toBe("turn_2")

      // evictSessionMaps cleans activeOwnershipTurns + endTurn
      evictSessionMaps(runtime, sessionID)
      expect(runtime.activeOwnershipTurns.has("foreign-shared")).toBe(false)
      expect(ownershipRegistry.activeStateOf(sessionID)?.activeTurn).toBeUndefined()

      // closeDriver cleans admission-phase and activeOwnershipTurns leases
      runtime.inFlight.set(sessionID, { phase: "admission", digest: "d", signal: new AbortController().signal, turnId: "turn_close" })
      ownershipRegistry.beginTurn({
        sessionID,
        harness: "devin",
        turnId: "turn_close",
        transportRef: "",
        modeAgent: "",
        startedAt: Date.now(),
      })
      await driver.close()
      expect(ownershipRegistry.activeStateOf(sessionID)?.activeTurn).toBeUndefined()
    } finally {
      if (prevCancelMs === undefined) delete process.env.HMOC_CANCEL_SETTLE_MS
      else process.env.HMOC_CANCEL_SETTLE_MS = prevCancelMs
    }
  })

  test("admission registers ownership lease, aborted replay passes parentSessionID, switch invalidates prePermission, and -32602 fallback preserves freshTrajectory", async () => {
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()

    // 1. Admission-phase ownership lease is active before session/new and released on abort
    let gateResolve: (() => void) | undefined
    let gateEntered: (() => void) | undefined
    const enteredGate = new Promise<void>((resolve) => { gateEntered = resolve })
    const admDriver = createNativeDelegationDriver(
      {
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => {
          gateEntered?.()
          await new Promise<void>((resolve) => { gateResolve = resolve })
          return { kind: "root" }
        },
        spawnEngine: async () => { throw new Error("unused") },
      },
      { ownershipRegistry },
    )
    cleanups.push(() => admDriver.close())
    const admAbort = new AbortController()
    const admStamp = simulatedNativeIds("devin")
    const admStream = (await admDriver.doStream(
      admStamp.call({
        headers: {
          "x-opencode-session-id": "ses_adm_phase",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
        },
        prompt: [{ role: "user", content: [{ type: "text", text: "wait in admission" }] }],
        abortSignal: admAbort.signal,
      }),
    )).stream
    await enteredGate
    const admLease = ownershipRegistry.activeStateOf("ses_adm_phase")?.activeTurn
    expect(admLease).toBeDefined()
    expect(admLease?.selection).toEqual({ providerID: "devin", modelID: "swe-2-high" })
    admAbort.abort()
    gateResolve?.()
    await collect(admStream)
    expect(ownershipRegistry.activeStateOf("ses_adm_phase")?.activeTurn).toBeUndefined()

    // 2. Aborted admission replay wake passes parentSessionID so parent foreignExecuted tracks and clears on drain
    const fsubChild = "ses_fsub00000000000000000099"
    const fsubParent = "ses_parent_replay_99"
    const foreignExecutedCalls: Array<{ readonly sessionID: string; readonly childID: string; readonly active: boolean }> = []
    const replayRegistry = createSessionOwnershipRegistry()
    const trackedRegistry: typeof replayRegistry = {
      ...replayRegistry,
      setForeignExecuted: (sessionID, childID, active) => {
        foreignExecutedCalls.push({ sessionID, childID, active })
        replayRegistry.setForeignExecuted(sessionID, childID, active)
      },
    }
    const replayStorage = hostStorage()
    const baseGet = replayStorage.get.bind(replayStorage)
    let delayReplayStorage = false
    const replayDriver = createNativeDelegationDriver(
      {
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage: {
          ...replayStorage,
          get: async (key) => {
            if (delayReplayStorage && key === `bindings/${fsubChild}`) {
              await Bun.sleep(20)
            }
            return baseGet(key)
          },
        },
        sessionParentage: async (id) =>
          id === fsubChild ? { kind: "child", parentID: fsubParent } : { kind: "root" },
        spawnEngine: async () => { throw new Error("unused") },
      },
      { ownershipRegistry: trackedRegistry },
    )
    cleanups.push(() => replayDriver.close())
    await replayStorage.set(`bindings/${fsubChild}`, {
      kind: "foreign-observed-child",
      version: 1,
      harness: "devin",
      childSessionID: fsubChild,
      foreignSessionID: "devin-parent-replay",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: fsubParent,
        foreignSessionId: "devin-parent-replay",
        toolCallId: "tc_replay_99",
        replayPromptId: "msg_replay_seed_99",
        status: "running",
      },
    })
    const replayRuntime = runtimeForDriver(replayDriver)!
    const replayChan = createForeignSubagentReplayChannel({
      childSessionID: fsubChild,
      foreignSessionID: "devin-parent-replay",
      toolCallId: "tc_replay_99",
      promptId: "msg_replay_seed_99",
      profile: devinProfile,
    })
    replayRuntime.foreignReplayChannels.register(fsubChild, replayChan)
    delayReplayStorage = true
    const replayAbort = new AbortController()
    const replayCall = simulatedNativeIds("devin").call(
      {
        headers: { "x-opencode-session-id": fsubChild, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text: "replay seed" }] }],
        abortSignal: replayAbort.signal,
      },
      { ids: ["msg_replay_seed_99"] },
    )
    const replayStream = (await replayDriver.doStream(replayCall)).stream
    await Bun.sleep(5)
    replayAbort.abort()
    await collect(replayStream)
    await Bun.sleep(10)
    expect(foreignExecutedCalls).toContainEqual({ sessionID: fsubParent, childID: fsubChild, active: true })
    expect(foreignExecutedCalls).toContainEqual({ sessionID: fsubParent, childID: fsubChild, active: false })
    expect(replayRegistry.activeStateOf(fsubParent)?.foreignExecuted.has(fsubChild) ?? false).toBe(false)

    // 3. Dynamic -32602 fallback preserves freshTrajectory & creationPolicy (no false "no effort requested" line)
    const fbSession = "ses_fallback_32602"
    let fbCount = 0
    const fbDriver = createNativeDelegationDriver(
      {
        profile: cursorProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => ({ kind: "root" }),
        creationPolicy: { model: "claude-sonnet-4" },
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async () => {
          const client = createV1CanonicalClient(
            {
              alive: true,
              newSession: async () => {
                fbCount += 1
                return {
                  sessionId: `cursor-fb-${fbCount}`,
                  modes: { currentModeId: cursorProfile.delegatedMode, availableModes: [{ id: cursorProfile.delegatedMode, name: "Default" }] },
                  configOptions: [
                    { id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-sonnet-4", options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
                  ],
                }
              },
              loadSession: async () => {
                throw new AcpError(-32602, "Session not found", undefined, "session/load", cursorProfile.dialect)
              },
              prompt: async () => ({ text: "fb ok", thoughts: "", stopReason: "end_turn" }),
              cancel: async () => {},
              setMode: async () => ({}),
              setConfigOption: async () => ({
                configOptions: [
                  { id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-sonnet-4", options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }] },
                ],
              }),
              close: async () => {},
            } satisfies HarnessEngine,
            "cursor",
          )
          return {
            client,
            alive: true,
            provenance: { source: "options", path: "/fake/cursor", version: "1.0.0" },
            capabilities: {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            },
            close: client.close,
          }
        },
      },
      { ownershipRegistry },
    )
    cleanups.push(() => fbDriver.close())
    await storage.set(`root-bindings/${fbSession}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "cursor",
      childSessionID: fbSession,
      foreignSessionID: "cursor-never-prompted",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      creationAdmission: "admitted",
      creationTransportRef: "claude-sonnet-4",
      currentTransportRef: "claude-sonnet-4",
      currentModeAgent: "build",
      creationCatalog: {
        source: "session/new",
        model: "claude-sonnet-4",
        choices: { model: ["claude-sonnet-4"] },
      },
      creationApplied: { model: "claude-sonnet-4" },
    })
    const fbStamp = simulatedNativeIds("cursor")
    const fbParts = await collect(
      (await fbDriver.doStream(
        withHistoryStamp(
          fbStamp.call({
            headers: { "x-opencode-session-id": fbSession, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            prompt: [{ role: "user", content: [{ type: "text", text: "after 32602" }] }],
          }, { ids: ["msg_fb_1"] }),
          "cursor",
          [{ id: "msg_fb_1", kind: "user", text: "after 32602" }],
        ),
      )).stream,
    )
    const fbText = fbParts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
    expect(fbParts.filter((p) => p.type === "error")).toEqual([])
    expect(fbText).not.toContain("no effort requested")
    expect(fbCount).toBe(1)
    const fbSaved = readSessionBindingDocument(await storage.get(`root-bindings/${fbSession}`))
    expect(fbSaved.kind).toBe("ok")
    if (fbSaved.kind === "ok" && fbSaved.binding.kind === "owned-trajectory") {
      expect(fbSaved.binding.foreignSessionID).toBe("cursor-fb-1")
      expect(fbSaved.binding.turn).toBe(1)
    }

    // 4. Cached prePermission is invalidated when switchCause changes (compaction switch on ambiguous binding)
    const swChild = "ses_preperm_invalidate"
    let roleReadCount = 0
    const swDriver = createNativeDelegationDriver(
      {
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => ({ kind: "child", parentID: "ses_root_pp" }),
        roleScope: async () => {
          roleReadCount += 1
          return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }], complete: true }
        },
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async ({ events }) => {
          const client = createV1CanonicalClient(
            {
              alive: true,
              newSession: async () => ({
                sessionId: "devin-pp-new",
                modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Accept Edits" }] },
                configOptions: [
                  { id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "H" }] },
                ],
              }),
              loadSession: async () => {
                events.onUpdate?.("devin-pp-old", { sessionUpdate: "user_message_chunk", content: { type: "text", text: "prior sent" } }, {})
                events.onUpdate?.("devin-pp-old", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "prior reply" } }, {})
                return {
                  modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Accept Edits" }] },
                  configOptions: [
                    { id: "model", name: "Model", category: "model", type: "select", currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "H" }] },
                  ],
                }
              },
              prompt: async () => ({ text: "sw ok", thoughts: "", stopReason: "end_turn" }),
              cancel: async () => {},
              setMode: async () => ({}),
              setConfigOption: async () => ({}),
              close: async () => {},
            } satisfies HarnessEngine,
            "devin",
          )
          return {
            client,
            alive: true,
            provenance: { source: "options", path: "/fake/devin", version: "1.0.0" },
            capabilities: {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            },
            close: client.close,
          }
        },
      },
      { ownershipRegistry },
    )
    cleanups.push(() => swDriver.close())
    await storage.set(`bindings/${swChild}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: swChild,
      foreignSessionID: "devin-pp-old",
      turn: 1,
      phase: "sent",
      digest: "d_old",
      sentText: "prior sent",
      foreignAck: null,
      consumedInputs: ["msg_pp_1"],
      creationCatalog: { source: "session/new", model: "swe-2-high", choices: { model: ["swe-2-high"] } },
      creationApplied: { model: "swe-2-high" },
      scopePolicy: { posture: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }], denied: [], complete: true },
    })
    const ppStamp = simulatedNativeIds("devin")
    const ppParts = await collect(
      (await swDriver.doStream(
        withHistoryStamp(
          ppStamp.call(
            {
              headers: {
                "x-opencode-session-id": swChild,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              },
              prompt: [
                { role: "user", content: [{ type: "text", text: "prior sent" }] },
                { role: "assistant", content: [{ type: "text", text: "prior reply" }] },
                { role: "user", content: [{ type: "text", text: "after compaction" }] },
              ],
            },
            { ids: ["msg_pp_1", "msg_pp_a1", "msg_pp_2"] },
          ),
          "devin",
          [
            { id: "msg_pp_1", kind: "user", text: "prior sent" },
            { id: "msg_pp_a1", kind: "assistant", text: "prior reply" },
            { id: "msg_pp_cp", kind: "compaction", text: "compacted summary" },
            { id: "msg_pp_2", kind: "user", text: "after compaction" },
          ],
        ),
      )).stream,
    )
    // Under ADR-008 Decision 28 Row 1, beforeForeignReconcile still runs
    // permission admission once before session/load, then echo-only reconcile
    // persists phase: "accepted" and pauses visibly without prompting or switching.
    expect(ppParts.some((p) => p.type === "error")).toBe(true)
    expect(roleReadCount).toBe(1)
    expect(readSessionBindingDocument(await storage.get(`bindings/${swChild}`))).toMatchObject({
      kind: "ok",
      binding: { phase: "accepted", foreignAck: null },
    })
  })

  test("cancelled fresh-mint & compaction-rotation never mark replayed history or barrier IDs as cancelled", async () => {
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const sessionID = "ses_cancel_fresh_mint_history"
    let releasePrompt: (() => void) | undefined
    let promptEntered: (() => void) | undefined
    const entered = new Promise<void>((resolve) => { promptEntered = resolve })

    const driver = createNativeDelegationDriver(
      {
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => ({ kind: "root" }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async () => {
          const client = createV1CanonicalClient(
            {
              alive: true,
              newSession: async () => ({
                sessionId: "devin-hist-cancel-1",
                modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Accept Edits" }] },
              }),
              loadSession: async () => ({}),
              prompt: async () => {
                promptEntered?.()
                await new Promise<void>((resolve) => { releasePrompt = resolve })
                return { text: "", thoughts: "", stopReason: "cancelled" }
              },
              cancel: async () => { releasePrompt?.() },
              setMode: async () => ({}),
              setConfigOption: async () => ({}),
              close: async () => {},
            } satisfies HarnessEngine,
            "devin",
          )
          return {
            client,
            alive: true,
            provenance: { source: "options", path: "/fake/devin", version: "1.0.0" },
            capabilities: {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            },
            close: client.close,
          }
        },
      },
      { ownershipRegistry },
    )
    cleanups.push(() => driver.close())

    const stamp = simulatedNativeIds("devin")
    const call = stamp.call(
      {
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        prompt: [
          { role: "user", content: [{ type: "text", text: "old prompt" }] },
          { role: "assistant", content: [{ type: "text", text: "old reply" }] },
          { role: "user", content: [{ type: "text", text: "new turn to cancel" }] },
        ],
      },
      { ids: ["msg_hist_u1", "msg_hist_a1", "msg_frontier_u2"] },
    )
    const rawProvider = call.providerOptions?.devin
    const rawStamp = isPlainRecord(rawProvider) ? rawProvider[NATIVE_CONSUMED_KEY] : undefined
    if (isPlainRecord(rawStamp)) {
      Reflect.set(rawStamp, "evidence", "verified")
      Reflect.set(rawStamp, "history", [
        { id: "msg_hist_u1", kind: "user", text: "old prompt" },
        { id: "msg_hist_a1", kind: "assistant", text: "old reply" },
        { id: "msg_barrier_1", kind: "compaction", text: "summary" },
        { id: "msg_frontier_u2", kind: "user", text: "new turn to cancel" },
      ])
    }

    const collecting = collect((await driver.doStream(call)).stream)
    await entered
    await driver.preemptTurn?.(sessionID, { emitCancelFinish: true })
    await collecting
    const saved = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(saved.kind).toBe("ok")
    if (saved.kind === "ok" && saved.binding.kind === "owned-trajectory") {
      expect(saved.binding.inputDispositions).toEqual({ msg_frontier_u2: "cancelled" })
    }
  })
})
