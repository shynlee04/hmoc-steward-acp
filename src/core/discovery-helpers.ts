import type { CatalogBinaryStamp } from "./catalog-evidence"
import { isCanonicalIsoTimestamp, parseCatalogBinaryStamp } from "./catalog-evidence"
import { isPlainRecord } from "../protocol/plain-record"

export const CATALOG_DISCOVERY_DISCLOSURE: readonly string[] = Object.freeze([
  "startup discovery may create a durable vendor record via session/new; session/close is used when advertised, but neither session/close nor process teardown deletes a record the vendor retains",
  "the vendor process performs its own network and auth validation against vendor services and validates existing tokens or credentials; discovery never reads, stores or refreshes them",
  "the vendor may initialize its own user-configured MCP servers during startup; discovery forwards no MCP server entries (mcpServers: [])",
  "startup discovery sends zero session/prompt frames, starts no task and never calls authenticate",
  "the runner always attempts to close the owned discovery process after an attempted probe, including a spawn that resolves only after the probe is bounded; a close failure is recorded as close-failed",
])

export type DiscoveryOutcome =
  | "observed" | "no-catalog" | "auth-required" | "launch-unresolved" | "timeout" | "failed"

export type DiscoveryTeardown =
  | "session-closed+process-closed" | "process-closed" | "not-spawned" | "close-failed"

export type DiscoveryReceiptShape = {
  readonly v: 1
  readonly harness: string
  readonly attemptedAt: string
  readonly outcome: DiscoveryOutcome
  readonly source: "session/new"
  readonly timeoutMs: number
  readonly teardown: DiscoveryTeardown
  readonly acpBinary?: CatalogBinaryStamp
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
  readonly foreignSessionID?: string
  readonly observedAt?: string
  readonly detail?: string
  readonly disclosure: readonly string[]
}

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

const isOutcome = (value: unknown): value is DiscoveryOutcome =>
  value === "observed" || value === "no-catalog" || value === "auth-required" ||
  value === "launch-unresolved" || value === "timeout" || value === "failed"

const isTeardown = (value: unknown): value is DiscoveryTeardown =>
  value === "session-closed+process-closed" || value === "process-closed" ||
  value === "not-spawned" || value === "close-failed"

export const parseDiscoveryReceipt = (raw: unknown): DiscoveryReceiptShape | undefined => {
  if (!isPlainRecord(raw) || raw.v !== 1) return undefined
  const record = raw
  const harness = asNonEmptyString(record.harness)
  const attemptedAt = asNonEmptyString(record.attemptedAt)
  if (harness === undefined || attemptedAt === undefined || !isCanonicalIsoTimestamp(attemptedAt)) return undefined
  if (!isOutcome(record.outcome) || record.source !== "session/new") return undefined
  if (typeof record.timeoutMs !== "number" || !Number.isSafeInteger(record.timeoutMs) || record.timeoutMs <= 0 || !isTeardown(record.teardown)) return undefined
  const acpBinary = record.acpBinary === undefined ? undefined : parseCatalogBinaryStamp(record.acpBinary)
  if (record.acpBinary !== undefined && acpBinary === undefined) return undefined
  if (typeof record.authEpoch !== "number" || !Number.isSafeInteger(record.authEpoch) || record.authEpoch < 0) return undefined
  const accountId = record.accountId === undefined ? undefined : asNonEmptyString(record.accountId)
  if (record.accountId !== undefined && accountId === undefined) return undefined
  const cwd = asNonEmptyString(record.cwd)
  if (cwd === undefined) return undefined
  const foreignSessionID = record.foreignSessionID === undefined ? undefined : asNonEmptyString(record.foreignSessionID)
  if (record.foreignSessionID !== undefined && foreignSessionID === undefined) return undefined
  const observedAt = record.observedAt === undefined ? undefined : asNonEmptyString(record.observedAt)
  if (record.observedAt !== undefined && (observedAt === undefined || !isCanonicalIsoTimestamp(observedAt))) return undefined
  const detail = record.detail === undefined ? undefined : asNonEmptyString(record.detail)
  if (record.detail !== undefined && detail === undefined) return undefined
  if (!Array.isArray(record.disclosure)) return undefined
  const disclosure: string[] = []
  for (const entry of record.disclosure) {
    const value = asNonEmptyString(entry)
    if (value === undefined) return undefined
    disclosure.push(value)
  }
  return {
    v: 1, harness, attemptedAt, outcome: record.outcome, source: "session/new", timeoutMs: record.timeoutMs, teardown: record.teardown,
    ...(acpBinary === undefined ? {} : { acpBinary }), authEpoch: record.authEpoch,
    ...(accountId === undefined ? {} : { accountId }), cwd,
    ...(foreignSessionID === undefined ? {} : { foreignSessionID }),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(detail === undefined ? {} : { detail }), disclosure,
  }
}

export const artifactIdentityKey = (stamp: CatalogBinaryStamp | null): readonly unknown[] | null =>
  stamp === null
    ? null
    : [
      stamp.path,
      stamp.version ?? null,
      stamp.package ?? null,
      stamp.identity === undefined
        ? null
        : {
          path: stamp.identity.path,
          realpath: stamp.identity.realpath,
          sha256: stamp.identity.sha256,
          dependencies: stamp.identity.dependencies.map((dep) => [dep.path, dep.realpath, dep.sha256]),
        },
    ]
