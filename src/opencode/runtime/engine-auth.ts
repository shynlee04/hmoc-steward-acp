import { AcpError } from "../../acp"
import { recordAuthState } from "../harness-auth-state"
import { clearSessionCatalogs } from "./catalog-state"
import { journal } from "./journal"
import { isDriverIdleForAuthRecycle } from "./lifecycle"
import { closeAllMcpBridges } from "./mcp-bridge-session"
import type { ProviderRuntime } from "./state"

export const recycleIdleDriverEngine = async (runtime: ProviderRuntime): Promise<void> => {
  if (!isDriverIdleForAuthRecycle(runtime)) return
  if (!runtime.pendingAuthRecycle && (runtime.session === undefined || runtime.boundAuthEpoch >= runtime.knownAuthEpoch)) return
  runtime.pendingAuthRecycle = false
  const stale = runtime.session
  runtime.session = undefined
  runtime.sessionStarting = undefined
  runtime.sessionBridge = undefined
  runtime.sessionPinnedArtifact = undefined
  runtime.attached = new Set()
  runtime.toolBridges.clear()
  // ADR-15D: the recycled engine's account binding dies with it — a fresh
  // engine may launch under a different account (or the default CLI).
  runtime.boundAccountId = undefined
  clearSessionCatalogs(runtime)
  runtime.boundAuthEpoch = runtime.knownAuthEpoch
  await closeAllMcpBridges(runtime)
  if (stale !== undefined) {
    await stale.close().catch((cause: unknown) => {
      journal(runtime, { event: "close-error", detail: cause instanceof Error ? cause.message : String(cause) })
    })
  }
}

export const observeAuthEpoch = async (runtime: ProviderRuntime, nextEpoch: number): Promise<void> => {
  if (typeof nextEpoch !== "number" || !Number.isSafeInteger(nextEpoch) || nextEpoch < 0) return
  if (nextEpoch <= runtime.knownAuthEpoch) return
  runtime.knownAuthEpoch = nextEpoch
  if (runtime.session !== undefined && runtime.boundAuthEpoch < runtime.knownAuthEpoch) {
    runtime.pendingAuthRecycle = true
    if (isDriverIdleForAuthRecycle(runtime)) {
      await recycleIdleDriverEngine(runtime)
    }
  }
}

export const notifyAuthEpochAdvance = async (runtime: ProviderRuntime, authEpoch: number): Promise<void> => {
  if (runtime.options.onAuthEpochChange !== undefined) {
    await Promise.resolve(runtime.options.onAuthEpochChange(runtime.options.profile.id, authEpoch)).catch(() => { })
  }
  for (const listener of runtime.authEpochListeners) {
    await Promise.resolve(listener(runtime.options.profile.id, authEpoch)).catch(() => { })
  }
}

// All wire errors use this Harness's engine label. REQ-HARN-08 adds
// sign-in copy only to auth-class failures, and — for a
// Harness with plugin-driven sign-in — records `signed-out` in its
// auth-state document. A delegated turn never calls `authenticate`; the
// presented error replaces the wire error at the stream boundary so the
// copy lands in the child's error part and the durable turn journal.
// Presentation is a deliberate single-owner relabel — the SAME instance
// the tests pin (`toBe`, "without changing identity"), guarded once by
// the WeakSet. This is not S-10's caught-and-shared error: the object is
// created by the engine for this boundary and only this driver presents
// it, so relabeling it in place is the contract, not a mutation hazard.
export const reportAuthStateWriteFailure = (runtime: ProviderRuntime, state: "signed-in" | "signed-out", storageError: unknown): void => {
  const entry = {
    event: "auth-state", harness: runtime.options.profile.id, outcome: "write-failed", state,
    message: storageError instanceof Error ? storageError.message : String(storageError),
  }
  // A persistence/logging failure must never supersede the owning turn or error.
  try {
    if (runtime.options.bridgeJournal === undefined) console.error(`[native delegation] ${JSON.stringify(entry)}`)
    else journal(runtime, entry)
  } catch { console.error(`[native delegation] ${JSON.stringify(entry)}`) }
}

export const presentForeignError = async (runtime: ProviderRuntime, error: unknown): Promise<unknown> => {
  if (!(error instanceof Error)) return error
  const acpError = error instanceof AcpError ? error : error.cause instanceof AcpError ? error.cause : undefined
  if (acpError === undefined) return error
  if (runtime.presentedErrors.has(error)) return error
  runtime.presentedErrors.add(error)
  if (acpError.failureClass === "auth") {
    if (runtime.session !== undefined) {
      runtime.pendingAuthRecycle = true
    }
    if (runtime.options.profile.pluginSignIn) {
      try {
        const minEpoch = runtime.knownAuthEpoch > 0 ? runtime.knownAuthEpoch + 1 : undefined
        const recorded = await recordAuthState(runtime.options.storage, runtime.options.profile.id, "signed-out", minEpoch)
        if (recorded.authEpoch > runtime.knownAuthEpoch) {
          runtime.knownAuthEpoch = recorded.authEpoch
        }
        await notifyAuthEpochAdvance(runtime, recorded.authEpoch)
      }
      catch (storageError) {
        reportAuthStateWriteFailure(runtime, "signed-out", storageError)
      }
    }
  }
  if (!(error instanceof AcpError)) return error
  // Same instance, same typed fields (code/wireMessage/errorKind/
  // failureClass stay verbatim for downstream classification) — only
  // the surface message gains the profile's sign-in copy and the
  // profile's own engine label, not the Devin-literal constructor's.
  error.message = `${runtime.options.profile.id} acp ${error.code}: ${error.wireMessage}${error.failureClass === "auth" ? ` — ${runtime.options.profile.copy.signIn}` : ""}`
  return error
}
