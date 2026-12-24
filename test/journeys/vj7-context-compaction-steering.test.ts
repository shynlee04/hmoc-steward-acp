import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError, antigravityDialect, devinDialect, type AcpEvents } from "../../src/acp"
import { resolveCatalogContextLimit } from "../../src/core/catalog-evidence"
import { readArtifactIdentity, realPathOf } from "../../src/cross-os-platform"
import { createCatalogPublisher } from "../../src/delegation/catalog-publish"
import { registerContextReplay } from "../../src/delegation/context-replay"
import { registerHarnessDelegation } from "../../src/delegation/native-registration"
import { createInboxSteerState, handleInboxSteerEvent } from "../../src/delegation/inbox-steering"
import { createDispatchCell } from "../../src/delegation/dispatch-cell"
import type { EngineLaunchInput } from "../../src/engine-launch"
import type { HarnessEngine } from "../../src/engine-port"
import { antigravityProfile } from "../../src/harness-antigravity"
import { devinProfile } from "../../src/harness-profile"
import { createV1CanonicalClient } from "../../src/harnesses/v1-session"
import { NATIVE_CONSUMED_KEY } from "../../src/opencode/native-inputs"
import { NATIVE_DELEGATION_KIND_HEADER, readSessionBindingDocument, runSyncedCompaction, serializeChildSteer } from "../../src/opencode/provider-adapter"
import { SteerSettlementAmbiguousError } from "../../src/opencode/steer-admission"
import { FAKE_BIN, fakeEngineSpawn } from "../support/engine"
import { DEVIN_WIRE } from "../support/dialect-fixtures"
import { simulatedNativeIds } from "../support/native-inputs"
import { hostStorage, pluginHostDouble } from "../support/plugin-host"
import { isRecord } from "./support"

const FAKE_LAUNCHED = realPathOf(FAKE_BIN)
const FAKE_STAMP = { path: FAKE_LAUNCHED, version: null, identity: readArtifactIdentity(FAKE_LAUNCHED) }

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

const waitUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(10)
  }
  throw new Error("waitUntil timed out")
}

describe("VJ-7 context-window alignment, synced compaction, and same-lineage steering (R3)", () => {
  test("live usage_update updates ModelInfo.limit.context without restart, respects precedence, and isolates child subagentParent usage", async () => {
    const storage = hostStorage()
    const parentID = "ses_vj7_usage_root"
    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      permissions: [],
      model: { providerID: "devin", id: "swe-2-high" },
    }))
    Reflect.set(host.context.session, "context", async () => [{ id: "msg_1", type: "user", text: "measure context" }])

    let capturedEvents: AcpEvents | undefined
    let throwOverflow = true

    let engineAlive = true
    const engine: HarnessEngine = {
      get alive() { return engineAlive },
      newSession: async () => ({
        sessionId: "devin-usage-1",
        modes: {
          availableModes: [{ id: "accept-edits", name: "Accept Edits" }],
          currentModeId: "accept-edits",
        },
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "accept-edits",
            options: [{ value: "accept-edits", name: "Accept Edits" }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "swe-2-high",
            options: [{ value: "swe-2-high", name: "SWE-2" }],
          },
        ],
      }),
      loadSession: async () => ({
        modes: {
          availableModes: [{ id: "accept-edits", name: "Accept Edits" }],
          currentModeId: "accept-edits",
        },
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "accept-edits",
            options: [{ value: "accept-edits", name: "Accept Edits" }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "swe-2-high",
            options: [{ value: "swe-2-high", name: "SWE-2" }],
          },
        ],
      }),
      prompt: async (sessionId) => {
        if (throwOverflow) {
          throwOverflow = false
          throw new AcpError(
            -32602,
            "context overflow",
            { [DEVIN_WIRE.meta.errorKind]: DEVIN_WIRE.errorKindValues.contextOverflow, contextLimitTokens: 64_000 },
            "session/prompt",
            devinDialect,
          )
        }
        // Child subagent usage_update must be isolated from parent usage and ModelInfo.limit.context.
        capturedEvents?.onUpdate?.(
          sessionId,
          { sessionUpdate: "usage_update", used: 50_000, size: 999_000 },
          { subagentParent: "tc-child-1", inputTokens: 45_000, outputTokens: 5_000 },
        )
        // Parent usage_update should update ModelInfo.limit.context live to 128_000.
        capturedEvents?.onUpdate?.(
          sessionId,
          { sessionUpdate: "usage_update", used: 1_200, size: 128_000 },
          { inputTokens: 1_000, outputTokens: 200 },
        )
        capturedEvents?.onUpdate?.(
          sessionId,
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "measured" } },
          {},
        )
        return { text: "measured", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-vj7-usage",
      profile: devinProfile,
      openSession: async (input: EngineLaunchInput) => {
        capturedEvents = input.events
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
        throw new Error("unused")
      },
      catalog: {
        scope: () => ({
          harness: "devin",
          acpBinary: FAKE_STAMP,
          authEpoch: 0,
          cwd: host.context.location.directory,
        }),
      },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const publishedLimit = async (modelId: string): Promise<number | undefined> => {
      const listed = await host.context.model.list()
      const row = listed.data.find((entry) => entry["providerID"] === "devin" && entry["id"] === modelId)
      const limit = row !== undefined && isRecord(row["limit"]) ? row["limit"] : undefined
      return typeof limit?.["context"] === "number" ? limit["context"] : undefined
    }

    // Initially unknown limit -> 0.
    expect(await publishedLimit("nd-delegate")).toBe(0)

    const stamp = simulatedNativeIds("devin")
    const call1 = stamp.call({
      headers: {
        "x-opencode-session-id": parentID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      prompt: [{ role: "user", content: [{ type: "text", text: "measure context" }] }],
    })

    // Turn 1 hits ContextOverflow (64_000) -> ModelInfo.limit.context updates live to 64_000.
    const parts1 = await collect((await reg.language.doStream(call1)).stream)
    expect(parts1.some((part) => part.type === "error")).toBe(true)
    await waitUntil(async () => (await publishedLimit("swe-2-high")) === 64_000)
    expect(await publishedLimit("swe-2-high")).toBe(64_000)

    // Turn 2 receives child usage_update (999_000, ignored) + parent usage_update (128_000) -> updates live to 128_000 without restart.
    const reloadsBefore = host.providerReloads
    const call2 = stamp.call({
      headers: {
        "x-opencode-session-id": parentID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      prompt: [{ role: "user", content: [{ type: "text", text: "measure context turn 2" }] }],
    })
    const parts2 = await collect((await reg.language.doStream(call2)).stream)
    expect(parts2.some((part) => part.type === "error")).toBe(false)
    const finish2 = parts2.find((part) => part.type === "finish")
    expect(finish2?.type === "finish" ? finish2.usage : undefined).toMatchObject({
      inputTokens: { total: 1_000 },
      outputTokens: { total: 200 },
    })
    await waitUntil(async () => (await publishedLimit("swe-2-high")) === 128_000)
    expect(await publishedLimit("swe-2-high")).toBe(128_000)
    expect(host.providerReloads).toBeGreaterThan(reloadsBefore)

    // Operator override outranks usage_update > context-overflow > 0.
    expect(
      resolveCatalogContextLimit({
        modelId: "swe-2-high",
        scopedRows: [
          {
            source: "context-overflow",
            observedAt: "2026-12-04T00:00:00Z",
            foreignSessionID: "devin-usage-1",
            contextLimit: { model: "swe-2-high", tokens: 64_000 },
          },
          {
            source: "usage_update",
            observedAt: "2026-12-04T00:00:01Z",
            foreignSessionID: "devin-usage-1",
            contextLimit: { model: "swe-2-high", tokens: 128_000 },
          },
        ],
        operatorLimits: { "swe-2-high": 32_000 },
      }),
    ).toEqual({ tokens: 32_000, source: "operator-override" })

    const overridePublisher = createCatalogPublisher({
      profile: devinProfile,
      provider: () => undefined,
      journalDrift: () => {},
      catalog: {
        contextLimits: () => ({ [devinProfile.sentinelModel]: 32_000 }),
      },
    })
    const overrideSentinel = overridePublisher.inventory().find((entry) => entry.id === devinProfile.sentinelModel)
    expect(overrideSentinel?.limit.context).toBe(32_000)
  })

  test("/compact syncs foreign compaction, falls back deterministically on bounded timeout, scrubs on native model switch, and persists across restart", async () => {
    const storage = hostStorage()
    const sessionID = "ses_vj7_compact_root"
    const listings = new Map<string, Array<Record<string, unknown>>>([
      [
        sessionID,
        [
          { id: "msg_1", type: "user", text: "first task" },
          { id: "msg_2", type: "assistant", text: "done first" },
        ],
      ],
    ])

    const makeHost = () => {
      const host = pluginHostDouble({ storage })
      Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
        id,
        permissions: [],
        model: { providerID: "antigravity", id: "gemini-4-hydrogen" },
      }))
      Reflect.set(host.context.session, "context", async ({ sessionID: id }: { readonly sessionID: string }) => listings.get(id) ?? [])
      return host
    }

    let capturedEvents: AcpEvents | undefined
    const sentPrompts: string[] = []
    let hangCompaction = false
    let loads = 0

    let engineAlive = true
    const engine: HarnessEngine = {
      get alive() { return engineAlive },
      newSession: async () => ({
        sessionId: "agy-compact-1",
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-hydrogen",
            options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
          },
        ],
      }),
      loadSession: async () => {
        loads += 1
        return {
          configOptions: [
            {
              id: "mode",
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: "default",
              options: [{ value: "default", name: "Default" }],
            },
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-hydrogen",
              options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
            },
          ],
        }
      },
      prompt: async (sessionId, content) => {
        const text = typeof content === "string"
          ? content
          : content.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("")
        sentPrompts.push(text)
        if (text === "/compact") {
          if (hangCompaction) {
            return new Promise(() => {})
          }
          capturedEvents?.onUpdate?.(
            sessionId,
            {
              sessionUpdate: "compaction_summary_chunk",
              compactionId: "cmp-1",
              content: { type: "text", text: "Chunked summary. " },
            },
            {},
          )
          capturedEvents?.onUpdate?.(
            sessionId,
            {
              sessionUpdate: "compaction_update",
              compactionId: "cmp-1",
              status: "completed",
              summary: "Synced foreign summary.",
            },
            {},
          )
          capturedEvents?.onUpdate?.(
            sessionId,
            { sessionUpdate: "usage_update", used: 500, size: 200_000, cost: { amount: 0.05, currency: "USD" } },
            { inputTokens: 400, outputTokens: 100, cachedReadTokens: 50, cachedWriteTokens: 20, reasoningTokens: 10 },
          )
          return { text: "", thoughts: "", stopReason: "end_turn" }
        }
        capturedEvents?.onUpdate?.(
          sessionId,
          {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "compact", description: "Compact session" }],
          },
          {},
        )
        capturedEvents?.onUpdate?.(
          sessionId,
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ack:${text.slice(0, 20)}` } },
          {},
        )
        return { text: `ack:${text.slice(0, 20)}`, thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const openEngine = async (input: EngineLaunchInput) => {
      capturedEvents = input.events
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
    }

    const host1 = makeHost()
    const replayDisposables1 = await registerContextReplay(host1.context)
    const reg1 = await registerHarnessDelegation({
      ctx: host1.context,
      pluginId: "test-vj7-compact-1",
      profile: antigravityProfile,
      openSession: openEngine,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })

    const stamp = simulatedNativeIds("antigravity")
    const turn1 = await collect(
      (
        await reg1.language.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "first task" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )
    expect(turn1.some((part) => part.type === "error")).toBe(false)

    // 1. Synced /compact via compaction hook.
    const compactionHook1 = host1.sessionHooks.find(
      (hook) => hook.name === "compaction" && isRecord(hook.options) && hook.options["providerID"] === "antigravity",
    )
    expect(compactionHook1).toBeDefined()
    const compactEvent1: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
      kind: string
      system: unknown[]
      messages: unknown[]
      options: Record<string, unknown>
      tools: Record<string, unknown>
      result?: Record<string, unknown>
    } = {
      sessionID,
      agent: "build",
      model: { providerID: "antigravity", id: "gemini-4-hydrogen" },
      kind: "compaction",
      system: [],
      messages: [{ role: "user", content: [{ type: "text", text: "first task" }] }],
      options: {},
      tools: {},
      result: undefined,
    }
    await compactionHook1!.callback(compactEvent1)
    expect(sentPrompts).toContain("/compact")
    expect(compactEvent1.result).toEqual({
      summary: "Synced foreign summary.",
      metadata: {
        source: "native-delegation",
        fold: "foreign-synced",
        foreignSessionID: "agy-compact-1",
        contextLimit: 200_000,
        cost: { amount: 0.05, currency: "USD" },
        stewardCompaction: {
          mode: "in-place",
          harness: "antigravity",
          foreignSessionID: "agy-compact-1",
        },
      },
      tokens: {
        input: 330,
        output: 90,
        reasoning: 10,
        cache: { read: 50, write: 20 },
      },
    })
    const afterSyncBinding = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(afterSyncBinding.kind).toBe("ok")
    if (afterSyncBinding.kind === "ok") {
      expect(afterSyncBinding.binding.foreignAck).toEqual({ turn: 2, stopReason: "compacted" })
    }

    // 2. Bounded timeout fallback when foreign /compact hangs -> deterministic fallback without corrupting binding.
    hangCompaction = true
    const timedOut = await runSyncedCompaction(reg1.driver, {
      sessionID,
      pendingInputs: [{ id: "msg_pending_1", text: "queued after compact" }],
      timeoutMs: 25,
    })
    expect(timedOut).toEqual({ kind: "fallback", reason: "compaction-timeout" })
    hangCompaction = false

    // 3. Cross-provider switch to native openai/* model scrubs foreign carrier tool parts without calling foreign /compact.
    const promptsBeforeSwitchCompact = sentPrompts.length
    const unfilteredCompaction = host1.sessionHooks.find(
      (hook) => hook.name === "compaction" && hook.options === undefined,
    )
    expect(unfilteredCompaction).toBeDefined()
    const switchCompactEvent: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
      kind: string
      system: unknown[]
      messages: unknown[]
      options: Record<string, unknown>
      tools: Record<string, unknown>
      result?: { summary?: string; metadata?: Record<string, unknown> }
    } = {
      sessionID,
      agent: "build",
      model: { providerID: "openai", id: "gpt-6.2-sol" },
      kind: "compaction",
      system: [],
      messages: [
        { role: "user", content: [{ type: "text", text: "first task" }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "tc-foreign-1",
              name: "antigravity-observation",
              input: { path: "a.ts" },
              providerExecuted: true,
              providerMetadata: { antigravity: {} },
            },
            {
              type: "tool-result",
              id: "tc-foreign-1",
              name: "antigravity-observation",
              result: { output: "ok" },
              providerExecuted: true,
              providerMetadata: { antigravity: {} },
            },
            { type: "text", text: "kept assistant text" },
          ],
        },
      ],
      options: {},
      tools: {},
      result: {
        summary: "Existing summary",
        metadata: {
          source: "native-delegation",
          pendingInputs: [{ id: "msg_keep", text: "keep me" }, { bad: true }],
        },
      },
    }
    await unfilteredCompaction!.callback(switchCompactEvent)
    expect(sentPrompts).toHaveLength(promptsBeforeSwitchCompact)
    expect(switchCompactEvent.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "kept assistant text" },
        { type: "text", text: "[Prior tool activity: antigravity-observation(a.ts)]" },
      ],
    })
    expect(switchCompactEvent.result?.metadata).toEqual({
      source: "native-delegation",
      pendingInputs: [{ id: "msg_keep", text: "keep me" }],
    })

    await reg1.driver.close()
    for (const d of reg1.disposables) await d.dispose()
    for (const d of replayDisposables1) await d.dispose()

    // 4. Persistence across restart: fresh driver reattaches compacted session via session/load.
    const host2 = makeHost()
    const reg2 = await registerHarnessDelegation({
      ctx: host2.context,
      pluginId: "test-vj7-compact-2",
      profile: antigravityProfile,
      openSession: openEngine,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    cleanups.push(async () => {
      await reg2.driver.close()
      for (const d of reg2.disposables) await d.dispose()
    })

    listings.get(sessionID)!.push({ id: "msg_3", type: "user", text: "after restart" })
    const turn2 = await collect(
      (
        await reg2.language.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              },
              prompt: [
                { role: "user", content: [{ type: "text", text: "first task" }] },
                { role: "assistant", content: [{ type: "text", text: "done first" }] },
                { role: "user", content: [{ type: "text", text: "after restart" }] },
              ],
            },
            { ids: ["msg_1", "msg_2", "msg_3"] },
          ),
        )
      ).stream,
    )
    expect(turn2.some((part) => part.type === "error")).toBe(false)
    expect(loads).toBe(1)
  })

  test("queue never preempts, steer serializes rapid double-steers cleanly, ses_fsub* resumes when idle and refuses blind mid-run steer, and SteerSettlementAmbiguousError fails closed", async () => {
    const storage = hostStorage()
    const parentID = "ses_vj7_steer_parent"
    const childID = "ses_vj7_steer_child"
    const fsubIdleID = "ses_fsub0123456789abcdef0123"
    const fsubRunningID = "ses_fsub0123456789abcdef0124"

    const sessionRows = new Map<string, Record<string, unknown>>([
      [parentID, { id: parentID, model: { providerID: "devin", id: "swe-2-high" } }],
      [childID, { id: childID, parentID, model: { providerID: "devin", id: "swe-2-high" } }],
      [fsubIdleID, { id: fsubIdleID, parentID, model: { providerID: "devin", id: "swe-2-high" } }],
      [fsubRunningID, { id: fsubRunningID, parentID, model: { providerID: "devin", id: "swe-2-high" } }],
    ])
    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      const row = sessionRows.get(sessionID)
      if (row === undefined) throw new Error(`Session not found: ${sessionID}`)
      return row
    })

    let promptCount = 0
    let cancelCount = 0
    let ignoreCancel = false
    let activePromptEntered: (() => void) | undefined
    let releaseActivePrompt: ((stopReason?: "end_turn" | "cancelled") => void) | undefined
    let capturedEvents: AcpEvents | undefined

    let engineAlive = true
    const engine: HarnessEngine = {
      get alive() { return engineAlive },
      newSession: async () => ({
        sessionId: `devin-steer-${promptCount + 1}`,
        modes: {
          availableModes: [{ id: "accept-edits", name: "Accept Edits" }],
          currentModeId: "accept-edits",
        },
      }),
      loadSession: async () => ({
        modes: {
          availableModes: [{ id: "accept-edits", name: "Accept Edits" }],
          currentModeId: "accept-edits",
        },
      }),
      prompt: async (sessionId, content) => {
        promptCount += 1
        const seq = promptCount
        const text = typeof content === "string"
          ? content
          : content.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("")
        if (seq === 1 || text.includes("hang-on-cancel")) {
          return new Promise((resolve) => {
            releaseActivePrompt = (reason = "cancelled") => {
              capturedEvents?.onUpdate?.(
                sessionId,
                { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `settled:${reason}` } },
                {},
              )
              resolve({ text: `settled:${reason}`, thoughts: "", stopReason: reason })
            }
            activePromptEntered?.()
          })
        }
        capturedEvents?.onUpdate?.(
          sessionId,
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `reply-${seq}` } },
          {},
        )
        return { text: `reply-${seq}`, thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {
        cancelCount += 1
        if (!ignoreCancel) releaseActivePrompt?.("cancelled")
      },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {
        releaseActivePrompt?.("cancelled")
      },
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-vj7-steer",
      profile: devinProfile,
      openSession: async (input: EngineLaunchInput) => {
        capturedEvents = input.events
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
        throw new Error("unused")
      },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()

    const stamp = simulatedNativeIds("devin")
    const enteredTurn1 = new Promise<void>((resolve) => {
      activePromptEntered = resolve
    })
    const turn1Call = stamp.call({
      headers: {
        "x-opencode-session-id": childID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      prompt: [{ role: "user", content: [{ type: "text", text: "long running child turn" }] }],
    })
    const turn1Stream = (await reg.language.doStream(turn1Call)).stream
    const turn1Collecting = collect(turn1Stream)
    await enteredTurn1

    // 1. delivery === "queue" and pre-commit prompt hook never preempt active child turn.
    await promptHook!.callback({
      sessionID: childID,
      delivery: "queue",
      prompt: { text: "queued message" },
    })
    await promptHook!.callback({
      sessionID: childID,
      delivery: "steer",
      prompt: { text: "steer before commit" },
    })
    expect(cancelCount).toBe(0)
    expect(reg.language.inFlightClaim(childID)).toBe("executing")

    // 2. Post-commit session.inbox.enqueued never preempts; rapid double delivery.changed -> "steer"
    //    on active ses_* child serializes cleanly without inFlight race.
    const steerCell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    steerCell.adopt({ driver: reg.driver }, {}, { resolveEndpoint: async () => undefined })
    const steerTargets = [{ profile: devinProfile, cell: steerCell, driver: reg.driver }]
    const steerState = createInboxSteerState()
    handleInboxSteerEvent({
      id: "evt_vj7_steer_1",
      type: "session.inbox.enqueued",
      durable: { aggregateID: childID, seq: 1, version: 1 },
      data: { sessionID: childID, inboxID: "msg_steer_1", item: { type: "user", delivery: "queue", payload: { text: "steer one" } } },
    }, steerTargets, steerState)
    handleInboxSteerEvent({
      id: "evt_vj7_steer_2",
      type: "session.inbox.enqueued",
      durable: { aggregateID: childID, seq: 2, version: 1 },
      data: { sessionID: childID, inboxID: "msg_steer_2", item: { type: "user", delivery: "queue", payload: { text: "steer two" } } },
    }, steerTargets, steerState)
    await Bun.sleep(40)
    expect(cancelCount).toBe(0)
    expect(reg.language.inFlightClaim(childID)).toBe("executing")
    handleInboxSteerEvent({
      id: "evt_vj7_steer_changed_1",
      type: "session.inbox.delivery.changed",
      durable: { aggregateID: childID, seq: 3, version: 1 },
      data: { sessionID: childID, inboxID: "msg_steer_1", delivery: "steer" },
    }, steerTargets, steerState)
    handleInboxSteerEvent({
      id: "evt_vj7_steer_changed_2",
      type: "session.inbox.delivery.changed",
      durable: { aggregateID: childID, seq: 4, version: 1 },
      data: { sessionID: childID, inboxID: "msg_steer_2", delivery: "steer" },
    }, steerTargets, steerState)
    const turn1Parts = await turn1Collecting
    expect(cancelCount).toBe(1)
    expect(turn1Parts.some((part) => part.type === "error")).toBe(false)

    // Steered follow-up dispatches cleanly without "has a foreign turn in flight".
    const turn2Call = stamp.call({
      headers: {
        "x-opencode-session-id": childID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      prompt: [
        { role: "user", content: [{ type: "text", text: "long running child turn" }] },
        { role: "assistant", content: [{ type: "text", text: "settled:cancelled" }] },
        { role: "user", content: [{ type: "text", text: "steered follow-up" }] },
      ],
    })
    const turn2Parts = await collect((await reg.language.doStream(turn2Call)).stream)
    expect(turn2Parts.some((part) => part.type === "error")).toBe(false)

    // 3. Idle ses_fsub* continuation promotes cleanly while preserving exact ses_fsub* lineage ID,
    //    and mid-run ses_fsub* without direct child session_message injection refuses blind steer.
    await storage.set(`bindings/${fsubIdleID}`, {
      version: 1,
      harness: "devin",
      childSessionID: fsubIdleID,
      foreignSessionID: "devin-parent-traj-1",
      turn: 1,
      phase: "acknowledged",
      digest: "digest-fsub-idle",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_fsub_replay_1"],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        toolCallId: "tc-fsub-idle",
        foreignSessionId: "agy-child-idle",
        replayPromptId: "msg_fsub_replay_1",
        status: "idle",
      },
    })
    const fsubFollowUpPrompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "continue idle fsub" }] }]
    const fsubBase = stamp.stamp(fsubFollowUpPrompt)
    const fsubIdleParts = await collect(
      (
        await reg.language.doStream({
          headers: {
            "x-opencode-session-id": fsubIdleID,
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          },
          prompt: fsubFollowUpPrompt,
          providerOptions: {
            devin: {
              [NATIVE_CONSUMED_KEY]: {
                ...fsubBase,
                evidence: "verified",
                history: [{ id: fsubBase.rows[0]!.id, kind: "user", text: "continue idle fsub" }],
              },
            },
          },
        })
      ).stream,
    )
    const fsubIdleErrs = fsubIdleParts.flatMap((part) =>
      part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : [],
    )
    expect(fsubIdleErrs).toEqual([])
    const promotedFsub = readSessionBindingDocument(await storage.get(`bindings/${fsubIdleID}`))
    expect(promotedFsub.kind).toBe("ok")
    if (promotedFsub.kind === "ok") {
      expect(promotedFsub.binding.childSessionID).toBe(fsubIdleID)
      expect(promotedFsub.binding.kind).toBe("owned-trajectory")
      expect(promotedFsub.binding).not.toHaveProperty("foreignExecuted")
    }

    await storage.set(`bindings/${fsubRunningID}`, {
      version: 1,
      harness: "devin",
      childSessionID: fsubRunningID,
      foreignSessionID: "agy-parent-traj-2",
      turn: 1,
      phase: "acknowledged",
      digest: "digest-fsub-running",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_fsub_replay_2"],
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: parentID,
        toolCallId: "tc-fsub-running",
        foreignSessionId: "agy-child-running",
        replayPromptId: "msg_fsub_replay_2",
        status: "running",
      },
    })
    // ADR-016B: steering an active foreign-executed subagent (`ses_fsub*` status: running)
    // downgrades delivery cleanly to "queue" instead of throwing an uncaught prompt-hook error.
    const fsubRunningSteerEvent = {
      sessionID: fsubRunningID,
      delivery: "steer",
      prompt: { text: "steer running fsub" },
    }
    await expect(promptHook!.callback(fsubRunningSteerEvent)).resolves.toBeUndefined()
    expect(fsubRunningSteerEvent.delivery).toBe("queue")

    // 4. SteerSettlementAmbiguousError fails closed when foreign side ignores session/cancel beyond ND_STEER_SETTLE_MS.
    const prevSettleMs = process.env.ND_STEER_SETTLE_MS
    process.env.ND_STEER_SETTLE_MS = "35"
    try {
      ignoreCancel = true
      const enteredHangingTurn = new Promise<void>((resolve) => {
        activePromptEntered = resolve
      })
      const hangCall = stamp.call({
        headers: {
          "x-opencode-session-id": childID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        prompt: [
          { role: "user", content: [{ type: "text", text: "long running child turn" }] },
          { role: "assistant", content: [{ type: "text", text: "settled:cancelled" }] },
          { role: "user", content: [{ type: "text", text: "steered follow-up" }] },
          { role: "assistant", content: [{ type: "text", text: "reply-2" }] },
          { role: "user", content: [{ type: "text", text: "hang-on-cancel" }] },
        ],
      })
      const hangStream = (await reg.language.doStream(hangCall)).stream
      const hangCollecting = collect(hangStream)
      await enteredHangingTurn

      let ambiguousErr: unknown
      try {
        await serializeChildSteer(reg.driver, {
          childSessionID: childID,
          messageID: "msg_steer_timeout",
        })
      } catch (error: unknown) {
        ambiguousErr = error
      }
      expect(ambiguousErr).toBeInstanceOf(SteerSettlementAmbiguousError)

      releaseActivePrompt?.("cancelled")
      await hangCollecting
    } finally {
      ignoreCancel = false
      if (prevSettleMs === undefined) delete process.env.ND_STEER_SETTLE_MS
      else process.env.ND_STEER_SETTLE_MS = prevSettleMs
    }
  })

  test("/compact serializes symmetrically with concurrent doStream and captures agent_message_chunk, settled observation.text, and FAKE_ACP_NATIVE_COMPACT=1", async () => {
    const storage = hostStorage()
    const sessionID = "ses_vj7_compact_r14"
    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
      id,
      permissions: [],
      model: { providerID: "antigravity", id: "gemini-4-hydrogen" },
    }))
    Reflect.set(host.context.session, "context", async () => [{ id: "msg_1", type: "user", text: "boot" }])

    let capturedEvents: AcpEvents | undefined
    let compactGate: { release: () => void } | undefined
    let compactMode: "chunks" | "settled-text" | "gate" = "chunks"
    let wirePrompts = 0
    let slashPrompts = 0

    let engineAlive = true
    const engine: HarnessEngine = {
      get alive() { return engineAlive },
      newSession: async () => ({
        sessionId: "agy-r14-1",
        configOptions: [
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async (sid, content) => {
        const text = typeof content === "string"
          ? content
          : content.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("")
        if (text === "/compact") {
          slashPrompts += 1
          if (compactMode === "gate") {
            await new Promise<void>((resolve) => { compactGate = { release: resolve } })
            return { text: "Gated compact summary.", thoughts: "", stopReason: "end_turn" }
          }
          if (compactMode === "chunks") {
            capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Streamed " } }, {})
            capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slash summary." } }, {})
            return { text: "", thoughts: "", stopReason: "end_turn" }
          }
          return { text: "Settled observation summary.", thoughts: "", stopReason: "end_turn" }
        }
        wirePrompts += 1
        capturedEvents?.onUpdate?.(sid, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] }, {})
        capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
        return { text: "ok", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-vj7-r14-compact",
      profile: antigravityProfile,
      openSession: async (input) => {
        capturedEvents = input.events
        const client = createV1CanonicalClient(engine, "antigravity")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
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

    const stamp = simulatedNativeIds("antigravity")
    await collect((await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "boot" }] }],
    }, { ids: ["msg_1"] }))).stream)

    // 1. agent_message_chunk capture (no compaction_* frames, empty PromptOutcome.text).
    compactMode = "chunks"
    const chunkCompact = await runSyncedCompaction(reg.driver, { sessionID, pendingInputs: [] })
    expect(chunkCompact.kind).toBe("synced")
    if (chunkCompact.kind === "synced") {
      expect(chunkCompact.result.summary).toBe("Streamed slash summary.")
    }

    // 2. Settled observation.text capture.
    compactMode = "settled-text"
    const settledCompact = await runSyncedCompaction(reg.driver, { sessionID, pendingInputs: [] })
    expect(settledCompact.kind).toBe("synced")
    if (settledCompact.kind === "synced") {
      expect(settledCompact.result.summary).toBe("Settled observation summary.")
    }

    // 3. Concurrent doStream refuses while /compact is in flight on the wire, then succeeds once settled.
    compactMode = "gate"
    const compactInFlight = runSyncedCompaction(reg.driver, { sessionID, pendingInputs: [] })
    await waitUntil(() => compactGate !== undefined)
    const wirePromptsBeforeOverlap = wirePrompts
    const overlappingParts = await collect((await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "boot" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "overlap during compact" }] },
      ],
    }, { ids: ["msg_1", "msg_a1", "msg_2"] }))).stream)
    expect(overlappingParts.some((part) => part.type === "error")).toBe(true)
    expect(wirePrompts).toBe(wirePromptsBeforeOverlap)

    compactGate!.release()
    const gatedResult = await compactInFlight
    expect(gatedResult.kind).toBe("synced")

    const afterCompactParts = await collect((await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "boot" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "after compact" }] },
      ],
    }, { ids: ["msg_1", "msg_a1", "msg_2"] }))).stream)
    expect(afterCompactParts.some((part) => part.type === "error")).toBe(false)

    // 4. Busy primary turn causes runSyncedCompaction to fall back without sending /compact.
    let releaseBusyPrompt!: () => void
    let markBusyEntered!: () => void
    const busyEntered = new Promise<void>((resolve) => {
      markBusyEntered = resolve
    })
    const origPrompt = engine.prompt
    engine.prompt = async (sid, content, sig) => {
      const text = typeof content === "string"
        ? content
        : content.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("")
      if (text !== "/compact") {
        markBusyEntered()
        await new Promise<void>((resolve) => { releaseBusyPrompt = resolve })
      }
      return origPrompt(sid, content, sig)
    }
    const busyStream = (await reg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "boot" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "after compact" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "busy turn" }] },
      ],
    }, { ids: ["msg_1", "msg_a1", "msg_2", "msg_a2", "msg_3"] }))).stream
    const busyCollecting = collect(busyStream)
    await busyEntered
    const slashPromptsBeforeBusy = slashPrompts
    const busyFallback = await runSyncedCompaction(reg.driver, { sessionID, pendingInputs: [] })
    expect(busyFallback).toEqual({ kind: "fallback", reason: "busy" })
    expect(slashPrompts).toBe(slashPromptsBeforeBusy)
    engine.prompt = origPrompt
    releaseBusyPrompt()
    await busyCollecting

    // 5. End-to-end native session/compact via createV1CanonicalClient + FAKE_BIN (FAKE_ACP_NATIVE_COMPACT=1).
    const nativeStorage = hostStorage()
    const nativeSessionID = "ses_vj7_native_compact_bin"
    const nativeHost = pluginHostDouble({ storage: nativeStorage })
    Reflect.set(nativeHost.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
      id,
      permissions: [],
      model: { providerID: "devin", id: "swe-2-high" },
    }))
    const nativeReg = await registerHarnessDelegation({
      ctx: nativeHost.context,
      pluginId: "test-vj7-native-compact-bin",
      profile: devinProfile,
      spawnEngine: fakeEngineSpawn({ dialect: "devin", env: { FAKE_ACP_NATIVE_COMPACT: "1" } }),
    })
    cleanups.push(async () => {
      await nativeReg.driver.close()
      for (const d of nativeReg.disposables) await d.dispose()
    })
    const devinStamp = simulatedNativeIds("devin")
    await collect((await nativeReg.language.doStream(devinStamp.call({
      headers: { "x-opencode-session-id": nativeSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "hello native compact" }] }],
    }, { ids: ["msg_n1"] }))).stream)
    const nativeCompact = await runSyncedCompaction(nativeReg.driver, { sessionID: nativeSessionID, pendingInputs: [] })
    expect(nativeCompact.kind).toBe("synced")
    if (nativeCompact.kind === "synced") {
      expect(nativeCompact.result.summary).toContain("Native ACP compaction summary")
      expect(nativeCompact.result.metadata?.contextLimit).toBe(262_000)
    }
  })

  test("acp-native compaction cancels cleanly via preemptTurn/settlingTurns and closeDriver without slash fallback", async () => {
    const storage = hostStorage()
    const sessionID = "ses_vj7_native_cancel"
    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
      id,
      permissions: [],
      model: { providerID: "devin", id: "swe-2-high" },
    }))

    const compactSignals: AbortSignal[] = []
    let slashPrompts = 0
    let settleDelayFinished = false
    let markCompactStarted!: () => void
    let startedOnce = false
    const compactStarted = new Promise<void>((resolve) => { markCompactStarted = resolve })
    let compactRunCount = 0

    let engineAlive = true
    const engine: HarnessEngine = {
      get alive() { return engineAlive },
      newSession: async () => ({
        sessionId: "devin-native-cancel-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "swe-2-high",
            options: [{ value: "swe-2-high", name: "SWE-2 High" }],
          },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async (_sid, content) => {
        const text = typeof content === "string"
          ? content
          : content.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("")
        if (text === "/compact") slashPrompts += 1
        return { text: "ok", thoughts: "", stopReason: "end_turn" }
      },
      compact: async (_sid, options) => {
        compactRunCount += 1
        const runIndex = compactRunCount
        const sig = options?.signal
        if (sig !== undefined) compactSignals.push(sig)
        if (!startedOnce) {
          startedOnce = true
          markCompactStarted()
        }
        await new Promise<void>((_resolve, reject) => {
          const finishAbort = () => {
            if (runIndex === 1) {
              setTimeout(() => {
                settleDelayFinished = true
                reject(new Error("aborted compact"))
              }, 25)
            } else {
              reject(new Error("aborted compact on close"))
            }
          }
          if (sig?.aborted) finishAbort()
          else sig?.addEventListener("abort", finishAbort, { once: true })
        })
        return {}
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {
        engineAlive = false
      },
    }

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-vj7-native-cancel",
      profile: devinProfile,
      openSession: async () => {
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, compaction: true } },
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
      headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "boot native compact session" }] }],
    }, { ids: ["msg_nc_1"] }))).stream)

    const inFlightCompact = runSyncedCompaction(reg.driver, { sessionID, pendingInputs: [] })
    await compactStarted
    expect(compactSignals[0]?.aborted).toBe(false)

    // Preempting waits for actual compaction settlement, cancels native signal, and never falls back to /compact.
    await reg.driver.preemptTurn?.(sessionID)
    expect(settleDelayFinished).toBe(true)
    expect(compactSignals[0]?.aborted).toBe(true)

    const preemptedResult = await inFlightCompact
    expect(preemptedResult).toEqual({ kind: "fallback", reason: "compaction-cancelled" })
    expect(slashPrompts).toBe(0)

    // closeDriver() also cancels in-flight compaction promptly without hanging until timeout.
    const secondCompact = runSyncedCompaction(reg.driver, { sessionID, pendingInputs: [], timeoutMs: 20_000 })
    await waitUntil(() => compactSignals.length === 2)
    expect(compactSignals[1]?.aborted).toBe(false)
    await reg.driver.close()
    expect(compactSignals[1]?.aborted).toBe(true)
    const closedResult = await secondCompact
    expect(["compaction-cancelled", "unattached"]).toContain(closedResult.kind === "fallback" ? closedResult.reason : "")
  })

  test("compaction isolates subagentParent updates, preserves done-first RPC summary, and RMW-preserves concurrent binding updates", async () => {
    const storage = hostStorage()
    const slashSessionID = "ses_vj7_subagent_compact_iso"
    const nativeSessionID = "ses_vj7_done_first_rmw"
    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
      id,
      permissions: [],
      model: { providerID: "devin", id: "swe-2-high" },
    }))

    let capturedEvents: AcpEvents | undefined
    let engineAlive = true
    const engine: HarnessEngine = {
      get alive() { return engineAlive },
      newSession: async () => ({
        sessionId: "devin-rmw-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "swe-2-high",
            options: [{ value: "swe-2-high", name: "SWE-2 High" }],
          },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async (sessionId, content) => {
        const text = typeof content === "string"
          ? content
          : content.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("")
        if (text === "/compact") {
          capturedEvents?.onUpdate?.(
            sessionId,
            { sessionUpdate: "compaction_summary_chunk", content: { type: "text", text: "IGNORED SUBAGENT CHUNK " } },
            { subagentParent: "tc_child_1" },
          )
          capturedEvents?.onUpdate?.(
            sessionId,
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "IGNORED SUBAGENT AGENT " } },
            { subagentParent: "tc_child_1" },
          )
          capturedEvents?.onUpdate?.(
            sessionId,
            { sessionUpdate: "compaction_update", status: "completed", summary: "IGNORED SUBAGENT FINAL" },
            { subagentParent: "tc_child_1" },
          )
          capturedEvents?.onUpdate?.(
            sessionId,
            { sessionUpdate: "compaction_summary_chunk", content: { type: "text", text: "ROOT COMPACT CHUNK" } },
            {},
          )
          capturedEvents?.onUpdate?.(
            sessionId,
            { sessionUpdate: "compaction_update", status: "completed" },
            {},
          )
          return { text: "", thoughts: "", stopReason: "end_turn" }
        }
        capturedEvents?.onUpdate?.(
          sessionId,
          { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] },
          {},
        )
        return { text: "ok", thoughts: "", stopReason: "end_turn" }
      },
      compact: async (sessionId) => {
        // Concurrent binding update lands while compaction is in flight (before persistBinding runs).
        const key = `root-bindings/${nativeSessionID}`
        const current = await storage.get(key)
        if (isRecord(current)) {
          const prevInputs = Array.isArray(current["consumedInputs"]) ? current["consumedInputs"] : []
          await storage.set(key, { ...current, consumedInputs: [...prevInputs, "msg_concurrent_rmw"] })
        }
        // compaction_update(completed) without summary resolves donePromise BEFORE compact RPC resolves.
        capturedEvents?.onUpdate?.(
          sessionId,
          { sessionUpdate: "compaction_update", status: "completed" },
          {},
        )
        await Bun.sleep(20)
        return { summary: "LATE NATIVE RPC SUMMARY" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    // Register Part A (slash /compact without agentCapabilities.compaction).
    const slashReg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-vj7-subagent-iso",
      profile: devinProfile,
      openSession: async (input) => {
        capturedEvents = input.events
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await slashReg.driver.close()
      for (const d of slashReg.disposables) await d.dispose()
    })

    const stamp = simulatedNativeIds("devin")
    await collect((await slashReg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": slashSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "boot slash compact" }] }],
    }, { ids: ["msg_sc_1"] }))).stream)

    const slashRes = await runSyncedCompaction(slashReg.driver, { sessionID: slashSessionID, pendingInputs: [] })
    expect(slashRes.kind).toBe("synced")
    if (slashRes.kind === "synced") {
      expect(slashRes.result.summary).toBe("ROOT COMPACT CHUNK")
    }

    // Register Part B (acp-native compaction for done-first + RMW preservation).
    const nativeHost = pluginHostDouble({ storage })
    Reflect.set(nativeHost.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
      id,
      permissions: [],
      model: { providerID: "devin", id: "swe-2-high" },
    }))
    const nativeReg = await registerHarnessDelegation({
      ctx: nativeHost.context,
      pluginId: "test-vj7-done-first-rmw",
      profile: devinProfile,
      openSession: async (input) => {
        capturedEvents = input.events
        const client = createV1CanonicalClient(engine, "devin")
        return {
          client,
          get alive() { return engine.alive },
          provenance: FAKE_STAMP,
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, compaction: true } },
          },
          close: client.close,
        }
      },
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await nativeReg.driver.close()
      for (const d of nativeReg.disposables) await d.dispose()
    })

    await collect((await nativeReg.language.doStream(stamp.call({
      headers: { "x-opencode-session-id": nativeSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "boot native done-first" }] }],
    }, { ids: ["msg_rmw_1"] }))).stream)

    const nativeRes = await runSyncedCompaction(nativeReg.driver, { sessionID: nativeSessionID, pendingInputs: [] })
    expect(nativeRes.kind).toBe("synced")
    if (nativeRes.kind === "synced") {
      expect(nativeRes.result.summary).toBe("LATE NATIVE RPC SUMMARY")
    }
    const storedAfter = readSessionBindingDocument(await storage.get(`root-bindings/${nativeSessionID}`))
    expect(storedAfter.kind).toBe("ok")
    if (storedAfter.kind === "ok") {
      expect(storedAfter.binding.consumedInputs).toContain("msg_concurrent_rmw")
      expect(storedAfter.binding.foreignAck).toEqual({ turn: 1, stopReason: "compacted" })
    }
  })
})
