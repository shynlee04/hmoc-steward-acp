import { asPlainRecord } from "./protocol/plain-record"

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const nonBlankString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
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
