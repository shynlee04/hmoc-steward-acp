import type { ForeignToolUpdate, UpdateMeta } from "../../acp"
import { type ForeignSubagentTracker, createForeignSubagentTracker } from "../native-subagent-children"
import { wireSubagentParent } from "../native-subagent-format"
import { readSessionBindingDocument, BINDING_PREFIX } from "./binding-format"
import { persistBinding } from "./binding-storage"
import { dropSessionCatalog } from "./catalog-state"
import { journal } from "./journal"
import type { ProviderRuntime } from "./state"

// Coupling note: wiring a detached-child watcher implicitly enables
// empty-spawn-ack holding (the detached child's announcement can land
// after the parent's tool ack). Set `holdEmptySubagentSpawnAck` explicitly
// to override that default in either direction.
const shouldHoldEmptySubagentSpawnAck = (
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

export const shouldHoldAntigravitySubagentResult = shouldHoldEmptySubagentSpawnAck

export const evictForeignBinding = (runtime: ProviderRuntime, foreignSessionID: string, childSessionID: string): Promise<void> | undefined => {
  if (runtime.foreignToChild.get(foreignSessionID) !== childSessionID) return undefined
  const owningSlot = runtime.enginePool.slotForForeign(foreignSessionID)
  runtime.foreignToChild.delete(foreignSessionID)
  runtime.sessionAccountIds.delete(foreignSessionID)
  runtime.enginePool.unbindHost(childSessionID, foreignSessionID)
  runtime.toolBridges.delete(foreignSessionID)
  runtime.toolCallHints.delete(foreignSessionID)
  const owningSession = owningSlot?.session ?? runtime.session
  owningSession?.client.clearToolCallFacts?.(foreignSessionID)
  runtime.permissionRouter.abortParentSubagents(foreignSessionID)
  for (const [subId, route] of [...runtime.subagentSessionToParent.entries()]) {
    if (route.parentForeignSessionId === foreignSessionID) {
      runtime.subagentSessionToParent.delete(subId)
      owningSession?.client.clearToolCallFacts?.(subId)
    }
  }
  runtime.enginePool.detachForeign(foreignSessionID)
  runtime.options.workspaceGuard?.setPlanWriteAllowed?.(foreignSessionID, false)
  dropSessionCatalog(runtime, foreignSessionID)
  const tracker = runtime.subagentsByForeign.get(foreignSessionID)
  if (tracker === undefined) return undefined
  runtime.subagentsByForeign.delete(foreignSessionID)
  const releasing = tracker.release()
  runtime.releasingSubagents.add(releasing)
  void releasing.then(() => runtime.releasingSubagents.delete(releasing))
  return releasing
}

export const subagentTrackerFor = (runtime: ProviderRuntime, childSessionID: string, foreignSessionID: string): ForeignSubagentTracker | undefined => {
  if (runtime.options.foreignChildren === undefined || runtime.foreignToChild.get(foreignSessionID) !== childSessionID) return undefined
  let tracker = runtime.subagentsByForeign.get(foreignSessionID)
  if (tracker === undefined) {
    const detachedChildPollMs = runtime.options.detachedChildPollMs ?? runtime.options.antigravityChildPollMs
    // ADR-15D: a recorded entry wins even when its value is `undefined`
    // (explicit default-CLI binding); only an absent entry may fall back
    // to the ambient engine account.
    const sessionAccountId = runtime.sessionAccountIds.has(foreignSessionID)
      ? runtime.sessionAccountIds.get(foreignSessionID)
      : (runtime.enginePool.slotForForeign(foreignSessionID)?.accountId ?? runtime.boundAccountId)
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
        runtime.permissionRouter.registerChildSession(subagentSessionId, registration)
      },
      onUnregisterChildSession: (subagentSessionId) => {
        runtime.permissionRouter.unregisterChildSession(subagentSessionId, foreignSessionID)
        ;(runtime.enginePool.slotForForeign(foreignSessionID)?.session ?? runtime.session)?.client.clearToolCallFacts?.(subagentSessionId)
      },
    })
    runtime.subagentsByForeign.set(foreignSessionID, tracker)
  }
  return tracker
}
