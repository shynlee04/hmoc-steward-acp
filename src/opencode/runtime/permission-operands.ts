import { expandHomePath, isWindowsPlatform, pathFor, validateFileUriToPath, type CrossOsEnv } from "../../cross-os-platform"

const CTRL_CHARS = /[\p{Cc}]/u
const UNEXPANDABLE_TILDE = /^~(?![\\/]|$)/
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:\/?$/
const UNC_SHARE_ROOT = /^\/\/[^/]+(?:\/[^/]+)?\/?$/

const slash = (value: string): string => value.replaceAll("\\", "/")

export type ValidatedPathOperand =
  | { readonly ok: true; readonly absolute: string }
  | { readonly ok: false; readonly detail: string }

export const validateAndNormalizePathOperand = (
  raw: string,
  cwd: string,
  env: CrossOsEnv,
): ValidatedPathOperand => {
  if (raw.includes("\0") || CTRL_CHARS.test(raw)) {
    return { ok: false, detail: "path operand contains null or control characters" }
  }
  if (raw.trim() === "") {
    return { ok: false, detail: "path operand is empty" }
  }
  const uri = validateFileUriToPath(raw, env.platform)
  if (!uri.ok) return uri
  if (uri.value === raw && UNEXPANDABLE_TILDE.test(raw)) {
    return { ok: false, detail: "unexpandable tilde-user path operand" }
  }
  return { ok: true, absolute: pathFor(env.platform).resolve(cwd, expandHomePath(uri.value, env)) }
}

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
  if (input.action === "grep" || input.action === "shell") return undefined
  if (input.resources.length === 0) return undefined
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
