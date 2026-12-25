import {
  catalogBinaryStampEqual,
  evaluateParsedCatalogScope,
  normalizeWorkspaceIdentity,
  type CatalogBinaryStamp,
  type CatalogEvidenceLike,
  type CatalogScopeKind,
} from "./catalog-scope"
import {
  CATALOG_DISCOVERY_DISCLOSURE,
  artifactIdentityKey,
  discoveryErrorDetail,
  parseDiscoveryReceipt,
  type DiscoveryOutcome,
  type DiscoveryReceiptShape,
  type DiscoveryTeardown,
} from "./discovery-helpers"
import { catalogEvidenceLocks } from "./scoped-lock"

const DISCOVERY_RETRY_SUPPRESSION_MS = 5 * 60_000

export interface CoordinatedCandidate {
  readonly harness: string
  readonly acpBinary: CatalogBinaryStamp | null
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
  readonly skip?: "signed-out"
  readonly timeoutMs?: number
}

export interface CoordinatedProbeRun<TEvidence> {
  readonly outcome: DiscoveryOutcome
  readonly teardown: DiscoveryTeardown
  readonly evidence?: TEvidence
  readonly foreignSessionID?: string
  readonly observedAt?: string
  readonly detail?: string
  readonly callerAborted?: boolean
}

export interface CoordinatedDiscoveryResult<TEvidence> {
  readonly harness: string
  readonly receipt?: DiscoveryReceiptShape
  readonly evidence?: TEvidence
  readonly suppressed: boolean
}

export interface DiscoveryCoordinatorPorts<TCandidate extends CoordinatedCandidate, TEvidence extends CatalogEvidenceLike> {
  readonly candidates: readonly TCandidate[]
  readonly storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: DiscoveryReceiptShape | TEvidence): Promise<void>
    readonly lockScope?: string
  }
  readonly evidenceKey: (harnessId: string) => string
  readonly discoveryKey: (harnessId: string) => string
  readonly parseEvidence: (raw: unknown) => TEvidence | undefined
  readonly boundTimeout: (requested: unknown) => number
  readonly probeCandidate: (
    candidate: TCandidate,
    now: () => Date,
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<CoordinatedProbeRun<TEvidence>>
  readonly now?: () => Date
  readonly journal?: (subject: string, detail: string) => void
  readonly signal?: AbortSignal
  readonly scopeKind?: CatalogScopeKind
}

interface CatalogDiscoveryExpectation {
  readonly harness: string
  readonly acpBinary: CatalogBinaryStamp | null
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
}

const receiptScopeMatches = (
  receipt: DiscoveryReceiptShape,
  expected: CatalogDiscoveryExpectation,
  scopeKind: CatalogScopeKind,
): boolean => {
  if (receipt.harness !== expected.harness || receipt.authEpoch !== expected.authEpoch) return false
  if (expected.accountId !== undefined && receipt.accountId !== expected.accountId) return false
  if (
    scopeKind === "workspace-observation" &&
    normalizeWorkspaceIdentity(receipt.cwd) !== normalizeWorkspaceIdentity(expected.cwd)
  ) {
    return false
  }
  if (expected.acpBinary === null) return receipt.acpBinary === undefined
  return receipt.acpBinary !== undefined && catalogBinaryStampEqual(receipt.acpBinary, expected.acpBinary)
}

const freshEvidenceForScope = <TEvidence extends CatalogEvidenceLike>(
  raw: unknown,
  expected: CatalogDiscoveryExpectation,
  scopeKind: CatalogScopeKind,
  parseEvidence: (raw: unknown) => TEvidence | undefined,
): TEvidence | undefined => {
  if (expected.acpBinary === null) return undefined
  const evidence = parseEvidence(raw)
  if (evidence === undefined || evidence.harness !== expected.harness) return undefined
  const scopeBase = {
    harness: expected.harness,
    acpBinary: expected.acpBinary,
    authEpoch: expected.authEpoch,
    ...(expected.accountId === undefined ? {} : { accountId: expected.accountId }),
  }
  const target =
    scopeKind === "provider-catalog"
      ? { kind: "provider-catalog" as const, ...scopeBase }
      : { kind: "workspace-observation" as const, ...scopeBase, cwd: expected.cwd }
  const verdict = evaluateParsedCatalogScope(evidence, target)
  return verdict.status === "fresh" && verdict.sessionAuthVerified !== false ? evidence : undefined
}

const discoverySuppressesProbe = <TEvidence extends CatalogEvidenceLike>(input: {
  readonly now: Date
  readonly expected: CatalogDiscoveryExpectation
  readonly evidence: unknown
  readonly receipt: unknown
  readonly scopeKind: CatalogScopeKind
  readonly parseEvidence: (raw: unknown) => TEvidence | undefined
}): boolean => {
  const { now, expected, scopeKind, parseEvidence } = input
  if (freshEvidenceForScope(input.evidence, expected, scopeKind, parseEvidence) !== undefined) return true
  const receipt = parseDiscoveryReceipt(input.receipt)
  if (receipt === undefined || receipt.outcome === "observed") return false
  if (!receiptScopeMatches(receipt, expected, scopeKind)) return false
  const attempted = Date.parse(receipt.attemptedAt)
  if (!Number.isFinite(attempted)) return false
  const age = now.getTime() - attempted
  return age >= 0 && age < DISCOVERY_RETRY_SUPPRESSION_MS
}

const buildReceipt = (
  candidate: CoordinatedCandidate,
  attemptedAt: string,
  timeoutMs: number,
  run: Pick<CoordinatedProbeRun<unknown>, "outcome" | "teardown" | "foreignSessionID" | "observedAt" | "detail">,
): DiscoveryReceiptShape => ({
  v: 1,
  harness: candidate.harness,
  attemptedAt,
  source: "session/new",
  timeoutMs,
  ...(candidate.acpBinary === null ? {} : { acpBinary: candidate.acpBinary }),
  authEpoch: candidate.authEpoch,
  accountId: candidate.accountId ?? "default",
  cwd: candidate.cwd,
  disclosure: CATALOG_DISCOVERY_DISCLOSURE,
  outcome: run.outcome,
  teardown: run.teardown,
  ...(run.foreignSessionID === undefined ? {} : { foreignSessionID: run.foreignSessionID }),
  ...(run.observedAt === undefined ? {} : { observedAt: run.observedAt }),
  ...(run.detail === undefined ? {} : { detail: run.detail }),
})

const hasNewerStoredEpoch = async <TEvidence extends CatalogEvidenceLike>(
  ports: Pick<
    DiscoveryCoordinatorPorts<CoordinatedCandidate, TEvidence>,
    "storage" | "discoveryKey" | "evidenceKey" | "parseEvidence"
  >,
  harness: string,
  authEpoch: number,
): Promise<boolean> => {
  const receipt = parseDiscoveryReceipt(await ports.storage.get(ports.discoveryKey(harness)).catch(() => undefined))
  if (receipt !== undefined && receipt.harness === harness && receipt.authEpoch > authEpoch) return true
  const evidence = ports.parseEvidence(await ports.storage.get(ports.evidenceKey(harness)).catch(() => undefined))
  return (
    evidence !== undefined &&
    evidence.harness === harness &&
    evidence.authEpoch !== undefined &&
    evidence.authEpoch > authEpoch
  )
}

const runCandidate = async <TCandidate extends CoordinatedCandidate, TEvidence extends CatalogEvidenceLike>(
  candidate: TCandidate,
  ports: DiscoveryCoordinatorPorts<TCandidate, TEvidence>,
  probeSignal: AbortSignal,
): Promise<CoordinatedDiscoveryResult<TEvidence>> => {
  const now = ports.now ?? (() => new Date())
  const attemptedAt = now().toISOString()
  const timeoutMs = ports.boundTimeout(candidate.timeoutMs)
  const expectation: CatalogDiscoveryExpectation = {
    harness: candidate.harness,
    acpBinary: candidate.acpBinary,
    authEpoch: candidate.authEpoch,
    accountId: candidate.accountId ?? "default",
    cwd: candidate.cwd,
  }
  const scopeKind: CatalogScopeKind = ports.scopeKind ?? "workspace-observation"
  const evidence = await ports.storage.get(ports.evidenceKey(candidate.harness)).catch(() => undefined)
  const priorReceipt = await ports.storage.get(ports.discoveryKey(candidate.harness)).catch(() => undefined)
  if (
    discoverySuppressesProbe({
      now: now(),
      expected: expectation,
      evidence,
      receipt: priorReceipt,
      scopeKind,
      parseEvidence: ports.parseEvidence,
    })
  ) {
    const freshEvidence = freshEvidenceForScope(evidence, expectation, scopeKind, ports.parseEvidence)
    return { harness: candidate.harness, suppressed: true, ...(freshEvidence === undefined ? {} : { evidence: freshEvidence }) }
  }
  const run: CoordinatedProbeRun<TEvidence> =
    candidate.skip === "signed-out"
      ? { outcome: "auth-required", teardown: "not-spawned", detail: "recorded signed-out state — no probe attempted" }
      : await ports.probeCandidate(candidate, now, timeoutMs, probeSignal)
  const receipt = buildReceipt(candidate, attemptedAt, timeoutMs, run)
  const skipPersistReceipt = run.callerAborted === true && run.outcome === "failed"
  if (!skipPersistReceipt) {
    try {
      await catalogEvidenceLocks.run(ports.storage, candidate.harness, async () => {
        if (await hasNewerStoredEpoch(ports, candidate.harness, candidate.authEpoch)) return
        await ports.storage.set(ports.discoveryKey(candidate.harness), receipt)
      })
    } catch (error) {
      ports.journal?.(`catalog-discovery "${candidate.harness}"`, `receipt write failed: ${discoveryErrorDetail(error)}`)
    }
  }
  return { harness: candidate.harness, receipt, suppressed: false, ...(run.evidence === undefined ? {} : { evidence: run.evidence }) }
}

interface InFlightDiscovery {
  readonly key: string
  readonly run: Promise<CoordinatedDiscoveryResult<CatalogEvidenceLike>>
  readonly probeAbort: AbortController
  activeCallers: number
}

const inFlight = new Map<string, InFlightDiscovery>()

const inFlightKey = (candidate: CoordinatedCandidate, scopeKind: CatalogScopeKind): string =>
  JSON.stringify(
    scopeKind === "provider-catalog"
      ? [scopeKind, candidate.harness, candidate.authEpoch, candidate.accountId ?? "default", candidate.skip ?? null, artifactIdentityKey(candidate.acpBinary)]
      : [scopeKind, candidate.harness, candidate.authEpoch, candidate.accountId ?? "default", candidate.skip ?? null, normalizeWorkspaceIdentity(candidate.cwd), artifactIdentityKey(candidate.acpBinary)],
  )

const abortedDiscoveryResult = <TEvidence extends CatalogEvidenceLike>(
  candidate: CoordinatedCandidate,
  ports: Pick<DiscoveryCoordinatorPorts<CoordinatedCandidate, TEvidence>, "now" | "boundTimeout">,
  reason: unknown,
): CoordinatedDiscoveryResult<TEvidence> => ({
  harness: candidate.harness,
  suppressed: false,
  receipt: buildReceipt(
    candidate,
    (ports.now ?? (() => new Date()))().toISOString(),
    ports.boundTimeout(candidate.timeoutMs),
    { outcome: "failed", teardown: "not-spawned", detail: discoveryErrorDetail(reason ?? new Error("discovery caller aborted")) },
  ),
})

const attachCaller = <TEvidence extends CatalogEvidenceLike>(
  entry: InFlightDiscovery,
  run: Promise<CoordinatedDiscoveryResult<TEvidence>>,
  candidate: CoordinatedCandidate,
  ports: Pick<DiscoveryCoordinatorPorts<CoordinatedCandidate, TEvidence>, "now" | "boundTimeout" | "signal">,
): Promise<CoordinatedDiscoveryResult<TEvidence>> => {
  const signal = ports.signal
  if (signal === undefined) return run
  return new Promise<CoordinatedDiscoveryResult<TEvidence>>((resolve, reject) => {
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
    void run.then(
      (result) => finish(() => resolve(result)),
      (error: unknown) => finish(() => reject(error)),
    )
  })
}

export const runCoordinatedDiscovery = <TCandidate extends CoordinatedCandidate, TEvidence extends CatalogEvidenceLike>(
  ports: DiscoveryCoordinatorPorts<TCandidate, TEvidence>,
): Promise<readonly CoordinatedDiscoveryResult<TEvidence>[]> =>
  Promise.all(
    ports.candidates.map((candidate): Promise<CoordinatedDiscoveryResult<TEvidence>> => {
      if (ports.signal?.aborted === true) {
        return Promise.resolve(abortedDiscoveryResult<TEvidence>(candidate, ports, ports.signal.reason))
      }
      const key = inFlightKey(candidate, ports.scopeKind ?? "workspace-observation")
      const existing = inFlight.get(key)
      if (existing !== undefined && !existing.probeAbort.signal.aborted) {
        existing.activeCallers += 1
        const typedRun: Promise<CoordinatedDiscoveryResult<TEvidence>> = existing.run.then((res) => {
          const parsedEvidence = res.evidence === undefined ? undefined : ports.parseEvidence(res.evidence)
          return {
            harness: res.harness,
            suppressed: res.suppressed,
            ...(res.receipt === undefined ? {} : { receipt: res.receipt }),
            ...(parsedEvidence === undefined ? {} : { evidence: parsedEvidence }),
          }
        })
        return attachCaller<TEvidence>(existing, typedRun, candidate, ports)
      }
      const probeAbort = new AbortController()
      const run = runCandidate(candidate, ports, probeAbort.signal)
      const entry: InFlightDiscovery = { key, run, probeAbort, activeCallers: 1 }
      inFlight.set(key, entry)
      const release = () => {
        if (inFlight.get(key) === entry) inFlight.delete(key)
      }
      void run.then(release, release)
      return attachCaller<TEvidence>(entry, run, candidate, ports)
    }),
  )
