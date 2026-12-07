import { isWindowsPlatform, pathFor } from "../../cross-os-platform"
export { validateAndNormalizePathOperand, type ValidatedPathOperand } from "../../core/permission-action"

const CTRL_CHARS = /[\p{Cc}]/u
const WHITESPACE_OR_CTRL = /[\s\p{Cc}]/u
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:\/?$/
const UNC_SHARE_ROOT = /^\/\/[^/]+(?:\/[^/]+)?\/?$/
const SHELL_METACHARS_RE = /[|&;$`(){}<>\\'"!%^*?[\]~#\r\n\0\p{Cc}]/u
const DISALLOWED_SHELL_WS_OR_FMT_RE = /[^\S ]|\p{Cf}/u
const LEADING_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const PYTHON_INTERPRETER_RE = /^python(?:\d+(?:\.\d+)*)?$/

const SHELL_WRAPPERS: ReadonlySet<string> = new Set([
  "env",
  "sudo",
  "doas",
  "nohup",
  "time",
  "timeout",
  "xargs",
  "find",
  "wsl",
])

const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "cmd",
  "pwsh",
  "powershell",
  "node",
  "bun",
  "ruby",
  "perl",
])

const slash = (value: string): string => value.replaceAll("\\", "/")

// OpenCode Wildcard.match compiles `*` -> `.*`, `?` -> `.`, and folds `\` -> `/`.
// Only literal strings free of wildcard metacharacters represent exact saved scope.
export const isLiteralWildcardSafe = (value: string, platform: string): boolean => {
  if (value === "" || value.includes("*") || value.includes("?") || CTRL_CHARS.test(value)) {
    return false
  }
  if (!isWindowsPlatform(platform) && value.includes("\\")) return false
  return true
}

export const isExternalRootOnly = (dir: string, platform: string): boolean => {
  const normalized = slash(dir).replace(/\/+$/, "")
  if (normalized === "") return true
  if (isWindowsPlatform(platform)) {
    if (WINDOWS_DRIVE_ROOT.test(normalized)) return true
    if (UNC_SHARE_ROOT.test(normalized)) return true
  }
  return false
}

export const representableExternalSave = (
  dirs: readonly string[],
  platform: string,
): readonly string[] | undefined => {
  if (dirs.length === 0) return undefined
  const out: string[] = []
  const p = pathFor(platform)
  for (const dir of dirs) {
    if (isExternalRootOnly(dir, platform) || !isLiteralWildcardSafe(dir, platform)) return undefined
    out.push(slash(p.join(dir, "*")))
  }
  return [...new Set(out)]
}

const representableWebfetchOriginSave = (raw: string): string | undefined => {
  if (raw === "" || WHITESPACE_OR_CTRL.test(raw)) return undefined
  if (raw.includes("\\") || raw.includes("*") || raw.includes("?")) return undefined
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return undefined
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined
  if (parsed.username !== "" || parsed.password !== "") return undefined
  let normalized: URL
  try {
    normalized = new URL(parsed.href)
  } catch {
    return undefined
  }
  if (
    normalized.origin === "" ||
    normalized.origin === "null" ||
    /[*?\\\s\p{Cc}]/u.test(normalized.origin)
  ) {
    return undefined
  }
  return `${normalized.origin}/*`
}

// B-1: emit exact literal `[trimmedCmd]` ONLY (zero trailing `*`) for single clean
// commands free of shell metacharacters, leading `KEY=VAL`, wrappers, and interpreters.
const representableShellLiteralSave = (raw: string): string | undefined => {
  if (SHELL_METACHARS_RE.test(raw) || DISALLOWED_SHELL_WS_OR_FMT_RE.test(raw)) return undefined
  const trimmed = raw.trim()
  if (trimmed === "") return undefined
  const head = trimmed.split(/ +/)[0]
  if (head === undefined || head === "" || LEADING_ENV_ASSIGN_RE.test(head)) return undefined
  const base = (head.split("/").pop() ?? "").toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "")
  if (base === "") return undefined
  if (SHELL_WRAPPERS.has(base) || SHELL_INTERPRETERS.has(base) || PYTHON_INTERPRETER_RE.test(base)) {
    return undefined
  }
  return trimmed
}

export const representableActionSave = (input: {
  readonly action: string
  readonly kind: "tool" | "url" | "mcp"
  readonly resources: readonly string[]
  readonly rawResources?: readonly string[]
  readonly isFallback: boolean
  readonly hasPatternOrQuery: boolean
  readonly platform: string
}): readonly string[] | undefined => {
  if (input.isFallback || input.hasPatternOrQuery) return undefined
  if (input.action === "grep" || input.resources.length === 0) return undefined
  if (input.action === "webfetch" || input.kind === "url") {
    if (input.rawResources !== undefined) {
      for (const rawResource of input.rawResources) {
        if (representableWebfetchOriginSave(rawResource) === undefined) return undefined
      }
    }
    const origins: string[] = []
    for (const resource of input.resources) {
      const origin = representableWebfetchOriginSave(resource)
      if (origin === undefined) return undefined
      origins.push(origin)
    }
    return [...new Set(origins)]
  }
  if (input.action === "shell") {
    if (input.rawResources !== undefined) {
      for (const rawResource of input.rawResources) {
        if (representableShellLiteralSave(rawResource) === undefined) return undefined
      }
    }
    const literals: string[] = []
    for (const resource of input.resources) {
      const literal = representableShellLiteralSave(resource)
      if (literal === undefined) return undefined
      literals.push(literal)
    }
    return [...new Set(literals)]
  }
  for (const resource of input.resources) {
    if (!isLiteralWildcardSafe(resource, input.platform)) return undefined
  }
  if (input.rawResources !== undefined) {
    for (const rawResource of input.rawResources) {
      if (!isLiteralWildcardSafe(rawResource, input.platform)) return undefined
    }
  }
  return input.resources
}
