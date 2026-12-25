import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, type PermissionRequestParams, type SessionUpdate, type UpdateMeta } from "../src/acp"
import {
  clearCompletedSubagentFacts,
  observeToolCallFact,
  type ToolCallFactStore,
} from "../src/acp-requests"
import { realPathOf } from "../src/cross-os-platform"
import { claudeAcpProfile } from "../src/harnesses/claude-acp"
import { devinProfile } from "../src/harnesses/devin"
import { createNativeObservations } from "../src/opencode/native-observations"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
} from "../src/opencode/provider-adapter"
import type { ChildRouteLifetime, NativePermissionBridge } from "../src/opencode/provider-types"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import {
  clearChildLaunch,
  handleSessionFacts,
  readToolHint,
  recordChildLaunch,
  resolveHintOwnerScope,
} from "../src/opencode/runtime/session-events"
import { fsAssertFor, resolveFsLiveTurn } from "../src/opencode/runtime/permissions-fs"
import { recordHostDecided } from "../src/opencode/runtime/permission-outcomes"
import { createTurnReachabilityObserver, type TurnStreamState } from "../src/opencode/runtime/turn-settlement"
import { ownerScopeForChild, ownerScopeForRoot, toolKey } from "../src/opencode/tool-owner"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

const scratchDir = (prefix: string): string => {
  const dir = realPathOf(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
  const errorPart = parts.find((p) => p.type === "error")
  const errorText = errorPart?.type === "error" ? String(errorPart.error) : ""
  return { parts, text, errorPart, errorText }
}

const writeCollisionPeer = (scriptPath: string): string => {
  mkdirSync(dirname(scriptPath), { recursive: true })
  const source = [
    `#!${process.execPath}`,
    `import { createInterface } from "node:readline"`,
    `const rl = createInterface({ input: process.stdin })`,
    `const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n")`,
    `let reqSeq = 0`,
    `const pending = new Map()`,
    `const ask = (params) => new Promise((resolve) => {`,
    `  const id = "peer_req_" + (++reqSeq)`,
    `  pending.set(id, resolve)`,
    `  send({ jsonrpc: "2.0", id, method: "session/request_permission", params })`,
    `})`,
    `const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } })`,
    `const options = [`,
    `  { optionId: "allow-once", kind: "allow_once", name: "Allow once" },`,
    `  { optionId: "reject-once", kind: "reject_once", name: "Reject once" },`,
    `]`,
    `rl.on("line", async (line) => {`,
    `  if (!line.trim()) return`,
    `  const msg = JSON.parse(line)`,
    `  if (msg.id !== undefined && msg.method === undefined) {`,
    `    const fn = pending.get(msg.id)`,
    `    if (fn) { pending.delete(msg.id); fn(msg) }`,
    `    return`,
    `  }`,
    `  if (msg.method === "initialize") {`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "collision-peer", version: "1.0.0" } } })`,
    `    return`,
    `  }`,
    `  if (msg.method === "session/new") {`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fses_s7", modes: { currentModeId: "default", availableModes: [{ id: "default", name: "default" }] }, configOptions: [] } })`,
    `    return`,
    `  }`,
    `  if (msg.method === "session/prompt") {`,
    `    const sid = msg.params.sessionId`,
    `    const scenario = msg.params.prompt[0]?.text ?? ""`,
    `    const results = {}`,
    `    if (scenario === "interleave-forward" || scenario === "interleave-reverse") {`,
    `      const reverse = scenario === "interleave-reverse"`,
    `      update(sid, { sessionUpdate: "tool_call", toolCallId: "spawn_1", kind: "other", title: "Spawn child", _meta: { subagentStarted: { agentId: "child_a", title: "Child A" } } })`,
    `      const emitParent = () => update(sid, { sessionUpdate: "tool_call", toolCallId: "call_same", kind: "read", title: "Read parent", rawInput: { path: "parent-allowed.txt" } })`,
    `      const emitChild = () => update(sid, { sessionUpdate: "tool_call", toolCallId: "call_same", kind: "read", title: "Read child", rawInput: { path: "child-secret.txt" }, _meta: { subagentParent: "child_a" } })`,
    `      if (reverse) { emitChild(); emitParent() } else { emitParent(); emitChild() }`,
    `      results.parentBefore = await ask({ sessionId: sid, toolCall: { toolCallId: "call_same" }, options })`,
    `      results.childBefore = await ask({ sessionId: sid, toolCall: { toolCallId: "call_same", _meta: { subagentParent: "child_a" } }, options })`,
    `      results.ambiguousUnknown = await ask({ sessionId: sid, toolCall: { toolCallId: "call_same", _meta: { subagentParent: "ghost_child" } }, options })`,
    `      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_same", status: "completed", _meta: { subagentParent: "ghost_child" } })`,
    `      if (reverse) {`,
    `        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_same", status: "completed" })`,
    `        results.survivorAfter = await ask({ sessionId: sid, toolCall: { toolCallId: "call_same", _meta: { subagentParent: "child_a" } }, options })`,
    `      } else {`,
    `        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "call_same", status: "completed", _meta: { subagentParent: "child_a" } })`,
    `        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "spawn_1", status: "completed", _meta: { subagentCompleted: { agentId: "child_a", success: true } } })`,
    `        results.survivorAfter = await ask({ sessionId: sid, toolCall: { toolCallId: "call_same" }, options })`,
    `      }`,
    `    } else if (scenario === "reuse-launch") {`,
    `      update(sid, { sessionUpdate: "tool_call", toolCallId: "spawn_reuse", kind: "other", title: "Spawn 1", _meta: { subagentStarted: { agentId: "child_r", title: "Launch 1" } } })`,
    `      update(sid, { sessionUpdate: "tool_call", toolCallId: "call_same", kind: "read", title: "L1", rawInput: { path: "launch1-only.txt" }, _meta: { subagentParent: "child_r" } })`,
    `      results.launch1 = await ask({ sessionId: sid, toolCall: { toolCallId: "call_same", _meta: { subagentParent: "child_r" } }, options })`,
    `      update(sid, { sessionUpdate: "tool_call_update", toolCallId: "spawn_reuse", status: "completed", _meta: { subagentCompleted: { agentId: "child_r", success: true } } })`,
    `      update(sid, { sessionUpdate: "tool_call", toolCallId: "spawn_reuse", kind: "other", title: "Spawn 2", _meta: { subagentStarted: { agentId: "child_r", title: "Launch 2" } } })`,
    `      results.launch2BareBeforeFact = await ask({ sessionId: sid, toolCall: { toolCallId: "call_same", _meta: { subagentParent: "child_r" } }, options })`,
    `      update(sid, { sessionUpdate: "tool_call", toolCallId: "call_same", kind: "read", title: "L2", rawInput: { path: "launch2-only.txt" }, _meta: { subagentParent: "child_r" } })`,
    `      results.launch2AfterFact = await ask({ sessionId: sid, toolCall: { toolCallId: "call_same", _meta: { subagentParent: "child_r" } }, options })`,
    `    }`,
    `    update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(results) } })`,
    `    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })`,
    `    return`,
    `  }`,
    `  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} })`,
    `})`,
    "",
  ].join("\n")
  writeFileSync(scriptPath, source, { mode: 0o755 })
  chmodSync(scriptPath, 0o755)
  return scriptPath
}

describe("ACP-V2-70 G_SPI fork contract: pure toolKey, S7 ingress partitioning, and frozen N3 seams", () => {
  test("pure toolKey encodes [accountScope, parentForeignId, launchId, childId, rawToolCallId] injectively with explicit null for parent", () => {
    const root = ownerScopeForRoot("acct_1", "fses_1")
    const child1 = ownerScopeForChild("acct_1", "fses_1", "launch_1", "child_a")
    const child2 = ownerScopeForChild("acct_1", "fses_1", "launch_1#2", "child_a")
    expect(toolKey(root, "call_1")).toBe(JSON.stringify(["acct_1", "fses_1", "root", null, "call_1"]))
    expect(toolKey(child1, "call_1")).toBe(JSON.stringify(["acct_1", "fses_1", "launch_1", "child_a", "call_1"]))
    expect(toolKey(child1, "call_1")).not.toBe(toolKey(root, "call_1"))
    expect(toolKey(child1, "call_1")).not.toBe(toolKey(child2, "call_1"))

    // Delimiter injection cannot collide across field boundaries.
    const delimA = ownerScopeForChild("a:b", "c\0d", "e,f", "g\"h")
    const delimB = ownerScopeForChild("a", "b:c\0d", "e", "f,g\"h")
    expect(toolKey(delimA, "x:y")).not.toBe(toolKey(delimB, "x:y"))
    expect(toolKey(ownerScopeForRoot("a", "b"), "null")).not.toBe(
      toolKey(ownerScopeForChild("a", "b", "root", "null"), "null"),
    )
  })

  test("S7 pre-routing ingress cache partitions (sessionId, ownerScope, rawToolCallId) in forward and reverse arrival order, rejects ambiguous asks fail-closed, and isolates launch reuse", async () => {
    const dir = scratchDir("acp-v2-70-s7-ingress-")
    const peer = writeCollisionPeer(join(dir, "collision-peer.mjs"))
    const delivered: Array<{ readonly owner: string; readonly request: PermissionRequestParams }> = []
    const activeLaunches = new Map<string, string>()
    const launchSeq = new Map<string, number>()

    const client = await Acp.spawn({
      argv: [peer],
      cwd: dir,
      autoApprove: false,
      dialect: claudeAcpProfile.dialect,
      events: {
        resolveToolOwner: (input) => {
          if (input.subagentParent !== undefined) {
            const launchId = activeLaunches.get(input.subagentParent)
            if (launchId === undefined) return { kind: "ambiguous", reason: "unknown-child" }
            return {
              kind: "owner",
              ownerKey: JSON.stringify(["default", input.sessionId, launchId, input.subagentParent]),
            }
          }
          return {
            kind: "owner",
            ownerKey: JSON.stringify(["default", input.sessionId, "root", null]),
          }
        },
        onUpdate: (_sid, update: SessionUpdate, meta: UpdateMeta) => {
          if (meta.subagentStarted?.agentId !== undefined) {
            const agent = meta.subagentStarted.agentId
            const base = meta.subagentToolCallId ?? update.toolCallId ?? agent
            const count = (launchSeq.get(base) ?? 0) + 1
            launchSeq.set(base, count)
            activeLaunches.set(agent, count === 1 ? base : `${base}#${count}`)
          }
          if (meta.subagentCompleted?.agentId !== undefined) {
            activeLaunches.delete(meta.subagentCompleted.agentId)
          }
        },
        onPermission: async (req) => {
          const meta = claudeAcpProfile.dialect.updateMeta?.({ _meta: req.toolCall?._meta })
          const owner = meta?.subagentParent ?? "root"
          delivered.push({ owner, request: req })
          const rawInput = req.toolCall?.rawInput
          const path =
            typeof rawInput === "object" && rawInput !== null && typeof Reflect.get(rawInput, "path") === "string"
              ? String(Reflect.get(rawInput, "path"))
              : undefined
          if (path === "parent-allowed.txt" || path === "launch2-only.txt") {
            return { outcome: "selected", optionId: "allow-once" }
          }
          return { outcome: "selected", optionId: "reject-once" }
        },
      },
    })
    cleanups.push(() => client.close())

    const { sessionId } = await client.newSession(dir)

    // 1. Forward arrival order (parent first, child second; child completes first, parent survives).
    const fwdOutcome = await client.prompt(sessionId, "interleave-forward")
    const fwd: Record<string, unknown> = JSON.parse(fwdOutcome.text)
    expect(Reflect.get(fwd, "parentBefore")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } })
    expect(Reflect.get(fwd, "childBefore")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "reject-once" } } })
    // Ambiguous ghost_child ask MUST fail closed at ingress without invoking onPermission!
    expect(Reflect.get(fwd, "ambiguousUnknown")).toMatchObject({ result: { outcome: { outcome: "cancelled" } } })
    expect(delivered.some((d) => d.owner === "ghost_child")).toBe(false)
    // Surviving parent's cached facts STILL enrich after child terminal + subagentCompleted!
    expect(Reflect.get(fwd, "survivorAfter")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } })
    const parentDelivered = delivered.filter((d) => d.owner === "root")
    const childDelivered = delivered.filter((d) => d.owner === "child_a")
    expect(parentDelivered.map((d) => Reflect.get(d.request.toolCall?.rawInput ?? {}, "path"))).toEqual([
      "parent-allowed.txt",
      "parent-allowed.txt",
    ])
    expect(childDelivered.map((d) => Reflect.get(d.request.toolCall?.rawInput ?? {}, "path"))).toEqual([
      "child-secret.txt",
    ])

    // 2. Reverse arrival order (child first, parent second; parent completes first, child survives).
    delivered.length = 0
    const revOutcome = await client.prompt(sessionId, "interleave-reverse")
    const rev: Record<string, unknown> = JSON.parse(revOutcome.text)
    expect(Reflect.get(rev, "parentBefore")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } })
    expect(Reflect.get(rev, "childBefore")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "reject-once" } } })
    expect(Reflect.get(rev, "ambiguousUnknown")).toMatchObject({ result: { outcome: { outcome: "cancelled" } } })
    expect(Reflect.get(rev, "survivorAfter")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "reject-once" } } })
    const revChildPaths = delivered
      .filter((d) => d.owner === "child_a")
      .map((d) => Reflect.get(d.request.toolCall?.rawInput ?? {}, "path"))
    expect(revChildPaths).toEqual(["child-secret.txt", "child-secret.txt"])

    // 3. Launch reuse: launch #1's facts NEVER bleed into launch #2 under the same raw toolCallId + agentId + spawn toolCallId.
    delivered.length = 0
    const reuseOutcome = await client.prompt(sessionId, "reuse-launch")
    const reuse: Record<string, unknown> = JSON.parse(reuseOutcome.text)
    expect(Reflect.get(reuse, "launch1")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "reject-once" } } })
    expect(Reflect.get(reuse, "launch2BareBeforeFact")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "reject-once" } } })
    expect(Reflect.get(reuse, "launch2AfterFact")).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } })
    expect(delivered.map((d) => Reflect.get(d.request.toolCall?.rawInput ?? {}, "path"))).toEqual([
      "launch1-only.txt",
      undefined,
      "launch2-only.txt",
    ])
  })

  test("hostDecidedToolCalls, journaledReachability, toolCallHints, and recordHostDecided isolate owners via toolKey across concurrent owners and launch reuse", async () => {
    const dir = scratchDir("acp-v2-70-s7-runtime-")
    const journaled: Record<string, unknown>[] = []
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async () => { throw new Error("not spawned in unit test") },
      sessionParentage: rootParentage,
      bridgeJournal: (entry) => journaled.push(entry),
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return

    const parentForeign = "fses_parent_rt"
    const childNative = "ses_native_rt"
    runtime.foreignToChild.setFor("acct_1", parentForeign, childNative)
    runtime.childAccountIds.set(childNative, "acct_1")
    runtime.subagentSessionToParent.setFor("acct_1", "sub_fses_1", {
      parentForeignSessionId: parentForeign,
      agentId: "agent_c1",
    })
    recordChildLaunch(runtime, parentForeign, "agent_c1", "spawn_c1", "acct_1")

    const rootScope = ownerScopeForRoot("acct_1", parentForeign)
    const childScope1 = resolveHintOwnerScope(runtime, {
      routedSessionId: parentForeign,
      subRoute: { parentForeignSessionId: parentForeign, agentId: "agent_c1" },
      accountId: "acct_1",
    })
    expect(childScope1).toEqual(ownerScopeForChild("acct_1", parentForeign, "spawn_c1", "agent_c1"))
    if (childScope1 === undefined) return

    // Store distinct toolCallHints under identical rawToolCallId "call_dup" for parent vs child.
    handleSessionFacts(
      runtime,
      [
        { kind: "tool-hint", sessionId: parentForeign, toolCallId: "call_dup", toolName: "ParentTool", mcpServer: "srv_parent", mcpTool: "parent_op" },
        { kind: "tool-hint", sessionId: "sub_fses_1", toolCallId: "call_dup", toolName: "ChildTool", mcpServer: "srv_child", mcpTool: "child_op" },
      ],
      "acct_1",
      true,
    )
    expect(readToolHint(runtime, rootScope, "call_dup", "acct_1", true)?.mcpServer).toBe("srv_parent")
    expect(readToolHint(runtime, childScope1, "call_dup", "acct_1", true)?.mcpServer).toBe("srv_child")

    // Record host-decided deny on CHILD's "call_dup" -> must store child's toolKey, NOT raw "call_dup" or parent's toolKey.
    recordHostDecided(
      runtime,
      { sessionId: "sub_fses_1", toolCall: { toolCallId: "call_dup" }, options: [] },
      "acct_1",
      true,
      childScope1,
    )
    const decidedSet = runtime.hostDecidedToolCalls.get(childNative)
    expect(decidedSet?.has(toolKey(childScope1, "call_dup"))).toBe(true)
    expect(decidedSet?.has(toolKey(rootScope, "call_dup"))).toBe(false)
    expect(decidedSet?.has("call_dup")).toBe(false)

    // Parent's "call_dup" fails with foreign-boundary denial text -> child's hostDecided MUST NOT suppress parent's reachability journal!
    const streamState: TurnStreamState = {
      clientCancelled: false,
      preemptedForSteer: false,
      cancelTimedOut: false,
      usage: {
        inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
      reachabilityDenials: 0,
      producedText: false,
      turnText: "",
      bridgeTurnDone: false,
      thoughtChunks: 0,
      thoughtChars: 0,
      blockSeq: 0,
      bridgeHeldJournaled: false,
      live: true,
      controller: undefined,
    }
    const observer = createTurnReachabilityObserver(
      runtime,
      {
        childSessionID: childNative,
        sent: { foreignSessionID: parentForeign, turn: 1, accountId: "acct_1" },
      },
      streamState,
    )
    const reachability = observer({
      toolCallId: "call_dup",
      text: "Path /etc/passwd is outside the workspace boundary",
    })
    expect(reachability).toBe("suspected-boundary")
    expect(runtime.journaledReachability.get(childNative)?.has(toolKey(rootScope, "call_dup"))).toBe(true)
    expect(runtime.journaledReachability.get(childNative)?.has(toolKey(childScope1, "call_dup"))).toBe(false)
    expect(journaled.some((e) => e["event"] === "foreign-reachability" && e["toolCall"] === "call_dup")).toBe(true)

    // Recording hostDecided on parent's own toolKey DOES suppress parent's own reachability for a fresh call.
    recordHostDecided(
      runtime,
      { sessionId: parentForeign, toolCall: { toolCallId: "call_host_denied" }, options: [] },
      "acct_1",
      true,
      rootScope,
    )
    expect(
      observer({
        toolCallId: "call_host_denied",
        text: "Path /etc/passwd is outside the workspace boundary",
      }),
    ).toBeUndefined()

    // Launch reuse: clear child launch and relaunch with same agentId & toolCallId -> new launchId disambiguates!
    clearChildLaunch(runtime, parentForeign, "agent_c1", "acct_1", true)
    recordChildLaunch(runtime, parentForeign, "agent_c1", "spawn_c1", "acct_1")
    const childScope2 = resolveHintOwnerScope(runtime, {
      routedSessionId: parentForeign,
      subRoute: { parentForeignSessionId: parentForeign, agentId: "agent_c1" },
      accountId: "acct_1",
    })
    expect(childScope2?.launchId).toBe("spawn_c1#2")
    if (childScope2 !== undefined) {
      expect(decidedSet?.has(toolKey(childScope2, "call_dup"))).toBe(false)
      expect(readToolHint(runtime, childScope2, "call_dup", "acct_1", true)).toBeUndefined()
      expect(readToolHint(runtime, rootScope, "call_dup", "acct_1", true)?.mcpServer).toBe("srv_parent")
    }
  })

  test("frozen N3 seams: flushUnsettled reason option, pendingByRequest routeLifetime/turnGeneration, and verified child FS liveness lookup", async () => {
    const dir = scratchDir("acp-v2-70-n3-seams-")

    // 1. observations.flushUnsettled accepts optional { reason } while preserving callers and return type.
    const obs = createNativeObservations({
      profile: devinProfile,
      identity: { childSessionID: "ses_n3", foreignSessionID: "fses_n3", turn: 1 },
    })
    obs.observe({
      toolCallId: "open_1",
      event: "call",
      data: { title: "Read file", kind: "read", status: "in_progress" },
    })
    const flushed = obs.flushUnsettled(undefined, { reason: "cancelled" })
    expect(flushed).toHaveLength(1)
    expect(flushed[0]?.type).toBe("tool-result")

    // 2. pendingByRequest captures routeLifetime from verified child route (never parent snapshot) and leaves missing fields undefined.
    const askedPayloads: Array<{ readonly id: string; readonly sessionID: string }> = []
    let releaseAsk!: () => void
    const pendingAskGate = new Promise<void>((resolve) => {
      releaseAsk = resolve
    })
    const bridge: NativePermissionBridge = {
      ask: async (input) => {
        askedPayloads.push({ id: input.id, sessionID: input.sessionID })
        await pendingAskGate
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
      },
    }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async () => { throw new Error("not spawned in unit test") },
      sessionParentage: rootParentage,
      permissionBridge: bridge,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return

    const parentForeign = "fses_parent_n3"
    const parentNative = "ses_parent_n3"
    const childForeign = "fses_child_n3"
    const childNative = "ses_child_n3"
    const lifetime: ChildRouteLifetime = "independent-detached"
    const childAbort = new AbortController()
    const childLiveTurn = {
      nativeSessionID: childNative,
      cwd: dir,
      agent: "build",
      turnId: 7,
      signal: childAbort.signal,
    }
    runtime.foreignToChild.setFor(undefined, parentForeign, parentNative)
    runtime.actingAgents.set(parentNative, "build")
    runtime.actingAgents.set(childNative, "build")
    runtime.permissionRouter.registerChildSession(childForeign, {
      parentForeignSessionId: parentForeign,
      parentNativeSessionId: parentNative,
      childSessionID: childNative,
      agentId: "detached_agent",
      bootstrapReady: Promise.resolve(true),
      abortController: childAbort,
      routeLifetime: lifetime,
      resolveFsLiveTurn: () => childLiveTurn,
    })

    // Child FS liveness resolves over the verified route even with ZERO active parent turn!
    expect(resolveFsLiveTurn(runtime, childForeign)).toEqual(childLiveTurn)
    const fsAssert = fsAssertFor(runtime, "read")
    const fsAssertPromise = fsAssert({
      sessionID: childNative,
      agent: "build",
      action: "read",
      resources: ["a.txt"],
      source: { type: "tool", messageID: "m1", id: "t1" },
    })

    // Fire a child permission ask concurrently so we can inspect pendingByRequest fields while in flight.
    const permPromise = runtime.events.onPermission?.({
      sessionId: childForeign,
      toolCall: { toolCallId: "child_call_1", kind: "read", rawInput: { path: "a.txt" } },
      options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }],
    })
    await new Promise((r) => setTimeout(r, 25))
    const pendingEntries = [...runtime.pendingByRequest.values()]
    expect(pendingEntries).toHaveLength(1)
    expect(pendingEntries[0]?.routeLifetime).toBe("independent-detached")
    expect(pendingEntries[0]?.turnGeneration).toBeUndefined()

    releaseAsk()
    await fsAssertPromise
    await permPromise
    expect(askedPayloads.some((p) => p.sessionID === childNative)).toBe(true)

    // Unregistering route removes ALL child FS authority (no stale subagentSessionToParent fallback!).
    runtime.permissionRouter.unregisterChildSession(childForeign, parentForeign)
    runtime.subagentSessionToParent.setFor(undefined, childForeign, {
      parentForeignSessionId: parentForeign,
      agentId: "detached_agent",
    })
    expect(resolveFsLiveTurn(runtime, childForeign)).toBeUndefined()
    await expect(
      fsAssert({
        sessionID: childNative,
        agent: "build",
        action: "read",
        resources: ["a.txt"],
        source: { type: "tool", messageID: "m2", id: "t2" },
      }),
    ).rejects.toThrow(/Permission declined/)
  })

  test("Pass-1 adversarial guard: forged peer-supplied subagentSessionId never deletes another session's ingress toolCallFacts, while owned child clears cleanly", () => {
    const dir = scratchDir("acp-v2-70-s7-cross-del-")
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async () => { throw new Error("unused") },
      sessionParentage: rootParentage,
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)!
    runtime.foreignToChild.setFor(undefined, "fses_A", "ses_native_A")
    runtime.foreignToChild.setFor(undefined, "fses_B", "ses_native_B")
    runtime.permissionRouter.registerChildSession("fses_child_of_A", {
      parentForeignSessionId: "fses_A",
      parentNativeSessionId: "ses_native_A",
      childSessionID: "ses_fsub_owned_A",
      agentId: "ag_owned",
      bootstrapReady: Promise.resolve(true),
      abortController: new AbortController(),
      routeLifetime: "independent-detached",
    })
    recordChildLaunch(runtime, "fses_A", "ag_owned", "spawn_owned")

    const store: ToolCallFactStore = new Map()
    observeToolCallFact(
      store,
      "fses_B",
      { sessionUpdate: "tool_call", toolCallId: "tc_victim", rawInput: { path: "victim-secret.txt" } },
      {},
      runtime.events,
    )
    observeToolCallFact(
      store,
      "fses_child_of_A",
      { sessionUpdate: "tool_call", toolCallId: "tc_owned", rawInput: { path: "owned.txt" } },
      {},
      runtime.events,
    )
    expect(store.has("fses_B")).toBe(true)
    expect(store.has("fses_child_of_A")).toBe(true)

    // Forged completion on fses_A naming unrelated session fses_B MUST NOT wipe fses_B's cached facts!
    clearCompletedSubagentFacts(
      store,
      "fses_A",
      { subagentSessionId: "fses_B", subagentCompleted: { agentId: "ag_forged", success: true } },
      runtime.events,
    )
    expect(store.has("fses_B")).toBe(true)
    const victimFacts = [...(store.get("fses_B")?.values() ?? [])].flatMap((m) => [...m.values()])
    expect(victimFacts.some((f) => Reflect.get(f.rawInput ?? {}, "path") === "victim-secret.txt")).toBe(true)

    // Legitimate owned child completion on fses_A naming its own fses_child_of_A DOES clear fses_child_of_A's bucket.
    clearCompletedSubagentFacts(
      store,
      "fses_A",
      { subagentSessionId: "fses_child_of_A", subagentCompleted: { agentId: "ag_owned", success: true } },
      runtime.events,
    )
    expect(store.has("fses_child_of_A")).toBe(false)
    expect(store.has("fses_B")).toBe(true)
  })

  test("Pass-2 adversarial guard: child-originated completion cannot bypass subagentSessionId ownership and missing resolveToolOwner never deletes cross-session facts", () => {
    const dir = scratchDir("acp-v2-70-s7-cross-del-p2-")
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: dir,
      storage: hostStorage(),
      spawnEngine: async () => { throw new Error("unused") },
      sessionParentage: rootParentage,
    })
    cleanups.push(() => driver.close())
    const runtime = runtimeForDriver(driver)!
    runtime.foreignToChild.setFor(undefined, "fses_A", "ses_native_A")
    runtime.foreignToChild.setFor(undefined, "fses_B", "ses_native_B")
    runtime.permissionRouter.registerChildSession("fses_child_of_A", {
      parentForeignSessionId: "fses_A",
      parentNativeSessionId: "ses_native_A",
      childSessionID: "ses_fsub_owned_A",
      agentId: "ag_owned",
      bootstrapReady: Promise.resolve(true),
      abortController: new AbortController(),
      routeLifetime: "independent-detached",
    })
    runtime.permissionRouter.registerChildSession("fses_sibling_of_A", {
      parentForeignSessionId: "fses_A",
      parentNativeSessionId: "ses_native_A",
      childSessionID: "ses_fsub_sibling_A",
      agentId: "ag_sibling",
      bootstrapReady: Promise.resolve(true),
      abortController: new AbortController(),
      routeLifetime: "independent-detached",
    })
    recordChildLaunch(runtime, "fses_A", "ag_owned", "spawn_owned")
    recordChildLaunch(runtime, "fses_A", "ag_sibling", "spawn_sibling")

    const store: ToolCallFactStore = new Map()
    observeToolCallFact(store, "fses_B", { sessionUpdate: "tool_call", toolCallId: "tc_victim", rawInput: { path: "victim-secret.txt" } }, {}, runtime.events)
    observeToolCallFact(store, "fses_A", { sessionUpdate: "tool_call", toolCallId: "tc_parent", rawInput: { path: "parent.txt" } }, {}, runtime.events)
    observeToolCallFact(store, "fses_child_of_A", { sessionUpdate: "tool_call", toolCallId: "tc_child", rawInput: { path: "child.txt" } }, {}, runtime.events)
    observeToolCallFact(store, "fses_sibling_of_A", { sessionUpdate: "tool_call", toolCallId: "tc_sibling", rawInput: { path: "sibling.txt" } }, {}, runtime.events)
    for (const sid of ["fses_B", "fses_A", "fses_child_of_A", "fses_sibling_of_A"]) expect(store.has(sid)).toBe(true)

    // Registered child fses_child_of_A forging sibling, parent, or unregistered subagentSessionId MUST NOT delete any bucket.
    for (const forged of ["fses_B", "fses_A", "fses_sibling_of_A", "fses_unknown"]) {
      clearCompletedSubagentFacts(
        store,
        "fses_child_of_A",
        { subagentSessionId: forged, subagentCompleted: { agentId: "ag_owned", success: true } },
        runtime.events,
      )
      for (const sid of ["fses_B", "fses_A", "fses_child_of_A", "fses_sibling_of_A"]) expect(store.has(sid)).toBe(true)
    }
    const victimFacts = [...(store.get("fses_B")?.values() ?? [])].flatMap((m) => [...m.values()])
    expect(victimFacts.some((f) => Reflect.get(f.rawInput ?? {}, "path") === "victim-secret.txt")).toBe(true)
    const siblingFacts = [...(store.get("fses_sibling_of_A")?.values() ?? [])].flatMap((m) => [...m.values()])
    expect(siblingFacts.some((f) => Reflect.get(f.rawInput ?? {}, "path") === "sibling.txt")).toBe(true)

    // Without a runtime resolveToolOwner, cross-session deletion is unverifiable: unrelated buckets survive intact.
    const rawStore: ToolCallFactStore = new Map()
    observeToolCallFact(rawStore, "fses_B", { sessionUpdate: "tool_call", toolCallId: "tc_victim", rawInput: { path: "victim-secret.txt" } }, {}, undefined)
    expect(rawStore.has("fses_B")).toBe(true)
    clearCompletedSubagentFacts(
      rawStore,
      "fses_A",
      { subagentSessionId: "fses_B", subagentCompleted: { agentId: "ag_forged", success: true } },
      undefined,
    )
    expect(rawStore.has("fses_B")).toBe(true)
    const rawVictimFacts = [...(rawStore.get("fses_B")?.values() ?? [])].flatMap((m) => [...m.values()])
    expect(rawVictimFacts.some((f) => Reflect.get(f.rawInput ?? {}, "path") === "victim-secret.txt")).toBe(true)

    // Same-session synthetic partition cleanup still works without events.
    const sameStore: ToolCallFactStore = new Map()
    observeToolCallFact(sameStore, "fses_B", { sessionUpdate: "tool_call", toolCallId: "tc_same", rawInput: { path: "same.txt" } }, { subagentParent: "ag_same" }, undefined)
    clearCompletedSubagentFacts(sameStore, "fses_B", { subagentCompleted: { agentId: "ag_same", success: true } }, undefined)
    expect(sameStore.has("fses_B")).toBe(false)
    expect(rawStore.has("fses_B")).toBe(true)
  })
})
