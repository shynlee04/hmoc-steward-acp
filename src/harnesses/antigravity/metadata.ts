import { defineHarnessAdapter, type HarnessAdapter, type HarnessUiDescriptor, type ProtectedAnchors } from "../../core/index"
import { INTERACTIVE_ASK_CLASSES, type HarnessPermissionMetadata } from "../../core/harness-permission-config"

export const antigravityAdapter: HarnessAdapter = defineHarnessAdapter({
  id: "antigravity",
  displayName: "Antigravity",
  wireProtocol: 1,
})

export const ANTIGRAVITY_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "antigravity",
  delegatedMode: "default",
  delegatedModes: Object.freeze(["default"]),
  planMode: "plan",
  planModes: Object.freeze(["plan"]),
  readOnlyQaModes: Object.freeze([]),
  autoApprovingModes: Object.freeze(["yolo", "auto", "auto_edit", "accept-edits"]),
  askingPosture: Object.freeze({
    kind: "mode",
    askingMode: "default",
    askingModes: Object.freeze(["default"]),
    coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    requiresLiveModeVerification: false,
  }),
})

export const ANTIGRAVITY_PROTECTED_ANCHORS: ProtectedAnchors = Object.freeze({
  globs: Object.freeze([
    "**/.antigravity",
    "**/.antigravity/**",
    "**/.config/antigravity",
    "**/.config/antigravity/**",
    "**/.gemini",
    "**/.gemini/**",
  ]),
  shellDotAnchors: Object.freeze([".antigravity", ".gemini"]),
  homeTails: Object.freeze([".antigravity", ".config/antigravity", ".gemini"]),
  xdgTails: Object.freeze(["antigravity"]),
})

export const ANTIGRAVITY_MANAGED_MIGRATION_ROOTS: readonly string[] = Object.freeze(["antigravity-acp"])

export const ANTIGRAVITY_DIAGNOSTIC_LABEL = "Antigravity (antigravity)"

export const ANTIGRAVITY_UI_DESCRIPTOR: HarnessUiDescriptor = Object.freeze({
  harnessId: "antigravity",
  glyph: "▲",
  defaultAuthKind: "oauth-personal",
  defaultAuthMethod: "oauth-personal",
  authMethodOptions: Object.freeze([
    Object.freeze({ value: "oauth-personal", label: "Google account (Personal or Enterprise)" }),
    Object.freeze({ value: "api-key", label: "Gemini API key (pay-per-token)" }),
    Object.freeze({ value: "external", label: "Manual / External CLI" }),
  ]),
  signInMethodTitle: "Google account (Personal or Enterprise)",
  signInGuidance:
    "Sign in through OpenCode /connect or Steward-local isolated agy OAuth with a Google account (Personal or Enterprise subscription). A Gemini API key uses pay-per-token billing to your key or Google Cloud project.",
  showFromSourceOption: false,
  fallbackAccountLabel: Object.freeze({
    compact: "Google",
    detailed: "Google account",
  }),
  doctorProviderNoteHeading: "Google AI Plan vs Antigravity",
  doctorProviderNote:
    "OpenCode's built-in google-ai-plan provider is separate from Steward's Antigravity ACP provider (antigravity/*), which routes through your local Antigravity CLI / ACP server. Check each provider's current official documentation for supported account plans, available models, and privacy terms.",
})
