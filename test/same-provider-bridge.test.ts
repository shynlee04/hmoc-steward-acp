import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { SessionUpdate } from "../src/acp"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { setupDelegation } from "../src/delegation/server"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import {
  parseSetupOptions,
  resolveOptionsBridgeMode,
} from "../src/project-options"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createNativeSelectionObserver, decodeNativeSelectionStamp } from "../src/opencode/selection-provenance"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { bridgeInstructionBlock, BRIDGE_FENCE } from "../src/opencode/bridge/directive"
import { admit, type BridgeCatalog } from "../src/opencode/bridge/request"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const drivers: NativeDelegationDriver[] = []
afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => {})
})

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (; ;) {
    const next = await reader.read()
    if (next.done) break
    parts.push(next.value)
  }
  return parts
}

const memoryStorage = (): NativeDelegationStore => {
  const data = new Map<string, unknown>()
  return {
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const makeUatCatalog = (): BridgeCatalog => ({
  profiles: [devinProfile, antigravityProfile],
  agents: [
    { id: "build", mode: "primary", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
    { id: "compaction", mode: "subagent", hidden: true, model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
    { id: "antigravity-delegate", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
    { id: "reviewer-2", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
    { id: "executor-2", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
    { id: "general", mode: "subagent", model: { providerID: "openai", id: "gpt-6.2-sol", variant: "xhigh" } },
    { id: "researcher", mode: "subagent", model: { providerID: "opencode-go", id: "hungerg-free" } },
    { id: "devin-delegate", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" } },
  ],
  models: [
    { providerID: "antigravity", id: "gemini-4-neon", enabled: true },
    { providerID: "antigravity", id: "gemini-4-hydrogen", enabled: true },
    { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
    { providerID: "devin", id: "swe-2-high", enabled: true },
  ],
  tools: [{ name: "subagent", input: {} }],
})

const agyCanonicalConfig = () => [
  {
    configId: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select" as const,
    currentValue: "default",
    options: [{ value: "default", name: "Default" }],
  },
  {
    configId: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: "gemini-4-neon",
    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
  },
  {
    configId: "thought_level",
    name: "Thought Level",
    category: "thought_level",
    type: "select" as const,
    currentValue: "xhigh",
    options: [{ value: "xhigh", name: "XHigh" }],
  },
]

const agyWireConfig = () => [
  {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select" as const,
    currentValue: "default",
    options: [{ value: "default", name: "Default" }],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: "gemini-4-neon",
    options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
  },
  {
    id: "thought_level",
    name: "Thought Level",
    category: "thought_level",
    type: "select" as const,
    currentValue: "xhigh",
    options: [{ value: "xhigh", name: "XHigh" }],
  },
]

const makeOpenSession = (opts: {
  readonly sessionId: string
  readonly onPrompt: (text: string, emit: (update: SessionUpdate) => void) => string
}) => async (input: { readonly events: { readonly onUpdate?: (sessionId: string, update: SessionUpdate, meta: Record<string, unknown>) => void } }) => {
  let pendingText = ""
  return {
    alive: true,
    provenance: {
      path: "/agy",
      version: "1.5.22",
      identity: { path: "/agy", realpath: "/agy", sha256: "3".repeat(64), dependencies: [] },
    },
    capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
    client: {
      newSession: async () => ({
        sessionId: opts.sessionId,
        configOptions: agyCanonicalConfig(),
        observation: { configOptions: agyWireConfig() },
      }),
      resumeSession: async () => ({
        configOptions: agyCanonicalConfig(),
        observation: { configOptions: agyWireConfig() },
      }),
      setConfigOption: async () => [],
      prompt: async (req: { readonly prompt: readonly { readonly type: string; readonly text?: string }[] }) => {
        pendingText = req.prompt.map((block) => (typeof block.text === "string" ? block.text : "")).join("\n")
        return { kind: "dispatched" as const }
      },
      nextUpdate: async () => { throw new Error("unused") },
      settleTurn: async () => {
        const reply = opts.onPrompt(pendingText, (update) => {
          input.events.onUpdate?.(opts.sessionId, update, {})
        })
        return { state: "idle" as const, stopReason: "end_turn", observation: { text: reply, thoughts: "" } }
      },
      cancelSession: async () => {},
      close: async () => {},
    },
    close: async () => {},
  }
}

const makeCallFactory = () => {
  const seq = simulatedNativeIds(antigravityProfile.provider)
  return (sessionID: string, prompt: LanguageModelV3Message[]): LanguageModelV3CallOptions => ({
    prompt,
    headers: {
      "x-opencode-session-id": sessionID,
      "x-opencode-project": "/tmp/repo",
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-neon#xhigh",
    },
    providerOptions: seq.providerOptions(prompt, { role: { agent: "build", system: "" } }),
  })
}

describe("same-provider OpenCode-native subagent bridging (@reviewer-2, @executor-2)", () => {
  test("parseSetupOptions and resolveOptionsBridgeMode accept boolean, 'same-provider', and 'same-provider-auto', default omitted to true, and reject invalid values", () => {
    const omitted = parseSetupOptions({})
    expect(resolveOptionsBridgeMode(omitted, "antigravity")).toBe(true)

    const same = parseSetupOptions({ harnesses: { antigravity: { bridge: "same-provider" } } })
    expect(resolveOptionsBridgeMode(same, "antigravity")).toBe("same-provider")

    const sameAuto = parseSetupOptions({ harnesses: { antigravity: { bridge: "same-provider-auto" } } })
    expect(resolveOptionsBridgeMode(sameAuto, "antigravity")).toBe("same-provider-auto")

    const enabled = parseSetupOptions({ harnesses: { antigravity: { bridge: true } } })
    expect(resolveOptionsBridgeMode(enabled, "antigravity")).toBe(true)

    const disabled = parseSetupOptions({ harnesses: { antigravity: { bridge: false } } })
    expect(resolveOptionsBridgeMode(disabled, "antigravity")).toBe(false)

    expect(() => parseSetupOptions({ harnesses: { antigravity: { bridge: "cross" } } })).toThrow("must be a boolean")
  })

  test("same-provider grant admits same-harness (@reviewer-2, @executor-2) and OpenCode native providers (@general, @researcher, openai/*) while refusing foreign ACP harnesses (devin) and primary/hidden agents", () => {
    const catalog = makeUatCatalog()
    const nonce = "nonce-same-provider-1"
    const record = {
      enabled: true,
      nonce,
      scope: "same-provider",
      allowedTargets: [
        "self",
        "antigravity",
        "agent:antigravity-delegate",
        "agent:reviewer-2",
        "agent:executor-2",
        "agent:general",
        "agent:researcher",
        "antigravity/gemini-4-neon",
        "antigravity/gemini-4-hydrogen",
        "openai/gpt-6.2-sol",
      ],
      capabilities: ["delegate"],
      selection: "antigravity/gemini-4-neon#xhigh",
    }
    const index = {
      owner: (n: string) => (n === nonce ? "ses_main" : undefined),
      consumed: () => false,
      consume: () => {},
    }
    const fence = (body: Record<string, unknown>) =>
      `Delegating now.\n\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce, ...body })}\n\`\`\``

    const okReviewer = admit({
      text: fence({ target: { agent: "reviewer-2" }, prompt: "Review diff", description: "Standards audit" }),
      surface: "assistant-current",
      id: "ses_main",
      foreignSessionID: "agy-1",
      harness: "antigravity",
      record,
      index,
      catalog,
      now: Date.now(),
    })
    expect(okReviewer).toMatchObject({
      kind: "admitted",
      call: {
        kind: "call",
        toolName: "subagent",
        input: { agent: "reviewer-2", prompt: "Review diff", description: "Standards audit" },
      },
    })

    const okExecutorWithSameProviderModel = admit({
      text: fence({
        target: { agent: "executor-2", model: "antigravity/gemini-4-hydrogen#xhigh" },
        prompt: "Run checks",
        description: "Verify checks",
      }),
      surface: "assistant-current",
      id: "ses_main",
      foreignSessionID: "agy-1",
      harness: "antigravity",
      record,
      index,
      catalog,
      now: Date.now(),
    })
    expect(okExecutorWithSameProviderModel).toMatchObject({
      kind: "admitted",
      call: {
        kind: "call",
        toolName: "subagent",
        input: { agent: "executor-2", model: "antigravity/gemini-4-hydrogen#xhigh", prompt: "Run checks" },
      },
    })

    for (const admittedNativeTarget of [
      { agent: "general" },
      { agent: "researcher" },
      { model: "openai/gpt-6.2-sol" },
      { agent: "reviewer-2", model: "openai/gpt-6.2-sol" },
    ]) {
      const verdict = admit({
        text: fence({ target: admittedNativeTarget, prompt: "Native provider ok" }),
        surface: "assistant-current",
        id: "ses_main",
        foreignSessionID: "agy-1",
        harness: "antigravity",
        record,
        index,
        catalog,
        now: Date.now(),
      })
      expect(verdict).toMatchObject({ kind: "admitted", call: { kind: "call", toolName: "subagent" } })
    }

    for (const refusedTarget of [
      { agent: "devin-delegate" },
      { agent: "build" },
      { agent: "compaction" },
      { harness: "devin" },
      { model: "devin/swe-2-high" },
      { agent: "reviewer-2", model: "devin/swe-2-high" },
      { harness: "antigravity", model: "openai/gpt-6.2-sol" },
      { harness: "antigravity", model: "devin/swe-2-high" },
    ]) {
      const verdict = admit({
        text: fence({ target: refusedTarget, prompt: "Nope" }),
        surface: "assistant-current",
        id: "ses_main",
        foreignSessionID: "agy-1",
        harness: "antigravity",
        record,
        index,
        catalog,
        now: Date.now(),
      })
      expect(verdict).toEqual({ kind: "refused", reason: "target-outside-grant" })
    }
  })

  test("Antigravity driver under 'same-provider-auto' seeds @reviewer-2/@executor-2 into instructions, emits real host subagent tool-calls, and delivers bridge-result continuation", async () => {
    const promptsSent: string[] = []
    let turnIndex = 0
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage: memoryStorage(),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpenSession({
        sessionId: "agy-bridge-sess-1",
        onPrompt: (text, emit) => {
          promptsSent.push(text)
          turnIndex += 1
          if (turnIndex === 1) {
            const nonce = text.match(/Correlation nonce \(send verbatim\): (\S+)/)?.[1]
            expect(nonce).toBeDefined()
            const body = `Calling reviewer-2.\n\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({
              capability: "delegate",
              nonce,
              target: { agent: "reviewer-2" },
              prompt: "Verify coding standards",
              description: "Review via OpenCode @reviewer-2",
            })}\n\`\`\``
            emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } })
            return body
          }
          const reply = "Received reviewer-2 verdict."
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } })
          return reply
        },
      }),
      bridge: "same-provider-auto",
      bridgeCatalog: async () => makeUatCatalog(),
      sessionParentage: async () => ({ kind: "root" }),
    })
    drivers.push(driver)

    const makeCall = makeCallFactory()
    const userPrompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "Please invoke @reviewer-2 and @executor-2" }] }]
    const firstParts = await collect((await driver.doStream(makeCall("ses_root_sp", userPrompt))).stream)

    expect(promptsSent[0]).toContain("OpenCode subagents callable via this bridge")
    expect(promptsSent[0]).toContain("- reviewer-2")
    expect(promptsSent[0]).toContain("- executor-2")
    expect(promptsSent[0]).toContain("- antigravity-delegate")
    expect(promptsSent[0]).toContain("- general")
    expect(promptsSent[0]).toContain("- researcher")
    expect(promptsSent[0]).toContain("Scope: same-provider only")
    expect(promptsSent[0]).not.toContain("- devin-delegate")
    expect(promptsSent[0]).not.toContain("- build")
    expect(promptsSent[0]).not.toContain("- compaction")

    const toolCall = firstParts.find((p) => p.type === "tool-call")
    expect(toolCall).toBeDefined()
    if (toolCall?.type === "tool-call") {
      expect(toolCall.toolName).toBe("subagent")
      expect(toolCall.providerExecuted).toBeUndefined()
      expect(JSON.parse(toolCall.input)).toEqual({
        agent: "reviewer-2",
        description: "Review via OpenCode @reviewer-2",
        prompt: "Verify coding standards",
      })

      const secondPrompt: LanguageModelV3Message[] = [
        ...userPrompt,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: toolCall.toolCallId, toolName: "subagent", input: JSON.parse(toolCall.input) }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: toolCall.toolCallId,
              toolName: "subagent",
              output: { type: "text", value: "PASS: standards clean" },
            },
          ],
        },
      ]
      const secondParts = await collect((await driver.doStream(makeCall("ses_root_sp", secondPrompt))).stream)
      expect(promptsSent[1]).toContain("<bridge-result>")
      expect(promptsSent[1]).toContain("PASS: standards clean")
      expect(secondParts.some((p) => p.type === "text-delta" && p.delta.includes("Received reviewer-2 verdict."))).toBe(true)
    }
    const finish = firstParts.find((p) => p.type === "finish")
    expect(finish?.type === "finish" ? finish.finishReason : undefined).toEqual({ unified: "tool-calls", raw: "end_turn" })
  })

  test("same-provider-auto stays silent when only model-less built-ins or other foreign harnesses exist, and bridge:false stays fail-closed even when custom agents exist", async () => {
    const promptsAutoEmpty: string[] = []
    const driverEmpty = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage: memoryStorage(),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpenSession({
        sessionId: "agy-empty-1",
        onPrompt: (text, emit) => {
          promptsAutoEmpty.push(text)
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
          return "ok"
        },
      }),
      bridge: "same-provider-auto",
      bridgeCatalog: async () => ({
        profiles: [devinProfile, antigravityProfile],
        agents: [
          { id: "antigravity-delegate", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon" } },
          { id: "general", mode: "subagent" },
          { id: "explore", mode: "subagent" },
          { id: "devin-delegate", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" } },
        ],
        tools: [{ name: "subagent", input: {} }],
      }),
      sessionParentage: async () => ({ kind: "root" }),
    })
    drivers.push(driverEmpty)
    const callEmpty = makeCallFactory()
    await collect((await driverEmpty.doStream(callEmpty("ses_empty", [{ role: "user", content: [{ type: "text", text: "hi" }] }]))).stream)
    expect(promptsAutoEmpty[0]).not.toContain("## hivemind bridge")

    const promptsKillSwitch: string[] = []
    const driverKill = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage: memoryStorage(),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpenSession({
        sessionId: "agy-kill-1",
        onPrompt: (text, emit) => {
          promptsKillSwitch.push(text)
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
          return "ok"
        },
      }),
      bridge: false,
      bridgeCatalog: async () => makeUatCatalog(),
      sessionParentage: async () => ({ kind: "root" }),
    })
    drivers.push(driverKill)
    const callKill = makeCallFactory()
    await collect((await driverKill.doStream(callKill("ses_kill", [{ role: "user", content: [{ type: "text", text: "hi" }] }]))).stream)
    expect(promptsKillSwitch[0]).not.toContain("## hivemind bridge")
  })

  test("bridgeInstructionBlock preserves byte-identical output when availableAgents is omitted", () => {
    const plain = bridgeInstructionBlock({ nonce: "N-PLAIN" })
    expect(plain).not.toContain("OpenCode subagents callable via this bridge")
    const withAgents = bridgeInstructionBlock({
      nonce: "N-AGENTS",
      availableAgents: ["executor-2", "reviewer-2"],
      scope: "same-provider",
    })
    expect(withAgents).toContain("- executor-2")
    expect(withAgents).toContain("- reviewer-2")
    expect(withAgents).toContain("Scope: same-provider only")
  })

  test("same-provider scope enforces provider containment on custom-agent sessionID continuations, admits #variant model targets, and rejects blank model qualifiers", () => {
    const catalog = makeUatCatalog()
    const nonce = "nonce-same-provider-cont"
    const record = {
      enabled: true,
      nonce,
      scope: "same-provider",
      allowedTargets: [
        "self",
        "antigravity",
        "agent:antigravity-delegate",
        "agent:reviewer-2",
        "antigravity/gemini-4-neon",
      ],
      capabilities: ["delegate"],
      selection: "antigravity/gemini-4-neon#xhigh",
    }
    const index = {
      owner: (n: string) => (n === nonce ? "ses_main" : undefined),
      consumed: () => false,
      consume: () => {},
    }
    const fence = (body: Record<string, unknown>) =>
      `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce, ...body })}\n\`\`\``

    // Foreign-provider stored child on reviewer-2 MUST refuse continuation under same-provider scope.
    const crossProviderCont = admit({
      text: fence({ target: { agent: "reviewer-2" }, prompt: "Continue", sessionID: "ses_child_foreign" }),
      surface: "assistant-current",
      id: "ses_main",
      foreignSessionID: "agy-1",
      harness: "antigravity",
      record,
      index,
      catalog,
      now: Date.now(),
      continuation: {
        kind: "identified",
        identity: { agent: "reviewer-2", parentID: "ses_main", model: { providerID: "openai", id: "gpt-6.2-sol" } },
      },
    })
    expect(crossProviderCont).toEqual({ kind: "refused", reason: "continuation-provider-mismatch" })

    // Same-provider stored child on reviewer-2 admits cleanly.
    const sameProviderCont = admit({
      text: fence({ target: { agent: "reviewer-2" }, prompt: "Continue", sessionID: "ses_child_same" }),
      surface: "assistant-current",
      id: "ses_main",
      foreignSessionID: "agy-1",
      harness: "antigravity",
      record,
      index,
      catalog,
      now: Date.now(),
      continuation: {
        kind: "identified",
        identity: { agent: "reviewer-2", parentID: "ses_main", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
      },
    })
    expect(sameProviderCont).toMatchObject({
      kind: "admitted",
      call: { toolName: "subagent", input: { agent: "reviewer-2", sessionID: "ses_child_same", prompt: "Continue" } },
    })

    // ADR-15C: a same-lineage agent switch keeps the replaced child inside the
    // same-provider boundary — a foreign-harness child cannot be laundered into
    // a native role by switching it.
    const crossHarnessSwitch = admit({
      text: fence({ target: { agent: "reviewer-2" }, prompt: "Switch", sessionID: "ses_child_foreign_switch" }),
      surface: "assistant-current",
      id: "ses_main",
      foreignSessionID: "agy-1",
      harness: "antigravity",
      record,
      index,
      catalog,
      now: Date.now(),
      continuation: {
        kind: "identified",
        identity: { agent: "devin-delegate", parentID: "ses_main", model: { providerID: "devin", id: "swe-2-high" } },
      },
    })
    expect(crossHarnessSwitch).toEqual({ kind: "refused", reason: "continuation-provider-mismatch" })

    const sameProviderSwitch = admit({
      text: fence({ target: { agent: "reviewer-2" }, prompt: "Switch", sessionID: "ses_child_home_switch" }),
      surface: "assistant-current",
      id: "ses_main",
      foreignSessionID: "agy-1",
      harness: "antigravity",
      record,
      index,
      catalog,
      now: Date.now(),
      continuation: {
        kind: "identified",
        identity: { agent: "reviewer-2", parentID: "ses_main", model: { providerID: "antigravity", id: "gemini-4-neon" } },
      },
    })
    expect(sameProviderSwitch).toMatchObject({
      kind: "admitted",
      call: { input: { agent: "reviewer-2", sessionID: "ses_child_home_switch", prompt: "Switch" } },
    })

    // #variant model target matches base antigravity/gemini-4-neon in allowedTargets; foreign #variant refuses.
    const modelVariantOk = admit({
      text: fence({ target: { model: "antigravity/gemini-4-neon#xhigh" }, prompt: "Check" }),
      surface: "assistant-current",
      id: "ses_main",
      foreignSessionID: "agy-1",
      harness: "antigravity",
      record,
      index,
      catalog,
      now: Date.now(),
    })
    expect(modelVariantOk).toMatchObject({
      kind: "admitted",
      call: { toolName: "subagent", input: { agent: "general", model: "antigravity/gemini-4-neon#xhigh" } },
    })
    const modelVariantForeign = admit({
      text: fence({ target: { model: "openai/gpt-6.2-sol#xhigh" }, prompt: "Check" }),
      surface: "assistant-current",
      id: "ses_main",
      foreignSessionID: "agy-1",
      harness: "antigravity",
      record,
      index,
      catalog,
      now: Date.now(),
    })
    expect(modelVariantForeign).toEqual({ kind: "refused", reason: "target-outside-grant" })

    // Blank model qualifier on harness or agent is rejected at directive grammar boundary.
    for (const badTarget of [{ harness: "antigravity", model: "" }, { agent: "reviewer-2", model: "   " }]) {
      const bad = admit({
        text: fence({ target: badTarget, prompt: "Nope" }),
        surface: "assistant-current",
        id: "ses_main",
        foreignSessionID: "agy-1",
        harness: "antigravity",
        record,
        index,
        catalog,
        now: Date.now(),
      })
      expect(bad).toEqual({ kind: "unparsed", reason: "target-shape", capability: "delegate" })
    }
  })

  test("same-provider-auto grants Turn-1 subagent scope coverage when custom same-provider subagents exist and refuses when absent", async () => {
    const scopedRole = async () => ({
      kind: "resolved" as const,
      agent: "build",
      rules: [
        { action: "*", resource: "*", effect: "allow" as const },
        { action: "subagent", resource: "*", effect: "ask" as const },
      ],
    })
    const makeDriver = (catalog: BridgeCatalog) => {
      const d = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: "/tmp/repo",
        storage: memoryStorage(),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: makeOpenSession({
          sessionId: "agy-scope-1",
          onPrompt: (_text, emit) => {
            emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } })
            return "ok"
          },
        }),
        bridge: "same-provider-auto",
        bridgeCatalog: async () => catalog,
        roleScope: scopedRole,
        sessionParentage: async () => ({ kind: "root" }),
      })
      drivers.push(d)
      return d
    }

    const withCustom = makeDriver(makeUatCatalog())
    const call1 = makeCallFactory()
    const partsOk = await collect((await withCustom.doStream(call1("ses_scope_ok", [{ role: "user", content: [{ type: "text", text: "hi" }] }]))).stream)
    expect(partsOk.some((p) => p.type === "error")).toBe(false)
    expect(partsOk.some((p) => p.type === "text-delta" && p.delta === "ok")).toBe(true)

    const withoutCustom = makeDriver({
      profiles: [antigravityProfile],
      agents: [{ id: "antigravity-delegate", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon" } }],
      tools: [{ name: "subagent", input: {} }],
    })
    const call2 = makeCallFactory()
    const partsRefused = await collect((await withoutCustom.doStream(call2("ses_scope_refused", [{ role: "user", content: [{ type: "text", text: "hi" }] }]))).stream)
    expect(partsRefused.some((p) => p.type === "error")).toBe(true)
  })

  test("same-provider scope admits OpenCode native reference readers and enforces cross-harness containment across foreign readers, drifted internalAgent, and harness targets", () => {
    const nonce = "nonce-same-provider-defense"
    const readerPermissions = [
      { action: "*", resource: "*", effect: "deny" as const },
      { action: "read", resource: "/refs/docs/**", effect: "allow" as const },
    ]
    const catalog: BridgeCatalog = {
      profiles: [devinProfile, antigravityProfile],
      agents: [
        { id: "reader-native", mode: "subagent", model: { providerID: "openai", id: "gpt-6.2-sol" }, permissions: readerPermissions },
        { id: "reader-devin", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" }, permissions: readerPermissions },
        { id: "antigravity-delegate", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" } },
      ],
      models: [
        { providerID: "antigravity", id: "gemini-4-neon", enabled: true },
        { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
        { providerID: "devin", id: "swe-2-high", enabled: true },
      ],
      references: ["/refs/docs"],
      parentSessionRules: [],
      platform: "darwin",
      tools: [{ name: "subagent", input: {} }],
    }
    const baseRecord = {
      enabled: true,
      nonce,
      allowedTargets: ["self", "antigravity", "devin", "agent:reader-native", "agent:reader-devin", "agent:antigravity-delegate"],
      capabilities: ["delegate"],
      selection: "antigravity/gemini-4-neon#xhigh",
    }
    const sameProviderRecord = { ...baseRecord, scope: "same-provider" }
    const index = {
      owner: (n: string) => (n === nonce ? "ses_main" : undefined),
      consumed: () => false,
      consume: () => {},
    }
    const fence = (body: Record<string, unknown>) =>
      `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce, ...body })}\n\`\`\``

    // Control: under scope "all", OpenCode native reference reader admits cleanly, while a foreign-harness reader fails reader qualification ("model-foreign").
    const allowedNativeUnderAll = admit({
      text: fence({ target: { agent: "reader-native" }, prompt: "Read docs", reference: true }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: { ...baseRecord, scope: "all" }, index, catalog, now: Date.now(),
    })
    expect(allowedNativeUnderAll).toMatchObject({ kind: "admitted", call: { toolName: "subagent", input: { agent: "reader-native" } } })

    const devinReaderUnderAll = admit({
      text: fence({ target: { agent: "reader-devin" }, prompt: "Read docs", reference: true }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: { ...baseRecord, scope: "all" }, index, catalog, now: Date.now(),
    })
    expect(devinReaderUnderAll).toEqual({ kind: "refused", reason: "reader-unqualified", detail: "model-foreign" })

    // Under scope "same-provider", OpenCode native reference reader admits cleanly (ADR-15B),
    // while a different foreign ACP harness reference reader refuses at the grant boundary (target-outside-grant).
    const allowedNativeUnderSame = admit({
      text: fence({ target: { agent: "reader-native" }, prompt: "Read docs", reference: true }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: sameProviderRecord, index, catalog, now: Date.now(),
    })
    expect(allowedNativeUnderSame).toMatchObject({ kind: "admitted", call: { toolName: "subagent", input: { agent: "reader-native" } } })

    const refusedDevinUnderSame = admit({
      text: fence({ target: { agent: "reader-devin" }, prompt: "Read docs", reference: true }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: sameProviderRecord, index, catalog, now: Date.now(),
    })
    expect(refusedDevinUnderSame).toEqual({ kind: "refused", reason: "target-outside-grant" })

    const driftedInternal = admit({
      text: fence({ target: { agent: "antigravity-delegate" }, prompt: "Run" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: sameProviderRecord, index, catalog, now: Date.now(),
    })
    expect(driftedInternal).toEqual({ kind: "refused", reason: "target-outside-grant" })

    const crossHarness = admit({
      text: fence({ target: { harness: "devin" }, prompt: "Run on Devin" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: sameProviderRecord, index, catalog, now: Date.now(),
    })
    expect(crossHarness).toEqual({ kind: "refused", reason: "target-outside-grant" })
  })
})

describe("R2 cross-provider delegation, @judge continuation, and model-less inheritance", () => {
  const dirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const makeCrossProviderCatalog = (): BridgeCatalog => ({
    profiles: [devinProfile, antigravityProfile],
    agents: [
      { id: "build", mode: "primary", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
      { id: "compaction", mode: "subagent", hidden: true },
      { id: "antigravity-delegate", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
      { id: "reviewer-2", mode: "subagent", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
      { id: "judge", mode: "subagent", model: { providerID: "openai", id: "gpt-6.2-sol", variant: "xhigh" } },
      { id: "general", mode: "subagent" },
      { id: "explore", mode: "subagent" },
      { id: "devin-delegate", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" } },
    ],
    models: [
      { providerID: "antigravity", id: "gemini-4-neon", enabled: true },
      { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
      { providerID: "devin", id: "swe-2-high", enabled: true },
    ],
    tools: [{ name: "subagent", input: {} }],
  })

  test("bridge:true (cross-provider 'all') invokes and continues @judge without continuation-provider-mismatch, while excluding primary/hidden agents", async () => {
    const promptsSent: string[] = []
    let turnIndex = 0
    const storage = memoryStorage()
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpenSession({
        sessionId: "agy-judge-1",
        onPrompt: (text, emit) => {
          promptsSent.push(text)
          turnIndex += 1
          const nonce = promptsSent[0]?.match(/Correlation nonce \(send verbatim\): (\S+)/)?.[1]
          expect(nonce).toBeDefined()
          if (turnIndex === 1) {
            const body = `Calling judge.\n\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({
              capability: "delegate",
              nonce,
              target: { agent: "judge" },
              prompt: "Audit patch",
              description: "Independent review",
            })}\n\`\`\``
            emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } })
            return body
          }
          if (turnIndex === 2) {
            const body = `Continuing judge.\n\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({
              capability: "delegate",
              nonce,
              target: { agent: "judge" },
              sessionID: "ses_judge_child_1",
              prompt: "Re-check edge case",
            })}\n\`\`\``
            emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } })
            return body
          }
          const reply = "Judge verified."
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } })
          return reply
        },
      }),
      bridge: true,
      bridgeCatalog: async () => makeCrossProviderCatalog(),
      bridgeContinuation: async (sessionID) => {
        expect(sessionID).toBe("ses_judge_child_1")
        return {
          kind: "identified",
          identity: {
            agent: "judge",
            parentID: "ses_root_judge",
            model: { providerID: "openai", id: "gpt-6.2-sol", variant: "xhigh" },
          },
        }
      },
      sessionParentage: async () => ({ kind: "root" }),
    })
    drivers.push(driver)

    const makeCall = makeCallFactory()
    const userPrompt: LanguageModelV3Message[] = [{ role: "user", content: [{ type: "text", text: "Ask @judge" }] }]
    const firstParts = await collect((await driver.doStream(makeCall("ses_root_judge", userPrompt))).stream)

    expect(promptsSent[0]).toContain("- judge")
    expect(promptsSent[0]).toContain("- general")
    expect(promptsSent[0]).toContain("- explore")
    expect(promptsSent[0]).not.toContain("- build")
    expect(promptsSent[0]).not.toContain("- compaction")
    expect(promptsSent[0]).not.toContain("Scope: same-provider only")

    const firstCall = firstParts.find((p) => p.type === "tool-call")
    expect(firstCall).toBeDefined()
    if (firstCall?.type !== "tool-call") return
    expect(firstCall.toolName).toBe("subagent")
    expect(JSON.parse(firstCall.input)).toEqual({
      agent: "judge",
      description: "Independent review",
      prompt: "Audit patch",
    })

    const secondPrompt: LanguageModelV3Message[] = [
      ...userPrompt,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: firstCall.toolCallId, toolName: "subagent", input: JSON.parse(firstCall.input) }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: firstCall.toolCallId,
            toolName: "subagent",
            output: { type: "text", value: "Need one more detail" },
          },
        ],
      },
    ]
    const secondParts = await collect((await driver.doStream(makeCall("ses_root_judge", secondPrompt))).stream)
    const secondCall = secondParts.find((p) => p.type === "tool-call")
    expect(secondCall).toBeDefined()
    if (secondCall?.type !== "tool-call") return
    expect(secondCall.toolName).toBe("subagent")
    expect(JSON.parse(secondCall.input)).toEqual({
      agent: "judge",
      description: "Delegated judge task",
      prompt: "Re-check edge case",
      sessionID: "ses_judge_child_1",
    })
  })

  test("model-less agents (general, explore) inherit parent model and OpenCode native @judge is admitted under 'same-provider', while cross-harness @devin-delegate and devin overrides refuse under 'same-provider'", async () => {
    const catalog = makeCrossProviderCatalog()
    const storage = memoryStorage()
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: makeOpenSession({
        sessionId: "agy-same-modelless",
        onPrompt: (text, emit) => {
          const nonce = text.match(/Correlation nonce \(send verbatim\): (\S+)/)?.[1]
          expect(nonce).toBeDefined()
          const body = `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({
            capability: "delegate",
            nonce,
            target: { agent: "general" },
            prompt: "Inspect workspace",
          })}\n\`\`\``
          emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } })
          return body
        },
      }),
      bridge: "same-provider",
      bridgeCatalog: async () => catalog,
      sessionParentage: async () => ({ kind: "root" }),
    })
    drivers.push(driver)

    const makeCall = makeCallFactory()
    const parts = await collect((await driver.doStream(makeCall("ses_root_sp_gen", [{ role: "user", content: [{ type: "text", text: "Inspect" }] }]))).stream)
    const toolCall = parts.find((p) => p.type === "tool-call")
    expect(toolCall).toBeDefined()
    if (toolCall?.type === "tool-call") {
      expect(JSON.parse(toolCall.input)).toEqual({
        agent: "general",
        description: "Delegated general task",
        prompt: "Inspect workspace",
      })
      expect(JSON.parse(toolCall.input)).not.toHaveProperty("model")
    }

    const stored = storage.get("root-bindings/ses_root_sp_gen")
    const binding = await stored
    expect(binding).toMatchObject({
      bridge: {
        scope: "same-provider",
        allowedTargets: expect.arrayContaining(["agent:general", "agent:explore", "agent:reviewer-2", "agent:judge", "openai/gpt-6.2-sol"]),
      },
    })
    const storedBridge = typeof binding === "object" && binding !== null ? Reflect.get(binding, "bridge") : undefined
    const allowedTargets = typeof storedBridge === "object" && storedBridge !== null ? Reflect.get(storedBridge, "allowedTargets") : undefined
    expect(Array.isArray(allowedTargets) ? allowedTargets : []).not.toContain("agent:devin-delegate")
    expect(Array.isArray(allowedTargets) ? allowedTargets : []).not.toContain("devin/swe-2-high")

    const nonce = "nonce-modelless-cont"
    const index = {
      owner: (n: string) => (n === nonce ? "ses_main" : undefined),
      consumed: () => false,
      consume: () => {},
    }
    const fence = (body: Record<string, unknown>) =>
      `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify({ capability: "delegate", nonce, ...body })}\n\`\`\``

    // Under "same-provider": general admits OpenCode native provider continuations/overrides and @judge,
    // while refusing cross-harness (devin) continuations, overrides, and @devin-delegate.
    const spRecord = {
      enabled: true,
      nonce,
      scope: "same-provider",
      allowedTargets: ["self", "antigravity", "agent:general", "agent:explore", "agent:reviewer-2", "agent:judge", "openai/gpt-6.2-sol"],
      capabilities: ["delegate"],
      selection: "antigravity/gemini-4-neon#xhigh",
    }
    expect(admit({
      text: fence({ target: { agent: "general" }, prompt: "Continue", sessionID: "ses_gen_1" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: spRecord, index, catalog, now: Date.now(),
      continuation: { kind: "identified", identity: { agent: "general", parentID: "ses_main", model: { providerID: "antigravity", id: "gemini-4-neon" } } },
    })).toMatchObject({ kind: "admitted", call: { input: { agent: "general", sessionID: "ses_gen_1" } } })

    expect(admit({
      text: fence({ target: { agent: "general" }, prompt: "Continue native", sessionID: "ses_gen_native" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: spRecord, index, catalog, now: Date.now(),
      continuation: { kind: "identified", identity: { agent: "general", parentID: "ses_main", model: { providerID: "openai", id: "gpt-6.2-sol" } } },
    })).toMatchObject({ kind: "admitted", call: { input: { agent: "general", sessionID: "ses_gen_native" } } })

    expect(admit({
      text: fence({ target: { agent: "general" }, prompt: "Continue devin", sessionID: "ses_gen_devin" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: spRecord, index, catalog, now: Date.now(),
      continuation: { kind: "identified", identity: { agent: "general", parentID: "ses_main", model: { providerID: "devin", id: "swe-2-high" } } },
    })).toEqual({ kind: "refused", reason: "continuation-provider-mismatch" })

    expect(admit({
      text: fence({ target: { agent: "general", model: "openai/gpt-6.2-sol" }, prompt: "Override native" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: spRecord, index, catalog, now: Date.now(),
    })).toMatchObject({ kind: "admitted", call: { input: { agent: "general", model: "openai/gpt-6.2-sol" } } })

    expect(admit({
      text: fence({ target: { agent: "general", model: "devin/swe-2-high" }, prompt: "Override devin" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: spRecord, index, catalog, now: Date.now(),
    })).toEqual({ kind: "refused", reason: "target-outside-grant" })

    expect(admit({
      text: fence({ target: { agent: "judge" }, prompt: "Judge" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: spRecord, index, catalog, now: Date.now(),
    })).toMatchObject({ kind: "admitted", call: { input: { agent: "judge", prompt: "Judge" } } })

    expect(admit({
      text: fence({ target: { agent: "devin-delegate" }, prompt: "Foreign harness" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: spRecord, index, catalog, now: Date.now(),
    })).toEqual({ kind: "refused", reason: "target-outside-grant" })

    // Under "all": model-less general continuation also permits cross-harness devin children.
    const allRecord = {
      enabled: true,
      nonce,
      scope: "all",
      allowedTargets: ["self", "antigravity", "devin", "agent:general", "agent:judge", "agent:devin-delegate"],
      capabilities: ["delegate"],
      selection: "antigravity/gemini-4-neon#xhigh",
    }
    expect(admit({
      text: fence({ target: { agent: "general" }, prompt: "Continue", sessionID: "ses_gen_3" }),
      surface: "assistant-current", id: "ses_main", foreignSessionID: "agy-1", harness: "antigravity",
      record: allRecord, index, catalog, now: Date.now(),
      continuation: { kind: "identified", identity: { agent: "general", parentID: "ses_main", model: { providerID: "devin", id: "swe-2-high" } } },
    })).toMatchObject({ kind: "admitted", call: { input: { agent: "general", sessionID: "ses_gen_3" } } })
  })

  test("selection provenance stamps 'inherited-parent-model' with #default/#variant normalization and fails closed on mismatch or parent read error", async () => {
    const parentID = "ses_parent_inherit"
    const childID = "ses_child_inherit"

    const runInheritanceCheck = async (input: {
      readonly parentRow: unknown | Error
      readonly resolvedVariant?: string
    }) => {
      const observer = createNativeSelectionObserver({
        harness: "antigravity",
        provider: "antigravity",
        sessionGet: async (sessionID) => {
          if (sessionID === childID) return { id: childID, parentID }
          if (sessionID === parentID) {
            if (input.parentRow instanceof Error) throw input.parentRow
            return input.parentRow
          }
          return undefined
        },
        agentGet: async () => ({ data: { id: "general" } }),
        now: () => new Date("2026-12-04T00:00:00.000Z"),
        id: () => "sel-inherit-1",
      })
      observer.observeSubagentBefore({
        tool: "subagent",
        id: "call-inherit-1",
        sessionID: parentID,
        input: { agent: "general", description: "Inherit", prompt: "go" },
      })
      observer.observeHostEvent({
        type: "session.tool.progress",
        data: { sessionID: parentID, id: "call-inherit-1", metadata: { sessionID: childID } },
      })
      const model = {
        providerID: "antigravity",
        id: "gemini-4-hydrogen",
        ...(input.resolvedVariant === undefined ? {} : { variant: input.resolvedVariant }),
      }
      observer.observeModelRequest({ sessionID: childID, agent: "general", kind: "primary", model })
      return observer.selectionFor({ sessionID: childID, agent: "general", model })
    }

    const stampDefault = await runInheritanceCheck({
      parentRow: { id: parentID, model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "default" } },
    })
    expect(stampDefault?.origin).toBe("inherited-parent-model")
    expect(stampDefault?.resolved).toBe("antigravity/gemini-4-hydrogen")
    expect(stampDefault?.evidence).toContainEqual({
      kind: "session.get",
      sessionID: parentID,
      outcome: "root",
      model: "antigravity/gemini-4-hydrogen",
    })
    expect(decodeNativeSelectionStamp(stampDefault)).toMatchObject({ kind: "ok", stamp: { origin: "inherited-parent-model" } })

    const stampVariant = await runInheritanceCheck({
      parentRow: { id: parentID, parentID: "ses_grand", model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" } },
      resolvedVariant: "xhigh",
    })
    expect(stampVariant?.origin).toBe("inherited-parent-model")
    expect(stampVariant?.evidence).toContainEqual({
      kind: "session.get",
      sessionID: parentID,
      outcome: "child",
      parentID: "ses_grand",
      model: "antigravity/gemini-4-hydrogen#xhigh",
    })
    expect(decodeNativeSelectionStamp(stampVariant)).toMatchObject({ kind: "ok", stamp: { origin: "inherited-parent-model" } })

    // Tampered inherited-parent-model stamps must fail closed.
    expect(decodeNativeSelectionStamp({
      ...stampDefault,
      evidence: stampDefault?.evidence.filter((e) => !(e.kind === "session.get" && e.sessionID === parentID)),
    })).toEqual({ kind: "invalid" })
    expect(decodeNativeSelectionStamp({
      ...stampDefault,
      evidence: stampDefault?.evidence.map((e) =>
        e.kind === "agent.get" ? { ...e, model: "antigravity/gemini-4-hydrogen" } : e,
      ),
    })).toEqual({ kind: "invalid" })

    const stampMismatch = await runInheritanceCheck({
      parentRow: { id: parentID, model: { providerID: "openai", id: "gpt-6.2-sol" } },
    })
    expect(stampMismatch?.origin).toBe("unknown")

    const stampMissingParent = await runInheritanceCheck({
      parentRow: new Error("Session not found: ses_parent_inherit"),
    })
    expect(stampMissingParent?.origin).toBe("unknown")
    expect(stampMissingParent?.evidence).toContainEqual({
      kind: "session.get",
      sessionID: parentID,
      outcome: "failed",
    })
  })

  test("foreignChildren.create falls back to parent.model when input.model is undefined and fails closed on missing/malformed/historical parent model", async () => {
    const dir = mkdtempSync(join(tmpdir(), "r2-foreign-children-"))
    dirs.push(dir)
    const storage = hostStorage()
    const created: Array<Record<string, unknown>> = []
    let parentRow: Record<string, unknown> | Error = {
      id: "ses_parent_fc",
      agent: "build",
      permissions: [],
      model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" },
    }
    const host = pluginHostDouble({ storage, directory: dir })
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === "ses_parent_fc") {
        if (parentRow instanceof Error) throw parentRow
        return parentRow
      }
      throw new Error(`Session not found: ${sessionID}`)
    })
    Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
      created.push(input)
      return { id: String(input["id"]), parentID: String(input["parentID"]) }
    })
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: antigravityProfile,
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    await reg.foreignChildren.create({
      id: "ses_fsub00000000000000000001",
      parentID: "ses_parent_fc",
      agent: "general",
    })
    expect(created).toHaveLength(1)
    expect(created[0]?.model).toEqual({ providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" })

    parentRow = { id: "ses_parent_fc", agent: "build", permissions: [] }
    await expect(
      reg.foreignChildren.create({ id: "ses_fsub00000000000000000002", parentID: "ses_parent_fc" }),
    ).rejects.toThrow("absent or malformed model")

    parentRow = {
      id: "ses_parent_fc",
      agent: "build",
      permissions: [],
      model: { providerID: "antigravity-native", id: "nd-delegate" },
    }
    await expect(
      reg.foreignChildren.create({ id: "ses_fsub00000000000000000003", parentID: "ses_parent_fc" }),
    ).rejects.toThrow("retired historical provider")

    parentRow = new Error("Session not found: ses_parent_fc")
    await expect(
      reg.foreignChildren.create({ id: "ses_fsub00000000000000000004", parentID: "ses_parent_fc" }),
    ).rejects.toThrow("parent session ses_parent_fc unavailable")

    parentRow = new Error("transient sqlite error")
    await expect(
      reg.foreignChildren.create({ id: "ses_fsub00000000000000000005", parentID: "ses_parent_fc" }),
    ).rejects.toThrow("transient sqlite error")
  })

  test("dynamic settingsStore bridgeMode updates live child grants without restart via registerHarnessDelegation and setupDelegation RPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "r2-live-bridge-"))
    dirs.push(dir)
    const storage = hostStorage()
    const settingsStore = createProviderSettingsStore({ storage })
    await settingsStore.setBridgeMode({ kind: "global" }, "antigravity", true)

    let currentBridge = (await settingsStore.getEffectiveOverride({ kind: "project", directory: dir }, "antigravity")).bridgeMode ?? true
    let turnCount = 0
    let sessionSeq = 0
    const prompts: string[] = []
    const host = pluginHostDouble({ storage, directory: dir })
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      agent: "build",
      permissions: [],
    }))
    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-plugin",
      profile: antigravityProfile,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async (input) => {
        let activeSid = "agy-live-toggle-1"
        let pendingText = ""
        return {
          alive: true,
          provenance: {
            path: "/agy",
            version: "1.5.22",
            identity: { path: "/agy", realpath: "/agy", sha256: "3".repeat(64), dependencies: [] },
          },
          capabilities: { clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true } },
          client: {
            newSession: async () => {
              sessionSeq += 1
              activeSid = `agy-live-toggle-${sessionSeq}`
              return {
                sessionId: activeSid,
                configOptions: agyCanonicalConfig(),
                observation: { configOptions: agyWireConfig() },
              }
            },
            resumeSession: async () => ({
              configOptions: agyCanonicalConfig(),
              observation: { configOptions: agyWireConfig() },
            }),
            setConfigOption: async () => [],
            prompt: async (req) => {
              pendingText = req.prompt.map((block) => (block.type === "text" ? block.text : "")).join("\n")
              return { kind: "dispatched" as const }
            },
            nextUpdate: async () => { throw new Error("unused") },
            settleTurn: async () => {
              prompts.push(pendingText)
              turnCount += 1
              const reply = `turn-${turnCount}`
              input.events.onUpdate?.(activeSid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } }, {})
              return { state: "idle" as const, stopReason: "end_turn", observation: { text: reply, thoughts: "" } }
            },
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }
      },
      bridge: currentBridge,
      resolveBridge: () => currentBridge,
      bridgeCatalog: async () => makeCrossProviderCatalog(),
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    const makeCall = makeCallFactory()
    await collect((await reg.driver.doStream(makeCall("ses_live_all", [{ role: "user", content: [{ type: "text", text: "first" }] }]))).stream)
    expect(prompts[0]).toContain("- judge")
    expect(prompts[0]).toContain("- devin-delegate")
    expect(prompts[0]).not.toContain("Scope: same-provider only")

    // Toggle settingsStore bridgeMode to "same-provider" without recreating driver/registration.
    await settingsStore.setBridgeMode({ kind: "project", directory: dir }, "antigravity", "same-provider")
    currentBridge = (await settingsStore.getEffectiveOverride({ kind: "project", directory: dir }, "antigravity")).bridgeMode ?? true
    await collect((await reg.driver.doStream(makeCall("ses_live_same", [{ role: "user", content: [{ type: "text", text: "second" }] }]))).stream)
    expect(prompts[1]).toContain("Scope: same-provider only")
    expect(prompts[1]).toContain("- judge")
    expect(prompts[1]).not.toContain("- devin-delegate")

    // Also verify setupDelegation wires RPC providers.setBridgeMode -> live driver without restart.
    const setupHost = pluginHostDouble({ storage: hostStorage(), directory: dir })
    const stop = await setupDelegation(setupHost.context)
    cleanups.push(stop)
    const rpcReg = setupHost.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
    expect(rpcReg).toBeDefined()
    const rpcCtx = { signal: new AbortController().signal, error: (kind: string, message: string) => ({ kind, message }) }
    const beforeList = await rpcReg!.handlers["providers.list"]!({ scope: { kind: "global" } }, rpcCtx)
    expect(beforeList).toMatchObject({
      providers: expect.arrayContaining([expect.objectContaining({ harnessId: "antigravity", bridgeMode: true })]),
    })
    await rpcReg!.handlers["providers.setBridgeMode"]!(
      { scope: { kind: "global" }, harnessId: "antigravity", bridge: "same-provider" },
      rpcCtx,
    )
    const afterList = await rpcReg!.handlers["providers.list"]!({ scope: { kind: "global" } }, rpcCtx)
    expect(afterList).toMatchObject({
      providers: expect.arrayContaining([expect.objectContaining({ harnessId: "antigravity", bridgeMode: "same-provider" })]),
    })
  })
})
