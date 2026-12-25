import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { devinProfile } from "../src/harnesses/devin"
import { createNativeObservations } from "../src/opencode/native-observations"
import { foreignChildDigest, foreignChildSessionID } from "../src/opencode/native-subagent-children"
import { createNativeDelegationDriver, type NativePermissionBridge } from "../src/opencode/provider-adapter"
import type { NativeDelegationEvents } from "../src/opencode/provider-types"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { createTurnStreamFinalizer } from "../src/opencode/runtime/turn-finalizer"
import { emptyUsage } from "../src/opencode/runtime/language-stream"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import {
  collectStream,
  createGatedStorage,
  createScriptedOpenSession,
  deferred,
  PLAN_16_PROVIDER_ROWS,
  primaryCall,
  userMsg,
} from "./support/acp-v2-71-barriers"
import { waitUntil } from "./support/acp-v2-72-children"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
})

const allowAllScope = async () => ({
  kind: "resolved" as const,
  agent: "build",
  rules: [{ action: "*", resource: "*", effect: "allow" as const }],
  complete: true,
})

const assertOuterToolOrdering = (
  parts: readonly LanguageModelV3StreamPart[],
  expectedTerminal: "error" | "finish",
) => {
  const settledResults = parts.filter((p) => p.type === "tool-result" && p.toolCallId === "tc_settled")
  const openResults = parts.filter((p) => p.type === "tool-result" && p.toolCallId === "tc_open")
  const terminals = parts.filter((p) => p.type === "error" || p.type === "finish")

  // Immutable settled output appears strictly once and non-error.
  expect(settledResults).toHaveLength(1)
  if (settledResults[0]?.type === "tool-result") {
    expect(settledResults[0].isError).toBeFalsy()
  }

  // Formerly open tool receives strictly one truthful error/cancelled tool-result.
  expect(openResults).toHaveLength(1)
  if (openResults[0]?.type === "tool-result") {
    expect(openResults[0].isError).toBe(true)
  }

  // Strictly one terminal part, arriving AFTER every flushed tool-result!
  expect(terminals).toHaveLength(1)
  expect(terminals[0]?.type).toBe(expectedTerminal)
  const openResultIdx = parts.findIndex((p) => p.type === "tool-result" && p.toolCallId === "tc_open")
  const terminalIdx = parts.findIndex((p) => p.type === "error" || p.type === "finish")
  expect(openResultIdx).toBeGreaterThan(-1)
  expect(terminalIdx).toBeGreaterThan(openResultIdx)

  // Zero executable host fallback tool-call parts (every tool-call stays providerExecuted: true).
  for (const p of parts) {
    if (p.type === "tool-call") expect(p.providerExecuted).toBe(true)
  }
}

describe("ACP-V2-71 S8: TurnStreamFinalizer and outer doStream terminal tool draining", () => {
  test("TurnStreamFinalizer unit: first terminal wins, flushes unresolved parent tools with non-success fallback, preserves detached running child, and skips writes on detached reader", () => {
    const obs = createNativeObservations({
      identity: { childSessionID: "ses_unit_1", foreignSessionID: "fs_unit_1", turn: 1 },
      profile: devinProfile,
    })
    const emitted: LanguageModelV3StreamPart[] = []
    let closes = 0
    let writable = true

    const emitEffect = (effect: ReturnType<typeof obs.observe>) => {
      if (effect.kind === "accepted") {
        for (const p of effect.parts) if (writable) emitted.push(p)
      }
    }

    // Open 3 providerExecuted tools: one settled, one open parent tool, one held detached background child spawn.
    emitEffect(obs.observe({ event: "call", toolCallId: "tc_done", name: "read", data: { kind: "read", title: "Read file" } }))
    emitEffect(obs.observe({ event: "update", toolCallId: "tc_done", status: "completed", data: { status: "completed", rawOutput: "content" } }))
    emitEffect(obs.observe({ event: "call", toolCallId: "tc_parent_open", name: "execute", data: { kind: "execute", title: "Run build" } }))
    emitEffect(obs.observe({ event: "call", toolCallId: "tc_detached_bg", name: "subagent", data: { kind: "execute", title: "Background child" } }, true))
    emitEffect(obs.observe({ event: "update", toolCallId: "tc_detached_bg", status: "completed", data: { status: "completed" } }, true))

    const finalizer = createTurnStreamFinalizer({
      stopUpdates: () => {},
      closeBlocks: () => {},
      flushUnsettled: (resolveHeld, options) => obs.flushUnsettled(resolveHeld, options),
      // Detached background child explicitly reports `{ state: "running" }` — parent failure MUST NOT settle it!
      resolveHeldOutcome: (id) =>
        id === "tc_detached_bg" ? { state: "running", output: "still running", childSessionIDs: ["ses_bg_1"] } : undefined,
      isWritable: () => writable,
      enqueue: (part) => { if (writable) emitted.push(part) },
      closeStream: () => {
        if (!writable) return
        writable = false
        closes += 1
      },
    })

    expect(finalizer.finalize({ reason: "failed", terminal: { kind: "error", error: new Error("stream boom") } })).toBe(true)
    // Competing second finalization is strictly a no-op.
    expect(finalizer.finalize({ reason: "turn-end", terminal: { kind: "finish", part: { type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage: emptyUsage() } } })).toBe(false)

    expect(closes).toBe(1)
    const doneResults = emitted.filter((p) => p.type === "tool-result" && p.toolCallId === "tc_done")
    const parentOpenResults = emitted.filter((p) => p.type === "tool-result" && p.toolCallId === "tc_parent_open")
    const detachedResults = emitted.filter((p) => p.type === "tool-result" && p.toolCallId === "tc_detached_bg")
    expect(doneResults).toHaveLength(1)
    expect(parentOpenResults).toHaveLength(1)
    expect(parentOpenResults[0]?.type === "tool-result" && parentOpenResults[0].isError).toBe(true)
    // Detached running child preserves non-error running state (NOT failed/cancelled by parent failure!).
    expect(detachedResults).toHaveLength(1)
    expect(detachedResults[0]?.type === "tool-result" && detachedResults[0].isError).toBe(false)
    expect(JSON.stringify(detachedResults[0])).toContain("running")

    const parentOpenIdx = emitted.findIndex((p) => p.type === "tool-result" && p.toolCallId === "tc_parent_open")
    const errIdx = emitted.findIndex((p) => p.type === "error")
    expect(errIdx).toBeGreaterThan(parentOpenIdx)

    // Already detached reader receives zero writes.
    const detachedWrites: LanguageModelV3StreamPart[] = []
    const detachedFinalizer = createTurnStreamFinalizer({
      stopUpdates: () => {},
      closeBlocks: () => {},
      flushUnsettled: () => [{ type: "tool-result", toolCallId: "tc_x", toolName: "bash", result: { error: "x" }, isError: true }],
      resolveHeldOutcome: () => undefined,
      isWritable: () => false,
      enqueue: (p) => detachedWrites.push(p),
      closeStream: () => {},
    })
    expect(detachedFinalizer.finalize({ reason: "cancelled", terminal: { kind: "error", error: new Error("late") } })).toBe(true)
    expect(detachedWrites).toEqual([])
  })

  for (const mode of ["rejection", "transport-loss", "cancel-timeout", "ordinary-finish", "competing-late-completion"] as const) {
    test(`S8 outer doStream drain (${mode}): two providerExecuted calls (one settled, one open) drain truthful tool-result before single terminal`, async () => {
      const cwd = `/tmp/acp71-s8-${mode}-${Math.random().toString(36).slice(2)}`
      const sessionID = `ses_s8_${mode}`
      const devin = PLAN_16_PROVIDER_ROWS[0]!
      const storage = createGatedStorage()
      const stamp = simulatedNativeIds(devin.profile.provider)
      const toolsOpened = deferred<void>()
      const releasePrompt = deferred<void>()
      const prevCancelMs = process.env["HMOC_CANCEL_SETTLE_MS"]
      if (mode === "cancel-timeout" || mode === "competing-late-completion") {
        process.env["HMOC_CANCEL_SETTLE_MS"] = "30"
      }
      cleanups.push(async () => {
        if (prevCancelMs === undefined) delete process.env["HMOC_CANCEL_SETTLE_MS"]
        else process.env["HMOC_CANCEL_SETTLE_MS"] = prevCancelMs
      })

      const driver = createNativeDelegationDriver({
        profile: devin.profile,
        cwd,
        storage,
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: createScriptedOpenSession(devin, {
          onPrompt: async ({ sessionId, events }) => {
            events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_settled", kind: "read", title: "Read A" }, {})
            events.onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc_settled", status: "completed", rawOutput: "done-ok" }, {})
            events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_open", kind: "execute", title: "Run B" }, {})
            toolsOpened.resolve()
            if (mode === "rejection") throw new Error("provider prompt rejected")
            if (mode === "transport-loss") throw new Error("transport pipe closed unexpectedly")
            if (mode === "ordinary-finish") {
              events.onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished" } }, {})
              return { stopReason: "end_turn", text: "finished", thoughts: "" }
            }
            // Hold prompt open past cancel timeout; for competing-late-completion, resolve late after timeout settles.
            await releasePrompt.promise
            return { stopReason: "end_turn", text: "too-late", thoughts: "" }
          },
        }),
      })
      cleanups.push(() => driver.close())

      const abort = new AbortController()
      const streamRes = await driver.doStream(primaryCall(devin.profile, sessionID, [userMsg("run two tools")], stamp, { abortSignal: abort.signal }))
      const collected = collectStream(streamRes.stream)

      await toolsOpened.promise
      if (mode === "cancel-timeout" || mode === "competing-late-completion") {
        abort.abort(new Error("user cancelled"))
      }

      const { parts } = await collected
      if (mode === "competing-late-completion") {
        releasePrompt.resolve()
        await Promise.resolve()
      } else {
        releasePrompt.resolve()
      }

      assertOuterToolOrdering(parts, mode === "ordinary-finish" ? "finish" : "error")
    })
  }

  test("S8 detached outer reader: reader.cancel() retires local resources without leaking waits or writing to closed stream", async () => {
    const cwd = `/tmp/acp71-s8-detached-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_s8_detached"
    const devin = PLAN_16_PROVIDER_ROWS[0]!
    const storage = createGatedStorage()
    const toolsOpened = deferred<void>()
    const releasePrompt = deferred<void>()
    const prevCancelMs = process.env["HMOC_CANCEL_SETTLE_MS"]
    process.env["HMOC_CANCEL_SETTLE_MS"] = "30"
    cleanups.push(async () => {
      if (prevCancelMs === undefined) delete process.env["HMOC_CANCEL_SETTLE_MS"]
      else process.env["HMOC_CANCEL_SETTLE_MS"] = prevCancelMs
    })

    const driver = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin, {
        onPrompt: async ({ sessionId, events }) => {
          events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_open", kind: "execute", title: "Long op" }, {})
          toolsOpened.resolve()
          await releasePrompt.promise
          return { stopReason: "cancelled", text: "", thoughts: "" }
        },
      }),
    })
    cleanups.push(() => driver.close())

    const streamRes = await driver.doStream(primaryCall(devin.profile, sessionID, [userMsg("cancel reader")]))
    const reader = streamRes.stream.getReader()
    await toolsOpened.promise
    await reader.cancel()
    reader.releaseLock()
    releasePrompt.resolve()
    // No unhandled rejection or hang; driver settles cleanly.
    expect(driver.inFlightClaim(sessionID)).toBeUndefined()
  })

  for (const row of PLAN_16_PROVIDER_ROWS) {
    test(`S8 five-provider matrix [${row.id}]: outer doStream drains settled + flushed open tool-result before terminal error on prompt rejection`, async () => {
      const cwd = `/tmp/acp71-s8-matrix-${row.id}-${Math.random().toString(36).slice(2)}`
      const sessionID = `ses_s8_matrix_${row.id}`
      const storage = createGatedStorage()
      const stamp = simulatedNativeIds(row.profile.provider)

      const driver = createNativeDelegationDriver({
        profile: row.profile,
        cwd,
        storage,
        sessionParentage: rootParentage,
        roleScope: allowAllScope,
        spawnEngine: async () => { throw new Error("unused") },
        openSession: createScriptedOpenSession(row, {
          onPrompt: async ({ sessionId, events }) => {
            events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_settled", kind: "read", title: "Settled read" }, {})
            events.onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc_settled", status: "completed", rawOutput: "done-ok" }, {})
            events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_open", kind: "execute", title: "Interrupted tool" }, {})
            throw new Error(`simulated transport failure on ${row.id}`)
          },
        }),
      })
      cleanups.push(() => driver.close())

      const { parts } = await collectStream(
        (await driver.doStream(primaryCall(row.profile, sessionID, [userMsg("matrix S8 check")], stamp))).stream,
      )
      assertOuterToolOrdering(parts, "error")
    })
  }

  test("Joint ACP-V2-71 + ACP-V2-72: parent cancel timeout flushes parent shared_1 via TurnStreamFinalizer while independent-detached Mode-B child keeps its colliding shared_1 route mediated and completes independently", async () => {
    const cwd = `/tmp/acp71-72-joint-${Math.random().toString(36).slice(2)}`
    const parentSessionID = "ses_joint_parent_71_72"
    const foreignRootID = "fs_joint_root_71_72"
    const childForeignID = "fs_joint_child_71_72"
    const childCallID = "sub_call_joint_1"
    const childHostID = foreignChildSessionID(foreignChildDigest(parentSessionID, foreignRootID, childCallID))
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devinProfile.provider)
    const releasePrompt = deferred<void>()
    const promptEntered = deferred<void>()
    let events: NativeDelegationEvents | undefined
    const createdChildren: string[] = []
    const childAskIds: Array<{ readonly id: string; readonly sessionID: string; readonly resources: readonly string[] }> = []
    const prevCancelMs = process.env["HMOC_CANCEL_SETTLE_MS"]
    process.env["HMOC_CANCEL_SETTLE_MS"] = "30"
    cleanups.push(async () => {
      if (prevCancelMs === undefined) delete process.env["HMOC_CANCEL_SETTLE_MS"]
      else process.env["HMOC_CANCEL_SETTLE_MS"] = prevCancelMs
    })

    const bridge: NativePermissionBridge = {
      ask: async (input) => {
        childAskIds.push({ id: input.id, sessionID: input.sessionID, resources: [...input.resources] })
        return { kind: "asked", id: input.id }
      },
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage,
      subagentAskGraceMs: 0,
      sessionParentage: async (sid) => {
        if (sid === parentSessionID) return { kind: "root" }
        if (sid === childHostID) return { kind: "child", parentID: parentSessionID }
        return { kind: "unknown", reason: `unexpected ${sid}` }
      },
      roleScope: async ({ sessionID, agentID }) => {
        if (sessionID === parentSessionID) {
          return { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }], complete: true }
        }
        if (sessionID === childHostID) {
          return {
            kind: "resolved",
            agent: agentID,
            rules: [
              { action: "*", resource: "*", effect: "allow" },
              { action: "edit", resource: "*", effect: "ask" },
            ],
            complete: true,
          }
        }
        return { kind: "unknown", agent: agentID, reason: "unknown" }
      },
      permissionBridge: bridge,
      foreignChildren: {
        create: async (input) => {
          createdChildren.push(input.id)
          return {
            id: input.id,
            parentID: input.parentID,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.agent === undefined ? {} : { agent: input.agent }),
            ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
          }
        },
        prompt: async () => ({}),
      },
      spawnEngine: async (input) => {
        events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: foreignRootID,
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
          }),
          prompt: async (sid) => {
            // Parent opens colliding raw toolCallId "shared_1" and spawns an independent-detached background child.
            input.events.onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "shared_1", kind: "execute", title: "Parent shared_1" }, {})
            input.events.onUpdate?.(sid, { sessionUpdate: "subagent_spawned" }, {
              subagentSessionId: childForeignID,
              subagentId: "bg-worker",
              subagentToolCallId: childCallID,
              subagentStarted: { agentId: "bg-worker", title: "Detached worker", isBackground: true },
            })
            promptEntered.resolve()
            await releasePrompt.promise
            return { stopReason: "cancelled", text: "", thoughts: "" }
          },
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { releasePrompt.resolve() },
        }
      },
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()

    const abort = new AbortController()
    const streamRes = await driver.doStream(primaryCall(devinProfile, parentSessionID, [userMsg("spawn detached child")], stamp, { abortSignal: abort.signal }))
    const parentDone = collectStream(streamRes.stream)

    await promptEntered.promise
    await waitUntil(() => createdChildren.includes(childHostID) && runtime?.foreignReplayChannels.get(childHostID) !== undefined)

    // Attach detached child replay stream and open its colliding raw toolCallId "shared_1".
    const childChannel = runtime!.foreignReplayChannels.get(childHostID)!
    const childParts: LanguageModelV3StreamPart[] = []
    const childStream = childChannel.attach(new AbortController().signal, {
      onDrained: () => runtime!.foreignReplayChannels.markDrained(childHostID),
    })
    runtime!.foreignReplayChannels.markAttached(childHostID)
    const childPump = (async () => {
      const reader = childStream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        childParts.push(next.value)
      }
    })()

    events!.onUpdate?.(childForeignID, { sessionUpdate: "tool_call", toolCallId: "shared_1", kind: "edit", title: "Child shared_1" }, {})

    // Cancel parent and let cancel timeout settle parent's TurnStreamFinalizer while keeping detached child alive.
    abort.abort(new Error("parent cancelled"))
    const parentResult = await parentDone

    const parentFlushedShared = parentResult.parts.filter((p) => p.type === "tool-result" && p.toolCallId === "shared_1")
    expect(parentFlushedShared).toHaveLength(1)
    expect(parentFlushedShared[0]?.type === "tool-result" && parentFlushedShared[0].isError).toBe(true)
    const parentErrorIdx = parentResult.parts.findIndex((p) => p.type === "error")
    const parentFlushIdx = parentResult.parts.findIndex((p) => p.type === "tool-result" && p.toolCallId === "shared_1")
    expect(parentErrorIdx).toBeGreaterThan(parentFlushIdx)

    // After parent cancel timeout, the detached child's permission ask for its own "shared_1" STILL routes to the child host session!
    const childAskPromise = events!.onPermission!({
      sessionId: childForeignID,
      toolCall: { toolCallId: "shared_1", kind: "edit", title: "Child shared_1", rawInput: { path: join(cwd, "child-out.txt") } },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
      ],
    })
    await waitUntil(() => childAskIds.length === 1)
    expect(childAskIds[0]?.sessionID).toBe(childHostID)
    driver.hostPermissionReply({ sessionID: childHostID, requestID: childAskIds[0]!.id, reply: "once" })
    const childDecision = await childAskPromise
    expect(childDecision).toEqual({ outcome: "selected", optionId: "allow-once" })

    // Detached child now completes its colliding "shared_1" cleanly and finishes independently.
    events!.onUpdate?.(childForeignID, { sessionUpdate: "tool_call_update", toolCallId: "shared_1", status: "completed", rawOutput: "child-ok" }, {})
    events!.onUpdate?.(foreignRootID, { sessionUpdate: "subagent_update" }, {
      subagentSessionId: childForeignID,
      subagentId: "bg-worker",
      subagentToolCallId: childCallID,
      subagentCompleted: { agentId: "bg-worker", success: true, summary: "child-ok" },
    })
    await childPump
    releasePrompt.resolve()

    const childCompletedShared = childParts.filter((p) => p.type === "tool-result" && p.toolCallId === "shared_1")
    expect(childCompletedShared).toHaveLength(1)
    expect(childCompletedShared[0]?.type === "tool-result" && childCompletedShared[0].isError).toBeFalsy()
  })

  for (const detachedKind of ["background", "paused"] as const) {
    for (const interruptMode of ["cancel", "steer", "cancel-timeout"] as const) {
      test(`A2 end-to-end (${detachedKind} child, parent ${interruptMode}): held subagent spawn-ack settles as running (isError: false), never cancelled`, async () => {
        const cwd = `/tmp/acp71-a2-${detachedKind}-${interruptMode}-${Math.random().toString(36).slice(2)}`
        const parentSessionID = `ses_a2_${detachedKind}_${interruptMode}`
        const foreignRootID = `fs_a2_root_${detachedKind}_${interruptMode}`
        const childForeignID = `fs_a2_child_${detachedKind}_${interruptMode}`
        const heldCallID = "sub_held_detached_1"
        const childHostID = foreignChildSessionID(foreignChildDigest(parentSessionID, foreignRootID, heldCallID))
        const storage = createGatedStorage()
        const stamp = simulatedNativeIds(devinProfile.provider)
        const promptEntered = deferred<void>()
        const releasePrompt = deferred<void>()
        const createdChildren: string[] = []
        const prevCancelMs = process.env["HMOC_CANCEL_SETTLE_MS"]
        if (interruptMode === "cancel-timeout") process.env["HMOC_CANCEL_SETTLE_MS"] = "30"
        cleanups.push(async () => {
          if (prevCancelMs === undefined) delete process.env["HMOC_CANCEL_SETTLE_MS"]
          else process.env["HMOC_CANCEL_SETTLE_MS"] = prevCancelMs
        })

        const driver = createNativeDelegationDriver({
          profile: devinProfile,
          cwd,
          storage,
          holdEmptySubagentSpawnAck: true,
          subagentAskGraceMs: 0,
          sessionParentage: async (sid) =>
            sid === parentSessionID ? { kind: "root" } : { kind: "child", parentID: parentSessionID },
          roleScope: allowAllScope,
          foreignChildren: {
            create: async (input) => {
              createdChildren.push(input.id)
              return {
                id: input.id,
                parentID: input.parentID,
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.agent === undefined ? {} : { agent: input.agent }),
                ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
              }
            },
            prompt: async () => ({}),
          },
          spawnEngine: async (input) => ({
            alive: true,
            newSession: async () => ({
              sessionId: foreignRootID,
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
            }),
            loadSession: async () => ({
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "ask" }, { id: "plan" }, { id: "bypass" }] },
            }),
            prompt: async (sid) => {
              input.events.onUpdate?.(sid, {
                sessionUpdate: "tool_call",
                toolCallId: heldCallID,
                name: "subagent",
                kind: "other",
                status: "in_progress",
                rawInput: { description: "Detached child task", prompt: "keep running" },
              }, {})
              input.events.onUpdate?.(sid, {
                sessionUpdate: "tool_call_update",
                toolCallId: heldCallID,
                status: "completed",
              }, {})
              input.events.onUpdate?.(sid, { sessionUpdate: "subagent_spawned" }, {
                subagentSessionId: childForeignID,
                subagentId: "bg-held-worker",
                subagentToolCallId: heldCallID,
                subagentStarted: {
                  agentId: "bg-held-worker",
                  title: "Detached held worker",
                  ...(detachedKind === "background" ? { isBackground: true } : {}),
                },
                ...(detachedKind === "paused" ? { subagentPaused: true } : {}),
              })
              promptEntered.resolve()
              await releasePrompt.promise
              return { stopReason: "cancelled", text: "", thoughts: "" }
            },
            cancel: async () => {
              if (interruptMode !== "cancel-timeout") releasePrompt.resolve()
            },
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => { releasePrompt.resolve() },
          }),
        })
        cleanups.push(() => driver.close())

        const abort = new AbortController()
        const streamRes = await driver.doStream(
          primaryCall(devinProfile, parentSessionID, [userMsg("launch held detached child")], stamp, { abortSignal: abort.signal }),
        )
        const parentDone = collectStream(streamRes.stream)

        await promptEntered.promise
        await waitUntil(() => createdChildren.includes(childHostID))

        if (interruptMode === "steer") {
          await driver.preemptTurn?.(parentSessionID, { emitCancelFinish: true })
        } else {
          abort.abort(new Error(`parent ${interruptMode}`))
        }

        const { parts } = await parentDone
        releasePrompt.resolve()

        const heldResults = parts.filter((p) => p.type === "tool-result" && p.toolCallId === heldCallID)
        expect(heldResults).toHaveLength(1)
        const held = heldResults[0]!
        expect(held.type).toBe("tool-result")
        if (held.type === "tool-result") {
          expect(held.isError).toBe(false)
          expect(JSON.stringify(held.result)).toContain("Subagent running in background")
          expect(JSON.stringify(held.result)).toContain(childHostID)
          expect(JSON.stringify(held.result)).not.toContain("Subagent cancelled")
        }
      })
    }
  }

  test("A9 microtask abort window: abort firing after phase=executing but before outer reader attaches still drains flushed tool-results and terminal error", async () => {
    const cwd = `/tmp/acp71-a9-microtask-${Math.random().toString(36).slice(2)}`
    const sessionID = "ses_a9_microtask_abort"
    const devin = PLAN_16_PROVIDER_ROWS[0]!
    const storage = createGatedStorage()
    const stamp = simulatedNativeIds(devin.profile.provider)
    const abort = new AbortController()
    const releasePrompt = deferred<void>()
    const prevCancelMs = process.env["HMOC_CANCEL_SETTLE_MS"]
    process.env["HMOC_CANCEL_SETTLE_MS"] = "30"
    cleanups.push(async () => {
      if (prevCancelMs === undefined) delete process.env["HMOC_CANCEL_SETTLE_MS"]
      else process.env["HMOC_CANCEL_SETTLE_MS"] = prevCancelMs
    })

    const driver = createNativeDelegationDriver({
      profile: devin.profile,
      cwd,
      storage,
      sessionParentage: rootParentage,
      roleScope: allowAllScope,
      spawnEngine: async () => { throw new Error("unused") },
      openSession: createScriptedOpenSession(devin, {
        onPrompt: async ({ sessionId, events }) => {
          events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_settled", kind: "read", title: "Read A" }, {})
          events.onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tc_settled", status: "completed", rawOutput: "done-ok" }, {})
          events.onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "tc_open", kind: "execute", title: "Run B" }, {})
          // Fire abort synchronously inside onPrompt while inFlight.phase === "executing"
          // BEFORE admitStream's resolved promise attaches `reader` in doStream!
          abort.abort(new Error("microtask window cancel"))
          await releasePrompt.promise
          return { stopReason: "cancelled", text: "", thoughts: "" }
        },
      }),
    })
    cleanups.push(() => driver.close())

    const streamRes = await driver.doStream(
      primaryCall(devin.profile, sessionID, [userMsg("abort in microtask window")], stamp, { abortSignal: abort.signal }),
    )
    const { parts } = await collectStream(streamRes.stream)
    releasePrompt.resolve()
    assertOuterToolOrdering(parts, "error")
  })
})
