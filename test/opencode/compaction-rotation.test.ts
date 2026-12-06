import { describe, expect, test } from "bun:test"
import type { AcpEvents } from "../../src/acp"
import type { HarnessEngine } from "../../src/engine-port"
import { antigravityProfile } from "../../src/harness-antigravity"
import { devinProfile } from "../../src/harness-profile"
import { createV1CanonicalClient } from "../../src/harnesses/v1-session"
import type { NativeSessionParentage } from "../../src/core/permission-policy"
import { createNativeDelegationDriver } from "../../src/opencode/provider-adapter"
import type {
  CanonicalHarnessSession,
  NativeDelegationStore,
} from "../../src/opencode/provider-types"
import {
  cleanPersistedOwnedBinding,
  readSessionBindingDocument,
} from "../../src/opencode/runtime/binding-format"
import { classifyDivergence } from "../../src/opencode/inputs/delivery"
import { projectHistory } from "../../src/opencode/inputs/history"
import { consumedStamp } from "../../src/opencode/inputs/stamp"
import { foldWindow } from "../../src/opencode/native-checkpoint"
import {
  decodeCompactionSummary,
  isBarrierSyncedToBinding,
  newestCompletedBarrier,
} from "../../src/opencode/runtime/compaction-codec"
import {
  detectForeignCompactionCapability,
  runSyncedCompaction,
} from "../../src/opencode/runtime/compaction-sync"
import { runtimeForDriver } from "../../src/opencode/runtime/state"

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const rootParentage = async (): Promise<NativeSessionParentage> => ({ kind: "root" })

const makeSlashEngine = (options: {
  readonly compactStopReason?: string
  readonly compactSummary?: string
  readonly emitChunks?: readonly string[]
  readonly emitCompletedUpdate?: boolean
}) => {
  let capturedEvents: AcpEvents | undefined
  const sentPrompts: string[] = []
  const engine: HarnessEngine = {
    alive: true,
    newSession: async () => ({ sessionId: "foreign-slash-1" }),
    loadSession: async () => ({}),
    listSessions: async () => ({ sessions: [] }),
    prompt: async (sid, content) => {
      const text = typeof content === "string" ? content : ""
      sentPrompts.push(text)
      if (text === "/compact") {
        for (const chunk of options.emitChunks ?? []) {
          capturedEvents?.onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } }, {})
        }
        if (options.emitCompletedUpdate === true) {
          capturedEvents?.onUpdate?.(sid, { sessionUpdate: "compaction_update", status: "completed", summary: options.compactSummary ?? "Compacted via update" }, {})
        }
        return {
          text: options.compactSummary ?? "",
          thoughts: "",
          stopReason: options.compactStopReason,
        }
      }
      return { text: "ok", thoughts: "", stopReason: "end_turn" }
    },
    cancel: async () => {},
    setMode: async () => ({}),
    setConfigOption: async () => ({}),
    close: async () => {},
  }
  const openSession = async (input: { readonly events?: AcpEvents }): Promise<CanonicalHarnessSession> => {
    capturedEvents = input.events
    const client = createV1CanonicalClient(engine, "antigravity")
    return {
      client,
      get alive() {
        return engine.alive
      },
      capabilities: {
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      },
      close: client.close,
    }
  }
  return { openSession, sentPrompts, getEvents: () => capturedEvents }
}

describe("R2 compaction codec & rotation ledger", () => {
  test("decodeCompactionSummary handles both ACP v1 string and ACP v2 ContentBlock[] payloads (BUG-21)", () => {
    expect(decodeCompactionSummary({ summary: "  summarized state  " })).toBe("summarized state")
    expect(decodeCompactionSummary({ summary: "   " })).toBe("")
    expect(
      decodeCompactionSummary({
        sessionUpdate: "compaction_update",
        compactionId: "cmp_1",
        status: "completed",
        summary: [
          { type: "text", text: "Goal: fix compaction" },
          { type: "resource", resource: { uri: "file:///repo/SPEC.md", text: "Decision ADR-016A" } },
          { type: "resource_link", uri: "file:///repo/AGENTS.md", name: "AGENTS.md" },
        ],
      }),
    ).toBe("Goal: fix compaction\n\nDecision ADR-016A\n\n[resource: AGENTS.md]")
    expect(decodeCompactionSummary({ summary: null })).toBe("")
  })

  test("runSyncedCompaction decodes ContentBlock[] summary, emits stewardCompaction metadata, persists supportsCompact, and omits pendingCompaction (BUG-9, BUG-21)", async () => {
    const storage = memoryStore()
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: process.cwd(),
      storage,
      sessionParentage: rootParentage,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    const runtime = runtimeForDriver(driver)
    if (runtime === undefined) throw new Error("expected registered runtime")

    const sessionID = "ses_root_blocks"
    const foreignSessionID = "devin-foreign-blocks"
    storage.map.set(`root-bindings/${sessionID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: devinProfile.id,
      childSessionID: sessionID,
      foreignSessionID,
      turn: 1,
      phase: "acknowledged",
      digest: "d".repeat(64),
      foreignAck: { turn: 1, stopReason: "end_turn" },
      pendingCompaction: { summary: "stale boilerplate", recordedAt: "2026-12-06T00:00:00.000Z" },
    })
    runtime.attached.add(foreignSessionID)
    runtime.foreignToChild.set(foreignSessionID, sessionID)

    let releaseRpc!: () => void
    const rpcGate = new Promise<void>((resolve) => {
      releaseRpc = resolve
    })
    runtime.session = {
      alive: true,
      capabilities: { initialized: { protocolVersion: 1, agentCapabilities: { compaction: true } } },
      close: async () => undefined,
      client: {
        newSession: async () => {
          throw new Error("unused")
        },
        resumeSession: async () => {
          throw new Error("unused")
        },
        prompt: async () => {
          throw new Error("unused")
        },
        nextUpdate: async () => {
          throw new Error("unused")
        },
        settleTurn: async () => ({ state: "idle", stopReason: "end-turn" }),
        cancelSession: async () => undefined,
        setConfigOption: async () => [],
        close: async () => undefined,
        compactSession: async () => {
          await rpcGate
          return {
            summary: [
              { type: "text", text: "Block 1" },
              { type: "text", text: "Block 2" },
            ],
          }
        },
      },
    }

    const pending = runSyncedCompaction(driver, { sessionID, pendingInputs: [] })
    for (let i = 0; i < 20 && !runtime.compactionWaiters.has(foreignSessionID); i += 1) {
      await Promise.resolve()
    }

    const waiter = runtime.compactionWaiters.get(foreignSessionID)
    if (waiter === undefined) throw new Error("expected active compaction waiter")
    waiter.onCompactionUpdate({
      sessionUpdate: "compaction_update",
      compactionId: "cmp_v2",
      status: "completed",
    })
    releaseRpc()

    const outcome = await pending
    expect(outcome.kind).toBe("synced")
    if (outcome.kind !== "synced") return
    expect(outcome.result.summary).toBe("Block 1\n\nBlock 2")
    expect(outcome.result.metadata).toEqual({
      source: "native-delegation",
      fold: "foreign-synced",
      foreignSessionID,
      stewardCompaction: {
        mode: "in-place",
        harness: devinProfile.id,
        foreignSessionID,
      },
    })

    const persistedRaw = storage.map.get(`root-bindings/${sessionID}`)
    expect(typeof persistedRaw === "object" && persistedRaw !== null && "pendingCompaction" in persistedRaw).toBe(false)
    const decoded = readSessionBindingDocument(persistedRaw)
    expect(decoded.kind).toBe("ok")
    if (decoded.kind === "ok" && decoded.binding.kind === "owned-trajectory") {
      expect(decoded.binding.supportsCompact).toBe(true)
    }
    await driver.close()
  })

  test("slash /compact uses persisted supportsCompact after restart, advances turn & sentText, and rejects unsettled returns (BUG-21)", async () => {
    const storage = memoryStore()
    const sessionID = "ses_slash_persist"
    const foreignSessionID = "foreign-slash-1"
    storage.map.set(`root-bindings/${sessionID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: antigravityProfile.id,
      childSessionID: sessionID,
      foreignSessionID,
      turn: 1,
      phase: "acknowledged",
      digest: "e".repeat(64),
      sentText: "initial prompt",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      supportsCompact: true,
    })

    const settledEngine = makeSlashEngine({
      compactStopReason: "end_turn",
      compactSummary: "Slash compact result",
    })
    const driver = createNativeDelegationDriver({
      profile: antigravityProfile,
      cwd: process.cwd(),
      storage,
      sessionParentage: rootParentage,
      openSession: settledEngine.openSession,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    const runtime = runtimeForDriver(driver)
    if (runtime === undefined) throw new Error("expected registered runtime")
    runtime.session = await settledEngine.openSession({ events: {} })
    runtime.attached.add(foreignSessionID)
    runtime.foreignToChild.set(foreignSessionID, sessionID)
    // Intentionally leave runtime.foreignCommands empty (post-restart state).

    const synced = await runSyncedCompaction(driver, { sessionID, pendingInputs: [] })
    expect(synced.kind).toBe("synced")
    expect(settledEngine.sentPrompts).toEqual(["/compact"])
    const afterSync = readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))
    expect(afterSync.kind).toBe("ok")
    if (afterSync.kind === "ok" && afterSync.binding.kind === "owned-trajectory") {
      expect(afterSync.binding.turn).toBe(2)
      expect(afterSync.binding.sentText).toBe("/compact")
      expect(afterSync.binding.foreignAck).toEqual({ turn: 2, stopReason: "compacted" })
      expect(afterSync.binding.supportsCompact).toBe(true)
    }
    await driver.close()

    // Now prove unsettled /compact (missing stopReason or cancelled) falls back instead of claiming sync.
    for (const badStopReason of [undefined, "cancelled"] as const) {
      const badStorage = memoryStore()
      badStorage.map.set(`root-bindings/${sessionID}`, {
        kind: "owned-trajectory",
        version: 1,
        harness: antigravityProfile.id,
        childSessionID: sessionID,
        foreignSessionID,
        turn: 1,
        phase: "acknowledged",
        digest: "f".repeat(64),
        sentText: "keep original",
        foreignAck: { turn: 1, stopReason: "end_turn" },
        supportsCompact: true,
      })
      const badEngine = makeSlashEngine({
        compactStopReason: badStopReason,
        compactSummary: "partial output",
      })
      const badDriver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: process.cwd(),
        storage: badStorage,
        sessionParentage: rootParentage,
        openSession: badEngine.openSession,
        spawnEngine: async () => {
          throw new Error("unused")
        },
      })
      const badRuntime = runtimeForDriver(badDriver)
      if (badRuntime === undefined) throw new Error("expected registered runtime")
      badRuntime.session = await badEngine.openSession({ events: {} })
      badRuntime.attached.add(foreignSessionID)
      badRuntime.foreignToChild.set(foreignSessionID, sessionID)

      const fallback = await runSyncedCompaction(badDriver, { sessionID, pendingInputs: [] })
      expect(fallback).toEqual({ kind: "fallback", reason: "compaction-unsettled" })
      const untouched = readSessionBindingDocument(badStorage.map.get(`root-bindings/${sessionID}`))
      if (untouched.kind === "ok" && untouched.binding.kind === "owned-trajectory") {
        expect(untouched.binding.turn).toBe(1)
        expect(untouched.binding.sentText).toBe("keep original")
      }
      await badDriver.close()
    }
  })

  test("runSyncedCompaction refuses foreign-observed-child bindings and writes zero pendingCompaction when cold (BUG-9, BUG-12)", async () => {
    const storage = memoryStore()
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: process.cwd(),
      storage,
      sessionParentage: rootParentage,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    const runtime = runtimeForDriver(driver)
    if (runtime === undefined) throw new Error("expected registered runtime")

    const coldID = "ses_cold_no_pending"
    storage.map.set(`root-bindings/${coldID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: devinProfile.id,
      childSessionID: coldID,
      foreignSessionID: "devin-cold-1",
      turn: 2,
      phase: "acknowledged",
      digest: "c".repeat(64),
      foreignAck: { turn: 2, stopReason: "end_turn" },
    })
    const coldRes = await runSyncedCompaction(driver, {
      sessionID: coldID,
      pendingInputs: [{ id: "msg_u2", text: "queued" }],
    })
    expect(coldRes).toEqual({ kind: "fallback", reason: "unattached" })
    const coldStored = storage.map.get(`root-bindings/${coldID}`)
    expect(typeof coldStored === "object" && coldStored !== null && "pendingCompaction" in coldStored).toBe(false)

    const fsubID = "ses_fsub0123456789abcdef0123"
    storage.map.set(`bindings/${fsubID}`, {
      kind: "foreign-observed-child",
      version: 1,
      harness: devinProfile.id,
      childSessionID: fsubID,
      foreignSessionID: "devin-parent-1",
      turn: 1,
      phase: "acknowledged",
      digest: "a".repeat(64),
      foreignAck: { turn: 1, stopReason: "end_turn" },
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: "ses_parent",
        foreignSessionId: "devin-parent-1",
        toolCallId: "tc_1",
        status: "idle",
      },
    })
    runtime.session = {
      alive: true,
      capabilities: { initialized: { protocolVersion: 1, agentCapabilities: { compaction: true } } },
      close: async () => undefined,
      client: {
        newSession: async () => {
          throw new Error("unused")
        },
        resumeSession: async () => {
          throw new Error("unused")
        },
        prompt: async () => {
          throw new Error("unused")
        },
        nextUpdate: async () => {
          throw new Error("unused")
        },
        settleTurn: async () => ({ state: "idle", stopReason: "end-turn" }),
        cancelSession: async () => undefined,
        setConfigOption: async () => [],
        close: async () => undefined,
        compactSession: async () => {
          throw new Error("must not compact foreign-observed-child")
        },
      },
    }
    runtime.attached.add("devin-parent-1")
    const fsubRes = await runSyncedCompaction(driver, { sessionID: fsubID, pendingInputs: [] })
    expect(fsubRes).toEqual({ kind: "fallback", reason: "not-owned-trajectory" })
    await driver.close()
  })

  test("newestCompletedBarrier and isBarrierSyncedToBinding track native providerContext/native windows and in-place metadata (BUG-8, BUG-10, BUG-20, TRAP-2)", () => {
    const providerCtxBarrier = {
      id: "msg_cp_native",
      type: "compaction",
      status: "completed",
      summary: "",
      providerContext: {
        messages: [{ role: "user", content: [{ type: "text", text: "native turn" }] }],
      },
    }
    const nativeWindowBarrier = {
      id: "msg_cp_245",
      type: "compaction",
      status: "completed",
      summary: "",
      native: {
        messages: [{ role: "user", content: [{ type: "text", text: "2.4.5 window" }] }],
      },
    }
    const inPlaceBarrier = {
      id: "msg_cp_steward",
      type: "compaction",
      status: "completed",
      summary: "Compacted on foreign session",
      metadata: {
        source: "native-delegation",
        fold: "foreign-synced",
        stewardCompaction: {
          mode: "in-place",
          harness: "antigravity",
          foreignSessionID: "agy-1",
        },
      },
    }
    const runningBarrier = { id: "msg_cp_run", type: "compaction", status: "running", summary: "" }

    expect(newestCompletedBarrier([providerCtxBarrier, runningBarrier])?.["id"]).toBe("msg_cp_native")
    expect(newestCompletedBarrier([providerCtxBarrier, nativeWindowBarrier])?.["id"]).toBe("msg_cp_245")

    expect(isBarrierSyncedToBinding(inPlaceBarrier, { foreignSessionID: "agy-1" })).toBe(true)
    expect(isBarrierSyncedToBinding(inPlaceBarrier, { foreignSessionID: "agy-other" })).toBe(false)
    expect(isBarrierSyncedToBinding(providerCtxBarrier, { foreignSessionID: "agy-1", lastSyncedBarrierID: "msg_cp_other" })).toBe(false)
    expect(isBarrierSyncedToBinding(providerCtxBarrier, { foreignSessionID: "agy-1", lastSyncedBarrierID: "msg_cp_native" })).toBe(true)
  })

  test("binding-format decodes new trajectory fields and ignores legacy pendingCompaction on read while omitting on write", () => {
    const raw = {
      version: 1,
      harness: "antigravity",
      childSessionID: "ses_r",
      foreignSessionID: "agy-r",
      turn: 3,
      phase: "acknowledged",
      digest: "a".repeat(64),
      foreignAck: { turn: 3, stopReason: "end_turn" },
      currentTransportRef: "gemini-4-carbon#high",
      currentModeAgent: "ultra",
      lastSyncedBarrierID: "msg_cp_1",
      supportsCompact: true,
      promotedFromForeignObserved: true,
      pendingCompaction: { summary: "legacy", recordedAt: "2026-12-06T00:00:00.000Z" },
    }
    const sessionRead = readSessionBindingDocument(raw)
    expect(sessionRead.kind).toBe("ok")
    if (sessionRead.kind !== "ok" || sessionRead.binding.kind !== "owned-trajectory") {
      throw new Error("expected owned-trajectory binding")
    }
    expect(sessionRead.binding.currentTransportRef).toBe("gemini-4-carbon#high")
    expect(sessionRead.binding.currentModeAgent).toBe("ultra")
    expect(sessionRead.binding.lastSyncedBarrierID).toBe("msg_cp_1")
    expect(sessionRead.binding.supportsCompact).toBe(true)
    expect(sessionRead.binding.promotedFromForeignObserved).toBe(true)
    const cleaned = cleanPersistedOwnedBinding(sessionRead.binding)
    expect("pendingCompaction" in cleaned).toBe(false)
    expect(cleaned.currentTransportRef).toBe("gemini-4-carbon#high")
    expect(cleaned.lastSyncedBarrierID).toBe("msg_cp_1")
  })

  test("fold: bare barriers project as valid compaction barriers and pass newestCompletedBarrier without rewound pauses (BUG-8)", () => {
    const bareBarrier = {
      id: "msg_cp_bare",
      type: "compaction",
      status: "completed",
      summary: "Devin delegation checkpoint",
      metadata: { source: "native-delegation", fold: "bare" },
    }
    const bareEmptySummary = {
      id: "msg_cp_bare_empty",
      type: "compaction",
      status: "completed",
      summary: "",
      metadata: { source: "native-delegation", fold: "bare" },
    }
    expect(newestCompletedBarrier([bareBarrier])?.["id"]).toBe("msg_cp_bare")
    expect(newestCompletedBarrier([bareEmptySummary])?.["id"]).toBe("msg_cp_bare_empty")

    const projected = projectHistory([
      { id: "msg_u1", type: "user", text: "pre-barrier turn" },
      bareBarrier,
      { id: "msg_u2", type: "user", text: "post-barrier turn" },
    ])
    expect(projected).toEqual([
      { id: "msg_cp_bare", kind: "compaction", text: "Devin delegation checkpoint" },
      { id: "msg_u2", kind: "user", text: "post-barrier turn" },
    ])
    if (projected === "invalid") return
    const stamp = consumedStamp({
      rows: [{ id: "msg_u2", kind: "user", text: "post-barrier turn" }],
      role: { agent: "build", system: "", updates: [] },
      history: projected,
    })
    const divergence = classifyDivergence({ stamp, delivered: ["msg_u1"], caughtUp: new Set() })
    expect(divergence).toEqual({
      kind: "classified",
      catchUp: [],
      catchUpIds: [],
      rewound: [],
      latestBarrierId: "msg_cp_bare",
    })

    const projectedEmpty = projectHistory([
      { id: "msg_u1", type: "user", text: "pre-barrier turn" },
      bareEmptySummary,
      { id: "msg_u2", type: "user", text: "post-barrier turn" },
    ])
    expect(projectedEmpty).toEqual([
      { id: "msg_cp_bare_empty", kind: "compaction", text: "" },
      { id: "msg_u2", kind: "user", text: "post-barrier turn" },
    ])
  })

  test("foldWindow withholds degenerate verdict on assistant { type: compaction } provider-state parts so bound fallback uses fold: bare", () => {
    const folded = foldWindow({
      sessionID: "ses_compaction_part",
      kind: "bound",
      harness: "antigravity",
      messages: [
        { id: "msg_u1", role: "user", content: [{ type: "text", text: "continue" }] },
        {
          id: "msg_a1",
          role: "assistant",
          content: [
            { type: "compaction", provider: "openai", encrypted: "enc_blob" },
            { type: "text", text: "done" },
          ],
        },
      ],
    })
    expect(folded.kind).toBe("degenerate")
  })

  test("compactKind acp-native with supportsCompact true never fabricates /compact when compactSession is absent on reconnect", async () => {
    const storage = memoryStore()
    const sessionID = "ses_native_compact_reconnect"
    const foreignSessionID = "devin-native-compact-1"
    storage.map.set(`root-bindings/${sessionID}`, {
      kind: "owned-trajectory",
      version: 1,
      harness: devinProfile.id,
      childSessionID: sessionID,
      foreignSessionID,
      turn: 1,
      phase: "acknowledged",
      digest: "b".repeat(64),
      sentText: "initial prompt",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      supportsCompact: true,
      compactKind: "acp-native",
    })

    const sentPrompts: string[] = []
    const engine: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: foreignSessionID }),
      loadSession: async () => ({}),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (_sid, content) => {
        sentPrompts.push(typeof content === "string" ? content : "")
        return { text: "unexpected", thoughts: "", stopReason: "end_turn" }
      },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: process.cwd(),
      storage,
      sessionParentage: rootParentage,
      spawnEngine: async () => {
        throw new Error("unused")
      },
    })
    const runtime = runtimeForDriver(driver)
    if (runtime === undefined) throw new Error("expected registered runtime")

    const client = createV1CanonicalClient(engine, "devin")
    runtime.session = {
      client,
      get alive() {
        return engine.alive
      },
      capabilities: {
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      },
      close: client.close,
    }
    runtime.attached.add(foreignSessionID)
    runtime.foreignToChild.set(foreignSessionID, sessionID)

    expect(detectForeignCompactionCapability(runtime, foreignSessionID, true, "acp-native")).toEqual({ kind: "none" })
    expect(detectForeignCompactionCapability(runtime, foreignSessionID, true, "slash-command")).toEqual({
      kind: "slash-command",
      command: "/compact",
    })

    const synced = await runSyncedCompaction(driver, { sessionID, pendingInputs: [] })
    expect(synced).toEqual({ kind: "fallback", reason: "unsupported" })
    expect(sentPrompts).toEqual([])

    const decodedValid = readSessionBindingDocument(storage.map.get(`root-bindings/${sessionID}`))
    expect(decodedValid.kind).toBe("ok")
    if (decodedValid.kind === "ok" && decodedValid.binding.kind === "owned-trajectory") {
      expect(decodedValid.binding.compactKind).toBe("acp-native")
      expect(cleanPersistedOwnedBinding(decodedValid.binding).compactKind).toBe("acp-native")
    }

    const decodedCorrupt = readSessionBindingDocument({
      kind: "owned-trajectory",
      version: 1,
      harness: devinProfile.id,
      childSessionID: sessionID,
      foreignSessionID,
      turn: 1,
      phase: "acknowledged",
      digest: "b".repeat(64),
      foreignAck: { turn: 1, stopReason: "end_turn" },
      supportsCompact: true,
      compactKind: "fabricated-kind",
    })
    expect(decodedCorrupt.kind).toBe("corrupt")

    await driver.close()
  })
})
