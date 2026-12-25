import { defineHarnessAdapter, type HarnessAdapter, type HarnessUiDescriptor, type ProtectedAnchors } from "../../core/index"
import { INTERACTIVE_ASK_CLASSES, type HarnessPermissionMetadata } from "../../core/harness-permission-config"

export const cursorAdapter: HarnessAdapter = defineHarnessAdapter({
  id: "cursor",
  displayName: "Cursor / Grok Build",
  wireProtocol: 1,
})

export const CURSOR_PERMISSION_METADATA: HarnessPermissionMetadata = Object.freeze({
  harnessId: "cursor",
  delegatedMode: "agent",
  delegatedModes: Object.freeze(["agent", "default"]),
  planMode: "plan",
  planModes: Object.freeze(["plan"]),
  readOnlyQaModes: Object.freeze(["ask"]),
  autoApprovingModes: Object.freeze(["auto", "accept-edits", "yolo", "bypass"]),
  askingPosture: Object.freeze({
    kind: "default-interactive",
    coveredAskClasses: INTERACTIVE_ASK_CLASSES,
  }),
})

export const CURSOR_PROTECTED_ANCHORS: ProtectedAnchors = Object.freeze({
  globs: Object.freeze([
    "**/.cursor",
    "**/.cursor/**",
    "**/.config/cursor",
    "**/.config/cursor/**",
    "**/.grok",
    "**/.grok/**",
    "**/.config/grok",
    "**/.config/grok/**",
  ]),
  shellDotAnchors: Object.freeze([".cursor", ".grok"]),
  homeTails: Object.freeze([".cursor", ".config/cursor", ".grok", ".config/grok"]),
  xdgTails: Object.freeze(["cursor", "grok"]),
})

export const CURSOR_DIAGNOSTIC_LABEL = "Cursor / Grok Build (cursor)"

export const CURSOR_UI_DESCRIPTOR: HarnessUiDescriptor = Object.freeze({
  harnessId: "cursor",
  glyph: "◇",
  defaultAuthKind: "oauth-browser",
  defaultAuthMethod: "oauth",
  authMethodOptions: Object.freeze([
    Object.freeze({ value: "oauth", label: "Cursor / Grok Build account (CLI login)" }),
    Object.freeze({ value: "api-key", label: "Cursor / xAI API key" }),
    Object.freeze({ value: "external", label: "Existing CLI session" }),
  ]),
  signInMethodTitle: "Vendor CLI OAuth",
  signInGuidance:
    "Sign in through OpenCode /connect for native multi-account management, or use Steward-local per-account storage via the official vendor CLI or a write-only harness-scoped API key.",
  showFromSourceOption: false,
})
