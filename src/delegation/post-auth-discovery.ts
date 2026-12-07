import { evaluateCatalogEvidenceScope } from "../core/catalog-evidence"
import { runCatalogDiscovery, startupDiscoveryCandidates, startupDiscoveryEnabled } from "../core/discovery"
import type { CatalogDiscoveryPreparedEngine, CatalogDiscoveryStorage, StartupDiscoveryProfile } from "../core/discovery"
import { catalogEvidenceKey, parseCatalogEvidence } from "../acp-session-core"
import type { CatalogEvidence } from "../acp-session-core"
import type { HarnessProfile } from "../harness-profile"
import type { AcpBinaryProvenance } from "../launch-resolution"
import { boundedJournalMessage, readAuthState, type AuthStateDocument } from "../opencode/harness-auth-state"

export interface PostAuthDiscoveryRegistrations {
  byHarness(harnessId: string): {
    readonly cell: { observeAuthEpoch(authEpoch: number): Promise<void> }
    readonly registration: {
      observeCatalog(doc: CatalogEvidence): Promise<void>
      invalidateCatalog(): Promise<void>
    }
  } | undefined
}

export interface PostAuthDiscoveryDeps {
  readonly pluginId: string
  readonly cwd: string
  readonly launchEnv: NodeJS.ProcessEnv
  readonly profiles: readonly HarnessProfile[]
  readonly storage: CatalogDiscoveryStorage
  readonly providerRegistrations: PostAuthDiscoveryRegistrations
  readonly liveAuthEpoch: Record<string, number>
  readonly signIn: Record<string, "signed-in" | "signed-out">
  readonly startupCatalog: Record<string, CatalogEvidence>
  readonly acpBinary: Record<string, AcpBinaryProvenance>
  readonly readActiveAccountId: (harnessId: string) => string | undefined
  readonly syncAccountLaunchCache: (harnessId: string, recorded: AuthStateDocument | undefined) => Promise<void>
  readonly refreshAcpBinary: (profile: HarnessProfile) => AcpBinaryProvenance
  readonly resolveLiveEnabled: (harnessId: string) => boolean
  readonly preparedEngineFor: (profile: HarnessProfile) => (input: {
    readonly cwd: string
    readonly events: Record<string, never>
    readonly accountId?: string
  }) => CatalogDiscoveryPreparedEngine
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
}

export interface PostAuthDiscoveryScheduler {
  runStartupDiscovery(): Promise<Readonly<Record<string, number>>>
  advanceAuthEpoch(harnessId: string, authEpoch: number): Promise<void>
  syncAccountMetadata(harnessId: string): Promise<void>
  schedule(profile: HarnessProfile, authEpoch: number): void
  catchUpAfterMount(profile: HarnessProfile, startupEpoch: number | undefined): Promise<void>
  abort(reason?: unknown): void
  dispose(): Promise<void>
}

export const createPostAuthDiscoveryScheduler = (deps: PostAuthDiscoveryDeps): PostAuthDiscoveryScheduler => {
  let disposed = false
  const profileById = new Map<string, HarnessProfile>(deps.profiles.map((profile) => [profile.id, profile]))
  const harnessDiscoveryAborts = new Map<string, AbortController>()
  const pendingDiscoveries = new Set<Promise<void>>()
  const harnessAuthQueues = new Map<string, Promise<void>>()

  const discoveryJournal = deps.bridgeJournal === undefined
    ? undefined
    : (subject: string, detail: string) => deps.bridgeJournal?.({ event: "catalog-discovery", subject, detail })

  const abortHarness = (harnessId: string, reason: unknown): void => {
    const prev = harnessDiscoveryAborts.get(harnessId)
    if (prev === undefined) return
    harnessDiscoveryAborts.delete(harnessId)
    prev.abort(reason)
  }

  const enqueueHarnessAuth = (harnessId: string, work: () => Promise<void>): Promise<void> => {
    const prev = harnessAuthQueues.get(harnessId) ?? Promise.resolve()
    const next = prev.then(work, work)
    const settled = next.then(() => undefined, () => undefined)
    harnessAuthQueues.set(harnessId, settled)
    void settled.then(() => {
      if (harnessAuthQueues.get(harnessId) === settled) harnessAuthQueues.delete(harnessId)
    })
    return next
  }

  // Capture accountId, signIn, and acpBinary eagerly at schedule time so a
  // later account switch cannot mutate an already-queued discovery probe.
  const buildDiscoveryProfile = (profile: HarnessProfile, authEpoch: number): StartupDiscoveryProfile => {
    const accountId = deps.readActiveAccountId(profile.id)
    const signInState = deps.signIn[profile.id]
    const binary = deps.acpBinary[profile.id] ?? deps.refreshAcpBinary(profile)
    return {
      harness: profile.id,
      profile,
      acpBinary: binary,
      authEpoch,
      cwd: deps.cwd,
      ...(signInState === undefined ? {} : { signIn: signInState }),
      prepare: () =>
        deps.preparedEngineFor(profile)({
          cwd: deps.cwd,
          events: {},
          ...(accountId === undefined ? {} : { accountId }),
        }),
    }
  }

  const readFreshProviderCatalog = async (harnessId: string, authEpoch: number): Promise<CatalogEvidence | undefined> => {
    const binary = deps.acpBinary[harnessId]
    if (binary === undefined) return undefined
    const parsed = parseCatalogEvidence(await deps.storage.get(catalogEvidenceKey(harnessId)).catch((cause: unknown) => {
      const detail = boundedJournalMessage(cause)
      discoveryJournal?.(`catalog-evidence "${harnessId}"`, `read failed: ${detail}`)
      return undefined
    }))
    if (parsed === undefined || parsed.harness !== harnessId) return undefined
    const verdict = evaluateCatalogEvidenceScope(parsed, { kind: "provider-catalog", harness: harnessId, acpBinary: binary, authEpoch })
    return verdict.status === "fresh" ? parsed : undefined
  }

  const canScheduleDiscovery = (harnessId: string): boolean =>
    startupDiscoveryEnabled(deps.launchEnv) &&
    deps.resolveLiveEnabled(harnessId)

  const schedule = (profile: HarnessProfile, authEpoch: number): void => {
    if (disposed) return
    abortHarness(profile.id, new Error(`superseded by authEpoch ${authEpoch}`))
    const controller = new AbortController()
    harnessDiscoveryAborts.set(profile.id, controller)
    const discoveryProfile = buildDiscoveryProfile(profile, authEpoch)
    const task = (async () => {
      try {
        const discovered = await runCatalogDiscovery({
          candidates: startupDiscoveryCandidates([discoveryProfile]),
          storage: deps.storage,
          scopeKind: "provider-catalog",
          signal: controller.signal,
          ...(discoveryJournal === undefined ? {} : { journal: discoveryJournal }),
        })
        if (disposed || controller.signal.aborted || (deps.liveAuthEpoch[profile.id] ?? 0) !== authEpoch) return
        const evidence = discovered[0]?.evidence ?? (await readFreshProviderCatalog(profile.id, authEpoch))
        if (disposed || controller.signal.aborted || (deps.liveAuthEpoch[profile.id] ?? 0) !== authEpoch) return
        if (evidence === undefined) return
        deps.startupCatalog[profile.id] = evidence
        await deps.providerRegistrations.byHarness(profile.id)?.registration.observeCatalog(evidence).catch((cause: unknown) => {
          const detail = boundedJournalMessage(cause)
          discoveryJournal?.(`catalog-observe "${profile.id}"`, `post-auth publish failed: ${detail}`)
        })
      } catch (cause: unknown) {
        const detail = boundedJournalMessage(cause)
        deps.bridgeJournal?.({ event: "catalog-discovery", subject: `catalog-discovery "${profile.id}"`, detail: `post-auth runner failed: ${detail}` })
      } finally {
        if (harnessDiscoveryAborts.get(profile.id) === controller) harnessDiscoveryAborts.delete(profile.id)
      }
    })()
    pendingDiscoveries.add(task)
    const done = (): void => { pendingDiscoveries.delete(task) }
    void task.then(done, done)
  }

  const advanceAuthEpoch = (harnessId: string, authEpoch: number): Promise<void> => {
    if (!Number.isSafeInteger(authEpoch) || authEpoch < 0) return Promise.resolve()
    return enqueueHarnessAuth(harnessId, async () => {
      if (disposed) return
      const profile = profileById.get(harnessId)
      const currentEpoch = deps.liveAuthEpoch[harnessId] ?? 0
      if (profile?.pluginSignIn !== true || authEpoch <= currentEpoch) return
      const recorded = await readAuthState(deps.storage, harnessId).catch((cause: unknown) => {
        const detail = boundedJournalMessage(cause)
        discoveryJournal?.(`auth-state "${harnessId}"`, `auth read failed: ${detail}`)
        return undefined
      })
      if (disposed) return
      const latestEpoch = deps.liveAuthEpoch[harnessId] ?? 0
      const effectiveEpoch = recorded !== undefined && recorded.authEpoch > authEpoch ? recorded.authEpoch : authEpoch
      if (effectiveEpoch <= latestEpoch) return
      if (recorded !== undefined && recorded.authEpoch < latestEpoch) return
      if (recorded !== undefined) deps.signIn[harnessId] = recorded.state
      await deps.syncAccountLaunchCache(harnessId, recorded)
      if (disposed) return
      deps.liveAuthEpoch[harnessId] = effectiveEpoch
      deps.acpBinary[harnessId] = deps.refreshAcpBinary(profile)
      abortHarness(harnessId, new Error(`superseded by authEpoch ${effectiveEpoch}`))
      const registered = deps.providerRegistrations.byHarness(harnessId)
      await registered?.cell.observeAuthEpoch(effectiveEpoch)
      if (registered === undefined || disposed) return
      if (recorded?.state === "signed-in") {
        const fresh = await readFreshProviderCatalog(profile.id, effectiveEpoch)
        if (disposed || (deps.liveAuthEpoch[profile.id] ?? 0) !== effectiveEpoch) return
        if (fresh !== undefined) {
          deps.startupCatalog[profile.id] = fresh
          try {
            await registered.registration.observeCatalog(fresh)
          } catch (cause: unknown) {
            const detail = boundedJournalMessage(cause)
            discoveryJournal?.(`catalog-observe "${profile.id}"`, `auth-epoch publish failed: ${detail}`)
          }
          return
        }
      }
      try {
        await registered.registration.invalidateCatalog()
      } catch (cause: unknown) {
        const detail = boundedJournalMessage(cause)
        discoveryJournal?.(`catalog-invalidate "${profile.id}"`, `auth-epoch invalidation failed: ${detail}`)
      }
      if (recorded?.state === "signed-in" && canScheduleDiscovery(profile.id)) {
        schedule(profile, effectiveEpoch)
      }
    })
  }

  const syncAccountMetadata = (harnessId: string): Promise<void> =>
    enqueueHarnessAuth(harnessId, async () => {
      if (disposed) return
      const recorded = await readAuthState(deps.storage, harnessId).catch((cause: unknown) => {
        const detail = boundedJournalMessage(cause)
        discoveryJournal?.(`auth-state "${harnessId}"`, `account metadata read failed: ${detail}`)
        return undefined
      })
      if (disposed) return
      if (recorded !== undefined && recorded.authEpoch < (deps.liveAuthEpoch[harnessId] ?? 0)) return
      await deps.syncAccountLaunchCache(harnessId, recorded)
    })

  const startupAbort = new AbortController()

  const runStartupDiscovery = async (): Promise<Readonly<Record<string, number>>> => {
    const epochs: Record<string, number> = {}
    if (!startupDiscoveryEnabled(deps.launchEnv) || disposed) return epochs
    for (const profile of deps.profiles) {
      epochs[profile.id] = deps.liveAuthEpoch[profile.id] ?? 0
    }
    // Skip unconfigured package-runner fallbacks (e.g. `npx -y ...`) during
    // startup discovery so plugin activation never blocks on unsolicited npm
    // downloads, and skip operators' disabled providers so a disabled Harness
    // never spawns its vendor binary at startup. Explicit on-demand turns
    // still resolve the fallback normally.
    const discoveryProfiles: StartupDiscoveryProfile[] = deps.profiles
      .filter((profile) => deps.resolveLiveEnabled(profile.id) && deps.acpBinary[profile.id]?.packageRunnerFallback !== true)
      .map((profile) => buildDiscoveryProfile(profile, epochs[profile.id] ?? 0))
    let discovered: Awaited<ReturnType<typeof runCatalogDiscovery>> = []
    const startupTask = (async () => {
      discovered = await runCatalogDiscovery({
        candidates: startupDiscoveryCandidates(discoveryProfiles),
        storage: deps.storage,
        scopeKind: "provider-catalog",
        signal: startupAbort.signal,
        ...(discoveryJournal === undefined ? {} : { journal: discoveryJournal }),
      }).catch((cause: unknown) => {
        const detail = boundedJournalMessage(cause)
        deps.bridgeJournal?.({ event: "catalog-discovery", subject: 'catalog-discovery "startup"', detail: `runner failed: ${detail}` })
        console.error(`[${deps.pluginId}] startup catalog discovery failed: ${detail}`)
        return []
      })
    })()
    pendingDiscoveries.add(startupTask)
    const done = (): void => { pendingDiscoveries.delete(startupTask) }
    void startupTask.then(done, done)
    await startupTask
    if (disposed || startupAbort.signal.aborted) return epochs
    for (const result of discovered) {
      if (disposed || startupAbort.signal.aborted) return epochs
      const expectedEpoch = epochs[result.harness]
      if (result.evidence !== undefined && expectedEpoch !== undefined && (deps.liveAuthEpoch[result.harness] ?? 0) === expectedEpoch) {
        deps.startupCatalog[result.harness] = result.evidence
      }
    }
    return epochs
  }

  const catchUpAfterMount = async (profile: HarnessProfile, startupEpoch: number | undefined): Promise<void> => {
    if (disposed || !profile.pluginSignIn || startupEpoch === undefined) return
    const currentEpoch = deps.liveAuthEpoch[profile.id] ?? 0
    if (currentEpoch <= startupEpoch || deps.signIn[profile.id] !== "signed-in") return
    const registered = deps.providerRegistrations.byHarness(profile.id)
    if (registered === undefined) return
    const fresh = await readFreshProviderCatalog(profile.id, currentEpoch)
    if (disposed || (deps.liveAuthEpoch[profile.id] ?? 0) !== currentEpoch) return
    if (fresh !== undefined) {
      if (deps.startupCatalog[profile.id]?.authEpoch !== currentEpoch) {
        deps.startupCatalog[profile.id] = fresh
        try {
          await registered.registration.observeCatalog(fresh)
        } catch (cause: unknown) {
          const detail = boundedJournalMessage(cause)
          discoveryJournal?.(`catalog-observe "${profile.id}"`, `mount catch-up failed: ${detail}`)
        }
      }
      return
    }
    if (canScheduleDiscovery(profile.id)) schedule(profile, currentEpoch)
  }

  const abort = (reason: unknown = new Error("plugin disposed")): void => {
    disposed = true
    startupAbort.abort(reason)
    for (const controller of [...harnessDiscoveryAborts.values()]) controller.abort(reason)
    harnessDiscoveryAborts.clear()
  }

  const dispose = async (): Promise<void> => {
    abort(new Error("plugin disposed"))
    await Promise.allSettled([...harnessAuthQueues.values(), ...pendingDiscoveries])
  }

  return { runStartupDiscovery, advanceAuthEpoch, syncAccountMetadata, schedule, catchUpAfterMount, abort, dispose }
}
