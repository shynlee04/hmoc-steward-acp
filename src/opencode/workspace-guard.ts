import { lstat, readlink, realpath } from "node:fs/promises"
import {
  isAbsolutePathToken,
  isDarwinPlatform,
  isWindowsPlatform,
  normalizePathSlashes,
  pathFor,
  resolveCrossOsEnv,
  resolveHome,
  validateFileUriToPath,
  workspaceIdentity,
} from "../cross-os-platform"
import type { EffectGuardVerdict } from "../core/tool-bridge"

export interface WorkspaceGuardIo {
  readonly realpath: (path: string) => Promise<string>
  readonly lstat: (path: string) => Promise<{ readonly isSymbolicLink: () => boolean }>
  readonly readlink: (path: string) => Promise<string>
  readonly readFile?: (path: string) => Promise<string>
  readonly writeFile?: (path: string, content: string) => Promise<void>
}

export interface WorkspaceGuardInput {
  readonly cwd: string
  readonly platform?: string
  readonly homedir?: string
  readonly io?: WorkspaceGuardIo
}

export interface CanonicalFsTargetInput {
  readonly absolute: string
  readonly action: "read" | "edit"
  readonly io?: WorkspaceGuardIo
  readonly onIoStep?: () => void
}

export interface WorkspaceGuard {
  authorize(input: {
    readonly sessionId: string
    readonly action: string
    readonly resources: readonly string[]
  }): Promise<EffectGuardVerdict>
  contains(directory: string, target: string): boolean
  resolveCanonicalTarget(input: CanonicalFsTargetInput): Promise<string>
  readonly io?: WorkspaceGuardIo
  setPlanWriteAllowed?(sessionId: string, allowed: boolean): void
  isPlanWriteAllowed?(sessionId: string): boolean
}

const MAX_SYMLINK_HOPS = 40

const defaultIo: WorkspaceGuardIo = {
  realpath,
  lstat,
  readlink,
}

const isMissing = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"

const deny = (reason: string): EffectGuardVerdict => ({ kind: "deny", reason, attribution: "workspace" })

const comparablePathWithCase = (value: string, platform: string, caseInsensitive: boolean): string =>
  caseInsensitive ? workspaceIdentity(value, platform).toLowerCase() : workspaceIdentity(value, platform)

const isContainedWithCase = (directory: string, target: string, platform: string, caseInsensitive: boolean): boolean => {
  const path = pathFor(platform)
  const relative = path.relative(
    comparablePathWithCase(directory, platform, caseInsensitive),
    comparablePathWithCase(target, platform, caseInsensitive),
  )
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !relative.startsWith("../") && !path.isAbsolute(relative))
}

// Fail closed: only a Windows target folds case by platform identity. A darwin
// volume may be case-sensitive (`/Volumes/CS/APP` vs `/Volumes/CS/app`), so the
// guard probes the real volume instead of assuming macOS folds.
export const isContainedInWorkspace = (directory: string, target: string, platform: string): boolean =>
  isContainedWithCase(directory, target, platform, isWindowsPlatform(platform))

const safeFileUriToPath = (resource: string, platform: string): string | undefined => {
  const validated = validateFileUriToPath(resource, platform)
  return validated.ok ? validated.value : undefined
}

const swapFirstAsciiCaseInBasename = (dirPath: string, p: ReturnType<typeof pathFor>): string | undefined => {
  const base = p.basename(dirPath)
  const parent = p.dirname(dirPath)
  if (base === "" || base === dirPath) return undefined
  for (let i = 0; i < base.length; i++) {
    const ch = base[i]!
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z")) {
      const swapped = ch >= "a" ? ch.toUpperCase() : ch.toLowerCase()
      return p.join(parent, `${base.slice(0, i)}${swapped}${base.slice(i + 1)}`)
    }
  }
  return undefined
}

export const resolveCanonicalFsTarget = async (input: CanonicalFsTargetInput & { readonly platform: string }): Promise<string> => {
  const path = pathFor(input.platform)
  const io = input.io ?? defaultIo
  let current = path.resolve(normalizePathSlashes(input.absolute, input.platform))
  if (input.action === "read") {
    const resolved = await io.realpath(current)
    input.onIoStep?.()
    return resolved
  }

  const seen = new Set<string>()
  for (let hops = 0; hops < MAX_SYMLINK_HOPS; hops++) {
    try {
      const canonical = await io.realpath(current)
      input.onIoStep?.()
      return canonical
    } catch (error) {
      if (!isMissing(error)) throw error
      input.onIoStep?.()
    }

    const tail: string[] = []
    let probe = current
    let advanced = false
    for (;;) {
      try {
        const stat = await io.lstat(probe)
        input.onIoStep?.()
        if (stat.isSymbolicLink()) {
          const visitKey = isWindowsPlatform(input.platform) ? probe.toLowerCase() : probe
          if (seen.has(visitKey)) {
            throw Object.assign(new Error(`ELOOP: too many symbolic links encountered '${input.absolute}'`), { code: "ELOOP" })
          }
          seen.add(visitKey)
          const rawLinkTarget = await io.readlink(probe)
          input.onIoStep?.()
          const resolvedLink = path.resolve(path.dirname(probe), normalizePathSlashes(rawLinkTarget, input.platform))
          current = tail.length > 0 ? path.join(resolvedLink, ...tail) : resolvedLink
          advanced = true
          break
        }
        const canonicalBase = await io.realpath(probe)
        input.onIoStep?.()
        return tail.length > 0 ? path.join(canonicalBase, ...tail) : canonicalBase
      } catch (error) {
        if (!isMissing(error)) throw error
        input.onIoStep?.()
        const parent = path.dirname(probe)
        if (parent === probe) throw error
        tail.unshift(path.basename(probe))
        probe = parent
      }
    }
    if (!advanced) break
  }

  throw Object.assign(new Error(`ELOOP: too many symbolic links encountered '${input.absolute}'`), { code: "ELOOP" })
}

export const createWorkspaceGuard = (input: WorkspaceGuardInput): WorkspaceGuard => {
  const platform = input.platform ?? resolveCrossOsEnv().platform
  const path = pathFor(platform)
  const io = input.io ?? defaultIo
  const root = path.resolve(input.cwd)
  const homeDir =
    input.homedir ??
    resolveHome(resolveCrossOsEnv({ platform }))
  const resolvedHomeDir = path.resolve(homeDir)
  const planParentDir = path.resolve(resolvedHomeDir, ".opencode")
  const planRoot = path.resolve(planParentDir, "plan")
  const planWriteSessions = new Set<string>()

  const contains = (directory: string, target: string): boolean => isContainedInWorkspace(directory, target, platform)
  const isStrictlyInsideWithCase = (directory: string, target: string, caseInsensitive: boolean): boolean =>
    isContainedWithCase(directory, target, platform, caseInsensitive) &&
    comparablePathWithCase(directory, platform, caseInsensitive) !== comparablePathWithCase(target, platform, caseInsensitive)
  const resolveCanonicalTarget = (target: CanonicalFsTargetInput): Promise<string> =>
    resolveCanonicalFsTarget({ ...target, platform, io: target.io ?? io })
  const probeCaseInsensitive = async (canonicalDir: string): Promise<boolean> => {
    if (isWindowsPlatform(platform)) return true
    if (!isDarwinPlatform(platform)) return false
    const swapped = swapFirstAsciiCaseInBasename(canonicalDir, path)
    if (swapped === undefined) return false
    try {
      const resolved = await io.realpath(swapped)
      return workspaceIdentity(resolved, platform) === workspaceIdentity(canonicalDir, platform)
    } catch {
      return false
    }
  }
  const verifyPlanRootNoSymlinks = async (): Promise<boolean> => {
    for (const segment of [resolvedHomeDir, planParentDir, planRoot]) {
      try {
        const stat = await io.lstat(segment)
        if (stat.isSymbolicLink()) return false
      } catch (error) {
        if (!isMissing(error)) return false
      }
    }
    return true
  }
  const resolvePlanRootCanonical = (): Promise<string> =>
    resolveCanonicalTarget({ absolute: planRoot, action: "edit" })

  return {
    contains,
    resolveCanonicalTarget,
    ...(input.io === undefined ? {} : { io: input.io }),
    setPlanWriteAllowed: (sessionId, allowed) => {
      if (allowed) planWriteSessions.add(sessionId)
      else planWriteSessions.delete(sessionId)
    },
    isPlanWriteAllowed: (sessionId) => planWriteSessions.has(sessionId),
    authorize: async ({ sessionId, action, resources }) => {
      if (action !== "read" && action !== "edit") return deny(`workspace guard does not authorize ${action}`)
      if (resources.length === 0) return deny("workspace guard requires at least one resource")
      let canonicalRoot: string
      try {
        canonicalRoot = await io.realpath(root)
      } catch {
        return deny("workspace root cannot be canonicalized")
      }
      const rootCaseInsensitive = await probeCaseInsensitive(canonicalRoot)
      const directory = comparablePathWithCase(canonicalRoot, platform, rootCaseInsensitive)
      const planWriteEnabled = planWriteSessions.has(sessionId) && (action === "edit" || action === "read")
      let canonicalPlanRoot: string | undefined
      let planSymlinksSafe: boolean | undefined
      let planCaseInsensitive: boolean | undefined
      for (const resource of resources) {
        const decoded = safeFileUriToPath(resource, platform)
        const winStrict =
          decoded !== undefined &&
          (!isWindowsPlatform(platform) ||
            /^[a-zA-Z]:[\\/]/.test(decoded) ||
            /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(decoded))
        if (
          decoded === undefined ||
          decoded.trim() === "" ||
          decoded.includes("\0") ||
          decoded.startsWith("~") ||
          !isAbsolutePathToken(decoded, platform) ||
          !winStrict
        ) {
          return deny(`workspace guard requires an absolute path: ${resource}`)
        }
        const absolute = path.resolve(decoded)
        if (
          isContainedWithCase(root, absolute, platform, rootCaseInsensitive) ||
          isContainedWithCase(canonicalRoot, absolute, platform, rootCaseInsensitive)
        ) {
          let canonical: string
          try {
            canonical = await resolveCanonicalTarget({ absolute, action })
          } catch {
            return deny(`canonical path escapes workspace: ${resource}`)
          }
          if (!isContainedWithCase(directory, canonical, platform, rootCaseInsensitive)) {
            return deny(`canonical path escapes workspace: ${resource}`)
          }
          continue
        }
        // Case-insensitive volumes (NTFS, and APFS which may fold) must reach
        // the live plan-volume probe below; a case-sensitive Darwin volume
        // still fails closed there.
        if (planWriteEnabled && isStrictlyInsideWithCase(planRoot, absolute, isWindowsPlatform(platform) || isDarwinPlatform(platform))) {
          planSymlinksSafe ??= await verifyPlanRootNoSymlinks()
          if (!planSymlinksSafe) {
            return deny(`plan directory contains symbolic link: ${resource}`)
          }
          if (canonicalPlanRoot === undefined) {
            try {
              canonicalPlanRoot = await resolvePlanRootCanonical()
            } catch {
              return deny(`plan directory cannot be canonicalized: ${resource}`)
            }
          }
          if (planCaseInsensitive === undefined) {
            planCaseInsensitive = await probeCaseInsensitive(canonicalPlanRoot)
            if (!planCaseInsensitive && isDarwinPlatform(platform)) {
              const existingHome = await io.realpath(resolvedHomeDir).catch(() => undefined)
              if (existingHome !== undefined) planCaseInsensitive = await probeCaseInsensitive(existingHome)
            }
          }
          if (!isStrictlyInsideWithCase(planRoot, absolute, planCaseInsensitive)) {
            return deny(`path escapes workspace: ${resource}`)
          }
          let canonical: string
          try {
            canonical = await resolveCanonicalTarget({ absolute, action })
          } catch {
            return deny(`canonical path escapes workspace: ${resource}`)
          }
          if (!isStrictlyInsideWithCase(canonicalPlanRoot, canonical, planCaseInsensitive)) {
            return deny(`canonical path escapes workspace: ${resource}`)
          }
          continue
        }
        return deny(`path escapes workspace: ${resource}`)
      }
      return { kind: "allow" }
    },
  }
}
