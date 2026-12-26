import { afterEach, describe, expect, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { foreignToolUpdate, toolBlocks } from "../src/acp-frames"
import { createDispatchCell } from "../src/delegation/dispatch-cell"
import { cancelSubagentsOnHost } from "../src/delegation/subagent-activity"
import { createOpenCodeSubagentPort } from "../src/delegation/subagent-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { inspectBackgroundResultWake } from "../src/opencode/inputs/synthetic-classify"
import { NATIVE_CONSUMED_KEY, planDelivery, planSeed } from "../src/opencode/native-inputs"
import { createNativeObservations } from "../src/opencode/native-observations"
import { createOpenCodeSubagentCancelHandler } from "../src/opencode/mcp-bridge/subagent-cancel-tool"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
} from "../src/opencode/provider-adapter"
import { readSessionBindingDocument } from "../src/opencode/runtime/binding-format"
import { observeAuthEpoch } from "../src/opencode/runtime/engine-auth"
import { isSlotBusy, resolveAdmissionCoverage } from "../src/opencode/runtime/engine-policy"
import { isDriverIdleForAuthRecycle } from "../src/opencode/runtime/lifecycle"
import { openRuntimeSessionMcpBridge } from "../src/opencode/runtime/mcp-bridge-session"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import { testToken } from "./support/test-tokens"

const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
const savedEnv = new Map<string, string | undefined>()

const setTempEnv = (key: string, value: string | undefined): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  for (const [key, prior] of savedEnv.entries()) {
    if (prior === undefined) delete process.env[key]
    else process.env[key] = prior
  }
  savedEnv.clear()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const scratchDir = (prefix = "acp-v2-66-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

describe("ACP-V2-66 Seam 1: ACP-aware subagent activity telemetry", () => {
  test("1a. single-row ACP turn with 48 tools, 17 reasoning parts, and text reports truthful counters & stepCount > 1 via cancelSubagentsOnHost and opencode_subagent_cancel", async () => {
    const cwd = scratchDir("seam1-acp-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const parentID = "ses_parent_seam1"
    const childID = "ses_child_acp_single_row"
    const now = Date.now()
    const interruptedIds: string[] = []

    const parts: Record<string, unknown>[] = []
    for (let i = 0; i < 47; i += 1) {
      const terminalStatus = i === 44 ? "error" : i === 45 ? "failed" : i === 46 ? "cancelled" : "completed"
      parts.push({
        type: "tool",
        name: i === 46 ? "grep" : "read",
        state: { status: terminalStatus },
        time: { created: now - 30_000 + i * 100, completed: now - 29_950 + i * 100 },
      })
    }
    parts.push({
      type: "tool",
      name: "bash",
      state: { status: "running" },
      time: { created: now - 2_000, ran: now - 1_500 },
    })
    for (let r = 0; r < 17; r += 1) {
      parts.push({
        type: "reasoning",
        text: `step-${r}`,
        time: { created: now - 25_000 + r * 500, completed: now - 24_900 + r * 500 },
      })
    }
    parts.push({
      type: "text",
      text: "x".repeat(7_406),
      time: { created: now - 1_000 },
    })

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === childID) {
        return {
          id: childID,
          parentID,
          agent: "executor-2",
          time: { created: now - 40_000, busy: now - 35_000, updated: now - 1_000 },
        }
      }
      return { id: sessionID, agent: "build", location: { directory: cwd } }
    })
    Reflect.set(host.context.session, "context", async () => [
      { type: "user", time: { created: now - 35_000 }, content: [{ type: "text", text: "Run deep audit" }] },
      { type: "assistant", time: { created: now - 34_000 }, content: parts },
    ])
    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interruptedIds.push(sessionID)
    })
    Reflect.set(host.context.session, "wait", async () => {
      // Simulate child still winding down immediately after interrupt.
    })

    const result = await cancelSubagentsOnHost(host.context, {
      parentSessionID: parentID,
      sessionIDs: [childID],
    })

    expect(interruptedIds).toEqual([childID])
    expect(result.status).toBe("running")
    expect(result.children).toHaveLength(1)
    const child = result.children[0]
    expect(child).toBeDefined()
    expect(child?.totalToolCount).toBe(48)
    expect(child?.completedToolCount).toBe(47)
    expect(child?.lastToolName).toBe("bash")
    expect(child?.activeTools).toEqual(["bash"])
    expect(child?.reasoningCount).toBe(17)
    expect(child?.textChars).toBe(7_406)
    expect(child?.stepCount).toBe(66)
    expect(child?.output).toContain("47/48")
    expect(child?.output).toContain("bash")
    expect(child?.output).toContain("7406")
    expect(child?.output).not.toContain("opencode_subagent_wait")

    // Verify public opencode_subagent_cancel MCP tool surfaces the same ACP telemetry fields.
    const port = createOpenCodeSubagentPort(host.context)
    const cancelHandler = createOpenCodeSubagentCancelHandler({
      parentSessionID: parentID,
      harnessProviderID: "antigravity",
      internalAgent: "build",
      resolveBridge: () => true,
      subagentPort: port,
      readContinuation: async (id) => ({
        kind: "identified",
        identity: { sessionID: id, parentID, agent: "executor-2" },
      }),
    })
    const toolRes = await cancelHandler({ sessionID: childID }, new AbortController().signal)
    expect(toolRes.isError).toBeUndefined()
    const payload: unknown = JSON.parse(toolRes.content[0]?.text ?? "{}")
    expect(isRecord(payload)).toBe(true)
    const children = isRecord(payload) && Array.isArray(payload["children"]) ? payload["children"] : []
    const first = children[0]
    expect(isRecord(first)).toBe(true)
    if (isRecord(first)) {
      expect(first["stepCount"]).toBe(66)
      expect(first["completedToolCount"]).toBe(47)
      expect(first["totalToolCount"]).toBe(48)
      expect(first["lastToolName"]).toBe("bash")
      expect(first["reasoningCount"]).toBe(17)
      expect(first["textChars"]).toBe(7_406)
    }
  })

  test("1b. Turn-2 stale row.outcome guard resets Turn-1 counters and still interrupts active Turn-2 ACP work, while settled children are never interrupted", async () => {
    const cwd = scratchDir("seam1-turn2-")
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    const parentID = "ses_parent_turn2"
    const runningChildID = "ses_child_turn2_running"
    const settledChildID = "ses_child_turn1_settled"
    const now = Date.now()
    const interruptedIds: string[] = []

    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === runningChildID) {
        return {
          id: runningChildID,
          parentID,
          outcome: "succeeded",
          time: { created: now - 60_000, idle: now - 30_000, busy: now - 5_000, updated: now - 1_000 },
        }
      }
      if (sessionID === settledChildID) {
        return {
          id: settledChildID,
          parentID,
          outcome: "succeeded",
          time: { created: now - 60_000, busy: now - 40_000, idle: now - 20_000, updated: now - 20_000 },
        }
      }
      return { id: sessionID, agent: "build", location: { directory: cwd } }
    })

    Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) => {
      if (sessionID === runningChildID) {
        return [
          { type: "user", time: { created: now - 55_000 }, content: [{ type: "text", text: "Turn 1" }] },
          {
            type: "assistant",
            time: { created: now - 54_000, completed: now - 31_000 },
            content: [
              { type: "tool", name: "old_tool", state: { status: "completed" }, time: { created: now - 53_000, completed: now - 52_000 } },
              { type: "text", text: "Turn 1 done" },
            ],
          },
          { type: "idle", outcome: "succeeded", time: { created: now - 30_000 } },
          // Post-idle continuation on Turn 2 without a new user row (e.g. synthetic wake)
          {
            type: "assistant",
            time: { created: now - 4_000 },
            content: [
              { type: "tool", name: "read", time: { created: now - 3_500, completed: now - 3_000 } },
              { type: "tool", name: "edit", state: { status: "completed" }, time: { created: now - 2_500, completed: now - 2_000 } },
              { type: "reasoning", text: "checking", time: { created: now - 1_500 } },
            ],
          },
        ]
      }
      return [
        { type: "user", time: { created: now - 50_000 }, content: [{ type: "text", text: "Done task" }] },
        {
          type: "assistant",
          time: { created: now - 49_000, completed: now - 21_000 },
          content: [
            { type: "tool", name: "glob", state: { status: "completed" }, time: { created: now - 48_000, completed: now - 47_000 } },
            { type: "tool", name: "read", state: { status: "completed" }, time: { created: now - 46_000, completed: now - 45_000 } },
            { type: "reasoning", text: "thought", time: { created: now - 44_000, completed: now - 43_000 } },
            { type: "text", text: "All complete!" },
          ],
        },
        { type: "idle", outcome: "succeeded", time: { created: now - 20_000 } },
      ]
    })

    Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
      interruptedIds.push(sessionID)
    })
    Reflect.set(host.context.session, "wait", async () => {})

    const res = await cancelSubagentsOnHost(host.context, {
      parentSessionID: parentID,
      sessionIDs: [runningChildID, settledChildID],
    })

    // Only runningChildID is interrupted; settledChildID stays untouched.
    expect(interruptedIds).toEqual([runningChildID])
    expect(res.status).toBe("running")
    const runningSnap = res.children.find((c) => c.sessionID === runningChildID)
    const settledSnap = res.children.find((c) => c.sessionID === settledChildID)

    expect(runningSnap?.status).toBe("running")
    expect(runningSnap?.phase).toBe("thinking")
    expect(runningSnap?.totalToolCount).toBe(2)
    expect(runningSnap?.completedToolCount).toBe(2)
    expect(runningSnap?.lastToolName).toBe("edit")
    expect(runningSnap?.reasoningCount).toBe(1)
    expect(runningSnap?.textChars).toBe(0)
    expect(runningSnap?.stepCount).toBe(3)

    expect(settledSnap?.status).toBe("completed")
    expect(settledSnap?.totalToolCount).toBe(2)
    expect(settledSnap?.completedToolCount).toBe(2)
    expect(settledSnap?.lastToolName).toBe("read")
    expect(settledSnap?.reasoningCount).toBe(1)
    expect(settledSnap?.textChars).toBe(13)
    expect(settledSnap?.stepCount).toBe(4)
  })

  test("1c. A2: cancelSubagentsOnHost bounds hanging session.interrupt under shared deadline and reports rejected/unavailable interrupts honestly", async () => {
    const now = Date.now()
    const makeRunningHost = (cwd: string, parentID: string, childID: string) => {
      const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
        if (sessionID === childID) {
          return {
            id: childID,
            parentID,
            agent: "executor-2",
            time: { created: now - 10_000, busy: now - 5_000, updated: now - 1_000 },
          }
        }
        return { id: sessionID, agent: "build", location: { directory: cwd } }
      })
      Reflect.set(host.context.session, "context", async () => [
        { type: "user", time: { created: now - 5_000 }, content: [{ type: "text", text: "work" }] },
        {
          type: "assistant",
          time: { created: now - 4_000 },
          content: [{ type: "tool", name: "bash", state: { status: "running" }, time: { created: now - 2_000 } }],
        },
      ])
      return host
    }

    // 1. Rejected interrupt must NOT be misreported as "Cancellation requested ... still winding down".
    const rejHost = makeRunningHost(scratchDir("seam1-a2-rej-"), "ses_p_rej", "ses_c_rej")
    Reflect.set(rejHost.context.session, "interrupt", async () => {
      throw new Error("host interrupt denied")
    })
    Reflect.set(rejHost.context.session, "wait", async () => {})
    const rejRes = await cancelSubagentsOnHost(rejHost.context, {
      parentSessionID: "ses_p_rej",
      sessionIDs: ["ses_c_rej"],
    })
    expect(rejRes.status).toBe("error")
    expect(rejRes.children[0]?.output).toContain("host interrupt denied")
    expect(rejRes.children[0]?.output).not.toContain("Cancellation requested")
    expect(rejRes.children[0]?.output).not.toContain("still winding down")

    // 2. Unavailable session.interrupt must NOT be misreported as "Cancellation requested ... still winding down".
    const unavailHost = makeRunningHost(scratchDir("seam1-a2-unavail-"), "ses_p_unavail", "ses_c_unavail")
    Reflect.deleteProperty(unavailHost.context.session, "interrupt")
    Reflect.set(unavailHost.context.session, "wait", async () => {})
    const unavailRes = await cancelSubagentsOnHost(unavailHost.context, {
      parentSessionID: "ses_p_unavail",
      sessionIDs: ["ses_c_unavail"],
    })
    expect(unavailRes.status).toBe("error")
    expect(unavailRes.children[0]?.output).toContain("unavailable")
    expect(unavailRes.children[0]?.output).not.toContain("Cancellation requested")
    expect(unavailRes.children[0]?.output).not.toContain("still winding down")

    // 3. Hanging session.interrupt MUST be bounded by signal abort AND by the shared cancellation deadline!
    const hangHost = makeRunningHost(scratchDir("seam1-a2-hang-"), "ses_p_hang", "ses_c_hang")
    Reflect.set(hangHost.context.session, "interrupt", () => new Promise<void>(() => {}))
    Reflect.set(hangHost.context.session, "wait", () => new Promise<void>(() => {}))
    const ac = new AbortController()
    const abortTimer = setTimeout(() => ac.abort(), 40)
    const started = Date.now()
    const hangRes = await cancelSubagentsOnHost(
      hangHost.context,
      { parentSessionID: "ses_p_hang", sessionIDs: ["ses_c_hang"] },
      ac.signal,
    )
    clearTimeout(abortTimer)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(hangRes.status).toBe("error")
    expect(hangRes.children[0]?.output).not.toContain("Cancellation requested")
    expect(hangRes.children[0]?.output).not.toContain("still winding down")

    // 4. Hanging session.interrupt without an AbortSignal MUST still complete within CANCEL_SETTLE_WAIT_MS!
    const deadlineStarted = Date.now()
    const deadlineRes = await cancelSubagentsOnHost(hangHost.context, {
      parentSessionID: "ses_p_hang",
      sessionIDs: ["ses_c_hang"],
    })
    expect(Date.now() - deadlineStarted).toBeLessThan(4_000)
    expect(deadlineRes.status).toBe("error")
    expect(deadlineRes.children[0]?.output).toContain("timed out")
    expect(deadlineRes.children[0]?.output).not.toContain("Cancellation requested")
    expect(deadlineRes.children[0]?.output).not.toContain("still winding down")
  })

  test("1d. SA-M1: cancelSubagentsOnHost bounds lineage get, initial inspection, and final activity refresh under one shared deadline and AbortSignal", async () => {
    const now = Date.now()

    // 1. Hanging lineage session.get must abort promptly on AbortSignal!
    {
      const host = pluginHostDouble({ storage: hostStorage(), directory: scratchDir("seam1-sam1-lineage-") })
      Reflect.set(host.context.session, "get", () => new Promise<never>(() => {}))
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 30)
      const started = Date.now()
      await expect(
        cancelSubagentsOnHost(
          host.context,
          { parentSessionID: "ses_p_lin", sessionIDs: ["ses_c_lin"] },
          ac.signal,
        ),
      ).rejects.toThrow(/aborted/i)
      clearTimeout(timer)
      expect(Date.now() - started).toBeLessThan(1_000)
    }

    // 2. Hanging initial activity inspection (session.context) must abort promptly on AbortSignal!
    {
      const host = pluginHostDouble({ storage: hostStorage(), directory: scratchDir("seam1-sam1-init-") })
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        parentID: "ses_p_init",
        time: { created: now - 5_000, busy: now - 2_000 },
      }))
      Reflect.set(host.context.session, "context", () => new Promise<never>(() => {}))
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 30)
      const started = Date.now()
      await expect(
        cancelSubagentsOnHost(
          host.context,
          { parentSessionID: "ses_p_init", sessionIDs: ["ses_c_init"] },
          ac.signal,
        ),
      ).rejects.toThrow(/aborted/i)
      clearTimeout(timer)
      expect(Date.now() - started).toBeLessThan(1_000)
    }

    // 3. Hanging final activity inspection after interrupt succeeds must be bounded by AbortSignal
    //    AND preserve last verified snapshot with status: "error"!
    {
      const host = pluginHostDouble({ storage: hostStorage(), directory: scratchDir("seam1-sam1-final-abort-") })
      let contextCalls = 0
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        parentID: "ses_p_fin",
        time: { created: now - 10_000, busy: now - 5_000, updated: now - 1_000 },
      }))
      Reflect.set(host.context.session, "context", async () => {
        contextCalls += 1
        if (contextCalls === 1) {
          return [
            { type: "user", time: { created: now - 5_000 }, content: [{ type: "text", text: "work" }] },
            {
              type: "assistant",
              time: { created: now - 4_000 },
              content: [{ type: "tool", name: "bash", state: { status: "running" }, time: { created: now - 2_000 } }],
            },
          ]
        }
        return await new Promise<never>(() => {})
      })
      Reflect.set(host.context.session, "interrupt", async () => {})
      Reflect.set(host.context.session, "wait", async () => {})

      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 40)
      const started = Date.now()
      const res = await cancelSubagentsOnHost(
        host.context,
        { parentSessionID: "ses_p_fin", sessionIDs: ["ses_c_fin"] },
        ac.signal,
      )
      clearTimeout(timer)
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(res.status).toBe("error")
      expect(res.children[0]?.sessionID).toBe("ses_c_fin")
      expect(res.children[0]?.activeTools).toEqual(["bash"])
      expect(res.children[0]?.output).not.toContain("still winding down")
    }

    // 4. Hanging final activity inspection after interrupt rejects must be bounded by shared CANCEL_SETTLE_WAIT_MS
    //    (without AbortSignal) and preserve the interrupt failure + last verified snapshot cleanly!
    {
      const host = pluginHostDouble({ storage: hostStorage(), directory: scratchDir("seam1-sam1-final-deadline-") })
      let contextCalls = 0
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        parentID: "ses_p_dl",
        time: { created: now - 10_000, busy: now - 5_000, updated: now - 1_000 },
      }))
      Reflect.set(host.context.session, "context", async () => {
        contextCalls += 1
        if (contextCalls === 1) {
          return [
            { type: "user", time: { created: now - 5_000 }, content: [{ type: "text", text: "work" }] },
            {
              type: "assistant",
              time: { created: now - 4_000 },
              content: [{ type: "tool", name: "grep", state: { status: "running" }, time: { created: now - 2_000 } }],
            },
          ]
        }
        return await new Promise<never>(() => {})
      })
      Reflect.set(host.context.session, "interrupt", async () => {
        throw new Error("interrupt failed cleanly")
      })

      const started = Date.now()
      const res = await cancelSubagentsOnHost(host.context, {
        parentSessionID: "ses_p_dl",
        sessionIDs: ["ses_c_dl"],
      })
      expect(Date.now() - started).toBeLessThan(4_000)
      expect(res.status).toBe("error")
      expect(res.children[0]?.activeTools).toEqual(["grep"])
      expect(res.children[0]?.output).toContain("interrupt failed cleanly")
    }

    // 5. Pass-2 M1: Mixed-batch final refresh retains confirmed sibling snapshots under both abort and shared deadline!
    for (const mode of ["abort", "deadline"] as const) {
      const host = pluginHostDouble({ storage: hostStorage(), directory: "/tmp/p2-m1-mixed" })
      const now = Date.now()
      let interrupted = false
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        parentID: "ses_p_mix",
        ...(sessionID === "ses_c_fast" && interrupted
          ? { outcome: "interrupted", time: { created: now - 10_000, idle: now - 100, updated: now - 100 } }
          : { time: { created: now - 10_000, busy: now - 5_000, updated: now - 1_000 } }),
      }))
      Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) => {
        if (!interrupted) {
          return [
            { type: "user", time: { created: now - 5_000 }, content: [{ type: "text", text: "run" }] },
            {
              type: "assistant",
              time: { created: now - 4_000 },
              content: [{ type: "tool", name: "grep", state: { status: "running" }, time: { created: now - 2_000 } }],
            },
          ]
        }
        if (sessionID === "ses_c_fast") {
          return [
            { type: "user", time: { created: now - 5_000 }, content: [{ type: "text", text: "run" }] },
            {
              type: "assistant",
              time: { created: now - 3_000, completed: now - 200 },
              content: [{ type: "text", text: "stopped cleanly" }],
            },
            { type: "idle", outcome: "interrupted", time: { created: now - 100 } },
          ]
        }
        return await new Promise<never>(() => {})
      })
      Reflect.set(host.context.session, "interrupt", async () => {
        interrupted = true
      })
      Reflect.set(host.context.session, "wait", async () => {})

      const ac = new AbortController()
      if (mode === "abort") {
        setTimeout(() => ac.abort(new Error("mix abort")), 60)
      }
      const res = await cancelSubagentsOnHost(
        host.context,
        { parentSessionID: "ses_p_mix", sessionIDs: ["ses_c_fast", "ses_c_hang"] },
        mode === "abort" ? ac.signal : undefined,
      )
      expect(res.status).toBe("error")
      const fast = res.children.find((c) => c.sessionID === "ses_c_fast")
      const hang = res.children.find((c) => c.sessionID === "ses_c_hang")
      expect(fast?.status).toBe("interrupted")
      expect(hang?.status).toBe("running")
      expect(hang?.output).toMatch(mode === "abort" ? /aborted/i : /timed out/i)
    }
  })
})

describe("ACP-V2-66 Seam 2: Shared-slot sibling cancel & auth-recycle isolation", () => {
  const openSharedSlotDriver = async (cwd: string, journalEntries: Record<string, unknown>[]) => {
    let closeCount = 0
    let sessionSeq = 0
    const promptDeferreds = new Map<string, { resolve: () => void }>()
    const promptEntered = new Map<string, () => void>()
    const host = pluginHostDouble({ storage: hostStorage(), directory: cwd })
    Reflect.set(host.context.agent, "list", async () => ({
      data: [{ id: "executor", mode: "subagent", hidden: false }],
    }))
    Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
      id: sessionID,
      agent: "build",
      location: { directory: cwd },
    }))
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd,
      storage: hostStorage(),
      bridge: true,
      subagentPort: createOpenCodeSubagentPort(host.context),
      bridgeJournal: (entry) => journalEntries.push(entry),
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
      spawnEngine: async () => ({
        alive: true,
        initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } },
        newSession: async () => {
          sessionSeq += 1
          return {
            sessionId: `foreign_seam2_${sessionSeq}`,
            modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          }
        },
        loadSession: async () => ({}),
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async (sessionId, _blocks, _signal) => {
          if (promptDeferreds.has(sessionId)) {
            promptEntered.get(sessionId)?.()
            promptEntered.delete(sessionId)
            await new Promise<void>((resolve) => {
              const entry = promptDeferreds.get(sessionId)
              if (entry !== undefined) entry.resolve = resolve
            })
          }
          return { stopReason: "end_turn" as const, text: "done", thoughts: "" }
        },
        cancel: async () => {
          // Peer accepts session/cancel without settling prompt -> hits settleBoundedCancel timeout.
        },
        close: async () => {
          closeCount += 1
        },
      }),
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)
    if (runtime === undefined) throw new Error("runtime missing")
    return {
      driver,
      runtime,
      getCloseCount: () => closeCount,
      hangSession: (foreignId: string): Promise<void> => {
        promptDeferreds.set(foreignId, { resolve: () => {} })
        return new Promise<void>((resolve) => {
          promptEntered.set(foreignId, resolve)
        })
      },
      releaseSession: (foreignId: string) => {
        const entry = promptDeferreds.get(foreignId)
        promptDeferreds.delete(foreignId)
        entry?.resolve()
      },
    }
  }

  const createSessionRunner = (driver: ReturnType<typeof createNativeDelegationDriver>) => {
    const ids = simulatedNativeIds(antigravityProfile.provider)
    const histories = new Map<
      string,
      Array<
        | { role: "user"; content: Array<{ type: "text"; text: string }> }
        | { role: "assistant"; content: Array<{ type: "text"; text: string }> }
      >
    >()
    const openStream = async (sessionID: string, text: string, abortSignal?: AbortSignal) => {
      const prior = histories.get(sessionID) ?? []
      const prompt: Array<
        | { role: "user"; content: Array<{ type: "text"; text: string }> }
        | { role: "assistant"; content: Array<{ type: "text"; text: string }> }
      > = [...prior, { role: "user", content: [{ type: "text", text }] }]
      const { stream } = await driver.doStream({
        prompt,
        ...(abortSignal === undefined ? {} : { abortSignal }),
        headers: {
          "x-opencode-session-id": sessionID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: ids.providerOptions(prompt, {
          role: { agent: "build", system: "", updates: [] },
        }),
      })
      return { prompt, reader: stream.getReader() }
    }
    const run = async (sessionID: string, text: string, abortSignal?: AbortSignal): Promise<void> => {
      const { prompt, reader } = await openStream(sessionID, text, abortSignal)
      let reply = ""
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === "text-delta") reply += value.delta
        }
      } catch {
        // Aborted stream closes or errors as expected.
      }
      histories.set(sessionID, [
        ...prompt,
        { role: "assistant", content: [{ type: "text", text: reply || "done" }] },
      ])
    }
    return { run, openStream }
  }

  test("2a. parent cancel timeout preserves shared slot for all sibling liveness states and recycles lone stalled slot", async () => {
    setTempEnv("HMOC_CANCEL_SETTLE_MS", "50")

    type SiblingScenario =
      | "sessionStarting"
      | "admissionPreempters"
      | "permissionRouter"
      | "pendingByRequestSingleSlot"
      | "backgroundSubagentBetweenSteps"
      | "loneStalledSlot"

    const scenarios: readonly SiblingScenario[] = [
      "sessionStarting",
      "admissionPreempters",
      "permissionRouter",
      "pendingByRequestSingleSlot",
      "backgroundSubagentBetweenSteps",
      "loneStalledSlot",
    ]

    for (const scenario of scenarios) {
      const cwd = scratchDir(`seam2-${scenario}-`)
      const entries: Record<string, unknown>[] = []
      const harness = await openSharedSlotDriver(cwd, entries)
      const { driver, runtime } = harness
      const runner = createSessionRunner(driver)

      // Turn 1 binds ses_parent -> foreign_seam2_1 on the shared slot.
      await runner.run("ses_parent", "boot parent")
      const slot = runtime.enginePool.liveSlots()[0]
      expect(slot).toBeDefined()
      if (slot === undefined) throw new Error("slot missing")

      // Set up any pre-turn sibling bindings, then start parent Turn 2 and wait until it enters prompt.
      let cleanupScenario: (() => void) | undefined
      if (scenario === "permissionRouter") {
        await runner.run("ses_sibling_perm", "boot sibling")
        const siblingForeign = [...slot.attached].find((fid) => fid !== "foreign_seam2_1")
        expect(siblingForeign).toBeDefined()
        if (siblingForeign !== undefined) {
          runtime.permissionRouter.registerChildSession(
            "fsub_child_route",
            {
              childSessionID: "ses_fsub_child_route",
              parentForeignSessionId: siblingForeign,
              parentNativeSessionId: "ses_sibling_perm",
              agentId: "executor",
              bootstrapReady: Promise.resolve(true),
              abortController: new AbortController(),
            },
            slot.accountId,
            true,
          )
          // Passive open Mode-B route with zero pending asks must NOT break driver.isIdle().
          expect(runtime.permissionRouter.hasPending()).toBe(false)
          expect(driver.isIdle()).toBe(true)
          const pendingTarget = await runtime.permissionRouter.resolveTarget("fsub_child_route", slot.accountId, true)
          expect(pendingTarget.kind).toBe("subagent")
          expect(runtime.permissionRouter.hasPending()).toBe(true)
          expect(driver.isIdle()).toBe(false)
          cleanupScenario = () => {
            if (pendingTarget.kind === "subagent" || pendingTarget.kind === "subagent-fallback") {
              pendingTarget.releaseAsk()
            }
            expect(runtime.permissionRouter.hasPending()).toBe(false)
            runtime.permissionRouter.unregisterChildSession("fsub_child_route", siblingForeign, slot.accountId, true)
          }
        }
      } else if (scenario === "backgroundSubagentBetweenSteps") {
        await runner.run("ses_bg_sibling", "step 1")
        runtime.ownershipRegistry.markBackgroundSubagent("ses_bg_sibling")
        cleanupScenario = () => {
          runtime.ownershipRegistry.clearBackgroundSubagent("ses_bg_sibling")
        }
      }

      // Hang parent Turn 2 and wait until it is executing on the foreign engine.
      const enteredPrompt = harness.hangSession("foreign_seam2_1")
      const { reader } = await runner.openStream("ses_parent", "hung turn 2")
      await enteredPrompt

      // Install in-flight sibling states while parent Turn 2 is executing.
      if (scenario === "sessionStarting") {
        slot.sessionStarting = new Promise(() => {})
        cleanupScenario = () => {
          slot.sessionStarting = undefined
        }
      } else if (scenario === "admissionPreempters") {
        runtime.admissionPreempters.set("ses_sibling_preempt", async () => {})
        cleanupScenario = () => {
          runtime.admissionPreempters.delete("ses_sibling_preempt")
        }
      } else if (scenario === "pendingByRequestSingleSlot") {
        runtime.pendingByRequest.set("req_single_slot", {
          foreignSessionID: "foreign_unmapped_sibling",
          childSessionID: "ses_sibling_pending",
          turnId: "turn_sib",
          toolCall: "tc_sib",
          identity: "id_sib",
          waiters: [],
          gateWaiters: new Map(),
        })
        cleanupScenario = () => {
          runtime.pendingByRequest.delete("req_single_slot")
        }
      }

      // Cancel the ReadableStream like OpenCode does on Esc -> triggers settleBoundedCancel (50ms).
      await reader.cancel()

      if (scenario === "loneStalledSlot") {
        expect(harness.getCloseCount()).toBe(1)
        expect(entries.some((e) => e["event"] === "session-cancel-timeout-isolated")).toBe(false)
      } else {
        expect(harness.getCloseCount()).toBe(0)
        expect(entries.some((e) => e["event"] === "session-cancel-timeout-isolated")).toBe(true)
      }

      cleanupScenario?.()
      harness.releaseSession("foreign_seam2_1")
      await driver.close()
    }
  })

  test("2b. admission-time self-exclusion prevents busy-pinned-engine self-deadlock on background subagent Turn 2 while blocking when another sibling is busy", async () => {
    const cwd = scratchDir("seam2-self-excl-")
    const entries: Record<string, unknown>[] = []
    const harness = await openSharedSlotDriver(cwd, entries)
    const { driver, runtime } = harness
    const runner = createSessionRunner(driver)

    await runner.run("ses_bg_self", "turn 1")
    const slot = runtime.enginePool.liveSlots()[0]
    expect(slot).toBeDefined()
    if (slot === undefined) throw new Error("slot missing")

    // Simulate ses_bg_self being an attached background subagent between steps (inFlight EMPTY!)
    // AND re-entering Turn 2 admission with admissionPreempters set.
    runtime.ownershipRegistry.markBackgroundSubagent("ses_bg_self")
    runtime.admissionPreempters.set("ses_bg_self", async () => {})
    slot.sessionPinnedArtifact = {
      path: "/fake/old-agy",
      realpath: "/fake/old-agy",
      sha256: "a".repeat(64),
      dependencies: [],
    }

    // Self-exclusion: ses_bg_self must NOT consider itself busy even with background mark + admissionPreempters.
    expect(isSlotBusy(runtime, slot, "ses_bg_self")).toBe(false)
    expect(() =>
      resolveAdmissionCoverage(
        runtime,
        {
          kind: "resolved",
          executable: "/fake/new-agy",
          argv: ["/fake/new-agy", "acp"],
          identity: { path: "/fake/new-agy", realpath: "/fake/new-agy", sha256: "b".repeat(64), dependencies: [] },
        },
        slot.accountId,
        "ses_bg_self",
      ),
    ).not.toThrow()

    // Another caller on the same slot MUST see ses_bg_self as busy (via background mark & admissionPreempters)
    // even when runtime.inFlight is completely empty!
    expect(runtime.inFlight.size).toBe(0)
    expect(isSlotBusy(runtime, slot, "ses_other_caller")).toBe(true)
    expect(() =>
      resolveAdmissionCoverage(
        runtime,
        {
          kind: "resolved",
          executable: "/fake/new-agy",
          argv: ["/fake/new-agy", "acp"],
          identity: { path: "/fake/new-agy", realpath: "/fake/new-agy", sha256: "b".repeat(64), dependencies: [] },
        },
        slot.accountId,
        "ses_other_caller",
      ),
    ).toThrow(/busy serving a pinned artifact/)

    // Also verify with inFlight admission entry present for ses_bg_self.
    runtime.inFlight.set("ses_bg_self", {
      phase: "admission",
      digest: "d1",
      signal: new AbortController().signal,
    })
    expect(isSlotBusy(runtime, slot, "ses_bg_self")).toBe(false)

    runtime.inFlight.delete("ses_bg_self")
    runtime.admissionPreempters.delete("ses_bg_self")
    runtime.ownershipRegistry.clearBackgroundSubagent("ses_bg_self")
  })

  test("2c. recycleIdleDriverEngine and isDriverIdleForAuthRecycle hold shared engine & MCP bridges open while a between-steps background subagent is live, then recycle cleanly once cleared", async () => {
    const cwd = scratchDir("seam2-auth-recycle-")
    const entries: Record<string, unknown>[] = []
    const harness = await openSharedSlotDriver(cwd, entries)
    const { driver, runtime } = harness
    const runner = createSessionRunner(driver)

    await runner.run("ses_bg_child_auth", "step 1")
    const slot = runtime.enginePool.liveSlots()[0]
    expect(slot).toBeDefined()
    if (slot === undefined) throw new Error("slot missing")

    // Open an active session MCP bridge to verify closeAllMcpBridges does not fire prematurely.
    const opened = await openRuntimeSessionMcpBridge(
      runtime,
      { capabilities: { initialized: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } } },
      { bridgeKey: "ses_bg_child_auth", parentSessionID: "ses_bg_child_auth" },
    )
    expect(opened.bridge).toBeDefined()
    expect(runtime.mcpBridges.size).toBe(1)

    // Between OpenCode runner steps: inFlight/activeStreams/settlingTurns are all empty,
    // ONLY ownershipRegistry.isBackgroundSubagent("ses_bg_child_auth") === true.
    runtime.ownershipRegistry.markBackgroundSubagent("ses_bg_child_auth")
    expect(runtime.inFlight.size).toBe(0)
    expect(runtime.activeStreams.size).toBe(0)
    expect(isSlotBusy(runtime, slot)).toBe(true)
    expect(isDriverIdleForAuthRecycle(runtime)).toBe(false)

    // Advance auth epoch -> triggers recycleIdleDriverEngine. Must NOT kill slot or close bridges!
    await observeAuthEpoch(runtime, runtime.knownAuthEpoch + 1)
    expect(harness.getCloseCount()).toBe(0)
    expect(runtime.mcpBridges.size).toBe(1)

    // Also verify retire() defers closing while the background child is live.
    await driver.retire()
    expect(runtime.closeStarted).toBe(false)
    expect(harness.getCloseCount()).toBe(0)

    // Once background subagent completes and clears, pendingAuthRecycle slot recycle AND
    // deferred driver.retire() closure MUST fire automatically with ZERO manual calls!
    runtime.ownershipRegistry.clearBackgroundSubagent("ses_bg_child_auth")
    expect(isSlotBusy(runtime, slot)).toBe(false)
    expect(isDriverIdleForAuthRecycle(runtime)).toBe(true)
    for (let i = 0; i < 60 && !runtime.closeStarted; i += 1) {
      await Bun.sleep(5)
    }
    expect(runtime.closeStarted).toBe(true)
    await runtime.closePromise
    expect(harness.getCloseCount()).toBe(1)
    expect(runtime.mcpBridges.size).toBe(0)

    // Verify teardown dispatch-cell deliverTerminal -> driver.noteChildTerminal automatically
    // clears background tracking and closes a retired driver after startupEvents.stop().
    const cwdTeardown = scratchDir("seam2-teardown-terminal-")
    const teardownEntries: Record<string, unknown>[] = []
    const teardownHarness = await openSharedSlotDriver(cwdTeardown, teardownEntries)
    const teardownRunner = createSessionRunner(teardownHarness.driver)
    await teardownRunner.run("ses_bg_teardown", "step 1")
    teardownHarness.runtime.ownershipRegistry.markBackgroundSubagent("ses_bg_teardown")
    const cell = createDispatchCell(antigravityProfile.provider, antigravityProfile.sentinelModel)
    const token = {}
    cell.adopt({ driver: teardownHarness.driver }, token, { resolveEndpoint: async () => undefined })
    await cell.retire(token)
    expect(teardownHarness.runtime.closeStarted).toBe(false)
    expect(teardownHarness.getCloseCount()).toBe(0)

    cell.deliverTerminal(undefined, "ses_bg_teardown")
    for (let i = 0; i < 60 && !teardownHarness.runtime.closeStarted; i += 1) {
      await Bun.sleep(5)
    }
    expect(teardownHarness.runtime.ownershipRegistry.isBackgroundSubagent("ses_bg_teardown")).toBe(false)
    expect(teardownHarness.runtime.closeStarted).toBe(true)
    await teardownHarness.runtime.closePromise
    expect(teardownHarness.getCloseCount()).toBe(1)
  })
})

describe("ACP-V2-66 Seam 3A: Post-abort racing distinct wake delivery & !shell non-misclassification", () => {
  const collectStreamParts = async (
    stream: ReadableStream<LanguageModelV3StreamPart>,
  ): Promise<readonly LanguageModelV3StreamPart[]> => {
    const reader = stream.getReader()
    const parts: LanguageModelV3StreamPart[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
    return parts
  }

  test("3a. distinct newly completed Child B & Child C <background-result> wakes serialize after Turn-2 claim instead of dropping to silentNoopStream, while duplicate wake A dedupes and deadline overflow refuses explicitly", async () => {
    setTempEnv("HMOC_ABORT_SETTLE_WAIT_MS", "400")
    const cwd = scratchDir("seam3a-distinct-wake-")
    const journals: Record<string, unknown>[] = []
    const promptTexts: string[] = []
    let promptCount = 0
    let settleTurn1: ((v: { stopReason: "cancelled"; text: string; thoughts: string }) => void) | undefined
    let settleTurn2: ((v: { stopReason: "end_turn"; text: string; thoughts: string }) => void) | undefined
    let settleTurn3: ((v: { stopReason: "end_turn"; text: string; thoughts: string }) => void) | undefined
    let turn1Started: (() => void) | undefined
    const turn1Ready = new Promise<void>((r) => { turn1Started = r })
    let turn2Started: (() => void) | undefined
    const turn2Ready = new Promise<void>((r) => { turn2Started = r })
    let turn3Started: (() => void) | undefined
    const turn3Ready = new Promise<void>((r) => { turn3Started = r })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: hostStorage(),
      bridgeJournal: (entry) => journals.push(entry),
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "for_3a_1",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async (_sid, content) => {
          promptCount += 1
          const text = typeof content === "string" ? content : ""
          promptTexts.push(text)
          if (promptCount === 1) {
            turn1Started?.()
            return new Promise((resolve) => { settleTurn1 = resolve })
          }
          if (promptCount === 2) {
            turn2Started?.()
            return new Promise((resolve) => { settleTurn2 = resolve })
          }
          if (promptCount === 3) {
            turn3Started?.()
            return new Promise((resolve) => { settleTurn3 = resolve })
          }
          return { stopReason: "end_turn" as const, text: `turn-${promptCount}`, thoughts: "" }
        },
        cancel: async () => {
          setTimeout(() => {
            settleTurn1?.({ stopReason: "cancelled", text: "", thoughts: "" })
          }, 20)
        },
        close: async () => {
          settleTurn1?.({ stopReason: "cancelled", text: "", thoughts: "" })
          settleTurn2?.({ stopReason: "end_turn", text: "", thoughts: "" })
          settleTurn3?.({ stopReason: "end_turn", text: "", thoughts: "" })
        },
      }),
    })
    cleanups.push(() => driver.close())

    const makeCall = (
      rows: readonly { readonly id: string; readonly kind: "user" | "synthetic" | "shell"; readonly text: string }[],
    ) => {
      const prompt = rows.map((row) => ({ role: "user" as const, content: [{ type: "text" as const, text: row.text }] }))
      return {
        prompt,
        headers: {
          "x-opencode-session-id": "ses_3a",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: {
          [devinProfile.provider]: {
            [NATIVE_CONSUMED_KEY]: {
              v: 1,
              evidence: "verified",
              rows: rows.map((row) => ({ id: row.id, kind: row.kind, text: row.text })),
              role: { agent: "build", system: "", updates: [] },
            },
          },
        },
      }
    }

    // Turn 1 starts, then gets interrupted via double-Esc and settles cleanly.
    const r1 = await driver.doStream(makeCall([{ id: "msg_u1", kind: "user", text: "launch children" }]))
    const p1 = collectStreamParts(r1.stream)
    await turn1Ready
    await driver.interruptSession?.("ses_3a", 10)
    await p1

    // Turn 2 claims the post-abort wake slot with Child A's <background-result>.
    const wakeA = `<background-result kind="subagent" sessionID="ses_child_a" state="completed">Child A result</background-result>`
    const r2 = await driver.doStream(
      makeCall([
        { id: "msg_u1", kind: "user", text: "launch children" },
        { id: "msg_bg_a", kind: "synthetic", text: wakeA },
      ]),
    )
    const p2 = collectStreamParts(r2.stream)
    await turn2Ready

    // Duplicate of Wake A arriving while Turn 2 is running MUST still dedupe to silentNoopStream.
    const dupA = await driver.doStream(
      makeCall([
        { id: "msg_u1", kind: "user", text: "launch children" },
        { id: "msg_bg_a", kind: "synthetic", text: wakeA },
      ]),
    )
    const dupAParts = await collectStreamParts(dupA.stream)
    expect(dupAParts.some((p) => p.type === "error")).toBe(false)
    expect(dupAParts.some((p) => p.type === "finish")).toBe(false)
    expect(journals.some((e) => e["event"] === "post-abort-wake-deduped")).toBe(true)

    // Meanwhile, genuinely NEW Child B and Child C complete AFTER Turn 1 settled while Turn 2 is still executing!
    const wakeB = `<background-result kind="subagent" sessionID="ses_child_b" state="completed">Child B result</background-result>`
    const wakeC = `<background-result kind="subagent" sessionID="ses_child_c" state="completed">Child C result</background-result>`
    const r3Promise = driver.doStream(
      makeCall([
        { id: "msg_u1", kind: "user", text: "launch children" },
        { id: "msg_bg_a", kind: "synthetic", text: wakeA },
        { id: "msg_bg_b", kind: "synthetic", text: wakeB },
      ]),
    )
    await Bun.sleep(15)
    const r4Promise = driver.doStream(
      makeCall([
        { id: "msg_u1", kind: "user", text: "launch children" },
        { id: "msg_bg_a", kind: "synthetic", text: wakeA },
        { id: "msg_bg_b", kind: "synthetic", text: wakeB },
        { id: "msg_bg_c", kind: "synthetic", text: wakeC },
      ]),
    )

    // Finish Turn 2 -> Child B MUST admit as Turn 3 (NOT dropped to silentNoopStream!).
    settleTurn2?.({ stopReason: "end_turn", text: "handled A", thoughts: "" })
    await p2
    const r3 = await r3Promise
    const p3 = collectStreamParts(r3.stream)
    await turn3Ready
    // Finish Turn 3 -> Child C (which survived postAbortWakes clear!) MUST admit as Turn 4!
    settleTurn3?.({ stopReason: "end_turn", text: "handled B", thoughts: "" })
    const p3Parts = await p3
    const r4 = await r4Promise
    const p4Parts = await collectStreamParts(r4.stream)

    expect(p3Parts.some((p) => p.type === "finish")).toBe(true)
    expect(p3Parts.some((p) => p.type === "error")).toBe(false)
    expect(p4Parts.some((p) => p.type === "finish")).toBe(true)
    expect(p4Parts.some((p) => p.type === "error")).toBe(false)
    expect(promptCount).toBe(4)
    expect(promptTexts[2]).toContain("Child B result")
    expect(promptTexts[3]).toContain("Child C result")
  })

  test("3b. !shell row after <background-result> is NOT misclassified as a wake, and deadline overflow on a distinct wake surfaces explicit busy refusal", async () => {
    setTempEnv("HMOC_ABORT_SETTLE_WAIT_MS", "60")
    const cwd = scratchDir("seam3a-shell-and-timeout-")
    let promptCount = 0
    let settleTurn1: ((v: { stopReason: "cancelled"; text: string; thoughts: string }) => void) | undefined
    let settleTurn2: ((v: { stopReason: "end_turn"; text: string; thoughts: string }) => void) | undefined
    let turn1Started: (() => void) | undefined
    const turn1Ready = new Promise<void>((r) => { turn1Started = r })
    let turn2Started: (() => void) | undefined
    const turn2Ready = new Promise<void>((r) => { turn2Started = r })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: hostStorage(),
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "for_3b_1",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async () => {
          promptCount += 1
          if (promptCount === 1) {
            turn1Started?.()
            return new Promise((resolve) => { settleTurn1 = resolve })
          }
          if (promptCount === 2) {
            turn2Started?.()
            return new Promise((resolve) => { settleTurn2 = resolve })
          }
          return { stopReason: "end_turn" as const, text: "ok", thoughts: "" }
        },
        cancel: async () => {
          setTimeout(() => settleTurn1?.({ stopReason: "cancelled", text: "", thoughts: "" }), 15)
        },
        close: async () => {
          settleTurn1?.({ stopReason: "cancelled", text: "", thoughts: "" })
          settleTurn2?.({ stopReason: "end_turn", text: "", thoughts: "" })
        },
      }),
    })
    cleanups.push(() => driver.close())

    const makeCall = (
      rows: readonly { readonly id: string; readonly kind: "user" | "synthetic" | "shell"; readonly text: string }[],
    ) => {
      const prompt = rows.map((row) => ({ role: "user" as const, content: [{ type: "text" as const, text: row.text }] }))
      return {
        prompt,
        headers: {
          "x-opencode-session-id": "ses_3b",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: {
          [devinProfile.provider]: {
            [NATIVE_CONSUMED_KEY]: {
              v: 1,
              evidence: "verified",
              rows: rows.map((row) => ({ id: row.id, kind: row.kind, text: row.text })),
              role: { agent: "build", system: "", updates: [] },
            },
          },
        },
      }
    }

    const r1 = await driver.doStream(makeCall([{ id: "msg_u1", kind: "user", text: "start" }]))
    const p1 = collectStreamParts(r1.stream)
    await turn1Ready
    await driver.interruptSession?.("ses_3b", 11)
    await p1

    const wakeA = `<background-result kind="subagent" sessionID="ses_child_a" state="completed">Child A</background-result>`
    const r2 = await driver.doStream(
      makeCall([
        { id: "msg_u1", kind: "user", text: "start" },
        { id: "msg_bg_a", kind: "synthetic", text: wakeA },
      ]),
    )
    const p2 = collectStreamParts(r2.stream)
    await turn2Ready

    // 1. A `!shell` row (`kind: "shell"`) trailing `<background-result>` MUST NOT be misclassified as a wake
    // (both directly via inspectBackgroundResultWake and through the driver busy refusal).
    expect(
      inspectBackgroundResultWake([], {
        rows: [
          { id: "msg_bg_a", kind: "synthetic", text: wakeA },
          { id: "msg_sh_1", kind: "shell", text: "!git status" },
        ],
      }),
    ).toEqual({ isWake: false })
    expect(
      inspectBackgroundResultWake([], {
        rows: [
          { id: "msg_sh_1", kind: "shell", text: "!git status" },
          { id: "msg_bg_a", kind: "synthetic", text: wakeA },
        ],
      }),
    ).toEqual({ isWake: true, wakeId: "msg_bg_a" })
    const shellCall = await driver.doStream(
      makeCall([
        { id: "msg_u1", kind: "user", text: "start" },
        { id: "msg_bg_a", kind: "synthetic", text: wakeA },
        { id: "msg_sh_1", kind: "shell", text: "!git status" },
      ]),
    )
    const shellParts = await collectStreamParts(shellCall.stream)
    const shellError = shellParts.find((p) => p.type === "error")
    expect(shellError).toBeDefined()

    // 2. A distinct <background-result> wake whose wait exceeds HMOC_ABORT_SETTLE_WAIT_MS (60ms)
    // MUST surface explicit busy refusal instead of silently returning silentNoopStream.
    const wakeSlow = `<background-result kind="subagent" sessionID="ses_child_slow" state="completed">Slow B</background-result>`
    const overflowCall = await driver.doStream(
      makeCall([
        { id: "msg_u1", kind: "user", text: "start" },
        { id: "msg_bg_a", kind: "synthetic", text: wakeA },
        { id: "msg_bg_slow", kind: "synthetic", text: wakeSlow },
      ]),
    )
    const overflowParts = await collectStreamParts(overflowCall.stream)
    const overflowError = overflowParts.find((p) => p.type === "error")
    expect(overflowError).toBeDefined()

    settleTurn2?.({ stopReason: "end_turn", text: "done", thoughts: "" })
    await p2
  })
})

describe("ACP-V2-66 Seam 3B: Pre-firstToken cancelled-input replay guard & 6 lifecycle invariants", () => {
  const collectParts = async (
    stream: ReadableStream<LanguageModelV3StreamPart>,
  ): Promise<readonly LanguageModelV3StreamPart[]> => {
    const reader = stream.getReader()
    const parts: LanguageModelV3StreamPart[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
    return parts
  }

  const parseDeliveryEnvelope = (sentText: string): Record<string, unknown> | undefined => {
    const start = sentText.lastIndexOf("<native-delivery>\n")
    if (start === -1) return undefined
    const jsonStart = start + "<native-delivery>\n".length
    const end = sentText.indexOf("\n</native-delivery>", jsonStart)
    if (end === -1) return undefined
    const parsed: unknown = JSON.parse(sentText.slice(jsonStart, end))
    return isRecord(parsed) ? parsed : undefined
  }

  test("3c. antigravity never duplicates pre-firstToken cancelled prompts; devin replays pre-firstToken synthetic wakes in pending, user prompts as [cancelled before response] or sole pending, never replays post-firstToken cancels, and clears state on completion", async () => {
    // 1. Antigravity (persistsPreTokenCancelledPrompt: true) -> zero duplicate replay.
    {
      const cwd = scratchDir("seam3b-agy-")
      const storage = hostStorage()
      const prompts: string[] = []
      let settleCancelled: ((v: { stopReason: "cancelled"; text: string; thoughts: string }) => void) | undefined
      let turn1Entered: (() => void) | undefined
      const turn1Ready = new Promise<void>((r) => { turn1Entered = r })

      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd,
        storage,
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({
          kind: "resolved" as const,
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
        }),
        spawnEngine: async () => ({
          alive: true,
          newSession: async () => ({
            sessionId: "for_agy_3b",
            modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
          }),
          loadSession: async () => ({}),
          setMode: async () => {},
          setConfigOption: async () => [],
          prompt: async (_sid, content) => {
            prompts.push(typeof content === "string" ? content : "")
            if (prompts.length === 1) {
              turn1Entered?.()
              return new Promise((resolve) => { settleCancelled = resolve })
            }
            return { stopReason: "end_turn" as const, text: "agy ok", thoughts: "" }
          },
          cancel: async () => {
            settleCancelled?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
          close: async () => {
            settleCancelled?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
        }),
      })
      cleanups.push(() => driver.close())

      const makeAgyCall = (rows: readonly { readonly id: string; readonly kind: "user" | "synthetic"; readonly text: string }[]) => ({
        prompt: rows.map((r) => ({ role: "user" as const, content: [{ type: "text" as const, text: r.text }] })),
        headers: { "x-opencode-session-id": "ses_agy_3b", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: {
          [antigravityProfile.provider]: {
            [NATIVE_CONSUMED_KEY]: {
              v: 1,
              evidence: "verified",
              rows: rows.map((r) => ({ id: r.id, kind: r.kind, text: r.text })),
              role: { agent: "build", system: "", updates: [] },
            },
          },
        },
      })

      const r1 = await driver.doStream(makeAgyCall([{ id: "msg_a1", kind: "user", text: "first prompt" }]))
      const p1 = collectParts(r1.stream)
      await turn1Ready
      await driver.interruptSession?.("ses_agy_3b")
      await p1

      const afterCancel = readSessionBindingDocument(await storage.get("root-bindings/ses_agy_3b"))
      expect(afterCancel.kind).toBe("ok")
      if (afterCancel.kind === "ok" && afterCancel.binding.kind === "owned-trajectory") {
        expect(afterCancel.binding.inputDispositions).toEqual({ msg_a1: "cancelled" })
        expect(afterCancel.binding.replayableCancelledInputs).toBeUndefined()
      }

      const r2 = await driver.doStream(
        makeAgyCall([
          { id: "msg_a1", kind: "user", text: "first prompt" },
          { id: "msg_a2", kind: "user", text: "second prompt" },
        ]),
      )
      await collectParts(r2.stream)
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain("second prompt")
      expect(prompts[1]).not.toContain("first prompt")
    }

    // 2. Devin (persistsPreTokenCancelledPrompt unset) -> synthetic wake replays in pending,
    // user prompt replays as [cancelled before response] when followed by newer prompt (or pending if sole),
    // post-firstToken cancel NEVER replays, and completed Turn N+1 clears dispositions & replayable list.
    {
      const cwd = scratchDir("seam3b-devin-")
      const storage = hostStorage()
      const prompts: string[] = []
      let emitUpdate: ((update: { readonly kind: "message"; readonly text: string }, meta: Record<string, unknown>) => void) | undefined
      let cancelOnNextPrompt = false
      let emitTokenBeforeCancel = false
      let pendingCancel: ((v: { stopReason: "cancelled"; text: string; thoughts: string }) => void) | undefined
      let promptEntered: (() => void) | undefined

      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage,
        sessionParentage: async () => ({ kind: "root" as const }),
        roleScope: async () => ({
          kind: "resolved" as const,
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
        }),
        spawnEngine: async (input) => {
          emitUpdate = (update) => {
            input.events.onUpdate?.(
              "for_devin_3b",
              { sessionUpdate: "agent_message_chunk", content: { type: "text", text: update.text } },
              {},
            )
          }
          return {
            alive: true,
            newSession: async () => ({
              sessionId: "for_devin_3b",
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            }),
            loadSession: async () => ({
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            }),
            setMode: async () => {},
            setConfigOption: async () => [],
            prompt: async (_sid, content) => {
              prompts.push(typeof content === "string" ? content : "")
              if (cancelOnNextPrompt) {
                cancelOnNextPrompt = false
                if (emitTokenBeforeCancel) {
                  emitTokenBeforeCancel = false
                  emitUpdate?.({ kind: "message", text: "partial token" }, {})
                }
                promptEntered?.()
                return new Promise((resolve) => { pendingCancel = resolve })
              }
              return { stopReason: "end_turn" as const, text: "devin ok", thoughts: "" }
            },
            cancel: async () => {
              pendingCancel?.({ stopReason: "cancelled", text: "", thoughts: "" })
            },
            close: async () => {
              pendingCancel?.({ stopReason: "cancelled", text: "", thoughts: "" })
            },
          }
        },
      })
      cleanups.push(() => driver.close())

      const makeDevinCall = (rows: readonly { readonly id: string; readonly kind: "user" | "synthetic"; readonly text: string }[]) => ({
        prompt: rows.map((r) => ({ role: "user" as const, content: [{ type: "text" as const, text: r.text }] })),
        headers: { "x-opencode-session-id": "ses_devin_3b", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: {
          [devinProfile.provider]: {
            [NATIVE_CONSUMED_KEY]: {
              v: 1,
              evidence: "verified",
              rows: rows.map((r) => ({ id: r.id, kind: r.kind, text: r.text })),
              role: { agent: "build", system: "", updates: [] },
            },
          },
        },
      })

      // Turn 1 completes normally.
      await collectParts((await driver.doStream(makeDevinCall([{ id: "msg_d1", kind: "user", text: "boot" }]))).stream)

      // Turn 2: synthetic <background-result> cancelled BEFORE firstToken.
      const wakeText = `<background-result kind="subagent" sessionID="ses_sub_x" state="completed">Child X output</background-result>`
      cancelOnNextPrompt = true
      const t2Ready = new Promise<void>((r) => { promptEntered = r })
      const t2 = collectParts(
        (await driver.doStream(
          makeDevinCall([
            { id: "msg_d1", kind: "user", text: "boot" },
            { id: "msg_d2_wake", kind: "synthetic", text: wakeText },
          ]),
        )).stream,
      )
      await t2Ready
      await driver.interruptSession?.("ses_devin_3b")
      await t2

      const afterT2 = readSessionBindingDocument(await storage.get("root-bindings/ses_devin_3b"))
      expect(afterT2.kind).toBe("ok")
      if (afterT2.kind === "ok" && afterT2.binding.kind === "owned-trajectory") {
        expect(afterT2.binding.inputDispositions).toEqual({ msg_d2_wake: "cancelled" })
        expect(afterT2.binding.replayableCancelledInputs).toEqual(["msg_d2_wake"])
      }

      // Turn 3: new user prompt arrives -> msg_d2_wake MUST re-deliver in pending alongside msg_d3,
      // consumedInputs stays deduped, and completion clears both inputDispositions and replayableCancelledInputs!
      await collectParts(
        (await driver.doStream(
          makeDevinCall([
            { id: "msg_d1", kind: "user", text: "boot" },
            { id: "msg_d2_wake", kind: "synthetic", text: wakeText },
            { id: "msg_d3", kind: "user", text: "continue please" },
          ]),
        )).stream,
      )
      const env3 = parseDeliveryEnvelope(prompts[2] ?? "")
      expect(env3).toBeDefined()
      const pending3 = Array.isArray(env3?.["pending"]) ? env3["pending"] : []
      expect(pending3.some((r) => isRecord(r) && r["id"] === "msg_d2_wake")).toBe(true)
      expect(pending3.some((r) => isRecord(r) && r["id"] === "msg_d3")).toBe(true)

      const afterT3 = readSessionBindingDocument(await storage.get("root-bindings/ses_devin_3b"))
      expect(afterT3.kind).toBe("ok")
      if (afterT3.kind === "ok" && afterT3.binding.kind === "owned-trajectory") {
        expect(afterT3.binding.consumedInputs).toEqual(["msg_d1", "msg_d2_wake", "msg_d3"])
        expect(afterT3.binding.inputDispositions).toBeUndefined()
        expect(afterT3.binding.replayableCancelledInputs).toBeUndefined()
      }

      // Turn 4: user prompt cancelled BEFORE firstToken -> followed by Turn 5 newer user prompt
      // surfaces Turn 4 ONCE as read-only `[cancelled before response]` in transcript (NOT pending!).
      cancelOnNextPrompt = true
      const t4Ready = new Promise<void>((r) => { promptEntered = r })
      const t4 = collectParts(
        (await driver.doStream(
          makeDevinCall([
            { id: "msg_d1", kind: "user", text: "boot" },
            { id: "msg_d2_wake", kind: "synthetic", text: wakeText },
            { id: "msg_d3", kind: "user", text: "continue please" },
            { id: "msg_d4_user", kind: "user", text: "delete old cache" },
          ]),
        )).stream,
      )
      await t4Ready
      await driver.interruptSession?.("ses_devin_3b")
      await t4

      await collectParts(
        (await driver.doStream(
          makeDevinCall([
            { id: "msg_d1", kind: "user", text: "boot" },
            { id: "msg_d2_wake", kind: "synthetic", text: wakeText },
            { id: "msg_d3", kind: "user", text: "continue please" },
            { id: "msg_d4_user", kind: "user", text: "delete old cache" },
            { id: "msg_d5_new", kind: "user", text: "actually keep cache" },
          ]),
        )).stream,
      )
      const env5 = parseDeliveryEnvelope(prompts[4] ?? "")
      const transcript5 = Array.isArray(env5?.["transcript"]) ? env5["transcript"] : []
      const pending5 = Array.isArray(env5?.["pending"]) ? env5["pending"] : []
      expect(
        transcript5.some(
          (r) =>
            isRecord(r) &&
            r["id"] === "msg_d4_user" &&
            typeof r["text"] === "string" &&
            r["text"].includes("[cancelled before response]") &&
            r["text"].includes("delete old cache"),
        ),
      ).toBe(true)
      expect(pending5.some((r) => isRecord(r) && r["id"] === "msg_d4_user")).toBe(false)
      expect(pending5.some((r) => isRecord(r) && r["id"] === "msg_d5_new")).toBe(true)

      // Turn 6: user prompt cancelled AFTER firstToken -> MUST NOT populate replayableCancelledInputs or replay!
      cancelOnNextPrompt = true
      emitTokenBeforeCancel = true
      const t6Ready = new Promise<void>((r) => { promptEntered = r })
      const t6 = collectParts(
        (await driver.doStream(
          makeDevinCall([
            { id: "msg_d1", kind: "user", text: "boot" },
            { id: "msg_d2_wake", kind: "synthetic", text: wakeText },
            { id: "msg_d3", kind: "user", text: "continue please" },
            { id: "msg_d4_user", kind: "user", text: "delete old cache" },
            { id: "msg_d5_new", kind: "user", text: "actually keep cache" },
            { id: "msg_d6_post_tok", kind: "user", text: "streamed prompt" },
          ]),
        )).stream,
      )
      await t6Ready
      await driver.interruptSession?.("ses_devin_3b")
      await t6

      const afterT6 = readSessionBindingDocument(await storage.get("root-bindings/ses_devin_3b"))
      expect(afterT6.kind).toBe("ok")
      if (afterT6.kind === "ok" && afterT6.binding.kind === "owned-trajectory") {
        expect(afterT6.binding.inputDispositions).toEqual({ msg_d6_post_tok: "cancelled" })
        expect(afterT6.binding.replayableCancelledInputs).toBeUndefined()
      }
    }
  })

  test("3d. replayableCancelledInputs lifecycle invariants: sole-frontier user pending replay, post-compaction non-resurrection, planSeed effectivePriorSet, healSettledWitness omission, and binding decoder validation", async () => {
    // 1. Sole-frontier pre-token cancelled user prompt re-delivers in pending with replayedInputs & deduped consumedInputs.
    const solePlan = planDelivery({
      stamp: {
        v: 1,
        evidence: "verified",
        rows: [{ id: "msg_sole", kind: "user", text: "retry me" }],
        system: [],
        role: { agent: "build", system: "", updates: [] },
      },
      prompt: [{ role: "user", text: "retry me" }],
      delivered: ["msg_sole"],
      dispositions: { msg_sole: "cancelled" },
      replayableCancelledInputs: ["msg_sole"],
    })
    expect(solePlan.kind).toBe("deliver")
    if (solePlan.kind === "deliver") {
      expect(solePlan.replayedInputs).toEqual(["msg_sole"])
      expect(solePlan.consumedInputs).toEqual(["msg_sole"])
      const env = parseDeliveryEnvelope(solePlan.text)
      const pending = Array.isArray(env?.["pending"]) ? env["pending"] : []
      expect(pending.some((r) => isRecord(r) && r["id"] === "msg_sole")).toBe(true)
    }

    // 1b. Repeated pre-firstToken cancels (msg_2 -> msg_3 -> retry with no newer frontier):
    // superseded msg_2 MUST stay in read-only transcript (`[cancelled before response]`), NEVER re-execute in pending;
    // only the latest replayable msg_3 goes to pending!
    const repeatedCancelPlan = planDelivery({
      stamp: {
        v: 1,
        evidence: "verified",
        rows: [
          { id: "msg_1", kind: "user", text: "boot" },
          { id: "msg_2", kind: "user", text: "delete prod cache" },
          { id: "msg_3", kind: "user", text: "just inspect status" },
        ],
        system: [],
        role: { agent: "build", system: "", updates: [] },
      },
      prompt: [
        { role: "user", text: "boot" },
        { role: "user", text: "delete prod cache" },
        { role: "user", text: "just inspect status" },
      ],
      delivered: ["msg_1", "msg_2", "msg_3"],
      dispositions: { msg_2: "cancelled", msg_3: "cancelled" },
      replayableCancelledInputs: ["msg_2", "msg_3"],
    })
    expect(repeatedCancelPlan.kind).toBe("deliver")
    if (repeatedCancelPlan.kind === "deliver") {
      expect(repeatedCancelPlan.replayedInputs).toEqual(["msg_2", "msg_3"])
      const env = parseDeliveryEnvelope(repeatedCancelPlan.text)
      const transcript = Array.isArray(env?.["transcript"]) ? env["transcript"] : []
      const pending = Array.isArray(env?.["pending"]) ? env["pending"] : []
      expect(pending.map((r) => (isRecord(r) ? r["id"] : undefined))).toEqual(["msg_3"])
      expect(
        transcript.filter(
          (r) =>
            isRecord(r) &&
            r["id"] === "msg_2" &&
            typeof r["text"] === "string" &&
            r["text"].startsWith("[cancelled before response] ") &&
            r["text"].includes("delete prod cache"),
        ),
      ).toHaveLength(1)
    }

    // 1c. deliveredSet symmetry: an ID in replayableCancelledInputs that was NOT in delivered
    // is handled once via `fresh` and NEVER duplicated into replayedPending/replayedInputs.
    const undeliveredReplayPlan = planDelivery({
      stamp: {
        v: 1,
        evidence: "verified",
        rows: [
          { id: "msg_d1", kind: "user", text: "already delivered" },
          { id: "msg_undelivered", kind: "user", text: "brand new prompt" },
        ],
        system: [],
        role: { agent: "build", system: "", updates: [] },
      },
      prompt: [
        { role: "user", text: "already delivered" },
        { role: "user", text: "brand new prompt" },
      ],
      delivered: ["msg_d1"],
      replayableCancelledInputs: ["msg_undelivered"],
    })
    expect(undeliveredReplayPlan.kind).toBe("deliver")
    if (undeliveredReplayPlan.kind === "deliver") {
      expect(undeliveredReplayPlan.replayedInputs).toBeUndefined()
      const env = parseDeliveryEnvelope(undeliveredReplayPlan.text)
      const pending = Array.isArray(env?.["pending"]) ? env["pending"] : []
      expect(pending.filter((r) => isRecord(r) && r["id"] === "msg_undelivered")).toHaveLength(1)
    }

    // 2. Post-compaction folded row NEVER resurrects from replayableCancelledInputs!
    const foldedPlan = planDelivery({
      stamp: {
        v: 1,
        evidence: "verified",
        rows: [{ id: "msg_after_compact", kind: "user", text: "fresh post-compaction" }],
        folded: [{ id: "msg_compacted_cancel", text: "old compacted prompt", kind: "user" }],
        system: [],
        role: { agent: "build", system: "", updates: [] },
      },
      prompt: [{ role: "user", text: "fresh post-compaction" }],
      delivered: ["msg_compacted_cancel"],
      dispositions: { msg_compacted_cancel: "cancelled" },
      replayableCancelledInputs: ["msg_compacted_cancel"],
    })
    expect(foldedPlan.kind).toBe("deliver")
    if (foldedPlan.kind === "deliver") {
      expect(foldedPlan.replayedInputs).toBeUndefined()
      expect(foldedPlan.text).not.toContain("old compacted prompt")
      expect(foldedPlan.text).toContain("fresh post-compaction")
    }

    // 3. planSeed respects effectivePriorSet = priorSet \ replayableSet so a cancelled unanswered history row delivers!
    const seedPlan = planSeed({
      stamp: {
        v: 1,
        evidence: "verified",
        rows: [
          { id: "msg_h1", kind: "user", text: "turn 1" },
          { id: "msg_h2_cancel", kind: "user", text: "cancelled turn 2" },
        ],
        history: [
          { id: "msg_h1", kind: "user", text: "turn 1" },
          { id: "msg_a1", kind: "assistant", text: "reply 1" },
          { id: "msg_h2_cancel", kind: "user", text: "cancelled turn 2" },
        ],
        system: [],
        role: { agent: "build", system: "", updates: [] },
      },
      prompt: [
        { role: "user", text: "turn 1" },
        { role: "assistant", text: "reply 1" },
        { role: "user", text: "cancelled turn 2" },
      ],
      priorCursor: ["msg_h1", "msg_h2_cancel"],
      dispositions: { msg_h2_cancel: "cancelled" },
      replayableCancelledInputs: ["msg_h2_cancel"],
      requireHistory: true,
    })
    expect(seedPlan.kind).toBe("deliver")
    if (seedPlan.kind === "deliver") {
      expect(seedPlan.replayedInputs).toEqual(["msg_h2_cancel"])
      expect(seedPlan.text).toContain("cancelled turn 2")
    }

    // 4. healSettledWitness omits stale inputDispositions AND replayableCancelledInputs when witness completed without them!
    const cwd = scratchDir("seam3b-heal-")
    const backing = new Map<string, unknown>()
    let failAckWrites = false
    let healedTurn2Write: unknown
    const flakyStorage = {
      get: async (key: string) => backing.get(key),
      set: async (key: string, value: unknown) => {
        if (failAckWrites && isRecord(value) && value["phase"] === "acknowledged") {
          throw new Error("simulated ack storage outage")
        }
        if (key === "root-bindings/ses_heal_3b" && isRecord(value) && value["turn"] === 2 && value["phase"] === "acknowledged") {
          healedTurn2Write = value
        }
        backing.set(key, value)
      },
      remove: async (key: string) => {
        backing.delete(key)
      },
    }
    let cancelNext = false
    let settleCancel: ((v: { stopReason: "cancelled"; text: string; thoughts: string }) => void) | undefined
    let entered: (() => void) | undefined
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: flakyStorage,
      sessionParentage: async () => ({ kind: "root" as const }),
      roleScope: async () => ({
        kind: "resolved" as const,
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "for_heal_3b",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async () => {
          if (cancelNext) {
            cancelNext = false
            entered?.()
            return new Promise((resolve) => { settleCancel = resolve })
          }
          return { stopReason: "end_turn" as const, text: "healed ok", thoughts: "" }
        },
        cancel: async () => {
          settleCancel?.({ stopReason: "cancelled", text: "", thoughts: "" })
        },
        close: async () => {
          settleCancel?.({ stopReason: "cancelled", text: "", thoughts: "" })
        },
      }),
    })
    cleanups.push(() => driver.close())

    const makeHealCall = (rows: readonly { readonly id: string; readonly kind: "user"; readonly text: string }[]) => ({
      prompt: rows.map((r) => ({ role: "user" as const, content: [{ type: "text" as const, text: r.text }] })),
      headers: { "x-opencode-session-id": "ses_heal_3b", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: {
        [devinProfile.provider]: {
          [NATIVE_CONSUMED_KEY]: {
            v: 1,
            evidence: "verified",
            rows: rows.map((r) => ({ id: r.id, kind: r.kind, text: r.text })),
            role: { agent: "build", system: "", updates: [] },
          },
        },
      },
    })

    // Turn 1 cancels pre-firstToken -> persists replayableCancelledInputs: ["msg_heal_1"]
    cancelNext = true
    const ready1 = new Promise<void>((r) => { entered = r })
    const p1 = collectParts((await driver.doStream(makeHealCall([{ id: "msg_heal_1", kind: "user", text: "cancel me" }]))).stream)
    await ready1
    await driver.interruptSession?.("ses_heal_3b")
    await p1

    // Turn 2 succeeds, but ack persist fails -> on-disk row stays `phase: "sent"` with stale `replayableCancelledInputs`,
    // while in-memory witness in `runtime.settledTurns` has completed without `replayableCancelledInputs`.
    failAckWrites = true
    await collectParts(
      (await driver.doStream(
        makeHealCall([
          { id: "msg_heal_1", kind: "user", text: "cancel me" },
          { id: "msg_heal_2", kind: "user", text: "complete me" },
        ]),
      )).stream,
    )
    failAckWrites = false

    // Turn 3 triggers healSettledWitness before proceeding -> healed binding MUST omit stale replayableCancelledInputs!
    await collectParts(
      (await driver.doStream(
        makeHealCall([
          { id: "msg_heal_1", kind: "user", text: "cancel me" },
          { id: "msg_heal_2", kind: "user", text: "complete me" },
          { id: "msg_heal_3", kind: "user", text: "turn 3" },
        ]),
      )).stream,
    )
    const healedTurn2Doc = readSessionBindingDocument(healedTurn2Write)
    expect(healedTurn2Doc.kind).toBe("ok")
    if (healedTurn2Doc.kind === "ok" && healedTurn2Doc.binding.kind === "owned-trajectory") {
      expect(healedTurn2Doc.binding.inputDispositions).toBeUndefined()
      expect(healedTurn2Doc.binding.replayableCancelledInputs).toBeUndefined()
    }
    const healedDoc = readSessionBindingDocument(await flakyStorage.get("root-bindings/ses_heal_3b"))
    expect(healedDoc.kind).toBe("ok")
    if (healedDoc.kind === "ok" && healedDoc.binding.kind === "owned-trajectory") {
      expect(healedDoc.binding.inputDispositions).toBeUndefined()
      expect(healedDoc.binding.replayableCancelledInputs).toBeUndefined()
    }

    // 5. readSessionBindingDocument validates replayableCancelledInputs strictly.
    const validDoc = readSessionBindingDocument({
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: "ses_dec",
      foreignSessionID: "for_dec",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "cancelled" },
      consumedInputs: ["msg_1"],
      inputDispositions: { msg_1: "cancelled" },
      replayableCancelledInputs: ["msg_1"],
    })
    expect(validDoc.kind).toBe("ok")
    if (validDoc.kind === "ok" && validDoc.binding.kind === "owned-trajectory") {
      expect(validDoc.binding.replayableCancelledInputs).toEqual(["msg_1"])
    }
    const corruptDoc = readSessionBindingDocument({
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: "ses_dec",
      foreignSessionID: "for_dec",
      turn: 1,
      phase: "acknowledged",
      digest: "d1",
      foreignAck: { turn: 1, stopReason: "cancelled" },
      replayableCancelledInputs: [42],
    })
    expect(corruptDoc.kind).toBe("corrupt")
  })
})

describe("ACP-V2-66 Seam 4: Redacted informative [resource ...] / resource_link observation rendering", () => {
  test("4a. decodeContentBlock and serializeToolBlock preserve description & sizeBytes, keep blob-only and description-only resources without retaining raw blob, and reject invalid sizes", () => {
    const payload = "hello spilled world!"
    const b64 = Buffer.from(payload, "utf8").toString("base64")
    const update = {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_res_1",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "resource",
            resource: { blob: b64, mimeType: "application/octet-stream" },
          },
        },
        {
          type: "content",
          content: {
            type: "resource",
            description: "Description-only spilled artifact",
          },
        },
        {
          type: "content",
          content: {
            type: "resource_link",
            name: "mcp_tool_output",
            uri: "file:///Users/alice/.gemini/mcp_output_1.txt",
            mimeType: "text/plain",
            description: "Spilled MCP response",
            size: 18_432,
          },
        },
        {
          type: "content",
          content: {
            type: "resource_link",
            name: "bad_size_resource",
            uri: "https://example.test/item",
            size: -5,
          },
        },
        {
          type: "content",
          content: {
            type: "resource_link",
            name: "zero_size_resource",
            size: 0,
          },
        },
      ],
    }

    const blocks = toolBlocks(update)
    expect(blocks).toHaveLength(5)
    expect(blocks[0]).toEqual({
      type: "resource",
      mimeType: "application/octet-stream",
      sizeBytes: payload.length,
    })
    expect("blob" in (blocks[0] ?? {})).toBe(false)
    expect(blocks[1]).toEqual({
      type: "resource",
      description: "Description-only spilled artifact",
    })
    expect(blocks[2]).toEqual({
      type: "resource",
      name: "mcp_tool_output",
      uri: "file:///Users/alice/.gemini/mcp_output_1.txt",
      mimeType: "text/plain",
      description: "Spilled MCP response",
      sizeBytes: 18_432,
    })
    expect(blocks[3]).toEqual({
      type: "resource",
      name: "bad_size_resource",
      uri: "https://example.test/item",
    })
    expect(blocks[4]).toEqual({
      type: "resource",
      name: "zero_size_resource",
      sizeBytes: 0,
    })

    // Verify serializeToolBlock inside foreignToolUpdate forwards description & sizeBytes symmetrically.
    const serialized = foreignToolUpdate(update)
    expect(serialized).toBeDefined()
    const rawBlocks = Array.isArray(serialized?.data.blocks) ? serialized.data.blocks : []
    expect(rawBlocks).toHaveLength(5)
    expect(rawBlocks[0]).toEqual({
      type: "resource",
      mimeType: "application/octet-stream",
      sizeBytes: payload.length,
    })
    expect(rawBlocks[2]).toEqual({
      type: "resource",
      name: "mcp_tool_output",
      uri: "file:///Users/alice/.gemini/mcp_output_1.txt",
      mimeType: "text/plain",
      description: "Spilled MCP response",
      sizeBytes: 18_432,
    })

    // Base64 byte-length validation: accepts padded, unpadded, base64url, and whitespace-wrapped;
    // rejects malformed / non-base64 inputs without fabricating sizeBytes.
    const validBase64Cases: ReadonlyArray<readonly [string, number]> = [
      ["Zg==", 1],
      ["Zm8=", 2],
      ["Zm9v", 3],
      ["Zg", 1],
      ["Zm8", 2],
      ["-_8=", 2],
      ["-_8", 2],
      ["Zm9v\n YmFy\r\n", 6],
    ]
    for (const [blob, expectedBytes] of validBase64Cases) {
      const parsed = toolBlocks({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_b64_ok",
        content: [{ type: "content", content: { type: "resource", resource: { blob } } }],
      })
      expect(parsed).toEqual([{ type: "resource", sizeBytes: expectedBytes }])
    }
    for (const badBlob of ["====", "a", "Zg==Zg==", "Zg=", "a==", "not!base64*", "   \n "]) {
      const parsed = toolBlocks({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_b64_bad",
        content: [{ type: "content", content: { type: "resource", resource: { name: "bad", blob: badBlob } } }],
      })
      expect(parsed).toEqual([{ type: "resource", name: "bad" }])
      // Blob-only resource with invalid base64 carries no valid identity/size and is dropped.
      const blobOnly = toolBlocks({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_b64_only",
        content: [{ type: "content", content: { type: "resource", resource: { blob: badBlob } } }],
      })
      expect(blobOnly).toEqual([])
    }
  })

  test("4b. reportedTextOutput and compactBlock render informative bounded summaries while redacting cross-OS home dirs, URL credentials, and bearer/API tokens across all fields", () => {
    const obs = createNativeObservations({
      identity: { childSessionID: "ses_obs_4b", foreignSessionID: "for_obs_4b", turn: 1 },
      profile: antigravityProfile,
    })

    const callFrame = foreignToolUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc_spill",
      name: "mcp_fetch",
      status: "in_progress",
      rawInput: { url: "https://example.test/data" },
    })
    expect(callFrame).toBeDefined()
    if (callFrame !== undefined) obs.observe(callFrame)

    const fakeJwt = testToken("eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".abcdefghij1234567890")
    const fakeKey = testToken("sk-ant-", "api03-secretvalue1234567890")
    const longDesc = `Spilled output at C:\\Users\\bob\\AppData\\Local\\out.txt with Bearer ${fakeJwt} and ${"z".repeat(400)}`
    const hostileMime = `text/plain; file=/Users/frank/secret.txt; Bearer ${fakeJwt}; ${"m".repeat(120)}`
    const hostileImgMime = `image/png; src=C:\\users\\grace\\pic.png; ${fakeKey}; ${"i".repeat(120)}`
    const hostileTerminalId = `term; C:\\users\\heidi\\bin ${fakeKey} ${"t".repeat(160)}`
    const crossOsText = [
      "winLower=C:\\users\\ivan\\doc.txt",
      "winPct=C%3A%5CUsers%5Cjudy\\secret.txt",
      "fileUpper=FILE:///users/karl/notes.md",
      "list=/Users/liam/a,/Users/mona/b;/home/nina/c,C:\\users\\oscar\\d;D:\\Users\\paul\\e",
      "pctPosix=%2F%55sers%2Fquinn%2Fprivate.txt",
    ].join("\n")

    const resultFrame = foreignToolUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_spill",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "resource_link",
            name: "mcp_tool_output",
            uri: "file:///Users/alice%20smith/.gemini/antigravity/mcp_output_42.txt?token=TOPSECRET99",
            mimeType: hostileMime,
            description: longDesc,
            size: 18_432,
          },
        },
        {
          type: "content",
          content: {
            type: "resource_link",
            uri: "file:///home/charlie/work/report.md",
            mimeType: "text/markdown",
          },
        },
        {
          type: "content",
          content: {
            type: "resource",
            resource: {
              uri: "file:///C%3A/Users/dave/docs/notes.txt",
              mimeType: "text/plain",
              text: `Inline token ${fakeKey} at /Users/eve/private/key.pem\n${crossOsText}`,
            },
          },
        },
        {
          type: "content",
          content: {
            type: "image",
            mimeType: hostileImgMime,
            uri: "FILE:///users/karl/img.png",
            data: "Zm9v",
          },
        },
        {
          type: "terminal",
          terminalId: hostileTerminalId,
        },
      ],
    })
    expect(resultFrame).toBeDefined()
    const effect = resultFrame === undefined ? { kind: "ignored" as const } : obs.observe(resultFrame)
    expect(effect.kind).toBe("accepted")
    if (effect.kind !== "accepted") return
    const resultPart = effect.parts.find((p) => p.type === "tool-result")
    expect(resultPart).toBeDefined()
    if (resultPart === undefined || resultPart.type !== "tool-result") return

    const output = isRecord(resultPart.result) && typeof resultPart.result["value"] === "string" ? resultPart.result["value"] : ""
    // Informative metadata present
    expect(output).toContain("mcp_tool_output")
    expect(output).toContain("text/plain")
    expect(output).toContain("18.0 KB")
    expect(output).toContain("~/.gemini/antigravity/mcp_output_42.txt?token=REDACTED")
    expect(output).toContain("~/work/report.md")
    expect(output).toContain("~/docs/notes.txt")
    expect(output).toContain("~/private/key.pem")
    expect(output).toContain("winLower=~\\doc.txt")
    expect(output).toContain("winPct=~\\secret.txt")
    expect(output).toContain("fileUpper=~/notes.md")
    expect(output).toContain("list=~/a,~/b;~/c,~\\d;~\\e")
    expect(output).toContain("pctPosix=~%2Fprivate.txt")
    expect(output).toContain("[REDACTED]")
    // Zero PII / home usernames / raw secrets leaked across text, mimeType, and terminalId
    for (const leaked of [
      "alice", "bob", "charlie", "dave", "eve", "frank", "grace", "heidi",
      "ivan", "judy", "karl", "liam", "mona", "nina", "oscar", "paul", "quinn",
      "TOPSECRET99", fakeJwt, fakeKey,
    ]) {
      expect(output).not.toContain(leaked)
    }

    // Verify compactBlock provenance metadata is redacted, bounded, and conditional on sizeBytes!
    const provMeta = resultPart.providerMetadata?.[antigravityProfile.provider]
    const snap = isRecord(provMeta) ? provMeta[antigravityProfile.observation.metaKey] : undefined
    const compactBlocks = isRecord(snap) && Array.isArray(snap["blocks"]) ? snap["blocks"] : []
    expect(compactBlocks).toHaveLength(5)

    const b0 = compactBlocks[0]
    expect(isRecord(b0)).toBe(true)
    if (isRecord(b0)) {
      expect(b0["name"]).toBe("mcp_tool_output")
      expect(b0["uri"]).toBe("~/.gemini/antigravity/mcp_output_42.txt?token=REDACTED")
      expect(b0["sizeBytes"]).toBe(18_432)
      expect(typeof b0["mimeType"]).toBe("string")
      if (typeof b0["mimeType"] === "string") {
        expect(b0["mimeType"].length).toBeLessThanOrEqual(80)
        expect(b0["mimeType"]).not.toContain("frank")
        expect(b0["mimeType"]).not.toContain(fakeJwt)
      }
      expect(typeof b0["description"]).toBe("string")
      if (typeof b0["description"] === "string") {
        expect(b0["description"].length).toBeLessThanOrEqual(240)
        expect(b0["description"]).not.toContain("bob")
        expect(b0["description"]).not.toContain(fakeJwt)
      }
    }

    const b1 = compactBlocks[1]
    expect(isRecord(b1)).toBe(true)
    if (isRecord(b1)) {
      expect(b1["uri"]).toBe("~/work/report.md")
      // sizeBytes MUST be omitted when absent!
      expect("sizeBytes" in b1).toBe(false)
    }

    const b2 = compactBlocks[2]
    expect(isRecord(b2)).toBe(true)
    if (isRecord(b2)) {
      expect(b2["uri"]).toBe("~/docs/notes.txt")
      expect("sizeBytes" in b2).toBe(false)
      expect(typeof b2["textChars"]).toBe("number")
    }

    const b3 = compactBlocks[3]
    expect(isRecord(b3)).toBe(true)
    if (isRecord(b3)) {
      expect(b3["type"]).toBe("image")
      expect(b3["uri"]).toBe("~/img.png")
      expect(typeof b3["mimeType"]).toBe("string")
      if (typeof b3["mimeType"] === "string") {
        expect(b3["mimeType"].length).toBeLessThanOrEqual(80)
        expect(b3["mimeType"]).not.toContain("grace")
        expect(b3["mimeType"]).not.toContain(fakeKey)
      }
    }

    const b4 = compactBlocks[4]
    expect(isRecord(b4)).toBe(true)
    if (isRecord(b4)) {
      expect(b4["type"]).toBe("terminal")
      expect(typeof b4["terminalId"]).toBe("string")
      if (typeof b4["terminalId"] === "string") {
        expect(b4["terminalId"].length).toBeLessThanOrEqual(120)
        expect(b4["terminalId"]).not.toContain("heidi")
        expect(b4["terminalId"]).not.toContain(fakeKey)
      }
    }
  })
})
