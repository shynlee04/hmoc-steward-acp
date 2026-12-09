import type { ProviderAuthKind, ProviderSummaryView } from "./protocol/provider-rpc"

export type HarnessAuthMethodValue = "oauth-personal" | "oauth-enterprise" | "oauth" | "api-key" | "command" | "external"

export interface HarnessAuthMethodOption {
  readonly value: HarnessAuthMethodValue
  readonly label: string
}

export interface HarnessUiDescriptor {
  readonly harnessId: string
  readonly glyph: string
  readonly defaultAuthKind: ProviderAuthKind
  readonly defaultAuthMethod: HarnessAuthMethodValue
  readonly authMethodOptions: readonly HarnessAuthMethodOption[]
  readonly signInMethodTitle: string
  readonly signInGuidance: string
  readonly showFromSourceOption: boolean
  readonly defaultRuntimeVariant?: "cli" | "language-server"
  readonly runtimeVariantLabels?: {
    readonly description: string
    readonly options: ReadonlyArray<{ readonly value: "cli" | "language-server"; readonly label: string }>
  }
  readonly fallbackAccountLabel?: {
    readonly compact: string
    readonly detailed: string
  }
}

const DEFAULT_SIGN_IN_GUIDANCE =
  "Sign in through OpenCode /connect for native multi-account management, or use Steward-local per-account storage via the official vendor CLI or a write-only harness-scoped API key."

const FALLBACK_AUTH_OPTIONS: readonly HarnessAuthMethodOption[] = [
  { value: "command", label: "CLI login command" },
  { value: "api-key", label: "API key" },
  { value: "external", label: "Existing CLI session" },
]

const HARNESS_UI_DESCRIPTORS: Readonly<Record<string, HarnessUiDescriptor>> = {
  antigravity: {
    harnessId: "antigravity",
    glyph: "▲",
    defaultAuthKind: "oauth-personal",
    defaultAuthMethod: "oauth-personal",
    authMethodOptions: [
      { value: "oauth-personal", label: "Google account" },
      { value: "oauth-enterprise", label: "Gemini Enterprise" },
      { value: "api-key", label: "Gemini API key" },
      { value: "command", label: "CLI login command" },
    ],
    signInMethodTitle: "Google account / Gemini Enterprise",
    signInGuidance:
      "Sign in through OpenCode /connect or Steward-local isolated agy OAuth for Google account and Gemini Enterprise plans. Gemini API key charges per use to your key or Google Cloud project.",
    showFromSourceOption: false,
    fallbackAccountLabel: {
      compact: "Google",
      detailed: "Google account",
    },
  },
  devin: {
    harnessId: "devin",
    glyph: "◆",
    defaultAuthKind: "oauth-browser",
    defaultAuthMethod: "oauth",
    authMethodOptions: [
      { value: "oauth", label: "Devin account (CLI login)" },
      { value: "api-key", label: "Devin API key" },
      { value: "external", label: "Existing CLI session" },
    ],
    signInMethodTitle: "Vendor CLI OAuth",
    signInGuidance: DEFAULT_SIGN_IN_GUIDANCE,
    showFromSourceOption: false,
  },
  "claude-acp": {
    harnessId: "claude-acp",
    glyph: "✦",
    defaultAuthKind: "oauth-browser",
    defaultAuthMethod: "oauth",
    authMethodOptions: [
      { value: "oauth", label: "Claude account (CLI login)" },
      { value: "api-key", label: "Anthropic API key" },
      { value: "external", label: "Existing CLI session" },
    ],
    signInMethodTitle: "Vendor CLI OAuth",
    signInGuidance: DEFAULT_SIGN_IN_GUIDANCE,
    showFromSourceOption: true,
  },
  cursor: {
    harnessId: "cursor",
    glyph: "◇",
    defaultAuthKind: "oauth-browser",
    defaultAuthMethod: "oauth",
    authMethodOptions: [
      { value: "oauth", label: "Cursor / Grok Build account (CLI login)" },
      { value: "api-key", label: "Cursor / xAI API key" },
      { value: "external", label: "Existing CLI session" },
    ],
    signInMethodTitle: "Vendor CLI OAuth",
    signInGuidance: DEFAULT_SIGN_IN_GUIDANCE,
    showFromSourceOption: false,
  },
  "github-copilot": {
    harnessId: "github-copilot",
    glyph: "◎",
    defaultAuthKind: "oauth-browser",
    defaultAuthMethod: "oauth",
    authMethodOptions: [
      { value: "oauth", label: "GitHub account (OAuth)" },
      { value: "api-key", label: "GitHub token" },
      { value: "external", label: "Existing CLI session" },
    ],
    signInMethodTitle: "Vendor CLI OAuth",
    signInGuidance: DEFAULT_SIGN_IN_GUIDANCE,
    showFromSourceOption: false,
    defaultRuntimeVariant: "cli",
    runtimeVariantLabels: {
      description: "Choose CLI (@github/copilot --acp) or Language Server (copilot-language-server --acp).",
      options: [
        { value: "cli", label: "Copilot CLI (@github/copilot --acp)" },
        { value: "language-server", label: "Copilot Language Server (copilot-language-server --acp)" },
      ],
    },
  },
}

export const harnessUiDescriptor = (harnessId: string): HarnessUiDescriptor =>
  HARNESS_UI_DESCRIPTORS[harnessId] ?? {
    harnessId,
    glyph: "▸",
    defaultAuthKind: "external",
    defaultAuthMethod: "external",
    authMethodOptions: FALLBACK_AUTH_OPTIONS,
    signInMethodTitle: "Vendor CLI session",
    signInGuidance: DEFAULT_SIGN_IN_GUIDANCE,
    showFromSourceOption: false,
  }

// Mirrors the profile supply-chain policy (supportsOpenSourceUpdate in
// harness-profile): the RPC refuses fromSource exactly when it is false,
// so descriptors must never offer an action the server always refuses.
// Parity is locked by test (provider-settings-surfaces) — this module is
// bundled into the GUI, which cannot import the Node profile graph.
export const supportsFromSourceUi = (harnessId: string): boolean =>
  harnessUiDescriptor(harnessId).showFromSourceOption

export const authKindForHarness = (harnessId: string, pluginSignIn: boolean): ProviderAuthKind =>
  !pluginSignIn ? "external" : (HARNESS_UI_DESCRIPTORS[harnessId]?.defaultAuthKind ?? "oauth-browser")

export const authMethodForSummary = (
  summary: Pick<ProviderSummaryView, "harnessId" | "authKind">,
): HarnessAuthMethodValue => {
  const known = HARNESS_UI_DESCRIPTORS[summary.harnessId]
  switch (summary.authKind) {
    case "api-key":
      return "api-key"
    case "command":
      return "command"
    case "oauth-personal":
      return known?.defaultAuthMethod === "oauth-personal" ? "oauth-personal" : "oauth"
    case "oauth-browser":
      return "oauth"
    case "external":
      return "external"
    default:
      return known?.defaultAuthMethod ?? "external"
  }
}

export const signInMethodTitleFor = (
  summary: Pick<ProviderSummaryView, "harnessId" | "authKind">,
): string => {
  const known = HARNESS_UI_DESCRIPTORS[summary.harnessId]
  if (known !== undefined && known.defaultAuthKind === "oauth-personal") {
    return known.signInMethodTitle
  }
  if (summary.authKind === "oauth-browser") return "Vendor CLI OAuth"
  if (summary.authKind === "api-key") return "Harness API key"
  return "Vendor CLI session"
}
