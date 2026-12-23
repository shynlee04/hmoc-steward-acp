import { nativeDelivery, type NativeDeliveryRow, type SeedBudgetTrimSummary } from "./pairing"

export const DEFAULT_FALLBACK_SEED_CHAR_BUDGET = 120_000
const MAX_SCALED_SEED_CHAR_BUDGET = 400_000
const CONTEXT_TOKEN_TO_SEED_CHAR_RATIO = 0.4

const SEED_OMISSION_MARKER = "[... earlier transcript/tool output omitted to preserve latest prompt ...]"
const TOOL_OUTPUT_TRIM_THRESHOLD = 512
const TOOL_OUTPUT_KEEP_HEAD = 160
const TOOL_HEADER_RE = /\[tool [^\]]+\] input: [^\n]*/g
const SHELL_OUTPUT_MARKER = "\n\nOutput:\n"

export interface SeedContextBound {
  readonly tokens: number
}

export interface SeedBudgetInput {
  readonly goalReminder?: string
  readonly head: readonly string[]
  readonly transcript: readonly NativeDeliveryRow[]
  readonly pending: readonly NativeDeliveryRow[]
  readonly latest?: string
  readonly tail?: readonly string[]
  readonly omitEmptyTranscript?: boolean
  readonly escapeSlashCommands?: boolean
  readonly maxChars: number
  // True only under the fallback budget (no verified bound): the marker is
  // optional text there. Under an explicit/learned bound the marker stays
  // so over-budget payloads still pause upstream instead of delivering a
  // silently trimmed catch-up.
  readonly allowMarkerOmit?: boolean
}

export interface SeedBudgetResult {
  readonly text: string
  readonly transcript: readonly NativeDeliveryRow[]
  readonly seedTrimmed?: SeedBudgetTrimSummary
}

export const resolveSeedCharBudget = (seedBound?: SeedContextBound): number => {
  if (seedBound === undefined || !Number.isFinite(seedBound.tokens) || seedBound.tokens <= 0) {
    return DEFAULT_FALLBACK_SEED_CHAR_BUDGET
  }
  const modelChars = Math.floor(seedBound.tokens * 4)
  const proportionalCap = Math.min(
    MAX_SCALED_SEED_CHAR_BUDGET,
    Math.max(DEFAULT_FALLBACK_SEED_CHAR_BUDGET, Math.floor(seedBound.tokens * CONTEXT_TOKEN_TO_SEED_CHAR_RATIO)),
  )
  return Math.min(modelChars, proportionalCap)
}

const trimOversizedToolBody = (body: string): { readonly text: string; readonly trimmed: boolean } => {
  if (body.length <= TOOL_OUTPUT_TRIM_THRESHOLD) return { text: body, trimmed: false }
  const head = body.slice(0, TOOL_OUTPUT_KEEP_HEAD).trimEnd()
  return {
    text: head === "" ? SEED_OMISSION_MARKER : `${head}\n${SEED_OMISSION_MARKER}`,
    trimmed: true,
  }
}

const trimRowToolOutputs = (row: NativeDeliveryRow): { readonly row: NativeDeliveryRow; readonly trimmedCount: number } => {
  if (row.kind === "shell") {
    const markerIdx = row.text.indexOf(SHELL_OUTPUT_MARKER)
    if (markerIdx === -1) return { row, trimmedCount: 0 }
    const bodyStart = markerIdx + SHELL_OUTPUT_MARKER.length
    const body = row.text.slice(bodyStart)
    const trimmed = trimOversizedToolBody(body)
    if (!trimmed.trimmed) return { row, trimmedCount: 0 }
    return {
      row: { ...row, text: `${row.text.slice(0, bodyStart)}${trimmed.text}` },
      trimmedCount: 1,
    }
  }
  if (row.kind !== "assistant" || !row.text.includes("[tool ")) {
    return { row, trimmedCount: 0 }
  }
  const matches = [...row.text.matchAll(TOOL_HEADER_RE)]
  if (matches.length === 0) return { row, trimmedCount: 0 }
  let out = row.text.slice(0, matches[0]!.index)
  let trimmedCount = 0
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!
    const start = match.index
    const headerEnd = start + match[0].length
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index : row.text.length
    const segment = row.text.slice(headerEnd, nextStart)
    const leadingNewline = segment.startsWith("\n") ? "\n" : ""
    const body = leadingNewline === "" ? segment : segment.slice(1)
    const trimmed = trimOversizedToolBody(body)
    if (trimmed.trimmed) trimmedCount += 1
    out += `${match[0]}${leadingNewline}${trimmed.text}`
  }
  return trimmedCount === 0 ? { row, trimmedCount: 0 } : { row: { ...row, text: out }, trimmedCount }
}

const partitionProtectedTail = (
  transcript: readonly NativeDeliveryRow[],
  pending: readonly NativeDeliveryRow[],
  latest: string | undefined,
): { readonly trimmablePrefix: readonly NativeDeliveryRow[]; readonly protectedTail: readonly NativeDeliveryRow[] } => {
  if (transcript.length === 0) return { trimmablePrefix: [], protectedTail: [] }
  if (latest !== undefined) {
    let latestIdx = -1
    for (let i = transcript.length - 1; i >= 0; i--) {
      if (transcript[i]!.id === latest) {
        latestIdx = i
        break
      }
    }
    if (latestIdx !== -1) {
      return {
        trimmablePrefix: transcript.slice(0, latestIdx),
        protectedTail: transcript.slice(latestIdx),
      }
    }
    // `latest` resides in `pending` (already protected); all transcript rows are earlier context.
    return { trimmablePrefix: transcript, protectedTail: [] }
  }
  if (pending.length === 0) {
    return {
      trimmablePrefix: transcript.slice(0, -1),
      protectedTail: transcript.slice(-1),
    }
  }
  return { trimmablePrefix: transcript, protectedTail: [] }
}

export const applySeedBudget = (input: SeedBudgetInput): SeedBudgetResult => {
  const render = (rows: readonly NativeDeliveryRow[], goalReminder?: string): string => {
    const includeTranscript = !(input.omitEmptyTranscript === true && rows.length === 0)
    return [
      ...input.head,
      nativeDelivery({
        ...(goalReminder === undefined ? {} : { goalReminder }),
        ...(includeTranscript ? { transcript: rows } : {}),
        pending: input.pending,
        ...(input.latest === undefined ? {} : { latest: input.latest }),
        ...(input.escapeSlashCommands === undefined ? {} : { escapeSlashCommands: input.escapeSlashCommands }),
      }),
      ...(input.tail ?? []),
    ].join("\n\n")
  }

  if (input.goalReminder !== undefined) {
    const reminded = render(input.transcript, input.goalReminder)
    if (reminded.length <= input.maxChars) return { text: reminded, transcript: input.transcript }
  }
  const fullText = render(input.transcript)
  if (fullText.length <= input.maxChars) {
    return { text: fullText, transcript: input.transcript }
  }

  const { trimmablePrefix, protectedTail } = partitionProtectedTail(input.transcript, input.pending, input.latest)
  if (trimmablePrefix.length === 0) {
    // Irreducible head + latest/pending alone exceeds maxChars; never truncate latest.
    return { text: fullText, transcript: input.transcript }
  }

  // Stage 1: trim oldest tool outputs first before dropping any transcript turns.
  const working: NativeDeliveryRow[] = [...trimmablePrefix]
  let trimmedToolOutputs = 0
  for (let i = 0; i < working.length; i++) {
    const reduced = trimRowToolOutputs(working[i]!)
    if (reduced.trimmedCount === 0) continue
    working[i] = reduced.row
    trimmedToolOutputs += reduced.trimmedCount
    const candidateRows = [...working, ...protectedTail]
    const candidateText = render(candidateRows)
    if (candidateText.length <= input.maxChars) {
      return {
        text: candidateText,
        transcript: candidateRows,
        seedTrimmed: {
          omittedRows: 0,
          trimmedToolOutputs,
          maxChars: input.maxChars,
          finalChars: candidateText.length,
        },
      }
    }
  }

  // Stage 2: drop middle/oldest transcript turns while preserving head anchor (if compact),
  // explicit omission marker, newest fitting turns, and the protected tail verbatim.
  const markerRow: NativeDeliveryRow = {
    id: "seed-omitted",
    kind: "compaction",
    text: SEED_OMISSION_MARKER,
  }
  const anchorCandidate = working[0]
  const canKeepAnchor =
    working.length >= 3 &&
    anchorCandidate !== undefined &&
    anchorCandidate.text.length <= Math.floor(input.maxChars / 6) &&
    render([anchorCandidate, markerRow, working[working.length - 1]!, ...protectedTail]).length <= input.maxChars

  const keptHead: NativeDeliveryRow[] = canKeepAnchor && anchorCandidate !== undefined ? [anchorCandidate] : []
  const tailPoolStart = canKeepAnchor ? 1 : 0
  const keptRecent: NativeDeliveryRow[] = []

  for (let i = working.length - 1; i >= tailPoolStart; i--) {
    const probe = working[i]!
    const candidateRows = [...keptHead, markerRow, probe, ...keptRecent, ...protectedTail]
    if (render(candidateRows).length <= input.maxChars) {
      keptRecent.unshift(probe)
    } else {
      break
    }
  }

  const omittedRows = working.length - keptHead.length - keptRecent.length
  const finalRows = [...keptHead, markerRow, ...keptRecent, ...protectedTail]
  const finalText = render(finalRows)
  if (input.allowMarkerOmit === true && finalText.length > input.maxChars) {
    // The marker is optional text: when it alone pushes a fitting protected
    // tail over the cap, drop it and keep the newest request verbatim.
    // Omission stays reported via omittedRows in the trim summary.
    const markerlessRows = [...keptHead, ...keptRecent, ...protectedTail]
    const markerlessText = render(markerlessRows)
    if (markerlessText.length <= input.maxChars) {
      return {
        text: markerlessText,
        transcript: markerlessRows,
        seedTrimmed: {
          omittedRows,
          trimmedToolOutputs,
          maxChars: input.maxChars,
          finalChars: markerlessText.length,
          markerOmitted: true,
        },
      }
    }
  }
  return {
    text: finalText,
    transcript: finalRows,
    seedTrimmed: {
      omittedRows,
      trimmedToolOutputs,
      maxChars: input.maxChars,
      finalChars: finalText.length,
    },
  }
}
