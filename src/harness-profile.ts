import { modeCandidateList, resolveAdvertisedMode } from "./core/mode-policy"
import type {
  HarnessOptionKeys,
  HarnessProfile,
} from "./harness-profile-types"
import { ACTIVE_HARNESS_IDS, HARNESS_BUNDLES, REGISTERED_PROFILES, REGISTERED_PROFILE_BY_ID } from "./harnesses/registry"

export {
  DEFAULT_HARNESS_OUTPUT_LIMIT,
  type AccountIsolationSpec,
  type ApiKeyBootstrapSettings,
  type BuiltinHarnessProfileDeclarationFor,
  type BuiltinMcpBridgeDecision,
  type ClientFsTakeoverQualification,
  type ExhaustiveOptionalDecisions,
  type HarnessCapabilityDecisions,
  type HarnessCopy,
  type HarnessOptionKeys,
  type HarnessProfile,
  type HarnessSupplyChainPolicy,
  type OptionalKeys,
  type PinnedArchiveArtifact,
} from "./harness-profile-types"
export type {
  AuthMountDescriptor,
  CliActionBinaryTarget,
  HarnessCliCommandSpec,
  HarnessSignOutSpec,
  InteractiveOAuthSpec,
} from "./core/harness-bundle"
export { BINDING_COMPATIBILITY } from "./harness-descriptors.mjs"
export {
  ACTIVE_HARNESS_IDS,
  REGISTERED_PROFILES,
  REGISTERED_PROFILE_BY_ID,
  antigravityProfile,
  canonicalHarnessOptionId,
  claudeAcpProfile,
  cursorProfile,
  defaultRuntimeVariantFor,
  devinProfile,
  githubCopilotProfile,
  isProprietaryClosedCli,
  supportsOpenSourceUpdate,
  type ActiveHarnessId,
} from "./harnesses/registry"

export const RUNTIME_PROFILES: readonly HarnessProfile[] = Object.freeze(
  ACTIVE_HARNESS_IDS.map((id) => REGISTERED_PROFILE_BY_ID[id]),
)

export interface QuarantinedHarnessMetadata {
  readonly id: string
  readonly provider: string
  readonly historicalProviders: readonly string[]
  readonly options: HarnessOptionKeys
  readonly ignoredSessionKey?: string
}

export const QUARANTINED_HARNESS_METADATA: readonly QuarantinedHarnessMetadata[] = Object.freeze([
  Object.freeze({
    id: "freebuff",
    provider: "freebuff",
    historicalProviders: Object.freeze(["freebuff-native"]),
    options: Object.freeze({ model: "freebuff_model", thinking: "freebuff_effort", bin: "freebuff_bin" }),
    ignoredSessionKey: "freebuffSession",
  }),
])

export const resolveProfileMode = (
  advertisedModes: readonly string[],
  primary: string | undefined,
  candidates?: readonly string[],
): string | undefined => resolveAdvertisedMode(advertisedModes, modeCandidateList(primary, candidates))

export const assertDelegatedMode = (
  profile: HarnessProfile,
  advertisedModes: readonly string[],
  mode: string,
): void => {
  if (resolveAdvertisedMode(advertisedModes, mode) === undefined) {
    throw new Error(`foreign session does not advertise ${mode} mode`)
  }
}

const liveModeLabels = (profile: Pick<HarnessProfile, "delegatedMode" | "permissionMetadata">): string => {
  const metadata = profile.permissionMetadata
  const readOnlyQaModes =
    metadata?.askingPosture.kind === "none" ? (metadata.askingPosture.readOnlyQa?.modes ?? []) : []
  const modes = [
    metadata?.delegatedMode ?? profile.delegatedMode,
    ...(metadata?.delegatedModes ?? []),
    ...(metadata?.planMode === undefined ? [] : [metadata.planMode]),
    ...(metadata?.planModes ?? []),
  ]
  const labels = [
    ...modes
      .map((mode) => mode.trim())
      .filter((mode) => mode !== "" && !mode.toLowerCase().includes("bypass")),
    ...readOnlyQaModes
      .map((mode) => mode.trim())
      .filter((mode) => mode !== "")
      .map((mode) => `read-only ${mode}`),
  ]
  const unique = [...new Set(labels)]
  if (unique.length <= 1) return unique[0] ?? profile.delegatedMode
  if (unique.length === 2) return `${unique[0]} or ${unique[1]}`
  return `${unique.slice(0, -1).join(", ")}, or ${unique.at(-1)}`
}

export const askingRefusalMessage = (
  profile: Pick<HarnessProfile, "id" | "delegatedMode" | "permissionMetadata">,
  reason: string,
  agent: string,
  source: string,
  offending: readonly string[],
): string => reason !== "edit-ask-without-asking-mode"
  ? `native delegation: role "${agent}" requests prompted action mediation on [${offending.join(", ")}], but ${profile.id} ACP advertises no asking/mediation mode for prompted actions — ` +
    `refused before any foreign work, mode assertion or session/prompt rather than auto-approving prompted actions ` +
    `(${reason}); use one of ${profile.id}'s live modes (${liveModeLabels(profile)})`
  : `native delegation: role "${agent}" asks for edits (${source}) but ${profile.id} has no asking mode — ` +
    `refused before any foreign work, mode assertion or session/prompt rather than auto-approving edits under ${profile.delegatedMode}`

export const providerIDsOf = (
  profile: Pick<HarnessProfile, "provider" | "historicalProviders">,
): readonly string[] => [profile.provider, ...(profile.historicalProviders ?? [])]

export const providerPrefixesOf = (
  profile: Pick<HarnessProfile, "provider" | "historicalProviders">,
): readonly string[] => providerIDsOf(profile).map((providerID) => `${providerID}/`)

export type HistoricalProviderOwner = Pick<HarnessProfile, "id" | "provider" | "historicalProviders">

export const historicalOwnerOf = (
  providerID: string,
  profiles: readonly HistoricalProviderOwner[] = [...REGISTERED_PROFILES, ...QUARANTINED_HARNESS_METADATA],
): HistoricalProviderOwner | undefined =>
  profiles.find((profile) => (profile.historicalProviders ?? []).includes(providerID))

export interface ReservedHarnessSource {
  readonly id: string
  readonly provider: string
  readonly historicalProviders?: readonly string[]
  readonly configAliases?: readonly string[]
}

export const reservedHarnessIdsFromProfiles = (
  profiles: readonly ReservedHarnessSource[] = HARNESS_BUNDLES.map((bundle) => bundle.profile),
  quarantined: readonly ReservedHarnessSource[] = QUARANTINED_HARNESS_METADATA,
): ReadonlySet<string> => {
  const ids = new Set<string>()
  for (const entry of [...profiles, ...quarantined]) {
    for (const raw of [entry.id, entry.provider, ...(entry.historicalProviders ?? []), ...(entry.configAliases ?? [])]) {
      const normalized = raw.trim()
      if (normalized !== "") ids.add(normalized)
    }
  }
  return ids
}
