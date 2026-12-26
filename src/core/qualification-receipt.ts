import { createHash } from "node:crypto"
import type { QualificationReceipt } from "./harness-bundle"
import { HarnessContractError } from "./harness-contract"

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const CANONICAL_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export type ClientFsAction = "read" | "edit" | "external_directory"

const CLIENT_FS_ACTIONS: ReadonlySet<string> = new Set<ClientFsAction>(["read", "edit", "external_directory"])
const RECEIPT_KEYS: ReadonlySet<string> = new Set([
  "kind", "schemaVersion", "expiresAt", "harnessId", "variant", "version",
  "executableSha256", "dependencyDigest", "target", "launchDigest", "accountScope",
  "publisher", "hostVersion", "enforcementRevision", "protocolVersion", "dialectId",
  "authContextDigest", "policyDigest", "effectiveMode", "action", "guarantee",
  "control", "evidenceDigest", "witness",
])
const WITNESS_KEYS: ReadonlySet<string> = new Set([
  "observedAt", "attempted", "askObserved", "deniedBeforeEffect", "beforeSha256", "afterSha256",
])

type CanonicalDigestPrimitive = string | boolean | number | null
type CanonicalDigestValue = CanonicalDigestPrimitive | readonly CanonicalDigestValue[]

export interface RouteQualificationContext {
  readonly target: string
  readonly variant: string
  readonly accountScope: string
  readonly publisher: string
  readonly hostVersion: string
  readonly enforcementRevision: string
  readonly protocolVersion: number
  readonly dialectId: string
  readonly authContextDigest: string
  readonly policyDigest: string
  readonly effectiveMode: string | undefined
  readonly now: string
  readonly argv?: readonly string[]
  readonly dependencyEntries?: readonly (readonly [path: string, sha256: string])[]
  readonly envPairs?: readonly (readonly [key: string, value: string])[]
  readonly mountArgs?: readonly string[]
  readonly versionOverride?: string
}

export type RouteQualificationInput =
  | RouteQualificationContext
  | ((measured: {
      readonly resolvedBin: string
      readonly argv: readonly string[]
      readonly provenanceVersion: string | null
    }) => RouteQualificationContext | undefined)

export interface RouteQualificationEnv {
  readonly publisher: string
  readonly hostVersion: string
  readonly enforcementRevision: string
  readonly accountScope?: (accountId?: string) => string
  readonly authContext?: (input: {
    readonly accountId?: string
    readonly authEpoch: number
    readonly resolvedBin: string
    readonly platform: string
  }) => {
    readonly variant: string
    readonly storedVariant: string | null
    readonly mountIdentity: string | null
    readonly envPairs?: readonly (readonly [key: string, value: string])[]
    readonly mountArgs?: readonly string[]
    readonly dependencyEntries?: readonly (readonly [path: string, sha256: string])[]
    readonly version?: string
  }
  readonly now?: () => string
}

export interface RouteQualificationQuery {
  readonly harnessId: string
  readonly variant: string
  readonly version: string | null
  readonly executableSha256: string
  readonly dependencyDigest: string
  readonly target: string
  readonly launchDigest: string
  readonly accountScope: string
  readonly publisher: string
  readonly hostVersion: string
  readonly enforcementRevision: string
  readonly protocolVersion: number
  readonly dialectId: string
  readonly authContextDigest: string
  readonly policyDigest: string
  readonly effectiveMode: string | undefined
  readonly now: string
}

export interface RouteQualificationDecision {
  readonly status: "qualified" | "untrusted" | "missing-measurement" | "no-match" | "expired" | "duplicate-receipt"
  readonly askActions: readonly ClientFsAction[]
  readonly denyActions: readonly ClientFsAction[]
  readonly matchedEvidenceDigests: readonly string[]
}

export interface BundleQualificationVerifier {
  readonly harnessId: string
  readonly receiptCount: number
}

const isPlainRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const isTrimmed = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.trim() === v
const isSha256 = (v: unknown): v is string => typeof v === "string" && SHA256_HEX_RE.test(v)
const parseUtcMs = (v: unknown): number | undefined => {
  if (typeof v !== "string" || !CANONICAL_UTC_RE.test(v)) return undefined
  const ms = Date.parse(v)
  return Number.isFinite(ms) && new Date(ms).toISOString() === v ? ms : undefined
}

const assertCanonical = (v: unknown, path: string): void => {
  if (v === null || typeof v === "string" || typeof v === "boolean") return
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) throw new HarnessContractError(`${path}: expected nonnegative safe integer`)
    return
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i += 1) assertCanonical(v[i], `${path}[${i}]`)
    return
  }
  throw new HarnessContractError(`${path}: unsupported canonical type "${typeof v}"`)
}

const canonicalDigest = (tag: string, fields: readonly CanonicalDigestValue[]): string => {
  if (!isTrimmed(tag)) throw new HarnessContractError("canonical digest tag must be non-empty trimmed string")
  assertCanonical(fields, tag)
  return createHash("sha256").update(Buffer.from(JSON.stringify([tag, ...fields]), "utf8")).digest("hex")
}

const computeEvidenceDigest = (r: Omit<QualificationReceipt, "evidenceDigest">): string =>
  canonicalDigest("negative/v1", [
    r.harnessId, r.publisher, r.version, r.target, r.variant, r.executableSha256, r.dependencyDigest,
    r.launchDigest, r.hostVersion, r.enforcementRevision, r.protocolVersion, r.dialectId, r.accountScope,
    r.authContextDigest, r.policyDigest, r.effectiveMode, r.action, r.guarantee, r.control, r.expiresAt,
    r.witness.observedAt, r.witness.attempted, r.witness.askObserved, r.witness.deniedBeforeEffect,
    r.witness.beforeSha256, r.witness.afterSha256,
  ])

const assertExactOwnKeys = (rec: Readonly<Record<string, unknown>>, allowed: ReadonlySet<string>, label: string): void => {
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) throw new HarnessContractError(`${label}: unexpected field "${key}"`)
  }
  for (const req of allowed) {
    if (!Object.hasOwn(rec, req)) throw new HarnessContractError(`${label}: missing field "${req}"`)
  }
}

const reqStr = (rec: Readonly<Record<string, unknown>>, key: string, label: string): string => {
  const v = rec[key]
  if (!isTrimmed(v)) throw new HarnessContractError(`${label}.${key}: expected non-empty trimmed string`)
  return v
}

const reqSha = (rec: Readonly<Record<string, unknown>>, key: string, label: string): string => {
  const v = rec[key]
  if (!isSha256(v)) throw new HarnessContractError(`${label}.${key}: expected lowercase 64-hex SHA-256`)
  return v
}

export const validateQualificationReceipt = (raw: unknown, expectedHarnessId?: string): QualificationReceipt => {
  if (!isPlainRecord(raw)) throw new HarnessContractError("QualificationReceipt must be an object")
  assertExactOwnKeys(raw, RECEIPT_KEYS, "QualificationReceipt")
  if (raw.kind !== "live-negative-control" || raw.schemaVersion !== 1 || raw.protocolVersion !== 1 ||
    raw.control !== "attempted-denied-before-effect") {
    throw new HarnessContractError("QualificationReceipt header constants invalid")
  }
  const guarantee = raw.guarantee
  if (guarantee !== "deny" && guarantee !== "ask") throw new HarnessContractError('guarantee must be "deny" or "ask"')
  const action = reqStr(raw, "action", "QualificationReceipt")
  if (!CLIENT_FS_ACTIONS.has(action)) throw new HarnessContractError(`unsupported client-fs action "${action}"`)
  const harnessId = reqStr(raw, "harnessId", "QualificationReceipt")
  if (expectedHarnessId !== undefined && harnessId !== expectedHarnessId) {
    throw new HarnessContractError(`harnessId "${harnessId}" does not match "${expectedHarnessId}"`)
  }
  const expiresAt = reqStr(raw, "expiresAt", "QualificationReceipt")
  const expiresMs = parseUtcMs(expiresAt)
  if (expiresMs === undefined) throw new HarnessContractError("expiresAt must be canonical UTC ISO-8601")

  const rawW = raw.witness
  if (!isPlainRecord(rawW)) throw new HarnessContractError("witness must be an object")
  assertExactOwnKeys(rawW, WITNESS_KEYS, "QualificationReceipt.witness")
  const observedAt = reqStr(rawW, "observedAt", "QualificationReceipt.witness")
  const observedMs = parseUtcMs(observedAt)
  if (observedMs === undefined || observedMs >= expiresMs) {
    throw new HarnessContractError("witness.observedAt must be canonical UTC preceding expiresAt")
  }
  if (rawW.attempted !== true || rawW.deniedBeforeEffect !== true || typeof rawW.askObserved !== "boolean") {
    throw new HarnessContractError("witness must record attempted:true, deniedBeforeEffect:true, boolean askObserved")
  }
  if (guarantee === "ask" && rawW.askObserved !== true) {
    throw new HarnessContractError('guarantee "ask" requires witness.askObserved === true')
  }
  const beforeSha256 = reqSha(rawW, "beforeSha256", "QualificationReceipt.witness")
  const afterSha256 = reqSha(rawW, "afterSha256", "QualificationReceipt.witness")
  if (beforeSha256 !== afterSha256) throw new HarnessContractError("witness beforeSha256 !== afterSha256")

  const base: Omit<QualificationReceipt, "evidenceDigest"> = {
    kind: "live-negative-control",
    schemaVersion: 1,
    expiresAt,
    harnessId,
    variant: reqStr(raw, "variant", "QualificationReceipt"),
    version: reqStr(raw, "version", "QualificationReceipt"),
    executableSha256: reqSha(raw, "executableSha256", "QualificationReceipt"),
    dependencyDigest: reqSha(raw, "dependencyDigest", "QualificationReceipt"),
    target: reqStr(raw, "target", "QualificationReceipt"),
    launchDigest: reqSha(raw, "launchDigest", "QualificationReceipt"),
    accountScope: reqStr(raw, "accountScope", "QualificationReceipt"),
    publisher: reqStr(raw, "publisher", "QualificationReceipt"),
    hostVersion: reqStr(raw, "hostVersion", "QualificationReceipt"),
    enforcementRevision: reqSha(raw, "enforcementRevision", "QualificationReceipt"),
    protocolVersion: 1,
    dialectId: reqStr(raw, "dialectId", "QualificationReceipt"),
    authContextDigest: reqSha(raw, "authContextDigest", "QualificationReceipt"),
    policyDigest: reqSha(raw, "policyDigest", "QualificationReceipt"),
    effectiveMode: reqStr(raw, "effectiveMode", "QualificationReceipt"),
    action,
    guarantee,
    control: "attempted-denied-before-effect",
    witness: Object.freeze({
      observedAt,
      attempted: true as const,
      askObserved: rawW.askObserved,
      deniedBeforeEffect: true as const,
      beforeSha256,
      afterSha256,
    }),
  }
  const evidenceDigest = reqSha(raw, "evidenceDigest", "QualificationReceipt")
  if (evidenceDigest !== computeEvidenceDigest(base)) {
    throw new HarnessContractError("evidenceDigest mismatch against canonical negative/v1 digest")
  }
  return Object.freeze({ ...base, evidenceDigest })
}
