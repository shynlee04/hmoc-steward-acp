import type { ArtifactIdentity } from "../cross-os-platform"
import { catalogBinaryStampEqual, type CatalogBinaryStamp } from "./catalog-evidence"
import {
  evaluateAskingCoverageSupport,
  foreignToolKindHostAction,
  harnessPermissionMetadataFor,
  NATIVE_NON_SPLIT_KINDS,
} from "./harness-permission-config"
import { isPrimaryAgentModeSwitch } from "./mode-policy"
import {
  admittedClassRestrictionFlags,
  assertNever,
  scopeRuleEffect,
  type ClassRestrictionFlags,
  type ForeignPermissionFloor,
  type NativePermissionRule,
  type NativeRestrictionKind,
  type NativeScopePolicy,
} from "./permission-coverage"
import {
  coveredChannelIds,
  describeScopeCoverage,
  evaluateFrozenContinuationScope,
  uncoveredRestrictions,
  type NativeForeignCoverage,
  type NativeForeignCoverageChannel,
} from "./permission-narrowing"

export { wildcardMatch as scopeWildcardMatch } from "../host-wildcard-match.mjs"
export {
  evaluateAskingCoverageSupport,
  foreignToolKindHostAction,
  HARNESS_PERMISSION_METADATA,
  harnessPermissionMetadataFor,
  INTERACTIVE_ASK_CLASSES,
  isRejectedAskingMode,
  isStockDefaultHostEnvRule,
  NATIVE_NON_SPLIT_KINDS,
  STOCK_DEFAULT_HOST_ENV_TRIPLET,
  stripStockDefaultHostEnvRules,
  type AskingCoverageSupportVerdict,
  type HarnessAskingPosture,
  type HarnessPermissionMetadata,
  type HarnessPermissionsFacetConfig,
} from "./harness-permission-config"
export {
  extractPatchPaths,
  normalizeForeignPermissionCall,
  validateAndNormalizePathOperand,
  type ForeignPermissionCallInput,
  type ForeignPermissionSpellings,
  type NormalizedExternalPath,
  type NormalizedForeignPermissionCall,
  type PermissionRefusalReason,
  type ValidatedPathOperand,
} from "./permission-action"
export {
  admittedClassRestrictionFlags,
  assertNever,
  decideForeignPermission,
  decideProtectedAnchor,
  effectiveEditRule,
  effectiveIntentRestrictions,
  explicitClassRestrictionFlags,
  explicitRestrictedActionClasses,
  foreignPermissionFloor,
  hasExplicitNarrowProtectedAnchorAllow,
  PROTECTED_PERMISSION_ANCHORS,
  restrictedActionClasses,
  restrictedClassFlags,
  scopeRuleEffect,
} from "./permission-coverage"
export {
  classesRequiringAskMediation,
  classifyScopeRoleTransition,
  coveredChannelIds,
  narrowChildSessionPermissions,
  uncoveredRestrictions,
  type NativeForeignCoverage,
  type NativeForeignCoverageChannel,
  type PlainPermissionRule,
} from "./permission-narrowing"
export type {
  ClassRestrictionFlags,
  EffectiveEditRule,
  ForeignPermissionDecision,
  ForeignPermissionFloor,
  ForeignPermissionReason,
  NativePermissionRule,
  NativePermissionRuleProvenance,
  NativeRestrictionKind,
  NativeScopePolicy,
} from "./permission-coverage"

export interface HarnessOwnedPolicyEvidence {
  readonly harness: string
  readonly acpBinary: ArtifactIdentity
  readonly evidence: string
}

// The pin identifies the artifact first bound to the trajectory and is never
// retrofitted to a historical binding. The alias preserves JSON assignability.
export type HarnessPolicyPin = {
  readonly harness: string
  readonly acpBinary: ArtifactIdentity
  readonly version?: string
  readonly upgradedFrom?: { readonly sha256: string; readonly version?: string; readonly upgradedAt: string }
}

export type HarnessPolicyAdmission =
  | { readonly kind: "harness-owned" }
  | { readonly kind: "legacy" }
  | {
    readonly kind: "refuse"
    readonly reason: "artifact-identity-drift" | "restriction-unenforceable"
    readonly message: string
  }

const sameMeasuredArtifact = (measured: ArtifactIdentity, engineStamp: CatalogBinaryStamp | undefined): boolean =>
  engineStamp?.identity !== undefined && catalogBinaryStampEqual(
    { path: engineStamp.path, version: engineStamp.version, identity: measured },
    engineStamp,
  )

export const harnessPolicyArtifactRefusal = (
  harness: string,
  pin: HarnessPolicyPin | undefined,
  engineStamp: CatalogBinaryStamp | undefined,
): Extract<HarnessPolicyAdmission, { kind: "refuse" }> | undefined =>
  pin === undefined || (pin.harness === harness && sameMeasuredArtifact(pin.acpBinary, engineStamp))
    ? undefined
    : {
      kind: "refuse",
      reason: "artifact-identity-drift",
      message: `native delegation: the foreign trajectory was first bound to a different ${harness} artifact than the serving executable — ` +
        `refusing to load, write a mode or prompt the same foreign session under changed bytes`,
    }

export const harnessPolicyAdmission = (input: {
  readonly harness: string
  readonly evidence: HarnessOwnedPolicyEvidence | undefined
  readonly engineStamp: CatalogBinaryStamp | undefined
  readonly target: { readonly kind: "new" } | { readonly kind: "binding"; readonly pin: HarnessPolicyPin | undefined }
  readonly explicitRestrictions: ReadonlyMap<string, NativeRestrictionKind | ClassRestrictionFlags>
  readonly admittedRestrictions: ReadonlyMap<string, NativeRestrictionKind | ClassRestrictionFlags>
}): HarnessPolicyAdmission => {
  const { harness, evidence, engineStamp, target } = input
  const measured = evidence !== undefined && evidence.evidence.trim() !== "" && evidence.harness === harness
    ? evidence.acpBinary
    : undefined
  const qualifiedArtifact = measured !== undefined && sameMeasuredArtifact(measured, engineStamp)
  if (target.kind === "binding") {
    if (target.pin === undefined) return { kind: "legacy" }
    const refused = harnessPolicyArtifactRefusal(harness, target.pin, engineStamp)
    if (refused !== undefined) return refused
  }
  // A matching pin identifies the serving artifact; qualification still requires evidence.
  if (!qualifiedArtifact) return { kind: "legacy" }
  const unenforceable = [...input.explicitRestrictions.keys()]
    .filter((klass) => !input.admittedRestrictions.has(klass))
  if (unenforceable.length > 0) {
    return {
      kind: "refuse",
      reason: "restriction-unenforceable",
      message:
        `native delegation: explicit restriction [${unenforceable.join(", ")}] has no supported pre-action enforcement boundary on ${harness} — ` +
        `refused before any foreign work; neither the vendor-owned policy nor a permission-mode write is treated as enforcing it`,
    }
  }
  if (input.explicitRestrictions.size > 0 || input.admittedRestrictions.size > 0) return { kind: "legacy" }
  return { kind: "harness-owned" }
}

export type NativeRoleScope =
  | {
    readonly kind: "resolved"
    readonly agent: string
    readonly rules: readonly NativePermissionRule[]
    readonly complete?: boolean
  }
  | { readonly kind: "unestablished" }
  | { readonly kind: "unknown"; readonly agent: string; readonly reason: string }

export type NativeSessionParentage =
  | { readonly kind: "child"; readonly parentID: string }
  | { readonly kind: "root" }
  | { readonly kind: "unknown"; readonly reason: string }

export type NativeForeignEffectVerdict = {
  readonly kind: "allow" | "deny"
  readonly reason?: string
}

// The host appends this untagged signature after operator configuration.
// Only the exact trailing signature is availability; a rule's action alone proves nothing.
const HOST_BROWSER_AVAILABILITY_SUFFIXES: readonly (readonly NativePermissionRule[])[] = [
  [
    { action: "browser", resource: "*", effect: "deny" },
    { action: "skill", resource: "browser", effect: "deny" },
  ],
  [{ action: "browser", resource: "*", effect: "deny" }],
]

const hostBrowserAvailabilitySuffixLength = (agentRules: readonly NativePermissionRule[]): number => {
  for (const signature of HOST_BROWSER_AVAILABILITY_SUFFIXES) {
    if (agentRules.length < signature.length) continue
    const start = agentRules.length - signature.length
    const matches = signature.every((marker, offset) => {
      const rule = agentRules[start + offset]
      return rule !== undefined &&
        rule.provenance === undefined &&
        rule.action === marker.action &&
        rule.resource === marker.resource &&
        rule.effect === marker.effect
    })
    if (matches) return signature.length
  }
  return 0
}

export const mergeEffectivePermissionRules = (
  agentRules: readonly NativePermissionRule[],
  sessionRules?: readonly NativePermissionRule[],
  options?: { readonly tagTrailingHostBrowserAvailabilityDeny?: boolean },
): readonly NativePermissionRule[] => {
  const tagTrailing = options?.tagTrailingHostBrowserAvailabilityDeny ?? true
  const availabilityLength = tagTrailing ? hostBrowserAvailabilitySuffixLength(agentRules) : 0
  const firstAvailabilityIndex = agentRules.length - availabilityLength
  const taggedAgent = agentRules.map((rule, index): NativePermissionRule => {
    if (rule.provenance !== undefined) return rule
    return {
      ...rule,
      provenance: index >= firstAvailabilityIndex ? "host-availability" : "role-or-operator",
    }
  })
  const taggedSession = (sessionRules ?? []).map((rule): NativePermissionRule =>
    rule.provenance === undefined ? { ...rule, provenance: "session" } : rule)
  return [...taggedAgent, ...taggedSession]
}

export type ForeignPermissionActionClass =
  | { readonly kind: "mcp"; readonly action: string; readonly resources: readonly string[]; readonly op: "other" }
  | { readonly kind: "url"; readonly action: "webfetch"; readonly resources: readonly string[]; readonly op: "other" }
  | { readonly kind: "tool"; readonly action: string; readonly op: "read" | "write" | "other" }

const DISALLOWED_WHITESPACE_OR_CTRL = /[\s\p{Cc}]/u
const DISALLOWED_MCP_TOKEN_CHARS = /[*?/\\\s\p{Cc}]/u

const validatedHttpUrl = (raw: string | undefined): string | undefined => {
  if (raw === undefined || raw === "" || DISALLOWED_WHITESPACE_OR_CTRL.test(raw)) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
    if (parsed.username !== "" || parsed.password !== "") return undefined
    return parsed.href
  } catch {
    return undefined
  }
}

const validatedMcpToken = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === "" || DISALLOWED_MCP_TOKEN_CHARS.test(trimmed)) return undefined
  return trimmed
}

export const classifyForeignPermissionAction = (input: {
  readonly kind: unknown
  readonly mcpServer?: string
  readonly mcpTool?: string
  readonly url?: string
  readonly pathOperandCount?: number
  readonly permissionPrefix: string
}): ForeignPermissionActionClass => {
  const normalizedKind = typeof input.kind === "string" && input.kind.length > 0 ? input.kind.toLowerCase() : undefined
  const isProtectedNativeKind = normalizedKind !== undefined && NATIVE_NON_SPLIT_KINDS.has(normalizedKind)
  const allowReadMcpSplit = normalizedKind === "read" && (input.pathOperandCount ?? 0) === 0
  if ((!isProtectedNativeKind || allowReadMcpSplit) && normalizedKind !== "fetch") {
    const server = validatedMcpToken(input.mcpServer)
    if (server !== undefined) {
      const tool = validatedMcpToken(input.mcpTool)
      if (input.mcpTool === undefined || tool !== undefined) {
        return {
          kind: "mcp",
          action: `${input.permissionPrefix}mcp`,
          resources: [tool !== undefined ? `${server}/${tool}` : server],
          op: "other",
        }
      }
    }
  }
  if (!isProtectedNativeKind) {
    const url = validatedHttpUrl(input.url)
    if (url !== undefined) {
      return { kind: "url", action: "webfetch", resources: [url], op: "other" }
    }
  }
  const action =
    normalizedKind === "fetch" && input.url !== undefined && /^file:/i.test(input.url.trim())
      ? `${input.permissionPrefix}other`
      : foreignToolKindHostAction(input.kind, input.permissionPrefix)
  const op = action === "read" ? "read" : action === "edit" ? "write" : "other"
  return { kind: "tool", action, op }
}

export const foreignEffectVerdict = (
  rules: readonly NativePermissionRule[],
  action: string,
  resource: string,
): NativeForeignEffectVerdict => {
  const effect = scopeRuleEffect(rules, action, resource)
  switch (effect) {
    case "deny":
      return { kind: "deny", reason: `frozen scope denies ${action} on ${resource}` }
    case "allow":
      return { kind: "allow" }
    case "ask":
      return {
        kind: "deny",
        reason:
          `frozen scope asks for ${action} on ${resource} — no host ask-mediation ` +
          `channel is wired for foreign effects, so the effect is refused`,
      }
    default:
      return assertNever(effect)
  }
}

export interface AskingModeCoverageInput {
  readonly harness: string
  readonly mode: string
  readonly actions?: readonly string[]
  readonly availableModeIds?: readonly string[]
  readonly permissionsFacet?: { readonly id: string; readonly value: string }
  readonly permissionMediationAvailable?: boolean
  readonly denyInterception?: boolean
}

// Only verified non-auto-approving, non-Q&A asking postures (or Copilot `allow_all: "off"`)
// contribute host-owned ask mediation coverage.
export const withAskingModeCoverage = (
  coverage: NativeForeignCoverage | undefined,
  asking: AskingModeCoverageInput | undefined,
): NativeForeignCoverage | undefined => {
  if (asking === undefined) return coverage
  const meta = harnessPermissionMetadataFor(asking.harness)
  const permissionsFacetValue =
    meta?.permissionsFacet !== undefined && asking.permissionsFacet?.id === meta.permissionsFacet.id
      ? asking.permissionsFacet.value
      : undefined
  const verdict = evaluateAskingCoverageSupport({
    harness: asking.harness,
    mode: asking.mode,
    permissionMediationAvailable: asking.permissionMediationAvailable ?? true,
    ...(asking.availableModeIds === undefined ? {} : { availableModeIds: asking.availableModeIds }),
    ...(permissionsFacetValue === undefined ? {} : { permissionsFacetValue }),
  })
  if (verdict.kind !== "supported") return coverage
  return {
    channels: [
      ...(coverage?.channels ?? []),
      {
        id: verdict.channelId,
        actions: asking.actions ?? ["edit"],
        askMediation: "host-owned",
        ...(asking.denyInterception === undefined ? {} : { denyInterception: asking.denyInterception }),
        evidence: verdict.evidence,
      },
    ],
    ...(coverage?.notes === undefined ? {} : { notes: coverage.notes }),
  }
}

export const BRIDGE_SUBAGENT_CHANNEL: NativeForeignCoverageChannel = {
  id: "hivemind-bridge",
  actions: ["subagent"],
  askMediation: "host-owned",
  evidence:
    "bridge grant gates every emitted call, which the host dispatches through builtin subagent; the native permission bridge owns ask/deny mediation and no vendor kind maps to this class",
}

// The option alone does not authorize coverage; the bridge must also have a durable grant.
export const withBridgeSubagentCoverage = (
  coverage: NativeForeignCoverage | undefined,
  authority: { readonly bridgeOptionEnabled: boolean; readonly grantEnabled: boolean },
): NativeForeignCoverage | undefined =>
  authority.bridgeOptionEnabled && authority.grantEnabled
    ? {
        channels: [...(coverage?.channels ?? []), BRIDGE_SUBAGENT_CHANNEL],
        ...(coverage?.notes === undefined ? {} : { notes: coverage.notes }),
      }
    : coverage

export type ScopeAdmissionVerdict =
  | {
    readonly kind: "admit"
    readonly policy: NativeScopePolicy
  }
  | {
    readonly kind: "rotate-for-tightened-role"
    readonly policy: NativeScopePolicy
    readonly newlyRestricted: readonly string[]
  }
  | {
    readonly kind: "refuse"
    readonly agent: string
    readonly reason: string
    readonly message: string
    readonly denied: readonly string[]
    readonly uncovered: readonly string[]
  }

export const decideScopeAdmission = (input: {
  readonly scope: NativeRoleScope
  readonly frozen: NativeScopePolicy | undefined
  readonly coverage: NativeForeignCoverage | undefined
  readonly delegatedMode: string
  readonly harness: string
  readonly floor: ForeignPermissionFloor
  readonly parentage?: "child" | "root" | "unknown"
}): ScopeAdmissionVerdict => {
  const { scope, frozen, coverage, delegatedMode, harness, floor, parentage } = input
  switch (scope.kind) {
    case "unknown":
      return {
        kind: "refuse",
        agent: scope.agent,
        reason: "role-intent-unknown",
        denied: [],
        uncovered: [],
        message:
          `native delegation: effective permission intent for role "${scope.agent}" is unknown (${scope.reason}) — ` +
          `refused fail-closed before any foreign work, ${delegatedMode} assertion or session/prompt`,
      }
    case "unestablished":
    case "resolved":
      break
    default:
      assertNever(scope)
  }
  const freshRestricted =
    scope.kind === "resolved"
      ? admittedClassRestrictionFlags(scope.rules, floor)
      : new Map<string, ClassRestrictionFlags>()
  const fresh: NativeScopePolicy =
    scope.kind === "resolved"
      ? {
        posture: "resolved",
        agent: scope.agent,
        rules: scope.rules,
        denied: [...freshRestricted.keys()],
        complete: scope.complete !== false,
      }
      : { posture: "unestablished", rules: [], denied: [], complete: false }
  const freshAgent = scope.kind === "resolved" ? scope.agent : "(unestablished)"
  if (frozen !== undefined && (parentage === "child" || !isPrimaryAgentModeSwitch(frozen, scope))) {
    return evaluateFrozenContinuationScope({
      frozen,
      fresh,
      freshAgent,
      freshRestricted,
      coverage,
      delegatedMode,
      harness,
      floor,
      ...(parentage === undefined ? {} : { parentage }),
    })
  }
  const uncovered = uncoveredRestrictions(freshRestricted, coverage)
  if (uncovered.length > 0) {
    return {
      kind: "refuse",
      agent: freshAgent,
      reason: "scoped-role-uncovered",
      denied: [...freshRestricted.keys()],
      uncovered,
      message:
        `native delegation: role "${freshAgent}" is narrower than the delegated mode "${delegatedMode}" on ${harness} — ` +
        `restricted action classes [${uncovered.join(", ")}] have no supported, evidenced pre-action enforcement ` +
        `boundary and are refused before any session/prompt or ${delegatedMode} assertion. ` +
        `Evidence gap: ${describeScopeCoverage(coverage)}`,
    }
  }
  const channels = coveredChannelIds(freshRestricted, coverage)
  return {
    kind: "admit",
    policy: { ...fresh, ...(channels.length === 0 ? {} : { coverage: channels }) },
  }
}
