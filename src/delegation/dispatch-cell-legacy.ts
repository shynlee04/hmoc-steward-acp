// Sidecar state, event hooks and method-table synthesis for upgrading
// pre-ADR-022 (0.7.x / 0.8.1) dispatch-cell closures without orphaning owners.
import { dispatchHostPermissionEvent } from "../opencode/host-permission"
import type { HostPermissionEvaluate, NativeDelegationDriver } from "../opencode/provider-adapter"
import type { DispatchCellDeps, DispatchCellImpl, ProviderDispatchCell } from "./dispatch-cell"
import { createWorkEventChannel, type WorkEventChannel } from "./dispatch-cell-events"

export interface LegacyDispatchCellSidecar {
  readonly raw: ProviderDispatchCell
  readonly armedEvaluateTokens: Set<object>
  deps?: DispatchCellDeps
  patchedEvents: boolean
  adapter?: ProviderDispatchCell
  channel?: WorkEventChannel
  impl?: DispatchCellImpl
}

const journalLegacy = (sidecar: LegacyDispatchCellSidecar, entry: Record<string, unknown>): void => {
  try {
    sidecar.deps?.journal?.({ provider: sidecar.raw.provider, ...entry })
  } catch {
    // Journal is observability only — a broken sink never breaks dispatch.
  }
}

const noteLegacyQuiescence = (sidecar: LegacyDispatchCellSidecar): void => {
  sidecar.raw.noteQuiescence()
  sidecar.channel?.settleQuiescence()
}

const deliverLegacyTerminal = (
  sidecar: LegacyDispatchCellSidecar,
  _parentSessionID: string | undefined,
  childSessionID: string,
): void => {
  for (const driver of sidecar.raw.owners()) driver.noteChildTerminal?.(childSessionID)
  noteLegacyQuiescence(sidecar)
}

const interruptLegacySession = async (
  sidecar: LegacyDispatchCellSidecar,
  sessionID: string,
  terminalSeq: number | undefined,
): Promise<void> => {
  const raw = sidecar.raw
  if (typeof raw.interruptSession === "function") return raw.interruptSession(sessionID, terminalSeq)
  await Promise.all(
    raw.owners().map((driver) => Promise.resolve(driver.interruptSession?.(sessionID, terminalSeq)).catch(() => {})),
  )
  noteLegacyQuiescence(sidecar)
}

const reconcileLegacyPermissions = async (sidecar: LegacyDispatchCellSidecar): Promise<void> => {
  const raw = sidecar.raw
  if (typeof raw.reconcilePermissions === "function") return raw.reconcilePermissions()
  await Promise.all(
    raw.owners().map((driver) => Promise.resolve(driver.reconcilePendingPermissions?.()).catch(() => {})),
  )
}

// A pre-upgrade legacy closure SSE subscription is opaque and cannot be
// rewired (its handler is closure-private and terminal events only drained
// quiescence). Future opens use this channel; blockedLegacyDeps stops the
// closure from opening another feed beside it.
const blockedLegacyDeps = (deps: DispatchCellDeps): DispatchCellDeps => ({
  ...deps,
  resolveEndpoint: async () => {
    throw new Error("native work event channel owned by upgraded dispatch cell")
  },
})

const canPatchOwnMethod = (target: object, key: string): boolean => {
  const desc = Object.getOwnPropertyDescriptor(target, key)
  if (desc === undefined) return Object.isExtensible(target)
  if (desc.configurable) return true
  return desc.writable === true && "value" in desc
}

export const patchLegacyDispatchEvents = (sidecar: LegacyDispatchCellSidecar): void => {
  if (sidecar.patchedEvents) return
  sidecar.patchedEvents = true
  const raw = sidecar.raw
  if (canPatchOwnMethod(raw, "ensureWorkEvents")) {
    try {
      Reflect.set(raw, "ensureWorkEvents", (intent?: "caller" | "observer") => {
        const impl = sidecar.impl
        return impl === undefined
          ? Promise.reject(new Error("native work event channel unavailable"))
          : impl.ensureWorkEvents(intent)
      })
    } catch {
      // Frozen legacy closures keep adapter-only event ownership.
    }
  }
  if (canPatchOwnMethod(raw, "deliverTerminal")) {
    try {
      Reflect.set(raw, "deliverTerminal", (parentSessionID: string | undefined, childSessionID: string) => {
        sidecar.impl?.deliverTerminal(parentSessionID, childSessionID)
      })
    } catch {
      // Frozen legacy closures keep adapter-only terminal fan-out.
    }
  }
}

export const createLegacyCellSidecar = (raw: ProviderDispatchCell): LegacyDispatchCellSidecar => {
  const sidecar: LegacyDispatchCellSidecar = {
    raw,
    armedEvaluateTokens: new Set<object>(),
    patchedEvents: false,
  }
  const channel = createWorkEventChannel({
    journal: (entry) => journalLegacy(sidecar, entry),
    isQuiescent: () => raw.language.isIdle(),
    getDeps: () => sidecar.deps,
    drivers: () => raw.owners(),
    onPermissionEvent: (event) =>
      dispatchHostPermissionEvent(event, {
        onAsked: (asked) => raw.deliverAsked(asked),
        onReplied: (replied) => raw.deliverReply(replied),
      }),
    deliverTerminal: (parentSessionID, childSessionID) =>
      deliverLegacyTerminal(sidecar, parentSessionID, childSessionID),
    interruptSession: (sessionID, terminalSeq) => interruptLegacySession(sidecar, sessionID, terminalSeq),
    reconcilePermissions: () => reconcileLegacyPermissions(sidecar),
    noteQuiescence: () => noteLegacyQuiescence(sidecar),
  })
  sidecar.channel = channel
  sidecar.impl = buildLegacyDispatchCellImpl(sidecar)
  return sidecar
}

export const buildLegacyDispatchCellImpl = (sidecar: LegacyDispatchCellSidecar): DispatchCellImpl => {
  const { raw, armedEvaluateTokens } = sidecar
  const channel = sidecar.channel
  const hasNativeWitnessPair =
    typeof raw.armEvaluateWitness === "function" && typeof raw.disarmEvaluateWitness === "function"
  const purgeFallbackWitness = (token: object): void => {
    if (hasNativeWitnessPair || !armedEvaluateTokens.has(token)) return
    armedEvaluateTokens.delete(token)
    if (armedEvaluateTokens.size > 0) return
    for (const driver of raw.owners()) driver.disarmPermissionEvaluateWitness?.()
  }
  const forgetSession = async (sessionID: string): Promise<void> => {
    if (typeof raw.forgetSession === "function") return raw.forgetSession(sessionID)
    await Promise.all(raw.owners().map((driver) => Promise.resolve(driver.forgetSession?.(sessionID)).catch(() => {})))
    noteLegacyQuiescence(sidecar)
  }
  const deliverEvaluate = (event: HostPermissionEvaluate): void => {
    if (typeof raw.deliverEvaluate === "function") return raw.deliverEvaluate(event)
    for (const driver of raw.owners()) driver.hostPermissionEvaluate?.(event)
  }
  const armEvaluateWitness = (token: object): void => {
    if (hasNativeWitnessPair) {
      raw.armEvaluateWitness(token)
      return
    }
    armedEvaluateTokens.add(token)
    for (const driver of raw.owners()) driver.armPermissionEvaluateWitness?.()
  }
  const disarmEvaluateWitness = (token: object): void => {
    if (hasNativeWitnessPair) {
      raw.disarmEvaluateWitness(token)
      return
    }
    armedEvaluateTokens.delete(token)
    if (armedEvaluateTokens.size > 0) return
    for (const driver of raw.owners()) driver.disarmPermissionEvaluateWitness?.()
  }
  const lang = raw.language
  return {
    language: {
      doStream: (call) => lang.doStream(call),
      doGenerate: (call) => lang.doGenerate(call),
      inFlightClaim: (id) => lang.inFlightClaim(id),
      childState: (id) => lang.childState(id),
      childInspection: (id) => lang.childInspection(id),
      childCheckpoint: (id) => lang.childCheckpoint(id),
      ownsChild: (id) => lang.ownsChild(id),
      hasActiveForegroundSubagents: (id) =>
        typeof lang.hasActiveForegroundSubagents === "function"
          ? lang.hasActiveForegroundSubagents(id)
          : raw.owners().some((driver) => driver.hasActiveForegroundSubagents?.(id) === true),
      forgetSession: (id) => (typeof lang.forgetSession === "function" ? lang.forgetSession(id) : forgetSession(id)),
      noteChildTerminal: (id) => {
        if (typeof lang.noteChildTerminal === "function") return lang.noteChildTerminal(id)
        for (const driver of raw.owners()) driver.noteChildTerminal?.(id)
      },
      interruptSession: (id, seq) =>
        typeof lang.interruptSession === "function"
          ? lang.interruptSession(id, seq)
          : interruptLegacySession(sidecar, id, seq),
      observeAuthEpoch: (epoch) =>
        typeof lang.observeAuthEpoch === "function" ? lang.observeAuthEpoch(epoch) : raw.observeAuthEpoch(epoch),
      onAuthEpochAdvance: (listener) => lang.onAuthEpochAdvance?.(listener) ?? (() => {}),
      hostPermissionAsked: (asked) =>
        typeof lang.hostPermissionAsked === "function" ? lang.hostPermissionAsked(asked) : raw.deliverAsked(asked),
      hostPermissionReply: (reply) => lang.hostPermissionReply(reply),
      hostPermissionEvaluate: (event) =>
        typeof lang.hostPermissionEvaluate === "function" ? lang.hostPermissionEvaluate(event) : deliverEvaluate(event),
      reconcilePendingPermissions: () =>
        typeof lang.reconcilePendingPermissions === "function"
          ? lang.reconcilePendingPermissions()
          : reconcileLegacyPermissions(sidecar),
      dropPermissionReplies: () => lang.dropPermissionReplies(),
      isIdle: () => lang.isIdle(),
      retire: () => lang.retire(),
      close: () => lang.close(),
    },
    adopt: (generation, token, deps) => {
      sidecar.deps = deps
      raw.adopt(generation, token, blockedLegacyDeps(deps))
    },
    retire: async (token) => {
      purgeFallbackWitness(token)
      await raw.retire(token)
      if (!raw.language.isIdle() && channel !== undefined) {
        void channel.openEvents("observer").catch(() => {
          void reconcileLegacyPermissions(sidecar)
        })
      }
    },
    forget: (token) => {
      purgeFallbackWitness(token)
      raw.forget(token)
    },
    owners: () => raw.owners(),
    driverFor: (id) => raw.driverFor(id),
    childInspection: (id) => raw.childInspection(id),
    childState: (id) => raw.childState(id),
    childCheckpoint: (id) => raw.childCheckpoint(id),
    observeAuthEpoch: (epoch) => raw.observeAuthEpoch(epoch),
    forwardAuthEpoch: (harnessId, epoch) => raw.forwardAuthEpoch(harnessId, epoch),
    deliverAsked: (asked) => raw.deliverAsked(asked),
    deliverReply: (reply) => raw.deliverReply(reply),
    deliverEvaluate,
    armEvaluateWitness,
    disarmEvaluateWitness,
    reconcilePermissions: () => reconcileLegacyPermissions(sidecar),
    deliverTerminal: (parentID, childID) => deliverLegacyTerminal(sidecar, parentID, childID),
    interruptSession: (sessionID, terminalSeq) => interruptLegacySession(sidecar, sessionID, terminalSeq),
    forgetSession,
    noteQuiescence: () => noteLegacyQuiescence(sidecar),
    ensureWorkEvents: (intent) => {
      if (channel === undefined) return Promise.reject(new Error("native work event channel unavailable"))
      return channel.ensureWorkEvents(intent)
    },
  }
}
