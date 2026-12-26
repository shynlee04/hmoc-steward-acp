import { evaluateCatalogEvidenceScope, type CatalogScopeIdentity } from "../core/catalog-evidence"
import { runCatalogDiscovery, startupDiscoveryCandidates, startupDiscoveryEnabled } from "../core/discovery"
import type { CatalogDiscoveryPreparedEngine, CatalogDiscoveryStorage, StartupDiscoveryProfile } from "../core/discovery"
import { catalogEvidenceKey, parseCatalogEvidence } from "../acp-session-core"
import type { CatalogEvidence } from "../acp-session-core"
import type { HarnessProfile } from "../harness-profile"
import type { AcpBinaryProvenance } from "../launch-resolution"
import { boundedJournalMessage, readAuthState, setAccountAuthStatus, type AuthStateDocument, type AuthStateStorage } from "../opencode/harness-auth-state"

export type PostAuthCatalogInvalidation = "environment" | "transient-auth-refresh" | "signed-out" | "auth-failure"

export interface PostAuthDiscoveryRegistrations {
  byHarness(harnessId: string): {
    readonly cell: { observeAuthEpoch(authEpoch: number): Promise<void> }
    readonly registration: {
      observeCatalog(doc: CatalogEvidence): Promise<void>
      invalidateCatalog(reason?: PostAuthCatalogInvalidation): Promise<void>
    }
  } | undefined
}

export interface PostAuthDiscoveryDeps {
  readonly pluginId: string
  readonly cwd: string
  readonly launchEnv: NodeJS.ProcessEnv
  readonly profiles: readonly HarnessProfile[]
  readonly storage: CatalogDiscoveryStorage
  readonly authStorage?: AuthStateStorage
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
  readonly onAccountAuthStatus?: (
    harnessId: string,
    accountId: string,
    status: { readonly status: "needs_auth"; readonly message: string } | undefined,
  ) => void | Promise<void>
  readonly bridgeJournal?: (entry: Record<string, unknown>) => void
}

export interface PostAuthDiscoveryScheduler {
  runStartupDiscovery(): Promise<Readonly<Record<string, number>>>
  advanceAuthEpoch(harnessId: string, authEpoch: number): Promise<void>
  syncAccountMetadata(harnessId: string): Promise<void>
  schedule(profile: HarnessProfile, authEpoch: number): void
  catchUpAfterMount(
    profile: HarnessProfile,
    startupEpoch: number | undefined,
    opts?: { readonly lazyMount?: boolean },
  ): Promise<void>
  abort(reason?: unknown): void
  dispose(): Promise<void>
}

export const createPostAuthDiscoveryScheduler = (deps: PostAuthDiscoveryDeps): PostAuthDiscoveryScheduler => {
  let disposed = false
  const profileById = new Map<string, HarnessProfile>(deps.profiles.map((profile) => [profile.id, profile]))
  const harnessDiscoveryAborts = new Map<string, AbortController>()
  const inFlightEpochByHarness = new Map<string, number>()
  const pendingDiscoveries = new Set<Promise<void>>()
  const harnessAuthQueues = new Map<string, Promise<void>>()

  const discoveryJournal = deps.bridgeJournal === undefined
    ? undefined
    : (subject: string, detail: string) => deps.bridgeJournal?.({ event: "catalog-discovery", subject, detail })

  const abortHarness = (harnessId: string, reason: unknown): void => {
    const prev = harnessDiscoveryAborts.get(harnessId)
    if (prev === undefined) return
    harnessDiscoveryAborts.delete(harnessId)
    inFlightEpochByHarness.delete(harnessId)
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
  const buildDiscoveryProfile = (
    profile: HarnessProfile,
    authEpoch: number,
    signInOverride?: "signed-in" | "signed-out",
    accountIdOverride?: string,
  ): StartupDiscoveryProfile => {
    const accountId = accountIdOverride ?? deps.readActiveAccountId(profile.id)
    const signInState = signInOverride ?? deps.signIn[profile.id]
    const binary = deps.acpBinary[profile.id] ?? deps.refreshAcpBinary(profile)
    return {
      harness: profile.id,
      profile,
      acpBinary: binary,
      authEpoch,
      accountId: accountId ?? "default",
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

  const readFreshProviderCatalog = async (
    scope: CatalogScopeIdentity,
  ): Promise<{ readonly evidence: CatalogEvidence; readonly authRejected: boolean } | undefined> => {
    const parsed = parseCatalogEvidence(await deps.storage.get(catalogEvidenceKey(scope.harness)).catch((cause: unknown) => {
      const detail = boundedJournalMessage(cause)
      discoveryJournal?.(`catalog-evidence "${scope.harness}"`, `read failed: ${detail}`)
      return undefined
    }))
    if (parsed === undefined || parsed.harness !== scope.harness) return undefined
    const verdict = evaluateCatalogEvidenceScope(parsed, { kind: "provider-catalog", ...scope })
    if (verdict.status !== "fresh") return undefined
    return {
      evidence: parsed,
      authRejected: verdict.sessionAuthVerified === false,
    }
  }

  const canScheduleDiscovery = (harnessId: string): boolean =>
    startupDiscoveryEnabled(deps.launchEnv) &&
    deps.resolveLiveEnabled(harnessId)

  const schedule = (
    profile: HarnessProfile,
    authEpoch: number,
    opts?: { readonly pendingLoginAccountId?: string },
  ): void => {
    if (disposed) return
    abortHarness(profile.id, new Error(`superseded by authEpoch ${authEpoch}`))
    const controller = new AbortController()
    harnessDiscoveryAborts.set(profile.id, controller)
    inFlightEpochByHarness.set(profile.id, authEpoch)
    const pendingAccountId = opts?.pendingLoginAccountId
    const discoveryProfile = buildDiscoveryProfile(
      profile,
      authEpoch,
      pendingAccountId === undefined ? undefined : "signed-in",
      pendingAccountId,
    )
    const expectedScope: CatalogScopeIdentity = {
      harness: discoveryProfile.harness,
      acpBinary: discoveryProfile.acpBinary,
      authEpoch: discoveryProfile.authEpoch,
      accountId: discoveryProfile.accountId ?? "default",
    }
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
        const outcome = discovered[0]?.receipt?.outcome
        const discoveredEvidence = discovered[0]?.evidence
        const discoveredVerdict = discoveredEvidence === undefined
          ? undefined
          : evaluateCatalogEvidenceScope(discoveredEvidence, { kind: "provider-catalog", ...expectedScope })
        const scopedDiscovered = discoveredEvidence !== undefined && discoveredVerdict?.status === "fresh"
          ? { evidence: discoveredEvidence, authRejected: discoveredVerdict.sessionAuthVerified === false }
          : undefined
        const freshFallback = scopedDiscovered === undefined
          ? await readFreshProviderCatalog(expectedScope)
          : undefined
        if (disposed || controller.signal.aborted || (deps.liveAuthEpoch[profile.id] ?? 0) !== authEpoch) return
        const evidence = scopedDiscovered?.evidence ?? freshFallback?.evidence
        const authRejected = scopedDiscovered !== undefined
          ? scopedDiscovered.authRejected
          : freshFallback?.authRejected === true
        const authFailure = outcome === "auth-required" || authRejected
        const invalidateAuthFailure = async (): Promise<void> => {
          try {
            await deps.providerRegistrations.byHarness(profile.id)?.registration.invalidateCatalog("auth-failure")
          } catch (cause: unknown) {
            const detail = boundedJournalMessage(cause)
            discoveryJournal?.(`catalog-invalidate "${profile.id}"`, `auth failure invalidation failed: ${detail}`)
          }
        }
        if (pendingAccountId !== undefined) {
          if (authFailure) {
            const updated = deps.authStorage === undefined
              ? undefined
              : await setAccountAuthStatus(deps.authStorage, profile.id, pendingAccountId, "auth-failed", { bumpEpoch: false }).catch(() => undefined)
            if (updated !== undefined) {
              deps.signIn[profile.id] = updated.state
              await deps.syncAccountLaunchCache(profile.id, updated).catch(() => {})
            }
            await invalidateAuthFailure()
            await Promise.resolve(
              deps.onAccountAuthStatus?.(profile.id, pendingAccountId, {
                status: "needs_auth",
                message: discovered[0]?.receipt?.detail ?? `${profile.id}: vendor CLI login required`,
              }),
            ).catch(() => {})
          } else if (evidence !== undefined || outcome === "no-catalog") {
            // A created session with no catalog carrier still proves the
            // account authenticates (same rule as the manual login probe);
            // requiring evidence would strand zero-carrier accounts pending.
            const updated = deps.authStorage === undefined
              ? undefined
              : await setAccountAuthStatus(deps.authStorage, profile.id, pendingAccountId, "verified", { bumpEpoch: false }).catch(() => undefined)
            if (updated !== undefined) {
              deps.signIn[profile.id] = updated.state
              await deps.syncAccountLaunchCache(profile.id, updated).catch(() => {})
            }
            await Promise.resolve(deps.onAccountAuthStatus?.(profile.id, pendingAccountId, undefined)).catch(() => {})
          }
        }
        if (authFailure) {
          if (pendingAccountId === undefined) await invalidateAuthFailure()
          return
        }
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
        if (harnessDiscoveryAborts.get(profile.id) === controller) {
          harnessDiscoveryAborts.delete(profile.id)
          inFlightEpochByHarness.delete(profile.id)
        }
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
      const refreshedBinary = deps.refreshAcpBinary(profile)
      deps.acpBinary[harnessId] = refreshedBinary
      abortHarness(harnessId, new Error(`superseded by authEpoch ${effectiveEpoch}`))
      const registered = deps.providerRegistrations.byHarness(harnessId)
      const activeRecord = recorded?.accounts?.find((entry) => entry.accountId === recorded.activeAccountId)
      const intendedAccountId = activeRecord?.accountId ?? deps.readActiveAccountId(harnessId) ?? "default"
      const invalidationReason: PostAuthCatalogInvalidation =
        activeRecord?.authStatus === "auth-failed"
          ? "auth-failure"
          : activeRecord?.authStatus === "pending-login"
            ? "transient-auth-refresh"
            : recorded?.state === "signed-out"
              ? "signed-out"
              : "transient-auth-refresh"
      // Arm retention (or clear LKG) synchronously before any await after the
      // epoch change so a mid-recycle projection cannot collapse to the sentinel.
      let invalidationSettled: Promise<void> | undefined
      if (registered !== undefined) {
        try {
          invalidationSettled = registered.registration.invalidateCatalog(invalidationReason).catch((cause: unknown) => {
            const detail = boundedJournalMessage(cause)
            discoveryJournal?.(`catalog-invalidate "${profile.id}"`, `auth-epoch invalidation failed: ${detail}`)
          })
        } catch (cause: unknown) {
          const detail = boundedJournalMessage(cause)
          discoveryJournal?.(`catalog-invalidate "${profile.id}"`, `auth-epoch invalidation failed: ${detail}`)
        }
      }
      await registered?.cell.observeAuthEpoch(effectiveEpoch)
      await invalidationSettled
      if (registered === undefined || disposed) return
      if (invalidationReason === "auth-failure") return
      if (recorded?.state === "signed-in") {
        const fresh = await readFreshProviderCatalog({
          harness: profile.id,
          acpBinary: refreshedBinary,
          authEpoch: effectiveEpoch,
          accountId: intendedAccountId,
        })
        if (disposed || (deps.liveAuthEpoch[profile.id] ?? 0) !== effectiveEpoch) return
        if (fresh !== undefined) {
          if (fresh.authRejected) {
            const accountId = activeRecord?.accountId
            const updated = deps.authStorage === undefined || accountId === undefined
              ? undefined
              : await setAccountAuthStatus(deps.authStorage, profile.id, accountId, "auth-failed", { bumpEpoch: false }).catch(() => undefined)
            if (updated !== undefined) {
              deps.signIn[profile.id] = updated.state
              await deps.syncAccountLaunchCache(profile.id, updated).catch(() => {})
            }
            try {
              await registered.registration.invalidateCatalog("auth-failure")
            } catch (cause: unknown) {
              const detail = boundedJournalMessage(cause)
              discoveryJournal?.(`catalog-invalidate "${profile.id}"`, `auth failure invalidation failed: ${detail}`)
            }
            if (accountId !== undefined) {
              await Promise.resolve(
                deps.onAccountAuthStatus?.(profile.id, accountId, {
                  status: "needs_auth",
                  message: `${profile.id}: session reported unauthenticated`,
                }),
              ).catch(() => {})
            }
            return
          }
          deps.startupCatalog[profile.id] = fresh.evidence
          try {
            await registered.registration.observeCatalog(fresh.evidence)
          } catch (cause: unknown) {
            const detail = boundedJournalMessage(cause)
            discoveryJournal?.(`catalog-observe "${profile.id}"`, `auth-epoch publish failed: ${detail}`)
          }
          return
        }
      }
      const pendingLoginAccountId = activeRecord?.authStatus === "pending-login" ? activeRecord.accountId : undefined
      if ((recorded?.state === "signed-in" || pendingLoginAccountId !== undefined) && canScheduleDiscovery(profile.id)) {
        schedule(profile, effectiveEpoch, pendingLoginAccountId === undefined ? undefined : { pendingLoginAccountId })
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

  const catchUpAfterMount = async (
    profile: HarnessProfile,
    startupEpoch: number | undefined,
    opts?: { readonly lazyMount?: boolean },
  ): Promise<void> => {
    if (disposed) return
    const lazyMount = opts?.lazyMount === true
    const currentEpoch = deps.liveAuthEpoch[profile.id] ?? 0
    if (lazyMount) {
      if (deps.signIn[profile.id] === "signed-out") return
    } else {
      if (!profile.pluginSignIn || startupEpoch === undefined) return
      if (currentEpoch <= startupEpoch || deps.signIn[profile.id] !== "signed-in") return
    }
    const registered = deps.providerRegistrations.byHarness(profile.id)
    if (registered === undefined) return
    if (inFlightEpochByHarness.get(profile.id) === currentEpoch) return
    const binary = deps.acpBinary[profile.id] ?? (lazyMount ? deps.refreshAcpBinary(profile) : undefined)
    if (lazyMount && binary !== undefined) deps.acpBinary[profile.id] = binary
    const fresh = binary === undefined
      ? undefined
      : await readFreshProviderCatalog({
          harness: profile.id,
          acpBinary: binary,
          authEpoch: currentEpoch,
          accountId: deps.readActiveAccountId(profile.id) ?? "default",
        })
    if (disposed || (deps.liveAuthEpoch[profile.id] ?? 0) !== currentEpoch) return
    if (fresh !== undefined) {
      if (fresh.authRejected) {
        try {
          await registered.registration.invalidateCatalog("auth-failure")
        } catch (cause: unknown) {
          const detail = boundedJournalMessage(cause)
          discoveryJournal?.(`catalog-invalidate "${profile.id}"`, `mount catch-up invalidation failed: ${detail}`)
        }
        return
      }
      if (lazyMount || deps.startupCatalog[profile.id]?.authEpoch !== currentEpoch) {
        deps.startupCatalog[profile.id] = fresh.evidence
        try {
          await registered.registration.observeCatalog(fresh.evidence)
        } catch (cause: unknown) {
          const detail = boundedJournalMessage(cause)
          discoveryJournal?.(`catalog-observe "${profile.id}"`, `mount catch-up failed: ${detail}`)
        }
      }
      return
    }
    if (canScheduleDiscovery(profile.id) && (!lazyMount || binary?.packageRunnerFallback !== true)) {
      schedule(profile, currentEpoch)
    }
  }

  const abort = (reason: unknown = new Error("plugin disposed")): void => {
    disposed = true
    startupAbort.abort(reason)
    for (const controller of [...harnessDiscoveryAborts.values()]) controller.abort(reason)
    harnessDiscoveryAborts.clear()
    inFlightEpochByHarness.clear()
  }

  const dispose = async (): Promise<void> => {
    abort(new Error("plugin disposed"))
    await Promise.allSettled([...harnessAuthQueues.values(), ...pendingDiscoveries])
  }

  return { runStartupDiscovery, advanceAuthEpoch, syncAccountMetadata, schedule, catchUpAfterMount, abort, dispose }
}
