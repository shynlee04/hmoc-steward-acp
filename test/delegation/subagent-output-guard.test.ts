import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  authorizeAndObserveSubagentToolCall,
  nativeBuiltinSelectionGuard,
  type SelectionObserver,
} from "../../src/delegation/builtin-subagent-guard"
import { createOpenCodeSubagentPort } from "../../src/delegation/subagent-port"
import { createOpenCodeSubagentHandler } from "../../src/opencode/mcp-bridge/subagent-tool"
import { createNativeSelectionObserver, decodeNativeSelectionStamp } from "../../src/opencode/selection-provenance"
import { hostStorage, pluginHostDouble } from "../support/plugin-host"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const withTempHost = () => {
  const dir = mkdtempSync(join(tmpdir(), "m4-subagent-output-"))
  const host = pluginHostDouble({ storage: hostStorage(), directory: dir })
  return {
    dir,
    host,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe("M4 R4.1 + ADR-021: wake-first async launch and settled subagent output/error extraction (BUG-14)", () => {
  test("executeSubagent launches async immediately even on legacy background=false, and cancelSubagents extracts trailing assistant text without interrupting settled children", async () => {
    const { dir, host, cleanup } = withTempHost()
    try {
      const childID = "ses_fg_text_1"
      let waitCalled = false
      const interrupts: string[] = []
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
        if (sessionID === childID) return { id: childID, parentID: "ses_parent_1", agent: "general", outcome: "succeeded" }
        return { id: sessionID, agent: "build", location: { directory: dir } }
      })
      Reflect.set(host.context.session, "wait", async () => { waitCalled = true })
      Reflect.set(host.context.session, "interrupt", async ({ sessionID }: { readonly sessionID: string }) => {
        interrupts.push(sessionID)
      })
      Reflect.set(host.context.session, "context", async () => [
        { id: "msg_u1", type: "user", text: "first turn" },
        {
          id: "msg_a1",
          type: "assistant",
          content: [{ type: "text", text: "stale turn 1 answer" }],
        },
        { id: "msg_idle1", type: "idle", outcome: "succeeded" },
        { id: "msg_u2", type: "user", text: "second turn" },
        {
          id: "msg_a2",
          type: "assistant",
          content: [
            { type: "reasoning", text: "internal thoughts" },
            { type: "tool", id: "call_1", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "raw" }] } },
            { type: "text", text: "Step one findings." },
            { type: "text", text: "" },
          ],
        },
        {
          id: "msg_a3",
          type: "assistant",
          content: [{ type: "text", text: "Final concise answer." }],
        },
        { id: "msg_idle2", type: "idle", outcome: "succeeded" },
      ])
      Reflect.set(host.context.tool, "list", async () => [
        {
          id: "subagent",
          execute: async () => ({ output: { status: "running", sessionID: childID, output: "running" } }),
        },
      ])

      const port = createOpenCodeSubagentPort(host.context)
      const launch = await port.executeSubagent(
        {
          parentSessionID: "ses_parent_1",
          agent: "general",
          description: "Inspect",
          prompt: "Inspect repo",
          background: false,
        },
        new AbortController().signal,
      )
      expect(launch).toEqual({ sessionID: childID, status: "running", output: "running" })
      expect(waitCalled).toBe(false)

      const cancelled = await port.cancelSubagents?.({
        parentSessionID: "ses_parent_1",
        sessionIDs: [childID],
      })
      expect(interrupts).toEqual([])
      expect(cancelled?.status).toBe("completed")
      expect(cancelled?.children[0]).toMatchObject({
        sessionID: childID,
        status: "completed",
        output: "Step one findings.\n\nFinal concise answer.",
      })
      expect(cancelled?.children[0]?.output).not.toContain("stale turn 1 answer")
      expect(cancelled?.children[0]?.output).not.toContain("Subagent completed (sessionID:")
    } finally {
      cleanup()
    }
  })

  test("executeViaSessionFallback returns async running immediately and cancelSubagents returns NO_TEXT for empty completed children", async () => {
    const { dir, host, cleanup } = withTempHost()
    try {
      let contextRows: readonly unknown[] = [
        { id: "msg_u1", type: "user", text: "run" },
        {
          id: "msg_a1",
          type: "assistant",
          content: [{ type: "text", text: "Fallback settled output." }],
        },
      ]
      Reflect.set(host.context.tool, "list", async () => [])
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
        if (sessionID === "ses_parent_fb") {
          return { id: sessionID, agent: "build", location: { directory: dir } }
        }
        return { id: sessionID, parentID: "ses_parent_fb", agent: "general", outcome: "succeeded" }
      })
      Reflect.set(host.context.session, "create", async () => ({ id: "ses_fb_out_1" }))
      Reflect.set(host.context.session, "prompt", async () => {})
      Reflect.set(host.context.session, "context", async () => contextRows)

      const port = createOpenCodeSubagentPort(host.context)
      const launched = await port.executeSubagent(
        {
          parentSessionID: "ses_parent_fb",
          agent: "general",
          description: "Fallback async",
          prompt: "Do work",
          background: false,
        },
        new AbortController().signal,
      )
      expect(launched).toEqual({
        sessionID: "ses_fb_out_1",
        status: "running",
        output: "running:ses_fb_out_1",
      })

      const withText = await port.cancelSubagents?.({
        parentSessionID: "ses_parent_fb",
        sessionIDs: ["ses_fb_out_1"],
      })
      expect(withText?.children[0]).toMatchObject({
        sessionID: "ses_fb_out_1",
        status: "completed",
        output: "Fallback settled output.",
      })

      contextRows = [
        { id: "msg_u2", type: "user", text: "run empty" },
        { id: "msg_a2", type: "assistant", content: [{ type: "text", text: "" }] },
        { id: "msg_idle2", type: "idle", outcome: "succeeded" },
      ]
      const emptyText = await port.cancelSubagents?.({
        parentSessionID: "ses_parent_fb",
        sessionIDs: ["ses_fb_out_1"],
      })
      expect(emptyText?.children[0]).toMatchObject({
        sessionID: "ses_fb_out_1",
        status: "completed",
        output: "Subagent completed without a text response.",
      })
    } finally {
      cleanup()
    }
  })

  test("cancelSubagents surfaces Idle and Assistant .error messages cleanly instead of silent completion", async () => {
    const { dir, host, cleanup } = withTempHost()
    try {
      const childID = "ses_fg_err_1"
      let sessionOutcome: "succeeded" | "failed" = "failed"
      let contextRows: readonly unknown[] = []
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => {
        if (sessionID === childID) return { id: childID, parentID: "ses_parent_err", agent: "general", outcome: sessionOutcome }
        return { id: sessionID, agent: "build", location: { directory: dir } }
      })
      Reflect.set(host.context.session, "context", async () => contextRows)

      const port = createOpenCodeSubagentPort(host.context)

      // Case 1: outcome="failed" with Idle.error
      sessionOutcome = "failed"
      contextRows = [
        { id: "msg_u1", type: "user", text: "go" },
        { id: "msg_idle1", type: "idle", outcome: "failed", error: { type: "APIError", message: "Upstream 503 overloaded" } },
      ]
      const failedIdle = await port.cancelSubagents?.({
        parentSessionID: "ses_parent_err",
        sessionIDs: [childID],
      })
      expect(failedIdle?.status).toBe("error")
      expect(failedIdle?.children[0]?.status).toBe("error")
      expect(failedIdle?.children[0]?.output).toContain("Upstream 503 overloaded")

      // Case 2: Assistant.error present even if session row reads succeeded
      sessionOutcome = "succeeded"
      contextRows = [
        { id: "msg_u2", type: "user", text: "go" },
        {
          id: "msg_a2",
          type: "assistant",
          content: [],
          error: { type: "ProviderError", message: "Token limit exceeded" },
        },
      ]
      const failedAssistant = await port.cancelSubagents?.({
        parentSessionID: "ses_parent_err",
        sessionIDs: [childID],
      })
      expect(failedAssistant?.status).toBe("error")
      expect(failedAssistant?.children[0]?.status).toBe("error")
      expect(failedAssistant?.children[0]?.output).toContain("Token limit exceeded")
    } finally {
      cleanup()
    }
  })
})

describe("M4 R4.2: unified authorizeAndObserveSubagentToolCall guard & observer (BUG-15)", () => {
  test("authorizeAndObserveSubagentToolCall runs guard before observers and fans out normalized subagent events", async () => {
    const order: string[] = []
    const observed: Array<Record<string, unknown>> = []
    const observerA: SelectionObserver = (event) => {
      order.push("observerA")
      observed.push(event)
    }
    const observerB: SelectionObserver = (event) => {
      order.push("observerB")
      observed.push(event)
    }

    await authorizeAndObserveSubagentToolCall({
      guard: () => {
        order.push("guard")
      },
      observers: [observerA, observerB],
      sessionID: "ses_parent_g",
      callID: "call_123",
      args: { agent: "general", model: "openai/gpt-6.2-sol", sessionID: "ses_child_prev" },
    })

    expect(order).toEqual(["guard", "observerA", "observerB"])
    expect(observed).toHaveLength(2)
    expect(observed[0]).toEqual({
      tool: "subagent",
      sessionID: "ses_parent_g",
      id: "call_123",
      input: { agent: "general", model: "openai/gpt-6.2-sol", sessionID: "ses_child_prev" },
    })

    // Guard failure prevents observers from firing.
    await expect(
      authorizeAndObserveSubagentToolCall({
        guard: nativeBuiltinSelectionGuard(),
        observers: [observerA],
        sessionID: "ses_parent_g",
        callID: "call_456",
        args: { agent: "general", model: "devin-native/swe-2" },
      }),
    ).rejects.toThrow("legacy-namespace-refused")
    expect(observed).toHaveLength(2)
  })

  test("createOpenCodeSubagentPort invokes guard + observers before builtin subagentTool.execute and correlates callID with selectionObserver", async () => {
    const { dir, host, cleanup } = withTempHost()
    try {
      const parentID = "ses_parent_obs"
      const childID = "ses_child_obs"
      const seenContextIDs: string[] = []
      const observer = createNativeSelectionObserver({
        harness: "antigravity",
        provider: "antigravity",
        sessionGet: async (sessionID) => {
          if (sessionID === parentID) return { id: parentID, agent: "build", location: { directory: dir } }
          if (sessionID === childID) return { id: childID, parentID, agent: "reviewer-2" }
          return undefined
        },
        agentGet: async () => ({
          data: { id: "reviewer-2", model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" } },
        }),
        now: () => new Date("2026-12-06T00:00:00.000Z"),
        id: () => "sel-mcp-1",
      })
      const secondaryEvents: Array<{ readonly id: string; readonly agent: string }> = []

      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        location: { directory: dir },
      }))
      Reflect.set(host.context.tool, "list", async () => [
        {
          id: "subagent",
          execute: async (_input: unknown, context: { readonly id: string }) => {
            seenContextIDs.push(context.id)
            observer.observeHostEvent({
              type: "session.tool.progress",
              data: { sessionID: parentID, id: context.id, metadata: { sessionID: childID } },
            })
            return { output: { status: "running", sessionID: childID, output: "running" } }
          },
        },
      ])

      const port = createOpenCodeSubagentPort(host.context)
      const unsubscribe = port.registerSelectionObserver("antigravity", observer.observeSubagentBefore)
      port.registerSelectionObserver("devin", (event) => {
        secondaryEvents.push({ id: event.id, agent: event.input.agent })
      })

      const mcpHandler = createOpenCodeSubagentHandler({
        parentSessionID: parentID,
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => true,
        subagentPort: createOpenCodeSubagentPort(host.context, {
          observers: () => [observer.observeSubagentBefore],
        }),
      })
      expect(mcpHandler).toBeDefined()

      // Legacy namespace is refused BEFORE subagentTool.execute runs.
      await expect(
        port.executeSubagent(
          {
            parentSessionID: parentID,
            agent: "general",
            description: "Legacy model",
            prompt: "Run",
            model: "devin-native/swe-2",
            background: true,
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow("legacy-namespace-refused")
      expect(seenContextIDs).toHaveLength(0)
      expect(secondaryEvents).toHaveLength(0)

      // Valid delegation observes matching callID and resolves exact provenance.
      const res = await port.executeSubagent(
        {
          parentSessionID: parentID,
          agent: "reviewer-2",
          description: "Review",
          prompt: "Check diff",
          model: "antigravity/gemini-4-neon#xhigh",
          background: true,
        },
        new AbortController().signal,
      )
      expect(res.sessionID).toBe(childID)
      expect(seenContextIDs).toHaveLength(1)
      expect(secondaryEvents).toEqual([{ id: seenContextIDs[0]!, agent: "reviewer-2" }])

      const model = { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" }
      observer.observeModelRequest({ sessionID: childID, agent: "reviewer-2", kind: "primary", model })
      const stamp = await observer.selectionFor({ sessionID: childID, agent: "reviewer-2", model })
      expect(stamp?.origin).toBe("explicit-model")
      expect(decodeNativeSelectionStamp(stamp)).toMatchObject({ kind: "ok" })

      unsubscribe()
    } finally {
      cleanup()
    }
  })

  test("createOpenCodeSubagentPort invokes guard + observers before executeViaSessionFallback and blocks invalid calls before permission.assert/session.create", async () => {
    const { dir, host, cleanup } = withTempHost()
    try {
      const parentID = "ses_parent_fb_guard"
      let permissionCalls = 0
      let createCalls = 0
      const observedEvents: Array<{ readonly sessionID: string; readonly agent: string; readonly model?: string }> = []

      Reflect.set(host.context.tool, "list", async () => [])
      Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        location: { directory: dir },
      }))
      Reflect.set(host.context.permission, "assert", async () => {
        permissionCalls += 1
      })
      Reflect.set(host.context.session, "create", async () => {
        createCalls += 1
        return { id: "ses_fb_created" }
      })
      Reflect.set(host.context.session, "prompt", async () => {})

      const port = createOpenCodeSubagentPort(host.context, {
        observers: [
          (event) => {
            observedEvents.push({
              sessionID: event.sessionID,
              agent: event.input.agent,
              ...(event.input.model === undefined ? {} : { model: event.input.model }),
            })
          },
        ],
      })

      // Legacy namespace is refused BEFORE permission.assert or session.create.
      await expect(
        port.executeSubagent(
          {
            parentSessionID: parentID,
            agent: "general",
            description: "Bad model",
            prompt: "Run",
            model: "antigravity-native/gemini-4-neon",
            background: true,
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow("legacy-namespace-refused")
      expect(permissionCalls).toBe(0)
      expect(createCalls).toBe(0)
      expect(observedEvents).toHaveLength(0)

      // Valid fallback delegation triggers observer before permission.assert + session.create.
      const ok = await port.executeSubagent(
        {
          parentSessionID: parentID,
          agent: "general",
          description: "Valid fallback",
          prompt: "Run",
          model: "openai/gpt-6.2-sol#xhigh",
          background: true,
        },
        new AbortController().signal,
      )
      expect(ok).toEqual({
        sessionID: "ses_fb_created",
        status: "running",
        output: "running:ses_fb_created",
      })
      expect(permissionCalls).toBe(1)
      expect(createCalls).toBe(1)
      expect(observedEvents).toEqual([
        { sessionID: parentID, agent: "general", model: "openai/gpt-6.2-sol#xhigh" },
      ])

      // Verify MCP handler surfaces guard refusal cleanly through subagentPort.
      Reflect.set(host.context.agent, "list", async () => ({
        data: [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }],
      }))
      const handler = createOpenCodeSubagentHandler({
        parentSessionID: parentID,
        harnessProviderID: "antigravity",
        internalAgent: "antigravity-delegate",
        resolveBridge: () => true,
        subagentPort: createOpenCodeSubagentPort(host.context),
      })
      const mcpErr = await handler(
        { agent: "general", model: "devin-native/swe-2", prompt: "Should fail" },
        new AbortController().signal,
      )
      expect(mcpErr.isError).toBe(true)
      const msg = isRecord(mcpErr.content[0]) ? String(mcpErr.content[0].text) : ""
      expect(msg).toContain("legacy-namespace-refused")
    } finally {
      cleanup()
    }
  })
})
