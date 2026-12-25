import {
  classifyScopeRoleTransition,
  decideScopeAdmission,
  effectiveIntentRestrictions,
  foreignPermissionFloor,
  mergeEffectivePermissionRules,
  type NativeForeignCoverage,
  type NativePermissionRule,
  type NativeScopePolicy,
} from "../core/permission-policy"
import {
  QUARANTINED_HARNESS_METADATA,
  REGISTERED_PROFILES,
  type HarnessProfile,
} from "../harness-profile"
import { ALL_PROTECTED_ANCHORS } from "../harnesses/registry"
import type { ResolvedBridgeMode } from "../project-options"

export type HarnessIdentitySlice = Pick<HarnessProfile, "provider" | "historicalProviders" | "internalAgent">

const DEFAULT_FOREIGN_HARNESSES: readonly HarnessIdentitySlice[] = [
  ...REGISTERED_PROFILES,
  ...QUARANTINED_HARNESS_METADATA.map((entry) => ({
    provider: entry.provider,
    historicalProviders: entry.historicalProviders,
    internalAgent: `${entry.id}-delegate`,
  })),
]

export const isForeignHarnessProvider = (
  providerID: string | undefined,
  profiles: readonly Pick<HarnessProfile, "provider" | "historicalProviders">[] = DEFAULT_FOREIGN_HARNESSES,
): boolean => {
  if (providerID === undefined || providerID === "") return false
  for (const profile of profiles) {
    if (profile.provider === providerID) return true
    if (profile.historicalProviders?.includes(providerID)) return true
  }
  for (const quarantined of QUARANTINED_HARNESS_METADATA) {
    if (quarantined.provider === providerID || quarantined.historicalProviders.includes(providerID)) return true
  }
  return false
}

export const foreignHarnessOwnerOfAgent = (
  agentId: string,
  profiles: readonly Pick<HarnessProfile, "provider" | "internalAgent">[] = DEFAULT_FOREIGN_HARNESSES,
): string | undefined => profiles.find((profile) => profile.internalAgent === agentId)?.provider

// ADR-015 (ADR-15B): Under "same-provider" and "same-provider-auto", all OpenCode
// native providers (!isForeignHarnessProvider, e.g. openai/*, opencode-go/*) AND
// the active harness's own provider are callable downstream. Only targets owned by
// a DIFFERENT foreign ACP harness are refused unless bridge === true.
export const isProviderAllowedByBridge = (input: {
  readonly targetProviderID: string | undefined
  readonly activeHarnessProviderID: string
  readonly bridgeMode: ResolvedBridgeMode | undefined
  readonly profiles?: readonly Pick<HarnessProfile, "provider" | "historicalProviders">[]
}): boolean => {
  const { targetProviderID, activeHarnessProviderID, bridgeMode, profiles = DEFAULT_FOREIGN_HARNESSES } = input
  if (bridgeMode !== true && bridgeMode !== "same-provider" && bridgeMode !== "same-provider-auto") return false
  if (bridgeMode === true) return true
  if (targetProviderID === undefined || targetProviderID === "") return true
  if (targetProviderID === activeHarnessProviderID) return true
  return !isForeignHarnessProvider(targetProviderID, profiles)
}

export interface BridgeAgentCandidate {
  readonly id: string
  readonly mode?: string
  readonly hidden?: boolean
  readonly providerID?: string
}

export type BridgeAgentAuthorization =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string }

export const authorizeBridgeAgent = (input: {
  readonly agentId: string
  readonly target: BridgeAgentCandidate | undefined
  readonly activeHarnessProviderID: string
  readonly activeInternalAgent: string
  readonly bridgeMode: ResolvedBridgeMode | undefined
  readonly profiles?: readonly HarnessIdentitySlice[]
}): BridgeAgentAuthorization => {
  const { agentId, target, activeHarnessProviderID, activeInternalAgent, bridgeMode, profiles = DEFAULT_FOREIGN_HARNESSES } = input
  if (bridgeMode !== true && bridgeMode !== "same-provider" && bridgeMode !== "same-provider-auto") {
    return { allowed: false, reason: "Delegation refused: OpenCode bridge is disabled (bridge: false)." }
  }
  if (target === undefined) {
    if (agentId === activeInternalAgent) return { allowed: true }
    return {
      allowed: false,
      reason: `Delegation refused: agent "@${agentId}" is not a registered OpenCode subagent target.`,
    }
  }
  if (target.mode === "primary" || target.hidden === true) {
    return {
      allowed: false,
      reason: `Delegation refused: agent "@${agentId}" is not an eligible subagent target.`,
    }
  }
  const explicitProvider = target.providerID ?? foreignHarnessOwnerOfAgent(target.id, profiles)
  if (
    !isProviderAllowedByBridge({
      targetProviderID: explicitProvider,
      activeHarnessProviderID,
      bridgeMode,
      profiles,
    })
  ) {
    return {
      allowed: false,
      reason: `Delegation refused (cross-harness): agent "@${agentId}" belongs to foreign harness "${explicitProvider ?? "unknown"}", denied under bridge="${String(bridgeMode)}" (allowed: "${activeHarnessProviderID}" and OpenCode native providers).`,
    }
  }
  return { allowed: true }
}

export interface BridgeCatalogAgentCandidate extends BridgeAgentCandidate {
  readonly model?: { readonly providerID: string }
}

export interface BridgeContinuationAgentRow extends BridgeCatalogAgentCandidate {
  readonly permissions?: readonly NativePermissionRule[]
}

export interface BridgeContinuationIdentityInput {
  readonly agent?: string
  readonly parentID?: string
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly permissions?: readonly NativePermissionRule[]
}

export type BridgeContinuationReadInput =
  | { readonly kind: "identified"; readonly identity: BridgeContinuationIdentityInput }
  | { readonly kind: "unreadable"; readonly reason: string }

export type BridgeContinuationRefusalReason =
  | "continuation-identity-unreadable"
  | "continuation-lineage-mismatch"
  | "continuation-agent-mismatch"
  | "continuation-provider-mismatch"

export type BridgeContinuationVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly reason: BridgeContinuationRefusalReason
      readonly detail?: string
      readonly provider?: string
    }

const mergedPolicyProfiles = (
  profiles: readonly HarnessIdentitySlice[] | undefined,
): readonly HarnessIdentitySlice[] =>
  profiles === undefined || profiles.length === 0 ? DEFAULT_FOREIGN_HARNESSES : [...profiles, ...DEFAULT_FOREIGN_HARNESSES]

const resolveAgentProvider = (
  agent: BridgeContinuationAgentRow | undefined,
  agentID: string | undefined,
  profiles: readonly HarnessIdentitySlice[],
): string | undefined =>
  agent?.model?.providerID ??
  agent?.providerID ??
  (agentID === undefined ? undefined : foreignHarnessOwnerOfAgent(agentID, profiles))

const evaluateContinuationRoleTransition = (input: {
  readonly fromAgent: BridgeContinuationAgentRow | undefined
  readonly toAgent: BridgeContinuationAgentRow | undefined
  readonly fromAgentID: string | undefined
  readonly toAgentID: string
  readonly childSessionPermissions?: readonly NativePermissionRule[]
  readonly requireRolePermissions?: boolean
  readonly targetProvider: string | undefined
  readonly profiles: readonly HarnessIdentitySlice[]
  readonly foreignCoverage?: NativeForeignCoverage
  readonly resolveForeignCoverage?: () => NativeForeignCoverage | undefined
  readonly cwd: string
  readonly platform?: string
}): BridgeContinuationVerdict => {
  const fromAgentPerms = input.fromAgent?.permissions
  const toAgentPerms = input.toAgent?.permissions
  const childSessionPerms = input.childSessionPermissions
  const hasFrom = fromAgentPerms !== undefined || (childSessionPerms !== undefined && childSessionPerms.length > 0)
  const hasTo = toAgentPerms !== undefined
  const missingStrictPerms =
    input.requireRolePermissions === true &&
    (input.fromAgent === undefined ||
      input.toAgent === undefined ||
      !hasFrom ||
      !hasTo ||
      ((fromAgentPerms?.length ?? 0) === 0 && (childSessionPerms?.length ?? 0) === 0) ||
      (toAgentPerms?.length ?? 0) === 0)
  if (missingStrictPerms || hasFrom !== hasTo) {
    return {
      allowed: false,
      reason: "continuation-agent-mismatch",
      detail: `role-permissions-missing: cannot verify role transition "${input.fromAgentID ?? "(unknown)"}" -> "${input.toAgentID}" without effective permissions on both roles`,
    }
  }
  if (!hasFrom || !hasTo || input.toAgent === undefined) return { allowed: true }
  const floor = foreignPermissionFloor(input.cwd, input.platform, ALL_PROTECTED_ANCHORS)
  const frozenRules = mergeEffectivePermissionRules(fromAgentPerms ?? [], childSessionPerms ?? [], {
    tagTrailingHostBrowserAvailabilityDeny: true,
  })
  const freshRules = mergeEffectivePermissionRules(toAgentPerms ?? [], [], {
    tagTrailingHostBrowserAvailabilityDeny: true,
  })
  const frozenRestricted = effectiveIntentRestrictions({ posture: "resolved", rules: frozenRules }, floor).admitted
  const freshRestricted = effectiveIntentRestrictions({ posture: "resolved", rules: freshRules }, floor).admitted
  const fromAgentLabel = input.fromAgent?.id ?? input.fromAgentID ?? "(unknown)"
  const frozenPolicy: NativeScopePolicy = {
    posture: "resolved",
    agent: fromAgentLabel,
    rules: frozenRules,
    denied: [...frozenRestricted.keys()],
    complete: true,
  }
  const freshPolicy: NativeScopePolicy = {
    posture: "resolved",
    agent: input.toAgent.id,
    rules: freshRules,
    denied: [...freshRestricted.keys()],
    complete: true,
  }
  const transition = classifyScopeRoleTransition(frozenPolicy, freshPolicy, floor)
  if (transition === "broadened") {
    return {
      allowed: false,
      reason: "continuation-agent-mismatch",
      detail: `role-broadened: child role transition "${fromAgentLabel}" -> "${input.toAgent.id}" broadens restrictions on a bound trajectory`,
    }
  }
  if (transition === "tightened") {
    const effectiveTargetProvider =
      input.targetProvider ??
      resolveAgentProvider(input.toAgent, input.toAgent.id, input.profiles)
    if (isForeignHarnessProvider(effectiveTargetProvider, input.profiles)) {
      const admission = decideScopeAdmission({
        scope: { kind: "resolved", agent: input.toAgent.id, rules: freshRules, complete: true },
        frozen: frozenPolicy,
        coverage: input.resolveForeignCoverage?.() ?? input.foreignCoverage ?? { channels: [] },
        delegatedMode: "delegated",
        harness: effectiveTargetProvider ?? "foreign",
        floor,
        parentage: "child",
      })
      if (admission.kind === "refuse") {
        return {
          allowed: false,
          reason: "continuation-agent-mismatch",
          detail: `role-tightened-uncovered: ${admission.message}`,
        }
      }
    }
  }
  return { allowed: true }
}

// Shared continuation guard aligned across `opencode_subagent`, `hivemind-bridge`,
// and ADR-016C: validates parent lineage, provider containment, and role
// transitions (permitting same-role and covered tightened-role continuations;
// refusing broadening and uncovered narrowing).
export const authorizeBridgeContinuation = (input: {
  readonly parentSessionID?: string
  readonly cwd?: string
  readonly targetAgentID: string
  readonly targetAgent?: BridgeContinuationAgentRow
  readonly targetKind?: "harness-or-self" | "agent"
  readonly targetProvider?: string
  readonly exactProvider?: string
  readonly hasModelOverride?: boolean
  readonly enforceExactAgentProvider?: boolean
  readonly continuation: BridgeContinuationReadInput | undefined
  readonly agents?: readonly BridgeContinuationAgentRow[]
  readonly activeHarnessProviderID?: string
  readonly activeInternalAgent?: string
  readonly bridgeMode: ResolvedBridgeMode | undefined
  readonly profiles?: readonly HarnessIdentitySlice[]
  readonly foreignCoverage?: NativeForeignCoverage
  readonly resolveForeignCoverage?: () => NativeForeignCoverage | undefined
  readonly platform?: string
  readonly childSessionPermissions?: readonly NativePermissionRule[]
  readonly requireRolePermissions?: boolean
}): BridgeContinuationVerdict => {
  if (input.continuation === undefined || input.continuation.kind === "unreadable") {
    return {
      allowed: false,
      reason: "continuation-identity-unreadable",
      ...(input.continuation === undefined ? {} : { detail: input.continuation.reason }),
    }
  }
  const read = input.continuation.identity
  if (input.parentSessionID === undefined || read.parentID !== input.parentSessionID) {
    return { allowed: false, reason: "continuation-lineage-mismatch" }
  }
  const profiles = mergedPolicyProfiles(input.profiles)
  const childAgentID = read.agent
  const childAgent = childAgentID === undefined ? undefined : input.agents?.find((row) => row.id === childAgentID)
  const childProvider = read.model?.providerID ?? resolveAgentProvider(childAgent, childAgentID, profiles)
  const sameProviderOnly = input.bridgeMode === "same-provider" || input.bridgeMode === "same-provider-auto"

  if (input.targetKind === "harness-or-self") {
    if (childAgentID !== input.targetAgentID) {
      return { allowed: false, reason: "continuation-agent-mismatch" }
    }
    if (read.model !== undefined) {
      if (input.exactProvider !== undefined && read.model.providerID !== input.exactProvider) {
        return { allowed: false, reason: "continuation-provider-mismatch", provider: read.model.providerID }
      }
      if (sameProviderOnly && input.activeHarnessProviderID !== undefined) {
        if (
          !isProviderAllowedByBridge({
            targetProviderID: read.model.providerID,
            activeHarnessProviderID: input.activeHarnessProviderID,
            bridgeMode: input.bridgeMode,
            profiles,
          })
        ) {
          return { allowed: false, reason: "continuation-provider-mismatch", provider: read.model.providerID }
        }
      }
      return { allowed: true }
    }
    if (childProvider !== undefined && input.exactProvider !== undefined && childProvider !== input.exactProvider) {
      return { allowed: false, reason: "continuation-provider-mismatch", provider: childProvider }
    }
    return { allowed: true }
  }

  const checkProviderBoundary = (): BridgeContinuationVerdict | undefined => {
    if (!sameProviderOnly || input.activeHarnessProviderID === undefined) return undefined
    if (childProvider !== undefined) {
      if (
        !isProviderAllowedByBridge({
          targetProviderID: childProvider,
          activeHarnessProviderID: input.activeHarnessProviderID,
          bridgeMode: input.bridgeMode,
          profiles,
        })
      ) {
        return { allowed: false, reason: "continuation-provider-mismatch", provider: childProvider }
      }
      return undefined
    }
    if (childAgentID === undefined || (childAgent === undefined && childAgentID !== input.activeInternalAgent)) {
      return { allowed: false, reason: "continuation-provider-mismatch" }
    }
    return undefined
  }

  const mergedSessionPermissions =
    read.permissions === undefined && input.childSessionPermissions === undefined
      ? undefined
      : [...(read.permissions ?? []), ...(input.childSessionPermissions ?? [])]

  if (childAgentID === input.targetAgentID) {
    if (input.enforceExactAgentProvider === true && !input.hasModelOverride && input.exactProvider !== undefined) {
      if (read.model !== undefined) {
        if (read.model.providerID !== input.exactProvider) {
          return { allowed: false, reason: "continuation-provider-mismatch", provider: read.model.providerID }
        }
      } else if (childProvider !== undefined) {
        if (childProvider !== input.exactProvider) {
          return { allowed: false, reason: "continuation-provider-mismatch", provider: childProvider }
        }
      } else if (childAgent === undefined && childAgentID !== input.activeInternalAgent) {
        return { allowed: false, reason: "continuation-provider-mismatch" }
      }
    } else {
      const boundaryFailure = checkProviderBoundary()
      if (boundaryFailure !== undefined) return boundaryFailure
    }
    if (mergedSessionPermissions === undefined) {
      return { allowed: true }
    }
    return evaluateContinuationRoleTransition({
      fromAgent: childAgent,
      toAgent: input.targetAgent,
      fromAgentID: childAgentID,
      toAgentID: input.targetAgentID,
      childSessionPermissions: mergedSessionPermissions,
      ...(input.requireRolePermissions === undefined ? {} : { requireRolePermissions: input.requireRolePermissions }),
      targetProvider: input.targetProvider ?? input.exactProvider,
      profiles,
      cwd: input.cwd ?? ".",
      ...(input.foreignCoverage === undefined ? {} : { foreignCoverage: input.foreignCoverage }),
      ...(input.resolveForeignCoverage === undefined ? {} : { resolveForeignCoverage: input.resolveForeignCoverage }),
      ...(input.platform === undefined ? {} : { platform: input.platform }),
    })
  }

  const boundaryFailure = checkProviderBoundary()
  if (boundaryFailure !== undefined) return boundaryFailure

  return evaluateContinuationRoleTransition({
    fromAgent: childAgent,
    toAgent: input.targetAgent,
    fromAgentID: childAgentID,
    toAgentID: input.targetAgentID,
    ...(mergedSessionPermissions === undefined ? {} : { childSessionPermissions: mergedSessionPermissions }),
    ...(input.requireRolePermissions === undefined ? {} : { requireRolePermissions: input.requireRolePermissions }),
    targetProvider: input.targetProvider ?? input.exactProvider,
    profiles,
    cwd: input.cwd ?? ".",
    ...(input.foreignCoverage === undefined ? {} : { foreignCoverage: input.foreignCoverage }),
    ...(input.resolveForeignCoverage === undefined ? {} : { resolveForeignCoverage: input.resolveForeignCoverage }),
    ...(input.platform === undefined ? {} : { platform: input.platform }),
  })
}

// ADR-15B/15C: one same-provider eligibility rule shared by the bridge request
// translator, the auto-grant minter, and the host catalog shadowing report, so a
// custom agent on another foreign harness can never slip through one of them.
// `subagent-port.ts` reaches `authorizeBridgeAgent` directly, so this rule also
// always folds the built-in foreign harnesses into any supplied `profiles`:
// an empty or partial catalog list can never erase them.
export const isSameProviderBridgeAgent = (input: {
  readonly agent: BridgeCatalogAgentCandidate
  readonly activeHarnessProviderID: string
  readonly activeInternalAgent: string
  readonly profiles?: readonly HarnessIdentitySlice[]
}): boolean => {
  const { agent, activeHarnessProviderID, activeInternalAgent, profiles } = input
  const mergedProfiles: readonly HarnessIdentitySlice[] =
    profiles === undefined || profiles.length === 0 ? DEFAULT_FOREIGN_HARNESSES : [...profiles, ...DEFAULT_FOREIGN_HARNESSES]
  const agentOwner = foreignHarnessOwnerOfAgent(agent.id, mergedProfiles)
  const authorization = authorizeBridgeAgent({
    agentId: agent.id,
    target: {
      id: agent.id,
      ...(agent.mode === undefined ? {} : { mode: agent.mode }),
      ...(agent.hidden === undefined ? {} : { hidden: agent.hidden }),
      ...(agent.providerID === undefined && agentOwner === undefined ? {} : { providerID: agent.providerID ?? agentOwner }),
    },
    activeHarnessProviderID,
    activeInternalAgent,
    bridgeMode: "same-provider",
    profiles: mergedProfiles,
  })
  if (!authorization.allowed) return false
  const modelProviderID = agent.model?.providerID
  if (modelProviderID === undefined) return true
  return isProviderAllowedByBridge({
    targetProviderID: modelProviderID,
    activeHarnessProviderID,
    bridgeMode: "same-provider",
    profiles: mergedProfiles,
  })
}
