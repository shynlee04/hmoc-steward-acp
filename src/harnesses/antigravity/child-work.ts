import { readdir } from "node:fs/promises"
import {
  mergeDetachedLaunchMetadata,
  type DetachedJson,
  type DetachedSubagentTerminal,
  type DetachedSubagentWatcherFactory,
  type DetachedSubagentWatcherOptions,
  type DetachedSubagentWatcherPort,
} from "../../core/detached-subagent-watcher"
import { resolveCrossOsEnv } from "../../cross-os-platform.mjs"
import {
  ANTIGRAVITY_NATIVE_ID_RE,
  MAX_DETACHED_CHILDREN,
  antigravityManagedPath,
  antigravityTerminalFromRecord,
  isAntigravityDetachedLaunch,
  isAntigravityForceCancelNotice,
  matchAntigravityChildSystemNotice,
  readAntigravityInbox,
  readAntigravitySubagentRecord,
  readAntigravitySwarmMembers,
  readAntigravityTranscriptChunk,
  resolveAntigravityDataRoot,
  type AntigravityInboxMessage,
  type AntigravitySwarmMember,
} from "./child-disk"
import {
  antigravityTrackOptions,
  processAntigravityTranscriptLine,
  type PendingChildTool,
} from "./child-events"

const DEFAULT_POLL_MS = 250
const DEFAULT_UNRESOLVED_GRACE_POLLS = 20
const MAX_ACTIVE_POLL_CHUNKS = 8
const MAX_TERMINAL_DRAIN_CHUNKS = 64

interface PendingLaunchEntry {
  launch: Parameters<DetachedSubagentWatcherPort["track"]>[1]
  gracePolls: number
  claimedChildren: number
  multiChild: boolean
  expectedCount?: number
}

interface ActiveChildState {
  readonly childId: string
  readonly dataRootReal: string
  readonly isSwarm: boolean
  byteOffset: number
  resetGen: number
  skippingOversizedLine: boolean
  readonly pendingTools: PendingChildTool[]
  readonly backgroundTasks: Map<string, PendingChildTool>
  readonly priorPollForceCancelIds: ReadonlySet<string>
  readonly seenForceCancelIds: ReadonlySet<string>
  readonly launchTimestampMs?: number
  readonly launchMtimeMs?: number
  lastAssistantText: string
  lastErrorText: string
  transcriptCanceled: boolean
}

export interface AntigravityChildWatcherOptions extends DetachedSubagentWatcherOptions {
  readonly geminiHome?: string | (() => string | undefined)
  readonly argv?: readonly string[] | (() => readonly string[] | undefined)
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

export const createAntigravityChildWatcher = (
  options: AntigravityChildWatcherOptions,
): DetachedSubagentWatcherPort => {
  const env = options.env ?? resolveCrossOsEnv()
  const platform = env.platform
  const pollMs = Math.max(10, options.pollMs ?? DEFAULT_POLL_MS)
  const graceLimit = Math.max(1, options.unresolvedGracePolls ?? DEFAULT_UNRESOLVED_GRACE_POLLS)
  const pending = new Map<string, PendingLaunchEntry>()
  const active = new Map<string, ActiveChildState>()
  const correlatedChildren = new Set<string>()
  const knownForceCancelIds = new Set<string>()
  let resolvedDataRootReal: string | undefined
  let turnEnded = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined

  const scheduleNext = (): void => {
    if (stopped || timer !== undefined || (pending.size === 0 && active.size === 0)) return
    timer = setTimeout(() => {
      timer = undefined
      void runPoll()
    }, pollMs)
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref()
    }
  }

  const tailTranscript = async (child: ActiveChildState, flushPartial: boolean): Promise<void> => {
    const maxChunks = flushPartial ? MAX_TERMINAL_DRAIN_CHUNKS : MAX_ACTIVE_POLL_CHUNKS
    for (let chunks = 0; chunks < maxChunks && !stopped; chunks += 1) {
      const chunk = await readAntigravityTranscriptChunk(
        child.dataRootReal,
        child.childId,
        child.byteOffset,
        flushPartial,
        child.skippingOversizedLine,
        platform,
      )
      if (chunk === undefined) return
      if (chunk.reset === true) {
        child.resetGen += 1
        child.pendingTools.length = 0
        child.backgroundTasks.clear()
      }
      const progressed = chunk.nextOffset !== child.byteOffset || chunk.skippingOversizedLine !== child.skippingOversizedLine
      child.byteOffset = chunk.nextOffset
      child.skippingOversizedLine = chunk.skippingOversizedLine
      for (const rawLine of chunk.lines) {
        if (stopped) return
        processAntigravityTranscriptLine(child, rawLine, options.onEvent)
      }
      if (!chunk.hasMore || !progressed) return
    }
  }

  const correlatePending = async (
    rootReal: string,
    swarmMembers: ReadonlyMap<string, AntigravitySwarmMember>,
    parentInbox: readonly AntigravityInboxMessage[] | undefined,
  ): Promise<void> => {
    if (pending.size === 0) return
    const subDir = await antigravityManagedPath(rootReal, ["brain", options.rootSessionId, ".system_generated", "subagents"], "directory", platform)
    const candidateIds = new Set<string>(swarmMembers.keys())
    if (subDir !== undefined) {
      const entries = await readdir(subDir.path).catch(() => undefined)
      if (entries !== undefined) {
        let count = 0
        for (const name of entries) {
          if (!name.endsWith(".json")) continue
          const id = name.slice(0, -5)
          if (!ANTIGRAVITY_NATIVE_ID_RE.test(id) || correlatedChildren.has(id)) continue
          candidateIds.add(id)
          if (++count >= MAX_DETACHED_CHILDREN) break
        }
      }
    }
    const existingForceCancelIds = new Set<string>(
      (parentInbox ?? [])
        .filter(isAntigravityForceCancelNotice)
        .map((m) => m.id)
        .filter((id): id is string => id !== undefined),
    )
    for (const childId of candidateIds) {
      if (stopped || correlatedChildren.has(childId)) continue
      const inboxRead = await readAntigravityInbox(rootReal, childId, platform)
      if (inboxRead.kind === "unsafe") continue
      const launchMsg = inboxRead.messages.find((msg) => isAntigravityDetachedLaunch(msg, options.rootSessionId) && pending.has(msg.toolCallId!))
      if (launchMsg === undefined || launchMsg.toolCallId === undefined) continue
      const entry = pending.get(launchMsg.toolCallId)
      if (entry === undefined) continue
      const isSwarm = launchMsg.toolCallName === "swarm" || swarmMembers.has(childId)
      const isMulti = isSwarm || launchMsg.toolCallName === "run_workflow" || entry.multiChild
      const disk = await readAntigravitySubagentRecord(rootReal, options.rootSessionId, childId, platform)
      const swarmMember = swarmMembers.get(childId)
      const effectiveToolCallId = entry.claimedChildren === 0 ? launchMsg.toolCallId : `${launchMsg.toolCallId}#${childId}`
      entry.claimedChildren += 1
      if (!isMulti && (entry.expectedCount === undefined || entry.claimedChildren >= entry.expectedCount)) {
        pending.delete(launchMsg.toolCallId)
      }
      correlatedChildren.add(childId)
      const descriptorRole = disk?.role?.trim() || swarmMember?.name
      const descriptorType = disk?.typeName?.trim() || swarmMember?.role
      const entryType = nonEmptyString(entry.launch.extraMetadata?.["typeName"])
      const isMultiChildBatch =
        isSwarm ||
        (entry.expectedCount !== undefined && entry.expectedCount > 1) ||
        entry.claimedChildren > 1
      const cardDescription = entry.launch.cardDescription ?? entry.launch.title
      const subagentType = descriptorType ?? entryType
      const singleChildTask = !isMulti && (entry.expectedCount === undefined || entry.expectedCount <= 1)
      const rawLaunchContent = nonEmptyString(launchMsg.content)
      const task = singleChildTask ? (entry.launch.task ?? rawLaunchContent) : (rawLaunchContent ?? entry.launch.task)
      const extraMetadata: Record<string, DetachedJson> = {
        ...(entry.launch.extraMetadata ?? {}),
        conversationId: childId,
        ...(descriptorType !== undefined && entry.launch.extraMetadata?.["typeName"] === undefined ? { typeName: descriptorType } : {}),
        ...(descriptorRole !== undefined && entry.launch.extraMetadata?.["role"] === undefined ? { role: descriptorRole } : {}),
      }
      const launchMs = launchMsg.timestamp === undefined ? Number.NaN : Date.parse(launchMsg.timestamp)
      active.set(childId, {
        childId,
        dataRootReal: rootReal,
        isSwarm,
        byteOffset: 0,
        resetGen: 0,
        skippingOversizedLine: false,
        pendingTools: [],
        backgroundTasks: new Map(),
        priorPollForceCancelIds: new Set(knownForceCancelIds),
        seenForceCancelIds: existingForceCancelIds,
        ...(Number.isFinite(launchMs) ? { launchTimestampMs: launchMs } : {}),
        ...(launchMsg.mtimeMs === undefined ? {} : { launchMtimeMs: launchMsg.mtimeMs }),
        lastAssistantText: "",
        lastErrorText: "",
        transcriptCanceled: false,
      })
      options.onEvent({
        kind: "correlated",
        effectiveToolCallId,
        sourceToolCallId: launchMsg.toolCallId,
        childId,
        ...(cardDescription === undefined ? {} : { cardDescription }),
        ...(descriptorRole === undefined ? {} : { childLabel: descriptorRole }),
        ...(subagentType === undefined ? {} : { subagentType }),
        preserveCardPrefix: !isMultiChildBatch,
        ...(task === undefined ? {} : { task }),
        extraMetadata,
      })
    }
  }

  const checkActiveChildren = async (
    rootReal: string,
    swarmMembers: ReadonlyMap<string, AntigravitySwarmMember>,
    parentInbox: readonly AntigravityInboxMessage[] | undefined,
  ): Promise<void> => {
    if (active.size === 0) return
    for (const [childId, child] of [...active]) {
      if (stopped) return
      await tailTranscript(child, false)
      if (stopped) return
      let terminal: DetachedSubagentTerminal | undefined
      let summary = ""
      let directMsg: AntigravityInboxMessage | undefined
      let forceCanceled = false
      const swarm = swarmMembers.get(childId)
      if (swarm !== undefined) {
        if (swarm.killed) terminal = "cancelled"
        else if (swarm.stopped) terminal = "completed"
      }
      if (terminal === undefined && parentInbox !== undefined) {
        let errorNotice: string | undefined
        let idleNotice: string | undefined
        for (let i = parentInbox.length - 1; i >= 0; i -= 1) {
          const msg = parentInbox[i]!
          if (!child.isSwarm && directMsg === undefined && msg.sender === childId) directMsg = msg
          const matched = matchAntigravityChildSystemNotice(msg, childId)
          if (matched?.state === "error" && errorNotice === undefined) errorNotice = matched.content
          else if (matched?.state === "completed" && idleNotice === undefined) idleNotice = matched.content
        }
        if (errorNotice !== undefined) {
          terminal = "error"
          summary = errorNotice
        } else if (!child.isSwarm && directMsg !== undefined) {
          terminal = "completed"
          summary = (directMsg.content ?? "").trim()
        } else if (!child.isSwarm && idleNotice !== undefined) {
          terminal = "completed"
          summary = child.lastAssistantText || idleNotice
        }
      }
      if (terminal === undefined) {
        const disk = await readAntigravitySubagentRecord(rootReal, options.rootSessionId, childId, platform)
        terminal = antigravityTerminalFromRecord(disk?.state)
      }
      if (terminal === undefined && parentInbox !== undefined) {
        const hasNewForceCancel = parentInbox.some((m) => {
          if (!isAntigravityForceCancelNotice(m)) return false
          const noticeMs = m.timestamp === undefined ? Number.NaN : Date.parse(m.timestamp)
          if (child.launchTimestampMs !== undefined && Number.isFinite(noticeMs)) {
            return noticeMs >= child.launchTimestampMs
          }
          if (m.id !== undefined && child.priorPollForceCancelIds.has(m.id)) return false
          if (child.launchMtimeMs !== undefined && m.mtimeMs !== undefined && m.mtimeMs !== child.launchMtimeMs) {
            return m.mtimeMs > child.launchMtimeMs
          }
          return m.id === undefined || !child.seenForceCancelIds.has(m.id)
        })
        if (hasNewForceCancel) {
          terminal = "cancelled"
          forceCanceled = true
        }
      }
      if (terminal === undefined && child.transcriptCanceled) terminal = "cancelled"
      if (terminal !== undefined) {
        await tailTranscript(child, true)
        if (stopped) return
        // Reconcile the race where parent inbox lands before child's transcript flushes the send_message result.
        if (directMsg !== undefined) {
          for (let i = child.pendingTools.length - 1; i >= 0; i -= 1) {
            const pendingTool = child.pendingTools[i]!
            if (pendingTool.name !== "send_message") continue
            child.pendingTools.splice(i, 1)
            options.onEvent({
              kind: "tool-result",
              childId: child.childId,
              toolCallId: pendingTool.toolCallId,
              name: pendingTool.name,
              rawInput: pendingTool.rawInput,
              status: "completed",
              output: "Message delivered to parent.",
            })
            break
          }
        }
        if (forceCanceled) {
          for (const bgTool of child.backgroundTasks.values()) {
            options.onEvent({
              kind: "tool-result",
              childId: child.childId,
              toolCallId: bgTool.toolCallId,
              name: bgTool.name,
              rawInput: bgTool.rawInput,
              status: "cancelled",
              output: "Background task stopped due to user force cancellation.",
            })
          }
          child.backgroundTasks.clear()
        }
        active.delete(childId)
        const finalSummary =
          summary !== "" ? summary : (terminal === "error" ? (child.lastErrorText || child.lastAssistantText) : child.lastAssistantText)
        options.onEvent({ kind: "completed", childId, state: terminal, summary: finalSummary })
      }
    }
  }

  const runPoll = async (): Promise<void> => {
    if (stopped) return
    if (inFlight !== undefined) {
      await inFlight
      return
    }
    inFlight = (async () => {
      try {
        const geminiHomeOverride = typeof options.geminiHome === "function" ? options.geminiHome() : options.geminiHome
        const watcherArgv = typeof options.argv === "function" ? options.argv() : options.argv
        resolvedDataRootReal ??= await resolveAntigravityDataRoot(options.rootSessionId, env, geminiHomeOverride, watcherArgv)
        if (resolvedDataRootReal !== undefined && !stopped) {
          const swarmMembers = await readAntigravitySwarmMembers(resolvedDataRootReal, options.rootSessionId, platform)
          const parentInboxRead =
            pending.size > 0 || active.size > 0
              ? await readAntigravityInbox(resolvedDataRootReal, options.rootSessionId, platform)
              : undefined
          const parentInbox = parentInboxRead?.kind === "ok" ? parentInboxRead.messages : undefined
          await correlatePending(resolvedDataRootReal, swarmMembers, parentInbox)
          await checkActiveChildren(resolvedDataRootReal, swarmMembers, parentInbox)
          if (parentInbox !== undefined) {
            for (const msg of parentInbox) {
              if (isAntigravityForceCancelNotice(msg) && msg.id !== undefined) knownForceCancelIds.add(msg.id)
            }
          }
        }
        if (turnEnded) {
          for (const [toolCallId, entry] of [...pending]) {
            entry.gracePolls += 1
            if (entry.gracePolls >= graceLimit) pending.delete(toolCallId)
          }
        }
      } catch (error) {
        options.onDiagnostic?.({
          event: "antigravity-child-watch-error",
          rootSessionId: options.rootSessionId,
          message: error instanceof Error ? error.message : String(error),
        })
      } finally {
        inFlight = undefined
        scheduleNext()
      }
    })()
    await inFlight
  }

  return {
    track: (toolCallId, launch, opts) => {
      if (stopped) return
      turnEnded = false
      const plan = antigravityTrackOptions(opts)
      const existing = pending.get(toolCallId)
      if (existing !== undefined) {
        existing.launch = mergeDetachedLaunchMetadata(existing.launch, launch)
        if (plan.multiChild === true) existing.multiChild = true
        if (plan.expectedCount !== undefined) existing.expectedCount = Math.max(existing.expectedCount ?? 0, plan.expectedCount)
      } else {
        pending.set(toolCallId, {
          launch,
          gracePolls: 0,
          claimedChildren: 0,
          multiChild: plan.multiChild === true,
          ...(plan.expectedCount === undefined ? {} : { expectedCount: plan.expectedCount }),
        })
      }
      scheduleNext()
    },
    untrack: (toolCallId) => { pending.delete(toolCallId) },
    hasPending: (toolCallId) => pending.has(toolCallId),
    notifyTurnEnded: () => {
      turnEnded = true
      if (pending.size > 0 && !stopped) scheduleNext()
    },
    pollNow: () => runPoll(),
    stop: () => {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      pending.clear()
      active.clear()
    },
  }
}
