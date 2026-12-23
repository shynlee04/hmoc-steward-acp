import { mkdir, rm, writeFile } from "node:fs/promises"
import {
  assertHostPlatformFs,
  isStrictPathDescendant,
  isWindowsPlatform,
  normalizePlatformRoot,
  pathFor,
  resolveOsDirs,
  type CrossOsEnv,
} from "../cross-os-platform"
import { REGISTERED_PROFILES, type HarnessProfile } from "../harness-profile"
import { PLUGIN_ID } from "../process-ownership"
import { boundedJournalMessage, isSafeAccountDirSegment, type AuthJournalSink } from "./harness-auth-state"

export interface AccountDirFs {
  readonly mkdir: (dir: string) => Promise<void>
  readonly rm: (dir: string) => Promise<void>
  readonly writeFile?: (filePath: string, content: string, mode?: number) => Promise<void>
}

export interface AccountCleanupContext {
  readonly accountId?: string
  readonly step?: string
}

export interface AccountDirOps {
  accountsRootFor(harnessId: string): string
  ensureIsolatedAccountDir(harnessId: string, accountId: string, requiredSubdirs?: readonly string[]): Promise<string>
  writeApiKeyBootstrapSettings(harnessId: string, accountDir: string): Promise<void>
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

export const createAccountDirOps = (deps: {
  readonly osEnv: CrossOsEnv
  readonly profiles?: readonly HarnessProfile[]
  readonly accountsRoot?: string
  readonly accountsRootFor?: (harnessId: string) => string
  readonly caller: string
  readonly fs?: AccountDirFs
  readonly bridgeJournal?: AuthJournalSink
}): AccountDirOps => {
  const { osEnv, caller, bridgeJournal } = deps
  const p = pathFor(osEnv.platform)
  const defaultRoot = normalizePlatformRoot(
    deps.accountsRoot ?? p.join(resolveOsDirs(osEnv).data, PLUGIN_ID, "accounts"),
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
    writeFile: async (filePath, content, mode = 0o600) => {
      assertHostPlatformFs(osEnv.platform, caller)
      await writeFile(filePath, content, { encoding: "utf8", mode })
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

  const ensureIsolatedAccountDir = async (
    harnessId: string,
    accountId: string,
    requiredSubdirs?: readonly string[],
  ): Promise<string> => {
    if (!isSafeAccountDirSegment(accountId)) {
      throw new Error(`${harnessId}: unsafe account directory segment "${accountId}"`)
    }
    const accountDir = p.join(accountsRootFor(harnessId), accountId)
    await fsPort.mkdir(accountDir)
    const subdirs =
      requiredSubdirs ??
      (deps.profiles ?? REGISTERED_PROFILES).find((entry) => entry.id === harnessId)?.accountIsolation?.mountLayout?.requiredSubdirs ??
      []
    for (const subdir of subdirs) {
      await fsPort.mkdir(p.join(accountDir, subdir))
    }
    if (isWindowsPlatform(osEnv.platform)) {
      await fsPort.mkdir(p.join(accountDir, "appdata"))
      await fsPort.mkdir(p.join(accountDir, "localappdata"))
    }
    return accountDir
  }

  const writeApiKeyBootstrapSettings = async (harnessId: string, accountDir: string): Promise<void> => {
    const profile = (deps.profiles ?? REGISTERED_PROFILES).find((entry) => entry.id === harnessId)
    const spec = profile?.accountIsolation?.apiKeyBootstrapSettings
    if (spec === undefined) return
    const harnessRoot = accountsRootFor(harnessId)
    if (!isStrictPathDescendant(accountDir, harnessRoot, osEnv.platform)) {
      throw new Error(`${harnessId}: refusing to write API key bootstrap settings outside Steward-owned account directory "${accountDir}"`)
    }
    const settingsPath = p.join(accountDir, spec.relativePath)
    if (!isStrictPathDescendant(settingsPath, accountDir, osEnv.platform)) {
      throw new Error(`${harnessId}: refusing to write API key bootstrap settings outside account directory "${settingsPath}"`)
    }
    await fsPort.mkdir(p.dirname(settingsPath))
    const payload = `${JSON.stringify(spec.payload)}\n`
    if (fsPort.writeFile !== undefined) {
      await fsPort.writeFile(settingsPath, payload, 0o600)
    } else if (deps.fs === undefined) {
      assertHostPlatformFs(osEnv.platform, caller)
      await writeFile(settingsPath, payload, { encoding: "utf8", mode: 0o600 })
    }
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
    writeApiKeyBootstrapSettings,
    removeIsolatedAccountDirSafe,
    removeIsolatedAccountSegmentSafe,
    onCleanupError,
  }
}
