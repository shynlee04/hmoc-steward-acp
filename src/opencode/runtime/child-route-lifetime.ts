import { narrowChildSessionPermissions, type NativePermissionRule, type NativeRoleScope } from "../../core/permission-policy"
import type { NativeLiveTurn } from "../native-fs"
import type { ChildRouteLifetime, NativeDelegationDriverOptions } from "../provider-types"
import { ownerScopeForChild, ownerScopeForRoot, ownerScopeKey, type OwnerScope } from "../tool-owner"
import type { SubagentPermissionRoute, SubagentPermissionTarget } from "./permission-router"
import { accountKeyOf, mapDelete, mapGet, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export interface ChildRouteDetachIdentity {
  readonly subagentSessionId: string
  readonly parentForeignSessionId: string
  readonly parentNativeSessionId: string
  readonly childSessionID: string
  readonly agentId: string
  readonly launchBaseId: string
}

interface ActiveChildLaunch {
  readonly agentId: string
  readonly launchId: string
  readonly toolCallId?: string
}

const activeLaunchesByRuntime = new WeakMap<ProviderRuntime, Map<string, Map<string, ActiveChildLaunch[]>>>()
const launchSeqByRuntime = new WeakMap<ProviderRuntime, Map<string, number>>()

const nextLaunchIdFor = (runtime: ProviderRuntime, accountScope: string, parentForeignId: string, baseId: string): string => {
  let counts = launchSeqByRuntime.get(runtime)
  if (counts === undefined) {
    counts = new Map()
    launchSeqByRuntime.set(runtime, counts)
  }
  const key = JSON.stringify([accountScope, parentForeignId, baseId])
  const count = (counts.get(key) ?? 0) + 1
  counts.set(key, count)
  return count === 1 ? baseId : `${baseId}#${count}`
}

const launchBucketFor = (
  runtime: ProviderRuntime,
  accountScope: string,
  parentForeignId: string,
  create: boolean,
): ActiveChildLaunch[] | undefined => {
  let byAccount = activeLaunchesByRuntime.get(runtime)
  if (byAccount === undefined) {
    if (!create) return undefined
    byAccount = new Map()
    activeLaunchesByRuntime.set(runtime, byAccount)
  }
  let byParent = byAccount.get(accountScope)
  if (byParent === undefined) {
    if (!create) return undefined
    byParent = new Map()
    byAccount.set(accountScope, byParent)
  }
  let list = byParent.get(parentForeignId)
  if (list === undefined && create) {
    list = []
    byParent.set(parentForeignId, list)
  }
  return list
}

export const recordChildLaunch = (
  runtime: ProviderRuntime,
  parentForeignId: string,
  agentId: string,
  toolCallId?: string,
  accountId?: string,
): void => {
  const accountScope = accountKeyOf(accountId)
  const list = launchBucketFor(runtime, accountScope, parentForeignId, true)!
  const existingIdx = list.findIndex((entry) => entry.agentId === agentId)
  if (existingIdx >= 0) {
    const existing = list[existingIdx]!
    if (existing.toolCallId === undefined && toolCallId !== undefined) {
      const upgradedLaunchId = nextLaunchIdFor(runtime, accountScope, parentForeignId, toolCallId)
      list[existingIdx] = { agentId, launchId: upgradedLaunchId, toolCallId }
    }
    return
  }
  const launchId = nextLaunchIdFor(runtime, accountScope, parentForeignId, toolCallId ?? agentId)
  list.push({
    agentId,
    launchId,
    ...(toolCallId === undefined ? {} : { toolCallId }),
  })
}

export const subagentDeltaKey = (
  foreignSessionId: string,
  agentId: string,
  channel: "text" | "reasoning",
): string => JSON.stringify([foreignSessionId, agentId, channel])

export const clearChildLaunch = (
  runtime: ProviderRuntime,
  parentForeignId: string,
  agentId: string,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  const accountScope = accountKeyOf(accountId)
  const byParent = activeLaunchesByRuntime.get(runtime)?.get(accountScope)
  const list = byParent?.get(parentForeignId)
  if (list !== undefined) {
    const removed = list.filter((entry) => entry.agentId === agentId)
    const remaining = list.filter((entry) => entry.agentId !== agentId)
    if (remaining.length === 0) byParent?.delete(parentForeignId)
    else byParent?.set(parentForeignId, remaining)
    const hints = mapGet(runtime.toolCallHints, parentForeignId, accountId, scoped)
    if (hints !== undefined && removed.length > 0) {
      for (const entry of removed) {
        const scope = ownerScopeForChild(accountScope, parentForeignId, entry.launchId, entry.agentId)
        const prefix = `${ownerScopeKey(scope).slice(0, -1)},`
        for (const hintKey of [...hints.keys()]) {
          if (hintKey.startsWith(prefix)) hints.delete(hintKey)
        }
      }
      if (hints.size === 0) mapDelete(runtime.toolCallHints, parentForeignId, accountId, scoped)
    }
  }
  mapDelete(runtime.subagentDeltas, subagentDeltaKey(parentForeignId, agentId, "text"), accountId, scoped)
  mapDelete(runtime.subagentDeltas, subagentDeltaKey(parentForeignId, agentId, "reasoning"), accountId, scoped)
}

export const findUniqueChildLaunchByAgent = (
  runtime: ProviderRuntime,
  accountScope: string,
  parentForeignId: string,
  agentId: string,
): ActiveChildLaunch | undefined => {
  const list = launchBucketFor(runtime, accountScope, parentForeignId, false)
  if (list === undefined) return undefined
  const matches = list.filter((entry) => entry.agentId === agentId)
  return matches.length === 1 ? matches[0] : undefined
}

export const findUniqueChildLaunchByToolCall = (
  runtime: ProviderRuntime,
  accountScope: string,
  parentForeignId: string,
  toolCallId: string,
): ActiveChildLaunch | undefined => {
  const list = launchBucketFor(runtime, accountScope, parentForeignId, false)
  if (list === undefined) return undefined
  const matches = list.filter((entry) => entry.toolCallId === toolCallId)
  return matches.length === 1 ? matches[0] : undefined
}

export const resolveHintOwnerScope = (
  runtime: ProviderRuntime,
  input: {
    readonly routedSessionId: string
    readonly subRoute: { readonly parentForeignSessionId: string; readonly agentId: string; readonly launchId?: string } | undefined
    readonly agentId?: string
    readonly accountId?: string
  },
): OwnerScope | undefined => {
  const accountScope = accountKeyOf(input.accountId)
  if (input.subRoute !== undefined) {
    if (input.agentId !== undefined && input.agentId !== input.subRoute.agentId) return undefined
    const launch = findUniqueChildLaunchByAgent(runtime, accountScope, input.routedSessionId, input.subRoute.agentId)
    const launchId = launch?.launchId ?? input.subRoute.launchId ?? input.subRoute.agentId
    return ownerScopeForChild(accountScope, input.routedSessionId, launchId, input.subRoute.agentId)
  }
  if (input.agentId !== undefined) {
    const launch = findUniqueChildLaunchByAgent(runtime, accountScope, input.routedSessionId, input.agentId)
    if (launch === undefined) return undefined
    return ownerScopeForChild(accountScope, input.routedSessionId, launch.launchId, input.agentId)
  }
  return ownerScopeForRoot(accountScope, input.routedSessionId)
}

export type ChildBootstrapOutcome =
  | { readonly settled: "ready" | "fallback" }
  | { readonly settled: "cancelled"; readonly reason: "driver-close" | "turn-cancelled" }

export const awaitChildBootstrapReady = async (
  route: Pick<SubagentPermissionRoute, "abortController" | "bootstrapReady">,
  waitMs: number,
  isClosing: () => boolean,
): Promise<ChildBootstrapOutcome> => {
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

export const childRouteLifetimeFor = (input: {
  readonly background: boolean
  readonly paused: boolean
}): ChildRouteLifetime =>
  input.background || input.paused ? "independent-detached" : "bound-to-parent-turn"

const childDetachedLiveOf = (
  subagentSessionId: string | undefined,
  probe: ((subagentSessionId: string) => boolean) | undefined,
): boolean | undefined =>
  subagentSessionId === undefined || probe === undefined ? undefined : probe(subagentSessionId)

export const withChildDetachedLive = <T extends { readonly subagentSessionId?: string }>(
  child: T,
  probe: ((subagentSessionId: string) => boolean) | undefined,
): T & { readonly detachedLive?: boolean } => {
  const detachedLive = childDetachedLiveOf(child.subagentSessionId, probe)
  return detachedLive === undefined ? child : { ...child, detachedLive }
}

export const heldChildDetached = (
  child: { readonly background: boolean; readonly paused?: boolean; readonly subagentSessionId?: string },
  probe: ((subagentSessionId: string) => boolean) | undefined,
): boolean => {
  const detachedLive = childDetachedLiveOf(child.subagentSessionId, probe)
  return detachedLive === true || (detachedLive === undefined && (child.background || child.paused === true))
}

const launchIdMatchesBase = (launchId: string, baseId: string): boolean => {
  if (launchId === baseId) return true
  if (!launchId.startsWith(`${baseId}#`)) return false
  return /^[1-9]\d*$/.test(launchId.slice(baseId.length + 1))
}

export const childRouteIdentityMatches = (
  route: SubagentPermissionRoute,
  identity: ChildRouteDetachIdentity,
): boolean =>
  route.subagentSessionId === identity.subagentSessionId &&
  route.parentForeignSessionId === identity.parentForeignSessionId &&
  route.parentNativeSessionId === identity.parentNativeSessionId &&
  route.childSessionID === identity.childSessionID &&
  route.agentId === identity.agentId &&
  route.launchId !== undefined &&
  launchIdMatchesBase(route.launchId, identity.launchBaseId)

export const childRouteLiveTurn = (input: {
  readonly childSessionID: string
  readonly cwd: string
  readonly turnId: string
  readonly signal: AbortSignal
  readonly agent?: string
}): NativeLiveTurn | undefined => {
  if (input.signal.aborted || input.childSessionID.trim() === "" || input.cwd.trim() === "") return undefined
  return {
    nativeSessionID: input.childSessionID,
    cwd: input.cwd,
    turnId: input.turnId,
    signal: input.signal,
    ...(input.agent === undefined || input.agent.trim() === "" ? {} : { agent: input.agent }),
  }
}

const readFreshRoleScope = async (
  roleScope: NativeDelegationDriverOptions["roleScope"],
  input: { readonly sessionID: string; readonly agentID: string },
): Promise<NativeRoleScope> => {
  if (roleScope === undefined) return { kind: "unestablished" }
  return roleScope(input).catch(
    (error: unknown): NativeRoleScope => ({
      kind: "unknown",
      agent: input.agentID,
      reason: `acting agent read failed: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
}

const readRequiredFallbackScope = async (
  readScope: (roleScope: NativeDelegationDriverOptions["roleScope"], input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>,
  roleScope: NonNullable<ProviderRuntime["options"]["roleScope"]>,
  sessionID: string,
  agentID: string,
  roleLabel: "parent" | "child",
): Promise<
  | { readonly kind: "ok"; readonly rules: readonly NativePermissionRule[] }
  | { readonly kind: "unknown"; readonly agentID: string; readonly reason: string }
> => {
  const scope = await readScope(roleScope, { sessionID, agentID })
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
  readScope: (roleScope: NativeDelegationDriverOptions["roleScope"], input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope> = readFreshRoleScope,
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
    const parentScope = await readRequiredFallbackScope(readScope, runtime.options.roleScope, target.parentNativeSessionId, parentActing, "parent")
    if (parentScope.kind === "unknown") return parentScope
    const childScope = await readRequiredFallbackScope(readScope, runtime.options.roleScope, target.route.childSessionID, internalAgent, "child")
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
  if (parentActing !== undefined && !candidates.includes(parentActing)) candidates.push(parentActing)
  if (candidates.length === 0) return { kind: "unknown", reason: "no acting OpenCode agent is staged for subagent session" }
  let parentUnestablished = false
  for (const agentID of candidates) {
    const scope = await readScope(runtime.options.roleScope, { sessionID: target.targetSessionID, agentID })
    if (scope.kind === "resolved") return { kind: "ok", agentID, scope }
    if (scope.kind === "unknown") return { kind: "unknown", agentID, reason: scope.reason }
    if (agentID === parentActing) parentUnestablished = true
  }
  if (parentUnestablished && parentActing !== undefined) return { kind: "ok", agentID: parentActing, scope: { kind: "unestablished" } }
  const lastAgent = candidates.at(-1)
  return { kind: "unknown", ...(lastAgent === undefined ? {} : { agentID: lastAgent }), reason: "no verified OpenCode agent resolved for subagent ask" }
}

export const resolveVerifiedChildEffectRules = async (
  runtime: Pick<ProviderRuntime, "permissionRouter">,
  subagentSessionId: string,
  accountId?: string,
  scoped = accountId !== undefined,
): Promise<readonly NativePermissionRule[] | undefined> => {
  const route = runtime.permissionRouter.childRouteFor(subagentSessionId, accountId, scoped)
  if (route === undefined) return undefined
  const scope = await runtime.permissionRouter.resolveChildEffectScope(subagentSessionId, accountId, scoped)
  const current = runtime.permissionRouter.childRouteFor(subagentSessionId, accountId, scoped)
  if (
    scope.kind !== "ok" ||
    current === undefined ||
    current.abortController !== route.abortController ||
    current.abortController.signal.aborted
  ) {
    return undefined
  }
  return scope.rules
}

export const resolveChildRouteLiveTurn = (
  runtime: Pick<ProviderRuntime, "permissionRouter">,
  subagentSessionId: string,
  accountId?: string,
  scoped = accountId !== undefined,
): { readonly route: SubagentPermissionRoute; readonly liveTurn: NativeLiveTurn } | undefined => {
  const route = runtime.permissionRouter.childRouteFor(subagentSessionId, accountId, scoped)
  if (route === undefined) return undefined
  const liveTurn = runtime.permissionRouter.resolveChildFsTurnByForeign(subagentSessionId, accountId, scoped)
  return liveTurn === undefined ? undefined : { route, liveTurn }
}

export const verifyChildRouteDetach = async (input: {
  readonly identity: ChildRouteDetachIdentity
  readonly readParentage: NativeDelegationDriverOptions["sessionParentage"]
  readonly activeRoute: () => SubagentPermissionRoute | undefined
  readonly isClosed: () => boolean
}): Promise<boolean> => {
  if (input.isClosed()) return false
  const before = input.activeRoute()
  if (before === undefined || before.abortController.signal.aborted) return false
  if (!childRouteIdentityMatches(before, input.identity)) return false
  if (before.routeLifetime === "independent-detached") return true
  if (input.readParentage === undefined) return false
  const ready = await new Promise<boolean>((resolve) => {
    const signal = before.abortController.signal
    if (signal.aborted) { resolve(false); return }
    const onAbort = (): void => resolve(false)
    signal.addEventListener("abort", onAbort, { once: true })
    void before.bootstrapReady.then(
      (ok) => { signal.removeEventListener("abort", onAbort); resolve(ok) },
      () => { signal.removeEventListener("abort", onAbort); resolve(false) },
    )
  })
  if (!ready || input.isClosed()) return false
  const afterBootstrap = input.activeRoute()
  if (afterBootstrap === undefined || afterBootstrap.abortController.signal.aborted) return false
  if (!childRouteIdentityMatches(afterBootstrap, input.identity)) return false
  if (afterBootstrap.routeLifetime === "independent-detached") return true
  if (afterBootstrap !== before) return false
  const parentage = await input.readParentage(before.childSessionID).catch(() => undefined)
  if (input.isClosed()) return false
  const after = input.activeRoute()
  if (after === undefined || after.abortController.signal.aborted) return false
  if (!childRouteIdentityMatches(after, input.identity)) return false
  if (after.routeLifetime === "independent-detached") return true
  if (after !== before) return false
  return parentage?.kind === "child" && parentage.parentID === before.parentNativeSessionId
}
