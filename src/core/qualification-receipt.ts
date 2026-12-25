import { createHash } from "node:crypto"
import type { QualificationReceipt } from "./harness-bundle"
import { HarnessContractError } from "./harness-contract"

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const CANONICAL_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const ROOT_ID_RE = /^[A-Za-z0-9._-]+$/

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

export type CanonicalDigestPrimitive = string | boolean | number | null
export type CanonicalDigestValue = CanonicalDigestPrimitive | readonly CanonicalDigestValue[]

export interface LaunchDigestInput {
  readonly target: string
  readonly variant: string
  readonly resolvedBin: string
  readonly argv: readonly string[]
  readonly envPairs: readonly (readonly [key: string, value: string])[]
  readonly mountArgs: readonly string[]
}

export interface PolicyDigestInput {
  readonly effectiveMode: string
  readonly orderedRules: readonly (readonly [action: string, pattern: string, effect: "allow" | "deny" | "ask"])[]
  readonly protectedPaths: readonly string[]
  readonly channels: readonly string[]
}

export interface AuthContextDigestInput {
  readonly harnessId: string
  readonly accountScope: string
  readonly authEpoch: number
  readonly storedVariant: string | null
  readonly mountIdentity: string | null
}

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
const cmpUtf8 = (a: string, b: string): number => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
const isNonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0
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

const assertRelPath = (value: string, label: string, requireRoot: boolean): void => {
  if (value.length === 0 || value.includes("\\") || value.includes("\0") || value.startsWith("/") || value.endsWith("/")) {
    throw new HarnessContractError(`${label}: path "${value}" must be a contained slash-separated relative path`)
  }
  const parts = value.split("/")
  if (requireRoot && (parts.length < 2 || !ROOT_ID_RE.test(parts[0] ?? ""))) {
    throw new HarnessContractError(`${label}: invalid root-prefixed dependency path "${value}"`)
  }
  for (const seg of parts) {
    if (seg === "" || seg === "." || seg === ".." || seg.includes(":")) {
      throw new HarnessContractError(`${label}: path "${value}" has invalid segment "${seg}"`)
    }
  }
}

const sortUniqueStrings = (items: readonly string[], label: string): readonly string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (!isNonEmpty(item)) throw new HarnessContractError(`${label}: entries must be non-empty strings`)
    if (seen.has(item)) throw new HarnessContractError(`${label}: duplicate entry "${item}"`)
    seen.add(item)
    out.push(item)
  }
  return out.sort(cmpUtf8)
}

const sortDigestEntries = (
  entries: readonly (readonly [path: string, sha256: string])[],
  label: string,
  requireRoot: boolean,
): readonly (readonly [string, string])[] => {
  const seen = new Set<string>()
  const out: Array<readonly [string, string]> = []
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") {
      throw new HarnessContractError(`${label}: entry must be [path, sha256]`)
    }
    assertRelPath(entry[0], label, requireRoot)
    if (!isSha256(entry[1])) throw new HarnessContractError(`${label}: invalid sha256 for "${entry[0]}"`)
    if (seen.has(entry[0])) throw new HarnessContractError(`${label}: duplicate path "${entry[0]}"`)
    seen.add(entry[0])
    out.push([entry[0], entry[1]])
  }
  return out.sort((a, b) => cmpUtf8(a[0], b[0]))
}

const computeDependencyDigest = (entries: readonly (readonly [path: string, sha256: string])[]): string =>
  canonicalDigest("deps/v1", [sortDigestEntries(entries, "deps/v1", true)])

const computeLaunchDigest = (input: LaunchDigestInput): string => {
  if (!isTrimmed(input.target) || !isTrimmed(input.variant) || !isNonEmpty(input.resolvedBin)) {
    throw new HarnessContractError("launch/v1: target, variant, and resolvedBin must be non-empty")
  }
  const seen = new Set<string>()
  const sortedEnv: Array<readonly [string, string]> = []
  for (const pair of input.envPairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || !isNonEmpty(pair[0]) || typeof pair[1] !== "string") {
      throw new HarnessContractError("launch/v1: envPairs must be [nonEmptyKey, string]")
    }
    if (seen.has(pair[0])) throw new HarnessContractError(`launch/v1: duplicate env key "${pair[0]}"`)
    seen.add(pair[0])
    sortedEnv.push([pair[0], pair[1]])
  }
  sortedEnv.sort((a, b) => cmpUtf8(a[0], b[0]))
  return canonicalDigest("launch/v1", [
    input.target, input.variant, input.resolvedBin, [...input.argv], sortedEnv, [...input.mountArgs],
  ])
}

const computePolicyDigest = (input: PolicyDigestInput): string => {
  if (!isTrimmed(input.effectiveMode)) throw new HarnessContractError("policy/v1: effectiveMode must be non-empty")
  const rules: Array<readonly [string, string, string]> = []
  for (const rule of input.orderedRules) {
    if (!Array.isArray(rule) || rule.length !== 3 || !isNonEmpty(rule[0]) || !isNonEmpty(rule[1]) ||
      (rule[2] !== "allow" && rule[2] !== "deny" && rule[2] !== "ask")) {
      throw new HarnessContractError("policy/v1: orderedRules must be [action, pattern, allow|deny|ask]")
    }
    rules.push([rule[0], rule[1], rule[2]])
  }
  return canonicalDigest("policy/v1", [
    input.effectiveMode,
    rules,
    sortUniqueStrings(input.protectedPaths, "policy/v1.protectedPaths"),
    sortUniqueStrings(input.channels, "policy/v1.channels"),
  ])
}

const computeAuthContextDigest = (input: AuthContextDigestInput): string => {
  if (!isTrimmed(input.harnessId) || !isTrimmed(input.accountScope)) {
    throw new HarnessContractError("auth/v1: harnessId and accountScope must be non-empty")
  }
  if (!Number.isSafeInteger(input.authEpoch) || input.authEpoch < 0) {
    throw new HarnessContractError("auth/v1: authEpoch must be nonnegative safe integer")
  }
  if ((input.storedVariant !== null && !isTrimmed(input.storedVariant)) ||
    (input.mountIdentity !== null && !isTrimmed(input.mountIdentity))) {
    throw new HarnessContractError("auth/v1: storedVariant and mountIdentity must be non-empty or null")
  }
  return canonicalDigest("auth/v1", [
    input.harnessId, input.accountScope, input.authEpoch, input.storedVariant, input.mountIdentity,
  ])
}

const computeEvidenceDigest = (r: Omit<QualificationReceipt, "evidenceDigest">): string =>
  canonicalDigest("negative/v1", [
    r.harnessId, r.publisher, r.version, r.target, r.variant, r.executableSha256, r.dependencyDigest,
    r.launchDigest, r.hostVersion, r.enforcementRevision, r.protocolVersion, r.dialectId, r.accountScope,
    r.authContextDigest, r.policyDigest, r.effectiveMode, r.action, r.guarantee, r.control, r.expiresAt,
    r.witness.observedAt, r.witness.attempted, r.witness.askObserved, r.witness.deniedBeforeEffect,
    r.witness.beforeSha256, r.witness.afterSha256,
  ])

const computeEnforcementRevision = (entries: readonly (readonly [repoRelativePath: string, sha256: string])[]): string =>
  canonicalDigest("enforcement/v1", [sortDigestEntries(entries, "enforcement/v1", false)])

export const QUALIFICATION_DIGESTS = Object.freeze({
  canonical: canonicalDigest,
  dependency: computeDependencyDigest,
  launch: computeLaunchDigest,
  policy: computePolicyDigest,
  authContext: computeAuthContextDigest,
  evidence: computeEvidenceDigest,
  enforcementRevision: computeEnforcementRevision,
})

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

// Module-private trust root: only verifiers minted here from validated bundle
// records carry receipts; forged objects never enter this WeakMap.
const trustedVerifiers = new WeakMap<BundleQualificationVerifier, readonly QualificationReceipt[]>()

export const createBundleQualificationVerifier = (
  harnessId: string,
  receipts: readonly QualificationReceipt[],
): BundleQualificationVerifier => {
  if (!isTrimmed(harnessId) || !Array.isArray(receipts)) {
    throw new HarnessContractError("createBundleQualificationVerifier requires harnessId and receipt array")
  }
  const validated = Object.freeze(receipts.map((entry) => validateQualificationReceipt(entry, harnessId)))
  const verifier: BundleQualificationVerifier = Object.freeze({ harnessId, receiptCount: validated.length })
  trustedVerifiers.set(verifier, validated)
  return verifier
}

const emptyDecision = (status: RouteQualificationDecision["status"]): RouteQualificationDecision =>
  Object.freeze({ status, askActions: Object.freeze([]), denyActions: Object.freeze([]), matchedEvidenceDigests: Object.freeze([]) })

const validateQuery = (q: RouteQualificationQuery): number | undefined => {
  const nowMs = parseUtcMs(q.now)
  if (nowMs === undefined || q.protocolVersion !== 1 || q.effectiveMode === "unknown") return undefined
  if (
    !isTrimmed(q.harnessId) || !isTrimmed(q.variant) || !isTrimmed(q.version) || !isTrimmed(q.target) ||
    !isTrimmed(q.accountScope) || !isTrimmed(q.publisher) || !isTrimmed(q.hostVersion) ||
    !isTrimmed(q.dialectId) || !isTrimmed(q.effectiveMode)
  ) return undefined
  if (
    !isSha256(q.executableSha256) || !isSha256(q.dependencyDigest) || !isSha256(q.launchDigest) ||
    !isSha256(q.enforcementRevision) || !isSha256(q.authContextDigest) || !isSha256(q.policyDigest)
  ) return undefined
  return nowMs
}

const matchesTuple = (r: QualificationReceipt, q: RouteQualificationQuery): boolean =>
  r.harnessId === q.harnessId && r.variant === q.variant && r.version === q.version &&
  r.executableSha256 === q.executableSha256 && r.dependencyDigest === q.dependencyDigest &&
  r.target === q.target && r.launchDigest === q.launchDigest && r.accountScope === q.accountScope &&
  r.publisher === q.publisher && r.hostVersion === q.hostVersion &&
  r.enforcementRevision === q.enforcementRevision && r.protocolVersion === 1 &&
  r.dialectId === q.dialectId && r.authContextDigest === q.authContextDigest &&
  r.policyDigest === q.policyDigest && r.effectiveMode === q.effectiveMode

const isClientFsAction = (v: string): v is ClientFsAction => CLIENT_FS_ACTIONS.has(v)

export const evaluateTrustedQualification = (
  verifier: BundleQualificationVerifier | undefined,
  query: RouteQualificationQuery,
): RouteQualificationDecision => {
  const receipts = verifier === undefined ? undefined : trustedVerifiers.get(verifier)
  if (receipts === undefined) return emptyDecision("untrusted")
  const nowMs = validateQuery(query)
  if (nowMs === undefined) return emptyDecision("missing-measurement")
  const tupleMatches = receipts.filter((receipt) => matchesTuple(receipt, query))
  if (tupleMatches.length === 0) return emptyDecision("no-match")
  const live = tupleMatches.filter((r) => {
    const obs = parseUtcMs(r.witness.observedAt)
    const exp = parseUtcMs(r.expiresAt)
    return obs !== undefined && exp !== undefined && obs <= nowMs && nowMs < exp
  })
  if (live.length === 0) return emptyDecision("expired")
  const seen = new Set<string>()
  const askActions: ClientFsAction[] = []
  const denyActions: ClientFsAction[] = []
  const digests: string[] = []
  for (const r of live) {
    if (!isClientFsAction(r.action)) continue
    const slot = `${r.action}:${r.guarantee}`
    if (seen.has(slot)) return emptyDecision("duplicate-receipt")
    seen.add(slot)
    if (r.guarantee === "ask" && r.witness.askObserved) askActions.push(r.action)
    else if (r.guarantee === "deny") denyActions.push(r.action)
    digests.push(r.evidenceDigest)
  }
  if (askActions.length === 0 && denyActions.length === 0) return emptyDecision("no-match")
  return Object.freeze({
    status: "qualified",
    askActions: Object.freeze(askActions),
    denyActions: Object.freeze(denyActions),
    matchedEvidenceDigests: Object.freeze(digests),
  })
}

export const trustedReceiptVersionFor = (
  verifier: BundleQualificationVerifier | undefined,
  harnessId: string,
  executableSha256: string,
  now?: string,
): string | undefined => {
  const receipts = verifier === undefined || !isSha256(executableSha256) ? undefined : trustedVerifiers.get(verifier)
  if (receipts === undefined) return undefined
  const nowMs = now === undefined ? undefined : parseUtcMs(now)
  if (now !== undefined && nowMs === undefined) return undefined
  const versions = new Set<string>()
  for (const r of receipts) {
    if (r.harnessId !== harnessId || r.executableSha256 !== executableSha256) continue
    if (nowMs !== undefined) {
      const obs = parseUtcMs(r.witness.observedAt)
      const exp = parseUtcMs(r.expiresAt)
      if (obs === undefined || exp === undefined || nowMs < obs || nowMs >= exp) continue
    }
    versions.add(r.version)
  }
  return versions.size === 1 ? [...versions][0] : undefined
}
