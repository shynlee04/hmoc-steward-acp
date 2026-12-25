import { LEGACY_PLUGIN_ID, PLUGIN_ID } from "./permission-anchors"
import { isPlainRecord } from "../protocol/plain-record"

export const MIGRATION_RECEIPT_FILE = ".migrated-from-legacy-v1.json"

const MIGRATION_ROOT_ENTRIES = [
  "provider-secrets.json",
  "accounts",
  "owned-processes",
] as const

export type MigrationKvCutover = "one-time-namespace-cutover"

export type PluginIdMigrationStatus =
  | "migrated"
  | "already-migrated"
  | "not-needed"
  | "partial-retry"
  | "partial-failure"

export interface PluginIdMigrationReceipt {
  readonly schemaVersion: 1
  readonly fromPluginId: string
  readonly toPluginId: string
  readonly migratedAt: string
  readonly copiedCount: number
  readonly skippedExistingCount: number
  readonly kvCutover: MigrationKvCutover
}

export interface MigrationSourceEntry {
  readonly relativePath: string
  readonly kind: "file" | "directory" | "symlink" | "other"
  readonly mode: number
}

export interface MigrationCopyOperation {
  readonly relativePath: string
  readonly kind: "directory" | "file"
  readonly mode: number
}

export interface PluginIdMigrationPlan {
  readonly status: PluginIdMigrationStatus
  readonly fromPluginId: string
  readonly toPluginId: string
  readonly shouldWriteReceipt: boolean
  readonly directories: readonly MigrationCopyOperation[]
  readonly files: readonly MigrationCopyOperation[]
  readonly skippedExisting: readonly string[]
  readonly ignoredEntries: readonly string[]
}

export interface PluginIdMigrationActualCounts {
  readonly copiedCount: number
  readonly skippedExistingCount: number
  readonly failedCount: number
}

export interface PluginIdMigrationSummary {
  readonly status: PluginIdMigrationStatus
  readonly fromPluginId: string
  readonly toPluginId: string
  readonly copiedCount: number
  readonly skippedExistingCount: number
  readonly failedCount: number
  readonly ignoredCount: number
  readonly kvCutover: MigrationKvCutover
  readonly migratedAt: string | null
}

const FILE_ONLY_ROOT = "provider-secrets.json"

export const isValidManagedMigrationRoot = (value: string): boolean => {
  if (value === "" || value !== value.trim() || /[\0\p{Cc}]/u.test(value)) return false
  if (value === "." || value === ".." || value === FILE_ONLY_ROOT) return false
  if (value.includes("/") || value.includes("\\") || value.includes(":")) return false
  return true
}

export const mergeMigrationRoots = (managedMigrationRoots: readonly string[] = []): readonly string[] => {
  const out: string[] = [...MIGRATION_ROOT_ENTRIES]
  const seen = new Set<string>(out)
  for (const root of managedMigrationRoots) {
    if (!isValidManagedMigrationRoot(root) || seen.has(root)) continue
    seen.add(root)
    out.push(root)
  }
  return Object.freeze(out)
}

const compareCodepoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const isSafeRelativePath = (relPath: string, allowedRoots: ReadonlySet<string>): boolean => {
  if (relPath === "" || /[\0\p{Cc}]/u.test(relPath)) return false
  if (relPath.startsWith("/") || relPath.endsWith("/") || relPath.includes("\\") || /^[A-Za-z]:/.test(relPath)) {
    return false
  }
  const segments = relPath.split("/")
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return false
  const top = segments[0]
  if (top === undefined || !allowedRoots.has(top)) return false
  if (top === FILE_ONLY_ROOT && segments.length > 1) return false
  return true
}

const resolveMode = (
  relativePath: string,
  kind: "file" | "directory",
  sourceMode: number,
  executableRoots: ReadonlySet<string>,
): number => {
  if (kind === "directory") return 0o700
  const slashIdx = relativePath.indexOf("/")
  const top = slashIdx === -1 ? undefined : relativePath.slice(0, slashIdx)
  if (top !== undefined && executableRoots.has(top)) {
    return (sourceMode & 0o100) !== 0 ? 0o700 : 0o600
  }
  return 0o600
}

const ancestorDirsOf = (relativePath: string): readonly string[] => {
  const segments = relativePath.split("/")
  const out: string[] = []
  for (let i = 1; i < segments.length; i += 1) {
    out.push(segments.slice(0, i).join("/"))
  }
  return out
}

const isDescendantOfAny = (relativePath: string, prefixes: ReadonlySet<string>): boolean => {
  for (const prefix of prefixes) {
    if (relativePath === prefix || relativePath.startsWith(`${prefix}/`)) return true
  }
  return false
}

export const parseMigrationReceipt = (raw: unknown): PluginIdMigrationReceipt | undefined => {
  let candidate: unknown = raw
  if (typeof raw === "string") {
    try {
      candidate = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (!isPlainRecord(candidate)) return undefined
  if (candidate.schemaVersion !== 1) return undefined
  if (typeof candidate.fromPluginId !== "string" || candidate.fromPluginId.trim() === "") return undefined
  if (typeof candidate.toPluginId !== "string" || candidate.toPluginId.trim() === "") return undefined
  if (typeof candidate.migratedAt !== "string" || candidate.migratedAt.trim() === "") return undefined
  if (
    typeof candidate.copiedCount !== "number" ||
    !Number.isSafeInteger(candidate.copiedCount) ||
    candidate.copiedCount < 0
  ) {
    return undefined
  }
  if (
    typeof candidate.skippedExistingCount !== "number" ||
    !Number.isSafeInteger(candidate.skippedExistingCount) ||
    candidate.skippedExistingCount < 0
  ) {
    return undefined
  }
  if (candidate.kvCutover !== "one-time-namespace-cutover") return undefined
  return {
    schemaVersion: 1,
    fromPluginId: candidate.fromPluginId,
    toPluginId: candidate.toPluginId,
    migratedAt: candidate.migratedAt,
    copiedCount: candidate.copiedCount,
    skippedExistingCount: candidate.skippedExistingCount,
    kvCutover: "one-time-namespace-cutover",
  }
}

export const createMigrationReceipt = (input: {
  readonly fromPluginId?: string
  readonly toPluginId?: string
  readonly migratedAt: string
  readonly copiedCount: number
  readonly skippedExistingCount: number
}): PluginIdMigrationReceipt => ({
  schemaVersion: 1,
  fromPluginId: input.fromPluginId ?? LEGACY_PLUGIN_ID,
  toPluginId: input.toPluginId ?? PLUGIN_ID,
  migratedAt: input.migratedAt,
  copiedCount: Math.max(0, Math.floor(input.copiedCount)),
  skippedExistingCount: Math.max(0, Math.floor(input.skippedExistingCount)),
  kvCutover: "one-time-namespace-cutover",
})

export const serializeMigrationReceipt = (receipt: PluginIdMigrationReceipt): string =>
  `${JSON.stringify(receipt, null, 2)}\n`

export const planPluginIdMigration = (input: {
  readonly fromPluginId?: string
  readonly toPluginId?: string
  readonly legacyRootExists: boolean
  readonly existingReceipt: PluginIdMigrationReceipt | undefined
  readonly legacyEntries: readonly MigrationSourceEntry[]
  readonly existingTargetPaths: ReadonlySet<string>
  readonly managedMigrationRoots?: readonly string[]
}): PluginIdMigrationPlan => {
  const fromPluginId = input.fromPluginId ?? LEGACY_PLUGIN_ID
  const toPluginId = input.toPluginId ?? PLUGIN_ID
  const allowedRoots = new Set(mergeMigrationRoots(input.managedMigrationRoots))
  const sharedRoots = new Set<string>(MIGRATION_ROOT_ENTRIES)
  const executableRoots = new Set<string>(
    (input.managedMigrationRoots ?? []).filter((root) => isValidManagedMigrationRoot(root) && !sharedRoots.has(root)),
  )
  const empty = (status: PluginIdMigrationStatus): PluginIdMigrationPlan => ({
    status,
    fromPluginId,
    toPluginId,
    shouldWriteReceipt: false,
    directories: [],
    files: [],
    skippedExisting: [],
    ignoredEntries: [],
  })

  if (
    input.existingReceipt !== undefined &&
    input.existingReceipt.fromPluginId === fromPluginId &&
    input.existingReceipt.toPluginId === toPluginId
  ) {
    return empty("already-migrated")
  }
  if (!input.legacyRootExists) return empty("not-needed")

  const sorted = [...input.legacyEntries].sort((a, b) => compareCodepoint(a.relativePath, b.relativePath))
  const blockedPrefixes = new Set<string>()
  for (const entry of sorted) {
    if (
      entry.kind === "symlink" ||
      entry.kind === "other" ||
      (entry.relativePath === FILE_ONLY_ROOT && entry.kind !== "file") ||
      (entry.relativePath !== FILE_ONLY_ROOT && !entry.relativePath.includes("/") && entry.kind !== "directory")
    ) {
      blockedPrefixes.add(entry.relativePath)
    }
  }

  const ignoredEntries: string[] = []
  const dirSet = new Set<string>()
  const fileOps: MigrationCopyOperation[] = []
  const skippedExisting: string[] = []
  const seenFiles = new Set<string>()

  for (const entry of sorted) {
    if (
      entry.kind === "symlink" ||
      entry.kind === "other" ||
      !isSafeRelativePath(entry.relativePath, allowedRoots) ||
      isDescendantOfAny(entry.relativePath, blockedPrefixes)
    ) {
      ignoredEntries.push(entry.relativePath)
      continue
    }

    if (entry.kind === "directory") {
      if (!input.existingTargetPaths.has(entry.relativePath)) {
        for (const ancestor of ancestorDirsOf(entry.relativePath)) {
          if (!input.existingTargetPaths.has(ancestor)) dirSet.add(ancestor)
        }
        dirSet.add(entry.relativePath)
      }
      continue
    }

    if (seenFiles.has(entry.relativePath)) continue
    seenFiles.add(entry.relativePath)
    if (input.existingTargetPaths.has(entry.relativePath)) {
      skippedExisting.push(entry.relativePath)
      continue
    }
    for (const ancestor of ancestorDirsOf(entry.relativePath)) {
      if (!input.existingTargetPaths.has(ancestor)) dirSet.add(ancestor)
    }
    fileOps.push({
      relativePath: entry.relativePath,
      kind: "file",
      mode: resolveMode(entry.relativePath, "file", entry.mode, executableRoots),
    })
  }

  const directories: MigrationCopyOperation[] = [...dirSet]
    .sort((a, b) => a.split("/").length - b.split("/").length || compareCodepoint(a, b))
    .map((relativePath) => ({
      relativePath,
      kind: "directory",
      mode: resolveMode(relativePath, "directory", 0o700, executableRoots),
    }))

  const hasMigratableContent =
    directories.length > 0 || fileOps.length > 0 || skippedExisting.length > 0
  if (!hasMigratableContent) {
    return {
      status: "not-needed",
      fromPluginId,
      toPluginId,
      shouldWriteReceipt: false,
      directories: [],
      files: [],
      skippedExisting: [],
      ignoredEntries,
    }
  }

  const status: PluginIdMigrationStatus = skippedExisting.length > 0 ? "partial-retry" : "migrated"

  return {
    status,
    fromPluginId,
    toPluginId,
    shouldWriteReceipt: true,
    directories,
    files: fileOps,
    skippedExisting,
    ignoredEntries,
  }
}

export const summarizePluginIdMigration = (input: {
  readonly plan: PluginIdMigrationPlan
  readonly receipt?: PluginIdMigrationReceipt
  readonly actual?: PluginIdMigrationActualCounts
}): PluginIdMigrationSummary => {
  const failedCount = Math.max(0, Math.floor(input.actual?.failedCount ?? 0))
  const copiedCount =
    input.actual !== undefined
      ? Math.max(0, Math.floor(input.actual.copiedCount))
      : input.receipt?.copiedCount ?? input.plan.files.length
  const skippedExistingCount =
    input.actual !== undefined
      ? Math.max(0, Math.floor(input.actual.skippedExistingCount))
      : input.receipt?.skippedExistingCount ?? input.plan.skippedExisting.length
  const status: PluginIdMigrationStatus = failedCount > 0 ? "partial-failure" : input.plan.status
  return {
    status,
    fromPluginId: input.receipt?.fromPluginId ?? input.plan.fromPluginId,
    toPluginId: input.receipt?.toPluginId ?? input.plan.toPluginId,
    copiedCount,
    skippedExistingCount,
    failedCount,
    ignoredCount: input.plan.ignoredEntries.length,
    kvCutover: input.receipt?.kvCutover ?? "one-time-namespace-cutover",
    migratedAt: failedCount > 0 ? null : input.receipt?.migratedAt ?? null,
  }
}
