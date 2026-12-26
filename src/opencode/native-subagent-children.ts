import { foreignToolUpdate, type ForeignToolUpdate, type UpdateMeta } from "../acp"
import { summarizeHeldDetachedOutcome, type DetachedSubagentWatcherPort } from "../core/detached-subagent-watcher"
import { createForeignSubagentReplayChannel, type ForeignSubagentReplayChannel } from "./foreign-subagent-replay"
import { ensureForeignSubagentChildSession, persistForeignSubagentStatus, type ForeignSubagentBootstrapContext } from "./native-subagent-bootstrap"
import { formatForeignChildTitle, sanitizeUrlsInText } from "./native-observation-format"
import { createSubagentRouting, type ChildTool, type SubagentRouting, type TrackedSubagent } from "./native-subagent-routing"
import {
  canLaunchSubagent, dispatchDetachedWatcherEvent,
  foreignChildDigest, foreignChildPromptID, foreignChildSessionID,
  mergeLaunchMetadata, resolveWireSubagentChildId, sanitizeSubagentOptional,
  subagentLaunchMetadata, subagentResultText, subagentTerminalState, trackUncorrelatedSubagent, wireSubagentParent,
  type ForeignSubagentLifecycleOptions, type ForeignSubagentTracker,
  type ForeignSubagentTrackerDeps as BaseForeignSubagentTrackerDeps,
  type HeldSubagentOutcome, type SubagentLaunchMetadata, type SubagentTerminal,
} from "./native-subagent-format"

import type { NativeLiveTurn } from "./native-live-turn"
import type { ChildRouteLifetime } from "./provider-types"
import { childRouteLifetimeFor, heldChildDetached, withChildDetachedLive, type ChildRouteDetachIdentity } from "./runtime/child-route-lifetime"
import { ownerScopeForChild } from "./tool-owner"

export interface ForeignSubagentChildSessionRegistration {
  readonly parentForeignSessionId: string
  readonly parentNativeSessionId: string
  readonly childSessionID: string
  readonly agentId: string
  readonly launchId?: string
  readonly routeLifetime?: ChildRouteLifetime
  readonly resolveFsLiveTurn?: () => NativeLiveTurn | undefined
  readonly bootstrapReady: Promise<boolean>
  readonly abortController: AbortController
}

export type ForeignSubagentTrackerDeps = Omit<BaseForeignSubagentTrackerDeps, "onRegisterChildSession"> & {
  readonly onRegisterChildSession?: (
    subagentSessionId: string,
    registration: ForeignSubagentChildSessionRegistration,
  ) => void
  readonly onChildRouteDetachRequest?: (identity: ChildRouteDetachIdentity) => void | boolean | Promise<boolean | void>
  readonly isChildDetachedAndLive?: (subagentSessionId: string) => boolean
}

export {
  foreignChildDigest, foreignChildPromptID, foreignChildSessionID, sameForeignSubagentBinding,
} from "./native-subagent-format"
export type {
  ForeignSubagentBindingMutation, ForeignSubagentBindingRead, ForeignSubagentRecord,
  ForeignSubagentTracker, HeldSubagentOutcome, NativeForeignChildrenPort,
} from "./native-subagent-format"

export const createForeignSubagentTracker = (
  owner: string,
  foreignSessionID: string,
  deps: ForeignSubagentTrackerDeps,
): ForeignSubagentTracker => {
  const tracked = new Map<string, TrackedSubagent>()
  const sourceChildren = new Map<string, Set<TrackedSubagent>>()
  const pendingCorrelated = new Map<string, SubagentLaunchMetadata>()
  const pendingDetachedIds = new Set<string>()
  const agentCalls = new Map<string, string>()
  const seenProgress = new Map<string, Set<string>>()
  const childTools = new Map<string, ChildTool>()
  const journaledOrphans = new Set<string>()
  const requestedDetach = new WeakSet<TrackedSubagent>()
  const childControls = new WeakMap<
    TrackedSubagent,
    {
      readonly abortController: AbortController
      readonly bootstrapReady: Promise<boolean>
      readonly settleBootstrap: (ready: boolean) => void
    }
  >()
  let heldSink: ((sourceToolCallId: string, outcome: HeldSubagentOutcome) => void) | undefined
  let detachedWatcher: DetachedSubagentWatcherPort | undefined
  let releasing: Promise<void> | undefined

  const log = (event: string, fields?: Record<string, unknown>): void => {
    deps.journal({ event, session: owner, foreignSession: foreignSessionID, ...(fields ?? {}) })
  }

  const run = (t: TrackedSubagent, op: () => Promise<void>): void => {
    t.queue = t.queue.then(op).catch((error: unknown) => {
      log("foreign-subagent-carrier-failed", { toolCallId: t.toolCallId, message: sanitizeUrlsInText(error instanceof Error ? error.message : String(error)) })
    })
  }

  const isAborted = (t: { readonly replay: ForeignSubagentReplayChannel }): boolean =>
    releasing !== undefined || t.replay.terminalOutcome()?.kind === "parent-evicted"

  const bootstrapCtx: ForeignSubagentBootstrapContext = {
    owner,
    foreignSessionID,
    deps,
    isAborted,
    log,
    onSessionReady: (target, ready) => {
      const found = tracked.get(target.toolCallId)
      if (found !== undefined) childControls.get(found)?.settleBootstrap(ready)
    },
  }

  const ensure = (t: TrackedSubagent): void => run(t, () => ensureForeignSubagentChildSession(bootstrapCtx, t))

  const requestChildRouteDetach = (t: TrackedSubagent): void => {
    const subagentSessionId = t.subagentSessionId
    const req = deps.onChildRouteDetachRequest
    if (req === undefined || subagentSessionId === undefined || !(t.background || t.paused === true) || (t.lifecycle !== "running" && t.lifecycle !== "launch-acknowledged") || requestedDetach.has(t)) return
    requestedDetach.add(t)
    const clearIfLive = (ok: unknown): void => {
      if (ok === false && releasing === undefined && (t.lifecycle === "running" || t.lifecycle === "launch-acknowledged")) requestedDetach.delete(t)
    }
    const res = req({ subagentSessionId, parentForeignSessionId: foreignSessionID, parentNativeSessionId: owner, childSessionID: t.childID, agentId: t.agentId ?? subagentSessionId, launchBaseId: t.toolCallId })
    if (res instanceof Promise) void res.then(clearIfLive, () => clearIfLive(false))
    else clearIfLive(res)
  }

  const settleChild = (t: TrackedSubagent, state: SubagentTerminal, summary: string): void => {
    t.openTools.clear()
    t.paused = false
    const control = childControls.get(t)
    if (control !== undefined) {
      control.settleBootstrap(false)
      if (!control.abortController.signal.aborted) {
        control.abortController.abort(new Error(`foreign subagent ${state}`))
      }
    }
    if (t.subagentSessionId !== undefined) deps.onUnregisterChildSession?.(t.subagentSessionId)
    t.replay.settle({ kind: state, summary })
    const nextStatus: "idle" | "failed" = state === "completed" ? "idle" : "failed"
    run(t, async () => {
      try {
        await persistForeignSubagentStatus(bootstrapCtx, t, nextStatus, true)
      } finally {
        deps.replay.markTerminalPersisted(t.childID)
      }
    })
  }

  const heldOutcome = (sourceToolCallId: string, cancelled: boolean, atTurnEnd = true): HeldSubagentOutcome | undefined => {
    const group = sourceChildren.get(sourceToolCallId)
    if (group === undefined || group.size === 0) return undefined
    const views = [...group].map((t) => withChildDetachedLive(t, deps.isChildDetachedAndLive))
    return summarizeHeldDetachedOutcome(views, { hasPendingLaunch: detachedWatcher?.hasPending(sourceToolCallId) === true, atTurnEnd, cancelled })
  }

  let routing: SubagentRouting

  const spawnTracked = (toolCallId: string, launch: SubagentLaunchMetadata, sourceToolCallId = toolCallId): TrackedSubagent => {
    const digest = foreignChildDigest(owner, foreignSessionID, toolCallId)
    const childID = foreignChildSessionID(digest)
    const promptId = foreignChildPromptID(digest)
    const replay = createForeignSubagentReplayChannel({
      childSessionID: childID, foreignSessionID, toolCallId, promptId, profile: deps.profile,
      ...(launch.background ? { background: true } : {}),
      onDetachedDrop: (kind) => log("foreign-subagent-replay-detached", { toolCallId, childSession: childID, kind }),
      onUserAbort: () => {
        if (releasing !== undefined) return
        if (t.lifecycle === "terminal" || t.lifecycle === "foreground-ended") return
        routing.finalizeTracked(t, "cancelled", "Interrupted by user", { notifyHeld: true })
      },
    })
    const t: TrackedSubagent = {
      toolCallId, sourceToolCallId, digest, childID, replay,
      agentId: launch.agentId, title: launch.title, task: launch.task,
      background: launch.background, extraMetadata: launch.extraMetadata,
      lifecycle: "running", openTools: new Set(), queue: Promise.resolve(),
    }
    let bootstrapSettled = false
    let resolveBootstrap!: (ready: boolean) => void
    const bootstrapReady = new Promise<boolean>((resolve) => { resolveBootstrap = resolve })
    childControls.set(t, {
      abortController: new AbortController(),
      bootstrapReady,
      settleBootstrap: (ready) => {
        if (bootstrapSettled) return
        bootstrapSettled = true
        resolveBootstrap(ready)
      },
    })
    tracked.set(toolCallId, t)
    const group = sourceChildren.get(sourceToolCallId) ?? new Set<TrackedSubagent>()
    sourceChildren.set(sourceToolCallId, group)
    group.add(t)
    if (t.agentId !== undefined && !agentCalls.has(t.agentId)) agentCalls.set(t.agentId, toolCallId)
    ensure(t)
    return t
  }

  routing = createSubagentRouting({
    tracked, pendingCorrelated, agentCalls, seenProgress, childTools, journaledOrphans, log,
    ownerScopeFor: ({ child, agentId, toolCallId }) => {
      const resolvedAgent = agentId ?? child?.agentId ?? child?.subagentSessionId ?? child?.toolCallId
      if (resolvedAgent === undefined) return undefined
      const launchId = child?.toolCallId ?? toolCallId
      return deps.resolveChildOwnerScope?.({ agentId: resolvedAgent, launchId, toolCallId })
        ?? ownerScopeForChild(deps.accountScope ?? "default", foreignSessionID, launchId, resolvedAgent)
    },
    isReleasing: () => releasing !== undefined,
    spawnTracked,
    settleChild,
    heldOutcome,
    emitHeld: (sourceToolCallId, outcome) => heldSink?.(sourceToolCallId, outcome),
  })
  const ensureDetachedWatcher = (): DetachedSubagentWatcherPort | undefined => {
    if (deps.detachedChildWatcher === undefined) return undefined
    const pollMs = deps.detachedChildPollMs
    detachedWatcher ??= deps.detachedChildWatcher({
      rootSessionId: foreignSessionID,
      ...(deps.env === undefined ? {} : { env: deps.env }),
      ...(pollMs === undefined ? {} : { pollMs }),
      onEvent: (event) => {
        if (releasing !== undefined) return
        dispatchDetachedWatcherEvent(event, {
          onCorrelated: (effectiveToolCallId, sourceToolCallId, childId, launch) => {
            if (!agentCalls.has(childId) && !tracked.has(effectiveToolCallId)) spawnTracked(effectiveToolCallId, launch, sourceToolCallId)
          },
          onProgress: (meta, text, channel) => routing.applySubagentProgress(meta, text, { channel, mode: "block" }),
          onTool: (obs) => { routing.routeChildToolUpdate(obs, "idle") },
          onCompleted: (childId, state, summary) => {
            const t = routing.trackedAgent(childId)
            if (t === undefined || t.lifecycle === "terminal" || t.lifecycle === "foreground-ended") return
            routing.finalizeTracked(t, state, summary, { notifyHeld: true })
          },
        })
      },
      onDiagnostic: (entry) => {
        const sanitized = typeof entry.message === "string" ? { ...entry, message: sanitizeUrlsInText(entry.message) } : entry
        deps.journal({ session: owner, foreignSession: foreignSessionID, ...sanitized })
      },
    })
    return detachedWatcher
  }

  const journalIdMismatch = (toolCallId: string, reason: string, detail?: Record<string, unknown>): void =>
    log("foreign-subagent-id-mismatch", { toolCallId, reason, ...(detail ?? {}) })
  const observeLifecycle = (observation: ForeignToolUpdate, meta: UpdateMeta, scope: "active" | "idle"): void => {
    if (releasing !== undefined) return
    const resolvedId = resolveWireSubagentChildId(deps.profile, observation, meta)
    if (resolvedId.kind === "conflict") {
      journalIdMismatch(observation.toolCallId, "conflicting-ids", { ids: resolvedId.ids })
      return
    }
    let t = tracked.get(observation.toolCallId)
    let pendingLaunch: SubagentLaunchMetadata | undefined
    if (t === undefined) {
      if (scope === "idle") return
      const pending = pendingCorrelated.get(observation.toolCallId)
      if (!canLaunchSubagent(deps.profile, observation, meta, pending !== undefined)) {
        trackUncorrelatedSubagent({
          profile: deps.profile,
          hasDetachedWatcher: deps.detachedChildWatcher !== undefined,
          observation,
          meta,
          pendingCorrelated,
          onTrack: (id, launch, opts) => { pendingDetachedIds.add(id); ensureDetachedWatcher()?.track(id, launch, opts) },
          onUntrack: (id) => { pendingDetachedIds.delete(id); detachedWatcher?.untrack(id) },
        })
        return
      }
      pendingLaunch = pending
      pendingCorrelated.delete(observation.toolCallId)
    } else {
      const parent = wireSubagentParent(observation)
      if (parent !== undefined) {
        log("foreign-subagent-parent-mismatch", { toolCallId: observation.toolCallId, subagentParent: parent })
        return
      }
      if (resolvedId.kind === "id" && t.agentId !== undefined && resolvedId.id !== t.agentId) {
        if (t.provisionalId === true && !agentCalls.has(resolvedId.id)) {
          t.agentId = resolvedId.id
          t.provisionalId = false
          agentCalls.set(resolvedId.id, t.toolCallId)
        } else {
          journalIdMismatch(observation.toolCallId, "tracked-id-mismatch", { expected: t.agentId, received: resolvedId.id })
          return
        }
      }
      if (t.lifecycle === "foreground-ended") return
      if (t.lifecycle === "terminal") {
        if (t.turnEnded === true && scope === "active") {
          if (resolvedId.kind === "id") {
            const retryOwner = agentCalls.get(resolvedId.id)
            if (retryOwner !== undefined && retryOwner !== observation.toolCallId) {
              journalIdMismatch(observation.toolCallId, "agent-id-already-owned", { agentId: resolvedId.id, ownerToolCallId: retryOwner })
              return
            }
          }
          const state = subagentTerminalState(observation, meta)
          if (state !== undefined) {
            t.turnEnded = false
            routing.finalizeTracked(t, state, subagentResultText(deps.profile, observation, meta))
          }
        }
        return
      }
    }
    const launch = mergeLaunchMetadata(pendingLaunch, subagentLaunchMetadata(deps.profile, observation, meta))
    if (launch.agentId !== undefined) {
      const existingOwner = agentCalls.get(launch.agentId)
      if (existingOwner !== undefined && existingOwner !== observation.toolCallId) {
        const prior = tracked.get(existingOwner)
        if (prior?.lifecycle === "terminal") {
          agentCalls.set(launch.agentId, observation.toolCallId)
        } else {
          journalIdMismatch(observation.toolCallId, "agent-id-already-owned", { agentId: launch.agentId, ownerToolCallId: existingOwner })
          return
        }
      }
    }
    t ??= spawnTracked(observation.toolCallId, launch)
    if (meta.subagentPaused === true) t.paused = true
    if (t.lifecycle === "running") {
      t.agentId ??= launch.agentId
      t.title ??= launch.title
      const becameBackground = !t.background && (launch.background || meta.subagentAsync === true)
      t.background ||= launch.background || meta.subagentAsync === true
      if (becameBackground) {
        t.replay.markBackground()
        deps.onChildBackgrounded?.(t.childID)
      }
      if (launch.extraMetadata !== undefined) t.extraMetadata = { ...launch.extraMetadata, ...(t.extraMetadata ?? {}) }
      if (t.agentId !== undefined && !agentCalls.has(t.agentId)) agentCalls.set(t.agentId, t.toolCallId)
    }
    const state = subagentTerminalState(observation, meta)
    if (state === undefined) {
      requestChildRouteDetach(t)
      return
    }
    if (state === "completed" && (t.background || meta.subagentAsync === true) && meta.subagentCompleted === undefined) {
      if (t.lifecycle !== "running") return
      t.lifecycle = "launch-acknowledged"
      t.replay.markBackground()
      deps.onChildBackgrounded?.(t.childID)
      const text = subagentResultText(deps.profile, observation, meta)
      if (text !== "") t.replay.pushText(text, "text", "block")
      requestChildRouteDetach(t)
      return
    }
    routing.finalizeTracked(t, state, subagentResultText(deps.profile, observation, meta))
  }

  const observe = (observation: ForeignToolUpdate, meta: UpdateMeta): void => observeLifecycle(observation, meta, "active")
  const observeLifecycleEvent = (meta: UpdateMeta, options?: ForeignSubagentLifecycleOptions): void => {
    if (releasing !== undefined || meta.subagentIdConflict === true) return
    const started = meta.subagentStarted
    const completed = meta.subagentCompleted
    const agentId = started?.agentId ?? completed?.agentId ?? meta.subagentId ?? meta.subagentSessionId
    const toolCallId = options?.toolCallId ?? meta.subagentToolCallId ?? agentId
    if (agentId === undefined && toolCallId === undefined) return
    const terminalState: SubagentTerminal | undefined =
      options?.terminalState ??
      (meta.canceled === true ? "cancelled" : completed !== undefined ? (completed.success === false ? "error" : "completed") : undefined)

    if (terminalState !== undefined) {
      const target = routing.trackedAgent(agentId) ?? (toolCallId === undefined ? undefined : tracked.get(toolCallId))
      if (target === undefined || target.lifecycle === "terminal" || target.lifecycle === "foreground-ended") return
      const summary = sanitizeSubagentOptional(options?.summary ?? completed?.summary ?? "") ?? ""
      routing.finalizeTracked(target, terminalState, summary)
      return
    }

    const effectiveCallId = toolCallId ?? agentId
    if (effectiveCallId === undefined) return
    const pending = pendingCorrelated.get(effectiveCallId)
    if (pending !== undefined) pendingCorrelated.delete(effectiveCallId)
    let t = tracked.get(effectiveCallId) ?? routing.trackedAgent(agentId)
    const rawProfile = options?.profile ?? started?.profile
    const rawTitle = options?.title ?? started?.title
    const rawModel = options?.model ?? started?.model
    const rawTask = options?.task ?? started?.task
    const title = formatForeignChildTitle({
      ...(pending?.cardDescription === undefined ? {} : { cardDescription: pending.cardDescription }),
      ...(rawTitle === undefined ? {} : { startedTitle: rawTitle }),
      ...(rawProfile === undefined ? {} : { subagentType: rawProfile }),
      preserveCardPrefix: true,
    })
    const launch = mergeLaunchMetadata(pending, {
      ...(agentId === undefined ? {} : { agentId }),
      ...(title === undefined ? {} : { title }),
      ...(rawTask === undefined ? {} : { task: sanitizeSubagentOptional(rawTask) }),
      background: options?.background === true || started?.isBackground === true || meta.subagentAsync === true,
      ...(rawProfile !== undefined || rawModel !== undefined
        ? {
            extraMetadata: {
              ...(rawProfile === undefined ? {} : { typeName: rawProfile }),
              ...(rawModel === undefined ? {} : { model: rawModel }),
            },
          }
        : {}),
    })
    t ??= spawnTracked(effectiveCallId, launch)
    if (!t.background && launch.background) {
      t.background = true
      t.replay.markBackground()
      deps.onChildBackgrounded?.(t.childID)
    }
    if (launch.title !== undefined) t.title = launch.title
    if (launch.task !== undefined) t.task = launch.task
    if (launch.extraMetadata !== undefined) t.extraMetadata = { ...(t.extraMetadata ?? {}), ...launch.extraMetadata }
    if (agentId !== undefined) {
      t.agentId ??= agentId
      agentCalls.set(agentId, t.toolCallId)
    }
    if (meta.subagentPaused === true) t.paused = true
    if (meta.subagentSessionId !== undefined) {
      const alreadyRegistered = t.subagentSessionId === meta.subagentSessionId
      t.subagentSessionId = meta.subagentSessionId
      agentCalls.set(meta.subagentSessionId, t.toolCallId)
      const control = childControls.get(t)
      if (!alreadyRegistered && control !== undefined) {
        const registeredAgent = agentId ?? meta.subagentSessionId
        const resolveLive = deps.resolveChildLiveTurn
        deps.onRegisterChildSession?.(meta.subagentSessionId, {
          parentForeignSessionId: foreignSessionID, parentNativeSessionId: owner, childSessionID: t.childID,
          agentId: registeredAgent, launchId: t.toolCallId,
          routeLifetime: childRouteLifetimeFor({ background: t.background, paused: t.paused === true }),
          ...(resolveLive === undefined ? {} : {
            resolveFsLiveTurn: () => resolveLive({
              childSessionID: t.childID, agentId: registeredAgent, launchId: t.toolCallId, signal: control.abortController.signal,
            }),
          }),
          bootstrapReady: control.bootstrapReady, abortController: control.abortController,
        })
      }
    }
    requestChildRouteDetach(t)
  }
  const flush = (opts?: { readonly cancelled?: boolean }): void => {
    if (releasing !== undefined) return
    pendingCorrelated.clear()
    detachedWatcher?.notifyTurnEnded()
    for (const id of pendingDetachedIds) if (detachedWatcher?.hasPending(id) !== true) pendingDetachedIds.delete(id)
    const cancelled = opts?.cancelled === true
    for (const t of tracked.values()) {
      if (t.lifecycle === "terminal") { t.turnEnded = true; continue }
      if (t.lifecycle !== "running") continue
      const detached = cancelled ? heldChildDetached(t, deps.isChildDetachedAndLive) : (t.background || t.paused === true)
      if (detached) continue
      routing.finalizeTracked(t, cancelled ? "cancelled" : "error", "", { lifecycle: "foreground-ended" })
    }
  }
  const hasActiveOrPendingDetached = (): boolean =>
    pendingDetachedIds.size > 0 ||
    [...tracked.values()].some((t) => t.lifecycle === "running" || t.lifecycle === "launch-acknowledged")

  const drain = async (opts?: { readonly poll?: boolean }): Promise<void> => {
    // A trailing drain after flush() only awaits persistence queues; disk polling
    // is needed only while a launch can still correlate.
    if (opts?.poll !== false && detachedWatcher !== undefined && releasing === undefined && hasActiveOrPendingDetached()) await detachedWatcher.pollNow()
    await Promise.all([...tracked.values()].map((t) => t.queue))
  }
  const release = (): Promise<void> => {
    if (releasing !== undefined) return releasing
    detachedWatcher?.stop()
    for (const t of tracked.values()) {
      t.openTools.clear()
      const control = childControls.get(t)
      if (control !== undefined) {
        control.settleBootstrap(false)
        if (!control.abortController.signal.aborted) {
          control.abortController.abort(new Error("foreign subagent tracker released"))
        }
      }
      if (t.subagentSessionId !== undefined) deps.onUnregisterChildSession?.(t.subagentSessionId)
      if (!t.replay.isSettled()) {
        t.replay.settle({ kind: "parent-evicted" })
        deps.replay.markTerminalPersisted(t.childID)
      }
    }
    releasing = drain({ poll: false }).then(() => {
      heldSink = undefined
      for (const store of [tracked, sourceChildren, pendingCorrelated, pendingDetachedIds, agentCalls, seenProgress, childTools, journaledOrphans]) store.clear()
    })
    return releasing
  }

  const hasActiveForegroundSubagents = (): boolean =>
    releasing === undefined && (
      [...pendingCorrelated.values()].some((launch) => !launch.background || detachedWatcher !== undefined) ||
      [...pendingDetachedIds].some((id) => detachedWatcher?.hasPending(id) === true) ||
      [...tracked.values()].some((t) => t.lifecycle === "running" && t.paused !== true && (!t.background || detachedWatcher !== undefined))
    )

  return {
    observe, observeTool: (observation, ownerScope) => routing.routeChildToolUpdate(observation, "active", ownerScope), observeLifecycleEvent,
    idleUpdate: (update, meta) => {
      routing.handleIdleSubagentUpdate(update, meta, {
        observeLifecycleEvent: (eventMeta) => observeLifecycleEvent(eventMeta),
        observeLifecycle: (observation, eventMeta) => observeLifecycle(observation, eventMeta, "idle"),
      })
    },
    progress: routing.applySubagentProgress, flush, drain, release, hasActiveForegroundSubagents,
    bindHeldSink: (sink) => { heldSink = sink },
    heldOutcome: (sourceToolCallId, cancelled) => heldOutcome(sourceToolCallId, cancelled, true),
  }
}
