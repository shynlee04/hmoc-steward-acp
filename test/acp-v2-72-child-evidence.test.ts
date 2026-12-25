import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, symlink, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { antigravityProfile } from "../src/harness-antigravity"
import type { ChildProgress, ChildTerminal, DetachedSubagentWatcherEvent } from "../src/core/detached-subagent-watcher"
import { createAntigravityChildWatcher } from "../src/harnesses/antigravity/child-work"
import { createForeignSubagentReplayRegistry } from "../src/opencode/foreign-subagent-replay"
import { readSessionBindingDocument } from "../src/opencode/runtime/binding-format"
import {
  createForeignSubagentTracker,
  foreignChildDigest,
  foreignChildSessionID,
  type ForeignSubagentBindingMutation,
  type NativeForeignChildrenPort,
} from "../src/opencode/native-subagent-children"
import type { SessionBinding } from "../src/opencode/provider-types"
import {
  createTempCleanupBag,
  makeTempDir,
  waitUntil,
  writeJsonFile as writeJson,
  writeLinesFile as writeLines,
} from "./support/acp-v2-72-children"

const bags: Array<ReturnType<typeof createTempCleanupBag>> = []
const trackers: Array<{ release: () => Promise<void> }> = []

afterEach(async () => {
  for (const tracker of trackers.splice(0)) await tracker.release().catch(() => {})
  for (const bag of bags.splice(0)) await bag.cleanup()
})

const newBag = () => {
  const bag = createTempCleanupBag()
  bags.push(bag)
  return bag
}

const ROOT = "87134ccb-9252-494e-ad11-4cdc94f1f5af"
const CHILD = "d9062808-fc1a-4e65-b9f1-6c7a64397d81"
const CALL = "call_72_evidence"

const makeEnv = (geminiHome: string) => {
  const base = resolveCrossOsEnv()
  return { ...base, env: { ...base.env, GEMINI_HOME: geminiHome } }
}

const seedChild = async (input: {
  readonly geminiHome: string
  readonly childId?: string
  readonly callId?: string
  readonly state?: string | null
  readonly truncatedRecord?: boolean
  readonly message?: string
  readonly messageSender?: string
  readonly launchSender?: string
  readonly transcript?: readonly unknown[]
}): Promise<{ readonly dataRoot: string; readonly childId: string; readonly callId: string }> => {
  const childId = input.childId ?? CHILD
  const callId = input.callId ?? CALL
  const dataRoot = join(input.geminiHome, "antigravity-cli")
  const recordPath = join(dataRoot, "brain", ROOT, ".system_generated", "subagents", `${childId}.json`)
  if (input.truncatedRecord === true) {
    await mkdir(join(recordPath, ".."), { recursive: true })
    await Bun.write(recordPath, "{\"conversationId\":")
  } else if (input.state !== null) {
    await writeJson(recordPath, {
      conversationId: childId,
      subagentDescriptor: { typeName: "reviewer", role: "Standards Reviewer" },
      state: input.state ?? "SUBAGENT_STATE_ALIVE",
    })
  }
  await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
    id: `launch-${callId}`,
    sender: input.launchSender ?? ROOT,
    recipient: childId,
    content: "Audit the evidence flow",
    sourceMetadata: { tool: { conversationId: ROOT, toolCall: { id: callId, name: "invoke_subagent" } } },
  })
  if (input.message !== undefined) {
    await writeJson(join(dataRoot, "brain", ROOT, ".system_generated", "messages", `reply-${callId}.json`), {
      id: `reply-${callId}`,
      sender: input.messageSender ?? childId,
      recipient: ROOT,
      content: input.message,
    })
  }
  if (input.transcript !== undefined) {
    await writeLines(join(dataRoot, "brain", childId, ".system_generated", "logs", "transcript.jsonl"), input.transcript)
  }
  return { dataRoot, childId, callId }
}

const watch = async (input: {
  readonly geminiHome: string
  readonly callId?: string
  readonly trackOpts?: { readonly toolName?: string; readonly multiChild?: boolean; readonly expectedCount?: number }
}) => {
  const events: DetachedSubagentWatcherEvent[] = []
  const watcher = createAntigravityChildWatcher({
    rootSessionId: ROOT,
    env: makeEnv(input.geminiHome),
    onEvent: (event) => events.push(event),
  })
  watcher.track(input.callId ?? CALL, { background: true }, input.trackOpts)
  await watcher.pollNow()
  return { watcher, events }
}

const completedEvents = (events: readonly DetachedSubagentWatcherEvent[]): readonly ChildTerminal[] =>
  events.filter((event): event is ChildTerminal => event.kind === "completed")

const progressEvents = (events: readonly DetachedSubagentWatcherEvent[]): readonly ChildProgress[] =>
  events.filter((event): event is ChildProgress => event.kind === "progress")

describe("ACP-V2-72 D1: ChildProgress vs ChildTerminal differential matrix", () => {
  test("KILLED absent, KILLED + message, FAILED + message, and ALIVE + message keep delivery separate from terminal proof", async () => {
    const rows = [
      { state: "SUBAGENT_STATE_KILLED", message: false, terminal: "cancelled" },
      { state: "SUBAGENT_STATE_KILLED", message: true, terminal: "cancelled" },
      { state: "SUBAGENT_STATE_FAILED", message: true, terminal: "error" },
      { state: "SUBAGENT_STATE_ALIVE", message: true, terminal: undefined },
    ] as const
    for (const row of rows) {
      const bag = newBag()
      const geminiHome = await makeTempDir(bag, `agy-72-d1-${row.state}-`)
      await seedChild({
        geminiHome,
        state: row.state,
        ...(row.message ? { message: "Halfway, still working" } : {}),
      })
      const { watcher, events } = await watch({ geminiHome })
      try {
        expect(events.some((event) => event.kind === "correlated" && event.childId === CHILD)).toBe(true)
        const terminals = completedEvents(events)
        if (row.terminal === undefined) {
          expect(terminals).toHaveLength(0)
          expect(progressEvents(events).some((event) => event.text === "Halfway, still working")).toBe(true)

          // Later explicit terminal proof closes the open child exactly once with matching state.
          const explicit = "SUBAGENT_STATE_COMPLETED"
          await writeJson(join(geminiHome, "antigravity-cli", "brain", ROOT, ".system_generated", "subagents", `${CHILD}.json`), {
            conversationId: CHILD,
            subagentDescriptor: { typeName: "reviewer", role: "Standards Reviewer" },
            state: explicit,
          })
          await watcher.pollNow()
          expect(completedEvents(events)).toHaveLength(1)
          expect(completedEvents(events)[0]).toMatchObject({ childId: CHILD, state: "completed" })
          await watcher.pollNow()
          await watcher.pollNow()
          expect(completedEvents(events)).toHaveLength(1)
        } else {
          expect(terminals).toHaveLength(1)
          expect(terminals[0]).toMatchObject({ childId: CHILD, state: row.terminal })
          if (row.message) {
            expect(progressEvents(events).some((event) => event.text === "Halfway, still working")).toBe(true)
          }
          // Duplicate polls and late messages cannot replace or repeat the terminal.
          await writeJson(join(geminiHome, "antigravity-cli", "brain", ROOT, ".system_generated", "messages", "late.json"), {
            id: "late-msg",
            sender: CHILD,
            recipient: ROOT,
            content: "Success happened!",
          })
          await watcher.pollNow()
          expect(completedEvents(events)).toHaveLength(1)
          expect(completedEvents(events)[0]?.state).toBe(row.terminal)
        }
      } finally {
        watcher.stop()
      }
    }
  })

  test("tracker replays progress once, settles one matching terminal, reports the matching held outcome, and never executes replayed tools", async () => {
    const bag = newBag()
    const geminiHome = await makeTempDir(bag, "agy-72-d1-tracker-")
    const { dataRoot } = await seedChild({ geminiHome, state: "SUBAGENT_STATE_ALIVE", message: "Halfway, still working" })
    await writeLines(join(dataRoot, "brain", CHILD, ".system_generated", "logs", "transcript.jsonl"), [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", thinking: "Inspecting evidence." },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "send_message", args: { Recipient: JSON.stringify(ROOT), Message: "\"Halfway, still working\"" } }],
      },
    ])

    const owner = "ses_72_child_owner"
    const storage = new Map<string, SessionBinding>()
    const replay = createForeignSubagentReplayRegistry()
    const port: NativeForeignChildrenPort = {
      create: async (input) => ({ id: input.id, parentID: input.parentID, metadata: input.metadata }),
      prompt: async () => ({}),
    }
    const tracker = createForeignSubagentTracker(owner, ROOT, {
      port,
      profile: antigravityProfile,
      storage: { get: async (key) => storage.get(key) },
      journal: () => {},
      read: readSessionBindingDocument,
      persist: async (key, mutation: ForeignSubagentBindingMutation) => {
        const next = mutation(readSessionBindingDocument(storage.get(key)))
        if (next !== undefined) storage.set(key, next)
      },
      bindingKey: (id) => `bindings/${id}`,
      replay,
      env: makeEnv(geminiHome),
      detachedChildPollMs: 10,
      detachedChildWatcher: createAntigravityChildWatcher,
    })
    trackers.push({ release: () => tracker.release() })
    tracker.observe(
      { event: "call", toolCallId: CALL, name: "invoke_subagent", status: "pending", data: { kind: "other", rawInput: { Role: "Standards Reviewer", TypeName: "reviewer" } } },
      {},
    )
    tracker.observe(
      { event: "update", toolCallId: CALL, name: "invoke_subagent", status: "completed", data: { kind: "other", title: "Run invoke_subagent" } },
      {},
    )

    const childSessionID = foreignChildSessionID(foreignChildDigest(owner, ROOT, CALL))
    await waitUntil(() => replay.get(childSessionID) !== undefined)
    const channel = replay.get(childSessionID)!
    const parts: LanguageModelV3StreamPart[] = []
    const stream = channel.attach(new AbortController().signal, { onDrained: () => replay.markDrained(childSessionID) })
    replay.markAttached(childSessionID)
    const pump = (async () => {
      const reader = stream.getReader()
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        parts.push(next.value)
      }
    })()

    await waitUntil(() => parts.some((part) => part.type === "tool-result" && JSON.stringify(part).includes("Message delivered to parent.")))
    await tracker.drain()
    expect(parts.some((part) => part.type === "finish" || part.type === "error")).toBe(false)
    expect(tracker.heldOutcome?.(CALL, false)?.state).toBe("running")

    // Duplicate polls keep the child open and never duplicate the delivery tool result.
    await tracker.drain()
    await Bun.sleep(30)
    expect(parts.filter((part) => part.type === "tool-result" && JSON.stringify(part).includes("Message delivered to parent."))).toHaveLength(1)

    // Explicit failure closes once with error and matching held outcome.
    await writeJson(join(dataRoot, "brain", ROOT, ".system_generated", "subagents", `${CHILD}.json`), {
      conversationId: CHILD,
      subagentDescriptor: { typeName: "reviewer", role: "Standards Reviewer" },
      state: "SUBAGENT_STATE_FAILED",
    })
    await waitUntil(() => parts.some((part) => part.type === "error" || part.type === "finish"))
    await pump
    await tracker.drain()
    expect(parts.filter((part) => part.type === "error")).toHaveLength(1)
    expect(parts.some((part) => part.type === "finish")).toBe(false)
    expect(tracker.heldOutcome?.(CALL, false)?.state).toBe("error")
  })

  test("missing or truncated evidence, stale launch, mismatched sender, and contradictory evidence stay unresolved instead of synthetic success", async () => {
    const bag = newBag()

    // 1. Truncated record + message: progress only, never terminal.
    const truncatedHome = await makeTempDir(bag, "agy-72-d1-truncated-")
    await seedChild({ geminiHome: truncatedHome, truncatedRecord: true, message: "Halfway, still working" })
    const truncated = await watch({ geminiHome: truncatedHome })
    expect(completedEvents(truncated.events)).toHaveLength(0)
    expect(progressEvents(truncated.events).some((event) => event.text === "Halfway, still working")).toBe(true)
    truncated.watcher.stop()

    // 2. Missing record entirely (only launch + message).
    const missingHome = await makeTempDir(bag, "agy-72-d1-missing-")
    await seedChild({ geminiHome: missingHome, state: null, message: "Halfway, still working" })
    const missing = await watch({ geminiHome: missingHome })
    expect(completedEvents(missing.events)).toHaveLength(0)
    missing.watcher.stop()

    // 3. Stale/mismatched launch sender never correlates.
    const badLaunchHome = await makeTempDir(bag, "agy-72-d1-badlaunch-")
    await seedChild({ geminiHome: badLaunchHome, state: "SUBAGENT_STATE_COMPLETED", launchSender: "someone-else" })
    const badLaunch = await watch({ geminiHome: badLaunchHome })
    expect(badLaunch.events).toHaveLength(0)
    badLaunch.watcher.stop()

    // 4. Mismatched direct-message sender is not progress and cannot settle.
    const badSenderHome = await makeTempDir(bag, "agy-72-d1-badsender-")
    await seedChild({ geminiHome: badSenderHome, state: "SUBAGENT_STATE_ALIVE", message: "Spoofed", messageSender: "another-child" })
    const badSender = await watch({ geminiHome: badSenderHome })
    expect(completedEvents(badSender.events)).toHaveLength(0)
    expect(progressEvents(badSender.events)).toHaveLength(0)
    badSender.watcher.stop()

    // 5. Contradictory terminal evidence (disk COMPLETED vs transcript CANCELED) stays unresolved.
    const conflictHome = await makeTempDir(bag, "agy-72-d1-conflict-")
    await seedChild({
      geminiHome: conflictHome,
      state: "SUBAGENT_STATE_COMPLETED",
      transcript: [{ step_index: 1, type: "PLANNER_RESPONSE", status: "CANCELED", thinking: "Stopping" }],
    })
    const conflict = await watch({ geminiHome: conflictHome })
    expect(completedEvents(conflict.events)).toHaveLength(0)
    conflict.watcher.stop()

    // 6. Unsafe symlinked inbox yields no progress and no terminal.
    const unsafeHome = await makeTempDir(bag, "agy-72-d1-unsafe-")
    const unsafeDataRoot = join(unsafeHome, "antigravity-cli")
    await writeJson(join(unsafeDataRoot, "brain", ROOT, ".system_generated", "subagents", `${CHILD}.json`), {
      conversationId: CHILD,
      subagentDescriptor: { typeName: "reviewer", role: "Standards Reviewer" },
      state: "SUBAGENT_STATE_ALIVE",
    })
    const outside = await makeTempDir(bag, "agy-72-d1-outside-")
    const systemDir = join(unsafeDataRoot, "brain", CHILD, ".system_generated")
    await mkdir(systemDir, { recursive: true })
    await symlink(outside, join(systemDir, "messages"))
    const unsafe = await watch({ geminiHome: unsafeHome })
    expect(completedEvents(unsafe.events)).toHaveLength(0)
    unsafe.watcher.stop()
  })

  test("concurrent polls, stopped watchers, swarm siblings, delivery acknowledgement, fresh force cancel and unproved idle notices behave truthfully", async () => {
    const bag = newBag()

    // 1. Concurrent polls and stopped watcher produce at most one terminal and no post-stop events.
    const concurrentHome = await makeTempDir(bag, "agy-72-d1-concurrent-")
    await seedChild({ geminiHome: concurrentHome, state: "SUBAGENT_STATE_KILLED", message: "Halfway, still working" })
    const concurrentEvents: DetachedSubagentWatcherEvent[] = []
    const concurrentWatcher = createAntigravityChildWatcher({
      rootSessionId: ROOT,
      env: makeEnv(concurrentHome),
      onEvent: (event) => concurrentEvents.push(event),
    })
    concurrentWatcher.track(CALL, { background: true })
    await Promise.all([concurrentWatcher.pollNow(), concurrentWatcher.pollNow(), concurrentWatcher.pollNow()])
    expect(completedEvents(concurrentEvents).filter((event) => event.childId === CHILD)).toHaveLength(1)
    concurrentWatcher.stop()
    const beforeStop = completedEvents(concurrentEvents).length
    await concurrentWatcher.pollNow()
    expect(completedEvents(concurrentEvents).length).toBe(beforeStop)

    // 2. Unproved idle system notice is never terminal.
    const idleHome = await makeTempDir(bag, "agy-72-d1-idle-")
    await seedChild({ geminiHome: idleHome, state: "SUBAGENT_STATE_ALIVE" })
    await writeJson(join(idleHome, "antigravity-cli", "brain", ROOT, ".system_generated", "messages", "idle.json"), {
      id: "idle-1",
      sender: "system",
      recipient: ROOT,
      content: "Subagent went idle",
      sourceMetadata: { conversationId: CHILD },
    })
    const idle = await watch({ geminiHome: idleHome })
    expect(completedEvents(idle.events)).toHaveLength(0)
    expect(progressEvents(idle.events).some((event) => event.text === "Subagent went idle")).toBe(true)
    idle.watcher.stop()

    // 3. Fresh force cancel settles cancelled once; sibling swarm states stay isolated with one terminal each.
    const swarmHome = await makeTempDir(bag, "agy-72-d1-swarm-")
    const dataRoot = join(swarmHome, "antigravity-cli")
    const swarmA = "swarm-child-a"
    const swarmB = "swarm-child-b"
    const swarmC = "swarm-child-c"
    const swarmCall = "call_swarm_72"
    await writeJson(join(dataRoot, "brain", ROOT, ".system_generated", "swarm", "members.json"), {
      members: {
        coordinator: { conversation_id: ROOT, role: "coordinator" },
        "worker-a": { conversation_id: swarmA, role: "reviewer", killed: true },
        "worker-b": { conversation_id: swarmB, role: "executor", phase: "STOPPED" },
        "worker-c": { conversation_id: swarmC, role: "researcher", desired_state: "ALIVE" },
      },
    })
    for (const childId of [swarmA, swarmB, swarmC]) {
      await writeJson(join(dataRoot, "brain", childId, ".system_generated", "messages", "launch.json"), {
        id: `launch-${childId}`,
        sender: ROOT,
        recipient: childId,
        content: `Work ${childId}`,
        sourceMetadata: { tool: { conversationId: ROOT, toolCall: { id: swarmCall, name: "swarm" } } },
      })
    }
    await writeJson(join(dataRoot, "brain", ROOT, ".system_generated", "messages", "reply-c.json"), {
      id: "reply-c",
      sender: swarmC,
      recipient: ROOT,
      content: "Progress from C",
    })
    const swarm = await watch({ geminiHome: swarmHome, callId: swarmCall, trackOpts: { toolName: "swarm" } })
    await waitUntil(() => completedEvents(swarm.events).length >= 2)
    expect(completedEvents(swarm.events).filter((event) => event.childId === swarmA).map((event) => event.state)).toEqual(["cancelled"])
    expect(completedEvents(swarm.events).filter((event) => event.childId === swarmB).map((event) => event.state)).toEqual(["completed"])
    expect(completedEvents(swarm.events).filter((event) => event.childId === swarmC)).toHaveLength(0)
    expect(progressEvents(swarm.events).some((event) => event.childId === swarmC && event.text === "Progress from C")).toBe(true)
    await swarm.watcher.pollNow()
    expect(completedEvents(swarm.events).filter((event) => event.childId === swarmA)).toHaveLength(1)
    expect(completedEvents(swarm.events).filter((event) => event.childId === swarmB)).toHaveLength(1)
    swarm.watcher.stop()

    // 4. Fresh force-cancel notice cancels an open child once and clears background tasks.
    const forceHome = await makeTempDir(bag, "agy-72-d1-force-")
    const forceData = join(forceHome, "antigravity-cli")
    await seedChild({ geminiHome: forceHome, state: "SUBAGENT_STATE_ALIVE" })
    const forceCancelPath = join(forceData, "brain", ROOT, ".system_generated", "messages", "force-cancel.json")
    await writeJson(forceCancelPath, {
      id: "fc-72",
      sender: "system",
      recipient: ROOT,
      content: "[Notice] All your subagents and background tasks have been stopped due to user force cancellation.",
    })
    const future = new Date(Date.now() + 2_000)
    await utimes(forceCancelPath, future, future)
    const forced = await watch({ geminiHome: forceHome })
    expect(completedEvents(forced.events)).toHaveLength(1)
    expect(completedEvents(forced.events)[0]?.state).toBe("cancelled")
    await forced.watcher.pollNow()
    expect(completedEvents(forced.events)).toHaveLength(1)
    forced.watcher.stop()
  })

  test("child system notices keep chronological non-error progress order while the latest error notice wins", async () => {
    const bag = newBag()
    const geminiHome = await makeTempDir(bag, "agy-72-order-")
    const { dataRoot } = await seedChild({ geminiHome, state: "SUBAGENT_STATE_ALIVE" })
    const inboxDir = join(dataRoot, "brain", ROOT, ".system_generated", "messages")
    const notice = async (
      name: string,
      timestamp: string,
      content: string,
    ): Promise<void> => {
      await writeJson(join(inboxDir, name), {
        id: `id-${name}`,
        sender: "system",
        recipient: ROOT,
        timestamp,
        content,
        sourceMetadata: { conversationId: CHILD },
      })
    }
    await notice("notice-a.json", "2026-12-24T10:00:01.000Z", "Progress one")
    await notice("notice-b.json", "2026-12-24T10:00:02.000Z", "Progress two")
    await notice("notice-e1.json", "2026-12-24T10:00:03.000Z", "first encountered an error")
    await notice("notice-c.json", "2026-12-24T10:00:04.000Z", "Progress three")
    await notice("notice-e2.json", "2026-12-24T10:00:05.000Z", "second encountered an error")

    const observed = await watch({ geminiHome })
    try {
      expect(
        progressEvents(observed.events)
          .filter((event) => event.childId === CHILD)
          .map((event) => event.text),
      ).toEqual(["Progress one", "Progress two", "Progress three"])
      const terminals = completedEvents(observed.events)
      expect(terminals).toHaveLength(1)
      expect(terminals[0]).toMatchObject({
        childId: CHILD,
        state: "error",
        summary: "second encountered an error",
      })
    } finally {
      observed.watcher.stop()
    }
  })

  test("a late CANCELED transcript line in the final terminal tail never settles as completed", async () => {
    const bag = newBag()
    const geminiHome = await makeTempDir(bag, "agy-72-late-cancel-")
    const { dataRoot } = await seedChild({ geminiHome, state: "SUBAGENT_STATE_COMPLETED" })
    const transcriptPath = join(dataRoot, "brain", CHILD, ".system_generated", "logs", "transcript.jsonl")
    const completeLine = JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." })
    const trailingCanceledLine = JSON.stringify({
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "CANCELED",
      thinking: "Stopped late",
    })
    await mkdir(join(transcriptPath, ".."), { recursive: true })
    await writeFile(transcriptPath, `${completeLine}\n${trailingCanceledLine}`, "utf8")

    const observed = await watch({ geminiHome })
    try {
      expect(completedEvents(observed.events)).toHaveLength(0)
      await observed.watcher.pollNow()
      expect(completedEvents(observed.events)).toHaveLength(0)
    } finally {
      observed.watcher.stop()
    }
  })
})
