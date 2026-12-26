import {
  canonicalHarnessOptionId,
  QUARANTINED_HARNESS_METADATA,
  REGISTERED_PROFILES,
  RUNTIME_PROFILES,
} from "./harness-profile"
import type { HarnessDefaultTier, HarnessOptionKeys, HarnessProfile } from "./harness-profile-types"
import { classifyDiagnosticFault } from "./core/conflict-diagnostics.mjs"
import { HARNESS_DIAGNOSTIC_LABELS } from "./harness-descriptors.mjs"
import { DEFAULT_GRANULAR_DENY_POLICY, type GranularDenyPolicy } from "./core/granular-deny-store"
import { isPlainRecord } from "./protocol/plain-record"

export type HarnessBridgeOption = boolean | "same-provider"
export type ResolvedBridgeMode = HarnessBridgeOption | "same-provider-auto"

export interface HarnessOptionOverlay {
  readonly bin?: string
  readonly bridge?: ResolvedBridgeMode
  readonly optIn?: boolean
}

export interface ParsedSetupOptions {
  readonly harnesses?: Readonly<Record<string, HarnessOptionOverlay>>
  readonly granularDenyPolicy?: GranularDenyPolicy
  readonly otherKeys: readonly string[]
  readonly values: Readonly<Record<string, string>>
  readonly warnings: readonly string[]
}

export interface PolicyScope {
  readonly registered: readonly string[]
  readonly defaultRank?: readonly string[]
  readonly optionKeys: Readonly<Record<string, HarnessOptionKeys>>
  readonly defaultTiers?: Readonly<Record<string, HarnessDefaultTier>>
}

const RETIRED_OPTION_KEYS: ReadonlySet<string> = new Set([
  "delegate_model",
  "delegate_thinking",
  "delegate_approve",
  "harness_rank",
])

export const RETIRED_HARNESS_OPTION_KEYS: ReadonlySet<string> = new Set([
  "thinking",
  "enabled",
  "permissionPolicy",
  "permission_policy",
  "approve",
  "approval",
  "model",
  "slots",
  "rank",
  "defaultModel",
  "defaultThinking",
])

const CREDENTIAL_EXACT_KEYS: ReadonlySet<string> = new Set([
  "apikey",
  "api_key",
  "api-key",
  "accesstoken",
  "access_token",
  "access-token",
  "authtoken",
  "auth_token",
  "auth-token",
  "oauthtoken",
  "oauth_token",
  "oauth-token",
  "refreshtoken",
  "refresh_token",
  "refresh-token",
  "token",
  "password",
  "passwd",
  "secret",
  "secretkey",
  "secret_key",
  "secret-key",
  "clientsecret",
  "client_secret",
  "client-secret",
  "privatekey",
  "private_key",
  "private-key",
])

const CREDENTIAL_DELIMITED_SUFFIX =
  /(?:^|[_-])(?:api[_-]?key|secret[_-]?(?:access[_-]?)?key|access[_-]?token|auth[_-]?token|oauth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd)$/i

const CREDENTIAL_CAMEL_SUFFIX =
  /(?:(?:Api|API)Key|Secret(?:Access)?Key|ClientSecret|PrivateKey|Password|Passwd|Secret|Token)$/

const isCredentialShapedOptionKey = (key: string): boolean =>
  CREDENTIAL_EXACT_KEYS.has(key.toLowerCase()) ||
  CREDENTIAL_DELIMITED_SUFFIX.test(key) ||
  CREDENTIAL_CAMEL_SUFFIX.test(key)

const credentialOption = (key: string): Error =>
  new Error(
    `hmoc-steward-acp plugin option ${key} looks like a credential — do not store credentials in opencode.json; configure harness-scoped credentials via /acp-harnesses or vendor CLI sign-in`,
  )

const isRetiredHarnessOptionKey = (key: string): boolean =>
  RETIRED_HARNESS_OPTION_KEYS.has(key) || key.startsWith("delegate_") || key.startsWith("harness_")

const retiredOption = (key: string): Error =>
  new Error(`hmoc-steward-acp plugin option ${key} is retired — select provider/model#thinking_effort in OpenCode and configure only harness executable paths here`)

const retiredIgnoredWarning = (key: string): string =>
  `hmoc-steward-acp plugin option ${key} is retired and ignored — select provider/model#thinking_effort in OpenCode`

const retiredRuntimeVariantWarning = (key: string): string =>
  `hmoc-steward-acp plugin option ${key} is retired and ignored — GitHub Copilot uses @github/copilot --acp CLI directly; remove runtimeVariant from opencode.json`

const unknownOptionWarning = (key: string): string => {
  const verdict = classifyDiagnosticFault({ kind: "unknown-option-key", detail: key, harnessLabels: HARNESS_DIAGNOSTIC_LABELS })
  return `hmoc-steward-acp plugin option ${key} is unrecognized and ignored — ${verdict.nextStep}`
}

const tier1OptInWarning = (id: string, canonicalId: string): string =>
  `hmoc-steward-acp plugin option harnesses.${id}.optIn is ignored — "${canonicalId}" is a default Tier-1 adapter (optIn applies only to compatibility adapters)`

const parseHarnessOverlay = (
  id: string,
  raw: unknown,
  warnings: string[],
  tier: HarnessDefaultTier,
): HarnessOptionOverlay => {
  if (!isPlainRecord(raw)) {
    throw new Error(`hmoc-steward-acp plugin option harnesses.${id} must be an object`)
  }
  const canonicalId = setupHarnessId(id)
  if (canonicalId !== id) {
    warnings.push(`hmoc-steward-acp plugin option harnesses.${id} is deprecated — use harnesses[${JSON.stringify(canonicalId)}] instead`)
  }
  for (const key of Object.keys(raw)) {
    if (key === "bin" || key === "bridge" || key === "optIn") continue
    if (isCredentialShapedOptionKey(key)) {
      throw credentialOption(`harnesses.${id}.${key}`)
    }
    if (key === "models") {
      warnings.push(retiredIgnoredWarning(`harnesses.${id}.models`))
      continue
    }
    if (key === "runtimeVariant") {
      warnings.push(retiredRuntimeVariantWarning(`harnesses.${id}.runtimeVariant`))
      continue
    }
    if (isRetiredHarnessOptionKey(key)) {
      throw retiredOption(`harnesses.${id}.${key}`)
    }
    warnings.push(unknownOptionWarning(`harnesses.${id}.${key}`))
  }
  const bin = raw.bin
  if (bin !== undefined && (typeof bin !== "string" || bin.trim() === "")) {
    throw new Error(`hmoc-steward-acp plugin option harnesses.${id}.bin must be a non-empty string path`)
  }
  const bridge = raw.bridge
  if (
    bridge !== undefined &&
    typeof bridge !== "boolean" &&
    bridge !== "same-provider" &&
    bridge !== "same-provider-auto"
  ) {
    throw new Error(
      `hmoc-steward-acp plugin option harnesses.${id}.bridge must be a boolean, "same-provider", or "same-provider-auto"`,
    )
  }
  const rawOptIn = raw.optIn
  if (rawOptIn !== undefined && typeof rawOptIn !== "boolean") {
    throw new Error(`hmoc-steward-acp plugin option harnesses.${id}.optIn must be a boolean`)
  }
  let optIn: boolean | undefined
  if (rawOptIn !== undefined) {
    if (tier !== "compatibility") {
      warnings.push(tier1OptInWarning(id, canonicalId))
    } else {
      optIn = rawOptIn
    }
  }
  return {
    ...(bin === undefined ? {} : { bin }),
    ...(bridge === undefined ? {} : { bridge }),
    ...(optIn === undefined ? {} : { optIn }),
  }
}

const setupHarnessId = (id: string): string => canonicalHarnessOptionId(id)

export const parseSetupOptions = (
  options: Readonly<Record<string, unknown>> | undefined,
  scope: PolicyScope = DECLARED_POLICY_SCOPE,
): ParsedSetupOptions => {
  const raw = options ?? {}
  const warnings: string[] = []
  const flatBinKeys = new Set(Object.values(scope.optionKeys).flatMap((keys) => keys.bin === undefined ? [] : [keys.bin]))
  for (const key of Object.keys(raw)) {
    if (key === "harnesses" || key === "granularDenyPolicy" || flatBinKeys.has(key)) continue
    if (isCredentialShapedOptionKey(key)) throw credentialOption(key)
    if (RETIRED_OPTION_KEYS.has(key) || key.startsWith("delegate_") || key.startsWith("harness_")) throw retiredOption(key)
    warnings.push(unknownOptionWarning(key))
  }
  const rawGranularDenyPolicy = raw.granularDenyPolicy
  if (
    rawGranularDenyPolicy !== undefined &&
    rawGranularDenyPolicy !== "explicit-only" &&
    rawGranularDenyPolicy !== "persist-plain-reject"
  ) {
    throw new Error(
      'hmoc-steward-acp plugin option granularDenyPolicy must be "explicit-only" or "persist-plain-reject"',
    )
  }
  const granularDenyPolicy: GranularDenyPolicy | undefined = rawGranularDenyPolicy
  for (const binKey of flatBinKeys) {
    if (!Object.hasOwn(raw, binKey)) continue
    const flat = raw[binKey]
    if (typeof flat !== "string" || flat.trim() === "") {
      throw new Error(`hmoc-steward-acp plugin option ${binKey} must be a non-empty string path`)
    }
  }
  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" && value !== "") values[key] = value
  }
  const harnessesRaw = raw.harnesses
  if (harnessesRaw !== undefined && !isPlainRecord(harnessesRaw)) {
    throw new Error("hmoc-steward-acp plugin option harnesses must be a record keyed by Harness id")
  }
  const parsedEntries = harnessesRaw === undefined
    ? undefined
    : Object.entries(harnessesRaw).flatMap(([id, entry]) => {
        const canonicalId = setupHarnessId(id)
        if (!scope.registered.includes(canonicalId)) {
          if (isPlainRecord(entry)) {
            for (const key of Object.keys(entry)) {
              if (isCredentialShapedOptionKey(key)) throw credentialOption(`harnesses.${id}.${key}`)
            }
          }
          warnings.push(unknownOptionWarning(`harnesses.${id}`))
          return []
        }
        const tier: HarnessDefaultTier =
          scope.defaultTiers !== undefined && Object.hasOwn(scope.defaultTiers, canonicalId)
            ? (scope.defaultTiers[canonicalId] ?? "tier-1")
            : "tier-1"
        return [[id, parseHarnessOverlay(id, entry, warnings, tier)] as const]
      })
  const harnesses = parsedEntries === undefined
    ? undefined
    : (() => {
      const merged: Record<string, HarnessOptionOverlay> = {}
      const legacyAliasByCanonical = new Map<string, string>()
      for (const [id, overlay] of parsedEntries) {
        const canonicalId = setupHarnessId(id)
        if (canonicalId === id) continue
        const existing = merged[canonicalId]
        if (existing !== undefined && existing.bin !== undefined && overlay.bin !== undefined && existing.bin !== overlay.bin) {
          throw new Error(`hmoc-steward-acp plugin option harnesses.${id}.bin conflicts with harnesses[${JSON.stringify(canonicalId)}].bin — set one or make them equal`)
        }
        if (existing !== undefined && existing.optIn !== undefined && overlay.optIn !== undefined && existing.optIn !== overlay.optIn) {
          throw new Error(`hmoc-steward-acp plugin option harnesses.${id}.optIn conflicts with harnesses[${JSON.stringify(canonicalId)}].optIn — set one or make them equal`)
        }
        legacyAliasByCanonical.set(canonicalId, id)
        merged[canonicalId] = existing === undefined ? overlay : { ...overlay, ...existing }
      }
      for (const [id, overlay] of parsedEntries) {
        const canonicalId = setupHarnessId(id)
        if (canonicalId !== id) continue
        const existing = merged[canonicalId]
        if (existing === undefined) {
          merged[canonicalId] = overlay
          continue
        }
        const aliasId = legacyAliasByCanonical.get(canonicalId)
        if (aliasId !== undefined && existing.bin !== undefined && overlay.bin !== undefined && existing.bin !== overlay.bin) {
          throw new Error(`hmoc-steward-acp plugin option harnesses.${aliasId}.bin conflicts with harnesses[${JSON.stringify(canonicalId)}].bin — set one or make them equal`)
        }
        if (aliasId !== undefined && existing.optIn !== undefined && overlay.optIn !== undefined && existing.optIn !== overlay.optIn) {
          throw new Error(`hmoc-steward-acp plugin option harnesses.${aliasId}.optIn conflicts with harnesses[${JSON.stringify(canonicalId)}].optIn — set one or make them equal`)
        }
        merged[canonicalId] = { ...existing, ...overlay }
      }
      return merged
    })()
  for (const [id, keys] of Object.entries(scope.optionKeys)) {
    if (keys.bin === undefined) continue
    const flat = raw[keys.bin]
    const nested = harnesses?.[id]?.bin
    if (nested !== undefined && flat !== undefined && nested !== flat) {
      throw new Error(`hmoc-steward-acp plugin option ${keys.bin} conflicts with harnesses.${id}.bin — set one or make them equal`)
    }
  }
  return {
    ...(harnesses === undefined ? {} : { harnesses }),
    ...(granularDenyPolicy === undefined ? {} : { granularDenyPolicy }),
    otherKeys: Object.keys(raw).filter((key) => key !== "harnesses" && key !== "granularDenyPolicy" && !flatBinKeys.has(key)).sort(),
    values,
    warnings,
  }
}

const policyScopeFor = (
  profiles: readonly Pick<HarnessProfile, "id" | "options" | "defaultRank" | "defaultTier">[],
): PolicyScope => {
  const optionKeys: Record<string, HarnessOptionKeys> = {}
  const defaultTiers: Record<string, HarnessDefaultTier> = {}
  Object.setPrototypeOf(optionKeys, null)
  Object.setPrototypeOf(defaultTiers, null)
  for (const profile of profiles) {
    optionKeys[profile.id] = profile.options
    defaultTiers[profile.id] = profile.defaultTier ?? "tier-1"
  }
  return {
    registered: profiles.map((profile) => profile.id),
    defaultRank: profiles.filter((profile) => profile.defaultRank !== false).map((profile) => profile.id),
    optionKeys: Object.freeze(optionKeys),
    defaultTiers: Object.freeze(defaultTiers),
  }
}

export const DECLARED_POLICY_SCOPE: PolicyScope = policyScopeFor([
  ...REGISTERED_PROFILES,
  ...QUARANTINED_HARNESS_METADATA.map((entry) => ({ ...entry, defaultRank: false as const })),
])

export const DEFAULT_POLICY_SCOPE: PolicyScope = policyScopeFor(RUNTIME_PROFILES)

export const optionValue = (options: ParsedSetupOptions, name: string | undefined): string | undefined =>
  name === undefined || !Object.hasOwn(options.values, name) ? undefined : options.values[name]

export const resolveOptionsBin = (
  options: ParsedSetupOptions,
  harnessId: string,
  flatBinKey: string | undefined,
): string | undefined => {
  const nested = options.harnesses !== undefined && Object.hasOwn(options.harnesses, harnessId)
    ? options.harnesses[harnessId]?.bin
    : undefined
  return nested ?? optionValue(options, flatBinKey)
}

// Default to cross-provider bridging (`true` / `"all"`) when omitted so primary
// ACP sessions can invoke cross-provider OpenCode subagents (e.g. `@judge` or
// other ACP harnesses) out of the box. Explicit `"same-provider"` enforces
// strict same-provider isolation; `"same-provider-auto"` activates same-provider
// bridging only when custom same-provider subagents exist; explicit `false`
// stays a fail-closed kill-switch.
export const resolveOptionsBridgeMode = (options: ParsedSetupOptions, harnessId: string): ResolvedBridgeMode => {
  const configured =
    options.harnesses !== undefined && Object.hasOwn(options.harnesses, harnessId)
      ? options.harnesses[harnessId]?.bridge
      : undefined
  return configured ?? true
}

export const resolveOptionsOptIn = (options: ParsedSetupOptions, harnessId: string): boolean | undefined =>
  options.harnesses !== undefined && Object.hasOwn(options.harnesses, harnessId)
    ? options.harnesses[harnessId]?.optIn
    : undefined

export const resolveOptionsGranularDenyPolicy = (options: ParsedSetupOptions): GranularDenyPolicy =>
  options.granularDenyPolicy ?? DEFAULT_GRANULAR_DENY_POLICY
