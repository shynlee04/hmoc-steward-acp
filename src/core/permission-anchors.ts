import type { ProtectedAnchors } from "./harness-bundle"

export interface StockPermissionRuleLike {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
  readonly provenance?: string
}

export type StockEnvTripletRule = readonly [string, string, "allow" | "deny" | "ask"]

// Exact OpenCode v2.4.6 `Agent.Info.default` baseline `.env` triplet
// (`packages/schema/src/agent.ts:56-60`). Stripped ONLY when computing
// `explicitRestrictedActionClasses` / `harnessOwnedPolicy` so stock sessions
// stay Harness-owned without removing runtime `.env` enforcement.
export const STOCK_DEFAULT_HOST_ENV_TRIPLET: readonly [StockEnvTripletRule, StockEnvTripletRule, StockEnvTripletRule] = [
  ["read", "*.env", "ask"],
  ["read", "*.env.*", "ask"],
  ["read", "*.env.example", "allow"],
] as const

const matchesStockEnvSlot = (
  rule: StockPermissionRuleLike | undefined,
  slotIndex: 0 | 1 | 2,
): boolean => {
  if (rule === undefined || rule.provenance !== "role-or-operator") return false
  const [action, resource, effect] = STOCK_DEFAULT_HOST_ENV_TRIPLET[slotIndex]
  return rule.action === action && rule.resource === resource && rule.effect === effect
}

export const isStockDefaultHostEnvRule = (
  rules: readonly StockPermissionRuleLike[],
  index: number,
): boolean => {
  if (index < 0 || index >= rules.length) return false
  for (const offset of [0, 1, 2] as const) {
    const start = index - offset
    if (start < 0 || start + 2 >= rules.length) continue
    if (
      matchesStockEnvSlot(rules[start], 0) &&
      matchesStockEnvSlot(rules[start + 1], 1) &&
      matchesStockEnvSlot(rules[start + 2], 2)
    ) {
      return true
    }
  }
  return false
}

export const stripStockDefaultHostEnvRules = <T extends StockPermissionRuleLike>(
  rules: readonly T[],
): readonly T[] => {
  const out: T[] = []
  for (let i = 0; i < rules.length; ) {
    if (
      i + 2 < rules.length &&
      matchesStockEnvSlot(rules[i], 0) &&
      matchesStockEnvSlot(rules[i + 1], 1) &&
      matchesStockEnvSlot(rules[i + 2], 2)
    ) {
      i += 3
      continue
    }
    const item = rules[i]
    if (item !== undefined) out.push(item)
    i += 1
  }
  return out
}

export const LEGACY_PLUGIN_ID = "hivemind-steward-oc-devin"
export const PLUGIN_ID = "hmoc-steward-acp"

export const STEWARD_DATA_IDS = Object.freeze([LEGACY_PLUGIN_ID, PLUGIN_ID] as const)

// Generic host-credential anchors limiting the floor and blanket universal allows;
// Harness-specific anchors are merged from registered bundles at composition time.
export const PROTECTED_PERMISSION_ANCHORS: readonly string[] = Object.freeze([
  "**/.env",
  "**/.env.*",
  "**/.git",
  "**/.git/**",
  "**/.ssh",
  "**/.ssh/**",
  "**/.aws",
  "**/.aws/**",
  "**/.gnupg",
  "**/.gnupg/**",
  "**/.local/share/opencode/**",
  "**/.config/opencode/**",
  "**/.netrc",
  "**/.git-credentials",
  "**/.npmrc",
  "**/.docker/config.json",
  "**/.config/gh/hosts.yml",
  "**/.kube/config",
  "**/.vault-token",
  "**/.pypirc",
  "**/.config/gcloud/credentials.db",
  "**/.config/gcloud/application_default_credentials.json",
  "**/.azure/accessTokens.json",
  "**/.azure/msal_token_cache.json",
  ...STEWARD_DATA_IDS.flatMap((id) => [
    `**/${id}/provider-secrets.json`,
    `**/${id}/accounts`,
    `**/${id}/accounts/**`,
    ...["opencode", "Library/Application Support", "AppData/Roaming", "AppData/Local"]
      .flatMap((parent) => [`**/${parent}/${id}`, `**/${parent}/${id}/**`]),
  ]),
  "**/Library/Application Support/opencode/**",
  "**/AppData/Roaming/opencode",
  "**/AppData/Roaming/opencode/**",
  "**/AppData/Local/opencode",
  "**/AppData/Local/opencode/**",
  "**/.codex",
  "**/.codex/**",
  "**/.config/codex/**",
])

export const GENERIC_PROTECTED_ANCHORS: ProtectedAnchors = Object.freeze({
  globs: PROTECTED_PERMISSION_ANCHORS,
  shellDotAnchors: Object.freeze([
    ".env",
    ".git",
    ".git-credentials",
    ".ssh",
    ".aws",
    ".gnupg",
    ".netrc",
    ".npmrc",
    ".vault-token",
    ".pypirc",
    ".codex",
  ]),
  homeTails: Object.freeze([
    "Library/Application Support/opencode",
    ...STEWARD_DATA_IDS.map((id) => `Library/Application Support/${id}`),
    ".ssh",
    ".aws",
    ".gnupg",
    ".codex",
    ".config/codex",
  ]),
  xdgTails: Object.freeze(["codex"]),
})

const normalizeShellDotAnchor = (raw: string): string | undefined => {
  const trimmed = raw.trim()
  if (trimmed === "" || /[\s/\\\0\p{Cc}]/u.test(trimmed)) return undefined
  const body = trimmed.startsWith(".") ? trimmed.slice(1) : trimmed
  return body === "" ? undefined : `.${body}`
}

const dedupeNonEmpty = (values: readonly string[]): readonly string[] => {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const trimmed = raw.trim()
    if (trimmed === "" || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return Object.freeze(out)
}

export const mergeProtectedAnchors = (
  extras: readonly ProtectedAnchors[] = [],
): ProtectedAnchors => {
  const globs = [...GENERIC_PROTECTED_ANCHORS.globs]
  const dotNames = [...GENERIC_PROTECTED_ANCHORS.shellDotAnchors]
  const homeTails = [...GENERIC_PROTECTED_ANCHORS.homeTails]
  const xdgTails = [...GENERIC_PROTECTED_ANCHORS.xdgTails]
  for (const item of extras) {
    globs.push(...item.globs)
    for (const dot of item.shellDotAnchors) {
      const normalized = normalizeShellDotAnchor(dot)
      if (normalized !== undefined) dotNames.push(normalized)
    }
    homeTails.push(...item.homeTails)
    xdgTails.push(...item.xdgTails)
  }
  return Object.freeze({
    globs: dedupeNonEmpty(globs),
    shellDotAnchors: dedupeNonEmpty(dotNames),
    homeTails: dedupeNonEmpty(homeTails),
    xdgTails: dedupeNonEmpty(xdgTails),
  })
}

export const NATIVE_NON_SPLIT_KINDS: ReadonlySet<string> = new Set([
  "execute",
  "read",
  "search",
  "edit",
  "write",
  "delete",
  "move",
])

const TOOL_KIND_ACTIONS: Readonly<Record<string, string>> = {
  execute: "shell",
  read: "read",
  search: "grep",
  fetch: "webfetch",
  edit: "edit",
  write: "edit",
  delete: "edit",
  move: "edit",
}

export const foreignToolKindHostAction = (kind: unknown, permissionPrefix: string): string => {
  const name = typeof kind === "string" && kind.length > 0 ? kind : undefined
  if (name === undefined) return `${permissionPrefix}tool`
  const key = name.toLowerCase()
  return Object.hasOwn(TOOL_KIND_ACTIONS, key) ? TOOL_KIND_ACTIONS[key]! : `${permissionPrefix}${name}`
}

export const INTERACTIVE_ASK_CLASSES = [
  "edit",
  "shell",
  "read",
  "grep",
  "webfetch",
  "external_directory",
  "list",
  "glob",
  "websearch",
  "skill",
  "*",
] as const

const SHELL_OPERANDS = /'([^']*)'|"((?:\\.|[^"\\])*)"|`([^`]*)`|[^\s"'`|;&()<>]+/g
const SHELL_OPERAND_BOUNDARY = /[\s"'`|;&()<>]/
const SHELL_DOT_ANCHOR_RE = /^\.(?:env(?:\.|$)|git(?:-credentials)?$|ssh$|aws$|gnupg$|netrc$|npmrc$|vault-token$|pypirc$|codex$)/i

const escapeRegexLiteral = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const buildExtraShellDotRegex = (extraShellDotAnchors: readonly string[] | undefined): RegExp | undefined => {
  if (extraShellDotAnchors === undefined || extraShellDotAnchors.length === 0) return undefined
  const bodies: string[] = []
  const seen = new Set<string>()
  for (const raw of extraShellDotAnchors) {
    const normalized = normalizeShellDotAnchor(raw)
    if (normalized === undefined) continue
    const body = normalized.slice(1).toLowerCase()
    if (seen.has(body)) continue
    seen.add(body)
    bodies.push(escapeRegexLiteral(body))
  }
  return bodies.length === 0 ? undefined : new RegExp(`^\\.(?:${bodies.join("|")})$`, "i")
}

const isCandidateShellPath = (token: string, extraDotRe: RegExp | undefined): boolean => {
  if (token === "" || token === "." || token === ".." || token === "*" || token.startsWith("-")) return false
  return (
    token.startsWith("~") ||
    token.includes("/") ||
    token.includes("\\") ||
    /^file:/i.test(token) ||
    SHELL_DOT_ANCHOR_RE.test(token) ||
    (extraDotRe !== undefined && extraDotRe.test(token))
  )
}

export const extractShellPathTokens = (
  command: string,
  extraShellDotAnchors?: readonly string[],
): readonly string[] => {
  const extraDotRe = buildExtraShellDotRegex(extraShellDotAnchors)
  const tokens = new Set<string>()
  const pending = [command]
  for (const text of pending) {
    for (const match of text.matchAll(SHELL_OPERANDS)) {
      const quoted = match[1] ?? match[2]?.replaceAll('\\"', '"') ?? match[3]
      const operand = (quoted ?? match[0]).trim()
      if (isCandidateShellPath(operand, extraDotRe)) tokens.add(operand)
      const eq = operand.indexOf("=")
      if (eq > 0) {
        const value = operand.slice(eq + 1).trim()
        if (isCandidateShellPath(value, extraDotRe)) tokens.add(value)
      }
      // A quote can delimit either a path with spaces or a nested command.
      if (quoted !== undefined && SHELL_OPERAND_BOUNDARY.test(quoted)) pending.push(quoted)
    }
  }
  return [...tokens]
}

