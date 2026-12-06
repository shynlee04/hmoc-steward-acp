// Continuation on the active native-only surface (ACP-V2-01B): one foreign
// trajectory per child, the model and effort the request's own
// `model.request` marker names, and the provider-scoped context/compaction
// hooks keeping their work local. The child session row and its durable
// listing are host-owned facts; the host double supplies them verbatim.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import {
  createNativeDelegationDriver,
  markNativeDelegationKind,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { bootJourney, readWire, releaseJourney, sentParams, type JourneyBoot } from "./journeys/support"
import { fakeEngineSpawn } from "./support/engine"
import { deliveryRowTexts, simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"
import { pauseNonceOf } from "./support/resume"

// The active provider pair this file drives, paired with the fake wire
// dialect each one owns.
const ACTIVE_TARGETS = [
  { profile: devinProfile, wire: "devin" as const },
  { profile: antigravityProfile, wire: "antigravity" as const },
]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const boots: JourneyBoot[] = []
const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  await releaseJourney(boots)
  for (const driver of drivers.splice(0)) await driver.close().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const nativeScenario = (initialMode: string): Record<string, string> => ({
  FAKE_ACP_SCENARIO: "native",
  FAKE_ACP_NATIVE_POLICY: "1",
  FAKE_ACP_INITIAL_MODE: initialMode,
})

const boot = async (): Promise<JourneyBoot> => {
  const host = await bootJourney({
    harnesses: {
      devin: nativeScenario("accept-edits"),
      antigravity: nativeScenario("default"),
    },
  })
  boots.push(host)
  return host
}

const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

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

interface CompactionEvent {
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly kind: string
  readonly messages: readonly unknown[]
  readonly options: Record<string, unknown>
  readonly tools: Record<string, unknown>
  result?: { readonly summary: string; readonly metadata?: Record<string, unknown> }
}

const errorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : [])).join("\n")

const streamText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

// The delivered prompt text is one lone ACP text block; the envelope inside
// it is the canonical delivery document these assertions decode.
const promptText = (params: Record<string, unknown>): string => {
  const prompt = params["prompt"]
  if (!Array.isArray(prompt)) return ""
  const block: unknown = prompt[0]
  if (!isRecord(block)) return ""
  const text = block["text"]
  return typeof text === "string" ? text : ""
}

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe("native continuation", () => {
  for (const { profile, wire } of ACTIVE_TARGETS) {
    test(`[${profile.id}] a second turn on the same stamped child continues the one foreign session with zero model writes`, async () => {
      const host = await boot()
      const childID = `ses_continue_${profile.id}`
      host.sessions.set(childID, {
        id: childID,
        parentID: "ses_parent",
        agent: profile.internalAgent,
        // The host records the canonical no-variant value; it must never
        // compose a fabricated `#default` into the foreign selection.
        model: { providerID: profile.provider, id: profile.sentinelModel, variant: "default" },
      })
      host.listings.set(childID, [{ id: "msg_1", type: "user", text: "scout the repo" }])

      const first = await host.turn({ sessionID: childID, providerID: profile.provider, prompt: "scout the repo" })
      expect(first.errors).toBe("")
      expect(first.parts.find((part) => part.type === "response-metadata")).toEqual(
        expect.objectContaining({ modelId: "swe-2-high" }),
      )
      const bound = host.binding(childID)?.["foreignSessionID"]
      expect(bound).toBeString()

      host.listings.set(childID, [
        { id: "msg_1", type: "user", text: "scout the repo" },
        { id: "msg_2", type: "user", text: "continue the work" },
      ])
      const second = await host.turn({
        sessionID: childID,
        providerID: profile.provider,
        prompt: ["scout the repo", "continue the work"],
        messages: [
          { id: "msg_1", role: "user", text: "scout the repo" },
          { id: "msg_2", role: "user", text: "continue the work" },
        ],
      })
      expect(second.errors).toBe("")
      expect(second.parts.at(-1)?.type).toBe("finish")

      const wirePath = host.wirePaths[wire]
      expect(sentParams(wirePath, "session/new")).toHaveLength(1)
      const prompts = sentParams(wirePath, "session/prompt")
      expect(prompts).toHaveLength(2)
      expect(prompts[0]?.["sessionId"]).toBe(bound)
      expect(prompts[1]?.["sessionId"]).toBe(bound)
      expect(deliveryRowTexts(promptText(prompts[0]!))).toEqual(["scout the repo"])
      expect(deliveryRowTexts(promptText(prompts[1]!))).toEqual(["continue the work"])
      // The sentinel carries no foreign selection: no model or effort write
      // on either turn, and no mode write at start.
      expect(sentParams(wirePath, "session/set_config_option")).toEqual([])
      expect(sentParams(wirePath, "session/set_mode")).toEqual([])
      expect(host.binding(childID)?.["turn"]).toBe(2)
    })
  }

  test("two children keep separate bindings and separate foreign trajectories", async () => {
    const host = await boot()
    for (const [childID, label] of [["ses_pair_a", "task for A"], ["ses_pair_b", "task for B"]] as const) {
      host.sessions.set(childID, {
        id: childID,
        parentID: "ses_parent",
        agent: "devin-delegate",
        model: { providerID: "devin", id: "nd-delegate" },
      })
      host.listings.set(childID, [{ id: "msg_1", type: "user", text: label }])
    }

    const a = await host.turn({ sessionID: "ses_pair_a", prompt: "task for A" })
    const b = await host.turn({ sessionID: "ses_pair_b", prompt: "task for B" })
    expect(a.errors).toBe("")
    expect(b.errors).toBe("")

    // The fake's native script is serial per process, so the two children
    // drive sequentially — isolation is what is asserted, not overlap.
    const foreignA = host.binding("ses_pair_a")?.["foreignSessionID"]
    const foreignB = host.binding("ses_pair_b")?.["foreignSessionID"]
    expect(foreignA).toBeString()
    expect(foreignB).toBeString()
    expect(foreignA).not.toBe(foreignB)
    expect(host.storage.map.get("bindings/ses_pair_a")).toMatchObject({ turn: 1, phase: "acknowledged" })
    expect(host.storage.map.get("bindings/ses_pair_b")).toMatchObject({ turn: 1, phase: "acknowledged" })

    const prompts = sentParams(host.wirePath, "session/prompt")
    expect(sentParams(host.wirePath, "session/new")).toHaveLength(2)
    expect(prompts).toHaveLength(2)
    expect(prompts[0]?.["sessionId"]).not.toBe(prompts[1]?.["sessionId"])
    expect(deliveryRowTexts(promptText(prompts[0]!))).toEqual(["task for A"])
    expect(deliveryRowTexts(promptText(prompts[1]!))).toEqual(["task for B"])
    // Each stream carries its own turn's scripted marker only.
    expect(streamText(a.parts)).toContain("turn 1")
    expect(streamText(b.parts)).toContain("turn 2")
    expect(streamText(a.parts)).not.toContain("turn 2")
  })

  test("bound-child context and compaction hooks stay local — no foreign frame and no binding write", async () => {
    const host = await boot()
    const childID = "ses_local_child"
    host.sessions.set(childID, {
      id: childID,
      parentID: "ses_parent",
      agent: "devin-delegate",
      model: { providerID: "devin", id: "nd-delegate" },
    })
    host.listings.set(childID, [{ id: "msg_1", type: "user", text: "bind turn" }])

    const bound = await host.turn({ sessionID: childID, prompt: "bind turn" })
    expect(bound.errors).toBe("")
    const framesBefore = readWire(host.wirePath).length
    const bindingBefore = structuredClone(host.binding(childID))
    const storedBefore = structuredClone([...host.storage.map.entries()])

    const messages = [{ id: "msg_1", role: "user", content: [{ type: "text", text: "bind turn" }] }]
    const options: Record<string, unknown> = {}
    const contextEvent = {
      sessionID: childID,
      agent: "devin-delegate",
      model: { providerID: "devin", id: "nd-delegate" },
      messages,
      options,
      system: [],
    }
    for (const hook of host.sessionHooks) {
      if (hook.name !== "context") continue
      const scope = hook.options
      if (isRecord(scope) && scope["providerID"] !== "devin") continue
      await hook.callback(contextEvent)
    }
    // The stamp is this request's own consumed-input document: verified
    // against the durable listing, never a foreign read.
    expect(contextEvent.options[NATIVE_CONSUMED_KEY]).toMatchObject({
      v: 1,
      evidence: "verified",
      rows: [{ id: "msg_1", kind: "user", text: "bind turn" }],
      history: [{ id: "msg_1", kind: "user", text: "bind turn" }],
    })

    const compactionEvent: CompactionEvent = {
      sessionID: childID,
      agent: "devin-delegate",
      model: { providerID: "devin", id: "nd-delegate" },
      kind: "compaction",
      messages: [],
      options: {},
      tools: {},
    }
    for (const hook of host.sessionHooks) {
      if (hook.name !== "compaction") continue
      const scope = hook.options
      if (isRecord(scope) && scope["providerID"] !== "devin") continue
      await hook.callback(compactionEvent)
    }
    expect(compactionEvent.result?.metadata?.["source"]).toBe("native-delegation")
    expect(typeof compactionEvent.result?.summary).toBe("string")

    expect(readWire(host.wirePath)).toHaveLength(framesBefore)
    expect(host.binding(childID)).toEqual(bindingBefore)
    expect([...host.storage.map.entries()]).toEqual(storedBefore)
  })

  test("a differing model.request ref switches the bound child in place — same foreign session, one confirmed write", async () => {
    const host = await boot()
    const childID = "ses_switch_child"
    host.sessions.set(childID, {
      id: childID,
      parentID: "ses_parent",
      agent: "devin-delegate",
      model: { providerID: "devin", id: "nd-delegate" },
    })
    host.listings.set(childID, [{ id: "msg_1", type: "user", text: "first task" }])

    const first = await host.turn({ sessionID: childID, prompt: "first task" })
    expect(first.errors).toBe("")
    const bound = host.binding(childID)?.["foreignSessionID"]
    expect(bound).toBeString()

    host.sessions.set(childID, {
      id: childID,
      parentID: "ses_parent",
      agent: "devin-delegate",
      model: { providerID: "devin", id: "claude-opus-5-5-medium" },
    })
    host.listings.set(childID, [
      { id: "msg_1", type: "user", text: "first task" },
      { id: "msg_2", type: "user", text: "switch task" },
    ])
    const second = await host.turn({
      sessionID: childID,
      prompt: ["first task", "switch task"],
      messages: [
        { id: "msg_1", role: "user", text: "first task" },
        { id: "msg_2", role: "user", text: "switch task" },
      ],
    })
    expect(second.errors).toBe("")
    expect(second.parts.at(-1)?.type).toBe("finish")

    // ND-54: the same-Harness ref applies in place — no fresh mint.
    expect(host.binding(childID)?.["foreignSessionID"]).toBe(bound)
    expect(host.binding(childID)?.["turn"]).toBe(2)
    expect(host.binding(childID)?.["consumedInputs"]).toEqual(["msg_1", "msg_2"])
    expect(sentParams(host.wirePath, "session/new")).toHaveLength(1)
    expect(sentParams(host.wirePath, "session/set_config_option")).toEqual([
      { sessionId: bound, configId: "model", value: "claude-opus-5-5-medium" },
    ])
    const prompts = sentParams(host.wirePath, "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(deliveryRowTexts(promptText(prompts[1]!))).toEqual(["switch task"])
  })
})

describe("continuation drift pause", () => {
  for (const { profile, wire } of ACTIVE_TARGETS) {
    test(`[${profile.id}] a respawned engine's contradicting session/load catalog pauses before prompt when the restore write is refused — same trajectory`, async () => {
      const store = memoryStore()
      const childSessionID = `ses_drift_${profile.id}`
      const cwd = tempDir(`nd-drift-${profile.id}-`)
      const driverA = createNativeDelegationDriver({
        profile,
        sessionParentage: verifiedChildParentage(),
        cwd,
        storage: store,
        creationPolicy: { model: "adaptive" },
        spawnEngine: fakeEngineSpawn({ dialect: wire, env: nativeScenario(profile.delegatedMode) }),
      })
      drivers.push(driverA)
      const headers: Record<string, string> = {
        "x-opencode-session-id": childSessionID,
        "x-opencode-parent-session-id": "ses_parent",
      }
      // The host's model.request hook stamps the kind marker in production;
      // without it the driver's default-deny gate reads an auxiliary call.
      markNativeDelegationKind({ kind: "primary", headers })
      const stamp = simulatedNativeIds(profile.provider)
      const created = await collect(
        (await driverA.doStream(stamp.call({ prompt: [userMsg("first task")], headers }, { role: { agent: profile.internalAgent, system: "" } }))).stream,
      )
      expect(created.at(-1)?.type).toBe("finish")
      const created0 = store.data.get(`bindings/${childSessionID}`)
      const foreignSessionID = isRecord(created0) ? created0["foreignSessionID"] : undefined
      expect(foreignSessionID).toBeString()
      expect(created0).toMatchObject({ creationApplied: { model: "adaptive" } })
      await driverA.close()

      // A respawned fake re-serves the pristine catalog: the bound session's
      // frozen applied model contradicts the foreign-reported current, so
      // SET-16 pauses the continuation — zero writes, zero prompts — and the
      // caller's refused `restore` keeps the pause.
      const journalB: Record<string, unknown>[] = []
      const driverB = createNativeDelegationDriver({
        profile,
        sessionParentage: verifiedChildParentage(),
        cwd,
        storage: store,
        creationPolicy: { model: "adaptive" },
        bridgeJournal: (entry) => journalB.push(entry),
        spawnEngine: fakeEngineSpawn({ dialect: wire, env: { ...nativeScenario(profile.delegatedMode), FAKE_ACP_REJECT_SET: "1" } }),
      })
      drivers.push(driverB)
      const driftHeaders: Record<string, string> = {
        "x-opencode-session-id": childSessionID,
        "x-opencode-parent-session-id": "ses_parent",
      }
      markNativeDelegationKind({ kind: "primary", headers: driftHeaders })
      const parts = await collect(
        (
          await driverB.doStream(
            stamp.call({
              prompt: [
                userMsg("first task"),
                { role: "assistant", content: [{ type: "text", text: "pong: first task" }] },
                userMsg("continue"),
              ],
              headers: driftHeaders,
            }),
          )
        ).stream,
      )
      const notice = errorText(parts)
      expect(notice).toContain("paused")
      expect(notice).toContain('model: frozen "adaptive", reported "swe-2-high"')
      expect(journalB.filter((entry) => entry.event === "continuation-drift")).toEqual([
        expect.objectContaining({
          verdict: "unconfirmed",
          attach: "load",
          foreignSession: foreignSessionID,
          drifts: [{ facet: "model", frozen: "adaptive", reported: "swe-2-high" }],
        }),
      ])
      const stillPaused = await collect(
        (
          await driverB.doStream(
            stamp.call({
              prompt: [
                userMsg("first task"),
                { role: "assistant", content: [{ type: "text", text: "pong: first task" }] },
                userMsg(`<native-resume>${JSON.stringify({ pause: pauseNonceOf(notice), choice: "restore" })}</native-resume>`),
              ],
              headers: driftHeaders,
            }),
          )
        ).stream,
      )
      expect(errorText(stillPaused)).toContain("paused")
      expect(journalB.filter((entry) => entry.event === "resume-write")).toEqual([
        expect.objectContaining({ facet: "model", requested: "adaptive", outcome: "refused" }),
      ])
      expect(store.data.get(`bindings/${childSessionID}`)).toMatchObject({
        foreignSessionID,
        creationApplied: expect.objectContaining({ model: "adaptive" }),
      })
    })
  }
})
