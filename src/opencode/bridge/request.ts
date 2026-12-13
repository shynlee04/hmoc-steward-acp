import type { NativeForeignCoverage } from "../../core/permission-policy"
import { REGISTERED_PROFILES } from "../../harness-profile"
import {
  authorizeBridgeAgent,
  authorizeBridgeContinuation,
  isForeignHarnessProvider,
  isProviderAllowedByBridge,
  isSameProviderBridgeAgent,
} from "../subagent-policy"
import {
  parseBridgeDirective,
  targetAddress,
  type BridgeDelegateFields,
  type BridgeParse,
  type BridgeSurface,
  type BridgeTarget,
} from "./directive"
import { qualifyReaderRole } from "./reader-role"
import {
  BRIDGE_FOREIGN_TOOL,
  resolveGrant,
  type BridgeAdmission,
  type BridgeAgentRow,
  type BridgeCall,
  type BridgeCatalog,
  type BridgeContinuationRead,
  type BridgeGrant,
  type BridgeNonceIndex,
  type BridgeTargetRefusal,
} from "./request-grant"

export {
  BRIDGE_CALL_PREFIX,
  BRIDGE_FOREIGN_TOOL,
  isBridgeEmittedCallId,
  isBridgeGrantRefusal,
  isBridgeOwnedTool,
  mintBridgeCallId,
  readGrantRecord,
  resolveGrant,
} from "./request-grant"
export type {
  BridgeAdmission,
  BridgeAdmissionRefusal,
  BridgeAgentRow,
  BridgeCall,
  BridgeCatalog,
  BridgeContinuationIdentity,
  BridgeContinuationRead,
  BridgeGrant,
  BridgeGrantRecord,
  BridgeGrantRefusal,
  BridgeGrantScope,
  BridgeGrantVerdict,
  BridgeModelRow,
  BridgeNonceIndex,
  BridgePermissionRule,
  BridgeTargetRefusal,
  BridgeToolRow,
  ResolveGrantInput,
} from "./request-grant"
export { createBridgePending, planTurnEmit } from "./request-plan"
export type {
  BridgeCallState,
  BridgeEmit,
  BridgeFinishPart,
  BridgeNote,
  BridgePending,
  BridgePendingCall,
  BridgeTextPart,
  BridgeToolCallPart,
} from "./request-plan"

const grantAllows = (grant: BridgeGrant, address: string, target: BridgeTarget): boolean => {
  if (grant.allowedTargets.includes(address)) return true
  if (target.kind === "self" && grant.allowedTargets.includes("self")) return true
  if (target.kind === "harness" && grant.allowedTargets.includes(target.harness)) return true
  if (target.kind === "agent" && grant.allowedTargets.includes(`agent:${target.agent}`)) return true
  if (target.kind === "model") {
    const [carrier] = target.model.split("#")
    if (carrier !== undefined && carrier !== "" && grant.allowedTargets.includes(carrier)) return true
  }
  return false
}

const toolAdvertised = (catalog: BridgeCatalog, name: string): boolean =>
  catalog.tools.some((tool) => tool.name === name)

const agentTargetTool = (catalog: BridgeCatalog): string | undefined =>
  toolAdvertised(catalog, BRIDGE_FOREIGN_TOOL) ? BRIDGE_FOREIGN_TOOL : undefined

const agentConfiguredModel = (model: BridgeAgentRow["model"]): string | undefined =>
  model === undefined
    ? undefined
    : `${model.providerID}/${model.id}${model.variant === undefined ? "" : `#${model.variant}`}`

const providerPrefix = (model: string): string | undefined => {
  const slash = model.indexOf("/")
  if (slash <= 0 || slash === model.length - 1) return undefined
  const provider = model.slice(0, slash).trim()
  const modelID = model.slice(slash + 1).trim()
  return provider.length > 0 && modelID.length > 0 ? provider : undefined
}

export const translateDelegate = (input: {
  readonly cwd?: string
  readonly grant: BridgeGrant
  readonly catalog: BridgeCatalog
  readonly fields: BridgeDelegateFields
  readonly continuation?: BridgeContinuationRead
  readonly parentSessionID?: string
  readonly foreignCoverage?: NativeForeignCoverage
}): BridgeCall => {
  const { grant, catalog, fields } = input
  const address = targetAddress(fields.target)

  if (fields.sessionID !== undefined) {
    if (fields.reference === true || fields.target.kind === "model") {
      return { kind: "refused", reason: "continuation-target-invalid" }
    }
    // ADR-15C: a same-lineage continuation may override `agent` and/or `model`,
    // but the override must still be a usable carrier — a bare name on a harness
    // target is prefixed by that harness, while an explicit `provider/model`
    // must name both halves.
    const override = fields.target.kind === "self" ? undefined : fields.target.model
    if (override !== undefined) {
      const carrier = (override.split("#")[0] ?? "").trim()
      if (carrier === "" || (carrier.includes("/") && providerPrefix(carrier) === undefined)) {
        return { kind: "refused", reason: "continuation-model-override" }
      }
    }
  }

  const activeProfile =
    catalog.profiles.find((row) => row.id === grant.harness || row.provider === grant.harness) ??
    REGISTERED_PROFILES.find((row) => row.id === grant.harness || row.provider === grant.harness)
  const sameProviderProfile =
    grant.scope === "same-provider"
      ? catalog.profiles.find((row) => row.id === grant.harness || row.provider === grant.harness)
      : undefined
  const policyProfiles = catalog.profiles.length > 0 ? [...catalog.profiles, ...REGISTERED_PROFILES] : undefined
  const providerAllowedUnderSameProvider = (targetProviderID: string | undefined): boolean => {
    if (sameProviderProfile === undefined) return false
    return isProviderAllowedByBridge({
      targetProviderID,
      activeHarnessProviderID: sameProviderProfile.provider,
      bridgeMode: "same-provider",
      ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
    })
  }
  const sameProviderAgentAllowed = (agent: BridgeAgentRow): boolean =>
    sameProviderProfile !== undefined &&
    isSameProviderBridgeAgent({
      agent,
      activeHarnessProviderID: sameProviderProfile.provider,
      activeInternalAgent: sameProviderProfile.internalAgent,
      ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
    })

  if (fields.reference === true) {
    if (fields.target.kind !== "agent") return { kind: "refused", reason: "reader-target-invalid" }
    const target = fields.target
    if (!grantAllows(grant, address, target)) return { kind: "refused", reason: "target-outside-grant" }
    if (catalog.agents === undefined) return { kind: "refused", reason: "reader-unqualified", detail: "facts-missing" }
    const agent = catalog.agents.find((row) => row.id === target.agent)
    if (agent === undefined) return { kind: "refused", reason: "target-unknown" }
    if (grant.scope === "same-provider" && !sameProviderAgentAllowed(agent)) {
      return { kind: "refused", reason: "target-outside-grant" }
    }
    if (fields.target.model !== undefined) return { kind: "refused", reason: "reader-model-override" }
    const toolName = agentTargetTool(catalog)
    if (toolName === undefined) return { kind: "refused", reason: "tool-not-advertised" }
    const defect = qualifyReaderRole({ agent, catalog })
    if (defect !== "qualified") return { kind: "refused", reason: "reader-unqualified", detail: defect }
    const configuredModel = agentConfiguredModel(agent.model)
    return {
      kind: "call",
      toolName,
      input: {
        agent: agent.id,
        description: fields.description ?? `bridge ${fields.capability}`,
        prompt: fields.prompt,
        ...(configuredModel === undefined ? {} : { model: configuredModel }),
        ...(fields.background === undefined ? {} : { background: fields.background }),
      },
      provenance: { capability: fields.capability, target: address },
    }
  }

  if (!grantAllows(grant, address, fields.target)) return { kind: "refused", reason: "target-outside-grant" }

  if (fields.target.kind === "self" || fields.target.kind === "harness") {
    const requested = fields.target.kind === "self" ? grant.harness : fields.target.harness
    const profile = catalog.profiles.find((row) => row.id === requested || row.provider === requested)
    if (profile === undefined) return { kind: "refused", reason: "target-unknown" }
    if (
      grant.scope === "same-provider" &&
      (sameProviderProfile === undefined || profile.provider !== sameProviderProfile.provider)
    ) {
      return { kind: "refused", reason: "target-outside-grant" }
    }
    if (fields.target.kind === "harness" && fields.target.agent !== undefined && fields.target.agent !== profile.internalAgent) {
      return { kind: "refused", reason: "agent-not-on-harness" }
    }
    if (!toolAdvertised(catalog, BRIDGE_FOREIGN_TOOL)) return { kind: "refused", reason: "tool-not-advertised" }
    if (fields.sessionID !== undefined) {
      const cont = authorizeBridgeContinuation({
        parentSessionID: input.parentSessionID,
        cwd: input.cwd,
        targetAgentID: profile.internalAgent,
        targetKind: "harness-or-self",
        exactProvider: profile.provider,
        continuation: input.continuation,
        agents: catalog.agents,
        activeHarnessProviderID: sameProviderProfile?.provider ?? profile.provider,
        activeInternalAgent: sameProviderProfile?.internalAgent ?? profile.internalAgent,
        bridgeMode: grant.scope === "same-provider" ? "same-provider" : true,
        ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
        ...(catalog.platform === undefined ? {} : { platform: catalog.platform }),
      })
      if (!cont.allowed) {
        return {
          kind: "refused",
          reason: cont.reason,
          ...(cont.reason !== "continuation-identity-unreadable" && cont.detail !== undefined ? { detail: cont.detail } : {}),
        }
      }
    }
    const model = fields.target.kind === "harness" ? fields.target.model : grant.selection
    if (fields.target.kind === "self" && model === undefined && fields.sessionID === undefined) {
      return { kind: "refused", reason: "self-selection-unavailable" }
    }
    if (fields.target.kind === "harness" && model !== undefined) {
      const trimmedModel = model.trim()
      const hashParts = trimmedModel.split("#")
      const carrierPart = (hashParts[0] ?? "").trim()
      const variantPart = hashParts[1]
      if (
        trimmedModel === "" ||
        hashParts.length > 2 ||
        carrierPart === "" ||
        (variantPart !== undefined && variantPart.trim() === "")
      ) {
        return { kind: "refused", reason: "model-not-advertised" }
      }
      if (carrierPart.includes("/")) {
        const modelProvider = providerPrefix(carrierPart)
        if (modelProvider === undefined) {
          return { kind: "refused", reason: "model-not-advertised" }
        }
        if (modelProvider !== profile.provider && isForeignHarnessProvider(modelProvider, policyProfiles)) {
          return { kind: "refused", reason: "target-outside-grant" }
        }
      }
    }
    if (
      grant.scope === "same-provider" &&
      fields.target.kind === "harness" &&
      model !== undefined &&
      model.includes("/") &&
      !model.startsWith(`${profile.provider}/`)
    ) {
      return { kind: "refused", reason: "target-outside-grant" }
    }
    const routed =
      model === undefined || (fields.sessionID !== undefined && fields.target.kind === "self")
        ? undefined
        : model.includes("/") ? model : `${profile.provider}/${model}`
    return {
      kind: "call",
      toolName: BRIDGE_FOREIGN_TOOL,
      input: {
        agent: profile.internalAgent,
        ...(routed === undefined ? {} : { model: routed }),
        description: fields.description ?? `bridge ${fields.capability}`,
        prompt: fields.prompt,
        ...(fields.sessionID === undefined ? {} : { sessionID: fields.sessionID }),
        ...(fields.background === undefined ? {} : { background: fields.background }),
      },
      provenance: { capability: fields.capability, target: address },
    }
  }

  if (fields.target.kind === "agent") {
    const requestedAgent = fields.target.agent
    const agent = catalog.agents?.find((row) => row.id === requestedAgent)
    if (agent === undefined) return { kind: "refused", reason: "target-unknown" }
    const toolName = agentTargetTool(catalog)
    if (toolName === undefined) return { kind: "refused", reason: "tool-not-advertised" }
    const owningProfile = catalog.profiles.find((row) => row.internalAgent === agent.id)
    if (grant.scope === "same-provider" && !sameProviderAgentAllowed(agent)) {
      return { kind: "refused", reason: "target-outside-grant" }
    }
    const agentAuth = authorizeBridgeAgent({
      agentId: agent.id,
      target: {
        id: agent.id,
        ...(agent.mode === undefined ? {} : { mode: agent.mode }),
        ...(agent.hidden === undefined ? {} : { hidden: agent.hidden }),
        ...(agent.model?.providerID === undefined ? {} : { providerID: agent.model.providerID }),
      },
      activeHarnessProviderID: sameProviderProfile?.provider ?? activeProfile?.provider ?? grant.harness,
      activeInternalAgent: sameProviderProfile?.internalAgent ?? activeProfile?.internalAgent ?? "",
      bridgeMode: grant.scope === "same-provider" ? "same-provider" : true,
      ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
    })
    if (!agentAuth.allowed) {
      return { kind: "refused", reason: "target-outside-grant" }
    }
    const exactProvider = owningProfile?.provider ?? agent.model?.providerID
    const modelOverrideProvider =
      fields.target.model === undefined ? undefined : providerPrefix(fields.target.model.split("#")[0] ?? "")
    const targetProvider = modelOverrideProvider ?? exactProvider
    const parentProvider = activeProfile?.provider ?? grant.harness
    const scopedForeignCoverage = targetProvider === parentProvider ? input.foreignCoverage : undefined
    if (fields.sessionID !== undefined) {
      const cont = authorizeBridgeContinuation({
        parentSessionID: input.parentSessionID,
        cwd: input.cwd,
        targetAgentID: agent.id,
        targetAgent: agent,
        targetKind: "agent",
        ...(targetProvider === undefined ? {} : { targetProvider }),
        ...(exactProvider === undefined ? {} : { exactProvider }),
        hasModelOverride: fields.target.model !== undefined,
        enforceExactAgentProvider: true,
        continuation: input.continuation,
        agents: catalog.agents,
        ...(sameProviderProfile === undefined
          ? {}
          : {
              activeHarnessProviderID: sameProviderProfile.provider,
              activeInternalAgent: sameProviderProfile.internalAgent,
            }),
        bridgeMode: grant.scope === "same-provider" ? "same-provider" : true,
        ...(policyProfiles === undefined ? {} : { profiles: policyProfiles }),
        ...(scopedForeignCoverage === undefined ? {} : { foreignCoverage: scopedForeignCoverage }),
        ...(catalog.platform === undefined ? {} : { platform: catalog.platform }),
        ...(catalog.agents?.some((row) => row.permissions !== undefined) === true ? { requireRolePermissions: true } : {}),
      })
      if (!cont.allowed) {
        return {
          kind: "refused",
          reason: cont.reason,
          ...(cont.reason !== "continuation-identity-unreadable" && cont.detail !== undefined ? { detail: cont.detail } : {}),
        }
      }
    }
    const rawModel = fields.target.model
    let model = rawModel
    if (rawModel !== undefined) {
      const trimmedModel = rawModel.trim()
      const hashParts = trimmedModel.split("#")
      const carrier = (hashParts[0] ?? "").trim()
      const variant = hashParts[1]
      if (
        trimmedModel === "" ||
        hashParts.length > 2 ||
        carrier === "" ||
        providerPrefix(carrier) === undefined ||
        (variant !== undefined && variant.trim() === "")
      ) {
        return { kind: "refused", reason: "model-not-advertised" }
      }
      if (grant.scope === "same-provider") {
        const requestedProvider = providerPrefix(carrier)
        if (requestedProvider === undefined || !providerAllowedUnderSameProvider(requestedProvider)) {
          return { kind: "refused", reason: "target-outside-grant" }
        }
      }
      if (!catalog.models?.some((row) => row.enabled && `${row.providerID}/${row.id}` === carrier)) {
        return { kind: "refused", reason: "model-not-advertised" }
      }
      model = variant === undefined ? carrier : `${carrier}#${variant.trim()}`
    }
    return {
      kind: "call",
      toolName,
      input: {
        agent: agent.id,
        description: fields.description ?? `Delegated ${agent.id} task`,
        prompt: fields.prompt,
        ...(model === undefined ? {} : { model }),
        ...(fields.sessionID === undefined ? {} : { sessionID: fields.sessionID }),
        ...(fields.background === undefined ? {} : { background: fields.background }),
      },
      provenance: { capability: fields.capability, target: address },
    }
  }

  const modelParts = fields.target.model.trim().split("#")
  const [rawCarrier, rawVariant] = modelParts
  const carrier = (rawCarrier ?? "").trim()
  if (
    modelParts.length > 2 ||
    carrier === "" ||
    providerPrefix(carrier) === undefined ||
    (rawVariant !== undefined && rawVariant.trim() === "")
  ) {
    return { kind: "refused", reason: "model-not-advertised" }
  }
  const variant = rawVariant?.trim()
  if (grant.scope === "same-provider") {
    const requestedProvider = providerPrefix(carrier)
    if (requestedProvider === undefined || !providerAllowedUnderSameProvider(requestedProvider)) {
      return { kind: "refused", reason: "target-outside-grant" }
    }
  }
  const generalAgent = catalog.agents?.find((row) => row.id === "general")
  if (generalAgent !== undefined) {
    if (generalAgent.mode === "primary" || generalAgent.hidden === true) {
      return { kind: "refused", reason: "target-outside-grant" }
    }
    if (grant.scope === "same-provider" && !sameProviderAgentAllowed(generalAgent)) {
      return { kind: "refused", reason: "target-outside-grant" }
    }
  }
  if (!catalog.models?.some((row) => row.enabled && `${row.providerID}/${row.id}` === carrier)) {
    return { kind: "refused", reason: "model-not-advertised" }
  }
  if (!toolAdvertised(catalog, BRIDGE_FOREIGN_TOOL)) return { kind: "refused", reason: "tool-not-advertised" }
  return {
    kind: "call",
    toolName: BRIDGE_FOREIGN_TOOL,
    input: {
      agent: "general",
      description: fields.description ?? `bridge ${fields.capability}`,
      prompt: fields.prompt,
      model: variant === undefined ? carrier : `${carrier}#${variant}`,
      ...(fields.background === undefined ? {} : { background: fields.background }),
    },
    provenance: { capability: fields.capability, target: address },
  }
}

export const admit = (input: {
  readonly cwd?: string
  readonly text: string
  readonly surface: BridgeSurface
  readonly id: string
  readonly foreignSessionID: string
  readonly harness: string
  readonly record: unknown
  readonly index: BridgeNonceIndex
  readonly catalog: BridgeCatalog
  readonly now: number
  readonly continuation?: BridgeContinuationRead
  readonly foreignCoverage?: NativeForeignCoverage
}): BridgeAdmission => {
  const parsed: BridgeParse = parseBridgeDirective({ text: input.text, surface: input.surface })
  if (parsed.kind === "none") return { kind: "unparsed", reason: "no-directive" }
  if (parsed.kind === "unparsed") return parsed
  const directive = parsed.directive
  const grant = resolveGrant({
    id: input.id,
    foreignSessionID: input.foreignSessionID,
    harness: input.harness,
    record: input.record,
    nonce: directive.nonce,
    index: input.index,
    now: input.now,
  })
  if (grant.kind === "refused") return grant
  if (!grant.grant.capabilities.includes("delegate")) {
    return { kind: "refused", reason: "depth-exceeded" }
  }
  const call = translateDelegate({
    grant: grant.grant,
    catalog: input.catalog,
    fields: directive.fields,
    parentSessionID: input.id,
    cwd: input.cwd,
    ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
    ...(input.foreignCoverage === undefined ? {} : { foreignCoverage: input.foreignCoverage }),
  })
  return call.kind === "refused" ? call : { kind: "admitted", directive, call }
}
