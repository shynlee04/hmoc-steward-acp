// Pre-turn catalog discovery (REQ-HM-05/06): bounded startup observation of
// session/new catalogs with zero prompts, sign-ins, MCP servers, or bindings.
import type { ArtifactIdentity } from "../cross-os-platform"
import { LaunchResolutionError } from "../launch-resolution"
import { catalogEvidenceKey, extractCatalogFacetEvidence, parseCatalogEvidence } from "./catalog-evidence"
import type {
  CatalogBinaryStamp,
  CatalogEvidence,
  CatalogEvidenceObservation,
  CatalogMetadata,
  CatalogScopeKind,
} from "./catalog-evidence"
import {
  findDiscoveryCatalogFacet,
  readCatalogErrorFacts,
  type CatalogConfigOption,
  type CatalogDiscoverySessionResult,
  type CatalogEffortProfile,
  type CatalogMcpServerEntry,
  type SessionVendorCatalog,
} from "./catalog-types"
import {
  normalizeObservedModelContextLimits,
  parseDiscoveryReceipt,
  retainCatalogEvidenceUpdates,
  sessionAuthVerifiedFor,
  type DiscoveryOutcome,
  type DiscoveryReceiptShape,
  type DiscoveryTeardown,
  type ObservedModelContextLimit,
} from "./discovery-helpers"
import { runCoordinatedDiscovery } from "./discovery-coordinator"
import { probeDiscoveryCandidate } from "./discovery-probe"

const CATALOG_DISCOVERY_PREFIX = "catalog-discovery/"
export const catalogDiscoveryKey = (harnessId: string): string => `${CATALOG_DISCOVERY_PREFIX}${harnessId}`

const PROBE_DEFAULT_TIMEOUT_MS = 15_000
const PROBE_MIN_TIMEOUT_MS = 100
const SESSION_PROBE_MAX_TIMEOUT_MS = 15_000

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
  readonly modelContextLimits?: readonly ObservedModelContextLimit[]
  readonly catalog?: CatalogMetadata
  readonly vendorCatalog?: SessionVendorCatalog
  readonly vendorCatalogStatus?: CatalogDiscoverySessionResult["vendorCatalogStatus"]
}

const optionChoices = (option: CatalogConfigOption | undefined): readonly string[] =>
  (option?.options ?? []).map((choice) => choice.value).filter((value) => value.length > 0)

export const extractSessionCatalog = (
  session: CatalogDiscoverySessionResult,
  observedAt: string,
  profile?: CatalogEffortProfile,
): SessionCatalogSnapshot => {
  const modelOpt = findDiscoveryCatalogFacet(session.configOptions, "model")
  const modelFacet = extractCatalogFacetEvidence(modelOpt)
  const thinkingOpt = findDiscoveryCatalogFacet(session.configOptions, "effort", profile)
  const permissionsOpt = findDiscoveryCatalogFacet(session.configOptions, "permissions", profile)
  const modeOpt = findDiscoveryCatalogFacet(session.configOptions, "mode")
  const modesFromState = (session.modes?.availableModes ?? [])
    .map((entry) => entry.id)
    .filter((id) => id.length > 0)
  const modes = modesFromState.length > 0 ? modesFromState : optionChoices(modeOpt)
  const currentMode = session.modes?.currentModeId ?? modeOpt?.currentValue ?? null
  const catalog = modelFacet?.catalog
  const modelContextLimits = normalizeObservedModelContextLimits(session.modelContextLimits)
  return {
    foreignSessionID: session.sessionId,
    observedAt,
    models: modelFacet?.choices ?? [],
    currentModel: modelFacet?.current ?? null,
    modes,
    currentMode,
    thinking: optionChoices(thinkingOpt),
    currentThinking: thinkingOpt?.currentValue ?? null,
    permissions: optionChoices(permissionsOpt),
    currentPermissions: permissionsOpt?.currentValue ?? null,
    sessionAuthVerified: sessionAuthVerifiedFor(session.latestAuthStatus, session.sessionId),
    ...(modelContextLimits === undefined ? {} : { modelContextLimits }),
    ...(catalog === undefined ? {} : { catalog }),
    ...(session.vendorCatalog === undefined ? {} : { vendorCatalog: session.vendorCatalog }),
    ...(session.vendorCatalogStatus === undefined ? {} : { vendorCatalogStatus: session.vendorCatalogStatus }),
  }
}

export const buildScopedCatalogEvidence = (input: {
  readonly harness: string
  readonly acpBinary: {
    readonly path: string
    readonly version: string | null
    readonly identity?: ArtifactIdentity
    readonly package?: string
  }
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
  readonly catalog: SessionCatalogSnapshot
  readonly priorUpdates?: readonly CatalogEvidenceObservation[]
}): CatalogEvidence => {
  const { harness, acpBinary, authEpoch, cwd, catalog, priorUpdates = [] } = input
  const accountId = input.accountId ?? "default"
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
    accountId,
    cwd,
    ...(catalog.models.length > 0 || catalog.currentModel !== null || catalog.catalog !== undefined
      ? {
          model: {
            choices: [...catalog.models],
            ...(catalog.currentModel === null ? {} : { current: catalog.currentModel }),
            ...(catalog.catalog === undefined ? {} : { catalog: catalog.catalog }),
          },
        }
      : {}),
    ...(catalog.thinking.length > 0 || catalog.currentThinking !== null
      ? { thinking: { choices: [...catalog.thinking], ...(catalog.currentThinking === null ? {} : { current: catalog.currentThinking }) } }
      : {}),
    ...(catalog.permissions.length > 0 || catalog.currentPermissions !== null
      ? {
          permissions: {
            choices: [...catalog.permissions],
            ...(catalog.currentPermissions === null ? {} : { current: catalog.currentPermissions }),
          },
        }
      : {}),
    ...(catalog.vendorCatalog === undefined ? {} : { vendorCatalog: catalog.vendorCatalog }),
    ...(catalog.modelContextLimits === undefined
      ? {}
      : { modelContextLimits: catalog.modelContextLimits.map((limit) => ({ model: limit.modelId, tokens: limit.tokens })) }),
    sessionAuthVerified: catalog.sessionAuthVerified,
  }
  return {
    v: 1,
    harness,
    acpBinary: stamp,
    authEpoch,
    accountId,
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
    sessionAuthVerified: catalog.sessionAuthVerified,
    ...(catalog.catalog === undefined ? {} : { catalog: catalog.catalog }),
    updates: retainCatalogEvidenceUpdates(priorUpdates, row, harness, stamp),
  }
}

export type CatalogDiscoveryOutcome = DiscoveryOutcome
export type CatalogDiscoveryTeardown = DiscoveryTeardown
export type CatalogDiscoveryReceipt = DiscoveryReceiptShape
export const parseCatalogDiscoveryReceipt = (raw: unknown): CatalogDiscoveryReceipt | undefined =>
  parseDiscoveryReceipt(raw)

export interface CatalogDiscoveryEngine {
  newSession(cwd: string, mcpServers?: readonly CatalogMcpServerEntry[]): Promise<CatalogDiscoverySessionResult>
  closeSessionIfAdvertised?(sessionId: string): Promise<boolean>
  close(): Promise<void>
}

export interface CatalogDiscoveryPreparedEngine {
  readonly spawn: () => Promise<CatalogDiscoveryEngine>
}

export interface CatalogDiscoveryCandidate {
  readonly harness: string
  readonly profile: CatalogEffortProfile
  readonly acpBinary: CatalogBinaryStamp | null
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
  readonly prepare?: () => CatalogDiscoveryPreparedEngine
  readonly skip?: "signed-out"
  readonly timeoutMs?: number
}

export interface StartupDiscoveryProfile {
  readonly harness: string
  readonly profile: CatalogEffortProfile
  readonly acpBinary: {
    readonly path: string | null
    readonly version: string | null
    readonly identity?: ArtifactIdentity
    readonly package?: string
  }
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
  readonly signIn?: "signed-in" | "signed-out"
  readonly prepare: () => CatalogDiscoveryPreparedEngine
}

const startupDiscoveryCandidate = (input: StartupDiscoveryProfile): CatalogDiscoveryCandidate => ({
  harness: input.harness,
  profile: input.profile,
  acpBinary:
    input.acpBinary.path === null
      ? null
      : {
          path: input.acpBinary.path,
          version: input.acpBinary.version,
          ...(input.acpBinary.identity === undefined ? {} : { identity: input.acpBinary.identity }),
          ...(input.acpBinary.package === undefined ? {} : { package: input.acpBinary.package }),
        },
  authEpoch: input.authEpoch,
  ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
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
  readonly signal?: AbortSignal
  readonly scopeKind?: CatalogScopeKind
}

export interface CatalogDiscoveryResult {
  readonly harness: string
  readonly receipt?: CatalogDiscoveryReceipt
  readonly evidence?: CatalogEvidence
  readonly suppressed: boolean
}

const classifyDiscoveryError = (error: unknown, timedOut: boolean, aborted: boolean): CatalogDiscoveryOutcome => {
  if (timedOut) return "timeout"
  if (error instanceof LaunchResolutionError) return "launch-unresolved"
  if (!aborted) {
    const facts = readCatalogErrorFacts(error)
    if (facts?.failureClass === "auth" || facts?.permanentFailure === "authentication required") return "auth-required"
  }
  return "failed"
}

export const runCatalogDiscovery = async (
  ports: CatalogDiscoveryPorts,
): Promise<readonly CatalogDiscoveryResult[]> =>
  runCoordinatedDiscovery<CatalogDiscoveryCandidate, CatalogEvidence>({
    candidates: ports.candidates,
    storage: ports.storage,
    evidenceKey: catalogEvidenceKey,
    discoveryKey: catalogDiscoveryKey,
    parseEvidence: parseCatalogEvidence,
    boundTimeout: boundSessionProbeTimeout,
    probeCandidate: (candidate, now, timeoutMs, signal) =>
      probeDiscoveryCandidate<CatalogDiscoverySessionResult, SessionCatalogSnapshot, CatalogEvidence>(candidate, timeoutMs, {
        storage: ports.storage,
        evidenceKey: catalogEvidenceKey,
        parsePriorEvidence: parseCatalogEvidence,
        extractCatalog: (session, observedAt) => extractSessionCatalog(session, observedAt, candidate.profile),
        buildEvidence: buildScopedCatalogEvidence,
        classifyError: classifyDiscoveryError,
        now,
        signal,
        ...(ports.journal === undefined ? {} : { journal: ports.journal }),
      }),
    ...(ports.now === undefined ? {} : { now: ports.now }),
    ...(ports.journal === undefined ? {} : { journal: ports.journal }),
    ...(ports.signal === undefined ? {} : { signal: ports.signal }),
    ...(ports.scopeKind === undefined ? {} : { scopeKind: ports.scopeKind }),
  })
