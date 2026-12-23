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

// These anchors limit the floor and blanket universal allows; only an explicit
// narrow host `allow` rule may override a protected anchor.
export const PROTECTED_PERMISSION_ANCHORS: readonly string[] = [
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
  "**/.devin",
  "**/.devin/**",
  "**/.config/devin/**",
  "**/.antigravity",
  "**/.antigravity/**",
  "**/.config/antigravity/**",
  "**/.gemini",
  "**/.gemini/**",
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
  ...STEWARD_DATA_IDS.flatMap(id => [
    `**/${id}/provider-secrets.json`,
    `**/${id}/accounts`,
    `**/${id}/accounts/**`,
    ...["opencode", "Library/Application Support", "AppData/Roaming", "AppData/Local"]
      .flatMap(parent => [`**/${parent}/${id}`, `**/${parent}/${id}/**`]),
  ]),
  "**/Library/Application Support/opencode/**",
  "**/AppData/Roaming/opencode",
  "**/AppData/Roaming/opencode/**",
  "**/AppData/Local/opencode",
  "**/AppData/Local/opencode/**",
  "**/.claude",
  "**/.claude/**",
  "**/.claude.json",
  "**/.config/claude/**",
  "**/.cursor",
  "**/.cursor/**",
  "**/.config/cursor/**",
  "**/.grok",
  "**/.grok/**",
  "**/.config/grok/**",
  "**/.copilot",
  "**/.copilot/**",
  "**/.config/copilot/**",
  "**/.config/github-copilot/**",
  "**/.codex",
  "**/.codex/**",
  "**/.config/codex/**",
]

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
const SHELL_DOT_ANCHOR_RE = /^\.(?:env(?:\.|$)|git(?:-credentials)?$|ssh$|aws$|gnupg$|gemini$|netrc$|npmrc$|vault-token$|pypirc$|claude(?:\.json)?$|cursor$|grok$|devin$|antigravity$|copilot$|codex$)/i

const isCandidateShellPath = (token: string): boolean => {
  if (token === "" || token === "." || token === ".." || token === "*" || token.startsWith("-")) return false
  return token.startsWith("~") || token.includes("/") || token.includes("\\") ||
    /^file:/i.test(token) || SHELL_DOT_ANCHOR_RE.test(token)
}

export const extractShellPathTokens = (command: string): readonly string[] => {
  const tokens = new Set<string>()
  const pending = [command]
  for (const text of pending) {
    for (const match of text.matchAll(SHELL_OPERANDS)) {
      const quoted = match[1] ?? match[2]?.replaceAll('\\"', '"') ?? match[3]
      const operand = (quoted ?? match[0]).trim()
      if (isCandidateShellPath(operand)) tokens.add(operand)
      const eq = operand.indexOf("=")
      if (eq > 0) {
        const value = operand.slice(eq + 1).trim()
        if (isCandidateShellPath(value)) tokens.add(value)
      }
      // A quote can delimit either a path with spaces or a nested command.
      if (quoted !== undefined && SHELL_OPERAND_BOUNDARY.test(quoted)) pending.push(quoted)
    }
  }
  return [...tokens]
}

