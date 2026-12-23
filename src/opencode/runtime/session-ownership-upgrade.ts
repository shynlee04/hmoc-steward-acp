import type { SessionOwnershipRegistry } from "./session-ownership"

const OWNERSHIP_RAW_LEGACY = Symbol.for("hmoc.steward.ownership.rawLegacy")

type LegacySessionOwnershipClosure = Omit<SessionOwnershipRegistry, "registerBackgroundClearListener"> & {
  registerBackgroundClearListener?: SessionOwnershipRegistry["registerBackgroundClearListener"]
}

interface LegacyOwnershipSidecarCore {
  readonly raw: LegacySessionOwnershipClosure
  readonly listeners: Set<(childSessionID: string) => void>
  readonly clearingIds: Set<string>
  readonly activeMutations: Set<string>
  readonly origClearBackground: (childSessionID: string) => void
  readonly origForgetSession: (sessionID: string) => void
}

interface LegacyOwnershipSidecar extends LegacyOwnershipSidecarCore {
  patched: boolean
  adapter?: SessionOwnershipRegistry
  impl: SessionOwnershipRegistry
}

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

const canPatchOwnMethod = (target: object, key: string): boolean => {
  const desc = Object.getOwnPropertyDescriptor(target, key)
  if (desc === undefined) return Object.isExtensible(target)
  if (desc.configurable) return true
  return desc.writable === true && "value" in desc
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
    beginTurn: (lease) => core.raw.beginTurn(lease),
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
    forgetSession: (sessionID) => runClear(sessionID, "forget", core.origForgetSession),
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
      origClearBackground: raw.clearBackgroundSubagent.bind(raw),
      origForgetSession: raw.forgetSession.bind(raw),
    }
    sidecar = Object.assign(core, {
      patched: false,
      impl: buildLegacyOwnershipAdapterImpl(core),
    })
    sidecars.set(raw, sidecar)
  } else {
    sidecar.impl = buildLegacyOwnershipAdapterImpl(sidecar)
  }
  patchRawLegacyClearHooks(sidecar)
  if (sidecar.adapter === undefined) {
    const adapter = createOwnershipTrampoline(() => sidecar.impl)
    Object.defineProperty(adapter, OWNERSHIP_RAW_LEGACY, {
      value: raw,
      enumerable: false,
      configurable: false,
      writable: false,
    })
    sidecar.adapter = adapter
  }
  return sidecar.adapter
}
