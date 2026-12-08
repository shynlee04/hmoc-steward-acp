import { createScopedLockPool } from "../core/scoped-lock"
import {
  clearGranularDenies,
  DEFAULT_GRANULAR_DENY_POLICY,
  findGranularDeny,
  GRANULAR_DENY_KV_KEY,
  parseGranularDenyDocument,
  pruneGranularDeniesForHarness,
  removeGranularDeny,
  upsertGranularDeny,
  type GranularDenyDocument,
  type GranularDenyPolicy,
  type GranularDenyRecord,
} from "../core/granular-deny-store"
import { workspaceIdentity } from "../cross-os-platform"
import { normalizeGranularDenyAccount } from "../core/granular-deny-store"
import type { NativeDelegationStore } from "./provider-types"

export interface GranularDenyFilter {
  readonly projectRoot?: string
  readonly accountId?: string
  readonly harnessId?: string
}

export interface GranularDenyStore {
  readonly policy: GranularDenyPolicy
  readonly list: (filter?: GranularDenyFilter) => Promise<readonly GranularDenyRecord[]>
  readonly match: (lookup: {
    readonly harnessId: string
    readonly projectRoot: string
    readonly accountId?: string
    readonly action: string
    readonly resource: string
  }) => Promise<GranularDenyRecord | undefined>
  readonly record: (input: {
    readonly harnessId: string
    readonly projectRoot: string
    readonly accountId?: string
    readonly action: string
    readonly resource: string
  }) => Promise<GranularDenyRecord | undefined>
  readonly clear: (id: string) => Promise<boolean>
  readonly clearAll: (filter?: GranularDenyFilter) => Promise<number>
  readonly pruneRemovedAccounts: (harnessId: string, survivingAccountIds: readonly string[]) => Promise<number>
}

const sharedLocks = createScopedLockPool()

export const createGranularDenyKvStore = (
  storage: Pick<NativeDelegationStore, "get" | "set" | "lockScope">,
  options?: { readonly platform?: string; readonly policy?: GranularDenyPolicy },
): GranularDenyStore => {
  const platform = options?.platform
  const policy = options?.policy ?? DEFAULT_GRANULAR_DENY_POLICY

  const readDoc = async (): Promise<GranularDenyDocument> => {
    const raw = await storage.get(GRANULAR_DENY_KV_KEY)
    const parsed = parseGranularDenyDocument(raw, platform)
    if (!parsed.ok) {
      throw new Error(`granular deny KV store corrupt at "${GRANULAR_DENY_KV_KEY}": ${parsed.reason}`)
    }
    return parsed.document
  }

  const writeDoc = async (doc: GranularDenyDocument): Promise<void> => {
    await storage.set(GRANULAR_DENY_KV_KEY, doc)
  }

  return {
    policy,
    list: async (filter) => {
      const doc = await readDoc()
      if (filter === undefined) return doc.entries
      const targetRoot = filter.projectRoot === undefined ? undefined : workspaceIdentity(filter.projectRoot, platform)
      const targetAccount = filter.accountId === undefined ? undefined : normalizeGranularDenyAccount(filter.accountId)
      const targetHarness = filter.harnessId?.trim()
      return doc.entries.filter((entry) =>
        (targetRoot === undefined || entry.projectRoot === targetRoot) &&
        (targetAccount === undefined || entry.accountId === targetAccount) &&
        (targetHarness === undefined || entry.harnessId === targetHarness))
    },
    match: async (lookup) => {
      const doc = await readDoc()
      return findGranularDeny(doc, { ...lookup, ...(platform === undefined ? {} : { platform }) })
    },
    record: (input) =>
      sharedLocks.run(storage, GRANULAR_DENY_KV_KEY, async () => {
        const doc = await readDoc()
        const { document, record } = upsertGranularDeny(doc, {
          ...input,
          ...(platform === undefined ? {} : { platform }),
        })
        if (record !== undefined) await writeDoc(document)
        return record
      }),
    clear: (id) =>
      sharedLocks.run(storage, GRANULAR_DENY_KV_KEY, async () => {
        const doc = await readDoc()
        const { document, removed } = removeGranularDeny(doc, id)
        if (removed) await writeDoc(document)
        return removed
      }),
    clearAll: (filter) =>
      sharedLocks.run(storage, GRANULAR_DENY_KV_KEY, async () => {
        const doc = await readDoc()
        const { document, removedCount } = clearGranularDenies(
          doc,
          filter === undefined ? undefined : { ...filter, ...(platform === undefined ? {} : { platform }) },
        )
        if (removedCount > 0) await writeDoc(document)
        return removedCount
      }),
    pruneRemovedAccounts: (harnessId, survivingAccountIds) =>
      sharedLocks.run(storage, GRANULAR_DENY_KV_KEY, async () => {
        const doc = await readDoc()
        const { document, removedCount } = pruneGranularDeniesForHarness(doc, harnessId, survivingAccountIds)
        if (removedCount > 0) await writeDoc(document)
        return removedCount
      }),
  }
}
