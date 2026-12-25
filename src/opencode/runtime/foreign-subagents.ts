import type { ForeignToolUpdate, UpdateMeta } from "../../acp"
import { type ForeignSubagentTracker, createForeignSubagentTracker } from "../native-subagent-children"
import { wireSubagentParent } from "../native-subagent-format"
import { readSessionBindingDocument, BINDING_PREFIX } from "./binding-format"
import { persistBinding } from "./binding-storage"
import { dropSessionCatalog } from "./catalog-state"
import {
  childRouteLiveTurn,
  resolveHintOwnerScope,
  verifyChildRouteDetach,
  type ChildRouteDetachIdentity,
} from "./child-route-lifetime"
import { journal } from "./journal"
import { accountKeyOf, mapDelete, mapGet, mapHas, mapSet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

// Coupling note: wiring a detached-child watcher implicitly enables
// empty-spawn-ack holding (the detached child's announcement can land
// after the parent's tool ack). Set `holdEmptySubagentSpawnAck` explicitly
// to override that default in either direction.
export const shouldHoldEmptySubagentSpawnAck = (
  runtime: ProviderRuntime,
  tracker: ForeignSubagentTracker | undefined,
  observation: ForeignToolUpdate,
  meta: UpdateMeta,
): boolean =>
  tracker !== undefined &&
  (runtime.options.holdEmptySubagentSpawnAck ?? runtime.options.detachedChildWatcher !== undefined) &&
  wireSubagentParent(observation) === undefined &&
  meta.subagentCompleted === undefined &&
  meta.subagentStarted === undefined &&
  meta.subagentId === undefined

export const evictForeignBinding = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  childSessionID: string,
  accountId?: string,
  scoped = accountId !== undefined,
): Promise<void> | undefined => {
  const effectiveScoped = scoped || runtime.childAccountIds.has(childSessionID)
  const effectiveAccountId = scoped ? accountId : runtime.childAccountIds.get(childSessionID)
  if (mapGet(runtime.foreignToChild, foreignSessionID, effectiveAccountId, effectiveScoped) !== childSessionID) {
    return undefined
  }
  const poolKey = effectiveScoped ? accountKeyOf(effectiveAccountId) : undefined
  const owningSlot = runtime.enginePool.slotForForeign(foreignSessionID, poolKey)
  mapDelete(runtime.foreignToChild, foreignSessionID, effectiveAccountId, effectiveScoped)
  runtime.childAccountIds.delete(childSessionID)
  mapDelete(runtime.sessionAccountIds, foreignSessionID, effectiveAccountId, effectiveScoped)
  runtime.enginePool.unbindHost(childSessionID, foreignSessionID, poolKey)
  mapDelete(runtime.toolBridges, foreignSessionID, effectiveAccountId, effectiveScoped)
  mapDelete(runtime.toolCallHints, foreignSessionID, effectiveAccountId, effectiveScoped)
  const owningSession = owningSlot?.session ?? runtime.session
  owningSession?.client.clearToolCallFacts?.(foreignSessionID)
  runtime.permissionRouter.abortParentSubagents(foreignSessionID, effectiveAccountId, effectiveScoped)
  for (const [entryAccountKey, subId, route] of runtime.subagentSessionToParent.scopedEntries()) {
    if (
      route.parentForeignSessionId === foreignSessionID &&
      (!effectiveScoped || entryAccountKey === undefined || entryAccountKey === poolKey)
    ) {
      mapDelete(runtime.subagentSessionToParent, subId, entryAccountKey, entryAccountKey !== undefined)
      owningSession?.client.clearToolCallFacts?.(subId)
    }
  }
  runtime.enginePool.detachForeign(foreignSessionID, poolKey)
  runtime.options.workspaceGuard?.setPlanWriteAllowed?.(foreignSessionID, false)
  dropSessionCatalog(runtime, foreignSessionID, effectiveAccountId, effectiveScoped)
  const tracker = mapGet(runtime.subagentsByForeign, foreignSessionID, effectiveAccountId, effectiveScoped)
  if (tracker === undefined) return undefined
  mapDelete(runtime.subagentsByForeign, foreignSessionID, effectiveAccountId, effectiveScoped)
  const releasing = tracker.release()
  runtime.releasingSubagents.add(releasing)
  void releasing.then(() => runtime.releasingSubagents.delete(releasing))
  return releasing
}

export const subagentTrackerFor = (
  runtime: ProviderRuntime,
  childSessionID: string,
  foreignSessionID: string,
  accountId?: string,
  scoped = accountId !== undefined,
): ForeignSubagentTracker | undefined => {
  const effectiveScoped = scoped || runtime.childAccountIds.has(childSessionID)
  const effectiveAccountId = scoped ? accountId : runtime.childAccountIds.get(childSessionID)
  if (
    runtime.options.foreignChildren === undefined ||
    mapGet(runtime.foreignToChild, foreignSessionID, effectiveAccountId, effectiveScoped) !== childSessionID
  ) {
    return undefined
  }
  const poolKey = effectiveScoped ? accountKeyOf(effectiveAccountId) : undefined
  let tracker = mapGet(runtime.subagentsByForeign, foreignSessionID, effectiveAccountId, effectiveScoped)
  if (tracker === undefined) {
    const detachedChildPollMs = runtime.options.detachedChildPollMs
    // ADR-15D: a recorded entry wins even when its value is `undefined`
    // (explicit default-CLI binding); only an absent entry may fall back
    // to the ambient engine account.
    const sessionAccountId = effectiveScoped
      ? (mapHas(runtime.sessionAccountIds, foreignSessionID, effectiveAccountId, true)
          ? mapGet(runtime.sessionAccountIds, foreignSessionID, effectiveAccountId, true)
          : effectiveAccountId)
      : mapHas(runtime.sessionAccountIds, foreignSessionID)
        ? mapGet(runtime.sessionAccountIds, foreignSessionID)
        : (runtime.enginePool.slotForForeign(foreignSessionID, poolKey)?.accountId ?? runtime.boundAccountId)
    tracker = createForeignSubagentTracker(childSessionID, foreignSessionID, {
      port: runtime.options.foreignChildren,
      profile: runtime.options.profile,
      storage: runtime.options.storage,
      journal: (entry) => journal(runtime, entry),
      read: readSessionBindingDocument,
      persist: (key, mutation) => persistBinding(runtime, key, mutation),
      bindingKey: (childID) => `${BINDING_PREFIX}${childID}`,
      replay: runtime.foreignReplayChannels,
      env: runtime.crossOsEnv,
      ...(runtime.options.detachedChildWatcher === undefined
        ? {}
        : {
            detachedChildWatcher: (opts) =>
              runtime.options.detachedChildWatcher!({
                ...opts,
                ...(sessionAccountId === undefined ? {} : { accountId: sessionAccountId }),
              }),
          }),
      ...(detachedChildPollMs === undefined ? {} : { detachedChildPollMs }),
      onRegisterChildSession: (subagentSessionId, registration) => {
        runtime.permissionRouter.registerChildSession(subagentSessionId, registration, effectiveAccountId, effectiveScoped)
      },
      onChildRouteDetachRequest: async (identity: ChildRouteDetachIdentity) => {
        const verified = await verifyChildRouteDetach({
          identity,
          readParentage: runtime.options.sessionParentage,
          activeRoute: () => runtime.permissionRouter.childRouteFor(identity.subagentSessionId, effectiveAccountId, effectiveScoped),
          isClosed: () => runtime.closeStarted,
        })
        if (verified) {
          runtime.permissionRouter.promoteChildRouteToDetached(identity, effectiveAccountId, effectiveScoped)
        }
        return verified
      },
      resolveChildLiveTurn: ({ childSessionID, agentId, launchId, signal }) =>
        childRouteLiveTurn({
          childSessionID,
          cwd: runtime.options.cwd,
          turnId: launchId,
          signal,
          agent: runtime.options.profile.internalAgent,
        }),
      resolveChildOwnerScope: ({ agentId, launchId, toolCallId }) =>
        resolveHintOwnerScope(runtime, {
          routedSessionId: foreignSessionID,
          subRoute: { parentForeignSessionId: foreignSessionID, agentId, launchId },
          accountId: effectiveAccountId,
        }) ?? resolveHintOwnerScope(runtime, {
          routedSessionId: foreignSessionID,
          subRoute: { parentForeignSessionId: foreignSessionID, agentId: toolCallId, launchId },
          accountId: effectiveAccountId,
        }),
      accountScope: accountKeyOf(effectiveAccountId),
      onUnregisterChildSession: (subagentSessionId) => {
        runtime.permissionRouter.unregisterChildSession(subagentSessionId, foreignSessionID, effectiveAccountId, effectiveScoped)
        ;(runtime.enginePool.slotForForeign(foreignSessionID, poolKey)?.session ?? runtime.session)?.client.clearToolCallFacts?.(subagentSessionId)
      },
      isChildDetachedAndLive: (subagentSessionId) => {
        const route = runtime.permissionRouter.childRouteFor(subagentSessionId, effectiveAccountId, effectiveScoped)
        return route !== undefined && route.routeLifetime === "independent-detached" && !route.abortController.signal.aborted
      },
      onChildBackgrounded: (subagentChildID) => {
        runtime.ownershipRegistry.setForeignExecuted(childSessionID, subagentChildID, false)
      },
    })
    mapSet(runtime.subagentsByForeign, foreignSessionID, tracker, effectiveAccountId, effectiveScoped)
  }
  return tracker
}
