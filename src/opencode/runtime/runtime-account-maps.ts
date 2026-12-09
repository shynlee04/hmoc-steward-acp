const DEFAULT_ACCOUNT_KEY = "default"

export const accountKeyOf = (accountId: string | undefined): string =>
  accountId === undefined ? DEFAULT_ACCOUNT_KEY : accountId

export const foreignAttachmentKey = (accountKey: string, foreignSessionID: string): string =>
  `${accountKey}\0${foreignSessionID}`

const splitForeignAttachmentKey = (
  compoundKey: string,
): readonly [accountKey: string, foreignSessionID: string] | undefined => {
  const sep = compoundKey.indexOf("\0")
  if (sep < 0) return undefined
  return [compoundKey.slice(0, sep), compoundKey.slice(sep + 1)]
}

/**
 * Partitioned Map keyed by `(accountKeyOf(accountId), bareKey)`.
 * Implements `Map<string, V>` so existing single-account call sites and
 * tests continue to work without passing `accountId`, while account-aware
 * callers read/write strictly within one account's partition and never cross
 * into another account's identical foreign session ID.
 */
export class AccountPartitionedMap<V> implements Map<string, V> {
  private readonly scoped = new Map<string, V>()
  private readonly bareToAccounts = new Map<string, Set<string>>()
  private readonly unscoped = new Map<string, V>()
  readonly [Symbol.toStringTag] = "AccountPartitionedMap"

  setFor(accountId: string | undefined, key: string, value: V): this {
    const ak = accountKeyOf(accountId)
    this.unscoped.delete(key)
    this.scoped.set(foreignAttachmentKey(ak, key), value)
    let owners = this.bareToAccounts.get(key)
    if (owners === undefined) {
      owners = new Set()
      this.bareToAccounts.set(key, owners)
    }
    owners.add(ak)
    return this
  }

  getFor(accountId: string | undefined, key: string): V | undefined {
    const ak = accountKeyOf(accountId)
    const compound = foreignAttachmentKey(ak, key)
    if (this.scoped.has(compound)) return this.scoped.get(compound)
    if (this.bareToAccounts.has(key)) return undefined
    return this.unscoped.get(key)
  }

  hasFor(accountId: string | undefined, key: string): boolean {
    const ak = accountKeyOf(accountId)
    if (this.scoped.has(foreignAttachmentKey(ak, key))) return true
    if (this.bareToAccounts.has(key)) return false
    return this.unscoped.has(key)
  }

  deleteFor(accountId: string | undefined, key: string): boolean {
    const ak = accountKeyOf(accountId)
    const compound = foreignAttachmentKey(ak, key)
    const removedScoped = this.scoped.delete(compound)
    if (removedScoped) {
      const owners = this.bareToAccounts.get(key)
      if (owners !== undefined) {
        owners.delete(ak)
        if (owners.size === 0) this.bareToAccounts.delete(key)
      }
      return true
    }
    if (this.bareToAccounts.has(key)) return false
    return this.unscoped.delete(key)
  }

  scopedEntries(): readonly (readonly [accountKey: string | undefined, key: string, value: V])[] {
    const rows: Array<readonly [string | undefined, string, V]> = []
    for (const [key, value] of this.unscoped.entries()) {
      rows.push([undefined, key, value])
    }
    for (const [compound, value] of this.scoped.entries()) {
      const split = splitForeignAttachmentKey(compound)
      if (split !== undefined) {
        rows.push([split[0], split[1], value])
      }
    }
    return rows
  }

  clear(): void {
    this.unscoped.clear()
    this.scoped.clear()
    this.bareToAccounts.clear()
  }

  delete(key: string): boolean {
    let removed = this.unscoped.delete(key)
    const owners = this.bareToAccounts.get(key)
    if (owners !== undefined) {
      for (const ak of owners) {
        if (this.scoped.delete(foreignAttachmentKey(ak, key))) removed = true
      }
      this.bareToAccounts.delete(key)
    }
    return removed
  }

  forEach(callbackfn: (value: V, key: string, map: Map<string, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.entries()) {
      callbackfn.call(thisArg, value, key, this)
    }
  }

  get(key: string): V | undefined {
    if (this.unscoped.has(key)) return this.unscoped.get(key)
    const owners = this.bareToAccounts.get(key)
    if (owners === undefined || owners.size === 0) return undefined
    if (owners.has(DEFAULT_ACCOUNT_KEY)) {
      return this.scoped.get(foreignAttachmentKey(DEFAULT_ACCOUNT_KEY, key))
    }
    if (owners.size === 1) {
      const first = owners.values().next().value
      return first === undefined ? undefined : this.scoped.get(foreignAttachmentKey(first, key))
    }
    return undefined
  }

  has(key: string): boolean {
    if (this.unscoped.has(key)) return true
    const owners = this.bareToAccounts.get(key)
    return owners !== undefined && owners.size > 0
  }

  set(key: string, value: V): this {
    const owners = this.bareToAccounts.get(key)
    if (owners !== undefined && owners.size === 1) {
      const first = owners.values().next().value
      if (first !== undefined) {
        this.scoped.set(foreignAttachmentKey(first, key), value)
        return this
      }
    }
    if (owners !== undefined && owners.size > 1) {
      return this.setFor(DEFAULT_ACCOUNT_KEY, key, value)
    }
    this.unscoped.set(key, value)
    return this
  }

  get size(): number {
    return this.unscoped.size + this.scoped.size
  }

  private flatPairs(): [string, V][] {
    const out: [string, V][] = []
    for (const entry of this.unscoped.entries()) out.push(entry)
    for (const [compound, value] of this.scoped.entries()) {
      const split = splitForeignAttachmentKey(compound)
      if (split !== undefined) out.push([split[1], value])
    }
    return out
  }

  entries(): MapIterator<[string, V]> {
    return this.flatPairs().values()
  }

  keys(): MapIterator<string> {
    return this.flatPairs().map(([k]) => k).values()
  }

  values(): MapIterator<V> {
    return this.flatPairs().map(([, v]) => v).values()
  }

  getOrInsert(key: string, defaultValue: V): V {
    for (const [k, v] of this.entries()) {
      if (k === key) return v
    }
    this.set(key, defaultValue)
    return defaultValue
  }

  getOrInsertComputed(key: string, callbackFunction: (key: string) => V): V {
    for (const [k, v] of this.entries()) {
      if (k === key) return v
    }
    const value = callbackFunction(key)
    this.set(key, value)
    return value
  }

  [Symbol.iterator](): MapIterator<[string, V]> {
    return this.entries()
  }
}

export const mapGet = <V>(
  map: AccountPartitionedMap<V>,
  key: string,
  accountId?: string,
  scoped = accountId !== undefined,
): V | undefined => (scoped ? map.getFor(accountId, key) : map.get(key))

export const mapHas = <V>(
  map: AccountPartitionedMap<V>,
  key: string,
  accountId?: string,
  scoped = accountId !== undefined,
): boolean => (scoped ? map.hasFor(accountId, key) : map.has(key))

export const mapSet = <V>(
  map: AccountPartitionedMap<V>,
  key: string,
  value: V,
  accountId?: string,
  scoped = accountId !== undefined,
): void => {
  if (scoped) map.setFor(accountId, key, value)
  else map.set(key, value)
}

export const mapDelete = <V>(
  map: AccountPartitionedMap<V>,
  key: string,
  accountId?: string,
  scoped = accountId !== undefined,
): boolean => (scoped ? map.deleteFor(accountId, key) : map.delete(key))

