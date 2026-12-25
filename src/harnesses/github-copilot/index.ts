import type { HarnessBundle } from "../../core/index"
import type { HarnessProfile } from "../../harness-profile-types"
import type { WireDialect } from "../../wire-dialect-core"
import { GITHUB_COPILOT_DETECT } from "./detect.mjs"
import { copilotDialect } from "./dialect"
import {
  GITHUB_COPILOT_DIAGNOSTIC_LABEL,
  GITHUB_COPILOT_PERMISSION_METADATA,
  GITHUB_COPILOT_PROTECTED_ANCHORS,
  GITHUB_COPILOT_UI_DESCRIPTOR,
  githubCopilotAdapter,
} from "./metadata"
import {
  GITHUB_COPILOT_AUTH_MOUNT,
  GITHUB_COPILOT_SIGN_IN,
  GITHUB_COPILOT_SIGN_OUT,
  githubCopilotProfile,
} from "./profile"
import { copilotSessionEventAdapter } from "./session-events"

export const githubCopilotBundle: HarnessBundle<HarnessProfile, WireDialect> = Object.freeze({
  adapter: githubCopilotAdapter,
  profile: githubCopilotProfile,
  dialect: copilotDialect,
  permissions: GITHUB_COPILOT_PERMISSION_METADATA,
  authMount: GITHUB_COPILOT_AUTH_MOUNT,
  signIn: GITHUB_COPILOT_SIGN_IN,
  signOut: GITHUB_COPILOT_SIGN_OUT,
  interactiveOAuth: null,
  protectedAnchors: GITHUB_COPILOT_PROTECTED_ANCHORS,
  managedMigrationRoots: Object.freeze([]),
  diagnosticLabel: GITHUB_COPILOT_DIAGNOSTIC_LABEL,
  qualification: Object.freeze([]),
  ui: GITHUB_COPILOT_UI_DESCRIPTOR,
  detect: GITHUB_COPILOT_DETECT,
  sessionEventAdapter: copilotSessionEventAdapter,
})

export { githubCopilotAdapter } from "./metadata"
export { githubCopilotProfile } from "./profile"
export { copilotDialect } from "./dialect"
export { copilotSessionEventAdapter } from "./session-events"
