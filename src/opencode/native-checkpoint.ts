import { REGISTERED_PROFILES } from "../harness-profile"
import { asPlainRecord } from "../protocol/plain-record"
import { decodeToolOutput, formatMediaAttachment, isUnknownArray, safeJson } from "./inputs/wire-text"
import type { OwnedTrajectoryBinding } from "./provider-types"

// The fields a compaction checkpoint may carry (REQ-NDEL-09, ND-26): ids,
// turn count, phase, the bound Harness identity and genuine ack provenance —
// everything already durable in the binding record. `sentText` is
// deliberately excluded: the checkpoint never carries prompt text, foreign
// bodies or model claims.
export type CheckpointBinding = Pick<
  OwnedTrajectoryBinding,
  "childSessionID" | "foreignSessionID" | "turn" | "phase" | "foreignAck" | "roleDelivery" | "harness"
>

// What the driver's checkpoint read can truthfully say. `unbound` and
// `corrupt` are honest labels, not checkpoints — a hook must leave the
// compaction result unset for both. The bound variant also carries the
// delivery cursor so the hook can tell a pre-cursor legacy binding from a
// genuinely unconsumed-input one (ND-28).
export type NativeCheckpoint =
  | {
      readonly kind: "bound"
      readonly summary: string
      readonly turn: number
      readonly consumedInputs?: readonly string[]
    }
  | { readonly kind: "unbound" }
  // `key` is the exact storage key the corrupt diagnostic surfaced —
  // never a second probed namespace (F3).
  | { readonly kind: "corrupt"; readonly key?: string }

const SUMMARY_LIMIT = 1200
const FIELD_LIMIT = 120

// The checkpoint heading names the bound Harness — the registered profile's
// dialect display name, the binding's own `harness` id verbatim when no
// registered profile claims it (a checkpoint reports what the binding says,
// never a guessed vendor).
const harnessLabel = (harness: string): string =>
  REGISTERED_PROFILES.find((profile) => profile.id === harness)?.dialect.displayName ?? harness

// Ids come from the KV record and stopReason is wire-derived: neither is
// length- or charset-bounded upstream. Every interpolated field is
// sanitized of control characters (Unicode Cc covers C0, DEL and C1 —
// including newlines) and capped, with truncation labelled — the genuine
// prefix stands, never an invented full value.
const boundedField = (value: string): string => {
  const clean = value.replace(/\p{Cc}/gu, "")
  if (clean.length <= FIELD_LIMIT) return clean
  return `${clean.slice(0, FIELD_LIMIT)}…[+${clean.length - FIELD_LIMIT} chars truncated]`
}

// The bounded local summary supplied to the host's `compaction` hook. The
// full context lives on the bound foreign trajectory; the native side only
// needs enough to continue the SAME child/binding without resending
// delivered turns. Ambiguity is labelled, never smoothed into an ack.
export const nativeCheckpointSummary = (binding: CheckpointBinding): string => {
  const acknowledgement =
    binding.foreignAck !== null
      ? `foreign ack retained for turn ${binding.foreignAck.turn} (stopReason ${boundedField(binding.foreignAck.stopReason)})`
      : binding.phase === "bound"
        ? "none — bound, no turn delivered yet"
        : binding.phase === "sent"
          ? "none — turn delivered, foreign settlement unconfirmed"
          : binding.phase === "accepted"
            ? "none — foreign echo observed, settlement unconfirmed"
            : "phase acknowledged but no ack detail retained"
  const summary = [
    `${harnessLabel(binding.harness)} delegation checkpoint. The full context lives on the bound foreign trajectory; this native history is a checkpoint, not the context.`,
    `native child session: ${boundedField(binding.childSessionID)}`,
    `bound foreign session: ${boundedField(binding.foreignSessionID)}`,
    ...(binding.roleDelivery === undefined ? [] : [`retained role: ${boundedField(binding.roleDelivery.agent)}`]),
    `delivered turns: ${binding.turn}`,
    `binding phase: ${binding.phase}`,
    `acknowledgement: ${acknowledgement}`,
    "Continue this child on the same binding; delivered turns must not be resent.",
  ].join("\n")
  if (summary.length <= SUMMARY_LIMIT) return summary
  return `${summary.slice(0, SUMMARY_LIMIT)}…[truncated]`
}

// ---------------------------------------------------------------------------
// ND-36 portable context fold (REQ-NDEL-23, ADR-009, amended by ADR-020).
//
// Deterministic local compaction over the host-lowered `Message[]` window:
// carries forward only the prior barrier's compact summary (<= 4,096 chars,
// never verbatim `priorTranscript` re-nesting), bounds tool payloads at
// 2,000 chars, and caps total transcript bytes at 128 KiB with explicit
// middle-row omission markers preserving earliest goal + newest tail.
// An unrepresentable row still degenerates the whole fold rather than
// silently dropping content.
// ---------------------------------------------------------------------------

const FOLD_SUMMARY_LIMIT = 4096
const FOLD_TOOL_OUTPUT_CAP = 2000
const FOLD_TRANSCRIPT_MAX_BYTES = 128 * 1024
const FOLD_GOAL_LIMIT = 1200
const FOLD_PROGRESS_LIMIT = 800
const FOLD_ROW_LIMIT = 400

export interface FoldPrior {
  // The prior completed barrier's durable id — marks its lowered
  // `<conversation-checkpoint>` row even when the blob's sentinels are
  // malformed (still all-text). A user row whose WHOLE content is a
  // well-formed checkpoint blob is also classified as the barrier row —
  // that is the shape the host lowers, never a partial-content match.
  readonly checkpointID?: string
  // Non-empty only for a prior Steward fold barrier so `<recent-context>` is
  // stripped rather than re-expanded; never concatenated verbatim (ADR-20A).
  readonly transcript?: string
  // The prior barrier's compact summary carried forward when not already
  // lowered into `messages` as a `<conversation-checkpoint>` row.
  readonly summary?: string
}

export type FoldVerdict =
  | { readonly kind: "folded"; readonly summary: string; readonly transcript: string }
  // Nothing truthfully foldable (empty or tool-only window) or a row the
  // serializer cannot represent. The caller maps this to the bound bare
  // checkpoint or the unbound loud withhold — never to a partial transcript.
  | { readonly kind: "degenerate"; readonly reason: string }

const asRecord = asPlainRecord

const joinTextParts = (content: unknown): string | undefined => {
  if (typeof content === "string") return content
  if (!isUnknownArray(content)) return undefined
  const texts: string[] = []
  for (const part of content) {
    const entry = asRecord(part)
    if (entry?.type === "text" && typeof entry.text === "string") texts.push(entry.text)
  }
  return texts.join("")
}

// The host's real checkpoint row carries exactly one text part — a user row
// that merely embeds the literal marker (or mixes it with media) is NOT the
// barrier and must keep every part when it serializes.
const allTextContent = (content: unknown): boolean =>
  typeof content === "string" ||
  (isUnknownArray(content) && content.every((part) => asRecord(part)?.type === "text"))

const checkpointText = (content: unknown): string | undefined => {
  if (!allTextContent(content)) return undefined
  const text = joinTextParts(content)
  return text !== undefined && text.startsWith("<conversation-checkpoint>") && text.includes("</conversation-checkpoint>")
    ? text
    : undefined
}

// The hook-side shape check: does this lowered row carry a completed
// barrier's checkpoint blob — meaning a durable read must verify its chain.
export const isFoldCheckpointRow = (message: unknown): boolean => {
  const record = asRecord(message)
  return record?.role === "user" && checkpointText(record.content) !== undefined
}

const capText = (text: string, limit: number): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}…[+${text.length - limit} chars truncated]`

// One settled tool-result union member → text; "invalid" is a malformed part,
// which the row propagates as unrepresentable.
const toolResultText = (part: Record<string, unknown>): string | "invalid" => {
  const name = typeof part.name === "string" && part.name !== "" ? part.name : undefined
  const id = typeof part.id === "string" && part.id !== "" ? part.id : undefined
  const result = asRecord(part.result)
  if (name === undefined || id === undefined || result === undefined) return "invalid"
  const label = `[tool ${name} (${id})]`
  const decoded = decodeToolOutput(result, "checkpoint")
  if (decoded === undefined) return "invalid"
  const text = capText(decoded.text, FOLD_TOOL_OUTPUT_CAP)
  if (decoded.kind === "error") return `${label} error: ${text}`
  if (decoded.kind === "denied") return `${label} denied: ${text}`
  return `${label} result: ${text}`
}

const toolCallText = (part: Record<string, unknown>): string | "invalid" => {
  const name = typeof part.name === "string" && part.name !== "" ? part.name : undefined
  const id = typeof part.id === "string" && part.id !== "" ? part.id : undefined
  if (name === undefined || id === undefined) return "invalid"
  const input = safeJson(part.input ?? {})
  return input === undefined ? "invalid" : `[tool ${name} (${id})] input: ${capText(input, FOLD_TOOL_OUTPUT_CAP)}`
}

// The exact span the host's withRecentText injects — removed only when the
// prior fold transcript already carries those rows verbatim. The real span
// is the LAST tagged section (the host appends it just before the closing
// sentinel); a marker embedded earlier in summary text never eats it.
const stripRecentContext = (text: string): string => {
  const open = text.lastIndexOf("<recent-context>")
  const close = open === -1 ? -1 : text.indexOf("</recent-context>", open)
  return open === -1 || close === -1
    ? text
    : `${text.slice(0, open)}${text.slice(close + "</recent-context>".length)}`.replace(/\n{3,}/g, "\n\n")
}

const rowHead = (role: string, id: string | undefined): string => `### ${role} ${id ?? "<unidentified>"}`

interface SerializedRow {
  readonly head: string
  readonly body: string
  readonly foldable: boolean
  readonly isCompaction?: boolean
  // First-class conversation content for the summary census.
  readonly userText?: string
  readonly assistantText?: string
  readonly attachment?: string
}

// A lowered wire row → its verbatim transcript block. `undefined` is a row
// the fold cannot represent; the WHOLE window degenerates — a partial
// transcript is a silent drop, never an answer.
const serializeRow = (message: unknown, prior: FoldPrior | undefined): SerializedRow | undefined => {
  const record = asRecord(message)
  const role = record?.role
  if (record === undefined || typeof role !== "string") return undefined
  const id = typeof record.id === "string" && record.id !== "" ? record.id : undefined
  const content = record.content
  // The prior completed barrier lowers to a user-role checkpoint blob. With a
  // fold transcript behind it, its re-expanded recent tail is already carried
  // verbatim — strip exactly that span; without one, keep the whole blob. The
  // id match still requires all-text content: anything else is a user row and
  // serializes with every part intact.
  const checkpoint = checkpointText(content)
  if (role === "user" && (
    checkpoint !== undefined ||
    (id !== undefined && id === prior?.checkpointID && allTextContent(content))
  )) {
    const wholeText = checkpoint ?? joinTextParts(content) ?? ""
    const isPriorFold = (prior?.transcript !== undefined && prior.transcript !== "") ||
      (prior?.summary !== undefined && prior.summary !== "")
    const kept = isPriorFold ? capText(stripRecentContext(wholeText), FOLD_SUMMARY_LIMIT) : wholeText
    if (kept === "") return undefined
    return { head: rowHead("compaction", id), body: kept, foldable: true, isCompaction: true }
  }
  if (role === "user") {
    if (typeof content === "string") {
      return { head: rowHead("user", id), body: content, foldable: content !== "", userText: content }
    }
    if (!isUnknownArray(content)) return undefined
    const lines: string[] = []
    let text = ""
    let attachment: string | undefined
    for (const part of content) {
      const entry = asRecord(part)
      if (entry === undefined) return undefined
      if (entry.type === "text" && typeof entry.text === "string") { text += (text === "" ? "" : "\n") + entry.text; continue }
      if (entry.type === "media") { const ref = formatMediaAttachment(entry); lines.push(ref); attachment ??= ref; continue }
      if (entry.type === "file") {
        const label = typeof entry.name === "string" && entry.name !== "" ? entry.name : typeof entry.uri === "string" ? entry.uri : typeof entry.url === "string" ? entry.url : "file"
        const mime = typeof entry.mime === "string" && entry.mime !== "" ? ` (${entry.mime})` : ""
        const ref = `[file: ${label}${mime}]`
        lines.push(ref); attachment ??= ref; continue
      }
      return undefined
    }
    if (text !== "") lines.push(text)
    return { head: rowHead("user", id), body: lines.join("\n"), foldable: lines.length > 0, userText: text === "" ? undefined : text, attachment }
  }
  if (role === "assistant") {
    if (typeof content === "string") {
      return { head: rowHead("assistant", id), body: content, foldable: content !== "", assistantText: content === "" ? undefined : content }
    }
    if (!isUnknownArray(content)) return undefined
    const lines: string[] = []
    let text = ""
    let foldable = false
    let attachment: string | undefined
    for (const part of content) {
      const entry = asRecord(part)
      if (entry === undefined) return undefined
      if (entry.type === "text" && typeof entry.text === "string") { text += (text === "" ? "" : "\n") + entry.text; foldable ||= entry.text !== ""; continue }
      if (entry.type === "reasoning" && typeof entry.text === "string") {
        if (entry.text !== "") { lines.push(`[reasoning] ${entry.text}`); foldable = true }
        continue
      }
      if (entry.type === "media") { const ref = formatMediaAttachment(entry); lines.push(ref); attachment ??= ref; foldable = true; continue }
      if (entry.type === "file") {
        const label = typeof entry.name === "string" && entry.name !== "" ? entry.name : typeof entry.uri === "string" ? entry.uri : typeof entry.url === "string" ? entry.url : "file"
        const mime = typeof entry.mime === "string" && entry.mime !== "" ? ` (${entry.mime})` : ""
        const ref = `[file: ${label}${mime}]`
        lines.push(ref); attachment ??= ref; foldable = true; continue
      }
      if (entry.type === "tool-call") { const serialized = toolCallText(entry); if (serialized === "invalid") return undefined; lines.push(serialized); continue }
      if (entry.type === "tool-result") { const serialized = toolResultText(entry); if (serialized === "invalid") return undefined; lines.push(serialized); continue }
      return undefined
    }
    if (text !== "") lines.push(text)
    return { head: rowHead("assistant", id), body: lines.join("\n"), foldable, assistantText: text === "" ? undefined : text, attachment }
  }
  if (role === "tool") {
    if (!isUnknownArray(content)) return undefined
    const lines: string[] = []
    for (const part of content) {
      const entry = asRecord(part)
      if (entry?.type !== "tool-result") return undefined
      const serialized = toolResultText(entry)
      if (serialized === "invalid") return undefined
      lines.push(serialized)
    }
    return { head: rowHead("tool", id), body: lines.join("\n"), foldable: false }
  }
  if (role === "system") {
    if (typeof content === "string") {
      return { head: rowHead("system", id), body: content, foldable: content !== "" }
    }
    if (!isUnknownArray(content)) return undefined
    const lines: string[] = []
    let foldable = false
    for (const part of content) {
      const entry = asRecord(part)
      if (entry === undefined) return undefined
      if (entry.type === "text" && typeof entry.text === "string") {
        if (entry.text !== "") { lines.push(entry.text); foldable = true }
        continue
      }
      if (entry.type === "effort") {
        const previous = typeof entry.previous === "string" ? entry.previous : "?"
        const effort = typeof entry.effort === "string" ? entry.effort : "?"
        lines.push(`[effort ${previous}→${effort}]`)
        continue
      }
      return undefined
    }
    // An effort-only row serializes but is not conversation — a window of
    // nothing but control markers is still degenerate.
    return { head: rowHead("system", id), body: lines.join("\n"), foldable }
  }
  return undefined
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8")

const truncateUtf8 = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return ""
  if (utf8Bytes(text) <= maxBytes) return text
  const suffix = "…[truncated]"
  const bodyBudget = Math.max(0, maxBytes - utf8Bytes(suffix))
  if (bodyBudget === 0) return utf8Bytes(suffix) <= maxBytes ? suffix : ""
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const safeEnd = mid < text.length && text.charCodeAt(mid - 1) >= 0xd800 && text.charCodeAt(mid - 1) <= 0xdbff ? mid - 1 : mid
    if (utf8Bytes(text.slice(0, safeEnd)) <= bodyBudget) lo = mid
    else hi = mid - 1
  }
  const end = lo > 0 && lo < text.length && text.charCodeAt(lo - 1) >= 0xd800 && text.charCodeAt(lo - 1) <= 0xdbff ? lo - 1 : lo
  return `${text.slice(0, end)}${suffix}`
}

const formatBlock = (row: SerializedRow): string => `${row.head}\n${row.body}`

// ADR-20A bounded linear fold: carry forward only the prior barrier's compact
// summary (never verbatim `priorTranscript`), drop oldest middle rows with an
// explicit omission marker when over 128 KiB, and preserve goal + newest tail.
const assembleBoundedTranscript = (
  header: string,
  rows: readonly SerializedRow[],
  priorSummary: string | undefined,
): string => {
  const blocks: readonly SerializedRow[] =
    priorSummary !== undefined && priorSummary !== "" && !rows.some((row) => row.isCompaction)
      ? [{ head: "### compaction <prior-summary>", body: capText(priorSummary, FOLD_SUMMARY_LIMIT), foldable: true, isCompaction: true }, ...rows]
      : rows
  const full = [header, ...blocks.map(formatBlock)].join("\n\n")
  if (utf8Bytes(full) <= FOLD_TRANSCRIPT_MAX_BYTES) return full

  const pinned = new Set<number>()
  const firstCompaction = blocks.findIndex((row) => row.isCompaction)
  if (firstCompaction !== -1) pinned.add(firstCompaction)
  const firstUser = blocks.findIndex((row) => row.userText !== undefined)
  if (firstUser !== -1) pinned.add(firstUser)

  const headBlocks = blocks.filter((_, idx) => pinned.has(idx))
  const restBlocks = blocks.filter((_, idx) => !pinned.has(idx))

  const headerText = truncateUtf8(header, Math.min(2048, FOLD_TRANSCRIPT_MAX_BYTES))
  let remaining = FOLD_TRANSCRIPT_MAX_BYTES - utf8Bytes(headerText)

  const headBudget = restBlocks.length > 0 ? Math.floor(remaining * 0.35) : remaining
  const headSections: string[] = []
  let headUsed = 0
  for (let i = 0; i < headBlocks.length; i += 1) {
    const raw = formatBlock(headBlocks[i]!)
    const slotsLeft = headBlocks.length - i
    const budgetForSlot = Math.max(0, Math.floor((headBudget - headUsed) / slotsLeft) - 2)
    const section = utf8Bytes(raw) <= budgetForSlot ? raw : truncateUtf8(raw, budgetForSlot)
    if (section !== "") {
      headSections.push(section)
      headUsed += 2 + utf8Bytes(section)
    }
  }
  remaining = Math.max(0, remaining - headUsed)

  const tailReversed: string[] = []
  let tailUsed = 0
  for (let i = restBlocks.length - 1; i >= 0; i -= 1) {
    const section = formatBlock(restBlocks[i]!)
    const sectionBytes = 2 + utf8Bytes(section)
    const markerBytes = i > 0 ? 2 + utf8Bytes(`[...${i} older rows omitted]`) : 0
    if (tailUsed + sectionBytes + markerBytes > remaining) break
    tailReversed.push(section)
    tailUsed += sectionBytes
  }
  if (restBlocks.length > 0 && tailReversed.length === 0) {
    const omitted = restBlocks.length - 1
    const markerBytes = omitted > 0 ? 2 + utf8Bytes(`[...${omitted} older rows omitted]`) : 0
    const newest = truncateUtf8(formatBlock(restBlocks[restBlocks.length - 1]!), Math.max(0, remaining - 2 - markerBytes))
    if (newest !== "") tailReversed.push(newest)
  }

  const tailSections = tailReversed.reverse()
  const omittedCount = restBlocks.length - tailSections.length
  const assembled = [
    headerText,
    ...headSections,
    ...(omittedCount > 0 ? [`[...${omittedCount} older rows omitted]`] : []),
    ...tailSections,
  ].join("\n\n")
  return utf8Bytes(assembled) <= FOLD_TRANSCRIPT_MAX_BYTES ? assembled : truncateUtf8(assembled, FOLD_TRANSCRIPT_MAX_BYTES)
}

// The visible native window → {bounded summary, durable transcript}, or a
// labelled degenerate verdict. `messages` is the lowered wire form the host
// itself assembled — the fold consumes it verbatim, never re-reads durable
// state and never invents content.
export const foldWindow = (input: {
  readonly sessionID: string
  readonly kind: "bound" | "unbound"
  // Bound leg only: the REQ-NDEL-09 checkpoint provenance block — prepended
  // verbatim so the barrier keeps its checkpoint identity alongside the fold.
  readonly provenance?: string
  readonly messages: readonly unknown[]
  readonly prior?: FoldPrior
  readonly harness: string
}): FoldVerdict => {
  const rows: SerializedRow[] = []
  for (const [index, message] of input.messages.entries()) {
    const serialized = serializeRow(message, input.prior)
    if (serialized === undefined) {
      return { kind: "degenerate", reason: `window row ${index} could not be represented — the fold withholds rather than dropping it` }
    }
    rows.push(serialized)
  }
  if (!rows.some((row) => row.foldable)) {
    return { kind: "degenerate", reason: rows.length === 0 ? "the window carries no rows" : "the window carries no foldable conversation rows (tool-identity or empty text only)" }
  }
  const transcript = assembleBoundedTranscript(
    `## native context fold — ${input.kind} · ${harnessLabel(input.harness)} · ${input.sessionID}`,
    rows,
    input.prior?.summary,
  )

  const users = rows.flatMap((row) => row.userText === undefined ? [] : [row.userText])
  const assistant = [...rows].reverse().find((row) => row.assistantText !== undefined)?.assistantText
  const attachments = [...new Set(rows.flatMap((row) => row.attachment === undefined ? [] : [row.attachment]))]
  const truncate = (text: string, limit: number): string =>
    text.length <= limit ? text : `${text.slice(0, limit)}…[+${text.length - limit} chars truncated — verbatim in the fold transcript]`
  const header = `${harnessLabel(input.harness)} context fold — ${input.kind} native session ${boundedField(input.sessionID)}: ${rows.length} window rows folded; the verbatim transcript is retained durably on this barrier.`
  const head = [
    ...(input.provenance === undefined ? [] : [input.provenance]),
    header,
    ...(users[0] === undefined ? [] : [`earliest user goal: ${truncate(users[0], FOLD_GOAL_LIMIT)}`]),
    ...(assistant === undefined ? [] : [`latest progress: ${truncate(assistant, FOLD_PROGRESS_LIMIT)}`]),
  ]
  const tail = [
    ...(users.length <= 1 ? [] : [`folded requests (newest first):\n${users.slice(1).reverse().map((text) => `- ${truncate(text, FOLD_ROW_LIMIT)}`).join("\n")}`]),
    ...(attachments.length === 0 ? [] : [`attachments: ${attachments.join(", ")}`]),
  ]
  let summary = [...head, ...tail].join("\n\n")
  if (summary.length > FOLD_SUMMARY_LIMIT) {
    summary = `${head.join("\n\n")}\n\n…[+${summary.length - head.join("\n\n").length} chars truncated — the verbatim window lives in this barrier's durable transcript]`
    if (summary.length > FOLD_SUMMARY_LIMIT) summary = `${summary.slice(0, FOLD_SUMMARY_LIMIT)}…[truncated]`
  }
  return { kind: "folded", summary, transcript }
}
