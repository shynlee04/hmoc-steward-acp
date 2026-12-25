import { foreignToolUpdate, type ForeignToolUpdate, type SessionUpdate, type UpdateMeta } from "../acp"
import type { ForeignSubagentReplayChannel, ReplayProgressChannel, ReplayProgressMode } from "./foreign-subagent-replay"
import { sanitizeUrlsInText } from "./native-observation-format"
import {
  extractIdleUpdateText,
  subagentTerminalState,
  wireSubagentParent,
  type HeldSubagentOutcome,
  type SubagentLaunchMetadata,
  type SubagentTerminal,
} from "./native-subagent-format"
import { toolKey, type OwnerScope } from "./tool-owner"

export interface TrackedSubagent {
  readonly toolCallId: string
  readonly sourceToolCallId: string
  readonly digest: string
  readonly childID: string
  readonly replay: ForeignSubagentReplayChannel
  agentId?: string
  title?: string
  task?: string
  background: boolean
  extraMetadata?: SubagentLaunchMetadata["extraMetadata"]
  lifecycle: "running" | "launch-acknowledged" | "foreground-ended" | "terminal"
  terminalState?: SubagentTerminal
  terminalSummary?: string
  turnEnded?: boolean
  paused?: boolean
  provisionalId?: boolean
  subagentSessionId?: string
  readonly openTools: Set<ChildTool>
  queue: Promise<void>
}

export interface ChildTool {
  readonly owner: TrackedSubagent
  readonly id: string
  readonly ownerScope: OwnerScope
  state: "waiting" | "open" | "terminal"
}

export type FinalizeLifecycle = "terminal" | "foreground-ended"

export interface FinalizeOptions {
  readonly lifecycle?: FinalizeLifecycle
  // Multi-child swarms hold the parent spawn-ack until every sibling child
  // settles; a single child's finalize reports its own held outcome.
  readonly notifyHeld?: boolean
}

export interface IdleUpdateHandlers {
  readonly observeLifecycleEvent: (meta: UpdateMeta) => void
  readonly observeLifecycle: (observation: ForeignToolUpdate, meta: UpdateMeta) => void
}

export interface SubagentRoutingPorts {
  readonly tracked: Map<string, TrackedSubagent>
  readonly pendingCorrelated: Map<string, SubagentLaunchMetadata>
  readonly agentCalls: Map<string, string>
  readonly seenProgress: Map<string, Set<string>>
  readonly childTools: Map<string, ChildTool>
  readonly journaledOrphans: Set<string>
  readonly ownerScopeFor: (input: {
    readonly child?: TrackedSubagent
    readonly agentId?: string
    readonly toolCallId: string
  }) => OwnerScope | undefined
  readonly log: (event: string, fields?: Record<string, unknown>) => void
  readonly isReleasing: () => boolean
  readonly spawnTracked: (toolCallId: string, launch: SubagentLaunchMetadata, sourceToolCallId?: string) => TrackedSubagent
  readonly settleChild: (t: TrackedSubagent, state: SubagentTerminal, summary: string) => void
  readonly heldOutcome: (sourceToolCallId: string, cancelled: boolean, atTurnEnd: boolean) => HeldSubagentOutcome | undefined
  readonly emitHeld: (sourceToolCallId: string, outcome: HeldSubagentOutcome) => void
}

export interface SubagentRouting {
  readonly trackedAgent: (agentId: string | undefined) => TrackedSubagent | undefined
  readonly finalizeTracked: (
    t: TrackedSubagent,
    state: SubagentTerminal,
    summary: string,
    opts?: FinalizeOptions,
  ) => void
  readonly routeChildToolUpdate: (observation: ForeignToolUpdate, scope: "active" | "idle", ownerScope?: OwnerScope) => boolean
  readonly applySubagentProgress: (
    meta: UpdateMeta,
    rawText: string,
    options?: { readonly channel?: ReplayProgressChannel; readonly mode?: ReplayProgressMode },
  ) => boolean
  readonly handleIdleSubagentUpdate: (
    update: SessionUpdate,
    meta: UpdateMeta,
    handlers: IdleUpdateHandlers,
  ) => void
}

const isRootOwnerScope = (scope: OwnerScope | undefined): boolean =>
  scope !== undefined && scope.childId === null && scope.launchId === "root"

export const createSubagentRouting = (ports: SubagentRoutingPorts): SubagentRouting => {
  const { tracked, pendingCorrelated, agentCalls, seenProgress, childTools, journaledOrphans, log } = ports

  const trackedAgent = (agentId: string | undefined): TrackedSubagent | undefined => {
    if (agentId === undefined) return undefined
    const callId = agentCalls.get(agentId)
    if (callId === undefined) return undefined
    return tracked.get(callId)
  }

  const finalizeTracked = (
    t: TrackedSubagent,
    state: SubagentTerminal,
    summary: string,
    opts?: FinalizeOptions,
  ): void => {
    t.lifecycle = opts?.lifecycle ?? "terminal"
    t.terminalState = state
    t.terminalSummary = summary
    ports.settleChild(t, state, summary)
    if (opts?.notifyHeld === true) {
      const outcome = ports.heldOutcome(t.sourceToolCallId, state === "cancelled", false)
      if (outcome !== undefined) ports.emitHeld(t.sourceToolCallId, outcome)
    }
  }

  // Mode A stamps child tools/chunks with `parentToolUseId = launchToolCallId`
  // before any `agentId` arrives. Promote the pending launch into a provisional child
  // so inner tools route to `ses_fsub*` instead of leaking into the parent timeline.
  const resolveOrPromoteParent = (parent: string | undefined, scope: "active" | "idle"): TrackedSubagent | undefined => {
    const existing = trackedAgent(parent)
    if (existing !== undefined) return existing
    if (parent === undefined || scope !== "active") return undefined
    const pending = pendingCorrelated.get(parent)
    if (pending === undefined) return undefined
    pendingCorrelated.delete(parent)
    const promoted = ports.spawnTracked(parent, { ...pending, agentId: parent })
    promoted.provisionalId = true
    return promoted
  }

  const orphan = (toolCallId: string, subagentParent?: string, ownerScope?: OwnerScope): void => {
    const key = ownerScope === undefined
      ? JSON.stringify([null, toolCallId, subagentParent ?? null])
      : toolKey(ownerScope, toolCallId)
    if (journaledOrphans.has(key)) return
    journaledOrphans.add(key)
    log("foreign-subagent-tool-orphan", { toolCallId, subagentParent })
  }

  const routeChildToolUpdate = (
    observation: ForeignToolUpdate,
    scope: "active" | "idle",
    ownerScopeOverride?: OwnerScope,
  ): boolean => {
    if (ports.isReleasing()) return false
    const id = observation.toolCallId
    const parent = wireSubagentParent(observation)
    if (parent === undefined) {
      if (isRootOwnerScope(ownerScopeOverride) && observation.event === "call") return false
      if (tracked.has(id) || pendingCorrelated.has(id)) return false
    }
    let tool: ChildTool | undefined
    let owner: TrackedSubagent | undefined
    let ownerScope: OwnerScope | undefined
    if (parent !== undefined) {
      owner = resolveOrPromoteParent(parent, scope)
      if (owner === undefined) {
        if (
          ownerScopeOverride === undefined &&
          observation.event === "update" &&
          [...childTools.values()].some((entry) => entry.id === id)
        ) {
          log("foreign-subagent-parent-mismatch", { toolCallId: id, subagentParent: parent })
          return true
        }
        ownerScope = ports.ownerScopeFor({ agentId: parent, toolCallId: id })
        if (scope === "active") orphan(id, parent, ownerScope)
        return false
      }
      ownerScope = ports.ownerScopeFor({
        child: owner,
        agentId: owner.agentId ?? parent,
        toolCallId: owner.toolCallId,
      })
    } else if (ownerScopeOverride !== undefined && !isRootOwnerScope(ownerScopeOverride)) {
      ownerScope = ownerScopeOverride
      tool = childTools.get(toolKey(ownerScope, id))
      owner = tool?.owner
    } else {
      const matches = [...childTools.values()].filter((entry) => entry.id === id)
      if (matches.length > 1 || (matches.length === 1 && observation.event === "call")) {
        log("foreign-subagent-parent-mismatch", { toolCallId: id })
        return true
      }
      tool = matches[0]
      owner = tool?.owner
      ownerScope = tool?.ownerScope
      if (tool === undefined) return false
    }
    if (owner === undefined || ownerScope === undefined) {
      if (parent !== undefined && scope === "active") orphan(id, parent, ownerScope)
      return false
    }
    const key = toolKey(ownerScope, id)
    tool ??= childTools.get(key)
    if (tool === undefined) {
      tool = { owner, id, ownerScope, state: "waiting" }
      childTools.set(key, tool)
    } else if (tool.owner !== owner) {
      log("foreign-subagent-parent-mismatch", { toolCallId: id, ...(parent === undefined ? {} : { subagentParent: parent }) })
      return true
    }
    if (tool.state === "terminal") return true
    const t = tool.owner
    if (observation.event === "call" && tool.state === "waiting") {
      tool.state = "open"
      t.openTools.add(tool)
    }
    t.replay.pushTool(observation, ownerScope)
    const terminal = subagentTerminalState(observation, {})
    if (terminal === undefined) return true
    if (tool.state === "waiting") orphan(id, parent, ownerScope)
    if (t.lifecycle === "terminal" || t.lifecycle === "foreground-ended") {
      log("foreign-subagent-late-tool", { childSession: t.childID, toolCallId: id })
    }
    tool.state = "terminal"
    t.openTools.delete(tool)
    return true
  }

  const applySubagentProgress = (
    meta: UpdateMeta,
    rawText: string,
    options?: { readonly channel?: ReplayProgressChannel; readonly mode?: ReplayProgressMode },
  ): boolean => {
    if (rawText === "" || ports.isReleasing()) return false
    const t = resolveOrPromoteParent(meta.subagentParent, "active")
    if (t === undefined || (t.lifecycle !== "running" && t.lifecycle !== "launch-acknowledged")) return false
    const channel = options?.channel ?? "text"
    const mode = options?.mode ?? "block"
    const text = sanitizeUrlsInText(rawText)
    if (text === "") return false
    if (mode === "block") {
      const seen = seenProgress.get(t.toolCallId) ?? new Set<string>()
      seenProgress.set(t.toolCallId, seen)
      const dedupKey = `${channel}:${text}`
      if (seen.has(dedupKey)) {
        log("foreign-subagent-progress-duplicate", { toolCallId: t.toolCallId, childSession: t.childID, bytes: text.length })
        return true
      }
      seen.add(dedupKey)
    }
    t.replay.pushText(text, channel, mode)
    return true
  }

  const handleIdleSubagentUpdate = (
    update: SessionUpdate,
    meta: UpdateMeta,
    handlers: IdleUpdateHandlers,
  ): void => {
    if (update.sessionUpdate === "subagent_update" || update.sessionUpdate === "subagent_spawned" || update.sessionUpdate === "subagent_state_update") {
      handlers.observeLifecycleEvent(meta)
      return
    }
    const observation = foreignToolUpdate(update, meta)
    if (observation !== undefined) {
      if (!routeChildToolUpdate(observation, "idle")) handlers.observeLifecycle(observation, meta)
      return
    }
    const extracted = extractIdleUpdateText(update)
    if (extracted === undefined) return
    applySubagentProgress(meta, extracted.text, { channel: extracted.channel, mode: extracted.mode })
    const target = update.sessionUpdate === "session_message" ? trackedAgent(meta.subagentParent) : undefined
    if (target !== undefined && (target.lifecycle === "running" || target.lifecycle === "launch-acknowledged")) {
      finalizeTracked(target, "completed", "")
    }
  }

  return { trackedAgent, finalizeTracked, routeChildToolUpdate, applySubagentProgress, handleIdleSubagentUpdate }
}
