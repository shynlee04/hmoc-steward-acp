export type ProviderScope =
  | { readonly kind: "global" }
  | { readonly kind: "project"; readonly directory: string }

export type ProviderEnvScope =
  | { readonly kind: "harness"; readonly harnessId: string }
  | { readonly kind: "shared-global" }

export type ProviderAuthKind = "oauth-personal" | "oauth-browser" | "api-key" | "command" | "external"
export type ProviderBridgeMode = boolean | "same-provider" | "same-provider-auto"
export type ProviderConfigSource = "declarative" | "project-kv" | "global-kv" | "default"
export type ProviderBillingMode = "subscription-oauth" | "api-key" | "plan-token" | "cli-session" | "unknown"

export type ProviderAuthMethodOption = {
  readonly value: string
  readonly label: string
}

export type ProviderConfigSources = {
  readonly enabled: ProviderConfigSource
  readonly binaryPath: ProviderConfigSource
  readonly bridgeMode: ProviderConfigSource
  readonly runtimeVariant: ProviderConfigSource
}

export type ProviderEnvEntryView = {
  readonly key: string
  readonly scope: ProviderEnvScope
  readonly value: string | null
  readonly isSecret: boolean
  readonly hasValue: boolean
  readonly updatedAt?: string
}

export type ProviderAccountView = {
  readonly accountId: string
  readonly label: string
  readonly active: boolean
  readonly recordedAt: string
  readonly ownership: "opencode-connect" | "steward-local"
  readonly authStatus?: "verified" | "pending-login" | "auth-failed"
}

export type ProviderUpdateState = {
  readonly status: "idle" | "checking" | "available" | "updating" | "error"
  readonly availableVersion?: string
  readonly lastCheckedAt?: string
  readonly message?: string
}

export type ProviderDiscoveryOutcome =
  | "observed"
  | "no-catalog"
  | "auth-required"
  | "launch-unresolved"
  | "timeout"
  | "failed"

export type ProviderDiscoveryView = {
  readonly outcome: ProviderDiscoveryOutcome
  readonly attemptedAt: string
  readonly observedAt?: string
  readonly detail?: string
}

export type ProviderRuntimeCapabilities = {
  readonly canAddHarness: boolean
  readonly canApplyUpdate: boolean
  readonly canUpdateFromSource: boolean
}

export type ProviderSummaryView = {
  readonly harnessId: string
  readonly providerId: string
  readonly displayName: string
  readonly version: string | null
  readonly enabled: boolean
  readonly binaryPath: string | null
  readonly declarativeBinaryPath?: string | null
  readonly detectedBinaryPath: string | null
  readonly acpBinarySource?: string | null
  readonly bridgeMode: ProviderBridgeMode
  readonly configSources?: ProviderConfigSources
  readonly authKind: ProviderAuthKind
  readonly authStatus: "signed-in" | "signed-out" | "unknown" | "external"
  readonly billingMode?: ProviderBillingMode
  readonly signInGuidance?: string
  readonly authMethodOptions?: readonly ProviderAuthMethodOption[]
  readonly accounts: readonly ProviderAccountView[]
  readonly env: readonly ProviderEnvEntryView[]
  readonly updateState: ProviderUpdateState
  readonly discovery?: ProviderDiscoveryView
  readonly source?: "builtin" | "registry" | "local"
  readonly runtimeVariant?: "cli" | "language-server"
  readonly canApplyUpdate?: boolean
  readonly canUpdateFromSource?: boolean
}

export type ProviderPermissionDenyView = {
  readonly id: string
  readonly harnessId: string
  readonly projectRoot: string
  readonly accountId: string
  readonly action: string
  readonly resource: string
  readonly createdAt: string
  readonly updatedAt: string
}

export type ProvidersChangedEvent = {
  readonly scope: ProviderScope
  readonly harnessId?: string
  readonly reason: "settings" | "auth" | "env" | "update" | "added" | "permissions"
}

export type ProviderRpcErrorData = {
  readonly code: string
  readonly harnessId?: string
}
