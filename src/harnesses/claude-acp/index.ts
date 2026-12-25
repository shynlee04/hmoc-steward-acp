import type { HarnessBundle } from "../../core/index"
import type { HarnessProfile } from "../../harness-profile-types"
import type { WireDialect } from "../../wire-dialect-core"
import { CLAUDE_ACP_DETECT } from "./detect.mjs"
import { claudeAcpDialect } from "./dialect"
import {
  CLAUDE_ACP_DIAGNOSTIC_LABEL,
  CLAUDE_ACP_PERMISSION_METADATA,
  CLAUDE_ACP_PROTECTED_ANCHORS,
  CLAUDE_ACP_UI_DESCRIPTOR,
  claudeAcpAdapter,
} from "./metadata"
import { CLAUDE_ACP_AUTH_MOUNT, CLAUDE_ACP_SIGN_IN, CLAUDE_ACP_SIGN_OUT, claudeAcpProfile } from "./profile"

export const claudeAcpBundle: HarnessBundle<HarnessProfile, WireDialect> = Object.freeze({
  adapter: claudeAcpAdapter,
  profile: claudeAcpProfile,
  dialect: claudeAcpDialect,
  permissions: CLAUDE_ACP_PERMISSION_METADATA,
  authMount: CLAUDE_ACP_AUTH_MOUNT,
  signIn: CLAUDE_ACP_SIGN_IN,
  signOut: CLAUDE_ACP_SIGN_OUT,
  interactiveOAuth: null,
  protectedAnchors: CLAUDE_ACP_PROTECTED_ANCHORS,
  managedMigrationRoots: Object.freeze([]),
  diagnosticLabel: CLAUDE_ACP_DIAGNOSTIC_LABEL,
  qualification: Object.freeze([]),
  ui: CLAUDE_ACP_UI_DESCRIPTOR,
  detect: CLAUDE_ACP_DETECT,
})

export { claudeAcpAdapter } from "./metadata"
export { claudeAcpProfile } from "./profile"
export { claudeAcpDialect } from "./dialect"
