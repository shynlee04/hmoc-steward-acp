import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AcpError } from "../../src/acp"
import type { AcpEvents } from "../../src/acp"
import { catalogEvidenceKey, parseCatalogEvidence } from "../../src/acp-session-core"
import type { HarnessEngine } from "../../src/engine-port"
import { antigravityProfile } from "../../src/harness-antigravity"
import { claudeAcpProfile, cursorProfile, devinProfile } from "../../src/harness-profile"
import { createV1CanonicalClient } from "../../src/harnesses/v1-session"
import { NATIVE_CONSUMED_KEY } from "../../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  createNativeDelegationDriver,
  syncInPlaceCompactionBarrier,
} from "../../src/opencode/provider-adapter"
import { operatorInstructionsDigest } from "../../src/operator-instructions"
import { connectAdmissionEngine } from "../../src/opencode/runtime/admission-engine"
import { readSessionBindingDocument } from "../../src/opencode/runtime/binding-format"
import { attachForeignSession } from "../../src/opencode/runtime/binding-attach"
import { pendingSwitchSignal, reconcileAmbiguous } from "../../src/opencode/runtime/binding-recovery"
import { retryInvocation } from "../../src/opencode/runtime/engine-retry"
import { ensureSession } from "../../src/opencode/runtime/engine-session"
import { runtimeForDriver } from "../../src/opencode/runtime/state"
import type { NativeRoleScope } from "../../src/core/permission-policy"
import { isPlainRecord } from "../../src/protocol/plain-record"
import { resumePauseNonce } from "../../src/resume-policy"
import { simulatedNativeIds } from "../support/native-inputs"
import { hostStorage } from "../support/plugin-host"
import { devinQuotaErrorData } from "../fixtures/devin-quota-error"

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

describe("M3 R3: TrajectoryTransitionPlanner, unified attach/mint, compaction, BUG-3/4/5/6/7/17/18 & ADR-016C", () => {
  test("warm ping-pong A -> B -> A updates currentTransportRef and writes back to A (BUG-3)", async () => {
    const storage = hostStorage()
    const setConfigs: Array<{ optionId: string; value: string }> = []
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        let currentThinking = "high"
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({
              sessionId: "agy-pingpong-1",
              modes: {
                currentModeId: antigravityProfile.delegatedMode,
                availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }],
              },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "gemini-4-hydrogen",
                  options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
                },
                {
                  id: "thinking_level",
                  name: "Thinking",
                  category: "thought_level",
                  type: "select",
                  currentValue: currentThinking,
                  options: [
                    { value: "low", name: "Low" },
                    { value: "high", name: "High" },
                  ],
                },
              ],
            }),
            loadSession: async () => ({}),
            setConfigOption: async (_sid, configId, value) => {
              const textValue = String(value)
              setConfigs.push({ optionId: configId, value: textValue })
              if (configId === "thinking_level") currentThinking = textValue
              return {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "gemini-4-hydrogen",
                    options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
                  },
                  {
                    id: "thinking_level",
                    name: "Thinking",
                    category: "thought_level",
                    type: "select",
                    currentValue: currentThinking,
                    options: [
                      { value: "low", name: "Low" },
                      { value: "high", name: "High" },
                    ],
                  },
                ],
              }
            },
            prompt: async (sid) => {
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
              return { text: "ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            close: async () => {},
          } satisfies HarnessEngine,
          "antigravity",
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const sessionID = "ses_bug3_pingpong"
    const stamp = simulatedNativeIds("antigravity")

    await collect(
      (
        await driver.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen#high",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )

    await collect(
      (
        await driver.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen#low",
              },
              prompt: [
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 2" }] },
              ],
            },
            { ids: ["msg_1", "msg_a1", "msg_2"] },
          ),
        )
      ).stream,
    )
    const afterLow = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(afterLow.kind).toBe("ok")
    if (afterLow.kind === "ok" && afterLow.binding.kind === "owned-trajectory") {
      expect(afterLow.binding.currentTransportRef).toBe("gemini-4-hydrogen#low")
    }

    await collect(
      (
        await driver.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen#high",
              },
              prompt: [
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 2" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 3" }] },
              ],
            },
            { ids: ["msg_1", "msg_a1", "msg_2", "msg_a2", "msg_3"] },
          ),
        )
      ).stream,
    )
    const afterHigh = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(afterHigh.kind).toBe("ok")
    if (afterHigh.kind === "ok" && afterHigh.binding.kind === "owned-trajectory") {
      expect(afterHigh.binding.currentTransportRef).toBe("gemini-4-hydrogen#high")
      expect(afterHigh.binding.foreignSessionID).toBe("agy-pingpong-1")
    }
    expect(setConfigs.map((c) => c.value)).toEqual(["low", "high"])
  })

  test("cold model switch rotates fresh immediately without calling loadSession (BUG-4)", async () => {
    const storage = hostStorage()
    const sessionID = "ses_bug4_cold"
    await storage.set(`root-bindings/${sessionID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: sessionID,
      foreignSessionID: "devin-cold-1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_1"],
      creationTransportRef: "swe-2-high",
      currentTransportRef: "swe-2-high",
      currentModeAgent: "build",
      creationCatalog: {
        source: "session/new",
        model: "swe-2-high",
        choices: { model: ["swe-2-high", "claude-opus-5-5-medium"] },
      },
      creationApplied: { model: "swe-2-high" },
    })

    let loadCalls = 0
    let newCalls = 0
    let capturedEvents: AcpEvents | undefined
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage,
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => {
              newCalls += 1
              return {
                sessionId: `devin-fresh-${newCalls}`,
                modes: {
                  currentModeId: devinProfile.delegatedMode,
                  availableModes: [{ id: devinProfile.delegatedMode, name: "Default" }],
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "claude-opus-5-5-medium",
                    options: [
                      { value: "swe-2-high", name: "SWE 2 High" },
                      { value: "claude-opus-5-5-medium", name: "Claude Opus" },
                    ],
                  },
                ],
              }
            },
            loadSession: async () => {
              loadCalls += 1
              return {}
            },
            prompt: async (sid) => {
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fresh ok" } }, {})
              return { text: "fresh ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            setConfigOption: async (_sid, _configId, value) => ({
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: value,
                  options: [
                    { value: "swe-2-high", name: "SWE 2 High" },
                    { value: "claude-opus-5-5-medium", name: "Claude Opus" },
                  ],
                },
              ],
            }),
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
    })
    cleanups.push(async () => driver.close())

    const stamp = simulatedNativeIds("devin")
    await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "claude-opus-5-5-medium",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "switch model" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "devin",
            [
              { id: "msg_1", kind: "user", text: "turn 1" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "msg_2", kind: "user", text: "switch model" },
            ],
          ),
        )
      ).stream,
    )

    expect(loadCalls).toBe(0)
    expect(newCalls).toBe(1)
    const updated = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(updated.kind).toBe("ok")
    if (updated.kind === "ok" && updated.binding.kind === "owned-trajectory") {
      expect(updated.binding.foreignSessionID).toBe("devin-fresh-1")
      expect(updated.binding.currentTransportRef).toBe("claude-opus-5-5-medium")
    }
  })

  test("Turn-1 suppresses inline bridge fence when MCP active & inPlace/load fallback mints with full seed (BUG-5, BUG-17)", async () => {
    const storage = hostStorage()
    const promptsSent: string[] = []
    let mcpServersPassed = 0
    let sessionSeq = 0
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage,
      bridge: true,
      creationPolicy: () => ({
        model: "swe-2-high",
        instructions: { project: "BUG-5 operator rule: always preserve audit trail" },
      }),
      subagentPort: {
        listAgents: async () => [{ id: "general", mode: "subagent" }],
        executeSubagent: async () => ({ sessionID: "ses_sub", status: "completed", output: "sub ok" }),
      },
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async (_cwd, mcpServers) => {
              sessionSeq += 1
              if (Array.isArray(mcpServers) && mcpServers.length > 0) mcpServersPassed += 1
              return {
                sessionId: `devin-fb-${sessionSeq}`,
                modes: {
                  currentModeId: devinProfile.delegatedMode,
                  availableModes: [{ id: devinProfile.delegatedMode, name: "Default" }],
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "swe-2-high",
                    options: [
                      { value: "swe-2-high", name: "SWE 2 High" },
                      { value: "claude-opus-5-5-medium", name: "Claude Opus" },
                    ],
                  },
                ],
              }
            },
            loadSession: async () => {
              throw new AcpError(-32602, "Session not found", undefined, "session/load", devinProfile.dialect)
            },
            setConfigOption: async (_sid, _configId, value) => {
              if (value === "claude-opus-5-5-medium" && sessionSeq === 1) {
                throw new Error("transient config write failure")
              }
              return {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: value,
                    options: [
                      { value: "swe-2-high", name: "SWE 2 High" },
                      { value: "claude-opus-5-5-medium", name: "Claude Opus" },
                    ],
                  },
                ],
              }
            },
            prompt: async (sid, content) => {
              const text = typeof content === "string" ? content : ""
              promptsSent.push(text)
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } }, {})
              return { text: "done", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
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
            initialized: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
            },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const sessionID = "ses_bug5_17"
    const stamp = simulatedNativeIds("devin")
    await collect(
      (
        await driver.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "first prompt" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )
    expect(mcpServersPassed).toBeGreaterThan(0)
    expect(promptsSent[0]).not.toContain("hivemind-bridge")
    expect(promptsSent[0]).not.toContain("Correlation nonce")

    await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "claude-opus-5-5-medium",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "first prompt" }] },
                  { role: "assistant", content: [{ type: "text", text: "done" }] },
                  { role: "user", content: [{ type: "text", text: "fallback switch" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "devin",
            [
              { id: "msg_1", kind: "user", text: "first prompt" },
              { id: "msg_a1", kind: "assistant", text: "done" },
              { id: "msg_2", kind: "user", text: "fallback switch" },
            ],
          ),
        )
      ).stream,
    )
    expect(sessionSeq).toBe(2)
    expect(promptsSent[1]).toContain("first prompt")
    expect(promptsSent[1]).toContain("fallback switch")
    expect(promptsSent[1]).toContain("BUG-5 operator rule: always preserve audit trail")

    // Also prove inPlaceOutcome.fallback preserves bridge tool-result parts (readBridgeResults) + creationPolicy (operatorSection).
    const bridgeStorage = hostStorage()
    const bridgePromptsSent: string[] = []
    let bridgeSeq = 0
    let bridgeEvents: AcpEvents | undefined
    const bridgeDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage: bridgeStorage,
      bridge: true,
      creationPolicy: () => ({
        model: "swe-2-high",
        instructions: { project: "BUG-5 bridge operator policy" },
      }),
      subagentPort: {
        listAgents: async () => [{ id: "general", mode: "subagent" }],
        executeSubagent: async () => ({ sessionID: "ses_sub_fb", status: "completed", output: "sub fb" }),
      },
      bridgeCatalog: async () => ({
        profiles: [devinProfile],
        agents: [{ id: "general", mode: "subagent" }],
        models: [],
        tools: [{ name: "subagent", input: {} }],
      }),
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        bridgeEvents = events
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => {
              bridgeSeq += 1
              return {
                sessionId: `devin-br-fb-${bridgeSeq}`,
                modes: {
                  currentModeId: devinProfile.delegatedMode,
                  availableModes: [{ id: devinProfile.delegatedMode, name: "Default" }],
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "swe-2-high",
                    options: [
                      { value: "swe-2-high", name: "SWE 2 High" },
                      { value: "claude-opus-5-5-medium", name: "Claude Opus" },
                    ],
                  },
                ],
              }
            },
            loadSession: async () => ({}),
            setConfigOption: async (_sid, _configId, value) => {
              if (value === "claude-opus-5-5-medium" && bridgeSeq === 1) {
                throw new Error("transient config write failure")
              }
              return {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: value,
                    options: [
                      { value: "swe-2-high", name: "SWE 2 High" },
                      { value: "claude-opus-5-5-medium", name: "Claude Opus" },
                    ],
                  },
                ],
              }
            },
            prompt: async (sid, content) => {
              const text = typeof content === "string" ? content : ""
              bridgePromptsSent.push(text)
              const nonceMatch = /Correlation nonce \(send verbatim\): (\S+)/.exec(text)
              if (bridgeSeq === 1 && nonceMatch !== null) {
                const directive = JSON.stringify({
                  capability: "delegate",
                  nonce: nonceMatch[1],
                  target: { agent: "general" },
                  prompt: "subtask check",
                })
                const out = `delegating\n\`\`\`hivemind-bridge\n${directive}\n\`\`\``
                bridgeEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: out } }, {})
                return { text: out, thoughts: "", stopReason: "end_turn" }
              }
              bridgeEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "bridge fb ok" } }, {})
              return { text: "bridge fb ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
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
            initialized: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
            },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => bridgeDriver.close())

    const bridgeSessionID = "ses_bug5_bridge_fb"
    const bridgeStamp = simulatedNativeIds("devin")
    const brTurn1Parts = await collect(
      (
        await bridgeDriver.doStream(
          bridgeStamp.call(
            {
              headers: {
                "x-opencode-session-id": bridgeSessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1 delegate" }] }],
            },
            { ids: ["msg_b1"] },
          ),
        )
      ).stream,
    )
    const emittedBridgeCall = brTurn1Parts.find((part) => part.type === "tool-call")
    expect(emittedBridgeCall).toBeDefined()
    if (emittedBridgeCall?.type !== "tool-call") return
    expect(bridgePromptsSent[0]).toContain("BUG-5 bridge operator policy")

    const brTurn2Parts = await collect(
      (
        await bridgeDriver.doStream(
          withHistoryStamp(
            bridgeStamp.call(
              {
                headers: {
                  "x-opencode-session-id": bridgeSessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "claude-opus-5-5-medium",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1 delegate" }] },
                  { role: "assistant", content: [{ type: "text", text: "delegating" }] },
                  {
                    role: "tool",
                    content: [
                      {
                        type: "tool-result",
                        toolCallId: emittedBridgeCall.toolCallId,
                        toolName: emittedBridgeCall.toolName,
                        output: { type: "text", value: "fallback bridge result ok" },
                      },
                    ],
                  },
                  { role: "user", content: [{ type: "text", text: "switch after bridge" }] },
                ],
              },
              { ids: ["msg_b1", "msg_ba1", "msg_b2"] },
            ),
            "devin",
            [
              { id: "msg_b1", kind: "user", text: "turn 1 delegate" },
              { id: "msg_ba1", kind: "assistant", text: "delegating" },
              { id: "msg_b2", kind: "user", text: "switch after bridge" },
            ],
          ),
        )
      ).stream,
    )
    expect(brTurn2Parts.filter((p) => p.type === "error")).toEqual([])
    expect(bridgeSeq).toBe(2)
    expect(bridgePromptsSent[1]).toContain("BUG-5 bridge operator policy")
    expect(bridgePromptsSent[1]).toContain("<bridge-result>")
    expect(bridgePromptsSent[1]).toContain("fallback bridge result ok")

    const neverPromptedID = "ses_bug5_never_prompted"
    const cursorStorage = hostStorage()
    const cursorPromptsSent: string[] = []
    let cursorSeq = 0
    let cursorEvents: AcpEvents | undefined
    const cursorDriver = createNativeDelegationDriver({
      profile: cursorProfile,
      cwd: "/tmp/repo",
      storage: cursorStorage,
      creationPolicy: () => ({
        model: "claude-sonnet-4",
        instructions: { project: "Cursor -32602 operator policy" },
      }),
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        cursorEvents = events
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => {
              cursorSeq += 1
              return {
                sessionId: `cursor-np-${cursorSeq}`,
                modes: {
                  currentModeId: cursorProfile.delegatedMode,
                  availableModes: [{ id: cursorProfile.delegatedMode, name: "Default" }],
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "claude-sonnet-4",
                    options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }],
                  },
                ],
              }
            },
            loadSession: async () => {
              throw new AcpError(-32602, "Session not found", undefined, "session/load", cursorProfile.dialect)
            },
            prompt: async (sid, content) => {
              cursorPromptsSent.push(typeof content === "string" ? content : "")
              cursorEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "np ok" } }, {})
              return { text: "np ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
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
    })
    cleanups.push(async () => cursorDriver.close())

    await cursorStorage.set(`root-bindings/${neverPromptedID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "cursor",
      childSessionID: neverPromptedID,
      foreignSessionID: "cursor-lost-0",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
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
    const cursorStamp = simulatedNativeIds("cursor")
    await collect(
      (
        await cursorDriver.doStream(
          cursorStamp.call(
            {
              headers: {
                "x-opencode-session-id": neverPromptedID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "claude-sonnet-4",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "retry after never-prompted 32602" }] }],
            },
            { ids: ["msg_np_1"] },
          ),
        )
      ).stream,
    )
    expect(cursorSeq).toBe(1)
    expect(cursorPromptsSent).toHaveLength(1)
    expect(cursorPromptsSent[0]).toContain("retry after never-prompted 32602")
    expect(cursorPromptsSent[0]).toContain("Cursor -32602 operator policy")
    const npRead = readSessionBindingDocument(await cursorStorage.get(`root-bindings/${neverPromptedID}`))
    expect(npRead.kind).toBe("ok")
    if (npRead.kind === "ok" && npRead.binding.kind === "owned-trajectory") {
      expect(npRead.binding.foreignSessionID).toBe("cursor-np-1")
      expect(npRead.binding.operator?.text).toContain("Cursor -32602 operator policy")
    }
  })

  test("attachForeignSession and reconcileAmbiguous (phase: sent) via doStream open MCP bridge, pass systemPrompt/mcpServers, and run ADR-14A reassertion (BUG-6)", async () => {
    const storage = hostStorage()
    const loadInputs: Array<{ sid: string; mcpCount: number; meta: unknown }> = []
    const configWrites: string[] = []
    const promptsSent: string[] = []
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      bridge: true,
      sessionParentage: async () => ({ kind: "root" }),
      subagentPort: {
        listAgents: async () => [],
        executeSubagent: async () => ({ sessionID: "s", status: "completed", output: "ok" }),
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({ sessionId: "unused" }),
            loadSession: async (sid, _cwd, mcpServers, meta) => {
              loadInputs.push({ sid, mcpCount: mcpServers?.length ?? 0, meta })
              if (sid === "agy-ambig-1") {
                capturedEvents?.onUpdate?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "ambiguous turn 1" } }, {})
                capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed answer" } }, {})
              }
              return {
                modes: {
                  currentModeId: antigravityProfile.delegatedMode,
                  availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }],
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "gemini-3.8-flash",
                    options: [
                      { value: "gemini-3.8-flash", name: "Flash" },
                      { value: "gemini-4-carbon", name: "Carbon" },
                    ],
                  },
                ],
              }
            },
            setConfigOption: async (_sid, configId, value) => {
              configWrites.push(`${configId}=${value}`)
              return {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: value,
                    options: [
                      { value: "gemini-3.8-flash", name: "Flash" },
                      { value: "gemini-4-carbon", name: "Carbon" },
                    ],
                  },
                ],
              }
            },
            prompt: async (sid, content) => {
              promptsSent.push(typeof content === "string" ? content : "")
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
              return { text: "ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            close: async () => {},
          } satisfies HarnessEngine,
          "antigravity",
          antigravityProfile.dialect.sessionSystemPromptMeta,
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return
    const session = await ensureSession(runtime)
    expect(session).toBeDefined()
    if (session === undefined) return

    const res = await attachForeignSession({
      runtime,
      binding: {
        kind: "owned-trajectory",
        version: 1,
        harness: "antigravity",
        childSessionID: "ses_bug6_attach",
        foreignSessionID: "agy-cold-reassert",
        turn: 1,
        phase: "acknowledged",
        digest: "d1",
        foreignAck: { turn: 1, stopReason: "end_turn" },
        creationCatalog: { source: "session/new", model: "gemini-4-carbon" },
        creationApplied: { model: "gemini-4-carbon" },
      },
      sessionID: "ses_bug6_attach",
      session,
      driftJournalTag: "reconcile",
    })
    expect(res.kind).toBe("attached")
    if (res.kind !== "attached") return
    expect(res.mcpActive).toBe(true)
    expect(res.settings.model).toBe("gemini-4-carbon")
    expect(loadInputs[0]?.mcpCount).toBe(1)
    expect(configWrites).toContain("model=gemini-4-carbon")
    expect(runtime.attached.has("agy-cold-reassert")).toBe(true)

    // Now drive reconcileAmbiguous (phase: "sent") end-to-end through driver.doStream() on a fresh cold session.
    const reconcileSessionID = "ses_bug6_reconcile"
    const roleSystemText = "Frozen recovery role."
    const operatorText = "[operator saved instructions — project scope]\nOperator Freeze: obey ADR-14A"
    const operatorDigest = operatorInstructionsDigest({ project: "Operator Freeze: obey ADR-14A" })
    await storage.set(`root-bindings/${reconcileSessionID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "antigravity",
      childSessionID: reconcileSessionID,
      foreignSessionID: "agy-ambig-1",
      turn: 1,
      phase: "sent",
      digest: "d-sent-1",
      foreignAck: null,
      sentText: "ambiguous turn 1",
      consumedInputs: ["msg_1"],
      operator: { text: operatorText, digest: operatorDigest },
      operatorDelivery: { digest: operatorDigest },
      roleSystemText,
      creationCatalog: { source: "session/new", model: "gemini-4-carbon", choices: { model: ["gemini-3.8-flash", "gemini-4-carbon"] } },
      creationApplied: { model: "gemini-4-carbon" },
      creationTransportRef: "gemini-4-carbon",
      currentTransportRef: "gemini-4-carbon",
      currentModeAgent: "build",
    })

    const reconcileStamp = simulatedNativeIds("antigravity")
    const reconcileParts = await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            reconcileStamp.call(
              {
                headers: {
                  "x-opencode-session-id": reconcileSessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "ambiguous turn 1" }] },
                  { role: "assistant", content: [{ type: "text", text: "replayed answer" }] },
                  { role: "user", content: [{ type: "text", text: "follow-up turn 2" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "antigravity",
            [
              { id: "msg_1", kind: "user", text: "ambiguous turn 1" },
              { id: "msg_a1", kind: "assistant", text: "replayed answer" },
              { id: "msg_2", kind: "user", text: "follow-up turn 2" },
            ],
          ),
        )
      ).stream,
    )
    expect(reconcileParts.some((part) => part.type === "error")).toBe(true)
    const ambigLoad = loadInputs.find((entry) => entry.sid === "agy-ambig-1")
    expect(ambigLoad).toBeDefined()
    expect(ambigLoad?.mcpCount).toBe(1)
    expect(ambigLoad?.meta).toEqual({ antigravity: { systemPrompt: { append: `${roleSystemText}\n\n${operatorText}` } } })
    expect(configWrites.filter((write) => write === "model=gemini-4-carbon").length).toBe(1)
    expect(promptsSent).toEqual([])
    const accepted = readSessionBindingDocument(await storage.get(`root-bindings/${reconcileSessionID}`))
    expect(accepted.kind).toBe("ok")
    if (accepted.kind === "ok" && accepted.binding.kind === "owned-trajectory") {
      expect(accepted.binding.foreignSessionID).toBe("agy-ambig-1")
      expect(accepted.binding.turn).toBe(1)
      expect(accepted.binding.phase).toBe("accepted")
      expect(accepted.binding.foreignAck).toBeNull()
      expect(accepted.binding.recoveredAt).toBeUndefined()
    }
  })

  test("synced in-place compaction stays warm while unsynced native barrier rotates fresh, and custom primary execute agent restores baseline mode (BUG-7, BUG-8, BUG-10, BUG-20)", async () => {
    const storage = hostStorage()
    const setModes: string[] = []
    let sessionSeq = 0
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      permissionBridge: {
        ask: async ({ id }) => ({ kind: "decided", id, effect: "allow", reply: "once", source: "user" }),
        observeAsked: () => {},
        observeEvaluate: () => {},
        observeReplied: () => {},
        hasPending: () => false,
        reconcile: async () => {},
      },
      sessionParentage: async () => ({ kind: "root" }),
      roleScope: async ({ agentID }): Promise<NativeRoleScope> =>
        agentID === "plan"
          ? {
              kind: "resolved",
              agent: "plan",
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "edit", resource: "*", effect: "deny" },
              ],
            }
          : { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => {
              sessionSeq += 1
              return {
                sessionId: `agy-compact-${sessionSeq}`,
                modes: {
                  currentModeId: "smart",
                  availableModes: [
                    { id: "smart", name: "Smart" },
                    { id: antigravityProfile.delegatedMode, name: "Default" },
                    { id: "plan", name: "Plan" },
                  ],
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "gemini-4-hydrogen",
                    options: [{ value: "gemini-4-hydrogen", name: "Hydrogen" }],
                  },
                ],
              }
            },
            loadSession: async () => ({}),
            setMode: async (sid, modeId) => {
              setModes.push(modeId)
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
              return {}
            },
            setConfigOption: async () => ({}),
            prompt: async (sid) => {
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
              return { text: "ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            close: async () => {},
          } satisfies HarnessEngine,
          "antigravity",
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const sessionID = "ses_bug7_8_20"
    const stamp = simulatedNativeIds("antigravity")

    await collect(
      (
        await driver.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "plan step" }] }],
            },
            { ids: ["msg_1"], role: { agent: "plan", system: "" } },
          ),
        )
      ).stream,
    )
    expect(sessionSeq).toBe(1)

    expect(await syncInPlaceCompactionBarrier(driver, sessionID, "comp_synced_1", "agy-compact-1")).toBe(true)

    await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "plan step" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "execute step" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"], role: { agent: "code", system: "" } },
            ),
            "antigravity",
            [
              { id: "msg_1", kind: "user", text: "plan step" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "comp_synced_1", kind: "compaction", text: "synced summary" },
              { id: "msg_2", kind: "user", text: "execute step" },
            ],
          ),
        )
      ).stream,
    )
    expect(sessionSeq).toBe(1)
    expect(setModes).toContain("smart")

    await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "after native compact" }] },
                ],
              },
              { ids: ["msg_3"], role: { agent: "code", system: "" } },
            ),
            "antigravity",
            [
              { id: "comp_native_2", kind: "compaction", text: "native summary" },
              { id: "msg_3", kind: "user", text: "after native compact" },
            ],
          ),
        )
      ).stream,
    )
    expect(sessionSeq).toBe(2)
    const afterRotate = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(afterRotate.kind).toBe("ok")
    if (afterRotate.kind === "ok" && afterRotate.binding.kind === "owned-trajectory") {
      expect(afterRotate.binding.foreignSessionID).toBe("agy-compact-2")
      expect(afterRotate.binding.lastSyncedBarrierID).toBe("comp_native_2")
    }
  })

  test("warm dual (model, effort) switch with deferEffortCheck=true writes model first then cleanly rotates fresh if post-model effort fails (BUG-18)", async () => {
    const storage = hostStorage()
    let sessionSeq = 0
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => {
              sessionSeq += 1
              return {
                sessionId: `agy-dual-${sessionSeq}`,
                modes: {
                  currentModeId: antigravityProfile.delegatedMode,
                  availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }],
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: sessionSeq === 1 ? "gemini-4-hydrogen" : "gemini-4-carbon",
                    options: [
                      { value: "gemini-4-hydrogen", name: "Hydrogen" },
                      { value: "gemini-4-carbon", name: "Carbon" },
                    ],
                  },
                  {
                    id: "thinking_level",
                    name: "Thinking",
                    category: "thought_level",
                    type: "select",
                    currentValue: "low",
                    options: [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                    ],
                  },
                ],
              }
            },
            loadSession: async () => ({}),
            setConfigOption: async (sid, configId, value) => {
              if (sid === "agy-dual-1" && configId === "thinking_level" && value === "medium") {
                throw new Error("post-model effort write failed operationally")
              }
              return {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: configId === "model" ? value : "gemini-4-carbon",
                    options: [
                      { value: "gemini-4-hydrogen", name: "Hydrogen" },
                      { value: "gemini-4-carbon", name: "Carbon" },
                    ],
                  },
                  {
                    id: "thinking_level",
                    name: "Thinking",
                    category: "thought_level",
                    type: "select",
                    currentValue: configId === "thinking_level" ? value : "low",
                    options: [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                    ],
                  },
                ],
              }
            },
            prompt: async (sid) => {
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
              return { text: "ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            close: async () => {},
          } satisfies HarnessEngine,
          "antigravity",
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const sessionID = "ses_bug18_dual"
    const stamp = simulatedNativeIds("antigravity")
    await collect(
      (
        await driver.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-hydrogen#low",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )
    expect(sessionSeq).toBe(1)

    await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon#medium",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "dual switch" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "antigravity",
            [
              { id: "msg_1", kind: "user", text: "turn 1" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "msg_2", kind: "user", text: "dual switch" },
            ],
          ),
        )
      ).stream,
    )
    expect(sessionSeq).toBe(2)
    const rotated = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(rotated.kind).toBe("ok")
    if (rotated.kind === "ok" && rotated.binding.kind === "owned-trajectory") {
      expect(rotated.binding.foreignSessionID).toBe("agy-dual-2")
      expect(rotated.binding.currentTransportRef).toBe("gemini-4-carbon#medium")
    }
  })

  test("ADR-016C covered role tightening rotates fresh on child continuation while uncovered tightening refuses fail-closed", async () => {
    const storage = hostStorage()
    let sessionSeq = 0
    let capturedEvents: AcpEvents | undefined
    let editDenied = false

    const makeDriver = (withCoverage: boolean) =>
      createNativeDelegationDriver({
        profile: devinProfile,
        cwd: "/tmp/repo",
        storage,
        sessionParentage: async () => ({ kind: "child", parentID: "ses_parent" }),
        ...(withCoverage
          ? {
              foreignCoverage: {
                channels: [{ id: "workspace-guard", actions: ["edit", "bash"], evidence: "in-process guard" }],
              },
            }
          : {}),
        roleScope: async ({ agentID }): Promise<NativeRoleScope> => ({
          kind: "resolved",
          agent: agentID,
          rules: editDenied
            ? [{ action: "*", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "deny" }]
            : [{ action: "*", resource: "*", effect: "allow" }],
        }),
        spawnEngine: async () => { throw new Error("unused") },
        openSession: async ({ events }) => {
          capturedEvents = events
          const client = createV1CanonicalClient(
            {
              alive: true,
              newSession: async () => {
                sessionSeq += 1
                return {
                  sessionId: `devin-role-${sessionSeq}`,
                  modes: {
                    currentModeId: devinProfile.delegatedMode,
                    availableModes: [{ id: devinProfile.delegatedMode, name: "Default" }],
                  },
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "swe-2-high",
                      options: [{ value: "swe-2-high", name: "SWE 2 High" }],
                    },
                  ],
                }
              },
              loadSession: async () => ({}),
              prompt: async (sid) => {
                capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
                return { text: "ok", thoughts: "", stopReason: "end_turn" }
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
      })

    const coveredDriver = makeDriver(true)
    const uncoveredDriver = makeDriver(false)
    cleanups.push(async () => {
      await coveredDriver.close()
      await uncoveredDriver.close()
    })

    const childID = "ses_adr016c_child"
    const stamp = simulatedNativeIds("devin")
    await collect(
      (
        await coveredDriver.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": childID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1 unrestricted" }] }],
            },
            { ids: ["msg_1"], role: { agent: "general", system: "" } },
          ),
        )
      ).stream,
    )
    expect(sessionSeq).toBe(1)

    editDenied = true
    const uncoveredParts = await collect(
      (
        await uncoveredDriver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": childID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1 unrestricted" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "turn 2 narrowed" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"], role: { agent: "explore", system: "" } },
            ),
            "devin",
            [
              { id: "msg_1", kind: "user", text: "turn 1 unrestricted" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "msg_2", kind: "user", text: "turn 2 narrowed" },
            ],
          ),
        )
      ).stream,
    )
    expect(uncoveredParts.some((part) => part.type === "error")).toBe(true)
    expect(sessionSeq).toBe(1)

    const coveredParts = await collect(
      (
        await coveredDriver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": childID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1 unrestricted" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "turn 2 narrowed" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"], role: { agent: "explore", system: "" } },
            ),
            "devin",
            [
              { id: "msg_1", kind: "user", text: "turn 1 unrestricted" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "msg_2", kind: "user", text: "turn 2 narrowed" },
            ],
          ),
        )
      ).stream,
    )
    expect(coveredParts.some((part) => part.type === "error")).toBe(false)
    expect(sessionSeq).toBe(2)
    const promoted = readSessionBindingDocument(await storage.get(`bindings/${childID}`))
    expect(promoted.kind).toBe("ok")
    if (promoted.kind === "ok" && promoted.binding.kind === "owned-trajectory") {
      expect(promoted.binding.foreignSessionID).toBe("devin-role-2")
      expect(promoted.binding.scopePolicy?.denied).toContain("edit")
    }
  })

  test("cold switch to newly added model unadvertised in stale creationCatalog rotates fresh to live server catalog (BUG-4)", async () => {
    const storage = hostStorage()
    const sessionID = "ses_bug4_cold_new_model"
    await storage.set(`root-bindings/${sessionID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: sessionID,
      foreignSessionID: "devin-old-1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_1"],
      creationTransportRef: "swe-2-high",
      currentTransportRef: "swe-2-high",
      currentModeAgent: "build",
      creationCatalog: {
        source: "session/new",
        model: "swe-2-high",
        choices: { model: ["swe-2-high", "adaptive"] },
      },
      creationApplied: { model: "swe-2-high" },
    })

    let loadCalls = 0
    let newCalls = 0
    let capturedEvents: AcpEvents | undefined
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage,
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => {
              newCalls += 1
              return {
                sessionId: `devin-upgraded-${newCalls}`,
                modes: {
                  currentModeId: devinProfile.delegatedMode,
                  availableModes: [{ id: devinProfile.delegatedMode, name: "Default" }],
                },
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "swe-2-high",
                    options: [
                      { value: "swe-2-high", name: "SWE 2 High" },
                      { value: "adaptive", name: "Adaptive" },
                      { value: "swe-3-new", name: "SWE 3 New" },
                    ],
                  },
                ],
              }
            },
            loadSession: async () => {
              loadCalls += 1
              return {}
            },
            setConfigOption: async (_sid, _configId, value) => ({
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: value,
                  options: [
                    { value: "swe-2-high", name: "SWE 2 High" },
                    { value: "adaptive", name: "Adaptive" },
                    { value: "swe-3-new", name: "SWE 3 New" },
                  ],
                },
              ],
            }),
            prompt: async (sid) => {
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "new model ok" } }, {})
              return { text: "new model ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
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
    })
    cleanups.push(async () => driver.close())

    const stamp = simulatedNativeIds("devin")
    const parts = await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "swe-3-new",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "use newly added model" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "devin",
            [
              { id: "msg_1", kind: "user", text: "turn 1" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "msg_2", kind: "user", text: "use newly added model" },
            ],
          ),
        )
      ).stream,
    )

    expect(parts.some((part) => part.type === "error")).toBe(false)
    expect(loadCalls).toBe(0)
    expect(newCalls).toBe(1)
    const updated = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(updated.kind).toBe("ok")
    if (updated.kind === "ok" && updated.binding.kind === "owned-trajectory") {
      expect(updated.binding.foreignSessionID).toBe("devin-upgraded-1")
      expect(updated.binding.currentTransportRef).toBe("swe-3-new")
    }
  })

  test("warm dual (model, effort) switch on claude-acp succeeds when new effort is only advertised after writing new model (BUG-18)", async () => {
    const storage = hostStorage()
    const writes: Array<{ readonly configId: string; readonly value: string }> = []
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: "/tmp/repo",
      storage,
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        let currentModel = "claude-sonnet-4-6"
        let currentThinking = "high"
        const catalogFor = (model: string, thinking: string) => [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: model,
            options: [
              { value: "claude-sonnet-4-6", name: "Sonnet 4.6" },
              { value: "claude-opus-4-6", name: "Opus 4.6" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: thinking,
            options:
              model === "claude-opus-4-6"
                ? [
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                    { value: "max", name: "Max" },
                  ]
                : [
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                  ],
          },
        ]
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({
              sessionId: "claude-dual-1",
              modes: {
                currentModeId: claudeAcpProfile.delegatedMode,
                availableModes: [{ id: claudeAcpProfile.delegatedMode, name: "Accept Edits" }],
              },
              configOptions: catalogFor(currentModel, currentThinking),
            }),
            loadSession: async () => ({}),
            setConfigOption: async (_sid, configId, value) => {
              const textValue = String(value)
              writes.push({ configId, value: textValue })
              if (configId === "model") currentModel = textValue
              if (configId === "thought_level") currentThinking = textValue
              return { configOptions: catalogFor(currentModel, currentThinking) }
            },
            prompt: async (sid) => {
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
              return { text: "ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            close: async () => {},
          } satisfies HarnessEngine,
          "claude-acp",
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/claude-acp", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const sessionID = "ses_bug18_claude_dual"
    const stamp = simulatedNativeIds("claude-acp")
    await collect(
      (
        await driver.doStream(
          stamp.call(
            {
              headers: {
                "x-opencode-session-id": sessionID,
                [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                [NATIVE_DELEGATION_MODEL_HEADER]: "claude-sonnet-4-6#high",
              },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )

    const dualParts = await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                  [NATIVE_DELEGATION_MODEL_HEADER]: "claude-opus-4-6#max",
                },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "switch to opus max" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "claude-acp",
            [
              { id: "msg_1", kind: "user", text: "turn 1" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "msg_2", kind: "user", text: "switch to opus max" },
            ],
          ),
        )
      ).stream,
    )

    expect(dualParts.some((part) => part.type === "error")).toBe(false)
    expect(writes).toEqual([
      { configId: "model", value: "claude-opus-4-6" },
      { configId: "thought_level", value: "max" },
    ])
    const updated = readSessionBindingDocument(await storage.get(`root-bindings/${sessionID}`))
    expect(updated.kind).toBe("ok")
    if (updated.kind === "ok" && updated.binding.kind === "owned-trajectory") {
      expect(updated.binding.foreignSessionID).toBe("claude-dual-1")
      expect(updated.binding.currentTransportRef).toBe("claude-opus-4-6#max")
    }
  })

  test("reconcileAmbiguous forces session/load over session/resume, defers config writes until echo verified, cleans MCP bridge on pause, and enforces verdict (BUG-6)", async () => {
    const storage = hostStorage()
    const calls: string[] = []
    let replayEcho = true
    let loadedModel = "gemini-4-carbon"
    let advertisedModels = ["gemini-3.8-flash", "gemini-4-carbon"]
    let capturedEvents: AcpEvents | undefined

    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      bridge: true,
      sessionParentage: async () => ({ kind: "root" }),
      subagentPort: {
        listAgents: async () => [],
        executeSubagent: async () => ({ sessionID: "s", status: "completed", output: "ok" }),
      },
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        const engine: HarnessEngine & { resumeSession: HarnessEngine["loadSession"] } = {
          alive: true,
          newSession: async () => ({ sessionId: "unused" }),
          resumeSession: async (sid) => {
            calls.push(`resume:${sid}`)
            return { configOptions: [] }
          },
          loadSession: async (sid) => {
            calls.push(`load:${sid}`)
            if (replayEcho) {
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "ambig prompt" } }, {})
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ambig reply" } }, {})
            }
            return {
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }] },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: loadedModel,
                  options: advertisedModels.map((value) => ({ value, name: value })),
                },
              ],
            }
          },
          setConfigOption: async (_sid, configId, value) => {
            calls.push(`setConfig:${configId}=${value}`)
            return {
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: value,
                  options: advertisedModels.map((v) => ({ value: v, name: v })),
                },
              ],
            }
          },
          prompt: async () => ({ text: "ok", thoughts: "", stopReason: "end_turn" }),
          cancel: async () => {},
          setMode: async () => ({}),
          close: async () => {},
        }
        const client = createV1CanonicalClient(engine, "antigravity")
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } },
            },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return

    // 1. When replay fails (no-user-echo), session/load ran (never resumeSession),
    // initConfigWrite did NOT mutate foreign config, refusedForeign was NOT set, and mcp.bridge was closed.
    replayEcho = false
    loadedModel = "gemini-3.8-flash"
    advertisedModels = ["gemini-3.8-flash"]
    const noEchoOutcome = await reconcileAmbiguous(
      runtime,
      {
        kind: "owned-trajectory",
        version: 1,
        harness: "antigravity",
        childSessionID: "ses_rec_1",
        foreignSessionID: "agy-rec-1",
        turn: 1,
        phase: "sent",
        digest: "d1",
        foreignAck: null,
        sentText: "ambig prompt",
        creationCatalog: { source: "session/new", model: "gemini-4-carbon" },
        creationApplied: { model: "gemini-4-carbon" },
      },
      "root-bindings/ses_rec_1",
    )
    expect(noEchoOutcome).toEqual({ kind: "paused", phase: "sent", reason: "no-user-echo", proof: "unproven" })
    expect(calls).toEqual(["load:agy-rec-1"])
    expect(runtime.refusedForeign.has("agy-rec-1")).toBe(false)
    expect(runtime.attached.has("agy-rec-1")).toBe(false)
    expect(runtime.mcpBridges.size).toBe(0)

    // 2. When replay succeeds but verdict is refused, mcp.bridge is closed and reconcileAmbiguous returns paused.
    calls.length = 0
    replayEcho = true
    const refusedOutcome = await reconcileAmbiguous(
      runtime,
      {
        kind: "owned-trajectory",
        version: 1,
        harness: "antigravity",
        childSessionID: "ses_rec_2",
        foreignSessionID: "agy-rec-2",
        turn: 1,
        phase: "sent",
        digest: "d2",
        foreignAck: null,
        sentText: "ambig prompt",
        creationCatalog: { source: "session/new", model: "gemini-4-carbon" },
        creationApplied: { model: "gemini-4-carbon" },
      },
      "root-bindings/ses_rec_2",
    )
    expect(refusedOutcome).toEqual({ kind: "paused", phase: "sent", reason: "settings-refused", proof: "unproven" })
    expect(calls).toEqual(["load:agy-rec-2"])
    expect(runtime.refusedForeign.has("agy-rec-2")).toBe(true)
    expect(runtime.attached.has("agy-rec-2")).toBe(false)
    expect(runtime.mcpBridges.size).toBe(0)

    // 3. Under ADR-008 Decision 28 Row 1, verified echo with no settlement transitions
    // to phase: "accepted", foreignAck: null, pauses visibly, performs zero settings
    // mutations, leaves session detached, and closes its probe MCP bridge.
    calls.length = 0
    advertisedModels = ["gemini-3.8-flash", "gemini-4-carbon"]
    const seed3 = {
      kind: "owned-trajectory" as const,
      version: 1 as const,
      harness: "antigravity",
      childSessionID: "ses_rec_3",
      foreignSessionID: "agy-rec-3",
      turn: 1,
      phase: "sent" as const,
      digest: "d3",
      foreignAck: null,
      sentText: "ambig prompt",
      creationCatalog: { source: "session/new" as const, model: "gemini-4-carbon" },
      creationApplied: { model: "gemini-4-carbon" },
    }
    await storage.set("root-bindings/ses_rec_3", seed3)
    const acceptedOutcome = await reconcileAmbiguous(runtime, seed3, "root-bindings/ses_rec_3")
    expect(acceptedOutcome).toEqual({
      kind: "paused",
      phase: "accepted",
      reason: "echo-verified-settlement-unproven",
      proof: "unproven",
    })
    expect(calls).toEqual(["load:agy-rec-3"])
    expect(runtime.attached.has("agy-rec-3")).toBe(false)
    expect(runtime.mcpBridges.size).toBe(0)
    const persisted3 = readSessionBindingDocument(await storage.get("root-bindings/ses_rec_3"))
    expect(persisted3).toMatchObject({ kind: "ok", binding: { phase: "accepted", foreignAck: null } })
  })

  test("restoreOnReplacedBase routes through attachForeignSession, fails closed on missing priorOwned, and enforces verdict (BUG-6)", async () => {
    const storage = hostStorage()
    const loadMeta: unknown[] = []
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async () => {
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({ sessionId: "agy-base-1" }),
            loadSession: async (_id, _cwd, _mcp, meta) => {
              loadMeta.push(meta)
              return {
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }] },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "gemini-3.8-flash",
                  options: [{ value: "gemini-3.8-flash", name: "Flash" }],
                },
              ],
              }
            },
            prompt: async () => ({ text: "ok", thoughts: "", stopReason: "end_turn" }),
            cancel: async () => {},
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => {},
          } satisfies HarnessEngine,
          "antigravity",
          antigravityProfile.dialect.sessionSystemPromptMeta,
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return
    const abort = new AbortController()

    const cursorMissing = { prior: undefined }
    const engineMissing = await connectAdmissionEngine(runtime, {
      retry: retryInvocation(runtime, "ses_restore_missing", abort.signal),
      preparedLaunch: undefined,
      parentage: { kind: "root" },
      signal: abort.signal,
      verifyServingPolicy: () => true,
      freshTrajectory: true,
      bound: undefined,
      childSessionID: "ses_restore_missing",
      scope: { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] },
      permissionSelection: { kind: "delegated", mode: antigravityProfile.delegatedMode, modeCandidates: [antigravityProfile.delegatedMode], regime: "delegated" },
      scopedCoverage: (coverage) => coverage,
      cursor: cursorMissing,
    })
    await expect(
      engineMissing.session.setConfigOption("ses_restore_missing", { sessionId: "agy-unowned", configId: "model", type: "id", value: "gemini-3.8-flash" }),
    ).rejects.toThrow(/cannot be restored mid-turn without an owned trajectory binding/)

    const driftedBound = {
      kind: "owned-trajectory" as const,
      version: 1 as const,
      harness: "antigravity",
      childSessionID: "ses_restore_drifted",
      foreignSessionID: "agy-drifted-1",
      turn: 1,
      phase: "acknowledged" as const,
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      creationCatalog: { source: "session/new" as const, model: "gemini-4-carbon" },
      creationApplied: { model: "gemini-4-carbon" },
      roleSystemText: "Frozen replacement role.",
      operator: { text: "Frozen replacement operator.", digest: operatorInstructionsDigest({ project: "Frozen replacement operator." }) },
    }
    const engineDrifted = await connectAdmissionEngine(runtime, {
      retry: retryInvocation(runtime, "ses_restore_drifted", abort.signal),
      preparedLaunch: undefined,
      parentage: { kind: "root" },
      signal: abort.signal,
      verifyServingPolicy: () => true,
      freshTrajectory: false,
      bound: driftedBound,
      childSessionID: "ses_restore_drifted",
      scope: { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] },
      permissionSelection: { kind: "delegated", mode: antigravityProfile.delegatedMode, modeCandidates: [antigravityProfile.delegatedMode], regime: "delegated" },
      scopedCoverage: (coverage) => coverage,
      cursor: { prior: driftedBound },
    })
    await expect(
      engineDrifted.session.prompt("ses_restore_drifted", "agy-drifted-1", "hello"),
    ).rejects.toThrow(/agy-drifted-1/)
    expect(loadMeta).toEqual([{ antigravity: { systemPrompt: { append: "Frozen replacement role.\n\nFrozen replacement operator." } } }])
  })

  test("currentTransportRef updates on quota failover, resumePauseGate resolution, and sentinel-started effort-only writes (BUG-3)", async () => {
    // 1. Quota failover updates currentTransportRef.
    const failoverStorage = hostStorage()
    const failoverProfile = { ...devinProfile, subagentQuotaFailover: "swe-2-flash" }
    let foEvents: AcpEvents | undefined
    let foTurn = 0
    const foDriver = createNativeDelegationDriver({
      profile: failoverProfile,
      cwd: "/tmp/repo",
      storage: failoverStorage,
      sessionParentage: async () => ({ kind: "child", parentID: "ses_parent" }),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        foEvents = events
        let currentModel = "swe-2-high"
        const catalog = (model: string) => [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: model,
            options: [
              { value: "swe-2-high", name: "SWE 2 High" },
              { value: "swe-2-flash", name: "Failover" },
            ],
          },
        ]
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({
              sessionId: "devin-fo-1",
              modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Default" }] },
              configOptions: catalog(currentModel),
            }),
            loadSession: async () => ({}),
            setConfigOption: async (_sid, _id, value) => {
              currentModel = String(value)
              return { configOptions: catalog(currentModel) }
            },
            prompt: async (sid) => {
              foTurn += 1
              if (foTurn === 2 && currentModel === "swe-2-high") {
                throw new AcpError(-32000, "quota exhausted", devinQuotaErrorData(), "session/prompt", devinProfile.dialect)
              }
              if (foTurn === 3) {
                foEvents?.onUpdate?.(sid, { sessionUpdate: "config_option_update", configOptions: [] }, {})
                foEvents?.onUpdate?.(sid, { sessionUpdate: "usage_update", size: 32_000, used: 800 }, { inputTokens: 30, outputTokens: 9 })
              }
              foEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
              return { text: "ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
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
    })
    cleanups.push(async () => foDriver.close())
    const foSessionID = "ses_fo_transport"
    const foStamp = simulatedNativeIds("devin")
    await collect(
      (
        await foDriver.doStream(
          foStamp.call(
            {
              headers: { "x-opencode-session-id": foSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary", [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high" },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )
    await collect(
      (
        await foDriver.doStream(
          foStamp.call(
            {
              headers: { "x-opencode-session-id": foSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary", [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high" },
              prompt: [
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 2" }] },
              ],
            },
            { ids: ["msg_1", "msg_a1", "msg_2"] },
          ),
        )
      ).stream,
    )
    const afterFo = readSessionBindingDocument(await failoverStorage.get(`bindings/${foSessionID}`))
    await runtimeForDriver(foDriver)?.evidenceQueue
    const failoverEvidence = parseCatalogEvidence(await failoverStorage.get(catalogEvidenceKey("devin")))
    expect(failoverEvidence?.updates.find((row) => row.source === "usage_update")?.contextLimit).toEqual({ model: "swe-2-flash", tokens: 32_000 })
    expect(afterFo.kind).toBe("ok")
    if (afterFo.kind === "ok" && afterFo.binding.kind === "owned-trajectory") {
      expect(afterFo.binding.currentTransportRef).toBe("swe-2-flash")
    }

    // 2. resumePauseGate choose-other updates currentTransportRef.
    const resumeStorage = hostStorage()
    const resumeSessionID = "ses_resume_transport"
    const resumeBinding = {
      kind: "owned-trajectory" as const,
      version: 1 as const,
      harness: "antigravity",
      childSessionID: resumeSessionID,
      foreignSessionID: "agy-res-1",
      turn: 1,
      phase: "acknowledged" as const,
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_1"],
      creationTransportRef: "gemini-4-carbon#high",
      currentTransportRef: "gemini-4-carbon#high",
      creationCatalog: { source: "session/new" as const, model: "gemini-4-carbon", thinking: "high" },
      creationApplied: { model: "gemini-4-carbon", thinking: "high" },
    }
    await resumeStorage.set(`root-bindings/${resumeSessionID}`, resumeBinding)
    const resumeDriver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage: resumeStorage,
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async () => {
        let model = "gemini-3.8-flash"
        const thinking = "high"
        const opts = (m: string, t: string) => [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: m, options: [{ value: "gemini-3.8-flash", name: "Flash" }, { value: "gemini-4-carbon", name: "Carbon" }] },
          { id: "thinking_level", name: "Thinking", category: "thought_level", type: "select", currentValue: t, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
        ]
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({ sessionId: "unused" }),
            loadSession: async () => ({
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }] },
              configOptions: opts(model, thinking),
            }),
            setConfigOption: async (_sid, id, value) => {
              if (id === "model" && value === "gemini-4-carbon") {
                throw new Error("cannot restore carbon")
              }
              if (id === "model") model = String(value)
              return { configOptions: opts(model, thinking) }
            },
            prompt: async () => ({ text: "ok", thoughts: "", stopReason: "end_turn" }),
            cancel: async () => {},
            setMode: async () => ({}),
            close: async () => {},
          } satisfies HarnessEngine,
          "antigravity",
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => resumeDriver.close())
    const resumeStamp = simulatedNativeIds("antigravity")
    // Turn 2 cold-loads, fails reasserting gemini-4-carbon, and enters unconfirmed pause.
    const pausedTurn = await collect(
      (
        await resumeDriver.doStream(
          resumeStamp.call(
            {
              headers: { "x-opencode-session-id": resumeSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
              prompt: [
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 2" }] },
              ],
            },
            { ids: ["msg_1", "msg_a1", "msg_2"] },
          ),
        )
      ).stream,
    )
    expect(pausedTurn.some((p) => p.type === "error")).toBe(true)
    const resumeRuntime = runtimeForDriver(resumeDriver)
    expect(resumeRuntime).toBeDefined()
    if (resumeRuntime === undefined) return
    const unconfirmedVerdict = resumeRuntime.unconfirmedForeign.get("agy-res-1")
    expect(unconfirmedVerdict).toBeDefined()
    if (unconfirmedVerdict === undefined) return
    const pauseNonce = resumePauseNonce("agy-res-1", unconfirmedVerdict)
    const controlText = `<native-resume>${JSON.stringify({
      pause: pauseNonce,
      choice: "choose-other",
      facet: "model",
      value: "gemini-3.8-flash",
    })}</native-resume>`
    await collect(
      (
        await resumeDriver.doStream(
          resumeStamp.call(
            {
              headers: { "x-opencode-session-id": resumeSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
              prompt: [
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 2" }] },
                { role: "user", content: [{ type: "text", text: controlText }] },
              ],
            },
            { ids: ["msg_1", "msg_a1", "msg_2", "msg_res"] },
          ),
        )
      ).stream,
    )
    const afterResume = readSessionBindingDocument(await resumeStorage.get(`root-bindings/${resumeSessionID}`))
    expect(afterResume.kind).toBe("ok")
    if (afterResume.kind === "ok" && afterResume.binding.kind === "owned-trajectory") {
      expect(afterResume.binding.currentTransportRef).toBe("gemini-3.8-flash#high")
    }

    // 3. Sentinel-started effort-only write updates currentTransportRef across two turns (admission-continuation + admission-switch).
    const sentinelStorage = hostStorage()
    let sentEvents: AcpEvents | undefined
    const sentinelDriver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage: sentinelStorage,
      sessionParentage: async () => ({ kind: "root" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        sentEvents = events
        let thinking = "high"
        const opts = (t: string) => [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-carbon", name: "Carbon" }] },
          { id: "thinking_level", name: "Thinking", category: "thought_level", type: "select", currentValue: t, options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
        ]
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({
              sessionId: "agy-sentinel-1",
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }] },
              configOptions: opts(thinking),
            }),
            loadSession: async () => ({}),
            setConfigOption: async (_sid, id, value) => {
              if (id === "thinking_level") thinking = String(value)
              return { configOptions: opts(thinking) }
            },
            prompt: async (sid) => {
              sentEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
              return { text: "ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            close: async () => {},
          } satisfies HarnessEngine,
          "antigravity",
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => sentinelDriver.close())
    const sentinelID = "ses_sentinel_effort"
    const sentStamp = simulatedNativeIds("antigravity")
    await collect(
      (
        await sentinelDriver.doStream(
          sentStamp.call(
            {
              headers: { "x-opencode-session-id": sentinelID, [NATIVE_DELEGATION_KIND_HEADER]: "primary", [NATIVE_DELEGATION_MODEL_HEADER]: antigravityProfile.sentinelModel },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )
    await collect(
      (
        await sentinelDriver.doStream(
          sentStamp.call(
            {
              headers: { "x-opencode-session-id": sentinelID, [NATIVE_DELEGATION_KIND_HEADER]: "primary", [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon#low" },
              prompt: [
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 2 low" }] },
              ],
            },
            { ids: ["msg_1", "msg_a1", "msg_2"] },
          ),
        )
      ).stream,
    )
    const afterLowSentinel = readSessionBindingDocument(await sentinelStorage.get(`root-bindings/${sentinelID}`))
    expect(afterLowSentinel.kind).toBe("ok")
    if (afterLowSentinel.kind === "ok" && afterLowSentinel.binding.kind === "owned-trajectory") {
      expect(afterLowSentinel.binding.currentTransportRef).toBe("gemini-4-carbon#low")
    }
    await collect(
      (
        await sentinelDriver.doStream(
          sentStamp.call(
            {
              headers: { "x-opencode-session-id": sentinelID, [NATIVE_DELEGATION_KIND_HEADER]: "primary", [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon#high" },
              prompt: [
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 2 low" }] },
                { role: "assistant", content: [{ type: "text", text: "ok" }] },
                { role: "user", content: [{ type: "text", text: "turn 3 back to high" }] },
              ],
            },
            { ids: ["msg_1", "msg_a1", "msg_2", "msg_a2", "msg_3"] },
          ),
        )
      ).stream,
    )
    const afterHighSentinel = readSessionBindingDocument(await sentinelStorage.get(`root-bindings/${sentinelID}`))
    expect(afterHighSentinel.kind).toBe("ok")
    if (afterHighSentinel.kind === "ok" && afterHighSentinel.binding.kind === "owned-trajectory") {
      expect(afterHighSentinel.binding.currentTransportRef).toBe("gemini-4-carbon#high")
    }
  })

  test("switch failure deletes pendingSwitchKey cleanly after evictForeignBinding (admission-mint)", async () => {
    const storage = hostStorage()
    const childID = "ses_switch_clean_delete"
    await storage.set(`bindings/${childID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "antigravity",
      childSessionID: childID,
      foreignSessionID: "agy-old-1",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_1"],
    })
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: "/tmp/repo",
      storage,
      creationPolicy: { contextLimits: { "swe-2-high": 2 } },
      sessionParentage: async () => ({ kind: "child", parentID: "ses_parent" }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async () => {
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({
              sessionId: "devin-new-oversized",
              modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode, name: "Default" }] },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "swe-2-high",
                  options: [{ value: "swe-2-high", name: "SWE 2 High" }],
                },
              ],
            }),
            loadSession: async () => ({}),
            prompt: async () => ({ text: "ok", thoughts: "", stopReason: "end_turn" }),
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
    })
    cleanups.push(async () => driver.close())

    const stamp = simulatedNativeIds("devin")
    const parts = await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: { "x-opencode-session-id": childID, [NATIVE_DELEGATION_KIND_HEADER]: "primary", [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high" },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "oversized follow up prompt text" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "devin",
            [
              { id: "msg_1", kind: "user", text: "turn 1" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "msg_2", kind: "user", text: "oversized follow up prompt text" },
            ],
          ),
        )
      ).stream,
    )
    expect(parts.some((p) => p.type === "error")).toBe(true)
    expect(await storage.get(`pending-switch/${childID}`)).toBeUndefined()
  })

  test("refused pre-send pending-switch diagnostic row does not wedge pendingSwitchSignal or subsequent in-place switches", async () => {
    const storage = hostStorage()
    const childID = "ses_refused_no_wedge"
    let capturedEvents: AcpEvents | undefined
    const writes: Array<{ id: string; value: string }> = []
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: "/tmp/repo",
      storage,
      sessionParentage: async () => ({ kind: "child", parentID: "ses_parent" }),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }),
      spawnEngine: async () => { throw new Error("unused") },
      openSession: async ({ events }) => {
        capturedEvents = events
        let model = "gemini-4-carbon"
        const opts = (m: string) => [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: m, options: [{ value: "gemini-3.8-flash", name: "Flash" }, { value: "gemini-4-carbon", name: "Carbon" }] },
        ]
        const client = createV1CanonicalClient(
          {
            alive: true,
            newSession: async () => ({
              sessionId: "agy-canon-1",
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }] },
              configOptions: opts(model),
            }),
            loadSession: async () => ({
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode, name: "Default" }] },
              configOptions: opts(model),
            }),
            setConfigOption: async (_sid, id, value) => {
              const textValue = String(value)
              writes.push({ id, value: textValue })
              if (id === "model") model = textValue
              return { configOptions: opts(model) }
            },
            prompt: async (sid) => {
              capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }, {})
              return { text: "ok", thoughts: "", stopReason: "end_turn" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            close: async () => {},
          } satisfies HarnessEngine,
          "antigravity",
        )
        return {
          client,
          alive: true,
          provenance: { source: "options", path: "/fake/agy", version: "1.0.0" },
          capabilities: {
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          },
          close: client.close,
        }
      },
    })
    cleanups.push(async () => driver.close())

    const stamp = simulatedNativeIds("antigravity")
    await collect(
      (
        await driver.doStream(
          stamp.call(
            {
              headers: { "x-opencode-session-id": childID, [NATIVE_DELEGATION_KIND_HEADER]: "primary", [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-4-carbon" },
              prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
            },
            { ids: ["msg_1"] },
          ),
        )
      ).stream,
    )

    const boundRead = readSessionBindingDocument(await storage.get(`bindings/${childID}`))
    expect(boundRead.kind).toBe("ok")
    if (boundRead.kind !== "ok" || boundRead.binding.kind !== "owned-trajectory") return

    await storage.set(`pending-switch/${childID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: childID,
      foreignSessionID: "devin-refused-1",
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      creationAdmission: "refused",
      switchPredecessor: { foreignSessionID: "agy-canon-1", turn: 1 },
    })

    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return
    expect(await pendingSwitchSignal(runtime, childID, boundRead.binding)).toEqual({
      key: `pending-switch/${childID}`,
      ambiguous: false,
    })

    const parts = await collect(
      (
        await driver.doStream(
          withHistoryStamp(
            stamp.call(
              {
                headers: { "x-opencode-session-id": childID, [NATIVE_DELEGATION_KIND_HEADER]: "primary", [NATIVE_DELEGATION_MODEL_HEADER]: "gemini-3.8-flash" },
                prompt: [
                  { role: "user", content: [{ type: "text", text: "turn 1" }] },
                  { role: "assistant", content: [{ type: "text", text: "ok" }] },
                  { role: "user", content: [{ type: "text", text: "in-place switch after refused foreign switch" }] },
                ],
              },
              { ids: ["msg_1", "msg_a1", "msg_2"] },
            ),
            "antigravity",
            [
              { id: "msg_1", kind: "user", text: "turn 1" },
              { id: "msg_a1", kind: "assistant", text: "ok" },
              { id: "msg_2", kind: "user", text: "in-place switch after refused foreign switch" },
            ],
          ),
        )
      ).stream,
    )
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(writes).toEqual([{ id: "model", value: "gemini-3.8-flash" }])
    expect(await storage.get(`pending-switch/${childID}`)).toBeUndefined()
  })
})
