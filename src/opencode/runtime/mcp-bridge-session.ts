import type { McpServerEntry } from "../../acp"
import { asRecord } from "../../acp-session-catalog"
import type { NativeForeignCoverage } from "../../core/permission-policy"
import { resolveLiveEngineFsCoverage } from "../../engine-launch"
import { startSessionMcpBridge } from "../mcp-bridge/server"
import { OPENCODE_SUBAGENT_TOOL_NAME } from "../mcp-bridge/subagent-tool"
import { OPENCODE_SUBAGENT_WAIT_TOOL_NAME } from "../mcp-bridge/subagent-wait-tool"
import type { CanonicalHarnessSession, SessionMcpBridge } from "../provider-types"
import { PENDING_SWITCH_PREFIX } from "./binding-format"
import { bridgeContinuationNow, bridgeDepthAllowed, hasSameProviderCustomAgents, isBridgeEnabled } from "./bridge-grants"
import { resolveAdmissionCoverage } from "./engine-policy"
import { settleIdle } from "./lifecycle"
import { resolveFsTakeoverEvidence, type ProviderRuntime } from "./state"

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

const resolveBridgeForeignCoverage = (
  runtime: ProviderRuntime,
  session: Pick<CanonicalHarnessSession, "capabilities" | "provenance">,
  accountId?: string,
): NativeForeignCoverage => {
  const fsTakeoverEvidence = resolveFsTakeoverEvidence(runtime)
  if (runtime.options.prepareEngine !== undefined || fsTakeoverEvidence !== undefined) {
    if (session.provenance !== undefined && session.capabilities.clientCapabilities !== undefined) {
      return resolveLiveEngineFsCoverage(
        runtime.options.profile,
        {
          acpBinaryProvenance: session.provenance,
          clientCapabilities: session.capabilities.clientCapabilities,
        },
        {
          events: runtime.events,
          hostPermissionAssertAvailable: runtime.fsCapable,
          ...(fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence }),
        },
      )
    }
    const resolvedAccountId = accountId ?? runtime.enginePool.slotForSession(session)?.accountId
    return resolveAdmissionCoverage(runtime, undefined, resolvedAccountId).effectiveCoverage ?? runtime.options.foreignCoverage ?? { channels: [] }
  }
  return runtime.options.foreignCoverage ?? { channels: [] }
}

// ADR-19B: return Steward's active per-session loopback bridge server name(s)
// ONLY while the bridge is live-enabled and ONLY when the raw `mcpServer` and
// `mcpTool` match Steward's exact bridge server and exposed tools
// (`opencode_subagent`, `opencode_subagent_wait`) — preventing punctuation
// normalization collisions on colliding ambient MCP servers.
export const activeSessionMcpBridgeNames = (
  runtime: ProviderRuntime,
  sessionKeys: readonly (string | undefined)[],
  mcpServer: string,
  mcpTool: string | undefined,
): readonly string[] => {
  if (!isBridgeEnabled(runtime.options.bridge)) return []
  if (mcpTool !== OPENCODE_SUBAGENT_TOOL_NAME && mcpTool !== OPENCODE_SUBAGENT_WAIT_TOOL_NAME) {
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
  const mcpBridgeBudget = runtime.options.profile.mcpBridge
  const bridge = await startSessionMcpBridge(
    {
      parentSessionID: input.parentSessionID,
      cwd: runtime.options.cwd,
      platform: runtime.crossOsEnv.platform,
      harnessProviderID: runtime.options.profile.provider,
      internalAgent: runtime.options.profile.internalAgent,
      subagentPort: port,
      resolveBridge: () => runtime.options.bridge,
      readContinuation: (sessionID) => bridgeContinuationNow(runtime, sessionID),
      checkDepthAllowed: (sessionID) => bridgeDepthAllowed(runtime, sessionID),
      foreignCoverage: resolveBridgeForeignCoverage(runtime, session, input.accountId),
      ...(mcpBridgeBudget?.waitSliceMs === undefined ? {} : { waitSliceMs: mcpBridgeBudget.waitSliceMs }),
      ...(mcpBridgeBudget?.waitCeilingMs === undefined ? {} : { waitCeilingMs: mcpBridgeBudget.waitCeilingMs }),
    },
    {
      onForegroundSettled: () => settleIdle(runtime),
    },
  )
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
