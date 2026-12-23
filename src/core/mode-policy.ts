import { pathFor } from "../cross-os-platform"
import { modesMatch, type HarnessPermissionMetadata } from "./harness-permission-config"
import { scopeRuleEffect, type ClassRestrictionFlags, type NativeScopePolicy } from "./permission-coverage"
import { classesRequiringAskMediation } from "./permission-narrowing"

export { ACP_SESSION_MODE_URI_PREFIX, modesMatch } from "./harness-permission-config"

const VENDOR_PLAN_MODE_CHANNEL_ID = "vendor-plan-mode"

export const modeCandidateList = (
  primary: string | undefined,
  candidates?: readonly string[],
): readonly string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of [...(candidates ?? []), ...(primary === undefined ? [] : [primary])]) {
    const trimmed = raw.trim()
    if (trimmed === "" || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export const resolveAdvertisedMode = (
  advertisedModes: readonly string[],
  candidates: string | readonly string[] | undefined,
): string | undefined => {
  if (candidates === undefined) return undefined
  const list = typeof candidates === "string" ? modeCandidateList(candidates) : modeCandidateList(undefined, candidates)
  for (const candidate of list) {
    const exact = advertisedModes.find((mode) => mode.trim() === candidate)
    if (exact !== undefined) return exact
    const slugMatch = advertisedModes.find((mode) => modesMatch(mode, candidate))
    if (slugMatch !== undefined) return slugMatch
  }
  return undefined
}

export const isModeMatching = (
  modeId: string | undefined,
  candidates: string | readonly string[] | undefined,
): boolean => modeId !== undefined && resolveAdvertisedMode([modeId], candidates) !== undefined

export interface PlanModeCoverageChannel {
  readonly id: string
  readonly actions: readonly string[]
  readonly evidence: string
  readonly askMediation?: "host-owned"
}

export interface PlanModeCoverage {
  readonly channels: readonly PlanModeCoverageChannel[]
  readonly notes?: readonly string[]
}

export type ModePolicyScope =
  | { readonly kind: "resolved"; readonly agent: string }
  | { readonly kind: "unestablished" }
  | { readonly kind: "unknown"; readonly agent: string; readonly reason: string }

export type PrimaryAgentModeTransition =
  | { readonly kind: "same-role" }
  | { readonly kind: "build-to-plan" }
  | { readonly kind: "plan-to-build" }

export type ModeAgentPairTransition = "same" | "execute-to-plan" | "plan-to-execute"

export const isPrimaryExecuteAgent = (
  agent: string,
  primaryAgents?: ReadonlySet<string>,
): boolean => {
  const trimmed = agent.trim()
  if (trimmed === "" || trimmed === "plan") return false
  return primaryAgents === undefined ? true : primaryAgents.has(trimmed)
}

export const classifyModeAgentPair = (
  fromAgent: string,
  toAgent: string,
  primaryAgents?: ReadonlySet<string>,
): ModeAgentPairTransition => {
  const from = fromAgent.trim()
  const to = toAgent.trim()
  if (from === "" || to === "") return "same"
  if (from === "plan" && isPrimaryExecuteAgent(to, primaryAgents)) return "plan-to-execute"
  if (isPrimaryExecuteAgent(from, primaryAgents) && to === "plan") return "execute-to-plan"
  return "same"
}

export const classifyPrimaryAgentTransition = (
  frozen: NativeScopePolicy | undefined,
  scope: ModePolicyScope,
  primaryAgents?: ReadonlySet<string>,
): PrimaryAgentModeTransition => {
  if (frozen?.posture !== "resolved" || scope.kind !== "resolved") return { kind: "same-role" }
  const pair = classifyModeAgentPair(frozen.agent, scope.agent, primaryAgents)
  if (pair === "execute-to-plan") return { kind: "build-to-plan" }
  if (pair === "plan-to-execute") return { kind: "plan-to-build" }
  return { kind: "same-role" }
}

export const isPrimaryAgentModeSwitch = (
  frozen: NativeScopePolicy | undefined,
  scope: ModePolicyScope,
  primaryAgents?: ReadonlySet<string>,
): boolean => classifyPrimaryAgentTransition(frozen, scope, primaryAgents).kind !== "same-role"

export const isPlanAgentScope = (
  scope:
    | ModePolicyScope
    | { readonly posture: "resolved"; readonly agent: string }
    | { readonly posture: "unestablished" }
    | undefined,
): boolean => {
  if (scope === undefined) return false
  if ("kind" in scope) return scope.kind === "resolved" && scope.agent === "plan"
  return scope.posture === "resolved" && scope.agent === "plan"
}

export const isPrimaryModeAgent = (
  scope:
    | ModePolicyScope
    | { readonly posture: "resolved"; readonly agent: string }
    | { readonly posture: "unestablished" }
    | undefined,
  primaryAgents?: ReadonlySet<string>,
): boolean => {
  if (scope === undefined) return false
  const agent =
    "kind" in scope
      ? (scope.kind === "resolved" ? scope.agent : undefined)
      : (scope.posture === "resolved" ? scope.agent : undefined)
  if (agent === undefined) return false
  return agent.trim() === "plan" || isPrimaryExecuteAgent(agent, primaryAgents)
}

export type VendorPlanModeStageVerdict =
  | {
    readonly kind: "admitted"
    readonly planMode: string
    readonly stage: "stage-1-pending-live" | "stage-2-verified"
  }
  | {
    readonly kind: "refused"
    readonly reason:
      | "plan-mode-undeclared"
      | "plan-permission-mediation-unavailable"
      | "plan-mode-unadvertised"
    readonly detail: string
  }

export const evaluateVendorPlanModeStage = (input: {
  readonly harness: string
  readonly planMode?: string
  readonly planModes?: readonly string[]
  readonly permissionMediationAvailable: boolean
  readonly availableModeIds?: readonly string[]
}): VendorPlanModeStageVerdict => {
  const candidates = modeCandidateList(input.planMode, input.planModes)
  const primaryPlanMode = candidates[0]
  if (primaryPlanMode === undefined) {
    return {
      kind: "refused",
      reason: "plan-mode-undeclared",
      detail: `${input.harness} declares no vendor planMode on its profile — cannot admit plan mode`,
    }
  }
  if (!input.permissionMediationAvailable) {
    return {
      kind: "refused",
      reason: "plan-permission-mediation-unavailable",
      detail:
        `${input.harness} plan mode requires session/request_permission mediation — ` +
        `no host permission bridge is wired`,
    }
  }
  if (input.availableModeIds !== undefined) {
    const matched = resolveAdvertisedMode(input.availableModeIds, candidates)
    if (matched === undefined) {
      return {
        kind: "refused",
        reason: "plan-mode-unadvertised",
        detail:
          `${input.harness} live session availableModes [${input.availableModeIds.join(", ") || "none"}] ` +
          `omits declared planMode "${primaryPlanMode}"`,
      }
    }
    return { kind: "admitted", planMode: matched, stage: "stage-2-verified" }
  }
  return { kind: "admitted", planMode: primaryPlanMode, stage: "stage-1-pending-live" }
}

export type PermissionModeSelection =
  | {
    readonly kind: "refuse"
    readonly reason:
      | "devin-acp-lacks-edit-asking-mode"
      | "edit-ask-without-asking-mode"
      | "plan-mode-undeclared"
      | "plan-permission-mediation-unavailable"
      | "plan-mode-unadvertised"
    readonly detail?: string
    readonly offending: readonly string[]
  }
  | {
    readonly kind: "plan"
    readonly mode: string
    readonly modeCandidates: readonly string[]
    readonly regime: "plan"
    readonly planVerdict: Extract<VendorPlanModeStageVerdict, { readonly kind: "admitted" }>
  }
  | {
    readonly kind: "asking"
    readonly mode: string
    readonly modeCandidates: readonly string[]
    readonly regime: "asking"
    readonly permissionsFacet?: { readonly id: string; readonly value: string }
  }
  | {
    readonly kind: "read-only-mode"
    readonly mode: string
    readonly modeCandidates: readonly string[]
    readonly regime: "delegated"
    readonly coveredDenyClasses: readonly string[]
    readonly requiresLiveModeVerification: true
  }
  | {
    readonly kind: "delegated"
    readonly mode: string
    readonly modeCandidates: readonly string[]
    readonly regime: "delegated"
  }

export type AdmittedPermissionModeSelection = Exclude<PermissionModeSelection, { readonly kind: "refuse" }>

export interface PermissionModeSelectionInput {
  readonly harness: string
  readonly metadata: HarnessPermissionMetadata | undefined
  readonly delegatedMode: string
  readonly delegatedModes?: readonly string[]
  readonly planMode?: string
  readonly planModes?: readonly string[]
  readonly intent:
    | { readonly posture: "resolved"; readonly agent: string }
    | { readonly posture: "unestablished" }
    | { readonly posture: "unknown"; readonly agent: string }
  readonly admittedRestrictions: ReadonlyMap<string, ClassRestrictionFlags>
  readonly explicitRestrictions: ReadonlyMap<string, ClassRestrictionFlags>
  readonly editRule: "allow" | "ask" | "deny"
  readonly permissionMediationAvailable: boolean
  readonly planCapacityAvailable: boolean
  readonly bridgeSubagentCovered?: boolean
  readonly availableModeIds?: readonly string[]
}

export const selectPermissionMode = (input: PermissionModeSelectionInput): PermissionModeSelection => {
  const nominalDelegated = input.metadata?.delegatedMode ?? input.delegatedMode
  const delegatedCandidates = modeCandidateList(nominalDelegated, input.metadata?.delegatedModes ?? input.delegatedModes)
  const delegated = (): PermissionModeSelection => ({
    kind: "delegated",
    mode: nominalDelegated,
    modeCandidates: delegatedCandidates,
    regime: "delegated",
  })
  if (input.intent.posture === "unknown") return delegated()

  const uncoveredByHostBridge = (classes: readonly string[]): readonly string[] =>
    input.bridgeSubagentCovered === true ? classes.filter((cls) => cls !== "subagent") : classes
  const admittedAsks = uncoveredByHostBridge(classesRequiringAskMediation(input.admittedRestrictions))
  // The admission floor can hide narrower approvals that a non-mediating peer cannot honor.
  const effectiveAsks =
    input.metadata?.askingPosture.kind === "none" && input.intent.posture === "resolved"
      ? [...new Set([...admittedAsks, ...uncoveredByHostBridge(classesRequiringAskMediation(input.explicitRestrictions))])]
      : admittedAsks
  const offending = [...new Set([...(input.editRule === "ask" ? ["edit"] : []), ...effectiveAsks])]

  if (input.metadata?.askingPosture.kind === "none" && (input.editRule === "ask" || effectiveAsks.length > 0)) {
    return { kind: "refuse", reason: input.metadata.askingPosture.reason, offending }
  }

  if (input.intent.posture === "resolved" && input.intent.agent === "plan") {
    const planMode = input.metadata?.planMode ?? input.planMode
    const planModes = input.metadata?.planModes ?? input.planModes
    const planVerdict = evaluateVendorPlanModeStage({
      harness: input.harness,
      ...(planMode === undefined ? {} : { planMode }),
      ...(planModes === undefined ? {} : { planModes }),
      permissionMediationAvailable: input.planCapacityAvailable,
      ...(input.availableModeIds === undefined ? {} : { availableModeIds: input.availableModeIds }),
    })
    if (planVerdict.kind === "refused") {
      return { kind: "refuse", reason: planVerdict.reason, detail: planVerdict.detail, offending: ["edit"] }
    }
    return {
      kind: "plan",
      mode: planVerdict.planMode,
      modeCandidates: modeCandidateList(planMode, planModes),
      regime: "plan",
      planVerdict,
    }
  }

  if (input.metadata?.askingPosture.kind === "none") {
    const qa = input.metadata.askingPosture.readOnlyQa
    const qaEligible =
      input.intent.posture === "resolved" &&
      qa !== undefined &&
      qa.modes.length > 0 &&
      qa.coveredDenyClasses.length > 0 &&
      effectiveAsks.length === 0 &&
      qa.coveredDenyClasses.every((cls) => {
        const flags = input.admittedRestrictions.get(cls)
        if (flags?.hasDeny !== true || flags.hasAsk) return false
        return cls !== "edit" || input.editRule === "deny"
      })
    if (qaEligible) {
      const mode =
        (input.availableModeIds === undefined ? undefined : resolveAdvertisedMode(input.availableModeIds, qa.modes)) ??
        qa.modes[0]!
      return {
        kind: "read-only-mode",
        mode,
        modeCandidates: qa.modes,
        regime: "delegated",
        coveredDenyClasses: qa.coveredDenyClasses,
        requiresLiveModeVerification: qa.requiresLiveModeVerification,
      }
    }
    return delegated()
  }

  const needsAnyAsk = input.permissionMediationAvailable && effectiveAsks.length > 0
  const needsEditAsk = input.editRule === "ask"
  if (!needsAnyAsk && !needsEditAsk) return delegated()

  if (input.metadata !== undefined) {
    switch (input.metadata.askingPosture.kind) {
      case "permissions-facet":
        return {
          kind: "asking",
          mode: nominalDelegated,
          modeCandidates: delegatedCandidates,
          regime: "asking",
          permissionsFacet: {
            id: input.metadata.askingPosture.facet.id,
            value: input.metadata.askingPosture.facet.askingValue,
          },
        }
      case "mode": {
        const askingNominal = input.metadata.askingPosture.askingMode ?? input.metadata.askingPosture.askingModes[0]
        if (askingNominal !== undefined) {
          return {
            kind: "asking",
            mode: askingNominal,
            modeCandidates: modeCandidateList(askingNominal, input.metadata.askingPosture.askingModes),
            regime: "asking",
          }
        }
        break
      }
      case "default-interactive":
        return { kind: "asking", mode: nominalDelegated, modeCandidates: delegatedCandidates, regime: "asking" }
    }
  }
  if (needsEditAsk) return { kind: "refuse", reason: "edit-ask-without-asking-mode", offending }
  return delegated()
}

export const withVendorPlanModeCoverage = (
  coverage: PlanModeCoverage | undefined,
  input:
    | { readonly harness: string; readonly verdict: VendorPlanModeStageVerdict }
    | {
        readonly harness: string
        readonly planMode?: string
        readonly planModes?: readonly string[]
        readonly permissionMediationAvailable: boolean
        readonly availableModeIds?: readonly string[]
      },
): PlanModeCoverage | undefined => {
  const verdict = "verdict" in input ? input.verdict : evaluateVendorPlanModeStage(input)
  if (verdict.kind !== "admitted") return coverage
  const evidence =
    verdict.stage === "stage-2-verified"
      ? `${input.harness} verified live planMode "${verdict.planMode}" in availableModes paired with session/request_permission mediation`
      : `${input.harness} declared planMode "${verdict.planMode}" paired with session/request_permission mediation (pending live availableModes proof)`
  return {
    channels: [
      ...(coverage?.channels ?? []),
      {
        id: VENDOR_PLAN_MODE_CHANNEL_ID,
        actions: ["edit"],
        askMediation: "host-owned",
        evidence,
      },
    ],
    ...(coverage?.notes === undefined ? {} : { notes: coverage.notes }),
  }
}

export const planModeWriteAuthorized = (
  policy: NativeScopePolicy | undefined,
  homeDir: string,
  platform?: string,
): boolean => {
  if (policy?.posture !== "resolved" || policy.agent !== "plan") return false
  const p = pathFor(platform)
  const probePath = p.join(homeDir, ".opencode", "plan", "plan.md").replaceAll("\\", "/")
  return scopeRuleEffect(policy.rules, "edit", probePath, platform) === "allow"
}
