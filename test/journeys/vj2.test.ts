import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { nativeProviderPackage } from "../../src/delegation/native-registration"
import { AGY_1_4_3_CATALOG, AGY_1_4_3_MODEL_THINKING } from "../support/host-route-fixtures"
import { agy1522ConfigOptions, agy1522ModelThinkingJson, agy1522VendorModels } from "../support/antigravity-1522-fixture"
import { hostDoubleProviderRows } from "../support/plugin-host"
import { bootJourney, errorText, isRecord, readWire, releaseJourney, sentMethods, sentParams, tempJourneyDir, type JourneyBoot, type JourneyModel } from "./support"

const DEVIN = "devin"
const MODEL = "swe-2-high"

const boots: JourneyBoot[] = []
afterEach(async () => {
  await releaseJourney(boots)
})

const boot = async (env: Record<string, string> = {}): Promise<JourneyBoot> => {
  const created = await bootJourney({ env })
  boots.push(created)
  return created
}

const seedRoot = (host: JourneyBoot, sessionID: string, variant?: string) => {
  host.sessions.set(sessionID, {
    id: sessionID,
    model: { providerID: DEVIN, id: MODEL, ...(variant === undefined ? {} : { variant }) },
  })
  host.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "u1" }])
}

const toolResultText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) =>
    part.type === "tool-result" && isRecord(part.result) && typeof part.result.value === "string"
      ? [part.result.value]
      : [],
  ).join("\n")

describe("VJ-2 root config, effort rotation and native parts", () => {
  test("a root turn applies its model ref and streams message, reasoning and tool parts", async () => {
    const host = await boot()
    host.sessions.set("ses_vj2_root", {
      id: "ses_vj2_root",
      model: { providerID: DEVIN, id: "claude-opus-5-5-medium" },
    })
    host.listings.set("ses_vj2_root", [{ id: "msg_1", type: "user", text: "u1" }])

    const turn = await host.turn({ sessionID: "ses_vj2_root", prompt: "u1" })

    expect(turn.errors).toBe("")
    expect(sentParams(host.wirePath, "session/set_config_option")).toEqual([
      expect.objectContaining({ configId: "model", value: "claude-opus-5-5-medium" }),
    ])
    expect(turn.parts.some((part) => part.type === "reasoning-delta")).toBe(true)
    expect(turn.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")).toContain("pong: u1")
    expect(turn.parts.filter((part) => part.type === "tool-call")).toHaveLength(1)
    expect(turn.parts.filter((part) => part.type === "tool-result")).toHaveLength(1)
    expect(turn.parts.at(-1)?.type).toBe("finish")
    expect(toolResultText(turn.parts)).toContain("fake-tool-output")

    const binding = host.binding("ses_vj2_root")
    expect(binding?.["foreignSessionID"]).toBeString()
    expect(binding?.["harness"]).toBe("devin")
    expect(sentParams(host.wirePath, "initialize")[0]?.["protocolVersion"]).toBe(1)
    expect(sentMethods(host.wirePath)).toContain("session/prompt")
  })

  test("effort rotation writes one confirmed thought_level on the same root binding", async () => {
    const host = await boot()
    seedRoot(host, "ses_vj2_rotate")

    const first = await host.turn({ sessionID: "ses_vj2_rotate", prompt: "u1" })
    expect(first.errors).toBe("")
    const foreign = host.binding("ses_vj2_rotate")?.["foreignSessionID"]

    host.sessions.set("ses_vj2_rotate", {
      id: "ses_vj2_rotate",
      model: { providerID: DEVIN, id: MODEL, variant: "medium" },
    })
    host.listings.set("ses_vj2_rotate", [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
    ])
    const second = await host.turn({
      sessionID: "ses_vj2_rotate",
      prompt: ["u1", "u2"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
      ],
    })

    expect(second.errors).toBe("")
    expect(sentParams(host.wirePath, "session/new")).toHaveLength(1)
    expect(sentParams(host.wirePath, "session/set_config_option")).toEqual([
      { sessionId: foreign, configId: "thought_level", value: "medium" },
    ])
    expect(host.binding("ses_vj2_rotate")?.["foreignSessionID"]).toBe(foreign)
    const secondPrompt = JSON.stringify(sentParams(host.wirePath, "session/prompt").at(-1))
    expect(secondPrompt).toContain("u2")
    expect(secondPrompt).not.toContain('"transcript"')
  })

  test("resolved root and child session rows both apply their effort", async () => {
    const host = await boot()
    seedRoot(host, "ses_vj2_scope_root", "medium")
    host.sessions.set("ses_vj2_scope_child", {
      id: "ses_vj2_scope_child",
      parentID: "ses_vj2_parent",
      agent: "executor",
      model: { providerID: DEVIN, id: MODEL, variant: "medium" },
    })
    host.listings.set("ses_vj2_scope_child", [{ id: "msg_1", type: "user", text: "c1" }])

    const root = await host.turn({ sessionID: "ses_vj2_scope_root", prompt: "u1" })
    const child = await host.turn({ sessionID: "ses_vj2_scope_child", prompt: "c1", agent: "executor" })

    expect(errorText(root.parts)).toBe("")
    expect(errorText(child.parts)).toBe("")
    expect(host.binding("ses_vj2_scope_root")?.["foreignSessionID"]).toBeString()
    expect(host.binding("ses_vj2_scope_child")?.["foreignSessionID"]).toBeString()
    expect(host.storage.map.get("root-bindings/ses_vj2_scope_child")).toBeUndefined()
    expect(sentParams(host.wirePath, "session/new")).toHaveLength(2)
    expect(
      sentParams(host.wirePath, "session/set_config_option").filter((params) => params["configId"] === "thought_level"),
    ).toHaveLength(2)
  })

  test("the registered aisdk package loads, its language hook replaces the sentinel, and a root turn streams natively", async () => {
    const host = await boot()
    const record = hostDoubleProviderRows(host.context).get(DEVIN)
    expect(record?.provider.package).toBe(nativeProviderPackage())
    expect(record?.provider.activation).toBe("enabled")
    expect(record?.models.has("nd-delegate")).toBe(true)

    const packageRef = record?.provider.package
    if (typeof packageRef !== "string" || !packageRef.startsWith("aisdk:")) throw new Error("missing aisdk package")
    const packageURL = packageRef.slice("aisdk:".length)
    expect(existsSync(fileURLToPath(packageURL))).toBe(true)
    const factory: unknown = await import(packageURL)
    if (!isRecord(factory) || typeof factory.createNativeDelegateProvider !== "function") {
      throw new Error("registered aisdk package has no provider factory")
    }
    const provider: unknown = factory.createNativeDelegateProvider({ name: DEVIN })
    if (!isRecord(provider) || typeof provider.languageModel !== "function") {
      throw new Error("registered aisdk provider has no language model factory")
    }
    const sentinel: unknown = provider.languageModel("nd-delegate")
    if (!isRecord(sentinel) || typeof sentinel.doStream !== "function" || typeof sentinel.doGenerate !== "function") {
      throw new Error("registered aisdk sentinel has no generation methods")
    }
    await expect(sentinel.doStream()).rejects.toThrow("driver was not installed by the language hook")
    await expect(sentinel.doGenerate()).rejects.toThrow("driver was not installed by the language hook")
    expect(host.languages.get(DEVIN)).toBeDefined()

    seedRoot(host, "ses_vj2_provider", "medium")
    const turn = await host.turn({ sessionID: "ses_vj2_provider", prompt: "u1" })

    expect(turn.errors).toBe("")
    expect(turn.parts.filter((part) => part.type === "finish")).toHaveLength(1)
    expect(turn.text).toContain("pong: u1")
  })

  test("resolved host rows preserve a session variant, an omitted root variant, and an agent's configured variant", async () => {
    let childTurns = 0
    const agentModel: JourneyModel = { providerID: DEVIN, id: MODEL, variant: "high" }
    const host = await bootJourney({
      agentGet: async ({ agentID }) => agentID === "vj2-role"
        ? {
            data: {
              model: agentModel,
              permissions: [{ action: "*", resource: "*", effect: "allow" }],
            },
          }
        : { data: undefined },
      subagent: async (input, context) => {
        if (!isRecord(input) || input.agent !== "vj2-role" || input.prompt !== "c1") {
          throw new Error("unexpected configured agent selection")
        }
        childTurns += 1
        const childID = `ses_vj2_child_${childTurns}`
        host.sessions.set(childID, {
          id: childID,
          parentID: context.sessionID,
          agent: input.agent,
          model: agentModel,
        })
        host.listings.set(childID, [{ id: "msg_1", type: "user", text: "c1" }])
        await context.progress?.({ sessionID: childID, status: "running" })
        const child = await host.turn({ sessionID: childID, prompt: String(input.prompt), agent: String(input.agent) })
        if (child.errors !== "") throw new Error(child.errors)
        return {
          content: `<subagent sessionID="${childID}" state="completed">\n${child.text}\n</subagent>`,
          output: { sessionID: childID, status: "completed", output: child.text },
          metadata: { sessionID: childID, status: "completed" },
        }
      },
    })
    boots.push(host)

    host.sessions.set("ses_vj2_stripped", { id: "ses_vj2_stripped", model: { providerID: DEVIN, id: "claude-opus-5-5-medium" } })
    host.listings.set("ses_vj2_stripped", [{ id: "msg_1", type: "user", text: "u1" }])
    const stripped = await host.turn({ sessionID: "ses_vj2_stripped", prompt: "u1" })
    expect(stripped.errors).toBe("")
    const strippedWrites = sentParams(host.wirePath, "session/set_config_option")
    expect(strippedWrites.filter((params) => params["configId"] === "model")).toEqual([
      expect.objectContaining({ value: "claude-opus-5-5-medium" }),
    ])
    expect(strippedWrites.filter((params) => params["configId"] === "thought_level")).toHaveLength(0)

    seedRoot(host, "ses_vj2_root_variant", "medium")
    const variant = await host.turn({ sessionID: "ses_vj2_root_variant", prompt: "u1" })
    expect(variant.errors).toBe("")
    expect(
      sentParams(host.wirePath, "session/set_config_option").filter(
        (params) => params["sessionId"] === host.binding("ses_vj2_root_variant")?.["foreignSessionID"]
          && params["configId"] === "thought_level",
      ),
    ).toEqual([expect.objectContaining({ value: "medium" })])

    host.sessions.set("ses_vj2_parent", {
      id: "ses_vj2_parent",
      model: { providerID: DEVIN, id: MODEL, variant: "medium" },
    })
    host.listings.set("ses_vj2_parent", [{ id: "msg_1", type: "user", text: "u1" }])
    const result = await host.tool("subagent").execute(
      { agent: "vj2-role", description: "config precedence", prompt: "c1" },
      {
        sessionID: "ses_vj2_parent",
        id: "call_vj2_config",
        signal: new AbortController().signal,
        progress: async () => {},
      },
    )

    expect(result.metadata?.["status"]).toBe("completed")
    const childID = String(result.metadata?.["sessionID"])
    const childForeign = host.binding(childID)?.["foreignSessionID"]
    expect(childForeign).toBeString()
    // The builtin child's own `#high` is an explicit id-encoded effort: it
    // settles once on the created session before its first prompt, and the
    // binding freezes the confirmed receipt. A bare-model row writes nothing.
    expect(
      sentParams(host.wirePath, "session/set_config_option").filter(
        (params) => params["sessionId"] === childForeign && params["configId"] === "thought_level",
      ),
    ).toEqual([{ sessionId: childForeign, configId: "thought_level", value: "high" }])
    const childFrames = readWire(host.wirePath)
    const isChildMethod = (frame: (typeof childFrames)[number], method: string): boolean =>
      frame.direction === "in" && frame.kind === "method" && frame.method === method &&
      isRecord(frame.params) && frame.params["sessionId"] === childForeign
    const effortWriteAt = childFrames.findIndex((frame) => isChildMethod(frame, "session/set_config_option"))
    const childPromptAt = childFrames.findIndex((frame) => isChildMethod(frame, "session/prompt"))
    expect(effortWriteAt).toBeGreaterThanOrEqual(0)
    expect(childPromptAt).toBeGreaterThan(effortWriteAt)
    const childApplied = host.binding(childID)?.["creationApplied"]
    const childReceipts = isRecord(childApplied) && isRecord(childApplied["receipts"]) ? childApplied["receipts"] : undefined
    expect(childReceipts?.["thinking"]).toEqual({ requested: "high", applied: "high", appliedState: "confirmed" })
    expect(childReceipts?.["model"]).toMatchObject({
      requested: "swe-2-high",
      applied: "swe-2-high",
      appliedState: "confirmed",
      resolvedEffort: "high",
    })
    expect(sentParams(host.wirePath, "session/new")).toHaveLength(3)
  })

  test("Antigravity root config, in-place thinking_level rotation, and aisdk provider registration stay at parity with Devin", async () => {
    const dir = tempJourneyDir("vj2-agy-")
    const configPath = join(dir, "agy-config.json")
    writeFileSync(configPath, JSON.stringify(AGY_1_4_3_CATALOG))
    const host = await bootJourney({
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_NATIVE_POLICY: "1",
          FAKE_ACP_SCENARIO: "rich",
        },
      },
    })
    boots.push(host)

    const agyRow = hostDoubleProviderRows(host.context).get("antigravity")
    expect(agyRow?.provider.package).toBe(nativeProviderPackage())
    expect(agyRow?.provider.activation).toBe("enabled")
    expect(host.languages.has("antigravity")).toBe(true)
    const packageRef = agyRow?.provider.package
    if (typeof packageRef !== "string" || !packageRef.startsWith("aisdk:")) throw new Error("missing Antigravity aisdk package")
    expect(existsSync(fileURLToPath(packageRef.slice("aisdk:".length)))).toBe(true)

    const sessionID = "ses_vj2_agy_root"
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" },
    })
    host.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "u1" }])
    const first = await host.turn({ sessionID, prompt: "u1" })
    expect(errorText(first.parts)).toBe("")
    expect(first.parts.some((part) => part.type === "reasoning-delta")).toBe(true)
    expect(first.parts.some((part) => part.type === "tool-call")).toBe(true)
    expect(first.parts.some((part) => part.type === "tool-result")).toBe(true)
    const foreign = host.binding(sessionID)?.["foreignSessionID"]
    expect(foreign).toBeString()

    // Rotate thinking_level in place on the same bound Antigravity session.
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "high" },
    })
    host.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
    ])
    const second = await host.turn({
      sessionID,
      prompt: ["u1", "u2"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
      ],
    })
    expect(errorText(second.parts)).toBe("")
    const agyWire = host.wirePaths.antigravity
    expect(sentParams(agyWire, "session/new")).toHaveLength(1)
    expect(
      sentParams(agyWire, "session/set_config_option").filter(
        (params) => params["sessionId"] === foreign && params["configId"] === "thinking_level",
      ).map((params) => params["value"]),
    ).toEqual(["xhigh", "high"])
    expect(host.binding(sessionID)?.["foreignSessionID"]).toBe(foreign)
    expect(host.binding(sessionID)?.["turn"]).toBe(2)
  })

  test("Antigravity agy acp 1.5.22 thought_level and effort-less orchestrator switch in place on one root trajectory", async () => {
    const dir = tempJourneyDir("vj2-agy-1522-")
    const configPath = join(dir, "agy-1522-config.json")
    writeFileSync(configPath, JSON.stringify(agy1522ConfigOptions("gemini-pro-orchestrator-neon", false)))
    const host = await bootJourney({
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_VENDOR_MODELS: JSON.stringify(agy1522VendorModels("gemini-pro-orchestrator-neon")),
          FAKE_ACP_MODEL_THINKING: agy1522ModelThinkingJson(),
          FAKE_ACP_NATIVE_POLICY: "1",
          FAKE_ACP_SCENARIO: "rich",
        },
      },
    })
    boots.push(host)

    const sessionID = "ses_vj2_agy_1522_root"
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-pro-orchestrator-neon" },
    })
    host.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "u1" }])
    const first = await host.turn({ sessionID, prompt: "u1" })
    expect(errorText(first.parts)).toBe("")
    const foreign = host.binding(sessionID)?.["foreignSessionID"]
    expect(foreign).toBeString()

    // Switch from effort-less orchestrator to gemini-4-neon#xhigh in place.
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" },
    })
    host.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
    ])
    const second = await host.turn({
      sessionID,
      prompt: ["u1", "u2"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
      ],
    })
    expect(errorText(second.parts)).toBe("")

    // Refusing an effort on an effort-less orchestrator or unsupported xhigh on carbon writes nothing on the wire.
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-carbon", variant: "xhigh" },
    })
    host.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
      { id: "msg_3", type: "user", text: "u3" },
    ])
    const refusedCarbon = await host.turn({
      sessionID,
      prompt: ["u1", "u2", "u3"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
        { id: "msg_3", role: "user", text: "u3" },
      ],
    })
    expect(errorText(refusedCarbon.parts)).toContain("unadvertised-effort")

    // Switch to gemini-4-carbon#high in place (narrowed thought_level).
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-4-carbon", variant: "high" },
    })
    host.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
      { id: "msg_3", type: "user", text: "u3" },
    ])
    const third = await host.turn({
      sessionID,
      prompt: ["u1", "u2", "u3"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
        { id: "msg_3", role: "user", text: "u3" },
      ],
    })
    expect(errorText(third.parts)).toBe("")

    // Switch back to bare effort-less orchestrator (zero thought_level write).
    host.sessions.set(sessionID, {
      id: sessionID,
      model: { providerID: "antigravity", id: "gemini-pro-orchestrator-neon" },
    })
    host.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
      { id: "msg_3", type: "user", text: "u3" },
      { id: "msg_4", type: "user", text: "u4" },
    ])
    const fourth = await host.turn({
      sessionID,
      prompt: ["u1", "u2", "u3", "u4"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
        { id: "msg_3", role: "user", text: "u3" },
        { id: "msg_4", role: "user", text: "u4" },
      ],
    })
    expect(errorText(fourth.parts)).toBe("")

    // Continue another turn on the effort-less orchestrator (no stale thinking drift pause).
    host.listings.set(sessionID, [
      { id: "msg_1", type: "user", text: "u1" },
      { id: "msg_2", type: "user", text: "u2" },
      { id: "msg_3", type: "user", text: "u3" },
      { id: "msg_4", type: "user", text: "u4" },
      { id: "msg_5", type: "user", text: "u5" },
    ])
    const fifth = await host.turn({
      sessionID,
      prompt: ["u1", "u2", "u3", "u4", "u5"],
      messages: [
        { id: "msg_1", role: "user", text: "u1" },
        { id: "msg_2", role: "user", text: "u2" },
        { id: "msg_3", role: "user", text: "u3" },
        { id: "msg_4", role: "user", text: "u4" },
        { id: "msg_5", role: "user", text: "u5" },
      ],
    })
    expect(errorText(fifth.parts)).toBe("")

    const agyWire = host.wirePaths.antigravity
    expect(sentParams(agyWire, "session/new")).toHaveLength(1)
    expect(sentParams(agyWire, "session/set_config_option")).toEqual([
      { sessionId: foreign, configId: "model", value: "gemini-4-neon" },
      { sessionId: foreign, configId: "thought_level", value: "xhigh" },
      { sessionId: foreign, configId: "model", value: "gemini-4-carbon" },
      { sessionId: foreign, configId: "thought_level", value: "high" },
      { sessionId: foreign, configId: "model", value: "gemini-pro-orchestrator-neon" },
    ])
    expect(host.binding(sessionID)?.["foreignSessionID"]).toBe(foreign)
    expect(host.binding(sessionID)?.["turn"]).toBe(5)
  })
})
