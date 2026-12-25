import { normalizeWorkspaceIdentity } from "../../core/catalog-scope"
import type { NativeDelegationStore, VerbatimBinding } from "../provider-types"

export interface UncertainPredecessorSnapshot {
  readonly childSessionID: string
  readonly harness: string
  readonly foreignSessionID: string
  readonly turn: number
  readonly record: VerbatimBinding
}

export interface UncertainDurabilityLatch {
  readonly fullKey: string
  readonly storageKey: string
  readonly sessionID?: string
  readonly reason: string
  readonly latchedAt: number
  readonly canonicalKey?: string
  readonly pendingSwitchKey?: string
  readonly preserveKey?: string
  readonly expectedPredecessor?: UncertainPredecessorSnapshot
}

export class StorageDurabilityUncertainError extends Error {
  readonly storageKeys: readonly string[]
  readonly reason: string

  constructor(storageKeys: readonly string[], reason: string, cause?: unknown) {
    super(
      `native delegation: storage durability uncertain for ${storageKeys.join(", ")} (${reason}) — paused until verified reconciliation`,
      cause === undefined ? undefined : { cause },
    )
    this.name = "StorageDurabilityUncertainError"
    this.storageKeys = [...storageKeys]
    this.reason = reason
  }
}

interface BindingQueueBag {
  readonly version: 1
  readonly tails: Map<string, Promise<void>>
  readonly weakStoreIds: WeakMap<object, number>
  nextWeakStoreId: number
  readonly uncertainDurability: Map<string, UncertainDurabilityLatch>
}

declare global {
  var __hmocStewardBindingQueueV1: BindingQueueBag | undefined
}

const createFreshBag = (): BindingQueueBag => ({
  version: 1,
  tails: new Map(),
  weakStoreIds: new WeakMap(),
  nextWeakStoreId: 0,
  uncertainDurability: new Map(),
})

const isBindingQueueBag = (value: unknown): value is BindingQueueBag =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Reflect.get(value, "version") === 1 &&
  Reflect.get(value, "tails") instanceof Map &&
  Reflect.get(value, "weakStoreIds") instanceof WeakMap &&
  typeof Reflect.get(value, "nextWeakStoreId") === "number" &&
  Reflect.get(value, "uncertainDurability") instanceof Map

const bindingQueueBag = (): BindingQueueBag => {
  const existing: unknown = globalThis.__hmocStewardBindingQueueV1
  if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) {
    if (Reflect.get(existing, "version") !== 1) Reflect.set(existing, "version", 1)
    if (!(Reflect.get(existing, "tails") instanceof Map)) {
      Reflect.set(existing, "tails", new Map<string, Promise<void>>())
    }
    if (!(Reflect.get(existing, "weakStoreIds") instanceof WeakMap)) {
      Reflect.set(existing, "weakStoreIds", new WeakMap<object, number>())
    }
    const rawNext: unknown = Reflect.get(existing, "nextWeakStoreId")
    if (typeof rawNext !== "number" || !Number.isSafeInteger(rawNext) || rawNext < 0) {
      Reflect.set(existing, "nextWeakStoreId", 0)
    }
    if (!(Reflect.get(existing, "uncertainDurability") instanceof Map)) {
      Reflect.set(existing, "uncertainDurability", new Map<string, UncertainDurabilityLatch>())
    }
    if (isBindingQueueBag(existing)) return existing
  }
  const fresh = createFreshBag()
  globalThis.__hmocStewardBindingQueueV1 = fresh
  return fresh
}

interface ResolvedQueueKey {
  readonly fullKey: string
  readonly storeNamespace: string
  readonly workspaceKey: string
  readonly storageKey: string
}

const storeNamespaceFor = (bag: BindingQueueBag, storage: NativeDelegationStore): string => {
  const scope = storage.lockScope
  if (typeof scope === "string" && scope.length > 0) return `scope:${scope}`
  let weakId = bag.weakStoreIds.get(storage)
  if (weakId === undefined) {
    weakId = ++bag.nextWeakStoreId
    bag.weakStoreIds.set(storage, weakId)
  }
  return `weak:${weakId}`
}

const resolveQueueKey = (
  bag: BindingQueueBag,
  storage: NativeDelegationStore,
  cwd: string,
  storageKey: string,
): ResolvedQueueKey => {
  const storeNamespace = storeNamespaceFor(bag, storage)
  const workspaceKey = normalizeWorkspaceIdentity(cwd)
  return {
    fullKey: JSON.stringify([storeNamespace, workspaceKey, storageKey]),
    storeNamespace,
    workspaceKey,
    storageKey,
  }
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

const orderedUniqueKeys = (
  bag: BindingQueueBag,
  storage: NativeDelegationStore,
  cwd: string,
  storageKeys: readonly string[],
): ResolvedQueueKey[] => {
  const byFull = new Map<string, ResolvedQueueKey>()
  for (const storageKey of storageKeys) {
    const entry = resolveQueueKey(bag, storage, cwd, storageKey)
    if (!byFull.has(entry.fullKey)) byFull.set(entry.fullKey, entry)
  }
  return [...byFull.values()].sort(
    (a, b) =>
      compareCodeUnits(a.storeNamespace, b.storeNamespace) ||
      compareCodeUnits(a.workspaceKey, b.workspaceKey) ||
      compareCodeUnits(a.storageKey, b.storageKey),
  )
}

export const withStorageKeysLock = async <T>(
  storage: NativeDelegationStore,
  cwd: string,
  storageKeys: readonly string[],
  fn: () => Promise<T>,
): Promise<T> => {
  const bag = bindingQueueBag()
  const ordered = orderedUniqueKeys(bag, storage, cwd, storageKeys)
  const acquired: Array<{
    readonly fullKey: string
    readonly tail: Promise<void>
    readonly release: () => void
  }> = []
  try {
    for (const entry of ordered) {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const previous = bag.tails.get(entry.fullKey)
      const nextTail = previous === undefined ? gate : previous.then(() => gate, () => gate)
      bag.tails.set(entry.fullKey, nextTail)
      acquired.push({ fullKey: entry.fullKey, tail: nextTail, release })
      if (previous !== undefined) {
        await previous.then(() => undefined, () => undefined)
      }
    }
    return await fn()
  } finally {
    for (let index = acquired.length - 1; index >= 0; index -= 1) {
      const item = acquired[index]!
      item.release()
      if (bag.tails.get(item.fullKey) === item.tail) {
        bag.tails.delete(item.fullKey)
      }
    }
  }
}

export const latchUncertainDurability = (
  storage: NativeDelegationStore,
  cwd: string,
  storageKeys: readonly string[],
  details: {
    readonly reason: string
    readonly sessionID?: string
    readonly canonicalKey?: string
    readonly pendingSwitchKey?: string
    readonly preserveKey?: string
    readonly expectedPredecessor?: UncertainPredecessorSnapshot
  },
): void => {
  const bag = bindingQueueBag()
  const latchedAt = Date.now()
  for (const entry of orderedUniqueKeys(bag, storage, cwd, storageKeys)) {
    bag.uncertainDurability.set(entry.fullKey, {
      fullKey: entry.fullKey,
      storageKey: entry.storageKey,
      reason: details.reason,
      latchedAt,
      ...(details.sessionID === undefined ? {} : { sessionID: details.sessionID }),
      ...(details.canonicalKey === undefined ? {} : { canonicalKey: details.canonicalKey }),
      ...(details.pendingSwitchKey === undefined ? {} : { pendingSwitchKey: details.pendingSwitchKey }),
      ...(details.preserveKey === undefined ? {} : { preserveKey: details.preserveKey }),
      ...(details.expectedPredecessor === undefined ? {} : { expectedPredecessor: details.expectedPredecessor }),
    })
  }
}

export const getUncertainDurability = (
  storage: NativeDelegationStore,
  cwd: string,
  storageKeys: readonly string[],
): UncertainDurabilityLatch | undefined => {
  const bag = bindingQueueBag()
  for (const entry of orderedUniqueKeys(bag, storage, cwd, storageKeys)) {
    const latch = bag.uncertainDurability.get(entry.fullKey)
    if (latch !== undefined) return latch
  }
  return undefined
}

export const collectUncertainDurabilityLatches = (
  storage: NativeDelegationStore,
  cwd: string,
  storageKeys: readonly string[],
): readonly UncertainDurabilityLatch[] => {
  const bag = bindingQueueBag()
  const found: UncertainDurabilityLatch[] = []
  for (const entry of orderedUniqueKeys(bag, storage, cwd, storageKeys)) {
    const latch = bag.uncertainDurability.get(entry.fullKey)
    if (latch !== undefined) found.push(latch)
  }
  return found
}

export const clearUncertainDurability = (
  storage: NativeDelegationStore,
  cwd: string,
  storageKeys: readonly string[],
): void => {
  const bag = bindingQueueBag()
  for (const entry of orderedUniqueKeys(bag, storage, cwd, storageKeys)) {
    bag.uncertainDurability.delete(entry.fullKey)
  }
}
