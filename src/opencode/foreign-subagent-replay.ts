import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { ForeignToolUpdate } from "../acp"
import type { OwnerScope } from "../core/harness-bundle"
import type { HarnessProfile } from "../harness-profile"
import { sanitizeUrlsInText } from "./native-observation-format"
import { createNativeObservations } from "./native-observations"
import { emptyUsage } from "./runtime/language-stream"

export type ReplayProgressChannel = "reasoning" | "text"
export type ReplayProgressMode = "delta" | "block"

export type ReplayTerminalOutcome =
  | { readonly kind: "completed"; readonly summary: string }
  | { readonly kind: "error"; readonly summary: string }
  | { readonly kind: "cancelled"; readonly summary: string }
  // Parent evicted/closed while child was open: closes open blocks & flushes
  // unsettled inner tools, then ends cleanly without finish or error so
  // OpenCode's lastAssistantAfter returns undefined and skips SubagentReport.
  | { readonly kind: "parent-evicted" }

export interface ForeignSubagentReplayChannelOptions {
  readonly childSessionID: string
  readonly foreignSessionID: string
  readonly toolCallId: string
  readonly promptId: string
  readonly profile: Pick<HarnessProfile, "provider" | "observation" | "dialect">
  readonly background?: boolean
  readonly onDetachedDrop?: (kind: "text" | "tool") => void
  readonly onUserAbort?: () => void
}

export interface ForeignSubagentReplayChannel {
  readonly childSessionID: string
  readonly foreignSessionID: string
  readonly toolCallId: string
  readonly promptId: string
  pushText(rawText: string, channel: ReplayProgressChannel, mode: ReplayProgressMode): void
  pushTool(observation: ForeignToolUpdate, ownerScope?: OwnerScope): void
  settle(outcome: ReplayTerminalOutcome): void
  dispose(): void
  hasAttached(): boolean
  isDisposed(): boolean
  isSettled(): boolean
  isBackground(): boolean
  markBackground(): void
  terminalOutcome(): ReplayTerminalOutcome | undefined
  attach(signal: AbortSignal, hooks: { readonly onDrained: () => void }): ReadableStream<LanguageModelV3StreamPart>
  onSettled(listener: (outcome: ReplayTerminalOutcome) => void): void
}

const DEFAULT_UNATTACHED_TIMEOUT_MS = 15_000

export const createForeignSubagentReplayChannel = (
  options: ForeignSubagentReplayChannelOptions,
): ForeignSubagentReplayChannel => {
  const { childSessionID, foreignSessionID, toolCallId, promptId, profile } = options
  const observations = createNativeObservations({
    identity: { childSessionID, foreignSessionID, turn: 0 },
    profile,
    singleOwnerHistory: true,
  })
  const buffer: LanguageModelV3StreamPart[] = []
  let attached = false
  let detached = false
  let disposed = false
  let settled = false
  let background = options.background === true
  let terminal: ReplayTerminalOutcome | undefined
  let terminalEnqueued = false
  let openBlock: { readonly kind: ReplayProgressChannel; readonly id: string } | undefined
  let openTextAccum = ""
  const emittedTextBlocks: string[] = []
  let blockSeq = 0
  let detachedDropNotified = false
  let waiter: (() => void) | undefined
  let settledListener: ((outcome: ReplayTerminalOutcome) => void) | undefined

  const normalizeReplayText = (text: string): string => text.replace(/\s+/g, " ").trim()

  const recordEmittedText = (text: string): void => {
    const normalized = normalizeReplayText(text)
    if (normalized !== "") emittedTextBlocks.push(normalized)
  }

  const alreadyEmittedSummary = (summary: string): boolean => {
    const normalized = normalizeReplayText(summary)
    if (normalized === "") return true
    if (emittedTextBlocks.some((block) => block === normalized)) return true
    const joined = normalizeReplayText(emittedTextBlocks.join(" "))
    return joined !== "" && (joined === normalized || joined.endsWith(normalized))
  }

  const wake = (): void => {
    const resolve = waiter
    waiter = undefined
    resolve?.()
  }

  const waitForEvent = (): Promise<void> => new Promise<void>((resolve) => { waiter = resolve })

  const notifyDetachedDrop = (kind: "text" | "tool"): void => {
    if (detachedDropNotified || disposed) return
    detachedDropNotified = true
    options.onDetachedDrop?.(kind)
  }

  const closeOpenBlock = (): void => {
    if (openBlock === undefined) return
    if (openBlock.kind === "text") {
      recordEmittedText(openTextAccum)
      openTextAccum = ""
    }
    buffer.push(
      openBlock.kind === "text"
        ? { type: "text-end", id: openBlock.id }
        : { type: "reasoning-end", id: openBlock.id },
    )
    openBlock = undefined
  }

  const enqueueTerminalOnce = (): void => {
    if (terminalEnqueued || terminal === undefined) return
    terminalEnqueued = true
    closeOpenBlock()
    for (const part of observations.flushUnsettled()) buffer.push(part)
    if (terminal.kind === "parent-evicted") return
    if (terminal.kind === "completed") {
      const summary = sanitizeUrlsInText(terminal.summary)
      if (!alreadyEmittedSummary(summary)) {
        const id = `text-replay-${blockSeq++}`
        buffer.push(
          { type: "text-start", id },
          { type: "text-delta", id, delta: summary },
          { type: "text-end", id },
        )
        recordEmittedText(summary)
      }
      buffer.push({
        type: "finish",
        finishReason: { unified: "stop", raw: "foreign-subagent-completed" },
        usage: emptyUsage(),
      })
      return
    }
    const summary = sanitizeUrlsInText(terminal.summary).trim()
    const message =
      terminal.kind === "cancelled"
        ? (summary === "" ? "Foreign subagent cancelled" : `Foreign subagent cancelled: ${summary}`)
        : (summary === "" ? "Foreign subagent failed" : summary)
    buffer.push({ type: "error", error: new Error(message) })
  }

  const pushText = (rawText: string, channel: ReplayProgressChannel, mode: ReplayProgressMode): void => {
    if (settled || disposed) return
    if (detached) { notifyDetachedDrop("text"); return }
    const clean = sanitizeUrlsInText(rawText)
    if (clean === "") return
    if (mode === "delta") {
      if (openBlock?.kind !== channel) {
        closeOpenBlock()
        const id = `${channel}-replay-${blockSeq++}`
        openBlock = { kind: channel, id }
        if (channel === "text") openTextAccum = ""
        buffer.push(channel === "text" ? { type: "text-start", id } : { type: "reasoning-start", id })
      }
      if (channel === "text") openTextAccum += clean
      buffer.push(
        channel === "text"
          ? { type: "text-delta", id: openBlock.id, delta: clean }
          : { type: "reasoning-delta", id: openBlock.id, delta: clean },
      )
    } else {
      closeOpenBlock()
      const id = `${channel}-replay-${blockSeq++}`
      buffer.push(
        channel === "text" ? { type: "text-start", id } : { type: "reasoning-start", id },
        channel === "text" ? { type: "text-delta", id, delta: clean } : { type: "reasoning-delta", id, delta: clean },
        channel === "text" ? { type: "text-end", id } : { type: "reasoning-end", id },
      )
      if (channel === "text") recordEmittedText(clean)
    }
    wake()
  }

  const pushTool = (observation: ForeignToolUpdate, ownerScope?: OwnerScope): void => {
    if (settled || disposed) return
    if (detached) { notifyDetachedDrop("tool"); return }
    const normalized: ForeignToolUpdate =
      observation.status !== undefined && observation.data.status === undefined
        ? { ...observation, data: { ...observation.data, status: observation.status } }
        : observation
    const effect = observations.observe(normalized, false, ownerScope)
    if (effect.kind !== "accepted" || effect.parts.length === 0) return
    closeOpenBlock()
    for (const part of effect.parts) buffer.push(part)
    wake()
  }

  const settle = (outcome: ReplayTerminalOutcome): void => {
    if (settled || disposed) return
    settled = true
    terminal = outcome
    wake()
    settledListener?.(outcome)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    detached = true
    buffer.length = 0
    settledListener = undefined
    wake()
  }

  const attach = (
    signal: AbortSignal,
    hooks: { readonly onDrained: () => void },
  ): ReadableStream<LanguageModelV3StreamPart> => {
    if (attached) throw new Error(`foreign-subagent-replay: channel for ${childSessionID} is already attached`)
    attached = true
    let drained = false
    let streamClosed = false
    const drainOnce = (): void => { if (!drained) { drained = true; hooks.onDrained() } }
    const onAbort = (): void => {
      detached = true
      if (!disposed && !settled) options.onUserAbort?.()
      wake()
    }
    const closeOnce = (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>): void => {
      signal.removeEventListener("abort", onAbort)
      if (!streamClosed) {
        streamClosed = true
        try { controller.close() } catch {}
      }
      drainOnce()
    }
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        if (signal.aborted || disposed) {
          detached = true
          if (signal.aborted && !disposed && !settled) options.onUserAbort?.()
          closeOnce(controller)
          return
        }
        signal.addEventListener("abort", onAbort, { once: true })
      },
      pull: async (controller) => {
        for (;;) {
          if (detached || disposed || streamClosed) { closeOnce(controller); return }
          if (buffer.length > 0) { controller.enqueue(buffer.shift()!); return }
          if (settled) {
            if (!terminalEnqueued) {
              enqueueTerminalOnce()
              if (buffer.length > 0) { controller.enqueue(buffer.shift()!); return }
            }
            closeOnce(controller)
            return
          }
          await waitForEvent()
        }
      },
      cancel: () => {
        detached = true
        streamClosed = true
        signal.removeEventListener("abort", onAbort)
        wake()
        drainOnce()
      },
    })
  }

  return {
    childSessionID, foreignSessionID, toolCallId, promptId, pushText, pushTool, settle, dispose, attach,
    hasAttached: () => attached, isDisposed: () => disposed, isSettled: () => settled,
    isBackground: () => background, markBackground: () => { background = true },
    terminalOutcome: () => terminal, onSettled: (listener) => { settledListener = listener },
  }
}

export interface ForeignSubagentReplayRegistryOptions {
  readonly unattachedTimeoutMs?: number
  readonly onUnattachedTimeout?: (childSessionID: string, foreignSessionID: string, toolCallId: string) => void
  readonly onIdleChange?: () => void
}

export interface ForeignSubagentReplayRegistry {
  register(childSessionID: string, channel: ForeignSubagentReplayChannel): void
  get(childSessionID: string): ForeignSubagentReplayChannel | undefined
  has(childSessionID: string): boolean
  hasPendingOrActive(): boolean
  markPrompted(childSessionID: string): void
  reserveAttach(childSessionID: string): boolean
  releaseAttachReservation(childSessionID: string): void
  markAttached(childSessionID: string): void
  markDrained(childSessionID: string): void
  markTerminalPersisted(childSessionID: string): void
  unregister(childSessionID: string): void
  disposeAll(): Promise<void> | undefined
}

type ReplayEntryPhase =
  | { readonly kind: "buffered" }
  | { readonly kind: "prompted" }
  | { readonly kind: "attaching"; readonly prompted: boolean }
  | { readonly kind: "attached" }
  | { readonly kind: "drained" }

interface RegistryEntry {
  readonly childSessionID: string
  readonly channel: ForeignSubagentReplayChannel
  phase: ReplayEntryPhase
  terminalPersisted: boolean
  unattachedTimer: ReturnType<typeof setTimeout> | undefined
}

export const createForeignSubagentReplayRegistry = (
  options: ForeignSubagentReplayRegistryOptions = {},
): ForeignSubagentReplayRegistry => {
  const timeoutMs = Math.max(1, options.unattachedTimeoutMs ?? DEFAULT_UNATTACHED_TIMEOUT_MS)
  const entries = new Map<string, RegistryEntry>()
  const pendingDrains = new Map<string, { readonly promise: Promise<void>; readonly resolve: () => void }>()
  let disposed = false

  const clearTimer = (entry: RegistryEntry): void => {
    if (entry.unattachedTimer === undefined) return
    clearTimeout(entry.unattachedTimer)
    entry.unattachedTimer = undefined
  }

  const resolvePendingDrain = (childSessionID: string): void => {
    const pending = pendingDrains.get(childSessionID)
    if (pending === undefined) return
    pendingDrains.delete(childSessionID)
    pending.resolve()
  }

  const removeEntry = (entry: RegistryEntry): void => {
    if (entries.get(entry.childSessionID) !== entry) return
    clearTimer(entry)
    entries.delete(entry.childSessionID)
    options.onIdleChange?.()
  }

  const maybeUnregister = (entry: RegistryEntry): void => {
    if (entries.get(entry.childSessionID) !== entry) return
    if (entry.phase.kind !== "drained" || !entry.channel.isSettled() || !entry.terminalPersisted) return
    removeEntry(entry)
  }

  const armUnattachedTimeout = (entry: RegistryEntry): void => {
    if (entries.get(entry.childSessionID) !== entry || entry.phase.kind !== "prompted") return
    const outcome = entry.channel.terminalOutcome()
    if (outcome === undefined || outcome.kind === "parent-evicted" || entry.unattachedTimer !== undefined) return
    const timer = setTimeout(() => {
      entry.unattachedTimer = undefined
      if (entries.get(entry.childSessionID) !== entry || entry.phase.kind !== "prompted") return
      entries.delete(entry.childSessionID)
      entry.channel.dispose()
      resolvePendingDrain(entry.childSessionID)
      options.onUnattachedTimeout?.(entry.childSessionID, entry.channel.foreignSessionID, entry.channel.toolCallId)
      options.onIdleChange?.()
    }, timeoutMs)
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") timer.unref()
    entry.unattachedTimer = timer
  }

  const handleSettled = (entry: RegistryEntry, outcome: ReplayTerminalOutcome): void => {
    if (entries.get(entry.childSessionID) !== entry) return
    if (entry.phase.kind === "attached" || entry.phase.kind === "drained") { maybeUnregister(entry); return }
    if (outcome.kind === "parent-evicted") {
      entry.channel.dispose()
      resolvePendingDrain(entry.childSessionID)
      removeEntry(entry)
      return
    }
    armUnattachedTimeout(entry)
  }

  const register = (childSessionID: string, channel: ForeignSubagentReplayChannel): void => {
    const prior = entries.get(childSessionID)
    if (prior !== undefined) {
      clearTimer(prior)
      prior.channel.dispose()
      resolvePendingDrain(childSessionID)
      entries.delete(childSessionID)
    }
    const priorOutcome = channel.terminalOutcome()
    if (disposed || priorOutcome?.kind === "parent-evicted") { channel.dispose(); return }
    const entry: RegistryEntry = {
      childSessionID,
      channel,
      phase: channel.hasAttached() ? { kind: "attached" } : { kind: "buffered" },
      terminalPersisted: false,
      unattachedTimer: undefined,
    }
    entries.set(childSessionID, entry)
    channel.onSettled((outcome) => handleSettled(entry, outcome))
    if (priorOutcome !== undefined) handleSettled(entry, priorOutcome)
  }

  const markPrompted = (childSessionID: string): void => {
    const entry = entries.get(childSessionID)
    if (entry === undefined) return
    if (entry.phase.kind === "buffered") {
      entry.phase = { kind: "prompted" }
      armUnattachedTimeout(entry)
    } else if (entry.phase.kind === "attaching") {
      entry.phase = { kind: "attaching", prompted: true }
    }
  }

  const reserveAttach = (childSessionID: string): boolean => {
    const entry = entries.get(childSessionID)
    if (entry === undefined || entry.channel.isDisposed()) return false
    if (entry.phase.kind !== "buffered" && entry.phase.kind !== "prompted") return false
    entry.phase = { kind: "attaching", prompted: entry.phase.kind === "prompted" }
    clearTimer(entry)
    return true
  }

  const releaseAttachReservation = (childSessionID: string): void => {
    const entry = entries.get(childSessionID)
    if (entry === undefined || entry.phase.kind !== "attaching") return
    entry.phase = entry.phase.prompted ? { kind: "prompted" } : { kind: "buffered" }
    armUnattachedTimeout(entry)
  }

  const markAttached = (childSessionID: string): void => {
    const entry = entries.get(childSessionID)
    if (entry === undefined) return
    if (entry.phase.kind !== "drained") entry.phase = { kind: "attached" }
    clearTimer(entry)
    if (!pendingDrains.has(childSessionID)) pendingDrains.set(childSessionID, Promise.withResolvers<void>())
  }

  const markDrained = (childSessionID: string): void => {
    resolvePendingDrain(childSessionID)
    const entry = entries.get(childSessionID)
    if (entry === undefined) return
    entry.phase = { kind: "drained" }
    maybeUnregister(entry)
  }

  const markTerminalPersisted = (childSessionID: string): void => {
    const entry = entries.get(childSessionID)
    if (entry === undefined) return
    entry.terminalPersisted = true
    if (entry.phase.kind !== "attached" && entry.phase.kind !== "drained" && entry.channel.terminalOutcome()?.kind === "parent-evicted") {
      entry.channel.dispose()
      resolvePendingDrain(childSessionID)
      removeEntry(entry)
      return
    }
    maybeUnregister(entry)
  }

  const unregister = (childSessionID: string): void => {
    const entry = entries.get(childSessionID)
    resolvePendingDrain(childSessionID)
    if (entry === undefined) return
    clearTimer(entry)
    entry.channel.dispose()
    entries.delete(childSessionID)
    options.onIdleChange?.()
  }

  const disposeAll = (): Promise<void> | undefined => {
    disposed = true
    const snapshot = [...entries.values()]
    entries.clear()
    const draining: Promise<void>[] = []
    for (const entry of snapshot) {
      clearTimer(entry)
      if (!entry.channel.isSettled()) entry.channel.settle({ kind: "parent-evicted" })
      if (entry.phase.kind === "attached") {
        const pending = pendingDrains.get(entry.childSessionID)
        if (pending !== undefined) draining.push(pending.promise)
      } else {
        entry.channel.dispose()
        resolvePendingDrain(entry.childSessionID)
      }
    }
    return draining.length === 0 ? undefined : Promise.all(draining).then(() => undefined)
  }

  return {
    register,
    get: (childSessionID) => entries.get(childSessionID)?.channel,
    has: (childSessionID) => entries.has(childSessionID),
    hasPendingOrActive: () => entries.size > 0,
    markPrompted, reserveAttach, releaseAttachReservation,
    markAttached, markDrained, markTerminalPersisted, unregister, disposeAll,
  }
}
