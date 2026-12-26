import { randomBytes } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import {
  artifactDigest,
  computeBytesSha256,
  errorCode,
  ioOps,
  normalizeSafeTarPath,
  readTarGzEntries,
  statFailure,
  verifyArchiveSha256,
} from "./cross-os-archive.mjs"
import {
  atomicRenameWithRetry,
  hostMatchIdentity,
  isWindowsPlatform,
  normalizePlatformRoot,
  pathFor,
  probeExecutableFile,
  resolveCrossOsEnv,
} from "./cross-os-platform.mjs"

export const EXTRACT_SEAL_RECEIPT_FILENAME = ".hmoc-extract-seal.v1.json"

const STAGE_PREFIX = ".stage-"
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const CONTROL_OR_SPACE_RE = /[\s\p{Cc}]/u
const CONTROL_CHAR_RE = /[\0\p{Cc}]/u
const MAX_RECEIPT_BYTES = 4 * 1024 * 1024

const REGISTRY_TARGETS = new Set([
  "darwin-aarch64",
  "darwin-x86_64",
  "linux-aarch64",
  "linux-aarch64-musl",
  "linux-x86_64",
  "linux-x86_64-musl",
  "windows-aarch64",
  "windows-x86_64",
])

const RECEIPT_KEYS = new Set([
  "schemaVersion",
  "registrySnapshotRef",
  "target",
  "cmdRelPath",
  "archiveSha256",
  "sealedAt",
  "files",
])

const targetPlatformOf = (registryTarget) => {
  if (registryTarget.startsWith("windows-")) return "win32"
  if (registryTarget.startsWith("darwin-")) return "darwin"
  return "linux"
}

export const hasStageDirSegment = (filePath, platform) => {
  const segments = isWindowsPlatform(platform) ? filePath.split(/[\\/]+/) : filePath.split("/")
  return segments.some((segment) => segment.toLowerCase().startsWith(STAGE_PREFIX))
}

const isReservedReceiptPath = (rel) => {
  const lower = rel.toLowerCase()
  return lower === EXTRACT_SEAL_RECEIPT_FILENAME || lower.startsWith(`${EXTRACT_SEAL_RECEIPT_FILENAME}/`)
}

const isFilesystemRoot = (rawPath, normPath, platform) => {
  if (pathFor(platform).dirname(normPath) === normPath) return true
  const winNorm = normalizePlatformRoot(rawPath, "win32")
  return pathFor("win32").dirname(winNorm) === winNorm
}

const registerCaseSafeFilePath = (relPath, seenFilesLower, seenDirExactByLower) => {
  const lowerFile = relPath.toLowerCase()
  if (seenFilesLower.has(lowerFile)) {
    return `case-folded duplicate file path ${JSON.stringify(relPath)}`
  }
  if (seenDirExactByLower.has(lowerFile)) {
    return `file path ${JSON.stringify(relPath)} conflicts with directory`
  }
  const segments = relPath.split("/")
  let ancestor = ""
  for (let i = 0; i < segments.length - 1; i += 1) {
    ancestor = ancestor === "" ? segments[i] : `${ancestor}/${segments[i]}`
    const lowerAncestor = ancestor.toLowerCase()
    if (seenFilesLower.has(lowerAncestor)) {
      return `file path ${JSON.stringify(relPath)} conflicts with existing file ${JSON.stringify(ancestor)}`
    }
    const existingDir = seenDirExactByLower.get(lowerAncestor)
    if (existingDir !== undefined && existingDir !== ancestor) {
      return `case-folded directory collision between ${JSON.stringify(existingDir)} and ${JSON.stringify(ancestor)}`
    }
    seenDirExactByLower.set(lowerAncestor, ancestor)
  }
  seenFilesLower.add(lowerFile)
  return undefined
}

export const resolveSealedInstallDir = (resolvedPath, cmdRelPath, platform) => {
  const p = pathFor(platform)
  const segments = (cmdRelPath.startsWith("./") ? cmdRelPath.slice(2) : cmdRelPath).split("/")
  const win = isWindowsPlatform(platform)
  let current = resolvedPath
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const base = p.basename(current)
    const expected = segments[i]
    if ((win ? base.toLowerCase() : base) !== (win ? expected.toLowerCase() : expected)) {
      return p.dirname(resolvedPath)
    }
    const parent = p.dirname(current)
    if (parent === current) return p.dirname(resolvedPath)
    current = parent
  }
  return current
}

const normalizeCmdRelPath = (raw) => {
  const normalized = normalizeSafeTarPath(raw)
  if (isReservedReceiptPath(normalized) || hasStageDirSegment(normalized, "linux")) {
    throw new Error(`unsafe command relative path ${JSON.stringify(raw)}`)
  }
  return normalized
}

const validateExtractOptions = (options) => {
  if (options === null || typeof options !== "object") {
    throw new Error("extract-and-seal options must be an object")
  }
  const hostCtx = resolveCrossOsEnv({ env: options.env })
  const target = options.target
  if (typeof target !== "string" || !REGISTRY_TARGETS.has(target)) {
    throw new Error(`unsupported registry target ${JSON.stringify(target)}`)
  }
  const targetPlatform = targetPlatformOf(target)
  const rawTargetDir = options.targetDir
  if (typeof rawTargetDir !== "string" || rawTargetDir.trim() === "" || CONTROL_CHAR_RE.test(rawTargetDir)) {
    throw new Error("extract-and-seal requires a non-root, non-stage targetDir")
  }
  const targetDir = normalizePlatformRoot(rawTargetDir, hostCtx.platform)
  const targetNorm = normalizePlatformRoot(rawTargetDir, targetPlatform)
  if (
    hasStageDirSegment(targetDir, hostCtx.platform) ||
    isFilesystemRoot(rawTargetDir, targetDir, hostCtx.platform) ||
    pathFor(targetPlatform).dirname(targetNorm) === targetNorm
  ) {
    throw new Error("extract-and-seal requires a non-root, non-stage targetDir")
  }
  const registrySnapshotRef = options.registrySnapshotRef
  if (
    typeof registrySnapshotRef !== "string" ||
    registrySnapshotRef.length === 0 ||
    CONTROL_OR_SPACE_RE.test(registrySnapshotRef)
  ) {
    throw new Error("extract-and-seal requires a valid registrySnapshotRef")
  }
  const expectedArchiveSha256 = options.expectedArchiveSha256
  if (typeof expectedArchiveSha256 !== "string" || !SHA256_HEX_RE.test(expectedArchiveSha256)) {
    throw new Error("expectedArchiveSha256 must be a lowercase 64-hex sha256 digest")
  }
  const cmdRelPath = normalizeCmdRelPath(options.cmdRelPath)
  const sealedAt =
    typeof options.sealedAt === "string" && options.sealedAt.length > 0 && !CONTROL_OR_SPACE_RE.test(options.sealedAt)
      ? options.sealedAt
      : new Date().toISOString()
  return {
    hostCtx,
    hostPlatform: hostCtx.platform,
    targetPlatform,
    targetDir,
    registrySnapshotRef,
    target,
    cmdRelPath,
    expectedArchiveSha256,
    sealedAt,
  }
}

const extractOps = (io) => {
  const base = ioOps(io)
  return {
    base,
    mkdir: io?.mkdir ?? mkdirSync,
    writeFile: io?.writeFile ?? writeFileSync,
    chmod: base.chmod,
    rm: io?.rm ?? rmSync,
    rename: io?.rename,
  }
}

const validStatId = (value) => {
  if (typeof value === "bigint") return value >= 0n ? value : undefined
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return undefined
}

const readDirOwnershipIdentity = (ops, dirPath) => {
  let info
  try {
    info = ops.lstat(dirPath)
  } catch {
    return undefined
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return undefined
  const dev = validStatId(info.dev)
  const ino = validStatId(info.ino)
  if (dev === undefined || ino === undefined || ino === 0n) return undefined
  return { dev, ino }
}

const sameDirIdentity = (a, b) =>
  a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino

const targetExistsOnDisk = (ops, dirPath) => {
  try {
    ops.lstat(dirPath)
    return true
  } catch (cause) {
    return statFailure(cause) !== "missing"
  }
}

const inspectExistingTarget = (validated, options, requireCmdDigestMatchesArchive = false) => {
  const ops = ioOps(options.io)
  let info
  try {
    info = ops.lstat(validated.targetDir)
  } catch (cause) {
    if (statFailure(cause) === "missing") return undefined
    throw cause
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`refusing to overwrite existing unowned target file at ${validated.targetDir}`)
  }
  const existing = verifyExtractAndSealReceipt(validated.targetDir, {
    expectedArchiveSha256: validated.expectedArchiveSha256,
    expectedCmdRelPath: validated.cmdRelPath,
    expectedTarget: validated.target,
    expectedRegistrySnapshotRef: validated.registrySnapshotRef,
    requireCmdDigestMatchesArchive,
    ctx: validated.hostCtx,
    io: options.io,
  })
  if (existing.ok) {
    const p = pathFor(validated.hostPlatform)
    return {
      targetDir: validated.targetDir,
      cmdPath: existing.cmdPath,
      receiptPath: p.join(validated.targetDir, EXTRACT_SEAL_RECEIPT_FILENAME),
      receipt: existing.receipt,
    }
  }
  throw new Error(
    `refusing to overwrite differing or unowned target directory at ${validated.targetDir}: ${existing.reason}`,
  )
}

const stageSealAndRename = (entries, validated, options, requireCmdDigestMatchesArchive = false) => {
  const p = pathFor(validated.hostPlatform)
  const targetWin = isWindowsPlatform(validated.targetPlatform)
  const hostWin = isWindowsPlatform(validated.hostPlatform)
  const fsOps = extractOps(options.io)
  const ops = fsOps.base
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const seenFilesLower = new Set()
  const seenDirExactByLower = new Map()
  let cmdEntry
  for (const entry of sorted) {
    if (isReservedReceiptPath(entry.name) || hasStageDirSegment(entry.name, "linux")) {
      throw new Error(`archive entry ${JSON.stringify(entry.name)} uses a reserved extract-and-seal path`)
    }
    const collision = registerCaseSafeFilePath(entry.name, seenFilesLower, seenDirExactByLower)
    if (collision !== undefined) {
      throw new Error(`archive entry collision: ${collision}`)
    }
    if (entry.name === validated.cmdRelPath) cmdEntry = entry
  }
  if (cmdEntry === undefined) {
    throw new Error(`extracted archive is missing declared cmdRelPath ${JSON.stringify(validated.cmdRelPath)}`)
  }
  if (!targetWin && (cmdEntry.mode & 0o111) === 0) {
    throw new Error(`extracted cmdRelPath ${JSON.stringify(validated.cmdRelPath)} is not executable`)
  }

  const parentDir = p.dirname(validated.targetDir)
  fsOps.mkdir(parentDir, { recursive: true })
  const stageDir = p.join(parentDir, `${STAGE_PREFIX}${process.pid}-${randomBytes(8).toString("hex")}`)
  fsOps.mkdir(stageDir, { mode: 0o700 })

  let stageActive = true
  let publishedOwnedTarget = false
  let stageIdentity
  const cleanupPublishedTargetIfOwned = () => {
    const currentIdentity = readDirOwnershipIdentity(ops, validated.targetDir)
    const owned = sameDirIdentity(stageIdentity, currentIdentity)
    if (owned) {
      try {
        fsOps.rm(validated.targetDir, { recursive: true, force: true })
      } catch {
        // best-effort rollback of freshly published defective tree
      }
    }
    const leftoverStageIdentity = readDirOwnershipIdentity(ops, stageDir)
    if (sameDirIdentity(stageIdentity, leftoverStageIdentity)) {
      try {
        fsOps.rm(stageDir, { recursive: true, force: true })
      } catch {
        // best-effort cleanup of unmoved stage directory
      }
    }
    return { owned, targetPresent: !owned && targetExistsOnDisk(ops, validated.targetDir) }
  }
  try {
    const files = Object.create(null)
    for (const entry of sorted) {
      const destPath = p.join(stageDir, ...entry.name.split("/"))
      fsOps.mkdir(p.dirname(destPath), { recursive: true })
      const fileMode = targetWin ? 0o644 : (entry.mode & 0o777) | 0o600
      fsOps.writeFile(destPath, entry.bytes, { mode: fileMode })
      if (!hostWin) fsOps.chmod(destPath, fileMode)
      files[entry.name] = computeBytesSha256(entry.bytes)
    }

    const stagedCmdPath = p.join(stageDir, ...validated.cmdRelPath.split("/"))
    const execCtx = resolveCrossOsEnv({ platform: validated.targetPlatform, env: options.env })
    const probe = probeExecutableFile(stagedCmdPath, execCtx, ops)
    if (!probe.ok) {
      throw new Error(
        `extracted cmdRelPath ${JSON.stringify(validated.cmdRelPath)} is not executable (${probe.reason})`,
      )
    }

    const receipt = Object.freeze({
      schemaVersion: 1,
      registrySnapshotRef: validated.registrySnapshotRef,
      target: validated.target,
      cmdRelPath: validated.cmdRelPath,
      archiveSha256: validated.expectedArchiveSha256,
      sealedAt: validated.sealedAt,
      files: Object.freeze(files),
    })
    fsOps.writeFile(
      p.join(stageDir, EXTRACT_SEAL_RECEIPT_FILENAME),
      `${JSON.stringify(receipt, null, 2)}\n`,
      { mode: 0o600 },
    )

    // Re-check under the same ops handle right before rename so an existing
    // empty directory cannot be silently replaced by POSIX rename(dir, emptyDir).
    let targetPresent = false
    try {
      ops.lstat(validated.targetDir)
      targetPresent = true
    } catch (cause) {
      if (statFailure(cause) !== "missing") throw cause
    }
    if (targetPresent) {
      throw new Error(`refusing to overwrite existing unowned target at ${validated.targetDir}`)
    }

    stageIdentity = readDirOwnershipIdentity(ops, stageDir)

    const renameFn = options.rename ?? fsOps.rename
    try {
      atomicRenameWithRetry(stageDir, validated.targetDir, {
        platform: validated.hostPlatform,
        rename: renameFn,
      })
    } catch (cause) {
      const code = errorCode(cause)
      if (code === "EEXIST" || code === "ENOTEMPTY") {
        throw new Error(`refusing to overwrite existing unowned target at ${validated.targetDir} (${code})`, { cause })
      }
      throw cause
    }
    stageActive = false
    publishedOwnedTarget = true

    const postCheck = verifyExtractAndSealReceipt(validated.targetDir, {
      expectedArchiveSha256: validated.expectedArchiveSha256,
      expectedCmdRelPath: validated.cmdRelPath,
      expectedTarget: validated.target,
      expectedRegistrySnapshotRef: validated.registrySnapshotRef,
      requireCmdDigestMatchesArchive,
      ctx: validated.hostCtx,
      io: options.io,
    })
    if (!postCheck.ok) {
      const cleanup = cleanupPublishedTargetIfOwned()
      publishedOwnedTarget = false
      const driftNote = cleanup.targetPresent ? "; refusing cleanup due to target ownership drift" : ""
      throw new Error(
        `post-rename extract-and-seal verification failed at ${validated.targetDir}: ${postCheck.reason}${driftNote}`,
      )
    }
    publishedOwnedTarget = false

    return {
      targetDir: validated.targetDir,
      cmdPath: p.join(validated.targetDir, ...validated.cmdRelPath.split("/")),
      receiptPath: p.join(validated.targetDir, EXTRACT_SEAL_RECEIPT_FILENAME),
      receipt,
    }
  } finally {
    if (publishedOwnedTarget) {
      cleanupPublishedTargetIfOwned()
    }
    if (stageActive) {
      try {
        fsOps.rm(stageDir, { recursive: true, force: true })
      } catch {
        // best-effort cleanup of staging directory
      }
    }
  }
}

export const extractAndSealTarGz = (archiveBytes, options) => {
  const validated = validateExtractOptions(options)
  const bytes = Buffer.from(archiveBytes)
  const digestCheck = verifyArchiveSha256(bytes, validated.expectedArchiveSha256)
  if (!digestCheck.ok) {
    throw digestCheck.cause ?? new Error("archive digest mismatch")
  }
  const existing = inspectExistingTarget(validated, options)
  if (existing !== undefined) return existing

  const { entries } = readTarGzEntries(bytes, {
    expectedArchiveSha256: validated.expectedArchiveSha256,
    maxFileCount: options.maxFileCount,
    maxMemberBytes: options.maxMemberBytes,
    maxTotalBytes: options.maxTotalBytes,
    maxDecompressedBytes: options.maxDecompressedBytes,
  })
  return stageSealAndRename(entries, validated, options)
}

export const extractAndSealRawBinary = (binaryBytes, options) => {
  const validated = validateExtractOptions(options)
  const bytes = Buffer.from(binaryBytes)
  const maxMemberBytes = options.maxMemberBytes ?? 1024 * 1024 * 1024
  const maxTotalBytes = options.maxTotalBytes ?? 3 * 1024 * 1024 * 1024
  if (bytes.length > maxMemberBytes) {
    throw new Error(`raw binary exceeds the ${maxMemberBytes}-byte member bound`)
  }
  if (bytes.length > maxTotalBytes) {
    throw new Error(`raw binary exceeds the ${maxTotalBytes}-byte extraction bound`)
  }
  const digestCheck = verifyArchiveSha256(bytes, validated.expectedArchiveSha256)
  if (!digestCheck.ok) {
    throw digestCheck.cause ?? new Error("archive digest mismatch")
  }
  const existing = inspectExistingTarget(validated, options, true)
  if (existing !== undefined) return existing

  const defaultMode = isWindowsPlatform(validated.targetPlatform) ? 0o644 : 0o755
  const mode = options.mode === undefined ? defaultMode : options.mode & 0o777
  return stageSealAndRename(
    [{ name: validated.cmdRelPath, bytes: new Uint8Array(bytes), mode }],
    validated,
    options,
    true,
  )
}

const failVerify = (reason, message, member = undefined) => ({
  ok: false,
  reason,
  ...(member === undefined ? {} : { member }),
  cause: new Error(message),
})

const parseReceiptDocument = (rawBytes) => {
  if (rawBytes.length === 0 || rawBytes.length > MAX_RECEIPT_BYTES) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt size is out of bounds", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(rawBytes).toString("utf8"))
  } catch {
    return failVerify("corrupt_receipt", "extract-and-seal receipt is not valid JSON", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt must be a JSON object", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  for (const key of Object.keys(parsed)) {
    if (!RECEIPT_KEYS.has(key)) {
      return failVerify("corrupt_receipt", `extract-and-seal receipt contains unknown field ${JSON.stringify(key)}`, EXTRACT_SEAL_RECEIPT_FILENAME)
    }
  }
  if (parsed.schemaVersion !== 1) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt schemaVersion must be 1", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (
    typeof parsed.registrySnapshotRef !== "string" ||
    parsed.registrySnapshotRef.length === 0 ||
    CONTROL_OR_SPACE_RE.test(parsed.registrySnapshotRef)
  ) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt has invalid registrySnapshotRef", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (typeof parsed.target !== "string" || !REGISTRY_TARGETS.has(parsed.target)) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt has unsupported target", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (typeof parsed.archiveSha256 !== "string" || !SHA256_HEX_RE.test(parsed.archiveSha256)) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt has invalid archiveSha256", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (typeof parsed.sealedAt !== "string" || parsed.sealedAt.length === 0 || CONTROL_OR_SPACE_RE.test(parsed.sealedAt)) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt has invalid sealedAt", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  let normalizedCmd
  try {
    normalizedCmd = normalizeCmdRelPath(parsed.cmdRelPath)
  } catch {
    return failVerify("corrupt_receipt", "extract-and-seal receipt has invalid cmdRelPath", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (normalizedCmd !== parsed.cmdRelPath) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt cmdRelPath must be canonical normalized POSIX", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (parsed.files === null || typeof parsed.files !== "object" || Array.isArray(parsed.files)) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt files must be an object", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  const fileEntries = Object.entries(parsed.files)
  if (fileEntries.length === 0) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt files must not be empty", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  const cleanFiles = Object.create(null)
  const seenFilesLower = new Set()
  const seenDirExactByLower = new Map()
  for (const [rel, sha] of fileEntries) {
    let normalizedRel
    try {
      normalizedRel = normalizeSafeTarPath(rel)
    } catch {
      return failVerify("corrupt_receipt", `extract-and-seal receipt contains invalid file path ${JSON.stringify(rel)}`, EXTRACT_SEAL_RECEIPT_FILENAME)
    }
    if (
      normalizedRel !== rel ||
      isReservedReceiptPath(rel) ||
      hasStageDirSegment(rel, "linux")
    ) {
      return failVerify("corrupt_receipt", `extract-and-seal receipt contains non-canonical or reserved file key ${JSON.stringify(rel)}`, EXTRACT_SEAL_RECEIPT_FILENAME)
    }
    const collision = registerCaseSafeFilePath(rel, seenFilesLower, seenDirExactByLower)
    if (collision !== undefined) {
      return failVerify("corrupt_receipt", `extract-and-seal receipt has ${collision}`, EXTRACT_SEAL_RECEIPT_FILENAME)
    }
    if (typeof sha !== "string" || !SHA256_HEX_RE.test(sha)) {
      return failVerify("corrupt_receipt", `extract-and-seal receipt file ${rel} requires a lowercase 64-hex sha256`, rel)
    }
    cleanFiles[rel] = sha
  }
  if (!Object.hasOwn(cleanFiles, normalizedCmd)) {
    return failVerify("corrupt_receipt", "extract-and-seal receipt files must include cmdRelPath", normalizedCmd)
  }
  return {
    ok: true,
    receipt: Object.freeze({
      schemaVersion: 1,
      registrySnapshotRef: parsed.registrySnapshotRef,
      target: parsed.target,
      cmdRelPath: normalizedCmd,
      archiveSha256: parsed.archiveSha256,
      sealedAt: parsed.sealedAt,
      files: Object.freeze(cleanFiles),
    }),
  }
}

const sameCanonicalPath = (a, b, platform) =>
  hostMatchIdentity(a, platform) === hostMatchIdentity(b, platform)

export const verifyExtractAndSealReceipt = (installDir, options) => {
  if (
    options === null ||
    typeof options !== "object" ||
    typeof options.expectedArchiveSha256 !== "string" ||
    !SHA256_HEX_RE.test(options.expectedArchiveSha256)
  ) {
    return failVerify("archive_digest_mismatch", "expectedArchiveSha256 must be a lowercase 64-hex sha256 digest")
  }
  const hostCtx = resolveCrossOsEnv({ env: options.ctx?.env })
  const walkPlatform = options.ctx?.platform ?? hostCtx.platform
  const p = pathFor(walkPlatform)
  const ops = ioOps(options.io)

  if (typeof installDir !== "string" || installDir.trim() === "" || CONTROL_CHAR_RE.test(installDir)) {
    return failVerify("unsealed_stage", `refusing invalid install directory ${JSON.stringify(installDir)}`)
  }
  const normInstallDir = normalizePlatformRoot(installDir, walkPlatform)
  if (isFilesystemRoot(installDir, normInstallDir, walkPlatform)) {
    return failVerify("realpath_drift", `refusing filesystem root as install directory: ${installDir}`)
  }
  if (hasStageDirSegment(normInstallDir, walkPlatform)) {
    return failVerify("unsealed_stage", `refusing unsealed staging directory ${JSON.stringify(installDir)}`)
  }

  let dirStat
  try {
    dirStat = ops.lstat(normInstallDir)
  } catch (cause) {
    const failure = statFailure(cause)
    return failVerify(failure === "missing" ? "missing_receipt" : "io_error", `cannot stat install directory: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  if (dirStat.isSymbolicLink()) {
    return failVerify("realpath_drift", `install directory must not be a symlink: ${normInstallDir}`)
  }
  if (!dirStat.isDirectory()) {
    return failVerify("not_regular", `install path is not a directory: ${normInstallDir}`)
  }

  let rootRealpath
  try {
    rootRealpath = ops.realpath(normInstallDir)
  } catch (cause) {
    return failVerify("realpath_drift", `cannot resolve install directory realpath: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  if (hasStageDirSegment(rootRealpath, walkPlatform)) {
    return failVerify("unsealed_stage", `install directory realpath resolves inside unsealed staging directory: ${rootRealpath}`)
  }
  if (
    options.expectedRootRealpath !== undefined &&
    !sameCanonicalPath(rootRealpath, options.expectedRootRealpath, walkPlatform)
  ) {
    return failVerify("realpath_drift", `install directory realpath drifted from expected root`)
  }

  const receiptPath = p.join(normInstallDir, EXTRACT_SEAL_RECEIPT_FILENAME)
  let receiptStat
  try {
    receiptStat = ops.lstat(receiptPath)
  } catch (cause) {
    const failure = statFailure(cause)
    return failVerify(
      failure === "missing" ? "missing_receipt" : "io_error",
      `missing extract-and-seal receipt at ${receiptPath}`,
      EXTRACT_SEAL_RECEIPT_FILENAME,
    )
  }
  if (receiptStat.isSymbolicLink() || !receiptStat.isFile()) {
    return failVerify("not_regular", "extract-and-seal receipt is not a regular file", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  let receiptReal
  try {
    receiptReal = ops.realpath(receiptPath)
  } catch {
    return failVerify("realpath_drift", "cannot resolve extract-and-seal receipt realpath", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (!sameCanonicalPath(receiptReal, p.join(rootRealpath, EXTRACT_SEAL_RECEIPT_FILENAME), walkPlatform)) {
    return failVerify("realpath_drift", "extract-and-seal receipt realpath escaped install root", EXTRACT_SEAL_RECEIPT_FILENAME)
  }

  let rawReceiptBytes
  try {
    rawReceiptBytes = ops.readFile(receiptReal)
  } catch (cause) {
    return failVerify("io_error", `cannot read extract-and-seal receipt: ${cause instanceof Error ? cause.message : String(cause)}`, EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  const parsedReceipt = parseReceiptDocument(rawReceiptBytes)
  if (!parsedReceipt.ok) return parsedReceipt
  const { receipt } = parsedReceipt

  if (receipt.archiveSha256 !== options.expectedArchiveSha256) {
    return failVerify("archive_digest_mismatch", "extract-and-seal receipt archiveSha256 does not match pinned digest", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  const receiptFileKeys = Object.keys(receipt.files)
  const isRawSingleExeTarget =
    receipt.target.startsWith("windows-") &&
    receiptFileKeys.length === 1 &&
    receipt.cmdRelPath.toLowerCase().endsWith(".exe")
  if (
    (options.requireCmdDigestMatchesArchive === true || isRawSingleExeTarget) &&
    receipt.files[receipt.cmdRelPath] !== receipt.archiveSha256
  ) {
    return failVerify(
      "archive_digest_mismatch",
      "raw single-binary receipt cmdRelPath digest must equal archiveSha256",
      receipt.cmdRelPath,
    )
  }
  if (options.requireCmdDigestMatchesArchive === true && receiptFileKeys.length !== 1) {
    const extraKey = receiptFileKeys.find((key) => key !== receipt.cmdRelPath) ?? EXTRACT_SEAL_RECEIPT_FILENAME
    return failVerify(
      "unexpected_file",
      `raw single-binary receipt must contain only cmdRelPath ${receipt.cmdRelPath}, found unexpected entry ${extraKey}`,
      extraKey,
    )
  }
  if (options.expectedTarget !== undefined && receipt.target !== options.expectedTarget) {
    return failVerify("target_mismatch", `extract-and-seal receipt target ${receipt.target} does not match expected ${options.expectedTarget}`, EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (
    options.expectedRegistrySnapshotRef !== undefined &&
    receipt.registrySnapshotRef !== options.expectedRegistrySnapshotRef
  ) {
    return failVerify("snapshot_mismatch", "extract-and-seal receipt registrySnapshotRef does not match expected snapshot", EXTRACT_SEAL_RECEIPT_FILENAME)
  }
  if (options.expectedCmdRelPath !== undefined) {
    let expectedCmd
    try {
      expectedCmd = normalizeCmdRelPath(options.expectedCmdRelPath)
    } catch {
      return failVerify("cmd_mismatch", "expectedCmdRelPath is invalid")
    }
    if (receipt.cmdRelPath !== expectedCmd) {
      return failVerify("cmd_mismatch", `extract-and-seal receipt cmdRelPath ${receipt.cmdRelPath} does not match expected ${expectedCmd}`, receipt.cmdRelPath)
    }
  }

  const expectedDirs = new Set()
  for (const rel of Object.keys(receipt.files)) {
    const segs = rel.split("/")
    let cur = ""
    for (let i = 0; i < segs.length - 1; i += 1) {
      cur = cur === "" ? segs[i] : `${cur}/${segs[i]}`
      expectedDirs.add(cur)
    }
  }

  const seenOnDisk = new Set()
  const seenDirsOnDisk = new Set()
  const walk = (absDir, relPrefix, rawSegments) => {
    let names
    try {
      names = ops.readdir(absDir)
    } catch (cause) {
      return failVerify("io_error", `cannot read sealed directory ${absDir}: ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    for (const rawName of names) {
      if (typeof rawName !== "string" || rawName === "" || rawName === "." || rawName === "..") continue
      const nfcName = rawName.normalize("NFC")
      const relPosix = relPrefix === "" ? nfcName : `${relPrefix}/${nfcName}`
      if (rawName.toLowerCase().startsWith(STAGE_PREFIX)) {
        return failVerify("unsealed_stage", `unsealed staging entry found inside sealed tree: ${relPosix}`, relPosix)
      }
      const nextRawSegments = [...rawSegments, rawName]
      const absEntry = p.join(absDir, rawName)
      let entryStat
      try {
        entryStat = ops.lstat(absEntry)
      } catch (cause) {
        return failVerify("io_error", `cannot stat sealed entry ${relPosix}: ${cause instanceof Error ? cause.message : String(cause)}`, relPosix)
      }
      if (entryStat.isSymbolicLink()) {
        return failVerify("not_regular", `symlink refused in sealed tree: ${relPosix}`, relPosix)
      }
      let entryReal
      try {
        entryReal = ops.realpath(absEntry)
      } catch {
        return failVerify("realpath_drift", `cannot resolve realpath of sealed entry ${relPosix}`, relPosix)
      }
      const expectedEntryReal = p.join(rootRealpath, ...nextRawSegments)
      if (!sameCanonicalPath(entryReal, expectedEntryReal, walkPlatform)) {
        return failVerify("realpath_drift", `sealed entry realpath drifted: ${relPosix}`, relPosix)
      }
      if (relPosix === EXTRACT_SEAL_RECEIPT_FILENAME) continue
      if (entryStat.isDirectory()) {
        if (!expectedDirs.has(relPosix) || seenDirsOnDisk.has(relPosix)) {
          return failVerify("unexpected_file", `unexpected directory in sealed tree: ${relPosix}`, relPosix)
        }
        seenDirsOnDisk.add(relPosix)
        const sub = walk(absEntry, relPosix, nextRawSegments)
        if (sub !== undefined) return sub
        continue
      }
      if (!entryStat.isFile()) {
        return failVerify("not_regular", `non-regular entry refused in sealed tree: ${relPosix}`, relPosix)
      }
      if (!Object.hasOwn(receipt.files, relPosix) || seenOnDisk.has(relPosix)) {
        return failVerify("unexpected_file", `unexpected file in sealed tree: ${relPosix}`, relPosix)
      }
      let actualSha
      try {
        actualSha = artifactDigest(entryReal, ops)
      } catch (cause) {
        return failVerify("io_error", `cannot hash sealed file ${relPosix}: ${cause instanceof Error ? cause.message : String(cause)}`, relPosix)
      }
      if (actualSha !== receipt.files[relPosix]) {
        return failVerify("digest_mismatch", `sealed file digest mismatch: ${relPosix}`, relPosix)
      }
      seenOnDisk.add(relPosix)
    }
    return undefined
  }

  const walkFailure = walk(normInstallDir, "", [])
  if (walkFailure !== undefined) return walkFailure

  const verifiedFiles = Object.keys(receipt.files).sort()
  for (const expectedRel of verifiedFiles) {
    if (!seenOnDisk.has(expectedRel)) {
      return failVerify("missing_file", `sealed file is missing: ${expectedRel}`, expectedRel)
    }
  }

  const cmdPath = p.join(normInstallDir, ...receipt.cmdRelPath.split("/"))
  let cmdRealpath
  try {
    cmdRealpath = ops.realpath(cmdPath)
  } catch {
    return failVerify("realpath_drift", `cannot resolve command realpath: ${receipt.cmdRelPath}`, receipt.cmdRelPath)
  }
  const execCtx = resolveCrossOsEnv({
    platform: targetPlatformOf(receipt.target),
    env: options.ctx?.env,
  })
  const probe = probeExecutableFile(cmdPath, execCtx, ops)
  if (!probe.ok) {
    return failVerify(
      "not_executable",
      `sealed command ${receipt.cmdRelPath} is not executable (${probe.reason})`,
      receipt.cmdRelPath,
    )
  }

  return {
    ok: true,
    receipt,
    cmdPath,
    cmdRealpath,
    cmdSha256: receipt.files[receipt.cmdRelPath],
    verifiedFiles,
  }
}
