import { randomUUID } from "node:crypto"
import { lstat, open, readlink, realpath, writeFile } from "node:fs/promises"
import { isWindowsPlatform, normalizePathSlashes, pathFor } from "../cross-os-platform"
import { asPlainRecord } from "../protocol/plain-record"
import { representableActionSave, representableExternalSave } from "./runtime/permission-operands"
import { createWorkspaceGuard, type WorkspaceGuard } from "./workspace-guard"

export const MAX_NATIVE_FS_READ_BYTES = 16 * 1024 * 1024

export interface NativeFsPermissionSource {
  readonly type: "tool"
  readonly messageID: string
  readonly id: string
}

export interface NativeFsAssertInput {
  readonly sessionID: string
  readonly agent?: string
  readonly action: "external_directory" | "read" | "edit"
  readonly resources: readonly string[]
  readonly save?: readonly string[]
  readonly metadata?: Record<string, unknown>
  readonly source?: NativeFsPermissionSource
}

export interface NativeLiveTurn {
  readonly nativeSessionID: string
  readonly agent?: string
  readonly cwd: string
  readonly turnId: string | number
  readonly signal?: AbortSignal
  readonly source?: NativeFsPermissionSource
  readonly cancelTurn?: (reason?: "steer") => Promise<void> | void
  readonly settled?: Promise<void>
}

export interface NativeFsIo {
  readonly readFile: (filePath: string) => Promise<string>
  readonly writeFile: (filePath: string, content: string) => Promise<void>
  readonly realpath: (filePath: string) => Promise<string>
  readonly lstat?: (filePath: string) => Promise<{ readonly isSymbolicLink: () => boolean }>
  readonly readlink?: (filePath: string) => Promise<string>
}

export interface NativeFsMediatorOptions {
  readonly resolveLiveTurn: (foreignSessionId: string) => NativeLiveTurn | undefined
  readonly assertPermission: (input: NativeFsAssertInput) => Promise<void>
  readonly workspaceGuard?: WorkspaceGuard
  readonly io?: NativeFsIo
  readonly platform?: "darwin" | "linux" | "win32"
}

const readBoundedRegularFile = async (filePath: string): Promise<string> => {
  const pre = await lstat(filePath)
  if (!pre.isFile()) {
    throw mediationRpcError("native fs mediation refused: target is not a regular file", -32602)
  }
  const handle = await open(filePath, "r")
  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw mediationRpcError("native fs mediation refused: target is not a regular file", -32602)
    }
    if (info.size > MAX_NATIVE_FS_READ_BYTES) {
      throw mediationRpcError(`native fs mediation refused: file exceeds ${MAX_NATIVE_FS_READ_BYTES}-byte limit`, -32602)
    }
    const chunks: Buffer[] = []
    let total = 0
    const scratch = Buffer.allocUnsafe(65_536)
    for (;;) {
      const { bytesRead } = await handle.read(scratch, 0, scratch.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > MAX_NATIVE_FS_READ_BYTES) {
        throw mediationRpcError(`native fs mediation refused: file exceeds ${MAX_NATIVE_FS_READ_BYTES}-byte limit`, -32602)
      }
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
    }
    return Buffer.concat(chunks, total).toString("utf8")
  } finally {
    await handle.close()
  }
}

export const defaultFsIo: NativeFsIo = {
  readFile: readBoundedRegularFile,
  writeFile: async (filePath, content) => {
    await writeFile(filePath, content, "utf8")
  },
  realpath: (filePath) => realpath(filePath),
  lstat: (filePath) => lstat(filePath),
  readlink: (filePath) => readlink(filePath),
}

interface ResolvedFsTarget {
  readonly absolute: string
  readonly rawResource: string
  readonly resource: string
  readonly externalDirectory?: {
    readonly directory: string
    readonly resource: string
    readonly save: string
  }
}

const toForwardSlashes = (value: string): string => value.replaceAll("\\", "/")

function isStrictAbsolutePath(value: string, platform: "darwin" | "linux" | "win32"): boolean {
  if (value.trim() === "" || value.includes("\0") || value.startsWith("~")) return false
  if (isWindowsPlatform(platform)) {
    return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value)
  }
  return value.startsWith("/")
}

function resolveLexicalTarget(
  cwd: string,
  targetPath: string,
  platform: "darwin" | "linux" | "win32",
  guard: WorkspaceGuard,
): ResolvedFsTarget {
  const p = pathFor(platform)
  const resolvedCwd = p.resolve(normalizePathSlashes(cwd, platform))
  const resolvedTarget = p.resolve(resolvedCwd, normalizePathSlashes(targetPath, platform))
  if (guard.contains(resolvedCwd, resolvedTarget)) {
    const rawRelative = p.relative(resolvedCwd, resolvedTarget) || "."
    return {
      absolute: resolvedTarget,
      rawResource: rawRelative,
      resource: toForwardSlashes(rawRelative),
    }
  }
  const externalDir = p.dirname(resolvedTarget)
  const externalResource = toForwardSlashes(p.join(externalDir, "*"))
  return {
    absolute: resolvedTarget,
    rawResource: resolvedTarget,
    resource: toForwardSlashes(resolvedTarget),
    externalDirectory: {
      directory: externalDir,
      resource: externalResource,
      save: externalResource,
    },
  }
}

const mediationRpcError = (message: string, code = -32000): Error & { readonly code: number } =>
  Object.assign(new Error(message), { code })

export function ensureLiveTurn(
  resolveLiveTurn: (foreignSessionId: string) => NativeLiveTurn | undefined,
  foreignSessionId: string,
  expected?: NativeLiveTurn,
): NativeLiveTurn {
  const live = resolveLiveTurn(foreignSessionId)
  if (
    live === undefined ||
    live.nativeSessionID.trim() === "" ||
    live.cwd.trim() === ""
  ) {
    throw mediationRpcError(`native fs mediation refused: foreign session "${foreignSessionId}" has no active bound native turn`)
  }
  if (
    expected !== undefined &&
    (live.nativeSessionID !== expected.nativeSessionID ||
      live.turnId !== expected.turnId ||
      live.cwd !== expected.cwd)
  ) {
    throw mediationRpcError(`native fs mediation refused: foreign session "${foreignSessionId}" is no longer active on the originating turn`)
  }
  if (live.signal?.aborted) {
    throw mediationRpcError(`native fs mediation refused: native turn for "${foreignSessionId}" was aborted`)
  }
  return live
}

async function classifyAndRethrowPermissionError(
  error: unknown,
): Promise<never> {
  const record = asPlainRecord(error)
  const tag = typeof record?._tag === "string" ? record._tag : undefined
  if (tag === "Tool.Error") {
    const message =
      typeof record?.message === "string" && record.message.trim() !== ""
        ? record.message
        : error instanceof Error && error.message.trim() !== ""
          ? error.message
          : "Permission denied"
    throw mediationRpcError(message)
  }
  if (tag === "Permission.CorrectedError") {
    const feedback = typeof record?.feedback === "string" && record.feedback.trim() !== "" ? record.feedback.trim() : undefined
    const message =
      feedback ??
      (error instanceof Error && error.message.trim() !== ""
        ? error.message
        : typeof record?.message === "string" && record.message.trim() !== ""
          ? record.message
          : "Permission declined with feedback")
    throw mediationRpcError(message)
  }
  if (tag === "Permission.DeclinedError") {
    const message =
      error instanceof Error && error.message.trim() !== ""
        ? error.message
        : typeof record?.message === "string" && record.message.trim() !== ""
          ? record.message
          : "Permission declined"
    throw mediationRpcError(message)
  }
  if (error instanceof Error) throw Object.assign(error, { code: typeof record?.code === "number" ? record.code : -32000 })
  throw mediationRpcError(typeof record?.message === "string" ? record.message : String(error))
}

function buildAssertInput(
  live: NativeLiveTurn,
  action: "external_directory" | "read" | "edit",
  resources: readonly string[],
  save: readonly string[] | undefined,
): NativeFsAssertInput {
  // Unique per-ask source prevents OpenCode v2.4.6 from batch-rejecting sibling FS calls.
  const gateId = randomUUID()
  return {
    sessionID: live.nativeSessionID,
    ...(live.agent === undefined ? {} : { agent: live.agent }),
    action,
    resources,
    ...(save === undefined ? {} : { save }),
    source: { type: "tool", messageID: `hmoc_fs:${gateId}`, id: gateId },
  }
}

async function runPermissionAssert(
  input: NativeFsAssertInput,
  foreignSessionId: string,
  live: NativeLiveTurn,
  options: NativeFsMediatorOptions,
): Promise<void> {
  ensureLiveTurn(options.resolveLiveTurn, foreignSessionId, live)
  try {
    await options.assertPermission(input)
  } catch (error) {
    return classifyAndRethrowPermissionError(error)
  }
  ensureLiveTurn(options.resolveLiveTurn, foreignSessionId, live)
}

export async function authorizeLexicalAndCanonical(
  foreignSessionId: string,
  rawPath: string,
  action: "read" | "edit",
  live: NativeLiveTurn,
  options: NativeFsMediatorOptions,
  io: NativeFsIo,
  platform: "darwin" | "linux" | "win32",
): Promise<string> {
  if (!isStrictAbsolutePath(rawPath, platform)) {
    throw mediationRpcError(`native fs mediation refused: path must be an absolute path string`, -32602)
  }
  const guardIo = {
    realpath: io.realpath,
    lstat: io.lstat ?? defaultFsIo.lstat!,
    readlink: io.readlink ?? defaultFsIo.readlink!,
  }
  const guard = options.workspaceGuard ?? createWorkspaceGuard({ cwd: live.cwd, platform, io: guardIo })
  const externalSaveFor = (directory: string): readonly string[] | undefined =>
    representableExternalSave([directory], platform)
  const actionSaveFor = (target: ResolvedFsTarget): readonly string[] | undefined =>
    representableActionSave({
      action,
      kind: "tool",
      resources: [target.resource],
      rawResources: [target.rawResource],
      isFallback: false,
      hasPatternOrQuery: false,
      platform,
    })
  const lexical = resolveLexicalTarget(live.cwd, rawPath, platform, guard)
  let authorizedPlanAccess = false
  if (lexical.externalDirectory !== undefined) {
    if ((action === "edit" || action === "read") && guard.isPlanWriteAllowed?.(foreignSessionId) === true) {
      const planVerdict = await guard.authorize({
        sessionId: foreignSessionId,
        action,
        resources: [lexical.absolute],
      })
      authorizedPlanAccess = planVerdict.kind === "allow"
    }
    if (!authorizedPlanAccess) {
      await runPermissionAssert(
        buildAssertInput(
          live,
          "external_directory",
          [lexical.externalDirectory.resource],
          externalSaveFor(lexical.externalDirectory.directory),
        ),
        foreignSessionId,
        live,
        options,
      )
    }
  }
  await runPermissionAssert(
    buildAssertInput(live, action, [lexical.resource], actionSaveFor(lexical)),
    foreignSessionId,
    live,
    options,
  )

  const p = pathFor(platform)
  let canonicalCwd: string
  try {
    canonicalCwd = await io.realpath(p.resolve(normalizePathSlashes(live.cwd, platform)))
  } catch {
    throw mediationRpcError("native fs mediation refused: workspace cwd cannot be canonicalized")
  }
  ensureLiveTurn(options.resolveLiveTurn, foreignSessionId, live)

  const canonicalTargetPath = await guard.resolveCanonicalTarget({
    absolute: lexical.absolute,
    action,
    io: guardIo,
    onIoStep: () => {
      ensureLiveTurn(options.resolveLiveTurn, foreignSessionId, live)
    },
  })
  const canonicalTarget = resolveLexicalTarget(canonicalCwd, canonicalTargetPath, platform, guard)

  if (canonicalTarget.externalDirectory !== undefined) {
    let canonicalPlanAllowed = false
    if (authorizedPlanAccess && (action === "edit" || action === "read") && guard.isPlanWriteAllowed?.(foreignSessionId) === true) {
      const canonicalPlanVerdict = await guard.authorize({
        sessionId: foreignSessionId,
        action,
        resources: [canonicalTarget.absolute],
      })
      canonicalPlanAllowed = canonicalPlanVerdict.kind === "allow"
    }
    if (authorizedPlanAccess && !canonicalPlanAllowed) {
      throw mediationRpcError(
        `native fs mediation refused: canonical target "${canonicalTarget.absolute}" escaped authorized plan directory`,
      )
    }
    const sameApprovedExternalDir =
      canonicalPlanAllowed || lexical.externalDirectory?.resource === canonicalTarget.externalDirectory.resource
    if (!sameApprovedExternalDir) {
      await runPermissionAssert(
        buildAssertInput(
          live,
          "external_directory",
          [canonicalTarget.externalDirectory.resource],
          externalSaveFor(canonicalTarget.externalDirectory.directory),
        ),
        foreignSessionId,
        live,
        options,
      )
    }
    if (canonicalTarget.resource !== lexical.resource) {
      await runPermissionAssert(
        buildAssertInput(live, action, [canonicalTarget.resource], actionSaveFor(canonicalTarget)),
        foreignSessionId,
        live,
        options,
      )
    }
  } else if (canonicalTarget.resource !== lexical.resource) {
    await runPermissionAssert(
      buildAssertInput(live, action, [canonicalTarget.resource], actionSaveFor(canonicalTarget)),
      foreignSessionId,
      live,
      options,
    )
  }

  return canonicalTarget.absolute
}

export async function reverifyCanonicalWriteTarget(
  foreignSessionId: string,
  rawPath: string,
  authorizedPath: string,
  live: NativeLiveTurn,
  options: NativeFsMediatorOptions,
  io: NativeFsIo,
  platform: "darwin" | "linux" | "win32",
): Promise<void> {
  const guardIo = {
    realpath: io.realpath,
    lstat: io.lstat ?? defaultFsIo.lstat!,
    readlink: io.readlink ?? defaultFsIo.readlink!,
  }
  const guard = options.workspaceGuard ?? createWorkspaceGuard({ cwd: live.cwd, platform, io: guardIo })
  const lexical = resolveLexicalTarget(live.cwd, rawPath, platform, guard)
  const p = pathFor(platform)
  let canonicalCwd: string
  try {
    canonicalCwd = await io.realpath(p.resolve(normalizePathSlashes(live.cwd, platform)))
  } catch {
    throw mediationRpcError("native fs mediation refused: workspace cwd cannot be canonicalized")
  }
  ensureLiveTurn(options.resolveLiveTurn, foreignSessionId, live)
  const canonicalNow = await guard.resolveCanonicalTarget({
    absolute: lexical.absolute,
    action: "edit",
    io: guardIo,
    onIoStep: () => {
      ensureLiveTurn(options.resolveLiveTurn, foreignSessionId, live)
    },
  })
  if (canonicalNow !== authorizedPath) {
    throw mediationRpcError("native fs mediation refused: canonical write target changed before write", -32602)
  }
  const verifiedTarget = resolveLexicalTarget(canonicalCwd, canonicalNow, platform, guard)
  if (verifiedTarget.absolute !== authorizedPath) {
    throw mediationRpcError("native fs mediation refused: canonical write target mismatch", -32602)
  }
  const lstatFn = io.lstat ?? defaultFsIo.lstat
  if (lstatFn !== undefined) {
    try {
      const st = await lstatFn(authorizedPath)
      if (st.isSymbolicLink()) {
        throw mediationRpcError("native fs mediation refused: write target became a symbolic link", -32602)
      }
    } catch (error) {
      const rec = asPlainRecord(error)
      if (rec?.code !== "ENOENT") throw error
    }
  }
}
