import type {
  AuthMountDescriptor,
  HarnessCliCommandSpec,
  HarnessSignOutSpec,
  InteractiveOAuthSpec,
} from "./core/harness-bundle"
import type {
  HarnessPermissionMetadata,
  HarnessPermissionsFacetConfig,
} from "./core/harness-permission-config"
import type { LaunchSpec } from "./launch-resolution"
import type { WireDialect } from "./wire-dialect-core"

export const DEFAULT_HARNESS_OUTPUT_LIMIT = 16_384

export interface HarnessOptionKeys {
  readonly model?: string
  readonly thinking?: string
  readonly bin?: string
}

export interface HarnessCopy {
  readonly signIn: string
  readonly signOut?: string
  readonly install: string
  readonly providerName: string
  readonly modelName: string
  readonly agentDescription: string
}

export interface ClientFsTakeoverQualification {
  readonly readTextFile: boolean
  readonly writeTextFile: boolean
  readonly evidence: string
}

export interface ApiKeyBootstrapSettings {
  readonly relativePath: string
  readonly payload: Readonly<Record<string, unknown>>
}

export interface AccountIsolationSpec {
  readonly canonicalEnvVar: string
  readonly envVars: readonly string[]
  readonly populateEnvVars?: readonly string[]
  readonly resolveApiKeyEnvVar?: (input: { readonly resolvedBin?: string; readonly platform: string }) => string
  readonly signInLabel?: string
  readonly mountLayout?: AuthMountDescriptor
  readonly storeLabel?: string
  readonly sharedKeychainPlatforms?: readonly string[]
  readonly sharedKeychainSkipVariants?: readonly string[]
  readonly apiKeyBootstrapSettings?: ApiKeyBootstrapSettings
  readonly interactiveOAuth?: InteractiveOAuthSpec
}

export interface PinnedArchiveArtifact {
  readonly cmd: string
  readonly archive: string
  readonly sha256: string
}

export interface HarnessSupplyChainPolicy {
  readonly autoDownloadAllowed?: boolean
  readonly proprietaryClosedCli: boolean
  readonly supportsOpenSourceUpdate: boolean
  readonly unverifiedDownloadRefusal?: string
  readonly pinnedArchives?: Readonly<Record<string, PinnedArchiveArtifact>>
  readonly defaultRuntimeVariant?: "cli" | "language-server"
}

export interface HarnessCapabilityDecisions {
  readonly harnessOwnedPolicy?: boolean
  readonly modelFacet?: boolean
  readonly thinkingFacet?: boolean
  readonly parameterizedModelPicker?: boolean
  readonly effortOptionIds?: readonly string[]
  readonly effortVocabulary?: readonly string[]
  readonly effortSelection?: "strict-facet" | "encoded-tier-ladder"
  readonly subagentQuotaFailover?: string
  readonly crossAccountLoadPatterns?: readonly RegExp[]
  readonly defaultRank?: boolean
  readonly defaultOutputLimit?: number
  readonly clientFsTakeover?: ClientFsTakeoverQualification
  readonly mcpBridge?: {
    readonly toolMeta?: Readonly<Record<string, unknown>>
  }
}

export type OptionalKeys<T extends object> = {
  [K in keyof T]-?: Record<never, never> extends Pick<T, K> ? K : never
}[keyof T]

export type ExhaustiveOptionalDecisions<
  T extends object,
  Omitted extends OptionalKeys<T> = never,
> = Required<Omit<T, Omitted>> & {
  readonly [K in Omitted]?: never
}

export type BuiltinMcpBridgeDecision<Omitted extends OptionalKeys<HarnessCapabilityDecisions>> =
  "mcpBridge" extends Omitted
    ? { readonly mcpBridge?: never }
    : { readonly mcpBridge: Required<NonNullable<HarnessCapabilityDecisions["mcpBridge"]>> }

export interface HarnessProfile extends HarnessCapabilityDecisions {
  readonly id: string
  readonly provider: string
  readonly historicalProviders?: readonly string[]
  readonly sentinelModel: string
  readonly internalAgent: string
  readonly badge: string
  readonly options: HarnessOptionKeys
  readonly launch: LaunchSpec
  readonly dialect: WireDialect
  readonly delegatedMode: string
  readonly delegatedModes?: readonly string[]
  readonly askingMode?: string
  readonly askingModes?: readonly string[]
  readonly planMode?: string
  readonly planModes?: readonly string[]
  readonly permissionsFacet?: HarnessPermissionsFacetConfig
  readonly permissionMetadata?: HarnessPermissionMetadata
  readonly observation: {
    readonly tool: string
    readonly metaKey: string
    readonly permissionPrefix: string
  }
  readonly pluginSignIn: boolean
  readonly accountIsolation?: AccountIsolationSpec
  readonly signInAction?: HarnessCliCommandSpec
  readonly signOutAction?: HarnessSignOutSpec
  readonly copy: HarnessCopy
  readonly configAliases?: readonly string[]
  readonly supplyChain?: HarnessSupplyChainPolicy
}

export interface QuarantinedHarnessMetadata {
  readonly id: string
  readonly provider: string
  readonly historicalProviders: readonly string[]
}

export type BuiltinHarnessProfileDeclarationFor<
  H extends string,
  P extends string,
  OmittedCapabilities extends OptionalKeys<HarnessCapabilityDecisions> = never,
  OmittedSupplyChain extends OptionalKeys<HarnessSupplyChainPolicy> = never,
> = Omit<
  HarnessProfile,
  "id" | "provider" | "permissionMetadata" | keyof HarnessCapabilityDecisions | "supplyChain"
> & {
  readonly id: H
  readonly provider: P
  readonly permissionMetadata: HarnessPermissionMetadata
  readonly supplyChain: ExhaustiveOptionalDecisions<HarnessSupplyChainPolicy, OmittedSupplyChain>
} & Omit<ExhaustiveOptionalDecisions<HarnessCapabilityDecisions, OmittedCapabilities>, "mcpBridge"> &
  BuiltinMcpBridgeDecision<OmittedCapabilities>
