// NBR-10 (REQ-NBR-21, decision 117): foreign workspace-boundary attribution —
// the pure classifier over what a failed foreign tool observation reports.
// ACP v1 exposes no structured denial reason, so confirmation requires the
// foreign client's own text matching a pinned vendor denial phrase decoded
// through WireDialect; suspicion requires an out-of-workspace path the
// refusal text itself names (or a genuine per-call failure reports when the
// text names none). MH-87 adds the `os-permission` limb: an explicit OS
// refusal marker is a launcher/OS denial, never evidence about the foreign
// workspace. Foundation-owned so the delegation driver and its observations
// consume the same verdict without a sibling import.
import { isAbsolute, relative, resolve, sep } from "node:path"
import { expandHomePath, fileUriToPath } from "./cross-os-platform"
import type { CrossOsEnv } from "./cross-os-platform"

export type ForeignReachability = "foreign-boundary" | "suspected-boundary" | "os-permission" | "unclassified"

export interface ForeignReachabilityInput {
  // The resolved cross-OS environment of the owning driver — injected so
  // this pure leaf never reads ambient process state.
  readonly env: CrossOsEnv
  // The foreign client's own reported failure text — the only refusal
  // evidence ACP v1 carries.
  readonly text?: string
  // A path the failure report itself carries — consulted ONLY under the
  // second suspected-boundary limb, when the text names no path. It must
  // never be populated from the call's own request operands (rawInput,
  // locations, diffs): those describe what the call asked for, not which
  // operation the refusal denied (probe 2026-10-19 attached a refusal to
  // a call that had itself succeeded). ACP v1 carries no independently
  // proven failure-owned path today, so current callers leave this unset.
  readonly path?: string
  // The session workspace: cwd plus decoded declared roots.
  readonly cwd: string
  readonly roots?: readonly string[]
  // The dialect's pinned outside-workspace denial decoder — returns the
  // matched marker or undefined. Absent means the vendor has no witnessed
  // phrase, so nothing can confirm as foreign-boundary.
  readonly denialText?: (text: string) => string | undefined
  // The refusal was decided on this side of the wire (scope admission or
  // the permission bridge, correlated by toolCallId) — never a foreign
  // boundary denial, whatever the text says.
  readonly hostDecided?: boolean
}

// Ordinary missing-file failures are not boundary refusals — a not-found on
// an out-of-workspace path is still just a not-found.
const NOT_FOUND_PATTERN = /ENOENT|no such file or directory|file not found|FileNotFound|cannot find (?:the )?(?:file|path)/i

// MH-87 (REQ-HM-08): the explicit OS/launcher refusal marker. A Seatbelt (or
// container) launcher profile and the OS privacy/TCC boundary answer file
// opens, process creation and PTY allocation with `EPERM` or `operation not
// permitted`. That is a local OS or launcher denial — never evidence that the
// target path was outside the foreign workspace. The generic
// `permission denied` / `EACCES` vocabulary stays unproven and keeps its
// suspicion path unless one of these explicit markers also appears.
const OS_PERMISSION_PATTERN = /\bEPERM\b|operation not permitted/i

const FILE_URI_PATTERN = /file:\/\/[^\s"'()[\]{},;]+/gi
const QUOTED_PATTERN = /"([^"\n]*)"|'([^'\n]*)'/g
const BARE_PATH_PATTERN = /(?:[A-Za-z]:[\\/]|~[\\/]|\/)[^\s"'()[\]{},;]+/g

const looksLikePath = (value: string): boolean =>
  value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || /^~[\\/]/.test(value) || value.startsWith("\\\\")

// Every path-like operand the text names: file: URIs, quoted path strings
// and bare absolute/tilde/drive tokens. Scheme tails (`http://`, `file:`)
// are excluded by the preceding-colon check; a bare `//x` stays excluded.
const namedPaths = (text: string): string[] => {
  const found = new Set<string>()
  for (const match of text.matchAll(FILE_URI_PATTERN)) found.add(match[0])
  for (const match of text.matchAll(QUOTED_PATTERN)) {
    const inner = match[1] ?? match[2] ?? ""
    if (looksLikePath(inner)) found.add(inner)
  }
  for (const match of text.matchAll(BARE_PATH_PATTERN)) {
    if (match.index !== undefined && text[match.index - 1] === ":") continue
    found.add(match[0])
  }
  return [...found]
}

// The same operand decode the permission boundary applies (file: URI first,
// then tilde, then lexical resolution against the workspace) — a refusal
// operand resolves identically to a gated operand.
const resolveNamed = (operand: string, cwd: string, env: CrossOsEnv): string => {
  let decoded = operand
  try {
    decoded = fileUriToPath(operand, env.platform)
  } catch { /* A malformed file: URI stays verbatim — never a guessed path. */ }
  return resolve(cwd, expandHomePath(decoded, env))
}

// Host FSUtil.contains semantics: a pure relative-path check, never a
// prefix compare, so a sibling named `proj-other` is never inside `proj`.
// Deliberately mirrors the private containment check in
// delegation/native-fs.ts — that helper is not exported and this
// foundation leaf cannot import delegation without a sibling boundary
// violation, so no reuse seam exists without widening an owner surface.
const insideRoot = (absolute: string, root: string): boolean => {
  const rel = relative(root, absolute)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
}

export const classifyForeignReachability = (input: ForeignReachabilityInput): ForeignReachability => {
  if (input.hostDecided === true) return "unclassified"
  const env = input.env
  const roots = [input.cwd, ...(input.roots ?? [])].map((root) => resolveNamed(root, input.cwd, env))
  const outside = (operand: string): boolean => {
    const absolute = resolveNamed(operand, input.cwd, env)
    return !roots.some((root) => insideRoot(absolute, root))
  }
  const text = input.text
  if (text !== undefined && text.trim() !== "") {
    if (input.denialText?.(text) !== undefined) return "foreign-boundary"
    if (NOT_FOUND_PATTERN.test(text)) return "unclassified"
    // Ahead of the named-path limb: the text naming an outside path does not
    // make an OS/launcher refusal boundary evidence.
    if (OS_PERMISSION_PATTERN.test(text)) return "os-permission"
    const named = namedPaths(text)
    if (named.length > 0) {
      // The text is authoritative about which path the failure reports —
      // the failed call's own path is not consulted once it names one.
      return named.some(outside) ? "suspected-boundary" : "unclassified"
    }
  }
  if (input.path !== undefined && outside(input.path)) return "suspected-boundary"
  return "unclassified"
}
