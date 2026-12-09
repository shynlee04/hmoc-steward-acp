// Pre-turn catalog discovery (REQ-HM-05/06): bounded startup observation of
// session/new catalogs with zero prompts, sign-ins, MCP servers, or bindings.
import type { ConfigOption, McpServerEntry, NewSessionResult } from "../acp"
import { acpErrorFacts, catalogFacetFromMetadata, extractCarrierCatalogMetadata, extractCatalogFacetEvidence, findCatalogFacet } from "../acp-session-core"
import type { EffortProfile } from "../acp-session-core"
import type { SessionVendorCatalog } from "../wire-dialect"
import type { ArtifactIdentity } from "../cross-os-platform"
import { LaunchResolutionError } from "../launch-resolution"
import { isPlainRecord } from "../protocol/plain-record"
import {
  catalogBinaryStampEqual,
  catalogEvidenceKey,
  evaluateCatalogEvidenceScope,
  isCanonicalIsoTimestamp,
  normalizeWorkspaceIdentity,
  parseCatalogBinaryStamp,
  parseCatalogEvidence,
} from "./catalog-evidence"
import type {
  CatalogBinaryStamp,
  CatalogEvidence,
  CatalogEvidenceObservation,
  CatalogMetadata,
  CatalogScopeKind,
} from "./catalog-evidence"
import { catalogEvidenceLocks } from "./scoped-lock"

const CATALOG_DISCOVERY_PREFIX = "catalog-discovery/"
export const catalogDiscoveryKey = (harnessId: string): string => `${CATALOG_DISCOVERY_PREFIX}${harnessId}`

const PROBE_DEFAULT_TIMEOUT_MS = 15_000
const PROBE_MIN_TIMEOUT_MS = 100
const SESSION_PROBE_MAX_TIMEOUT_MS = 15_000
// Bound on waiting for a spawn that lands just after the probe aborts, so its
// owned process can be closed before the receipt records the teardown.
const SPAWN_SETTLEMENT_GRACE_MS = 500

// Clamp only — the tool boundary validates the selector's TYPE first
// (index.ts); a non-number arriving here still falls back to the default
// rather than spawning an unbounded wait.
export const boundSessionProbeTimeout = (requested: unknown): number => {
  if (requested === undefined) return PROBE_DEFAULT_TIMEOUT_MS
  if (typeof requested !== "number" || !Number.isFinite(requested)) return PROBE_DEFAULT_TIMEOUT_MS
  return Math.min(Math.max(Math.trunc(requested), PROBE_MIN_TIMEOUT_MS), SESSION_PROBE_MAX_TIMEOUT_MS)
}

interface SessionProbeDisclosures {
  readonly durableForeignSession: string
  readonly sideEffects: readonly string[]
  readonly nonProofs: readonly string[]
}

export const SESSION_PROBE_DISCLOSURES: SessionProbeDisclosures = Object.freeze({
  durableForeignSession:
    "session/new creates a durable foreign session record; session/close is used when advertised but does not delete a record the vendor retains.",
  sideEffects: Object.freeze([
    "creates a durable foreign session record via session/new",
    "triggers foreign network and auth validation and validates existing tokens or credentials",
    "triggers the vendor's initialization of its user-configured MCP servers",
  ]),
  nonProofs: Object.freeze([
    "does not prove billing quota or subscription balance",
    "does not prove external account identity",
    "does not prove health of all MCP tools",
    "does not prove task completion or prompt execution",
  ]),
})

// The startup probe's own disclosure, carried on every receipt: it may create
// a durable vendor record, the vendor itself performs network/auth and
// credential validation and may initialize its own user MCP servers, it sends
// no prompt or sign-in and forwards no MCP servers, and the runner always
// attempts to close the owned process.
const CATALOG_DISCOVERY_DISCLOSURE: readonly string[] = Object.freeze([
  "startup discovery may create a durable vendor record via session/new; session/close is used when advertised, but neither session/close nor process teardown deletes a record the vendor retains",
  "the vendor process performs its own network and auth validation against vendor services and validates existing tokens or credentials; discovery never reads, stores or refreshes them",
  "the vendor may initialize its own user-configured MCP servers during startup; discovery forwards no MCP server entries (mcpServers: [])",
  "startup discovery sends zero session/prompt frames, starts no task and never calls authenticate",
  "the runner always attempts to close the owned discovery process after an attempted probe, including a spawn that resolves only after the probe is bounded; a close failure is recorded as close-failed",
])

export const startupDiscoveryEnabled = (env: NodeJS.ProcessEnv): boolean => {
  const value = env.HMOC_STEWARD_STARTUP_DISCOVERY
  return value !== "0" && value !== "off"
}

interface SessionCatalogSnapshot {
  readonly foreignSessionID: string
  readonly observedAt: string
  readonly models: readonly string[]
  readonly currentModel: string | null
  readonly modes: readonly string[]
  readonly currentMode: string | null
  readonly thinking: readonly string[]
  readonly currentThinking: string | null
  readonly permissions: readonly string[]
  readonly currentPermissions: string | null
  readonly sessionAuthVerified: boolean
  readonly catalog?: CatalogMetadata
  readonly vendorCatalog?: SessionVendorCatalog
  readonly vendorCatalogStatus?: NewSessionResult["vendorCatalogStatus"]
}

const optionChoices = (option: ConfigOption | undefined): readonly string[] =>
  (option?.options ?? []).map((choice) => choice.value).filter((value) => value.length > 0)

export const extractSessionCatalog = (
  session: NewSessionResult,
  observedAt: string,
  profile?: EffortProfile,
): SessionCatalogSnapshot => {
  const carrierCatalog = extractCarrierCatalogMetadata(session._meta)
  const modelOpt = findCatalogFacet(session.configOptions, "model")
  const modelFacet = extractCatalogFacetEvidence(modelOpt)
  const synthesized = modelFacet === undefined && carrierCatalog !== undefined ? catalogFacetFromMetadata(carrierCatalog) : undefined
  const thinkingOpt = findCatalogFacet(session.configOptions, "effort", profile)
  const permissionsOpt = findCatalogFacet(session.configOptions, "permissions", profile)
  const modeOpt = findCatalogFacet(session.configOptions, "mode")
  const modesFromState = (session.modes?.availableModes ?? [])
    .map((entry) => entry.id)
    .filter((id) => id.length > 0)
  const modes = modesFromState.length > 0 ? modesFromState : optionChoices(modeOpt)
  const currentMode = session.modes?.currentModeId ?? modeOpt?.currentValue ?? null
  const catalog = modelFacet?.catalog ?? carrierCatalog
  return {
    foreignSessionID: session.sessionId,
    observedAt,
    models: modelFacet?.choices ?? synthesized?.values ?? [],
    currentModel: modelFacet?.current ?? synthesized?.currentValue ?? null,
    modes,
    currentMode,
    thinking: optionChoices(thinkingOpt),
    currentThinking: thinkingOpt?.currentValue ?? null,
    permissions: optionChoices(permissionsOpt),
    currentPermissions: permissionsOpt?.currentValue ?? null,
    sessionAuthVerified: session.sessionId.trim() !== "",
    ...(catalog === undefined ? {} : { catalog }),
    ...(session.vendorCatalog === undefined ? {} : { vendorCatalog: session.vendorCatalog }),
    ...(session.vendorCatalogStatus === undefined ? {} : { vendorCatalogStatus: session.vendorCatalogStatus }),
  }
}

export const buildScopedCatalogEvidence = (input: {
  readonly harness: string
  readonly acpBinary: { readonly path: string; readonly version: string | null; readonly identity?: ArtifactIdentity; readonly package?: string }
  readonly authEpoch: number
  readonly cwd: string
  readonly catalog: SessionCatalogSnapshot
  readonly priorUpdates?: readonly CatalogEvidenceObservation[]
}): CatalogEvidence => {
  const { harness, acpBinary, authEpoch, cwd, catalog, priorUpdates = [] } = input
  const stamp: CatalogBinaryStamp = {
    path: acpBinary.path,
    version: acpBinary.version,
    ...(acpBinary.identity === undefined ? {} : { identity: acpBinary.identity }),
    ...(acpBinary.package === undefined ? {} : { package: acpBinary.package }),
  }
  const row: CatalogEvidenceObservation = {
    source: "session/new",
    observedAt: catalog.observedAt,
    foreignSessionID: catalog.foreignSessionID,
    harness,
    acpBinary: stamp,
    authEpoch,
    cwd,
    ...(catalog.models.length > 0 || catalog.currentModel !== null || catalog.catalog !== undefined
      ? { model: { choices: [...catalog.models], ...(catalog.currentModel === null ? {} : { current: catalog.currentModel }), ...(catalog.catalog === undefined ? {} : { catalog: catalog.catalog }) } }
      : {}),
    ...(catalog.thinking.length > 0 || catalog.currentThinking !== null
      ? { thinking: { choices: [...catalog.thinking], ...(catalog.currentThinking === null ? {} : { current: catalog.currentThinking }) } }
      : {}),
    ...(catalog.permissions.length > 0 || catalog.currentPermissions !== null
      ? { permissions: { choices: [...catalog.permissions], ...(catalog.currentPermissions === null ? {} : { current: catalog.currentPermissions }) } }
      : {}),
    ...(catalog.vendorCatalog === undefined ? {} : { vendorCatalog: catalog.vendorCatalog }),
    ...(catalog.sessionAuthVerified ? { sessionAuthVerified: true } : {}),
  }
  return {
    v: 1,
    harness,
    acpBinary: stamp,
    authEpoch,
    cwd,
    observedAt: catalog.observedAt,
    models: [...catalog.models],
    ...(catalog.currentModel === null ? {} : { currentModel: catalog.currentModel }),
    modes: [...catalog.modes],
    ...(catalog.currentMode === null ? {} : { currentMode: catalog.currentMode }),
    thinking: [...catalog.thinking],
    ...(catalog.currentThinking === null ? {} : { currentThinking: catalog.currentThinking }),
    ...(catalog.permissions.length > 0 ? { permissions: [...catalog.permissions] } : {}),
    ...(catalog.currentPermissions === null ? {} : { currentPermissions: catalog.currentPermissions }),
    ...(catalog.sessionAuthVerified ? { sessionAuthVerified: true } : {}),
    ...(catalog.catalog === undefined ? {} : { catalog: catalog.catalog }),
    updates: [...priorUpdates, row].slice(-8),
  }
}

// --- Discovery receipt ------------------------------------------------------

export type CatalogDiscoveryOutcome =
  | "observed" | "no-catalog" | "auth-required" | "launch-unresolved" | "timeout" | "failed"

export type CatalogDiscoveryTeardown =
  | "session-closed+process-closed" | "process-closed" | "not-spawned" | "close-failed"

// Diagnostic only: a receipt never contributes a provider model row. Rows come
// exclusively from the validated CatalogEvidence written from the same launch
// stamp. `acpBinary` is absent only when the launch itself was unresolved.
export type CatalogDiscoveryReceipt = {
  readonly v: 1
  readonly harness: string
  readonly attemptedAt: string
  readonly outcome: CatalogDiscoveryOutcome
  readonly source: "session/new"
  readonly timeoutMs: number
  readonly teardown: CatalogDiscoveryTeardown
  readonly acpBinary?: CatalogBinaryStamp
  readonly authEpoch: number
  readonly cwd: string
  readonly foreignSessionID?: string
  readonly observedAt?: string
  readonly detail?: string
  readonly disclosure: readonly string[]
}

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

const isOutcome = (value: unknown): value is CatalogDiscoveryOutcome =>
  value === "observed" || value === "no-catalog" || value === "auth-required" ||
  value === "launch-unresolved" || value === "timeout" || value === "failed"

const isTeardown = (value: unknown): value is CatalogDiscoveryTeardown =>
  value === "session-closed+process-closed" || value === "process-closed" ||
  value === "not-spawned" || value === "close-failed"

// Strict decode of the stored receipt: a malformed receipt is absent evidence,
// never a guessed outcome. Unknown future fields stay tolerated.
export const parseCatalogDiscoveryReceipt = (raw: unknown): CatalogDiscoveryReceipt | undefined => {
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
    ...(acpBinary === undefined ? {} : { acpBinary }), authEpoch: record.authEpoch, cwd,
    ...(foreignSessionID === undefined ? {} : { foreignSessionID }),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(detail === undefined ? {} : { detail }), disclosure,
  }
}

// --- Suppression ------------------------------------------------------------

const DISCOVERY_RETRY_SUPPRESSION_MS = 5 * 60_000

interface CatalogDiscoveryExpectation {
  readonly harness: string
  readonly acpBinary: CatalogBinaryStamp | null
  readonly authEpoch: number
  readonly cwd: string
}

const receiptScopeMatches = (
  receipt: CatalogDiscoveryReceipt,
  expected: CatalogDiscoveryExpectation,
  scopeKind: CatalogScopeKind,
): boolean => {
  if (receipt.harness !== expected.harness || receipt.authEpoch !== expected.authEpoch) return false
  if (scopeKind === "workspace-observation" && normalizeWorkspaceIdentity(receipt.cwd) !== normalizeWorkspaceIdentity(expected.cwd)) {
    return false
  }
  if (expected.acpBinary === null) return receipt.acpBinary === undefined
  return receipt.acpBinary !== undefined && catalogBinaryStampEqual(receipt.acpBinary, expected.acpBinary)
}

interface CatalogDiscoverySuppressionInput {
  readonly now: Date
  readonly expected: CatalogDiscoveryExpectation
  readonly evidence: unknown
  readonly receipt: unknown
  readonly scopeKind: CatalogScopeKind
}

const freshEvidenceForScope = (
  raw: unknown,
  expected: CatalogDiscoveryExpectation,
  scopeKind: CatalogScopeKind,
): CatalogEvidence | undefined => {
  if (expected.acpBinary === null) return undefined
  const evidence = parseCatalogEvidence(raw)
  if (evidence === undefined || evidence.harness !== expected.harness) return undefined
  const target = scopeKind === "provider-catalog"
    ? { kind: "provider-catalog" as const, harness: expected.harness, acpBinary: expected.acpBinary, authEpoch: expected.authEpoch }
    : { kind: "workspace-observation" as const, harness: expected.harness, acpBinary: expected.acpBinary, authEpoch: expected.authEpoch, cwd: expected.cwd }
  return evaluateCatalogEvidenceScope(evidence, target).status === "fresh" ? evidence : undefined
}

// A fresh same-scope CatalogEvidence document suppresses a repeat probe; a
// non-observed receipt suppresses retries for five minutes in the same scope.
// Any artifact, auth-epoch, workspace (under workspace-observation) or Harness
// change invalidates suppression, and a malformed or cross-Harness document is
// never reused.
const discoverySuppressesProbe = (input: CatalogDiscoverySuppressionInput): boolean => {
  const { now, expected, scopeKind } = input
  if (freshEvidenceForScope(input.evidence, expected, scopeKind) !== undefined) return true
  const receipt = parseCatalogDiscoveryReceipt(input.receipt)
  if (receipt === undefined || receipt.outcome === "observed") return false
  if (!receiptScopeMatches(receipt, expected, scopeKind)) return false
  const attempted = Date.parse(receipt.attemptedAt)
  if (!Number.isFinite(attempted)) return false
  const age = now.getTime() - attempted
  return age >= 0 && age < DISCOVERY_RETRY_SUPPRESSION_MS
}

// --- Bounded runner ---------------------------------------------------------

export interface CatalogDiscoveryEngine {
  newSession(cwd: string, mcpServers?: readonly McpServerEntry[]): Promise<NewSessionResult>
  closeSessionIfAdvertised?(sessionId: string): Promise<boolean>
  close(): Promise<void>
}

export interface CatalogDiscoveryPreparedEngine {
  readonly spawn: () => Promise<CatalogDiscoveryEngine>
}

export interface CatalogDiscoveryCandidate {
  readonly harness: string
  readonly profile: EffortProfile
  readonly acpBinary: CatalogBinaryStamp | null
  readonly authEpoch: number
  readonly cwd: string
  // Resolution is deferred into the bounded run: a throwing prepare is a
  // launch-unresolved receipt, never a setup failure.
  readonly prepare?: () => CatalogDiscoveryPreparedEngine
  // A recorded `signed-out` state skips the probe and writes a receipt; the
  // runner never mutates vendor or plugin auth state.
  readonly skip?: "signed-out"
  readonly timeoutMs?: number
}

// The setup owner's already-read facts for one eligible profile. Structural
// on purpose: the setup owner filters with its own registry predicate, and
// core takes no dependency on that registry shape.
export interface StartupDiscoveryProfile {
  readonly harness: string
  readonly profile: EffortProfile
  readonly acpBinary: {
    readonly path: string | null
    readonly version: string | null
    readonly identity?: ArtifactIdentity
    readonly package?: string
  }
  readonly authEpoch: number
  readonly cwd: string
  // The recorded sign-in state the setup owner already holds. Deriving the
  // `signed-out` skip here keeps the runner from re-reading auth state.
  readonly signIn?: "signed-in" | "signed-out"
  readonly prepare: () => CatalogDiscoveryPreparedEngine
}

const startupDiscoveryCandidate = (input: StartupDiscoveryProfile): CatalogDiscoveryCandidate => ({
  harness: input.harness,
  profile: input.profile,
  // An unresolved artifact path is the honest null stamp, never a
  // partial stamp the suppression key would treat as a real scope.
  acpBinary: input.acpBinary.path === null
    ? null
    : {
      path: input.acpBinary.path,
      version: input.acpBinary.version,
      ...(input.acpBinary.identity === undefined ? {} : { identity: input.acpBinary.identity }),
      ...(input.acpBinary.package === undefined ? {} : { package: input.acpBinary.package }),
    },
  authEpoch: input.authEpoch,
  cwd: input.cwd,
  ...(input.signIn === "signed-out" ? { skip: "signed-out" as const } : {}),
  prepare: input.prepare,
})

export const startupDiscoveryCandidates = (
  profiles: readonly StartupDiscoveryProfile[],
): readonly CatalogDiscoveryCandidate[] => profiles.map(startupDiscoveryCandidate)

export interface CatalogDiscoveryStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: CatalogDiscoveryReceipt | CatalogEvidence): Promise<void>
  readonly lockScope?: string
}

export interface CatalogDiscoveryPorts {
  readonly candidates: readonly CatalogDiscoveryCandidate[]
  readonly storage: CatalogDiscoveryStorage
  readonly now?: () => Date
  readonly journal?: (subject: string, detail: string) => void
  // Optional caller cancellation (disposal, superseding auth epoch, or tests);
  // bounded by each candidate's `timeoutMs`.
  readonly signal?: AbortSignal
  // Decision 147: provider-catalog coalesces single-flight discovery and fresh
  // evidence reuse across workspaces sharing `(harness, acpBinary, authEpoch)`;
  // defaults to strict `workspace-observation` for direct callers.
  readonly scopeKind?: CatalogScopeKind
}

export interface CatalogDiscoveryResult {
  readonly harness: string
  readonly receipt?: CatalogDiscoveryReceipt
  readonly evidence?: CatalogEvidence
  readonly suppressed: boolean
}

interface DeadlineState {
  readonly controller: AbortController
  timedOut: boolean
}

const startDeadline = (
  harness: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): { readonly deadline: DeadlineState; readonly stop: () => void } => {
  const deadline: DeadlineState = { controller: new AbortController(), timedOut: false }
  const timeout = setTimeout(() => {
    deadline.timedOut = true
    deadline.controller.abort(new Error(`${harness}: startup catalog discovery timed out`))
  }, timeoutMs)
  const external = () => deadline.controller.abort(signal?.reason)
  if (signal?.aborted === true) external()
  else signal?.addEventListener("abort", external, { once: true })
  return {
    deadline,
    stop: () => {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", external)
    },
  }
}

const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })

const URL_IN_TEXT_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>'"`)\]]+/gi
const URL_SENSITIVE_PARAM_RE =
  /(?:^|[_-])(?:token|key|secret|auth|password|passwd|pwd|sig|signature|credential|cred|session|sessionid|sid|jwt|bearer|code|oauth|apikey|api_key|access_token|refresh_token|id_token|client_secret|private_key)$|(?:access|refresh|id|auth|session|api|client|private)(?:Token|Key|Secret|Id|Signature|Credential)$|^(?:x-amz-(?:security-token|signature|credential))$/i

const safeDecodeParamKey = (key: string): string => {
  try { return decodeURIComponent(key) } catch { return key }
}

const scrubUrlSecrets = (text: string): string =>
  text.replace(URL_IN_TEXT_RE, (raw) =>
    raw
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]+@/i, "$1")
      .replace(/([?&#])([^=&#\s]+)=([^&#\s]*)/g, (full, sep: string, key: string) =>
        URL_SENSITIVE_PARAM_RE.test(safeDecodeParamKey(key).trim()) || URL_SENSITIVE_PARAM_RE.test(key.trim())
          ? `${sep}${key}=REDACTED`
          : full,
      ),
  )

const errorDetail = (error: unknown): string => {
  const message = scrubUrlSecrets(error instanceof Error ? error.message : String(error))
  const normalized = message.replace(/\s+/g, " ").trim()
  return normalized.length > 300 ? `${normalized.slice(0, 297)}...` : normalized
}

const carrierPresent = (catalog: SessionCatalogSnapshot): boolean =>
  catalog.models.length > 0 || catalog.currentModel !== null || catalog.modes.length > 0 ||
  catalog.permissions.length > 0 || catalog.currentPermissions !== null ||
  catalog.catalog !== undefined || (catalog.vendorCatalog?.availableModelIds.length ?? 0) > 0

const outcomeOfError = (error: unknown, deadline: DeadlineState): CatalogDiscoveryOutcome => {
  if (deadline.timedOut) return "timeout"
  if (error instanceof LaunchResolutionError) return "launch-unresolved"
  if (!deadline.controller.signal.aborted) {
    const facts = acpErrorFacts(error)
    if (facts?.failureClass === "auth" || facts?.permanentFailure === "authentication required") return "auth-required"
  }
  return "failed"
}

interface ProbeOwnership {
  engine?: CatalogDiscoveryEngine
  engineClosed: boolean
  spawnAttempted: boolean
  spawnRejected: boolean
  spawnUnconfirmed: boolean
  sessionClosed: boolean
  closeFailure: boolean
}

const newProbeOwnership = (): ProbeOwnership => ({
  engineClosed: false, spawnAttempted: false, spawnRejected: false,
  spawnUnconfirmed: false, sessionClosed: false, closeFailure: false,
})

interface CatalogProbeRun {
  readonly outcome: CatalogDiscoveryOutcome
  readonly evidence?: CatalogEvidence
  readonly foreignSessionID?: string
  readonly observedAt?: string
  readonly detail?: string
}

interface CandidateRun extends CatalogProbeRun {
  readonly teardown: CatalogDiscoveryTeardown
  readonly callerAborted?: boolean
}

interface ProbeAttempt {
  readonly candidate: CatalogDiscoveryCandidate
  readonly deadline: DeadlineState
  readonly ownership: ProbeOwnership
  readonly journal: (subject: string, detail: string) => void
}

type SpawnSettlement =
  | { readonly kind: "spawned"; readonly engine: CatalogDiscoveryEngine }
  | { readonly kind: "rejected"; readonly error: unknown }

// The settlement promise never rejects: a late spawn rejection is a decoded
// outcome, so no caller can leave an unhandled rejection behind.
const settleSpawn = (spawning: Promise<CatalogDiscoveryEngine>): Promise<SpawnSettlement> =>
  spawning.then(
    (engine): SpawnSettlement => ({ kind: "spawned", engine }),
    (error): SpawnSettlement => ({ kind: "rejected", error }),
  )

// A probe that is already bounded may still own a spawn that lands just after
// the abort. Wait a short bounded grace so the engine can be closed before the
// receipt records the teardown; `undefined` means the spawn stayed unsettled.
const settleSpawnWithinGrace = async (settlement: Promise<SpawnSettlement>): Promise<SpawnSettlement | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const grace = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), SPAWN_SETTLEMENT_GRACE_MS)
  })
  try {
    return await Promise.race([settlement, grace])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const teardownOf = (ownership: ProbeOwnership): CatalogDiscoveryTeardown => {
  const engineSeen = ownership.engine !== undefined
  if (!ownership.spawnAttempted || (ownership.spawnRejected && !engineSeen)) return "not-spawned"
  if (!engineSeen || ownership.spawnUnconfirmed) return "close-failed"
  if (ownership.closeFailure) return "close-failed"
  return ownership.sessionClosed ? "session-closed+process-closed" : "process-closed"
}

const closeOwnedEngine = async (attempt: ProbeAttempt): Promise<boolean> => {
  const engine = attempt.ownership.engine
  if (engine === undefined || attempt.ownership.engineClosed) return true
  attempt.ownership.engineClosed = true
  try {
    await engine.close()
    return true
  } catch (error) {
    attempt.journal(
      `catalog-discovery "${attempt.candidate.harness}"`,
      `owned-process-close failed: ${errorDetail(error)}`,
    )
    return false
  }
}

const adoptLateSpawn = async (settlement: Promise<SpawnSettlement>, attempt: ProbeAttempt): Promise<void> => {
  const { candidate, ownership, journal } = attempt
  const late = await settleSpawnWithinGrace(settlement)
  if (late === undefined) {
    ownership.spawnUnconfirmed = true
    journal(`catalog-discovery "${candidate.harness}"`, `spawn did not settle within ${SPAWN_SETTLEMENT_GRACE_MS}ms; process closure unconfirmed`)
    void settlement.then((outcome) => {
      if (outcome.kind === "spawned") {
        ownership.engine = outcome.engine
        void closeOwnedEngine(attempt)
        return
      }
      journal(`catalog-discovery "${candidate.harness}"`, `late spawn rejected after the teardown bound: ${errorDetail(outcome.error)}`)
    })
    return
  }
  if (late.kind === "spawned") {
    ownership.engine = late.engine
    return
  }
  ownership.spawnRejected = true
  journal(`catalog-discovery "${candidate.harness}"`, `spawn failed after abort: ${errorDetail(late.error)}`)
}

const spawnOwnedEngine = async (
  prepared: CatalogDiscoveryPreparedEngine,
  attempt: ProbeAttempt,
): Promise<CatalogDiscoveryEngine> => {
  let spawning: Promise<CatalogDiscoveryEngine>
  try {
    spawning = prepared.spawn()
  } catch (error) {
    attempt.ownership.spawnRejected = true
    throw error
  }
  attempt.ownership.spawnAttempted = true
  const settlement = settleSpawn(spawning)
  let spawned: SpawnSettlement
  try {
    spawned = await raceAbort(settlement, attempt.deadline.controller.signal)
  } catch (error) {
    await adoptLateSpawn(settlement, attempt)
    throw error
  }
  if (spawned.kind === "rejected") {
    attempt.ownership.spawnRejected = true
    throw spawned.error
  }
  attempt.ownership.engine = spawned.engine
  return spawned.engine
}

const closeAdvertisedSession = async (
  engine: CatalogDiscoveryEngine,
  sessionId: string,
  attempt: ProbeAttempt,
): Promise<void> => {
  if (engine.closeSessionIfAdvertised === undefined) return
  try {
    const closed = await raceAbort(engine.closeSessionIfAdvertised(sessionId), attempt.deadline.controller.signal)
    if (closed) attempt.ownership.sessionClosed = true
  } catch (error) {
    attempt.ownership.closeFailure = true
    attempt.journal(`catalog-discovery "${attempt.candidate.harness}"`, `session/close failed: ${errorDetail(error)}`)
  }
}

const readPriorEvidence = async (
  attempt: ProbeAttempt,
  storage: CatalogDiscoveryStorage,
): Promise<CatalogEvidence | undefined> => {
  const { candidate, journal } = attempt
  const priorRaw = await storage.get(catalogEvidenceKey(candidate.harness)).catch(() => undefined)
  const parsedPrior = parseCatalogEvidence(priorRaw)
  const prior = parsedPrior !== undefined && parsedPrior.harness === candidate.harness ? parsedPrior : undefined
  if (priorRaw !== undefined && prior === undefined) {
    journal(
      `catalog-discovery "${candidate.harness}"`,
      "ignored stored catalog evidence for another Harness or failed decode",
    )
  }
  return prior
}

const classifyCatalogProbe = async (
  attempt: ProbeAttempt,
  foreignSessionID: string,
  catalog: SessionCatalogSnapshot,
  storage: CatalogDiscoveryStorage,
): Promise<CatalogProbeRun> => {
  const { candidate, journal } = attempt
  const observedAt = catalog.observedAt
  if (!carrierPresent(catalog)) {
    return { outcome: "no-catalog", foreignSessionID, observedAt }
  }
  if (candidate.acpBinary === null) {
    return {
      outcome: "failed",
      foreignSessionID,
      observedAt,
      detail: "session/new carried a catalog without a resolved artifact stamp",
    }
  }
  const acpBinary = candidate.acpBinary
  let evidence: CatalogEvidence | undefined
  try {
    evidence = await catalogEvidenceLocks.run(storage, candidate.harness, async () => {
      const prior = await readPriorEvidence(attempt, storage)
      if (prior?.authEpoch !== undefined && prior.authEpoch > candidate.authEpoch) {
        journal(
          `catalog-discovery "${candidate.harness}"`,
          `skipped stale catalog evidence write for authEpoch ${candidate.authEpoch} (stored ${prior.authEpoch})`,
        )
        return undefined
      }
      const built = buildScopedCatalogEvidence({
        harness: candidate.harness,
        acpBinary,
        authEpoch: candidate.authEpoch,
        cwd: candidate.cwd,
        catalog,
        ...(prior === undefined ? {} : { priorUpdates: prior.updates }),
      })
      await storage.set(catalogEvidenceKey(candidate.harness), built)
      return built
    })
  } catch (error) {
    journal(`catalog-discovery "${candidate.harness}"`, `catalog evidence write failed: ${errorDetail(error)}`)
    return {
      outcome: "failed",
      foreignSessionID,
      observedAt,
      detail: "catalog evidence could not be persisted",
    }
  }
  return evidence === undefined
    ? { outcome: "observed", foreignSessionID, observedAt }
    : { outcome: "observed", evidence, foreignSessionID, observedAt }
}

const failedProbeRun = (error: unknown, deadline: DeadlineState): CatalogProbeRun => {
  const outcome = outcomeOfError(error, deadline)
  return {
    outcome,
    ...(outcome === "failed" || outcome === "launch-unresolved" ? { detail: errorDetail(error) } : {}),
  }
}

const runProbe = async (
  attempt: ProbeAttempt,
  ports: CatalogDiscoveryPorts,
  now: () => Date,
): Promise<CatalogProbeRun> => {
  const { candidate, deadline, journal } = attempt
  deadline.controller.signal.throwIfAborted()
  if (candidate.prepare === undefined) {
    return { outcome: "launch-unresolved" }
  }
  let prepared: CatalogDiscoveryPreparedEngine
  try {
    prepared = candidate.prepare()
  } catch (error) {
    // prepare() only resolves and verifies the launch, so any throw here is
    // an unresolved launch, never an observed foreign failure.
    journal(`catalog-discovery "${candidate.harness}"`, `prepare refused: ${errorDetail(error)}`)
    return { outcome: "launch-unresolved", detail: errorDetail(error) }
  }
  deadline.controller.signal.throwIfAborted()
  const engine = await spawnOwnedEngine(prepared, attempt)
  if (deadline.controller.signal.aborted) throw deadline.controller.signal.reason
  const session = await raceAbort(engine.newSession(candidate.cwd, []), deadline.controller.signal)
  const observedAt = now().toISOString()
  const catalog = extractSessionCatalog(session, observedAt, candidate.profile)
  await closeAdvertisedSession(engine, session.sessionId, attempt)
  deadline.controller.signal.throwIfAborted()
  return classifyCatalogProbe(attempt, session.sessionId, catalog, ports.storage)
}

const probeCandidate = async (
  candidate: CatalogDiscoveryCandidate,
  ports: CatalogDiscoveryPorts,
  now: () => Date,
  timeoutMs: number,
): Promise<CandidateRun> => {
  const { deadline, stop } = startDeadline(candidate.harness, timeoutMs, ports.signal)
  const attempt: ProbeAttempt = {
    candidate,
    deadline,
    ownership: newProbeOwnership(),
    journal: ports.journal ?? (() => { }),
  }
  let result: CatalogProbeRun = { outcome: "failed" }
  try {
    result = await runProbe(attempt, ports, now)
  } catch (error) {
    result = failedProbeRun(error, deadline)
  } finally {
    stop()
    if (!(await closeOwnedEngine(attempt))) attempt.ownership.closeFailure = true
  }
  const callerAborted = ports.signal?.aborted === true && !deadline.timedOut
  return { ...result, teardown: teardownOf(attempt.ownership), ...(callerAborted ? { callerAborted: true } : {}) }
}

const hasNewerStoredEpoch = async (
  storage: CatalogDiscoveryStorage,
  harness: string,
  authEpoch: number,
): Promise<boolean> => {
  const receipt = parseCatalogDiscoveryReceipt(await storage.get(catalogDiscoveryKey(harness)).catch(() => undefined))
  if (receipt !== undefined && receipt.harness === harness && receipt.authEpoch > authEpoch) return true
  const evidence = parseCatalogEvidence(await storage.get(catalogEvidenceKey(harness)).catch(() => undefined))
  return evidence !== undefined && evidence.harness === harness && evidence.authEpoch !== undefined && evidence.authEpoch > authEpoch
}

const buildReceipt = (
  candidate: CatalogDiscoveryCandidate,
  attemptedAt: string,
  timeoutMs: number,
  run: Pick<CandidateRun, "outcome" | "teardown" | "foreignSessionID" | "observedAt" | "detail">,
): CatalogDiscoveryReceipt => ({
  v: 1,
  harness: candidate.harness,
  attemptedAt,
  source: "session/new",
  timeoutMs,
  ...(candidate.acpBinary === null ? {} : { acpBinary: candidate.acpBinary }),
  authEpoch: candidate.authEpoch,
  cwd: candidate.cwd,
  disclosure: CATALOG_DISCOVERY_DISCLOSURE,
  outcome: run.outcome,
  teardown: run.teardown,
  ...(run.foreignSessionID === undefined ? {} : { foreignSessionID: run.foreignSessionID }),
  ...(run.observedAt === undefined ? {} : { observedAt: run.observedAt }),
  ...(run.detail === undefined ? {} : { detail: run.detail }),
})

const runCandidate = async (
  candidate: CatalogDiscoveryCandidate,
  ports: CatalogDiscoveryPorts,
): Promise<CatalogDiscoveryResult> => {
  const now = ports.now ?? (() => new Date())
  const attemptedAt = now().toISOString()
  // One clamp owns both the deadline and the recorded receipt, so an
  // injected out-of-range timeout cannot mint an undecodable receipt or an
  // unbounded wait.
  const timeoutMs = boundSessionProbeTimeout(candidate.timeoutMs)
  const expectation: CatalogDiscoveryExpectation = {
    harness: candidate.harness,
    acpBinary: candidate.acpBinary,
    authEpoch: candidate.authEpoch,
    cwd: candidate.cwd,
  }
  const scopeKind: CatalogScopeKind = ports.scopeKind ?? "workspace-observation"
  const evidence = await ports.storage.get(catalogEvidenceKey(candidate.harness)).catch(() => undefined)
  const priorReceipt = await ports.storage.get(catalogDiscoveryKey(candidate.harness)).catch(() => undefined)
  if (discoverySuppressesProbe({ now: now(), expected: expectation, evidence, receipt: priorReceipt, scopeKind })) {
    const freshEvidence = freshEvidenceForScope(evidence, expectation, scopeKind)
    return { harness: candidate.harness, suppressed: true, ...(freshEvidence === undefined ? {} : { evidence: freshEvidence }) }
  }
  const run: CandidateRun = candidate.skip === "signed-out"
    ? { outcome: "auth-required", teardown: "not-spawned", detail: "recorded signed-out state — no probe attempted" }
    : await probeCandidate(candidate, ports, now, timeoutMs)
  const receipt = buildReceipt(candidate, attemptedAt, timeoutMs, run)
  const skipPersistReceipt = run.callerAborted === true && run.outcome === "failed"
  if (!skipPersistReceipt) {
    try {
      await catalogEvidenceLocks.run(ports.storage, candidate.harness, async () => {
        if (await hasNewerStoredEpoch(ports.storage, candidate.harness, candidate.authEpoch)) return
        await ports.storage.set(catalogDiscoveryKey(candidate.harness), receipt)
      })
    } catch (error) {
      ports.journal?.(`catalog-discovery "${candidate.harness}"`, `receipt write failed: ${errorDetail(error)}`)
    }
  }
  return { harness: candidate.harness, receipt, suppressed: false, ...(run.evidence === undefined ? {} : { evidence: run.evidence }) }
}

interface InFlightDiscovery {
  readonly key: string
  readonly run: Promise<CatalogDiscoveryResult>
  readonly probeAbort: AbortController
  activeCallers: number
}

const inFlight = new Map<string, InFlightDiscovery>()

const artifactIdentityKey = (stamp: CatalogBinaryStamp | null): readonly unknown[] | null =>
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

// Deterministic single-flight key: under `provider-catalog`, multiple
// workspaces in one host server share one probe for `(harness, authEpoch,
// acpBinary)`; under `workspace-observation`, `cwd` stays part of the key.
const inFlightKey = (candidate: CatalogDiscoveryCandidate, scopeKind: CatalogScopeKind): string =>
  JSON.stringify(
    scopeKind === "provider-catalog"
      ? [scopeKind, candidate.harness, candidate.authEpoch, candidate.skip ?? null, artifactIdentityKey(candidate.acpBinary)]
      : [scopeKind, candidate.harness, candidate.authEpoch, candidate.skip ?? null, normalizeWorkspaceIdentity(candidate.cwd), artifactIdentityKey(candidate.acpBinary)],
  )

const abortedDiscoveryResult = (
  candidate: CatalogDiscoveryCandidate,
  ports: CatalogDiscoveryPorts,
  reason: unknown,
): CatalogDiscoveryResult => ({
  harness: candidate.harness,
  suppressed: false,
  receipt: buildReceipt(
    candidate,
    (ports.now ?? (() => new Date()))().toISOString(),
    boundSessionProbeTimeout(candidate.timeoutMs),
    { outcome: "failed", teardown: "not-spawned", detail: errorDetail(reason ?? new Error("discovery caller aborted")) },
  ),
})

const attachCaller = (
  entry: InFlightDiscovery,
  candidate: CatalogDiscoveryCandidate,
  ports: CatalogDiscoveryPorts,
): Promise<CatalogDiscoveryResult> => {
  const signal = ports.signal
  if (signal === undefined) return entry.run
  return new Promise<CatalogDiscoveryResult>((resolve, reject) => {
    let settled = false
    const finish = (cb: () => void): void => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onAbort)
      cb()
    }
    const onAbort = (): void => {
      entry.activeCallers = Math.max(0, entry.activeCallers - 1)
      if (entry.activeCallers === 0) {
        if (inFlight.get(entry.key) === entry) inFlight.delete(entry.key)
        entry.probeAbort.abort(signal.reason)
        return
      }
      finish(() => resolve(abortedDiscoveryResult(candidate, ports, signal.reason)))
    }
    if (signal.aborted) {
      onAbort()
      if (settled) return
    } else {
      signal.addEventListener("abort", onAbort, { once: true })
    }
    void entry.run.then(
      (result) => finish(() => resolve(result)),
      (error: unknown) => finish(() => reject(error)),
    )
  })
}

const startCandidate = (candidate: CatalogDiscoveryCandidate, ports: CatalogDiscoveryPorts): Promise<CatalogDiscoveryResult> => {
  if (ports.signal?.aborted === true) {
    return Promise.resolve(abortedDiscoveryResult(candidate, ports, ports.signal.reason))
  }
  const key = inFlightKey(candidate, ports.scopeKind ?? "workspace-observation")
  const existing = inFlight.get(key)
  if (existing !== undefined && !existing.probeAbort.signal.aborted) {
    existing.activeCallers += 1
    return attachCaller(existing, candidate, ports)
  }
  const probeAbort = new AbortController()
  const run = runCandidate(candidate, { ...ports, signal: probeAbort.signal })
  const entry: InFlightDiscovery = { key, run, probeAbort, activeCallers: 1 }
  inFlight.set(key, entry)
  const release = () => {
    if (inFlight.get(key) === entry) inFlight.delete(key)
  }
  void run.then(release, release)
  return attachCaller(entry, candidate, ports)
}

// One single-flight promise per Harness/scope: concurrent setup replays join
// the same bounded run instead of minting duplicate foreign sessions.
export const runCatalogDiscovery = async (ports: CatalogDiscoveryPorts): Promise<readonly CatalogDiscoveryResult[]> =>
  Promise.all(ports.candidates.map((candidate) => startCandidate(candidate, ports)))
