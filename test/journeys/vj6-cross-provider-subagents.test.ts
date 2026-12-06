import { afterEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { JSONObject, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../../index"
import { registerHarnessDelegation } from "../../src/delegation/native-registration"
import { antigravityProfile } from "../../src/harness-antigravity"
import { devinProfile } from "../../src/harness-profile"
import { decodeNativeSelectionStamp, NATIVE_SELECTION_KEY } from "../../src/opencode/selection-provenance"
import { parseSetupOptions, resolveOptionsBridgeMode } from "../../src/project-options"
import { STEWARD_PROVIDER_RPC } from "../../src/protocol/provider-rpc"
import { AGY_1_4_3_CATALOG, AGY_1_4_3_MODEL_THINKING } from "../support/host-route-fixtures"
import { hostStorage, pluginHostDouble } from "../support/plugin-host"
import {
  bootJourney,
  errorText,
  isRecord,
  releaseJourney,
  sentParams,
  tempJourneyDir,
  type JourneyBoot,
  type JourneyModel,
} from "./support"

const boots: JourneyBoot[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await releaseJourney(boots)
  for (const fn of cleanups.splice(0)) await fn()
})

const agyConfigDir = () => {
  const directory = tempJourneyDir("vj6-agy-")
  const configPath = join(directory, "agy-config.json")
  writeFileSync(configPath, JSON.stringify(AGY_1_4_3_CATALOG))
  return { directory, configPath }
}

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

describe("VJ-6 cross-provider subagents, bridge defaults, and parent-model inheritance (R2)", () => {
  test("omitted harnesses.<id>.bridge defaults to true ('all') while explicit modes stay honored", () => {
    const omitted = parseSetupOptions({})
    expect(resolveOptionsBridgeMode(omitted, "antigravity")).toBe(true)
    expect(resolveOptionsBridgeMode(omitted, "devin")).toBe(true)

    const explicitSame = parseSetupOptions({ harnesses: { antigravity: { bridge: "same-provider" } } })
    expect(resolveOptionsBridgeMode(explicitSame, "antigravity")).toBe("same-provider")
    expect(resolveOptionsBridgeMode(explicitSame, "devin")).toBe(true)

    const disabled = parseSetupOptions({ harnesses: { devin: { bridge: false } } })
    expect(resolveOptionsBridgeMode(disabled, "devin")).toBe(false)
  })

  test("Antigravity primary session invokes @judge and devin/swe-2-high via subagent bridge and continues judge on ses_* without continuation-provider-mismatch", async () => {
    const { configPath } = agyConfigDir()
    const subagentCalls: Array<{
      readonly agent: unknown
      readonly model: unknown
      readonly sessionID: unknown
      readonly prompt: unknown
    }> = []

    const judgeModel: JourneyModel = { providerID: "openai", id: "gpt-6.2-sol", variant: "xhigh" }
    let currentBridgeTarget: Record<string, unknown> = {
      capability: "delegate",
      target: { agent: "judge" },
      description: "judge review",
      prompt: "review diff",
    }

    const host = await bootJourney({
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_INIT_CAPS: JSON.stringify({ loadSession: true, mcpCapabilities: { http: false } }),
          FAKE_ACP_BRIDGE_FIELDS: JSON.stringify(currentBridgeTarget),
        },
      },
      agentGet: async ({ agentID }) => {
        if (agentID === "judge") {
          return { data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }
        }
        return { data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }
      },
      subagent: async (input, context) => {
        if (!isRecord(input)) throw new Error("expected object input")
        subagentCalls.push({
          agent: input.agent,
          model: input.model,
          sessionID: input.sessionID,
          prompt: input.prompt,
        })
        if (input.agent === "judge") {
          const childID = typeof input.sessionID === "string" ? input.sessionID : "ses_vj6_judge_1"
          host.sessions.set(childID, {
            id: childID,
            parentID: context.sessionID,
            agent: "judge",
            model: judgeModel,
          })
          return {
            content: `<subagent sessionID="${childID}" state="completed">\njudge ok (${String(input.prompt)})\n</subagent>`,
            output: { sessionID: childID, status: "completed", output: `judge ok (${String(input.prompt)})` },
            metadata: { sessionID: childID, status: "completed" },
          }
        }
        const childID = "ses_vj6_devin_1"
        host.sessions.set(childID, {
          id: childID,
          parentID: context.sessionID,
          agent: String(input.agent),
          model: { providerID: "devin", id: "swe-2-high" },
        })
        return {
          content: `<subagent sessionID="${childID}" state="completed">\ndevin ok\n</subagent>`,
          output: { sessionID: childID, status: "completed", output: "devin ok" },
          metadata: { sessionID: childID, status: "completed" },
        }
      },
    })
    boots.push(host)

    const parentID = "ses_vj6_agy_root"
    const directory = host.executables.directory
    host.sessions.set(parentID, {
      id: parentID,
      agent: "build",
      model: { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" },
    })

    // Expose scoped location + agent.list + model.list on host.context so bridgeCatalogPort sees cross-provider agents & models.
    const sessionObj = Reflect.get(host.context, "session")
    const origGet = isRecord(sessionObj) ? Reflect.get(sessionObj, "get") : undefined
    if (isRecord(sessionObj) && typeof origGet === "function") {
      Reflect.set(sessionObj, "get", async (input: { readonly sessionID: string }) => {
        const base = await Reflect.apply(origGet, sessionObj, [input])
        if (input.sessionID === parentID && isRecord(base)) {
          return { ...base, location: { directory }, permissions: [] }
        }
        return base
      })
    }
    const agentObj = Reflect.get(host.context, "agent")
    if (isRecord(agentObj)) {
      Reflect.set(agentObj, "list", async () => ({
        data: [
          { id: "build", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "judge", mode: "subagent", model: judgeModel, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "general", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "antigravity-delegate", mode: "subagent", model: { providerID: "antigravity", id: "nd-delegate" } },
          { id: "devin-delegate", mode: "subagent", model: { providerID: "devin", id: "nd-delegate" } },
        ],
      }))
    }
    const modelObj = Reflect.get(host.context, "model")
    if (isRecord(modelObj)) {
      Reflect.set(modelObj, "list", async () => ({
        data: [
          { providerID: "antigravity", id: "gemini-3.8-flash", enabled: true },
          { providerID: "devin", id: "swe-2-high", enabled: true },
          { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
        ],
      }))
    }

    // Turn 1: Antigravity invokes @judge via bridge -> emits subagent tool-call -> host executes subagent tool.
    host.listings.set(parentID, [{ id: "msg_1", type: "user", text: "ask judge" }])
    const turn1 = await host.turn({ sessionID: parentID, prompt: "ask judge" })
    expect(errorText(turn1.parts)).toBe("")
    const call1 = turn1.parts.find((part) => part.type === "tool-call" && part.toolName === "subagent")
    expect(call1).toBeDefined()
    if (call1?.type !== "tool-call") return
    const parsedCall1: unknown = JSON.parse(call1.input)
    const exec1 = await host.tool("subagent").execute(parsedCall1, {
      sessionID: parentID,
      id: call1.toolCallId,
      signal: new AbortController().signal,
    })
    expect(exec1.content).toContain("judge ok (review diff)")
    expect(subagentCalls[0]).toEqual({
      agent: "judge",
      model: undefined,
      sessionID: undefined,
      prompt: "review diff",
    })

    // Turn 2: Continue the exact `judge` child session (`ses_vj6_judge_1`) on the same parent lineage without `continuation-provider-mismatch`.
    const contParentID = parentID
    const contBoot = await bootJourney({
      sessions: [
        ...[...host.sessions.values()].filter((session) => session.id !== contParentID),
        {
          id: contParentID,
          agent: "build",
          model: { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" },
        },
      ],
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_INIT_CAPS: JSON.stringify({ loadSession: true, mcpCapabilities: { http: false } }),
          FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({
            capability: "delegate",
            target: { agent: "judge" },
            sessionID: "ses_vj6_judge_1",
            prompt: "second pass",
          }),
        },
      },
      subagent: async (input) => {
        if (!isRecord(input)) throw new Error("expected object")
        subagentCalls.push({
          agent: input.agent,
          model: input.model,
          sessionID: input.sessionID,
          prompt: input.prompt,
        })
        return {
          content: `<subagent sessionID="ses_vj6_judge_1" state="completed">\njudge ok (${String(input.prompt)})\n</subagent>`,
          output: { sessionID: "ses_vj6_judge_1", status: "completed", output: `judge ok (${String(input.prompt)})` },
          metadata: { sessionID: "ses_vj6_judge_1", status: "completed" },
        }
      },
    })
    boots.push(contBoot)
    // Wire directory, agent.list, model.list for contBoot on same parent session ID.
    const contDir = contBoot.executables.directory
    const contSessionObj = Reflect.get(contBoot.context, "session")
    const contOrigGet = isRecord(contSessionObj) ? Reflect.get(contSessionObj, "get") : undefined
    if (isRecord(contSessionObj) && typeof contOrigGet === "function") {
      Reflect.set(contSessionObj, "get", async (input: { readonly sessionID: string }) => {
        const base = await Reflect.apply(contOrigGet, contSessionObj, [input])
        if (input.sessionID === contParentID && isRecord(base)) {
          return { ...base, location: { directory: contDir }, permissions: [] }
        }
        return base
      })
    }
    const contAgentObj = Reflect.get(contBoot.context, "agent")
    if (isRecord(contAgentObj)) {
      Reflect.set(contAgentObj, "list", async () => ({
        data: [
          { id: "build", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "judge", mode: "subagent", model: judgeModel, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "general", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
        ],
      }))
    }
    const contModelObj = Reflect.get(contBoot.context, "model")
    if (isRecord(contModelObj)) {
      Reflect.set(contModelObj, "list", async () => ({
        data: [
          { providerID: "antigravity", id: "gemini-3.8-flash", enabled: true },
          { providerID: "devin", id: "swe-2-high", enabled: true },
          { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
        ],
      }))
    }

    contBoot.listings.set(contParentID, [{ id: "msg_1", type: "user", text: "follow up judge" }])
    const turn2 = await contBoot.turn({
      sessionID: contParentID,
      prompt: "follow up judge",
    })
    expect(errorText(turn2.parts)).toBe("")
    const call2 = turn2.parts.find((part) => part.type === "tool-call" && part.toolName === "subagent")
    expect(call2).toBeDefined()
    if (call2?.type !== "tool-call") return
    const exec2 = await contBoot.tool("subagent").execute(JSON.parse(call2.input), {
      sessionID: contParentID,
      id: call2.toolCallId,
      signal: new AbortController().signal,
    })
    expect(exec2.content).toContain("judge ok (second pass)")
    expect(subagentCalls[1]).toEqual({
      agent: "judge",
      model: undefined,
      sessionID: "ses_vj6_judge_1",
      prompt: "second pass",
    })

    // Turn 3: Invoke another ACP harness model (`devin/swe-2-high`) from Antigravity primary.
    const devinBoot = await bootJourney({
      sessions: [{ id: "ses_vj6_agy_to_devin", agent: "build", model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" } }],
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_NATIVE_POLICY: "1",
          FAKE_ACP_INIT_CAPS: JSON.stringify({ loadSession: true, mcpCapabilities: { http: false } }),
          FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({
            capability: "delegate",
            target: { model: "devin/swe-2-high" },
            description: "cross-acp devin",
            prompt: "check devin",
          }),
        },
      },
      subagent: async (input) => {
        if (!isRecord(input)) throw new Error("expected object")
        subagentCalls.push({
          agent: input.agent,
          model: input.model,
          sessionID: input.sessionID,
          prompt: input.prompt,
        })
        return {
          content: '<subagent sessionID="ses_vj6_devin_1" state="completed">\ndevin ok\n</subagent>',
          output: { sessionID: "ses_vj6_devin_1", status: "completed", output: "devin ok" },
          metadata: { sessionID: "ses_vj6_devin_1", status: "completed" },
        }
      },
    })
    boots.push(devinBoot)
    const devinDir = devinBoot.executables.directory
    const devinSessionObj = Reflect.get(devinBoot.context, "session")
    const devinOrigGet = isRecord(devinSessionObj) ? Reflect.get(devinSessionObj, "get") : undefined
    if (isRecord(devinSessionObj) && typeof devinOrigGet === "function") {
      Reflect.set(devinSessionObj, "get", async (input: { readonly sessionID: string }) => {
        const base = await Reflect.apply(devinOrigGet, devinSessionObj, [input])
        if (input.sessionID === "ses_vj6_agy_to_devin" && isRecord(base)) {
          return { ...base, location: { directory: devinDir }, permissions: [] }
        }
        return base
      })
    }
    const devinAgentObj = Reflect.get(devinBoot.context, "agent")
    if (isRecord(devinAgentObj)) {
      Reflect.set(devinAgentObj, "list", async () => ({
        data: [
          { id: "build", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "general", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "devin-delegate", mode: "subagent", model: { providerID: "devin", id: "nd-delegate" } },
        ],
      }))
    }
    const devinModelObj = Reflect.get(devinBoot.context, "model")
    if (isRecord(devinModelObj)) {
      Reflect.set(devinModelObj, "list", async () => ({
        data: [
          { providerID: "antigravity", id: "gemini-3.8-flash", enabled: true },
          { providerID: "devin", id: "swe-2-high", enabled: true },
        ],
      }))
    }
    devinBoot.listings.set("ses_vj6_agy_to_devin", [{ id: "msg_1", type: "user", text: "delegate devin" }])
    const turn3 = await devinBoot.turn({ sessionID: "ses_vj6_agy_to_devin", prompt: "delegate devin" })
    expect(errorText(turn3.parts)).toBe("")
    const call3 = turn3.parts.find((part) => part.type === "tool-call" && part.toolName === "subagent")
    expect(call3).toBeDefined()
    if (call3?.type !== "tool-call") return
    const exec3 = await devinBoot.tool("subagent").execute(JSON.parse(call3.input), {
      sessionID: "ses_vj6_agy_to_devin",
      id: call3.toolCallId,
      signal: new AbortController().signal,
    })
    expect(exec3.content).toContain("devin ok")
    expect(subagentCalls[2]).toEqual({
      agent: "general",
      model: "devin/swe-2-high",
      sessionID: undefined,
      prompt: "check devin",
    })

    // BUG-17: when Antigravity runs with HTTP MCP active (default, without mcpCapabilities.http: false),
    // Turn 1 suppresses the redundant `hivemind-bridge` text directive on session/prompt while attaching mcpServers.
    const httpMcpBoot = await bootJourney({
      sessions: [{ id: "ses_vj6_http_mcp", agent: "build", model: { providerID: "antigravity", id: "gemini-3.8-flash", variant: "high" } }],
      harnesses: {
        antigravity: {
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
          FAKE_ACP_NATIVE_POLICY: "1",
        },
      },
      subagent: async () => ({ content: "ok", output: { status: "completed", output: "ok" }, metadata: {} }),
    })
    boots.push(httpMcpBoot)
    httpMcpBoot.listings.set("ses_vj6_http_mcp", [{ id: "msg_1", type: "user", text: "plain task" }])
    const httpTurn = await httpMcpBoot.turn({ sessionID: "ses_vj6_http_mcp", prompt: "plain task" })
    expect(errorText(httpTurn.parts)).toBe("")
    const agyHttpWire = httpMcpBoot.wirePaths.antigravity
    const newParams = sentParams(agyHttpWire, "session/new")
    expect(newParams).toHaveLength(1)
    expect(JSON.stringify(newParams[0])).toContain("opencode-bridge")
    const promptPayload = JSON.stringify(sentParams(agyHttpWire, "session/prompt"))
    expect(promptPayload).not.toContain("hivemind-bridge")
    expect(promptPayload).not.toContain("Correlation nonce")
  })

  test("dynamic toggle via STEWARD_PROVIDER_RPC providers.setBridgeMode admits OpenCode native @judge under 'same-provider', refuses cross-harness devin/swe-2-high, and re-admits devin under true", async () => {
    const { configPath } = agyConfigDir()
    const subagentCalls: string[] = []
    const makeDynamicHarnessHost = async (bridgeTarget: Record<string, unknown>) => {
      const boot = await bootJourney({
        harnesses: {
          antigravity: {
            FAKE_ACP_CONFIG: configPath,
            FAKE_ACP_MODEL_THINKING: AGY_1_4_3_MODEL_THINKING,
            FAKE_ACP_NATIVE_POLICY: "1",
            FAKE_ACP_BRIDGE_FIELDS: JSON.stringify(bridgeTarget),
            FAKE_ACP_INIT_CAPS: JSON.stringify({ loadSession: true, mcpCapabilities: { http: false } }),
          },
        },
        subagent: async (input) => {
          if (isRecord(input) && typeof input.agent === "string") subagentCalls.push(input.agent)
          return {
            content: '<subagent sessionID="ses_vj6_toggled_1" state="completed">\nok\n</subagent>',
            output: { sessionID: "ses_vj6_toggled_1", status: "completed", output: "ok" },
            metadata: { sessionID: "ses_vj6_toggled_1", status: "completed" },
          }
        },
      })
      boots.push(boot)
      await boot.close()

      const storage = hostStorage()
      const directory = boot.executables.directory
      const host = pluginHostDouble({
        directory,
        storage,
        options: {
          harnesses: {
            devin: { bin: boot.executables.bins.devin },
            antigravity: { bin: boot.executables.bins.antigravity },
          },
        },
        subagent: async (input) => {
          if (isRecord(input) && typeof input.agent === "string") subagentCalls.push(input.agent)
          return {
            content: '<subagent sessionID="ses_vj6_toggled_2" state="completed">\nok\n</subagent>',
            output: { sessionID: "ses_vj6_toggled_2", status: "completed", output: "ok" },
            metadata: { sessionID: "ses_vj6_toggled_2", status: "completed" },
          }
        },
      })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        location: { directory },
        agent: "build",
        model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" },
        permissions: [],
      }))
      Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) => [
        { id: `msg_${sessionID}`, type: "user", text: "run bridge" },
      ])
      Reflect.set(host.context.agent, "list", async () => ({
        data: [
          { id: "build", mode: "primary", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "judge", mode: "subagent", model: { providerID: "openai", id: "gpt-6.2-sol", variant: "xhigh" }, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "devin-delegate", mode: "subagent", model: { providerID: "devin", id: "swe-2-high" }, permissions: [{ action: "*", resource: "*", effect: "allow" }] },
          { id: "general", mode: "subagent", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
        ],
      }))
      Reflect.set(host.context.model, "list", async () => ({
        data: [
          { providerID: "antigravity", id: "gemini-4-neon", enabled: true },
          { providerID: "openai", id: "gpt-6.2-sol", enabled: true },
          { providerID: "devin", id: "swe-2-high", enabled: true },
        ],
      }))
      await host.context.tool.transform((editor) => {
        const builtin = editor.get("subagent")
        if (builtin !== undefined) editor.add(builtin)
      })

      const stop = await plugin.setup(host.context)
      cleanups.push(async () => { await stop?.() })

      const rpcReg = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
      expect(rpcReg).toBeDefined()
      const rpcCtx = { signal: new AbortController().signal, error: (kind: string, message: string) => ({ kind, message }) }

      const runAgyTurn = async (sessionID: string) => {
        const driver = host.languages.get("antigravity")!
        const headers: Record<string, string> = { "x-opencode-session-id": sessionID }
        for (const hook of host.sessionHooks) {
          if (hook.name === "model.request" && isRecord(hook.options) && hook.options["providerID"] === "antigravity") {
            await hook.callback({ kind: "primary", model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" }, headers })
          }
        }
        const options: JSONObject = {}
        for (const hook of host.sessionHooks) {
          if (hook.name === "context" && isRecord(hook.options) && hook.options["providerID"] === "antigravity") {
            await hook.callback({
              sessionID,
              options,
              messages: [{ id: `msg_${sessionID}`, role: "user", content: [{ type: "text", text: "run bridge" }] }],
              agent: "build",
              model: { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "xhigh" },
              system: [],
            })
          }
        }
        const result = await driver.doStream({
          headers,
          prompt: [{ role: "user", content: [{ type: "text", text: "run bridge" }] }],
          providerOptions: { antigravity: options },
        })
        return collect(result.stream)
      }

      return { directory, rpcReg: rpcReg!, rpcCtx, runAgyTurn }
    }

    // 1. Under bridge: "same-provider", OpenCode native @judge IS ADMITTED (ADR-15B).
    const nativeSetup = await makeDynamicHarnessHost({
      capability: "delegate",
      target: { agent: "judge" },
      prompt: "check native under same-provider",
    })
    await nativeSetup.rpcReg.handlers["providers.setBridgeMode"]!(
      { scope: { kind: "project", directory: nativeSetup.directory }, harnessId: "antigravity", bridge: "same-provider" },
      nativeSetup.rpcCtx,
    )
    const nativeParts = await nativeSetup.runAgyTurn("ses_vj6_same_native")
    expect(errorText(nativeParts)).toBe("")
    const nativeCall = nativeParts.find((part) => part.type === "tool-call" && part.toolName === "subagent")
    expect(nativeCall).toBeDefined()
    if (nativeCall?.type !== "tool-call") return
    expect(JSON.parse(nativeCall.input)).toMatchObject({ agent: "judge", prompt: "check native under same-provider" })

    // 2. Under bridge: "same-provider", cross-harness devin/swe-2-high IS REFUSED, then re-admitted on toggle to true.
    const crossSetup = await makeDynamicHarnessHost({
      capability: "delegate",
      target: { model: "devin/swe-2-high" },
      prompt: "check toggle",
    })
    await crossSetup.rpcReg.handlers["providers.setBridgeMode"]!(
      { scope: { kind: "project", directory: crossSetup.directory }, harnessId: "antigravity", bridge: "same-provider" },
      crossSetup.rpcCtx,
    )
    const listedSame = await crossSetup.rpcReg.handlers["providers.list"]!(
      { scope: { kind: "project", directory: crossSetup.directory } },
      crossSetup.rpcCtx,
    )
    expect(listedSame).toMatchObject({
      providers: expect.arrayContaining([expect.objectContaining({ harnessId: "antigravity", bridgeMode: "same-provider" })]),
    })

    const sameParts = await crossSetup.runAgyTurn("ses_vj6_same_only")
    expect(errorText(sameParts)).toBe("")
    expect(sameParts.some((part) => part.type === "tool-call")).toBe(false)
    const sameText = sameParts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
    expect(sameText).toContain("target-outside-grant")
    expect(subagentCalls).toEqual([])

    // Toggle back to true ("all") via RPC -> cross-harness devin/swe-2-high is admitted again on the same running plugin instance.
    await crossSetup.rpcReg.handlers["providers.setBridgeMode"]!(
      { scope: { kind: "project", directory: crossSetup.directory }, harnessId: "antigravity", bridge: true },
      crossSetup.rpcCtx,
    )
    const reopenedParts = await crossSetup.runAgyTurn("ses_vj6_reopened")
    expect(errorText(reopenedParts)).toBe("")
    const reopenedCall = reopenedParts.find((part) => part.type === "tool-call" && part.toolName === "subagent")
    expect(reopenedCall).toBeDefined()
    if (reopenedCall?.type !== "tool-call") return
    expect(JSON.parse(reopenedCall.input)).toMatchObject({ agent: "general", model: "devin/swe-2-high", prompt: "check toggle" })
  })

  test("model-less general subagent inherits parent.model with #variant-normalized 'inherited-parent-model' provenance and narrowed permissions, while invalid parent fails closed", async () => {
    const parentID = "ses_vj6_inherit_parent"
    const childID = "ses_vj6_inherit_child"
    const defaultVariantParentID = "ses_vj6_default_parent"
    const defaultVariantChildID = "ses_vj6_default_child"

    const sessionRows = new Map<string, Record<string, unknown>>([
      [
        parentID,
        {
          id: parentID,
          agent: "build",
          model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" },
          permissions: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "deny" },
          ],
        },
      ],
      [
        childID,
        {
          id: childID,
          parentID,
          agent: "general",
          model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" },
        },
      ],
      [
        defaultVariantParentID,
        {
          id: defaultVariantParentID,
          agent: "build",
          model: { providerID: "antigravity", id: "gemini-4-neon", variant: "default" },
          permissions: [],
        },
      ],
      [
        defaultVariantChildID,
        {
          id: defaultVariantChildID,
          parentID: defaultVariantParentID,
          agent: "general",
          model: { providerID: "antigravity", id: "gemini-4-neon" },
        },
      ],
      [
        "ses_bad_model_parent",
        { id: "ses_bad_model_parent", model: { providerID: "", id: "bad" } },
      ],
      [
        "ses_historical_parent",
        { id: "ses_historical_parent", model: { providerID: "antigravity-native", id: "nd-delegate" } },
      ],
    ])
    const createdSessions: Array<Record<string, unknown>> = []

    const host = pluginHostDouble({
      storage: hostStorage(),
      agentGet: async ({ agentID }) => {
        if (agentID === "build") {
          return { data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }
        }
        if (agentID === "general") {
          return { data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } }
        }
        return { data: undefined }
      },
    })
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      const row = sessionRows.get(sessionID)
      if (row === undefined) throw new Error(`Session not found: ${sessionID}`)
      return row
    })
    Reflect.set(host.context.session, "create", async (input: Record<string, unknown>) => {
      createdSessions.push(input)
      return input
    })

    const reg = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "test-vj6",
      profile: antigravityProfile,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    cleanups.push(async () => {
      await reg.driver.close()
      for (const d of reg.disposables) await d.dispose()
    })

    // 1. foreignChildren.create inherits parent.model + narrows child permissions (`shell: * deny`).
    await reg.foreignChildren.create({
      id: childID,
      parentID,
      agent: "general",
      title: "general child",
    })
    expect(createdSessions).toHaveLength(1)
    expect(createdSessions[0]?.["model"]).toEqual({ providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" })
    expect(createdSessions[0]?.["permissions"]).toEqual([{ action: "shell", resource: "*", effect: "deny" }])

    // 2. Selection provenance records `"inherited-parent-model"` for model-less `general` subagent (both `#xhigh` and `#default` normalized).
    const beforeHook = host.sessionHooks.length > 0
      ? undefined
      : undefined
    void beforeHook
    const toolBeforeHook = Reflect.get(host.context, "tool")
    void toolBeforeHook
    const contextHook = host.sessionHooks.find(
      (hook) => hook.name === "context" && isRecord(hook.options) && hook.options["providerID"] === "antigravity",
    )
    expect(contextHook).toBeDefined()

    // Drive execute.before -> subagent.progress -> child context hook for `#xhigh`.
    const { hostDoubleCalls } = await import("../support/plugin-host")
    const executeBeforeHooks = hostDoubleCalls(host.context).hooks.filter(
      (hook) => hook.surface === "tool" && hook.name === "execute.before",
    )
    for (const hook of executeBeforeHooks) {
      await hook.callback({
        tool: "subagent",
        input: { agent: "general", description: "inherit", prompt: "c1" },
        sessionID: parentID,
        agent: "build",
        id: "call_inherit_1",
      })
    }
    reg.observeSelectionEvent({
      type: "session.tool.progress",
      data: {
        id: "call_inherit_1",
        sessionID: parentID,
        metadata: { sessionID: childID },
      },
    })
    const optsXhigh: Record<string, unknown> = {}
    await contextHook!.callback({
      sessionID: childID,
      agent: "general",
      model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" },
      system: [],
      messages: [{ id: "msg_1", role: "user", content: [{ type: "text", text: "c1" }] }],
      options: optsXhigh,
    })
    const stampXhigh = decodeNativeSelectionStamp(optsXhigh[NATIVE_SELECTION_KEY])
    expect(stampXhigh.kind).toBe("ok")
    if (stampXhigh.kind === "ok") {
      expect(stampXhigh.stamp.origin).toBe("inherited-parent-model")
      expect(stampXhigh.stamp.resolved).toBe("antigravity/gemini-4-neon#xhigh")
    }

    // Also verify `#default` parent variant normalizes identically to bare model ref (`antigravity/gemini-4-neon`).
    for (const hook of executeBeforeHooks) {
      await hook.callback({
        tool: "subagent",
        input: { agent: "general", description: "inherit default", prompt: "c2" },
        sessionID: defaultVariantParentID,
        agent: "build",
        id: "call_inherit_2",
      })
    }
    reg.observeSelectionEvent({
      type: "session.tool.progress",
      data: {
        id: "call_inherit_2",
        sessionID: defaultVariantParentID,
        metadata: { sessionID: defaultVariantChildID },
      },
    })
    const optsDefault: Record<string, unknown> = {}
    await contextHook!.callback({
      sessionID: defaultVariantChildID,
      agent: "general",
      model: { providerID: "antigravity", id: "gemini-4-neon" },
      system: [],
      messages: [{ id: "msg_2", role: "user", content: [{ type: "text", text: "c2" }] }],
      options: optsDefault,
    })
    const stampDefault = decodeNativeSelectionStamp(optsDefault[NATIVE_SELECTION_KEY])
    expect(stampDefault.kind).toBe("ok")
    if (stampDefault.kind === "ok") {
      expect(stampDefault.stamp.origin).toBe("inherited-parent-model")
      expect(stampDefault.stamp.resolved).toBe("antigravity/gemini-4-neon")
    }

    // 3. foreignChildren.create fails closed when parent read/model is invalid.
    await expect(
      reg.foreignChildren.create({ id: "ses_fail_missing", parentID: "ses_does_not_exist", agent: "general" }),
    ).rejects.toThrow(/parent session ses_does_not_exist unavailable/)
    await expect(
      reg.foreignChildren.create({ id: "ses_fail_malformed", parentID: "ses_bad_model_parent", agent: "general" }),
    ).rejects.toThrow(/absent or malformed model/)
    await expect(
      reg.foreignChildren.create({ id: "ses_fail_historical", parentID: "ses_historical_parent", agent: "general" }),
    ).rejects.toThrow(/retired historical provider/)

    // Confirm devinProfile default bridge is also true in setup.
    expect(resolveOptionsBridgeMode(parseSetupOptions({}), devinProfile.id)).toBe(true)
  })
})
