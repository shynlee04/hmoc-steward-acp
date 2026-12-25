import type { SessionUpdate, UpdateMeta } from "../../acp"
import { asPlainRecord, isPlainRecord } from "../../protocol/plain-record"

const hasPositiveMethodFlag = (raw: unknown): boolean => {
  if (raw === true) return true
  if (!isPlainRecord(raw)) return false
  if (raw["supported"] === false || raw["enabled"] === false || raw["compact"] === false || raw["method"] === false) {
    return false
  }
  if (raw["updatesOnly"] === true || raw["updates_only"] === true) return false
  if (Array.isArray(raw["methods"])) {
    return raw["methods"].some((entry) => entry === "session/compact")
  }
  const keys = Object.keys(raw)
  if (keys.length === 0) return true
  if (raw["compact"] === true || isPlainRecord(raw["compact"]) || raw["method"] === true || raw["method"] === "session/compact") {
    return true
  }
  if (keys.every((k) => k === "updates" || k === "notifications" || k === "chunks" || k === "streaming")) {
    return false
  }
  return true
}

// Positive native `session/compact` method capability only; generic update-only
// flags never confer native RPC compaction authority.
export const hasPositiveNativeCompactionCapability = (agentCapabilities: unknown): boolean => {
  const caps = asPlainRecord(agentCapabilities)
  if (caps === undefined) return false
  const sessionCaps = asPlainRecord(caps["sessionCapabilities"])
  const sessionObj = asPlainRecord(caps["session"])
  return (
    hasPositiveMethodFlag(caps["compaction"]) ||
    hasPositiveMethodFlag(sessionCaps?.["compact"]) ||
    hasPositiveMethodFlag(sessionCaps?.["compaction"]) ||
    hasPositiveMethodFlag(sessionObj?.["compact"]) ||
    hasPositiveMethodFlag(sessionObj?.["compaction"])
  )
}

export interface CompactionToolTracker {
  readonly onToolUpdate: (update: SessionUpdate, meta: UpdateMeta) => void
  readonly verdict: () =>
    | { readonly ok: true; readonly observedTool: boolean }
    | { readonly ok: false; readonly reason: string }
}

const isLegacyCompactionToolTitle = (title: unknown): boolean => {
  if (typeof title !== "string") return false
  const normalized = title.trim().toLowerCase()
  return normalized === "compact conversation" || normalized === "compacting conversation"
}

export const createCompactionToolTracker = (): CompactionToolTracker => {
  const states = new Map<string, "open" | "completed" | "failed" | "cancelled">()
  let observedAny = false

  return {
    onToolUpdate: (update, meta) => {
      if (meta.subagentParent !== undefined) return
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return
      const id = typeof update.toolCallId === "string" && update.toolCallId.trim() !== "" ? update.toolCallId : undefined
      if (id === undefined) return
      const known = states.has(id)
      const isCompactTool = known || isLegacyCompactionToolTitle(update.title) || meta.compactionCompleted === true
      if (!isCompactTool) return
      observedAny = true
      const status = typeof update.status === "string" ? update.status.trim().toLowerCase() : undefined
      if (status === "completed") states.set(id, "completed")
      else if (status === "failed" || status === "error") states.set(id, "failed")
      else if (status === "cancelled" || status === "canceled" || meta.canceled === true) states.set(id, "cancelled")
      else if (!known) states.set(id, "open")
    },
    verdict: () => {
      if (!observedAny) return { ok: true, observedTool: false }
      for (const state of states.values()) {
        if (state === "failed" || state === "cancelled") {
          return { ok: false, reason: `compaction-tool-${state}` }
        }
        if (state === "open") {
          return { ok: false, reason: "compaction-tool-unsettled" }
        }
      }
      return { ok: true, observedTool: true }
    },
  }
}
