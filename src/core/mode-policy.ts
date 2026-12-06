import { pathFor } from "../cross-os-platform"
import { scopeRuleEffect, type NativeScopePolicy } from "./permission-coverage"

const VENDOR_PLAN_MODE_CHANNEL_ID = "vendor-plan-mode"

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
  readonly permissionMediationAvailable: boolean
  readonly availableModeIds?: readonly string[]
}): VendorPlanModeStageVerdict => {
  const planMode =
    typeof input.planMode === "string" && input.planMode.trim() !== ""
      ? input.planMode.trim()
      : undefined
  if (planMode === undefined) {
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
    if (!input.availableModeIds.includes(planMode)) {
      return {
        kind: "refused",
        reason: "plan-mode-unadvertised",
        detail:
          `${input.harness} live session availableModes [${input.availableModeIds.join(", ") || "none"}] ` +
          `omits declared planMode "${planMode}"`,
      }
    }
    return { kind: "admitted", planMode, stage: "stage-2-verified" }
  }
  return { kind: "admitted", planMode, stage: "stage-1-pending-live" }
}

export const withVendorPlanModeCoverage = (
  coverage: PlanModeCoverage | undefined,
  input: {
    readonly harness: string
    readonly planMode?: string
    readonly permissionMediationAvailable: boolean
    readonly availableModeIds?: readonly string[]
  },
): PlanModeCoverage | undefined => {
  const verdict = evaluateVendorPlanModeStage(input)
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
