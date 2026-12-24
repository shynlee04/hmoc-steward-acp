import { afterEach, describe, expect, test } from "bun:test"
import { dispatchCellFor, dispatchLocationKey } from "../src/delegation/dispatch-cell"
import { createInboxSteerState, handleInboxSteerEvent } from "../src/delegation/inbox-steering"
import { setupDelegation } from "../src/delegation/server"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  createSessionOwnershipRegistry,
  readSessionBindingDocument,
  sessionOwnershipRegistryFor,
  type NativePermissionBridge,
  type OpenCodeSubagentPort,
} from "../src/opencode/provider-adapter"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import {
  assistantMsg,
  collect,
  createTestLifecycle,
  emitHostEvent,
  finishPartsOf,
  flushAsync,
  installControlledSessionGet,
  isRecord,
  partErrorText,
  postMcpJsonRpc,
  rpcResultText,
  settleOutcome,
  startDevinHarness,
  startTurn1,
  userMsg,
  waitUntil,
} from "./support/prompt-lifecycle-helpers"

const lifecycle = createTestLifecycle()

afterEach(async () => {
  await lifecycle.cleanupAll()
})

describe("Prompt lifecycle queue-and-steer parity (a)-(i)", () => {
  test("(a) active same-model streaming turn queues prompt hook and never preempts on session.inbox.enqueued queue or raw steer", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-a-")
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const sessionID = "ses_prompt_lifecycle_a"
    const harness = await startDevinHarness({
      dir,
      storage,
      ownershipRegistry,
      parentSessionID: sessionID,
      addCleanup: lifecycle.addCleanup,
    })
    const { collecting } = await startTurn1(harness, "long running turn")

    const promptEvent = { sessionID, delivery: "steer", prompt: { text: "follow-up" } }
    await harness.promptHook.callback(promptEvent)
    expect(promptEvent.delivery).toBe("queue")

    const inboxState = createInboxSteerState()
    const queued = handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        durable: { seq: 1 },
        data: { sessionID, inboxID: "msg_a_queue", item: { type: "user", delivery: "queue", payload: { text: "queued" } } },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    const rawSteer = handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        durable: { seq: 2 },
        data: { sessionID, inboxID: "msg_a_raw_steer", item: { type: "user", delivery: "steer", payload: { text: "raw steer" } } },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    expect(queued).toBe(true)
    expect(rawSteer).toBe(true)
    await flushAsync()
    expect(harness.cancelCount()).toBe(0)
    expect(harness.driver.inFlightClaim(sessionID)).toBe("executing")

    harness.releaseTurn()
    const parts = await collecting
    expect(partErrorText(parts)).toBe("")
    expect(finishPartsOf(parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
    expect(harness.cancelCount()).toBe(0)
  })

  test("(b) confirmed-user delivery.changed steer preempts turn 1, seals cancelled finish, and advances turn 2 while unconfirmed ids never preempt", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-b-")
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const sessionID = "ses_prompt_lifecycle_b"
    const harness = await startDevinHarness({
      dir,
      storage,
      ownershipRegistry,
      parentSessionID: sessionID,
      addCleanup: lifecycle.addCleanup,
    })
    const { collecting } = await startTurn1(harness, "turn one")
    const inboxState = createInboxSteerState()

    handleInboxSteerEvent(
      {
        type: "session.inbox.delivery.changed",
        durable: { seq: 1 },
        data: { sessionID, inboxID: "msg_unconfirmed", delivery: "steer" },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        durable: { seq: 2 },
        data: {
          sessionID,
          inboxID: "msg_synthetic",
          item: { type: "synthetic", delivery: "steer", payload: { text: "<background-result>done</background-result>" } },
        },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    handleInboxSteerEvent(
      {
        type: "session.inbox.delivery.changed",
        durable: { seq: 3 },
        data: { sessionID, inboxID: "msg_synthetic", delivery: "steer" },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    await flushAsync()
    expect(harness.cancelCount()).toBe(0)
    expect(harness.driver.inFlightClaim(sessionID)).toBe("executing")

    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        durable: { seq: 4 },
        data: { sessionID, inboxID: "msg_user_1", item: { type: "user", delivery: "queue", payload: { text: "explicit steer" } } },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    await flushAsync()
    expect(harness.cancelCount()).toBe(0)
    handleInboxSteerEvent(
      {
        type: "session.inbox.delivery.changed",
        durable: { seq: 5 },
        data: { sessionID, inboxID: "msg_user_1", delivery: "steer" },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )

    const outcome = await settleOutcome(collecting)
    expect(outcome.kind).toBe("settled")
    if (outcome.kind !== "settled") return
    expect(partErrorText(outcome.value)).toBe("")
    expect(finishPartsOf(outcome.value)).toEqual([{ unified: "stop", raw: "cancelled" }])
    expect(harness.cancelCount()).toBe(1)

    const turn2Call = harness.stamp.call(
      {
        headers: {
          "x-opencode-session-id": sessionID,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
        },
        prompt: [userMsg("turn one"), assistantMsg("settled:cancelled"), userMsg("steered follow-up")],
      },
      { role: { agent: "build", system: "" } },
    )
    const turn2Parts = await collect((await harness.driver.doStream(turn2Call)).stream)
    expect(partErrorText(turn2Parts)).toBe("")
    expect(finishPartsOf(turn2Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
  })

  test("(c1) explicit steer preempts parent with foreground ses_fsub* permissions and MCP calls while sparing background children and self-replay fsub steers", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-c1-")
    const storage = hostStorage()
    const ownershipRegistry = createSessionOwnershipRegistry()
    const parentSessionID = "ses_prompt_lifecycle_c1"
    const askCalls: Array<{ readonly id: string; readonly sessionID: string; readonly action: string }> = []
    const rejectCalls: Array<{ readonly sessionID: string; readonly requestID: string }> = []
    const permissionBridge: NativePermissionBridge = {
      ask: async (askInput) => {
        askCalls.push({ id: askInput.id, sessionID: askInput.sessionID, action: askInput.action })
        return { kind: "asked", id: askInput.id }
      },
      reject: async (rejectInput) => {
        rejectCalls.push({ sessionID: rejectInput.sessionID, requestID: rejectInput.requestID })
      },
    }
    const preResponseEntered = Promise.withResolvers<void>()
    const backgroundLaunches: Array<{ readonly description: string }> = []
    let backgroundSignal: AbortSignal | undefined
    let preResponseSignal: AbortSignal | undefined
    const subagentPort: OpenCodeSubagentPort = {
      listAgents: async () => [{ id: "general", mode: "subagent", providerID: "openai", modelID: "gpt-6.2-sol" }],
      executeSubagent: async (subagentInput, signal) => {
        backgroundLaunches.push({ description: subagentInput.description })
        if (subagentInput.description === "bg-async") {
          backgroundSignal = signal
          return { sessionID: "ses_bg_async_1", status: "running", output: "running:ses_bg_async_1" }
        }
        preResponseSignal = signal
        preResponseEntered.resolve()
        return await new Promise<never>((_resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("pre-response aborted by steer"))
            return
          }
          signal.addEventListener("abort", () => reject(new Error("pre-response aborted by steer")), { once: true })
        })
      },
    }

    const harness = await startDevinHarness({
      dir,
      storage,
      ownershipRegistry,
      parentSessionID,
      addCleanup: lifecycle.addCleanup,
      permissionBridge,
      subagentPort,
      bridge: true,
    })
    const { collecting } = await startTurn1(harness, "parent long turn")
    const endpoint = harness.capturedEndpoint()
    expect(endpoint).toBeDefined()
    if (endpoint === undefined) return

    const bgRes = await postMcpJsonRpc(
      endpoint.url,
      "tools/call",
      {
        name: "opencode_subagent",
        arguments: { agent: "general", description: "bg-async", prompt: "launch async background child", background: true },
      },
      endpoint.token,
      1,
    )
    expect(bgRes.status).toBe(200)
    expect(isRecord(bgRes.body) ? bgRes.body["error"] : "missing").toBeUndefined()
    expect(backgroundSignal).toBeDefined()
    expect(backgroundSignal?.aborted).toBe(false)

    const preResponsePromise = postMcpJsonRpc(
      endpoint.url,
      "tools/call",
      {
        name: "opencode_subagent",
        arguments: { agent: "general", description: "pre-response", prompt: "hold before response", background: true },
      },
      endpoint.token,
      2,
    ).catch((error: unknown) => ({
      status: -1,
      body: { error: { message: error instanceof Error ? error.message : String(error) } },
    }))
    await preResponseEntered.promise
    expect(preResponseSignal?.aborted).toBe(false)

    harness.emitUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc_fg_1",
        title: "run_subagent",
        kind: "other",
        status: "in_progress",
        rawInput: { profile: "researcher", title: "Foreground child", task: "Inspect tree", is_background: false },
      },
      {
        toolName: "run_subagent",
        subagentStarted: { agentId: "ag_fg_1", title: "Foreground child", task: "Inspect tree", isBackground: false },
      },
    )
    await waitUntil(() => harness.createdChildren.length === 1)
    const childID = harness.createdChildren[0]!.id
    expect(childID.startsWith("ses_fsub")).toBe(true)
    await waitUntil(() => harness.promptedChildren.length >= 1)
    harness.emitUpdate(
      { sessionUpdate: "subagent_spawned" },
      {
        subagentSessionId: "foreign-fg-1",
        subagentId: "ag_fg_1",
        subagentToolCallId: "tc_fg_1",
        subagentStarted: { agentId: "ag_fg_1", title: "Foreground child", task: "Inspect tree", isBackground: false },
      },
    )
    await waitUntil(() => harness.driver.hasActiveForegroundSubagents?.(parentSessionID) === true)
    ownershipRegistry.setForegroundSubagent(parentSessionID, childID, true)

    const askPromise = harness.emitPermission({
      sessionId: "foreign-fg-1",
      toolCall: {
        toolCallId: "tc_perm_1",
        kind: "execute",
        title: "Run command",
        rawInput: { command: "ls" },
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    })
    await waitUntil(() => askCalls.length === 1)
    expect(askCalls[0]?.sessionID).toBe(childID)

    const promptEvent = { sessionID: parentSessionID, delivery: "steer", prompt: { text: "queue until explicit steer" } }
    await harness.promptHook.callback(promptEvent)
    expect(promptEvent.delivery).toBe("queue")
    expect(harness.cancelCount()).toBe(0)

    ownershipRegistry.setForeignExecuted(childID, childID, true)
    const inboxState = createInboxSteerState()
    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        durable: { seq: 1 },
        data: { sessionID: childID, inboxID: "msg_fsub_steer", item: { type: "user", delivery: "queue", payload: { text: "steer child" } } },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    handleInboxSteerEvent(
      {
        type: "session.inbox.delivery.changed",
        durable: { seq: 2 },
        data: { sessionID: childID, inboxID: "msg_fsub_steer", delivery: "steer" },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    await flushAsync()
    expect(harness.cancelCount()).toBe(0)

    handleInboxSteerEvent(
      {
        type: "session.inbox.enqueued",
        durable: { seq: 1 },
        data: { sessionID: parentSessionID, inboxID: "msg_parent_steer", item: { type: "user", delivery: "queue", payload: { text: "steer parent" } } },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    handleInboxSteerEvent(
      {
        type: "session.inbox.delivery.changed",
        durable: { seq: 2 },
        data: { sessionID: parentSessionID, inboxID: "msg_parent_steer", delivery: "steer" },
      },
      harness.targets,
      inboxState,
      undefined,
      ownershipRegistry,
    )
    const outcome = await settleOutcome(collecting)
    expect(outcome.kind).toBe("settled")
    if (outcome.kind !== "settled") return
    expect(partErrorText(outcome.value)).toBe("")
    expect(finishPartsOf(outcome.value)).toEqual([{ unified: "stop", raw: "cancelled" }])
    expect(harness.cancelCount()).toBe(1)
    await expect(askPromise).resolves.toEqual({ outcome: "cancelled" })
    await waitUntil(() => rejectCalls.length === 1)
    expect(rejectCalls[0]?.sessionID).toBe(childID)
    await waitUntil(() => preResponseSignal?.aborted === true)
    const preRes = await preResponsePromise
    expect(preRes.status).toBe(200)
    expect(rpcResultText(preRes.body)).toContain("pre-response aborted by steer")
    await waitUntil(async () => {
      const binding = readSessionBindingDocument(await storage.get(`bindings/${childID}`))
      return binding.kind === "ok" && binding.binding.kind === "foreign-observed-child" && binding.binding.foreignSubagent.status === "failed"
    })
    await waitUntil(() => harness.driver.hasActiveForegroundSubagents?.(parentSessionID) === false)
    expect(backgroundSignal?.aborted).toBe(false)
    expect(backgroundLaunches.map((entry) => entry.description)).toEqual(["bg-async", "pre-response"])
  })

  test("(c2) explicit steer preempts active turn across queued model, effort, and agent switches", async () => {
    const scenarios = [
      {
        label: "model",
        item: {
          type: "user",
          delivery: "queue",
          payload: { text: "switch model", model: { providerID: "devin", id: "swe-2-flash" } },
        },
      },
      {
        label: "effort",
        item: {
          type: "user",
          delivery: "queue",
          payload: { text: "switch effort", model: { providerID: "devin", id: "swe-2-high", variant: "low" } },
        },
      },
      {
        label: "agent",
        item: {
          type: "user",
          delivery: "queue",
          payload: { text: "switch agent", metadata: { agent: "plan" } },
        },
      },
    ]
    for (const scenario of scenarios) {
      const dir = lifecycle.scratchDir(`prompt-lifecycle-c2-${scenario.label}-`)
      const storage = hostStorage()
      const ownershipRegistry = createSessionOwnershipRegistry()
      const sessionID = `ses_prompt_lifecycle_c2_${scenario.label}`
      const harness = await startDevinHarness({
        dir,
        storage,
        ownershipRegistry,
        parentSessionID: sessionID,
        addCleanup: lifecycle.addCleanup,
      })
      const { collecting } = await startTurn1(harness, `turn for ${scenario.label}`)
      const promptEvent = { sessionID, delivery: "steer", prompt: { text: `queue ${scenario.label} switch` } }
      await harness.promptHook.callback(promptEvent)
      expect(promptEvent.delivery, `${scenario.label} prompt`).toBe("queue")
      expect(harness.cancelCount(), `${scenario.label} prompt cancel`).toBe(0)
      const inboxState = createInboxSteerState()
      const inboxID = `msg_c2_${scenario.label}`
      handleInboxSteerEvent(
        {
          type: "session.inbox.enqueued",
          durable: { seq: 1 },
          data: { sessionID, inboxID, item: scenario.item },
        },
        harness.targets,
        inboxState,
        undefined,
        ownershipRegistry,
      )
      await flushAsync()
      expect(harness.cancelCount(), `${scenario.label} enqueue`).toBe(0)
      handleInboxSteerEvent(
        {
          type: "session.inbox.delivery.changed",
          durable: { seq: 2 },
          data: { sessionID, inboxID, delivery: "steer" },
        },
        harness.targets,
        inboxState,
        undefined,
        ownershipRegistry,
      )
      const outcome = await settleOutcome(collecting)
      expect(outcome.kind, `${scenario.label} settle`).toBe("settled")
      if (outcome.kind !== "settled") continue
      expect(partErrorText(outcome.value)).toBe("")
      expect(finishPartsOf(outcome.value)).toEqual([{ unified: "stop", raw: "cancelled" }])
      expect(harness.cancelCount(), `${scenario.label} cancel`).toBe(1)
    }
  })

  test("(d) idle session with active background OpenCode subagent keeps immediate steer delivery", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-d-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const parentSessionID = "ses_prompt_lifecycle_d"
    const backgroundChildID = "ses_bg_child_d"
    const rows = new Map<string, Record<string, unknown>>([
      [parentSessionID, { id: parentSessionID, agent: "build", model: { providerID: "devin", id: "swe-2-high" } }],
      [backgroundChildID, { id: backgroundChildID, parentID: parentSessionID, agent: "researcher", model: { providerID: "openai", id: "gpt-6.2-sol" } }],
    ])
    const ctrl = installControlledSessionGet(host, rows)
    const dispose = await setupDelegation(host.context)
    lifecycle.addCleanup(dispose)
    const ownershipRegistry = sessionOwnershipRegistryFor(dispatchLocationKey({ directory: dir }))
    ownershipRegistry.markBackgroundSubagent(backgroundChildID)

    host.emitEvent({ type: "session.execution.started", data: { sessionID: parentSessionID } })
    await waitUntil(() => ctrl.settledCount() >= 1)
    host.emitEvent({ type: "session.execution.started", data: { sessionID: backgroundChildID } })
    await waitUntil(() => ctrl.settledCount() >= 2)
    await flushAsync()
    expect(ownershipRegistry.activeStateOf(parentSessionID)?.foregroundSubagents.has(backgroundChildID) ?? false).toBe(false)

    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: parentSessionID } })
    await waitUntil(() => ctrl.settledCount() >= 3)
    await flushAsync()

    const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    if (promptHook === undefined) return
    const event = { sessionID: parentSessionID, delivery: "steer", prompt: { text: "immediate send" } }
    await promptHook.callback(event)
    expect(event.delivery).toBe("steer")
    expect(ownershipRegistry.isBackgroundSubagent(backgroundChildID)).toBe(true)
  })

  test("(e) pre-doStream execution window queues Steward-provider prompts and clears synchronously on succeeded, failed, interrupted, and deleted", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-e-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const sessionID = "ses_prompt_lifecycle_e"
    const stewardRow = { id: sessionID, agent: "build", model: { providerID: "devin", id: "swe-2-high" } }
    const ctrl = installControlledSessionGet(host, new Map([[sessionID, stewardRow]]))
    const dispose = await setupDelegation(host.context)
    lifecycle.addCleanup(dispose)
    const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    if (promptHook === undefined) return

    const sendPrompt = async (expected: "steer" | "queue"): Promise<void> => {
      const event = { sessionID, delivery: "steer", prompt: { text: "ask" } }
      await promptHook.callback(event)
      expect(event.delivery).toBe(expected)
    }

    await sendPrompt("steer")
    expect(ctrl.settledCount()).toBe(1)

    ctrl.blockNextGet()
    host.emitEvent({ type: "session.execution.started", data: { sessionID } })
    await waitUntil(() => ctrl.hasPending())
    await sendPrompt("queue")
    const beforeStartResolve = ctrl.settledCount()
    ctrl.takePending()?.resolve(stewardRow)
    await waitUntil(() => ctrl.settledCount() >= beforeStartResolve + 1)
    await flushAsync()
    await sendPrompt("queue")

    ctrl.blockNextGet()
    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID } })
    await waitUntil(() => ctrl.hasPending())
    await sendPrompt("steer")
    const beforeSucceededResolve = ctrl.settledCount()
    ctrl.takePending()?.resolve(stewardRow)
    await waitUntil(() => ctrl.settledCount() >= beforeSucceededResolve + 1)
    await flushAsync()
    await sendPrompt("steer")

    for (const terminal of ["session.execution.failed", "session.execution.interrupted"]) {
      const beforeStart = ctrl.settledCount()
      host.emitEvent({ type: "session.execution.started", data: { sessionID } })
      await waitUntil(() => ctrl.settledCount() >= beforeStart + 1)
      await flushAsync()
      await sendPrompt("queue")
      const beforeTerminal = ctrl.settledCount()
      host.emitEvent({ type: terminal, data: { sessionID } })
      await waitUntil(() => ctrl.settledCount() >= beforeTerminal + 1)
      await flushAsync()
      await sendPrompt("steer")
    }

    const beforeDeleteStart = ctrl.settledCount()
    host.emitEvent({ type: "session.execution.started", data: { sessionID } })
    await waitUntil(() => ctrl.settledCount() >= beforeDeleteStart + 1)
    await flushAsync()
    await sendPrompt("queue")
    host.emitEvent({ type: "session.deleted", data: { sessionID } })
    await flushAsync()
    await sendPrompt("steer")
  })

  test("(f) native OpenCode provider sessions never have delivery mutated during execution.started", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-f-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const sessions = [
      { sessionID: "ses_prompt_lifecycle_f_openai", row: { id: "ses_prompt_lifecycle_f_openai", agent: "build", model: { providerID: "openai", id: "gpt-6.2-sol" } } },
      { sessionID: "ses_prompt_lifecycle_f_opencode_go", row: { id: "ses_prompt_lifecycle_f_opencode_go", agent: "build", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" } } },
    ]
    const ctrl = installControlledSessionGet(host, new Map(sessions.map((entry) => [entry.sessionID, entry.row])))
    const dispose = await setupDelegation(host.context)
    lifecycle.addCleanup(dispose)
    const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    if (promptHook === undefined) return

    for (const entry of sessions) {
      const sendPrompt = async (): Promise<void> => {
        const event = { sessionID: entry.sessionID, delivery: "steer", prompt: { text: "native send" } }
        await promptHook.callback(event)
        expect(event.delivery, entry.sessionID).toBe("steer")
      }
      await sendPrompt()
      const beforeStart = ctrl.settledCount()
      ctrl.blockNextGet()
      host.emitEvent({ type: "session.execution.started", data: { sessionID: entry.sessionID } })
      await waitUntil(() => ctrl.hasPending())
      await sendPrompt()
      ctrl.takePending()?.resolve(entry.row)
      await waitUntil(() => ctrl.settledCount() >= beforeStart + 1)
      await flushAsync()
      await sendPrompt()
    }
  })

  test("(g) Steward->Native mid-turn step/model switches, native parent with builtin child, and stale Steward foreground child cleanup", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-g-")
    const storage = hostStorage()
    const host = pluginHostDouble({ storage, directory: dir })
    const stewardParentID = "ses_g_steward_parent"
    const stewardFgChildID = "ses_g_steward_fg_child"
    const nativeParentID = "ses_g_native_parent"
    const nativeChildID = "ses_g_native_child"
    const rows = new Map<string, Record<string, unknown>>([
      [stewardParentID, { id: stewardParentID, agent: "build", model: { providerID: "devin", id: "swe-2-high" } }],
      [stewardFgChildID, { id: stewardFgChildID, parentID: stewardParentID, agent: "researcher", model: { providerID: "openai", id: "gpt-6.2-sol" } }],
      [nativeParentID, { id: nativeParentID, agent: "build", model: { providerID: "openai", id: "gpt-6.2-sol" } }],
      [nativeChildID, { id: nativeChildID, parentID: nativeParentID, agent: "researcher", model: { providerID: "openai", id: "gpt-6.2-sol" } }],
    ])
    const ctrl = installControlledSessionGet(host, rows)
    const dispose = await setupDelegation(host.context)
    lifecycle.addCleanup(dispose)
    const ownershipRegistry = sessionOwnershipRegistryFor(dispatchLocationKey({ directory: dir }))
    const promptHook = host.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook).toBeDefined()
    if (promptHook === undefined) return

    const promptDelivery = async (sessionID: string): Promise<string | undefined> => {
      const ev = { sessionID, delivery: "steer", prompt: { text: "ping" } }
      await promptHook.callback(ev)
      return ev.delivery
    }

    host.emitEvent({ type: "session.execution.started", data: { sessionID: stewardParentID } })
    await waitUntil(() => ctrl.settledCount() >= 1)
    await flushAsync()
    expect(await promptDelivery(stewardParentID)).toBe("queue")

    const evicted: string[] = []
    const offEvict = ownershipRegistry.registerEvictionListener("devin", (id) => evicted.push(id))
    lifecycle.addCleanup(offEvict)
    host.emitEvent({
      type: "session.step.started",
      data: { sessionID: stewardParentID, model: { providerID: "openai", id: "gpt-6.2-sol" } },
    })
    await flushAsync()
    expect(await promptDelivery(stewardParentID)).toBe("steer")
    expect(evicted).toContain(stewardParentID)

    host.emitEvent({
      type: "session.step.started",
      data: { sessionID: stewardParentID, model: { providerID: "devin", id: "swe-2-high" } },
    })
    await flushAsync()
    expect(await promptDelivery(stewardParentID)).toBe("queue")

    host.emitEvent({
      type: "session.model.selected",
      data: { sessionID: stewardParentID, model: { providerID: "openai", id: "gpt-6.2-sol" } },
    })
    await flushAsync()
    expect(await promptDelivery(stewardParentID)).toBe("steer")

    const beforeNative = ctrl.settledCount()
    host.emitEvent({ type: "session.execution.started", data: { sessionID: nativeParentID } })
    host.emitEvent({ type: "session.execution.started", data: { sessionID: nativeChildID } })
    await waitUntil(() => ctrl.settledCount() >= beforeNative + 2)
    await flushAsync()
    expect(ownershipRegistry.activeStateOf(nativeParentID)).toBeUndefined()
    expect(await promptDelivery(nativeParentID)).toBe("steer")

    const beforeStewardFg = ctrl.settledCount()
    host.emitEvent({ type: "session.execution.started", data: { sessionID: stewardParentID } })
    await waitUntil(() => ctrl.settledCount() >= beforeStewardFg + 1)
    host.emitEvent({ type: "session.execution.started", data: { sessionID: stewardFgChildID } })
    await waitUntil(() => ctrl.settledCount() >= beforeStewardFg + 2)
    await waitUntil(() => ownershipRegistry.activeStateOf(stewardParentID)?.foregroundSubagents.has(stewardFgChildID) === true)
    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: stewardParentID } })
    await waitUntil(() => ownershipRegistry.activeStateOf(stewardParentID) === undefined)
    expect(await promptDelivery(stewardParentID)).toBe("steer")
  })

  test("(h) rapid double-steer and single steer racing Turn-1 natural settlement never kill Turn 2", async () => {
    const dir1 = lifecycle.scratchDir("prompt-lifecycle-h1-")
    const storage1 = hostStorage()
    const reg1 = createSessionOwnershipRegistry()
    const sid1 = "ses_prompt_lifecycle_h1"
    const h1 = await startDevinHarness({
      dir: dir1,
      storage: storage1,
      ownershipRegistry: reg1,
      parentSessionID: sid1,
      addCleanup: lifecycle.addCleanup,
      holdTurn2: true,
    })
    const { collecting: t1 } = await startTurn1(h1, "turn one")
    const inbox1 = createInboxSteerState()

    for (const [seq, inboxID] of [[1, "msg_dbl_1"], [2, "msg_dbl_2"]] as const) {
      handleInboxSteerEvent(
        { type: "session.inbox.enqueued", durable: { seq }, data: { sessionID: sid1, inboxID, item: { type: "user", delivery: "queue", payload: { text: inboxID } } } },
        h1.targets,
        inbox1,
        undefined,
        reg1,
      )
    }
    handleInboxSteerEvent(
      { type: "session.inbox.delivery.changed", durable: { seq: 3 }, data: { sessionID: sid1, inboxID: "msg_dbl_1", delivery: "steer" } },
      h1.targets,
      inbox1,
      undefined,
      reg1,
    )
    handleInboxSteerEvent(
      { type: "session.inbox.delivery.changed", durable: { seq: 4 }, data: { sessionID: sid1, inboxID: "msg_dbl_2", delivery: "steer" } },
      h1.targets,
      inbox1,
      undefined,
      reg1,
    )
    const t1Parts = await t1
    expect(finishPartsOf(t1Parts)).toEqual([{ unified: "stop", raw: "cancelled" }])
    expect(h1.cancelCount()).toBe(1)

    const t2Call = h1.stamp.call(
      {
        headers: {
          "x-opencode-session-id": sid1,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
        },
        prompt: [userMsg("turn one"), assistantMsg("settled:cancelled"), userMsg("steered twice")],
      },
      { role: { agent: "build", system: "" } },
    )
    const t2Collecting = collect((await h1.driver.doStream(t2Call)).stream)
    await h1.turn2Entered
    await flushAsync()
    expect(h1.cancelCount()).toBe(1)
    expect(h1.driver.inFlightClaim(sid1)).toBe("executing")
    h1.releaseTurn2()
    const t2Parts = await t2Collecting
    expect(partErrorText(t2Parts)).toBe("")
    expect(finishPartsOf(t2Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])

    const dir2 = lifecycle.scratchDir("prompt-lifecycle-h2-")
    const storage2 = hostStorage()
    const reg2 = createSessionOwnershipRegistry()
    const sid2 = "ses_prompt_lifecycle_h2"
    const h2 = await startDevinHarness({
      dir: dir2,
      storage: storage2,
      ownershipRegistry: reg2,
      parentSessionID: sid2,
      addCleanup: lifecycle.addCleanup,
      holdTurn2: true,
    })
    const { collecting: nat1 } = await startTurn1(h2, "turn one natural")
    const inbox2 = createInboxSteerState()
    handleInboxSteerEvent(
      { type: "session.inbox.enqueued", durable: { seq: 1 }, data: { sessionID: sid2, inboxID: "msg_nat_2", item: { type: "user", delivery: "queue", payload: { text: "follow-up" } } } },
      h2.targets,
      inbox2,
      undefined,
      reg2,
    )
    h2.releaseTurn()
    const nat1Parts = await nat1
    expect(finishPartsOf(nat1Parts)).toEqual([{ unified: "stop", raw: "end_turn" }])
    const nat2Call = h2.stamp.call(
      {
        headers: {
          "x-opencode-session-id": sid2,
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
        },
        prompt: [userMsg("turn one natural"), assistantMsg("reply-1"), userMsg("follow-up")],
      },
      { role: { agent: "build", system: "" } },
    )
    const nat2Collecting = collect((await h2.driver.doStream(nat2Call)).stream)
    await h2.turn2Entered
    handleInboxSteerEvent(
      { type: "session.inbox.delivered", data: { sessionID: sid2, inboxID: "msg_nat_2" } },
      h2.targets,
      inbox2,
      undefined,
      reg2,
    )
    handleInboxSteerEvent(
      { type: "session.inbox.delivery.changed", durable: { seq: 2 }, data: { sessionID: sid2, inboxID: "msg_nat_2", delivery: "steer" } },
      h2.targets,
      inbox2,
      undefined,
      reg2,
    )
    await flushAsync()
    expect(h2.cancelCount()).toBe(0)
    h2.releaseTurn2()
    expect(finishPartsOf(await nat2Collecting)).toEqual([{ unified: "stop", raw: "end_turn" }])
  })

  test("(i) hot-reload (setupDelegation Gen 1 -> dispose -> Gen 2) preserves queued msg_2 and running execution tracker across reload", async () => {
    const dir = lifecycle.scratchDir("prompt-lifecycle-i-")
    const storage = hostStorage()
    const locationKey = dispatchLocationKey({ directory: dir })
    const ownershipRegistry = sessionOwnershipRegistryFor(locationKey)
    const sessionID = "ses_prompt_lifecycle_i"
    const execSessionID = "ses_prompt_lifecycle_i_exec"
    const rows = new Map<string, Record<string, unknown>>([
      [sessionID, { id: sessionID, agent: "build", model: { providerID: "devin", id: "swe-2-high" } }],
      [execSessionID, { id: execSessionID, agent: "build", model: { providerID: "devin", id: "swe-2-high" } }],
    ])
    const host1 = pluginHostDouble({ storage, directory: dir })
    const ctrl1 = installControlledSessionGet(host1, rows)
    const dispose1 = await setupDelegation(host1.context)

    const harness = await startDevinHarness({
      dir,
      storage,
      ownershipRegistry,
      parentSessionID: sessionID,
      addCleanup: lifecycle.addCleanup,
    })
    const sharedCell = dispatchCellFor("devin", "nd-delegate", { directory: dir })
    const cellToken = {}
    sharedCell.adopt({ driver: harness.driver }, cellToken, { resolveEndpoint: async () => undefined })
    lifecycle.addCleanup(() => sharedCell.forget(cellToken))
    const { collecting } = await startTurn1(harness, "turn across hot reload")

    emitHostEvent(host1, {
      type: "session.inbox.enqueued",
      durable: { seq: 1 },
      data: { sessionID, inboxID: "msg_hot_2", item: { type: "user", delivery: "queue", payload: { text: "steer after reload" } } },
    })
    emitHostEvent(host1, { type: "session.execution.started", durable: { seq: 1 }, data: { sessionID: execSessionID } })
    await waitUntil(() => ctrl1.settledCount() >= 1)
    await flushAsync()

    await dispose1()
    const host2 = pluginHostDouble({ storage, directory: dir })
    const ctrl2 = installControlledSessionGet(host2, rows)
    const dispose2 = await setupDelegation(host2.context)
    lifecycle.addCleanup(dispose2)

    const promptHook2 = host2.sessionHooks.find((hook) => hook.name === "prompt")
    expect(promptHook2).toBeDefined()
    const evRunning = { sessionID: execSessionID, delivery: "steer", prompt: { text: "queued across reload" } }
    await promptHook2?.callback(evRunning)
    expect(evRunning.delivery).toBe("queue")
    const beforeTerminal = ctrl2.settledCount()
    emitHostEvent(host2, { type: "session.execution.succeeded", durable: { seq: 2 }, data: { sessionID: execSessionID } })
    await waitUntil(() => ctrl2.settledCount() >= beforeTerminal + 1)
    const evIdle = { sessionID: execSessionID, delivery: "steer", prompt: { text: "idle after reload" } }
    await promptHook2?.callback(evIdle)
    expect(evIdle.delivery).toBe("steer")

    emitHostEvent(host2, {
      type: "session.inbox.delivery.changed",
      durable: { seq: 2 },
      data: { sessionID, inboxID: "msg_hot_2", delivery: "steer" },
    })
    const outcome = await settleOutcome(collecting)
    expect(outcome.kind).toBe("settled")
    if (outcome.kind !== "settled") return
    expect(partErrorText(outcome.value)).toBe("")
    expect(finishPartsOf(outcome.value)).toEqual([{ unified: "stop", raw: "cancelled" }])
    expect(harness.cancelCount()).toBe(1)
  })
})
