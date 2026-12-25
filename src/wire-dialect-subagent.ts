import type { SessionUpdate } from "./acp-types"
import type { SubagentCompleted, SubagentStarted, UpdateMeta } from "./wire-dialect-core"
import { asPlainRecord, firstNonBlank, nonBlankString } from "./wire-dialect-output"

export type StandardSubagentStateKind = "active" | "completed" | "failed" | "cancelled" | "unknown"

interface DecodedSubagentState {
  readonly kind: StandardSubagentStateKind
  readonly stopReason?: string
  readonly errorMessage?: string
}

export interface StandardSubagentUpdatePatch {
  readonly childId: string
  readonly sessionId?: string
  readonly title?: string | null
  readonly task?: string | null
  readonly profile?: string | null
  readonly model?: string | null
  readonly background?: boolean | null
  readonly toolCallId?: string | null
  readonly state?: DecodedSubagentState | null
  readonly summary?: string | null
}

interface TrackedSubagentState {
  readonly parentSessionId: string
  readonly childId: string
  sessionId?: string
  title?: string
  task?: string
  profile?: string
  model?: string
  background?: boolean
  toolCallId?: string
  terminated: boolean
}

const decodeOptionalStringOrNull = (
  record: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): { readonly present: false } | { readonly present: true; readonly value: string | null } => {
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue
    const raw = record[key]
    if (raw === null) return { present: true, value: null }
    const text = nonBlankString(raw)
    if (text !== undefined) return { present: true, value: text }
  }
  return { present: false }
}

const classifyStateToken = (
  token: string,
  stopReason?: string,
  errorMessage?: string,
): DecodedSubagentState => {
  const lower = token.trim().toLowerCase()
  if (lower === "running" || lower === "requires_action" || lower === "pending" || lower === "started" || lower === "paused") {
    return { kind: "active" }
  }
  if (lower === "cancelled" || lower === "canceled") {
    return { kind: "cancelled", ...(stopReason === undefined ? {} : { stopReason }), ...(errorMessage === undefined ? {} : { errorMessage }) }
  }
  if (lower === "failed" || lower === "error") {
    return { kind: "failed", ...(stopReason === undefined ? {} : { stopReason }), ...(errorMessage === undefined ? {} : { errorMessage }) }
  }
  if (lower === "idle" || lower === "completed") {
    if (stopReason === "cancelled" || stopReason === "canceled") {
      return { kind: "cancelled", stopReason, ...(errorMessage === undefined ? {} : { errorMessage }) }
    }
    if (stopReason === "error" || stopReason === "failed" || errorMessage !== undefined) {
      return { kind: "failed", ...(stopReason === undefined ? {} : { stopReason }), ...(errorMessage === undefined ? {} : { errorMessage }) }
    }
    return { kind: "completed", ...(stopReason === undefined ? {} : { stopReason }) }
  }
  return { kind: "unknown" }
}

const decodeSubagentState = (
  rec: Readonly<Record<string, unknown>>,
): { readonly present: false } | { readonly present: true; readonly value: DecodedSubagentState | null } => {
  if (Object.hasOwn(rec, "state")) {
    const rawState = rec.state
    if (rawState === null) return { present: true, value: null }
    if (typeof rawState === "string") {
      return rawState.trim() === "" ? { present: true, value: { kind: "unknown" } } : { present: true, value: classifyStateToken(rawState) }
    }
    const stateObj = asPlainRecord(rawState)
    if (stateObj !== undefined) {
      const token = nonBlankString(stateObj.state)
      if (token === undefined) return { present: true, value: { kind: "unknown" } }
      const stopReason = nonBlankString(stateObj.stopReason)?.toLowerCase()
      const errRec = asPlainRecord(stateObj.error)
      const errorMessage = nonBlankString(errRec?.message) ?? nonBlankString(stateObj.error)
      return { present: true, value: classifyStateToken(token, stopReason, errorMessage) }
    }
    return { present: true, value: { kind: "unknown" } }
  }
  if (Object.hasOwn(rec, "status")) {
    const rawStatus = rec.status
    if (rawStatus === null) return { present: true, value: null }
    if (typeof rawStatus === "string" && rawStatus.trim() !== "") {
      return { present: true, value: classifyStateToken(rawStatus) }
    }
    return { present: true, value: { kind: "unknown" } }
  }
  return { present: false }
}

const decodeStandardSubagentUpdate = (update: unknown): StandardSubagentUpdatePatch | undefined => {
  const rec = asPlainRecord(update)
  if (rec?.sessionUpdate !== "subagent_update") return undefined
  const sessionId = nonBlankString(rec.sessionId)
  const fallbackId = firstNonBlank(rec, ["subagentId", "agentId"])
  const childId = sessionId ?? fallbackId
  if (childId === undefined) return undefined

  const title = decodeOptionalStringOrNull(rec, ["title", "name"])
  const task = decodeOptionalStringOrNull(rec, ["task", "prompt", "description"])
  const profile = decodeOptionalStringOrNull(rec, ["profile", "subagentType", "subagent_type", "agentType"])
  const model = decodeOptionalStringOrNull(rec, ["model"])
  const toolCallId = decodeOptionalStringOrNull(rec, ["parentToolCallId", "toolCallId"])
  const summary = decodeOptionalStringOrNull(rec, ["summary", "result"])
  const state = decodeSubagentState(rec)
  const rawBg = Object.hasOwn(rec, "isBackground") ? rec.isBackground : Object.hasOwn(rec, "background") ? rec.background : undefined
  const background = rawBg === null ? null : typeof rawBg === "boolean" ? rawBg : undefined

  return {
    childId,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(title.present ? { title: title.value } : {}),
    ...(task.present ? { task: task.value } : {}),
    ...(profile.present ? { profile: profile.value } : {}),
    ...(model.present ? { model: model.value } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(toolCallId.present ? { toolCallId: toolCallId.value } : {}),
    ...(state.present ? { state: state.value } : {}),
    ...(summary.present ? { summary: summary.value } : {}),
  }
}

export interface SubagentUpdateNormalizer {
  readonly normalize: (parentSessionId: string, update: SessionUpdate, dialectMeta: UpdateMeta) => UpdateMeta
  readonly clearParent: (parentSessionId: string) => void
  readonly clearAll: () => void
}

const applyPatchField = <K extends "title" | "task" | "profile" | "model" | "toolCallId">(
  target: TrackedSubagentState,
  key: K,
  value: string | null | undefined,
): void => {
  if (value === undefined) return
  if (value === null) delete target[key]
  else target[key] = value
}

const buildStartedFromState = (state: TrackedSubagentState): SubagentStarted => ({
  agentId: state.childId,
  ...(state.title === undefined ? {} : { title: state.title }),
  ...(state.task === undefined ? {} : { task: state.task }),
  ...(state.profile === undefined ? {} : { profile: state.profile }),
  ...(state.model === undefined ? {} : { model: state.model }),
  ...(state.background === undefined ? {} : { isBackground: state.background }),
})

export const createSubagentUpdateNormalizer = (): SubagentUpdateNormalizer => {
  const byChildId = new Map<string, TrackedSubagentState>()

  const rejectConflict = (dialectMeta: UpdateMeta): UpdateMeta => {
    const {
      subagentStarted: _s,
      subagentCompleted: _c,
      subagentSessionId: _sid,
      subagentId: _id,
      ...rest
    } = dialectMeta
    return { ...rest, subagentIdConflict: true }
  }

  return {
    normalize: (parentSessionId, update, dialectMeta) => {
      if (update.sessionUpdate === "subagent_update") {
        const patch = decodeStandardSubagentUpdate(update)
        if (patch === undefined) return dialectMeta
        const existing = byChildId.get(patch.childId)
        if (existing !== undefined && existing.parentSessionId !== parentSessionId) {
          return rejectConflict(dialectMeta)
        }
        const tracked: TrackedSubagentState = existing ?? {
          parentSessionId,
          childId: patch.childId,
          ...(patch.sessionId === undefined ? {} : { sessionId: patch.sessionId }),
          terminated: false,
        }
        if (existing === undefined) byChildId.set(patch.childId, tracked)
        if (patch.sessionId !== undefined) tracked.sessionId = patch.sessionId
        applyPatchField(tracked, "title", patch.title)
        applyPatchField(tracked, "task", patch.task)
        applyPatchField(tracked, "profile", patch.profile)
        applyPatchField(tracked, "model", patch.model)
        applyPatchField(tracked, "toolCallId", patch.toolCallId)
        if (patch.background === null) delete tracked.background
        else if (patch.background !== undefined) tracked.background = patch.background

        const stateKind = patch.state?.kind
        const isTerminal = stateKind === "completed" || stateKind === "failed" || stateKind === "cancelled"
        if (tracked.terminated) {
          const { subagentStarted: _s, subagentCompleted: _c, ...rest } = dialectMeta
          return {
            ...rest,
            subagentId: tracked.childId,
            ...(tracked.sessionId === undefined ? {} : { subagentSessionId: tracked.sessionId }),
          }
        }
        if (isTerminal) {
          tracked.terminated = true
          const summary = (patch.summary ?? patch.state?.errorMessage) ?? undefined
          const completed: SubagentCompleted = {
            agentId: tracked.childId,
            success: stateKind === "completed",
            ...(summary === undefined ? {} : { summary }),
          }
          const { subagentStarted: _s, ...rest } = dialectMeta
          return {
            ...rest,
            subagentId: tracked.childId,
            ...(tracked.sessionId === undefined ? {} : { subagentSessionId: tracked.sessionId }),
            ...(tracked.toolCallId === undefined ? {} : { subagentToolCallId: tracked.toolCallId }),
            subagentCompleted: completed,
            ...(stateKind === "cancelled" ? { canceled: true } : {}),
          }
        }
        const { subagentCompleted: _dropCompleted, ...rest } = dialectMeta
        return {
          ...rest,
          subagentId: tracked.childId,
          ...(tracked.sessionId === undefined ? {} : { subagentSessionId: tracked.sessionId }),
          ...(tracked.toolCallId === undefined ? {} : { subagentToolCallId: tracked.toolCallId }),
          subagentStarted: buildStartedFromState(tracked),
        }
      }

      if (update.sessionUpdate === "subagent_spawned" || update.sessionUpdate === "subagent_state_update") {
        const legacyId = dialectMeta.subagentSessionId ?? dialectMeta.subagentId
        if (legacyId === undefined) return dialectMeta
        const existing = byChildId.get(legacyId)
        if (existing !== undefined && existing.parentSessionId !== parentSessionId) {
          return rejectConflict(dialectMeta)
        }
        const tracked: TrackedSubagentState = existing ?? {
          parentSessionId,
          childId: legacyId,
          ...(dialectMeta.subagentSessionId === undefined ? {} : { sessionId: dialectMeta.subagentSessionId }),
          ...(dialectMeta.subagentToolCallId === undefined ? {} : { toolCallId: dialectMeta.subagentToolCallId }),
          terminated: false,
        }
        if (existing === undefined) byChildId.set(legacyId, tracked)
        if (dialectMeta.subagentCompleted !== undefined) {
          if (tracked.terminated) {
            const { subagentCompleted: _c, subagentStarted: _s, ...rest } = dialectMeta
            return rest
          }
          tracked.terminated = true
        }
      }

      return dialectMeta
    },
    clearParent: (parentSessionId) => {
      for (const [childId, entry] of byChildId.entries()) {
        if (entry.parentSessionId === parentSessionId) byChildId.delete(childId)
      }
    },
    clearAll: () => {
      byChildId.clear()
    },
  }
}
