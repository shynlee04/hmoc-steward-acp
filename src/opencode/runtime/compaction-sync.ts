import type { SessionCompactionResult } from "@opencode/plugin/promise/session"
import type { SessionUpdate, UpdateMeta } from "../../acp"
import { currentSettingsView, isOwnedTrajectoryBinding } from "../../core/native-binding"
import { asPlainRecord, isPlainRecord } from "../../protocol/plain-record"
import type { CanonicalHarnessSession, NativeDelegationDriver, OwnedTrajectoryBinding } from "../provider-types"
import { cleanPersistedOwnedBinding, PENDING_SWITCH_PREFIX, readSessionBindingDocument } from "./binding-format"
import { persistBinding, readBindingKey, readSessionBinding, StorageDurabilityUncertainError } from "./binding-storage"
import { abortSettleWaitMs, raceBoundedInterruptible, sessionCancelSettleMs } from "./cancel-deadline"
import {
  awaitRaceTimeout,
  buildCompactionSyncedResult,
  decodeCompactionChunkText,
  decodeCompactionSummary,
  isCompactionSettlementObserved,
} from "./compaction-codec"
import { createCompactionToolTracker, hasPositiveNativeCompactionCapability } from "./compaction-verdict"
import { journal } from "./journal"
import { cancelSessionMcpBridgeInFlight } from "./mcp-bridge-session"
import { accountKeyOf, mapGet, mapHas } from "./runtime-account-maps"
import { normalizeSteerSelection } from "./session-ownership"
import { type CompactionWaiter, type ProviderRuntime, runtimeForDriver } from "./state"
import { decodeUsageCost, projectTurnUsage, type TurnUsageCost } from "./turn-stream-usage"

export const COMPACTION_SYNC_TIMEOUT_MS = 30_000
const POST_COMPACT_USAGE_GRACE_MS = 150

export type ForeignCompactionCapability =
  | { readonly kind: "acp-native" }
  | { readonly kind: "slash-command"; readonly command: string }
  | { readonly kind: "none" }

export type CompactionSyncResult =
  | { readonly kind: "synced"; readonly result: SessionCompactionResult }
  | { readonly kind: "fallback"; readonly reason: string }

type CompactCapableClient = CanonicalHarnessSession["client"] & { readonly compactSession?: (sessionId: string, signal?: AbortSignal) => Promise<unknown> }

const slotForAccount = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  accountId: string | undefined,
  scoped = accountId !== undefined,
) => {
  const direct = runtime.enginePool.slotForForeign(foreignSessionID, scoped ? accountKeyOf(accountId) : undefined)
  if (direct !== undefined && direct.accountId === accountId) return direct
  return runtime.enginePool.peekSlot(accountId)
}

export const detectForeignCompactionCapability = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  persistedSupportsCompact?: boolean,
  persistedCompactKind?: "acp-native" | "slash-command",
  accountId?: string,
  scoped = accountId !== undefined,
): ForeignCompactionCapability => {
  const slotSession = slotForAccount(runtime, foreignSessionID, accountId, scoped)?.session
  const client: CompactCapableClient | undefined = slotSession?.client
  const nativeAdvertised = hasPositiveNativeCompactionCapability(slotSession?.capabilities?.initialized?.agentCapabilities)
  if (nativeAdvertised && typeof client?.compactSession === "function") return { kind: "acp-native" }
  if (mapHas(runtime.foreignCommands, foreignSessionID, accountId, scoped)) {
    const compact = (mapGet(runtime.foreignCommands, foreignSessionID, accountId, scoped) ?? []).find(
      (cmd) => cmd.name.replace(/^\/+/, "").toLowerCase() === "compact",
    )
    return compact !== undefined
      ? { kind: "slash-command", command: compact.name.startsWith("/") ? compact.name : `/${compact.name}` }
      : { kind: "none" }
  }
  if (nativeAdvertised) return { kind: "none" }
  if (persistedSupportsCompact === true && persistedCompactKind !== "acp-native") {
    return { kind: "slash-command", command: "/compact" }
  }
  return { kind: "none" }
}

const dispatchForeignCompaction = async (
  client: CompactCapableClient,
  foreignSessionID: string,
  capability: Exclude<ForeignCompactionCapability, { readonly kind: "none" }>,
  signal: AbortSignal,
): Promise<unknown> => {
  if (capability.kind === "acp-native") return client.compactSession!(foreignSessionID, signal)
  await client.prompt({ sessionId: foreignSessionID, prompt: [{ type: "text", text: capability.command }] }, signal)
  return client.settleTurn(foreignSessionID)
}

const dispatchAndAwaitCompaction = async (input: {
  readonly runtime: ProviderRuntime
  readonly session: CanonicalHarnessSession
  readonly foreignSessionID: string
  readonly accountId?: string
  readonly capability: Exclude<ForeignCompactionCapability, { readonly kind: "none" }>
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}): Promise<
  | { readonly ok: true; readonly summary: string; readonly usage?: { readonly update: SessionUpdate; readonly meta: UpdateMeta } }
  | { readonly ok: false; readonly reason: string }
> => {
  const { runtime, session, foreignSessionID, accountId, capability, timeoutMs } = input
  const chunks: string[] = []
  const agentChunks: string[] = []
  let activeId: string | undefined
  let finalSummary: string | undefined
  let failedReason: string | undefined
  let done = false
  let postUsage: { readonly update: SessionUpdate; readonly meta: UpdateMeta } | undefined
  let resolveDone!: () => void
  const donePromise = new Promise<void>((resolve) => { resolveDone = resolve })
  let resolveUsage!: () => void
  const usagePromise = new Promise<void>((resolve) => { resolveUsage = resolve })

  const matchId = (id: unknown): boolean => {
    if (typeof id !== "string") return true
    if (activeId === undefined) { activeId = id; return true }
    return id === activeId
  }
  const toolTracker = createCompactionToolTracker()
  const waiter: CompactionWaiter = {
    startedAt: Date.now(),
    onSummaryChunk: (update) => {
      if (!matchId(update.compactionId)) return
      const chunkText = decodeCompactionChunkText(update)
      if (chunkText !== "") chunks.push(chunkText)
    },
    onMessageChunk: (update, meta) => {
      if (meta.subagentParent !== undefined) return
      if (typeof update.content?.text === "string" && update.content.text !== "") agentChunks.push(update.content.text)
    },
    onToolUpdate: (update, meta) => {
      toolTracker.onToolUpdate(update, meta)
    },
    onCompactionUpdate: (update) => {
      if (!matchId(update.compactionId)) return
      if (typeof update.error === "string" && update.error !== "") {
        failedReason = update.error; done = true; resolveDone(); return
      }
      if (update.status === "error" || update.status === "failed" || update.status === "cancelled") {
        failedReason = `foreign compaction ${update.status}`; done = true; resolveDone(); return
      }
      const decodedSummary = decodeCompactionSummary(update)
      if (decodedSummary !== "") finalSummary = decodedSummary
      if (update.status === "completed") { done = true; resolveDone() }
    },
    onUsageUpdate: (update, meta) => {
      if (meta.subagentParent !== undefined) return
      postUsage = { update, meta }
      resolveUsage()
    },
  }

  runtime.compactionWaiters.setFor(accountId, foreignSessionID, waiter)
  const controller = new AbortController()
  const onExternalAbort = (): void => {
    controller.abort(input.signal?.reason)
  }
  if (input.signal?.aborted) onExternalAbort()
  else input.signal?.addEventListener("abort", onExternalAbort, { once: true })
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error("foreign compaction timed out"))
      resolve("timeout")
    }, timeoutMs)
  })
  let onControllerAbort: (() => void) | undefined
  const abortPromise = new Promise<{ readonly kind: "aborted" }>((resolve) => {
    if (controller.signal.aborted && !timedOut) {
      resolve({ kind: "aborted" })
      return
    }
    onControllerAbort = () => {
      if (!timedOut) resolve({ kind: "aborted" })
    }
    controller.signal.addEventListener("abort", onControllerAbort, { once: true })
  })
  try {
    let rpcPromise: Promise<unknown> | undefined
    const cancelOrSettleCompaction = async (): Promise<void> => {
      if (capability.kind === "slash-command") {
        await session.client.cancelSession(foreignSessionID).catch(() => { })
      }
      if (rpcPromise !== undefined) await awaitRaceTimeout(rpcPromise.catch(() => { }), 250)
    }
    if (controller.signal.aborted) {
      return { ok: false, reason: timedOut ? "compaction-timeout" : "compaction-cancelled" }
    }
    rpcPromise = dispatchForeignCompaction(session.client, foreignSessionID, capability, controller.signal)
    void rpcPromise.catch(() => { })
    const outcome = await Promise.race([
      rpcPromise.then((value) => ({ kind: "rpc" as const, value })),
      donePromise.then(() => ({ kind: "done" as const })),
      timeoutPromise.then(() => ({ kind: "timeout" as const })),
      abortPromise,
    ])
    if (outcome.kind === "timeout" || (outcome.kind === "aborted" && timedOut)) {
      await cancelOrSettleCompaction()
      return { ok: false, reason: "compaction-timeout" }
    }
    if (outcome.kind === "aborted") {
      await cancelOrSettleCompaction()
      return { ok: false, reason: "compaction-cancelled" }
    }
    if (failedReason !== undefined) return { ok: false, reason: failedReason }
    let settledText: string | undefined
    let rpcSettled = false
    let rpcValue: unknown
    const absorbRpcPayload = (value: unknown): void => {
      rpcSettled = true
      rpcValue = value
      if (!isPlainRecord(value)) return
      const decoded = decodeCompactionSummary(value)
      if (decoded !== "" && finalSummary === undefined) {
        finalSummary = decoded
      }
      const observation = asPlainRecord(value["observation"])
      if (observation !== undefined && typeof observation["text"] === "string") {
        const trimmed = observation["text"].trim()
        if (trimmed !== "") settledText = trimmed
      }
    }
    if (outcome.kind === "rpc") {
      absorbRpcPayload(outcome.value)
    }
    if (outcome.kind === "done") {
      const settleRace = await Promise.race([
        rpcPromise.then(
          (value) => ({ kind: "settled" as const, value }),
          (error: unknown) => ({ kind: "rejected" as const, error }),
        ),
        timeoutPromise.then(() => ({ kind: "timeout" as const })),
        abortPromise,
      ])
      if (settleRace.kind === "timeout") {
        await cancelOrSettleCompaction()
        return { ok: false, reason: "compaction-timeout" }
      }
      if (settleRace.kind === "aborted") {
        await cancelOrSettleCompaction()
        return { ok: false, reason: timedOut ? "compaction-timeout" : "compaction-cancelled" }
      }
      if (settleRace.kind === "rejected") {
        if (controller.signal.aborted) {
          await cancelOrSettleCompaction()
          return { ok: false, reason: timedOut ? "compaction-timeout" : "compaction-cancelled" }
        }
        return { ok: false, reason: settleRace.error instanceof Error ? settleRace.error.message : String(settleRace.error) }
      }
      absorbRpcPayload(settleRace.value)
    } else if (!done && finalSummary === undefined && chunks.length === 0 && settledText === undefined && agentChunks.length === 0) {
      await awaitRaceTimeout(donePromise, POST_COMPACT_USAGE_GRACE_MS)
      if (failedReason !== undefined) return { ok: false, reason: failedReason }
    }
    if (postUsage === undefined) await awaitRaceTimeout(usagePromise, POST_COMPACT_USAGE_GRACE_MS)
    if (controller.signal.aborted) {
      return { ok: false, reason: timedOut ? "compaction-timeout" : "compaction-cancelled" }
    }
    const toolVerdict = toolTracker.verdict()
    if (!toolVerdict.ok) return { ok: false, reason: toolVerdict.reason }
    const slashFallback = capability.kind === "slash-command"
      ? (settledText !== undefined && settledText !== "" ? settledText : agentChunks.join(""))
      : ""
    const summary = (finalSummary ?? (chunks.length > 0 ? chunks.join("") : slashFallback)).trim()
    if (summary === "") return { ok: false, reason: "empty-compaction-summary" }
    if (!isCompactionSettlementObserved(capability.kind, rpcSettled, rpcValue, done, summary)) {
      return { ok: false, reason: "compaction-unsettled" }
    }
    return { ok: true, summary, ...(postUsage === undefined ? {} : { usage: postUsage }) }
  } catch (error) {
    if (controller.signal.aborted) {
      return { ok: false, reason: timedOut ? "compaction-timeout" : "compaction-cancelled" }
    }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  } finally {
    input.signal?.removeEventListener("abort", onExternalAbort)
    if (onControllerAbort !== undefined) controller.signal.removeEventListener("abort", onControllerAbort)
    if (timer !== undefined) clearTimeout(timer)
    if (runtime.compactionWaiters.getFor(accountId, foreignSessionID) === waiter) runtime.compactionWaiters.deleteFor(accountId, foreignSessionID)
  }
}

export const runSyncedCompaction = async (
  driver: NativeDelegationDriver | undefined,
  input: {
    readonly sessionID: string
    readonly pendingInputs: readonly { readonly id: string; readonly text: string }[]
    readonly timeoutMs?: number
  },
): Promise<CompactionSyncResult> => {
  const runtime = driver === undefined ? undefined : runtimeForDriver(driver)
  if (runtime === undefined) return { kind: "fallback", reason: "no-runtime" }
  if (runtime.parkedFlights.isParkedOrCollecting(input.sessionID)) {
    runtime.parkedFlights.beginCancel(input.sessionID, "compacted", sessionCancelSettleMs())
    cancelSessionMcpBridgeInFlight(runtime, `${PENDING_SWITCH_PREFIX}${input.sessionID}`, input.sessionID)
    for (const turn of runtime.activeForeignTurns.values()) {
      if (turn.nativeSessionID === input.sessionID) {
        await Promise.resolve(turn.cancelTurn?.(undefined)).catch(() => {})
      }
    }
    const settle = runtime.settlingTurns.get(input.sessionID)
    if (settle !== undefined) {
      await raceBoundedInterruptible(settle, abortSettleWaitMs())
    }
    return { kind: "fallback", reason: "busy" }
  }
  let readResult: Awaited<ReturnType<typeof readSessionBinding>>
  try { readResult = await readSessionBinding(runtime, input.sessionID) } catch (error) {
    if (error instanceof StorageDurabilityUncertainError) return { kind: "fallback", reason: "storage-durability-uncertain" }
    throw error
  }
  const { read, key } = readResult
  if (read.kind !== "ok") return { kind: "fallback", reason: `binding-${read.kind}` }
  if (!isOwnedTrajectoryBinding(read.binding) || read.binding.harness !== runtime.options.profile.id) {
    return { kind: "fallback", reason: "not-owned-trajectory" }
  }
  const bound: OwnedTrajectoryBinding = read.binding
  const foreignSessionID = bound.foreignSessionID
  const accountId = bound.accountId
  const slot = slotForAccount(runtime, foreignSessionID, accountId, true)
  const session = slot?.session
  if (slot === undefined || session === undefined || !session.alive) return { kind: "fallback", reason: "unattached" }
  if (!runtime.isForeignAttached(accountId, foreignSessionID, true) || runtime.foreignToChild.getFor(accountId, foreignSessionID) !== input.sessionID) {
    return { kind: "fallback", reason: "foreign-session-unattached" }
  }
  const isBusy = () =>
    runtime.inFlight.has(input.sessionID) ||
    runtime.settlingTurns.has(input.sessionID) ||
    runtime.parkedFlights.isActiveFor(input.sessionID) ||
    runtime.activeForeignTurns.hasFor(accountId, foreignSessionID)
  // Claim turn, settlement, foreign-turn, and compaction slots synchronously before the first await.
  if (isBusy() || runtime.compactionLocks.hasFor(accountId, foreignSessionID)) return { kind: "fallback", reason: "busy" }
  if (bound.phase !== "acknowledged") {
    return { kind: "fallback", reason: `binding-phase-${bound.phase}` }
  }
  let pendingSwitchRaw: unknown
  try {
    pendingSwitchRaw = await readBindingKey(runtime, `${PENDING_SWITCH_PREFIX}${input.sessionID}`)
  } catch (error) {
    const reason = error instanceof StorageDurabilityUncertainError ? "storage-durability-uncertain" : "pending-switch-read-failed"
    journal(runtime, { event: "compaction-sync-fallback", session: input.sessionID, foreignSession: foreignSessionID, reason, message: error instanceof Error ? error.message : String(error) })
    return { kind: "fallback", reason }
  }
  if (pendingSwitchRaw !== undefined) {
    const pendingSwitch = readSessionBindingDocument(pendingSwitchRaw)
    if (
      pendingSwitch.kind === "corrupt" ||
      (pendingSwitch.kind === "ok" &&
        (pendingSwitch.binding.phase === "sent" || pendingSwitch.binding.phase === "accepted" ||
          (pendingSwitch.binding.phase === "acknowledged" && pendingSwitch.binding.foreignSessionID !== foreignSessionID)))
    ) {
      return { kind: "fallback", reason: "pending-switch-unresolved" }
    }
  }
  const capability = detectForeignCompactionCapability(runtime, foreignSessionID, bound.supportsCompact, bound.compactKind, accountId, true)
  if (capability.kind === "none") return { kind: "fallback", reason: "unsupported" }
  if (!runtime.isForeignAttached(accountId, foreignSessionID, true) || runtime.foreignToChild.getFor(accountId, foreignSessionID) !== input.sessionID) {
    return { kind: "fallback", reason: "foreign-session-unattached" }
  }
  if (isBusy() || runtime.compactionLocks.hasFor(accountId, foreignSessionID)) return { kind: "fallback", reason: "busy" }
  if (!session.alive || runtime.closeStarted) return { kind: "fallback", reason: "unattached" }

  let result: CompactionSyncResult = { kind: "fallback", reason: "unattached" }
  const compactionController = new AbortController()
  const compactionClaim = { phase: "compaction" as const, signal: compactionController.signal }
  const compactionTurnId = `compaction:${input.sessionID}:${++runtime.activeTurnSeq}`
  let resolveSettled!: () => void
  const settled = new Promise<void>((resolve) => { resolveSettled = resolve })
  let resolveLock!: () => void
  const lock = new Promise<void>((resolve) => { resolveLock = resolve })
  const modeAgent = runtime.actingAgents.get(input.sessionID) ?? bound.currentModeAgent ?? runtime.options.profile.internalAgent
  runtime.actingAgents.set(input.sessionID, modeAgent)
  const boundView = currentSettingsView(bound)
  const transportRef = boundView.currentTransportRef ?? boundView.creationTransportRef ?? boundView.creationApplied?.model ?? ""
  const leaseSelection = transportRef === "" ? undefined : normalizeSteerSelection(transportRef, runtime.options.profile.provider)
  runtime.inFlight.set(input.sessionID, compactionClaim)
  runtime.settlingTurns.set(input.sessionID, settled)
  runtime.compactionLocks.setFor(accountId, foreignSessionID, lock)
  runtime.activeForeignTurns.setFor(accountId, foreignSessionID, {
    nativeSessionID: input.sessionID,
    agent: modeAgent,
    cwd: runtime.options.cwd,
    turnId: compactionTurnId,
    signal: compactionController.signal,
    source: { type: "tool", messageID: compactionTurnId, id: compactionTurnId },
    settled,
    cancelTurn: async () => {
      compactionController.abort(new Error("foreign compaction cancelled"))
      if (capability.kind === "slash-command") {
        await session.client.cancelSession(foreignSessionID).catch(() => { })
      }
    },
  })
  runtime.ownershipRegistry.beginTurn({
    sessionID: input.sessionID,
    harness: runtime.options.profile.id,
    turnId: compactionTurnId,
    transportRef,
    modeAgent,
    startedAt: Date.now(),
    ...(leaseSelection === undefined ? {} : { selection: leaseSelection }),
  })
  const tracked = (async (): Promise<void> => {
    try {
      const dispatched = await dispatchAndAwaitCompaction({
        runtime,
        session,
        foreignSessionID,
        accountId,
        capability,
        timeoutMs: input.timeoutMs ?? COMPACTION_SYNC_TIMEOUT_MS,
        signal: compactionController.signal,
      })
      if (!dispatched.ok) {
        journal(runtime, { event: "compaction-sync-fallback", session: input.sessionID, foreignSession: foreignSessionID, reason: dispatched.reason })
        result = { kind: "fallback", reason: dispatched.reason }
        return
      }
      let persisted: OwnedTrajectoryBinding | undefined
      try {
        await persistBinding(runtime, key, (previous) => {
          if (previous.kind !== "ok" || !isOwnedTrajectoryBinding(previous.binding)) return undefined
          const current = previous.binding
          if (current.harness !== bound.harness || current.foreignSessionID !== foreignSessionID) return undefined
          const cleanBase = cleanPersistedOwnedBinding(current)
          const nextTurn = capability.kind === "slash-command" ? current.turn + 1 : current.turn
          const nextSentText = capability.kind === "slash-command" ? capability.command : current.sentText
          persisted = {
            ...cleanBase,
            supportsCompact: true,
            compactKind: capability.kind,
            turn: nextTurn,
            ...(nextSentText === undefined ? {} : { sentText: nextSentText }),
            ...(capability.kind === "slash-command" ? { phase: "acknowledged" as const } : {}),
            foreignAck: nextTurn > 0 ? { turn: nextTurn, stopReason: "compacted" } : current.foreignAck,
          }
          return persisted
        })
      } catch (error) {
        journal(runtime, {
          event: "compaction-sync-persist-failed",
          session: input.sessionID,
          foreignSession: foreignSessionID,
          message: error instanceof Error ? error.message : String(error),
        })
        result = { kind: "fallback", reason: "persist-failed" }
        return
      }
      if (persisted === undefined) {
        journal(runtime, {
          event: "compaction-sync-persist-failed",
          session: input.sessionID,
          foreignSession: foreignSessionID,
          reason: "binding-changed",
        })
        result = { kind: "fallback", reason: "persist-failed" }
        return
      }

      let contextLimit: number | undefined
      let tokens: SessionCompactionResult["tokens"]
      let cost: TurnUsageCost | undefined
      if (dispatched.usage !== undefined) {
        const { update, meta } = dispatched.usage
        const view = currentSettingsView(persisted)
        const write = runtime.switchSupport.recordUsageBound(update, { sent: view, childSessionID: input.sessionID }, {
          accountId: slot.accountId,
          boundAuthEpoch: slot.boundAuthEpoch,
          provenance: session.provenance,
        })
        if (write !== undefined) await write.catch(() => { })
        if (typeof update.size === "number" && Number.isSafeInteger(update.size) && update.size > 0) {
          contextLimit = update.size
        }
        const usage = projectTurnUsage(meta, undefined, update)
        cost = decodeUsageCost(usage.raw?.cost)
        const { inputTokens: inp, outputTokens: out } = usage
        if ([inp.noCache, inp.total, inp.cacheRead, inp.cacheWrite, out.total, out.text, out.reasoning].some((n) => n !== undefined)) {
          tokens = {
            input: inp.noCache ?? inp.total ?? 0,
            output: out.text ?? out.total ?? 0,
            reasoning: out.reasoning ?? 0,
            cache: { read: inp.cacheRead ?? 0, write: inp.cacheWrite ?? 0 },
          }
        }
      }
      journal(runtime, { event: "compaction-synced", session: input.sessionID, foreignSession: foreignSessionID, capability: capability.kind })
      result = {
        kind: "synced",
        result: buildCompactionSyncedResult({
          summary: dispatched.summary,
          harness: bound.harness,
          foreignSessionID,
          pendingInputs: input.pendingInputs,
          ...(contextLimit === undefined ? {} : { contextLimit }),
          ...(cost === undefined ? {} : { cost }),
          ...(tokens === undefined ? {} : { tokens }),
        }),
      }
    } finally {
      runtime.ownershipRegistry.endTurn(input.sessionID, runtime.options.profile.id, compactionTurnId)
      if (runtime.activeForeignTurns.getFor(accountId, foreignSessionID)?.turnId === compactionTurnId) runtime.activeForeignTurns.deleteFor(accountId, foreignSessionID)
      if (runtime.inFlight.get(input.sessionID) === compactionClaim) runtime.inFlight.delete(input.sessionID)
      if (runtime.settlingTurns.get(input.sessionID) === settled) runtime.settlingTurns.delete(input.sessionID)
      if (runtime.compactionLocks.getFor(accountId, foreignSessionID) === lock) runtime.compactionLocks.deleteFor(accountId, foreignSessionID)
      resolveSettled()
      resolveLock()
    }
  })()
  await lock
  await tracked
  return result
}
