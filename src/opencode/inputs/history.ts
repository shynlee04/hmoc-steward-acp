import { fileURLToPath } from "node:url"
import { isForkNoticeRow } from "./synthetic-classify"
import {
  asRecord,
  boundedJson as wireBoundedJson,
  classifySyntheticRow,
  decodeToolOutput,
  formatShellCommandText,
  isUnknownArray,
  safeJson,
  unsupportedMediaText,
  type HistoryRow,
} from "./wire-text"

const AUDIT_MARKER_TYPES: ReadonlySet<string> = new Set(["idle", "model-switched", "agent-switched", "location-switched"])
const PROMPT_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const boundedJson = (value: unknown): string => wireBoundedJson(value) ?? "[unserializable]"

const formatToolResultPayload = (record: Record<string, unknown>): string | undefined => {
  const decoded = decodeToolOutput(record, "history")
  if (decoded === undefined) return undefined
  if (decoded.kind === "error") return `[tool error: ${decoded.text}]`
  if (decoded.kind === "denied") return `[execution denied: ${decoded.text}]`
  return decoded.text
}

const asTextArray = (value: unknown): string[] | undefined => {
  if (!isUnknownArray(value)) return undefined
  const out: string[] = []
  for (const part of value) {
    const record = asRecord(part)
    if (record === undefined) return undefined
    const rendered = formatToolResultPayload(record)
    if (rendered === undefined) return undefined
    out.push(rendered)
  }
  return out
}

const serializeToolPart = (entry: Record<string, unknown>, messageInterrupted: boolean): string | "invalid" => {
  const state = asRecord(entry.state)
  const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : undefined
  const id = typeof entry.id === "string" && entry.id !== "" ? entry.id : undefined
  if (name === undefined || id === undefined) return "invalid"
  if (state === undefined) {
    return messageInterrupted ? `[tool ${name}] input: {}\n[tool interrupted before completion]` : "invalid"
  }
  const input = state.input === undefined ? "{}" : safeJson(state.input)
  if (input === undefined) return "invalid"
  if (state.status === "streaming" || state.status === "running") {
    return `[tool ${name}] input: ${input}\n[tool interrupted before completion]`
  }
  if (state.status === "error") {
    const error = asRecord(state.error)
    const rawMsg = error?.["message"]
    const msg =
      typeof rawMsg === "string" && rawMsg !== ""
        ? rawMsg
        : typeof state.error === "string" && state.error !== ""
          ? state.error
          : state.error !== undefined
            ? boundedJson(state.error)
            : "unknown error"
    const errType = typeof error?.["type"] === "string" && error["type"] !== "" ? error["type"] : undefined
    const label = errType !== undefined && !msg.includes(errType) ? `${msg} (${errType})` : msg
    const content = Array.isArray(state.content) ? asTextArray(state.content) : undefined
    const tail = content !== undefined && content.length > 0 ? `\n${content.join("\n")}` : ""
    return `[tool ${name}] input: ${input}\n[tool error: ${label}]${tail}`
  }
  if (state.status === "completed") {
    if (state.content === undefined) {
      return `[tool ${name}] input: ${input}\n[completed with empty output]`
    }
    const out = asTextArray(state.content)
    if (out === undefined) return "invalid"
    const body = out.length === 0 ? "[completed with empty output]" : out.join("\n")
    return `[tool ${name}] input: ${input}\n${body}`
  }
  return messageInterrupted ? `[tool ${name}] input: ${input}\n[tool interrupted before completion]` : "invalid"
}

const mentionShape = (value: unknown): boolean => {
  if (value === undefined) return true
  const mention = asRecord(value)
  return mention !== undefined && typeof mention.start === "number" && Number.isFinite(mention.start)
    && typeof mention.end === "number" && Number.isFinite(mention.end) && typeof mention.text === "string"
}

const optionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === "string"

const attachmentLocation = (source: Record<string, unknown>): string | undefined => {
  if (source.type !== "uri" || typeof source.uri !== "string") return undefined
  const url = URL.parse(source.uri)
  if (url?.protocol !== "file:") return undefined
  try {
    return fileURLToPath(url)
  } catch {
    return undefined
  }
}

const fileAttachmentText = (entry: Record<string, unknown>, source: Record<string, unknown>): string | "drop" => {
  const mime = typeof entry.mime === "string" ? entry.mime : ""
  const name = typeof entry.name === "string" ? entry.name : undefined
  const unsupported = unsupportedMediaText(mime, name)
  if (unsupported !== undefined) return unsupported
  const data = typeof entry.data === "string" ? entry.data : ""
  if (mime === "text/plain") {
    const label = `Attached file: ${entry.name ?? (source.type === "uri" ? source.uri : "inline attachment")}`
    return `\n\n${[label, entry.description === undefined ? undefined : `Description: ${entry.description}`, "", Buffer.from(data, "base64").toString("utf8")].filter((line): line is string => line !== undefined).join("\n")}`
  }
  if (entry.mime === "application/x-directory") {
    const label = `Attached directory: ${attachmentLocation(source) ?? entry.name ?? (source.type === "uri" ? source.uri : "directory")}`
    const listing = data.length === 0 ? undefined : Buffer.from(data, "base64").toString("utf8")
    return `\n\n${[label, entry.description === undefined ? undefined : `Description: ${entry.description}`, listing === undefined ? undefined : "", listing].filter((line): line is string => line !== undefined).join("\n")}`
  }
  return "drop"
}

const userSidecars = (record: Record<string, unknown>): { readonly skillTexts: readonly string[]; readonly fileTexts: readonly string[] } | "invalid" => {
  const skillTexts: string[] = []
  const fileTexts: string[] = []
  for (const key of ["files", "agents", "skills"] as const) {
    const value = record[key]
    if (value === undefined) continue
    if (!isUnknownArray(value)) return "invalid"
    for (const item of value) {
      const entry = asRecord(item)
      if (entry === undefined || !mentionShape(entry.mention)) return "invalid"
      if (key === "files") {
        const source = asRecord(entry.source)
        const sourceOk = source !== undefined && (source.type === "inline" || (source.type === "uri" && typeof source.uri === "string"))
        if (typeof entry.data !== "string" || !PROMPT_BASE64.test(entry.data) || typeof entry.mime !== "string" || !sourceOk || !optionalString(entry.name) || !optionalString(entry.description)) return "invalid"
        const rendered = fileAttachmentText(entry, source)
        if (rendered !== "drop") fileTexts.push(rendered)
      } else {
        if (typeof entry.name !== "string") return "invalid"
        if (key === "skills") {
          if (typeof entry.id !== "string" || (entry.text !== undefined && typeof entry.text !== "string")) return "invalid"
          if (typeof entry.text === "string" && entry.text !== "") skillTexts.push(entry.text)
        }
      }
    }
  }
  return { skillTexts, fileTexts }
}

const isNonDeliverableHostNoticeSynthetic = (record: Record<string, unknown>): boolean => {
  if (isForkNoticeRow({ id: record.id, text: record.text })) return true
  const meta = asRecord(record.metadata)
  if (meta === undefined) return false
  if (
    meta["source"] === "native-delegation" &&
    (meta["kind"] === "subagent-lineage-index" || meta["kind"] === "acp-doctor-report")
  ) {
    return true
  }
  if (meta["source"] === "goal" && meta["reminder"] === true) return true
  if (meta["notice"] === "repl-reset") return true
  if (meta["source"] === "console.watch" && Object.keys(meta).length === 1) return true
  return Object.prototype.hasOwnProperty.call(meta, "openai.persistent-reminder")
}

const projectSynthetic = (
  record: Record<string, unknown>,
  promotedChildIDs?: ReadonlySet<string>,
  suppressedNoticeIds?: ReadonlySet<string>,
): { readonly kind: "user" | "goal" | "foreign-subagent" | "host-context"; readonly text: string } | "invalid" => {
  if (typeof record.text !== "string") return "invalid"
  const syntheticClass = classifySyntheticRow({ id: record.id, text: record.text, metadata: record.metadata }, promotedChildIDs, suppressedNoticeIds)
  if (syntheticClass === "foreign-subagent") return { kind: "foreign-subagent", text: record.text }
  if (syntheticClass === "deliverable-background") return { kind: "user", text: record.text }
  if (syntheticClass === "goal") return { kind: "goal", text: record.text }
  if (syntheticClass === "host-context") {
    return { kind: isNonDeliverableHostNoticeSynthetic(record) ? "host-context" : "user", text: record.text }
  }
  return "invalid"
}

const unmodeledMediaPlaceholder = (mime: string, filename: string | undefined): string =>
  `[media ${mime}${filename === undefined || filename === "" ? "" : ` ${filename}`}]`

const asJoinedTextParts = (content: unknown): string | undefined => {
  if (!isUnknownArray(content)) return undefined
  const texts: string[] = []
  for (const part of content) {
    const entry = asRecord(part)
    if (entry === undefined) return undefined
    if (entry.type === "text") {
      if (typeof entry.text !== "string") return undefined
      texts.push(entry.text)
      continue
    }
    if (entry.type === "file") {
      if (typeof entry.url !== "string" || entry.url.length === 0 || !optionalString(entry.mime)) return undefined
      continue
    }
    if (entry.type === "media") {
      const media = asRecord(entry.media)
      const rawMime = media?.["mediaType"]
      const mime = typeof rawMime === "string" && rawMime !== "" ? rawMime : undefined
      if (mime === undefined) return undefined
      const filename = typeof entry.filename === "string" && entry.filename !== "" ? entry.filename : undefined
      // The stamped wire leaves an unmodeled media part out of the text and
      // pauses by name; the durable transcript must not silently forget it.
      const rewrite = unsupportedMediaText(mime, filename)
      texts.push(rewrite ?? unmodeledMediaPlaceholder(mime, filename))
      continue
    }
    if (entry.type === "image" || entry.type === "audio" || entry.type === "patch") continue
    return undefined
  }
  return texts.join("")
}

const extractWindowMessages = (record: Record<string, unknown>): readonly unknown[] | undefined => {
  const nativeRec = asRecord(record.native)
  if (Array.isArray(nativeRec?.["messages"])) return nativeRec["messages"]
  const providerCtx = record.providerContext
  const providerRec = asRecord(providerCtx)
  if (Array.isArray(providerRec?.["messages"])) return providerRec["messages"]
  if (Array.isArray(providerCtx)) return providerCtx
  return undefined
}

const projectWindowPart = (part: unknown): string | undefined => {
  const entry = asRecord(part)
  if (entry === undefined) return undefined
  const type = entry.type
  if (type === "text" && typeof entry.text === "string") return entry.text
  if (type === "reasoning" && typeof entry.text === "string") return entry.text === "" ? "" : `[reasoning] ${entry.text}`
  if (type === "compaction") {
    if (typeof entry.text === "string" && entry.text !== "") return entry.text
    if (typeof entry.encrypted === "string") return "[encrypted provider compaction state]"
    return ""
  }
  if (type === "effort") {
    const prev = typeof entry.previous === "string" ? entry.previous : "?"
    const next = typeof entry.effort === "string" ? entry.effort : "?"
    return `[effort ${prev}→${next}]`
  }
  if (type === "media") {
    const media = asRecord(entry.media)
    const mime = typeof media?.["mediaType"] === "string" ? media["mediaType"] : "unknown"
    const filename = typeof entry.filename === "string" && entry.filename !== "" ? entry.filename : undefined
    return unmodeledMediaPlaceholder(mime, filename)
  }
  if (type === "tool-call") {
    const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : "tool"
    const id = typeof entry.id === "string" && entry.id !== "" ? entry.id : "?"
    return `[tool ${name} (${id})] input: ${boundedJson(entry.input ?? {})}`
  }
  if (type === "tool-result") {
    const name = typeof entry.name === "string" && entry.name !== "" ? entry.name : "tool"
    const id = typeof entry.id === "string" && entry.id !== "" ? entry.id : "?"
    const result = asRecord(entry.result)
    const rendered = result === undefined ? boundedJson(entry.result) : (formatToolResultPayload(result) ?? boundedJson(result))
    return `[tool ${name} (${id})] ${rendered}`
  }
  return formatToolResultPayload(entry)
}

const projectCompactionWindow = (messages: readonly unknown[]): string | undefined => {
  const blocks: string[] = []
  for (const raw of messages) {
    const msg = asRecord(raw)
    const role = msg?.role
    if (msg === undefined || (role !== "user" && role !== "assistant" && role !== "tool" && role !== "system")) {
      return undefined
    }
    const content = msg.content
    if (typeof content === "string") {
      if (content !== "") blocks.push(`[${role}] ${content}`)
      continue
    }
    if (!isUnknownArray(content)) return undefined
    const lines: string[] = []
    for (const part of content) {
      const rendered = projectWindowPart(part)
      if (rendered === undefined) return undefined
      if (rendered !== "") lines.push(rendered)
    }
    if (lines.length > 0) blocks.push(`[${role}]\n${lines.join("\n")}`)
  }
  return blocks.join("\n\n")
}

export const projectHistory = (
  infos: readonly unknown[],
  promotedChildIDs?: ReadonlySet<string>,
  suppressedNoticeIds?: ReadonlySet<string>,
): readonly HistoryRow[] | "invalid" => {
  const rows: HistoryRow[] = []
  let skippedCheckpoint = false
  let skippedEnvelope = false
  let poisoned = false
  for (const raw of infos) {
    const record = asRecord(raw)
    const id = record?.id
    if (record === undefined || typeof id !== "string" || id === "" || typeof record.type !== "string") {
      poisoned = true
      continue
    }
    if (AUDIT_MARKER_TYPES.has(record.type)) continue
    const metadata = asRecord(record.metadata)
    if (record.type === "compaction" && metadata?.["source"] === "native-delegation" && metadata["fold"] === undefined) {
      skippedCheckpoint = true
      if (metadata["pendingInputs"] !== undefined) skippedEnvelope = true
      continue
    }
    if (record.type === "system") continue
    if (record.type === "synthetic") {
      const projected = projectSynthetic(record, promotedChildIDs, suppressedNoticeIds)
      if (projected === "invalid") {
        poisoned = true
        continue
      }
      rows.push({ id, kind: projected.kind, text: projected.text })
      continue
    }
    if (record.type === "compaction") {
      if (record.status === "failed") continue
      if (record.status !== "completed") {
        poisoned = true
        continue
      }
      const rawTranscript = metadata?.["transcript"]
      const foldTranscript = metadata?.["fold"] !== undefined && typeof rawTranscript === "string" && rawTranscript !== ""
        ? rawTranscript
        : undefined
      const recent = foldTranscript === undefined
        ? [metadata?.["recent"], record.recent].find(
          (part): part is string => typeof part === "string" && part !== "",
        )
        : undefined
      const summaryText = typeof record.summary === "string" && record.summary.trim() !== "" ? record.summary : undefined
      const windowMessages = summaryText === undefined && foldTranscript === undefined ? extractWindowMessages(record) : undefined
      const projectedWindow = windowMessages === undefined ? undefined : projectCompactionWindow(windowMessages)
      if (windowMessages !== undefined && projectedWindow === undefined) {
        poisoned = true
        continue
      }
      const parts = [summaryText, projectedWindow, foldTranscript ?? recent].filter(
        (part): part is string => typeof part === "string" && part !== "",
      )
      const isBareFold = metadata?.["source"] === "native-delegation" && metadata?.["fold"] === "bare"
      if (parts.length === 0 && !isBareFold) {
        poisoned = true
        continue
      }
      rows.length = 0
      poisoned = false
      rows.push({ id, kind: "compaction", text: parts.join("\n\n") })
      continue
    }
    if (record.type === "user") {
      const sidecars = userSidecars(record)
      const contentText = record.content === undefined ? undefined : asJoinedTextParts(record.content)
      if (sidecars === "invalid" || (record.content !== undefined && contentText === undefined)) {
        poisoned = true
        continue
      }
      const baseText = typeof record.text === "string" ? record.text : contentText
      if (baseText === undefined) {
        poisoned = true
        continue
      }
      const parts = [...sidecars.skillTexts]
      if (baseText !== "") parts.push(baseText)
      const joined = parts.join("\n")
      const fileTail = sidecars.fileTexts
        .map((chunk, index) => (chunk.startsWith("\n\n") || (joined === "" && index === 0) ? chunk : `\n\n${chunk}`))
        .join("")
      const text = joined + fileTail
      if (text === "") continue
      rows.push({ id, kind: "user", text })
      continue
    }
    if (record.type === "skill") {
      if (typeof record.text !== "string") {
        poisoned = true
        continue
      }
      rows.push({ id, kind: "skill", text: record.text })
      continue
    }
    if (record.type === "shell") {
      if (metadata?.["background"] === true) continue
      if (typeof record.command !== "string") {
        poisoned = true
        continue
      }
      const status = typeof record.status === "string" ? record.status : "exited"
      if (status === "running") {
        poisoned = true
        continue
      }
      const output = asRecord(record.output)
      const outputText = typeof output?.["output"] === "string" ? output["output"] : ""
      rows.push({
        id,
        kind: "shell",
        text: formatShellCommandText(record.command, outputText),
      })
      continue
    }
    if (record.type === "assistant") {
      const content = record.content
      if (content !== undefined && !Array.isArray(content)) {
        poisoned = true
        continue
      }
      if (typeof record.text === "string" && content === undefined) {
        rows.push({ id, kind: "assistant", text: record.text })
        continue
      }
      if (!isUnknownArray(content)) {
        poisoned = true
        continue
      }
      const messageInterrupted = record.error !== undefined || record.finish === undefined
      const texts: string[] = []
      let malformed = false
      for (const part of content) {
        const entry = asRecord(part)
        if (entry === undefined) {
          malformed = true
          break
        }
        if (entry.type === "text" || entry.type === "reasoning") {
          if (typeof entry.text === "string") texts.push(entry.text)
          continue
        }
        if (
          entry.type === "step-start" ||
          entry.type === "step-finish" ||
          entry.type === "patch" ||
          entry.type === "snapshot" ||
          entry.type === "compaction" ||
          entry.type === "subtask" ||
          entry.type === "agent" ||
          entry.type === "retry" ||
          entry.type === "file" ||
          entry.type === "image" ||
          entry.type === "audio" ||
          entry.type === "media"
        ) continue
        if (entry.type === "tool") {
          const serialized = serializeToolPart(entry, messageInterrupted)
          if (serialized === "invalid") {
            malformed = true
            break
          }
          texts.push(serialized)
          continue
        }
        malformed = true
        break
      }
      if (malformed) {
        poisoned = true
        continue
      }
      rows.push({ id, kind: "assistant", text: texts.join("") })
      continue
    }
    poisoned = true
  }
  if (poisoned) return "invalid"
  if (rows.length === 0 && skippedCheckpoint && !skippedEnvelope) return "invalid"
  return rows
}
