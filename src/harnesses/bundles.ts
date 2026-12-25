import {
  defineHarnessAdapter,
  HarnessContractError,
  validateQualificationReceipt,
  type AuthMountDescriptor,
  type BundleQualificationVerifier,
  type DetectDescriptor,
  type HarnessAdapter,
  type HarnessBundle,
  type HarnessUiDescriptor,
  type ProtectedAnchors,
} from "../core/index"
import { createBundleQualificationVerifier } from "../core/qualification-receipt"
import { isValidManagedMigrationRoot } from "../core/plugin-id-migration"
import type { HarnessProfile } from "../harness-profile-types"
import type { WireDialect } from "../wire-dialect-core"

export type RegisteredHarnessBundle = HarnessBundle<HarnessProfile, WireDialect>

const CANONICAL_ID_RE = /^[a-z0-9][a-z0-9-]*$/
const SAFE_SUBDIR_RE = /^[A-Za-z0-9._-]+$/
const RESERVED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
])

const isPlainObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const requireOwn = (obj: Readonly<Record<string, unknown>>, key: string, context: string): unknown => {
  if (!Object.hasOwn(obj, key)) {
    throw new HarnessContractError(`${context}: missing required own property "${key}"`)
  }
  return obj[key]
}

const requireNonBlankId = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.trim() === "" || value !== value.trim()) {
    throw new HarnessContractError(`${label} must be a non-empty trimmed string`)
  }
  if (RESERVED_KEYS.has(value)) {
    throw new HarnessContractError(`${label} "${value}" is a reserved property name`)
  }
  if (!CANONICAL_ID_RE.test(value)) {
    throw new HarnessContractError(`${label} "${value}" must match ${CANONICAL_ID_RE.source}`)
  }
  return value
}

const requireNonBlankText = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HarnessContractError(`${label} must be a non-empty string`)
  }
  return value
}

const requireStringArray = (value: unknown, label: string): readonly string[] => {
  if (!Array.isArray(value)) throw new HarnessContractError(`${label} must be an array`)
  for (const item of value) {
    if (typeof item !== "string" || item.trim() === "") {
      throw new HarnessContractError(`${label} entries must be non-empty strings`)
    }
  }
  return value
}

const validateAuthMount = (id: string, mount: AuthMountDescriptor): void => {
  if (!isPlainObject(mount)) {
    throw new HarnessContractError(`${id}: authMount must be an object or null`)
  }
  const subdirs = requireOwn(mount, "requiredSubdirs", `${id}.authMount`)
  if (!Array.isArray(subdirs)) {
    throw new HarnessContractError(`${id}.authMount.requiredSubdirs must be an array`)
  }
  for (const seg of subdirs) {
    if (typeof seg !== "string" || seg === "." || seg === ".." || !SAFE_SUBDIR_RE.test(seg)) {
      throw new HarnessContractError(`${id}.authMount.requiredSubdirs contains invalid segment ${JSON.stringify(seg)}`)
    }
  }
  if (typeof requireOwn(mount, "classifyBinaryVariant", `${id}.authMount`) !== "function") {
    throw new HarnessContractError(`${id}.authMount.classifyBinaryVariant must be a function`)
  }
  if (typeof requireOwn(mount, "resolveMount", `${id}.authMount`) !== "function") {
    throw new HarnessContractError(`${id}.authMount.resolveMount must be a function`)
  }
}

const validateProtectedAnchors = (id: string, anchors: ProtectedAnchors): void => {
  if (!isPlainObject(anchors)) {
    throw new HarnessContractError(`${id}: protectedAnchors must be an object`)
  }
  requireStringArray(requireOwn(anchors, "globs", `${id}.protectedAnchors`), `${id}.protectedAnchors.globs`)
  const shellDotAnchors = requireStringArray(
    requireOwn(anchors, "shellDotAnchors", `${id}.protectedAnchors`),
    `${id}.protectedAnchors.shellDotAnchors`,
  )
  for (const anchor of shellDotAnchors) {
    if (
      !anchor.startsWith(".") ||
      anchor === "." ||
      anchor === ".." ||
      anchor.includes("/") ||
      anchor.includes("\\") ||
      /\s/.test(anchor)
    ) {
      throw new HarnessContractError(
        `${id}.protectedAnchors.shellDotAnchors entry ${JSON.stringify(anchor)} must be a single dot-prefixed segment`,
      )
    }
  }
  requireStringArray(requireOwn(anchors, "homeTails", `${id}.protectedAnchors`), `${id}.protectedAnchors.homeTails`)
  requireStringArray(requireOwn(anchors, "xdgTails", `${id}.protectedAnchors`), `${id}.protectedAnchors.xdgTails`)
}

const validateUiDescriptor = (id: string, ui: HarnessUiDescriptor): void => {
  if (!isPlainObject(ui)) throw new HarnessContractError(`${id}: ui must be an object`)
  if (requireOwn(ui, "harnessId", `${id}.ui`) !== id) {
    throw new HarnessContractError(`${id}: ui.harnessId mismatch`)
  }
  requireNonBlankText(requireOwn(ui, "glyph", `${id}.ui`), `${id}.ui.glyph`)
  requireNonBlankText(requireOwn(ui, "defaultAuthKind", `${id}.ui`), `${id}.ui.defaultAuthKind`)
  requireNonBlankText(requireOwn(ui, "defaultAuthMethod", `${id}.ui`), `${id}.ui.defaultAuthMethod`)
  requireNonBlankText(requireOwn(ui, "signInMethodTitle", `${id}.ui`), `${id}.ui.signInMethodTitle`)
  requireNonBlankText(requireOwn(ui, "signInGuidance", `${id}.ui`), `${id}.ui.signInGuidance`)
  if (typeof requireOwn(ui, "showFromSourceOption", `${id}.ui`) !== "boolean") {
    throw new HarnessContractError(`${id}.ui.showFromSourceOption must be a boolean`)
  }
  const options = requireOwn(ui, "authMethodOptions", `${id}.ui`)
  if (!Array.isArray(options) || options.length === 0) {
    throw new HarnessContractError(`${id}.ui.authMethodOptions must be a non-empty array`)
  }
}

const assertDetectListMatches = (
  id: string,
  field: string,
  actual: unknown,
  expected: readonly string[] | undefined,
): void => {
  const actualList: readonly unknown[] | undefined =
    actual === undefined ? [] : Array.isArray(actual) ? actual : undefined
  const expectedList: readonly unknown[] = expected ?? []
  if (
    actualList === undefined ||
    actualList.length !== expectedList.length ||
    actualList.some((item, index) => item !== expectedList[index])
  ) {
    throw new HarnessContractError(
      `${id}: detect.resolution.${field} does not match profile launch/config`,
    )
  }
}

const validateDetectConsistency = (id: string, profile: HarnessProfile, detect: DetectDescriptor): void => {
  if (!isPlainObject(detect)) throw new HarnessContractError(`${id}: detect must be an object`)
  if (requireOwn(detect, "harnessId", `${id}.detect`) !== id) {
    throw new HarnessContractError(`${id}: detect.harnessId mismatch`)
  }
  const res = requireOwn(detect, "resolution", `${id}.detect`)
  if (!isPlainObject(res)) throw new HarnessContractError(`${id}: detect.resolution must be an object`)
  const resValue = (key: string): unknown => (Object.hasOwn(res, key) ? res[key] : undefined)
  if (resValue("envOverride") !== profile.launch.envOverride) {
    throw new HarnessContractError(`${id}: detect.resolution.envOverride does not match profile.launch.envOverride`)
  }
  if (resValue("precedence") !== profile.launch.precedence) {
    throw new HarnessContractError(`${id}: detect.resolution.precedence does not match profile.launch.precedence`)
  }
  if (resValue("optionBin") !== profile.options.bin) {
    throw new HarnessContractError(`${id}: detect.resolution.optionBin does not match profile.options.bin`)
  }
  if ((resValue("defaultCommand") ?? undefined) !== profile.launch.defaultCommand) {
    throw new HarnessContractError(`${id}: detect.resolution.defaultCommand does not match profile.launch.defaultCommand`)
  }
  const expectedManaged =
    profile.launch.managedInstall !== undefined || profile.launch.managedInstallFor !== undefined
  if (resValue("managedInstall") !== expectedManaged) {
    throw new HarnessContractError(`${id}: detect.resolution.managedInstall does not match profile.launch`)
  }
  assertDetectListMatches(id, "envOverrideAliases", resValue("envOverrideAliases"), profile.launch.envOverrideAliases)
  assertDetectListMatches(id, "commands", resValue("commands"), profile.launch.commands)
  assertDetectListMatches(id, "configAliases", resValue("configAliases"), profile.configAliases)
  assertDetectListMatches(id, "fallbackCommands", resValue("fallbackCommands"), profile.launch.fallbackCommands)
  const probeBin = profile.launch.defaultCommand ?? profile.id
  assertDetectListMatches(
    id,
    "acpSubcommand",
    resValue("acpSubcommand"),
    profile.launch.argv(probeBin, undefined, "darwin").slice(1),
  )
  const expectedVariantCommand = profile.launch.variantCommand?.("language-server")
  if (resValue("variantCommand") !== expectedVariantCommand) {
    throw new HarnessContractError(
      `${id}: detect.resolution.variantCommand does not match profile.launch.variantCommand`,
    )
  }
  const expectedDefaultRuntimeVariant = profile.supplyChain?.defaultRuntimeVariant
  if (resValue("defaultRuntimeVariant") !== expectedDefaultRuntimeVariant) {
    throw new HarnessContractError(
      `${id}: detect.resolution.defaultRuntimeVariant does not match profile.supplyChain.defaultRuntimeVariant`,
    )
  }
  const expectedDeclared = profile.launch.acpVersion ?? null
  if (detect.declared !== expectedDeclared) {
    throw new HarnessContractError(`${id}: detect.declared (${String(detect.declared)}) does not match profile.launch.acpVersion (${String(expectedDeclared)})`)
  }
}

const validateHooks = (id: string, bundle: RegisteredHarnessBundle): void => {
  if (bundle.detachedWatcher !== undefined && typeof bundle.detachedWatcher !== "function") {
    throw new HarnessContractError(`${id}: detachedWatcher must be a function when present`)
  }
  if (bundle.sessionEventAdapter !== undefined && typeof bundle.sessionEventAdapter !== "function") {
    throw new HarnessContractError(`${id}: sessionEventAdapter must be a function when present`)
  }
  if (bundle.signIn !== null) {
    if (!isPlainObject(bundle.signIn)) throw new HarnessContractError(`${id}: signIn must be an object or null`)
    if (bundle.signIn.resolveCommand !== undefined && typeof bundle.signIn.resolveCommand !== "function") {
      throw new HarnessContractError(`${id}: signIn.resolveCommand must be a function`)
    }
  }
  if (bundle.signOut !== null) {
    if (!isPlainObject(bundle.signOut)) throw new HarnessContractError(`${id}: signOut must be an object or null`)
    if (bundle.signOut.kind === "cli" && bundle.signOut.resolveCommand !== undefined && typeof bundle.signOut.resolveCommand !== "function") {
      throw new HarnessContractError(`${id}: signOut.resolveCommand must be a function`)
    }
    if (bundle.signOut.kind === "acp-rpc" && bundle.signOut.supportsVariant !== undefined && typeof bundle.signOut.supportsVariant !== "function") {
      throw new HarnessContractError(`${id}: signOut.supportsVariant must be a function`)
    }
  }
  if (bundle.interactiveOAuth !== null) {
    if (!isPlainObject(bundle.interactiveOAuth) || typeof bundle.interactiveOAuth.buildLaunch !== "function") {
      throw new HarnessContractError(`${id}: interactiveOAuth.buildLaunch must be a function`)
    }
  }
}

const validateHarnessBundle = (raw: RegisteredHarnessBundle): RegisteredHarnessBundle => {
  if (!isPlainObject(raw)) {
    throw new HarnessContractError("harness bundle must be an object")
  }
  requireOwn(raw, "adapter", "bundle")
  requireOwn(raw, "profile", "bundle")
  requireOwn(raw, "dialect", "bundle")
  requireOwn(raw, "permissions", "bundle")
  requireOwn(raw, "authMount", "bundle")
  requireOwn(raw, "signIn", "bundle")
  requireOwn(raw, "signOut", "bundle")
  requireOwn(raw, "interactiveOAuth", "bundle")
  requireOwn(raw, "protectedAnchors", "bundle")
  requireOwn(raw, "managedMigrationRoots", "bundle")
  requireOwn(raw, "diagnosticLabel", "bundle")
  requireOwn(raw, "qualification", "bundle")
  requireOwn(raw, "ui", "bundle")
  requireOwn(raw, "detect", "bundle")

  const adapter = defineHarnessAdapter(raw.adapter)
  if (adapter.wireProtocol !== 1) {
    throw new HarnessContractError(`${adapter.id}: active harness bundles must declare wireProtocol 1`)
  }
  const id = requireNonBlankId(adapter.id, "adapter.id")
  const profileId = requireNonBlankId(raw.profile.id, `${id}.profile.id`)
  const providerId = requireNonBlankId(raw.profile.provider, `${id}.profile.provider`)
  const dialectId = requireNonBlankId(raw.dialect.id, `${id}.dialect.id`)
  const permId = requireNonBlankId(raw.permissions.harnessId, `${id}.permissions.harnessId`)
  if (profileId !== id || dialectId !== id || permId !== id) {
    throw new HarnessContractError(
      `${id}: mismatched ids across adapter (${id}), profile (${profileId}), dialect (${dialectId}), permissions (${permId})`,
    )
  }
  if (raw.dialect !== raw.profile.dialect) {
    throw new HarnessContractError(`${id}: bundle.dialect must reference the exact same object as profile.dialect`)
  }
  if (raw.permissions !== raw.profile.permissionMetadata) {
    throw new HarnessContractError(`${id}: bundle.permissions must reference the exact same object as profile.permissionMetadata`)
  }
  if (raw.authMount !== (raw.profile.accountIsolation?.mountLayout ?? null)) {
    throw new HarnessContractError(`${id}: bundle.authMount must reference the exact same object as profile.accountIsolation.mountLayout`)
  }
  if (raw.signIn !== (raw.profile.signInAction ?? null)) {
    throw new HarnessContractError(`${id}: bundle.signIn must reference the exact same object as profile.signInAction`)
  }
  if (raw.signOut !== (raw.profile.signOutAction ?? null)) {
    throw new HarnessContractError(`${id}: bundle.signOut must reference the exact same object as profile.signOutAction`)
  }
  if (raw.interactiveOAuth !== (raw.profile.accountIsolation?.interactiveOAuth ?? null)) {
    throw new HarnessContractError(`${id}: bundle.interactiveOAuth must reference the exact same object as profile.accountIsolation.interactiveOAuth`)
  }
  if (raw.authMount !== null) validateAuthMount(id, raw.authMount)
  validateProtectedAnchors(id, raw.protectedAnchors)
  if (!Array.isArray(raw.managedMigrationRoots)) {
    throw new HarnessContractError(`${id}: managedMigrationRoots must be an array`)
  }
  for (const root of raw.managedMigrationRoots) {
    if (typeof root !== "string" || !isValidManagedMigrationRoot(root)) {
      throw new HarnessContractError(`${id}: invalid managedMigrationRoots entry ${JSON.stringify(root)}`)
    }
  }
  requireNonBlankText(raw.diagnosticLabel, `${id}.diagnosticLabel`)
  if (!Array.isArray(raw.qualification)) {
    throw new HarnessContractError(`${id}: qualification must be an array`)
  }
  const qualification = Object.freeze(raw.qualification.map((entry) => validateQualificationReceipt(entry, id)))
  validateUiDescriptor(id, raw.ui)
  validateDetectConsistency(id, raw.profile, raw.detect)
  validateHooks(id, raw)
  void providerId
  return Object.freeze({ ...raw, adapter, qualification })
}

export interface HarnessBundleRegistry {
  readonly bundles: readonly RegisteredHarnessBundle[]
  readonly adapters: readonly HarnessAdapter[]
  readonly profiles: readonly HarnessProfile[]
  readonly ids: readonly string[]
  readonly bundleFor: (id: string) => RegisteredHarnessBundle | undefined
  readonly profileFor: (id: string) => HarnessProfile | undefined
  readonly qualificationVerifierFor: (id: string) => BundleQualificationVerifier | undefined
  readonly canonicalOptionId: (id: string) => string
  readonly protectedAnchors: ProtectedAnchors
  readonly managedMigrationRoots: readonly string[]
  readonly diagnosticLabels: Readonly<Record<string, string>>
  readonly isProprietaryClosedCli: (harnessId: string) => boolean
  readonly supportsOpenSourceUpdate: (harnessId: string) => boolean
  readonly defaultRuntimeVariantFor: (harnessId: string) => "cli" | "language-server" | undefined
}

export const createHarnessBundleRegistry = (
  rawBundles: readonly RegisteredHarnessBundle[],
): HarnessBundleRegistry => {
  if (!Array.isArray(rawBundles) || rawBundles.length === 0) {
    throw new HarnessContractError("harness bundle registry requires at least one bundle")
  }
  const validated = rawBundles.map(validateHarnessBundle)
  const bundleById = new Map<string, RegisteredHarnessBundle>()
  const profileById = new Map<string, HarnessProfile>()
  const verifierById = new Map<string, BundleQualificationVerifier>()
  const profileByCommand = new Map<string, HarnessProfile>()
  const providerOwners = new Map<string, string>()
  const aliasToCanonical = new Map<string, string>()

  const allGlobs: string[] = []
  const allShellDots: string[] = []
  const allHomeTails: string[] = []
  const allXdgTails: string[] = []
  const allMigrationRoots: string[] = []
  const labelMap: Record<string, string> = {}
  Object.setPrototypeOf(labelMap, null)

  for (const bundle of validated) {
    const id = bundle.adapter.id
    if (bundleById.has(id)) {
      throw new HarnessContractError(`duplicate harness bundle id "${id}"`)
    }
    bundleById.set(id, bundle)
    profileById.set(id, bundle.profile)
    verifierById.set(id, createBundleQualificationVerifier(id, bundle.qualification))
    const provider = bundle.profile.provider
    const existingProviderOwner = providerOwners.get(provider)
    if (existingProviderOwner !== undefined) {
      throw new HarnessContractError(
        `duplicate provider id "${provider}" across "${existingProviderOwner}" and "${id}"`,
      )
    }
    providerOwners.set(provider, id)
    if (bundle.profile.launch.defaultCommand !== undefined && !profileByCommand.has(bundle.profile.launch.defaultCommand)) {
      profileByCommand.set(bundle.profile.launch.defaultCommand, bundle.profile)
    }
    allGlobs.push(...bundle.protectedAnchors.globs)
    allShellDots.push(...bundle.protectedAnchors.shellDotAnchors)
    allHomeTails.push(...bundle.protectedAnchors.homeTails)
    allXdgTails.push(...bundle.protectedAnchors.xdgTails)
    allMigrationRoots.push(...bundle.managedMigrationRoots)
    labelMap[id] = bundle.diagnosticLabel
  }

  for (const bundle of validated) {
    const id = bundle.adapter.id
    const registerAlias = (rawAlias: string, source: string): void => {
      const alias = requireNonBlankId(rawAlias, `${id}.${source}`)
      if (alias === id) return
      if (bundleById.has(alias)) {
        throw new HarnessContractError(`${id}: alias "${alias}" collides with registered harness id "${alias}"`)
      }
      const existingProviderOwner = providerOwners.get(alias)
      if (existingProviderOwner !== undefined && existingProviderOwner !== id) {
        throw new HarnessContractError(`${id}: alias "${alias}" collides with provider of "${existingProviderOwner}"`)
      }
      const existingAliasOwner = aliasToCanonical.get(alias)
      if (existingAliasOwner !== undefined && existingAliasOwner !== id) {
        throw new HarnessContractError(
          `duplicate alias "${alias}" across "${existingAliasOwner}" and "${id}"`,
        )
      }
      aliasToCanonical.set(alias, id)
    }
    if (bundle.profile.provider !== id) {
      registerAlias(bundle.profile.provider, "provider")
    }
    for (const alias of bundle.profile.configAliases ?? []) {
      registerAlias(alias, "configAliases")
    }
  }

  const canonicalOptionId = (id: string): string => aliasToCanonical.get(id) ?? id
  const bundleFor = (id: string): RegisteredHarnessBundle | undefined =>
    typeof id === "string" ? bundleById.get(id) : undefined
  const profileFor = (id: string): HarnessProfile | undefined =>
    typeof id === "string" ? profileById.get(id) : undefined
  const qualificationVerifierFor = (id: string): BundleQualificationVerifier | undefined =>
    typeof id === "string" ? verifierById.get(id) : undefined

  const protectedAnchors: ProtectedAnchors = Object.freeze({
    globs: Object.freeze([...new Set(allGlobs)]),
    shellDotAnchors: Object.freeze([...new Set(allShellDots)]),
    homeTails: Object.freeze([...new Set(allHomeTails)]),
    xdgTails: Object.freeze([...new Set(allXdgTails)]),
  })

  return Object.freeze({
    bundles: Object.freeze([...validated]),
    adapters: Object.freeze(validated.map((bundle) => bundle.adapter)),
    profiles: Object.freeze(validated.map((bundle) => bundle.profile)),
    ids: Object.freeze(validated.map((bundle) => bundle.adapter.id)),
    bundleFor,
    profileFor,
    qualificationVerifierFor,
    canonicalOptionId,
    protectedAnchors,
    managedMigrationRoots: Object.freeze([...new Set(allMigrationRoots)]),
    diagnosticLabels: Object.freeze(labelMap),
    isProprietaryClosedCli: (harnessId: string): boolean =>
      (profileById.get(canonicalOptionId(harnessId)) ?? profileByCommand.get(harnessId))
        ?.supplyChain?.proprietaryClosedCli ?? false,
    supportsOpenSourceUpdate: (harnessId: string): boolean =>
      harnessId === "steward" || (profileById.get(harnessId)?.supplyChain?.supportsOpenSourceUpdate ?? false),
    defaultRuntimeVariantFor: (harnessId: string): "cli" | "language-server" | undefined =>
      profileById.get(harnessId)?.supplyChain?.defaultRuntimeVariant,
  })
}
