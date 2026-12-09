import { narrowChildSessionPermissions, type NativePermissionRule, type NativeRoleScope } from "../../core/permission-policy"
import { isNonUserPermissionReplyOrigin } from "../host-permission"
import type { ForeignSubagentChildSessionRegistration } from "../native-subagent-children"
import type { HostPermissionReply } from "../provider-types"
import { journal } from "./journal"
import { settleIdle } from "./lifecycle"
import { driverCloseDetail, turnCancelledDetail } from "./permission-outcomes"
import { settleRequest } from "./permission-requests"
import { readFreshRoleScope } from "./permissions-fs"
import { AccountPartitionedMap, accountKeyOf, foreignAttachmentKey, mapDelete, mapGet, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

const MAX_SUBAGENT_GRACE_WAITERS = 64
const DEFAULT_SUBAGENT_GRACE_MS = 1_500
const DEFAULT_BOOTSTRAP_WAIT_MS = 5_000

export interface SubagentPermissionRoute extends ForeignSubagentChildSessionRegistration {
  readonly subagentSessionId: string
  readonly accountId?: string
  readonly scoped?: boolean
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
  | {
    readonly kind: "direct"
    readonly foreignSessionID: string
    readonly targetSessionID: string
    readonly parentForeignSessionId: string
    readonly parentNativeSessionId: string
  }
  | ({ readonly kind: "subagent" } & SubagentTargetBase)
  | ({ readonly kind: "subagent-fallback" } & SubagentTargetBase)
  | { readonly kind: "orphan" }
  | { readonly kind: "cancelled"; readonly reason: "driver-close" | "turn-cancelled" }

export type SubagentPermissionTarget = Extract<ResolvedPermissionTarget, { readonly kind: "subagent" | "subagent-fallback" }>

type GraceOutcome =
  | { readonly kind: "route"; readonly route: SubagentPermissionRoute }
  | { readonly kind: "timeout" }
  | { readonly kind: "cancelled"; readonly reason: "driver-close" | "turn-cancelled" }

interface GraceWaiter {
  readonly resolve: (outcome: GraceOutcome) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export interface PermissionRouter {
  readonly registerChildSession: (
    subagentSessionId: string,
    registration: ForeignSubagentChildSessionRegistration,
    accountId?: string,
    scoped?: boolean,
  ) => void
  readonly unregisterChildSession: (
    subagentSessionId: string,
    parentForeignSessionId?: string,
    accountId?: string,
    scoped?: boolean,
  ) => void
  readonly abortParentSubagents: (parentForeignSessionId: string, accountId?: string, scoped?: boolean) => void
  readonly abortByNativeSession: (sessionID: string) => void
  readonly resolveTarget: (requestSessionId: string, accountId?: string, scoped?: boolean) => Promise<ResolvedPermissionTarget>
  readonly isRouteActive: (subagentSessionId: string, accountId?: string, scoped?: boolean) => boolean
  readonly hasPending: () => boolean
  readonly disposeAll: () => void
}

const awaitBootstrapReady = async (
  route: SubagentPermissionRoute,
  waitMs: number,
  isClosing: () => boolean,
): Promise<{ readonly settled: "ready" | "fallback" } | { readonly settled: "cancelled"; readonly reason: "driver-close" | "turn-cancelled" }> => {
  const signal = route.abortController.signal
  if (isClosing()) return { settled: "cancelled", reason: "driver-close" }
  if (signal.aborted) return { settled: "cancelled", reason: "turn-cancelled" }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const outcome = await new Promise<
      { readonly kind: "done"; readonly ready: boolean } |
      { readonly kind: "aborted" }
    >((resolve) => {
      onAbort = () => resolve({ kind: "aborted" })
      signal.addEventListener("abort", onAbort, { once: true })
      timer = setTimeout(() => resolve({ kind: "done", ready: false }), waitMs)
      void route.bootstrapReady.then(
        (ready) => resolve({ kind: "done", ready }),
        () => resolve({ kind: "done", ready: false }),
      )
    })
    if (outcome.kind === "aborted" || isClosing() || signal.aborted) {
      return { settled: "cancelled", reason: isClosing() ? "driver-close" : "turn-cancelled" }
    }
    return { settled: outcome.ready ? "ready" : "fallback" }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
  }
}

const readRequiredFallbackScope = async (
  roleScope: NonNullable<ProviderRuntime["options"]["roleScope"]>,
  sessionID: string,
  agentID: string,
  roleLabel: "parent" | "child",
): Promise<
  | { readonly kind: "ok"; readonly rules: readonly NativePermissionRule[] }
  | { readonly kind: "unknown"; readonly agentID: string; readonly reason: string }
> => {
  const scope = await readFreshRoleScope(roleScope, { sessionID, agentID })
  if (scope.kind === "resolved") return { kind: "ok", rules: scope.rules }
  return {
    kind: "unknown",
    agentID,
    reason: scope.kind === "unknown"
      ? scope.reason
      : `${roleLabel} OpenCode agent "${agentID}" is unestablished for subagent fallback`,
  }
}

export const resolveVerifiedSubagentScope = async (
  runtime: ProviderRuntime,
  target: SubagentPermissionTarget,
): Promise<
  | { readonly kind: "ok"; readonly agentID: string; readonly scope: NativeRoleScope }
  | { readonly kind: "unknown"; readonly agentID?: string; readonly reason: string }
> => {
  const rawParentActing = runtime.actingAgents.get(target.parentNativeSessionId)?.trim()
  const parentActing = rawParentActing !== undefined && rawParentActing !== "" ? rawParentActing : undefined
  const rawInternal = runtime.options.profile.internalAgent.trim()
  const internalAgent = rawInternal !== "" ? rawInternal : undefined
  if (target.kind === "subagent-fallback") {
    if (parentActing === undefined) {
      return { kind: "unknown", reason: "no acting OpenCode agent is staged for subagent session" }
    }
    if (internalAgent === undefined || runtime.options.roleScope === undefined) {
      return {
        kind: "unknown",
        ...(internalAgent === undefined ? {} : { agentID: internalAgent }),
        reason: "no verified child authority is available for subagent fallback",
      }
    }
    const parentScope = await readRequiredFallbackScope(runtime.options.roleScope, target.parentNativeSessionId, parentActing, "parent")
    if (parentScope.kind === "unknown") return parentScope
    const childScope = await readRequiredFallbackScope(runtime.options.roleScope, target.route.childSessionID, internalAgent, "child")
    if (childScope.kind === "unknown") return childScope
    const narrowedTail = narrowChildSessionPermissions({
      parentHasAgent: true,
      parentRules: parentScope.rules,
      childHasAgent: true,
      childAgentRules: childScope.rules,
    })
    const effectiveRules: readonly NativePermissionRule[] = [
      ...childScope.rules,
      ...narrowedTail.map((rule) => ({ ...rule, provenance: "session" as const })),
    ]
    return {
      kind: "ok",
      agentID: internalAgent,
      scope: { kind: "resolved", agent: internalAgent, rules: effectiveRules, complete: false },
    }
  }
  if (runtime.options.roleScope === undefined) {
    const verified = internalAgent ?? parentActing
    return verified !== undefined
      ? { kind: "ok", agentID: verified, scope: { kind: "unestablished" } }
      : { kind: "unknown", reason: "no acting OpenCode agent is staged for subagent session" }
  }
  const candidates: string[] = []
  if (internalAgent !== undefined) candidates.push(internalAgent)
  if (parentActing !== undefined && !candidates.includes(parentActing)) {
    candidates.push(parentActing)
  }
  if (candidates.length === 0) {
    return { kind: "unknown", reason: "no acting OpenCode agent is staged for subagent session" }
  }
  let parentUnestablished = false
  for (const agentID of candidates) {
    const scope = await readFreshRoleScope(runtime.options.roleScope, {
      sessionID: target.targetSessionID,
      agentID,
    })
    if (scope.kind === "resolved") {
      return { kind: "ok", agentID, scope }
    }
    if (scope.kind === "unknown") {
      return { kind: "unknown", agentID, reason: scope.reason }
    }
    if (agentID === parentActing) parentUnestablished = true
  }
  if (parentUnestablished && parentActing !== undefined) {
    return { kind: "ok", agentID: parentActing, scope: { kind: "unestablished" } }
  }
  const lastAgent = candidates.at(-1)
  return {
    kind: "unknown",
    ...(lastAgent === undefined ? {} : { agentID: lastAgent }),
    reason: "no verified OpenCode agent resolved for subagent ask",
  }
}

export const createPermissionRouter = (runtime: ProviderRuntime): PermissionRouter => {
  const routes = new AccountPartitionedMap<SubagentPermissionRoute>()
  const graceWaiters = new Map<string, Set<GraceWaiter>>()
  const activeSubagentAsks = new Set<symbol>()
  let totalGraceWaiters = 0
  let pendingBootstrapWaits = 0
  let disposed = false
  const graceKey = (sessionId: string, accountId?: string, scoped = accountId !== undefined): string =>
    scoped ? foreignAttachmentKey(accountKeyOf(accountId), sessionId) : sessionId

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
    if (disposed || runtime.closeStarted) {
      return Promise.resolve({ kind: "cancelled", reason: "driver-close" })
    }
    if (totalGraceWaiters >= MAX_SUBAGENT_GRACE_WAITERS) {
      journal(runtime, {
        event: "subagent-grace-cap-exceeded",
        foreignSession: sessionId,
        limit: MAX_SUBAGENT_GRACE_WAITERS,
      })
      return Promise.resolve({ kind: "timeout" })
    }
    return new Promise<GraceOutcome>((resolve) => {
      let waiter!: GraceWaiter
      const timer = setTimeout(() => {
        if (removeGraceWaiter(sessionId, waiter)) {
          resolve({ kind: "timeout" })
          settleIdle(runtime)
        }
      }, graceMs)
      waiter = { resolve, timer }
      let set = graceWaiters.get(sessionId)
      if (set === undefined) {
        set = new Set()
        graceWaiters.set(sessionId, set)
      }
      set.add(waiter)
      totalGraceWaiters += 1
    })
  }

  const canWaitForSubagentGrace = (): boolean =>
    runtime.options.foreignChildren !== undefined ||
    runtime.subagentsByForeign.size > 0 ||
    runtime.options.subagentAskGraceMs !== undefined

  return {
    registerChildSession: (subagentSessionId, registration, accountId, scoped = accountId !== undefined) => {
      if (disposed || runtime.closeStarted) {
        if (!registration.abortController.signal.aborted) {
          registration.abortController.abort(new Error("native delegation owner is closing"))
        }
        return
      }
      const route: SubagentPermissionRoute = {
        subagentSessionId,
        ...registration,
        ...(accountId === undefined ? {} : { accountId }),
        ...(scoped ? { scoped: true } : {}),
      }
      mapSet(routes, subagentSessionId, route, accountId, scoped)
      mapSet(
        runtime.subagentSessionToParent,
        subagentSessionId,
        { parentForeignSessionId: registration.parentForeignSessionId, agentId: registration.agentId },
        accountId,
        scoped,
      )
      settleGraceFor(graceKey(subagentSessionId, accountId, scoped), { kind: "route", route })
    },

    unregisterChildSession: (subagentSessionId, parentForeignSessionId, accountId, scoped = accountId !== undefined) => {
      const route = mapGet(routes, subagentSessionId, accountId, scoped)
      if (route !== undefined && parentForeignSessionId !== undefined && route.parentForeignSessionId !== parentForeignSessionId) {
        return
      }
      if (route !== undefined) {
        mapDelete(routes, subagentSessionId, accountId, scoped)
        if (!route.abortController.signal.aborted) {
          route.abortController.abort(new Error("foreign subagent session ended"))
        }
        cancelPendingForSubagent(route, runtime.closeStarted ? "driver-close" : "turn-cancelled")
      }
      if (
        parentForeignSessionId === undefined ||
        mapGet(runtime.subagentSessionToParent, subagentSessionId, accountId, scoped)?.parentForeignSessionId === parentForeignSessionId
      ) {
        mapDelete(runtime.subagentSessionToParent, subagentSessionId, accountId, scoped)
      }
      settleGraceFor(graceKey(subagentSessionId, accountId, scoped), { kind: "cancelled", reason: runtime.closeStarted ? "driver-close" : "turn-cancelled" })
      settleIdle(runtime)
    },

    abortParentSubagents: (parentForeignSessionId, accountId, scoped = accountId !== undefined) => {
      const targetKey = scoped ? accountKeyOf(accountId) : undefined
      for (const [entryKey, subId, route] of routes.scopedEntries()) {
        if (route.parentForeignSessionId !== parentForeignSessionId) continue
        if (scoped && entryKey !== undefined && entryKey !== targetKey) continue
        mapDelete(routes, subId, entryKey, entryKey !== undefined)
        mapDelete(runtime.subagentSessionToParent, subId, entryKey, entryKey !== undefined)
        if (!route.abortController.signal.aborted) {
          route.abortController.abort(new Error("parent foreign turn aborted"))
        }
        cancelPendingForSubagent(route, runtime.closeStarted ? "driver-close" : "turn-cancelled")
        settleGraceFor(graceKey(subId, entryKey, entryKey !== undefined), { kind: "cancelled", reason: runtime.closeStarted ? "driver-close" : "turn-cancelled" })
      }
      settleIdle(runtime)
    },

    abortByNativeSession: (sessionID) => {
      for (const [entryKey, subId, route] of routes.scopedEntries()) {
        if (route.parentNativeSessionId !== sessionID && route.childSessionID !== sessionID) continue
        mapDelete(routes, subId, entryKey, entryKey !== undefined)
        mapDelete(runtime.subagentSessionToParent, subId, entryKey, entryKey !== undefined)
        if (!route.abortController.signal.aborted) {
          route.abortController.abort(new Error("session forgotten"))
        }
        cancelPendingForSubagent(route, "turn-cancelled")
        settleGraceFor(graceKey(subId, entryKey, entryKey !== undefined), { kind: "cancelled", reason: "turn-cancelled" })
      }
      settleIdle(runtime)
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
      let bootstrap: Awaited<ReturnType<typeof awaitBootstrapReady>>
      let releaseAsk: (() => void) | undefined
      try {
        bootstrap = await awaitBootstrapReady(route, waitMs, () => disposed || runtime.closeStarted)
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
