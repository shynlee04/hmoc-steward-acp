import { isOwnedTrajectoryBinding } from "../../core/native-binding"
import { TurnAuthorityRevokedError, type TurnKey } from "../../core/turn-authority"
import type { OwnedTrajectoryBinding, SessionBinding, SessionBindingRead, VerbatimBinding } from "../provider-types"
import {
  BINDING_PREFIX,
  PENDING_SWITCH_PREFIX,
  ROOT_BINDING_PREFIX,
  readSessionBindingDocument,
  switchedOutKeyFor,
} from "./binding-format"
import {
  StorageDurabilityUncertainError,
  clearUncertainDurability,
  collectUncertainDurabilityLatches,
  getUncertainDurability,
  latchUncertainDurability,
  withStorageKeysLock,
  type UncertainPredecessorSnapshot,
} from "./binding-write-queue"
import { journal } from "./journal"
import { mapGet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

export { StorageDurabilityUncertainError }

export type SessionBindingMutation = (current: SessionBindingRead) => SessionBinding | undefined

export interface BindingGuardOptions {
  readonly checkAuthority?: () => boolean
  readonly afterSetCheckAuthority?: () => boolean
  readonly turnKey?: TurnKey
  readonly pendingSwitchKey?: string
}

const MAX_ARCHIVE_DISCOVERY_RETRIES = 4

const assertCertain = (runtime: ProviderRuntime, keys: readonly string[]): void => {
  const latch = getUncertainDurability(runtime.options.storage, runtime.options.cwd, keys)
  if (latch !== undefined) throw new StorageDurabilityUncertainError(keys, latch.reason)
}

const revokedError = (options: BindingGuardOptions | undefined, key: string, reason: string): TurnAuthorityRevokedError =>
  new TurnAuthorityRevokedError(options?.turnKey ?? { sessionID: key, generation: 0, turnId: "" }, reason)

const assertAuthority = (options: BindingGuardOptions | undefined, key: string, reason: string): void => {
  if (options?.checkAuthority !== undefined && !options.checkAuthority()) throw revokedError(options, key, reason)
}

const foldServingWitness = (runtime: ProviderRuntime, record: SessionBinding): SessionBinding => {
  const recordAccountId = isOwnedTrajectoryBinding(record)
    ? record.accountId
    : runtime.childAccountIds.get(record.childSessionID)
  const recordScoped = isOwnedTrajectoryBinding(record) || runtime.childAccountIds.has(record.childSessionID)
  const ownsLiveClaim =
    mapGet(runtime.foreignToChild, record.foreignSessionID, recordAccountId, recordScoped) === record.childSessionID
  const witness =
    (ownsLiveClaim
      ? mapGet(runtime.servingWitnesses, record.foreignSessionID, recordAccountId, recordScoped)
      : undefined) ?? record.servingWitness
  return { ...record, ...(witness === undefined ? {} : { servingWitness: witness }) }
}

const snapshotOf = (read: Extract<SessionBindingRead, { readonly kind: "ok" }>): UncertainPredecessorSnapshot => ({
  childSessionID: read.binding.childSessionID,
  harness: read.binding.harness,
  foreignSessionID: read.binding.foreignSessionID,
  turn: read.binding.turn,
  record: read.record,
})

const sameRowIdentity = (a: SessionBinding, b: UncertainPredecessorSnapshot): boolean =>
  a.childSessionID === b.childSessionID &&
  a.harness === b.harness &&
  a.foreignSessionID === b.foreignSessionID &&
  a.turn === b.turn

const rollbackLostAuthorityUnderLock = async (
  runtime: ProviderRuntime,
  input: {
    readonly key: string
    readonly sessionID: string
    readonly previous: SessionBindingRead
    readonly pendingSwitchKey?: string
    readonly preserveKey?: string
    readonly reason: string
    readonly cause?: unknown
  },
): Promise<void> => {
  const { key, sessionID, previous, pendingSwitchKey, preserveKey, reason, cause } = input
  const affectedKeys = pendingSwitchKey === undefined ? [key] : [key, pendingSwitchKey]
  const latchAndThrow = (repairReason: string, repairError: unknown): never => {
    latchUncertainDurability(runtime.options.storage, runtime.options.cwd, affectedKeys, {
      reason: repairReason, sessionID, canonicalKey: key,
      ...(pendingSwitchKey === undefined ? {} : { pendingSwitchKey }),
      ...(preserveKey === undefined ? {} : { preserveKey }),
      ...(previous.kind === "ok" ? { expectedPredecessor: snapshotOf(previous) } : {}),
    })
    journal(runtime, {
      event: "storage-durability-uncertain", session: sessionID, keys: affectedKeys,
      reason: repairReason, message: repairError instanceof Error ? repairError.message : String(repairError),
    })
    throw new StorageDurabilityUncertainError(affectedKeys, repairReason, repairError)
  }
  try {
    if (previous.kind === "ok" && previous.binding.childSessionID === sessionID) {
      await runtime.options.storage.set(key, previous.record)
      return
    }
    if (previous.kind === "absent") {
      await runtime.options.storage.remove(key)
      return
    }
    latchAndThrow(`${reason}:predecessor-identity-unverifiable`, cause ?? new Error("predecessor identity unverifiable"))
  } catch (repairError) {
    if (repairError instanceof StorageDurabilityUncertainError) throw repairError
    latchAndThrow(`${reason}:predecessor-repair-failed`, repairError)
  }
}

const archivePredecessorUnderLock = async (
  runtime: ProviderRuntime,
  input: {
    readonly key: string
    readonly previous: Extract<SessionBindingRead, { readonly kind: "ok" }>
    readonly record: SessionBinding
    readonly lockedKeys: readonly string[]
    readonly options?: BindingGuardOptions
    readonly wrapError: boolean
  },
): Promise<{ readonly kind: "ok"; readonly preserveKey: string } | { readonly kind: "retry"; readonly nextKeys: string[] }> => {
  const { key, previous, record, lockedKeys, options, wrapError } = input
  const preserveKey = switchedOutKeyFor(
    previous.binding.childSessionID,
    previous.binding.harness,
    previous.binding.foreignSessionID,
  )
  if (!lockedKeys.includes(preserveKey)) return { kind: "retry", nextKeys: [...lockedKeys, preserveKey] }
  if (!runtime.preservedCanonicalSwitches.has(preserveKey)) {
    try {
      const existing = await runtime.options.storage.get(preserveKey)
      assertAuthority(options, key, "before-preserve")
      if (existing === undefined) await runtime.options.storage.set(preserveKey, previous.record)
    } catch (error) {
      if (error instanceof TurnAuthorityRevokedError || !wrapError) throw error
      const detail = error instanceof Error ? error.message : String(error)
      journal(runtime, {
        event: "switch", outcome: "preserve-refused", childSession: record.childSessionID,
        replacedHarness: previous.binding.harness, harness: record.harness, cause: "write-failed",
      })
      throw new Error(`native delegation: canonical write for ${record.childSessionID} cannot preserve ${preserveKey} — refused before the overwrite (${detail})`)
    }
    runtime.preservedCanonicalSwitches.add(preserveKey)
    journal(runtime, {
      event: "switch", outcome: "preserved", childSession: record.childSessionID,
      replacedHarness: previous.binding.harness, harness: record.harness,
    })
  }
  return { kind: "ok", preserveKey }
}

const setWithAuthorityGuardUnderLock = async (
  runtime: ProviderRuntime,
  input: {
    readonly key: string
    readonly record: SessionBinding
    readonly previous: SessionBindingRead
    readonly options?: BindingGuardOptions
    readonly preserveKey?: string
    readonly reasonPrefix: string
  },
): Promise<void> => {
  const { key, record, previous, options, preserveKey, reasonPrefix } = input
  assertAuthority(options, key, `${reasonPrefix}:before-set`)
  const payload = foldServingWitness(runtime, record)
  const afterSetCheck = options?.afterSetCheckAuthority ?? options?.checkAuthority
  try {
    await runtime.options.storage.set(key, payload)
  } catch (writeError) {
    if (afterSetCheck !== undefined && !afterSetCheck()) {
      await rollbackLostAuthorityUnderLock(runtime, {
        key, sessionID: record.childSessionID, previous,
        ...(options?.pendingSwitchKey === undefined ? {} : { pendingSwitchKey: options.pendingSwitchKey }),
        ...(preserveKey === undefined ? {} : { preserveKey }),
        reason: `${reasonPrefix}-write-failed`, cause: writeError,
      })
      throw revokedError(options, key, `${reasonPrefix}:after-failed-set`)
    }
    throw writeError
  }
  if (afterSetCheck !== undefined && !afterSetCheck()) {
    await rollbackLostAuthorityUnderLock(runtime, {
      key, sessionID: record.childSessionID, previous,
      ...(options?.pendingSwitchKey === undefined ? {} : { pendingSwitchKey: options.pendingSwitchKey }),
      ...(preserveKey === undefined ? {} : { preserveKey }),
      reason: `${reasonPrefix}-lost-authority`,
    })
    throw revokedError(options, key, `${reasonPrefix}:after-set`)
  }
}

export const persistBinding = async (
  runtime: ProviderRuntime,
  key: string,
  proposed: SessionBinding | SessionBindingMutation,
  options?: BindingGuardOptions,
): Promise<void> => {
  let lockedKeys: string[] = [key]
  for (let attempt = 0; attempt <= MAX_ARCHIVE_DISCOVERY_RETRIES; attempt += 1) {
    const step = await withStorageKeysLock(runtime.options.storage, runtime.options.cwd, lockedKeys, async () => {
      assertCertain(runtime, lockedKeys)
      assertAuthority(options, key, "before-read")
      const isPendingSwitch = key.startsWith(PENDING_SWITCH_PREFIX)
      const previous = await runtime.options.storage.get(key).then((raw) => readSessionBindingDocument(raw)).catch(() => undefined)
      assertAuthority(options, key, "after-read")
      const record = typeof proposed === "function"
        ? (() => {
            if (previous === undefined) throw new Error(`native delegation: cannot read foreign-subagent binding at ${key}`)
            return proposed(previous)
          })()
        : proposed
      if (record === undefined) return { kind: "done" as const }
      let preserveKey: string | undefined
      if (!isPendingSwitch) {
        if (previous === undefined || previous.kind === "corrupt") {
          journal(runtime, {
            event: "switch",
            outcome: "preserve-refused",
            childSession: record.childSessionID,
            harness: record.harness,
            cause: previous === undefined ? "unreadable" : "corrupt",
          })
          throw new Error(
            `native delegation: canonical write for ${record.childSessionID} cannot read the row it would replace — refused before the overwrite so no prior trajectory is lost`,
          )
        }
        if (
          previous.kind === "ok" &&
          (previous.binding.harness !== record.harness || previous.binding.foreignSessionID !== record.foreignSessionID)
        ) {
          const archived = await archivePredecessorUnderLock(runtime, {
            key,
            previous,
            record,
            lockedKeys,
            ...(options === undefined ? {} : { options }),
            wrapError: true,
          })
          if (archived.kind === "retry") return archived
          preserveKey = archived.preserveKey
        }
      }
      await setWithAuthorityGuardUnderLock(runtime, {
        key,
        record,
        previous: previous ?? { kind: "corrupt" },
        ...(options === undefined ? {} : { options }),
        ...(preserveKey === undefined ? {} : { preserveKey }),
        reasonPrefix: "persist",
      })
      if (!isPendingSwitch) runtime.admittedKeys.set(record.childSessionID, key)
      return { kind: "done" as const }
    })
    if (step.kind === "done") return
    lockedKeys = step.nextKeys
  }
  throw new Error(`native delegation: canonical write for ${key} exceeded archive-key lock retries`)
}

export const promotePendingSwitchBinding = async (
  runtime: ProviderRuntime,
  input: {
    readonly canonicalKey: string
    readonly pendingSwitchKey: string
    readonly candidate: OwnedTrajectoryBinding
    readonly expectedPredecessor?: { readonly foreignSessionID: string; readonly turn: number }
    readonly checkAuthority?: () => boolean
    readonly turnKey?: TurnKey
  },
): Promise<void> => {
  const { canonicalKey, pendingSwitchKey, candidate, expectedPredecessor } = input
  const guard: BindingGuardOptions = {
    ...(input.checkAuthority === undefined ? {} : { checkAuthority: input.checkAuthority }),
    ...(input.turnKey === undefined ? {} : { turnKey: input.turnKey }),
    pendingSwitchKey,
  }
  let lockedKeys: string[] = [canonicalKey, pendingSwitchKey]
  for (let attempt = 0; attempt <= MAX_ARCHIVE_DISCOVERY_RETRIES; attempt += 1) {
    const step = await withStorageKeysLock(runtime.options.storage, runtime.options.cwd, lockedKeys, async () => {
      assertCertain(runtime, lockedKeys)
      assertAuthority(guard, canonicalKey, "before-promotion-read")
      const previous = await runtime.options.storage.get(canonicalKey).then((raw) => readSessionBindingDocument(raw)).catch(() => undefined)
      assertAuthority(guard, canonicalKey, "after-promotion-read")
      if (previous === undefined || previous.kind === "corrupt") {
        throw new Error(`native delegation: canonical promotion for ${candidate.childSessionID} cannot read the row it would replace — refused before the overwrite`)
      }
      if (
        expectedPredecessor !== undefined &&
        (previous.kind !== "ok" ||
          previous.binding.foreignSessionID !== expectedPredecessor.foreignSessionID ||
          previous.binding.turn !== expectedPredecessor.turn)
      ) {
        throw new Error(`native delegation: canonical promotion for ${candidate.childSessionID} refused — canonical predecessor moved before promotion`)
      }
      let preserveKey: string | undefined
      if (
        previous.kind === "ok" &&
        (previous.binding.harness !== candidate.harness || previous.binding.foreignSessionID !== candidate.foreignSessionID)
      ) {
        const archived = await archivePredecessorUnderLock(runtime, {
          key: canonicalKey,
          previous,
          record: candidate,
          lockedKeys,
          options: guard,
          wrapError: false,
        })
        if (archived.kind === "retry") return archived
        preserveKey = archived.preserveKey
      }
      await setWithAuthorityGuardUnderLock(runtime, {
        key: canonicalKey,
        record: candidate,
        previous,
        options: guard,
        ...(preserveKey === undefined ? {} : { preserveKey }),
        reasonPrefix: "promotion",
      })
      runtime.admittedKeys.set(candidate.childSessionID, canonicalKey)
      await runtime.options.storage.remove(pendingSwitchKey).catch(() => {})
      return { kind: "done" as const }
    })
    if (step.kind === "done") return
    lockedKeys = step.nextKeys
  }
  throw new Error(`native delegation: switch promotion for ${canonicalKey} exceeded archive-key lock retries`)
}

export const readBindingKey = (runtime: ProviderRuntime, key: string): Promise<unknown> =>
  withStorageKeysLock(runtime.options.storage, runtime.options.cwd, [key], async () => {
    assertCertain(runtime, [key])
    return runtime.options.storage.get(key)
  })

export const removeBindingKey = (runtime: ProviderRuntime, key: string, options?: BindingGuardOptions): Promise<void> =>
  withStorageKeysLock(runtime.options.storage, runtime.options.cwd, [key], async () => {
    assertCertain(runtime, [key])
    assertAuthority(options, key, "before-remove")
    await runtime.options.storage.remove(key)
  })

export const preserveBindingCopy = (
  runtime: ProviderRuntime,
  input: {
    readonly sourceKey: string
    readonly preserveKey: string
    readonly fallbackRecord?: VerbatimBinding
    readonly requireOkSource?: boolean
    readonly checkAuthority?: () => boolean
    readonly turnKey?: TurnKey
  },
): Promise<{ readonly wrote: boolean; readonly source: SessionBindingRead }> =>
  withStorageKeysLock(runtime.options.storage, runtime.options.cwd, [input.sourceKey, input.preserveKey], async () => {
    assertCertain(runtime, [input.sourceKey, input.preserveKey])
    assertAuthority(input, input.sourceKey, "before-preserve-read")
    const source = readSessionBindingDocument(await runtime.options.storage.get(input.sourceKey))
    assertAuthority(input, input.sourceKey, "after-preserve-read")
    if (input.requireOkSource === true && source.kind !== "ok") throw new Error(`the replaced row is ${source.kind}`)
    const recordToPreserve = source.kind === "ok" ? source.record : input.fallbackRecord
    if (recordToPreserve === undefined) return { wrote: false, source }
    const existing = await runtime.options.storage.get(input.preserveKey)
    assertAuthority(input, input.preserveKey, "before-preserve-set")
    if (existing !== undefined) return { wrote: false, source }
    await runtime.options.storage.set(input.preserveKey, recordToPreserve)
    return { wrote: true, source }
  })

export const adoptLegacyRootBinding = (
  runtime: ProviderRuntime,
  input: {
    readonly legacyKey: string
    readonly rootKey: string
    readonly childSessionID: string
    readonly checkAuthority?: () => boolean
    readonly turnKey?: TurnKey
  },
): Promise<
  | { readonly kind: "absent" }
  | { readonly kind: "corrupt"; readonly key: string }
  | { readonly kind: "mismatch"; readonly storedChild: string; readonly foreignSession: string }
  | { readonly kind: "adopted"; readonly binding: SessionBinding }
  | { readonly kind: "existing-root"; readonly binding: SessionBinding }
> =>
  withStorageKeysLock(runtime.options.storage, runtime.options.cwd, [input.legacyKey, input.rootKey], async () => {
    assertCertain(runtime, [input.legacyKey, input.rootKey])
    assertAuthority(input, input.rootKey, "before-legacy-adopt")
    const currentRoot = readSessionBindingDocument(await runtime.options.storage.get(input.rootKey))
    if (currentRoot.kind === "corrupt") return { kind: "corrupt", key: input.rootKey }
    if (currentRoot.kind === "ok") return { kind: "existing-root", binding: currentRoot.binding }
    const legacy = readSessionBindingDocument(await runtime.options.storage.get(input.legacyKey))
    assertAuthority(input, input.legacyKey, "after-legacy-read")
    if (legacy.kind === "absent") return { kind: "absent" }
    if (legacy.kind === "corrupt") return { kind: "corrupt", key: input.legacyKey }
    if (legacy.binding.childSessionID !== input.childSessionID) {
      return { kind: "mismatch", storedChild: legacy.binding.childSessionID, foreignSession: legacy.binding.foreignSessionID }
    }
    assertAuthority(input, input.rootKey, "before-legacy-set")
    await runtime.options.storage.set(input.rootKey, legacy.record)
    if (input.checkAuthority !== undefined && !input.checkAuthority()) {
      await rollbackLostAuthorityUnderLock(runtime, {
        key: input.rootKey,
        sessionID: input.childSessionID,
        previous: { kind: "absent" },
        reason: "legacy-adopt-lost-authority",
      })
      throw revokedError(input, input.rootKey, "after-legacy-set")
    }
    runtime.admittedKeys.set(input.childSessionID, input.rootKey)
    return { kind: "adopted", binding: legacy.binding }
  })

export const readSessionBinding = (
  runtime: ProviderRuntime,
  sessionID: string,
): Promise<{ readonly read: SessionBindingRead; readonly key: string }> => {
  const known = runtime.admittedKeys.get(sessionID)
  if (known !== undefined) {
    return withStorageKeysLock(runtime.options.storage, runtime.options.cwd, [known], async () => {
      assertCertain(runtime, [known])
      return { read: readSessionBindingDocument(await runtime.options.storage.get(known)), key: known }
    })
  }
  const childKey = `${BINDING_PREFIX}${sessionID}`
  const rootKey = `${ROOT_BINDING_PREFIX}${sessionID}`
  return withStorageKeysLock(runtime.options.storage, runtime.options.cwd, [childKey, rootKey], async () => {
    assertCertain(runtime, [childKey, rootKey])
    const root = readSessionBindingDocument(await runtime.options.storage.get(rootKey))
    if (root.kind !== "absent") return { read: root, key: rootKey }
    return { read: readSessionBindingDocument(await runtime.options.storage.get(childKey)), key: childKey }
  })
}

export const reconcileUncertainStorage = async (runtime: ProviderRuntime, sessionID: string): Promise<boolean> => {
  const baseKeys = [`${BINDING_PREFIX}${sessionID}`, `${PENDING_SWITCH_PREFIX}${sessionID}`, `${ROOT_BINDING_PREFIX}${sessionID}`]
  const initialLatches = collectUncertainDurabilityLatches(runtime.options.storage, runtime.options.cwd, baseKeys)
  if (initialLatches.length === 0) return true
  const lockKeys = new Set<string>(baseKeys)
  for (const latch of initialLatches) {
    lockKeys.add(latch.storageKey)
    if (latch.canonicalKey !== undefined) lockKeys.add(latch.canonicalKey)
    if (latch.pendingSwitchKey !== undefined) lockKeys.add(latch.pendingSwitchKey)
    if (latch.preserveKey !== undefined) lockKeys.add(latch.preserveKey)
  }
  return withStorageKeysLock(runtime.options.storage, runtime.options.cwd, [...lockKeys], async () => {
    const latches = collectUncertainDurabilityLatches(runtime.options.storage, runtime.options.cwd, [...lockKeys])
    if (latches.length === 0) return true
    const repaired = new Set<string>()
    for (const latch of latches) {
      const targetKey = latch.canonicalKey ?? latch.storageKey
      if (repaired.has(targetKey)) continue
      repaired.add(targetKey)
      const current = readSessionBindingDocument(await runtime.options.storage.get(targetKey))
      const expected = latch.expectedPredecessor
      if (expected !== undefined) {
        if (current.kind !== "ok" || !sameRowIdentity(current.binding, expected)) {
          if (latch.preserveKey !== undefined) {
            const preserved = readSessionBindingDocument(await runtime.options.storage.get(latch.preserveKey))
            if (preserved.kind !== "ok" || !sameRowIdentity(preserved.binding, expected)) return false
            await runtime.options.storage.set(targetKey, preserved.record)
          } else {
            await runtime.options.storage.set(targetKey, expected.record)
          }
        }
        const verified = readSessionBindingDocument(await runtime.options.storage.get(targetKey))
        if (verified.kind !== "ok" || !sameRowIdentity(verified.binding, expected)) return false
      } else if (current.kind === "corrupt") {
        return false
      }
    }
    clearUncertainDurability(runtime.options.storage, runtime.options.cwd, latches.map((entry) => entry.storageKey))
    journal(runtime, { event: "storage-durability-reconciled", session: sessionID, keys: latches.map((entry) => entry.storageKey) })
    return true
  })
}
