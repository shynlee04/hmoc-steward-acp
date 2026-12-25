import type { DetachedSubagentWatcherFactory } from "../core/detached-subagent-watcher"
import type { BundleQualificationVerifier, HarnessAdapter, HarnessBundle, ProtectedAnchors, WatchContext } from "../core/index"
import type { EngineLaunchInput, PreparedEngineLaunch } from "../engine-launch"
import type { HarnessProfile } from "../harness-profile-types"
import type { WireDialect } from "../wire-dialect-core"
import { antigravityBundle, antigravityProfile } from "./antigravity"
import { createHarnessBundleRegistry } from "./bundles"
import { claudeAcpBundle, claudeAcpProfile } from "./claude-acp"
import { cursorBundle, cursorProfile } from "./cursor"
import { devinBundle, devinProfile } from "./devin"
import { githubCopilotBundle, githubCopilotProfile } from "./github-copilot"
import { openV1HarnessSession, type V1CanonicalSession } from "./v1-session"

export type Bundle = HarnessBundle<HarnessProfile, WireDialect>
export type NativePrepareEngine = (input: EngineLaunchInput) => PreparedEngineLaunch
export type DetachedChildWatcherContext = WatchContext

type CanonicalSessionOpener = (
  input: EngineLaunchInput,
  prepare: NativePrepareEngine,
  prepared?: PreparedEngineLaunch,
) => Promise<V1CanonicalSession>

export const ACTIVE_HARNESS_IDS = [
  "devin",
  "antigravity",
  "claude-acp",
  "cursor",
  "github-copilot",
] as const

export type ActiveHarnessId = (typeof ACTIVE_HARNESS_IDS)[number]

const BUILTIN_BUNDLES: readonly Bundle[] = [
  devinBundle,
  antigravityBundle,
  claudeAcpBundle,
  cursorBundle,
  githubCopilotBundle,
]

const REGISTRY = createHarnessBundleRegistry(BUILTIN_BUNDLES)

export const HARNESS_BUNDLES: readonly Bundle[] = REGISTRY.bundles
export const CANONICAL_HARNESS_ADAPTERS: readonly HarnessAdapter[] = REGISTRY.adapters
export const REGISTERED_PROFILES: readonly HarnessProfile[] = REGISTRY.profiles
export const ALL_PROTECTED_ANCHORS: ProtectedAnchors = REGISTRY.protectedAnchors
export const ALL_MANAGED_MIGRATION_ROOTS: readonly string[] = REGISTRY.managedMigrationRoots

export const REGISTERED_PROFILE_BY_ID = Object.freeze({
  devin: devinProfile,
  antigravity: antigravityProfile,
  "claude-acp": claudeAcpProfile,
  cursor: cursorProfile,
  "github-copilot": githubCopilotProfile,
})

export {
  ANTIGRAVITY_REGISTRY,
  antigravityDialect,
  antigravityManagedRoot,
  antigravityPlatform,
  antigravityProfile,
  resolveAntigravityBinaryName,
  type AntigravityPlatform,
  type AntigravityPlatformRow,
} from "./antigravity"
export { claudeAcpDialect, claudeAcpProfile } from "./claude-acp"
export { cursorDialect, cursorProfile } from "./cursor"
export { devinDialect, devinProfile } from "./devin"
export { copilotDialect, githubCopilotProfile } from "./github-copilot"

export const bundleFor = (id: string): Bundle | undefined => REGISTRY.bundleFor(id)
export const qualificationVerifierFor = (id: string): BundleQualificationVerifier | undefined =>
  REGISTRY.qualificationVerifierFor(id)
export const canonicalHarnessOptionId = (id: string): string => REGISTRY.canonicalOptionId(id)
export const isProprietaryClosedCli = (harnessId: string): boolean => REGISTRY.isProprietaryClosedCli(harnessId)
export const supportsOpenSourceUpdate = (harnessId: string): boolean => REGISTRY.supportsOpenSourceUpdate(harnessId)
export const defaultRuntimeVariantFor = (harnessId: string): "cli" | "language-server" | undefined =>
  REGISTRY.defaultRuntimeVariantFor(harnessId)

const createV1SessionOpener = (bundle: Bundle): CanonicalSessionOpener =>
  (input, prepare, prepared) =>
    openV1HarnessSession(
      bundle.adapter.displayName,
      input,
      prepare,
      prepared,
      bundle.dialect.sessionSystemPromptMeta,
      bundle.dialect.sessionMcpMeta,
    )

const OPENERS_BY_ID: ReadonlyMap<string, CanonicalSessionOpener> = new Map(
  HARNESS_BUNDLES.map((bundle) => [bundle.adapter.id, createV1SessionOpener(bundle)]),
)

export const canonicalSessionOpenerFor = (
  harnessId: string,
  prepare: NativePrepareEngine,
): ((input: EngineLaunchInput, prepared?: PreparedEngineLaunch) => Promise<V1CanonicalSession>) | undefined => {
  const opener = OPENERS_BY_ID.get(harnessId)
  return opener === undefined ? undefined : (input, prepared) => opener(input, prepare, prepared)
}

export const detachedChildWatcherFor = (
  harnessId: string,
  context: DetachedChildWatcherContext,
): DetachedSubagentWatcherFactory | undefined =>
  bundleFor(harnessId)?.detachedWatcher?.(context)
