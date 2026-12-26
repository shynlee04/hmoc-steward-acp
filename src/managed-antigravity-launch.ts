import { lstatSync, readFileSync } from "node:fs"
import { asPlainRecord } from "./protocol/plain-record"
import {
  platformKeyForHost,
  validatePinnedRegistrySnapshot,
  type PinnedRegistryAgentSnapshot,
  type PinnedRegistryBinaryTarget,
  type RegistryBinaryTarget,
} from "./core/acp-registry-manifest"
import {
  EXTRACT_SEAL_RECEIPT_FILENAME,
  hasStageDirSegment,
  resolveSealedInstallDir,
  verifyExtractAndSealReceipt,
} from "./cross-os-extract-seal.mjs"
import {
  hostMatchIdentity,
  isStrictPathDescendant,
  normalizePlatformRoot,
  pathFor,
  realPathOf,
  resolveCrossOsEnv,
  verifyArtifactIdentity,
  verifyInstalledTargetIntegrity,
  type ArtifactMember,
  type CrossOsEnv,
  type PlatformIo,
} from "./cross-os-platform"

export interface BundledCliIdentity {
  readonly package: string
  readonly version: string
}

export interface ManagedExecutableTarget {
  readonly platform?: string
  readonly arch?: string
  readonly homedir?: string
  readonly io?: PlatformIo
}

export interface ManagedLaunchSpec {
  readonly managedInstall?: string
  readonly managedInstallFor?: (
    env: NodeJS.ProcessEnv,
    currentManagedInstall: string | undefined,
    ctx?: Pick<CrossOsEnv, "platform" | "arch" | "homedir">,
  ) => string | undefined
  readonly managedRootFor?: (env: NodeJS.ProcessEnv, ctx: CrossOsEnv) => string | undefined
  readonly managedManifest?: (platform: string, arch: string) => {
    readonly binary: string
    readonly members: readonly ArtifactMember[]
  } | undefined
  readonly managedRegistrySnapshot?: PinnedRegistryAgentSnapshot
}

export type ManagedLaunchVerification =
  | { readonly kind: "not-managed" }
  | { readonly kind: "verified"; readonly managedPath: string; readonly verifiedManagedVersion?: string }
  | { readonly kind: "failed"; readonly target: string; readonly member?: string; readonly detail?: string; readonly cause?: unknown }

type ManagedSelectionVerdict =
  | { readonly ok: true; readonly verified?: readonly string[]; readonly verifiedManagedVersion?: string }
  | { readonly ok: false; readonly reason?: string; readonly member?: string; readonly cause?: unknown }

export const causeDetail = (cause: unknown): string | undefined => {
  if (cause === undefined) return undefined
  const message = cause instanceof Error ? cause.message : String(cause)
  const normalized = message.replace(/\s+/g, " ").trim()
  if (normalized === "") return undefined
  return normalized.length > 500 ? `${normalized.slice(0, 497)}...` : normalized
}

export const effectiveManagedInstall = (
  spec: ManagedLaunchSpec,
  env: NodeJS.ProcessEnv,
  ctx: CrossOsEnv,
): string | undefined =>
  spec.managedInstallFor !== undefined ? spec.managedInstallFor(env, spec.managedInstall, ctx) : spec.managedInstall

export const canonicalPath = (filePath: string, ctx: CrossOsEnv, io: PlatformIo | undefined): string | undefined => {
  try {
    return realPathOf(filePath, ctx, io)
  } catch {
    return undefined
  }
}

const samePlatformPath = (a: string, b: string, platform: string): boolean =>
  hostMatchIdentity(normalizePlatformRoot(a, platform), platform) ===
  hostMatchIdentity(normalizePlatformRoot(b, platform), platform)

const isInsideRoot = (candidate: string, root: string, ctx: CrossOsEnv, io: PlatformIo | undefined): boolean => {
  if (isStrictPathDescendant(candidate, root, ctx.platform)) return true
  const canonicalRoot = canonicalPath(root, ctx, io)
  return canonicalRoot !== undefined && isStrictPathDescendant(candidate, canonicalRoot, ctx.platform)
}

export const selectedManagedPath = (
  spec: ManagedLaunchSpec,
  resolvedPath: string,
  env: NodeJS.ProcessEnv,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
): string | undefined => {
  const managed = effectiveManagedInstall(spec, env, ctx)
  const managedRoot = spec.managedRootFor?.(env, ctx)
  if (managed === undefined && managedRoot === undefined) return undefined
  const canonical = canonicalPath(resolvedPath, ctx, io)
  const candidates = canonical !== undefined ? [resolvedPath, canonical] : [resolvedPath]
  if (managed !== undefined) {
    const canonicalManaged = canonicalPath(managed, ctx, io)
    const managedRefs = canonicalManaged !== undefined ? [managed, canonicalManaged] : [managed]
    if (candidates.some((c) => managedRefs.some((ref) => samePlatformPath(c, ref, ctx.platform)))) return managed
  }
  if (managedRoot !== undefined) {
    return candidates.find((c) => isInsideRoot(c, managedRoot, ctx, io))
  }
  if (managed !== undefined) {
    const p = pathFor(ctx.platform)
    const dirAnchor = p.dirname(managed)
    const parentAnchor = p.dirname(dirAnchor)
    const anchors = p.dirname(parentAnchor) !== parentAnchor ? [dirAnchor, parentAnchor] : [dirAnchor]
    return candidates.find(
      (c) => hasStageDirSegment(c, ctx.platform) && anchors.some((anchor) => isInsideRoot(c, anchor, ctx, io)),
    )
  }
  return undefined
}

const hasReceiptEntry = (receiptPath: string, io: PlatformIo | undefined): boolean => {
  try {
    if (io?.lstat !== undefined) io.lstat(receiptPath)
    else lstatSync(receiptPath)
    return true
  } catch (cause) {
    const code = cause !== null && typeof cause === "object" && "code" in cause ? cause.code : undefined
    return code !== "ENOENT" && code !== "ENOTDIR"
  }
}

const isRawWindowsExeTarget = (targetKey: RegistryBinaryTarget, pinnedTarget: PinnedRegistryBinaryTarget): boolean => {
  if (!targetKey.startsWith("windows-")) return false
  if (!pinnedTarget.cmdRelPath.toLowerCase().endsWith(".exe")) return false
  try {
    const pathname = new URL(pinnedTarget.url).pathname.toLowerCase()
    return !/\.(?:tar\.gz|tgz|zip)$/.test(pathname)
  } catch {
    return true
  }
}

const verifyManagedSelection = (
  resolved: string,
  spec: ManagedLaunchSpec,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
): ManagedSelectionVerdict => {
  const p = pathFor(ctx.platform)
  const canonical = canonicalPath(resolved, ctx, io)
  if (hasStageDirSegment(resolved, ctx.platform) || (canonical !== undefined && hasStageDirSegment(canonical, ctx.platform))) {
    return {
      ok: false,
      reason: "unsealed_stage",
      cause: new Error("managed artifact resides in an unsealed staging directory"),
    }
  }

  let hasPinnedTarget = false
  if (spec.managedRegistrySnapshot !== undefined) {
    let snapshot: PinnedRegistryAgentSnapshot
    try {
      snapshot = validatePinnedRegistrySnapshot(spec.managedRegistrySnapshot)
    } catch (cause) {
      return { ok: false, reason: "invalid_registry_snapshot", cause }
    }
    const targetKey = platformKeyForHost(ctx.platform, ctx.arch)
    const pinnedTarget = targetKey !== undefined && Object.hasOwn(snapshot.targets, targetKey)
      ? snapshot.targets[targetKey]
      : undefined
    hasPinnedTarget = pinnedTarget !== undefined
    const derivedDir = pinnedTarget !== undefined
      ? resolveSealedInstallDir(resolved, pinnedTarget.cmdRelPath, ctx.platform)
      : p.dirname(resolved)
    const siblingDir = p.dirname(resolved)
    const receiptDir = hasReceiptEntry(p.join(derivedDir, EXTRACT_SEAL_RECEIPT_FILENAME), io)
      ? derivedDir
      : siblingDir !== derivedDir && hasReceiptEntry(p.join(siblingDir, EXTRACT_SEAL_RECEIPT_FILENAME), io)
        ? siblingDir
        : undefined
    if (receiptDir !== undefined) {
      if (targetKey === undefined || pinnedTarget === undefined) {
        return { ok: false, reason: "unmeasured", cause: new Error("managed registry snapshot has no pinned target for host") }
      }
      const seal = verifyExtractAndSealReceipt(receiptDir, {
        expectedArchiveSha256: pinnedTarget.sha256,
        expectedCmdRelPath: pinnedTarget.cmdRelPath,
        expectedTarget: targetKey,
        expectedRegistrySnapshotRef: snapshot.registrySnapshotRef,
        requireCmdDigestMatchesArchive: isRawWindowsExeTarget(targetKey, pinnedTarget),
        ctx,
        io,
      })
      if (!seal.ok) {
        return {
          ok: false,
          reason: seal.reason,
          ...(seal.member === undefined ? {} : { member: seal.member }),
          cause: seal.cause,
        }
      }
      if (
        canonical === undefined ||
        hostMatchIdentity(canonical, ctx.platform) !== hostMatchIdentity(seal.cmdRealpath, ctx.platform)
      ) {
        return {
          ok: false,
          reason: "realpath_drift",
          member: seal.receipt.cmdRelPath,
          cause: new Error("managed binary realpath drifted from sealed command path"),
        }
      }
      const identityCheck = verifyArtifactIdentity(
        { path: resolved, realpath: seal.cmdRealpath, sha256: seal.cmdSha256, dependencies: [] },
        io,
      )
      if (!identityCheck.ok) {
        return {
          ok: false,
          reason: identityCheck.reason ?? "artifact_changed",
          member: seal.receipt.cmdRelPath,
          cause: identityCheck.cause ?? new Error("sealed managed binary failed artifact identity verification"),
        }
      }
      return { ok: true, verified: seal.verifiedFiles, verifiedManagedVersion: snapshot.version }
    }
  }

  const manifest = spec.managedManifest?.(ctx.platform, ctx.arch)
  const primary = manifest?.members.find(
    (member) => hostMatchIdentity(member.name, ctx.platform) === hostMatchIdentity(p.basename(resolved), ctx.platform),
  )
  if (manifest === undefined || primary === undefined) {
    if (hasPinnedTarget) {
      return {
        ok: false,
        reason: "missing_receipt",
        member: EXTRACT_SEAL_RECEIPT_FILENAME,
        cause: new Error("managed artifact is missing its extract-and-seal receipt"),
      }
    }
    return { ok: false, reason: "unmeasured", cause: new Error("managed artifact has no measured member manifest") }
  }
  const legacyVerdict = verifyInstalledTargetIntegrity(
    p.dirname(resolved),
    { binary: primary, companions: manifest.members.filter((member) => member !== primary) },
    ctx,
    io,
  )
  return legacyVerdict.ok
    ? { ok: true, ...(legacyVerdict.verified === undefined ? {} : { verified: legacyVerdict.verified }) }
    : {
        ok: false,
        ...(legacyVerdict.reason === undefined ? {} : { reason: legacyVerdict.reason }),
        ...(legacyVerdict.member === undefined ? {} : { member: legacyVerdict.member }),
        ...(legacyVerdict.cause === undefined ? {} : { cause: legacyVerdict.cause }),
      }
}

export const verifyManagedLaunchTarget = (
  spec: ManagedLaunchSpec,
  resolvedPath: string,
  env: NodeJS.ProcessEnv,
  target?: ManagedExecutableTarget,
): ManagedLaunchVerification => {
  const ctx = resolveCrossOsEnv({
    platform: target?.platform,
    arch: target?.arch,
    env,
    homedir: target?.homedir,
  })
  const managed = selectedManagedPath(spec, resolvedPath, env, ctx, target?.io)
  if (managed === undefined) return { kind: "not-managed" }
  const verdict = verifyManagedSelection(managed, spec, ctx, target?.io)
  if (verdict.ok) {
    return {
      kind: "verified",
      managedPath: managed,
      ...(verdict.verifiedManagedVersion === undefined
        ? {}
        : { verifiedManagedVersion: verdict.verifiedManagedVersion }),
    }
  }
  return {
    kind: "failed",
    target: resolvedPath,
    ...(verdict.member === undefined ? {} : { member: verdict.member }),
    ...(verdict.cause === undefined ? {} : { detail: causeDetail(verdict.cause), cause: verdict.cause }),
  }
}

const readPackageBytes = (file: string, io: PlatformIo | undefined): Uint8Array | undefined => {
  try {
    if (io !== undefined) return io.readFile === undefined ? undefined : io.readFile(file)
    return readFileSync(file)
  } catch {
    return undefined
  }
}

const readPackageJson = (file: string, io: PlatformIo | undefined): Readonly<Record<string, unknown>> | undefined => {
  const bytes = readPackageBytes(file, io)
  if (bytes === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return asPlainRecord(parsed)
  } catch {
    return undefined
  }
}

const packageVersionField = (record: Readonly<Record<string, unknown>>): string | undefined => {
  const version = record["version"]
  return typeof version === "string" && version.trim() !== "" ? version.trim() : undefined
}

const readBundledPackageIdentities = (
  packageDir: string,
  declaredPackages: readonly string[],
  p: ReturnType<typeof pathFor>,
  io: PlatformIo | undefined,
): readonly BundledCliIdentity[] => {
  const bundled: BundledCliIdentity[] = []
  for (const expectedName of declaredPackages) {
    const manifest = readPackageJson(p.join(packageDir, "node_modules", ...expectedName.split("/"), "package.json"), io)
    if (manifest?.["name"] !== expectedName) continue
    const version = packageVersionField(manifest)
    if (version === undefined) continue
    bundled.push({ package: expectedName, version })
  }
  return bundled
}

// Detection-not-declaration: only profiles that declare `launch.acpPackage`
// may read installed package metadata. The executable is the canonical path
// resolved from the probe, so a later realpath race never throws here.
export const detectInstalledPackageVersion = (
  executable: string,
  acpPackage: string,
  bundledCliPackages: readonly string[] | undefined,
  ctx: CrossOsEnv,
  io: PlatformIo | undefined,
): { readonly version: string; readonly bundledCli?: readonly BundledCliIdentity[] } | undefined => {
  const p = pathFor(ctx.platform)
  let dir = p.dirname(executable)
  for (let depth = 0; depth < 16; depth += 1) {
    const manifest = readPackageJson(p.join(dir, "package.json"), io)
    if (manifest?.["name"] === acpPackage) {
      const version = packageVersionField(manifest)
      if (version === undefined) return undefined
      const bundledCli = readBundledPackageIdentities(dir, bundledCliPackages ?? [], p, io)
      return { version, ...(bundledCli.length === 0 ? {} : { bundledCli }) }
    }
    const parent = p.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}
