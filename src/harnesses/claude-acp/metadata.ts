import { defineHarnessAdapter, type HarnessAdapter, type HarnessUiDescriptor, type ProtectedAnchors } from "../../core/index"
import { INTERACTIVE_ASK_CLASSES, type HarnessPermissionMetadata } from "../../core/harness-permission-config"

export const claudeAcpAdapter: HarnessAdapter = defineHarnessAdapter({
  id: "claude-acp",
  displayName: "Claude Agent ACP",
  wireProtocol: 1,
})

export const CLAUDE_ACP_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "claude-acp",
  delegatedMode: "default",
  // Default first: candidates precede the primary in modeCandidateList.
  delegatedModes: Object.freeze(["default", "auto"]),
  planMode: "plan",
  planModes: Object.freeze(["plan"]),
  readOnlyQaModes: Object.freeze([]),
  autoApprovingModes: Object.freeze(["auto", "acceptEdits", "bypassPermissions"]),
  requireObservedExitFromAuto: true,
  askingPosture: Object.freeze({
    kind: "mode",
    askingMode: "default",
    askingModes: Object.freeze(["default"]),
    coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    requiresLiveModeVerification: false,
  }),
})

export const CLAUDE_ACP_PROTECTED_ANCHORS: ProtectedAnchors = Object.freeze({
  globs: Object.freeze([
    "**/.claude",
    "**/.claude/**",
    "**/.claude.json",
    "**/.config/claude",
    "**/.config/claude/**",
  ]),
  shellDotAnchors: Object.freeze([".claude", ".claude.json"]),
  homeTails: Object.freeze([".claude", ".claude.json", ".config/claude"]),
  xdgTails: Object.freeze(["claude"]),
})

export const CLAUDE_ACP_DIAGNOSTIC_LABEL = "Claude Agent ACP (claude-acp)"

export const CLAUDE_ACP_UI_DESCRIPTOR: HarnessUiDescriptor = Object.freeze({
  harnessId: "claude-acp",
  glyph: "✦",
  defaultAuthKind: "oauth-browser",
  defaultAuthMethod: "oauth",
  authMethodOptions: Object.freeze([
    Object.freeze({ value: "oauth", label: "Claude account (CLI login)" }),
    Object.freeze({ value: "api-key", label: "Anthropic API key" }),
    Object.freeze({ value: "external", label: "Existing CLI session" }),
  ]),
  signInMethodTitle: "Vendor CLI OAuth",
  signInGuidance:
    "Sign in through OpenCode /connect for native multi-account management, or use Steward-local per-account storage via the official vendor CLI or a write-only harness-scoped API key.",
  showFromSourceOption: true,
})
