import type { HarnessBundle } from "../../core/index"
import type { HarnessProfile } from "../../harness-profile-types"
import type { WireDialect } from "../../wire-dialect-core"
import { createAntigravityChildWatcher } from "./child-work"
import { ANTIGRAVITY_DETECT } from "./detect.mjs"
import { antigravityDialect } from "./dialect"
import {
  ANTIGRAVITY_DIAGNOSTIC_LABEL,
  ANTIGRAVITY_MANAGED_MIGRATION_ROOTS,
  ANTIGRAVITY_PERMISSION_METADATA,
  ANTIGRAVITY_PROTECTED_ANCHORS,
  ANTIGRAVITY_UI_DESCRIPTOR,
  antigravityAdapter,
} from "./metadata"
import {
  ANTIGRAVITY_AUTH_MOUNT,
  ANTIGRAVITY_INTERACTIVE_OAUTH,
  ANTIGRAVITY_SIGN_IN,
  ANTIGRAVITY_SIGN_OUT,
  antigravityProfile,
} from "./profile"

export const antigravityBundle: HarnessBundle<HarnessProfile, WireDialect> = Object.freeze({
  adapter: antigravityAdapter,
  profile: antigravityProfile,
  dialect: antigravityDialect,
  permissions: ANTIGRAVITY_PERMISSION_METADATA,
  authMount: ANTIGRAVITY_AUTH_MOUNT,
  signIn: ANTIGRAVITY_SIGN_IN,
  signOut: ANTIGRAVITY_SIGN_OUT,
  interactiveOAuth: ANTIGRAVITY_INTERACTIVE_OAUTH,
  protectedAnchors: ANTIGRAVITY_PROTECTED_ANCHORS,
  managedMigrationRoots: ANTIGRAVITY_MANAGED_MIGRATION_ROOTS,
  diagnosticLabel: ANTIGRAVITY_DIAGNOSTIC_LABEL,
  qualification: Object.freeze([]),
  ui: ANTIGRAVITY_UI_DESCRIPTOR,
  detect: ANTIGRAVITY_DETECT,
  detachedWatcher: (context) => (opts) => {
    const pinnedHome = opts.accountId !== undefined ? context.accountDirFor(opts.accountId) : undefined
    const pinnedArgv = context.extraArgsFor(opts.accountId)
    return createAntigravityChildWatcher({
      ...opts,
      geminiHome: () => pinnedHome,
      ...(pinnedArgv === undefined ? {} : { argv: () => pinnedArgv }),
    })
  },
})

export { antigravityAdapter } from "./metadata"
export { antigravityProfile } from "./profile"
export { antigravityDialect } from "./dialect"
export {
  ANTIGRAVITY_REGISTRY,
  antigravityManagedRoot,
  antigravityPlatform,
  resolveAntigravityBinaryName,
  type AntigravityPlatform,
  type AntigravityPlatformRow,
} from "./artifacts"
