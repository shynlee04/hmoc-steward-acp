import type { ArtifactIdentity } from "../../cross-os-platform"
import type { CanonicalHarnessSession, NativeCreationLaunch } from "../provider-types"
import { accountKeyOf, foreignAttachmentKey } from "./runtime-account-maps"
import type { RuntimeSessionBridge } from "./state"

export interface EnginePoolSlot {
  readonly key: string
  readonly cwd: string
  readonly accountKey: string
  readonly accountId: string | undefined
  session: CanonicalHarnessSession | undefined
  sessionStarting: Promise<CanonicalHarnessSession> | undefined
  sessionBridge: RuntimeSessionBridge | undefined
  sessionPinnedArtifact: ArtifactIdentity | undefined
  readonly attached: Set<string>
  boundAuthEpoch: number
  boundEnvironmentEpoch: number
  pendingAuthRecycle: boolean
}

export interface EvictSlotHooks {
  readonly knownAuthEpoch: number
  readonly environmentEpoch?: number
  readonly onBeforeClose: (slot: EnginePoolSlot, foreignIds: readonly string[], noLiveSlotsRemaining: boolean) => Promise<void>
  readonly onCloseError: (error: unknown) => void
}

export interface CloseAllHooks {
  readonly onCloseError: (error: unknown) => void
}

export interface WorkspaceEnginePool {
  readonly cwd: string
  slotFor(accountId: string | undefined): EnginePoolSlot
  peekSlot(accountId: string | undefined): EnginePoolSlot | undefined
  slotForSession(session: object | undefined): EnginePoolSlot | undefined
  slotForForeign(foreignSessionID: string, accountId?: string): EnginePoolSlot | undefined
  allSlots(): readonly EnginePoolSlot[]
  liveSlots(): readonly EnginePoolSlot[]
  currentSlot(): EnginePoolSlot | undefined
  focusSlot(slot: EnginePoolSlot): void
  attachForeign(slot: EnginePoolSlot, foreignSessionID: string): void
  detachForeign(foreignSessionID: string, accountId?: string): void
  replaceSharedAttached(next: Set<string>): void
  registerSession(input: {
    readonly slot: EnginePoolSlot
    readonly session: CanonicalHarnessSession
    readonly bridge: RuntimeSessionBridge
    readonly pinnedArtifact: ArtifactIdentity | undefined
    readonly boundAuthEpoch: number
    readonly boundEnvironmentEpoch?: number
    readonly pendingAuthRecycle: boolean
  }): void
  setStarting(
    slot: EnginePoolSlot,
    promise: Promise<CanonicalHarnessSession> | undefined,
    launch?: { readonly identity?: ArtifactIdentity; readonly package?: string },
  ): void
  startingMatches(slot: EnginePoolSlot, launch: NativeCreationLaunch | undefined, sameIdentity: (a: ArtifactIdentity | undefined, b: ArtifactIdentity | undefined) => boolean): boolean
  markAllStaleForAuthEpoch(knownAuthEpoch: number): void
  markAllStaleForEnvironmentEpoch(environmentEpoch: number): void
  markAccountPendingRecycle(accountId: string | undefined): void
  unbindHost(hostSessionId: string, foreignSessionID?: string, accountId?: string): void
  rebindHost(fromHostSessionId: string, toHostSessionId: string): void
  evictSlot(slot: EnginePoolSlot, hooks: EvictSlotHooks): Promise<void>
  closeAll(hooks: CloseAllHooks): Promise<void>
  currentSession(): CanonicalHarnessSession | undefined
  setCurrentSession(session: CanonicalHarnessSession | undefined): void
  currentStarting(): Promise<CanonicalHarnessSession> | undefined
  setCurrentStarting(promise: Promise<CanonicalHarnessSession> | undefined): void
  currentBridge(): RuntimeSessionBridge | undefined
  setCurrentBridge(bridge: RuntimeSessionBridge | undefined): void
  currentPinnedArtifact(): ArtifactIdentity | undefined
  setCurrentPinnedArtifact(artifact: ArtifactIdentity | undefined): void
  currentBoundAccountId(): string | undefined
  setCurrentBoundAccountId(accountId: string | undefined): void
  currentBoundAuthEpoch(): number
  setCurrentBoundAuthEpoch(epoch: number): void
  currentPendingAuthRecycle(): boolean
  setCurrentPendingAuthRecycle(pending: boolean): void
}

const slotKeyOf = (cwd: string, accountId: string | undefined): string =>
  `${cwd}\0${accountKeyOf(accountId)}`

export const createWorkspaceEnginePool = (
  cwd: string,
  sharedAttached: Set<string>,
): WorkspaceEnginePool => {
  const slots = new Map<string, EnginePoolSlot>()
  const sessionToSlot = new WeakMap<object, EnginePoolSlot>()
  const foreignToSlot = new Map<string, EnginePoolSlot>()
  const startingIdentities = new WeakMap<Promise<CanonicalHarnessSession>, { readonly identity?: ArtifactIdentity; readonly package?: string } | undefined>()
  let focused: EnginePoolSlot | undefined
  let attachedRef = sharedAttached
  let lastClearedAuthEpoch = 0
  let closed = false

  const createSlot = (accountId: string | undefined): EnginePoolSlot => {
    const accountKey = accountKeyOf(accountId)
    const key = slotKeyOf(cwd, accountId)
    const slot: EnginePoolSlot = {
      key,
      cwd,
      accountKey,
      accountId,
      session: undefined,
      sessionStarting: undefined,
      sessionBridge: undefined,
      sessionPinnedArtifact: undefined,
      attached: new Set<string>(),
      boundAuthEpoch: 0,
      boundEnvironmentEpoch: 0,
      pendingAuthRecycle: false,
    }
    slots.set(key, slot)
    return slot
  }

  const slotFor = (accountId: string | undefined): EnginePoolSlot =>
    slots.get(slotKeyOf(cwd, accountId)) ?? createSlot(accountId)

  const peekSlot = (accountId: string | undefined): EnginePoolSlot | undefined =>
    slots.get(slotKeyOf(cwd, accountId))

  const liveSlots = (): readonly EnginePoolSlot[] =>
    [...slots.values()].filter((slot) => slot.session !== undefined || slot.sessionStarting !== undefined)

  const currentSlot = (): EnginePoolSlot | undefined => {
    if (focused !== undefined && (focused.session !== undefined || focused.sessionStarting !== undefined)) {
      return focused
    }
    const live = liveSlots()
    if (live.length > 0) return live[live.length - 1]
    return focused
  }

  const ensureFocusedSlot = (): EnginePoolSlot => {
    const existing = currentSlot()
    if (existing !== undefined) {
      focused = existing
      return existing
    }
    const created = slotFor(undefined)
    focused = created
    return created
  }

  const slotForSession = (session: object | undefined): EnginePoolSlot | undefined => {
    if (session === undefined) return undefined
    const direct = sessionToSlot.get(session)
    if (direct !== undefined) return direct
    for (const slot of slots.values()) {
      if (slot.session === session) return slot
    }
    return undefined
  }

  const slotForForeign = (foreignSessionID: string, accountId?: string): EnginePoolSlot | undefined => {
    if (accountId !== undefined) {
      const ak = accountKeyOf(accountId)
      const direct = foreignToSlot.get(foreignAttachmentKey(ak, foreignSessionID))
      if (direct !== undefined) return direct
      const acctSlot = slots.get(`${cwd}\0${ak}`)
      if (acctSlot !== undefined && acctSlot.attached.has(foreignSessionID)) return acctSlot
      return undefined
    }
    const cur = currentSlot()
    if (cur !== undefined) {
      const curDirect = foreignToSlot.get(foreignAttachmentKey(cur.accountKey, foreignSessionID))
      if (curDirect !== undefined) return curDirect
      if (cur.attached.has(foreignSessionID)) return cur
    }
    for (const slot of slots.values()) {
      const direct = foreignToSlot.get(foreignAttachmentKey(slot.accountKey, foreignSessionID))
      if (direct !== undefined) return direct
      if (slot.attached.has(foreignSessionID)) return slot
    }
    if (attachedRef.has(foreignSessionID)) return cur
    return undefined
  }

  const attachForeign = (slot: EnginePoolSlot, foreignSessionID: string): void => {
    // One owner per (accountKey, foreignSessionID): detach only any prior slot
    // sharing this slot's accountKey so two distinct accountKey slots may hold
    // identical foreign session IDs concurrently without clobbering each other.
    const key = foreignAttachmentKey(slot.accountKey, foreignSessionID)
    const prior = foreignToSlot.get(key)
    if (prior !== undefined && prior !== slot) prior.attached.delete(foreignSessionID)
    slot.attached.add(foreignSessionID)
    attachedRef.add(foreignSessionID)
    foreignToSlot.set(key, slot)
  }

  const stillAttachedElsewhere = (foreignSessionID: string): boolean => {
    for (const slot of slots.values()) {
      if (slot.attached.has(foreignSessionID)) return true
    }
    return false
  }

  const detachForeign = (foreignSessionID: string, accountId?: string): void => {
    if (accountId !== undefined) {
      const ak = accountKeyOf(accountId)
      const key = foreignAttachmentKey(ak, foreignSessionID)
      const owner = foreignToSlot.get(key) ?? slots.get(`${cwd}\0${ak}`)
      owner?.attached.delete(foreignSessionID)
      foreignToSlot.delete(key)
      if (!stillAttachedElsewhere(foreignSessionID)) attachedRef.delete(foreignSessionID)
      return
    }
    for (const slot of slots.values()) {
      slot.attached.delete(foreignSessionID)
      foreignToSlot.delete(foreignAttachmentKey(slot.accountKey, foreignSessionID))
    }
    attachedRef.delete(foreignSessionID)
  }

  const replaceSharedAttached = (next: Set<string>): void => {
    attachedRef = next
    const retained = new Set<string>()
    for (const slot of slots.values()) {
      for (const fid of [...slot.attached]) {
        if (next.has(fid)) {
          retained.add(fid)
          foreignToSlot.set(foreignAttachmentKey(slot.accountKey, fid), slot)
        } else {
          slot.attached.delete(fid)
          foreignToSlot.delete(foreignAttachmentKey(slot.accountKey, fid))
        }
      }
    }
    const target = currentSlot()
    if (target !== undefined) {
      for (const fid of next) {
        if (!retained.has(fid)) {
          target.attached.add(fid)
          foreignToSlot.set(foreignAttachmentKey(target.accountKey, fid), target)
        }
      }
    }
  }

  const registerSession: WorkspaceEnginePool["registerSession"] = ({
    slot, session, bridge, pinnedArtifact, boundAuthEpoch, boundEnvironmentEpoch, pendingAuthRecycle,
  }) => {
    if (closed) {
      void session.close().catch(() => {})
      throw new Error("native delegation owner is closing")
    }
    slot.session = session
    slot.sessionBridge = bridge
    slot.sessionPinnedArtifact = pinnedArtifact
    slot.boundAuthEpoch = boundAuthEpoch
    if (boundEnvironmentEpoch !== undefined) slot.boundEnvironmentEpoch = boundEnvironmentEpoch
    slot.pendingAuthRecycle = pendingAuthRecycle
    for (const fid of [...slot.attached]) detachForeign(fid, slot.accountKey)
    sessionToSlot.set(session, slot)
    focused = slot
  }

  const setStarting: WorkspaceEnginePool["setStarting"] = (slot, promise, launch) => {
    if (closed && promise !== undefined) {
      void promise.then((session) => session.close().catch(() => {}), () => {})
      return
    }
    slot.sessionStarting = promise
    if (promise !== undefined) {
      startingIdentities.set(promise, launch)
      focused = slot
    }
  }

  const startingMatches: WorkspaceEnginePool["startingMatches"] = (slot, launch, sameIdentity) => {
    if (slot.sessionStarting === undefined) return false
    const starting = startingIdentities.get(slot.sessionStarting)
    // Two variants behind one runner share the runner digest; only the
    // package separates their starting engines.
    if ((starting?.package ?? null) !== (launch?.package ?? null)) return false
    if (launch?.identity !== undefined) return sameIdentity(starting?.identity, launch.identity)
    return starting?.identity === undefined
  }

  const markAllStaleForAuthEpoch = (knownAuthEpoch: number): void => {
    for (const slot of slots.values()) {
      if (slot.session !== undefined && slot.boundAuthEpoch < knownAuthEpoch) {
        slot.pendingAuthRecycle = true
      }
    }
  }

  const markAllStaleForEnvironmentEpoch = (environmentEpoch: number): void => {
    for (const slot of slots.values()) {
      if (slot.session !== undefined && slot.boundEnvironmentEpoch < environmentEpoch) {
        slot.pendingAuthRecycle = true
      }
    }
  }

  const markAccountPendingRecycle = (accountId: string | undefined): void => {
    const slot = peekSlot(accountId)
    if (slot !== undefined && slot.session !== undefined) {
      slot.pendingAuthRecycle = true
    }
  }

  const unbindHost = (hostSessionId: string, foreignSessionID?: string, accountId?: string): void => {
    if (foreignSessionID !== undefined) {
      const owner = slotForForeign(foreignSessionID, accountId)
      if (owner?.sessionBridge !== undefined) {
        owner.sessionBridge.unbind(hostSessionId, foreignSessionID)
        return
      }
    }
    for (const slot of slots.values()) {
      slot.sessionBridge?.unbind(hostSessionId, foreignSessionID)
    }
  }

  const rebindHost = (fromHostSessionId: string, toHostSessionId: string): void => {
    for (const slot of slots.values()) {
      slot.sessionBridge?.rebind(fromHostSessionId, toHostSessionId)
    }
  }

  const evictSlot = async (slot: EnginePoolSlot, hooks: EvictSlotHooks): Promise<void> => {
    const stale = slot.session
    const foreignIds = [...slot.attached]
    slot.pendingAuthRecycle = false
    slot.session = undefined
    slot.sessionStarting = undefined
    slot.sessionBridge = undefined
    slot.sessionPinnedArtifact = undefined
    for (const fid of foreignIds) detachForeign(fid, slot.accountKey)
    slot.boundAuthEpoch = hooks.knownAuthEpoch
    if (hooks.environmentEpoch !== undefined) slot.boundEnvironmentEpoch = hooks.environmentEpoch
    const remainingLive = liveSlots().length
    const noLiveSlotsRemaining = remainingLive === 0
    if (noLiveSlotsRemaining) {
      lastClearedAuthEpoch = hooks.knownAuthEpoch
      focused = undefined
      for (const fid of [...attachedRef]) detachForeign(fid)
    } else if (focused === slot) {
      focused = liveSlots().at(-1)
    }
    await hooks.onBeforeClose(slot, foreignIds, noLiveSlotsRemaining)
    if (stale !== undefined) {
      await stale.close().catch(hooks.onCloseError)
    }
  }

  const closeAll = async (hooks: CloseAllHooks): Promise<void> => {
    closed = true
    const sessionsToClose: CanonicalHarnessSession[] = []
    const inFlightStarts: Promise<CanonicalHarnessSession>[] = []
    for (const slot of slots.values()) {
      if (slot.session !== undefined) sessionsToClose.push(slot.session)
      if (slot.sessionStarting !== undefined) inFlightStarts.push(slot.sessionStarting)
      slot.session = undefined
      slot.sessionStarting = undefined
      slot.sessionBridge = undefined
      slot.sessionPinnedArtifact = undefined
      slot.pendingAuthRecycle = false
      slot.attached.clear()
    }
    foreignToSlot.clear()
    attachedRef.clear()
    focused = undefined
    for (const starting of inFlightStarts) {
      void starting.then((session) => session.close().catch(hooks.onCloseError), () => {})
    }
    await Promise.all(
      sessionsToClose.map((session) => session.close().catch(hooks.onCloseError)),
    )
  }

  return {
    cwd,
    slotFor,
    peekSlot,
    slotForSession,
    slotForForeign,
    allSlots: () => [...slots.values()],
    liveSlots,
    currentSlot,
    focusSlot: (slot) => { focused = slot },
    attachForeign,
    detachForeign,
    replaceSharedAttached,
    registerSession,
    setStarting,
    startingMatches,
    markAllStaleForAuthEpoch,
    markAllStaleForEnvironmentEpoch,
    markAccountPendingRecycle,
    unbindHost,
    rebindHost,
    evictSlot,
    closeAll,
    currentSession: () => currentSlot()?.session,
    setCurrentSession: (session) => {
      if (session === undefined) {
        const cur = currentSlot()
        if (cur !== undefined) cur.session = undefined
        return
      }
      const cur = ensureFocusedSlot()
      cur.session = session
      sessionToSlot.set(session, cur)
    },
    currentStarting: () => currentSlot()?.sessionStarting,
    setCurrentStarting: (promise) => {
      if (promise === undefined) {
        const cur = currentSlot()
        if (cur !== undefined) cur.sessionStarting = undefined
        return
      }
      const cur = ensureFocusedSlot()
      cur.sessionStarting = promise
    },
    currentBridge: () => currentSlot()?.sessionBridge,
    setCurrentBridge: (bridge) => {
      if (bridge === undefined) {
        const cur = currentSlot()
        if (cur !== undefined) cur.sessionBridge = undefined
        return
      }
      ensureFocusedSlot().sessionBridge = bridge
    },
    currentPinnedArtifact: () => currentSlot()?.sessionPinnedArtifact,
    setCurrentPinnedArtifact: (artifact) => {
      const cur = currentSlot()
      if (cur !== undefined) cur.sessionPinnedArtifact = artifact
      else if (artifact !== undefined) ensureFocusedSlot().sessionPinnedArtifact = artifact
    },
    currentBoundAccountId: () => currentSlot()?.accountId,
    setCurrentBoundAccountId: (accountId) => {
      const cur = currentSlot()
      if (cur === undefined) {
        if (accountId !== undefined) focused = slotFor(accountId)
        return
      }
      if (cur.accountId === accountId) return
      const target = slotFor(accountId)
      if (cur.session !== undefined && target.session === undefined) {
        target.session = cur.session
        target.sessionStarting = cur.sessionStarting
        target.sessionBridge = cur.sessionBridge
        target.sessionPinnedArtifact = cur.sessionPinnedArtifact
        target.boundAuthEpoch = cur.boundAuthEpoch
        target.boundEnvironmentEpoch = cur.boundEnvironmentEpoch
        target.pendingAuthRecycle = cur.pendingAuthRecycle
        for (const fid of [...cur.attached]) {
          cur.attached.delete(fid)
          foreignToSlot.delete(foreignAttachmentKey(cur.accountKey, fid))
          target.attached.add(fid)
          foreignToSlot.set(foreignAttachmentKey(target.accountKey, fid), target)
        }
        sessionToSlot.set(target.session, target)
        cur.session = undefined
        cur.sessionStarting = undefined
        cur.sessionBridge = undefined
        cur.sessionPinnedArtifact = undefined
        cur.pendingAuthRecycle = false
      }
      focused = target
    },
    currentBoundAuthEpoch: () => currentSlot()?.boundAuthEpoch ?? lastClearedAuthEpoch,
    setCurrentBoundAuthEpoch: (epoch) => {
      ensureFocusedSlot().boundAuthEpoch = epoch
    },
    currentPendingAuthRecycle: () => currentSlot()?.pendingAuthRecycle ?? false,
    setCurrentPendingAuthRecycle: (pending) => {
      const cur = currentSlot()
      if (cur !== undefined) cur.pendingAuthRecycle = pending
      else if (pending) ensureFocusedSlot().pendingAuthRecycle = pending
    },
  }
}
