import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { foreignToolUpdate } from "../src/acp"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import type { DetachedSubagentWatcherEvent } from "../src/core/detached-subagent-watcher"
import type { NativePermissionRule, NativeSessionParentage } from "../src/core/permission-policy"
import type { SpawnEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { createForeignSubagentReplayRegistry } from "../src/opencode/foreign-subagent-replay"
import { createNativeObservations } from "../src/opencode/native-observations"
import {
  createForeignSubagentTracker,
  foreignChildDigest,
  foreignChildSessionID,
  type NativeForeignChildrenPort,
} from "../src/opencode/native-subagent-children"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativePermissionBridge,
} from "../src/opencode/provider-adapter"
import type { NativeDelegationEvents } from "../src/opencode/provider-types"
import { readSessionBindingDocument } from "../src/opencode/runtime/binding-format"
import { recordHostDecided } from "../src/opencode/runtime/permission-outcomes"
import { claimSubagentDelta, clearChildLaunch, handleSessionFacts, readToolHint, resolveHintOwnerScope } from "../src/opencode/runtime/session-events"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { createTurnReachabilityObserver, type TurnStreamState } from "../src/opencode/runtime/turn-settlement"
import { ownerScopeForChild, ownerScopeForRoot, toolKey, type OwnerScope } from "../src/opencode/tool-owner"
import { simulatedNativeIds } from "./support/native-inputs"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import {
  createTempCleanupBag,
  makeTempDir,
  waitUntil,
} from "./support/acp-v2-72-children"

const bags: Array<ReturnType<typeof createTempCleanupBag>> = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0).reverse()) await driver.close().catch(() => {})
  for (const bag of bags.splice(0)) await bag.cleanup()
})

const newBag = () => {
  const bag = createTempCleanupBag()
  bags.push(bag)
  return bag
}

const ALLOW_OPTIONS = [
  { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
]

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const error = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
  return { parts, error }
}

const toolPartsOf = (parts: readonly LanguageModelV3StreamPart[]) => ({
  calls: parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> => p.type === "tool-call"),
  results: parts.filter((p): p is Extract<LanguageModelV3StreamPart, { type: "tool-result" }> => p.type === "tool-result"),
})

const providerObservationMeta = (part: Extract<LanguageModelV3StreamPart, { type: "tool-call" }>): Record<string, unknown> | undefined => {
  const providerMeta = part.providerMetadata?.[devinProfile.provider]
  if (typeof providerMeta !== "object" || providerMeta === null || Array.isArray(providerMeta)) return undefined
  const meta = Reflect.get(providerMeta, devinProfile.observation.metaKey)
  return typeof meta === "object" && meta !== null && !Array.isArray(meta) ? Object.fromEntries(Object.entries(meta)) : undefined
}

describe("ACP-V2-72 S7: scoped toolKey observations, host IDs and unsettled flushes", () => {
  test("parent failure, child success and sibling cancellation with the same raw tool ID stay disjoint in both terminal orders with stable co-visible host IDs and unchanged wire correlation", () => {
    const root = ownerScopeForRoot("acct_1", "fses_parent")
    const childA = ownerScopeForChild("acct_1", "fses_parent", "launch_1", "child_a")
    const childB = ownerScopeForChild("acct_1", "fses_parent", "launch_2", "child_b")
    const observeOrder = (order: readonly ("parent" | "childA" | "childB")[]) => {
      const obs = createNativeObservations({
        profile: devinProfile,
        identity: { childSessionID: "ses_turn", foreignSessionID: "fses_parent", turn: 1 },
      })
      const emitted: LanguageModelV3StreamPart[] = []
      const update = (rawId: string, event: "call" | "update", status: string, rawOutput?: string) =>
        foreignToolUpdate({
          sessionUpdate: event === "call" ? "tool_call" : "tool_call_update",
          toolCallId: rawId,
          name: "read",
          kind: "read",
          status,
          ...(event === "call" ? { rawInput: { path: "a.txt" } } : {}),
          ...(rawOutput === undefined ? {} : { rawOutput }),
        })!
      const push = (effect: ReturnType<typeof obs.observe>) => {
        if (effect.kind === "accepted") emitted.push(...effect.parts)
      }
      for (const owner of order) {
        if (owner === "parent") {
          push(obs.observe(update("same_id", "call", "in_progress"), false, root))
          push(obs.observe(update("same_id", "update", "failed", "parent failed"), false, root))
        } else if (owner === "childA") {
          push(obs.observe(update("same_id", "call", "in_progress"), false, childA))
          push(obs.observe(update("same_id", "update", "completed", "child ok"), false, childA))
        } else {
          push(obs.observe(update("same_id", "call", "in_progress"), false, childB))
          push(obs.observe(update("same_id", "update", "cancelled", "sibling cancelled"), false, childB))
        }
      }
      return emitted
    }
    const forward = observeOrder(["parent", "childA", "childB"])
    const reverse = observeOrder(["childB", "childA", "parent"])
    const summarize = (parts: readonly LanguageModelV3StreamPart[]) =>
      toolPartsOf(parts).calls.map((call) => ({
        id: call.toolCallId,
        wireId: providerObservationMeta(call)?.["toolCallId"],
        result: toolPartsOf(parts).results.find((result) => result.toolCallId === call.toolCallId),
      }))
    const forwardSummary = summarize(forward)
    const reverseSummary = summarize(reverse)
    expect(forwardSummary).toHaveLength(3)
    expect(reverseSummary).toHaveLength(3)
    expect(forwardSummary.map((row) => row.id).sort()).toEqual(reverseSummary.map((row) => row.id).sort())
    expect(forwardSummary.every((row) => row.wireId === "same_id")).toBe(true)
    const hostIds = forwardSummary.map((row) => row.id)
    expect(new Set(hostIds).size).toBe(3)
    expect(hostIds).toContain("same_id")
    for (const row of forwardSummary) {
      expect(row.result).toBeDefined()
      expect(toolPartsOf(forward).results.filter((result) => result.toolCallId === row.id)).toHaveLength(1)
    }
    const parentRow = forwardSummary.find((row) => row.id === "same_id")!
    expect(parentRow.result?.isError).toBe(true)
    expect(JSON.stringify(parentRow.result)).toContain("parent failed")
    const childSuccess = forwardSummary.find((row) => row.id !== "same_id" && row.result?.isError === false)!
    expect(childSuccess).toBeDefined()
    expect(JSON.stringify(childSuccess.result)).toContain("child ok")
    const siblingCancelled = forwardSummary.find((row) => row.id !== "same_id" && row.result?.isError === true)!
    expect(JSON.stringify(siblingCancelled.result)).toContain("sibling cancelled")

    // Reserved prefixes keep synthetic escaping; delimiter-like and cross-account scopes stay disjoint.
    const observePair = (target: ReturnType<typeof createNativeObservations>, rawId: string, scope: OwnerScope): readonly LanguageModelV3StreamPart[] => {
      const parts: LanguageModelV3StreamPart[] = []
      const push = (effect: ReturnType<typeof target.observe>) => {
        if (effect.kind === "accepted") parts.push(...effect.parts)
      }
      push(target.observe(foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: rawId, name: "read", kind: "read", status: "in_progress", rawInput: { path: "x.txt" } })!, false, scope))
      push(target.observe(foreignToolUpdate({ sessionUpdate: "tool_call_update", toolCallId: rawId, status: "completed", rawOutput: "ok" })!, false, scope))
      return parts
    }
    const hostIdsOf = (parts: readonly LanguageModelV3StreamPart[]): string[] =>
      parts.flatMap((part) => part.type === "tool-call" ? [part.toolCallId] : [])
    const reserved = createNativeObservations({
      profile: devinProfile,
      identity: { childSessionID: "ses_reserved", foreignSessionID: "fses_parent", turn: 1 },
    })
    const reservedParentId = hostIdsOf(observePair(reserved, "steward:plan:1", root))[0] ?? ""
    const reservedChildId = hostIdsOf(observePair(reserved, "steward:plan:1", childA))[0] ?? ""
    expect(reservedParentId).toBe("steward:wire:steward:plan:1")
    expect(reservedChildId).not.toBe(reservedParentId)
    expect(reservedChildId.startsWith("steward:wire:steward:plan:1::")).toBe(true)
    const delimiterScopeA = ownerScopeForChild("acct:1", "parent\0a", "launch:1", "child:1")
    const delimiterScopeB = ownerScopeForChild("acct", "1\0parent", "a:launch", "1:child")
    const delimiterObs = createNativeObservations({
      profile: devinProfile,
      identity: { childSessionID: "ses_delim", foreignSessionID: "fses_parent", turn: 1 },
    })
    const delimiterIds = [
      ...hostIdsOf(observePair(delimiterObs, "call::1", delimiterScopeA)),
      ...hostIdsOf(observePair(delimiterObs, "call::1", delimiterScopeB)),
      ...hostIdsOf(observePair(delimiterObs, "call:1", delimiterScopeA)),
    ]
    expect(new Set(delimiterIds).size).toBe(3)
    const otherAccount = ownerScopeForChild("acct_2", "fses_parent", "launch_1", "child_a")
    const accountObs = createNativeObservations({
      profile: devinProfile,
      identity: { childSessionID: "ses_acct", foreignSessionID: "fses_parent", turn: 1 },
    })
    const acctIdA = hostIdsOf(observePair(accountObs, "same_id", childA))[0] ?? ""
    const acctIdB = hostIdsOf(observePair(accountObs, "same_id", otherAccount))[0] ?? ""
    expect(acctIdA).not.toBe(acctIdB)
    expect(acctIdA.startsWith("same_id::")).toBe(true)
    expect(acctIdB.startsWith("same_id::")).toBe(true)
  })

  test("flushUnsettled honors failed/cancelled reasons without overwriting settled results, inventing success or terminating detached work", () => {
    const root = ownerScopeForRoot("default", "fses_flush")
    const child = ownerScopeForChild("default", "fses_flush", "launch_1", "child_a")
    const obs = createNativeObservations({
      profile: devinProfile,
      identity: { childSessionID: "ses_flush", foreignSessionID: "fses_flush", turn: 1 },
    })
    const call = foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: "open_parent", name: "read", kind: "read", status: "in_progress", rawInput: { path: "a.txt" } })!
    const childCall = foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: "open_parent", name: "read", kind: "read", status: "in_progress", rawInput: { path: "b.txt" } })!
    const childDone = foreignToolUpdate({ sessionUpdate: "tool_call_update", toolCallId: "open_parent", status: "completed", rawOutput: "child ok" })!
    obs.observe(call, false, root)
    obs.observe(childCall, false, child)
    const childResult = obs.observe(childDone, false, child)
    expect(childResult.kind).toBe("accepted")
    const flushed = obs.flushUnsettled(undefined, { reason: "failed" })
    expect(flushed).toHaveLength(1)
    const part = flushed[0]!
    expect(part.type).toBe("tool-result")
    if (part.type === "tool-result") {
      expect(part.isError).toBe(true)
      expect(part.toolCallId).toBe("open_parent")
      expect(JSON.stringify(part)).toContain("failed before a terminal")
      expect(JSON.stringify(part.result)).not.toContain("child ok")
    }
    expect(obs.flushUnsettled(undefined, { reason: "cancelled" })).toHaveLength(0)
    expect(obs.onlyCapacityFailures()).toBe(false)

    const heldObs = createNativeObservations({
      profile: devinProfile,
      identity: { childSessionID: "ses_held", foreignSessionID: "fses_flush", turn: 1 },
    })
    heldObs.observe(foreignToolUpdate({ sessionUpdate: "tool_call", toolCallId: "held_parent", name: "subagent", kind: "other", status: "in_progress", rawInput: {} })!, true, root)
    heldObs.observe(foreignToolUpdate({ sessionUpdate: "tool_call_update", toolCallId: "held_parent", status: "completed" })!, true, root)
    const heldFlush = heldObs.flushUnsettled(() => ({ state: "running", output: "Subagent running in background", childSessionIDs: ["ses_child"] }), { reason: "cancelled" })
    expect(heldFlush).toHaveLength(1)
    const heldPart = heldFlush[0]!
    expect(heldPart.type === "tool-result" && heldPart.isError).toBe(false)
    expect(JSON.stringify(heldPart)).toContain("Subagent running in background")
    expect(heldObs.flushUnsettled(undefined, { reason: "failed" })).toHaveLength(0)
  })
})

const createScopeHarness = async () => {
  const bag = newBag()
  const cwd = await makeTempDir(bag, "acp-v2-72-s7-")
  const parentHostSessionID = "ses_parent_72"
  const foreignRootSessionID = "foreign-root-72"
  const storageData = new Map<string, unknown>()
  const storage = {
    get: async (key: string) => storageData.get(key),
    set: async (key: string, value: unknown) => { storageData.set(key, value) },
    remove: async (key: string) => { storageData.delete(key) },
  }
  let events: NativeDelegationEvents | undefined
  let promptCount = 0
  let releasePrompt: (() => void) | undefined
  let promptStarted = false
  const createdChildren: Array<{ readonly id: string; readonly parentID: string; readonly agent?: string }> = []
  const bridgeCalls: Array<{ readonly id: string; readonly sessionID: string }> = []
  const foreignChildren: NativeForeignChildrenPort = {
    create: async (input) => {
      createdChildren.push({ id: input.id, parentID: input.parentID, ...(input.agent === undefined ? {} : { agent: input.agent }) })
      return { id: input.id, parentID: input.parentID, ...(input.title === undefined ? {} : { title: input.title }), ...(input.agent === undefined ? {} : { agent: input.agent }), ...(input.metadata === undefined ? {} : { metadata: input.metadata }) }
    },
    prompt: async () => ({}),
  }
  const bridge: NativePermissionBridge = {
    ask: async (input) => {
      bridgeCalls.push({ id: input.id, sessionID: input.sessionID })
      return { kind: "asked", id: input.id }
    },
  }
  const spawnEngine: SpawnEngine = async (input) => {
    events = input.events
    const modes = { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] }
    return {
      alive: true,
      newSession: async () => ({ sessionId: foreignRootSessionID, modes }),
      loadSession: async () => ({ modes }),
      prompt: async () => {
        promptCount += 1
        if (promptCount === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
        promptStarted = true
        await new Promise<void>((resolve) => { releasePrompt = resolve })
        return { stopReason: "end_turn", text: "parent done", thoughts: "" }
      },
      cancel: async () => { releasePrompt?.() },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => { releasePrompt?.() },
    }
  }
  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    cwd,
    storage,
    subagentAskGraceMs: 0,
    sessionParentage: async (sessionID) => sessionID === parentHostSessionID ? { kind: "root" } : { kind: "child", parentID: parentHostSessionID },
    spawnEngine,
    foreignChildren,
    permissionBridge: bridge,
    roleScope: async ({ agentID }) => ({ kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }),
  })
  drivers.push(driver)
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) throw new Error("missing runtime")
  const primaryCall = (prompt: LanguageModelV3Message[]): LanguageModelV3CallOptions => ({
    prompt,
    headers: { "x-opencode-session-id": parentHostSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    providerOptions: simulatedNativeIds(devinProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "" } }),
  })
  const startActiveTurn = async () => {
    const bind = await collectStream((await driver.doStream(primaryCall([userMsg("bind")]))).stream)
    expect(bind.error).toBeUndefined()
    const activeCall = primaryCall([userMsg("bind"), { role: "assistant", content: [] }, userMsg("work")])
    const res = await driver.doStream(activeCall)
    const done = collectStream(res.stream)
    await waitUntil(() => promptStarted)
    return { done, release: () => releasePrompt?.() }
  }
  return { driver, runtime, cwd, parentHostSessionID, foreignRootSessionID, events: () => events!, createdChildren, bridgeCalls, startActiveTurn }
}

const replayParts = (registry: NonNullable<ReturnType<typeof runtimeForDriver>>["foreignReplayChannels"], hostID: string) => {
  const channel = registry.get(hostID)
  if (channel === undefined) throw new Error("missing replay channel")
  const parts: LanguageModelV3StreamPart[] = []
  const stream = channel.attach(new AbortController().signal, { onDrained: () => registry.markDrained(hostID) })
  registry.markAttached(hostID)
  const pump = (async () => {
    const reader = stream.getReader()
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
    }
  })()
  return { parts, pump }
}

describe("ACP-V2-72 S7: downstream standard, extension and detached channel ownership", () => {
  test("parent failure, child success, sibling cancellation and unknown-owner traffic keep independent hints, grants and host IDs across standard/extension channels", async () => {
    const h = await createScopeHarness()
    const turn = await h.startActiveTurn()
    const events = h.events()
    const parentScope = ownerScopeForRoot("default", h.foreignRootSessionID)
    const childHostA = foreignChildSessionID(foreignChildDigest(h.parentHostSessionID, h.foreignRootSessionID, "call-spawn-a"))
    const childHostB = foreignChildSessionID(foreignChildDigest(h.parentHostSessionID, h.foreignRootSessionID, "call-spawn-b"))

    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call", toolCallId: "same_id", name: "read", kind: "read", status: "in_progress", rawInput: { path: join(h.cwd, "parent.txt") },
    }, {})
    events.onUpdate?.(h.foreignRootSessionID, { sessionUpdate: "subagent_spawned" }, {
      subagentSessionId: "foreign-child-a", subagentId: "ag-a", subagentToolCallId: "call-spawn-a",
      subagentStarted: { agentId: "ag-a", title: "Child A" },
    })
    events.onUpdate?.(h.foreignRootSessionID, { sessionUpdate: "subagent_spawned" }, {
      subagentSessionId: "foreign-child-b", subagentId: "ag-b", subagentToolCallId: "call-spawn-b",
      subagentStarted: { agentId: "ag-b", title: "Child B" },
    })
    await waitUntil(() =>
      h.createdChildren.some((row) => row.id === childHostA) &&
      h.createdChildren.some((row) => row.id === childHostB) &&
      h.runtime.foreignReplayChannels.get(childHostA) !== undefined &&
      h.runtime.foreignReplayChannels.get(childHostB) !== undefined,
    )
    const replayA = replayParts(h.runtime.foreignReplayChannels, childHostA)
    const replayB = replayParts(h.runtime.foreignReplayChannels, childHostB)
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call", toolCallId: "same_id", name: "read", kind: "read", status: "in_progress", rawInput: { path: join(h.cwd, "child-a.txt") },
    }, { subagentParent: "ag-a" })
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call_update", toolCallId: "same_id", status: "completed", rawOutput: "child a success",
    }, { subagentParent: "ag-a" })
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call", toolCallId: "same_id", name: "read", kind: "read", status: "in_progress", rawInput: { path: join(h.cwd, "child-b.txt") },
    }, { subagentParent: "ag-b" })
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call_update", toolCallId: "same_id", status: "cancelled", rawOutput: "child b cancelled",
    }, { subagentParent: "ag-b" })
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call_update", toolCallId: "same_id", status: "failed", rawOutput: "parent failed",
    }, {})
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call_update", toolCallId: "same_id", status: "failed", rawOutput: "parent failed",
    }, {})
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call_update", toolCallId: "same_id", status: "completed", rawOutput: "child a success",
    }, { subagentParent: "ag-a" })
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call", toolCallId: "same_id", name: "read", kind: "read", status: "in_progress", rawInput: { path: join(h.cwd, "ghost.txt") },
    }, { subagentParent: "ghost" })
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call_update", toolCallId: "same_id", status: "completed", rawOutput: "ghost success",
    }, { subagentParent: "ghost" })

    const childScopeA = resolveHintOwnerScope(h.runtime, {
      routedSessionId: h.foreignRootSessionID,
      subRoute: { parentForeignSessionId: h.foreignRootSessionID, agentId: "ag-a" },
    })
    const childScopeB = resolveHintOwnerScope(h.runtime, {
      routedSessionId: h.foreignRootSessionID,
      subRoute: { parentForeignSessionId: h.foreignRootSessionID, agentId: "ag-b" },
    })
    expect(childScopeA).toBeDefined()
    expect(childScopeB).toBeDefined()
    handleSessionFacts(h.runtime, [
      { kind: "tool-hint", sessionId: h.foreignRootSessionID, toolCallId: "same_id", toolName: "ParentTool", mcpServer: "srv_parent", mcpTool: "parent_op" },
      { kind: "tool-hint", sessionId: "foreign-child-a", toolCallId: "same_id", toolName: "ChildATool", mcpServer: "srv_a", mcpTool: "a_op" },
      { kind: "tool-hint", sessionId: "foreign-child-b", toolCallId: "same_id", toolName: "ChildBTool", mcpServer: "srv_b", mcpTool: "b_op" },
    ], undefined, true)
    handleSessionFacts(h.runtime, [
      { kind: "tool-hint", sessionId: h.foreignRootSessionID, toolCallId: "same_id", toolName: "ParentTool", mcpServer: "srv_parent", mcpTool: "parent_op" },
    ], undefined, true)
    expect(readToolHint(h.runtime, parentScope, "same_id")?.mcpServer).toBe("srv_parent")
    expect(readToolHint(h.runtime, childScopeA!, "same_id")?.mcpServer).toBe("srv_a")
    expect(readToolHint(h.runtime, childScopeB!, "same_id")?.mcpServer).toBe("srv_b")
    expect(readToolHint(h.runtime, parentScope, "same_id")?.mcpTool).toBe("parent_op")

    recordHostDecided(h.runtime, {
      sessionId: h.foreignRootSessionID,
      toolCall: { toolCallId: "same_id", _meta: { [DEVIN_WIRE.meta.subagentContext]: { parentAgentId: "ag-a" } } },
      options: [],
    }, undefined, false)
    const decided = h.runtime.hostDecidedToolCalls.get(h.parentHostSessionID)
    expect(decided?.has(toolKey(childScopeA!, "same_id"))).toBe(true)
    expect(decided?.has(toolKey(parentScope, "same_id"))).toBe(false)
    const streamState: TurnStreamState = {
      clientCancelled: false, preemptedForSteer: false, cancelTimedOut: false,
      usage: { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: undefined, text: undefined, reasoning: undefined } },
      reachabilityDenials: 0, producedText: false, turnText: "", bridgeTurnDone: false,
      thoughtChunks: 0, thoughtChars: 0, blockSeq: 0, bridgeHeldJournaled: false, live: true, controller: undefined,
    }
    const observer = createTurnReachabilityObserver(h.runtime, {
      childSessionID: h.parentHostSessionID,
      sent: { foreignSessionID: h.foreignRootSessionID, turn: 1 },
    }, streamState)
    expect(observer({ toolCallId: "same_id", text: "Path /etc/passwd is outside the workspace boundary", ownerScope: parentScope })).toBe("suspected-boundary")
    expect(observer({ toolCallId: "same_id", text: "Path /etc/passwd is outside the workspace boundary", ownerScope: childScopeA })).toBeUndefined()
    expect(h.runtime.journaledReachability.get(h.parentHostSessionID)?.has(toolKey(parentScope, "same_id"))).toBe(true)
    expect(h.runtime.journaledReachability.get(h.parentHostSessionID)?.has(toolKey(childScopeA!, "same_id"))).toBe(false)

    const asksBefore = h.bridgeCalls.length
    const unknownOutcome = await events.onPermission!({
      sessionId: h.foreignRootSessionID,
      toolCall: { toolCallId: "same_id", kind: "read", rawInput: { path: join(h.cwd, "ghost.txt") }, _meta: { [DEVIN_WIRE.meta.subagentContext]: { parentAgentId: "ghost" } } },
      options: ALLOW_OPTIONS,
    })
    expect(unknownOutcome).toEqual({ outcome: "cancelled" })
    expect(h.bridgeCalls.length).toBe(asksBefore)

    events.onUpdate?.(h.foreignRootSessionID, { sessionUpdate: "subagent_update" }, {
      subagentSessionId: "foreign-child-a", subagentId: "ag-a", subagentToolCallId: "call-spawn-a",
      subagentCompleted: { agentId: "ag-a", success: true, summary: "done" },
    })
    events.onUpdate?.(h.foreignRootSessionID, { sessionUpdate: "subagent_update" }, {
      subagentSessionId: "foreign-child-b", subagentId: "ag-b", subagentToolCallId: "call-spawn-b",
      subagentCompleted: { agentId: "ag-b", success: false, summary: "cancelled" },
    })
    turn.release()
    const parent = await turn.done
    await replayA.pump
    await replayB.pump
    expect(parent.error).toBeUndefined()

    const parentTools = toolPartsOf(parent.parts)
    expect(parentTools.calls).toHaveLength(2)
    expect(parentTools.results).toHaveLength(2)
    const parentCall = parentTools.calls.find((call) => call.toolCallId === "same_id")
    expect(parentCall).toBeDefined()
    const parentResult = parentTools.results.find((result) => result.toolCallId === "same_id")
    expect(parentResult?.isError).toBe(true)
    expect(JSON.stringify(parentResult?.result)).toContain("parent failed")
    const ghostCall = parentTools.calls.find((call) => call.toolCallId !== "same_id")
    expect(ghostCall).toBeDefined()
    expect(ghostCall?.toolCallId.startsWith("same_id::")).toBe(true)
    const ghostResult = parentTools.results.find((result) => result.toolCallId === ghostCall?.toolCallId)
    expect(ghostResult?.isError).toBe(false)
    expect(JSON.stringify(ghostResult?.result)).toContain("ghost success")
    for (const part of parentTools.calls) {
      expect(part.providerExecuted).toBe(true)
      expect(providerObservationMeta(part)?.["toolCallId"]).toBe("same_id")
    }
    const aTools = toolPartsOf(replayA.parts)
    expect(aTools.calls.map((call) => call.toolCallId)).toEqual(["same_id"])
    expect(aTools.results.map((result) => [result.toolCallId, result.isError])).toEqual([["same_id", false]])
    expect(JSON.stringify(aTools.results[0]?.result)).toContain("child a success")
    const bTools = toolPartsOf(replayB.parts)
    expect(bTools.calls.map((call) => call.toolCallId)).toEqual(["same_id"])
    expect(bTools.results.map((result) => [result.toolCallId, result.isError])).toEqual([["same_id", true]])
    expect(JSON.stringify(bTools.results[0]?.result)).toContain("child b cancelled")
    expect(existsSync(join(h.cwd, "ghost.txt"))).toBe(false)
  })

  test("detached watcher channel keeps sibling tools with identical raw IDs isolated and redelivery never executes a tool", async () => {
    const bag = newBag()
    const cwd = await makeTempDir(bag, "acp-v2-72-s7-detached-")
    const owner = "ses_parent_detached"
    const root = "foreign-root-detached"
    const storage = new Map<string, unknown>()
    const replay = createForeignSubagentReplayRegistry()
    let emit: ((event: DetachedSubagentWatcherEvent) => void) | undefined
    const tracker = createForeignSubagentTracker(owner, root, {
      port: { create: async (input) => ({ id: input.id, parentID: input.parentID, metadata: input.metadata }), prompt: async () => ({}) },
      profile: antigravityProfile,
      storage: { get: async (key) => storage.get(key) },
      journal: () => {},
      read: readSessionBindingDocument,
      persist: async (key, mutation) => {
        const next = mutation(readSessionBindingDocument(storage.get(key)))
        if (next !== undefined) storage.set(key, next)
      },
      bindingKey: (id) => `bindings/${id}`,
      replay,
      env: { ...resolveCrossOsEnv(), env: { GEMINI_HOME: cwd } },
      detachedChildWatcher: ({ onEvent }) => {
        emit = onEvent
        return { track: () => {}, untrack: () => {}, hasPending: () => false, notifyTurnEnded: () => {}, pollNow: async () => {}, stop: () => {} }
      },
    })
    tracker.observe(
      { event: "call", toolCallId: "spawn", name: "invoke_subagent", status: "pending", data: { kind: "other", rawInput: { Role: "Child", TypeName: "reviewer" } } },
      {},
    )
    await waitUntil(() => emit !== undefined)
    const launch = { background: true, title: "Child", task: "Work" }
    emit!({ kind: "correlated", effectiveToolCallId: "spawn#a", sourceToolCallId: "spawn", childId: "ag-a", ...launch })
    emit!({ kind: "correlated", effectiveToolCallId: "spawn#b", sourceToolCallId: "spawn", childId: "ag-b", ...launch })
    const hostA = foreignChildSessionID(foreignChildDigest(owner, root, "spawn#a"))
    const hostB = foreignChildSessionID(foreignChildDigest(owner, root, "spawn#b"))
    await waitUntil(() => replay.get(hostA) !== undefined && replay.get(hostB) !== undefined)
    const replayA = replayParts(replay, hostA)
    const replayB = replayParts(replay, hostB)
    const rawInput = { command: `touch '${join(cwd, "MUST-NOT-EXECUTE")}'` }
    for (const childId of ["ag-a", "ag-b"]) {
      emit!({ kind: "tool-call", childId, toolCallId: "same_id", name: "run_command", rawInput })
      emit!({ kind: "tool-result", childId, toolCallId: "same_id", name: "run_command", rawInput, status: childId === "ag-a" ? "completed" : "cancelled", output: childId === "ag-a" ? "a ok" : "b cancelled" })
      emit!({ kind: "tool-result", childId, toolCallId: "same_id", name: "run_command", rawInput, status: childId === "ag-a" ? "completed" : "cancelled", output: childId === "ag-a" ? "a ok" : "b cancelled" })
    }
    emit!({ kind: "completed", childId: "ag-a", state: "completed", summary: "a done" })
    emit!({ kind: "completed", childId: "ag-b", state: "cancelled", summary: "b done" })
    await tracker.drain()
    await replayA.pump
    await replayB.pump
    const aTools = toolPartsOf(replayA.parts)
    expect(aTools.calls.map((call) => call.toolCallId)).toEqual(["same_id"])
    expect(aTools.results.map((result) => [result.toolCallId, result.isError])).toEqual([["same_id", false]])
    const bTools = toolPartsOf(replayB.parts)
    expect(bTools.calls.map((call) => call.toolCallId)).toEqual(["same_id"])
    expect(bTools.results.map((result) => [result.toolCallId, result.isError])).toEqual([["same_id", true]])
    expect(existsSync(join(cwd, "MUST-NOT-EXECUTE"))).toBe(false)
    expect(replayA.parts.filter((part) => part.type === "tool-call").every((part) => part.providerExecuted === true)).toBe(true)
    await tracker.release()
  })

  test("A3 deferred parent edit tool_call colliding with open child toolCallId keeps parent failure and child success strictly disjoint", async () => {
    const h = await createScopeHarness()
    const turn = await h.startActiveTurn()
    const events = h.events()
    const childHostA = foreignChildSessionID(foreignChildDigest(h.parentHostSessionID, h.foreignRootSessionID, "call-spawn-a3"))

    events.onUpdate?.(h.foreignRootSessionID, { sessionUpdate: "subagent_spawned" }, {
      subagentSessionId: "foreign-child-a3", subagentId: "ag-a", subagentToolCallId: "call-spawn-a3",
      subagentStarted: { agentId: "ag-a", title: "Child A3" },
    })
    await waitUntil(() =>
      h.createdChildren.some((row) => row.id === childHostA) &&
      h.runtime.foreignReplayChannels.get(childHostA) !== undefined,
    )
    const replayA = replayParts(h.runtime.foreignReplayChannels, childHostA)

    // Child ag-a opens colliding raw toolCallId "shared_1" FIRST.
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call", toolCallId: "shared_1", name: "read", kind: "read", status: "in_progress", rawInput: { path: join(h.cwd, "child-a3.txt") },
    }, { subagentParent: "ag-a" })

    // Parent then opens a deferred kind:"edit" call with the same raw toolCallId "shared_1" and fails it via tool_call_update.
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call", toolCallId: "shared_1", name: "edit", kind: "edit", status: "pending", rawInput: { path: join(h.cwd, "parent-edit.txt") },
    }, {})
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call_update", toolCallId: "shared_1", status: "failed", rawOutput: "parent edit failed",
    }, {})

    // Child ag-a later completes its own "shared_1" cleanly.
    events.onUpdate?.(h.foreignRootSessionID, {
      sessionUpdate: "tool_call_update", toolCallId: "shared_1", status: "completed", rawOutput: "child a3 success",
    }, { subagentParent: "ag-a" })

    events.onUpdate?.(h.foreignRootSessionID, { sessionUpdate: "subagent_update" }, {
      subagentSessionId: "foreign-child-a3", subagentId: "ag-a", subagentToolCallId: "call-spawn-a3",
      subagentCompleted: { agentId: "ag-a", success: true, summary: "done" },
    })
    turn.release()
    const parent = await turn.done
    await replayA.pump
    expect(parent.error).toBeUndefined()

    const parentTools = toolPartsOf(parent.parts)
    expect(parentTools.calls.map((c) => c.toolCallId)).toEqual(["shared_1"])
    expect(parentTools.results.map((r) => [r.toolCallId, r.isError])).toEqual([["shared_1", true]])
    expect(JSON.stringify(parentTools.results[0]?.result)).toContain("parent edit failed")

    const childTools = toolPartsOf(replayA.parts)
    expect(childTools.calls.map((c) => c.toolCallId)).toEqual(["shared_1"])
    expect(childTools.results.map((r) => [r.toolCallId, r.isError])).toEqual([["shared_1", false]])
    expect(JSON.stringify(childTools.results[0]?.result)).toContain("child a3 success")
  })

  test("B11 injective subagentDeltas keying isolates NUL-containing foreignSessionId/agentId pairs across claim and clearChildLaunch", async () => {
    const h = await createScopeHarness()
    expect(claimSubagentDelta(h.runtime, "a\0b", "c", "text", "session-event", "delta-1", "acct_1", true)).toBe("delta-1")
    // Colliding \0 concatenation ("a\0b\0c\0text" === "a\0b\0c\0text") must NOT deduplicate across distinct tuples!
    expect(claimSubagentDelta(h.runtime, "a", "b\0c", "text", "acp", "delta-1", "acct_1", true)).toBe("delta-1")
    // Same tuple still deduplicates properly.
    expect(claimSubagentDelta(h.runtime, "a\0b", "c", "text", "acp", "delta-1", "acct_1", true)).toBe("")
    // Clearing ("a\0b", "c") does not clear ("a", "b\0c").
    expect(claimSubagentDelta(h.runtime, "a\0b", "c", "text", "session-event", "second", "acct_1", true)).toBe("second")
    clearChildLaunch(h.runtime, "a\0b", "c", "acct_1", true)
    // After clearing ("a\0b", "c"), ("a", "b\0c") still deduplicates its opposing "acp" buffer ("delta-1").
    expect(claimSubagentDelta(h.runtime, "a", "b\0c", "text", "session-event", "delta-1", "acct_1", true)).toBe("")
  })
})
