import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createDispatchCell } from "../../src/delegation/dispatch-cell"
import {
  handleChildSteerPrompt,
  registerHarnessDelegation,
  type ChildSteerPromptEvent,
} from "../../src/delegation/native-registration"
import type { HarnessEngine } from "../../src/engine-port"
import { antigravityProfile } from "../../src/harness-antigravity"
import { devinProfile } from "../../src/harness-profile"
import { createV1CanonicalClient } from "../../src/harnesses/v1-session"
import { NATIVE_CONSUMED_KEY, readConsumedStamp } from "../../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  createNativeDelegationDriver,
  createSessionOwnershipRegistry,
  serializeChildSteer,
} from "../../src/opencode/provider-adapter"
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

const withVerifiedHistory = (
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

describe("Gate 2 Shard 1 regressions (runtime ownership, steer normalization, TRAP-2)", () => {
  test("late settleTurn resuming after settleBoundedCancel timeout must not evict Turn 2's cross-harness ownership lease", async () => {
    const prevTimeout = process.env.HMOC_CANCEL_SETTLE_MS
    process.env.HMOC_CANCEL_SETTLE_MS = "25"
    cleanups.push(async () => {
      if (prevTimeout === undefined) delete process.env.HMOC_CANCEL_SETTLE_MS
      else process.env.HMOC_CANCEL_SETTLE_MS = prevTimeout
    })

    const baseStorage = hostStorage()
    let gatePersist!: () => void
    let enteredPersist!: () => void
    const enteredPersistPromise = new Promise<void>((resolve) => { enteredPersist = resolve })
    let blockNextAck = false
    const storage = {
      ...baseStorage,
      set: async (key: string, value: unknown) => {
        if (blockNextAck && isPlainRecord(value) && value["phase"] === "acknowledged") {
          blockNextAck = false
          enteredPersist()
          await new Promise<void>((resolve) => { gatePersist = resolve })
        }
        return baseStorage.set(key, value)
      },
    }

    const ownershipRegistry = createSessionOwnershipRegistry()
    const sessionID = "ses_reg_cancel_evict"
    let releaseAgy!: () => void
    let enteredAgy!: () => void
    const enteredAgyPromise = new Promise<void>((resolve) => { enteredAgy = resolve })

    const devinDriver = createNativeDelegationDriver(
      {
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => ({ kind: "root" }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async ({ events }) => {
          const client = createV1CanonicalClient(
            {
              alive: true,
              newSession: async () => ({
                sessionId: "devin-late-1",
                modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Default" }] },
              }),
              loadSession: async () => ({}),
              prompt: async (sid) => {
                blockNextAck = true
                events.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "devin ok" } }, {})
                return { text: "devin ok", thoughts: "", stopReason: "end_turn" }
              },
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
    const agyDriver = createNativeDelegationDriver(
      {
        profile: antigravityProfile,
        cwd: "/tmp/repo",
        storage: baseStorage,
        sessionParentage: async () => ({ kind: "root" }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async ({ events }) => {
          const client = createV1CanonicalClient(
            {
              alive: true,
              newSession: async () => ({
                sessionId: "agy-late-2",
                modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }] },
              }),
              loadSession: async () => ({}),
              prompt: async (sid) => {
                enteredAgy()
                await new Promise<void>((resolve) => { releaseAgy = resolve })
                events.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy ok" } }, {})
                return { text: "agy ok", thoughts: "", stopReason: "end_turn" }
              },
              cancel: async () => { releaseAgy?.() },
              setMode: async () => ({}),
              setConfigOption: async () => ({}),
              close: async () => {},
            } satisfies HarnessEngine,
            "antigravity",
          )
          return {
            client,
            alive: true,
            provenance: { source: "options", path: "/fake/agy", version: "1.5.25" },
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
    cleanups.push(async () => {
      await devinDriver.close()
      await agyDriver.close()
    })

    const devinStamp = simulatedNativeIds("devin")
    const stream1 = (
      await devinDriver.doStream(
        devinStamp.call(
          {
            headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            prompt: [{ role: "user", content: [{ type: "text", text: "t1" }] }],
          },
          { ids: ["m1"] },
        ),
      )
    ).stream
    const reader1 = stream1.getReader()
    void reader1.read()
    await enteredPersistPromise
    await reader1.cancel()

    const agyStamp = simulatedNativeIds("antigravity")
    const agyStream = (
      await agyDriver.doStream(
        withVerifiedHistory(
          agyStamp.call(
            {
              headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
              prompt: [{ role: "user", content: [{ type: "text", text: "t2" }] }],
            },
            { ids: ["m1", "m2"] },
          ),
          "antigravity",
          [
            { id: "m1", kind: "user", text: "t1" },
            { id: "m2", kind: "user", text: "t2" },
          ],
        ),
      )
    ).stream
    const agyCollecting = collect(agyStream)
    await enteredAgyPromise

    const leaseBefore = ownershipRegistry.activeStateOf(sessionID)?.activeTurn
    expect(leaseBefore?.harness).toBe("antigravity")

    gatePersist()
    await Bun.sleep(20)

    const leaseAfter = ownershipRegistry.activeStateOf(sessionID)?.activeTurn
    expect(leaseAfter?.turnId).toBe(leaseBefore?.turnId)
    expect(leaseAfter?.harness).toBe("antigravity")

    releaseAgy()
    await agyCollecting
  })

  test("post-in-place-switch bare steer queues while streaming, matches catalog default effort in non-explicit serializeChildSteer, and skips non-default effort", async () => {
    const runSwitchSteer = async (targetModel: "gemini-4-neon#high" | "gemini-4-neon#low") => {
      const storage = hostStorage()
      const ownershipRegistry = createSessionOwnershipRegistry()
      const sessionID = `ses_reg_inplace_${targetModel}`
      let turnNum = 0
      let cancelCount = 0
      let releaseTurn2!: () => void
      let turn2Entered!: () => void
      const turn2EnteredPromise = new Promise<void>((resolve) => { turn2Entered = resolve })

      const driver = createNativeDelegationDriver(
        {
          profile: antigravityProfile,
          cwd: "/tmp/repo",
          storage,
          sessionParentage: async () => ({ kind: "root" }),
          spawnEngine: async () => { throw new Error("unused") },
          openSession: async ({ events }) => {
            const client = createV1CanonicalClient(
              {
                alive: true,
                newSession: async () => ({
                  sessionId: `agy-reg-${targetModel}`,
                  modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }] },
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-4-carbon",
                      options: [
                        { value: "gemini-4-carbon", name: "Carbon" },
                        { value: "gemini-4-neon", name: "Neon" },
                      ],
                    },
                    {
                      id: "thinking_level",
                      name: "Thinking",
                      category: "thought_level",
                      type: "select",
                      currentValue: "high",
                      options: [
                        { value: "low", name: "Low" },
                        { value: "high", name: "High" },
                      ],
                    },
                  ],
                }),
                loadSession: async () => ({}),
                setConfigOption: async (_sid, id, val) => ({
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: id === "model" ? val : "gemini-4-neon",
                      options: [
                        { value: "gemini-4-carbon", name: "Carbon" },
                        { value: "gemini-4-neon", name: "Neon" },
                      ],
                    },
                    {
                      id: "thinking_level",
                      name: "Thinking",
                      category: "thought_level",
                      type: "select",
                      currentValue: id === "thinking_level" ? val : (targetModel.endsWith("#low") ? "low" : "high"),
                      options: [
                        { value: "low", name: "Low" },
                        { value: "high", name: "High" },
                      ],
                    },
                  ],
                }),
                prompt: async (sid) => {
                  turnNum += 1
                  if (turnNum === 1) {
                    events.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "t1" } }, {})
                    return { text: "t1", thoughts: "", stopReason: "end_turn" }
                  }
                  turn2Entered()
                  await new Promise<void>((resolve) => { releaseTurn2 = resolve })
                  return { text: "t2", thoughts: "", stopReason: "end_turn" }
                },
                cancel: async () => {
                  cancelCount += 1
                  releaseTurn2?.()
                },
                setMode: async () => ({}),
                close: async () => {},
              } satisfies HarnessEngine,
              "antigravity",
            )
            return {
              client,
              alive: true,
              provenance: { source: "options", path: "/fake/agy", version: "1.5.25" },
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

      const stamp = simulatedNativeIds("antigravity")
      await collect(
        (
          await driver.doStream(
            withVerifiedHistory(
              stamp.call(
                {
                  headers: {
                    "x-opencode-session-id": sessionID,
                    [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                    [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon#high",
                  },
                  prompt: [{ role: "user", content: [{ type: "text", text: "t1" }] }],
                },
                { ids: ["m1"], role: { agent: "build", system: "" } },
              ),
              "antigravity",
              [{ id: "m1", kind: "user", text: "t1" }],
            ),
          )
        ).stream,
      )

      const t2Collecting = collect(
        (
          await driver.doStream(
            withVerifiedHistory(
              stamp.call(
                {
                  headers: {
                    "x-opencode-session-id": sessionID,
                    [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                    [NATIVE_DELEGATION_MODEL_HEADER]: targetModel,
                  },
                  prompt: [
                    { role: "user", content: [{ type: "text", text: "t1" }] },
                    { role: "assistant", content: [{ type: "text", text: "t1" }] },
                    { role: "user", content: [{ type: "text", text: "t2" }] },
                  ],
                },
                { ids: ["m1", "a1", "m2"], role: { agent: "build", system: "" } },
              ),
              "antigravity",
              [
                { id: "m1", kind: "user", text: "t1" },
                { id: "a1", kind: "assistant", text: "t1" },
                { id: "m2", kind: "user", text: "t2" },
              ],
            ),
          )
        ).stream,
      )
      await turn2EnteredPromise
      return {
        storage,
        ownershipRegistry,
        sessionID,
        driver,
        getCancelCount: () => cancelCount,
        finish: async () => {
          releaseTurn2()
          await t2Collecting
        },
      }
    }

    // 1. In-place switch to gemini-4-neon#high (catalog default effort): prompt hook queues while active,
    // non-explicit serializeChildSteer preempts because bare selection matches catalog default effort,
    // and prompt hook returns to "steer" once idle.
    const defaultRun = await runSwitchSteer("gemini-4-neon#high")
    const host = pluginHostDouble({ storage: defaultRun.storage })
    Reflect.set(host.context.session, "get", async () => ({
      id: defaultRun.sessionID,
      agent: "build",
      model: { providerID: "antigravity", id: "gemini-4-neon" },
    }))
    const matchingEv: ChildSteerPromptEvent = { sessionID: defaultRun.sessionID, delivery: "steer", messageID: "m_match" }
    const defaultTargets = [{ profile: antigravityProfile, cell: createDispatchCell(antigravityProfile.provider, antigravityProfile.sentinelModel), driver: defaultRun.driver }]
    await handleChildSteerPrompt(
      host.context,
      matchingEv,
      defaultTargets,
      defaultRun.ownershipRegistry,
    )
    expect(matchingEv.delivery).toBe("queue")
    expect(defaultRun.getCancelCount()).toBe(0)
    const defaultOutcome = await serializeChildSteer(defaultRun.driver, {
      childSessionID: defaultRun.sessionID,
      selection: { providerID: "antigravity", modelID: "gemini-4-neon" },
    })
    expect(defaultOutcome).toBe("preempted")
    expect(defaultRun.getCancelCount()).toBe(1)
    await defaultRun.finish()
    const idleEv: ChildSteerPromptEvent = { sessionID: defaultRun.sessionID, delivery: "steer", messageID: "m_idle" }
    await handleChildSteerPrompt(
      host.context,
      idleEv,
      defaultTargets,
      defaultRun.ownershipRegistry,
    )
    expect(idleEv.delivery).toBe("steer")

    // 2. In-place switch to gemini-4-neon#low (non-default effort): bare steer must be skipped without cancelling
    const nonDefaultRun = await runSwitchSteer("gemini-4-neon#low")
    const outcome = await serializeChildSteer(nonDefaultRun.driver, {
      childSessionID: nonDefaultRun.sessionID,
      selection: { providerID: "antigravity", modelID: "gemini-4-neon" },
    })
    expect(outcome).toBe("skipped")
    expect(nonDefaultRun.getCancelCount()).toBe(0)
    await nonDefaultRun.finish()
  })

  test("handleChildSteerPrompt queues concrete-model -> sentinelModel mid-turn steer", async () => {
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const sessionID = "ses_reg_sentinel_switch"
    const agyDriver = createNativeDelegationDriver(
      { profile: antigravityProfile, cwd: "/tmp/repo", storage, spawnEngine: async () => { throw new Error("unused") } },
      { ownershipRegistry },
    )
    cleanups.push(() => agyDriver.close())

    ownershipRegistry.beginTurn({
      sessionID,
      harness: "antigravity",
      turnId: "turn_concrete",
      transportRef: "gemini-4-neon#high",
      modeAgent: "build",
      startedAt: Date.now(),
      selection: { providerID: "antigravity", modelID: "gemini-4-neon", variant: "high" },
      defaultEffort: "high",
    })

    const host = pluginHostDouble({ storage })
    Reflect.set(host.context.session, "get", async () => ({
      id: sessionID,
      agent: "build",
      model: { providerID: "antigravity", id: antigravityProfile.sentinelModel },
    }))
    const ev: ChildSteerPromptEvent = { sessionID, delivery: "steer", messageID: "m_sentinel" }
    await handleChildSteerPrompt(
      host.context,
      ev,
      [{ profile: antigravityProfile, cell: createDispatchCell(antigravityProfile.provider, antigravityProfile.sentinelModel), driver: agyDriver }],
      ownershipRegistry,
    )
    expect(ev.delivery).toBe("queue")
  })

  test("TRAP-2 buildSessionContextHook keeps pre-compaction suppressed ses_fsub* notices as foreign-notice and metadata-bearing hostNoticeText as other", async () => {
    const storage = hostStorage()
    const host = pluginHostDouble({ storage })
    const parentID = "ses_reg_trap2_suppressed"
    const fsubID = "ses_fsub0123456789abcdef0123"
    await storage.set(`bindings/${fsubID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: fsubID,
      foreignSessionID: "devin-fsub-promoted",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      promotedFromForeignObserved: true,
    })

    Reflect.set(host.context.session, "context", async () => [
      {
        id: "msg_cp_native",
        type: "compaction",
        status: "completed",
        summary: "",
        native: { messages: [{ role: "assistant", content: [{ type: "text", text: "compacted" }] }] },
      },
      { id: "msg_u2", type: "user", text: "post compact" },
    ])

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "reg-trap2",
      profile: devinProfile,
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const preNoticeMsg = {
      id: "msg_fsub_pre_cmp",
      role: "user" as const,
      content: [{ type: "text" as const, text: `<background-result childID="${fsubID}">done</background-result>` }],
    }
    Reflect.set(preNoticeMsg, "metadata", { source: "subagent", childID: fsubID, state: "completed" })
    const sysRemMsg = {
      id: "msg_sys_rem",
      role: "user" as const,
      content: [{ type: "text" as const, text: "<system-reminder>host notice</system-reminder>" }],
    }
    Reflect.set(sysRemMsg, "metadata", { hostTag: 1 })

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
        { id: "msg_u1", role: "user", content: [{ type: "text", text: "delegate" }] },
        preNoticeMsg,
        sysRemMsg,
        { id: "msg_a1", role: "assistant", content: [{ type: "text", text: "pre-compact answer" }] },
        { id: "msg_cp_native", role: "assistant", content: [{ type: "text", text: "compacted" }] },
        { id: "msg_u2", role: "user", content: [{ type: "text", text: "post compact" }] },
      ],
    })

    const stamp = readConsumedStamp(options[NATIVE_CONSUMED_KEY])
    expect(stamp.kind).toBe("ok")
    if (stamp.kind !== "ok") return
    expect(stamp.stamp.rows.find((row) => row.id === "msg_fsub_pre_cmp")?.kind).toBe("foreign-notice")
    expect(stamp.stamp.rows.find((row) => row.id === "msg_sys_rem")?.kind).toBe("other")
  })
})
