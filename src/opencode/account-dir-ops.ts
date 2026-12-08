import { mkdir, rm } from "node:fs/promises"
import {
  assertHostPlatformFs,
  isStrictPathDescendant,
  isWindowsPlatform,
  normalizePlatformRoot,
  pathFor,
  resolveOsDirs,
  type CrossOsEnv,
} from "../cross-os-platform"
import { boundedJournalMessage, isSafeAccountDirSegment, type AuthJournalSink } from "./harness-auth-state"

export interface AccountDirFs {
  readonly mkdir: (dir: string) => Promise<void>
  readonly rm: (dir: string) => Promise<void>
}

export interface AccountCleanupContext {
  readonly accountId?: string
  readonly step?: string
}

export interface AccountDirOps {
  accountsRootFor(harnessId: string): string
  ensureIsolatedAccountDir(harnessId: string, accountId: string): Promise<string>
  removeIsolatedAccountDirSafe(
    harnessId: string,
    dir: string | undefined,
    context?: AccountCleanupContext,
  ): Promise<boolean>
  removeIsolatedAccountSegmentSafe(
    harnessId: string,
    segment: string | undefined,
    context?: AccountCleanupContext,
  ): Promise<boolean>
  onCleanupError(harnessId: string, step: string, accountId?: string): (error: unknown) => void
}

const XDG_SUBDIR_HARNESSES: ReadonlySet<string> = new Set(["devin", "cursor", "github-copilot"])

export const createAccountDirOps = (deps: {
  readonly osEnv: CrossOsEnv
  readonly accountsRoot?: string
  readonly accountsRootFor?: (harnessId: string) => string
  readonly caller: string
  readonly fs?: AccountDirFs
  readonly bridgeJournal?: AuthJournalSink
}): AccountDirOps => {
  const { osEnv, caller, bridgeJournal } = deps
  const p = pathFor(osEnv.platform)
  const defaultRoot = normalizePlatformRoot(
    deps.accountsRoot ?? p.join(resolveOsDirs(osEnv).data, "hivemind-steward-oc-devin", "accounts"),
    osEnv.platform,
  )
  const accountsRootFor = deps.accountsRootFor ?? ((harnessId: string): string => p.join(defaultRoot, harnessId))
  const fsPort: AccountDirFs = deps.fs ?? {
    mkdir: async (dir) => {
      assertHostPlatformFs(osEnv.platform, caller)
      await mkdir(dir, { recursive: true, mode: 0o700 })
    },
    rm: async (dir) => {
      assertHostPlatformFs(osEnv.platform, caller)
      await rm(dir, { recursive: true, force: true })
    },
  }

  const onCleanupError = (harnessId: string, step: string, accountId?: string) => (error: unknown): void => {
    try {
      bridgeJournal?.({
        event: "auth-cleanup-failed",
        harness: harnessId,
        ...(accountId === undefined ? {} : { accountId }),
        step,
        message: boundedJournalMessage(error),
      })
    } catch {
      // A journal sink must never break auth cleanup.
    }
  }

  const ensureIsolatedAccountDir = async (harnessId: string, accountId: string): Promise<string> => {
    if (!isSafeAccountDirSegment(accountId)) {
      throw new Error(`${harnessId}: unsafe account directory segment "${accountId}"`)
    }
    const accountDir = p.join(accountsRootFor(harnessId), accountId)
    await fsPort.mkdir(accountDir)
    if (XDG_SUBDIR_HARNESSES.has(harnessId)) {
      await fsPort.mkdir(p.join(accountDir, "config"))
      await fsPort.mkdir(p.join(accountDir, "data"))
    }
    if (isWindowsPlatform(osEnv.platform)) {
      await fsPort.mkdir(p.join(accountDir, "appdata"))
      await fsPort.mkdir(p.join(accountDir, "localappdata"))
    }
    return accountDir
  }

  const removeIsolatedAccountDirSafe = async (
    harnessId: string,
    dir: string | undefined,
    context?: AccountCleanupContext,
  ): Promise<boolean> => {
    if (dir === undefined) return false
    const harnessRoot = accountsRootFor(harnessId)
    if (!isStrictPathDescendant(dir, harnessRoot, osEnv.platform)) return false
    const norm = normalizePlatformRoot(dir, osEnv.platform)
    try {
      await fsPort.rm(norm)
      return true
    } catch (error: unknown) {
      onCleanupError(harnessId, context?.step ?? "remove-account-dir", context?.accountId ?? p.basename(norm))(error)
      return false
    }
  }

  const removeIsolatedAccountSegmentSafe = async (
    harnessId: string,
    segment: string | undefined,
    context?: AccountCleanupContext,
  ): Promise<boolean> => {
    if (segment === undefined || !isSafeAccountDirSegment(segment)) return false
    return removeIsolatedAccountDirSafe(harnessId, p.join(accountsRootFor(harnessId), segment), {
      accountId: context?.accountId ?? segment,
      step: context?.step ?? "remove-account-dir",
    })
  }

  return {
    accountsRootFor,
    ensureIsolatedAccountDir,
    removeIsolatedAccountDirSafe,
    removeIsolatedAccountSegmentSafe,
    onCleanupError,
  }
}
