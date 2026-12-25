import { defineHarnessAdapter, type HarnessAdapter, type HarnessUiDescriptor, type ProtectedAnchors } from "../../core/index"
import type { HarnessPermissionMetadata } from "../../core/harness-permission-config"

export const devinAdapter: HarnessAdapter = defineHarnessAdapter({
  id: "devin",
  displayName: "Devin",
  wireProtocol: 1,
})

export const DEVIN_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "devin",
  delegatedMode: "accept-edits",
  delegatedModes: Object.freeze(["accept-edits", "smart", "bypass"]),
  planMode: "plan",
  planModes: Object.freeze(["plan"]),
  readOnlyQaModes: Object.freeze([]),
  autoApprovingModes: Object.freeze(["accept-edits", "smart", "bypass"]),
  askingPosture: Object.freeze({
    kind: "none",
    reason: "devin-acp-lacks-edit-asking-mode",
    readOnlyQa: Object.freeze({
      modes: Object.freeze(["ask"]),
      coveredDenyClasses: Object.freeze(["edit", "shell"]),
      requiresLiveModeVerification: true,
    }),
  }),
})

export const DEVIN_PROTECTED_ANCHORS: ProtectedAnchors = Object.freeze({
  globs: Object.freeze([
    "**/.devin",
    "**/.devin/**",
    "**/.config/devin",
    "**/.config/devin/**",
  ]),
  shellDotAnchors: Object.freeze([".devin"]),
  homeTails: Object.freeze([".devin", ".config/devin"]),
  xdgTails: Object.freeze(["devin"]),
})

export const DEVIN_DIAGNOSTIC_LABEL = "Devin (devin)"

export const DEVIN_UI_DESCRIPTOR: HarnessUiDescriptor = Object.freeze({
  harnessId: "devin",
  glyph: "◆",
  defaultAuthKind: "oauth-browser",
  defaultAuthMethod: "oauth",
  authMethodOptions: Object.freeze([
    Object.freeze({ value: "oauth", label: "Devin account (CLI login)" }),
    Object.freeze({ value: "api-key", label: "Devin API key" }),
    Object.freeze({ value: "external", label: "Existing CLI session" }),
  ]),
  signInMethodTitle: "Vendor CLI OAuth",
  signInGuidance:
    "Sign in through OpenCode /connect for native multi-account management, or use Steward-local per-account storage via the official vendor CLI or a write-only harness-scoped API key.",
  showFromSourceOption: false,
})
