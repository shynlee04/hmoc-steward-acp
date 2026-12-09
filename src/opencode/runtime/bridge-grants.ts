import { resolveModelSelection } from "../../acp-session-core"
import type { NativeSessionParentage } from "../../core/permission-policy"
import { REGISTERED_PROFILES, type HarnessProfile } from "../../harness-profile"
import { type BridgeCapability, BRIDGE_CAPABILITIES, bridgeInstructionBlock } from "../bridge/directive"
import type { BridgeCatalog, BridgeContinuationRead } from "../bridge/request"
import type { OwnedTrajectoryBinding } from "../provider-types"
import { foreignHarnessOwnerOfAgent, isProviderAllowedByBridge, isSameProviderBridgeAgent } from "../subagent-policy"
import { journal } from "./journal"
import { mapGet } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

const BRIDGE_MAX_DEPTH_DEFAULT = 2

export const isBridgeEnabled = (bridge: boolean | "same-provider" | "same-provider-auto" | undefined): boolean =>
  bridge === true || bridge === "same-provider" || bridge === "same-provider-auto"

const cachedBridgeCatalogs = new WeakMap<ProviderRuntime, Map<string, BridgeCatalog>>()

const cacheBridgeCatalog = (runtime: ProviderRuntime, sessionID: string, catalog: BridgeCatalog): void => {
  let bySession = cachedBridgeCatalogs.get(runtime)
  if (bySession === undefined) {
    bySession = new Map<string, BridgeCatalog>()
    cachedBridgeCatalogs.set(runtime, bySession)
  }
  bySession.set(sessionID, catalog)
}

export const bridgeCatalogNow = async (runtime: ProviderRuntime, sessionID: string): Promise<BridgeCatalog> => {
  const fetched = await runtime.options.bridgeCatalog?.(sessionID).catch(() => undefined)
  if (fetched !== undefined) {
    cacheBridgeCatalog(runtime, sessionID, fetched)
    return fetched
  }
  return { profiles: [], tools: [] }
}

// ACP-V2-01B: the referenced child's own identity at a declared
// continuation. An absent port is a refusal source, never a permissive
// pass — the driver will not emit a pointer it cannot prove.
export const bridgeContinuationNow = async (runtime: ProviderRuntime, sessionID: string): Promise<BridgeContinuationRead> => {
  if (runtime.options.bridgeContinuation === undefined) {
    return { kind: "unreadable", reason: "no child-identity read is wired" }
  }
  return runtime.options.bridgeContinuation(sessionID).catch(
    (error: unknown): BridgeContinuationRead => ({
      kind: "unreadable",
      reason: `child identity read failed: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
}

// The one bound-selection fact, derived ONLY from the bound session's own
// confirmed catalog pair — never a harnesses.options default, a caller
// claim or a composed guess (MH-24). The confirmed model plus its
// confirmed effort goes through the same shared ladder every admission
// uses (MH-58): the emitted ref names the advertised selection the
// ladder actually resolves plus a facet-carried effort — never a
// declared-family spelling or an unadvertised stem. An unproven pair
// returns undefined and `self` refuses rather than fabricate a model.
export const boundSelectionFor = (
  runtime: ProviderRuntime,
  foreignSessionID: string,
  accountId?: string,
  scoped = accountId !== undefined,
): string | undefined => {
  const catalog = mapGet(runtime.sessionCatalogs, foreignSessionID, accountId, scoped)
  const current = catalog?.model?.currentValue
  if (current === undefined || current === "") return undefined
  const [carrier, variant] = current.split("#")
  const base = carrier ?? current
  const effort = variant !== undefined ? variant : catalog?.thinking?.currentValue
  const outcome = resolveModelSelection(
    runtime.options.profile,
    base,
    effort,
    catalog?.model?.values ?? [],
    catalog?.thinking?.values ?? [],
  )
  if (outcome.kind === "unsupported") return undefined
  return `${runtime.options.profile.provider}/${outcome.wireModelId}${outcome.effortViaFacet === undefined ? "" : `#${outcome.effortViaFacet}`}`
}

// REQ-NBR-30: the depth bound resolves per grant mint from the option —
// a literal for direct wiring or the registration's live fold read. The
// settings layer refuses a non-integer or negative write upstream; a
// direct option violation still fails closed to the most restrictive
// read and journals its name at mint rather than defaulting upward.
const resolveBridgeBound = async (runtime: ProviderRuntime): Promise<{ readonly bound: number; readonly invalid: unknown }> => {
  const raw = typeof runtime.options.bridgeMaxDepth === "function" ? await runtime.options.bridgeMaxDepth() : runtime.options.bridgeMaxDepth
  if (raw === undefined) return { bound: BRIDGE_MAX_DEPTH_DEFAULT, invalid: undefined }
  return Number.isInteger(raw) && raw >= 0 ? { bound: raw, invalid: undefined } : { bound: 0, invalid: raw }
}

export const bridgeDepthAllowed = async (
  runtime: ProviderRuntime,
  sessionID: string,
): Promise<{ readonly allowed: true } | { readonly allowed: false; readonly reason: string }> => {
  const { bound, invalid } = await resolveBridgeBound(runtime)
  if (invalid !== undefined) {
    return { allowed: false, reason: `bridgeMaxDepth ${String(invalid)} is not an integer >= 0` }
  }
  const lineage = await bridgeDepth(runtime, sessionID)
  if (lineage.kind === "unreadable") {
    return { allowed: false, reason: lineage.reason }
  }
  return lineage.depth < bound
    ? { allowed: true }
    : { allowed: false, reason: `bridge depth ${lineage.depth} reached limit ${bound}` }
}

// Depth is the count of `parentID` ancestors to the parentless root, read
// from host session records only — never model text or a native database.
// An unreadable hop or a cycle is a fail-closed verdict: no `delegate`
// capability, the reason journaled.
const bridgeDepth = async (
  runtime: ProviderRuntime,
  sessionID: string,
): Promise<{ readonly kind: "depth"; readonly depth: number } | { readonly kind: "unreadable"; readonly reason: string }> => {
  if (runtime.options.sessionParentage === undefined) {
    return { kind: "unreadable", reason: "no session-parentage read is wired" }
  }
  const read = (id: string): Promise<NativeSessionParentage> =>
    runtime.options
      .sessionParentage!(id)
      .catch(
        (error: unknown): NativeSessionParentage => ({
          kind: "unknown",
          reason: `session read failed: ${error instanceof Error ? error.message : String(error)}`,
        }),
      )
  const seen = new Set<string>([sessionID])
  let cursor = sessionID
  let depth = 0
  for (; ;) {
    const parentage = await read(cursor)
    if (parentage.kind === "root") return { kind: "depth", depth }
    if (parentage.kind === "unknown") return { kind: "unreadable", reason: parentage.reason }
    depth += 1
    if (seen.has(parentage.parentID)) return { kind: "unreadable", reason: `parentage cycle at ${parentage.parentID}` }
    seen.add(parentage.parentID)
    cursor = parentage.parentID
  }
}

const profilesForPolicy = (
  profiles: readonly HarnessProfile[] | undefined,
): readonly HarnessProfile[] | undefined =>
  profiles !== undefined && profiles.length > 0 ? [...profiles, ...REGISTERED_PROFILES] : undefined

const agentForeignOwner = (
  agentId: string,
  profiles: readonly HarnessProfile[] | undefined,
): string | undefined =>
  (profiles !== undefined && profiles.length > 0 ? foreignHarnessOwnerOfAgent(agentId, profiles) : undefined) ??
  foreignHarnessOwnerOfAgent(agentId)

export const hasSameProviderCustomAgents = (
  catalog: BridgeCatalog,
  profile: Pick<ProviderRuntime["options"]["profile"], "provider" | "internalAgent">,
): boolean => {
  const policyProfiles = profilesForPolicy(catalog.profiles)
  return (catalog.agents ?? []).some(
    (a) =>
      a.id !== profile.internalAgent &&
      a.model !== undefined &&
      isSameProviderBridgeAgent({
        agent: a,
        activeHarnessProviderID: profile.provider,
        activeInternalAgent: profile.internalAgent,
        ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
      }),
  )
}

const buildAllScopeTargets = (
  profile: Pick<HarnessProfile, "internalAgent">,
  catalog: BridgeCatalog,
  fallbackTargets?: readonly string[],
): readonly string[] => {
  const profileIds = catalog.profiles.length > 0
    ? catalog.profiles.map((p) => p.id)
    : (fallbackTargets ?? []).filter((target) =>
        target !== "self" && !target.startsWith("agent:") && !target.includes("/"))
  const agentTargets = catalog.agents !== undefined
    ? catalog.agents
        .filter((a) => a.id === profile.internalAgent || (a.mode !== "primary" && a.hidden !== true))
        .map((a) => `agent:${a.id}`)
    : (fallbackTargets ?? []).filter((target) => target.startsWith("agent:"))
  const modelTargets = catalog.models !== undefined
    ? catalog.models.filter((m) => m.enabled).map((m) => `${m.providerID}/${m.id}`)
    : (fallbackTargets ?? []).filter((target) => target.includes("/") && !target.startsWith("agent:"))
  return [...new Set(["self", ...profileIds, ...agentTargets, ...modelTargets])]
}

const filterSameProviderTargets = (
  profile: Pick<HarnessProfile, "id" | "provider">,
  targets: readonly string[],
  profiles: readonly HarnessProfile[] | undefined,
): readonly string[] => {
  const policyProfiles = profilesForPolicy(profiles)
  return targets.filter((target) => {
    if (target === "self" || target === profile.id) return true
    if (target.startsWith("agent:")) {
      const agentId = target.slice("agent:".length)
      const owner = agentForeignOwner(agentId, profiles)
      return owner === undefined || owner === profile.provider
    }
    const slash = target.indexOf("/")
    if (slash > 0) {
      return isProviderAllowedByBridge({
        targetProviderID: target.slice(0, slash),
        activeHarnessProviderID: profile.provider,
        bridgeMode: "same-provider",
        ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
      })
    }
    return false
  })
}

const buildSameProviderTargets = (
  profile: Pick<HarnessProfile, "id" | "provider" | "internalAgent">,
  catalog: BridgeCatalog,
  fallbackTargets?: readonly string[],
): readonly string[] => {
  const policyProfiles = profilesForPolicy(catalog.profiles)
  const agentTargets = catalog.agents !== undefined
    ? catalog.agents
        .filter((a) =>
          isSameProviderBridgeAgent({
            agent: a,
            activeHarnessProviderID: profile.provider,
            activeInternalAgent: profile.internalAgent,
            ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
          }),
        )
        .map((a) => `agent:${a.id}`)
    : (fallbackTargets ?? []).filter((target) => {
        if (!target.startsWith("agent:")) return false
        const agentId = target.slice("agent:".length)
        const owner = agentForeignOwner(agentId, catalog.profiles)
        return owner === undefined || owner === profile.provider
      })
  const modelTargets = catalog.models !== undefined
    ? catalog.models
        .filter((m) =>
          m.enabled &&
          isProviderAllowedByBridge({
            targetProviderID: m.providerID,
            activeHarnessProviderID: profile.provider,
            bridgeMode: "same-provider",
            ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
          }),
        )
        .map((m) => `${m.providerID}/${m.id}`)
    : (fallbackTargets ?? []).filter((target) => {
        if (target.startsWith("agent:")) return false
        const slash = target.indexOf("/")
        if (slash <= 0) return false
        return isProviderAllowedByBridge({
          targetProviderID: target.slice(0, slash),
          activeHarnessProviderID: profile.provider,
          bridgeMode: "same-provider",
          ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
        })
      })
  return [...new Set(["self", profile.id, ...agentTargets, ...modelTargets])]
}

export const mintBridgeGrant = async (runtime: ProviderRuntime, id: string, selection?: string): Promise<NonNullable<OwnedTrajectoryBinding["bridge"]> | undefined> => {
  const catalog = await bridgeCatalogNow(runtime, id)
  const sameProviderOnly = runtime.options.bridge === "same-provider" || runtime.options.bridge === "same-provider-auto"
  const profile = runtime.options.profile
  if (runtime.options.bridge === "same-provider-auto" && !hasSameProviderCustomAgents(catalog, profile)) {
    return undefined
  }
  const allowedTargets = sameProviderOnly
    ? buildSameProviderTargets(profile, catalog)
    : buildAllScopeTargets(profile, catalog)
  const nonce = crypto.randomUUID()
  runtime.bridgeNonceOwner.set(nonce, id)
  const { bound, invalid } = await resolveBridgeBound(runtime)
  const lineage = await bridgeDepth(runtime, id)
  let capabilities: readonly BridgeCapability[]
  let depth: number | undefined
  if (lineage.kind === "unreadable") {
    capabilities = []
    journal(runtime, { event: "bridge-depth", session: id, outcome: "delegate-omitted", reason: lineage.reason })
  } else {
    depth = lineage.depth
    capabilities = lineage.depth < bound ? BRIDGE_CAPABILITIES : []
    if (invalid !== undefined) {
      journal(runtime, { event: "bridge-depth", session: id, outcome: "delegate-omitted", reason: `bridgeMaxDepth ${invalid} is not an integer >= 0` })
    }
  }
  return {
    enabled: true,
    nonce,
    allowedTargets,
    scope: sameProviderOnly ? ("same-provider" as const) : ("all" as const),
    capabilities,
    ...(depth === undefined ? {} : { depth }),
    issuedAt: Date.now(),
    ...(selection === undefined ? {} : { selection }),
  }
}

export const reconcileBridgeGrant = (
  runtime: ProviderRuntime,
  record: NonNullable<OwnedTrajectoryBinding["bridge"]>,
  catalog?: BridgeCatalog,
): NonNullable<OwnedTrajectoryBinding["bridge"]> | undefined => {
  const mode = runtime.options.bridge
  if (!isBridgeEnabled(mode)) return undefined
  const profile = runtime.options.profile
  if (mode === "same-provider-auto" && catalog !== undefined && !hasSameProviderCustomAgents(catalog, profile)) {
    return undefined
  }
  if (mode === true) {
    if (catalog === undefined) {
      return { ...record, scope: "all" }
    }
    return {
      ...record,
      scope: "all",
      allowedTargets: buildAllScopeTargets(profile, catalog, record.allowedTargets),
    }
  }
  const allowedTargets = catalog === undefined
    ? filterSameProviderTargets(profile, record.allowedTargets, undefined)
    : buildSameProviderTargets(profile, catalog, record.allowedTargets)
  return { ...record, scope: "same-provider", allowedTargets }
}

// Seed-or-rotate: an owned nonce whose live owner is not this binding is
// dead (driver restart), so the token rotates and the block re-seeds;
// otherwise the one-time instruction block rides the first sent text
// (unless suppressed because HTTP MCP `opencode_subagent` is active).
export const bridgeSeedText = (
  runtime: ProviderRuntime,
  record: NonNullable<OwnedTrajectoryBinding["bridge"]> | undefined,
  id: string,
  text: string,
  selection?: string,
  options?: { readonly suppressInstructions?: boolean; readonly catalog?: BridgeCatalog },
): { readonly bridge: NonNullable<OwnedTrajectoryBinding["bridge"]> | undefined; readonly text: string } => {
  if (record === undefined) return { bridge: undefined, text }
  // The bound fact refreshes from THIS send's confirmed catalog: an
  // ack-confirmed change rewrites it, an unconfirmed catalog drops it —
  // `self` then refuses by name rather than ride a stale model. Nonce
  // stays mint-frozen; scope/allowedTargets reconcile against live bridge mode.
  const effectiveCatalog = options?.catalog ?? cachedBridgeCatalogs.get(runtime)?.get(id)
  const reconciled = reconcileBridgeGrant(runtime, record, effectiveCatalog)
  if (reconciled === undefined) {
    if (runtime.bridgeNonceOwner.get(record.nonce) === id) {
      runtime.bridgeNonceOwner.delete(record.nonce)
    }
    return { bridge: undefined, text }
  }
  const { selection: _previousSelection, ...withoutSelection } = reconciled
  let next: NonNullable<OwnedTrajectoryBinding["bridge"]> = { ...withoutSelection, ...(selection === undefined ? {} : { selection }) }
  if (!next.enabled) return { bridge: undefined, text }
  if (isBridgeEnabled(runtime.options.bridge) && runtime.bridgeNonceOwner.get(next.nonce) !== id) {
    const nonce = crypto.randomUUID()
    runtime.bridgeNonceOwner.set(nonce, id)
    next = { ...next, nonce, seeded: false }
  }
  if (options?.suppressInstructions === true) {
    return { bridge: { ...next, seeded: next.seeded === true }, text }
  }
  if (next.seeded === true) return { bridge: next, text }
  const availableAgents = next.allowedTargets
    .filter((target) => target.startsWith("agent:"))
    .map((target) => target.slice("agent:".length))
    .sort()
  const block = bridgeInstructionBlock({
    nonce: next.nonce,
    capabilities: next.capabilities,
    ...(availableAgents.length === 0 ? {} : { availableAgents }),
    ...(next.scope === undefined ? {} : { scope: next.scope }),
  })
  return { bridge: { ...next, seeded: true }, text: `${text}\n\n${block}` }
}
