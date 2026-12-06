import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { hostDoubleProviderRows } from "../support/plugin-host"
import {
  AGY_1_4_3_CATALOG,
  AGY_1_4_3_MODEL_THINKING,
} from "../support/host-route-fixtures"
import {
  assistantEventMessage,
  bootJourney,
  errorText,
  isRecord,
  releaseJourney,
  sentMethods,
  sentParams,
  tempJourneyDir,
  type JourneyBoot,
  type JourneyModel,
} from "./support"

const boots: JourneyBoot[] = []
afterEach(async () => {
  await releaseJourney(boots)
})

const fireHook = async (
  host: JourneyBoot,
  name: string,
  providerID: string,
  event: Record<string, unknown>,
) => {
  for (const hook of host.sessionHooks) {
    if (hook.name !== name) continue
    if (!isRecord(hook.options) || hook.options["providerID"] !== providerID) continue
    await hook.callback(event)
  }
  return event
}

const seedRoot = (host: JourneyBoot, sessionID: string, variant?: string) => {
  host.sessions.set(sessionID, {
    id: sessionID,
    model: { providerID: "devin", id: "swe-2-high", ...(variant === undefined ? {} : { variant }) },
  })
  host.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "u1" }])
}

const antigravityDir = (): { readonly directory: string; readonly config: string } => {
  const directory = tempJourneyDir("vj4-agy-")
  const config = join(directory, "agy-config.json")
  writeFileSync(config, JSON.stringify(AGY_1_4_3_CATALOG))
  return { directory, config }
}

describe("VJ-4 continuity, compaction and cross-Harness switch", () => {
  test("restart reattaches the bound root trajectory instead of minting a new one", async () => {
    const first = await bootJourney()
    boots.push(first)
    seedRoot(first, "ses_vj4_restart")
    const before = await first.turn({ sessionID: "ses_vj4_restart", prompt: "u1" })
    expect(errorText(before.parts)).toBe("")
    const foreign = first.binding("ses_vj4_restart")?.["foreignSessionID"]
    expect(foreign).toBeString()
    await first.close()

    const second = await bootJourney({ executables: first.executables, storage: first.storage })
    boots.push(second)
    seedRoot(second, "ses_vj4_restart")
    second.listings.set("ses_vj4_restart", [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
    ])
    const after = await second.turn({
      sessionID: "ses_vj4_restart",
      prompt: ["u1", "u2"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
      ],
    })

    expect(errorText(after.parts)).toBe("")
    expect(sentMethods(second.wirePath)).toContain("session/load")
    expect(sentMethods(second.wirePath)).not.toContain("session/new")
    expect(second.binding("ses_vj4_restart")?.["foreignSessionID"]).toBe(foreign)
    expect(second.binding("ses_vj4_restart")?.["turn"]).toBe(2)
  })

  test("host compaction resolves from the local checkpoint with zero foreign prompts", async () => {
    const host = await bootJourney()
    boots.push(host)
    seedRoot(host, "ses_vj4_compact")
    const first = await host.turn({ sessionID: "ses_vj4_compact", prompt: "u1" })
    expect(errorText(first.parts)).toBe("")
    const promptsBefore = sentParams(host.wirePath, "session/prompt").length

    const event = await fireHook(host, "compaction", "devin", {
      sessionID: "ses_vj4_compact",
      agent: "build",
      model: { providerID: "devin", id: "swe-2-high" },
      kind: "compaction",
      system: [],
      messages: [],
      options: {},
      tools: {},
      result: undefined,
    })

    const result = event["result"]
    if (!isRecord(result) || typeof result.summary !== "string") throw new Error("missing compaction summary")
    const foreign = host.binding("ses_vj4_compact")?.["foreignSessionID"]
    if (typeof foreign !== "string" || foreign === "") throw new Error("missing foreign session ID")
    expect(result.summary).toContain("ses_vj4_compact")
    expect(result.summary).toContain(foreign)
    expect(sentParams(host.wirePath, "session/prompt")).toHaveLength(promptsBefore)
    expect(sentMethods(host.wirePath)).not.toContain("session/load")
  })

  test("cross-Harness switch starts a fresh trajectory, preserves the old row and never leaks its foreign id", async () => {
    const agy = antigravityDir()
    const host = await bootJourney({
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: agy.config,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_NATIVE_POLICY: "1",
        },
      },
    })
    boots.push(host)
    seedRoot(host, "ses_vj4_switch")
    const first = await host.turn({ sessionID: "ses_vj4_switch", prompt: "u1" })
    expect(errorText(first.parts)).toBe("")
    const devinForeign = String(host.binding("ses_vj4_switch")?.["foreignSessionID"])
    expect(devinForeign).not.toBe("")

    host.sessions.set("ses_vj4_switch", {
      id: "ses_vj4_switch",
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" },
    })
    host.listings.set("ses_vj4_switch", [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
    ])
    const switched = await host.turn({
      sessionID: "ses_vj4_switch",
      prompt: ["u1", "u2"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
      ],
    })

    expect(errorText(switched.parts)).toBe("")
    expect(switched.text).not.toContain(devinForeign)
    const agyWire = host.wirePaths["antigravity"]
    expect(sentMethods(agyWire)).toContain("session/new")
    expect(JSON.stringify(switched.parts)).not.toContain(devinForeign)
    expect(JSON.stringify(sentParams(agyWire, "session/prompt"))).not.toContain(devinForeign)
    const binding = host.binding("ses_vj4_switch")
    expect(binding?.["harness"]).toBe("antigravity")
    expect(binding?.["foreignSessionID"]).not.toBe(devinForeign)
    expect(host.storage.map.get(`switched-out/ses_vj4_switch/devin/${devinForeign}`)).toBeDefined()
    expect([...host.languages.keys()]).not.toContain("anthropic")
    expect([...host.languages.keys()]).not.toContain("opencode")

    const agyForeign = String(binding?.["foreignSessionID"])
    host.sessions.set("ses_vj4_switch", {
      id: "ses_vj4_switch",
      model: { providerID: "devin", id: "swe-2-high", variant: "medium" },
    })
    host.listings.set("ses_vj4_switch", [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
      { id: "msg_3", type: "user", text: "u3" },
    ])
    const back = await host.turn({
      sessionID: "ses_vj4_switch",
      prompt: ["u1", "u2", "u3"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
        { id: "msg_3", role: "user", text: "u3" },
      ],
    })

    expect(errorText(back.parts)).toBe("")
    expect(back.text).not.toContain(devinForeign)
    expect(back.text).not.toContain(agyForeign)
    expect(JSON.stringify(sentParams(host.wirePath, "session/prompt"))).not.toContain(agyForeign)
    expect(sentParams(host.wirePath, "session/new")).toHaveLength(2)
    expect(sentParams(agyWire, "session/prompt")).toHaveLength(1)
    const returned = host.binding("ses_vj4_switch")
    expect(returned?.["harness"]).toBe("devin")
    expect(returned?.["foreignSessionID"]).not.toBe(devinForeign)
    expect(returned?.["foreignSessionID"]).not.toBe(agyForeign)
    expect(host.storage.map.get(`switched-out/ses_vj4_switch/antigravity/${agyForeign}`)).toBeDefined()
  })

  test("a host-owned native turn leaves no Steward trace, and the next Harness trajectory carries host context without the prior foreign id", async () => {
    // The native model's own SDK execution is host-owned and not reachable
    // through the fake ACP seam; this drives the host hook surface the plugin
    // registers (the unscoped context pass) and every Steward-owned surface.
    const agy = antigravityDir()
    const host = await bootJourney({
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: agy.config,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_NATIVE_POLICY: "1",
        },
      },
    })
    boots.push(host)
    seedRoot(host, "ses_vj4_native")
    const first = await host.turn({ sessionID: "ses_vj4_native", prompt: "u1" })
    expect(errorText(first.parts)).toBe("")
    const devinForeign = String(host.binding("ses_vj4_native")?.["foreignSessionID"])
    expect(devinForeign).not.toBe("")
    expect(host.languages.has("devin")).toBe(true)
    expect(host.languages.has("antigravity")).toBe(true)
    expect(first.parts.some((part) => part.type === "tool-call")).toBe(true)
    expect(first.parts.some((part) => part.type === "tool-result")).toBe(true)

    const devinFrames = sentMethods(host.wirePath).length
    const native: JourneyModel = { providerID: "opencode", id: "big-pickle" }
    host.sessions.set("ses_vj4_native", { id: "ses_vj4_native", model: native })
    const nativeTurn = await host.hostTurn({
      sessionID: "ses_vj4_native",
      model: native,
      messages: [
        { id: "msg_1", role: "user", content: [{ type: "text", text: "u1" }] },
        assistantEventMessage("msg_2", first.parts),
        { id: "msg_3", role: "user", content: [{ type: "text", text: "u2-native" }] },
      ],
    })

    const assistant = nativeTurn.messages.find((message) => message.id === "msg_2")
    const assistantContent = assistant !== undefined && typeof assistant.content !== "string" ? assistant.content : []
    const assistantText = assistantContent.flatMap((part) => part.type === "text" ? [part.text] : []).join("")
    expect(assistantContent.some((part) => part.type === "tool-call" || part.type === "tool-result")).toBe(false)
    expect(assistantText).toContain("pong: u1")
    expect(JSON.stringify(nativeTurn.messages)).not.toContain(devinForeign)
    expect(nativeTurn.headers).toEqual({})
    expect(nativeTurn.options).toEqual({})
    expect(host.languages.has(native.providerID)).toBe(false)
    expect(hostDoubleProviderRows(host.context).has(native.providerID)).toBe(false)
    expect(sentMethods(host.wirePath)).toHaveLength(devinFrames)
    expect(existsSync(host.wirePaths.antigravity)).toBe(false)
    expect(host.binding("ses_vj4_native")?.["harness"]).toBe("devin")
    expect(host.binding("ses_vj4_native")?.["foreignSessionID"]).toBe(devinForeign)
    expect(host.binding("ses_vj4_native")?.["turn"]).toBe(1)

    host.listings.set("ses_vj4_native", [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "assistant", text: "pong: u1" },
      { id: "msg_3", type: "user", text: "u2-native" },
      { id: "msg_4", type: "assistant", text: "native-only-answer" },
      { id: "msg_5", type: "user", text: "u3" },
    ])
    host.sessions.set("ses_vj4_native", {
      id: "ses_vj4_native",
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" },
    })
    const subsequent = await host.turn({
      sessionID: "ses_vj4_native",
      prompt: ["u1", "u2-native", "u3"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_3", role: "user", text: "u2-native" },
        { id: "msg_5", role: "user", text: "u3" },
      ],
    })

    expect(errorText(subsequent.parts)).toBe("")
    const agyWire = host.wirePaths.antigravity
    expect(sentMethods(agyWire)).toContain("session/new")
    expect(sentMethods(agyWire)).not.toContain("session/load")
    const agyPrompts = JSON.stringify(sentParams(agyWire, "session/prompt"))
    expect(agyPrompts).toContain("u1")
    expect(agyPrompts).toContain("u2-native")
    expect(agyPrompts).toContain("u3")
    expect(agyPrompts).toContain("native-only-answer")
    expect(agyPrompts).not.toContain(devinForeign)
    expect(subsequent.text).not.toContain(devinForeign)
    expect(JSON.stringify(subsequent.parts)).not.toContain(devinForeign)
    const binding = host.binding("ses_vj4_native")
    expect(binding?.["harness"]).toBe("antigravity")
    expect(binding?.["foreignSessionID"]).not.toBe(devinForeign)
    expect(host.storage.map.get(`switched-out/ses_vj4_native/devin/${devinForeign}`)).toBeDefined()
  })

  test("Antigravity cold restart reasserts Carbon high before prompting the same foreign session", async () => {
    const agy = antigravityDir()
    writeFileSync(agy.config, JSON.stringify(AGY_1_4_3_CATALOG.map((entry) => entry.id === "model"
      ? { ...entry, options: [...entry.options, { value: "gemini-4-carbon", name: "Gemini 4 Carbon" }] }
      : entry)))
    const agyEnv = {
      FAKE_ACP_CONFIG: agy.config,
      FAKE_ACP_MODEL_THINKING: JSON.stringify({
        ...JSON.parse(AGY_1_4_3_MODEL_THINKING),
        "gemini-4-carbon": {
          currentValue: "medium",
          options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
        },
      }),
      FAKE_ACP_NATIVE_POLICY: "1",
    }
    const first = await bootJourney({ harnesses: { antigravity: agyEnv } })
    boots.push(first)
    const sessionID = "ses_vj4_agy_restart"
    first.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-carbon", variant: "high" },
    })
    first.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "agy u1" }])
    const before = await first.turn({ sessionID, prompt: "agy u1" })
    expect(errorText(before.parts)).toBe("")
    const foreign = first.binding(sessionID)?.["foreignSessionID"]
    if (typeof foreign !== "string" || foreign === "") throw new Error("missing Antigravity foreignSessionID")
    await first.close()

    const second = await bootJourney({
      executables: first.executables,
      storage: first.storage,
    })
    boots.push(second)
    second.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-carbon", variant: "high" },
    })
    second.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "agy u1" },
      { id: "msg_2", type: "user", text: "agy u2" },
    ])
    const after = await second.turn({
      sessionID,
      prompt: ["agy u1", "agy u2"],
      messages: [
        { id: "msg_1", role: "user", text: "agy u1" },
        { id: "msg_2", role: "user", text: "agy u2" },
      ],
    })
    expect(errorText(after.parts)).toBe("")
    const agyWire = second.wirePaths.antigravity
    expect(sentMethods(agyWire)).toContain("session/load")
    expect(sentMethods(agyWire)).not.toContain("session/new")
    expect(sentParams(agyWire, "session/load")).toEqual([expect.objectContaining({ sessionId: foreign })])
    expect(sentParams(agyWire, "session/set_config_option")).toEqual([
      { sessionId: foreign, configId: "model", value: "gemini-4-carbon" },
      { sessionId: foreign, configId: "thinking_level", value: "high" },
    ])
    expect(sentMethods(agyWire).filter((method) => method.startsWith("session/"))).toEqual([
      "session/load", "session/set_config_option", "session/set_config_option", "session/prompt",
    ])
    expect(after.text).toContain("agy u2")
    expect(second.binding(sessionID)?.["foreignSessionID"]).toBe(foreign)
    expect(second.binding(sessionID)?.["turn"]).toBe(2)

    const promptsBefore = sentParams(agyWire, "session/prompt").length
    const event = await fireHook(second, "compaction", "antigravity", {
      sessionID,
      agent: "build",
      model: { providerID: "antigravity", id: "gemini-4-carbon", variant: "high" },
      kind: "compaction",
      system: [],
      messages: [],
      options: {},
      tools: {},
      result: undefined,
    })
    const result = event["result"]
    if (!isRecord(result) || typeof result.summary !== "string") throw new Error("missing Antigravity compaction summary")
    expect(result.summary).toContain(sessionID)
    expect(result.summary).toContain(foreign)
    expect(sentParams(agyWire, "session/prompt")).toHaveLength(promptsBefore)
  })

  test("root round-trip (default#high -> non-default#low -> default#high) and dual (model, effort) switch stay on one trajectory", async () => {
    const agy = antigravityDir()
    const host = await bootJourney({
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: agy.config,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_NATIVE_POLICY: "1",
        },
      },
    })
    boots.push(host)
    const sessionID = "ses_vj4_roundtrip"

    // Turn 1: gemini-3.8-flash#high (catalog default)
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" },
    })
    host.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "t1 flash high" }])
    const t1 = await host.turn({ sessionID, prompt: "t1 flash high" })
    expect(errorText(t1.parts)).toBe("")
    const foreign = host.binding(sessionID)?.["foreignSessionID"]
    expect(typeof foreign).toBe("string")

    // Turn 2: dual switch to gemini-4-hydrogen#low (BUG-18)
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "low" },
    })
    host.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "t1 flash high" },
      { id: "msg_2", type: "user", text: "t2 hydrogen low" },
    ])
    const t2 = await host.turn({
      sessionID,
      prompt: ["t1 flash high", "t2 hydrogen low"],
      messages: [
        { id: "msg_1", role: "user", text: "t1 flash high" },
        { id: "msg_2", role: "user", text: "t2 hydrogen low" },
      ],
    })
    expect(errorText(t2.parts)).toBe("")

    // Turn 3: root round-trip back to gemini-3.8-flash#high (BUG-3)
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" },
    })
    host.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "t1 flash high" },
      { id: "msg_2", type: "user", text: "t2 hydrogen low" },
      { id: "msg_3", type: "user", text: "t3 back to flash high" },
    ])
    const t3 = await host.turn({
      sessionID,
      prompt: ["t1 flash high", "t2 hydrogen low", "t3 back to flash high"],
      messages: [
        { id: "msg_1", role: "user", text: "t1 flash high" },
        { id: "msg_2", role: "user", text: "t2 hydrogen low" },
        { id: "msg_3", role: "user", text: "t3 back to flash high" },
      ],
    })
    expect(errorText(t3.parts)).toBe("")

    const agyWire = host.wirePaths.antigravity
    expect(sentParams(agyWire, "session/new")).toHaveLength(1)
    expect(sentParams(agyWire, "session/load")).toHaveLength(0)
    expect(sentParams(agyWire, "session/prompt")).toHaveLength(3)
    expect(sentParams(agyWire, "session/set_config_option")).toEqual([
      { sessionId: foreign, configId: "model", value: "gemini-4-hydrogen" },
      { sessionId: foreign, configId: "thinking_level", value: "low" },
      { sessionId: foreign, configId: "model", value: "gemini-3.8-flash" },
    ])
    expect(host.binding(sessionID)?.["foreignSessionID"]).toBe(foreign)
    expect(host.binding(sessionID)?.["turn"]).toBe(3)
    expect(host.binding(sessionID)?.["currentTransportRef"]).toBe("gemini-3.8-flash#high")
  })
})
