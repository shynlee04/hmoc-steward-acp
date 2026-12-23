import type { SessionCompactionResult } from "@opencode/plugin/promise/session"
import { asPlainRecord } from "../protocol/plain-record"

const MAX_CHILD_LINEAGE_ENTRIES = 16
const MAX_CHILD_LINEAGE_CHARS = 2_048
const MAX_OUTCOME_LINE_CHARS = 120
const MAX_AGENT_CHARS = 64
const MAX_SESSION_ID_CHARS = 96
const LIST_FETCH_LIMIT = 64
const LINEAGE_OPEN_TAG = "<subagent-lineage-index>"
const LINEAGE_CLOSE_TAG = "</subagent-lineage-index>"

export type ChildLineageStatus = "running" | "succeeded" | "failed" | "interrupted" | "idle"

export interface ChildLineageEntry {
  readonly sessionID: string
  readonly agent: string
  readonly status: ChildLineageStatus
  readonly outcome: string
  readonly updatedAt: number
}

export interface ChildLineageIndex {
  readonly totalDirectChildren: number
  readonly omittedCount: number
  readonly entries: readonly ChildLineageEntry[]
  readonly text: string
}

export interface SessionLineageApi {
  readonly list?: (input?: {
    readonly parentID?: string | null
    readonly limit?: number
    readonly order?: "asc" | "desc"
  }) => Promise<unknown>
  readonly get?: (input: { readonly sessionID: string }) => Promise<unknown>
}

interface RawChildCandidate {
  readonly record: Readonly<Record<string, unknown>>
  readonly sessionID: string
  readonly updatedAt: number
  readonly createdAt: number
}

const timestampMs = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value !== "") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

const sanitizeInline = (value: string, maxChars: number): string => {
  const clean = value
    .replace(/<\/?subagent-lineage-index>/gi, "")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
  if (clean.length <= maxChars) return clean
  if (maxChars <= 1) return clean.slice(0, Math.max(0, maxChars))
  return `${clean.slice(0, maxChars - 1)}…`
}

const nonBlankString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined

const deriveChildStatus = (record: Readonly<Record<string, unknown>>): ChildLineageStatus => {
  const time = asPlainRecord(record.time)
  const busy = timestampMs(time?.busy)
  const idle = timestampMs(time?.idle)
  if (busy !== undefined && (idle === undefined || busy > idle)) return "running"
  if (record.outcome === "succeeded" || record.outcome === "failed" || record.outcome === "interrupted") {
    return record.outcome
  }
  return "idle"
}

const defaultOutcomeFor = (status: ChildLineageStatus): string => {
  switch (status) {
    case "running":
      return "in progress"
    case "succeeded":
      return "completed"
    case "failed":
      return "failed"
    case "interrupted":
      return "interrupted"
    case "idle":
      return "idle"
  }
}

const deriveOutcomeLine = (
  record: Readonly<Record<string, unknown>>,
  status: ChildLineageStatus,
): string => {
  const meta = asPlainRecord(record.metadata)
  const raw =
    nonBlankString(meta?.summary) ??
    nonBlankString(meta?.outcomeSummary) ??
    nonBlankString(meta?.result) ??
    nonBlankString(record.title) ??
    defaultOutcomeFor(status)
  const cleaned = sanitizeInline(raw, MAX_OUTCOME_LINE_CHARS)
  return cleaned === "" ? defaultOutcomeFor(status) : cleaned
}

const extractListRows = (raw: unknown): readonly unknown[] => {
  if (Array.isArray(raw)) return raw
  const rec = asPlainRecord(raw)
  return Array.isArray(rec?.data) ? rec.data : []
}

const needsEnrichment = (record: Readonly<Record<string, unknown>>): boolean =>
  nonBlankString(record.agent) === undefined ||
  (record.outcome === undefined && nonBlankString(record.title) === undefined)

const formatEntryLine = (entry: ChildLineageEntry, outcomeLimit = MAX_OUTCOME_LINE_CHARS): string => {
  const outcome = sanitizeInline(entry.outcome, outcomeLimit)
  return `- ${entry.sessionID} | agent=${entry.agent} | status=${entry.status} | ${outcome}`
}

const renderLineageBlock = (
  lines: readonly string[],
  totalDirectChildren: number,
  omittedCount: number,
): string => {
  const parts = [
    LINEAGE_OPEN_TAG,
    `Direct child sessions (showing ${lines.length} of ${totalDirectChildren}):`,
    ...lines,
    ...(omittedCount > 0 ? [`[...${omittedCount} older direct children omitted]`] : []),
    LINEAGE_CLOSE_TAG,
  ]
  return parts.join("\n")
}

const buildBoundedLineageText = (
  candidates: readonly ChildLineageEntry[],
  totalDirectChildren: number,
): { readonly entries: readonly ChildLineageEntry[]; readonly omittedCount: number; readonly text: string } => {
  const included: ChildLineageEntry[] = []
  const lines: string[] = []

  for (const entry of candidates) {
    const nextLines = [...lines, formatEntryLine(entry)]
    const nextOmitted = Math.max(0, totalDirectChildren - nextLines.length)
    const candidateText = renderLineageBlock(nextLines, totalDirectChildren, nextOmitted)
    if (candidateText.length <= MAX_CHILD_LINEAGE_CHARS) {
      included.push(entry)
      lines.push(nextLines[nextLines.length - 1]!)
      continue
    }
    // If even the first (most recent) entry overflows, shrink its outcome so at
    // least one direct child is preserved strictly within the 2,048-char cap.
    if (included.length === 0) {
      const omitted = Math.max(0, totalDirectChildren - 1)
      const overhead = renderLineageBlock([""], totalDirectChildren, omitted).length
      const lineBudget = Math.max(24, MAX_CHILD_LINEAGE_CHARS - overhead)
      const prefix = `- ${entry.sessionID} | agent=${entry.agent} | status=${entry.status} | `
      const outcomeBudget = Math.max(8, lineBudget - prefix.length)
      const fitted = formatEntryLine(entry, outcomeBudget).slice(0, lineBudget)
      included.push({ ...entry, outcome: sanitizeInline(entry.outcome, outcomeBudget) })
      lines.push(fitted)
    }
    break
  }

  const omittedCount = Math.max(0, totalDirectChildren - included.length)
  const text = renderLineageBlock(lines, totalDirectChildren, omittedCount)
  return {
    entries: included,
    omittedCount,
    text: text.length <= MAX_CHILD_LINEAGE_CHARS ? text : text.slice(0, MAX_CHILD_LINEAGE_CHARS),
  }
}

export const collectDirectChildLineageIndex = async (
  sessionApi: SessionLineageApi | undefined,
  parentSessionID: string,
): Promise<ChildLineageIndex | undefined> => {
  if (typeof sessionApi?.list !== "function" || parentSessionID === "") return undefined
  let listed: unknown
  try {
    listed = await Promise.resolve(
      sessionApi.list({ parentID: parentSessionID, order: "desc", limit: LIST_FETCH_LIMIT }),
    )
  } catch {
    return undefined
  }

  const byId = new Map<string, RawChildCandidate>()
  for (const raw of extractListRows(listed)) {
    const record = asPlainRecord(raw)
    if (record === undefined) continue
    const id = nonBlankString(record.id)
    if (id === undefined || id === parentSessionID) continue
    if (record.parentID !== parentSessionID) continue
    const time = asPlainRecord(record.time)
    const createdAt = timestampMs(time?.created) ?? 0
    const updatedAt = timestampMs(time?.updated) ?? createdAt
    const existing = byId.get(id)
    if (existing === undefined || updatedAt >= existing.updatedAt) {
      byId.set(id, { record, sessionID: id, updatedAt, createdAt })
    }
  }

  if (byId.size === 0) return undefined

  const sorted = [...byId.values()].sort(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      b.createdAt - a.createdAt ||
      b.sessionID.localeCompare(a.sessionID),
  )
  const totalDirectChildren = sorted.length
  const topCandidates = sorted.slice(0, MAX_CHILD_LINEAGE_ENTRIES)

  const readGet = typeof sessionApi.get === "function" ? sessionApi.get.bind(sessionApi) : undefined
  const entries = await Promise.all(
    topCandidates.map(async (candidate): Promise<ChildLineageEntry> => {
      let record = candidate.record
      if (readGet !== undefined && needsEnrichment(record)) {
        try {
          const detail = asPlainRecord(await Promise.resolve(readGet({ sessionID: candidate.sessionID })))
          if (detail !== undefined) record = { ...record, ...detail }
        } catch {
          // Best-effort read-only enrichment; fall back to list record.
        }
      }
      const status = deriveChildStatus(record)
      const agent = sanitizeInline(nonBlankString(record.agent) ?? "unknown", MAX_AGENT_CHARS) || "unknown"
      return {
        sessionID: sanitizeInline(candidate.sessionID, MAX_SESSION_ID_CHARS),
        agent,
        status,
        outcome: deriveOutcomeLine(record, status),
        updatedAt: candidate.updatedAt,
      }
    }),
  )

  const bounded = buildBoundedLineageText(entries, totalDirectChildren)
  return {
    totalDirectChildren,
    omittedCount: bounded.omittedCount,
    entries: bounded.entries,
    text: bounded.text,
  }
}

export const attachChildLineageToCompaction = (
  result: SessionCompactionResult,
  lineage: ChildLineageIndex | undefined,
): SessionCompactionResult => {
  if (lineage === undefined || lineage.entries.length === 0) return result
  const summary = result.summary.includes(LINEAGE_OPEN_TAG)
    ? result.summary
    : result.summary === ""
      ? lineage.text
      : `${result.summary}\n\n${lineage.text}`
  return {
    ...result,
    summary,
    metadata: {
      ...result.metadata,
      subagentLineage: {
        totalDirectChildren: lineage.totalDirectChildren,
        omittedCount: lineage.omittedCount,
        entries: lineage.entries.map((entry) => ({
          sessionID: entry.sessionID,
          agent: entry.agent,
          status: entry.status,
          outcome: entry.outcome,
        })),
      },
    },
  }
}
