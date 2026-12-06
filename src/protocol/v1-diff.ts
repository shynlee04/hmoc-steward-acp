import { preserveOpenTypeVariant } from "./canonical"
import type { CanonicalDiffChange, CanonicalToolCallContent } from "./canonical"

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

const decodeChange = (value: unknown): CanonicalDiffChange | undefined => {
  const record = isRecord(value) ? value : undefined
  const operation = stringOf(record?.["operation"])
  if (record === undefined || operation === undefined) return undefined
  if (operation === "add" || operation === "delete" || operation === "modify") {
    const path = stringOf(record["path"])
    return path === undefined ? undefined : { operation, path }
  }
  if (operation === "move" || operation === "copy") {
    const oldPath = stringOf(record["oldPath"])
    const path = stringOf(record["path"]) ?? stringOf(record["newPath"])
    return oldPath === undefined || path === undefined ? undefined : { operation, oldPath, path }
  }
  return { ...record, operation }
}

const decodeChanges = (value: unknown): readonly CanonicalDiffChange[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const changes: CanonicalDiffChange[] = []
  for (const item of value) {
    const change = decodeChange(item)
    if (change === undefined) return undefined
    changes.push(change)
  }
  return changes
}

const nullableText = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === "string"

export const decodeV1DiffContent = (
  record: Readonly<Record<string, unknown>>,
): CanonicalToolCallContent | undefined => {
  if (Object.hasOwn(record, "changes")) {
    const changes = decodeChanges(record["changes"])
    if (changes === undefined) return undefined
    const patch = stringOf(record["patch"]) ?? stringOf(record["diff"])
    if (changes.length === 0 && patch === undefined) return undefined
    return { type: "diff", changes, ...(patch === undefined ? {} : { patch: { format: "git_patch", text: patch } }) }
  }
  const patch = stringOf(record["patch"]) ?? stringOf(record["diff"])
  if (patch !== undefined) return { type: "diff", changes: [], patch: { format: "git_patch", text: patch } }
  const path = stringOf(record["path"])
  const oldText = record["oldText"]
  const newText = record["newText"]
  if (path === undefined || (!Object.hasOwn(record, "oldText") && !Object.hasOwn(record, "newText"))) return undefined
  if (!nullableText(oldText) || !nullableText(newText)) return undefined
  return preserveOpenTypeVariant({ ...record, type: "diff" })
}
