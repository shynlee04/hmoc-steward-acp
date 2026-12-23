import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { NativeSessionParentage } from "../../src/core/permission-policy"
import type { ArtifactIdentity } from "../../src/cross-os-platform"
import type { HarnessEngine } from "../../src/engine-port"
import { devinProfile } from "../../src/harness-profile"
import { wrapV1HarnessEngine } from "../../src/harnesses/v1-session"
import { NATIVE_CONSUMED_KEY } from "../../src/opencode/native-inputs"
import {
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  PENDING_SWITCH_PREFIX,
  ROOT_BINDING_PREFIX,
  createNativeDelegationDriver,
  type CanonicalHarnessSession,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type OwnedTrajectoryBinding,
  type SessionMcpBridge,
} from "../../src/opencode/provider-adapter"
import type { EnginePoolSlot } from "../../src/opencode/runtime/engine-pool"
import { isDriverIdleForAuthRecycle } from "../../src/opencode/runtime/lifecycle"
import { runtimeForDriver, type ProviderRuntime } from "../../src/opencode/runtime/state"
import { simulatedNativeIds } from "../support/native-inputs"
import { testToken } from "../support/test-tokens"

const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
const savedEnv = new Map<string, string | undefined>()

const setTempEnv = (key: string, value: string | undefined): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  for (const [key, prior] of savedEnv.entries()) {
    if (prior === undefined) delete process.env[key]
    else process.env[key] = prior
  }
  savedEnv.clear()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const deferred = <T,>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const memoryStore = (): NativeDelegationStore & { readonly rows: Map<string, unknown> } => {
  const rows = new Map<string, unknown>()
  return {
    rows,
    get: async (key) => rows.get(key),
    set: async (key, value) => {
      rows.set(key, value)
    },
    remove: async (key) => {
      rows.delete(key)
    },
  }
}

const allowAllScope = async () => ({
  kind: "resolved" as const,
  agent: "build",
  complete: true,
  rules: [{ action: "*", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
})

const rootParentage = async (): Promise<NativeSessionParentage> => ({ kind: "root" })
const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const authStateDoc = (activeAccountId: string | undefined, authEpoch: number) => ({
  v: 1,
  harness: "devin",
  state: "signed-in" as const,
  recordedAt: "2026-12-22T00:00:00.000Z",
  authEpoch,
  ...(activeAccountId === undefined ? {} : { activeAccountId }),
})

const runtimeOf = (driver: NativeDelegationDriver): ProviderRuntime => {
  const runtime = runtimeForDriver(driver)
  if (runtime === undefined) throw new Error("driver runtime was not registered")
  return runtime
}

const installTrackedBridge = (
  runtime: ProviderRuntime,
  key: string,
  closedBridges: string[],
  onClose?: () => void,
): SessionMcpBridge => {
  const bridge: SessionMcpBridge = {
    url: `http://127.0.0.1:1/mcp/${encodeURIComponent(key)}`,
    port: 1,
    token: testToken("evict-bridge", "-", key),
    mcpServerEntry: {
      type: "http",
      name: `hmoc-test-${key}`,
      url: `http://127.0.0.1:1/mcp/${encodeURIComponent(key)}`,
    },
    close: async () => {
      closedBridges.push(key)
      onClose?.()
    },
  }
  runtime.mcpBridges.set(key, bridge)
  return bridge
}

const DEVIN_MODES = {
  currentModeId: "accept-edits",
  availableModes: [{ id: "accept-edits", name: "Accept Edits" }],
}

const DEVIN_CONFIG_OPTIONS = [
  {
    id: "model",
    name: "Model",
    category: "model" as const,
    type: "select" as const,
    currentValue: "swe-2-high",
    options: [{ value: "swe-2-high", name: "SWE-2 High" }],
  },
]

interface OpenedSessionRecord {
  readonly index: number
  readonly accountId: string | undefined
  readonly session: CanonicalHarnessSession
  closeCount: number
}

interface CloseInspection {
  readonly toolBridgesSize: number
  readonly sessionCatalogsSize: number
  readonly boundAuthEpoch: number
  readonly boundEnvironmentEpoch: number
  readonly slotSessionCleared: boolean
  readonly driverIdle: boolean
  readonly activeStreamsSize: number
  readonly closedBridges: readonly string[]
  readonly remainingBridges: readonly string[]
}

const createEvictionHarness = (options?: {
  readonly provenanceForOpen?: (
    index: number,
    accountId: string | undefined,
  ) => CanonicalHarnessSession["provenance"] | undefined
  readonly onSessionClose?: (
    record: OpenedSessionRecord,
    runtime: ProviderRuntime,
    slot: EnginePoolSlot | undefined,
  ) => void | Promise<void>
}) => {
  const cwd = scratchDir("slot-evict-")
  const store = memoryStore()
  const journals: Array<Record<string, unknown>> = []
  const opened: OpenedSessionRecord[] = []
  const promptHolds = new Map<string, { readonly entered: ReturnType<typeof deferred<void>>; readonly release: ReturnType<typeof deferred<void>> }>()
  let permissionPending = false
  let foreignSeq = 0
  let driverRef: NativeDelegationDriver | undefined

  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    cwd,
    storage: store,
    bridgeJournal: (entry) => journals.push(entry),
    roleScope: allowAllScope,
    sessionParentage: rootParentage,
    permissionBridge: {
      ask: async () => {
        throw new Error("unexpected permission ask in slot-eviction-ownership test")
      },
      hasPending: () => permissionPending,
    },
    spawnEngine: async () => {
      throw new Error("spawnEngine unused in slot-eviction-ownership tests")
    },
    openSession: async (input) => {
      const index = opened.length + 1
      let alive = true
      const engine: HarnessEngine = {
        get alive() {
          return alive
        },
        newSession: async () => {
          foreignSeq += 1
          return {
            sessionId: `for_${input.accountId ?? "default"}_${foreignSeq}`,
            modes: DEVIN_MODES,
            configOptions: DEVIN_CONFIG_OPTIONS,
          }
        },
        loadSession: async (sessionId) => ({
          sessionId,
          modes: DEVIN_MODES,
          configOptions: DEVIN_CONFIG_OPTIONS,
        }),
        prompt: async (sessionId) => {
          input.events.onUpdate?.(
            sessionId,
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
            {},
          )
          const hold = promptHolds.get(sessionId)
          if (hold !== undefined) {
            hold.entered.resolve()
            await hold.release.promise
          }
          return { stopReason: "end_turn" as const, text: "ok", thoughts: "" }
        },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        cancel: async () => {
          // Intentionally unresponsive while held so cancel-timeout routes fire deterministically.
        },
        close: async () => {
          alive = false
          record.closeCount += 1
          if (driverRef !== undefined && options?.onSessionClose !== undefined) {
            const runtime = runtimeOf(driverRef)
            const slot = runtime.enginePool.peekSlot(input.accountId)
            await options.onSessionClose(record, runtime, slot)
          }
        },
      }
      const wrapped = wrapV1HarnessEngine("devin", engine)
      const provenance = options?.provenanceForOpen?.(index, input.accountId)
      const session: CanonicalHarnessSession =
        provenance === undefined ? wrapped : { ...wrapped, provenance }
      const record: OpenedSessionRecord = {
        index,
        accountId: input.accountId,
        session,
        closeCount: 0,
      }
      opened.push(record)
      return session
    },
  })
  driverRef = driver
  cleanups.push(async () => {
    for (const hold of promptHolds.values()) hold.release.resolve()
    promptHolds.clear()
    await driver.close()
  })

  const runtime = runtimeOf(driver)
  const ids = simulatedNativeIds(devinProfile.provider)
  const histories = new Map<string, LanguageModelV3Message[]>()

  const openTurnStream = async (
    sessionID: string,
    text: string,
    extra?: { readonly customIds?: readonly string[]; readonly messages?: readonly LanguageModelV3Message[] },
  ) => {
    const prior = histories.get(sessionID) ?? []
    const prompt: LanguageModelV3Message[] =
      extra?.messages !== undefined ? [...extra.messages] : [...prior, userMsg(text)]
    const stamp = ids.stamp(prompt, {
      role: { agent: "build", system: "" },
      ...(extra?.customIds === undefined ? {} : { ids: extra.customIds }),
    })
    const result = await driver.doStream({
      prompt,
      headers: {
        "x-opencode-session-id": sessionID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        [NATIVE_DELEGATION_MODEL_HEADER]: "swe-2-high",
      },
      providerOptions: { [devinProfile.provider]: { [NATIVE_CONSUMED_KEY]: stamp } },
    })
    return { prompt, reader: result.stream.getReader() }
  }

  const runTurn = async (
    sessionID: string,
    text: string,
    extra?: { readonly customIds?: readonly string[]; readonly messages?: readonly LanguageModelV3Message[] },
  ): Promise<readonly LanguageModelV3StreamPart[]> => {
    const { prompt, reader } = await openTurnStream(sessionID, text, extra)
    const parts: LanguageModelV3StreamPart[] = []
    let reply = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
      if (value.type === "text-delta") reply += value.delta
    }
    histories.set(sessionID, [
      ...prompt,
      { role: "assistant", content: [{ type: "text", text: reply || "ok" }] },
    ])
    return parts
  }

  const holdForeignPrompt = (foreignSessionId: string): Promise<void> => {
    const entry = { entered: deferred<void>(), release: deferred<void>() }
    promptHolds.set(foreignSessionId, entry)
    return entry.entered.promise
  }

  const releaseForeignPrompt = (foreignSessionId: string): void => {
    const entry = promptHolds.get(foreignSessionId)
    promptHolds.delete(foreignSessionId)
    entry?.release.resolve()
  }

  const foreignIdFor = (accountId: string | undefined, childSessionID: string): string => {
    const slot = runtime.enginePool.peekSlot(accountId)
    if (slot === undefined) throw new Error(`slot missing for account ${String(accountId)}`)
    for (const fid of slot.attached) {
      if (runtime.foreignToChild.getFor(slot.accountKey, fid) === childSessionID) return fid
    }
    throw new Error(`foreign session missing for child ${childSessionID}`)
  }

  const observeAuthEpoch = async (epoch: number): Promise<void> => {
    if (driver.observeAuthEpoch === undefined) throw new Error("driver.observeAuthEpoch missing")
    await driver.observeAuthEpoch(epoch)
  }

  const refreshEnvironment = async (): Promise<void> => {
    if (driver.refreshEnvironment === undefined) throw new Error("driver.refreshEnvironment missing")
    await driver.refreshEnvironment()
  }

  return {
    cwd,
    store,
    journals,
    opened,
    driver,
    runtime,
    setPermissionPending: (pending: boolean) => {
      permissionPending = pending
    },
    observeAuthEpoch,
    refreshEnvironment,
    openTurnStream,
    runTurn,
    holdForeignPrompt,
    releaseForeignPrompt,
    foreignIdFor,
  }
}

const streamErrorMessage = (parts: readonly LanguageModelV3StreamPart[]): string => {
  for (const part of parts) {
    if (part.type === "error" && part.error instanceof Error) return part.error.message
  }
  return ""
}

const snapshotAtClose = (
  runtime: ProviderRuntime,
  slot: EnginePoolSlot | undefined,
  closedBridges: readonly string[],
): CloseInspection => ({
  toolBridgesSize: runtime.toolBridges.size,
  sessionCatalogsSize: runtime.sessionCatalogs.size,
  boundAuthEpoch: slot?.boundAuthEpoch ?? -1,
  boundEnvironmentEpoch: slot?.boundEnvironmentEpoch ?? -1,
  slotSessionCleared: slot?.session === undefined,
  driverIdle: isDriverIdleForAuthRecycle(runtime),
  activeStreamsSize: runtime.activeStreams.size,
  closedBridges: [...closedBridges],
  remainingBridges: [...runtime.mcpBridges.keys()].sort(),
})

describe("slot-eviction-ownership: Group 1 — last-slot non-idle contrast across auth, stale, and cancel-timeout", () => {
  test("auth route preserves unrelated MCP bridges when last slot evicts while non-idle, then closes remaining bridges when idle", async () => {
    const closedBridges: string[] = []
    const snapshots = new Map<number, CloseInspection>()
    const harness = createEvictionHarness({
      onSessionClose: (record, runtime, slot) => {
        snapshots.set(record.index, snapshotAtClose(runtime, slot, closedBridges))
      },
    })

    expect(streamErrorMessage(await harness.runTurn("ses_auth", "turn 1"))).toBe("")
    const slot = harness.runtime.enginePool.peekSlot(undefined)!
    const fid1 = harness.foreignIdFor(undefined, "ses_auth")
    expect(harness.runtime.toolBridges.hasFor(slot.accountKey, fid1)).toBe(true)
    expect(harness.runtime.sessionCatalogs.hasFor(slot.accountKey, fid1)).toBe(true)

    installTrackedBridge(harness.runtime, "ses_auth", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_auth`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_unrelated_auth", closedBridges)

    // Keep driver non-idle via pending permission bridge while sole slot itself is idle.
    harness.setPermissionPending(true)
    expect(harness.driver.isIdle()).toBe(false)

    await harness.observeAuthEpoch(2)
    const snap1 = snapshots.get(1)
    expect(snap1).toBeDefined()
    expect(snap1?.slotSessionCleared).toBe(true)
    expect(snap1?.driverIdle).toBe(false)
    expect(snap1?.toolBridgesSize).toBe(0)
    expect(snap1?.sessionCatalogsSize).toBe(0)
    expect(snap1?.boundAuthEpoch).toBe(2)
    expect(snap1?.boundEnvironmentEpoch).toBe(0)
    expect(snap1?.closedBridges).toEqual(["ses_auth", `${PENDING_SWITCH_PREFIX}ses_auth`])
    expect(snap1?.remainingBridges).toEqual(["ses_unrelated_auth"])
    expect(harness.opened[0]?.closeCount).toBe(1)
    expect(harness.runtime.mcpBridges.has("ses_unrelated_auth")).toBe(true)

    expect(streamErrorMessage(await harness.runTurn("ses_auth_env", "turn 1"))).toBe("")
    installTrackedBridge(harness.runtime, "ses_auth_env", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_auth_env`, closedBridges)
    await harness.refreshEnvironment()
    const snap2 = snapshots.get(2)
    expect(snap2?.boundAuthEpoch).toBe(2)
    expect(snap2?.boundEnvironmentEpoch).toBe(1)
    expect(snap2?.remainingBridges).toEqual(["ses_unrelated_auth"])
    expect(harness.runtime.mcpBridges.has("ses_unrelated_auth")).toBe(true)

    expect(streamErrorMessage(await harness.runTurn("ses_auth_idle", "turn 1"))).toBe("")
    installTrackedBridge(harness.runtime, "ses_auth_idle", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_auth_idle`, closedBridges)
    harness.setPermissionPending(false)
    expect(harness.driver.isIdle()).toBe(true)

    await harness.observeAuthEpoch(3)
    const snap3 = snapshots.get(3)
    expect(snap3?.driverIdle).toBe(true)
    expect(snap3?.boundAuthEpoch).toBe(3)
    expect(snap3?.boundEnvironmentEpoch).toBe(1)
    expect(snap3?.remainingBridges).toEqual([])
    expect(closedBridges).toContain("ses_unrelated_auth")
    expect(harness.runtime.mcpBridges.size).toBe(0)
  })

  test("stale route in ensureSession cleans own bridges/catalogs and updates epochs before close while preserving unrelated bridges", async () => {
    const closedBridges: string[] = []
    let closeSnap: CloseInspection | undefined
    const harness = createEvictionHarness({
      onSessionClose: (record, runtime, slot) => {
        if (record.index === 1) closeSnap = snapshotAtClose(runtime, slot, closedBridges)
      },
    })

    expect(streamErrorMessage(await harness.runTurn("ses_stale", "turn 1"))).toBe("")
    const slot = harness.runtime.enginePool.peekSlot(undefined)!
    const fid1 = harness.foreignIdFor(undefined, "ses_stale")
    expect(harness.runtime.toolBridges.hasFor(slot.accountKey, fid1)).toBe(true)
    expect(harness.runtime.sessionCatalogs.hasFor(slot.accountKey, fid1)).toBe(true)

    installTrackedBridge(harness.runtime, "ses_stale", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_stale`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_unrelated_stale", closedBridges)

    // Advance stored authEpoch without calling observeAuthEpoch so a new turn triggers ensureSession stale eviction.
    harness.store.rows.set("auth-state/devin", authStateDoc(undefined, 4))

    expect(streamErrorMessage(await harness.runTurn("ses_stale_next", "turn after epoch advance"))).toBe("")
    expect(harness.opened).toHaveLength(2)
    expect(harness.opened[0]?.closeCount).toBe(1)
    expect(harness.opened[1]?.closeCount).toBe(0)

    expect(closeSnap).toBeDefined()
    expect(closeSnap?.slotSessionCleared).toBe(true)
    expect(closeSnap?.driverIdle).toBe(false)
    expect(closeSnap?.activeStreamsSize).toBeGreaterThanOrEqual(1)
    expect(closeSnap?.toolBridgesSize).toBe(0)
    expect(closeSnap?.sessionCatalogsSize).toBe(0)
    expect(closeSnap?.boundAuthEpoch).toBe(4)
    expect(closeSnap?.boundEnvironmentEpoch).toBe(0)
    expect(closeSnap?.closedBridges).toEqual(["ses_stale", `${PENDING_SWITCH_PREFIX}ses_stale`])
    expect(closeSnap?.remainingBridges).toEqual(["ses_unrelated_stale"])
    expect(harness.runtime.mcpBridges.has("ses_unrelated_stale")).toBe(true)
  })

  test("cancel-timeout route unconditionally closes all remaining MCP bridges on last slot even while activeStreams keeps driver non-idle", async () => {
    setTempEnv("HMOC_CANCEL_SETTLE_MS", "40")
    const closedBridges: string[] = []
    let closeSnap: CloseInspection | undefined
    const harness = createEvictionHarness({
      onSessionClose: (record, runtime, slot) => {
        if (record.index === 1) closeSnap = snapshotAtClose(runtime, slot, closedBridges)
      },
    })

    expect(streamErrorMessage(await harness.runTurn("ses_cancel_solo", "turn 1"))).toBe("")
    const fid1 = harness.foreignIdFor(undefined, "ses_cancel_solo")

    const entered = harness.holdForeignPrompt(fid1)
    const { reader } = await harness.openTurnStream("ses_cancel_solo", "hung turn 2")
    await entered

    installTrackedBridge(harness.runtime, "ses_cancel_solo", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_cancel_solo`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_unrelated_cancel", closedBridges)

    // Advance both epochs while slot is busy so cancel-timeout must stamp them before close.
    await harness.observeAuthEpoch(5)
    await harness.refreshEnvironment()
    expect(harness.opened[0]?.closeCount).toBe(0)

    await reader.cancel()
    harness.releaseForeignPrompt(fid1)

    expect(harness.opened[0]?.closeCount).toBe(1)
    expect(harness.journals.some((entry) => entry["event"] === "session-cancel-timeout")).toBe(true)
    expect(closeSnap).toBeDefined()
    expect(closeSnap?.slotSessionCleared).toBe(true)
    expect(closeSnap?.activeStreamsSize).toBeGreaterThanOrEqual(1)
    expect(closeSnap?.driverIdle).toBe(false)
    expect(closeSnap?.toolBridgesSize).toBe(0)
    expect(closeSnap?.sessionCatalogsSize).toBe(0)
    expect(closeSnap?.boundAuthEpoch).toBe(5)
    expect(closeSnap?.boundEnvironmentEpoch).toBe(1)
    expect(closeSnap?.remainingBridges).toEqual([])
    expect(closeSnap?.closedBridges).toEqual([
      "ses_cancel_solo",
      `${PENDING_SWITCH_PREFIX}ses_cancel_solo`,
      "ses_unrelated_cancel",
    ])
    expect(harness.runtime.mcpBridges.size).toBe(0)
  })
})

describe("slot-eviction-ownership: Group 2 — multi-account sibling slot isolation across all three routes", () => {
  test("auth route evicts idle slot A while leaving busy sibling slot B session, catalogs, toolBridges, and MCP bridges intact", async () => {
    const closedBridges: string[] = []
    const harness = createEvictionHarness()

    harness.store.rows.set("auth-state/devin", authStateDoc("acct-a", 1))
    expect(streamErrorMessage(await harness.runTurn("ses_a", "boot A"))).toBe("")
    harness.store.rows.set("auth-state/devin", authStateDoc("acct-b", 1))
    expect(streamErrorMessage(await harness.runTurn("ses_b", "boot B"))).toBe("")

    const slotA = harness.runtime.enginePool.peekSlot("acct-a")!
    const slotB = harness.runtime.enginePool.peekSlot("acct-b")!
    const fidA = harness.foreignIdFor("acct-a", "ses_a")
    const fidB = harness.foreignIdFor("acct-b", "ses_b")
    expect(harness.runtime.enginePool.liveSlots()).toHaveLength(2)

    const enteredB = harness.holdForeignPrompt(fidB)
    const { reader: readerB } = await harness.openTurnStream("ses_b", "turn 2 B")
    await enteredB

    installTrackedBridge(harness.runtime, "ses_a", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_a`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_b", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_b`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_unrelated_multi", closedBridges)

    await harness.observeAuthEpoch(2)

    expect(harness.opened[0]?.closeCount).toBe(1)
    expect(harness.opened[1]?.closeCount).toBe(0)
    expect(slotA.session).toBeUndefined()
    expect(slotB.session?.alive).toBe(true)
    expect(harness.runtime.toolBridges.hasFor(slotA.accountKey, fidA)).toBe(false)
    expect(harness.runtime.sessionCatalogs.hasFor(slotA.accountKey, fidA)).toBe(false)
    expect(harness.runtime.toolBridges.hasFor(slotB.accountKey, fidB)).toBe(true)
    expect(harness.runtime.sessionCatalogs.hasFor(slotB.accountKey, fidB)).toBe(true)
    expect(closedBridges).toEqual(["ses_a", `${PENDING_SWITCH_PREFIX}ses_a`])
    expect(harness.runtime.mcpBridges.has("ses_b")).toBe(true)
    expect(harness.runtime.mcpBridges.has(`${PENDING_SWITCH_PREFIX}ses_b`)).toBe(true)
    expect(harness.runtime.mcpBridges.has("ses_unrelated_multi")).toBe(true)

    harness.releaseForeignPrompt(fidB)
    for (;;) {
      const { done } = await readerB.read()
      if (done) break
    }
  })

  test("stale route (pinned-artifact mismatch on slot A) evicts only slot A while leaving idle sibling slot B untouched", async () => {
    const closedBridges: string[] = []
    const artifactV1: ArtifactIdentity = {
      path: "/fake/devin-v1",
      realpath: "/fake/devin-v1",
      sha256: "1".repeat(64),
      dependencies: [],
    }
    const harness = createEvictionHarness({
      provenanceForOpen: (index, accountId) =>
        index === 1 && accountId === "acct-a"
          ? { path: artifactV1.path, version: "3000.17.27", identity: artifactV1 }
          : undefined,
    })

    // Pre-seed a pinned binding on acct-a so continuing it pins slot A to artifactV1.
    harness.store.rows.set("auth-state/devin", authStateDoc("acct-a", 1))
    harness.store.rows.set(`${ROOT_BINDING_PREFIX}ses_a_pinned`, {
      kind: "owned-trajectory",
      version: 1,
      harness: "devin",
      childSessionID: "ses_a_pinned",
      foreignSessionID: "for_acct-a_pinned",
      turn: 1,
      phase: "acknowledged",
      digest: "d-pinned-1",
      foreignAck: { turn: 1, stopReason: "end_turn" },
      consumedInputs: ["msg_p1"],
      creationAdmission: "admitted",
      accountId: "acct-a",
      harnessPolicy: { harness: "devin", acpBinary: artifactV1, version: "3000.17.27" },
      creationCatalog: {
        source: "session/new",
        observedAt: "2026-12-22T00:00:00.000Z",
        model: "swe-2-high",
        choices: { model: ["swe-2-high"] },
      },
    } satisfies OwnedTrajectoryBinding)

    expect(
      streamErrorMessage(
        await harness.runTurn("ses_a_pinned", "pinned turn 2", {
          messages: [userMsg("pinned turn 1"), userMsg("pinned turn 2")],
          customIds: ["msg_p1", "msg_p2"],
        }),
      ),
    ).toBe("")

    harness.store.rows.set("auth-state/devin", authStateDoc("acct-b", 1))
    expect(streamErrorMessage(await harness.runTurn("ses_b", "boot B"))).toBe("")

    const slotA = harness.runtime.enginePool.peekSlot("acct-a")!
    const slotB = harness.runtime.enginePool.peekSlot("acct-b")!
    const fidA = harness.foreignIdFor("acct-a", "ses_a_pinned")
    const fidB = harness.foreignIdFor("acct-b", "ses_b")
    expect(slotA.sessionPinnedArtifact).toEqual(artifactV1)
    expect(harness.runtime.enginePool.liveSlots()).toHaveLength(2)

    installTrackedBridge(harness.runtime, "ses_a_pinned", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_a_pinned`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_b", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_b`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_unrelated_stale_multi", closedBridges)

    harness.store.rows.set("auth-state/devin", authStateDoc("acct-a", 1))
    expect(streamErrorMessage(await harness.runTurn("ses_a_fresh", "unpinned turn"))).toBe("")

    expect(harness.opened).toHaveLength(3)
    expect(harness.opened[0]?.closeCount).toBe(1)
    expect(harness.opened[1]?.closeCount).toBe(0)
    expect(harness.opened[2]?.closeCount).toBe(0)
    expect(slotB.session?.alive).toBe(true)
    expect(harness.runtime.toolBridges.hasFor(slotA.accountKey, fidA)).toBe(false)
    expect(harness.runtime.sessionCatalogs.hasFor(slotA.accountKey, fidA)).toBe(false)
    expect(harness.runtime.toolBridges.hasFor(slotB.accountKey, fidB)).toBe(true)
    expect(harness.runtime.sessionCatalogs.hasFor(slotB.accountKey, fidB)).toBe(true)
    expect(closedBridges).toEqual(["ses_a_pinned", `${PENDING_SWITCH_PREFIX}ses_a_pinned`])
    expect(harness.runtime.mcpBridges.has("ses_b")).toBe(true)
    expect(harness.runtime.mcpBridges.has(`${PENDING_SWITCH_PREFIX}ses_b`)).toBe(true)
    expect(harness.runtime.mcpBridges.has("ses_unrelated_stale_multi")).toBe(true)
  })

  test("cancel-timeout route evicts only timed-out slot A while keeping sibling slot B session, catalogs, toolBridges, and MCP bridges alive", async () => {
    setTempEnv("HMOC_CANCEL_SETTLE_MS", "40")
    const closedBridges: string[] = []
    const harness = createEvictionHarness()

    harness.store.rows.set("auth-state/devin", authStateDoc("acct-a", 1))
    expect(streamErrorMessage(await harness.runTurn("ses_a_cancel", "boot A"))).toBe("")
    harness.store.rows.set("auth-state/devin", authStateDoc("acct-b", 1))
    expect(streamErrorMessage(await harness.runTurn("ses_b_alive", "boot B"))).toBe("")

    const slotA = harness.runtime.enginePool.peekSlot("acct-a")!
    const slotB = harness.runtime.enginePool.peekSlot("acct-b")!
    const fidA = harness.foreignIdFor("acct-a", "ses_a_cancel")
    const fidB = harness.foreignIdFor("acct-b", "ses_b_alive")

    harness.store.rows.set("auth-state/devin", authStateDoc("acct-a", 1))
    const enteredA = harness.holdForeignPrompt(fidA)
    const { reader: readerA } = await harness.openTurnStream("ses_a_cancel", "hung turn A")
    await enteredA

    installTrackedBridge(harness.runtime, "ses_a_cancel", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_a_cancel`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_b_alive", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_b_alive`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_unrelated_cancel_multi", closedBridges)

    await readerA.cancel()
    harness.releaseForeignPrompt(fidA)

    expect(harness.opened[0]?.closeCount).toBe(1)
    expect(harness.opened[1]?.closeCount).toBe(0)
    expect(slotA.session).toBeUndefined()
    expect(slotB.session?.alive).toBe(true)
    expect(harness.runtime.toolBridges.hasFor(slotA.accountKey, fidA)).toBe(false)
    expect(harness.runtime.sessionCatalogs.hasFor(slotA.accountKey, fidA)).toBe(false)
    expect(harness.runtime.toolBridges.hasFor(slotB.accountKey, fidB)).toBe(true)
    expect(harness.runtime.sessionCatalogs.hasFor(slotB.accountKey, fidB)).toBe(true)
    expect(closedBridges).toEqual(["ses_a_cancel", `${PENDING_SWITCH_PREFIX}ses_a_cancel`])
    expect(harness.runtime.mcpBridges.has("ses_b_alive")).toBe(true)
    expect(harness.runtime.mcpBridges.has(`${PENDING_SWITCH_PREFIX}ses_b_alive`)).toBe(true)
    expect(harness.runtime.mcpBridges.has("ses_unrelated_cancel_multi")).toBe(true)
  })
})

describe("slot-eviction-ownership: Group 3 — same-slot healthy sibling isolation on cancel-timeout", () => {
  test("child 1 cancel-timeout isolates only child 1 and leaves shared slot and active sibling child 2 bridge alive", async () => {
    setTempEnv("HMOC_CANCEL_SETTLE_MS", "40")
    const closedBridges: string[] = []
    const harness = createEvictionHarness()

    expect(streamErrorMessage(await harness.runTurn("ses_sib_1", "boot 1"))).toBe("")
    expect(streamErrorMessage(await harness.runTurn("ses_sib_2", "boot 2"))).toBe("")
    expect(harness.opened).toHaveLength(1)

    const slot = harness.runtime.enginePool.peekSlot(undefined)!
    const fid1 = harness.foreignIdFor(undefined, "ses_sib_1")
    const fid2 = harness.foreignIdFor(undefined, "ses_sib_2")

    const entered2 = harness.holdForeignPrompt(fid2)
    const { reader: reader2 } = await harness.openTurnStream("ses_sib_2", "healthy turn 2")
    await entered2

    const entered1 = harness.holdForeignPrompt(fid1)
    const { reader: reader1 } = await harness.openTurnStream("ses_sib_1", "stalled turn 2")
    await entered1

    installTrackedBridge(harness.runtime, "ses_sib_1", closedBridges)
    installTrackedBridge(harness.runtime, `${PENDING_SWITCH_PREFIX}ses_sib_1`, closedBridges)
    installTrackedBridge(harness.runtime, "ses_sib_2", closedBridges)

    await reader1.cancel()
    harness.releaseForeignPrompt(fid1)

    expect(harness.opened[0]?.closeCount).toBe(0)
    expect(slot.session?.alive).toBe(true)
    expect(slot.pendingAuthRecycle).toBe(true)
    expect(
      harness.journals.some(
        (entry) =>
          entry["event"] === "session-cancel-timeout-isolated" &&
          entry["session"] === "ses_sib_1" &&
          entry["foreignSession"] === fid1 &&
          entry["deferredSlotRecycle"] === true,
      ),
    ).toBe(true)
    expect(closedBridges).toEqual(["ses_sib_1", `${PENDING_SWITCH_PREFIX}ses_sib_1`])
    expect(harness.runtime.toolBridges.hasFor(slot.accountKey, fid1)).toBe(false)
    expect(harness.runtime.sessionCatalogs.hasFor(slot.accountKey, fid1)).toBe(false)
    expect(harness.runtime.toolBridges.hasFor(slot.accountKey, fid2)).toBe(true)
    expect(harness.runtime.sessionCatalogs.hasFor(slot.accountKey, fid2)).toBe(true)
    expect(harness.runtime.mcpBridges.has("ses_sib_2")).toBe(true)

    harness.releaseForeignPrompt(fid2)
    const parts2: LanguageModelV3StreamPart[] = []
    for (;;) {
      const { done, value } = await reader2.read()
      if (done) break
      parts2.push(value)
    }
    expect(streamErrorMessage(parts2)).toBe("")
    expect(harness.opened[0]?.closeCount).toBe(1)
  })
})

describe("slot-eviction-ownership: Group 4 — close ordering and close-error journaling across all three routes", () => {
  for (const route of ["auth", "stale", "cancel-timeout"] as const) {
    test(`${route} route cleans state and updates epochs strictly before stale.close(), journals close-error on rejection, and allows replacement spawn`, async () => {
      if (route === "cancel-timeout") setTempEnv("HMOC_CANCEL_SETTLE_MS", "40")
      const trace: string[] = []
      const closedBridges: string[] = []
      let closeSnap: CloseInspection | undefined

      const harness = createEvictionHarness({
        onSessionClose: (record, runtime, slot) => {
          if (record.index !== 1) return
          trace.push("stale.close")
          closeSnap = snapshotAtClose(runtime, slot, closedBridges)
          return Promise.reject(new Error(`close-boom-${route}`))
        },
      })

      expect(streamErrorMessage(await harness.runTurn("ses_ord", "turn 1"))).toBe("")
      const fid1 = harness.foreignIdFor(undefined, "ses_ord")
      const installOrderBridges = (): void => {
        installTrackedBridge(harness.runtime, "ses_ord", closedBridges, () => trace.push("bridge:ses_ord"))
        installTrackedBridge(
          harness.runtime,
          `${PENDING_SWITCH_PREFIX}ses_ord`,
          closedBridges,
          () => trace.push(`bridge:${PENDING_SWITCH_PREFIX}ses_ord`),
        )
      }

      let expectedAuthEpoch = 0
      let expectedEnvEpoch = 0
      if (route === "auth") {
        installOrderBridges()
        expectedAuthEpoch = 3
        await harness.observeAuthEpoch(3)
        expect(streamErrorMessage(await harness.runTurn("ses_after_auth", "replacement turn"))).toBe("")
      } else if (route === "stale") {
        installOrderBridges()
        expectedAuthEpoch = 3
        harness.store.rows.set("auth-state/devin", authStateDoc(undefined, 3))
        expect(streamErrorMessage(await harness.runTurn("ses_after_stale", "replacement turn triggers stale eviction"))).toBe("")
      } else {
        const entered = harness.holdForeignPrompt(fid1)
        const { reader } = await harness.openTurnStream("ses_ord", "hung turn 2")
        await entered
        installOrderBridges()
        expectedAuthEpoch = 3
        expectedEnvEpoch = 1
        await harness.observeAuthEpoch(3)
        await harness.refreshEnvironment()
        await reader.cancel()
        harness.releaseForeignPrompt(fid1)
        expect(streamErrorMessage(await harness.runTurn("ses_after_cancel", "replacement turn"))).toBe("")
      }

      expect(harness.opened).toHaveLength(2)
      expect(harness.opened[0]?.closeCount).toBe(1)
      expect(harness.opened[1]?.closeCount).toBe(0)

      expect(closeSnap).toBeDefined()
      expect(closeSnap?.slotSessionCleared).toBe(true)
      expect(closeSnap?.toolBridgesSize).toBe(0)
      expect(closeSnap?.sessionCatalogsSize).toBe(0)
      expect(closeSnap?.boundAuthEpoch).toBe(expectedAuthEpoch)
      expect(closeSnap?.boundEnvironmentEpoch).toBe(expectedEnvEpoch)
      expect(trace).toEqual([
        "bridge:ses_ord",
        `bridge:${PENDING_SWITCH_PREFIX}ses_ord`,
        "stale.close",
      ])
      expect(
        harness.journals.some(
          (entry) => entry["event"] === "close-error" && entry["detail"] === `close-boom-${route}`,
        ),
      ).toBe(true)
    })
  }
})
