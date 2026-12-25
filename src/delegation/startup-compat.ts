import { randomUUID } from "node:crypto"
import { chmod, link, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { redactDiagnosticText } from "../core/conflict-diagnostics.mjs"
import {
  evaluateLegacyDisable,
  extractLocalPluginTargetDirs,
  planLegacyDisableConfigSources,
  type LegacyDisableLoadedSource,
} from "../core/legacy-disable"
import {
  createMigrationReceipt,
  mergeMigrationRoots,
  MIGRATION_RECEIPT_FILE,
  parseMigrationReceipt,
  planPluginIdMigration,
  serializeMigrationReceipt,
  summarizePluginIdMigration,
  type MigrationSourceEntry,
} from "../core/plugin-id-migration"
import { ALL_MANAGED_MIGRATION_ROOTS } from "../harnesses/registry"
import {
  atomicRenameWithRetry,
  copyRegularFileNoFollow,
  expandHomePath,
  hostMatchIdentity,
  isHostPlatformFs,
  isStrictPathDescendant,
  isWindowsPlatform,
  pathFor,
  readRegularFileNoFollow,
  resolveGlobalOpenCodeConfigDir,
  resolveHome,
  resolveOsDirs,
  workspaceIdentity,
  type CrossOsEnv,
} from "../cross-os-platform"
import { boundedJournalMessage } from "../opencode/harness-auth-state"
import { LEGACY_PLUGIN_ID, PLUGIN_ID } from "../process-ownership"
import { isPlainRecord } from "../protocol/plain-record"

const MAX_RECEIPT_BYTES = 64 * 1024
const MAX_PACKAGE_JSON_BYTES = 256 * 1024
const LINK_FALLBACK_CODES: ReadonlySet<string> = new Set(["EXDEV", "EPERM", "ENOTSUP"])
const migrationInFlight = new Map<string, Promise<void>>()

const errorCodeOf = (cause: unknown): string | undefined =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined

const bytesToUtf8 = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8")

const lstatOrUndefined = async (target: string) => {
  try {
    return await lstat(target)
  } catch (cause) {
    if (errorCodeOf(cause) === "ENOENT") return undefined
    throw cause
  }
}

const assertContainedRealpath = async (dirPath: string, realRoot: string, platform: string): Promise<void> => {
  const resolved = await realpath(dirPath)
  const same =
    hostMatchIdentity(workspaceIdentity(resolved, platform), platform) ===
    hostMatchIdentity(workspaceIdentity(realRoot, platform), platform)
  if (!same && !isStrictPathDescendant(resolved, realRoot, platform)) {
    throw new Error("target directory escapes canonical root")
  }
}

const ensureSafeTargetSubdir = async (
  targetDir: string,
  segments: readonly string[],
  leafMode: number,
  posix: boolean,
  realTargetRoot: string,
  platform: string,
): Promise<void> => {
  const p = pathFor(platform)
  const rootStat = await lstatOrUndefined(targetDir)
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("refusing symlink or non-directory migration target root")
  }
  await assertContainedRealpath(targetDir, realTargetRoot, platform)
  for (let i = 0; i < segments.length; i += 1) {
    const cur = p.join(targetDir, ...segments.slice(0, i + 1))
    const segMode = i === segments.length - 1 ? leafMode : 0o700
    let info = await lstatOrUndefined(cur)
    if (info === undefined) {
      const parent = i === 0 ? targetDir : p.join(targetDir, ...segments.slice(0, i))
      await assertContainedRealpath(parent, realTargetRoot, platform)
      try {
        await mkdir(cur, { mode: segMode })
      } catch (cause) {
        if (errorCodeOf(cause) !== "EEXIST") throw cause
      }
      info = await lstatOrUndefined(cur)
      if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error("refusing symlink or non-directory target path segment")
      }
      if (posix) await chmod(cur, segMode).catch(() => {})
    } else if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("refusing symlink or non-directory target path segment")
    }
    await assertContainedRealpath(cur, realTargetRoot, platform)
  }
}

const assertSafeLegacySourceAncestors = async (
  legacyDir: string,
  segments: readonly string[],
  realLegacyRoot: string,
  platform: string,
): Promise<void> => {
  const p = pathFor(platform)
  for (let i = 0; i + 1 < segments.length; i += 1) {
    const cur = p.join(legacyDir, ...segments.slice(0, i + 1))
    const info = await lstatOrUndefined(cur)
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("refusing symlink or non-directory legacy source ancestor")
    }
  }
  const parent = segments.length <= 1 ? legacyDir : p.join(legacyDir, ...segments.slice(0, -1))
  await assertContainedRealpath(parent, realLegacyRoot, platform)
}

const writeAtomicFile = async (
  dest: string,
  data: Uint8Array | string,
  mode: number,
  osEnv: CrossOsEnv,
  skipIfExists: boolean,
): Promise<"written" | "skipped"> => {
  const posix = !isWindowsPlatform(osEnv.platform)
  if (skipIfExists && !posix) {
    try {
      await writeFile(dest, data, { flag: "wx", mode })
      return "written"
    } catch (cause) {
      if (errorCodeOf(cause) === "EEXIST") return "skipped"
      throw cause
    }
  }
  const tmp = `${dest}.${process.pid}.${randomUUID()}.tmp`
  let renamed = false
  try {
    await writeFile(tmp, data, { flag: "wx", mode })
    if (posix) await chmod(tmp, mode)
    if (skipIfExists) {
      try {
        await link(tmp, dest)
        return "written"
      } catch (cause) {
        const code = errorCodeOf(cause)
        if (code === "EEXIST") return "skipped"
        if (code !== undefined && LINK_FALLBACK_CODES.has(code)) {
          try {
            await writeFile(dest, data, { flag: "wx", mode })
            return "written"
          } catch (fallbackCause) {
            if (errorCodeOf(fallbackCause) === "EEXIST") return "skipped"
            throw fallbackCause
          }
        }
        throw cause
      }
    }
    atomicRenameWithRetry(tmp, dest, { ctx: osEnv })
    renamed = true
    return "written"
  } finally {
    if (!renamed) await rm(tmp, { force: true }).catch(() => {})
  }
}

const runPluginIdMigrationSerialized = async (
  osEnv: CrossOsEnv,
  bridgeJournal?: (entry: Record<string, unknown>) => void,
  managedMigrationRoots: readonly string[] = ALL_MANAGED_MIGRATION_ROOTS,
): Promise<void> => {
  const p = pathFor(osEnv.platform)
  const redactOpts = { homeDir: resolveHome(osEnv), env: osEnv.env, platform: osEnv.platform }
  const dataDir = resolveOsDirs(osEnv).data
  const legacyDir = p.join(dataDir, LEGACY_PLUGIN_ID)
  const targetDir = p.join(dataDir, PLUGIN_ID)
  const receiptPath = p.join(targetDir, MIGRATION_RECEIPT_FILE)

  const targetStat = await lstatOrUndefined(targetDir)
  if (targetStat !== undefined && (targetStat.isSymbolicLink() || !targetStat.isDirectory())) {
    bridgeJournal?.({
      event: "plugin-id-migration-refused",
      reason: targetStat.isSymbolicLink() ? "target-dir-symlink" : "target-dir-not-directory",
      targetDir: redactDiagnosticText(targetDir, redactOpts),
    })
    return
  }

  const rawReceiptBytes =
    targetStat !== undefined
      ? await readRegularFileNoFollow(receiptPath, { maxBytes: MAX_RECEIPT_BYTES, platform: osEnv.platform }).catch(
          () => undefined,
        )
      : undefined
  const existingReceipt = rawReceiptBytes === undefined ? undefined : parseMigrationReceipt(bytesToUtf8(rawReceiptBytes))
  const alreadyCompleted =
    existingReceipt !== undefined &&
    existingReceipt.fromPluginId === LEGACY_PLUGIN_ID &&
    existingReceipt.toPluginId === PLUGIN_ID

  const legacyStat = await lstatOrUndefined(legacyDir).catch(() => undefined)
  const legacyRootExists = legacyStat !== undefined && legacyStat.isDirectory() && !legacyStat.isSymbolicLink()
  const legacyEntries: MigrationSourceEntry[] = []
  const existingTargetPaths = new Set<string>()

  if (legacyRootExists && !alreadyCompleted) {
    const walk = async (rel: string): Promise<void> => {
      const abs = p.join(legacyDir, ...rel.split("/"))
      const info = await lstatOrUndefined(abs).catch(() => undefined)
      if (info === undefined) return
      if (info.isSymbolicLink()) {
        legacyEntries.push({ relativePath: rel, kind: "symlink", mode: 0 })
        return
      }
      if (!info.isFile() && !info.isDirectory()) {
        legacyEntries.push({ relativePath: rel, kind: "other", mode: info.mode })
        return
      }
      legacyEntries.push({ relativePath: rel, kind: info.isFile() ? "file" : "directory", mode: info.mode })
      if (targetStat !== undefined) {
        const existingTarget = await lstatOrUndefined(p.join(targetDir, ...rel.split("/"))).catch(() => undefined)
        if (
          existingTarget !== undefined &&
          !existingTarget.isSymbolicLink() &&
          (info.isFile() ? existingTarget.isFile() : existingTarget.isDirectory())
        ) {
          existingTargetPaths.add(rel)
        }
      }
      if (info.isDirectory()) {
        for (const child of await readdir(abs, { withFileTypes: true }).catch(() => [])) {
          await walk(`${rel}/${child.name}`)
        }
      }
    }
    for (const root of mergeMigrationRoots(managedMigrationRoots)) await walk(root)
  }

  const plan = planPluginIdMigration({
    legacyRootExists,
    existingReceipt,
    legacyEntries,
    existingTargetPaths,
    managedMigrationRoots,
  })
  if (plan.directories.length === 0 && plan.files.length === 0 && !plan.shouldWriteReceipt) {
    const summary = summarizePluginIdMigration({ plan, receipt: alreadyCompleted ? existingReceipt : undefined })
    if (summary.status !== "not-needed" || plan.ignoredEntries.length > 0) {
      bridgeJournal?.({ event: "plugin-id-migration", ...summary })
    }
    return
  }

  const posix = !isWindowsPlatform(osEnv.platform)
  if (targetStat === undefined) {
    await mkdir(targetDir, { recursive: true, mode: 0o700 })
  }
  const verifiedTargetStat = await lstatOrUndefined(targetDir)
  if (verifiedTargetStat === undefined || verifiedTargetStat.isSymbolicLink() || !verifiedTargetStat.isDirectory()) {
    bridgeJournal?.({
      event: "plugin-id-migration-refused",
      reason: verifiedTargetStat?.isSymbolicLink() ? "target-dir-symlink" : "target-dir-not-directory",
      targetDir: redactDiagnosticText(targetDir, redactOpts),
    })
    return
  }
  if (posix) await chmod(targetDir, 0o700).catch(() => {})
  const realTargetRoot = await realpath(targetDir)
  const realLegacyRoot = await realpath(legacyDir)

  let copiedCount = 0
  let concurrentSkips = 0
  let failedCount = 0
  const journalEntryError = (relativePath: string, cause: unknown): void => {
    failedCount += 1
    bridgeJournal?.({
      event: "plugin-id-migration-entry-error",
      relativePath: redactDiagnosticText(relativePath, redactOpts),
      error: redactDiagnosticText(boundedJournalMessage(cause), redactOpts),
    })
  }

  for (const dirOp of plan.directories) {
    try {
      await ensureSafeTargetSubdir(
        targetDir,
        dirOp.relativePath.split("/"),
        dirOp.mode,
        posix,
        realTargetRoot,
        osEnv.platform,
      )
    } catch (cause) {
      journalEntryError(dirOp.relativePath, cause)
    }
  }

  for (const fileOp of plan.files) {
    try {
      const segments = fileOp.relativePath.split("/")
      await ensureSafeTargetSubdir(targetDir, segments.slice(0, -1), 0o700, posix, realTargetRoot, osEnv.platform)
      const dest = p.join(targetDir, ...segments)
      const destStat = await lstatOrUndefined(dest)
      if (destStat !== undefined) {
        if (destStat.isSymbolicLink() || !destStat.isFile()) {
          throw new Error("refusing symlink or non-regular file at migration destination")
        }
        concurrentSkips += 1
        continue
      }
      await assertSafeLegacySourceAncestors(legacyDir, segments, realLegacyRoot, osEnv.platform)
      const src = p.join(legacyDir, ...segments)
      const outcome = await copyRegularFileNoFollow(src, dest, {
        mode: fileOp.mode,
        platform: osEnv.platform,
        skipIfExists: true,
      })
      if (outcome === "written") {
        copiedCount += 1
      } else {
        const afterStat = await lstatOrUndefined(dest)
        if (afterStat === undefined || afterStat.isSymbolicLink() || !afterStat.isFile()) {
          throw new Error("refusing symlink or non-regular file created concurrently at destination")
        }
        concurrentSkips += 1
      }
    } catch (cause) {
      journalEntryError(fileOp.relativePath, cause)
    }
  }

  let receipt = alreadyCompleted ? existingReceipt : undefined
  if (failedCount === 0 && plan.shouldWriteReceipt) {
    try {
      await ensureSafeTargetSubdir(targetDir, [], 0o700, posix, realTargetRoot, osEnv.platform)
      const existingReceiptStat = await lstatOrUndefined(receiptPath)
      if (existingReceiptStat !== undefined && (existingReceiptStat.isSymbolicLink() || !existingReceiptStat.isFile())) {
        throw new Error("refusing symlink or non-regular file at migration receipt path")
      }
      const nextReceipt = createMigrationReceipt({
        migratedAt: new Date().toISOString(),
        copiedCount,
        skippedExistingCount: plan.skippedExisting.length + concurrentSkips,
      })
      await writeAtomicFile(receiptPath, serializeMigrationReceipt(nextReceipt), 0o600, osEnv, false)
      receipt = nextReceipt
    } catch (cause) {
      journalEntryError(MIGRATION_RECEIPT_FILE, cause)
    }
  }

  const summary = summarizePluginIdMigration({
    plan,
    receipt,
    actual: {
      copiedCount,
      skippedExistingCount: plan.skippedExisting.length + concurrentSkips,
      failedCount,
    },
  })
  if (summary.status !== "not-needed") bridgeJournal?.({ event: "plugin-id-migration", ...summary })
}

export const runPluginIdMigration = async (
  osEnv: CrossOsEnv,
  bridgeJournal?: (entry: Record<string, unknown>) => void,
  managedMigrationRoots: readonly string[] = ALL_MANAGED_MIGRATION_ROOTS,
): Promise<void> => {
  if (!isHostPlatformFs(osEnv.platform)) return
  const p = pathFor(osEnv.platform)
  const targetDir = p.join(resolveOsDirs(osEnv).data, PLUGIN_ID)
  const key = hostMatchIdentity(workspaceIdentity(p.resolve(targetDir), osEnv.platform), osEnv.platform)
  const previous = migrationInFlight.get(key)
  const run = (previous ?? Promise.resolve())
    .catch(() => {})
    .then(() => runPluginIdMigrationSerialized(osEnv, bridgeJournal, managedMigrationRoots))
  const tracked = run.finally(() => {
    if (migrationInFlight.get(key) === tracked) migrationInFlight.delete(key)
  })
  migrationInFlight.set(key, tracked)
  return tracked
}

export const checkLegacyDisable = async (
  cwd: string,
  osEnv: CrossOsEnv,
  bridgeJournal?: (entry: Record<string, unknown>) => void,
): Promise<boolean> => {
  const hostFs = isHostPlatformFs(osEnv.platform)
  const p = pathFor(osEnv.platform)
  const redactOpts = { homeDir: resolveHome(osEnv), env: osEnv.env, platform: osEnv.platform }
  const globalConfigDir = p.resolve(cwd, expandHomePath(resolveGlobalOpenCodeConfigDir(osEnv), osEnv))
  const realMap = new Map<string, string>()
  const resolveReal = async (target: string): Promise<void> => {
    if (!hostFs || realMap.has(target)) return
    const resolved = await realpath(target).catch(() => undefined)
    if (resolved !== undefined) realMap.set(target, resolved)
  }
  const initialPlan = planLegacyDisableConfigSources({ cwd, osEnv, globalConfigDir })
  if (hostFs) {
    await resolveReal(cwd)
    await resolveReal(globalConfigDir)
    for (const source of initialPlan) {
      if (source.kind === "file") {
        await resolveReal(p.dirname(source.path))
        await resolveReal(source.path)
      }
    }
  }
  const planned =
    realMap.size === 0
      ? initialPlan
      : planLegacyDisableConfigSources({
          cwd,
          osEnv,
          globalConfigDir,
          canonicalPath: (t) => realMap.get(t),
        })
  const loaded: LegacyDisableLoadedSource[] = []
  for (const source of planned) {
    if (source.kind === "inline") {
      loaded.push({ layer: source.layer, path: source.path, text: source.content })
      continue
    }
    if (!hostFs) continue
    const text = await readFile(source.path, "utf8").catch(() => undefined)
    if (text !== undefined) loaded.push({ layer: source.layer, path: source.path, text })
  }
  const resolvedPackageNames = new Map<string, string>()
  if (hostFs && loaded.length > 0) {
    for (const { key, dir } of extractLocalPluginTargetDirs(loaded, cwd, osEnv)) {
      const pkgPath = p.join(dir, "package.json")
      const rawBytes = await readRegularFileNoFollow(pkgPath, {
        maxBytes: MAX_PACKAGE_JSON_BYTES,
        platform: osEnv.platform,
      }).catch(() => undefined)
      if (rawBytes === undefined) continue
      try {
        const parsed: unknown = JSON.parse(bytesToUtf8(rawBytes))
        if (isPlainRecord(parsed) && typeof parsed.name === "string" && parsed.name.trim() !== "") {
          resolvedPackageNames.set(key, parsed.name.trim())
        }
      } catch {
        // Ignore malformed local package.json
      }
    }
  }
  const decision = evaluateLegacyDisable(loaded, {
    cwd,
    platform: osEnv.platform,
    resolvedPackageNames,
    onMalformedSource: ({ layer, path }) => {
      bridgeJournal?.({
        event: "legacy-disable-malformed-config",
        layer,
        sourcePath: redactDiagnosticText(path, redactOpts),
      })
    },
  })
  if (!decision.disabled || decision.reason !== "legacy-selector") return false
  if (decision.warning !== undefined) console.warn(decision.warning)
  bridgeJournal?.({
    event: "legacy-plugin-disabled",
    reason: decision.reason,
    selector: decision.selector,
    layer: decision.layer,
    sourcePath: redactDiagnosticText(decision.sourcePath, redactOpts),
  })
  return true
}
