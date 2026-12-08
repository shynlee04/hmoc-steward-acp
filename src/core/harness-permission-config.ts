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
  "**/.devin/**",
  "**/.config/devin/**",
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
  "**/hivemind-steward-oc-devin/provider-secrets.json",
  "**/hivemind-steward-oc-devin/accounts/**",
  "**/Library/Application Support/opencode/**",
  "**/Library/Application Support/hivemind-steward-oc-devin/**",
  "**/.claude",
  "**/.claude/**",
  "**/.claude.json",
  "**/.config/claude/**",
  "**/.cursor",
  "**/.cursor/**",
  "**/.config/cursor/**",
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

const SHELL_PATH_TOKEN_RE = /(?:^|[\\/])|\.[A-Za-z0-9_-]+$/
const SHELL_DOT_ANCHOR_RE = /^\.(?:env(?:\.|$)|git(?:-credentials)?$|ssh$|aws$|gnupg$|gemini$|netrc$|npmrc$|vault-token$|pypirc$|claude(?:\.json)?$|cursor$|copilot$|codex$)/i

const stripShellQuotes = (raw: string): string => {
  const trimmed = raw.trim().replace(/^[<>]+|^[0-9]&?[<>]+|^&[<>]+/, "")
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

const isCandidateShellPath = (token: string): boolean => {
  if (token === "" || token === "." || token === ".." || token === "*" || token.startsWith("-")) return false
  if (token.startsWith("~") || token.startsWith("/") || token.startsWith("./") || token.startsWith("../")) return true
  if (/^[A-Za-z]:[\\/]/.test(token) || /^file:/i.test(token)) return true
  if (token.includes("/") || token.includes("\\")) return SHELL_PATH_TOKEN_RE.test(token)
  return SHELL_DOT_ANCHOR_RE.test(token)
}

export const extractShellPathTokens = (command: string): readonly string[] => {
  const tokens: string[] = []
  const matches = command.match(/"[^"]*"|'[^']*'|[^\s|;&()<>]+/g) ?? []
  for (const part of matches) {
    const cleaned = stripShellQuotes(part)
    if (cleaned === "") continue
    const eqIdx = cleaned.indexOf("=")
    const candidates = eqIdx > 0 && eqIdx < cleaned.length - 1
      ? [cleaned, stripShellQuotes(cleaned.slice(eqIdx + 1))]
      : [cleaned]
    for (const cand of candidates) {
      if (isCandidateShellPath(cand)) tokens.push(cand)
    }
  }
  return [...new Set(tokens)]
}

export interface HarnessPermissionsFacetConfig {
  readonly id: string
  readonly askingValue: string
}

export type HarnessAskingPosture =
  | {
    readonly kind: "mode"
    readonly askingModes: readonly string[]
    readonly coveredAskClasses: readonly string[]
    readonly requiresLiveModeVerification: boolean
  }
  | {
    readonly kind: "default-interactive"
    readonly coveredAskClasses: readonly string[]
  }
  | {
    readonly kind: "permissions-facet"
    readonly facet: HarnessPermissionsFacetConfig
    readonly coveredAskClasses: readonly string[]
  }

export interface HarnessPermissionMetadata {
  readonly harnessId: string
  readonly delegatedModes: readonly string[]
  readonly planModes: readonly string[]
  readonly askingModes: readonly string[]
  readonly readOnlyQaModes: readonly string[]
  readonly autoApprovingModes: readonly string[]
  readonly permissionsFacet?: HarnessPermissionsFacetConfig
  readonly askingPosture: HarnessAskingPosture
}

const ACP_MODE_URI_PREFIX = "https://agentclientprotocol.com/protocol/session-modes#"

export const HARNESS_PERMISSION_METADATA: Readonly<Record<string, HarnessPermissionMetadata>> = Object.freeze({
  devin: Object.freeze({
    harnessId: "devin",
    delegatedModes: Object.freeze(["accept-edits", "smart", "bypass"]),
    planModes: Object.freeze(["plan"]),
    askingModes: Object.freeze(["normal"]),
    readOnlyQaModes: Object.freeze(["ask"]),
    autoApprovingModes: Object.freeze(["accept-edits", "smart", "bypass", "autonomous"]),
    askingPosture: Object.freeze({
      kind: "mode",
      askingModes: Object.freeze(["normal"]),
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
      requiresLiveModeVerification: true,
    }),
  }),
  antigravity: Object.freeze({
    harnessId: "antigravity",
    delegatedModes: Object.freeze(["default"]),
    planModes: Object.freeze(["plan"]),
    askingModes: Object.freeze(["default"]),
    readOnlyQaModes: Object.freeze([]),
    autoApprovingModes: Object.freeze(["yolo", "auto", "auto_edit", "accept-edits"]),
    askingPosture: Object.freeze({
      kind: "mode",
      askingModes: Object.freeze(["default"]),
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
      requiresLiveModeVerification: false,
    }),
  }),
  "claude-acp": Object.freeze({
    harnessId: "claude-acp",
    delegatedModes: Object.freeze(["auto", "default"]),
    planModes: Object.freeze(["plan"]),
    askingModes: Object.freeze(["default"]),
    readOnlyQaModes: Object.freeze([]),
    autoApprovingModes: Object.freeze(["auto", "acceptEdits", "accept-edits", "bypassPermissions", "dontAsk"]),
    askingPosture: Object.freeze({
      kind: "mode",
      askingModes: Object.freeze(["default"]),
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
      requiresLiveModeVerification: false,
    }),
  }),
  cursor: Object.freeze({
    harnessId: "cursor",
    delegatedModes: Object.freeze(["agent", "default"]),
    planModes: Object.freeze(["plan"]),
    askingModes: Object.freeze([]),
    readOnlyQaModes: Object.freeze(["ask"]),
    autoApprovingModes: Object.freeze(["auto", "accept-edits", "yolo", "bypass"]),
    askingPosture: Object.freeze({
      kind: "default-interactive",
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    }),
  }),
  "github-copilot": Object.freeze({
    harnessId: "github-copilot",
    delegatedModes: Object.freeze([`${ACP_MODE_URI_PREFIX}agent`, "agent", "default"]),
    planModes: Object.freeze([`${ACP_MODE_URI_PREFIX}plan`, "plan"]),
    askingModes: Object.freeze([]),
    readOnlyQaModes: Object.freeze([]),
    autoApprovingModes: Object.freeze([`${ACP_MODE_URI_PREFIX}autopilot`, "autopilot", "auto", "on"]),
    permissionsFacet: Object.freeze({ id: "allow_all", askingValue: "off" }),
    askingPosture: Object.freeze({
      kind: "permissions-facet",
      facet: Object.freeze({ id: "allow_all", askingValue: "off" }),
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    }),
  }),
})

export const harnessPermissionMetadataFor = (harnessId: string): HarnessPermissionMetadata | undefined =>
  Object.hasOwn(HARNESS_PERMISSION_METADATA, harnessId) ? HARNESS_PERMISSION_METADATA[harnessId] : undefined

const modeSlug = (mode: string): string => {
  const trimmed = mode.trim()
  const hash = trimmed.lastIndexOf("#")
  return (hash === -1 ? trimmed : trimmed.slice(hash + 1)).toLowerCase()
}

const modeIdMatchesCandidate = (actual: string, candidate: string): boolean => {
  const a = actual.trim()
  const c = candidate.trim()
  if (a === "" || c === "") return false
  if (a === c) return true
  if (a.startsWith(ACP_MODE_URI_PREFIX) || c.startsWith(ACP_MODE_URI_PREFIX)) {
    return modeSlug(a) === modeSlug(c)
  }
  return false
}

const GLOBAL_REJECTED_ASKING_SLUGS: ReadonlySet<string> = new Set([
  "ask",
  "accept-edits",
  "acceptedits",
  "auto",
  "auto_edit",
  "yolo",
  "bypass",
  "bypasspermissions",
  "autonomous",
  "autopilot",
  "smart",
  "dontask",
])

export const isRejectedAskingMode = (mode: string, harnessId?: string): boolean => {
  const trimmed = mode.trim()
  if (trimmed === "") return true
  const slug = modeSlug(trimmed)
  if (GLOBAL_REJECTED_ASKING_SLUGS.has(slug)) return true
  const meta = harnessId === undefined ? undefined : harnessPermissionMetadataFor(harnessId)
  if (meta === undefined) return false
  return (
    meta.readOnlyQaModes.some((candidate) => modeIdMatchesCandidate(trimmed, candidate) || modeSlug(candidate) === slug) ||
    meta.autoApprovingModes.some((candidate) => modeIdMatchesCandidate(trimmed, candidate) || modeSlug(candidate) === slug)
  )
}

export type AskingCoverageSupportVerdict =
  | {
    readonly kind: "supported"
    readonly channelId: "asking-mode" | "permissions-facet-asking"
    readonly coveredActions: readonly string[]
    readonly evidence: string
  }
  | {
    readonly kind: "unsupported"
    readonly reason:
      | "permission-mediation-unavailable"
      | "mode-not-asking"
      | "asking-mode-unadvertised"
      | "permissions-facet-not-asking"
    readonly detail: string
  }

export const evaluateAskingCoverageSupport = (input: {
  readonly harness: string
  readonly mode?: string
  readonly permissionMediationAvailable: boolean
  readonly availableModeIds?: readonly string[]
  readonly permissionsFacetValue?: string
}): AskingCoverageSupportVerdict => {
  if (!input.permissionMediationAvailable) {
    return {
      kind: "unsupported",
      reason: "permission-mediation-unavailable",
      detail: `${input.harness} asking mediation requires a wired host permission bridge`,
    }
  }
  if (input.mode !== undefined && isRejectedAskingMode(input.mode, input.harness)) {
    return {
      kind: "unsupported",
      reason: "mode-not-asking",
      detail: `${input.harness} mode "${input.mode}" is auto-approving or read-only Q&A, never asking coverage`,
    }
  }
  const meta = harnessPermissionMetadataFor(input.harness)
  if (meta === undefined) {
    if (input.mode === undefined) {
      return {
        kind: "unsupported",
        reason: "mode-not-asking",
        detail: `${input.harness} did not declare an asking mode`,
      }
    }
    if (
      input.availableModeIds !== undefined &&
      !input.availableModeIds.some((avail) => modeIdMatchesCandidate(avail, input.mode!))
    ) {
      return {
        kind: "unsupported",
        reason: "asking-mode-unadvertised",
        detail: `${input.harness} live availableModes [${input.availableModeIds.join(", ") || "none"}] omits "${input.mode}"`,
      }
    }
    return {
      kind: "supported",
      channelId: "asking-mode",
      coveredActions: INTERACTIVE_ASK_CLASSES,
      evidence: `${input.harness} asserted asking mode "${input.mode}" with host session/request_permission mediation`,
    }
  }
  switch (meta.askingPosture.kind) {
    case "permissions-facet": {
      const { facet, coveredAskClasses } = meta.askingPosture
      if (input.permissionsFacetValue !== facet.askingValue) {
        return {
          kind: "unsupported",
          reason: "permissions-facet-not-asking",
          detail: `${input.harness} requires ${facet.id}="${facet.askingValue}" for asking coverage (observed "${input.permissionsFacetValue ?? "unset"}")`,
        }
      }
      return {
        kind: "supported",
        channelId: "permissions-facet-asking",
        coveredActions: coveredAskClasses,
        evidence: `${input.harness} asserted ${facet.id}="${facet.askingValue}" with host session/request_permission mediation`,
      }
    }
    case "default-interactive": {
      if (
        input.mode !== undefined &&
        input.availableModeIds !== undefined &&
        !input.availableModeIds.some((avail) => modeIdMatchesCandidate(avail, input.mode!))
      ) {
        return {
          kind: "unsupported",
          reason: "asking-mode-unadvertised",
          detail: `${input.harness} live availableModes [${input.availableModeIds.join(", ") || "none"}] omits "${input.mode}"`,
        }
      }
      return {
        kind: "supported",
        channelId: "asking-mode",
        coveredActions: meta.askingPosture.coveredAskClasses,
        evidence: `${input.harness} default interactive asking posture with host session/request_permission mediation`,
      }
    }
    case "mode": {
      const { askingModes, coveredAskClasses, requiresLiveModeVerification } = meta.askingPosture
      if (input.mode === undefined || !askingModes.some((m) => modeIdMatchesCandidate(input.mode!, m))) {
        return {
          kind: "unsupported",
          reason: "mode-not-asking",
          detail: `${input.harness} mode "${input.mode ?? "(none)"}" is not in declared askingModes [${askingModes.join(", ")}]`,
        }
      }
      if (requiresLiveModeVerification) {
        if (
          input.availableModeIds === undefined ||
          !input.availableModeIds.some((avail) => modeIdMatchesCandidate(avail, input.mode!))
        ) {
          return {
            kind: "unsupported",
            reason: "asking-mode-unadvertised",
            detail: `${input.harness} asking mode "${input.mode}" is not live-advertised in availableModes [${input.availableModeIds?.join(", ") ?? "unverified"}]`,
          }
        }
      } else if (
        input.availableModeIds !== undefined &&
        !input.availableModeIds.some((avail) => modeIdMatchesCandidate(avail, input.mode!))
      ) {
        return {
          kind: "unsupported",
          reason: "asking-mode-unadvertised",
          detail: `${input.harness} live availableModes [${input.availableModeIds.join(", ") || "none"}] omits "${input.mode}"`,
        }
      }
      return {
        kind: "supported",
        channelId: "asking-mode",
        coveredActions: coveredAskClasses,
        evidence: `${input.harness} verified asking mode "${input.mode}" with host session/request_permission mediation`,
      }
    }
  }
}
