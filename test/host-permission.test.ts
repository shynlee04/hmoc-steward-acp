import { describe, expect, test } from "bun:test"
import {
  ConsentEndpointUnresolvedError,
  ConsentPostStatusError,
  createHostPermissionBridge,
  dispatchHostPermissionEvent,
  HMOC_GATE_ID_META,
  HMOC_GATE_SOURCE_PREFIX,
  HostPermissionDeniedError,
  type HostPermissionPort,
  parseHostPermissionAskedEvent,
  parseHostPermissionRepliedEvent,
} from "../src/opencode/host-permission"

const correlationFrom = (meta: Record<string, unknown> | undefined): string => {
  const value = meta?.[HMOC_GATE_ID_META]
  if (typeof value !== "string" || value === "") throw new Error("missing correlation nonce")
  return value
}

describe("host permission bridge", () => {
  test("assert resolves to a policy-allow decided result, forwards save, and injects a per-ask non-deterministic correlation nonce", async () => {
    const calls: Array<Parameters<HostPermissionPort["assert"]>[0]> = []
    const bridge = createHostPermissionBridge({
      assert: async (input) => { calls.push(input) },
    })

    const result = await bridge.ask({
      id: "per_1",
      sessionID: "ses_child",
      agent: "devin-delegate",
      action: "edit",
      resources: ["src/index.ts"],
      save: ["src/index.ts"],
      metadata: { "devin.toolCallId": "call_1", [HMOC_GATE_ID_META]: "spoofed" },
    })

    expect(result).toEqual({
      kind: "decided",
      id: "per_1",
      effect: "allow",
      reply: "once",
      source: "policy",
    })
    const nonce1 = correlationFrom(calls[0]?.metadata)
    expect(nonce1).not.toBe("per_1")
    expect(nonce1).not.toBe("spoofed")
    expect(calls[0]).toEqual({
      sessionID: "ses_child",
      agent: "devin-delegate",
      action: "edit",
      resources: ["src/index.ts"],
      save: ["src/index.ts"],
      metadata: { "devin.toolCallId": "call_1", [HMOC_GATE_ID_META]: nonce1 },
      source: { type: "tool", messageID: `${HMOC_GATE_SOURCE_PREFIX}${nonce1}`, id: nonce1 },
    })

    await bridge.ask({
      id: "per_1",
      sessionID: "ses_child",
      action: "edit",
      resources: ["src/index.ts"],
    })
    const nonce2 = correlationFrom(calls[1]?.metadata)
    expect(nonce2).not.toBe(nonce1)
  })

  test("distinguishes policy denies, user declines, and transport outages faithfully", async () => {
    // 1. Policy deny (no permission.asked card) -> HostPermissionDeniedError.
    const policyBridge = createHostPermissionBridge({
      assert: async () => {
        throw Object.assign(new Error("Rule blocked edit"), { _tag: "Tool.Error" })
      },
    })
    await expect(policyBridge.ask({
      id: "per_policy_deny",
      sessionID: "ses_child",
      action: "edit",
      resources: ["src/index.ts"],
    })).rejects.toBeInstanceOf(HostPermissionDeniedError)

    // 2. User decline with Permission.DeclinedError -> decided user deny (never HostPermissionDeniedError).
    const declineBridge = createHostPermissionBridge({
      assert: async () => {
        throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
      },
    })
    expect(await declineBridge.ask({
      id: "per_user_decline",
      sessionID: "ses_child",
      action: "edit",
      resources: ["src/index.ts"],
    })).toEqual({
      kind: "decided",
      id: "per_user_decline",
      effect: "deny",
      source: "user",
    })

    // 3. Feedback rejection (Tool.Error / CorrectedError) even after permission.asked -> HostPermissionDeniedError preserving cause.
    let rejectFeedback: ((err: Error) => void) | undefined
    let feedbackMeta: Record<string, unknown> | undefined
    const feedbackBridge = createHostPermissionBridge({
      assert: (input) => {
        feedbackMeta = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectFeedback = reject })
      },
    })
    const feedbackPending = feedbackBridge.ask({
      id: "per_feedback",
      sessionID: "ses_child",
      action: "edit",
      resources: ["src/index.ts"],
    })
    feedbackBridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_fb",
      gateId: correlationFrom(feedbackMeta),
    })
    const corrected = Object.assign(new Error("Use README.md instead"), { _tag: "Tool.Error" })
    rejectFeedback?.(corrected)
    await expect(feedbackPending).rejects.toBeInstanceOf(HostPermissionDeniedError)
    await expect(feedbackPending).rejects.toHaveProperty("cause", corrected)

    // 4. Transport/host outages rethrow raw (never masquerading as HostPermissionDeniedError).
    const outages: Error[] = [
      new ConsentPostStatusError(503),
      new ConsentEndpointUnresolvedError(),
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("Session not found"), { _tag: "Session.NotFoundError" }),
    ]
    for (const outage of outages) {
      const outageBridge = createHostPermissionBridge({
        assert: async () => { throw outage },
      })
      const caught = await outageBridge.ask({
        id: "per_outage",
        sessionID: "ses_child",
        action: "shell",
        resources: ["pwd"],
      }).then(() => undefined, (error: unknown) => error)
      expect(caught).toBe(outage)
      expect(caught).not.toBeInstanceOf(HostPermissionDeniedError)
    }
  })

  test("correlates permission.asked and permission.replied across microtask races, enforces first-reply-wins, and reports flush timeout", async () => {
    let resolveAssert: (() => void) | undefined
    let latestMeta: Record<string, unknown> | undefined
    const bridge = createHostPermissionBridge(
      {
        assert: (input) => {
          latestMeta = input.metadata
          return new Promise<void>((resolve) => { resolveAssert = resolve })
        },
      },
      { replyFlushMs: 40 },
    )

    // Case 1: assert resolves BEFORE permission.replied arrives -> awaits replyFlushMs and captures direct "always" when save + evaluate witnessed.
    const pendingAlways = bridge.ask({
      id: "per_nd_always",
      sessionID: "ses_child",
      action: "read",
      resources: ["src/index.ts"],
      save: ["src/index.ts"],
    })
    const nonceAlways = correlationFrom(latestMeta)
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: nonceAlways }, effect: "ask" })
    // Spoofed raw gate id (not the random nonce) is ignored.
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_spoof", gateId: "per_nd_always" })
    bridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_1",
      gateId: nonceAlways,
      sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${nonceAlways}`,
      hostSaveAllowed: true,
    })
    // Duplicate asked and cross-session asked are ignored.
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_dup", gateId: nonceAlways })
    bridge.observeAsked({ sessionID: "ses_other", requestID: "per_host_other", gateId: nonceAlways })
    resolveAssert?.()
    queueMicrotask(() => {
      bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_1", reply: "always", origin: "user" })
      // Duplicate conflicting reply from second channel must not overwrite first reply.
      bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_1", reply: "once" })
    })
    expect(await pendingAlways).toEqual({
      kind: "decided",
      id: "per_nd_always",
      effect: "allow",
      reply: "always",
      source: "user",
    })

    // Case 2: first reply "once" wins over a later duplicate "always".
    const pendingOnce = bridge.ask({
      id: "per_nd_once",
      sessionID: "ses_child",
      action: "shell",
      resources: ["pwd"],
    })
    const nonceOnce = correlationFrom(latestMeta)
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_2", gateId: nonceOnce })
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_2", reply: "once" })
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_2", reply: "always" })
    resolveAssert?.()
    expect(await pendingOnce).toEqual({
      kind: "decided",
      id: "per_nd_once",
      effect: "allow",
      reply: "once",
      source: "user",
    })

    // Case 3: missing reply within replyFlushMs fails safe to "once", notifies onReplyFlushTimeout, and ignores late reply.
    const timeouts: unknown[] = []
    const fastBridge = createHostPermissionBridge(
      {
        assert: (input) => {
          latestMeta = input.metadata
          return new Promise<void>((resolve) => { resolveAssert = resolve })
        },
      },
      { replyFlushMs: 10, onReplyFlushTimeout: (info) => { timeouts.push(info) } },
    )
    const pendingMissing = fastBridge.ask({
      id: "per_nd_timeout",
      sessionID: "ses_child",
      action: "shell",
      resources: ["ls"],
    })
    const nonceMissing = correlationFrom(latestMeta)
    fastBridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_3", gateId: nonceMissing })
    resolveAssert?.()
    expect(await pendingMissing).toEqual({
      kind: "decided",
      id: "per_nd_timeout",
      effect: "allow",
      reply: "once",
      source: "user",
    })
    expect(timeouts).toEqual([{
      gateId: "per_nd_timeout",
      hostRequestID: "per_host_3",
      sessionID: "ses_child",
      waitMs: 10,
    }])
    fastBridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_3", reply: "always" })
  })

  test("concurrent asks sharing the same gate id stay isolated and clean up strictly by nonce", async () => {
    const resolvers: Array<() => void> = []
    const nonces: string[] = []
    const bridge = createHostPermissionBridge({
      assert: (input) => {
        nonces.push(correlationFrom(input.metadata))
        return new Promise<void>((resolve) => { resolvers.push(resolve) })
      },
    })

    const askA = bridge.ask({ id: "per_shared", sessionID: "ses_child", action: "read", resources: ["a.ts"], save: ["a.ts"] })
    const askB = bridge.ask({ id: "per_shared", sessionID: "ses_child", action: "read", resources: ["b.ts"], save: ["b.ts"] })
    expect(nonces).toHaveLength(2)
    expect(nonces[0]).not.toBe(nonces[1])

    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: nonces[0] }, effect: "ask" })
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: nonces[1] }, effect: "ask" })
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_a", gateId: nonces[0], hostSaveAllowed: true })
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_b", gateId: nonces[1], hostSaveAllowed: true })

    // Settle askA first; its finally block MUST NOT remove askB's tracking.
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_a", reply: "once" })
    resolvers[0]?.()
    expect(await askA).toEqual({ kind: "decided", id: "per_shared", effect: "allow", reply: "once", source: "user" })

    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_b", reply: "always", origin: "user" })
    resolvers[1]?.()
    expect(await askB).toEqual({ kind: "decided", id: "per_shared", effect: "allow", reply: "always", source: "user" })
  })

  test("reject releases an asked host card once when NotFoundError proves absence, and never releases an already-replied card", async () => {
    let rejectAssert: ((error: Error) => void) | undefined
    let latestMeta: Record<string, unknown> | undefined
    const replies: unknown[] = []
    const bridge = createHostPermissionBridge({
      assert: (input) => {
        latestMeta = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectAssert = reject })
      },
      reply: async (input) => {
        replies.push(input)
        throw Object.assign(new Error("not found"), { _tag: "NotFoundError" })
      },
    })

    const pending = bridge.ask({
      id: "per_nd_cancel",
      sessionID: "ses_child",
      action: "edit",
      resources: ["/etc/hosts"],
    })
    const nonceCancel = correlationFrom(latestMeta)
    bridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_cancel",
      gateId: nonceCancel,
      sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${nonceCancel}`,
    })

    await bridge.reject({ sessionID: "ses_child", requestID: "per_nd_cancel" })
    await bridge.reject({ sessionID: "ses_child", requestID: "per_nd_cancel" })
    expect(replies).toEqual([{
      sessionID: "ses_child",
      requestID: "per_host_cancel",
      decision: "reject",
    }])
    rejectAssert?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    expect(await pending).toEqual({ kind: "decided", id: "per_nd_cancel", effect: "deny", source: "user" })

    // Already-replied gate must NOT emit a release reply.
    let resolveAnswered: (() => void) | undefined
    const answeredBridge = createHostPermissionBridge({
      assert: (input) => {
        latestMeta = input.metadata
        return new Promise<void>((resolve) => { resolveAnswered = resolve })
      },
      reply: async (input) => { replies.push(input) },
    })
    const answered = answeredBridge.ask({
      id: "per_nd_replied",
      sessionID: "ses_child",
      action: "shell",
      resources: ["echo ok"],
    })
    answeredBridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_replied", gateId: correlationFrom(latestMeta) })
    answeredBridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_replied", reply: "once" })
    await answeredBridge.reject({ sessionID: "ses_child", requestID: "per_nd_replied" })
    resolveAnswered?.()
    await answered
    expect(replies).toHaveLength(1)
  })

  test("early cancel before permission.asked triggers immediate once-only release when permission.asked arrives", async () => {
    let rejectAssert: ((error: Error) => void) | undefined
    let latestMeta: Record<string, unknown> | undefined
    const replies: unknown[] = []
    const bridge = createHostPermissionBridge({
      assert: (input) => {
        latestMeta = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectAssert = reject })
      },
      reply: async (input) => { replies.push(input) },
    })

    const pending = bridge.ask({
      id: "per_nd_early",
      sessionID: "ses_child",
      action: "shell",
      resources: ["sleep 10"],
    })
    const nonceEarly = correlationFrom(latestMeta)

    await bridge.reject({ sessionID: "ses_child", requestID: "per_nd_early" })
    await bridge.reject({ sessionID: "ses_child", requestID: "per_nd_early" })
    expect(replies).toEqual([])

    bridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_early",
      gateId: nonceEarly,
      sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${nonceEarly}`,
    })
    bridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_early",
      gateId: nonceEarly,
      sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${nonceEarly}`,
    })
    await bridge.reject({ sessionID: "ses_child", requestID: "per_nd_early" })
    expect(replies).toEqual([{
      sessionID: "ses_child",
      requestID: "per_host_early",
      decision: "reject",
    }])

    rejectAssert?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    expect(await pending).toEqual({ kind: "decided", id: "per_nd_early", effect: "deny", source: "user" })
  })

  test("event decoders and shared dispatcher validate permission.asked and permission.replied payloads at the boundary", () => {
    expect(parseHostPermissionAskedEvent({
      id: "per_host_1",
      sessionID: "ses_1",
      save: ["src/a.ts"],
      metadata: { [HMOC_GATE_ID_META]: "per_nd_1" },
    })).toEqual({
      sessionID: "ses_1",
      requestID: "per_host_1",
      gateId: "per_nd_1",
      hostSaveAllowed: true,
      hostRequiredFresh: false,
    })
    expect(parseHostPermissionAskedEvent({ id: "per_host_2", sessionID: "ses_1" })).toEqual({
      sessionID: "ses_1",
      requestID: "per_host_2",
      hostSaveAllowed: false,
      hostRequiredFresh: false,
    })
    expect(parseHostPermissionAskedEvent({ id: "", sessionID: "ses_1" })).toBeUndefined()
    expect(parseHostPermissionAskedEvent(null)).toBeUndefined()

    expect(parseHostPermissionRepliedEvent({
      requestID: "per_host_1",
      sessionID: "ses_1",
      reply: "always",
      origin: "user",
    })).toEqual({
      requestID: "per_host_1",
      sessionID: "ses_1",
      reply: "always",
      origin: "user",
    })
    expect(parseHostPermissionRepliedEvent({
      requestID: "per_host_1",
      reply: "always",
      origin: "bogus",
    })).toEqual({
      requestID: "per_host_1",
      reply: "always",
    })
    expect(parseHostPermissionRepliedEvent({ requestID: "per_host_1", reply: "once" })).toEqual({
      requestID: "per_host_1",
      reply: "once",
    })
    expect(parseHostPermissionRepliedEvent({ requestID: "per_host_1", reply: "bogus" })).toBeUndefined()
    expect(parseHostPermissionRepliedEvent([])).toBeUndefined()

    const seen: unknown[] = []
    expect(dispatchHostPermissionEvent(
      { type: "permission.asked", data: { id: "per_h", sessionID: "ses_h", metadata: { [HMOC_GATE_ID_META]: "n1" } } },
      { onAsked: (e) => seen.push(e) },
    )).toBe(true)
    expect(dispatchHostPermissionEvent(
      { type: "permission.replied", data: { requestID: "per_h", sessionID: "ses_h", reply: "always" } },
      { onReplied: (e) => seen.push(e) },
    )).toBe(true)
    expect(dispatchHostPermissionEvent({ type: "session.updated", data: {} }, {})).toBe(false)
    expect(seen).toEqual([
      { sessionID: "ses_h", requestID: "per_h", gateId: "n1", hostSaveAllowed: false, hostRequiredFresh: false },
      { sessionID: "ses_h", requestID: "per_h", reply: "always" },
    ])
  })

  test("authoritative per-card consent: auto-resolved always, unwitnessed always, and no-save always never certify persistent always", async () => {
    let resolveAssert: (() => void) | undefined
    let latestMeta: Record<string, unknown> | undefined
    const bridge = createHostPermissionBridge({
      assert: (input) => {
        latestMeta = input.metadata
        return new Promise<void>((resolve) => { resolveAssert = resolve })
      },
    })

    // 1. Auto-resolved by saved rule (second evaluate sees effect === "allow" after asked) -> downgraded to once + policy.
    const autoPending = bridge.ask({
      id: "per_auto",
      sessionID: "ses_child",
      action: "read",
      resources: ["a.ts"],
      save: ["a.ts"],
    })
    const autoNonce = correlationFrom(latestMeta)
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: autoNonce }, effect: "ask" })
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_auto", gateId: autoNonce })
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: autoNonce }, effect: "allow" })
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_auto", reply: "always" })
    resolveAssert?.()
    expect(await autoPending).toEqual({ kind: "decided", id: "per_auto", effect: "allow", reply: "once", source: "policy" })

    // 2. Unrelated card re-evaluated Card B with "ask", then user directly clicked "always" (authoritative origin: "user") -> certifies "always".
    const directPending = bridge.ask({
      id: "per_direct",
      sessionID: "ses_child",
      action: "read",
      resources: ["b.ts"],
      save: ["b.ts"],
    })
    const directNonce = correlationFrom(latestMeta)
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: directNonce }, effect: "ask" })
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_direct", gateId: directNonce, hostSaveAllowed: true })
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: directNonce }, effect: "ask" })
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_direct", reply: "always", origin: "user" })
    resolveAssert?.()
    expect(await directPending).toEqual({ kind: "decided", id: "per_direct", effect: "allow", reply: "always", source: "user" })

    // 3. Omitted save receiving "always" with origin: "user" -> downgraded to "once".
    const noSavePending = bridge.ask({
      id: "per_nosave",
      sessionID: "ses_child",
      action: "shell",
      resources: ["rm *"],
    })
    const noSaveNonce = correlationFrom(latestMeta)
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: noSaveNonce }, effect: "ask" })
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_nosave", gateId: noSaveNonce })
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_nosave", reply: "always", origin: "user" })
    resolveAssert?.()
    expect(await noSavePending).toEqual({ kind: "decided", id: "per_nosave", effect: "allow", reply: "once", source: "user" })

    // 4. OpenCode v2.4.5 omitted origin grants directAlways when causal custody holds
    //    (evaluateObserved && hostSaveAllowed && !hostRequiredFresh && !autoResolved && saveRequested),
    //    and downgrades to "once" when hostSaveAllowed === false (experimental.permission.save: deny)
    //    or hostRequiredFresh === true (experimental.tool.auto: deny).
    const v245Pending = bridge.ask({
      id: "per_v245",
      sessionID: "ses_child",
      action: "read",
      resources: ["c.ts"],
      save: ["c.ts"],
    })
    const v245Nonce = correlationFrom(latestMeta)
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: v245Nonce }, effect: "ask" })
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_v245", gateId: v245Nonce, hostSaveAllowed: true })
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_v245", reply: "always" })
    resolveAssert?.()
    expect(await v245Pending).toEqual({ kind: "decided", id: "per_v245", effect: "allow", reply: "always", source: "user" })

    const noHostSavePending = bridge.ask({
      id: "per_no_host_save",
      sessionID: "ses_child",
      action: "read",
      resources: ["c2.ts"],
      save: ["c2.ts"],
    })
    const noHostSaveNonce = correlationFrom(latestMeta)
    bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: noHostSaveNonce }, effect: "ask" })
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_nosave_denied", gateId: noHostSaveNonce, hostSaveAllowed: false })
    bridge.observeReplied({ sessionID: "ses_child", requestID: "per_host_nosave_denied", reply: "always" })
    resolveAssert?.()
    expect(await noHostSavePending).toEqual({ kind: "decided", id: "per_no_host_save", effect: "allow", reply: "once", source: "user" })

    // 5. Explicit auto/policy origin receiving "always" -> capped at "once" with source: "policy".
    for (const origin of ["auto", "policy"] as const) {
      const autoOriginPending = bridge.ask({
        id: `per_${origin}`,
        sessionID: "ses_child",
        action: "read",
        resources: ["d.ts"],
        save: ["d.ts"],
      })
      const autoOriginNonce = correlationFrom(latestMeta)
      bridge.observeEvaluate({ sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: autoOriginNonce }, effect: "ask" })
      bridge.observeAsked({ sessionID: "ses_child", requestID: `per_host_${origin}`, gateId: autoOriginNonce })
      bridge.observeReplied({ sessionID: "ses_child", requestID: `per_host_${origin}`, reply: "always", origin })
      resolveAssert?.()
      expect(await autoOriginPending).toEqual({ kind: "decided", id: `per_${origin}`, effect: "allow", reply: "once", source: "policy" })
    }
  })

  test("isolated release protects unrelated pending cards, fails closed when host strips source alongside siblings, and reconciles via port.list", async () => {
    let rejectAssert: ((err: Error) => void) | undefined
    let latestMeta: Record<string, unknown> | undefined
    const replies: unknown[] = []
    let listed: Array<{ id: string; sessionID: string; source?: { messageID?: string }; metadata?: Record<string, unknown> }> = []
    const bridge = createHostPermissionBridge({
      assert: (input) => {
        latestMeta = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectAssert = reject })
      },
      reply: async (input) => { replies.push(input) },
      list: async () => listed,
    })

    // Case 1: host stripped source AND another sourceless sibling card exists -> fail closed (no reply).
    const strippedPending = bridge.ask({ id: "per_strip", sessionID: "ses_child", action: "read", resources: ["x.ts"] })
    const stripNonce = correlationFrom(latestMeta)
    listed = [
      { id: "per_host_strip", sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: stripNonce } },
      { id: "per_host_unrelated", sessionID: "ses_child" },
    ]
    bridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_strip", gateId: stripNonce })
    await bridge.reject({ sessionID: "ses_child", requestID: "per_strip" })
    expect(replies).toEqual([])
    rejectAssert?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    await strippedPending

    // Case 2: early cancel before permission.asked -> reconcile via port.list discovers host ID with isolated source and releases once.
    const earlyPending = bridge.ask({ id: "per_list_rec", sessionID: "ses_child", action: "read", resources: ["y.ts"] })
    const earlyNonce = correlationFrom(latestMeta)
    listed = [
      {
        id: "per_host_list_1",
        sessionID: "ses_child",
        source: { messageID: `${HMOC_GATE_SOURCE_PREFIX}${earlyNonce}` },
        metadata: { [HMOC_GATE_ID_META]: earlyNonce },
      },
      { id: "per_host_unrelated", sessionID: "ses_child" },
    ]
    expect(bridge.hasPending()).toBe(true)
    await bridge.reject({ sessionID: "ses_child", requestID: "per_list_rec" })
    expect(replies).toEqual([{ sessionID: "ses_child", requestID: "per_host_list_1", decision: "reject" }])
    rejectAssert?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    await earlyPending
    expect(bridge.hasPending()).toBe(false)
  })

  test("wrapped Tool.Error(Session.NotFoundError) and unknown post-asked errors rethrow as outages rather than fake user declines", async () => {
    const wrappedNotFound = Object.assign(new Error("Session not found"), {
      _tag: "Tool.Error",
      error: Object.assign(new Error("Session not found"), { _tag: "Session.NotFoundError" }),
    })
    const nfBridge = createHostPermissionBridge({ assert: async () => { throw wrappedNotFound } })
    const nfCaught = await nfBridge.ask({ id: "per_nf", sessionID: "ses_child", action: "read", resources: ["a.ts"] })
      .then(() => undefined, (e: unknown) => e)
    expect(nfCaught).toBe(wrappedNotFound)

    let rejectAsked: ((err: Error) => void) | undefined
    let latestMeta: Record<string, unknown> | undefined
    const unkBridge = createHostPermissionBridge({
      assert: (input) => {
        latestMeta = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectAsked = reject })
      },
    })
    const unkPending = unkBridge.ask({ id: "per_unk", sessionID: "ses_child", action: "read", resources: ["a.ts"] })
    unkBridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_unk", gateId: correlationFrom(latestMeta) })
    const dbErr = new Error("SQLITE_BUSY: database is locked")
    rejectAsked?.(dbErr)
    const unkCaught = await unkPending.then(() => undefined, (e: unknown) => e)
    expect(unkCaught).toBe(dbErr)
  })

  test("pre-asked auto-resolve, reload disarmEvaluateWitness, user decline mentioning HTTP 503, and retryable list-failure release", async () => {
    // 1. Pre-asked evaluate(allow) must never grant direct always even when asked+replied(always) drain later.
    let resolveA: (() => void) | undefined
    let metaA: Record<string, unknown> | undefined
    const bridgeA = createHostPermissionBridge({
      assert: (input) => {
        metaA = input.metadata
        return new Promise<void>((resolve) => { resolveA = resolve })
      },
    })
    const pendingA = bridgeA.ask({ id: "per_pre", sessionID: "ses_child", action: "edit", resources: ["a.ts"], save: ["a.ts"] })
    const nonceA = correlationFrom(metaA)
    bridgeA.observeEvaluate({ sessionID: "ses_child", effect: "ask", metadata: { [HMOC_GATE_ID_META]: nonceA } })
    bridgeA.observeEvaluate({ sessionID: "ses_child", effect: "allow", metadata: { [HMOC_GATE_ID_META]: nonceA } })
    bridgeA.observeAsked({ sessionID: "ses_child", requestID: "per_host_pre", gateId: nonceA })
    bridgeA.observeReplied({ sessionID: "ses_child", requestID: "per_host_pre", reply: "always" })
    resolveA?.()
    expect(await pendingA).toEqual({ kind: "decided", id: "per_pre", effect: "allow", reply: "once", source: "policy" })

    // 2. disarmEvaluateWitness during reload teardown prevents directAlways on open cards.
    let resolveB: (() => void) | undefined
    let metaB: Record<string, unknown> | undefined
    const bridgeB = createHostPermissionBridge({
      assert: (input) => {
        metaB = input.metadata
        return new Promise<void>((resolve) => { resolveB = resolve })
      },
    })
    const pendingB = bridgeB.ask({ id: "per_disarm", sessionID: "ses_child", action: "edit", resources: ["b.ts"], save: ["b.ts"] })
    const nonceB = correlationFrom(metaB)
    bridgeB.observeEvaluate({ sessionID: "ses_child", effect: "ask", metadata: { [HMOC_GATE_ID_META]: nonceB } })
    bridgeB.observeAsked({ sessionID: "ses_child", requestID: "per_host_disarm", gateId: nonceB })
    bridgeB.disarmEvaluateWitness()
    bridgeB.observeReplied({ sessionID: "ses_child", requestID: "per_host_disarm", reply: "always" })
    resolveB?.()
    expect(await pendingB).toEqual({ kind: "decided", id: "per_disarm", effect: "allow", reply: "once", source: "policy" })

    // 3. Feedback error whose message mentions "HTTP 503" resolves as user-corrected denial (never a transport outage),
    //    while Policy BlockedError mentioning "HTTP 503" throws HostPermissionDeniedError.
    const feedbackErr = Object.assign(new Error("User rejected: API returned HTTP 503"), { _tag: "Permission.CorrectedError" })
    const bridgeC = createHostPermissionBridge({ assert: async () => { throw feedbackErr } })
    expect(await bridgeC.ask({ id: "per_fb", sessionID: "ses_child", action: "edit", resources: ["c.ts"] }))
      .toEqual({ kind: "decided", id: "per_fb", effect: "deny", source: "user", corrected: true, feedback: "User rejected: API returned HTTP 503" })
    const blockedErr = Object.assign(new Error("Policy blocked: API returned HTTP 503"), { _tag: "Permission.BlockedError" })
    const bridgeCBlocked = createHostPermissionBridge({ assert: async () => { throw blockedErr } })
    const caughtC = await bridgeCBlocked.ask({ id: "per_blk", sessionID: "ses_child", action: "edit", resources: ["c.ts"] })
      .then(() => undefined, (e: unknown) => e)
    expect(caughtC).toBeInstanceOf(HostPermissionDeniedError)

    // 4. Transient port.list failure does not permanently mark released=true; later reconcile still releases once.
    let listCalls = 0
    const replies: Array<{ sessionID: string; requestID: string; decision: string }> = []
    let rejectD: ((err: Error) => void) | undefined
    let metaD: Record<string, unknown> | undefined
    const bridgeD = createHostPermissionBridge({
      assert: (input) => {
        metaD = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectD = reject })
      },
      reply: async (input) => { replies.push(input) },
      list: async () => {
        listCalls += 1
        if (listCalls === 1) throw new Error("transient list failure")
        return [{ id: "per_host_retry", sessionID: "ses_child", metadata: { [HMOC_GATE_ID_META]: correlationFrom(metaD) } }]
      },
    })
    const pendingD = bridgeD.ask({ id: "per_retry", sessionID: "ses_child", action: "read", resources: ["d.ts"] })
    const nonceD = correlationFrom(metaD)
    bridgeD.observeAsked({ sessionID: "ses_child", requestID: "per_host_retry", gateId: nonceD })
    await bridgeD.reject({ sessionID: "ses_child", requestID: "per_retry" })
    expect(replies).toEqual([])
    await bridgeD.reconcile(["ses_child"])
    expect(replies).toEqual([{ sessionID: "ses_child", requestID: "per_host_retry", decision: "reject" }])
    rejectD?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    await pendingD
  })

  test("Item #4 custody: keeps released=false on transient reply failures, marks released=true on 404/absence, and refuses shared non-isolated source.messageID", async () => {
    // 1. Transient 503 on port.reply keeps released=false, reports onReleaseError, and allows subsequent reconcile() to retry and settle on 404.
    let replyCalls = 0
    const releaseErrors: Array<{ gateId: string; hostRequestID: string; sessionID: string; error: unknown }> = []
    let rejectTransient: ((err: Error) => void) | undefined
    let metaTransient: Record<string, unknown> | undefined
    const transientBridge = createHostPermissionBridge(
      {
        assert: (input) => {
          metaTransient = input.metadata
          return new Promise<void>((_resolve, reject) => { rejectTransient = reject })
        },
        reply: async () => {
          replyCalls += 1
          if (replyCalls === 1) throw new ConsentPostStatusError(503)
          throw new ConsentPostStatusError(404)
        },
        list: async () => [{
          id: "per_host_503",
          sessionID: "ses_child",
          source: { messageID: `${HMOC_GATE_SOURCE_PREFIX}${correlationFrom(metaTransient)}` },
          metadata: { [HMOC_GATE_ID_META]: correlationFrom(metaTransient) },
        }],
      },
      { onReleaseError: (info) => { releaseErrors.push(info) } },
    )
    const transientAsk = transientBridge.ask({ id: "per_503", sessionID: "ses_child", action: "read", resources: ["t.ts"] })
    const nonce503 = correlationFrom(metaTransient)
    transientBridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_503",
      gateId: nonce503,
      sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${nonce503}`,
    })
    await transientBridge.reject({ sessionID: "ses_child", requestID: "per_503" })
    expect(replyCalls).toBe(1)
    expect(releaseErrors).toHaveLength(1)
    expect(releaseErrors[0]).toMatchObject({ gateId: "per_503", hostRequestID: "per_host_503", sessionID: "ses_child" })
    // Subsequent reconcile retries because released remained false; 404 proves absence and marks released=true.
    await transientBridge.reconcile(["ses_child"])
    expect(replyCalls).toBe(2)
    await transientBridge.reconcile(["ses_child"])
    expect(replyCalls).toBe(2)
    rejectTransient?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    await transientAsk

    // 2. Shared non-isolated source.messageID (differs from isolatedSourceMessageID) refuses reject even when port.list shows 0 visible siblings.
    const sharedReplies: unknown[] = []
    let rejectShared: ((err: Error) => void) | undefined
    let metaShared: Record<string, unknown> | undefined
    const sharedBridge = createHostPermissionBridge({
      assert: (input) => {
        metaShared = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectShared = reject })
      },
      reply: async (input) => { sharedReplies.push(input) },
      list: async () => [{
        id: "per_host_shared",
        sessionID: "ses_child",
        source: { messageID: "msg_shared_assistant" },
        metadata: { [HMOC_GATE_ID_META]: correlationFrom(metaShared) },
      }],
    })
    const sharedAsk = sharedBridge.ask({ id: "per_shared_src", sessionID: "ses_child", action: "read", resources: ["s.ts"] })
    const nonceShared = correlationFrom(metaShared)
    sharedBridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_shared",
      gateId: nonceShared,
      sourceMessageID: "msg_shared_assistant",
    })
    await sharedBridge.reject({ sessionID: "ses_child", requestID: "per_shared_src" })
    expect(sharedReplies).toEqual([])
    rejectShared?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    await sharedAsk

    // 3. Stripped source with an awaiting-asked sibling in the same session refuses reject.
    const awaitingReplies: unknown[] = []
    let rejectAwaiting1: ((err: Error) => void) | undefined
    let rejectAwaiting2: ((err: Error) => void) | undefined
    const awaitingMetas: Array<Record<string, unknown> | undefined> = []
    const awaitingBridge = createHostPermissionBridge({
      assert: (input) => {
        awaitingMetas.push(input.metadata)
        return new Promise<void>((_resolve, reject) => {
          if (awaitingMetas.length === 1) rejectAwaiting1 = reject
          else rejectAwaiting2 = reject
        })
      },
      reply: async (input) => { awaitingReplies.push(input) },
      list: async () => [{
        id: "per_host_await_1",
        sessionID: "ses_child",
        metadata: { [HMOC_GATE_ID_META]: correlationFrom(awaitingMetas[0]) },
      }],
    })
    const ask1 = awaitingBridge.ask({ id: "per_await_1", sessionID: "ses_child", action: "read", resources: ["1.ts"] })
    const ask2 = awaitingBridge.ask({ id: "per_await_2", sessionID: "ses_child", action: "read", resources: ["2.ts"] })
    awaitingBridge.observeAsked({ sessionID: "ses_child", requestID: "per_host_await_1", gateId: correlationFrom(awaitingMetas[0]) })
    await awaitingBridge.reject({ sessionID: "ses_child", requestID: "per_await_1" })
    expect(awaitingReplies).toEqual([])
    rejectAwaiting1?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    rejectAwaiting2?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    await Promise.all([ask1, ask2])

    // 4. Absent from port.list during reject/reconcile marks released=true so subsequent rejects/reconciles stop calling reply.
    const absentReplies: unknown[] = []
    let rejectAbsent: ((err: Error) => void) | undefined
    let metaAbsent: Record<string, unknown> | undefined
    let absentList: Array<{ id: string; sessionID: string; source?: { messageID?: string }; metadata?: Record<string, unknown> }> = []
    const absentBridge = createHostPermissionBridge({
      assert: (input) => {
        metaAbsent = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectAbsent = reject })
      },
      reply: async (input) => { absentReplies.push(input) },
      list: async () => absentList,
    })
    const absentAsk = absentBridge.ask({ id: "per_absent", sessionID: "ses_child", action: "read", resources: ["abs.ts"] })
    const nonceAbsent = correlationFrom(metaAbsent)
    absentBridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_absent",
      gateId: nonceAbsent,
    })
    // Empty port.list during reject marks released=true (proven absent).
    await absentBridge.reject({ sessionID: "ses_child", requestID: "per_absent" })
    // Even if item appears later in list, released=true prevents double release.
    absentList = [{
      id: "per_host_absent",
      sessionID: "ses_child",
      source: { messageID: `${HMOC_GATE_SOURCE_PREFIX}${nonceAbsent}` },
      metadata: { [HMOC_GATE_ID_META]: nonceAbsent },
    }]
    await absentBridge.reconcile(["ses_child"])
    expect(absentReplies).toEqual([])
    rejectAbsent?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    await absentAsk

    // 5. reconcile() falls back to nonceByHostRequest when port.list() omits metadata["hmoc.gateId"].
    let noMetaReplyCalls = 0
    let rejectNoMeta: ((err: Error) => void) | undefined
    let metaNoMeta: Record<string, unknown> | undefined
    const noMetaBridge = createHostPermissionBridge({
      assert: (input) => {
        metaNoMeta = input.metadata
        return new Promise<void>((_resolve, reject) => { rejectNoMeta = reject })
      },
      reply: async () => {
        noMetaReplyCalls += 1
        if (noMetaReplyCalls === 1) throw new ConsentPostStatusError(503)
      },
      list: async () => [{ id: "per_host_nometa", sessionID: "ses_child" }],
    })
    const noMetaAsk = noMetaBridge.ask({ id: "per_nometa", sessionID: "ses_child", action: "read", resources: ["n.ts"] })
    const nonceNoMeta = correlationFrom(metaNoMeta)
    noMetaBridge.observeAsked({
      sessionID: "ses_child",
      requestID: "per_host_nometa",
      gateId: nonceNoMeta,
      sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${nonceNoMeta}`,
    })
    await noMetaBridge.reject({ sessionID: "ses_child", requestID: "per_nometa" })
    expect(noMetaReplyCalls).toBe(1)
    await noMetaBridge.reconcile(["ses_child"])
    expect(noMetaReplyCalls).toBe(2)
    await noMetaBridge.reconcile(["ses_child"])
    expect(noMetaReplyCalls).toBe(2)
    rejectNoMeta?.(Object.assign(new Error("declined"), { _tag: "Permission.DeclinedError" }))
    await noMetaAsk
  })
})
