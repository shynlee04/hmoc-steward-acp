// Serializes one logical key across every module that shares the same
// storage identity. Two stores stamped with the same `lockScope` (one
// plugin storage forwarded to discovery, catalog evidence, auth state and
// provider settings) therefore converge on one queue per key instead of
// interleaving read-merge-write cycles. Unscoped test doubles fall back to
// object identity; idle keys and empty scope maps are evicted so the pool
// never grows without bound.
export interface ScopedLockable {
  readonly lockScope?: string
}

export interface ScopedLockPool {
  run<T>(target: ScopedLockable & object, key: string, fn: () => Promise<T>): Promise<T>
}

const scopeOf = (target: ScopedLockable): string | undefined =>
  typeof target.lockScope === "string" && target.lockScope !== "" ? target.lockScope : undefined

export const createScopedLockPool = (): ScopedLockPool => {
  const weakQueues = new WeakMap<object, Map<string, Promise<unknown>>>()
  const scopedQueues = new Map<string, Map<string, Promise<unknown>>>()
  return {
    run: <T>(target: ScopedLockable & object, key: string, fn: () => Promise<T>): Promise<T> => {
      const scope = scopeOf(target)
      let queues = scope === undefined ? weakQueues.get(target) : scopedQueues.get(scope)
      if (queues === undefined) {
        queues = new Map<string, Promise<unknown>>()
        if (scope === undefined) weakQueues.set(target, queues)
        else scopedQueues.set(scope, queues)
      }
      const activeQueues = queues
      const previous = activeQueues.get(key) ?? Promise.resolve()
      const run = previous.catch(() => undefined).then(fn)
      const settled = run.then(() => undefined, () => undefined)
      activeQueues.set(key, settled)
      const release = (): void => {
        if (activeQueues.get(key) === settled) activeQueues.delete(key)
        if (scope !== undefined && activeQueues.size === 0 && scopedQueues.get(scope) === activeQueues) {
          scopedQueues.delete(scope)
        }
      }
      void settled.then(release)
      return run
    },
  }
}

// Shared by `src/core/discovery.ts` and `src/opencode/runtime/catalog-evidence.ts`
// so both catalog readers merge-write the same KV key under one queue.
export const catalogEvidenceLocks: ScopedLockPool = createScopedLockPool()
