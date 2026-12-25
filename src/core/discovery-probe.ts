import type { CatalogBinaryStamp, CatalogEvidenceLike, CatalogMetadata } from "./catalog-scope"
import {
  discoveryErrorDetail,
  type DiscoveryOutcome,
  type DiscoveryTeardown,
  type ObservedModelContextLimit,
} from "./discovery-helpers"
import { catalogEvidenceLocks } from "./scoped-lock"

const SPAWN_SETTLEMENT_GRACE_MS = 500
const DIAGNOSTIC_INITIALIZE_BRAND = Symbol.for("hivemind.steward.acp.diagnosticInitializeInspection")

const isDiagnosticInspection = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  ((DIAGNOSTIC_INITIALIZE_BRAND in value && Reflect.get(value, DIAGNOSTIC_INITIALIZE_BRAND) === true) ||
    ("mode" in value && Reflect.get(value, "mode") === "diagnostic"))

export interface ProbeEnginePort<TSession extends { readonly sessionId: string }> {
  newSession(cwd: string, mcpServers?: readonly never[]): Promise<TSession>
  closeSessionIfAdvertised?(sessionId: string): Promise<boolean>
  close(): Promise<void>
}

export interface ProbePreparedEnginePort<TSession extends { readonly sessionId: string }> {
  readonly spawn: () => Promise<ProbeEnginePort<TSession>>
}

export interface ProbeCatalogSnapshotLike {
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
  readonly vendorCatalog?: { readonly availableModelIds: readonly string[] }
}

export interface ProbeStoragePort<TEvidence> {
  get(key: string): Promise<unknown>
  set(key: string, value: TEvidence): Promise<void>
  readonly lockScope?: string
}

export interface ProbeCandidateInput<TSession extends { readonly sessionId: string }> {
  readonly harness: string
  readonly acpBinary: CatalogBinaryStamp | null
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
  readonly prepare?: () => ProbePreparedEnginePort<TSession>
}

export interface ProbeCandidateRun<TEvidence> {
  readonly outcome: DiscoveryOutcome
  readonly teardown: DiscoveryTeardown
  readonly evidence?: TEvidence
  readonly foreignSessionID?: string
  readonly observedAt?: string
  readonly detail?: string
  readonly callerAborted?: boolean
}

export interface ProbeExecutionPorts<
  TSession extends { readonly sessionId: string },
  TSnapshot extends ProbeCatalogSnapshotLike,
  TEvidence extends CatalogEvidenceLike,
> {
  readonly storage: ProbeStoragePort<TEvidence>
  readonly evidenceKey: (harnessId: string) => string
  readonly parsePriorEvidence: (raw: unknown) => TEvidence | undefined
  readonly extractCatalog: (session: TSession, observedAt: string) => TSnapshot
  readonly buildEvidence: (input: {
    readonly harness: string
    readonly acpBinary: CatalogBinaryStamp
    readonly authEpoch: number
    readonly accountId?: string
    readonly cwd: string
    readonly catalog: TSnapshot
    readonly priorUpdates?: TEvidence["updates"]
  }) => TEvidence
  readonly classifyError: (error: unknown, timedOut: boolean, aborted: boolean) => DiscoveryOutcome
  readonly now: () => Date
  readonly signal?: AbortSignal
  readonly journal?: (subject: string, detail: string) => void
}

interface DeadlineState {
  readonly controller: AbortController
  timedOut: boolean
}

interface ProbeOwnership<TSession extends { readonly sessionId: string }> {
  engine?: ProbeEnginePort<TSession>
  engineClosed: boolean
  spawnAttempted: boolean
  spawnRejected: boolean
  spawnUnconfirmed: boolean
  sessionClosed: boolean
  closeFailure: boolean
}

interface ProbeAttempt<TSession extends { readonly sessionId: string }> {
  readonly candidate: ProbeCandidateInput<TSession>
  readonly deadline: DeadlineState
  readonly ownership: ProbeOwnership<TSession>
  readonly journal: (subject: string, detail: string) => void
}

type SpawnSettlement<TSession extends { readonly sessionId: string }> =
  | { readonly kind: "spawned"; readonly engine: ProbeEnginePort<TSession> }
  | { readonly kind: "rejected"; readonly error: unknown }

type CatalogProbeRun<TEvidence> = Omit<ProbeCandidateRun<TEvidence>, "teardown" | "callerAborted">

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

const carrierPresent = (catalog: ProbeCatalogSnapshotLike): boolean =>
  catalog.models.length > 0 ||
  catalog.currentModel !== null ||
  catalog.modes.length > 0 ||
  catalog.permissions.length > 0 ||
  catalog.currentPermissions !== null ||
  catalog.catalog !== undefined ||
  (catalog.vendorCatalog?.availableModelIds.length ?? 0) > 0 ||
  (catalog.modelContextLimits?.length ?? 0) > 0

const settleSpawn = <TSession extends { readonly sessionId: string }>(
  spawning: Promise<ProbeEnginePort<TSession>>,
): Promise<SpawnSettlement<TSession>> =>
  spawning.then(
    (engine): SpawnSettlement<TSession> => ({ kind: "spawned", engine }),
    (error): SpawnSettlement<TSession> => ({ kind: "rejected", error }),
  )

const settleSpawnWithinGrace = async <TSession extends { readonly sessionId: string }>(
  settlement: Promise<SpawnSettlement<TSession>>,
): Promise<SpawnSettlement<TSession> | undefined> => {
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

const teardownOf = <TSession extends { readonly sessionId: string }>(
  ownership: ProbeOwnership<TSession>,
): DiscoveryTeardown => {
  const engineSeen = ownership.engine !== undefined
  if (!ownership.spawnAttempted || (ownership.spawnRejected && !engineSeen)) return "not-spawned"
  if (!engineSeen || ownership.spawnUnconfirmed || ownership.closeFailure) return "close-failed"
  return ownership.sessionClosed ? "session-closed+process-closed" : "process-closed"
}

const closeOwnedEngine = async <TSession extends { readonly sessionId: string }>(
  attempt: ProbeAttempt<TSession>,
): Promise<boolean> => {
  const engine = attempt.ownership.engine
  if (engine === undefined || attempt.ownership.engineClosed) return true
  attempt.ownership.engineClosed = true
  try {
    await engine.close()
    return true
  } catch (error) {
    attempt.journal(
      `catalog-discovery "${attempt.candidate.harness}"`,
      `owned-process-close failed: ${discoveryErrorDetail(error)}`,
    )
    return false
  }
}

const adoptLateSpawn = async <TSession extends { readonly sessionId: string }>(
  settlement: Promise<SpawnSettlement<TSession>>,
  attempt: ProbeAttempt<TSession>,
): Promise<void> => {
  const { candidate, ownership, journal } = attempt
  const late = await settleSpawnWithinGrace(settlement)
  if (late === undefined) {
    ownership.spawnUnconfirmed = true
    journal(
      `catalog-discovery "${candidate.harness}"`,
      `spawn did not settle within ${SPAWN_SETTLEMENT_GRACE_MS}ms; process closure unconfirmed`,
    )
    void settlement.then((outcome) => {
      if (outcome.kind === "spawned") {
        ownership.engine = outcome.engine
        void closeOwnedEngine(attempt)
        return
      }
      journal(
        `catalog-discovery "${candidate.harness}"`,
        `late spawn rejected after the teardown bound: ${discoveryErrorDetail(outcome.error)}`,
      )
    })
    return
  }
  if (late.kind === "spawned") {
    ownership.engine = late.engine
    return
  }
  ownership.spawnRejected = true
  journal(`catalog-discovery "${candidate.harness}"`, `spawn failed after abort: ${discoveryErrorDetail(late.error)}`)
}

const spawnOwnedEngine = async <TSession extends { readonly sessionId: string }>(
  prepared: ProbePreparedEnginePort<TSession>,
  attempt: ProbeAttempt<TSession>,
): Promise<ProbeEnginePort<TSession>> => {
  let spawning: Promise<ProbeEnginePort<TSession>>
  try {
    spawning = prepared.spawn()
  } catch (error) {
    attempt.ownership.spawnRejected = true
    throw error
  }
  attempt.ownership.spawnAttempted = true
  const settlement = settleSpawn(spawning)
  let spawned: SpawnSettlement<TSession>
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

const closeAdvertisedSession = async <TSession extends { readonly sessionId: string }>(
  engine: ProbeEnginePort<TSession>,
  sessionId: string,
  attempt: ProbeAttempt<TSession>,
): Promise<void> => {
  if (engine.closeSessionIfAdvertised === undefined) return
  try {
    const closed = await raceAbort(engine.closeSessionIfAdvertised(sessionId), attempt.deadline.controller.signal)
    if (closed) attempt.ownership.sessionClosed = true
  } catch (error) {
    attempt.ownership.closeFailure = true
    attempt.journal(`catalog-discovery "${attempt.candidate.harness}"`, `session/close failed: ${discoveryErrorDetail(error)}`)
  }
}

const readPriorEvidence = async <
  TSession extends { readonly sessionId: string },
  TSnapshot extends ProbeCatalogSnapshotLike,
  TEvidence extends CatalogEvidenceLike,
>(
  attempt: ProbeAttempt<TSession>,
  ports: ProbeExecutionPorts<TSession, TSnapshot, TEvidence>,
): Promise<TEvidence | undefined> => {
  const { candidate, journal } = attempt
  const priorRaw = await ports.storage.get(ports.evidenceKey(candidate.harness)).catch(() => undefined)
  const parsedPrior = ports.parsePriorEvidence(priorRaw)
  const prior = parsedPrior !== undefined && parsedPrior.harness === candidate.harness ? parsedPrior : undefined
  if (priorRaw !== undefined && prior === undefined) {
    journal(
      `catalog-discovery "${candidate.harness}"`,
      "ignored stored catalog evidence for another Harness or failed decode",
    )
  }
  return prior
}

const classifyCatalogProbe = async <
  TSession extends { readonly sessionId: string },
  TSnapshot extends ProbeCatalogSnapshotLike,
  TEvidence extends CatalogEvidenceLike,
>(
  attempt: ProbeAttempt<TSession>,
  foreignSessionID: string,
  catalog: TSnapshot,
  ports: ProbeExecutionPorts<TSession, TSnapshot, TEvidence>,
): Promise<CatalogProbeRun<TEvidence>> => {
  const { candidate, journal } = attempt
  const observedAt = catalog.observedAt
  const hasCarrier = carrierPresent(catalog)
  const unauthenticated = catalog.sessionAuthVerified === false
  if (!hasCarrier && !unauthenticated) {
    return { outcome: "no-catalog", foreignSessionID, observedAt }
  }
  const outcome: DiscoveryOutcome = unauthenticated ? "auth-required" : "observed"
  const unauthDetail = hasCarrier
    ? "session/new reported unauthenticated"
    : "session/new reported unauthenticated with no catalog carrier"
  if (candidate.acpBinary === null) {
    return {
      outcome: unauthenticated ? "auth-required" : "failed",
      foreignSessionID,
      observedAt,
      detail: unauthenticated ? unauthDetail : "session/new carried a catalog without a resolved artifact stamp",
    }
  }
  const acpBinary = candidate.acpBinary
  let evidence: TEvidence | undefined
  try {
    evidence = await catalogEvidenceLocks.run(ports.storage, candidate.harness, async () => {
      const prior = await readPriorEvidence(attempt, ports)
      if (prior?.authEpoch !== undefined && prior.authEpoch > candidate.authEpoch) {
        journal(
          `catalog-discovery "${candidate.harness}"`,
          `skipped stale catalog evidence write for authEpoch ${candidate.authEpoch} (stored ${prior.authEpoch})`,
        )
        return undefined
      }
      const built = ports.buildEvidence({
        harness: candidate.harness,
        acpBinary,
        authEpoch: candidate.authEpoch,
        accountId: candidate.accountId ?? "default",
        cwd: candidate.cwd,
        catalog,
        ...(prior === undefined ? {} : { priorUpdates: prior.updates }),
      })
      await ports.storage.set(ports.evidenceKey(candidate.harness), built)
      return built
    })
  } catch (error) {
    journal(`catalog-discovery "${candidate.harness}"`, `catalog evidence write failed: ${discoveryErrorDetail(error)}`)
    return unauthenticated
      ? { outcome: "auth-required", foreignSessionID, observedAt, detail: unauthDetail }
      : { outcome: "failed", foreignSessionID, observedAt, detail: "catalog evidence could not be persisted" }
  }
  return {
    outcome,
    foreignSessionID,
    observedAt,
    ...(unauthenticated ? { detail: unauthDetail } : {}),
    ...(evidence === undefined ? {} : { evidence }),
  }
}

export const probeDiscoveryCandidate = async <
  TSession extends { readonly sessionId: string },
  TSnapshot extends ProbeCatalogSnapshotLike,
  TEvidence extends CatalogEvidenceLike,
>(
  candidate: ProbeCandidateInput<TSession>,
  timeoutMs: number,
  ports: ProbeExecutionPorts<TSession, TSnapshot, TEvidence>,
): Promise<ProbeCandidateRun<TEvidence>> => {
  const { deadline, stop } = startDeadline(candidate.harness, timeoutMs, ports.signal)
  const attempt: ProbeAttempt<TSession> = {
    candidate,
    deadline,
    ownership: {
      engineClosed: false,
      spawnAttempted: false,
      spawnRejected: false,
      spawnUnconfirmed: false,
      sessionClosed: false,
      closeFailure: false,
    },
    journal: ports.journal ?? (() => {}),
  }
  let result: CatalogProbeRun<TEvidence> = { outcome: "failed" }
  try {
    deadline.controller.signal.throwIfAborted()
    if (candidate.prepare === undefined) {
      result = { outcome: "launch-unresolved" }
    } else {
      let prepared: ProbePreparedEnginePort<TSession> | undefined
      try {
        prepared = candidate.prepare()
      } catch (error) {
        attempt.journal(`catalog-discovery "${candidate.harness}"`, `prepare refused: ${discoveryErrorDetail(error)}`)
        result = { outcome: "launch-unresolved", detail: discoveryErrorDetail(error) }
      }
      if (prepared !== undefined) {
        deadline.controller.signal.throwIfAborted()
        const engine = await spawnOwnedEngine(prepared, attempt)
        if (isDiagnosticInspection(engine) || typeof engine.newSession !== "function") {
          throw new Error("catalog-discovery: diagnostic initialize inspection cannot be admitted as a runtime discovery session")
        }
        if (deadline.controller.signal.aborted) throw deadline.controller.signal.reason
        const session = await raceAbort(engine.newSession(candidate.cwd, []), deadline.controller.signal)
        const observedAt = ports.now().toISOString()
        const catalog = ports.extractCatalog(session, observedAt)
        await closeAdvertisedSession(engine, session.sessionId, attempt)
        deadline.controller.signal.throwIfAborted()
        result = await classifyCatalogProbe(attempt, session.sessionId, catalog, ports)
      }
    }
  } catch (error) {
    const outcome = ports.classifyError(error, deadline.timedOut, deadline.controller.signal.aborted)
    result = {
      outcome,
      ...(outcome === "failed" || outcome === "launch-unresolved" ? { detail: discoveryErrorDetail(error) } : {}),
    }
  } finally {
    stop()
    if (!(await closeOwnedEngine(attempt))) attempt.ownership.closeFailure = true
  }
  const callerAborted = ports.signal?.aborted === true && !deadline.timedOut
  return {
    ...result,
    teardown: teardownOf(attempt.ownership),
    ...(callerAborted ? { callerAborted: true } : {}),
  }
}
