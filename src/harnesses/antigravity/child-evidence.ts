import type { ChildProgress, DetachedSubagentTerminal } from "../../core/detached-subagent-watcher"
import {
  antigravityTerminalFromRecord,
  isAntigravityForceCancelNotice,
  matchAntigravityChildSystemNotice,
  type AntigravityInboxMessage,
  type AntigravitySubagentRecord,
  type AntigravitySwarmMember,
} from "./child-disk"

export interface AntigravityChildEvidenceInput {
  readonly childId: string
  readonly isSwarm: boolean
  readonly swarm: AntigravitySwarmMember | undefined
  readonly record: AntigravitySubagentRecord | undefined
  readonly parentInbox: readonly AntigravityInboxMessage[] | undefined
  readonly transcriptCanceled: boolean
  readonly launchTimestampMs?: number
  readonly launchMtimeMs?: number
  readonly priorPollForceCancelIds: ReadonlySet<string>
  readonly seenForceCancelIds: ReadonlySet<string>
}

export interface AntigravityDirectDelivery {
  readonly key: string
  readonly text: string
}

export interface AntigravityProgressEvidence extends ChildProgress {
  readonly key: string
}

export interface AntigravityChildEvidence {
  readonly progress: readonly AntigravityProgressEvidence[]
  readonly deliveries: readonly AntigravityDirectDelivery[]
  readonly terminal?: {
    readonly state: DetachedSubagentTerminal
    readonly summary: string
    readonly forceCanceled: boolean
  }
}

const antigravityInboxMessageKey = (message: AntigravityInboxMessage): string =>
  JSON.stringify([message.id ?? null, message.sender, message.timestamp ?? null, message.mtimeMs ?? null, message.content ?? ""])

const hasNewForceCancel = (
  parentInbox: readonly AntigravityInboxMessage[] | undefined,
  input: AntigravityChildEvidenceInput,
): boolean =>
  (parentInbox ?? []).some((message) => {
    if (!isAntigravityForceCancelNotice(message)) return false
    const noticeMs = message.timestamp === undefined ? Number.NaN : Date.parse(message.timestamp)
    if (input.launchTimestampMs !== undefined && Number.isFinite(noticeMs)) {
      return noticeMs >= input.launchTimestampMs
    }
    if (message.id !== undefined && input.priorPollForceCancelIds.has(message.id)) return false
    if (input.launchMtimeMs !== undefined && message.mtimeMs !== undefined && message.mtimeMs !== input.launchMtimeMs) {
      return message.mtimeMs > input.launchMtimeMs
    }
    return message.id === undefined || !input.seenForceCancelIds.has(message.id)
  })

export const foldAntigravityChildEvidence = (
  input: AntigravityChildEvidenceInput,
): AntigravityChildEvidence => {
  const progress: AntigravityProgressEvidence[] = []
  const deliveries: AntigravityDirectDelivery[] = []
  const terminalCandidates: Array<{ readonly state: DetachedSubagentTerminal; readonly summary?: string; readonly forceCanceled?: boolean }> = []
  const diskState = antigravityTerminalFromRecord(input.record?.state)
  if (diskState !== undefined) terminalCandidates.push({ state: diskState })
  if (input.swarm !== undefined) {
    if (input.swarm.killed) terminalCandidates.push({ state: "cancelled" })
    else if (input.swarm.stopped) terminalCandidates.push({ state: "completed" })
  }
  for (const message of input.parentInbox ?? []) {
    if (message.sender !== input.childId) continue
    deliveries.push({ key: antigravityInboxMessageKey(message), text: message.content ?? "" })
  }
  if (input.parentInbox !== undefined) {
    let errorNotice: string | undefined
    for (const message of input.parentInbox) {
      const matched = matchAntigravityChildSystemNotice(message, input.childId)
      if (matched === undefined) continue
      if (matched.state === "error") {
        errorNotice = matched.content
        continue
      }
      progress.push({
        kind: "progress",
        childId: input.childId,
        text: matched.content,
        channel: "text",
        key: antigravityInboxMessageKey(message),
      })
    }
    if (errorNotice !== undefined) terminalCandidates.push({ state: "error", summary: errorNotice })
    if (hasNewForceCancel(input.parentInbox, input)) {
      terminalCandidates.push({ state: "cancelled", forceCanceled: true })
    }
  }
  if (input.transcriptCanceled) terminalCandidates.push({ state: "cancelled" })
  const states = new Set(terminalCandidates.map((candidate) => candidate.state))
  if (states.size !== 1) return { progress, deliveries }
  const state = terminalCandidates[0]!.state
  const summary = terminalCandidates.map((candidate) => candidate.summary ?? "").find((value) => value !== "") ?? ""
  return {
    progress,
    deliveries,
    terminal: {
      state,
      summary,
      forceCanceled: terminalCandidates.some((candidate) => candidate.forceCanceled === true),
    },
  }
}
