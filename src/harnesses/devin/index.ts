import type { HarnessBundle } from "../../core/index"
import type { HarnessProfile } from "../../harness-profile-types"
import type { WireDialect } from "../../wire-dialect-core"
import { DEVIN_DETECT } from "./detect.mjs"
import { devinDialect } from "./dialect"
import {
  DEVIN_DIAGNOSTIC_LABEL,
  DEVIN_PERMISSION_METADATA,
  DEVIN_PROTECTED_ANCHORS,
  DEVIN_UI_DESCRIPTOR,
  devinAdapter,
} from "./metadata"
import { DEVIN_AUTH_MOUNT, DEVIN_SIGN_IN, DEVIN_SIGN_OUT, devinProfile } from "./profile"

export const devinBundle: HarnessBundle<HarnessProfile, WireDialect> = Object.freeze({
  adapter: devinAdapter,
  profile: devinProfile,
  dialect: devinDialect,
  permissions: DEVIN_PERMISSION_METADATA,
  authMount: DEVIN_AUTH_MOUNT,
  signIn: DEVIN_SIGN_IN,
  signOut: DEVIN_SIGN_OUT,
  interactiveOAuth: null,
  protectedAnchors: DEVIN_PROTECTED_ANCHORS,
  managedMigrationRoots: Object.freeze([]),
  diagnosticLabel: DEVIN_DIAGNOSTIC_LABEL,
  qualification: Object.freeze([]),
  ui: DEVIN_UI_DESCRIPTOR,
  detect: DEVIN_DETECT,
})

export { devinAdapter } from "./metadata"
export { devinProfile } from "./profile"
export { devinDialect } from "./dialect"
