import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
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
} from "../../core/permission-policy"
import type { HarnessProfile } from "../../harness-profile-types"
import { filterEligibleHostTools } from "../mcp-bridge/host-tool-filter"
import { startSessionMcpBridge } from "../mcp-bridge/server"
import type {
  BridgeHttpCallRecord,
  BridgedHostToolDefinition,
  CanonicalHarnessSession,
  HostMcpServersRead,
  HostToolMetadata,
  SessionMcpBridge,
} from "../provider-types"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { bridgeContinuationNow, bridgeDepthAllowed, hasSameProviderCustomAgents, isBridgeEnabled } from "./bridge-grants"
import {
  canonicalBridgeArgsKey,
  findActiveSessionBridges,
  hasPotentialBridgeServerCollision,
} from "./mcp-bridge-classify"
import { accountKeyOf } from "./runtime-account-maps"
import type { ProviderRuntime } from "./state"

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
  const pendingSwitchKey =
    childSessionID === undefined ? undefined : `${PENDING_SWITCH_PREFIX}${childSessionID}`
  for (const key of [hostSessionId, childSessionID, pendingSwitchKey]) {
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
  const profile = runtime.options.profile
  const metadata = profile.permissionMetadata
  const resolvedAccountId = input.accountId ?? runtime.enginePool.slotForSession(session)?.accountId
  const foreignSessionID = resolveBoundForeignSessionID(
    runtime,
    input.parentSessionID,
    resolvedAccountId,
    input.foreignSessionID,
  )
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
        permissionMediationAvailable,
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
  const baseCoverage: NativeForeignCoverage | undefined =
    runtime.options.prepareEngine !== undefined
      ? {
          channels: (runtime.options.foreignCoverage?.channels ?? []).filter((channel) => channel.id !== "client-fs"),
          ...(runtime.options.foreignCoverage?.notes === undefined ? {} : { notes: runtime.options.foreignCoverage.notes }),
        }
      : runtime.options.foreignCoverage
  return coverageOf(baseCoverage) ?? { channels: [] }
}

export type { HostMcpServersRead } from "../provider-types"
export {
  classifyBridgeCall,
  isOpencodeBridgeServerName,
  type BridgeCallClassification,
  type BridgeCallToolHint,
  type ClassifyBridgeCallInput,
} from "./mcp-bridge-classify"

const isRuntimeBridgeEnabled = (runtime: ProviderRuntime): boolean =>
  isBridgeEnabled(runtime.options.bridge) && runtime.options.isEnabled?.() !== false

export interface HostMcpServersFetchResult {
  readonly state: HostMcpServersRead
  readonly readSeq: number
}

const commitHostMcpServersState = (
  runtime: ProviderRuntime,
  fetched: HostMcpServersFetchResult,
): void => {
  // STD-03-reg: enforce monotonic read ordering so a delayed older inventory read
  // can never overwrite a newer committed host MCP state.
  if (fetched.readSeq < runtime.committedHostMcpStateSeq) return
  if (fetched.state.kind === "unsupported") {
    const prev = runtime.cachedHostMcpState
    if (prev?.kind === "unreadable") {
      runtime.committedHostMcpStateSeq = fetched.readSeq
      return
    }
    if (prev?.kind === "known" && hasPotentialBridgeServerCollision(prev.servers)) {
      runtime.committedHostMcpStateSeq = fetched.readSeq
      runtime.cachedHostMcpState = { kind: "unreadable" }
      return
    }
  }
  runtime.committedHostMcpStateSeq = fetched.readSeq
  runtime.cachedHostMcpState = fetched.state
}

const fetchHostMcpServersState = async (
  runtime: ProviderRuntime,
): Promise<HostMcpServersFetchResult> => {
  const readSeq = ++runtime.hostMcpStateSeq
  if (runtime.options.listHostMcpServers === undefined) {
    return { state: { kind: "unsupported" }, readSeq }
  }
  try {
    const result = await runtime.options.listHostMcpServers()
    if (result === undefined) {
      return { state: { kind: "unsupported" }, readSeq }
    }
    if (
      !Array.isArray(result) ||
      result.some((entry) => typeof entry !== "string" || entry.trim() === "")
    ) {
      return { state: { kind: "unreadable" }, readSeq }
    }
    return { state: { kind: "known", servers: result }, readSeq }
  } catch {
    return { state: { kind: "unreadable" }, readSeq }
  }
}

export const readHostMcpServersState = async (runtime: ProviderRuntime): Promise<HostMcpServersRead> => {
  const fetched = await fetchHostMcpServersState(runtime)
  commitHostMcpServersState(runtime, fetched)
  return runtime.cachedHostMcpState ?? fetched.state
}

const recordBridgeHttpCall = (
  runtime: ProviderRuntime,
  bridge: SessionMcpBridge,
  callId: string,
  toolName: string,
  argsKey: string,
): BridgeHttpCallRecord => {
  let records = runtime.bridgeHttpCallRecords.get(bridge)
  if (records === undefined) {
    records = []
    runtime.bridgeHttpCallRecords.set(bridge, records)
  }
  const entry: BridgeHttpCallRecord = {
    callId,
    toolName,
    argsKey,
    outcome: "pending",
    consumed: false,
  }
  records.push(entry)
  return entry
}

const markBridgeHttpCallError = (
  runtime: ProviderRuntime,
  bridge: SessionMcpBridge,
  callId: string,
): void => {
  const records = runtime.bridgeHttpCallRecords.get(bridge)
  if (records === undefined) return
  for (const record of records) {
    if (record.callId === callId) {
      record.outcome = "error"
      return
    }
  }
}

// SPEC-01: consume HTTP corroboration only at terminal ACP settlement with polarity matching.
// An ACP failure may ONLY match an HTTP record whose outcome is `"error"` (never stealing a
// `"pending"` or `"ok"` HTTP call for a parallel identical-args or empty-args pre-HTTP failure).
export const consumeBridgeHttpCallRecord = (
  runtime: ProviderRuntime,
  bridge: SessionMcpBridge,
  query: {
    readonly toolName: string
    readonly argsKey: string
    readonly alternateArgsKey?: string
    readonly acpFailed: boolean
  },
): boolean => {
  const records = runtime.bridgeHttpCallRecords.get(bridge)
  if (records === undefined) return false
  const matchByKey = (argsKey: string): boolean => {
    if (query.acpFailed) {
      const match = records.find(
        (record) =>
          !record.consumed &&
          record.toolName === query.toolName &&
          record.argsKey === argsKey &&
          record.outcome === "error",
      )
      if (match === undefined) return false
      match.consumed = true
      return true
    }
    const settledOk = records.find(
      (record) =>
        !record.consumed &&
        record.toolName === query.toolName &&
        record.argsKey === argsKey &&
        record.outcome === "ok",
    )
    if (settledOk !== undefined) {
      settledOk.consumed = true
      return true
    }
    const pendingMatch = records.find(
      (record) =>
        !record.consumed &&
        record.toolName === query.toolName &&
        record.argsKey === argsKey &&
        record.outcome === "pending",
    )
    if (pendingMatch !== undefined) {
      pendingMatch.consumed = true
      return true
    }
    return false
  }
  if (matchByKey(query.argsKey)) return true
  const hasExactCandidate = records.some(
    (record) =>
      !record.consumed &&
      record.toolName === query.toolName &&
      record.argsKey === query.argsKey,
  )
  if (hasExactCandidate) return false
  if (query.alternateArgsKey !== undefined && query.alternateArgsKey !== query.argsKey) {
    return matchByKey(query.alternateArgsKey)
  }
  return false
}

export const hasUnconsumedBridgeHttpCall = (
  runtime: ProviderRuntime,
  bridge: SessionMcpBridge,
  toolName: string,
): boolean => {
  const records = runtime.bridgeHttpCallRecords.get(bridge)
  return records !== undefined && records.some((record) => !record.consumed && record.toolName === toolName)
}

const notifyBridgeListToolsObserved = (runtime: ProviderRuntime, bridge: SessionMcpBridge): void => {
  const listeners = runtime.bridgeListToolsListeners.get(bridge)
  if (listeners === undefined) return
  for (const listener of [...listeners]) listener()
}

export const subscribeBridgeListTools = (
  runtime: ProviderRuntime,
  bridge: SessionMcpBridge,
  listener: () => void,
): (() => void) => {
  let listeners = runtime.bridgeListToolsListeners.get(bridge)
  if (listeners === undefined) {
    listeners = new Set()
    runtime.bridgeListToolsListeners.set(bridge, listeners)
  }
  listeners.add(listener)
  return () => {
    const active = runtime.bridgeListToolsListeners.get(bridge)
    if (active === undefined) return
    active.delete(listener)
    if (active.size === 0) runtime.bridgeListToolsListeners.delete(bridge)
  }
}

export const clearBridgeToolCallCorroborations = (
  runtime: ProviderRuntime,
  sessionKeys: readonly (string | undefined)[],
): void => {
  for (const bridge of findActiveSessionBridges(runtime, sessionKeys)) {
    runtime.bridgeHttpCallRecords.delete(bridge)
  }
}

export type SessionParkedHostToolsPreview =
  | { readonly kind: "disabled" }
  | {
      readonly kind: "explicit"
      readonly tools: readonly BridgedHostToolDefinition[]
      readonly hostMcpFetch: HostMcpServersFetchResult
    }
  | {
      readonly kind: "filtered"
      readonly rawTools: NonNullable<LanguageModelV3CallOptions["tools"]>
      readonly hostTools?: readonly HostToolMetadata[]
      readonly hostMcpFetch: HostMcpServersFetchResult
    }

export const resolveSessionParkedHostToolsPreview = async (
  runtime: ProviderRuntime,
  input: {
    readonly childSessionID: string
    readonly call?: LanguageModelV3CallOptions
    readonly tools?: LanguageModelV3CallOptions["tools"]
  },
): Promise<SessionParkedHostToolsPreview> => {
  if (!isRuntimeBridgeEnabled(runtime)) return { kind: "disabled" }
  if (runtime.options.parkedHostTools !== undefined) {
    const [parked, hostMcpFetch] = await Promise.all([
      Promise.resolve(
        runtime.options.parkedHostTools({
          childSessionID: input.childSessionID,
          ...(input.call === undefined ? {} : { call: input.call }),
        }),
      ),
      fetchHostMcpServersState(runtime),
    ])
    return { kind: "explicit", tools: parked, hostMcpFetch }
  }
  const tools = input.tools ?? input.call?.tools
  if (tools === undefined || tools.length === 0) {
    const hostMcpFetch = await fetchHostMcpServersState(runtime)
    return { kind: "explicit", tools: [], hostMcpFetch }
  }
  const [hostTools, hostMcpFetch] = await Promise.all([
    runtime.options.listHostTools?.().catch(() => undefined) ?? Promise.resolve(undefined),
    fetchHostMcpServersState(runtime),
  ])
  return {
    kind: "filtered",
    rawTools: tools,
    ...(hostTools === undefined ? {} : { hostTools }),
    hostMcpFetch,
  }
}

export const finalizeSessionParkedHostToolsPreview = (
  runtime: ProviderRuntime,
  preview: SessionParkedHostToolsPreview,
): readonly BridgedHostToolDefinition[] => {
  if (preview.kind === "disabled") return []
  commitHostMcpServersState(runtime, preview.hostMcpFetch)
  if (preview.kind === "explicit") return preview.tools
  const effectiveState = runtime.cachedHostMcpState ?? preview.hostMcpFetch.state
  const hostMcpServersKnown = effectiveState.kind === "known"
  const hostMcpServers = effectiveState.kind === "known" ? effectiveState.servers : undefined
  return filterEligibleHostTools({
    tools: preview.rawTools,
    hostMcpServersKnown,
    ...(preview.hostTools === undefined ? {} : { hostTools: preview.hostTools }),
    ...(hostMcpServers === undefined ? {} : { hostMcpServers }),
  })
}

const resolveBridgeSubagentExposed = async (
  runtime: ProviderRuntime,
  parentSessionID: string,
): Promise<boolean> => {
  const port = runtime.options.subagentPort
  if (port === undefined || !isRuntimeBridgeEnabled(runtime)) return false
  if (runtime.options.bridge !== "same-provider-auto") return true
  const agents = await port.listAgents(parentSessionID).catch(() => undefined)
  if (agents === undefined) return false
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
  return hasSameProviderCustomAgents({ profiles: [], tools: [], agents: catalogAgents }, runtime.options.profile)
}

export const refreshSessionMcpBridgeExposure = async (
  runtime: ProviderRuntime,
  bridge: SessionMcpBridge,
  parentSessionID: string,
): Promise<void> => {
  const exposed = await resolveBridgeSubagentExposed(runtime, parentSessionID)
  runtime.bridgeExposesSubagent.set(bridge, exposed)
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
    readonly call?: LanguageModelV3CallOptions
    readonly callTools?: LanguageModelV3CallOptions["tools"]
  },
): Promise<{ readonly bridge?: SessionMcpBridge; readonly mcpServers?: readonly McpServerEntry[] }> => {
  const port = runtime.options.subagentPort
  const initialPreview = await resolveSessionParkedHostToolsPreview(runtime, {
    childSessionID: input.parentSessionID,
    ...(input.call === undefined ? {} : { call: input.call }),
    ...(input.callTools === undefined ? {} : { tools: input.callTools }),
  })
  let publishedParkedTools = finalizeSessionParkedHostToolsPreview(runtime, initialPreview)
  if (port === undefined && publishedParkedTools.length === 0) return {}
  if (isClosedOrDeleted(runtime, input.parentSessionID, input.bridgeKey)) {
    await closeSessionMcpBridge(runtime, input.bridgeKey)
    return {}
  }
  if (!isRuntimeBridgeEnabled(runtime)) {
    await closeSessionMcpBridge(runtime, input.bridgeKey)
    return {}
  }
  if (!sessionAcceptsHttpMcp(session, runtime.options.profile.dialect.acceptsUnadvertisedHttpMcp)) {
    await closeSessionMcpBridge(runtime, input.bridgeKey)
    return {}
  }
  const subagentExposed = await resolveBridgeSubagentExposed(runtime, input.parentSessionID)
  if (isClosedOrDeleted(runtime, input.parentSessionID, input.bridgeKey)) {
    await closeSessionMcpBridge(runtime, input.bridgeKey)
    return {}
  }
  publishedParkedTools = finalizeSessionParkedHostToolsPreview(runtime, initialPreview)
  if (runtime.options.bridge === "same-provider-auto" && !subagentExposed && publishedParkedTools.length === 0) {
    await closeSessionMcpBridge(runtime, input.bridgeKey)
    return {}
  }
  await closeSessionMcpBridge(runtime, input.bridgeKey)
  if (isClosedOrDeleted(runtime, input.parentSessionID, input.bridgeKey)) {
    return {}
  }
  const toolMeta = runtime.options.profile.mcpBridge?.toolMeta
  let activeBridge: SessionMcpBridge | undefined
  const resolveOwnedRoute = ():
    | { readonly ok: true; readonly bridge: SessionMcpBridge; readonly hostSessionId: string }
    | { readonly ok: false } => {
    if (activeBridge === undefined) return { ok: false }
    const activeIdentity = runtime.parkedFlights.identityOf(input.parentSessionID)
    if (activeIdentity !== undefined) {
      return runtime.mcpBridges.get(activeIdentity.hostSessionId) === activeBridge
        ? { ok: true, bridge: activeBridge, hostSessionId: activeIdentity.hostSessionId }
        : { ok: false }
    }
    const pendingKey = `${PENDING_SWITCH_PREFIX}${input.parentSessionID}`
    if (runtime.mcpBridges.get(pendingKey) !== undefined) {
      return runtime.mcpBridges.get(pendingKey) === activeBridge
        ? { ok: true, bridge: activeBridge, hostSessionId: pendingKey }
        : { ok: false }
    }
    if (runtime.mcpBridges.get(input.bridgeKey) === activeBridge) {
      return { ok: true, bridge: activeBridge, hostSessionId: input.bridgeKey }
    }
    if (runtime.mcpBridges.get(input.parentSessionID) === activeBridge) {
      return { ok: true, bridge: activeBridge, hostSessionId: input.parentSessionID }
    }
    return { ok: false }
  }
  const parkedTools = {
    listTools: () => publishedParkedTools,
    onToolCall: (request: {
      readonly callId: string
      readonly toolName: string
      readonly serializedInput: string
      readonly resolveHttpResponse: (result: { readonly text: string; readonly isError: boolean }) => void
      readonly closeHttpResponse: (reason: "cancelled" | "steered" | "compacted" | "closed" | "tainted") => void
    }) => {
      const route = resolveOwnedRoute()
      if (!route.ok) {
        request.resolveHttpResponse({
          isError: true,
          text: "[TOOL_ERROR] Bridge route is no longer active for this session.",
        })
        return
      }
      let callRecord: BridgeHttpCallRecord | undefined
      const outcome = runtime.parkedFlights.enqueueToolCall(
        input.parentSessionID,
        route.hostSessionId,
        {
          callId: request.callId,
          toolName: request.toolName,
          input: request.serializedInput,
          resolveHttpResponse: (result) => {
            if (callRecord !== undefined) callRecord.outcome = result.isError ? "error" : "ok"
            request.resolveHttpResponse(result)
          },
          closeHttpResponse: (reason) => {
            if (callRecord !== undefined) callRecord.outcome = "error"
            request.closeHttpResponse(reason)
          },
        },
      )
      if (outcome === "accepted") {
        callRecord = recordBridgeHttpCall(
          runtime,
          route.bridge,
          request.callId,
          request.toolName,
          canonicalBridgeArgsKey(request.serializedInput),
        )
      } else if (outcome === "no-flight") {
        request.resolveHttpResponse({
          isError: true,
          text: "[TOOL_ERROR] No active flight available for host tool call.",
        })
      }
    },
    onClientDisconnect: (info: { readonly callId: string; readonly toolName: string }) => {
      const route = resolveOwnedRoute()
      if (!route.ok) return
      markBridgeHttpCallError(runtime, route.bridge, info.callId)
      runtime.parkedFlights.markClientDisconnected(input.parentSessionID, route.hostSessionId, info.callId)
    },
    onHttpListToolsObserved: () => {
      const route = resolveOwnedRoute()
      if (!route.ok) return
      notifyBridgeListToolsObserved(runtime, route.bridge)
    },
  }
  const bridge = await startSessionMcpBridge({
    parentSessionID: input.parentSessionID,
    cwd: runtime.options.cwd,
    platform: runtime.crossOsEnv.platform,
    harnessProviderID: runtime.options.profile.provider,
    internalAgent: runtime.options.profile.internalAgent,
    ...(port === undefined ? {} : { subagentPort: port }),
    parkedTools,
    resolveBridge: () => runtime.options.bridge,
    ...(runtime.options.isEnabled === undefined ? {} : { isEnabled: runtime.options.isEnabled }),
    readContinuation: (sessionID) => bridgeContinuationNow(runtime, sessionID),
    checkDepthAllowed: (sessionID) => bridgeDepthAllowed(runtime, sessionID),
    resolveForeignCoverage: () => resolveBridgeForeignCoverage(runtime, session, input),
    ...(toolMeta === undefined ? {} : { toolMeta }),
  })
  activeBridge = bridge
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
  publishedParkedTools = finalizeSessionParkedHostToolsPreview(runtime, initialPreview)
  bridge.setParkedTools?.(publishedParkedTools)
  runtime.mcpBridges.set(input.bridgeKey, bridge)
  runtime.bridgeExposesSubagent.set(bridge, subagentExposed)
  return { bridge, mcpServers: [bridge.mcpServerEntry] }
}
