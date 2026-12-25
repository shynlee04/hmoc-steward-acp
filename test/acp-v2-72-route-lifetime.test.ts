import { afterEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { NativePermissionRule, NativeSessionParentage } from "../src/core/permission-policy"
import type { SpawnEngine } from "../src/engine-port"
import { devinProfile } from "../src/harness-profile"
import { FOREIGN_ASK_TOKEN_META, type ForeignAskStage } from "../src/opencode/foreign-permission"
import {
  createForeignSubagentTracker,
  foreignChildDigest,
  foreignChildSessionID,
  type NativeForeignChildrenPort,
} from "../src/opencode/native-subagent-children"
import { createForeignSubagentReplayRegistry } from "../src/opencode/foreign-subagent-replay"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativePermissionBridge,
} from "../src/opencode/provider-adapter"
import type { NativeDelegationEvents } from "../src/opencode/provider-types"
import { readSessionBindingDocument } from "../src/opencode/runtime/binding-format"
import { bridgePermission } from "../src/opencode/runtime/permission-requests"
import { handleSessionFacts } from "../src/opencode/runtime/session-events"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { simulatedNativeIds } from "./support/native-inputs"
import {
  createTempCleanupBag,
  deferred,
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
  { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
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

interface ChildSpec {
  readonly foreignId: string
  readonly agentId: string
  readonly callId: string
  readonly background?: boolean
  readonly paused?: boolean
}

interface SpawnedChild extends ChildSpec {
  readonly hostID: string
}

const createS5Harness = async (opts?: { readonly withForm?: boolean }) => {
  const bag = newBag()
  const cwd = await makeTempDir(bag, "acp-v2-72-s5-")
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
  const promptedChildren: Array<{ readonly sessionID: string; readonly text: string }> = []
  const scopeCalls: Array<{ readonly sessionID: string; readonly agentID: string }> = []
  const bridgeCalls: Array<{
    readonly id: string
    readonly sessionID: string
    readonly agent?: string
    readonly action: string
    readonly resources: readonly string[]
    readonly rules?: readonly NativePermissionRule[]
    readonly fs: boolean
  }> = []
  const staged = new Map<string, ForeignAskStage>()
  let tokenSeq = 0
  let parentageGate: Promise<NativeSessionParentage> | undefined
  let createChildGate: Promise<void> | undefined
  let requireCreatedForParentage = false
  const formCalls: Array<{ readonly sessionID: string; readonly message: string; readonly signalAborted: boolean }> = []
  const childRules: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "shell", resource: "*", effect: "deny" },
  ]
  const foreignChildren: NativeForeignChildrenPort = {
    create: async (input) => {
      if (createChildGate !== undefined) await createChildGate
      createdChildren.push({
        id: input.id,
        parentID: input.parentID,
        ...(input.agent === undefined ? {} : { agent: input.agent }),
      })
      return {
        id: input.id,
        parentID: input.parentID,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      }
    },
    prompt: async (input) => {
      promptedChildren.push({ sessionID: input.sessionID, text: input.text })
      return {}
    },
  }
  const modes = { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] }
  const spawnEngine: SpawnEngine = async (input) => {
    events = input.events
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
  const bridge: NativePermissionBridge = {
    stage: (input) => {
      const token = `tok_${++tokenSeq}`
      staged.set(token, input)
      return token
    },
    unstage: (token) => { staged.delete(token) },
    ask: async (input) => {
      const token = input.metadata?.[FOREIGN_ASK_TOKEN_META]
      const stage = typeof token === "string" ? staged.get(token) : undefined
      const fs = input.metadata !== undefined && Object.values(input.metadata).includes("client-fs")
      bridgeCalls.push({
        id: input.id,
        sessionID: input.sessionID,
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        action: input.action,
        resources: [...input.resources],
        ...(stage === undefined ? {} : { rules: stage.rules }),
        fs,
      })
      if (fs) return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "policy" }
      return { kind: "asked", id: input.id }
    },
  }
  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    cwd,
    storage,
    holdEmptySubagentSpawnAck: true,
    subagentAskGraceMs: 0,
    sessionParentage: async (sessionID) => {
      if (sessionID === parentHostSessionID) return { kind: "root" }
      if (sessionID.startsWith("ses_fsub")) {
        if (parentageGate !== undefined) return parentageGate
        if (requireCreatedForParentage && !createdChildren.some((row) => row.id === sessionID)) {
          return { kind: "unknown", reason: `session ${sessionID} not created yet` }
        }
        return { kind: "child", parentID: parentHostSessionID }
      }
      return { kind: "unknown", reason: `unexpected session ${sessionID}` }
    },
    spawnEngine,
    foreignChildren,
    permissionBridge: bridge,
    ...(opts?.withForm === false
      ? {}
      : {
          formBridge: {
            ask: async (input) => {
              formCalls.push({
                sessionID: input.sessionID,
                message: input.message,
                signalAborted: input.signal?.aborted === true,
              })
              return { action: "accept" as const, content: { choice: "ok" } }
            },
          },
        }),
    roleScope: async ({ sessionID, agentID }) => {
      scopeCalls.push({ sessionID, agentID })
      if (sessionID === parentHostSessionID) {
        return { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }
      }
      if (sessionID.startsWith("ses_fsub")) {
        if (agentID === devinProfile.internalAgent) return { kind: "resolved", agent: agentID, rules: childRules }
        return { kind: "unknown", agent: agentID, reason: `unknown child agent ${agentID}` }
      }
      return { kind: "unknown", agent: agentID, reason: `unknown session ${sessionID}` }
    },
  })
  drivers.push(driver)
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) throw new Error("missing runtime")

  const primaryCall = (prompt: LanguageModelV3Message[], agent = "build"): LanguageModelV3CallOptions => ({
    prompt,
    headers: { "x-opencode-session-id": parentHostSessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    providerOptions: simulatedNativeIds(devinProfile.provider).providerOptions(prompt, { role: { agent, system: "" } }),
  })

  const startActiveTurn = async (signal?: AbortSignal) => {
    const bind = await collectStream((await driver.doStream(primaryCall([userMsg("bind")]))).stream)
    expect(bind.error).toBeUndefined()
    const activeCall = primaryCall([userMsg("bind"), { role: "assistant", content: [] }, userMsg("work")])
    const res = await driver.doStream(signal === undefined ? activeCall : { ...activeCall, abortSignal: signal })
    const done = collectStream(res.stream)
    await waitUntil(() => promptStarted)
    return { done, release: () => releasePrompt?.() }
  }

  const holdSpawnAck = (child: ChildSpec): void => {
    events!.onUpdate?.(foreignRootSessionID, {
      sessionUpdate: "tool_call",
      toolCallId: child.callId,
      name: "subagent",
      kind: "other",
      status: "in_progress",
      rawInput: { description: `Child ${child.agentId}`, prompt: "keep working" },
    }, {})
    events!.onUpdate?.(foreignRootSessionID, {
      sessionUpdate: "tool_call_update",
      toolCallId: child.callId,
      status: "completed",
    }, {})
  }

  const spawnChild = (child: ChildSpec): SpawnedChild => {
    events!.onUpdate?.(foreignRootSessionID, { sessionUpdate: "subagent_spawned" }, {
      subagentSessionId: child.foreignId,
      subagentId: child.agentId,
      subagentToolCallId: child.callId,
      subagentStarted: {
        agentId: child.agentId,
        title: `Child ${child.agentId}`,
        ...(child.background === true ? { isBackground: true } : {}),
      },
      ...(child.paused === true ? { subagentPaused: true } : {}),
    })
    const hostID = foreignChildSessionID(foreignChildDigest(parentHostSessionID, foreignRootSessionID, child.callId))
    return { ...child, hostID }
  }

  const waitChildCreated = async (child: SpawnedChild) => {
    await waitUntil(() =>
      createdChildren.some((row) => row.id === child.hostID) &&
      runtime.foreignReplayChannels.get(child.hostID) !== undefined,
    )
  }

  const startChildAsk = (child: SpawnedChild, toolCallId: string, kind: "edit" | "execute" = "edit") => {
    const before = bridgeCalls.length
    const promise = events!.onPermission!({
      sessionId: child.foreignId,
      toolCall: kind === "execute"
        ? { toolCallId, kind, title: "Run shell", rawInput: { command: "echo ok" } }
        : { toolCallId, kind, title: "Edit file", rawInput: { path: join(cwd, `${toolCallId}.txt`) } },
      options: ALLOW_OPTIONS,
    })
    return { promise, before }
  }

  const waitForAsk = async (before: number) => {
    await waitUntil(() => bridgeCalls.length > before)
    return bridgeCalls.at(-1)!
  }

  const replyAsk = (call: { readonly id: string; readonly sessionID: string }, reply: "once" | "always" | "reject") => {
    driver.hostPermissionReply({ sessionID: call.sessionID, requestID: call.id, reply })
  }

  const triggerBackground = (child: SpawnedChild) => {
    events!.onUpdate?.(foreignRootSessionID, { sessionUpdate: "subagent_update" }, {
      subagentSessionId: child.foreignId,
      subagentId: child.agentId,
      subagentToolCallId: child.callId,
      subagentStarted: { agentId: child.agentId, title: `Child ${child.agentId}`, isBackground: true },
    })
  }

  const triggerPaused = (child: SpawnedChild) => {
    events!.onUpdate?.(foreignRootSessionID, { sessionUpdate: "subagent_update" }, {
      subagentSessionId: child.foreignId,
      subagentId: child.agentId,
      subagentToolCallId: child.callId,
      subagentStarted: { agentId: child.agentId, title: `Child ${child.agentId}` },
      subagentPaused: true,
    })
  }

  const completeChild = (child: SpawnedChild, success = true) => {
    events!.onUpdate?.(foreignRootSessionID, { sessionUpdate: "subagent_update" }, {
      subagentSessionId: child.foreignId,
      subagentId: child.agentId,
      subagentToolCallId: child.callId,
      subagentCompleted: { agentId: child.agentId, success, summary: success ? "done" : "failed" },
    })
  }

  const attachReplay = (child: SpawnedChild) => {
    const channel = runtime.foreignReplayChannels.get(child.hostID)
    if (channel === undefined) throw new Error("missing replay channel")
    const parts: LanguageModelV3StreamPart[] = []
    const stream = channel.attach(new AbortController().signal, {
      onDrained: () => runtime.foreignReplayChannels.markDrained(child.hostID),
    })
    runtime.foreignReplayChannels.markAttached(child.hostID)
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

  return {
    driver,
    runtime,
    cwd,
    parentHostSessionID,
    foreignRootSessionID,
    events: () => events!,
    createdChildren,
    promptedChildren,
    scopeCalls,
    bridgeCalls,
    formCalls,
    childRules,
    setParentageGate: (gate: Promise<NativeSessionParentage> | undefined) => { parentageGate = gate },
    setCreateChildGate: (gate: Promise<void> | undefined) => { createChildGate = gate },
    setRequireCreatedForParentage: (enabled: boolean) => { requireCreatedForParentage = enabled },
    startActiveTurn,
    holdSpawnAck,
    spawnChild,
    waitChildCreated,
    startChildAsk,
    waitForAsk,
    replyAsk,
    triggerBackground,
    triggerPaused,
    completeChild,
    attachReplay,
  }
}

const childChildRulesDeny = (rules: readonly NativePermissionRule[] | undefined): boolean =>
  rules?.some((rule) => rule.action === "shell" && rule.resource === "*" && rule.effect === "deny") === true

describe("ACP-V2-72 S5: independent detached Mode-B routes survive parent steer/cancel", () => {
  test("background and paused children retain original asks, follow-up updates and narrowed child authority while foreground cancels and explicit child terminal releases once", async () => {
    const h = await createS5Harness()
    const turn = await h.startActiveTurn()
    const background = h.spawnChild({ foreignId: "foreign-child-bg", agentId: "ag-bg", callId: "call-bg", background: true })
    const paused = h.spawnChild({ foreignId: "foreign-child-paused", agentId: "ag-paused", callId: "call-paused", paused: true })
    const foreground = h.spawnChild({ foreignId: "foreign-child-fg", agentId: "ag-fg", callId: "call-fg" })
    await Promise.all([h.waitChildCreated(background), h.waitChildCreated(paused), h.waitChildCreated(foreground)])

    expect(h.runtime.permissionRouter.routeLifetimeOf(background.foreignId)).toBe("independent-detached")
    expect(h.runtime.permissionRouter.routeLifetimeOf(paused.foreignId)).toBe("independent-detached")
    expect(h.runtime.permissionRouter.routeLifetimeOf(foreground.foreignId)).toBe("bound-to-parent-turn")

    const bgAsk = h.startChildAsk(background, "tc-bg-1")
    const bgCall = await h.waitForAsk(bgAsk.before)
    const pausedAsk = h.startChildAsk(paused, "tc-paused-1")
    const pausedCall = await h.waitForAsk(pausedAsk.before)
    const fgAsk = h.startChildAsk(foreground, "tc-fg-1")
    const fgCall = await h.waitForAsk(fgAsk.before)
    for (const call of [bgCall, pausedCall, fgCall]) {
      expect(call.sessionID.startsWith("ses_fsub")).toBe(true)
      expect(call.agent).toBe(devinProfile.internalAgent)
      expect(childChildRulesDeny(call.rules)).toBe(true)
    }

    await h.driver.preemptTurn?.(h.parentHostSessionID, { emitCancelFinish: true })
    await turn.done
    expect(h.runtime.activeForeignTurns.getFor(undefined, h.foreignRootSessionID)).toBeUndefined()
    expect(h.runtime.sinks.hasFor(undefined, h.foreignRootSessionID)).toBe(false)

    expect(await fgAsk.promise).toEqual({ outcome: "cancelled" })
    expect(h.runtime.permissionRouter.routeLifetimeOf(foreground.foreignId)).toBeUndefined()
    expect(h.runtime.permissionRouter.routeLifetimeOf(background.foreignId)).toBe("independent-detached")
    expect(h.runtime.permissionRouter.routeLifetimeOf(paused.foreignId)).toBe("independent-detached")

    // Follow-up update routes through the child's open replay channel after parent disarm.
    const bgReplay = h.attachReplay(background)
    h.events().onUpdate?.(background.foreignId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "follow-up-update" },
    }, {})
    await waitUntil(() => bgReplay.parts.some((part) => part.type === "text-delta" && part.delta.includes("follow-up-update")))

    // Original pending decisions survive and settle once under each child's own account/session.
    h.replyAsk(bgCall, "once")
    h.replyAsk(pausedCall, "once")
    expect(await bgAsk.promise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(await pausedAsk.promise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // Fresh asks mediate under child identity and narrowed rules, including forms, effects and guarded FS.
    const freshAsk = h.startChildAsk(background, "tc-bg-fresh")
    const freshCall = await h.waitForAsk(freshAsk.before)
    expect(freshCall.sessionID).toBe(background.hostID)
    expect(freshCall.agent).toBe(devinProfile.internalAgent)
    expect(childChildRulesDeny(freshCall.rules)).toBe(true)
    h.replyAsk(freshCall, "once")
    expect(await freshAsk.promise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    expect(await h.events().onElicitation?.({ sessionId: background.foreignId, message: "Pick one" }))
      .toEqual({ action: "accept", content: { choice: "ok" } })
    expect(h.formCalls.at(-1)).toMatchObject({ sessionID: background.hostID, signalAborted: false })

    expect(await h.events().onForeignEffect?.({ sessionId: background.foreignId, action: "shell", resource: "echo ok" }))
      .toEqual({ kind: "deny", reason: "frozen scope denies shell on echo ok" })
    expect(await h.events().onForeignEffect?.({ sessionId: background.foreignId, action: "read", resource: "a.txt" }))
      .toEqual({ kind: "allow" })

    const fsTarget = join(h.cwd, "child-file.txt")
    writeFileSync(fsTarget, "child content", "utf8")
    const readResult = await h.events().onReadTextFile?.({ sessionId: background.foreignId, path: fsTarget })
    expect(readResult).toEqual({ content: "child content" })
    expect(h.bridgeCalls.at(-1)).toMatchObject({ sessionID: background.hostID, fs: true })

    // Explicitly terminate background child while paused child continues; pending work releases once.
    const pendingBeforeTerminal = h.startChildAsk(background, "tc-bg-pending")
    await h.waitForAsk(pendingBeforeTerminal.before)
    h.completeChild(background)
    expect(await pendingBeforeTerminal.promise).toEqual({ outcome: "cancelled" })
    expect(h.runtime.permissionRouter.routeLifetimeOf(background.foreignId)).toBeUndefined()
    expect(h.runtime.permissionRouter.routeLifetimeOf(paused.foreignId)).toBe("independent-detached")
    h.completeChild(background)
    h.completeChild(background)
    await expect(h.events().onReadTextFile?.({ sessionId: background.foreignId, path: fsTarget })).rejects.toThrow()
    expect(await h.events().onElicitation?.({ sessionId: background.foreignId, message: "late" })).toEqual({ action: "decline" })
    expect(await h.events().onForeignEffect?.({ sessionId: background.foreignId, action: "read", resource: "a.txt" }))
      .toMatchObject({ kind: "deny" })

    const pausedPending = h.startChildAsk(paused, "tc-paused-pending")
    const pausedPendingCall = await h.waitForAsk(pausedPending.before)
    expect(h.runtime.permissionRouter.routeLifetimeOf(paused.foreignId)).toBe("independent-detached")

    // Session close releases the remaining detached route and its pending decision once.
    await h.driver.close()
    expect(await pausedPending.promise).toEqual({ outcome: "cancelled" })
    expect(h.runtime.permissionRouter.routeLifetimeOf(paused.foreignId)).toBeUndefined()
    h.replyAsk(pausedPendingCall, "once")
    h.completeChild(paused)
    expect(await h.events().onElicitation?.({ sessionId: paused.foreignId, message: "after close" })).toEqual({ action: "decline" })
    h.runtime.foreignReplayChannels.unregister(background.hostID)
    await bgReplay.pump
  })

  test("account reuse, successor launches, unbound/expired/wrong-account asks never borrow a parent route", async () => {
    const h = await createS5Harness()
    const router = h.runtime.permissionRouter
    const parentForeign = "foreign-account-parent"
    const childHost = "ses_fsub_account_child"
    const abortA = new AbortController()
    const abortB = new AbortController()
    const registration = (abortController: AbortController, lifetime: "bound-to-parent-turn" | "independent-detached") => ({
      parentForeignSessionId: parentForeign,
      parentNativeSessionId: h.parentHostSessionID,
      childSessionID: childHost,
      agentId: "ag-shared",
      launchId: "call-shared",
      routeLifetime: lifetime,
      bootstrapReady: Promise.resolve(true),
      abortController,
    })
    router.registerChildSession("foreign-shared", registration(abortA, "bound-to-parent-turn"), "acct_a", true)
    router.registerChildSession("foreign-shared", registration(abortB, "independent-detached"), "acct_b", true)
    expect(router.routeLifetimeOf("foreign-shared", "acct_a", true)).toBe("bound-to-parent-turn")
    expect(router.routeLifetimeOf("foreign-shared", "acct_b", true)).toBe("independent-detached")
    expect(router.routeLifetimeOf("foreign-shared", "acct_c", true)).toBeUndefined()

    router.abortParentSubagents(parentForeign, "acct_a", true)
    expect(router.routeLifetimeOf("foreign-shared", "acct_a", true)).toBeUndefined()
    expect(router.routeLifetimeOf("foreign-shared", "acct_b", true)).toBe("independent-detached")
    expect(abortA.signal.aborted).toBe(true)
    expect(abortB.signal.aborted).toBe(false)

    const wrongAccount = await router.resolveTarget("foreign-shared", "acct_c", true)
    expect(wrongAccount).toEqual({ kind: "orphan" })
    const unbound = await router.resolveTarget("foreign-unbound", "acct_b", true)
    expect(unbound).toEqual({ kind: "orphan" })

    const mismatched = router.promoteChildRouteToDetached({
      subagentSessionId: "foreign-shared",
      parentForeignSessionId: parentForeign,
      parentNativeSessionId: h.parentHostSessionID,
      childSessionID: childHost,
      agentId: "ag-shared",
      launchBaseId: "call-other-launch",
    }, "acct_a", true)
    expect(mismatched).toBe(false)

    // Successor launch after explicit unregister gets a fresh route; stale identity cannot affect it.
    router.unregisterChildSession("foreign-shared", parentForeign, "acct_b", true)
    expect(router.routeLifetimeOf("foreign-shared", "acct_b", true)).toBeUndefined()
    const abortC = new AbortController()
    router.registerChildSession("foreign-shared", registration(abortC, "bound-to-parent-turn"), "acct_b", true)
    expect(router.routeLifetimeOf("foreign-shared", "acct_b", true)).toBe("bound-to-parent-turn")
    expect(router.promoteChildRouteToDetached({
      subagentSessionId: "foreign-shared",
      parentForeignSessionId: parentForeign,
      parentNativeSessionId: h.parentHostSessionID,
      childSessionID: childHost,
      agentId: "ag-shared",
      launchBaseId: "call-other-launch",
    }, "acct_b", true)).toBe(false)
    expect(router.routeLifetimeOf("foreign-shared", "acct_b", true)).toBe("bound-to-parent-turn")
    expect(abortB.signal.aborted).toBe(true)
    expect(abortC.signal.aborted).toBe(false)
    router.unregisterChildSession("foreign-shared", parentForeign, "acct_b", true)
  })

  for (const transition of ["background", "paused"] as const) {
    for (const abortMode of ["steer", "cancel"] as const) {
      test(`transition race (${transition}, ${abortMode}): commit-first preserves child ask/update/authority, abort-first closes bound route without revival`, async () => {
        // Order 1: verified transition commits BEFORE parent abort.
        {
          const h = await createS5Harness()
          const abortController = new AbortController()
          const turn = await h.startActiveTurn(abortMode === "cancel" ? abortController.signal : undefined)
          const firstSpec: ChildSpec = { foreignId: `foreign-race-${transition}-1`, agentId: "ag-race-1", callId: "call-race-1" }
          h.holdSpawnAck(firstSpec)
          const child = h.spawnChild(firstSpec)
          await h.waitChildCreated(child)
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("bound-to-parent-turn")

          const gate = deferred<NativeSessionParentage>()
          h.setParentageGate(gate.promise)
          const originalAsk = h.startChildAsk(child, "tc-race-1")
          const originalCall = await h.waitForAsk(originalAsk.before)
          if (transition === "background") h.triggerBackground(child)
          else h.triggerPaused(child)
          await Bun.sleep(20)
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("bound-to-parent-turn")
          gate.resolve({ kind: "child", parentID: h.parentHostSessionID })
          await waitUntil(() => h.runtime.permissionRouter.routeLifetimeOf(child.foreignId) === "independent-detached")
          h.setParentageGate(undefined)
          const pendingEntry = [...h.runtime.pendingByRequest.values()].find((entry) => entry.isSubagent === true && entry.foreignSessionID === child.foreignId)
          expect(pendingEntry?.routeLifetime).toBe("independent-detached")

          if (abortMode === "steer") await h.driver.preemptTurn?.(h.parentHostSessionID, { emitCancelFinish: true })
          else abortController.abort()
          const { parts } = await turn.done
          const held = parts.filter((p) => p.type === "tool-result" && p.toolCallId === child.callId)
          expect(held).toHaveLength(1)
          expect(held[0]?.type === "tool-result" && held[0].isError).toBe(false)
          if (held[0]?.type === "tool-result") {
            expect(JSON.stringify(held[0].result)).toContain("Subagent running in background")
            expect(JSON.stringify(held[0].result)).toContain(child.hostID)
          }
          expect(h.runtime.activeForeignTurns.getFor(undefined, h.foreignRootSessionID)).toBeUndefined()
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("independent-detached")

          const replay = h.attachReplay(child)
          h.events().onUpdate?.(child.foreignId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "race-follow-up" },
          }, {})
          await waitUntil(() => replay.parts.some((part) => part.type === "text-delta" && part.delta.includes("race-follow-up")))

          h.replyAsk(originalCall, "once")
          expect(await originalAsk.promise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
          h.replyAsk(originalCall, "once")

          const freshAsk = h.startChildAsk(child, "tc-race-fresh")
          const freshCall = await h.waitForAsk(freshAsk.before)
          expect(freshCall.sessionID).toBe(child.hostID)
          expect(childChildRulesDeny(freshCall.rules)).toBe(true)
          h.replyAsk(freshCall, "once")
          expect(await freshAsk.promise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

          expect(await h.events().onElicitation?.({ sessionId: child.foreignId, message: "Pick" }))
            .toEqual({ action: "accept", content: { choice: "ok" } })
          expect(h.formCalls.at(-1)).toMatchObject({ sessionID: child.hostID, signalAborted: false })
          expect(await h.events().onForeignEffect?.({ sessionId: child.foreignId, action: "shell", resource: "echo ok" }))
            .toEqual({ kind: "deny", reason: "frozen scope denies shell on echo ok" })
          const fsTarget = join(h.cwd, "race-1.txt")
          writeFileSync(fsTarget, "race-one", "utf8")
          expect(await h.events().onReadTextFile?.({ sessionId: child.foreignId, path: fsTarget }))
            .toEqual({ content: "race-one" })

          // Mismatched-launch negative cannot alter the detached route.
          expect(h.runtime.permissionRouter.promoteChildRouteToDetached({
            subagentSessionId: child.foreignId,
            parentForeignSessionId: h.foreignRootSessionID,
            parentNativeSessionId: h.parentHostSessionID,
            childSessionID: child.hostID,
            agentId: child.agentId,
            launchBaseId: "call-mismatch",
          })).toBe(false)
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("independent-detached")

          const terminalPending = h.startChildAsk(child, "tc-race-terminal")
          await h.waitForAsk(terminalPending.before)
          h.completeChild(child)
          expect(await terminalPending.promise).toEqual({ outcome: "cancelled" })
          h.completeChild(child)
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBeUndefined()
          await expect(h.events().onReadTextFile?.({ sessionId: child.foreignId, path: fsTarget })).rejects.toThrow()
          h.runtime.foreignReplayChannels.unregister(child.hostID)
          await replay.pump
        }

        // Order 2: parent abort commits BEFORE verification; late verification cannot revive the route.
        {
          const h = await createS5Harness()
          const abortController = new AbortController()
          const turn = await h.startActiveTurn(abortMode === "cancel" ? abortController.signal : undefined)
          const secondSpec: ChildSpec = { foreignId: `foreign-race-${transition}-2`, agentId: "ag-race-2", callId: "call-race-2" }
          h.holdSpawnAck(secondSpec)
          const child = h.spawnChild(secondSpec)
          await h.waitChildCreated(child)
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("bound-to-parent-turn")

          const gate = deferred<NativeSessionParentage>()
          h.setParentageGate(gate.promise)
          const originalAsk = h.startChildAsk(child, "tc-race-2")
          const originalCall = await h.waitForAsk(originalAsk.before)
          if (transition === "background") h.triggerBackground(child)
          else h.triggerPaused(child)
          await Bun.sleep(20)
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("bound-to-parent-turn")

          if (abortMode === "steer") await h.driver.preemptTurn?.(h.parentHostSessionID, { emitCancelFinish: true })
          else abortController.abort()
          const { parts } = await turn.done
          const held = parts.filter((p) => p.type === "tool-result" && p.toolCallId === child.callId)
          expect(held).toHaveLength(1)
          expect(held[0]?.type === "tool-result" && held[0].isError).toBe(true)
          if (held[0]?.type === "tool-result") {
            expect(JSON.stringify(held[0].result)).toContain("Subagent cancelled")
            expect(JSON.stringify(held[0].result)).not.toContain("Subagent running in background")
          }
          expect(await originalAsk.promise).toEqual({ outcome: "cancelled" })
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBeUndefined()
          expect(h.runtime.activeForeignTurns.getFor(undefined, h.foreignRootSessionID)).toBeUndefined()

          const bridgeCountAfterAbort = h.bridgeCalls.length
          gate.resolve({ kind: "child", parentID: h.parentHostSessionID })
          await Bun.sleep(30)
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBeUndefined()
          h.setParentageGate(undefined)
          expect(h.runtime.permissionRouter.promoteChildRouteToDetached({
            subagentSessionId: child.foreignId,
            parentForeignSessionId: h.foreignRootSessionID,
            parentNativeSessionId: h.parentHostSessionID,
            childSessionID: child.hostID,
            agentId: child.agentId,
            launchBaseId: "call-mismatch",
          })).toBe(false)

          // Same follow-up update, ask and terminal after abort: nothing survives or revives.
          const replay = h.attachReplay(child)
          h.events().onUpdate?.(child.foreignId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "late-follow-up" },
          }, {})
          await Bun.sleep(30)
          expect(replay.parts.some((part) => part.type === "text-delta" && part.delta.includes("late-follow-up"))).toBe(false)
          h.runtime.foreignReplayChannels.unregister(child.hostID)
          await replay.pump
          expect(await h.events().onPermission!({
            sessionId: child.foreignId,
            toolCall: { toolCallId: "tc-late", kind: "edit", title: "Late", rawInput: { path: join(h.cwd, "late.txt") } },
            options: ALLOW_OPTIONS,
          })).toMatchObject({ outcome: "error", reason: "orphan-session" })
          expect(h.bridgeCalls.length).toBe(bridgeCountAfterAbort)
          expect(await h.events().onElicitation?.({ sessionId: child.foreignId, message: "late form" })).toEqual({ action: "decline" })
          expect(await h.events().onForeignEffect?.({ sessionId: child.foreignId, action: "read", resource: "a.txt" }))
            .toMatchObject({ kind: "deny" })
          const fsTarget = join(h.cwd, "race-2.txt")
          writeFileSync(fsTarget, "race-two", "utf8")
          await expect(h.events().onReadTextFile?.({ sessionId: child.foreignId, path: fsTarget })).rejects.toThrow()
          h.replyAsk(originalCall, "once")
          h.completeChild(child)
          h.completeChild(child)
          expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBeUndefined()
          expect(h.bridgeCalls.length).toBe(bridgeCountAfterAbort)
        }
      })
    }
  }

  test("A4 multi-account Mode-B onPermission: shared subagentSessionId and toolCallId keep live route checks, tool hints, and granular denies strictly account-isolated", async () => {
    const h = await createS5Harness()
    const router = h.runtime.permissionRouter
    const sharedSubagentId = "foreign-shared-sub-a4"
    const sharedToolCallId = "tc-shared-a4"
    const parentForeignA = "foreign-parent-a4-a"
    const parentForeignB = "foreign-parent-a4-b"
    const childHostA = "ses_fsub_a4_acct_a"
    const childHostB = "ses_fsub_a4_acct_b"

    h.runtime.foreignToChild.setFor("acct_a", parentForeignA, h.parentHostSessionID)
    h.runtime.foreignToChild.setFor("acct_b", parentForeignB, h.parentHostSessionID)
    h.runtime.sessionAccountIds.setFor("acct_a", parentForeignA, "acct_a")
    h.runtime.sessionAccountIds.setFor("acct_b", parentForeignB, "acct_b")

    const abortA = new AbortController()
    const abortB = new AbortController()
    router.registerChildSession(sharedSubagentId, {
      parentForeignSessionId: parentForeignA,
      parentNativeSessionId: h.parentHostSessionID,
      childSessionID: childHostA,
      agentId: "ag-shared",
      launchId: "call-a",
      routeLifetime: "independent-detached",
      bootstrapReady: Promise.resolve(true),
      abortController: abortA,
    }, "acct_a", true)
    router.registerChildSession(sharedSubagentId, {
      parentForeignSessionId: parentForeignB,
      parentNativeSessionId: h.parentHostSessionID,
      childSessionID: childHostB,
      agentId: "ag-shared",
      launchId: "call-b",
      routeLifetime: "independent-detached",
      bootstrapReady: Promise.resolve(true),
      abortController: abortB,
    }, "acct_b", true)

    // Store distinct per-account tool hints for the exact same (subagentSessionId, toolCallId).
    handleSessionFacts(h.runtime, [
      { kind: "tool-hint", sessionId: sharedSubagentId, toolCallId: sharedToolCallId, toolName: "toolA", mcpServer: "srv_a", mcpTool: "op_a" },
    ], "acct_a", true)
    handleSessionFacts(h.runtime, [
      { kind: "tool-hint", sessionId: sharedSubagentId, toolCallId: sharedToolCallId, toolName: "toolB", mcpServer: "srv_b", mcpTool: "op_b" },
    ], "acct_b", true)

    // Record a granular deny ONLY on acct_a for edit on cwd-relative "shared-a4.txt".
    const sharedPath = join(h.cwd, "shared-a4.txt")
    await h.runtime.granularDenies.record({
      harnessId: devinProfile.id,
      projectRoot: h.cwd,
      accountId: "acct_a",
      action: "edit",
      resource: "shared-a4.txt",
    })

    // 1. Account-isolated tool hints + live route check on colliding subagentSessionId & toolCallId.
    const beforeHintAsks = h.bridgeCalls.length
    const hintAskA = bridgePermission(h.runtime, {
      sessionId: sharedSubagentId,
      toolCall: { toolCallId: sharedToolCallId, kind: "other", title: "MCP call", rawInput: {} },
      options: ALLOW_OPTIONS,
    }, "acct_a", true)
    const callA = await h.waitForAsk(beforeHintAsks)
    expect(callA.sessionID).toBe(childHostA)
    expect(callA.action).toBe("srv_a_op_a")

    const beforeHintB = h.bridgeCalls.length
    const hintAskB = bridgePermission(h.runtime, {
      sessionId: sharedSubagentId,
      toolCall: { toolCallId: sharedToolCallId, kind: "other", title: "MCP call", rawInput: {} },
      options: ALLOW_OPTIONS,
    }, "acct_b", true)
    const callB = await h.waitForAsk(beforeHintB)
    expect(callB.sessionID).toBe(childHostB)
    expect(callB.action).toBe("srv_b_op_b")

    h.replyAsk(callA, "once")
    h.replyAsk(callB, "once")
    expect(await hintAskA).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(await hintAskB).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // 2. Granular deny on acct_a blocks acct_a's edit ask immediately while acct_b's edit ask still mediates and allows.
    const editToolCallId = "tc-edit-shared-a4"
    const countBeforeDenyA = h.bridgeCalls.length
    const deniedA = await bridgePermission(h.runtime, {
      sessionId: sharedSubagentId,
      toolCall: { toolCallId: editToolCallId, kind: "edit", title: "Edit shared", rawInput: { path: sharedPath } },
      options: ALLOW_OPTIONS,
    }, "acct_a", true)
    expect(deniedA).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(h.bridgeCalls.length).toBe(countBeforeDenyA)

    const allowedB = bridgePermission(h.runtime, {
      sessionId: sharedSubagentId,
      toolCall: { toolCallId: editToolCallId, kind: "edit", title: "Edit shared", rawInput: { path: sharedPath } },
      options: ALLOW_OPTIONS,
    }, "acct_b", true)
    const callEditB = await h.waitForAsk(countBeforeDenyA)
    expect(callEditB.sessionID).toBe(childHostB)
    expect(callEditB.action).toBe("edit")
    h.replyAsk(callEditB, "once")
    expect(await allowedB).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    router.unregisterChildSession(sharedSubagentId, parentForeignA, "acct_a", true)
    router.unregisterChildSession(sharedSubagentId, parentForeignB, "acct_b", true)
  })

  test("A6 bootstrapReady detach race: isBackground arriving while foreignChildren.create is in flight awaits bootstrap, promotes cleanly, and survives parent abort; rejected detach allows retry", async () => {
    const h = await createS5Harness()
    const turn = await h.startActiveTurn()
    const createGate = deferred<void>()
    h.setCreateChildGate(createGate.promise)
    h.setRequireCreatedForParentage(true)

    const child = h.spawnChild({ foreignId: "foreign-boot-race", agentId: "ag-boot-race", callId: "call-boot-race" })
    expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("bound-to-parent-turn")

    // Fire isBackground: true while foreignChildren.create is still gated in flight.
    h.triggerBackground(child)
    await Bun.sleep(20)
    expect(h.createdChildren.some((row) => row.id === child.hostID)).toBe(false)
    expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("bound-to-parent-turn")

    // Release foreignChildren.create: verifyChildRouteDetach awaits bootstrapReady, verifies parentage, and promotes!
    createGate.resolve()
    await h.waitChildCreated(child)
    await waitUntil(() => h.runtime.permissionRouter.routeLifetimeOf(child.foreignId) === "independent-detached")
    h.setCreateChildGate(undefined)
    h.setRequireCreatedForParentage(false)

    // Parent abort MUST NOT kill the promoted detached child route.
    await h.driver.preemptTurn?.(h.parentHostSessionID, { emitCancelFinish: true })
    await turn.done
    expect(h.runtime.permissionRouter.routeLifetimeOf(child.foreignId)).toBe("independent-detached")

    const ask = h.startChildAsk(child, "tc-after-boot-race")
    const call = await h.waitForAsk(ask.before)
    expect(call.sessionID).toBe(child.hostID)
    h.replyAsk(call, "once")
    expect(await ask.promise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    h.completeChild(child)

    // Also prove requestedDetach is cleared if onChildRouteDetachRequest returns false while live, allowing retries.
    const storage = new Map<string, unknown>()
    const replay = createForeignSubagentReplayRegistry()
    let detachAttempts = 0
    const tracker = createForeignSubagentTracker("ses_retry_parent", "fs_retry_parent", {
      port: { create: async (input) => ({ id: input.id, parentID: input.parentID }), prompt: async () => ({}) },
      profile: devinProfile,
      storage: { get: async (k) => storage.get(k) },
      journal: () => {},
      read: readSessionBindingDocument,
      persist: async (k, mutation) => {
        const next = mutation(readSessionBindingDocument(storage.get(k)))
        if (next !== undefined) storage.set(k, next)
      },
      bindingKey: (id) => `bindings/${id}`,
      replay,
      onChildRouteDetachRequest: async () => {
        detachAttempts += 1
        return detachAttempts >= 2
      },
    })
    tracker.observeLifecycleEvent?.({
      subagentSessionId: "fs_retry_sub",
      subagentId: "ag-retry",
      subagentToolCallId: "call-retry",
      subagentStarted: { agentId: "ag-retry", title: "Retry child", isBackground: true },
    })
    await waitUntil(() => detachAttempts === 1)
    await Bun.sleep(10)
    tracker.observeLifecycleEvent?.({
      subagentSessionId: "fs_retry_sub",
      subagentId: "ag-retry",
      subagentToolCallId: "call-retry",
      subagentStarted: { agentId: "ag-retry", title: "Retry child", isBackground: true },
    })
    await waitUntil(() => detachAttempts === 2)
    expect(detachAttempts).toBe(2)
    await tracker.release()
  })
})
