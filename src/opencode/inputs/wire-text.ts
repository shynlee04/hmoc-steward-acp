import { asPlainRecord as asRecord } from "../../protocol/plain-record"

export const NATIVE_CONSUMED_KEY = "nd-consumed"

export type ConsumedKind = "user" | "skill" | "synthetic" | "foreign-notice" | "other" | "unknown"

export interface ConsumedRow {
  readonly id: string
  readonly kind: ConsumedKind
  readonly text: string
  readonly wire?: string
  readonly unmodeledMedia?: readonly UnmodeledMedia[]
  readonly name?: string
}

export interface WireSystemProjection {
  readonly text: string
}

export interface ConsumedRoleMarker {
  readonly agent: string
  readonly system: string
  readonly updates: readonly string[]
}

export type ConsumedStampEvidence = "verified" | "unverified"

export interface FoldedInput {
  readonly id: string
  readonly text: string
  readonly kind?: "user" | "synthetic"
}

const FOLDED_INPUT_LIMIT = 64
const FOLDED_ENVELOPE_BYTES = 512 * 1024

export const FOLDED_INPUT_ID = /^msg_[0-9A-Za-z]+$/
const FOREIGN_CHILD_SESSION_ID_RE = /^ses_fsub[0-9a-f]{20}$/
const FOREIGN_CHILD_COMPLETION_ID_RE = /^msg_fsub[0-9a-f]{16}_done$/

const isForeignChildSessionID = (value: unknown): value is string =>
  typeof value === "string" && FOREIGN_CHILD_SESSION_ID_RE.test(value)

const isForeignChildCompletionID = (value: unknown): value is string =>
  typeof value === "string" && FOREIGN_CHILD_COMPLETION_ID_RE.test(value)

export { asRecord }

export const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)

export const safeJson = (value: unknown): string | undefined => {
  try {
    const text = JSON.stringify(value)
    return typeof text === "string" ? text : undefined
  } catch {
    return undefined
  }
}

export const boundedJson = (value: unknown): string | undefined => {
  const text = safeJson(value)
  return text === undefined ? undefined : text.length <= 500 ? text : `${text.slice(0, 500)}…[truncated]`
}

const nonEmptyStr = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined)

export const formatMediaAttachment = (part: Record<string, unknown>): string => {
  const media = asRecord(part.media)
  const source = asRecord(media?.source)
  const mediaType = typeof media?.mediaType === "string" ? media.mediaType : typeof source?.mediaType === "string" ? source.mediaType : undefined
  const name = nonEmptyStr(part.filename) ?? "attachment"
  return `Attached file: ${name}${mediaType === undefined ? "" : ` (${mediaType})`}`
}

const formatToolMediaTag = (record: Record<string, unknown>): string => {
  const media = asRecord(record.media)
  const source = asRecord(media?.source)
  const mime = nonEmptyStr(media?.["mediaType"]) ?? nonEmptyStr(source?.["mediaType"]) ?? nonEmptyStr(record.mime) ?? "unknown"
  const filename = nonEmptyStr(record.filename)
  return `[media ${mime}${filename === undefined ? "" : ` ${filename}`}]`
}

const formatToolFileTag = (record: Record<string, unknown>): string => {
  const uri = nonEmptyStr(record.uri) ?? nonEmptyStr(record.url) ?? "unknown"
  return `[file: ${nonEmptyStr(record.name) ?? uri} (${nonEmptyStr(record.mime) ?? "unknown"})]`
}

export type ToolOutputDecodeMode = "history" | "bridge" | "checkpoint"
export type DecodedToolOutput =
  | { readonly kind: "result"; readonly text: string; readonly failed: false }
  | { readonly kind: "error" | "denied"; readonly text: string; readonly failed: true }

const decodeContentItems = (value: readonly unknown[], mode: ToolOutputDecodeMode): DecodedToolOutput | undefined => {
  if (value.length === 0) return { kind: "result", text: "[completed with empty output]", failed: false }
  const out: string[] = []
  for (const item of value) {
    if (mode === "history") {
      const d = decodeToolOutput(item, "history")
      if (d === undefined) return undefined
      out.push(d.kind === "error" ? `[tool error: ${d.text}]` : d.kind === "denied" ? `[execution denied: ${d.text}]` : d.text)
      continue
    }
    const entry = asRecord(item)
    if (entry === undefined) { if (mode === "checkpoint") return undefined; continue }
    if (entry.type === "text" && typeof entry.text === "string") { out.push(entry.text); continue }
    if (entry.type === "file" && (mode !== "checkpoint" || typeof entry.uri === "string")) { out.push(formatToolFileTag(entry)); continue }
    if (entry.type === "media") { out.push(mode === "checkpoint" ? formatMediaAttachment(entry) : formatToolMediaTag(entry)); continue }
    if (mode === "checkpoint") {
      const fb = boundedJson(entry)
      if (fb === undefined) return undefined
      out.push(fb)
    }
  }
  return mode === "bridge" && out.length === 0 ? undefined : { kind: "result", text: out.join("\n"), failed: false }
}

const decodeErrorOutput = (record: Record<string, unknown>, type: string, mode: ToolOutputDecodeMode): DecodedToolOutput | undefined => {
  const value = record.value
  if (mode === "bridge") {
    if (type === "error-text") return typeof value === "string" ? { kind: "error", text: value, failed: true } : undefined
    if (type === "error-json") {
      const json = value === undefined ? undefined : safeJson(value)
      return json === undefined ? undefined : { kind: "error", text: json, failed: true }
    }
    const text = typeof value === "string" ? value : value !== undefined ? safeJson(value) : nonEmptyStr(asRecord(record.error)?.["message"]) ?? safeJson(record)
    return text === undefined ? undefined : { kind: "error", text, failed: true }
  }
  if (mode === "checkpoint") {
    const text = type === "error-text" && typeof value === "string" ? value : boundedJson(value === undefined ? record : value)
    return text === undefined ? undefined : { kind: "error", text, failed: true }
  }
  const detail = typeof value === "string" ? value : typeof record.message === "string" ? record.message : (boundedJson(value !== undefined ? value : record) ?? "[unserializable]")
  return { kind: "error", text: detail, failed: true }
}

export const decodeToolOutput = (output: unknown, mode: ToolOutputDecodeMode): DecodedToolOutput | undefined => {
  const record = asRecord(output)
  if (record === undefined) return undefined
  const { type, value } = record
  if (type === "text") {
    if (mode === "bridge") return typeof value === "string" ? { kind: "result", text: value, failed: false } : undefined
    if (mode === "checkpoint") {
      const text = typeof value === "string" ? value : safeJson(value)
      return text === undefined ? undefined : { kind: "result", text, failed: false }
    }
    const text = typeof record.text === "string" ? record.text : typeof value === "string" ? value : value === undefined ? undefined : (boundedJson(value) ?? "[unserializable]")
    return text === undefined ? undefined : { kind: "result", text, failed: false }
  }
  if (type === "json") {
    if (mode === "history") return { kind: "result", text: value === undefined ? "[json]" : (boundedJson(value) ?? "[unserializable]"), failed: false }
    const json = mode === "bridge" ? (value === undefined ? undefined : safeJson(value)) : boundedJson(value)
    return json === undefined ? undefined : { kind: "result", text: json, failed: false }
  }
  if (type === "error" || type === "error-text" || type === "error-json") return decodeErrorOutput(record, type, mode)
  if (type === "execution-denied") {
    const reason = mode === "bridge" ? (typeof record.reason === "string" ? record.reason : "execution denied") : (nonEmptyStr(record.reason) ?? nonEmptyStr(value) ?? "execution denied")
    return { kind: "denied", text: reason, failed: true }
  }
  if (type === "content") return isUnknownArray(value) ? decodeContentItems(value, mode) : undefined
  if (mode !== "history") return undefined
  if (type === "file") return { kind: "result", text: formatToolFileTag(record), failed: false }
  if (type === "media") return { kind: "result", text: formatToolMediaTag(record), failed: false }
  return { kind: "result", text: boundedJson(record) ?? "[unserializable]", failed: false }
}

export const parsePendingInputs = (value: unknown): readonly FoldedInput[] | undefined => {
  if (!isUnknownArray(value) || value.length > FOLDED_INPUT_LIMIT) return undefined
  if (new TextEncoder().encode(JSON.stringify(value)).length > FOLDED_ENVELOPE_BYTES) return undefined
  const seen = new Set<string>()
  const entries: FoldedInput[] = []
  for (const item of value) {
    const record = asRecord(item)
    const id = record?.id
    const text = record?.text
    const kind = record?.kind
    if (typeof id !== "string" || !FOLDED_INPUT_ID.test(id) || typeof text !== "string" || text === "" || seen.has(id)) return undefined
    if (kind !== undefined && kind !== "user" && kind !== "synthetic") return undefined
    seen.add(id)
    entries.push({ id, text, ...(kind === undefined ? {} : { kind }) })
  }
  return entries
}

export const pendingInputsEnvelope = (
  carried: readonly FoldedInput[],
  fresh: readonly FoldedInput[],
): readonly FoldedInput[] | undefined => {
  const byId = new Map<string, { readonly text: string; readonly kind: "user" | "synthetic" }>()
  const entries: FoldedInput[] = []
  for (const entry of [...carried, ...fresh]) {
    const effectiveKind = entry.kind ?? "user"
    const prior = byId.get(entry.id)
    if (prior !== undefined) {
      if (prior.text !== entry.text || prior.kind !== effectiveKind) return undefined
      continue
    }
    byId.set(entry.id, { text: entry.text, kind: effectiveKind })
    entries.push({
      id: entry.id,
      text: entry.text,
      ...(effectiveKind === "synthetic" ? { kind: "synthetic" as const } : {}),
    })
  }
  return parsePendingInputs(entries)
}

export interface HistoryRow {
  readonly id: string
  readonly kind: "user" | "assistant" | "compaction" | "skill" | "shell" | "foreign-subagent"
  readonly text: string
}

export const isDeliverableKind = (kind: ConsumedKind | HistoryRow["kind"]): kind is "user" | "skill" | "synthetic" | "shell" =>
  kind === "user" || kind === "skill" || kind === "synthetic" || kind === "shell"

export const isFoldableKind = (kind: ConsumedKind): kind is "user" | "synthetic" =>
  kind === "user" || kind === "synthetic"

export interface ConsumedStamp {
  readonly v: 1
  readonly rows: readonly ConsumedRow[]
  readonly system: readonly WireSystemProjection[]
  readonly evidence?: ConsumedStampEvidence
  readonly role: ConsumedRoleMarker
  readonly folded?: readonly FoldedInput[] | "invalid"
  readonly history?: readonly HistoryRow[] | "invalid"
}

export interface RoleDelivery {
  readonly agent: string
  readonly digest: string
}

const NON_INPUT_TYPES: ReadonlySet<string> = new Set([
  "assistant", "system", "idle", "compaction", "move", "tool", "directory", "context",
  "oauth", "key", "agent-switched", "model-switched", "location-switched",
  "session.inbox.enqueued", "session.message.content.updated",
])

export const formatShellCommandText = (command: string, output: string): string =>
  `The following shell command was executed by the user:\n\nCommand:\n${command}\n\nOutput:\n${output}`

export const joinedText = (content: string | ReadonlyArray<{ readonly type?: unknown; readonly text?: unknown }> | undefined): string =>
  typeof content === "string" ? content : (content ?? []).flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("")

export const rawJoinedText = (content: string | ReadonlyArray<{ readonly type?: unknown; readonly text?: unknown }> | undefined): string =>
  typeof content === "string" ? content : (content ?? []).flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n")

const mimeToModality = (mime: string): string | undefined =>
  mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : mime === "application/pdf" ? "pdf" : undefined

export const unsupportedMediaText = (mime: string, name: string | undefined): string | undefined => {
  const modality = mimeToModality(mime)
  return modality === undefined
    ? undefined
    : `ERROR: Cannot read ${name ? `"${name}"` : modality} (this model does not support ${modality} input). Inform the user.`
}

export interface UnmodeledMedia {
  readonly mediaType?: string
  readonly filename?: string
}

interface WireContentPart {
  readonly type?: unknown
  readonly text?: unknown
  readonly media?: unknown
  readonly filename?: unknown
}

export const modeledWireText = (
  content: string | ReadonlyArray<WireContentPart> | undefined,
): { readonly text: string; readonly unmodeledMedia: readonly UnmodeledMedia[] } => {
  if (typeof content === "string") return { text: content, unmodeledMedia: [] }
  const text: string[] = []
  const unmodeledMedia: UnmodeledMedia[] = []
  for (const part of content ?? []) {
    if (part?.type === "text") {
      if (typeof part.text === "string") text.push(part.text)
      continue
    }
    if (part?.type !== "media") continue
    const media = asRecord(part.media)
    const mime = media?.["mediaType"]
    const filename = typeof part.filename === "string" ? part.filename : undefined
    const rewrite = typeof mime === "string" ? unsupportedMediaText(mime, filename) : undefined
    if (rewrite === undefined) {
      unmodeledMedia.push({
        ...(typeof mime === "string" ? { mediaType: mime } : {}),
        ...(filename === undefined ? {} : { filename }),
      })
      continue
    }
    text.push(rewrite)
  }
  return { text: text.join(""), unmodeledMedia }
}

const escapeSystemUpdateText = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
export const wireSystemProjection = (rawText: string): string => `<system-update>\n${escapeSystemUpdateText(rawText)}\n</system-update>`

const CODE_MODE_TOOLS_HEADING = /^## Code Mode tools(?:\b[^\n]*)?$/m
const NEXT_TOP_HEADING = /^#{1,2}(?!#)\s/m
const CODE_MODE_RENDER_HEADING = /^# Code Mode$/m
const NEXT_H1_HEADING = /^#(?!#)\s/m
const CODE_MODE_EMPTY_NOTICE =
  /(?:^|\n)No Code Mode tools are currently available\. Later Code Mode catalog updates may add or remove tools\. Do not call `execute` unless there is at least one available Code Mode tool\.(?=\n|$)/g
const CODE_MODE_REMOVED_NOTICE =
  /(?:^|\n)Code Mode tools are no longer available\. Do not use any previously listed Code Mode tools\.(?=\n|$)/g
const CODE_MODE_CHANGED_NOTICE =
  /(?:^|\n)The Code Mode tool catalog has changed\.[^\n]*(?=\n|$)/g

const stripMarkdownSection = (text: string, startPattern: RegExp, stopPattern: RegExp): string => {
  let current = text
  for (;;) {
    const startMatch = startPattern.exec(current)
    if (startMatch === null) return current
    const startIdx = startMatch.index
    const afterStart = startIdx + startMatch[0].length
    const tail = current.slice(afterStart)
    const stopMatch = stopPattern.exec(tail)
    const endIdx = stopMatch === null ? current.length : afterStart + stopMatch.index
    const before = current.slice(0, startIdx).replace(/\n+$/, "")
    const after = current.slice(endIdx).replace(/^\n+/, "")
    current = before !== "" && after !== "" ? `${before}\n\n${after}` : `${before}${after}`
  }
}

// Strips OpenCode's unreachable Code Mode tool schemas before forwarding
// prompts to foreign ACP harnesses or persisting `sentText`.
export const stripCodeModeInstructions = (text: string): string => {
  if (text === "") return text
  let stripped = stripMarkdownSection(text, CODE_MODE_TOOLS_HEADING, NEXT_TOP_HEADING)
  stripped = stripMarkdownSection(stripped, CODE_MODE_RENDER_HEADING, NEXT_H1_HEADING)
  stripped = stripped
    .replace(CODE_MODE_EMPTY_NOTICE, "")
    .replace(CODE_MODE_REMOVED_NOTICE, "")
    .replace(CODE_MODE_CHANGED_NOTICE, "")
  return stripped.replace(/\n{3,}/g, "\n\n").trim()
}

const HOST_STEER_TEXTS: ReadonlySet<string> = new Set([
  "The previous response was interrupted. Continue from where you left off without repeating completed content.",
  "Your last response hit the output token limit (stop reason: length). Do not apologize, recap, or repeat yourself. Break the remaining work into smaller pieces.",
])
const BACKGROUND_NOTICE_HEAD = "User requested that active blocking work be moved to the background."
const BACKGROUND_NOTICE_TAIL = "until a later completion notification is added to the conversation."

export const hostNoticeText = (text: string): boolean =>
  HOST_STEER_TEXTS.has(text) ||
  (text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>")) ||
  (text.startsWith(BACKGROUND_NOTICE_HEAD) && text.endsWith(BACKGROUND_NOTICE_TAIL))

export type SyntheticRowClass = "foreign-subagent" | "deliverable-background" | "host-context" | "unrecognized"

const DELIVERABLE_BACKGROUND_SOURCES: ReadonlySet<string> = new Set(["shell", "codemode", "generate_image", "generate_video"])

const isInstructionMeta = (value: unknown): boolean => {
  const record = asRecord(value)
  return record !== undefined && Array.isArray(record.paths) && record.paths.every((entry) => typeof entry === "string")
}

export const classifySyntheticRow = (
  row: {
    readonly id?: unknown
    readonly text?: unknown
    readonly metadata?: unknown
  },
  promotedChildIDs?: ReadonlySet<string>,
  suppressedNoticeIds?: ReadonlySet<string>,
): SyntheticRowClass => {
  if (typeof row.text !== "string") return "unrecognized"
  const meta = asRecord(row.metadata)
  const source = meta?.["source"]
  const childID = typeof meta?.["childID"] === "string" ? meta["childID"] : undefined
  const suppressed = typeof row.id === "string" && suppressedNoticeIds?.has(row.id) === true
  if (
    !suppressed &&
    source === "subagent" &&
    isForeignChildSessionID(childID) &&
    typeof meta?.["state"] === "string" &&
    promotedChildIDs?.has(childID) === true
  ) {
    return "deliverable-background"
  }
  // Foreign-subagent notices are matched before generic `source: "subagent"`
  // so OpenCode's automatic SubagentReport for `ses_fsub...` children never
  // re-enters the parent's foreign trajectory unless promoted.
  if (
    isForeignChildCompletionID(row.id) ||
    meta?.["foreignSubagent"] === true ||
    asRecord(meta?.["foreignSubagent"]) !== undefined ||
    (source === "native-delegation" && meta?.["kind"] === "foreign-subagent") ||
    (source === "subagent" && isForeignChildSessionID(childID) && typeof meta?.["state"] === "string")
  ) {
    return "foreign-subagent"
  }
  if (
    (source === "subagent" && childID !== undefined && childID.length > 0 && typeof meta?.["state"] === "string") ||
    (typeof source === "string" && DELIVERABLE_BACKGROUND_SOURCES.has(source) && typeof meta?.["state"] === "string")
  ) {
    return "deliverable-background"
  }
  const notice = meta?.["notice"]
  if (
    (source === "native-delegation" && meta?.["kind"] === "foreign-subagent-task") ||
    (source === undefined && notice === "restart") ||
    (source === undefined && notice === undefined && isInstructionMeta(meta?.["instruction"])) ||
    ((row.metadata === undefined || row.metadata === null) && hostNoticeText(row.text))
  ) {
    return "host-context"
  }
  return "unrecognized"
}

export const classifyContextRow = (
  row: { readonly id?: unknown; readonly type?: unknown; readonly text?: unknown; readonly metadata?: unknown } | undefined,
  promotedChildIDs?: ReadonlySet<string>,
  suppressedNoticeIds?: ReadonlySet<string>,
): ConsumedKind => {
  if (row === undefined || typeof row.type !== "string") return "unknown"
  if (row.type === "synthetic") {
    const syntheticClass = classifySyntheticRow(row, promotedChildIDs, suppressedNoticeIds)
    if (syntheticClass === "deliverable-background") return "synthetic"
    if (syntheticClass === "foreign-subagent") return "foreign-notice"
    return "other"
  }
  if (row.type === "shell") {
    const meta = asRecord(row.metadata)
    return meta?.["background"] === true ? "other" : "user"
  }
  if (row.type === "user") return "user"
  if (row.type === "skill") return "skill"
  return NON_INPUT_TYPES.has(row.type) ? "other" : "unknown"
}

const foldedUserCaptureShape = (record: Record<string, unknown>): FoldedInput | "unsupported" | undefined => {
  if (record.files !== undefined && (!Array.isArray(record.files) || record.files.length !== 0)) return "unsupported"
  if (record.skills !== undefined) {
    if (!Array.isArray(record.skills)) return "unsupported"
    for (const skill of record.skills) {
      const entry = asRecord(skill)
      if (entry === undefined || entry.text !== undefined) return "unsupported"
    }
  }
  if (record.agents !== undefined && (!Array.isArray(record.agents) || record.agents.some((agent) => asRecord(agent) === undefined))) {
    return "unsupported"
  }
  if (typeof record.text !== "string" || record.text === "") return undefined
  if (typeof record.id !== "string" || !FOLDED_INPUT_ID.test(record.id)) return "unsupported"
  return { id: record.id, text: record.text }
}

export const collectFoldablePendingInputs = (
  infos: readonly unknown[],
  delivered: ReadonlySet<string>,
  promotedChildIDs?: ReadonlySet<string>,
  suppressedNoticeIds?: ReadonlySet<string>,
): readonly FoldedInput[] | "unsupported" => {
  const fresh: FoldedInput[] = []
  for (const info of infos) {
    const record = asRecord(info)
    if (record === undefined) continue
    if (typeof record.id === "string" && delivered.has(record.id)) continue
    if (record.type === "user") {
      const captured = foldedUserCaptureShape(record)
      if (captured === "unsupported") return "unsupported"
      if (captured !== undefined) fresh.push(captured)
      continue
    }
    if (record.type === "shell") {
      const meta = asRecord(record.metadata)
      if (meta?.["background"] === true) continue
      if (typeof record.command !== "string" || record.status === "running") return "unsupported"
      if (typeof record.id !== "string" || !FOLDED_INPUT_ID.test(record.id)) return "unsupported"
      const output = asRecord(record.output)
      const outputText = typeof output?.["output"] === "string" ? output["output"] : ""
      fresh.push({ id: record.id, text: formatShellCommandText(record.command, outputText) })
      continue
    }
    if (record.type === "skill") return "unsupported"
    if (record.type === "synthetic") {
      if (classifySyntheticRow(record, promotedChildIDs, suppressedNoticeIds) !== "deliverable-background") continue
      if (typeof record.text !== "string" || record.text === "") continue
      if (typeof record.id !== "string" || !FOLDED_INPUT_ID.test(record.id)) return "unsupported"
      fresh.push({ id: record.id, text: record.text, kind: "synthetic" })
    }
  }
  return fresh
}
