// Wave 4A (ADR-015): `Esc` batch cancel must release foreground MCP calls
// without closing the loopback bridge, and a foreground builtin `subagent`
// call must settle from the child session it launched instead of returning
// OpenCode 2.4.5's placeholder `running`.
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createOpenCodeSubagentPort } from "../src/delegation/subagent-port"
import { devinProfile } from "../src/harness-profile"
import type { NativeRoleScope } from "../src/core/permission-policy"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  type NativeDelegationStore,
  type OpenCodeSubagentCallResult,
  type OpenCodeSubagentPort,
  type OpenHarnessSession,
} from "../src/opencode/provider-adapter"
import { startSessionMcpBridge } from "../src/opencode/mcp-bridge/server"
import { cancelSessionMcpBridgeInFlight } from "../src/opencode/runtime/mcp-bridge-session"
import { ProviderRuntime } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const scratchDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "hmoc-wave4a-"))
  dirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore => {
  const map = new Map<string, unknown>()
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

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

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const allowAllScope = (agent = "build"): NativeRoleScope => ({
  kind: "resolved",
  agent,
  rules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
  complete: true,
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const rpcResultText = (body: unknown): string => {
  if (!isRecord(body) || !isRecord(body["result"])) return ""
  const content = body["result"]["content"]
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : []))
    .join("\n")
}

const rpcIsError = (body: unknown): boolean =>
  isRecord(body) && isRecord(body["result"]) && body["result"]["isError"] === true

const deferred = <T,>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const makeDevinModelConfig = () => ({
  canonical: [
    { configId: "mode", name: "Session Mode", category: "mode", type: "select" as const, currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }] },
    { configId: "model", name: "Model", category: "model", type: "select" as const, currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "SWE-2 High" }] },
  ],
  wire: [
    { id: "mode", name: "Session Mode", category: "mode", type: "select" as const, currentValue: "accept-edits", options: [{ value: "accept-edits", name: "Accept Edits" }] },
    { id: "model", name: "Model", category: "model", type: "select" as const, currentValue: "swe-2-high", options: [{ value: "swe-2-high", name: "SWE-2 High" }] },
  ],
})

const postMcpJsonRpc = async (
  url: string,
  method: string,
  params: Record<string, unknown>,
  token: string,
  id: number | string = 1,
): Promise<{ readonly status: number; readonly body: unknown }> => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  })
  const text = await res.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: res.status, body }
}

const extractHttpMcpEndpoint = (
  mcpServers: unknown,
): { readonly url: string; readonly token: string } | undefined => {
  if (!Array.isArray(mcpServers)) return undefined
  for (const raw of mcpServers) {
    if (!isRecord(raw) || raw["type"] !== "http" || typeof raw["url"] !== "string") continue
    const headers = raw["headers"]
    if (!Array.isArray(headers)) continue
    for (const header of headers) {
      if (!isRecord(header)) continue
      const name = typeof header["name"] === "string" ? header["name"].toLowerCase() : ""
      const value = header["value"]
      if (name === "authorization" && typeof value === "string" && value.startsWith("Bearer ")) {
        return { url: raw["url"], token: value.slice("Bearer ".length) }
      }
    }
  }
  return undefined
}

const hangingForeground = async (
  signal: AbortSignal,
): Promise<{ readonly sessionID: string; readonly status: "completed"; readonly output: string }> => {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("parent turn cancelled")
  await new Promise<never>((_, reject) => {
    signal.addEventListener(
      "abort",
      () => reject(signal.reason instanceof Error ? signal.reason : new Error("parent turn cancelled")),
      { once: true },
    )
  })
  return { sessionID: "ses_unreachable", status: "completed", output: "unreachable" }
}

const mcpEndpointOf = (
  captured: { readonly url: string; readonly token: string } | undefined,
): { readonly url: string; readonly token: string } => {
  if (captured === undefined) throw new Error("session/new carried no HTTP MCP endpoint")
  return captured
}

describe("Wave 4A: Esc batch cancel over the loopback MCP bridge", () => {
  test("Esc releases an in-flight foreground opencode_subagent call before the host cancel round-trip and keeps the bridge usable", async () => {
    const cwd = scratchDir()
    const foreignSid = "devin-wave4a-esc-1"
    let capturedEndpoint: { readonly url: string; readonly token: string } | undefined
    const turnStarted = deferred<void>()
    const turnHold = deferred<void>()
    const cancelHold = deferred<void>()
    const fgEntered = deferred<void>()
    let inFlightCalls = 0
    let foregroundCalls = 0
    let cancelCalls = 0
    let cancelCompleted = false

    const subagentPort: OpenCodeSubagentPort = {
      listAgents: async () => [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }],
      executeSubagent: async (input, signal) => {
        inFlightCalls += 1
        if (input.background === false) {
          foregroundCalls += 1
          if (foregroundCalls === 1) {
            fgEntered.resolve()
            return hangingForeground(signal)
          }
          return { sessionID: "ses_foreground_settled", status: "completed", output: "done" }
        }
        return { sessionID: "ses_mcp_bg", status: "running", output: "running:ses_mcp_bg" }
      },
    }

    const openSession: OpenHarnessSession = async (input) => {
      const cfg = makeDevinModelConfig()
      return ({
      alive: true,
      provenance: {
        path: "/devin",
        version: "3000.16.16",
        identity: { path: "/devin", realpath: "/devin", sha256: "2".repeat(64), dependencies: [] },
      },
      capabilities: {
        initialized: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true },
      },
      client: {
        newSession: async (req, sessionInput) => {
          capturedEndpoint = extractHttpMcpEndpoint(sessionInput?.mcpServers ?? req.mcpServers)
          return {
            sessionId: foreignSid,
            configOptions: cfg.canonical,
            observation: { configOptions: cfg.wire, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } },
          }
        },
        resumeSession: async () => ({ configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }),
        setConfigOption: async () => cfg.canonical,
        prompt: async () => ({ kind: "dispatched" as const }),
        nextUpdate: async () => {
          throw new Error("unused")
        },
        settleTurn: async () => {
          turnStarted.resolve()
          await turnHold.promise
          return { state: "idle" as const, stopReason: "cancelled", observation: { text: "", thoughts: "" } }
        },
        cancelSession: async () => {
          // Hold the foreign cancel so the assertion proves the foreground
          // release happened before this round-trip, not because of it.
          cancelCalls += 1
          await cancelHold.promise
          cancelCompleted = true
          turnHold.resolve()
        },
        close: async () => {},
      },
      close: async () => {},
    })
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession,
      bridge: true,
      subagentPort,
      roleScope: async ({ agentID }) => allowAllScope(agentID),
      sessionParentage: rootParentage,
      foreignChildren: {
        create: async (input) => ({ id: input.id, parentID: input.parentID, agent: input.agent, metadata: input.metadata }),
        prompt: async (input) => ({ id: input.id ?? "msg_seed" }),
      },
    })
    cleanups.push(() => driver.close())

    const parentSessionID = "ses_wave4a_esc_parent"

    const abort = new AbortController()
    const seq = simulatedNativeIds(devinProfile.provider)
    const streamRes = await driver.doStream(
      seq.call(
        {
          prompt: [userMsg("release the foreground child")],
          headers: {
            "x-opencode-session-id": parentSessionID,
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
          },
          abortSignal: abort.signal,
        },
        { role: { agent: "build", system: "" } },
      ),
    )
    const parentParts = collect(streamRes.stream)
    await turnStarted.promise
    const endpoint = mcpEndpointOf(capturedEndpoint)

    const foreground = postMcpJsonRpc(
      endpoint.url,
      "tools/call",
      { name: "opencode_subagent", arguments: { agent: "general", description: "fg", prompt: "wait in fg", background: false } },
      endpoint.token,
      11,
    )
    await fgEntered.promise
    expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(true)
    expect(inFlightCalls).toBe(1)

    abort.abort(new Error("esc-batch-abort"))

    const settled = await Promise.race([
      foreground.then((response) => ({ kind: "settled" as const, response })),
      Bun.sleep(1_000).then(() => ({ kind: "timeout" as const })),
    ])
    expect(settled.kind).toBe("settled")
    if (settled.kind !== "settled") return
    expect(settled.response.status).toBe(200)
    expect(isRecord(settled.response.body)).toBe(true)
    expect(rpcIsError(settled.response.body)).toBe(true)
    expect(rpcResultText(settled.response.body)).toContain("Delegation failed:")
    expect(cancelCalls).toBe(1)
    expect(cancelCompleted).toBe(false)
    expect(driver.hasActiveForegroundSubagents?.(parentSessionID)).toBe(false)

    cancelHold.resolve()
    await parentParts

    // The same endpoint still advertises and serves the tool: Esc cancels the
    // call, never the listener or its keep-alive sockets.
    const listed = await postMcpJsonRpc(endpoint.url, "tools/list", {}, endpoint.token, 12)
    expect(listed.status).toBe(200)
    const secondCall = await postMcpJsonRpc(
      endpoint.url,
      "tools/call",
      { name: "opencode_subagent", arguments: { agent: "general", description: "fg", prompt: "finish", background: false } },
      endpoint.token,
      13,
    )
    expect(secondCall.status).toBe(200)
    expect(rpcIsError(secondCall.body)).toBe(false)
  })

  test("a host stream cancel releases in-flight foreground MCP calls before awaiting the foreign session/cancel", async () => {
    const cwd = scratchDir()
    const foreignSid = "devin-wave4a-cancel-1"
    let capturedEndpoint: { readonly url: string; readonly token: string } | undefined
    const turnStarted = deferred<void>()
    const turnHold = deferred<void>()
    const cancelHold = deferred<void>()
    const fgEntered = deferred<void>()

    const subagentPort: OpenCodeSubagentPort = {
      listAgents: async () => [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }],
      executeSubagent: async (input, signal) => {
        if (input.background === false) {
          fgEntered.resolve()
          return hangingForeground(signal)
        }
        return { sessionID: "ses_mcp_bg", status: "running", output: "running:ses_mcp_bg" }
      },
    }

    const openSession: OpenHarnessSession = async (input) => {
      const cfg = makeDevinModelConfig()
      return ({
      alive: true,
      provenance: {
        path: "/devin",
        version: "3000.16.16",
        identity: { path: "/devin", realpath: "/devin", sha256: "2".repeat(64), dependencies: [] },
      },
      capabilities: {
        initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true },
      },
      client: {
        newSession: async (req, sessionInput) => {
          capturedEndpoint = extractHttpMcpEndpoint(sessionInput?.mcpServers ?? req.mcpServers)
          return {
            sessionId: foreignSid,
            configOptions: cfg.canonical,
            observation: { configOptions: cfg.wire, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } },
          }
        },
        resumeSession: async () => ({ configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }),
        setConfigOption: async () => cfg.canonical,
        prompt: async () => ({ kind: "dispatched" as const }),
        nextUpdate: async () => {
          throw new Error("unused")
        },
        settleTurn: async () => {
          turnStarted.resolve()
          await turnHold.promise
          return { state: "idle" as const, stopReason: "cancelled", observation: { text: "", thoughts: "" } }
        },
        cancelSession: async () => {
          await cancelHold.promise
          turnHold.resolve()
        },
        close: async () => {},
      },
      close: async () => {},
    })
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession,
      bridge: true,
      subagentPort,
      roleScope: async ({ agentID }) => allowAllScope(agentID),
      sessionParentage: rootParentage,
      foreignChildren: {
        create: async (input) => ({ id: input.id, parentID: input.parentID, agent: input.agent, metadata: input.metadata }),
        prompt: async (input) => ({ id: input.id ?? "msg_seed" }),
      },
    })
    cleanups.push(() => driver.close())

    const parentSessionID = "ses_wave4a_cancel_parent"

    const seq = simulatedNativeIds(devinProfile.provider)
    const streamRes = await driver.doStream(
      seq.call(
        {
          prompt: [userMsg("cancel the foreground child")],
          headers: {
            "x-opencode-session-id": parentSessionID,
            [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
          },
        },
        { role: { agent: "build", system: "" } },
      ),
    )
    const reader = streamRes.stream.getReader()
    await turnStarted.promise
    const endpoint = mcpEndpointOf(capturedEndpoint)

    const foreground = postMcpJsonRpc(
      endpoint.url,
      "tools/call",
      { name: "opencode_subagent", arguments: { agent: "general", description: "fg", prompt: "wait in fg", background: false } },
      endpoint.token,
      21,
    )
    await fgEntered.promise

    const cancelled = reader.cancel()
    const settled = await Promise.race([
      foreground.then((response) => ({ kind: "settled" as const, response })),
      Bun.sleep(1_000).then(() => ({ kind: "timeout" as const })),
    ])
    expect(settled.kind).toBe("settled")
    if (settled.kind === "settled") {
      expect(settled.response.status).toBe(200)
      expect(rpcIsError(settled.response.body)).toBe(true)
      expect(rpcResultText(settled.response.body)).toContain("Delegation failed:")
      expect(isRecord(settled.response.body)).toBe(true)
    }

    cancelHold.resolve()
    await cancelled

    const listed = await postMcpJsonRpc(endpoint.url, "tools/list", {}, endpoint.token, 22)
    expect(listed.status).toBe(200)
    expect(isRecord(listed.body) && isRecord(listed.body["result"])).toBe(true)
  })

  test("startSessionMcpBridge.cancelInFlight aborts each in-flight call once and keeps serving the endpoint", async () => {
    const entered = deferred<void>()
    const signals: AbortSignal[] = []
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_wave4a_unit_parent",
      harnessProviderID: devinProfile.provider,
      internalAgent: devinProfile.internalAgent,
      resolveBridge: () => true,
      subagentPort: {
        listAgents: async () => [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }],
        executeSubagent: async (_input, signal) => {
          signals.push(signal)
          entered.resolve()
          return hangingForeground(signal)
        },
      },
    })
    cleanups.push(() => bridge.close())

    const inFlight = postMcpJsonRpc(
      bridge.url,
      "tools/call",
      { name: "opencode_subagent", arguments: { agent: "general", description: "fg", prompt: "wait", background: false } },
      bridge.token,
      31,
    )
    await entered.promise
    expect(bridge.hasActiveForegroundCalls?.()).toBe(true)

    bridge.cancelInFlight?.(new Error("esc-batch-abort"))
    // A second pass is a no-op: an aborted controller is not re-aborted.
    bridge.cancelInFlight?.(new Error("esc-batch-abort-again"))

    const settled = await inFlight
    expect(settled.status).toBe(200)
    expect(rpcResultText(settled.body)).toContain("esc-batch-abort")
    expect(signals[0]?.aborted).toBe(true)
    expect(bridge.hasActiveForegroundCalls?.()).toBe(false)

    const listed = await postMcpJsonRpc(bridge.url, "tools/list", {}, bridge.token, 32)
    expect(listed.status).toBe(200)
    expect(isRecord(listed.body) && isRecord(listed.body["result"])).toBe(true)
  })

  test("cancelSessionMcpBridgeInFlight cancels the host and its distinct child bridge once and leaves an unrelated bridge running", async () => {
    const cwd = scratchDir()
    const hostEntered = deferred<void>()
    const childEntered = deferred<void>()
    const otherEntered = deferred<void>()
    const runtime = new ProviderRuntime({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      spawnEngine: async () => {
        throw new Error("unused")
      },
      bridge: true,
      subagentPort: {
        listAgents: async () => [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }],
        executeSubagent: async (input, signal) => {
          if (input.prompt === "host") {
            hostEntered.resolve()
            return hangingForeground(signal)
          }
          if (input.prompt === "child") {
            childEntered.resolve()
            return hangingForeground(signal)
          }
          otherEntered.resolve()
          return hangingForeground(signal)
        },
      },
    })
    cleanups.push(async () => {
      for (const bridge of runtime.mcpBridges.values()) await bridge.close().catch(() => {})
      runtime.mcpBridges.clear()
    })

    const openBridge = async (bridgeKey: string) => {
      const bridge = await startSessionMcpBridge({
        parentSessionID: bridgeKey,
        harnessProviderID: devinProfile.provider,
        internalAgent: devinProfile.internalAgent,
        resolveBridge: () => true,
        subagentPort: runtime.options.subagentPort ?? { listAgents: async () => [], executeSubagent: async () => ({ sessionID: "", status: "error" as const, output: "" }) },
      })
      runtime.mcpBridges.set(bridgeKey, bridge)
      return bridge
    }
    const host = await openBridge("ses_wave4a_host")
    const child = await openBridge("ses_wave4a_child")
    const other = await openBridge("ses_wave4a_other")

    const call = (endpoint: typeof host, prompt: string, id: number) =>
      postMcpJsonRpc(
        endpoint.url,
        "tools/call",
        { name: "opencode_subagent", arguments: { agent: "general", description: prompt, prompt, background: false } },
        endpoint.token,
        id,
      )
    const hostCall = call(host, "host", 41)
    const childCall = call(child, "child", 42)
    const otherCall = call(other, "other", 43)
    await Promise.all([hostEntered.promise, childEntered.promise, otherEntered.promise])

    cancelSessionMcpBridgeInFlight(runtime, "ses_wave4a_host", "ses_wave4a_child", new Error("esc-batch-abort"))
    expect((await hostCall).status).toBe(200)
    expect((await childCall).status).toBe(200)
    expect(host.hasActiveForegroundCalls?.()).toBe(false)
    expect(child.hasActiveForegroundCalls?.()).toBe(false)
    expect(other.hasActiveForegroundCalls?.()).toBe(true)

    // Unknown keys are a no-op and a second pass over cancelled bridges is safe.
    cancelSessionMcpBridgeInFlight(runtime, "ses_missing_host", "ses_missing_child")
    cancelSessionMcpBridgeInFlight(runtime, "ses_wave4a_host", "ses_wave4a_child")

    other.cancelInFlight?.(new Error("esc-batch-abort"))
    expect((await otherCall).status).toBe(200)
    expect(other.hasActiveForegroundCalls?.()).toBe(false)
  })

  test("a foreground builtin subagent call settles from the child it launched, and Esc cancels it without waiting", async () => {
    const cwd = scratchDir()
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const launched = deferred<string>()
    const interrupts: string[] = []
    let observedToolInput: unknown

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      agent: "build",
      ...(sessionID === "ses_foreground_child" ? { outcome: "succeeded" } : {}),
    }))
    let waitCalls = 0
    const cancelWaitEntered = deferred<void>()
    Reflect.set(
      host.context.session,
      "wait",
      async (
        { sessionID }: { readonly sessionID: string },
        options?: { readonly signal?: AbortSignal },
      ) => {
        waitCalls += 1
        if (waitCalls === 1) {
          launched.resolve(sessionID)
          return
        }
        cancelWaitEntered.resolve()
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted === true) return resolve()
          options?.signal?.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    )
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupts.push(sessionID)
    })
    Reflect.set(
      host.context.tool,
      "list",
      async (): Promise<readonly unknown[]> => [
        {
          name: "subagent",
          execute: async (input: unknown) => {
            observedToolInput = input
            return { output: { status: "running", sessionID: "ses_foreground_child", output: "running" } }
          },
        },
      ],
    )

    const port = createOpenCodeSubagentPort(host.context)
    const foreground = await port.executeSubagent(
      {
        parentSessionID: "ses_wave4a_parent",
        agent: "general",
        description: "foreground",
        prompt: "finish the child",
        background: false,
      },
      new AbortController().signal,
    )
    const waitedFor = await launched.promise
    expect(waitedFor).toBe("ses_foreground_child")
    expect(isRecord(observedToolInput) ? observedToolInput["background"] : undefined).toBe(false)
    expect(foreground).toEqual({
      sessionID: "ses_foreground_child",
      status: "completed",
      output: "Subagent completed without a text response.",
    })

    const background = await port.executeSubagent(
      {
        parentSessionID: "ses_wave4a_parent",
        agent: "general",
        description: "background",
        prompt: "leave it running",
        background: true,
      },
      new AbortController().signal,
    )
    expect(background.status).toBe("running")

    const esc = new AbortController()
    const cancelledPromise = port.executeSubagent(
      {
        parentSessionID: "ses_wave4a_parent",
        agent: "general",
        description: "foreground",
        prompt: "cancel me",
        background: false,
      },
      esc.signal,
    )
    await cancelWaitEntered.promise
    esc.abort(new Error("esc-cancel"))
    const cancelled = await cancelledPromise
    expect(cancelled.status).toBe("error")
    expect(cancelled.output).toBe("Subagent cancelled (sessionID: ses_foreground_child)")
    expect(interrupts).toEqual(["ses_foreground_child"])
  })

  test("a live abort while session.wait is pending forwards the signal, interrupts the child, and settles cancelled", async () => {
    const cwd = scratchDir()
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const waitEntered = deferred<void>()
    const interrupts: string[] = []
    let forwardedSignal: AbortSignal | undefined
    let executions = 0

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      agent: "build",
    }))
    Reflect.set(
      host.context.session,
      "wait",
      async (
        _input: { readonly sessionID: string },
        options?: { readonly signal?: AbortSignal },
      ) => {
        forwardedSignal = options?.signal
        waitEntered.resolve()
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted === true) return resolve()
          options?.signal?.addEventListener("abort", () => resolve(), { once: true })
        })
      },
    )
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupts.push(sessionID)
    })
    Reflect.set(
      host.context.tool,
      "list",
      async (): Promise<readonly unknown[]> => [
        {
          name: "subagent",
          execute: async () => {
            executions += 1
            return { output: { status: "running", sessionID: "ses_mid_wait_child", output: "running" } }
          },
        },
      ],
    )

    const port = createOpenCodeSubagentPort(host.context)
    const abort = new AbortController()
    const pending = port.executeSubagent(
      {
        parentSessionID: "ses_wave4a_parent",
        agent: "general",
        description: "foreground",
        prompt: "wait in the child",
        background: false,
      },
      abort.signal,
    )
    await waitEntered.promise
    expect(forwardedSignal?.aborted).toBe(false)
    abort.abort(new Error("esc-mid-wait"))

    expect(await pending).toEqual({
      sessionID: "ses_mid_wait_child",
      status: "error",
      output: "Subagent cancelled (sessionID: ses_mid_wait_child)",
    })
    expect(interrupts).toEqual(["ses_mid_wait_child"])
    expect(executions).toBe(1)
  })

  test("a pre-aborted delegation signal refuses before the builtin subagent tool runs", async () => {
    const cwd = scratchDir()
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    let executions = 0
    Reflect.set(
      host.context.tool,
      "list",
      async (): Promise<readonly unknown[]> => [
        {
          name: "subagent",
          execute: async () => {
            executions += 1
            return { output: { status: "running", sessionID: "ses_never_started", output: "running" } }
          },
        },
      ],
    )

    const port = createOpenCodeSubagentPort(host.context)
    const abort = new AbortController()
    abort.abort(new Error("already-cancelled"))
    const result = await port.executeSubagent(
      {
        parentSessionID: "ses_wave4a_parent",
        agent: "general",
        description: "foreground",
        prompt: "never runs",
        background: false,
      },
      abort.signal,
    )
    expect(result).toEqual({ status: "error", output: "Delegation aborted before execution." })
    expect(executions).toBe(0)
  })

  test("foreground builtin outcomes map from the OpenCode 2.4.5 child row and fail closed when unreadable", async () => {
    const cwd = scratchDir()
    const run = async (options: {
      readonly row: Record<string, unknown> | undefined | "throw"
      readonly sessionGet?: boolean
      readonly waitThrows?: boolean
    }) => {
      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      if (options.sessionGet !== false) {
        Reflect.set(host.context.session, "get", async () => {
          if (options.row === "throw") throw new Error("session.get exploded")
          return options.row
        })
      } else {
        Reflect.deleteProperty(host.context.session, "get")
      }
      Reflect.set(host.context.session, "wait", async () => {
        if (options.waitThrows === true) throw new Error("session.wait exploded")
        return {}
      })
      Reflect.set(
        host.context.tool,
        "list",
        async (): Promise<readonly unknown[]> => [
          {
            name: "subagent",
            execute: async () => ({ output: { status: "running", sessionID: "ses_outcome_child", output: "running" } }),
          },
        ],
      )
      return createOpenCodeSubagentPort(host.context).executeSubagent(
        {
          parentSessionID: "ses_wave4a_parent",
          agent: "general",
          description: "foreground",
          prompt: "finish",
          background: false,
        },
        new AbortController().signal,
      )
    }

    expect(await run({ row: { id: "ses_outcome_child", agent: "build", outcome: "succeeded" } })).toEqual({
      sessionID: "ses_outcome_child",
      status: "completed",
      output: "Subagent completed without a text response.",
    })
    expect(await run({ row: { id: "ses_outcome_child", outcome: "failed" } })).toEqual({
      sessionID: "ses_outcome_child",
      status: "error",
      output: "Subagent failed (sessionID: ses_outcome_child)",
    })
    expect(await run({ row: { id: "ses_outcome_child", outcome: "interrupted" } })).toEqual({
      sessionID: "ses_outcome_child",
      status: "error",
      output: "Subagent cancelled (sessionID: ses_outcome_child)",
    })
    const unreadable: OpenCodeSubagentCallResult = {
      sessionID: "ses_outcome_child",
      status: "error",
      output: "Subagent outcome unreadable after wait (sessionID: ses_outcome_child)",
    }
    expect(await run({ row: undefined })).toEqual(unreadable)
    expect(await run({ row: { id: "ses_outcome_child", agent: "build" } })).toEqual(unreadable)
    expect(await run({ row: "throw" })).toEqual(unreadable)
    await expect(run({ row: { id: "ses_outcome_child", outcome: "succeeded" }, waitThrows: true })).rejects.toThrow(
      "session.wait exploded",
    )
    expect(await run({ row: undefined, sessionGet: false })).toEqual({
      sessionID: "ses_outcome_child",
      status: "completed",
      output: "Subagent completed without a text response.",
    })
  })

  test("a stop preempt batches foreground calls before the wire cancel, while a steer preempt only releases them at bridge close", async () => {
    const cwd = scratchDir()

    const startSession = async (foreignSid: string, seqBase: number) => {
      const turnStarted = deferred<void>()
      const turnHold = deferred<void>()
      const fgEntered = deferred<void>()
      let capturedEndpoint: { readonly url: string; readonly token: string } | undefined
      const subagentPort: OpenCodeSubagentPort = {
        listAgents: async () => [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }],
        executeSubagent: async (input, signal) => {
          if (input.background === false) {
            fgEntered.resolve()
            return hangingForeground(signal)
          }
          return { sessionID: "ses_preempt_bg", status: "running", output: "running:ses_preempt_bg" }
        },
      }
      const openSession: OpenHarnessSession = async () => {
        const cfg = makeDevinModelConfig()
        return {
          alive: true,
          provenance: {
            path: "/devin",
            version: "3000.16.16",
            identity: { path: "/devin", realpath: "/devin", sha256: "2".repeat(64), dependencies: [] },
          },
          capabilities: {
            initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } },
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true },
          },
          client: {
            newSession: async (req, sessionInput) => {
              capturedEndpoint = extractHttpMcpEndpoint(sessionInput?.mcpServers ?? req.mcpServers)
              return {
                sessionId: foreignSid,
                configOptions: cfg.canonical,
                observation: {
                  configOptions: cfg.wire,
                  modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
                },
              }
            },
            resumeSession: async () => ({ configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }),
            setConfigOption: async () => cfg.canonical,
            prompt: async () => ({ kind: "dispatched" as const }),
            nextUpdate: async () => {
              throw new Error("unused")
            },
            settleTurn: async () => {
              turnStarted.resolve()
              await turnHold.promise
              return { state: "idle" as const, stopReason: "cancelled", observation: { text: "", thoughts: "" } }
            },
            cancelSession: async () => {},
            close: async () => {},
          },
          close: async () => {},
        }
      }
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: memoryStore(),
        spawnEngine: async () => {
          throw new Error("unused")
        },
        openSession,
        bridge: true,
        subagentPort,
        roleScope: async ({ agentID }) => allowAllScope(agentID),
        sessionParentage: rootParentage,
        foreignChildren: {
          create: async (input) => ({ id: input.id, parentID: input.parentID, agent: input.agent, metadata: input.metadata }),
          prompt: async (input) => ({ id: input.id ?? "msg_seed" }),
        },
      })
      cleanups.push(() => driver.close())
      const parentSessionID = `ses_wave4a_preempt_${foreignSid}`
      const seq = simulatedNativeIds(devinProfile.provider)
      const streamRes = await driver.doStream(
        seq.call(
          {
            prompt: [userMsg("preempt the foreground call")],
            headers: {
              "x-opencode-session-id": parentSessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const reader = streamRes.stream.getReader()
      await turnStarted.promise
      const endpoint = mcpEndpointOf(capturedEndpoint)
      const foreground = postMcpJsonRpc(
        endpoint.url,
        "tools/call",
        {
          name: "opencode_subagent",
          arguments: { agent: "general", description: "fg", prompt: "hold the foreground call", background: false },
        },
        endpoint.token,
        seqBase,
      )
      await fgEntered.promise
      return {
        driver,
        parentSessionID,
        reader,
        foreground,
        turnHold,
      }
    }

    const stop = await startSession("devin-wave4a-preempt-stop", 31)
    const stopPreempt = stop.driver.preemptTurn?.(stop.parentSessionID)
    const stopSettled = await Promise.race([
      stop.foreground.then((response) => ({ kind: "settled" as const, response })),
      Bun.sleep(1_000).then(() => ({ kind: "timeout" as const })),
    ])
    expect(stopSettled.kind).toBe("settled")
    if (stopSettled.kind === "settled") {
      expect(stopSettled.response.status).toBe(200)
      expect(rpcIsError(stopSettled.response.body)).toBe(true)
      expect(rpcResultText(stopSettled.response.body)).toContain("Delegation failed:")
    }
    stop.turnHold.resolve()
    await stopPreempt
    for (;;) {
      const part = await stop.reader.read()
      if (part.done === true) break
    }

    const steer = await startSession("devin-wave4a-preempt-steer", 32)
    const steerPreempt = steer.driver.preemptTurn?.(steer.parentSessionID, { emitCancelFinish: true })
    await Bun.sleep(25)
    const whileSteering = await Promise.race([
      steer.foreground.then((response) => ({ kind: "settled" as const, response })),
      Bun.sleep(75).then(() => ({ kind: "pending" as const })),
    ])
    expect(whileSteering.kind).toBe("pending")
    expect(steer.driver.hasActiveForegroundSubagents?.(steer.parentSessionID)).toBe(true)

    steer.turnHold.resolve()
    await steerPreempt
    for (;;) {
      const part = await steer.reader.read()
      if (part.done === true) break
    }
    const afterSettle = await Promise.race([
      steer.foreground.then((response) => ({ kind: "settled" as const, response })),
      Bun.sleep(75).then(() => ({ kind: "pending" as const })),
    ])
    expect(afterSettle.kind).toBe("pending")

    await steer.driver.close()
    const afterClose = await Promise.race([
      steer.foreground.then(
        (response) => ({ kind: "settled" as const, response }),
        () => ({ kind: "reset" as const }),
      ),
      Bun.sleep(1_000).then(() => ({ kind: "timeout" as const })),
    ])
    expect(afterClose.kind === "settled" || afterClose.kind === "reset").toBe(true)
    expect(steer.driver.hasActiveForegroundSubagents?.(steer.parentSessionID)).toBe(false)
  })

  test("a cancel whose turn never settles releases foreground calls and records the cancel deadline", async () => {
    const previous = process.env.HMOC_CANCEL_SETTLE_MS
    process.env.HMOC_CANCEL_SETTLE_MS = "100"
    const cwd = scratchDir()
    const journal: Array<Record<string, unknown>> = []
    const turnStarted = deferred<void>()
    const turnHold = deferred<void>()
    const fgEntered = deferred<void>()
    let capturedEndpoint: { readonly url: string; readonly token: string } | undefined
    const subagentPort: OpenCodeSubagentPort = {
      listAgents: async () => [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }],
      executeSubagent: async (input, signal) => {
        if (input.background === false) {
          fgEntered.resolve()
          return hangingForeground(signal)
        }
        return { sessionID: "ses_deadline_bg", status: "running", output: "running:ses_deadline_bg" }
      },
    }
    const openSession: OpenHarnessSession = async () => {
      const cfg = makeDevinModelConfig()
      return {
        alive: true,
        provenance: {
          path: "/devin",
          version: "3000.16.16",
          identity: { path: "/devin", realpath: "/devin", sha256: "2".repeat(64), dependencies: [] },
        },
        capabilities: {
          initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } },
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, plan: true },
        },
        client: {
          newSession: async (req, sessionInput) => {
            capturedEndpoint = extractHttpMcpEndpoint(sessionInput?.mcpServers ?? req.mcpServers)
            return {
              sessionId: "devin-wave4a-deadline-1",
              configOptions: cfg.canonical,
              observation: {
                configOptions: cfg.wire,
                modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
              },
            }
          },
          resumeSession: async () => ({ configOptions: cfg.canonical, observation: { configOptions: cfg.wire } }),
          setConfigOption: async () => cfg.canonical,
          prompt: async () => ({ kind: "dispatched" as const }),
          nextUpdate: async () => {
            throw new Error("unused")
          },
          settleTurn: async () => {
            turnStarted.resolve()
            await turnHold.promise
            return { state: "idle" as const, stopReason: "cancelled", observation: { text: "", thoughts: "" } }
          },
          cancelSession: async () => {},
          close: async () => {},
        },
        close: async () => {},
      }
    }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      spawnEngine: async () => {
        throw new Error("unused")
      },
      openSession,
      bridge: true,
      subagentPort,
      roleScope: async ({ agentID }) => allowAllScope(agentID),
      sessionParentage: rootParentage,
      bridgeJournal: (event) => {
        journal.push(event)
      },
      foreignChildren: {
        create: async (input) => ({ id: input.id, parentID: input.parentID, agent: input.agent, metadata: input.metadata }),
        prompt: async (input) => ({ id: input.id ?? "msg_seed" }),
      },
    })
    cleanups.push(() => driver.close())
    try {
      const parentSessionID = "ses_wave4a_deadline_parent"
      const seq = simulatedNativeIds(devinProfile.provider)
      const streamRes = await driver.doStream(
        seq.call(
          {
            prompt: [userMsg("cancel past the deadline")],
            headers: {
              "x-opencode-session-id": parentSessionID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
              [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
            },
          },
          { role: { agent: "build", system: "" } },
        ),
      )
      const reader = streamRes.stream.getReader()
      await turnStarted.promise
      const endpoint = mcpEndpointOf(capturedEndpoint)
      const foreground = postMcpJsonRpc(
        endpoint.url,
        "tools/call",
        {
          name: "opencode_subagent",
          arguments: { agent: "general", description: "fg", prompt: "stuck behind a hung turn", background: false },
        },
        endpoint.token,
        33,
      )
      await fgEntered.promise

      await reader.cancel()
      const settled = await Promise.race([
        foreground.then((response) => ({ kind: "settled" as const, response })),
        Bun.sleep(1_000).then(() => ({ kind: "timeout" as const })),
      ])
      expect(settled.kind).toBe("settled")
      if (settled.kind === "settled") expect(rpcIsError(settled.response.body)).toBe(true)
      const timeout = journal.find((event) => event["event"] === "session-cancel-timeout")
      expect(timeout?.["deadlineMs"]).toBe(100)
      turnHold.resolve()
      await Bun.sleep(25)
    } finally {
      turnHold.resolve()
      if (previous === undefined) delete process.env.HMOC_CANCEL_SETTLE_MS
      else process.env.HMOC_CANCEL_SETTLE_MS = previous
    }
  })
})
