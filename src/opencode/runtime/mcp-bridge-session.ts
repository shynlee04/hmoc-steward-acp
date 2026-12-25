import type { McpServerEntry } from "../../acp"
import { asRecord } from "../../acp-session-catalog"
import { findCatalogFacet, type ForeignSessionCatalog } from "../../acp-session-core"
import {
  evaluateVendorPlanModeStage,
  isModeMatching,
  modeCandidateList,
  modesMatch,
  withVendorPlanModeCoverage,
  type AdmittedPermissionModeSelection,
} from "../../core/mode-policy"
import {
  INTERACTIVE_ASK_CLASSES,
  withAskingModeCoverage,
  withBridgeSubagentCoverage,
  withDenyOnlyModeCoverage,
  type NativeForeignCoverage,
  type NativePermissionRule,
} from "../../core/permission-policy"
import { mergeIndependentForeignCoverage, resolveLiveEngineFsCoverage } from "../../engine-launch"
import type { HarnessProfile } from "../../harness-profile-types"
import { startSessionMcpBridge } from "../mcp-bridge/server"
import { OPENCODE_SUBAGENT_CANCEL_TOOL_NAME } from "../mcp-bridge/subagent-cancel-tool"
import { OPENCODE_SUBAGENT_TOOL_NAME } from "../mcp-bridge/subagent-tool"
import type { CanonicalHarnessSession, SessionMcpBridge } from "../provider-types"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { bridgeContinuationNow, bridgeDepthAllowed, hasSameProviderCustomAgents, isBridgeEnabled } from "./bridge-grants"
import { buildRuntimeQualificationInput, resolveAdmissionCoverage, runtimeRouteInputsFor } from "./engine-policy"
import { accountKeyOf } from "./runtime-account-maps"
import { resolveQualificationVerifier, type ProviderRuntime } from "./state"

const sessionAcceptsHttpMcp = (
  session: Pick<CanonicalHarnessSession, "capabilities">,
  acceptsUnadvertisedHttpMcp?: boolean,
): boolean => {
  const agentCapabilities = asRecord(session.capabilities.initialized?.agentCapabilities)
  const mcp = asRecord(agentCapabilities?.["mcpCapabilities"])
  if (mcp?.["http"] === false) return false
  if (mcp?.["http"] === true) return true
  return acceptsUnadvertisedHttpMcp === true
}

const isClosedOrDeleted = (runtime: ProviderRuntime, parentSessionID: string, bridgeKey: string): boolean =>
  runtime.closeStarted ||
  runtime.deletedSessions.has(parentSessionID) ||
  runtime.deletedSessions.has(bridgeKey)

export const closeSessionMcpBridge = async (runtime: ProviderRuntime, sessionKey: string): Promise<void> => {
  const existing = runtime.mcpBridges.get(sessionKey)
  if (existing === undefined) return
  runtime.mcpBridges.delete(sessionKey)
  await existing.close().catch(() => {})
}

export const promoteSessionMcpBridge = async (
  runtime: ProviderRuntime,
  fromKey: string,
  toKey: string,
): Promise<void> => {
  if (fromKey === toKey) return
  const from = runtime.mcpBridges.get(fromKey)
  if (from === undefined) return
  runtime.mcpBridges.delete(fromKey)
  if (runtime.closeStarted || runtime.deletedSessions.has(toKey)) {
    await from.close().catch(() => {})
    return
  }
  const existing = runtime.mcpBridges.get(toKey)
  if (existing !== undefined && existing !== from) {
    runtime.mcpBridges.delete(toKey)
    await existing.close().catch(() => {})
    if (runtime.closeStarted || runtime.deletedSessions.has(toKey)) {
      await from.close().catch(() => {})
      return
    }
  }
  runtime.mcpBridges.set(toKey, from)
}

export const closeAllMcpBridges = async (runtime: ProviderRuntime): Promise<void> => {
  const bridges = [...runtime.mcpBridges.values()]
  runtime.mcpBridges.clear()
  await Promise.all(bridges.map((bridge) => bridge.close().catch(() => {})))
}

// ADR-15A: the bridge key is the host session on a fresh mint but can fall back
// to the child session on an engine attach, so both owners are asked and a
// shared bridge is cancelled exactly once.
export const cancelSessionMcpBridgeInFlight = (
  runtime: ProviderRuntime,
  hostSessionId: string | undefined,
  childSessionID: string | undefined,
  reason?: Error,
): void => {
  const seen = new Set<SessionMcpBridge>()
  for (const key of [hostSessionId, childSessionID]) {
    if (key === undefined) continue
    const bridge = runtime.mcpBridges.get(key)
    if (bridge === undefined || seen.has(bridge)) continue
    seen.add(bridge)
    bridge.cancelInFlight?.(reason)
  }
}

const resolveBoundForeignSessionID = (
  runtime: ProviderRuntime,
  parentSessionID: string,
  accountId: string | undefined,
  explicitForeignSessionID?: string,
): string | undefined => {
  const expectedKey = accountKeyOf(accountId)
  let fallback: string | undefined
  for (const [entryKey, foreignID, childID] of runtime.foreignToChild.scopedEntries()) {
    if (childID !== parentSessionID) continue
    if (entryKey === expectedKey) return foreignID
    if (entryKey === undefined && fallback === undefined) fallback = foreignID
  }
  return fallback ?? explicitForeignSessionID
}

const livePermissionsFacetValue = (
  catalog: ForeignSessionCatalog | undefined,
  profile: HarnessProfile,
  selection: AdmittedPermissionModeSelection | undefined,
): { readonly id: string; readonly value: string } | undefined => {
  const facetConfig = profile.permissionMetadata?.askingPosture.kind === "permissions-facet"
    ? profile.permissionMetadata.askingPosture.facet
    : undefined
  if (facetConfig === undefined) return undefined
  if (catalog !== undefined) {
    const live = catalog.permissions ?? (() => {
      const raw = findCatalogFacet(catalog.rawConfigOptions, "permissions", profile)
      return raw === undefined
        ? undefined
        : { optionId: raw.id, currentValue: raw.currentValue, values: (raw.options ?? []).map((opt) => opt.value) }
    })()
    if (
      live !== undefined &&
      live.optionId === facetConfig.id &&
      live.currentValue === facetConfig.askingValue &&
      live.values.includes(facetConfig.askingValue)
    ) {
      return { id: live.optionId, value: live.currentValue }
    }
    return undefined
  }
  return selection?.kind === "asking" ? selection.permissionsFacet : undefined
}

const resolveBridgeForeignCoverage = (
  runtime: ProviderRuntime,
  session: Pick<CanonicalHarnessSession, "capabilities" | "provenance">,
  input: {
    readonly parentSessionID: string
    readonly accountId?: string
    readonly foreignSessionID?: string
    readonly permissionSelection?: AdmittedPermissionModeSelection
  },
): NativeForeignCoverage => {
  const verifier = resolveQualificationVerifier(runtime)
  const profile = runtime.options.profile
  const metadata = profile.permissionMetadata
  const resolvedAccountId = input.accountId ?? runtime.enginePool.slotForSession(session)?.accountId
  const foreignSessionID = resolveBoundForeignSessionID(
    runtime,
    input.parentSessionID,
    resolvedAccountId,
    input.foreignSessionID,
  )
  const rules: readonly NativePermissionRule[] =
    foreignSessionID === undefined
      ? []
      : (runtime.enforcedScopes.getFor(resolvedAccountId, foreignSessionID) ?? [])
  const liveCatalog =
    foreignSessionID === undefined
      ? undefined
      : runtime.sessionCatalogs.getFor(resolvedAccountId, foreignSessionID)
  const modeProv =
    foreignSessionID === undefined
      ? undefined
      : runtime.modeProvenance.getFor(resolvedAccountId, foreignSessionID)
  const effectiveMode =
    modeProv?.acknowledgedMode ??
    liveCatalog?.mode?.currentModeId ??
    input.permissionSelection?.mode ??
    profile.delegatedMode
  const availableModes = liveCatalog?.mode?.availableModeIds
  const permissionMediationAvailable = runtime.options.permissionBridge !== undefined
  const permissionsFacet = livePermissionsFacetValue(liveCatalog, profile, input.permissionSelection)
  const planMode = metadata?.planMode ?? profile.planMode
  const planModes = metadata?.planModes ?? profile.planModes
  const planCandidates = modeCandidateList(planMode, planModes)
  const inPlanMode = planCandidates.length > 0 && isModeMatching(effectiveMode, planCandidates)
  const qaConfig = metadata?.askingPosture.kind === "none" ? metadata.askingPosture.readOnlyQa : undefined
  const denyOnlySelection: AdmittedPermissionModeSelection | undefined =
    input.permissionSelection?.kind === "read-only-mode" && modesMatch(effectiveMode, input.permissionSelection.mode)
      ? input.permissionSelection
      : qaConfig !== undefined && qaConfig.modes.some((candidate) => modesMatch(effectiveMode, candidate))
        ? {
            kind: "read-only-mode",
            mode: effectiveMode,
            modeCandidates: qaConfig.modes,
            regime: "delegated",
            coveredDenyClasses: qaConfig.coveredDenyClasses,
            requiresLiveModeVerification: qaConfig.requiresLiveModeVerification,
          }
        : undefined
  const coverageOf = (coverage: NativeForeignCoverage | undefined): NativeForeignCoverage | undefined => {
    let current = coverage
    if (inPlanMode) {
      const planVerdict = evaluateVendorPlanModeStage({
        harness: profile.id,
        ...(planMode === undefined ? {} : { planMode }),
        ...(planModes === undefined ? {} : { planModes }),
        permissionMediationAvailable: runtime.fsCapable && permissionMediationAvailable,
        ...(availableModes === undefined ? {} : { availableModeIds: availableModes }),
      })
      if (planVerdict.kind === "admitted") {
        current = withVendorPlanModeCoverage(current, { harness: profile.id, verdict: planVerdict })
      }
    }
    current = withBridgeSubagentCoverage(current, {
      bridgeOptionEnabled: isBridgeEnabled(runtime.options.bridge),
      grantEnabled: true,
    })
    current = withAskingModeCoverage(current, {
      harness: profile.id,
      metadata,
      mode: effectiveMode,
      permissionMediationAvailable,
      actions: permissionMediationAvailable ? INTERACTIVE_ASK_CLASSES : ["edit"],
      denyInterception: false,
      ...(availableModes === undefined ? {} : { availableModeIds: availableModes }),
      ...(permissionsFacet === undefined ? {} : { permissionsFacet }),
    })
    return denyOnlySelection === undefined
      ? current
      : withDenyOnlyModeCoverage(current, {
          harness: profile.id,
          selection: denyOnlySelection,
          ...(metadata === undefined ? {} : { metadata }),
        })
  }
  const routeInputs = runtimeRouteInputsFor(runtime, rules, effectiveMode, coverageOf, resolvedAccountId)
  const qualificationRoute = buildRuntimeQualificationInput(runtime, routeInputs)
  let baseCoverage: NativeForeignCoverage | undefined = runtime.options.foreignCoverage
  if (runtime.options.prepareEngine !== undefined || verifier !== undefined) {
    if (session.provenance !== undefined && session.capabilities.clientCapabilities !== undefined) {
      const liveFs = resolveLiveEngineFsCoverage(
        profile,
        {
          acpBinaryProvenance: session.provenance,
          launchedArgv: session.capabilities.launchedArgv,
          initialized: session.capabilities.initialized,
          clientCapabilities: session.capabilities.clientCapabilities,
        },
        {
          events: runtime.events,
          hostPermissionAssertAvailable: runtime.fsCapable,
          ...(verifier === undefined ? {} : { qualificationVerifier: verifier }),
          ...(qualificationRoute === undefined ? {} : { qualificationRoute }),
        },
        runtime.crossOsEnv.platform,
      )
      baseCoverage = mergeIndependentForeignCoverage(runtime.options.foreignCoverage, liveFs)
    } else {
      baseCoverage =
        resolveAdmissionCoverage(runtime, undefined, resolvedAccountId, input.parentSessionID, routeInputs).effectiveCoverage ??
        runtime.options.foreignCoverage
    }
  }
  return coverageOf(baseCoverage) ?? { channels: [] }
}

// ADR-19B / ADR-021: return Steward's active per-session loopback bridge server name(s)
// ONLY while the bridge is live-enabled and ONLY when the raw `mcpServer` and
// `mcpTool` match Steward's exact bridge server and currently advertised tools
// (`opencode_subagent`, plus `opencode_subagent_cancel` only when cancelSubagents is wired) —
// keeping retired `opencode_subagent_wait` and colliding ambient MCP servers fail-closed.
export const activeSessionMcpBridgeNames = (
  runtime: ProviderRuntime,
  sessionKeys: readonly (string | undefined)[],
  mcpServer: string,
  mcpTool: string | undefined,
): readonly string[] => {
  if (!isBridgeEnabled(runtime.options.bridge)) return []
  const cancelExposed = runtime.options.subagentPort?.cancelSubagents !== undefined
  const allowedTool =
    mcpTool === OPENCODE_SUBAGENT_TOOL_NAME ||
    (cancelExposed && mcpTool === OPENCODE_SUBAGENT_CANCEL_TOOL_NAME)
  if (!allowedTool) {
    return []
  }
  const names = new Set<string>()
  for (const rawKey of sessionKeys) {
    if (rawKey === undefined || rawKey.length === 0) continue
    for (const key of [rawKey, `${PENDING_SWITCH_PREFIX}${rawKey}`]) {
      const bridge = runtime.mcpBridges.get(key)
      if (bridge === undefined) continue
      const serverName = bridge.mcpServerEntry.name
      if (mcpServer === serverName) names.add(serverName)
    }
  }
  return [...names]
}

export const openRuntimeSessionMcpBridge = async (
  runtime: ProviderRuntime,
  session: Pick<CanonicalHarnessSession, "capabilities" | "provenance">,
  input: {
    readonly bridgeKey: string
    readonly parentSessionID: string
    readonly accountId?: string
    readonly foreignSessionID?: string
    readonly permissionSelection?: AdmittedPermissionModeSelection
  },
): Promise<{ readonly bridge?: SessionMcpBridge; readonly mcpServers?: readonly McpServerEntry[] }> => {
  const port = runtime.options.subagentPort
  if (port === undefined) return {}
  if (isClosedOrDeleted(runtime, input.parentSessionID, input.bridgeKey)) {
    await closeSessionMcpBridge(runtime, input.bridgeKey)
    return {}
  }
  if (!isBridgeEnabled(runtime.options.bridge)) {
    await closeSessionMcpBridge(runtime, input.bridgeKey)
    return {}
  }
  if (!sessionAcceptsHttpMcp(session, runtime.options.profile.dialect.acceptsUnadvertisedHttpMcp)) {
    await closeSessionMcpBridge(runtime, input.bridgeKey)
    return {}
  }
  if (runtime.options.bridge === "same-provider-auto") {
    const agents = await port.listAgents(input.parentSessionID)
    if (isClosedOrDeleted(runtime, input.parentSessionID, input.bridgeKey)) {
      await closeSessionMcpBridge(runtime, input.bridgeKey)
      return {}
    }
    const catalogAgents = agents.map((a) => ({
      id: a.id,
      ...(a.mode === undefined ? {} : { mode: a.mode }),
      ...(a.hidden === undefined ? {} : { hidden: a.hidden }),
      ...(a.providerID === undefined
        ? {}
        : {
            model: {
              providerID: a.providerID,
              id: a.modelID ?? "",
              ...(a.variant === undefined ? {} : { variant: a.variant }),
            },
          }),
    }))
    if (!hasSameProviderCustomAgents({ profiles: [], tools: [], agents: catalogAgents }, runtime.options.profile)) {
      await closeSessionMcpBridge(runtime, input.bridgeKey)
      return {}
    }
  }
  await closeSessionMcpBridge(runtime, input.bridgeKey)
  if (isClosedOrDeleted(runtime, input.parentSessionID, input.bridgeKey)) {
    return {}
  }
  const toolMeta = runtime.options.profile.mcpBridge?.toolMeta
  const bridge = await startSessionMcpBridge({
    parentSessionID: input.parentSessionID,
    cwd: runtime.options.cwd,
    platform: runtime.crossOsEnv.platform,
    harnessProviderID: runtime.options.profile.provider,
    internalAgent: runtime.options.profile.internalAgent,
    subagentPort: port,
    resolveBridge: () => runtime.options.bridge,
    readContinuation: (sessionID) => bridgeContinuationNow(runtime, sessionID),
    checkDepthAllowed: (sessionID) => bridgeDepthAllowed(runtime, sessionID),
    resolveForeignCoverage: () => resolveBridgeForeignCoverage(runtime, session, input),
    ...(toolMeta === undefined ? {} : { toolMeta }),
  })
  if (isClosedOrDeleted(runtime, input.parentSessionID, input.bridgeKey)) {
    await bridge.close().catch(() => {})
    return {}
  }
  const displaced = runtime.mcpBridges.get(input.bridgeKey)
  if (displaced !== undefined && displaced !== bridge) {
    runtime.mcpBridges.delete(input.bridgeKey)
    await displaced.close().catch(() => {})
    if (isClosedOrDeleted(runtime, input.parentSessionID, input.bridgeKey)) {
      await bridge.close().catch(() => {})
      return {}
    }
  }
  runtime.mcpBridges.set(input.bridgeKey, bridge)
  return { bridge, mcpServers: [bridge.mcpServerEntry] }
}
