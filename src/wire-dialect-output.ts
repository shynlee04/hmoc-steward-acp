import { asPlainRecord } from "./protocol/plain-record"
export { asPlainRecord }

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

const asBoolean = (value: unknown): boolean | undefined => (typeof value === "boolean" ? value : undefined)

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

export const nonBlankString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export const firstNonBlank = (record: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const val = nonBlankString(record[key])
    if (val !== undefined) return val
  }
  return undefined
}

export const asJsonArray = (value: unknown): readonly unknown[] | undefined => {
  if (Array.isArray(value)) return value
  if (typeof value !== "string") return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export const asInputRecord = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw !== "string") return asPlainRecord(raw)
  try {
    return asPlainRecord(JSON.parse(raw))
  } catch {
    return undefined
  }
}

export const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> => {
  if (value === undefined) return {}
  const out: Partial<Record<K, V>> = {}
  out[key] = value
  return out
}

const stepMarker = (status: string | undefined): string => {
  const norm = (status ?? "").trim().toLowerCase()
  if (norm === "done" || norm === "completed" || norm === "complete") return "x"
  if (norm === "in_progress" || norm === "running" || norm === "active") return "~"
  if (norm === "failed" || norm === "error") return "!"
  if (norm === "cancelled" || norm === "canceled" || norm === "skipped") return "-"
  return " "
}

export const decodeChecklistItems = (
  raw: unknown,
  unitLabel: string,
): { readonly target: string; readonly planText: string } | undefined => {
  const items = asJsonArray(raw)
  if (items === undefined || items.length === 0) return undefined
  const lines: string[] = []
  let done = 0
  let failed = 0
  for (const item of items) {
    const rec = asPlainRecord(item)
    if (rec === undefined) continue
    const title = firstNonBlank(rec, ["title", "Title", "content", "Content", "text", "label", "description", "subject"])
    if (title === undefined) continue
    const marker = stepMarker(asString(rec.status) ?? asString(rec.Status))
    if (marker === "x") done += 1
    else if (marker === "!") failed += 1
    lines.push(`- [${marker}] ${title}`)
  }
  if (lines.length === 0) return undefined
  return {
    target: `${done}/${lines.length} ${unitLabel}${failed > 0 ? ` (${failed} failed)` : ""}`,
    planText: lines.join("\n"),
  }
}

export const decodeQuestionsTarget = (raw: unknown): string | undefined => {
  const rawQuestions = asJsonArray(raw)
  if (rawQuestions === undefined || rawQuestions.length === 0) return undefined
  const prompts = rawQuestions
    .map((q) => {
      const rec = asPlainRecord(q)
      return rec === undefined ? undefined : firstNonBlank(rec, ["question", "Question", "header", "prompt", "Prompt"])
    })
    .filter((value): value is string => value !== undefined)
  if (prompts.length === 0) return undefined
  return prompts.length === 1 ? prompts[0] : `${prompts[0]} (+${prompts.length - 1})`
}

export const formatMultiEditPlanText = (
  edits: readonly unknown[],
  oldKeys: readonly string[],
  newKeys: readonly string[],
  path?: string,
): string | undefined => {
  const sections: string[] = []
  let idx = 0
  for (const item of edits) {
    const rec = asPlainRecord(item)
    if (rec === undefined) continue
    const oldStr = oldKeys.map((k) => asString(rec[k])).find((v): v is string => v !== undefined)
    const newStr = newKeys.map((k) => asString(rec[k])).find((v): v is string => v !== undefined)
    if (oldStr === undefined && newStr === undefined) continue
    idx += 1
    const oldLines = (oldStr ?? "").replaceAll("\r\n", "\n").split("\n").map((l) => `-${l}`).join("\n")
    const newLines = (newStr ?? "").replaceAll("\r\n", "\n").split("\n").map((l) => `+${l}`).join("\n")
    sections.push(`@@ edit ${idx} @@\n${oldStr === undefined ? "" : `${oldLines}\n`}${newStr === undefined ? "" : newLines}`.trimEnd())
  }
  if (sections.length === 0) return undefined
  const body = sections.join("\n\n")
  if (path !== undefined && path.trim() !== "" && !/[\r\n]/.test(path)) {
    return `--- a/${path}\n+++ b/${path}\n${body}`
  }
  return body
}

export const collectDialectErrorText = (
  message: string,
  data: Readonly<Record<string, unknown>> | undefined,
): { readonly combined: string; readonly rawKind?: string; readonly userMessage?: string } => {
  const parts: string[] = [message]
  let rawKind: string | undefined
  let userMessage: string | undefined
  if (data !== undefined) {
    const errorInfo = asPlainRecord(data["errorInfo"]) ?? asPlainRecord(data["error_info"])
    for (const candidate of [asString(data["reason"]), asString(data["errorKind"]), asString(data["status"]), asString(data["code"]), asString(errorInfo?.["reason"])]) {
      if (candidate !== undefined && candidate.trim() !== "") { rawKind ??= candidate; parts.push(candidate) }
    }
    const um = asString(data["user_message"]) ?? asString(data["userMessage"])
    if (um !== undefined && um.trim() !== "") { userMessage = um; parts.push(um) }
    for (const candidate of [asString(data["message"]), asString(data["detail"]), asString(data["details"]), asString(errorInfo?.["domain"])]) {
      if (candidate !== undefined && candidate.trim() !== "") parts.push(candidate)
    }
  }
  return { combined: parts.join(" "), ...opt("rawKind", rawKind), ...opt("userMessage", userMessage) }
}

export const buildSubagentStartedMeta = (
  agentId: string | undefined,
  src: Readonly<Record<string, unknown>>,
  titleKeys: readonly string[],
  taskKeys: readonly string[],
  profileKeys: readonly string[],
) => agentId === undefined ? undefined : {
  agentId,
  ...opt("title", firstNonBlank(src, titleKeys)),
  ...opt("task", firstNonBlank(src, taskKeys)),
  ...opt("profile", firstNonBlank(src, profileKeys)),
  ...opt("model", asString(src.model)),
  ...opt("isBackground", asBoolean(src.isBackground)),
}

export const buildSubagentCompletedMeta = (
  agentId: string | undefined,
  success: boolean | undefined,
  src: Readonly<Record<string, unknown>>,
  summaryKeys: readonly string[],
) => agentId === undefined || success === undefined ? undefined : {
  agentId,
  success,
  ...opt("summary", firstNonBlank(src, summaryKeys)),
}

const MAX_MATCH_ITEMS = 50

const extractTextFromArray = (items: readonly unknown[], depth: number): string | undefined => {
  if (items.length === 0 || depth > 2) return undefined
  const lines: string[] = []
  for (const item of items) {
    if (lines.length >= MAX_MATCH_ITEMS) break
    if (typeof item === "string") {
      if (item !== "") lines.push(item)
      continue
    }
    const rec = asPlainRecord(item)
    if (rec === undefined) continue
    if (rec.type === "text" && typeof rec.text === "string" && rec.text !== "") {
      lines.push(rec.text)
      continue
    }
    if (rec.type === "content") {
      const inner = asPlainRecord(rec.content)
      if (inner?.type === "text" && typeof inner.text === "string" && inner.text !== "") {
        lines.push(inner.text)
      }
      continue
    }
    const path = nonBlankString(rec.path) ?? nonBlankString(rec.file) ?? nonBlankString(rec.filePath)
    const lineNum = asNumber(rec.line) ?? asNumber(rec.lineNumber)
    const snippet = nonBlankString(rec.text) ?? nonBlankString(rec.content) ?? nonBlankString(rec.match)
    if (path !== undefined && snippet !== undefined) {
      lines.push(`${path}${lineNum === undefined ? "" : `:${lineNum}`}: ${snippet}`)
    } else if (path !== undefined) {
      lines.push(`${path}${lineNum === undefined ? "" : `:${lineNum}`}`)
    } else if (snippet !== undefined) {
      lines.push(snippet)
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined
}

const extractErrorValue = (value: unknown): string | undefined => {
  const direct = nonBlankString(value)
  if (direct !== undefined) return direct
  const rec = asPlainRecord(value)
  if (rec === undefined) return undefined
  return (
    nonBlankString(rec.message) ??
    nonBlankString(rec.reason) ??
    nonBlankString(rec.detail) ??
    nonBlankString(rec.details) ??
    nonBlankString(rec.error)
  )
}

const extractStructuredRecord = (
  record: Readonly<Record<string, unknown>>,
  preferredKeys: readonly string[],
  depth: number,
): string | undefined => {
  for (const key of preferredKeys) {
    if (key === "stdout") continue
    const value = record[key]
    if (typeof value === "string" && value !== "") return value
  }
  const stdout = asString(record.stdout)
  const stderr = asString(record.stderr)
  if (stdout !== undefined || stderr !== undefined) {
    const combined = [stdout, stderr].filter((part): part is string => part !== undefined && part !== "").join("\n")
    if (combined !== "") return combined
    const exitCode = asNumber(record.exitCode) ?? asNumber(record.exit_code)
    if (exitCode !== undefined) return `exit code ${exitCode}`
  }
  if (record.result !== undefined && depth < 2) {
    const direct = asString(record.result)
    if (direct !== undefined && direct !== "") return direct
    if (Array.isArray(record.result)) {
      const joined = extractTextFromArray(record.result, depth + 1)
      if (joined !== undefined) return joined
    }
    const nested = asPlainRecord(record.result)
    if (nested !== undefined) {
      const inner = extractStructuredRecord(nested, preferredKeys, depth + 1)
      if (inner !== undefined) return inner
    }
  }
  for (const key of ["message", "markdown"] as const) {
    const value = asString(record[key])
    if (value !== undefined && value !== "") return value
  }
  const errorText = extractErrorValue(record.error)
  if (errorText !== undefined) return errorText
  if (record.rejected === true) return nonBlankString(record.reason) ?? "rejected"
  if (record.permissionDenied === true) return "permission denied"
  for (const key of ["reason", "detail", "details"] as const) {
    const value = nonBlankString(record[key])
    if (value !== undefined) return value
  }
  if (Array.isArray(record.matches)) {
    const joined = extractTextFromArray(record.matches, depth + 1)
    if (joined !== undefined) return joined
  }
  const totalMatches = asNumber(record.totalMatches)
  if (totalMatches !== undefined) return `${totalMatches} matches${record.truncated === true ? " (truncated)" : ""}`
  const totalFiles = asNumber(record.totalFiles)
  const totalDiagnostics = asNumber(record.totalDiagnostics)
  if (totalDiagnostics !== undefined) return `${totalDiagnostics} diagnostics across ${totalFiles ?? 0} files`
  if (totalFiles !== undefined) return `${totalFiles} files${record.truncated === true ? " (truncated)" : ""}`
  const referenceCount = asNumber(record.referenceCount)
  if (referenceCount !== undefined) return `${referenceCount} references`
  const resultCount = asNumber(record.resultCount)
  if (resultCount !== undefined) return `${resultCount} results`
  return undefined
}

export const extractStructuredRawOutput = (
  raw: unknown,
  preferredKeys: readonly string[],
): string | undefined => {
  if (typeof raw === "string") return raw
  if (Array.isArray(raw)) return extractTextFromArray(raw, 0)
  const record = asPlainRecord(raw)
  if (record === undefined) return undefined
  return extractStructuredRecord(record, preferredKeys, 0)
}
