import { AcpError } from "../../acp"
import { catalogEvidenceLocks } from "../../core/scoped-lock"
import { accountAuthStatusOf, readAuthState, recordAuthState, setAccountAuthStatus } from "../harness-auth-state"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { clearSessionCatalogs, dropSessionCatalog } from "./catalog-state"
import { isSlotBusy } from "./engine-policy"
import { journal } from "./journal"
import { isDriverIdleForAuthRecycle } from "./lifecycle"
import { closeAllMcpBridges, closeSessionMcpBridge } from "./mcp-bridge-session"
import type { ProviderRuntime } from "./state"

export const recycleIdleDriverEngine = async (runtime: ProviderRuntime): Promise<void> => {
  const driverIdle = isDriverIdleForAuthRecycle(runtime)
  for (const slot of runtime.enginePool.liveSlots()) {
    if (slot.session === undefined) continue
    if (!slot.pendingAuthRecycle && slot.boundAuthEpoch >= runtime.knownAuthEpoch && slot.boundEnvironmentEpoch >= runtime.environmentEpoch) continue
    if (!driverIdle && isSlotBusy(runtime, slot)) continue
    await runtime.enginePool.evictSlot(slot, {
      knownAuthEpoch: runtime.knownAuthEpoch,
      environmentEpoch: runtime.environmentEpoch,
      onBeforeClose: async (_evicted, foreignIds, noLiveSlotsRemaining) => {
        for (const fid of foreignIds) {
          runtime.toolBridges.deleteFor(slot.accountKey, fid)
          dropSessionCatalog(runtime, fid, slot.accountKey, true)
          const child = runtime.foreignToChild.getFor(slot.accountKey, fid)
          if (child !== undefined) {
            await closeSessionMcpBridge(runtime, child)
            await closeSessionMcpBridge(runtime, `${PENDING_SWITCH_PREFIX}${child}`)
          }
        }
        if (noLiveSlotsRemaining) {
          runtime.toolBridges.clear()
          clearSessionCatalogs(runtime)
          if (driverIdle) await closeAllMcpBridges(runtime)
        }
      },
      onCloseError: (cause: unknown) => {
        journal(runtime, { event: "close-error", detail: cause instanceof Error ? cause.message : String(cause) })
      },
    })
  }
}

export const observeAuthEpoch = async (runtime: ProviderRuntime, nextEpoch: number): Promise<void> => {
  if (typeof nextEpoch !== "number" || !Number.isSafeInteger(nextEpoch) || nextEpoch < 0) return
  if (nextEpoch <= runtime.knownAuthEpoch) return
  runtime.knownAuthEpoch = nextEpoch
  runtime.enginePool.markAllStaleForAuthEpoch(nextEpoch)
  await recycleIdleDriverEngine(runtime)
}

export const refreshEngineEnvironment = async (runtime: ProviderRuntime): Promise<void> => {
  runtime.environmentEpoch += 1
  runtime.enginePool.markAllStaleForEnvironmentEpoch(runtime.environmentEpoch)
  runtime.publishedContextLimits.clear()
  const evidenceReset = runtime.evidenceQueue.catch(() => {}).then(() =>
    catalogEvidenceLocks.run(runtime.options.storage, runtime.evidenceHarness, async () => {
      try {
        await runtime.options.storage.remove(runtime.evidenceKey)
      } catch (error) {
        journal(runtime, {
          event: "catalog-evidence",
          outcome: "remove-failed",
          key: runtime.evidenceKey,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }))
  runtime.evidenceQueue = evidenceReset
  await Promise.all([evidenceReset, recycleIdleDriverEngine(runtime)])
}

export const notifyAuthEpochAdvance = async (runtime: ProviderRuntime, authEpoch: number): Promise<void> => {
  if (runtime.options.onAuthEpochChange !== undefined) {
    await Promise.resolve(runtime.options.onAuthEpochChange(runtime.options.profile.id, authEpoch)).catch(() => { })
  }
  for (const listener of runtime.authEpochListeners) {
    await Promise.resolve(listener(runtime.options.profile.id, authEpoch)).catch(() => { })
  }
}

const reportAuthStateWriteFailure = (runtime: ProviderRuntime, state: "signed-in" | "signed-out", storageError: unknown): void => {
  const entry = {
    event: "auth-state", harness: runtime.options.profile.id, outcome: "write-failed", state,
    message: storageError instanceof Error ? storageError.message : String(storageError),
  }
  try {
    if (runtime.options.bridgeJournal === undefined) console.error(`[native delegation] ${JSON.stringify(entry)}`)
    else journal(runtime, entry)
  } catch { console.error(`[native delegation] ${JSON.stringify(entry)}`) }
}

export const markAccountAuthVerified = async (
  runtime: ProviderRuntime,
  accountId: string | undefined,
): Promise<number | undefined> => {
  const harnessId = runtime.options.profile.id
  const authDoc = await readAuthState(runtime.options.storage, harnessId).catch(() => undefined)
  if (accountId !== undefined) {
    const record = (authDoc?.accounts ?? []).find((entry) => entry.accountId === accountId)
    if (record !== undefined && accountAuthStatusOf(record) !== "verified") {
      try {
        const minEpoch = runtime.knownAuthEpoch > 0 ? runtime.knownAuthEpoch + 1 : undefined
        const updated = await setAccountAuthStatus(runtime.options.storage, harnessId, accountId, "verified", {
          ...(minEpoch === undefined ? {} : { minEpoch }),
        })
        await Promise.resolve(runtime.options.onAccountAuthStatus?.(harnessId, accountId, undefined)).catch(() => { })
        if (updated !== undefined && updated.authEpoch > runtime.knownAuthEpoch) {
          runtime.knownAuthEpoch = updated.authEpoch
          const slot = runtime.enginePool.peekSlot(accountId)
          if (slot !== undefined) {
            slot.boundAuthEpoch = Math.max(slot.boundAuthEpoch, updated.authEpoch)
            if (slot.boundAuthEpoch >= runtime.knownAuthEpoch && slot.boundEnvironmentEpoch >= runtime.environmentEpoch) {
              slot.pendingAuthRecycle = false
            }
          }
          return updated.authEpoch
        }
      } catch (storageError) {
        reportAuthStateWriteFailure(runtime, "signed-in", storageError)
      }
    }
    return undefined
  }
  if (runtime.options.profile.pluginSignIn && authDoc?.state === "signed-out") {
    try {
      const minEpoch = runtime.knownAuthEpoch > 0 ? runtime.knownAuthEpoch + 1 : undefined
      const recovered = await recordAuthState(runtime.options.storage, harnessId, "signed-in", minEpoch)
      runtime.knownAuthEpoch = Math.max(runtime.knownAuthEpoch, recovered.authEpoch)
      const slot = runtime.enginePool.peekSlot(undefined)
      if (slot !== undefined) {
        slot.boundAuthEpoch = Math.max(slot.boundAuthEpoch, recovered.authEpoch)
        if (slot.boundAuthEpoch >= runtime.knownAuthEpoch && slot.boundEnvironmentEpoch >= runtime.environmentEpoch) {
          slot.pendingAuthRecycle = false
        }
      }
      return recovered.authEpoch
    } catch (storageError) {
      reportAuthStateWriteFailure(runtime, "signed-in", storageError)
    }
  }
  return undefined
}

export const presentForeignError = async (
  runtime: ProviderRuntime,
  error: unknown,
  failingAccountId?: string,
): Promise<unknown> => {
  if (!(error instanceof Error)) return error
  const acpError = error instanceof AcpError ? error : error.cause instanceof AcpError ? error.cause : undefined
  if (acpError === undefined) return error
  if (runtime.presentedErrors.has(error)) return error
  runtime.presentedErrors.add(error)
  if (acpError.failureClass === "auth") {
    const harnessId = runtime.options.profile.id
    runtime.enginePool.markAccountPendingRecycle(failingAccountId)
    if (failingAccountId !== undefined) {
      try {
        const minEpoch = runtime.knownAuthEpoch > 0 ? runtime.knownAuthEpoch + 1 : undefined
        const updated = await setAccountAuthStatus(runtime.options.storage, harnessId, failingAccountId, "auth-failed", {
          ...(minEpoch === undefined ? {} : { minEpoch }),
        })
        await Promise.resolve(
          runtime.options.onAccountAuthStatus?.(harnessId, failingAccountId, {
            status: "needs_auth",
            message: `${harnessId} acp ${acpError.code}: ${acpError.wireMessage}`,
          }),
        ).catch(() => { })
        if (updated !== undefined && updated.authEpoch > runtime.knownAuthEpoch) {
          runtime.knownAuthEpoch = updated.authEpoch
          await notifyAuthEpochAdvance(runtime, updated.authEpoch)
        }
      } catch (storageError) {
        reportAuthStateWriteFailure(runtime, "signed-out", storageError)
      }
    } else if (runtime.options.profile.pluginSignIn) {
      try {
        const minEpoch = runtime.knownAuthEpoch > 0 ? runtime.knownAuthEpoch + 1 : undefined
        const recorded = await recordAuthState(runtime.options.storage, harnessId, "signed-out", minEpoch)
        if (recorded.authEpoch > runtime.knownAuthEpoch) {
          runtime.knownAuthEpoch = recorded.authEpoch
        }
        await notifyAuthEpochAdvance(runtime, recorded.authEpoch)
      } catch (storageError) {
        reportAuthStateWriteFailure(runtime, "signed-out", storageError)
      }
    }
  }
  if (!(error instanceof AcpError)) return error
  error.message = `${runtime.options.profile.id} acp ${error.code}: ${error.wireMessage}${error.failureClass === "auth" ? ` — ${runtime.options.profile.copy.signIn}` : ""}`
  return error
}
