import { workspaceIdentity } from "../cross-os-platform"
import { wildcardMatch as scopeWildcardMatch } from "../host-wildcard-match.mjs"
import { asPlainRecord } from "../protocol/plain-record"
import { hasExplicitNarrowProtectedAnchorAllow, type NativePermissionRule } from "./permission-coverage"

const DEFAULT_GRANULAR_DENY_ACCOUNT = "default"
export const GRANULAR_DENY_KV_KEY = "permission-denies/v1"

const CTRL_CHARS = /[\p{Cc}]/u

export interface GranularDenyPolicy {
  readonly persistOnPlainReject: boolean
}

export const DEFAULT_GRANULAR_DENY_POLICY: GranularDenyPolicy = Object.freeze({
  persistOnPlainReject: true,
})

export interface GranularDenyKey {
  readonly harnessId: string
  readonly projectRoot: string
  readonly accountId: string
  readonly action: string
  readonly resource: string
}

export type GranularDenyRecord = {
  readonly id: string
  readonly harnessId: string
  readonly projectRoot: string
  readonly accountId: string
  readonly action: string
  readonly resource: string
  readonly createdAt: string
  readonly updatedAt: string
}

export type GranularDenyDocument = {
  readonly version: 1
  readonly entries: readonly GranularDenyRecord[]
}

const emptyGranularDenyDocument = (): GranularDenyDocument => ({
  version: 1,
  entries: [],
})

export const normalizeGranularDenyAccount = (accountId: string | undefined): string => {
  const trimmed = accountId?.trim()
  return trimmed === undefined || trimmed === "" ? DEFAULT_GRANULAR_DENY_ACCOUNT : trimmed
}

const isExactGranularDenyResource = (resource: string | undefined): resource is string => {
  if (typeof resource !== "string") return false
  if (CTRL_CHARS.test(resource)) return false
  const trimmed = resource.trim()
  return trimmed !== "" && !trimmed.includes("*") && !trimmed.includes("?")
}

const normalizeGranularDenyResource = (action: string, resource: string): string => {
  const trimmed = resource.trim()
  return action === "read" || action === "edit" ? trimmed.replaceAll("\\", "/") : trimmed
}

const normalizeGranularDenyKey = (
  input: {
    readonly harnessId: string
    readonly projectRoot: string
    readonly accountId?: string
    readonly action: string
    readonly resource: string
    readonly platform?: string
  },
): GranularDenyKey | undefined => {
  const harnessId = input.harnessId.trim()
  if (harnessId === "" || CTRL_CHARS.test(harnessId)) return undefined
  const action = input.action.trim()
  if (action === "" || CTRL_CHARS.test(action) || action.includes("*") || action.includes("?")) return undefined
  if (!isExactGranularDenyResource(input.resource)) return undefined
  const projectRootRaw = input.projectRoot.trim()
  if (projectRootRaw === "" || CTRL_CHARS.test(projectRootRaw)) return undefined
  const accountId = normalizeGranularDenyAccount(input.accountId)
  if (CTRL_CHARS.test(accountId)) return undefined
  return {
    harnessId,
    projectRoot: workspaceIdentity(projectRootRaw, input.platform),
    accountId,
    action,
    resource: normalizeGranularDenyResource(action, input.resource),
  }
}

const granularDenyKeyId = (key: GranularDenyKey): string =>
  JSON.stringify([key.harnessId, key.projectRoot, key.accountId, key.action, key.resource])

export type ParsedGranularDenyDocument =
  | { readonly ok: true; readonly document: GranularDenyDocument }
  | { readonly ok: false; readonly reason: string }

export const parseGranularDenyDocument = (raw: unknown, platform?: string): ParsedGranularDenyDocument => {
  if (raw === undefined) {
    return { ok: true, document: emptyGranularDenyDocument() }
  }
  const rec = asPlainRecord(raw)
  if (rec === undefined || rec.version !== 1 || !Array.isArray(rec.entries)) {
    return { ok: false, reason: "invalid granular deny document schema (expected version: 1 and entries array)" }
  }
  const byId = new Map<string, GranularDenyRecord>()
  for (const item of rec.entries) {
    const entry = asPlainRecord(item)
    if (
      entry === undefined ||
      typeof entry.harnessId !== "string" || entry.harnessId.trim() === "" ||
      typeof entry.projectRoot !== "string" ||
      typeof entry.accountId !== "string" ||
      typeof entry.action !== "string" ||
      typeof entry.resource !== "string" ||
      typeof entry.createdAt !== "string" ||
      typeof entry.updatedAt !== "string"
    ) {
      return { ok: false, reason: "granular deny document contains malformed entry" }
    }
    const key = normalizeGranularDenyKey({
      harnessId: entry.harnessId,
      projectRoot: entry.projectRoot,
      accountId: entry.accountId,
      action: entry.action,
      resource: entry.resource,
      ...(platform === undefined ? {} : { platform }),
    })
    if (key === undefined) {
      return { ok: false, reason: "granular deny document contains invalid entry key" }
    }
    const id = granularDenyKeyId(key)
    byId.set(id, {
      id,
      ...key,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    })
  }
  return { ok: true, document: { version: 1, entries: [...byId.values()] } }
}

export const findGranularDeny = (
  doc: GranularDenyDocument,
  lookup: {
    readonly harnessId: string
    readonly projectRoot: string
    readonly accountId?: string
    readonly action: string
    readonly resource: string
    readonly platform?: string
  },
): GranularDenyRecord | undefined => {
  const key = normalizeGranularDenyKey(lookup)
  if (key === undefined) return undefined
  const id = granularDenyKeyId(key)
  return doc.entries.find((entry) => entry.id === id)
}

export const upsertGranularDeny = (
  doc: GranularDenyDocument,
  input: {
    readonly harnessId: string
    readonly projectRoot: string
    readonly accountId?: string
    readonly action: string
    readonly resource: string
    readonly now?: string
    readonly platform?: string
  },
): { readonly document: GranularDenyDocument; readonly record: GranularDenyRecord | undefined } => {
  const key = normalizeGranularDenyKey(input)
  if (key === undefined) {
    return { document: doc, record: undefined }
  }
  const id = granularDenyKeyId(key)
  const timestamp = input.now ?? new Date().toISOString()
  const existing = doc.entries.find((entry) => entry.id === id)
  const record: GranularDenyRecord = {
    id,
    ...key,
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  }
  const entries = existing === undefined
    ? [...doc.entries, record]
    : doc.entries.map((entry) => (entry.id === id ? record : entry))
  return { document: { version: 1, entries }, record }
}

export const removeGranularDeny = (
  doc: GranularDenyDocument,
  id: string,
): { readonly document: GranularDenyDocument; readonly removed: boolean } => {
  const next = doc.entries.filter((entry) => entry.id !== id)
  return {
    document: { version: 1, entries: next },
    removed: next.length !== doc.entries.length,
  }
}

export const clearGranularDenies = (
  doc: GranularDenyDocument,
  filter?: {
    readonly projectRoot?: string
    readonly accountId?: string
    readonly harnessId?: string
    readonly platform?: string
  },
): { readonly document: GranularDenyDocument; readonly removedCount: number } => {
  if (filter === undefined || (filter.projectRoot === undefined && filter.accountId === undefined && filter.harnessId === undefined)) {
    return { document: emptyGranularDenyDocument(), removedCount: doc.entries.length }
  }
  const targetRoot = filter.projectRoot === undefined ? undefined : workspaceIdentity(filter.projectRoot, filter.platform)
  const targetAccount = filter.accountId === undefined ? undefined : normalizeGranularDenyAccount(filter.accountId)
  const targetHarness = filter.harnessId?.trim()
  const kept = doc.entries.filter((entry) => {
    const matchesRoot = targetRoot === undefined || entry.projectRoot === targetRoot
    const matchesAccount = targetAccount === undefined || entry.accountId === targetAccount
    const matchesHarness = targetHarness === undefined || entry.harnessId === targetHarness
    return !(matchesRoot && matchesAccount && matchesHarness)
  })
  return {
    document: { version: 1, entries: kept },
    removedCount: doc.entries.length - kept.length,
  }
}

export const pruneGranularDeniesForHarness = (
  doc: GranularDenyDocument,
  harnessId: string,
  survivingAccountIds: readonly string[],
): { readonly document: GranularDenyDocument; readonly removedCount: number } => {
  const targetHarness = harnessId.trim()
  const surviving = new Set<string>([DEFAULT_GRANULAR_DENY_ACCOUNT, ...survivingAccountIds.map((id) => normalizeGranularDenyAccount(id))])
  const kept = doc.entries.filter((entry) => entry.harnessId !== targetHarness || surviving.has(entry.accountId))
  return {
    document: { version: 1, entries: kept },
    removedCount: doc.entries.length - kept.length,
  }
}

export const isEligibleForGranularDenyPersistence = (input: {
  readonly policy?: GranularDenyPolicy
  readonly slug: "external_directory" | "action"
  readonly resources: readonly string[]
  readonly askUnsaveable?: boolean
  readonly corrected?: boolean
  readonly declineSource?: "user" | "policy"
}): boolean => {
  const policy = input.policy ?? DEFAULT_GRANULAR_DENY_POLICY
  if (!policy.persistOnPlainReject) return false
  if (input.slug !== "action") return false
  if (input.askUnsaveable === true) return false
  if (input.corrected === true) return false
  if (input.declineSource !== "user") return false
  if (input.resources.length !== 1) return false
  return isExactGranularDenyResource(input.resources[0])
}

export type GranularDenyEvaluation =
  | { readonly kind: "none" }
  | { readonly kind: "host-deny" }
  | { readonly kind: "host-allow-override" }
  | { readonly kind: "granular-deny"; readonly record: GranularDenyRecord }

export const evaluateGranularDenyPrecedence = (input: {
  readonly rules: readonly NativePermissionRule[]
  readonly action: string
  readonly resource: string
  readonly matchedDeny: GranularDenyRecord | undefined
  readonly platform?: string
}): GranularDenyEvaluation => {
  if (input.matchedDeny === undefined) return { kind: "none" }
  const winner = input.rules.findLast((rule) =>
    rule.provenance !== "host-availability" &&
    scopeWildcardMatch(input.action, rule.action, input.platform) &&
    scopeWildcardMatch(input.resource, rule.resource, input.platform))
  if (winner?.effect === "deny") return { kind: "host-deny" }
  if (
    winner?.effect === "allow" &&
    winner.action.trim() !== "*" &&
    hasExplicitNarrowProtectedAnchorAllow(input.rules, input.action, input.resource, input.platform)
  ) {
    return { kind: "host-allow-override" }
  }
  return { kind: "granular-deny", record: input.matchedDeny }
}
