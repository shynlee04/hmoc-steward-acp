import type { HarnessBundle } from "../../core/index"
import type { HarnessProfile } from "../../harness-profile-types"
import type { WireDialect } from "../../wire-dialect-core"
import { CURSOR_DETECT } from "./detect.mjs"
import { cursorDialect } from "./dialect"
import {
  CURSOR_DIAGNOSTIC_LABEL,
  CURSOR_PERMISSION_METADATA,
  CURSOR_PROTECTED_ANCHORS,
  CURSOR_UI_DESCRIPTOR,
  cursorAdapter,
} from "./metadata"
import { CURSOR_AUTH_MOUNT, CURSOR_SIGN_IN, CURSOR_SIGN_OUT, cursorProfile } from "./profile"

export const cursorBundle: HarnessBundle<HarnessProfile, WireDialect> = Object.freeze({
  adapter: cursorAdapter,
  profile: cursorProfile,
  dialect: cursorDialect,
  permissions: CURSOR_PERMISSION_METADATA,
  authMount: CURSOR_AUTH_MOUNT,
  signIn: CURSOR_SIGN_IN,
  signOut: CURSOR_SIGN_OUT,
  interactiveOAuth: null,
  protectedAnchors: CURSOR_PROTECTED_ANCHORS,
  managedMigrationRoots: Object.freeze([]),
  diagnosticLabel: CURSOR_DIAGNOSTIC_LABEL,
  qualification: Object.freeze([]),
  ui: CURSOR_UI_DESCRIPTOR,
  detect: CURSOR_DETECT,
})

export { cursorAdapter } from "./metadata"
export { cursorProfile } from "./profile"
export { cursorDialect } from "./dialect"
