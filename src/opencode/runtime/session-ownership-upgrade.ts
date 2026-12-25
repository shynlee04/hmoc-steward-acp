import {
  createTurnAuthority,
  end as endTurnAuthorityState,
  owns as ownsTurnAuthorityState,
  type TurnAuthority,
} from "../../core/turn-authority"
import type { SessionOwnershipRegistry } from "./session-ownership"

const OWNERSHIP_RAW_LEGACY = Symbol.for("hmoc.steward.ownership.rawLegacy")

type LegacySessionOwnershipClosure = Omit<
  SessionOwnershipRegistry,
  | "registerBackgroundClearListener"
  | "allocateTurnAuthority"
  | "ownsTurnAuthority"
  | "endTurnAuthority"
  | "currentTurnAuthority"
> & {
  registerBackgroundClearListener?: SessionOwnershipRegistry["registerBackgroundClearListener"]
}

interface LegacyOwnershipSidecarCore {
  readonly raw: LegacySessionOwnershipClosure
  readonly listeners: Set<(childSessionID: string) => void>
  readonly clearingIds: Set<string>
  readonly activeMutations: Set<string>
  readonly generations: Map<string, number>
  readonly authorities: Map<string, TurnAuthority>
  readonly origClearBackground: (childSessionID: string) => void
  readonly origForgetSession: (sessionID: string) => void
}

interface LegacyOwnershipSidecar extends LegacyOwnershipSidecarCore {
  patched: boolean
  adapter?: SessionOwnershipRegistry
  impl: SessionOwnershipRegistry
}

const OWNERSHIP_AUTHORITY_METHODS = [
  "allocateTurnAuthority",
  "ownsTurnAuthority",
  "endTurnAuthority",
  "currentTurnAuthority",
] as const

const LEGACY_OWNERSHIP_METHODS = [
  "beginTurn",
  "endTurn",
  "setForegroundSubagent",
  "setForeignExecuted",
  "markBackgroundSubagent",
  "isBackgroundSubagent",
  "clearBackgroundSubagent",
  "activeStateOf",
  "registerEvictionListener",
  "evictOtherDrivers",
  "forgetSession",
] as const

type OwnershipAuthorityMethod = (typeof OWNERSHIP_AUTHORITY_METHODS)[number]

const isSessionOwnershipRegistry = (value: unknown): value is SessionOwnershipRegistry =>
  typeof value === "object" &&
  value !== null &&
  [...OWNERSHIP_AUTHORITY_METHODS, ...LEGACY_OWNERSHIP_METHODS, "registerBackgroundClearListener"].every(
    (key) => typeof Reflect.get(value, key) === "function",
  )

const canPatchOwnMethod = (target: object, key: string): boolean => {
  const desc = Object.getOwnPropertyDescriptor(target, key)
  if (desc === undefined) return Object.isExtensible(target)
  if (desc.configurable) return true
  return desc.writable === true && "value" in desc
}

const authorityMethodsFor = (
  getImpl: () => SessionOwnershipRegistry,
): Pick<SessionOwnershipRegistry, OwnershipAuthorityMethod> => ({
  allocateTurnAuthority: (sessionID, turnId, attemptId) => getImpl().allocateTurnAuthority(sessionID, turnId, attemptId),
  ownsTurnAuthority: (key, attemptId) => getImpl().ownsTurnAuthority(key, attemptId),
  endTurnAuthority: (key, reason, attemptId) => getImpl().endTurnAuthority(key, reason, attemptId),
  currentTurnAuthority: (sessionID) => getImpl().currentTurnAuthority(sessionID),
})

export const notifyBackgroundClearListeners = (
  listeners: ReadonlySet<(childSessionID: string) => void>,
  childSessionID: string,
): void => {
  for (const cb of [...listeners]) {
    try {
      cb(childSessionID)
    } catch {
      // Background-clear listeners must remain isolated so one driver never blocks another.
    }
  }
}

export const registerIdempotentBackgroundClearListener = (
  listeners: Set<(childSessionID: string) => void>,
  cb: (childSessionID: string) => void,
): (() => void) => {
  listeners.add(cb)
  let active = true
  return () => {
    if (!active) return
    active = false
    listeners.delete(cb)
  }
}

export const createOwnershipTrampoline = (
  getImpl: () => SessionOwnershipRegistry,
): SessionOwnershipRegistry => ({
  ...authorityMethodsFor(getImpl),
  beginTurn: (lease) => getImpl().beginTurn(lease),
  endTurn: (sessionID, harness, turnId) => getImpl().endTurn(sessionID, harness, turnId),
  setForegroundSubagent: (parentSessionID, childSessionID, active) =>
    getImpl().setForegroundSubagent(parentSessionID, childSessionID, active),
  setForeignExecuted: (sessionID, childSessionID, active) =>
    getImpl().setForeignExecuted(sessionID, childSessionID, active),
  markBackgroundSubagent: (childSessionID) => getImpl().markBackgroundSubagent(childSessionID),
  isBackgroundSubagent: (childSessionID) => getImpl().isBackgroundSubagent(childSessionID),
  clearBackgroundSubagent: (childSessionID) => getImpl().clearBackgroundSubagent(childSessionID),
  registerBackgroundClearListener: (cb) => getImpl().registerBackgroundClearListener(cb),
  activeStateOf: (sessionID) => getImpl().activeStateOf(sessionID),
  registerEvictionListener: (harness, evict) => getImpl().registerEvictionListener(harness, evict),
  evictOtherDrivers: (sessionID, current) => getImpl().evictOtherDrivers(sessionID, current),
  forgetSession: (sessionID) => getImpl().forgetSession(sessionID),
})

export const installOwnershipAuthorityImpl = (
  target: { impl: SessionOwnershipRegistry },
  impl: SessionOwnershipRegistry,
): void => {
  const desc = Object.getOwnPropertyDescriptor(target, "impl")
  if (desc?.get !== undefined) {
    Reflect.set(target, "impl", impl)
    if (Reflect.get(target, "impl") === impl) return
  }
  const canDefine = desc === undefined ? Object.isExtensible(target) : desc.configurable === true
  if (!canDefine) {
    Reflect.set(target, "impl", impl)
    return
  }
  let current = impl
  try {
    Object.defineProperty(target, "impl", {
      enumerable: desc?.enumerable ?? true,
      configurable: true,
      get: () => current,
      set: (next: unknown) => {
        if (isSessionOwnershipRegistry(next)) current = next
      },
    })
  } catch {
    Reflect.set(target, "impl", impl)
  }
}

export const patchOwnershipAuthorityFacade = (
  facade: object,
  getImpl: () => SessionOwnershipRegistry,
): boolean => {
  const methods = authorityMethodsFor(getImpl)
  for (const key of OWNERSHIP_AUTHORITY_METHODS) {
    if (typeof Reflect.get(facade, key) === "function") continue
    if (!canPatchOwnMethod(facade, key)) return false
    try {
      if (!Reflect.set(facade, key, methods[key])) return false
    } catch {
      return false
    }
  }
  return OWNERSHIP_AUTHORITY_METHODS.every((key) => typeof Reflect.get(facade, key) === "function")
}

const isLegacyOwnershipClosure = (value: unknown): value is LegacySessionOwnershipClosure => {
  if (typeof value !== "object" || value === null) return false
  for (const key of LEGACY_OWNERSHIP_METHODS) {
    if (typeof Reflect.get(value, key) !== "function") return false
  }
  const clearListener = Reflect.get(value, "registerBackgroundClearListener")
  return clearListener === undefined || typeof clearListener === "function"
}

const unwrapRawLegacyOwnership = (candidate: object): object => {
  let current: object = candidate
  const seen = new Set<object>()
  while (!seen.has(current)) {
    seen.add(current)
    const inner: unknown = Reflect.get(current, OWNERSHIP_RAW_LEGACY)
    if (typeof inner === "object" && inner !== null) {
      current = inner
      continue
    }
    break
  }
  return current
}

const buildLegacyOwnershipAdapterImpl = (core: LegacyOwnershipSidecarCore): SessionOwnershipRegistry => {
  const runClear = (
    id: string,
    method: "clear" | "forget",
    orig: (targetId: string) => void,
  ): void => {
    const activeKey = `${method}:${id}`
    if (core.activeMutations.has(activeKey)) return
    const nestedSameId = core.clearingIds.has(id)
    const wasBackground = nestedSameId ? false : core.raw.isBackgroundSubagent(id)
    core.activeMutations.add(activeKey)
    if (!nestedSameId) core.clearingIds.add(id)
    try {
      // Re-entrant same-ID calls still execute the nested original mutation;
      // only the duplicate notice is suppressed (the outer call notifies once).
      orig(id)
    } finally {
      core.activeMutations.delete(activeKey)
      if (!nestedSameId) core.clearingIds.delete(id)
    }
    if (!nestedSameId && wasBackground && !core.raw.isBackgroundSubagent(id)) {
      notifyBackgroundClearListeners(core.listeners, id)
    }
  }
  return {
    allocateTurnAuthority(sessionID, turnId, attemptId) {
      const prior = core.authorities.get(sessionID)
      if (prior !== undefined && prior.state === "active") {
        core.authorities.set(sessionID, endTurnAuthorityState(prior, prior, "superseded"))
      }
      const generation = (core.generations.get(sessionID) ?? 0) + 1
      core.generations.set(sessionID, generation)
      const authority = createTurnAuthority({ sessionID, generation, turnId }, attemptId)
      core.authorities.set(sessionID, authority)
      return authority
    },
    ownsTurnAuthority: (key, attemptId) => ownsTurnAuthorityState(core.authorities.get(key.sessionID), key, attemptId),
    endTurnAuthority(key, reason, attemptId) {
      const current = core.authorities.get(key.sessionID)
      if (current === undefined) return undefined
      const updated = endTurnAuthorityState(current, key, reason, attemptId)
      if (updated !== current) core.authorities.set(key.sessionID, updated)
      return updated
    },
    currentTurnAuthority: (sessionID) => core.authorities.get(sessionID),
    beginTurn: (lease) => {
      if (
        lease.generation !== undefined &&
        !ownsTurnAuthorityState(core.authorities.get(lease.sessionID), {
          sessionID: lease.sessionID,
          generation: lease.generation,
          turnId: lease.turnId,
        })
      ) {
        return
      }
      core.raw.beginTurn(lease)
    },
    endTurn: (sessionID, harness, turnId) => core.raw.endTurn(sessionID, harness, turnId),
    setForegroundSubagent: (parentSessionID, childSessionID, active) =>
      core.raw.setForegroundSubagent(parentSessionID, childSessionID, active),
    setForeignExecuted: (sessionID, childSessionID, active) =>
      core.raw.setForeignExecuted(sessionID, childSessionID, active),
    markBackgroundSubagent: (childSessionID) => core.raw.markBackgroundSubagent(childSessionID),
    isBackgroundSubagent: (childSessionID) => core.raw.isBackgroundSubagent(childSessionID),
    clearBackgroundSubagent: (childSessionID) => runClear(childSessionID, "clear", core.origClearBackground),
    registerBackgroundClearListener: (cb) => registerIdempotentBackgroundClearListener(core.listeners, cb),
    activeStateOf: (sessionID) => core.raw.activeStateOf(sessionID),
    registerEvictionListener: (harness, evict) => core.raw.registerEvictionListener(harness, evict),
    evictOtherDrivers: (sessionID, current) => core.raw.evictOtherDrivers(sessionID, current),
    forgetSession: (sessionID) => {
      const current = core.authorities.get(sessionID)
      if (current !== undefined && current.state === "active") {
        core.authorities.set(sessionID, endTurnAuthorityState(current, current, "cancelled"))
      }
      runClear(sessionID, "forget", core.origForgetSession)
    },
  }
}

const patchRawLegacyClearHooks = (sidecar: LegacyOwnershipSidecar): void => {
  if (sidecar.patched) return
  sidecar.patched = true
  // Intercept unfrozen legacy closures once so pre-ADR-022 runtimes holding the
  // raw object still notify Snapshot-B+ registerBackgroundClearListener holders.
  if (canPatchOwnMethod(sidecar.raw, "clearBackgroundSubagent")) {
    try {
      Reflect.set(sidecar.raw, "clearBackgroundSubagent", (childSessionID: string) => {
        sidecar.impl.clearBackgroundSubagent(childSessionID)
      })
    } catch {
      // Frozen or non-configurable legacy objects fall back to adapter-only notifications.
    }
  }
  if (canPatchOwnMethod(sidecar.raw, "forgetSession")) {
    try {
      Reflect.set(sidecar.raw, "forgetSession", (sessionID: string) => {
        sidecar.impl.forgetSession(sessionID)
      })
    } catch {
      // Frozen or non-configurable legacy objects fall back to adapter-only notifications.
    }
  }
}

declare global {
  var __hmocStewardOwnershipLegacySidecarsV1: WeakMap<object, LegacyOwnershipSidecar> | undefined
}

const ensureLegacySidecarMaps = (sidecar: LegacyOwnershipSidecar): void => {
  if (!(Reflect.get(sidecar, "generations") instanceof Map)) {
    Reflect.set(sidecar, "generations", new Map<string, number>())
  }
  if (!(Reflect.get(sidecar, "authorities") instanceof Map)) {
    Reflect.set(sidecar, "authorities", new Map<string, TurnAuthority>())
  }
}

const createLegacyOwnershipAdapter = (
  raw: object,
  getImpl: () => SessionOwnershipRegistry,
): SessionOwnershipRegistry => {
  const adapter = createOwnershipTrampoline(getImpl)
  Object.defineProperty(adapter, OWNERSHIP_RAW_LEGACY, {
    value: raw,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return adapter
}

export const upgradeLegacyOwnershipRegistry = (existing: object): SessionOwnershipRegistry | undefined => {
  const raw = unwrapRawLegacyOwnership(existing)
  if (!isLegacyOwnershipClosure(raw)) return undefined
  const sidecars = (globalThis.__hmocStewardOwnershipLegacySidecarsV1 ??= new WeakMap())
  let sidecar = sidecars.get(raw)
  if (sidecar === undefined) {
    const core: LegacyOwnershipSidecarCore = {
      raw,
      listeners: new Set(),
      clearingIds: new Set(),
      activeMutations: new Set(),
      generations: new Map(),
      authorities: new Map(),
      origClearBackground: raw.clearBackgroundSubagent.bind(raw),
      origForgetSession: raw.forgetSession.bind(raw),
    }
    sidecar = Object.assign(core, {
      patched: false,
      impl: buildLegacyOwnershipAdapterImpl(core),
    })
    sidecars.set(raw, sidecar)
    installOwnershipAuthorityImpl(sidecar, sidecar.impl)
  } else {
    ensureLegacySidecarMaps(sidecar)
    installOwnershipAuthorityImpl(sidecar, buildLegacyOwnershipAdapterImpl(sidecar))
  }
  patchRawLegacyClearHooks(sidecar)
  if (sidecar.adapter === undefined) {
    sidecar.adapter = createLegacyOwnershipAdapter(raw, () => sidecar.impl)
  } else if (!patchOwnershipAuthorityFacade(sidecar.adapter, () => sidecar.impl)) {
    sidecar.adapter = createLegacyOwnershipAdapter(raw, () => sidecar.impl)
  }
  return sidecar.adapter
}
