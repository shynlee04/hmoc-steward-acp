import {
  isCoveredByRule,
  patternsMayOverlap,
  policyRestrictionFlags,
  tightenedScopeClasses,
  type ClassRestrictionFlags,
  type ForeignPermissionFloor,
  type NativePermissionRule,
  type NativeRestrictionKind,
  type NativeScopePolicy,
} from "./permission-coverage"

export type PlainPermissionRule = {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

export interface NativeForeignCoverageChannel {
  readonly id: string
  readonly actions: readonly string[]
  readonly evidence: string
  readonly askMediation?: "host-owned"
  readonly denyInterception?: boolean
  readonly denyActions?: readonly string[]
}

export interface NativeForeignCoverage {
  readonly channels: readonly NativeForeignCoverageChannel[]
  readonly notes?: readonly string[]
}

export type ChildScopeNarrowingDecision =
  | { readonly kind: "admit"; readonly policy: NativeScopePolicy }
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

const ruleOverlaps = (a: PlainPermissionRule, b: PlainPermissionRule): boolean =>
  patternsMayOverlap(a.action, b.action) && patternsMayOverlap(a.resource, b.resource)

const isSupersededIn = (rules: readonly PlainPermissionRule[], index: number): boolean => {
  const target = rules[index]!
  return rules.slice(index + 1).some((later) => isCoveredByRule(target.action, target.resource, later))
}

const coveredByLaterNonDeny = (
  rules: readonly PlainPermissionRule[],
  fromIndex: number,
  candidate: PlainPermissionRule,
): boolean =>
  rules.slice(fromIndex + 1).some((later, offset) =>
    later.effect !== "deny" &&
    isCoveredByRule(candidate.action, candidate.resource, later) &&
    !rules
      .slice(fromIndex + 2 + offset)
      .some((after) => after.effect === "deny" && ruleOverlaps(candidate, after)))

// Sound monotonic narrowing for `session.permissions` appended after `childAgent.permissions`:
// for every concrete (action, resource), evaluate([...childIntent, ...out]) <= min(parent, child),
// using language inclusion (`isCoveredByRule`) and wildcard overlap (`patternsMayOverlap`).
export const narrowChildSessionPermissions = (input: {
  readonly parentHasAgent: boolean
  readonly parentRules: readonly NativePermissionRule[]
  readonly childHasAgent: boolean
  readonly childAgentRules: readonly NativePermissionRule[]
}): readonly PlainPermissionRule[] => {
  const parentIntent = input.parentRules
    .filter((rule) => rule.provenance !== "host-availability")
    .map(({ action, resource, effect }): PlainPermissionRule => ({ action, resource, effect }))
  const childIntent = input.childAgentRules
    .filter((rule) => rule.provenance !== "host-availability")
    .map(({ action, resource, effect }): PlainPermissionRule => ({ action, resource, effect }))
  const lastWildcardAllow = parentIntent.findLastIndex(
    (rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "allow",
  )
  const parentCeiling: readonly PlainPermissionRule[] =
    lastWildcardAllow >= 0
      ? parentIntent.slice(lastWildcardAllow)
      : input.parentHasAgent
        ? [{ action: "*", resource: "*", effect: "ask" }, ...parentIntent]
        : parentIntent
  const firstRestriction = parentCeiling.findIndex((rule) => rule.effect !== "allow")
  if (firstRestriction === -1) return []
  const parentTail = parentCeiling.slice(firstRestriction)
  const out: PlainPermissionRule[] = []
  for (const rule of parentTail) {
    if (rule.effect !== "allow") {
      out.push({ action: rule.action, resource: rule.resource, effect: rule.effect })
      continue
    }
    if (!input.childHasAgent) {
      out.push(rule)
      continue
    }
    const coverIdx = childIntent.findLastIndex(
      (candidate) => candidate.effect === "allow" && isCoveredByRule(rule.action, rule.resource, candidate),
    )
    const childCoversAllow =
      coverIdx >= 0 &&
      !childIntent
        .slice(coverIdx + 1)
        .some((candidate) => candidate.effect !== "allow" && isCoveredByRule(rule.action, rule.resource, candidate))
    if (childCoversAllow) out.push(rule)
  }
  if (!input.childHasAgent) return out
  const phase1Len = out.length
  if (out.some((rule) => rule.effect === "allow")) {
    for (const [idx, candidate] of childIntent.entries()) {
      if (candidate.effect !== "ask" || isSupersededIn(childIntent, idx)) continue
      if (out.slice(0, phase1Len).some((emitted) => emitted.effect === "allow" && ruleOverlaps(candidate, emitted))) {
        out.push(candidate)
      }
    }
  }
  const addedAsks = out.slice(phase1Len)
  if (addedAsks.length > 0) {
    for (const [idx, candidate] of parentTail.entries()) {
      if (candidate.effect !== "deny" || isSupersededIn(parentTail, idx)) continue
      if (addedAsks.some((askRule) => ruleOverlaps(candidate, askRule) && !coveredByLaterNonDeny(parentTail, idx, askRule))) {
        out.push(candidate)
      }
    }
  }
  const preChildDeny = out.slice()
  if (preChildDeny.some((rule) => rule.effect !== "deny")) {
    for (const [idx, candidate] of childIntent.entries()) {
      if (candidate.effect !== "deny" || isSupersededIn(childIntent, idx)) continue
      if (
        preChildDeny.some(
          (emitted) => emitted.effect !== "deny" && ruleOverlaps(candidate, emitted) && !coveredByLaterNonDeny(childIntent, idx, emitted),
        )
      ) {
        out.push(candidate)
      }
    }
  }
  return out
}

export const describeScopeCoverage = (coverage: NativeForeignCoverage | undefined): string => {
  const declared = coverage?.channels ?? []
  const channelText =
    declared.length === 0
      ? "no coverage channels declared"
      : `declared channels: ${declared.map((channel) => `${channel.id}→[${channel.actions.join(",")}]${channel.askMediation === "host-owned" ? "+ask-mediation" : ""} (${channel.evidence})`).join("; ")}`
  const notes = (coverage?.notes ?? []).map((note) => ` ${note}`).join("")
  return `${channelText}; execute-vs-named gap: a foreign "execute" tool call maps to the named "shell" class while unmapped vendor kinds become named classes no fs/terminal channel covers${notes}`
}

type RestrictionEntry = ClassRestrictionFlags | NativeRestrictionKind

const toFlags = (entry: RestrictionEntry): ClassRestrictionFlags =>
  typeof entry === "string" ? { hasDeny: entry === "deny", hasAsk: entry === "ask" } : entry

const EXPLICIT_CORE_ASK_CLASSES: ReadonlySet<string> = new Set([
  "edit",
  "shell",
  "read",
  "grep",
  "webfetch",
  "external_directory",
  "subagent",
])

const CLIENT_FS_CAPABLE_ACTIONS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "external_directory",
])

const channelCoversAskClass = (channel: NativeForeignCoverageChannel, klass: string): boolean =>
  channel.askMediation === "host-owned" &&
  (channel.id !== "client-fs" || CLIENT_FS_CAPABLE_ACTIONS.has(klass)) &&
  (channel.actions.includes(klass) || (!EXPLICIT_CORE_ASK_CLASSES.has(klass) && channel.actions.includes("*")))

const channelCoversDenyClass = (channel: NativeForeignCoverageChannel, klass: string): boolean => {
  if (channel.denyInterception === false) return false
  if (channel.id === "client-fs" && !CLIENT_FS_CAPABLE_ACTIONS.has(klass)) return false
  if (channel.denyActions !== undefined) return channel.denyActions.includes(klass)
  return channel.actions.includes(klass)
}

const classCoveredByChannels = (
  channels: readonly NativeForeignCoverageChannel[],
  klass: string,
  entry: RestrictionEntry,
): boolean => {
  const flags = toFlags(entry)
  const denyCovered =
    !flags.hasDeny || channels.some((channel) => channelCoversDenyClass(channel, klass))
  const askCovered = !flags.hasAsk || channels.some((channel) => channelCoversAskClass(channel, klass))
  return denyCovered && askCovered
}

export const classesRequiringAskMediation = (
  restricted: ReadonlyMap<string, RestrictionEntry>,
): readonly string[] =>
  [...restricted.entries()].filter(([, entry]) => toFlags(entry).hasAsk).map(([klass]) => klass)

export const uncoveredRestrictions = (
  restricted: ReadonlyMap<string, RestrictionEntry>,
  coverage: NativeForeignCoverage | undefined,
): readonly string[] => {
  const channels = coverage?.channels ?? []
  return [...restricted.entries()]
    .filter(([klass, entry]) => !classCoveredByChannels(channels, klass, entry))
    .map(([klass]) => klass)
}

export const coveredChannelIds = (
  restricted: ReadonlyMap<string, RestrictionEntry>,
  coverage: NativeForeignCoverage | undefined,
): readonly string[] =>
  (coverage?.channels ?? [])
    .filter((channel) =>
      [...restricted.entries()].some(([klass, entry]) => {
        const flags = toFlags(entry)
        return (
          (flags.hasDeny && channelCoversDenyClass(channel, klass)) ||
          (flags.hasAsk && channelCoversAskClass(channel, klass))
        )
      }))
    .map((channel) => channel.id)

export const classifyScopeRoleTransition = (
  frozen: NativeScopePolicy,
  fresh: NativeScopePolicy,
  floor: ForeignPermissionFloor,
): "same" | "tightened" | "broadened" => {
  const loosened = tightenedScopeClasses(fresh, frozen, floor)
  if (loosened.length > 0) return "broadened"
  const tightened = tightenedScopeClasses(frozen, fresh, floor)
  if (tightened.length > 0) return "tightened"
  return "same"
}

export const evaluateFrozenContinuationScope = (input: {
  readonly frozen: NativeScopePolicy
  readonly fresh: NativeScopePolicy
  readonly freshAgent: string
  readonly freshRestricted: ReadonlyMap<string, RestrictionEntry>
  readonly coverage: NativeForeignCoverage | undefined
  readonly delegatedMode: string
  readonly harness: string
  readonly floor: ForeignPermissionFloor
  readonly parentage?: "child" | "root" | "unknown"
}): ChildScopeNarrowingDecision => {
  const { frozen, fresh, freshAgent, freshRestricted, coverage, delegatedMode, harness, floor, parentage } = input
  const isChildRoleTransition =
    parentage === "child" &&
    frozen.posture === "resolved" &&
    fresh.posture === "resolved" &&
    frozen.agent !== fresh.agent
  const widened = tightenedScopeClasses(frozen, fresh, floor)
  const loosened = isChildRoleTransition ? tightenedScopeClasses(fresh, frozen, floor) : []

  if (isChildRoleTransition && loosened.length > 0) {
    return {
      kind: "refuse",
      agent: freshAgent,
      reason: "role-broadened",
      denied: [...loosened],
      uncovered: [...loosened],
      message:
        `native delegation: child role transition "${frozen.agent}" -> "${freshAgent}" broadens ` +
        `restrictions [${loosened.join(", ")}] on a bound trajectory — refused fail-closed before any foreign work`,
    }
  }

  if (widened.length > 0) {
    if (isChildRoleTransition) {
      const uncovered = uncoveredRestrictions(freshRestricted, coverage)
      if (uncovered.length > 0) {
        return {
          kind: "refuse",
          agent: freshAgent,
          reason: "role-tightened",
          denied: [...widened],
          uncovered,
          message:
            `native delegation: child role transition "${frozen.agent}" -> "${freshAgent}" tightened restrictions ` +
            `[${widened.join(", ")}], but classes [${uncovered.join(", ")}] lack pre-action coverage on ${harness} — ` +
            `refused before continuing or rotating; ${delegatedMode} stays unasserted. Evidence gap: ${describeScopeCoverage(coverage)}`,
        }
      }
      const channels = coveredChannelIds(freshRestricted, coverage)
      return {
        kind: "rotate-for-tightened-role",
        policy: { ...fresh, ...(channels.length === 0 ? {} : { coverage: channels }) },
        newlyRestricted: [...widened],
      }
    }
    return {
      kind: "refuse",
      agent: freshAgent,
      reason: "role-tightened",
      denied: [...widened],
      uncovered: [...widened],
      message:
        `native delegation: role "${freshAgent}" tightened before continuation — newly restricted action classes ` +
        `[${widened.join(", ")}] exceed this child's frozen bound policy [${frozen.denied.join(", ") || "none"}] — ` +
        `refused without cancelling or resetting the bound trajectory; the narrowed intent applies only at a ` +
        `proven same-identity new admission, ${delegatedMode} stays unasserted`,
    }
  }

  // The frozen policy remains the ceiling; its restrictions need active coverage again.
  const frozenRestricted = policyRestrictionFlags(frozen, floor)
  const uncoveredFrozen = uncoveredRestrictions(frozenRestricted, coverage)
  if (uncoveredFrozen.length > 0) {
    return {
      kind: "refuse",
      agent: freshAgent,
      reason: "scoped-role-uncovered",
      denied: [...frozenRestricted.keys()],
      uncovered: uncoveredFrozen,
      message:
        `native delegation: role "${freshAgent}" is bound under a frozen policy whose restricted action classes ` +
        `[${uncoveredFrozen.join(", ")}] have no supported, evidenced pre-action enforcement boundary on ${harness} — ` +
        `refused before continuing the bound trajectory; no cancel, reset or ${delegatedMode} assertion. ` +
        `Evidence gap: ${describeScopeCoverage(coverage)}`,
    }
  }
  return { kind: "admit", policy: frozen }
}
