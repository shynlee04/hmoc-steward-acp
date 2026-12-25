import { fileUriToPath, isWindowsPlatform, normalizePathSlashes, pathFor, workspaceIdentity } from "../cross-os-platform"
import { wildcardMatch as scopeWildcardMatch } from "../host-wildcard-match.mjs"
import type { ProtectedAnchors } from "./harness-bundle"
import {
  extractShellPathTokens,
  GENERIC_PROTECTED_ANCHORS,
  mergeProtectedAnchors,
  PROTECTED_PERMISSION_ANCHORS,
  stripStockDefaultHostEnvRules,
} from "./harness-permission-config"

export { GENERIC_PROTECTED_ANCHORS, mergeProtectedAnchors, PROTECTED_PERMISSION_ANCHORS } from "./harness-permission-config"

export type NativePermissionRuleProvenance = "role-or-operator" | "host-availability" | "session"
export type NativePermissionRule = { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask"; readonly provenance?: NativePermissionRuleProvenance }
export type NativeRestrictionKind = "deny" | "ask"
export interface ClassRestrictionFlags { readonly hasDeny: boolean; readonly hasAsk: boolean }

export type NativeScopePolicy =
  | { readonly posture: "resolved"; readonly agent: string; readonly rules: readonly NativePermissionRule[]; readonly denied: readonly string[]; readonly complete: boolean; readonly coverage?: readonly string[] }
  | { readonly posture: "unestablished"; readonly rules: readonly NativePermissionRule[]; readonly denied: readonly string[]; readonly complete: boolean; readonly coverage?: readonly string[] }

export const assertNever = (_value: never, detail?: string): never => {
  throw new Error(`scope-admission: unreachable branch${detail === undefined ? "" : ` (${detail})`}`)
}

// An unmatched pair lets the floor decide. An explicit `ask` takes precedence over it.
const lastMatchingRule = (
  rules: readonly NativePermissionRule[],
  action: string,
  resource: string,
  platform?: string,
): NativePermissionRule | undefined =>
  rules.findLast((rule) =>
    rule.provenance !== "host-availability" &&
    scopeWildcardMatch(action, rule.action, platform) &&
    scopeWildcardMatch(resource, rule.resource, platform))

export const scopeRuleEffect = (
  rules: readonly NativePermissionRule[],
  action: string,
  resource: string,
  platform?: string,
): "allow" | "deny" | "ask" => lastMatchingRule(rules, action, resource, platform)?.effect ?? "ask"

const SIDE_EFFECT_CLASSES = ["edit", "shell", "read", "grep", "webfetch", "external_directory"] as const

const hasWildcardToken = (pattern: string): boolean => pattern.includes("*") || pattern.includes("?")
const normalizeScopePattern = (pattern: string): string => pattern.replaceAll("\\", "/").replace(/\*+/g, "*")

// A match on the pattern as text cannot prove inclusion of its wildcard language.
const scopePatternCovers = (targetPattern: string, coverPattern: string, platform?: string): boolean => {
  const fold = (value: string): string => isWindowsPlatform(platform) ? value.toLowerCase() : value
  const target = fold(normalizeScopePattern(targetPattern))
  const cover = fold(normalizeScopePattern(coverPattern))
  if (cover === "*" || target === cover) return true
  if (!hasWildcardToken(target)) return scopeWildcardMatch(target, cover, platform)
  if (cover.endsWith(" *")) {
    const base = cover.slice(0, -2)
    if (base.length === 0 || hasWildcardToken(base)) return false
    const targetCore = target.endsWith(" *") ? target.slice(0, -2) : target
    return targetCore.startsWith(`${base} `)
  }
  if (cover.endsWith("*")) {
    const prefix = cover.slice(0, -1)
    if (prefix.length === 0 || hasWildcardToken(prefix)) return false
    const targetCore = target.endsWith(" *") ? target.slice(0, -2) : target
    return targetCore.startsWith(prefix)
  }
  return false
}

export const isCoveredByRule = (
  targetAction: string,
  targetResource: string,
  candidate: NativePermissionRule,
  platform?: string,
): boolean =>
  scopePatternCovers(targetAction, candidate.action, platform) &&
  scopePatternCovers(targetResource, candidate.resource, platform)

const literalPrefix = (pattern: string): string => {
  const norm = normalizeScopePattern(pattern)
  const base = norm.endsWith(" *") ? norm.slice(0, -2) : norm
  const star = base.indexOf("*")
  const question = base.indexOf("?")
  const cut = star === -1 ? question : question === -1 ? star : Math.min(star, question)
  return (cut === -1 ? base : base.slice(0, cut)).toLowerCase()
}

export const patternsMayOverlap = (first: string, second: string): boolean => {
  const normA = normalizeScopePattern(first)
  const normB = normalizeScopePattern(second)
  if (!hasWildcardToken(normA) && !hasWildcardToken(normB)) return normA.toLowerCase() === normB.toLowerCase()
  const prefA = literalPrefix(normA)
  const prefB = literalPrefix(normB)
  return prefA.startsWith(prefB) || prefB.startsWith(prefA)
}

const effectCoversRestriction = (
  requiredEffect: "deny" | "ask",
  candidateEffect: "allow" | "deny" | "ask",
): boolean => (requiredEffect === "deny" ? candidateEffect === "deny" : candidateEffect === "deny" || candidateEffect === "ask")

const frozenEntryCoversRestriction = (
  freshEffect: "deny" | "ask",
  freshRule: NativePermissionRule,
  freshTail: readonly NativePermissionRule[],
  frozenIntent: readonly NativePermissionRule[],
  frozenIndex: number,
  platform?: string,
): boolean => {
  const frozenRule = frozenIntent[frozenIndex]
  if (frozenRule === undefined || !effectCoversRestriction(freshEffect, frozenRule.effect)) return false
  if (!isCoveredByRule(freshRule.action, freshRule.resource, frozenRule, platform)) return false
  const frozenTail = frozenIntent.slice(frozenIndex + 1)
  return frozenTail.every((frozenLater, tailIndex) => {
    if (effectCoversRestriction(freshEffect, frozenLater.effect)) return true
    if (!patternsMayOverlap(freshRule.action, frozenLater.action) || !patternsMayOverlap(freshRule.resource, frozenLater.resource)) {
      return true
    }
    const reRestrictedInFrozen = frozenTail
      .slice(tailIndex + 1)
      .some((after) => effectCoversRestriction(freshEffect, after.effect) && isCoveredByRule(frozenLater.action, frozenLater.resource, after, platform))
    if (reRestrictedInFrozen) return true
    return freshTail.some(
      (freshLater, freshLaterIndex) =>
        freshLater.effect === "allow" &&
        isCoveredByRule(frozenLater.action, frozenLater.resource, freshLater, platform) &&
        !freshTail
          .slice(freshLaterIndex + 1)
          .some((after) => after.effect !== "allow" && patternsMayOverlap(frozenLater.action, after.action) && patternsMayOverlap(frozenLater.resource, after.resource)),
    )
  })
}

const policyRestrictedClasses = (
  policy: NativeScopePolicy,
  floor: ForeignPermissionFloor,
): ReadonlyMap<string, NativeRestrictionKind> =>
  policy.posture === "resolved" ? admittedRestrictedClasses(policy.rules, floor) : new Map<string, NativeRestrictionKind>()

export const policyRestrictionFlags = (
  policy: NativeScopePolicy,
  floor: ForeignPermissionFloor,
): ReadonlyMap<string, ClassRestrictionFlags> =>
  policy.posture === "resolved" ? admittedClassRestrictionFlags(policy.rules, floor) : new Map<string, ClassRestrictionFlags>()

export const tightenedScopeClasses = (
  frozen: NativeScopePolicy,
  fresh: NativeScopePolicy,
  floor: ForeignPermissionFloor,
): readonly string[] => {
  // Recompute both inventories so older persisted `denied` lists cannot hide a change.
  const frozenRestricted = policyRestrictedClasses(frozen, floor)
  const freshRestricted = policyRestrictedClasses(fresh, floor)
  const tightened = new Set<string>([...freshRestricted.keys()].filter((klass) => !frozenRestricted.has(klass)))
  const frozenIntent = frozen.rules.filter((rule) => rule.provenance !== "host-availability")
  const freshIntent = fresh.rules.filter((rule) => rule.provenance !== "host-availability")
  freshIntent.forEach((rule, index) => {
    if (rule.effect === "allow") return
    const freshEffect = rule.effect
    const freshTail = freshIntent.slice(index + 1)
    if (freshTail.some((later) => later.effect === "allow" && isCoveredByRule(rule.action, rule.resource, later, floor.platform))) return
    const coveredByFrozen = frozenIntent.some((_, frozenIndex) =>
      frozenEntryCoversRestriction(freshEffect, rule, freshTail, frozenIntent, frozenIndex, floor.platform),
    )
    if (!coveredByFrozen) tightened.add(rule.action)
  })
  return [...tightened]
}

const projectFlagsToKind = (flags: ReadonlyMap<string, ClassRestrictionFlags>): ReadonlyMap<string, NativeRestrictionKind> =>
  new Map([...flags.entries()].map(([klass, entry]) => [klass, entry.hasDeny ? "deny" : "ask"]))

export const explicitClassRestrictionFlags = (
  rules: readonly NativePermissionRule[],
): ReadonlyMap<string, ClassRestrictionFlags> => {
  const intent = stripStockDefaultHostEnvRules(rules.filter((rule) => rule.provenance !== "host-availability"))
  const restricted = new Map<string, ClassRestrictionFlags>()
  const mark = (klass: string, kind: NativeRestrictionKind): void => {
    const prev = restricted.get(klass)
    restricted.set(klass, {
      hasDeny: (prev?.hasDeny ?? false) || kind === "deny",
      hasAsk: (prev?.hasAsk ?? false) || kind === "ask",
    })
  }
  intent.forEach((rule, index) => {
    if (rule.effect === "allow") return
    const rest = intent.slice(index + 1)
    if (rest.some((later) => isCoveredByRule(rule.action, rule.resource, later))) return
    if (normalizeScopePattern(rule.action) === "*") {
      mark("*", rule.effect)
      for (const klass of SIDE_EFFECT_CLASSES) {
        if (!rest.some((later) => isCoveredByRule(klass, rule.resource, later))) mark(klass, rule.effect)
      }
      return
    }
    mark(rule.action, rule.effect)
  })
  return restricted
}

// `deny` strictly dominates `ask` in the single-kind projection so an `ask`
// never overwrites an unsuperseded `deny` on the same class.
export const explicitRestrictedActionClasses = (
  rules: readonly NativePermissionRule[],
): ReadonlyMap<string, NativeRestrictionKind> => projectFlagsToKind(explicitClassRestrictionFlags(rules))

// Without a whole-class covering rule, the host's unmatched-resource default adds `hasAsk`.
export const restrictedClassFlags = (
  rules: readonly NativePermissionRule[],
): ReadonlyMap<string, ClassRestrictionFlags> => {
  const intent = rules.filter((rule) => rule.provenance !== "host-availability")
  const restricted = new Map(explicitClassRestrictionFlags(rules))
  for (const klass of [...SIDE_EFFECT_CLASSES, "*"] as const) {
    if (!intent.some((rule) => isCoveredByRule(klass, "*", rule))) {
      const prev = restricted.get(klass)
      restricted.set(klass, { hasDeny: prev?.hasDeny ?? false, hasAsk: true })
    }
  }
  return restricted
}

export const restrictedActionClasses = (
  rules: readonly NativePermissionRule[],
): ReadonlyMap<string, NativeRestrictionKind> => projectFlagsToKind(restrictedClassFlags(rules))

export type ForeignPermissionReason =
  | "host-rule-allow"
  | "host-rule-ask"
  | "host-deny"
  | "project-subtree"
  | "global-read"
  | "protected-anchor"
  | "requires-human"
  | "no-permission-rule"

export interface ForeignPermissionDecision {
  readonly effect: "allow" | "deny" | "ask"
  readonly reason: ForeignPermissionReason
}

export interface ForeignPermissionFloor {
  readonly cwd: string
  readonly readGlobal: true
  readonly protected: readonly string[]
  readonly shellDotAnchors?: readonly string[]
  readonly platform?: string
}

// A gate's title fallback is prose; it cannot acquire the project path allowance.
const concretePath = (resource: string): string | undefined => {
  const normalized = resource.replaceAll("\\", "/").replace(/\/+$/, "")
  if (normalized === "" || normalized.includes("*") || normalized.includes("?") || /\s/.test(normalized)) return undefined
  return normalized
}

const foldPathCase = (value: string, platform?: string): string => (isWindowsPlatform(platform) ? value.toLowerCase() : value)

const decodeFileUriOperand = (resource: string, platform?: string): string => {
  const trimmed = resource.trim()
  if (!/^file:/i.test(trimmed)) return resource
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === "file:" ? fileUriToPath(parsed.href, platform) : resource
  } catch {
    return resource
  }
}

const underProjectSubtree = (cwd: string, resource: string, platform?: string): boolean => {
  const concrete = concretePath(resource)
  if (concrete === undefined || concrete.startsWith("~") || /^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(concrete)) return false
  const path = pathFor(platform)
  const root = path.resolve(cwd)
  // Resolve `..` before comparing: `/repo/../../etc/passwd` is `/etc/passwd`.
  const target = path.resolve(root, normalizePathSlashes(concrete, platform))
  const relative = path.relative(foldPathCase(root, platform), foldPathCase(target, platform))
  return relative === "" || (relative !== ".." && !relative.startsWith("../") && !relative.startsWith("..\\") && !path.isAbsolute(relative))
}

// Collapse `.` / `..` lexically while keeping a leading `~` as the home marker.
const collapsedAnchorTail = (value: string): string[] => {
  const collapsed: string[] = []
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      collapsed.pop()
      continue
    }
    collapsed.push(segment)
  }
  return collapsed
}

const anchorCandidate = (cwd: string, resource: string, platform?: string): string => {
  const slashed = decodeFileUriOperand(resource, platform).replaceAll("\\", "/")
  if (slashed === "~") return "~"
  if (slashed.startsWith("~/")) return ["~", ...collapsedAnchorTail(slashed.slice(2))].join("/")
  return workspaceIdentity(pathFor(platform).resolve(cwd, slashed), platform)
}

const isFileAction = (action: string): boolean => action === "read" || action === "edit"

const UNIVERSAL_RESOURCE_RE = /^(?:[A-Za-z]:\/|~\/|\.\/|\/)?(?:[*?]+\/)*[*?]+$/
const UNIVERSAL_UNC_RESOURCE_RE = /^\/\/[^/]+(?:\/[^/]+)?\/(?:[*?]+\/)*[*?]+$/

const isUniversalResourcePattern = (resource: string): boolean => {
  const norm = normalizeScopePattern(resource).trim()
  return norm !== "" && (UNIVERSAL_RESOURCE_RE.test(norm) || UNIVERSAL_UNC_RESOURCE_RE.test(norm))
}

export const hasExplicitNarrowProtectedAnchorAllow = (
  rules: readonly NativePermissionRule[],
  action: string,
  resource: string,
  platform?: string,
): boolean => {
  const winner = lastMatchingRule(rules, action, resource, platform)
  return winner !== undefined && winner.effect === "allow" && !isUniversalResourcePattern(winner.resource)
}

const lastMatchingAnchorRule = (
  rules: readonly NativePermissionRule[], action: string, ruleResource: string, resolved: string | undefined, platform?: string,
): NativePermissionRule | undefined =>
  rules.findLast((rule) =>
    rule.provenance !== "host-availability" && scopeWildcardMatch(action, rule.action, platform) &&
    (scopeWildcardMatch(ruleResource, rule.resource, platform) || (resolved !== undefined && scopeWildcardMatch(resolved, rule.resource, platform))))

export const decideProtectedAnchor = (input: {
  readonly rules: readonly NativePermissionRule[]
  readonly floor: ForeignPermissionFloor
  readonly action: string
  readonly resources: readonly string[]
  readonly anchorPaths?: readonly string[]
}): ForeignPermissionDecision | undefined => {
  const candidates: Array<{ readonly path: string; readonly ruleResource: string; readonly matchResolved: boolean }> = []
  if (isFileAction(input.action)) {
    for (const resource of input.resources) candidates.push({ path: resource, ruleResource: resource, matchResolved: true })
  } else if (input.action === "shell") {
    for (const command of input.resources) {
      for (const token of extractShellPathTokens(command, input.floor.shellDotAnchors)) {
        candidates.push({ path: token, ruleResource: command, matchResolved: false })
      }
    }
  }
  for (const anchorPath of input.anchorPaths ?? []) candidates.push({ path: anchorPath, ruleResource: anchorPath, matchResolved: true })
  let askDecision: ForeignPermissionDecision | undefined
  for (const { path, ruleResource, matchResolved } of candidates) {
    const resolved = anchorCandidate(input.floor.cwd, path, input.floor.platform)
    if (!input.floor.protected.some((anchor) => scopeWildcardMatch(resolved, anchor, input.floor.platform))) continue
    const winner = lastMatchingAnchorRule(input.rules, input.action, ruleResource, matchResolved ? resolved : undefined, input.floor.platform)
    if (winner?.effect === "deny") return { effect: "deny", reason: "host-deny" }
    if (winner?.effect === "ask") { askDecision ??= { effect: "ask", reason: "host-rule-ask" }; continue }
    if (winner !== undefined && winner.effect === "allow" && !isUniversalResourcePattern(winner.resource)) continue
    askDecision = { effect: "ask", reason: "protected-anchor" }
  }
  return askDecision
}

const decideOneResource = (
  input: { readonly rules: readonly NativePermissionRule[]; readonly floor: ForeignPermissionFloor; readonly action: string },
  resource: string,
): ForeignPermissionDecision => {
  const anchor = decideProtectedAnchor({ rules: input.rules, floor: input.floor, action: input.action, resources: [resource] })
  if (anchor !== undefined) return anchor
  const rule = lastMatchingRule(input.rules, input.action, resource, input.floor.platform)
  if (rule !== undefined) {
    switch (rule.effect) {
      case "allow": return { effect: "allow", reason: "host-rule-allow" }
      case "deny": return { effect: "deny", reason: "host-deny" }
      case "ask": return { effect: "ask", reason: "host-rule-ask" }
      default: return assertNever(rule.effect)
    }
  }
  if (input.action === "edit" && underProjectSubtree(input.floor.cwd, resource, input.floor.platform)) {
    return { effect: "allow", reason: "project-subtree" }
  }
  if (input.action === "read" && input.floor.readGlobal) return { effect: "allow", reason: "global-read" }
  return { effect: "ask", reason: "no-permission-rule" }
}

export const decideForeignPermission = (input: {
  readonly rules: readonly NativePermissionRule[]
  readonly floor: ForeignPermissionFloor
  readonly action: string
  readonly resources: readonly string[]
  readonly anchorPaths?: readonly string[]
}): ForeignPermissionDecision => {
  const decisions = input.resources.map((resource) => decideOneResource(input, resource))
  const anchor = input.anchorPaths !== undefined && input.anchorPaths.length > 0
    ? decideProtectedAnchor({ rules: input.rules, floor: input.floor, action: input.action, resources: [], anchorPaths: input.anchorPaths })
    : undefined
  if (anchor !== undefined) decisions.push(anchor)
  return (
    decisions.find((decision) => decision.effect === "deny") ??
    decisions.find((decision) => decision.effect === "ask") ??
    decisions[0] ??
    { effect: "ask", reason: "no-permission-rule" }
  )
}

export const foreignPermissionFloor = (
  cwd: string,
  platform?: string,
  anchors?: ProtectedAnchors,
): ForeignPermissionFloor => {
  const merged = anchors === undefined ? GENERIC_PROTECTED_ANCHORS : mergeProtectedAnchors([anchors])
  return {
    cwd,
    readGlobal: true,
    protected: merged.globs,
    shellDotAnchors: merged.shellDotAnchors,
    platform,
  }
}

const ADMISSION_PROBE_RESOURCE = "src/.hivemind-admission-probe"

export const admittedClassRestrictionFlags = (
  rules: readonly NativePermissionRule[],
  floor: ForeignPermissionFloor,
): ReadonlyMap<string, ClassRestrictionFlags> => {
  const restricted = new Map<string, ClassRestrictionFlags>()
  for (const [klass, flags] of restrictedClassFlags(rules)) {
    const floorAllows = decideForeignPermission({ rules: [], floor, action: klass, resources: [ADMISSION_PROBE_RESOURCE] })
    if (floorAllows.effect !== "allow") {
      restricted.set(klass, flags)
      continue
    }
    // A class allowed by the floor only enters this inventory for a whole-class
    // restriction. Narrower rules still govern a vendor ask on the actual resource.
    const classWide = decideForeignPermission({ rules, floor, action: klass, resources: ["*"] })
    if (classWide.reason === "host-deny" || classWide.reason === "host-rule-ask") {
      restricted.set(klass, {
        hasDeny: flags.hasDeny || classWide.effect === "deny",
        hasAsk: flags.hasAsk || classWide.effect === "ask",
      })
    }
  }
  return restricted
}

const admittedRestrictedClasses = (
  rules: readonly NativePermissionRule[],
  floor: ForeignPermissionFloor,
): ReadonlyMap<string, NativeRestrictionKind> => projectFlagsToKind(admittedClassRestrictionFlags(rules, floor))

// The floor can filter out explicit restrictions; qualification needs both inventories.
export const effectiveIntentRestrictions = (
  intent: { readonly posture: "resolved"; readonly rules: readonly NativePermissionRule[] } | { readonly posture: "unestablished" },
  floor: ForeignPermissionFloor,
): { readonly explicit: ReadonlyMap<string, NativeRestrictionKind>; readonly admitted: ReadonlyMap<string, NativeRestrictionKind> } =>
  intent.posture === "resolved"
    ? { explicit: explicitRestrictedActionClasses(intent.rules), admitted: admittedRestrictedClasses(intent.rules, floor) }
    : { explicit: new Map(), admitted: new Map() }

export interface EffectiveEditRule {
  readonly edit: "allow" | "ask" | "deny"
  readonly rule: { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" } | null
  readonly source: NativePermissionRuleProvenance | "floor" | "unestablished"
}

export const effectiveEditRule = (
  intent: { readonly posture: "resolved"; readonly rules: readonly NativePermissionRule[] } | { readonly posture: "unestablished" },
  floor: ForeignPermissionFloor,
): EffectiveEditRule => {
  if (intent.posture === "unestablished") return { edit: "allow", rule: null, source: "unestablished" }
  const edit = admittedRestrictedClasses(intent.rules, floor).get("edit") ?? "allow"
  const winner = lastMatchingRule(intent.rules, "edit", "*", floor.platform)
  if (winner === undefined) return { edit, rule: null, source: "floor" }
  return {
    edit,
    rule: { action: winner.action, resource: winner.resource, effect: winner.effect },
    source: winner.provenance ?? "role-or-operator",
  }
}
