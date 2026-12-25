import type { NativePermissionRule } from "../../core/permission-policy"
import { isNonUserPermissionReplyOrigin } from "../host-permission"
import type { NativeLiveTurn } from "../native-fs"
import type { ForeignSubagentChildSessionRegistration } from "../native-subagent-children"
import type { ChildRouteLifetime, HostPermissionReply } from "../provider-types"
import {
  awaitChildBootstrapReady,
  childRouteIdentityMatches,
  resolveVerifiedSubagentScope,
  type ChildRouteDetachIdentity,
} from "./child-route-lifetime"
import { journal } from "./journal"
import { settleIdle } from "./lifecycle"
import { driverCloseDetail, turnCancelledDetail } from "./permission-outcomes"
import { settleRequest } from "./permission-requests"
import { readFreshRoleScope } from "./permissions-fs"
import { AccountPartitionedMap, accountKeyOf, foreignAttachmentKey, mapDelete, mapGet, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export { resolveVerifiedSubagentScope }

const MAX_SUBAGENT_GRACE_WAITERS = 64
const DEFAULT_SUBAGENT_GRACE_MS = 1_500
const DEFAULT_BOOTSTRAP_WAIT_MS = 5_000

export interface SubagentPermissionRoute extends ForeignSubagentChildSessionRegistration {
  readonly subagentSessionId: string
  readonly accountId?: string
  readonly scoped?: boolean
}

export interface LiveChildFsRoute {
  readonly foreignSessionId: string
  readonly parentForeignSessionId: string
  readonly accountId?: string
  readonly scoped?: boolean
  readonly liveTurn: NativeLiveTurn
}

interface SubagentTargetBase {
  readonly subagentSessionId: string
  readonly parentForeignSessionId: string
  readonly parentNativeSessionId: string
  readonly targetSessionID: string
  readonly route: SubagentPermissionRoute
  readonly releaseAsk: () => void
}

export type ResolvedPermissionTarget =
  | { readonly kind: "direct"; readonly foreignSessionID: string; readonly targetSessionID: string; readonly parentForeignSessionId: string; readonly parentNativeSessionId: string }
  | ({ readonly kind: "subagent" } & SubagentTargetBase)
  | ({ readonly kind: "subagent-fallback" } & SubagentTargetBase)
  | { readonly kind: "orphan" }
  | { readonly kind: "cancelled"; readonly reason: "driver-close" | "turn-cancelled" }

export type SubagentPermissionTarget = Extract<ResolvedPermissionTarget, { readonly kind: "subagent" | "subagent-fallback" }>

type GraceOutcome =
  | { readonly kind: "route"; readonly route: SubagentPermissionRoute }
  | { readonly kind: "timeout" }
  | { readonly kind: "cancelled"; readonly reason: "driver-close" | "turn-cancelled" }

interface GraceWaiter { readonly resolve: (outcome: GraceOutcome) => void; readonly timer: ReturnType<typeof setTimeout> }

export interface PermissionRouter {
  readonly registerChildSession: (subagentSessionId: string, registration: ForeignSubagentChildSessionRegistration, accountId?: string, scoped?: boolean) => void
  readonly unregisterChildSession: (subagentSessionId: string, parentForeignSessionId?: string, accountId?: string, scoped?: boolean) => void
  readonly abortParentSubagents: (parentForeignSessionId: string, accountId?: string, scoped?: boolean) => void
  readonly abortByNativeSession: (sessionID: string) => void
  readonly resolveTarget: (requestSessionId: string, accountId?: string, scoped?: boolean) => Promise<ResolvedPermissionTarget>
  readonly isRouteActive: (subagentSessionId: string, accountId?: string, scoped?: boolean) => boolean
  readonly childRouteFor: (subagentSessionId: string, accountId?: string, scoped?: boolean) => SubagentPermissionRoute | undefined
  readonly promoteChildRouteToDetached: (identity: ChildRouteDetachIdentity, accountId?: string, scoped?: boolean) => boolean
  readonly resolveChildEffectScope: (
    subagentSessionId: string,
    accountId?: string,
    scoped?: boolean,
  ) => Promise<{ readonly kind: "ok"; readonly rules: readonly NativePermissionRule[] } | { readonly kind: "unknown"; readonly reason: string }>
  readonly routeLifetimeOf: (subagentSessionId: string, accountId?: string, scoped?: boolean) => ChildRouteLifetime | undefined
  readonly resolveChildFsTurnByForeign: (subagentSessionId: string, accountId?: string, scoped?: boolean) => NativeLiveTurn | undefined
  readonly resolveChildFsRouteByNative: (nativeSessionId: string) => LiveChildFsRoute | undefined
  readonly hasPending: () => boolean
  readonly disposeAll: () => void
}

export const createPermissionRouter = (runtime: ProviderRuntime): PermissionRouter => {
  const routes = new AccountPartitionedMap<SubagentPermissionRoute>()
  const routeLaunchSeq = new Map<string, number>()
  const graceWaiters = new Map<string, Set<GraceWaiter>>()
  const activeSubagentAsks = new Set<symbol>()
  let totalGraceWaiters = 0
  let pendingBootstrapWaits = 0
  let disposed = false
  const graceKey = (sessionId: string, accountId?: string, scoped = accountId !== undefined): string =>
    scoped ? foreignAttachmentKey(accountKeyOf(accountId), sessionId) : sessionId

  const liveFsTurnForRoute = (route: SubagentPermissionRoute): NativeLiveTurn | undefined => {
    if (disposed || runtime.closeStarted || route.abortController.signal.aborted) return undefined
    if (runtime.deletedSessions.has(route.childSessionID) || runtime.deletedSessions.has(route.parentNativeSessionId)) return undefined
    if (route.resolveFsLiveTurn !== undefined) {
      const childTurn = route.resolveFsLiveTurn()
      return childTurn !== undefined && !childTurn.signal?.aborted && !runtime.deletedSessions.has(childTurn.nativeSessionID) ? childTurn : undefined
    }
    if (route.routeLifetime === "independent-detached") return undefined
    const parentTurn = mapGet(runtime.activeForeignTurns, route.parentForeignSessionId, route.accountId, route.scoped)
    return parentTurn !== undefined && !parentTurn.signal?.aborted && !runtime.deletedSessions.has(parentTurn.nativeSessionID) ? parentTurn : undefined
  }

  const trackActiveSubagentAsk = (): (() => void) => {
    const token = Symbol("subagent-ask")
    activeSubagentAsks.add(token)
    let released = false
    return () => {
      if (released) return
      released = true
      if (activeSubagentAsks.delete(token)) settleIdle(runtime)
    }
  }

  const removeGraceWaiter = (sessionId: string, waiter: GraceWaiter): boolean => {
    const set = graceWaiters.get(sessionId)
    if (set === undefined || !set.delete(waiter)) return false
    clearTimeout(waiter.timer)
    totalGraceWaiters = Math.max(0, totalGraceWaiters - 1)
    if (set.size === 0) graceWaiters.delete(sessionId)
    return true
  }

  const settleGraceFor = (sessionId: string, outcome: GraceOutcome): void => {
    const set = graceWaiters.get(sessionId)
    if (set === undefined) return
    graceWaiters.delete(sessionId)
    totalGraceWaiters = Math.max(0, totalGraceWaiters - set.size)
    for (const waiter of set) {
      clearTimeout(waiter.timer)
      waiter.resolve(outcome)
    }
  }

  const cancelPendingForSubagent = (route: SubagentPermissionRoute, reason: "driver-close" | "turn-cancelled"): void => {
    for (const [key, pending] of [...runtime.pendingByRequest.entries()]) {
      const sameAccount = route.scoped && pending.scoped
        ? accountKeyOf(pending.accountId) === accountKeyOf(route.accountId)
        : pending.accountId === route.accountId
      if (!sameAccount) continue
      const matchesRoute = pending.foreignSessionID === route.subagentSessionId || (pending.isSubagent === true && pending.childSessionID === route.childSessionID)
      if (!matchesRoute) continue
      const detail = reason === "driver-close" ? driverCloseDetail(runtime, pending.toolCall) : turnCancelledDetail(runtime, pending.toolCall)
      settleRequest(runtime, key, "reject", detail)
    }
  }

  const waitForGrace = (sessionId: string, graceMs: number): Promise<GraceOutcome> => {
    if (disposed || runtime.closeStarted) return Promise.resolve({ kind: "cancelled", reason: "driver-close" })
    if (totalGraceWaiters >= MAX_SUBAGENT_GRACE_WAITERS) {
      journal(runtime, { event: "subagent-grace-cap-exceeded", foreignSession: sessionId, limit: MAX_SUBAGENT_GRACE_WAITERS })
      return Promise.resolve({ kind: "timeout" })
    }
    return new Promise<GraceOutcome>((resolve) => {
      let waiter!: GraceWaiter
      const timer = setTimeout(() => {
        if (removeGraceWaiter(sessionId, waiter)) { resolve({ kind: "timeout" }); settleIdle(runtime) }
      }, graceMs)
      waiter = { resolve, timer }
      let set = graceWaiters.get(sessionId)
      if (set === undefined) graceWaiters.set(sessionId, set = new Set())
      set.add(waiter)
      totalGraceWaiters += 1
    })
  }

  const abortMatchingRoutes = (
    match: (entryKey: string | undefined, route: SubagentPermissionRoute) => boolean,
    abortMessage: string,
    reason: "driver-close" | "turn-cancelled",
  ): void => {
    for (const [entryKey, subId, route] of routes.scopedEntries()) {
      if (!match(entryKey, route)) continue
      mapDelete(routes, subId, entryKey, entryKey !== undefined)
      mapDelete(runtime.subagentSessionToParent, subId, entryKey, entryKey !== undefined)
      if (!route.abortController.signal.aborted) route.abortController.abort(new Error(abortMessage))
      cancelPendingForSubagent(route, reason)
      settleGraceFor(graceKey(subId, entryKey, entryKey !== undefined), { kind: "cancelled", reason })
    }
    settleIdle(runtime)
  }

  const canWaitForSubagentGrace = (): boolean =>
    runtime.options.foreignChildren !== undefined || runtime.subagentsByForeign.size > 0 || runtime.options.subagentAskGraceMs !== undefined

  return {
    registerChildSession: (subagentSessionId, registration, accountId, scoped = accountId !== undefined) => {
      if (disposed || runtime.closeStarted) {
        if (!registration.abortController.signal.aborted) registration.abortController.abort(new Error("native delegation owner is closing"))
        return
      }
      const seqBase = registration.launchId ?? registration.agentId
      const seqKey = JSON.stringify([accountKeyOf(accountId), registration.parentForeignSessionId, seqBase])
      const seen = (routeLaunchSeq.get(seqKey) ?? 0) + 1
      routeLaunchSeq.set(seqKey, seen)
      const launchId = seen === 1 ? seqBase : `${seqBase}#${seen}`
      const route: SubagentPermissionRoute = {
        subagentSessionId, ...registration, launchId,
        ...(accountId === undefined ? {} : { accountId }),
        ...(scoped ? { scoped: true } : {}),
      }
      mapSet(routes, subagentSessionId, route, accountId, scoped)
      mapSet(runtime.subagentSessionToParent, subagentSessionId, { parentForeignSessionId: registration.parentForeignSessionId, agentId: registration.agentId, launchId }, accountId, scoped)
      settleGraceFor(graceKey(subagentSessionId, accountId, scoped), { kind: "route", route })
    },

    unregisterChildSession: (subagentSessionId, parentForeignSessionId, accountId, scoped = accountId !== undefined) => {
      const route = mapGet(routes, subagentSessionId, accountId, scoped)
      if (route !== undefined && parentForeignSessionId !== undefined && route.parentForeignSessionId !== parentForeignSessionId) return
      const reason = runtime.closeStarted ? "driver-close" : "turn-cancelled"
      if (route !== undefined) {
        mapDelete(routes, subagentSessionId, accountId, scoped)
        if (!route.abortController.signal.aborted) route.abortController.abort(new Error("foreign subagent session ended"))
        cancelPendingForSubagent(route, reason)
      }
      if (parentForeignSessionId === undefined || mapGet(runtime.subagentSessionToParent, subagentSessionId, accountId, scoped)?.parentForeignSessionId === parentForeignSessionId) {
        mapDelete(runtime.subagentSessionToParent, subagentSessionId, accountId, scoped)
      }
      settleGraceFor(graceKey(subagentSessionId, accountId, scoped), { kind: "cancelled", reason })
      settleIdle(runtime)
    },

    abortParentSubagents: (parentForeignSessionId, accountId, scoped = accountId !== undefined) => {
      const targetKey = scoped ? accountKeyOf(accountId) : undefined
      abortMatchingRoutes(
        (entryKey, route) =>
          route.parentForeignSessionId === parentForeignSessionId &&
          route.routeLifetime !== "independent-detached" &&
          (!scoped || entryKey === undefined || entryKey === targetKey),
        "parent foreign turn aborted",
        runtime.closeStarted ? "driver-close" : "turn-cancelled",
      )
    },

    abortByNativeSession: (sessionID) => {
      abortMatchingRoutes(
        (_entryKey, route) => route.parentNativeSessionId === sessionID || route.childSessionID === sessionID,
        "session forgotten",
        "turn-cancelled",
      )
    },

    resolveTarget: async (requestSessionId, accountId, scoped = accountId !== undefined) => {
      const directChild = mapGet(runtime.foreignToChild, requestSessionId, accountId, scoped)
      if (directChild !== undefined) {
        if (disposed || runtime.closeStarted) {
          return { kind: "cancelled", reason: "driver-close" }
        }
        return {
          kind: "direct",
          foreignSessionID: requestSessionId,
          targetSessionID: directChild,
          parentForeignSessionId: requestSessionId,
          parentNativeSessionId: directChild,
        }
      }
      let route = mapGet(routes, requestSessionId, accountId, scoped)
      if (route === undefined) {
        if (disposed || runtime.closeStarted) return { kind: "orphan" }
        if (!canWaitForSubagentGrace()) return { kind: "orphan" }
        const graceMs = runtime.options.subagentAskGraceMs ?? DEFAULT_SUBAGENT_GRACE_MS
        if (graceMs <= 0) return { kind: "orphan" }
        const waited = await waitForGrace(graceKey(requestSessionId, accountId, scoped), graceMs)
        if (waited.kind === "cancelled") {
          return { kind: "cancelled", reason: waited.reason }
        }
        if (waited.kind === "timeout") {
          return { kind: "orphan" }
        }
        route = waited.route
      }
      if (disposed || runtime.closeStarted) {
        return { kind: "cancelled", reason: "driver-close" }
      }
      if (route.abortController.signal.aborted) {
        return { kind: "cancelled", reason: "turn-cancelled" }
      }
      const waitMs = runtime.options.subagentBootstrapWaitMs ?? DEFAULT_BOOTSTRAP_WAIT_MS
      pendingBootstrapWaits += 1
      let bootstrap: Awaited<ReturnType<typeof awaitChildBootstrapReady>>
      let releaseAsk: (() => void) | undefined
      try {
        bootstrap = await awaitChildBootstrapReady(route, waitMs, () => disposed || runtime.closeStarted)
        if (bootstrap.settled !== "cancelled") {
          // Acquire the active-ask token BEFORE `finally` decrements `pendingBootstrapWaits`
          // so `hasPending()` never flickers false across the microtask handoff.
          releaseAsk = trackActiveSubagentAsk()
        }
      } finally {
        pendingBootstrapWaits = Math.max(0, pendingBootstrapWaits - 1)
        settleIdle(runtime)
      }
      if (bootstrap.settled === "cancelled" || releaseAsk === undefined) {
        return { kind: "cancelled", reason: bootstrap.settled === "cancelled" ? bootstrap.reason : "driver-close" }
      }
      const subagentBase = {
        subagentSessionId: requestSessionId,
        parentForeignSessionId: route.parentForeignSessionId,
        parentNativeSessionId: route.parentNativeSessionId,
        route,
        releaseAsk,
      }
      return bootstrap.settled === "ready"
        ? { kind: "subagent", ...subagentBase, targetSessionID: route.childSessionID }
        : { kind: "subagent-fallback", ...subagentBase, targetSessionID: route.parentNativeSessionId }
    },

    isRouteActive: (subagentSessionId, accountId, scoped = accountId !== undefined) => {
      if (disposed || runtime.closeStarted) return false
      const route = mapGet(routes, subagentSessionId, accountId, scoped)
      return route !== undefined && !route.abortController.signal.aborted
    },

    childRouteFor: (subagentSessionId, accountId, scoped = accountId !== undefined) => {
      if (disposed || runtime.closeStarted) return undefined
      const route = mapGet(routes, subagentSessionId, accountId, scoped)
      return route !== undefined && !route.abortController.signal.aborted ? route : undefined
    },

    promoteChildRouteToDetached: (identity, accountId, scoped = accountId !== undefined) => {
      if (disposed || runtime.closeStarted) return false
      const route = mapGet(routes, identity.subagentSessionId, accountId, scoped)
      if (route === undefined || route.abortController.signal.aborted) return false
      if (!childRouteIdentityMatches(route, identity)) return false
      if (route.routeLifetime === "independent-detached") return true
      mapSet(routes, identity.subagentSessionId, { ...route, routeLifetime: "independent-detached" }, accountId, scoped)
      for (const [key, pending] of [...runtime.pendingByRequest.entries()]) {
        if (pending.isSubagent !== true) continue
        const sameAccount = route.scoped === true && pending.scoped === true
          ? accountKeyOf(pending.accountId) === accountKeyOf(route.accountId)
          : pending.accountId === route.accountId
        if (!sameAccount) continue
        if (pending.foreignSessionID !== route.subagentSessionId && pending.childSessionID !== route.childSessionID) continue
        if (pending.routeLifetime === "independent-detached") continue
        runtime.pendingByRequest.set(key, { ...pending, routeLifetime: "independent-detached" })
      }
      return true
    },

    resolveChildEffectScope: async (subagentSessionId, accountId, scoped = accountId !== undefined) => {
      if (disposed || runtime.closeStarted) return { kind: "unknown", reason: "route unavailable" }
      const route = mapGet(routes, subagentSessionId, accountId, scoped)
      if (route === undefined || route.abortController.signal.aborted) return { kind: "unknown", reason: "route unavailable" }
      const verified = await resolveVerifiedSubagentScope(runtime, {
        kind: "subagent",
        subagentSessionId,
        parentForeignSessionId: route.parentForeignSessionId,
        parentNativeSessionId: route.parentNativeSessionId,
        targetSessionID: route.childSessionID,
        route,
        releaseAsk: () => {},
      }, readFreshRoleScope)
      if (disposed || runtime.closeStarted) return { kind: "unknown", reason: "route unavailable" }
      const current = mapGet(routes, subagentSessionId, accountId, scoped)
      if (
        current === undefined ||
        current.abortController.signal.aborted ||
        current.abortController !== route.abortController ||
        current.parentForeignSessionId !== route.parentForeignSessionId ||
        current.childSessionID !== route.childSessionID ||
        current.agentId !== route.agentId
      ) {
        return { kind: "unknown", reason: "route changed" }
      }
      if (verified.kind === "unknown") return { kind: "unknown", reason: verified.reason }
      return { kind: "ok", rules: verified.scope.kind === "resolved" ? verified.scope.rules : [] }
    },

    routeLifetimeOf: (subagentSessionId, accountId, scoped = accountId !== undefined) => {
      if (disposed || runtime.closeStarted) return undefined
      const route = mapGet(routes, subagentSessionId, accountId, scoped)
      return route !== undefined && !route.abortController.signal.aborted ? route.routeLifetime : undefined
    },

    resolveChildFsTurnByForeign: (subagentSessionId, accountId, scoped = accountId !== undefined) => {
      const route = mapGet(routes, subagentSessionId, accountId, scoped)
      return route === undefined ? undefined : liveFsTurnForRoute(route)
    },

    resolveChildFsRouteByNative: (nativeSessionId) => {
      if (disposed || runtime.closeStarted || runtime.deletedSessions.has(nativeSessionId)) return undefined
      for (const [, , route] of routes.scopedEntries()) {
        if (route.abortController.signal.aborted) continue
        const liveTurn = liveFsTurnForRoute(route)
        if (liveTurn === undefined) continue
        if (route.childSessionID === nativeSessionId || liveTurn.nativeSessionID === nativeSessionId) {
          return {
            foreignSessionId: route.subagentSessionId,
            parentForeignSessionId: route.parentForeignSessionId,
            ...(route.accountId === undefined ? {} : { accountId: route.accountId }),
            ...(route.scoped ? { scoped: true } : {}),
            liveTurn,
          }
        }
      }
      return undefined
    },

    hasPending: () => totalGraceWaiters > 0 || pendingBootstrapWaits > 0 || activeSubagentAsks.size > 0,

    disposeAll: () => {
      disposed = true
      pendingBootstrapWaits = 0
      for (const [sessionId] of [...graceWaiters.entries()]) {
        settleGraceFor(sessionId, { kind: "cancelled", reason: "driver-close" })
      }
      totalGraceWaiters = 0
      for (const route of [...routes.values()]) {
        if (!route.abortController.signal.aborted) {
          route.abortController.abort(new Error("native delegation owner is closing"))
        }
        cancelPendingForSubagent(route, "driver-close")
      }
      routes.clear()
      activeSubagentAsks.clear()
      runtime.subagentSessionToParent.clear()
    },
  }
}

export const handleHostPermissionReply = (runtime: ProviderRuntime, reply: HostPermissionReply): void => {
  runtime.options.permissionBridge?.observeReplied?.(reply)
  const nonUserOrigin = isNonUserPermissionReplyOrigin(reply.origin)
  const replyKind = reply.reply === "always" && nonUserOrigin ? "once" : reply.reply
  const source: "user" | "policy" = nonUserOrigin ? "policy" : "user"
  const fsWaiter = runtime.fsGateWaiters.get(reply.requestID)
  if (fsWaiter !== undefined) {
    if (reply.sessionID !== undefined && reply.sessionID !== fsWaiter.sessionID) return
    journal(runtime, { event: "replied", requestID: reply.requestID, reply: replyKind })
    runtime.fsGateWaiters.delete(reply.requestID)
    fsWaiter.resolve({ reply: replyKind, source })
    return
  }
  const key = runtime.pendingByGate.get(reply.requestID)
  const pending = key === undefined ? undefined : runtime.pendingByRequest.get(key)
  if (pending === undefined) return
  if (reply.sessionID !== undefined && reply.sessionID !== pending.childSessionID) return
  const waiter = pending.gateWaiters.get(reply.requestID)
  if (waiter === undefined) return
  journal(runtime, { event: "replied", requestID: reply.requestID, reply: replyKind })
  runtime.pendingByGate.delete(reply.requestID)
  waiter({ reply: replyKind, source })
}
