import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createOpenCodeSubagentPort } from "../src/delegation/subagent-port"
import { dispatchCellFor, dispatchLocationKey } from "../src/delegation/dispatch-cell"
import { devinProfile, githubCopilotProfile } from "../src/harness-profile"
import { createForeignPermissionMediator, foreignAskRegistryFor, FOREIGN_ASK_TOKEN_META } from "../src/opencode/foreign-permission"
import { createHostPermissionBridge, HMOC_GATE_ID_META } from "../src/opencode/host-permission"
import { startSessionMcpBridge } from "../src/opencode/mcp-bridge/server"
import {
  createNativeDelegationDriver,
  createSessionOwnershipRegistry,
  NATIVE_DELEGATION_KIND_HEADER,
  sessionOwnershipRegistryFor,
} from "../src/opencode/provider-adapter"
import type { NativeDelegationEvents, NativePermissionBridge } from "../src/opencode/provider-types"
import { isSlotBusy } from "../src/opencode/runtime/engine-policy"
import { isDriverIdleForAuthRecycle } from "../src/opencode/runtime/lifecycle"
import { shouldQueueSteer } from "../src/opencode/runtime/session-ownership"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"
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

const scratchDir = (prefix = "hmoc-long-sub-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const postMcp = async (
  url: string,
  token: string,
  body: Record<string, unknown>,
  options?: { readonly accept?: string; readonly signal?: AbortSignal },
): Promise<{ readonly status: number; readonly raw: string; readonly json?: unknown }> => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: options?.accept ?? "application/json",
    },
    body: JSON.stringify(body),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  })
  const raw = await response.text()
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    json = undefined
  }
  return { status: response.status, raw, json }
}

const parseToolJson = (rpcBody: unknown): { readonly isError: boolean; readonly text: string; readonly parsed?: unknown } => {
  if (!isRecord(rpcBody) || !isRecord(rpcBody["result"])) {
    return { isError: true, text: JSON.stringify(rpcBody) }
  }
  const result = rpcBody["result"]
  const content = Array.isArray(result["content"]) ? result["content"] : []
  const text = content
    .flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : []))
    .join("\n")
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  return { isError: result["isError"] === true, text, parsed }
}

describe("MCP opencode-bridge long-running child resilience & cross-snapshot dispatch", () => {
  test("client HTTP socket close during slow pre-response launch does not abort handler signal, while explicit Esc cancelInFlight aborts only in-flight pre-response RPCs", async () => {
    const cwd = scratchDir()
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const childStarted = deferred<void>()
    const finishChild = deferred<void>()
    const interrupts: string[] = []
    let capturedToolSignal: AbortSignal | undefined

    const childRows = new Map<string, Record<string, unknown>>([
      ["ses_parent_1", { id: "ses_parent_1", agent: "ultra", location: { directory: cwd } }],
      ["ses_child_long_1", {
        id: "ses_child_long_1",
        parentID: "ses_parent_1",
        agent: "executor",
        time: { created: Date.now() - 5_000, updated: Date.now() - 1_000 },
        location: { directory: cwd },
      }],
    ])

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => childRows.get(sessionID))
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupts.push(sessionID)
    })
    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false, model: { providerID: "openai", id: "gpt-6.3-astra" } }],
    }))
    Reflect.set(host.context.tool, "list", async () => [
      {
        name: "subagent",
        execute: async (
          _input: Record<string, unknown>,
          context: { readonly signal: AbortSignal; readonly progress: (u: Record<string, unknown>) => Promise<void> },
        ) => {
          capturedToolSignal = context.signal
          context.signal.addEventListener("abort", () => {
            interrupts.push("in_flight_pre_response_abort")
          }, { once: true })
          await context.progress({ sessionID: "ses_child_long_1", status: "running" })
          childStarted.resolve()
          await finishChild.promise
          return { output: { sessionID: "ses_child_long_1", status: "running", output: "running:ses_child_long_1" } }
        },
      },
    ])

    const port = createOpenCodeSubagentPort(host.context)
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_1",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      subagentPort: port,
      resolveBridge: () => "same-provider",
    })
    cleanups.push(() => bridge.close())

    const clientTimeout = new AbortController()
    const callPromise = postMcp(
      bridge.url,
      bridge.token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "executor", prompt: "long task", background: false } },
      },
      { accept: "application/json, text/event-stream", signal: clientTimeout.signal },
    ).catch(() => "client-aborted")

    await childStarted.promise
    clientTimeout.abort(new Error("MCP client 3m0s context deadline exceeded"))
    expect(await callPromise).toBe("client-aborted")
    await Bun.sleep(40)

    expect(capturedToolSignal?.aborted).toBe(false)
    expect(interrupts).toEqual([])

    // Explicit Esc (cancelInFlight) aborts the still-in-flight pre-response RPC handler cleanly.
    bridge.cancelInFlight?.(new Error("user pressed Esc"))
    finishChild.resolve()
    await Bun.sleep(30)
    expect(capturedToolSignal?.aborted).toBe(true)
    expect(interrupts).toEqual(["in_flight_pre_response_abort"])
  })

  test("session-fallback opencode_subagent (including legacy background: false) returns running immediately without calling session.wait or session.interrupt", async () => {
    const cwd = scratchDir()
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    let waitCalled = false
    const interrupts: string[] = []

    Reflect.set(host.context.tool, "list", async () => [])
    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false, model: { providerID: "openai", id: "gpt-6.3-astra" } }],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      parentID: sessionID === "ses_parent_fb" ? undefined : "ses_parent_fb",
      agent: "executor",
      location: { directory: cwd },
    }))
    Reflect.set(host.context.session, "create", async () => ({ id: "ses_fb_long_1" }))
    Reflect.set(host.context.session, "prompt", async () => ({}))
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupts.push(sessionID)
    })
    Reflect.set(host.context.session, "wait", async () => {
      waitCalled = true
    })

    const port = createOpenCodeSubagentPort(host.context)
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_fb",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      subagentPort: port,
      resolveBridge: () => true,
    })
    cleanups.push(() => bridge.close())

    const res = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "executor", prompt: "fallback long task", background: false } },
      })).json,
    )
    expect(res.isError).toBe(false)
    expect(res.parsed).toEqual({
      sessionID: "ses_fb_long_1",
      status: "running",
      output: "running:ses_fb_long_1",
    })
    expect(waitCalled).toBe(false)
    expect(interrupts).toEqual([])
  })

  test("tools/list advertises opencode_subagent + opencode_subagent_cancel, wake-first opencode_subagent returns running immediately, and opencode_subagent_cancel enforces lineage", async () => {
    const cwd = scratchDir()
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const interrupts: string[] = []
    let childInterrupted = false
    const now = Date.now()

    const sessionRows = new Map<string, Record<string, unknown>>([
      ["ses_parent_wait", { id: "ses_parent_wait", agent: "ultra", location: { directory: cwd } }],
      ["ses_unrelated_other", { id: "ses_unrelated_other", parentID: "ses_other_parent", agent: "executor", location: { directory: cwd } }],
      ["ses_child_active", {
        id: "ses_child_active",
        parentID: "ses_parent_wait",
        agent: "executor",
        time: { created: now - 10_000, updated: now - 2_000 },
        location: { directory: cwd },
      }],
    ])

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      const row = sessionRows.get(sessionID)
      if (row === undefined) return undefined
      if (sessionID === "ses_child_active" && childInterrupted) {
        return { ...row, outcome: "interrupted", time: { created: now - 10_000, updated: Date.now(), idle: Date.now() } }
      }
      return row
    })
    Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID !== "ses_child_active") return []
      if (childInterrupted) {
        return [
          { type: "user", text: "run long build", time: { created: now - 10_000 } },
          { type: "idle", outcome: "interrupted", time: { created: Date.now() } },
        ]
      }
      return [
        { type: "user", text: "run long build", time: { created: now - 10_000 } },
        {
          type: "assistant",
          agent: "executor",
          content: [
            { type: "tool", id: "t_shell", name: "shell", state: { status: "running" }, time: { created: now - 8_000, ran: now - 7_000 } },
          ],
          time: { created: now - 9_000 },
        },
      ]
    })
    Reflect.set(host.context.session, "wait", async () => {})
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupts.push(sessionID)
      if (sessionID === "ses_child_active") childInterrupted = true
    })
    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false, model: { providerID: "openai", id: "gpt-6.3-astra" } }],
    }))
    Reflect.set(host.context.tool, "list", async () => [
      {
        name: "subagent",
        execute: async (
          _input: Record<string, unknown>,
          context: { readonly progress: (u: Record<string, unknown>) => Promise<void> },
        ) => {
          await context.progress({ sessionID: "ses_child_active", status: "running" })
          return { output: { sessionID: "ses_child_active", status: "running", output: "running:ses_child_active" } }
        },
      },
    ])

    const port = createOpenCodeSubagentPort(host.context)
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_wait",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      subagentPort: port,
      resolveBridge: () => "same-provider",
      readContinuation: async (sessionID) => {
        const row = sessionRows.get(sessionID)
        if (row === undefined) return { kind: "unreadable" as const, reason: "missing" }
        const parentID = typeof row["parentID"] === "string" ? row["parentID"] : undefined
        const agent = typeof row["agent"] === "string" ? row["agent"] : undefined
        return {
          kind: "identified" as const,
          identity: {
            ...(parentID === undefined ? {} : { parentID }),
            ...(agent === undefined ? {} : { agent }),
          },
        }
      },
    })
    cleanups.push(() => bridge.close())

    // 1. tools/list advertises opencode_subagent first and opencode_subagent_cancel second.
    const listed = await postMcp(bridge.url, bridge.token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    const tools = isRecord(listed.json) && isRecord(listed.json["result"]) && Array.isArray(listed.json["result"]["tools"])
      ? listed.json["result"]["tools"]
      : []
    expect(tools.map((t) => (isRecord(t) ? t["name"] : undefined))).toEqual(["opencode_subagent", "opencode_subagent_cancel"])

    // 2. Legacy background: false call returns immediately as status="running" without interrupting.
    const launchRes = await postMcp(bridge.url, bridge.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "opencode_subagent", arguments: { agent: "executor", prompt: "run long build", background: false } },
    })
    const launch = parseToolJson(launchRes.json)
    expect(launch.isError).toBe(false)
    expect(isRecord(launch.parsed) ? launch.parsed["sessionID"] : undefined).toBe("ses_child_active")
    expect(isRecord(launch.parsed) ? launch.parsed["status"] : undefined).toBe("running")
    expect(interrupts).toEqual([])

    // 3. Lineage refusal: opencode_subagent_cancel rejects non-child sessionIDs cleanly.
    const badLineage = await postMcp(bridge.url, bridge.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_unrelated_other" } },
    })
    expect(parseToolJson(badLineage.json).isError).toBe(true)
    expect(parseToolJson(badLineage.json).text).toContain("continuation-lineage-mismatch")
    expect(interrupts).toEqual([])

    // 4. Explicit opencode_subagent_cancel interrupts the running direct child cleanly.
    const cancelRes = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_child_active" } },
      })).json,
    )
    expect(cancelRes.isError).toBe(false)
    expect(isRecord(cancelRes.parsed) ? cancelRes.parsed["status"] : undefined).toBe("cancelled")
    expect(interrupts).toEqual(["ses_child_active"])
  })

  test("opencode_subagent_cancel supports parallel sessionIDs and interrupts ONLY running children while preserving completed children", async () => {
    const cwd = scratchDir()
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const settled = new Set<string>(["ses_par_a"])
    const interrupts: string[] = []
    const now = Date.now()

    const rows = new Map<string, Record<string, unknown>>([
      ["ses_parent_par", { id: "ses_parent_par", agent: "ultra", location: { directory: cwd } }],
      ["ses_par_a", { id: "ses_par_a", parentID: "ses_parent_par", agent: "executor", time: { created: now - 5_000, updated: now - 1_000 }, location: { directory: cwd } }],
      ["ses_par_b", { id: "ses_par_b", parentID: "ses_parent_par", agent: "researcher", time: { created: now - 5_000, updated: now - 1_000 }, location: { directory: cwd } }],
    ])

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      const row = rows.get(sessionID)
      if (row === undefined) return undefined
      if (interrupts.includes(sessionID)) return { ...row, outcome: "interrupted", time: { created: now - 5_000, updated: Date.now(), idle: Date.now() } }
      if (settled.has(sessionID)) return { ...row, outcome: "succeeded", time: { created: now - 5_000, updated: Date.now(), idle: Date.now() } }
      return row
    })
    Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) => {
      if (interrupts.includes(sessionID)) {
        return [{ type: "user", text: "task" }, { type: "idle", outcome: "interrupted" }]
      }
      if (settled.has(sessionID)) {
        return [
          { type: "user", text: "task" },
          { type: "assistant", content: [{ type: "text", text: `done:${sessionID}` }], time: { created: now, completed: Date.now() } },
          { type: "idle", outcome: "succeeded" },
        ]
      }
      return [
        { type: "user", text: "task" },
        { type: "assistant", content: [{ type: "reasoning", text: "thinking deeply", time: { created: now } }], time: { created: now } },
      ]
    })
    Reflect.set(host.context.session, "wait", async () => {})
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupts.push(sessionID)
    })

    const port = createOpenCodeSubagentPort(host.context)
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_par",
      harnessProviderID: "antigravity",
      internalAgent: "antigravity-delegate",
      subagentPort: port,
      resolveBridge: () => true,
      readContinuation: async (sessionID) => {
        const row = rows.get(sessionID)
        if (row === undefined) return { kind: "unreadable" as const, reason: "missing" }
        const parentID = typeof row["parentID"] === "string" ? row["parentID"] : undefined
        return {
          kind: "identified" as const,
          identity: { ...(parentID === undefined ? {} : { parentID }) },
        }
      },
    })
    cleanups.push(() => bridge.close())

    const cancelOut = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_par_a", "ses_par_b"] } },
      })).json,
    )
    expect(cancelOut.isError).toBe(false)
    expect(isRecord(cancelOut.parsed) ? cancelOut.parsed["status"] : undefined).toBe("cancelled")
    const children = isRecord(cancelOut.parsed) && Array.isArray(cancelOut.parsed["children"]) ? cancelOut.parsed["children"] : []
    expect(children.find((c) => isRecord(c) && c["sessionID"] === "ses_par_a")).toMatchObject({ status: "completed", output: "done:ses_par_a" })
    expect(children.find((c) => isRecord(c) && c["sessionID"] === "ses_par_b")).toMatchObject({ status: "interrupted" })
    expect(interrupts).toEqual(["ses_par_b"])
  })

  test("Streamable HTTP negotiation uses writeSseJson for Accept: text/event-stream and JSON for Accept: application/json, text/event-stream", async () => {
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_progress_parent",
      harnessProviderID: "claude-acp",
      internalAgent: "claude-delegate",
      resolveBridge: () => true,
      subagentPort: {
        listAgents: async () => [{ id: "reviewer", mode: "subagent", hidden: false }],
        executeSubagent: async () => ({ sessionID: "ses_prog_child", status: "running", output: "ok" }),
      },
    })
    cleanups.push(() => bridge.close())

    const sseOnly = await postMcp(
      bridge.url,
      bridge.token,
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "reviewer", prompt: "audit", background: false } },
      },
      { accept: "text/event-stream" },
    )
    expect(sseOnly.status).toBe(200)
    expect(sseOnly.raw).not.toContain(": keepalive")
    expect(sseOnly.raw).toContain("event: message\ndata: ")
    expect(sseOnly.raw).toContain('"id":10')

    const combined = await postMcp(
      bridge.url,
      bridge.token,
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "reviewer", prompt: "audit", background: false } },
      },
      { accept: "application/json, text/event-stream" },
    )
    expect(combined.status).toBe(200)
    expect(combined.raw).not.toContain(": keepalive")
    expect(isRecord(combined.json) && combined.json["id"] === 11).toBe(true)
  })

  test("dispatchCellFor shares dispatch identity across distinct snapshot module loads via globalThis registry", async () => {
    const uniqueDir = scratchDir("hmoc-cross-snap-")
    const cellA = dispatchCellFor("antigravity", "nd-delegate", { directory: uniqueDir })
    // Simulate a second snapshot file path loading a fresh copy of dispatch-cell.ts in the same server process.
    const modulePath = join(import.meta.dir, "..", "src", "delegation", "dispatch-cell.ts")
    const reloaded: unknown = await import(`${modulePath}?snapshot=sim_v2_${Date.now()}`)
    const reloadedDispatchCellFor = isRecord(reloaded) ? reloaded["dispatchCellFor"] : undefined
    expect(typeof reloadedDispatchCellFor).toBe("function")
    const cellB = typeof reloadedDispatchCellFor === "function"
      ? reloadedDispatchCellFor("antigravity", "nd-delegate", { directory: uniqueDir })
      : undefined
    expect(cellB).toBe(cellA)
    expect(isRecord(cellB) ? cellB["language"] : undefined).toBe(cellA.language)
  })

  test("Turn-2 continued child with retained Turn-1 row.outcome stays running across time.busy > time.idle, same-ms prior idle, and pre-2.5.1 hosts without time.busy", async () => {
    const cwd = scratchDir("hmoc-turn2-stale-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const finishTurn2 = deferred<void>()
    let turn2Settled = false
    const t1Idle = Date.now() - 2_000
    const t2Busy = t1Idle + 500

    const rows = new Map<string, Record<string, unknown>>([
      ["ses_parent_t2", { id: "ses_parent_t2", agent: "ultra", location: { directory: cwd } }],
      ["ses_t2_busy", {
        id: "ses_t2_busy",
        parentID: "ses_parent_t2",
        agent: "executor",
        outcome: "succeeded",
        time: { created: t1Idle - 5_000, updated: t2Busy, idle: t1Idle, busy: t2Busy },
        location: { directory: cwd },
      }],
      ["ses_t2_samems", {
        id: "ses_t2_samems",
        parentID: "ses_parent_t2",
        agent: "executor",
        outcome: "succeeded",
        // Pre-2.5.1 host (no time.busy) and same-ms Turn-2 start after Turn-1 idle.
        time: { created: t1Idle - 5_000, updated: t1Idle, idle: t1Idle },
        location: { directory: cwd },
      }],
    ])

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      const row = rows.get(sessionID)
      if (row === undefined) return undefined
      if (turn2Settled) {
        return { ...row, outcome: "succeeded", time: { created: t1Idle - 5_000, updated: Date.now(), idle: Date.now(), busy: t2Busy } }
      }
      return row
    })
    Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === "ses_t2_busy") {
        if (turn2Settled) {
          return [
            { type: "user", text: "turn 1", time: { created: t1Idle - 4_000 } },
            { type: "assistant", content: [{ type: "text", text: "turn 1 done" }], time: { created: t1Idle - 3_000, completed: t1Idle - 100 } },
            { type: "idle", outcome: "succeeded", time: { created: t1Idle } },
            { type: "user", text: "turn 2", time: { created: t2Busy } },
            { type: "assistant", content: [{ type: "text", text: "turn 2 final answer" }], time: { created: t2Busy + 50, completed: Date.now() } },
            { type: "idle", outcome: "succeeded", time: { created: Date.now() } },
          ]
        }
        return [
          { type: "user", text: "turn 1", time: { created: t1Idle - 4_000 } },
          { type: "assistant", content: [{ type: "text", text: "turn 1 done" }], time: { created: t1Idle - 3_000, completed: t1Idle - 100 } },
          { type: "idle", outcome: "succeeded", time: { created: t1Idle } },
          { type: "user", text: "turn 2", time: { created: t2Busy } },
          // Between Step 1 and Step 2 of Turn 2: step 1 assistant completed, no Turn-2 idle yet.
          { type: "assistant", content: [{ type: "text", text: "step 1 interim" }], time: { created: t2Busy + 10, completed: t2Busy + 20 } },
        ]
      }
      if (sessionID === "ses_t2_samems") {
        if (turn2Settled) {
          return [
            { type: "user", text: "turn 1", time: { created: t1Idle - 4_000 } },
            { type: "assistant", content: [{ type: "text", text: "turn 1 done" }], time: { created: t1Idle - 3_000, completed: t1Idle - 100 } },
            { type: "idle", outcome: "succeeded", time: { created: t1Idle } },
            { type: "user", text: "turn 2 same ms", time: { created: t1Idle } },
            { type: "assistant", content: [{ type: "text", text: "turn 2 same-ms final" }], time: { created: t1Idle, completed: Date.now() } },
            { type: "idle", outcome: "succeeded", time: { created: Date.now() } },
          ]
        }
        return [
          { type: "user", text: "turn 1", time: { created: t1Idle - 4_000 } },
          { type: "assistant", content: [{ type: "text", text: "turn 1 done" }], time: { created: t1Idle - 3_000, completed: t1Idle - 100 } },
          { type: "idle", outcome: "succeeded", time: { created: t1Idle } },
          { type: "user", text: "turn 2 same ms", time: { created: t1Idle } },
          { type: "assistant", content: [{ type: "text", text: "step 1 interim" }], time: { created: t1Idle, completed: t1Idle } },
        ]
      }
      return []
    })
    const interrupts: string[] = []
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interrupts.push(sessionID)
    })
    Reflect.set(host.context.session, "wait", async () => {
      await finishTurn2.promise
    })

    const port = createOpenCodeSubagentPort(host.context)
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_parent_t2",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      subagentPort: port,
      resolveBridge: () => true,
      readContinuation: async (sessionID) => {
        const row = rows.get(sessionID)
        if (row === undefined) return { kind: "unreadable" as const, reason: "missing" }
        const parentID = typeof row["parentID"] === "string" ? row["parentID"] : undefined
        return { kind: "identified" as const, identity: { ...(parentID === undefined ? {} : { parentID }) } }
      },
    })
    cleanups.push(() => bridge.close())

    // Both Turn-2 children are recognized as running (not completed from Turn-1's stale row.outcome) so cancel interrupts BOTH!
    const cancelCall = postMcp(bridge.url, bridge.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_t2_busy", "ses_t2_samems"] } },
    })
    await Bun.sleep(25)
    expect(interrupts).toEqual(["ses_t2_busy", "ses_t2_samems"])
    turn2Settled = true
    finishTurn2.resolve()
    const doneRes = parseToolJson((await cancelCall).json)
    expect(doneRes.isError).toBe(false)
    expect(isRecord(doneRes.parsed) ? doneRes.parsed["status"] : undefined).toBe("completed")
    const doneChildren = isRecord(doneRes.parsed) && Array.isArray(doneRes.parsed["children"]) ? doneRes.parsed["children"] : []
    expect(doneChildren.find((c) => isRecord(c) && c["sessionID"] === "ses_t2_busy")).toMatchObject({ status: "completed", output: "turn 2 final answer" })
    expect(doneChildren.find((c) => isRecord(c) && c["sessionID"] === "ses_t2_samems")).toMatchObject({ status: "completed", output: "turn 2 same-ms final" })

    // Re-calling cancel after Turn 2 settled calls zero additional interrupts.
    interrupts.length = 0
    const settledCall = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_t2_busy", "ses_t2_samems"] } },
      })).json,
    )
    expect(settledCall.isError).toBe(false)
    expect(interrupts).toEqual([])
  })

  test("session-fallback continuation with legacy background=false returns running immediately without calling session.wait", async () => {
    const cwd = scratchDir("hmoc-turn2-fb-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    let waitCalls = 0

    Reflect.set(host.context.tool, "list", async () => [])
    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false, model: { providerID: "openai", id: "gpt-6.3-astra" } }],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === "ses_parent_t2_fb") return { id: sessionID, agent: "ultra", location: { directory: cwd } }
      return { id: sessionID, parentID: "ses_parent_t2_fb", agent: "executor", outcome: "succeeded", location: { directory: cwd } }
    })
    Reflect.set(host.context.session, "prompt", async () => ({}))
    Reflect.set(host.context.session, "wait", async () => {
      waitCalls += 1
    })

    const port = createOpenCodeSubagentPort(host.context)
    const result = await port.executeSubagent(
      {
        parentSessionID: "ses_parent_t2_fb",
        sessionID: "ses_child_t2_fb",
        agent: "executor",
        description: "Turn 2 follow-up",
        prompt: "continue task",
        background: false,
      },
      new AbortController().signal,
    )
    expect(waitCalls).toBe(0)
    expect(result).toEqual({
      sessionID: "ses_child_t2_fb",
      status: "running",
      output: "running:ses_child_t2_fb",
    })
  })

  test("ADR-19B: runGates end-to-end exempts exact active Steward opencode-bridge tools while colliding punctuated/unrelated tools and bridge=false stay ambient forceAsk", async () => {
    const cwd = scratchDir("hmoc-ambient-bridge-")
    let bridgeMode: boolean | "same-provider" = "same-provider"
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    let capturedEvents: NativeDelegationEvents | undefined
    let finishPrompt: (() => void) | undefined
    let promptStarted = false

    const spawnEngine = async (_input: { readonly cwd: string; readonly events?: NativeDelegationEvents }) => {
      capturedEvents = _input.events
      return {
        alive: true,
        initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
        newSession: async () => ({ sessionId: "cop-amb-1", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] } }),
        loadSession: async () => ({}),
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async () => {
          promptStarted = true
          await new Promise<void>((resolve) => {
            finishPrompt = resolve
          })
          return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
        },
        cancel: async () => { finishPrompt?.() },
        close: async () => { finishPrompt?.() },
      }
    }

    const asks: Array<{ readonly action: string; readonly metadata: Record<string, unknown> }> = []
    const staged: Array<{ readonly action: string; readonly forceAsk?: boolean }> = []
    const permissionBridge: NativePermissionBridge = {
      stage: (entry) => {
        staged.push({ action: entry.action, ...(entry.forceAsk === undefined ? {} : { forceAsk: entry.forceAsk }) })
        return "tok_amb_bridge"
      },
      unstage: () => {},
      ask: async (input) => {
        asks.push({ action: input.action, metadata: input.metadata })
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
      },
    }

    const stubSubagentPort = {
      listAgents: async () => [{ id: "executor", mode: "subagent", hidden: false }],
      executeSubagent: async () => ({ status: "running" as const, output: "ok" }),
      cancelSubagents: async () => ({ status: "completed" as const, children: [] }),
    }

    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: host.storage,
      spawnEngine,
      subagentPort: stubSubagentPort,
      permissionBridge,
      get bridge() {
        return bridgeMode
      },
      listHostMcpServers: async () => ["context7"],
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
    })
    cleanups.push(() => driver.close())

    const ambPrompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "delegate work" }] }]
    const { stream } = await driver.doStream({
      prompt: ambPrompt,
      headers: {
        "x-opencode-session-id": "ses_amb_e2e",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(ambPrompt, {
        role: { agent: "build", system: "", updates: [] },
      }),
    })
    const drainStream = (async () => {
      const reader = stream.getReader()
      while (!(await reader.read()).done) {}
    })()

    for (let i = 0; i < 40 && !promptStarted; i += 1) await Bun.sleep(10)
    expect(promptStarted).toBe(true)
    expect(capturedEvents?.onPermission).toBeDefined()

    const sendMcpAsk = async (toolCallId: string, mcpServerName: string, mcpToolName: string) =>
      capturedEvents!.onPermission!({
        sessionId: "cop-amb-1",
        toolCall: {
          toolCallId,
          kind: "execute",
          rawInput: { sessionID: "ses_child_1" },
          _meta: { "github.com/copilot": { mcpServerName, mcpToolName } },
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      })

    // 1. Exact active Steward bridge tools are NOT flagged ambient.
    await sendMcpAsk("tc_1", "opencode-bridge", "opencode_subagent")
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBeUndefined()
    expect(staged.at(-1)?.forceAsk).toBeUndefined()

    await sendMcpAsk("tc_2", "opencode-bridge", "opencode_subagent_cancel")
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBeUndefined()
    expect(staged.at(-1)?.forceAsk).toBeUndefined()

    // 2. Punctuated colliding tool ("opencode.subagent") and retired opencode_subagent_wait MUST stay ambient + forceAsk.
    await sendMcpAsk("tc_3", "opencode-bridge", "opencode.subagent")
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(staged.at(-1)?.forceAsk).toBe(true)

    await sendMcpAsk("tc_3b", "opencode-bridge", "opencode_subagent_wait")
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(staged.at(-1)?.forceAsk).toBe(true)

    // 3. Unrelated tool on colliding "opencode-bridge" server MUST stay ambient + forceAsk.
    await sendMcpAsk("tc_4", "opencode-bridge", "delete_prod")
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(staged.at(-1)?.forceAsk).toBe(true)

    // 4. Dynamic mid-session toggle to bridge=false flips opencode_subagent_cancel back to ambient + forceAsk.
    bridgeMode = false
    await sendMcpAsk("tc_5", "opencode-bridge", "opencode_subagent_cancel")
    expect(asks.at(-1)?.metadata["hmoc.ambientMcp"]).toBe(true)
    expect(staged.at(-1)?.forceAsk).toBe(true)

    finishPrompt?.()
    await drainStream
  })

  test("ADR-021: wake-first opencode_subagent forwards profile.mcpBridge.toolMeta, leaves zero detachedChildCancels, and lets idle retiring drivers close cleanly", async () => {
    const cwd = scratchDir("hmoc-retire-detached-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    let quiescentCalls = 0
    let slotSessionClosed = false

    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false }],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      parentID: sessionID === "ses_ret_parent" ? undefined : "ses_ret_parent",
      agent: "executor",
      location: { directory: cwd },
    }))
    Reflect.set(host.context.tool, "list", async () => [
      {
        name: "subagent",
        execute: async (_input: Record<string, unknown>, ctxTool: { readonly progress: (u: Record<string, unknown>) => Promise<void> }) => {
          await ctxTool.progress({ sessionID: "ses_ret_child", status: "running" })
          return { output: { sessionID: "ses_ret_child", status: "running", output: "running:ses_ret_child" } }
        },
      },
    ])

    const port = createOpenCodeSubagentPort(host.context)
    const driver = createNativeDelegationDriver({
      profile: { ...devinProfile, mcpBridge: { toolMeta: { "custom/alwaysLoad": true } } },
      cwd,
      storage: host.storage,
      subagentPort: port,
      bridge: true,
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
      spawnEngine: async () => ({
        alive: true,
        initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
        newSession: async () => ({
          sessionId: "foreign_ret_1",
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        }),
        loadSession: async () => ({}),
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async () => ({ stopReason: "end_turn" as const, text: "done", thoughts: "" }),
        cancel: async () => {},
        close: async () => {
          slotSessionClosed = true
        },
      }),
      onQuiescent: () => {
        quiescentCalls += 1
      },
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return

    const turn1Prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "open session" }] }]
    const { stream: turn1Stream } = await driver.doStream({
      prompt: turn1Prompt,
      headers: {
        "x-opencode-session-id": "ses_ret_parent",
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      providerOptions: simulatedNativeIds(devinProfile.provider).providerOptions(turn1Prompt, {
        role: { agent: "build", system: "", updates: [] },
      }),
    })
    const turn1Reader = turn1Stream.getReader()
    while (!(await turn1Reader.read()).done) {}

    const bridge = runtime.mcpBridges.get("ses_ret_parent")
    expect(bridge).toBeDefined()
    if (bridge === undefined) return

    const listed = await postMcp(bridge.url, bridge.token, { jsonrpc: "2.0", id: 0, method: "tools/list", params: {} })
    const tools = isRecord(listed.json) && isRecord(listed.json["result"]) && Array.isArray(listed.json["result"]["tools"])
      ? listed.json["result"]["tools"]
      : []
    expect(isRecord(tools[0]) ? tools[0]["_meta"] : undefined).toEqual({ "custom/alwaysLoad": true })

    // Legacy background=false returns immediately with zero detached foreground holds.
    const launch = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "executor", prompt: "long", background: false } },
      })).json,
    )
    expect(launch.isError).toBe(false)
    expect(isDriverIdleForAuthRecycle(runtime)).toBe(true)

    const slot = runtime.enginePool.liveSlots()[0]
    expect(slot).toBeDefined()
    if (slot === undefined) return
    expect(isSlotBusy(runtime, slot)).toBe(false)

    await driver.retire()
    expect(runtime.closeStarted).toBe(true)
    expect(slotSessionClosed).toBe(true)
    expect(quiescentCalls).toBeGreaterThanOrEqual(1)
  })

  test("ADR-19C: background=true children tracked in SessionOwnershipRegistry self-heal foreground races, allow steers & native eviction, and clean up on terminal/forget", async () => {
    const cwd = scratchDir("hmoc-bg-track-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const ownershipRegistry = createSessionOwnershipRegistry()
    const evictedSessions: string[] = []
    ownershipRegistry.registerEvictionListener("devin", (id) => evictedSessions.push(id))

    // Simulate session.execution.started racing AHEAD of progress callback for a background=true child.
    ownershipRegistry.setForegroundSubagent("ses_bg_parent", "ses_bg_child_1", true)
    expect(shouldQueueSteer({ ownership: ownershipRegistry.activeStateOf("ses_bg_parent") })).toBe(true)

    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false }],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      parentID: sessionID === "ses_bg_parent" ? undefined : "ses_bg_parent",
      agent: "executor",
      location: { directory: cwd },
    }))
    Reflect.set(host.context.session, "wait", async () => {})
    Reflect.set(host.context.tool, "list", async () => [
      {
        name: "subagent",
        execute: async (toolInput: Record<string, unknown>, ctxTool: { readonly progress: (u: Record<string, unknown>) => Promise<void> }) => {
          await ctxTool.progress({ sessionID: "ses_bg_child_1", status: "running" })
          if (toolInput["background"] === false) {
            return { output: { sessionID: "ses_bg_child_1", status: "completed", output: "done" } }
          }
          return { output: { sessionID: "ses_bg_child_1", status: "running", output: "running:ses_bg_child_1" } }
        },
      },
    ])

    const port = createOpenCodeSubagentPort(host.context, { ownershipRegistry })
    const res = await port.executeSubagent(
      {
        parentSessionID: "ses_bg_parent",
        agent: "executor",
        description: "bg task",
        prompt: "run bg",
        background: true,
      },
      new AbortController().signal,
    )
    expect(res.sessionID).toBe("ses_bg_child_1")
    expect(ownershipRegistry.isBackgroundSubagent("ses_bg_child_1")).toBe(true)
    // Race self-healed: child removed from foregroundSubagents so steers are NOT queued.
    expect(shouldQueueSteer({ ownership: ownershipRegistry.activeStateOf("ses_bg_parent") })).toBe(false)

    // Native eviction is NOT blocked by background subagents and does NOT wipe backgroundSubagents.
    ownershipRegistry.evictOtherDrivers("ses_bg_parent", { kind: "native", providerID: "openai" })
    expect(evictedSessions).toContain("ses_bg_parent")
    expect(ownershipRegistry.isBackgroundSubagent("ses_bg_child_1")).toBe(true)

    // Continuing the same child even with legacy background=false keeps background tracking active (wake-first).
    await port.executeSubagent(
      {
        parentSessionID: "ses_bg_parent",
        sessionID: "ses_bg_child_1",
        agent: "executor",
        description: "legacy continue",
        prompt: "continue async",
        background: false,
      },
      new AbortController().signal,
    )
    expect(ownershipRegistry.isBackgroundSubagent("ses_bg_child_1")).toBe(true)

    // forgetSession and clearBackgroundSubagent clean up properly.
    ownershipRegistry.markBackgroundSubagent("ses_bg_child_2")
    expect(ownershipRegistry.isBackgroundSubagent("ses_bg_child_2")).toBe(true)
    ownershipRegistry.forgetSession("ses_bg_child_2")
    expect(ownershipRegistry.isBackgroundSubagent("ses_bg_child_2")).toBe(false)
  })

  test("ADR-19D: driverRuntimes, foreignAskRegistryFor, and sessionOwnershipRegistryFor survive cross-snapshot module loads and closeDriver cleans up eviction listeners", async () => {
    const uniqueDir = scratchDir("hmoc-cross-snap-all-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: uniqueDir })
    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2)}`

    // 1. driverRuntimes survives cross-snapshot reload of state.ts.
    const locKeyA = dispatchLocationKey({ directory: uniqueDir, workspaceID: "ws_a" })
    const locKeyB = dispatchLocationKey({ directory: uniqueDir, workspaceID: "ws_b" })
    const ownershipA = sessionOwnershipRegistryFor(locKeyA)
    const ownershipB = sessionOwnershipRegistryFor(locKeyB)
    expect(ownershipA).not.toBe(ownershipB)

    let activeListeners = 0
    const spiedOwnershipA: typeof ownershipA = {
      ...ownershipA,
      registerEvictionListener: (harness, evict) => {
        activeListeners += 1
        const unreg = ownershipA.registerEvictionListener(harness, evict)
        let unregistered = false
        return () => {
          if (unregistered) return
          unregistered = true
          activeListeners -= 1
          unreg()
        }
      },
    }

    const driverA = createNativeDelegationDriver(
      {
        profile: devinProfile,
        cwd: uniqueDir,
        storage: host.storage,
        spawnEngine: async () => {
          throw new Error("unused")
        },
      },
      { ownershipRegistry: spiedOwnershipA },
    )
    expect(activeListeners).toBe(1)
    const runtimeA = runtimeForDriver(driverA)
    expect(runtimeA).toBeDefined()

    const statePath = join(import.meta.dir, "..", "src", "opencode", "runtime", "state.ts")
    const reloadedState: unknown = await import(`${statePath}?snapshot=${stamp}`)
    const reloadedRuntimeForDriver = isRecord(reloadedState) ? reloadedState["runtimeForDriver"] : undefined
    expect(typeof reloadedRuntimeForDriver).toBe("function")
    if (typeof reloadedRuntimeForDriver === "function") {
      expect(reloadedRuntimeForDriver(driverA)).toBe(runtimeA)
    }

    // 2. foreignAskRegistryFor survives cross-snapshot reload so Snapshot B's mediator witnesses Snapshot A's staged token.
    const mediatorA = createForeignPermissionMediator({ cwd: uniqueDir, registry: foreignAskRegistryFor(uniqueDir) })
    const token = mediatorA.stage({
      sessionID: "ses_snap_perm",
      action: "read",
      resources: [join(uniqueDir, ".env")],
      op: "read",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
      forceAsk: true,
    })
    const fpPath = join(import.meta.dir, "..", "src", "opencode", "foreign-permission.ts")
    const reloadedFp: unknown = await import(`${fpPath}?snapshot=${stamp}`)
    const reloadedRegFor = isRecord(reloadedFp) ? reloadedFp["foreignAskRegistryFor"] : undefined
    const reloadedCreateMed = isRecord(reloadedFp) ? reloadedFp["createForeignPermissionMediator"] : undefined
    expect(typeof reloadedRegFor).toBe("function")
    expect(typeof reloadedCreateMed).toBe("function")
    if (typeof reloadedRegFor === "function" && typeof reloadedCreateMed === "function") {
      const mediatorB: unknown = reloadedCreateMed({ cwd: uniqueDir, registry: reloadedRegFor(uniqueDir) })
      const evalFn = isRecord(mediatorB) ? mediatorB["evaluate"] : undefined
      expect(typeof evalFn).toBe("function")
      if (typeof evalFn === "function") {
        const evaluation: {
          readonly sessionID: string
          readonly action: string
          readonly resources: readonly string[]
          readonly metadata: Record<string, unknown>
          effect: string
        } = {
          sessionID: "ses_snap_perm",
          action: "read",
          resources: [join(uniqueDir, ".env")],
          metadata: { [FOREIGN_ASK_TOKEN_META]: token },
          effect: "allow",
        }
        evalFn(evaluation)
        expect(evaluation.effect).toBe("ask")
        expect(mediatorA.evaluateWitnessed(token)).toBe(true)
      }
    }

    // 3. sessionOwnershipRegistryFor survives cross-snapshot reload via provider-adapter.ts.
    ownershipA.beginTurn({
      sessionID: "ses_snap_own",
      harness: "devin",
      turnId: "turn_1",
      transportRef: "devin/swe-2",
      modeAgent: "build",
      startedAt: Date.now(),
    })
    const adapterPath = join(import.meta.dir, "..", "src", "opencode", "provider-adapter.ts")
    const reloadedAdapter: unknown = await import(`${adapterPath}?snapshot=${stamp}`)
    const reloadedOwnershipFor = isRecord(reloadedAdapter) ? reloadedAdapter["sessionOwnershipRegistryFor"] : undefined
    expect(typeof reloadedOwnershipFor).toBe("function")
    if (typeof reloadedOwnershipFor === "function") {
      const ownershipA2: unknown = reloadedOwnershipFor(locKeyA)
      expect(ownershipA2).toBe(ownershipA)
    }

    // 4. driver.retire() -> closeDriver() unregisters eviction listener cleanly (no process-wide leak).
    await driverA.retire()
    expect(activeListeners).toBe(0)
    ownershipA.endTurn("ses_snap_own", "devin", "turn_1")
  })

  test("ADR-19D: serial reload disarm -> re-arm preserves user directAlways custody, preserves genuine policyAutoResolved, refuses gap-opened unwitnessed cards, and stays fail-closed when replacement fails before evaluate hook", async () => {
    const uniqueDir = scratchDir("hmoc-witness-reload-")
    const cell = dispatchCellFor("devin", "nd-delegate", { directory: uniqueDir })

    const askResolvers = new Map<string, () => void>()
    const askedNonces = new Map<string, string>()
    const bridgeA = createHostPermissionBridge({
      assert: async (input) => {
        const nonce = typeof input.metadata?.[HMOC_GATE_ID_META] === "string" ? input.metadata[HMOC_GATE_ID_META] : ""
        askedNonces.set(input.resources[0] ?? "", nonce)
        await new Promise<void>((resolve) => {
          askResolvers.set(nonce, resolve)
        })
      },
      reply: async () => {},
      list: async () => [],
    })

    const stubDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: uniqueDir,
      storage: hostStorage(),
      permissionBridge: bridgeA,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    cleanups.push(() => stubDriver.close())

    const tokenA = {}
    cell.adopt({ driver: stubDriver }, tokenA, {
      resolveEndpoint: async () => undefined,
      permissionBridge: bridgeA,
    })
    cell.armEvaluateWitness(tokenA)

    // Card 1: opened while armed, witnessed as ask (not allow).
    const cardUserP = bridgeA.ask({
      id: "gate_user",
      sessionID: "ses_w",
      action: "read",
      resources: ["file_user.txt"],
      save: ["file_user.txt"],
    })
    // Card 2: opened while armed, witnessed as genuine policy allow!
    const cardPolicyP = bridgeA.ask({
      id: "gate_policy",
      sessionID: "ses_w",
      action: "read",
      resources: ["file_policy.txt"],
      save: ["file_policy.txt"],
    })
    await Bun.sleep(10)
    const nonceUser = askedNonces.get("file_user.txt")!
    const noncePolicy = askedNonces.get("file_policy.txt")!
    bridgeA.observeEvaluate({ sessionID: "ses_w", metadata: { [HMOC_GATE_ID_META]: nonceUser }, effect: "ask" })
    bridgeA.observeAsked({ sessionID: "ses_w", requestID: "req_user", gateId: nonceUser, hostSaveAllowed: true, hostRequiredFresh: false })
    bridgeA.observeEvaluate({ sessionID: "ses_w", metadata: { [HMOC_GATE_ID_META]: noncePolicy }, effect: "allow" })
    bridgeA.observeAsked({ sessionID: "ses_w", requestID: "req_policy", gateId: noncePolicy, hostSaveAllowed: true, hostRequiredFresh: false })

    // Serial reload: Snapshot A tears down FIRST (Scope.close(A)) -> disarms witness.
    cell.disarmEvaluateWitness(tokenA)

    // Card 3: opened DURING the disarmed gap (no evaluate hook ran for it!).
    const cardGapP = bridgeA.ask({
      id: "gate_gap",
      sessionID: "ses_w",
      action: "read",
      resources: ["file_gap.txt"],
      save: ["file_gap.txt"],
    })
    await Bun.sleep(10)
    const nonceGap = askedNonces.get("file_gap.txt")!
    bridgeA.observeAsked({ sessionID: "ses_w", requestID: "req_gap", gateId: nonceGap, hostSaveAllowed: true, hostRequiredFresh: false })

    // Snapshot B mounts and registers permission.hook("evaluate") -> re-arms!
    const tokenB = {}
    cell.armEvaluateWitness(tokenB)

    // Reply "always" as user to all 3 cards.
    bridgeA.observeReplied({ sessionID: "ses_w", requestID: "req_user", reply: "always", origin: "user" })
    askResolvers.get(nonceUser)?.()
    bridgeA.observeReplied({ sessionID: "ses_w", requestID: "req_policy", reply: "always", origin: "user" })
    askResolvers.get(noncePolicy)?.()
    bridgeA.observeReplied({ sessionID: "ses_w", requestID: "req_gap", reply: "always", origin: "user" })
    askResolvers.get(nonceGap)?.()

    const [resUser, resPolicy, resGap] = await Promise.all([cardUserP, cardPolicyP, cardGapP])
    // Card 1: user custody restored!
    expect(resUser).toMatchObject({ kind: "decided", effect: "allow", reply: "always", source: "user" })
    // Card 2: genuine policyAutoResolved was NOT erased by re-arm!
    expect(resPolicy).toMatchObject({ kind: "decided", effect: "allow", reply: "once", source: "policy" })
    // Card 3: opened during disarmed gap without evaluateObserved -> stays downgraded!
    expect(resGap).toMatchObject({ kind: "decided", effect: "allow", reply: "once", source: "policy" })

    // Overlapping failed Snapshot B (never called armEvaluateWitness): tearing down tokenB disarms fail-closed.
    const tokenFailedB = {}
    cell.adopt({ driver: stubDriver }, tokenFailedB, { resolveEndpoint: async () => undefined })
    cell.disarmEvaluateWitness(tokenB)
    const cardAfterFailP = bridgeA.ask({
      id: "gate_after_fail",
      sessionID: "ses_w",
      action: "read",
      resources: ["file_after_fail.txt"],
      save: ["file_after_fail.txt"],
    })
    await Bun.sleep(10)
    const nonceAfterFail = askedNonces.get("file_after_fail.txt")!
    bridgeA.observeAsked({ sessionID: "ses_w", requestID: "req_after_fail", gateId: nonceAfterFail, hostSaveAllowed: true, hostRequiredFresh: false })
    bridgeA.observeReplied({ sessionID: "ses_w", requestID: "req_after_fail", reply: "always", origin: "user" })
    askResolvers.get(nonceAfterFail)?.()
    expect(await cardAfterFailP).toMatchObject({ kind: "decided", effect: "allow", reply: "once", source: "policy" })
  })

  test("review remediation regressions: 2.5.1 Execution.Started->InboxDelivered window, post-idle synthetic turn, waitAbort cleanup, async cancel settle, pre-disarm unwitnessed taint, cell.retire ghost-token cleanup, and refused continuation rollback", async () => {
    const cwd = scratchDir("hmoc-remed-reg-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const t1Idle = Date.now() - 2_000
    const t2Busy = t1Idle + 400
    const waitSignals: AbortSignal[] = []
    let cancelSettled = false
    const cancelWaitDeferred = deferred<void>()

    const rows = new Map<string, Record<string, unknown>>([
      ["ses_rem_parent", { id: "ses_rem_parent", agent: "ultra", location: { directory: cwd } }],
      ["ses_exec_window", {
        id: "ses_exec_window",
        parentID: "ses_rem_parent",
        agent: "executor",
        outcome: "succeeded",
        time: { created: t1Idle - 5_000, idle: t1Idle, busy: t2Busy },
        location: { directory: cwd },
      }],
      ["ses_post_idle_synth", {
        id: "ses_post_idle_synth",
        parentID: "ses_rem_parent",
        agent: "executor",
        outcome: "succeeded",
        time: { created: t1Idle - 5_000, idle: t1Idle },
        location: { directory: cwd },
      }],
      ["ses_cancel_async", {
        id: "ses_cancel_async",
        parentID: "ses_rem_parent",
        agent: "executor",
        time: { created: t1Idle - 1_000, busy: t2Busy },
        location: { directory: cwd },
      }],
    ])

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === "ses_cancel_async" && cancelSettled) {
        return { id: sessionID, parentID: "ses_rem_parent", agent: "executor", outcome: "interrupted", time: { created: t1Idle - 1_000, idle: Date.now(), busy: t2Busy }, location: { directory: cwd } }
      }
      return rows.get(sessionID)
    })
    Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === "ses_exec_window") {
        // Execution.Started committed time.busy > time.idle BEFORE InboxDelivered inserted Turn-2 user row!
        return [
          { type: "user", text: "turn 1", time: { created: t1Idle - 4_000 } },
          { type: "assistant", content: [{ type: "text", text: "turn 1 answer" }], time: { created: t1Idle - 3_000, completed: t1Idle - 100 } },
          { type: "idle", outcome: "succeeded", time: { created: t1Idle } },
        ]
      }
      if (sessionID === "ses_post_idle_synth") {
        // Post-idle synthetic + open assistant without a new user row.
        return [
          { type: "user", text: "turn 1", time: { created: t1Idle - 4_000 } },
          { type: "idle", outcome: "succeeded", time: { created: t1Idle } },
          { type: "synthetic", text: "resume", time: { created: t2Busy } },
          { type: "assistant", content: [{ type: "reasoning", text: "working", time: { created: t2Busy + 10 } }], time: { created: t2Busy + 5 } },
        ]
      }
      if (sessionID === "ses_cancel_async") {
        return cancelSettled
          ? [{ type: "user", text: "run", time: { created: t2Busy } }, { type: "idle", outcome: "interrupted", time: { created: Date.now() } }]
          : [{ type: "user", text: "run", time: { created: t2Busy } }, { type: "assistant", content: [], time: { created: t2Busy + 5 } }]
      }
      return []
    })
    const interruptedIds: string[] = []
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interruptedIds.push(sessionID)
      if (sessionID === "ses_cancel_async") {
        setTimeout(() => {
          cancelSettled = true
          cancelWaitDeferred.resolve()
        }, 20)
      }
    })
    Reflect.set(host.context.session, "wait", async (
      { sessionID }: { readonly sessionID: string },
      opts?: { readonly signal?: AbortSignal },
    ) => {
      if (opts?.signal !== undefined) waitSignals.push(opts.signal)
      if (sessionID === "ses_cancel_async") {
        await cancelWaitDeferred.promise
        return
      }
      await Bun.sleep(10)
    })

    const ownershipRegistry = createSessionOwnershipRegistry()
    const port = createOpenCodeSubagentPort(host.context, { ownershipRegistry })
    const bridge = await startSessionMcpBridge({
      parentSessionID: "ses_rem_parent",
      harnessProviderID: "devin",
      internalAgent: "devin-delegate",
      subagentPort: port,
      resolveBridge: () => true,
      readContinuation: async (sessionID) => {
        const row = rows.get(sessionID)
        if (row === undefined) return { kind: "unreadable" as const, reason: "missing" }
        const parentID = typeof row["parentID"] === "string" ? row["parentID"] : undefined
        return { kind: "identified" as const, identity: { ...(parentID === undefined ? {} : { parentID }) } }
      },
    })
    cleanups.push(() => bridge.close())

    // 1. Both Execution.Started->InboxDelivered and post-idle synthetic turn are recognized as running, interrupted, and abort waitSignal on exit.
    const runningRes = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionIDs: ["ses_exec_window", "ses_post_idle_synth"] } },
      })).json,
    )
    expect(runningRes.isError).toBe(false)
    expect(isRecord(runningRes.parsed) ? runningRes.parsed["status"] : undefined).toBe("running")
    expect(interruptedIds).toEqual(["ses_exec_window", "ses_post_idle_synth"])
    expect(waitSignals.length).toBeGreaterThanOrEqual(2)
    expect(waitSignals.every((s) => s.aborted)).toBe(true)

    // 2. opencode_subagent_cancel awaits async interrupt settlement via session.wait and returns interrupted.
    const cancelRes = parseToolJson(
      (await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "opencode_subagent_cancel", arguments: { sessionID: "ses_cancel_async" } },
      })).json,
    )
    expect(cancelRes.isError).toBe(false)
    expect(isRecord(cancelRes.parsed) ? cancelRes.parsed["status"] : undefined).toBe("cancelled")
    const cancelChildren = isRecord(cancelRes.parsed) && Array.isArray(cancelRes.parsed["children"]) ? cancelRes.parsed["children"] : []
    expect(cancelChildren[0]).toMatchObject({ sessionID: "ses_cancel_async", status: "interrupted" })

    // 3. Open gate opened BEFORE disarm (not yet evaluated), evaluated during gap, settled after re-arm stays policy/once.
    const askResolvers = new Map<string, () => void>()
    let capturedNonce = ""
    const bridgeTaint = createHostPermissionBridge({
      assert: async (input) => {
        capturedNonce = typeof input.metadata?.[HMOC_GATE_ID_META] === "string" ? input.metadata[HMOC_GATE_ID_META] : ""
        await new Promise<void>((resolve) => { askResolvers.set(capturedNonce, resolve) })
      },
      reply: async () => {},
      list: async () => [],
    })
    const cardBeforeDisarmP = bridgeTaint.ask({
      id: "gate_pre_disarm",
      sessionID: "ses_taint",
      action: "read",
      resources: ["a.txt"],
      save: ["a.txt"],
    })
    await Bun.sleep(10)
    // Disarm BEFORE observeEvaluate ran, then ask arrives during gap, then Snapshot B re-arms.
    bridgeTaint.disarmEvaluateWitness()
    bridgeTaint.observeAsked({ sessionID: "ses_taint", requestID: "req_pre", gateId: capturedNonce, hostSaveAllowed: true, hostRequiredFresh: false })
    bridgeTaint.armEvaluateWitness()
    bridgeTaint.observeReplied({ sessionID: "ses_taint", requestID: "req_pre", reply: "always" })
    askResolvers.get(capturedNonce)?.()
    expect(await cardBeforeDisarmP).toMatchObject({ kind: "decided", effect: "allow", reply: "once", source: "policy" })

    // 4. cell.retire(tokenB) cleans up ghost armedEvaluateTokens so disarmEvaluateWitness(tokenA) disarms fail-closed.
    const cellDir = scratchDir("hmoc-ghost-tok-")
    const cell = dispatchCellFor("devin", "nd-delegate", { directory: cellDir })
    const stubDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cellDir,
      storage: hostStorage(),
      permissionBridge: bridgeTaint,
      spawnEngine: async () => { throw new Error("unused") },
    })
    cleanups.push(() => stubDriver.close())
    const tokA = {}
    const tokB = {}
    cell.adopt({ driver: stubDriver }, tokA, { resolveEndpoint: async () => undefined, permissionBridge: bridgeTaint })
    cell.armEvaluateWitness(tokA)
    cell.adopt({ driver: stubDriver }, tokB, { resolveEndpoint: async () => undefined, permissionBridge: bridgeTaint })
    cell.armEvaluateWitness(tokB)
    // Simulate Snapshot B aborting after armEvaluateWitness via retire(tokB): must purge tokB from armedEvaluateTokens.
    await cell.retire(tokB)
    // Now Snapshot A permanently unloads -> must disarm fail-closed!
    cell.disarmEvaluateWitness(tokA)
    const afterGhostP = bridgeTaint.ask({ id: "gate_ghost", sessionID: "ses_taint", action: "read", resources: ["b.txt"], save: ["b.txt"] })
    await Bun.sleep(10)
    bridgeTaint.observeAsked({ sessionID: "ses_taint", requestID: "req_ghost", gateId: capturedNonce, hostSaveAllowed: true, hostRequiredFresh: false })
    bridgeTaint.observeReplied({ sessionID: "ses_taint", requestID: "req_ghost", reply: "always", origin: "user" })
    askResolvers.get(capturedNonce)?.()
    expect(await afterGhostP).toMatchObject({ kind: "decided", effect: "allow", reply: "once", source: "policy" })

    // 5. Refused background=true continuation does NOT strip foregroundSubagents or leak backgroundSubagents, and FIFO cap bounds growth at 1024 (ADR-20A).
    ownershipRegistry.setForegroundSubagent("ses_rem_parent", "ses_fg_active", true)
    const guardedPort = createOpenCodeSubagentPort(host.context, {
      ownershipRegistry,
      guard: () => { throw new Error("refused by guard") },
    })
    await expect(
      guardedPort.executeSubagent(
        { parentSessionID: "ses_rem_parent", sessionID: "ses_fg_active", agent: "executor", description: "bad", prompt: "no", background: true },
        new AbortController().signal,
      ),
    ).rejects.toThrow("refused by guard")
    expect(ownershipRegistry.isBackgroundSubagent("ses_fg_active")).toBe(false)
    expect(ownershipRegistry.activeStateOf("ses_rem_parent")?.foregroundSubagents.has("ses_fg_active")).toBe(true)

    for (let i = 0; i < 1050; i += 1) {
      ownershipRegistry.markBackgroundSubagent(`ses_fifo_${i}`)
    }
    expect(ownershipRegistry.isBackgroundSubagent("ses_fifo_0")).toBe(false)
    expect(ownershipRegistry.isBackgroundSubagent("ses_fifo_1049")).toBe(true)
  })
})
