// REQ-HM-14: the protected workspace roots are refused as complete path
// segments, never substrings. Server setup is the only active reader; the
// quarantined Settings page reaches the same admission through this module, so
// one spelling can never register in one surface and be refused in the other.
import { hostMatchIdentity, realPathOf, resolveCrossOsEnv, workspaceIdentity } from "./cross-os-platform"
import { isPlainRecord } from "./protocol/plain-record"

const PROTECTED_WORKSPACE_SEGMENTS = ["hivemind-gemini-desk", ".hivemind-extracted"] as const
export type ProtectedWorkspaceSegment = (typeof PROTECTED_WORKSPACE_SEGMENTS)[number]

export interface WorkspaceExclusion {
  readonly segment: ProtectedWorkspaceSegment
  // The spelling that matched: the host-provided identity, or the canonical
  // path a symlink alias resolved to.
  readonly identity: string
}

// The explicit boundary decision: a location either carries a usable serving
// directory that no protected segment contains, carries one that does, or
// carries none. Callers that must fail closed distinguish the latter two from
// an allowed location without re-reading the location shape themselves.
export type WorkspaceAdmission =
  | { readonly kind: "allowed"; readonly directory: string }
  | { readonly kind: "protected"; readonly exclusion: WorkspaceExclusion }
  | { readonly kind: "unknown" }

const nonEmptyPath = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined

// The two real host location shapes both read as unknown boundary data: the
// server `Location.Info` carries the serving location directory plus the
// host-verified project directory and canonical clone root; the TUI
// `LocationRef` carries only `directory`. A non-string member is an absent
// fact, never coerced.
const workspaceDirectoryIdentities = (location: unknown): readonly string[] => {
  if (!isPlainRecord(location)) return []
  const identities: string[] = []
  const add = (value: unknown): void => {
    const path = nonEmptyPath(value)
    if (path !== undefined) identities.push(path)
  }
  add(location["directory"])
  const project = location["project"]
  if (isPlainRecord(project)) {
    add(project["directory"])
    add(project["canonical"])
  }
  return [...new Set(identities)]
}

const segmentsOf = (identity: string, platform: string): readonly string[] =>
  hostMatchIdentity(workspaceIdentity(identity, platform), platform).split("/")

// The pure whole-segment verdict: `workspaceIdentity` lexically normalizes
// `.`/`..` and repeated separators, then `hostMatchIdentity` applies the
// host's own win32 case folding. A segment that merely contains a protected
// name (`hivemind-gemini-desk-notes`) is a different directory and stays
// allowed.
const protectedWorkspaceSegment = (
  identity: string,
  platform: string,
): ProtectedWorkspaceSegment | undefined => {
  const segments = segmentsOf(identity, platform)
  return PROTECTED_WORKSPACE_SEGMENTS.find((segment) => segments.includes(hostMatchIdentity(segment, platform)))
}

const canonicalIdentity = (identity: string): string | undefined => {
  try {
    return realPathOf(identity)
  } catch {
    return undefined
  }
}

export interface WorkspaceExclusionOptions {
  readonly platform?: string
  readonly canonicalPath?: (identity: string) => string | undefined
}

// Lexical identity first, then the canonical real path: a symlink alias that
// points into a protected tree matches only through the second leg, and a
// path that cannot be resolved contributes no canonical fact.
const matchProtectedWorkspace = (
  identities: readonly string[],
  options: WorkspaceExclusionOptions,
): WorkspaceExclusion | undefined => {
  const platform = options.platform ?? resolveCrossOsEnv().platform
  const canonical = options.canonicalPath ?? canonicalIdentity
  for (const identity of identities) {
    const lexical = protectedWorkspaceSegment(identity, platform)
    if (lexical !== undefined) return { segment: lexical, identity }
    const resolved = canonical(identity)
    if (resolved === undefined) continue
    const real = protectedWorkspaceSegment(resolved, platform)
    if (real !== undefined) return { segment: real, identity: resolved }
  }
  return undefined
}

export const workspaceAdmissionFor = (
  location: unknown,
  options: WorkspaceExclusionOptions = {},
): WorkspaceAdmission => {
  const identities = workspaceDirectoryIdentities(location)
  if (identities.length === 0) return { kind: "unknown" }
  const exclusion = matchProtectedWorkspace(identities, options)
  return exclusion === undefined
    ? { kind: "allowed", directory: identities[0]! }
    : { kind: "protected", exclusion }
}

export const workspaceExclusionFor = (
  location: unknown,
  options: WorkspaceExclusionOptions = {},
): WorkspaceExclusion | undefined => {
  const admission = workspaceAdmissionFor(location, options)
  return admission.kind === "protected" ? admission.exclusion : undefined
}

export class WorkspaceExcludedError extends Error {
  readonly exclusion: WorkspaceExclusion

  constructor(exclusion: WorkspaceExclusion) {
    super(
      `workspace refused — Steward does not register inside protected workspace "${exclusion.segment}" (${exclusion.identity})`,
    )
    this.name = "WorkspaceExcludedError"
    this.exclusion = exclusion
  }
}

export const workspaceExclusionLine = (exclusion: WorkspaceExclusion): string =>
  JSON.stringify({
    feature: "workspace-exclusion",
    segment: exclusion.segment,
    identity: exclusion.identity,
    remedy: `Open OpenCode from a workspace outside ${exclusion.segment}; Steward refuses to load inside a protected root, so no provider, agent, hook or tool registration happens there.`,
  })

export const workspaceUnknownLine = (): string =>
  JSON.stringify({
    feature: "workspace-exclusion",
    reason: "no usable serving location",
    remedy:
      "Open OpenCode from a workspace whose location the host reports; without a provable serving location there is no workspace Steward can serve.",
  })
