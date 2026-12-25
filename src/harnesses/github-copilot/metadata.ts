import { defineHarnessAdapter, type HarnessAdapter, type HarnessUiDescriptor, type ProtectedAnchors } from "../../core/index"
import {
  ACP_SESSION_MODE_URI_PREFIX,
  INTERACTIVE_ASK_CLASSES,
  type HarnessPermissionMetadata,
} from "../../core/harness-permission-config"

export const githubCopilotAdapter: HarnessAdapter = defineHarnessAdapter({
  id: "github-copilot",
  displayName: "GitHub Copilot",
  wireProtocol: 1,
})

export const GITHUB_COPILOT_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "github-copilot",
  delegatedMode: "default",
  delegatedModes: Object.freeze([`${ACP_SESSION_MODE_URI_PREFIX}agent`, "agent", "default"]),
  planMode: "plan",
  planModes: Object.freeze([`${ACP_SESSION_MODE_URI_PREFIX}plan`, "plan"]),
  readOnlyQaModes: Object.freeze([]),
  autoApprovingModes: Object.freeze([`${ACP_SESSION_MODE_URI_PREFIX}autopilot`, "autopilot", "auto", "on"]),
  askingPosture: Object.freeze({
    kind: "permissions-facet",
    facet: Object.freeze({ id: "allow_all", askingValue: "off" }),
    coveredAskClasses: INTERACTIVE_ASK_CLASSES,
  }),
})

export const GITHUB_COPILOT_PROTECTED_ANCHORS: ProtectedAnchors = Object.freeze({
  globs: Object.freeze([
    "**/.copilot",
    "**/.copilot/**",
    "**/.config/copilot",
    "**/.config/copilot/**",
    "**/.config/github-copilot",
    "**/.config/github-copilot/**",
  ]),
  shellDotAnchors: Object.freeze([".copilot"]),
  homeTails: Object.freeze([".copilot", ".config/copilot", ".config/github-copilot"]),
  xdgTails: Object.freeze(["copilot", "github-copilot"]),
})

export const GITHUB_COPILOT_DIAGNOSTIC_LABEL = "GitHub Copilot (github-copilot)"

export const GITHUB_COPILOT_UI_DESCRIPTOR: HarnessUiDescriptor = Object.freeze({
  harnessId: "github-copilot",
  glyph: "◎",
  defaultAuthKind: "oauth-browser",
  defaultAuthMethod: "oauth",
  authMethodOptions: Object.freeze([
    Object.freeze({ value: "oauth", label: "GitHub account (OAuth)" }),
    Object.freeze({ value: "api-key", label: "GitHub token" }),
    Object.freeze({ value: "external", label: "Existing CLI session" }),
  ]),
  signInMethodTitle: "Vendor CLI OAuth",
  signInGuidance:
    "Sign in through OpenCode /connect or the official GitHub Copilot CLI for your GitHub Copilot subscription, or supply a write-only GitHub token (uses your Copilot plan quota, not pay-per-token API billing).",
  showFromSourceOption: false,
  defaultRuntimeVariant: "cli",
  runtimeVariantLabels: Object.freeze({
    description: "Choose CLI (@github/copilot --acp) or Language Server (copilot-language-server --acp).",
    options: Object.freeze([
      Object.freeze({ value: "cli", label: "Copilot CLI (@github/copilot --acp)" }),
      Object.freeze({ value: "language-server", label: "Copilot Language Server (copilot-language-server --acp)" }),
    ]),
  }),
})
