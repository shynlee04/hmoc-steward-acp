import { describe, expect, test } from "bun:test"
import { preserveUnknownSessionUpdate } from "../src/protocol/canonical"
import { createToolBridge, guardHarnessHost, HostCallbackRefused } from "../src/core/tool-bridge"
import type { CanonicalEffectGuard } from "../src/core/tool-bridge"

const tool = <T extends { readonly toolCallId: string }>(value: T): T => value

describe("canonical tool bridge", () => {
  test("sparse tool patches retain prior fields and explicit null clears them", () => {
    const bridge = createToolBridge()
    const first = bridge.observe({
      sessionUpdate: "tool_call_update",
      toolCallId: "call1",
      title: "Edit file",
      status: "in_progress",
      content: [{ type: "diff", changes: [{ operation: "modify", path: "/repo/a.ts" }] }],
      locations: [{ path: "/repo/a.ts", line: 2 }],
    })
    expect(first.parts).toEqual([{
      kind: "tool",
      tool: tool({
        toolCallId: "call1",
        title: "Edit file",
        status: "in_progress",
        content: [{ type: "diff", changes: [{ operation: "modify", path: "/repo/a.ts" }] }],
        locations: [{ path: "/repo/a.ts", line: 2 }],
      }),
    }])
    const second = bridge.observe({ sessionUpdate: "tool_call_update", toolCallId: "call1", status: "completed" })
    expect(second.parts).toEqual([{
      kind: "tool",
      tool: tool({
        toolCallId: "call1",
        title: "Edit file",
        status: "completed",
        content: [{ type: "diff", changes: [{ operation: "modify", path: "/repo/a.ts" }] }],
        locations: [{ path: "/repo/a.ts", line: 2 }],
      }),
    }])
    const cleared = bridge.observe({ sessionUpdate: "tool_call_update", toolCallId: "call1", title: null, content: [] })
    expect(cleared.parts).toEqual([{ kind: "tool", tool: { toolCallId: "call1", title: null, status: "completed", content: [], locations: [{ path: "/repo/a.ts", line: 2 }] } }])
  })

  test("terminal chunks append and unknown updates stay visible as named issues", () => {
    const bridge = createToolBridge()
    bridge.observe({ sessionUpdate: "terminal_update", terminalId: "term1", command: "pwd" })
    expect(bridge.observe({ sessionUpdate: "terminal_output_chunk", terminalId: "term1", data: "/repo" }).parts).toEqual([
      { kind: "terminal", terminal: { terminalId: "term1", command: "pwd", output: { data: "/repo" } } },
    ])
    const future = preserveUnknownSessionUpdate({ sessionUpdate: "future_update", detail: "kept" })
    if (future === undefined) throw new Error("future update was not preserved")
    expect(bridge.observe(future)).toEqual({
      parts: [],
      issues: ["unsupported-update:future_update"],
    })
  })

  test("plan_update projects both markdown and items checklists deterministically", () => {
    const bridge = createToolBridge()
    expect(bridge.observe({
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "md-1", content: "# Checklist\n- item" },
    })).toEqual({
      parts: [{ kind: "plan", planId: "md-1", content: "# Checklist\n- item" }],
      issues: [],
    })
    expect(bridge.observe({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "v1",
        entries: [
          { content: "Audit wire dialect", status: "completed", priority: "high" },
          { content: "Implement plan card", status: "in_progress", priority: "medium" },
          { content: "Run boundary suite", status: "pending", priority: "" },
          { content: "Drop obsolete shim", status: "cancelled", priority: "low" },
        ],
      },
    })).toEqual({
      parts: [{
        kind: "plan",
        planId: "v1",
        content: [
          "- [x] Audit wire dialect (high)",
          "- [~] Implement plan card (medium)",
          "- [ ] Run boundary suite",
          "- [-] Drop obsolete shim (low)",
        ].join("\n"),
      }],
      issues: [],
    })
    expect(bridge.observe({
      sessionUpdate: "plan_removed",
      planId: "v1",
    })).toEqual({
      parts: [{ kind: "plan-removed", planId: "v1" }],
      issues: [],
    })
    // ACP v1: unknown and duplicate plan_removed must be ignored with zero emitted parts.
    expect(bridge.observe({
      sessionUpdate: "plan_removed",
      planId: "v1",
    })).toEqual({
      parts: [],
      issues: [],
    })
    expect(bridge.observe({
      sessionUpdate: "plan_removed",
      planId: "unknown-plan-id",
    })).toEqual({
      parts: [],
      issues: [],
    })
  })

  test("host callbacks are refused before their effect and preserve denial attribution", async () => {
    let writes = 0
    const guard: CanonicalEffectGuard = {
      authorize: async ({ action }) => action === "edit"
        ? { kind: "deny", reason: "outside workspace", attribution: "workspace" }
        : { kind: "deny", reason: "sandbox denied", attribution: "os-permission" },
    }
    const host = guardHarnessHost({
      writeTextFile: async () => { writes += 1 },
      readTextFile: async () => ({ content: "secret" }),
    }, guard)
    await expect(host.writeTextFile!({ sessionId: "s1", path: "/outside/a", content: "x" })).rejects.toMatchObject({
      name: "HostCallbackRefused",
      attribution: "workspace",
    })
    await expect(host.readTextFile!({ sessionId: "s1", path: "/repo/a" })).rejects.toBeInstanceOf(HostCallbackRefused)
    expect(writes).toBe(0)
  })

  test("allowed host callbacks execute exactly the requested effect", async () => {
    const seen: string[] = []
    const host = guardHarnessHost({
      writeTextFile: async ({ path, content }) => { seen.push(`${path}:${content}`) },
    }, { authorize: async () => ({ kind: "allow" }) })
    await host.writeTextFile!({ sessionId: "s1", path: "/repo/a", content: "next" })
    expect(seen).toEqual(["/repo/a:next"])
  })
})
