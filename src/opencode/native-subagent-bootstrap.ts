import type { ForeignSubagentReplayChannel } from "./foreign-subagent-replay"
import { sanitizeUrlsInText } from "./native-observation-format"
import {
  createForeignSubagentChildBinding,
  FOREIGN_SUBAGENT_TASK_KIND,
  FOREIGN_SUBAGENT_TASK_SOURCE,
  ownedSubagentBinding,
  ownsForeignChildSession,
  sanitizeSubagentExtraMetadata,
  sanitizeSubagentOptional,
  type ForeignSubagentBindingRead,
  type ForeignSubagentTrackerDeps,
  type SubagentLaunchMetadata,
} from "./native-subagent-format"

export interface ForeignSubagentBootstrapTarget {
  readonly toolCallId: string
  readonly childID: string
  readonly replay: ForeignSubagentReplayChannel
  readonly agentId?: string
  readonly title?: string
  readonly task?: string
  readonly extraMetadata?: SubagentLaunchMetadata["extraMetadata"]
}

export interface ForeignSubagentBootstrapContext {
  readonly owner: string
  readonly foreignSessionID: string
  readonly deps: Pick<ForeignSubagentTrackerDeps, "port" | "profile" | "storage" | "read" | "persist" | "bindingKey" | "replay">
  readonly isAborted: (target: ForeignSubagentBootstrapTarget) => boolean
  readonly log: (event: string, fields?: Record<string, unknown>) => void
  readonly onSessionReady?: (target: ForeignSubagentBootstrapTarget, ready: boolean) => void
}

const ownedBinding = (
  ctx: ForeignSubagentBootstrapContext,
  t: ForeignSubagentBootstrapTarget,
  read: ForeignSubagentBindingRead,
) => ownedSubagentBinding(t, ctx.owner, ctx.foreignSessionID, ctx.deps.profile.id, read)

export const persistForeignSubagentStatus = async (
  ctx: ForeignSubagentBootstrapContext,
  t: ForeignSubagentBootstrapTarget,
  nextStatus: "idle" | "failed",
  allowLateJournal: boolean,
): Promise<void> => {
  const key = ctx.deps.bindingKey(t.childID)
  const prior = ownedBinding(ctx, t, ctx.deps.read(await ctx.deps.storage.get(key)))
  if (prior === undefined) return
  if (prior.sub.status !== "running") {
    if (allowLateJournal) {
      ctx.log("foreign-subagent-late-settle", {
        toolCallId: t.toolCallId,
        childSession: t.childID,
        status: prior.sub.status,
      })
    }
    return
  }
  await ctx.deps.persist(key, (current) => {
    const latest = ownedBinding(ctx, t, current)
    if (latest === undefined || latest.sub.status !== "running") return undefined
    return { ...latest.binding, foreignSubagent: { ...latest.sub, status: nextStatus } }
  })
}

export const ensureForeignSubagentChildSession = async (
  ctx: ForeignSubagentBootstrapContext,
  t: ForeignSubagentBootstrapTarget,
): Promise<void> => {
  let readyNotified = false
  const notifyReady = (ready: boolean): void => {
    if (readyNotified) return
    readyNotified = true
    ctx.onSessionReady?.(t, ready)
  }
  try {
    if (ctx.isAborted(t)) { t.replay.dispose(); return }
    const { deps, owner, foreignSessionID, log } = ctx
    const key = deps.bindingKey(t.childID)
    const existing = deps.read(await deps.storage.get(key))
    if (ctx.isAborted(t)) { t.replay.dispose(); return }
    if (existing.kind === "ok") {
      t.replay.dispose()
      if (ownedBinding(ctx, t, existing) !== undefined) {
        notifyReady(true)
        return
      }
      log("foreign-subagent-unowned-id", { toolCallId: t.toolCallId, childSession: t.childID })
      return
    }
    if (existing.kind === "corrupt") {
      t.replay.dispose()
      log("foreign-subagent-unowned-id", { toolCallId: t.toolCallId, childSession: t.childID, reason: "corrupt" })
      return
    }
    const cleanTitle = sanitizeSubagentOptional(t.title)
    const cleanExtra = sanitizeSubagentExtraMetadata(t.extraMetadata)
    const taskPrompt =
      sanitizeUrlsInText(t.task ?? "").trim() ||
      cleanTitle?.trim() ||
      sanitizeSubagentOptional(t.agentId)?.trim() ||
      `Foreign subagent (${sanitizeUrlsInText(t.toolCallId)})`
    let info: Awaited<ReturnType<typeof deps.port.create>>
    try {
      info = await deps.port.create({
        id: t.childID,
        parentID: owner,
        title: cleanTitle ?? sanitizeSubagentOptional(t.agentId) ?? sanitizeUrlsInText(t.toolCallId),
        agent: deps.profile.internalAgent,
        model: { id: deps.profile.sentinelModel, providerID: deps.profile.provider },
        metadata: {
          source: "native-delegation",
          foreignSubagent: {
            parentSessionID: owner,
            foreignSessionId: foreignSessionID,
            toolCallId: t.toolCallId,
            ...(cleanExtra ?? {}),
          },
        },
      })
    } catch (error) {
      t.replay.dispose()
      throw error
    }
    if (ctx.isAborted(t)) { t.replay.dispose(); return }
    if (!ownsForeignChildSession(t, owner, foreignSessionID, info)) {
      log("foreign-subagent-unowned-id", { toolCallId: t.toolCallId, childSession: t.childID, reason: "collision" })
      t.replay.dispose()
      return
    }
    const bound = createForeignSubagentChildBinding(
      deps.profile.id, t.childID, foreignSessionID, owner, t.toolCallId, t.agentId, cleanTitle, t.replay.promptId,
    )
    deps.replay.register(t.childID, t.replay)
    if (!deps.replay.has(t.childID)) { t.replay.dispose(); return }
    let wrote = false
    try {
      await deps.persist(key, (current) => {
        if (current.kind !== "absent" || ctx.isAborted(t) || !deps.replay.has(t.childID)) return undefined
        wrote = true
        return bound
      })
    } catch (error) {
      deps.replay.unregister(t.childID)
      throw error
    }
    if (!wrote || ctx.isAborted(t) || !deps.replay.has(t.childID)) {
      deps.replay.unregister(t.childID)
      return
    }
    // Notify bootstrapReady once ses_fsub* is created and persisted, before port.prompt,
    // so Mode-B asks never deadlock waiting for replay prompt delivery.
    notifyReady(true)
    try {
      await deps.port.prompt({
        sessionID: t.childID,
        id: t.replay.promptId,
        text: taskPrompt,
        metadata: { source: FOREIGN_SUBAGENT_TASK_SOURCE, kind: FOREIGN_SUBAGENT_TASK_KIND },
        delivery: "steer",
        resume: true,
      })
      deps.replay.markPrompted(t.childID)
    } catch (error) {
      log("foreign-subagent-replay-prompt-failed", {
        toolCallId: t.toolCallId,
        childSession: t.childID,
        message: sanitizeUrlsInText(error instanceof Error ? error.message : String(error)),
      })
      deps.replay.unregister(t.childID)
      await persistForeignSubagentStatus(ctx, t, "failed", false)
    }
  } finally {
    notifyReady(false)
  }
}
