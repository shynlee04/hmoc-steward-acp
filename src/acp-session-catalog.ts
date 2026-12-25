// Shared ACP catalog semantics for the native driver and registry:
//
//   - semantic facet lookup (`findCatalogFacet`): mode / model / effort
//     resolve by wire id OR category plus profile-declared effort aliases
//     (Devin `thought_level`, Antigravity `thinking_level` with
//     `category: "thought_level"`) — callers never hardcode a literal id.
//   - `decodeConfigOptionsResponse` / `learnSessionCatalog` /
//     `mergeConfigOptionsIntoCatalog`: the complete-catalog relearn an ACP
//     v1 `session/set_config_option` response carries, including full
//     `otherOptions` preservation and removed-facet dropping.
//   - `evaluateCatalogIntent` (pure) + `executeConfirmedConfigWrite`
//     (ordered mode → model → full-response relearn → effort → bypass).
//   - `verifyHarnessCatalogSustainability`: verbatim observed membership
//     plus recorded auth verdicts only — no credential-shaped fields and no
//     login remediation inference.
//   - `projectCatalogToProviderModels`: sentinel plus verbatim observed
//     models; per-model effort variants only from update rows that
//     co-observed that model — never `<model>#<effort>` composite rows.
//   - `resolveSanitizedMcpServers` (explicit caller-supplied MCP transport
//     only — never a host scrape).
//   - `classifySessionLoadError`.
//
// The persisted `CatalogEvidence` document family lives in
// `src/core/catalog-evidence.ts` and is re-exported here for existing
// callers.
//
// Pure domain + engine-port calls only: no Solid, no TUI, no node:fs.
import type {
  ConfigOption,
  ConfigOptionChoice,
  InitializeResult,
  NewSessionResult,
  SessionMode,
} from "./acp-types"
import { asPlainRecord as asRecord } from "./protocol/plain-record"
import { TERMINAL_FAILURE_CLASSES } from "./wire-dialect-core"
import type { FailureClass, SessionVendorCatalog } from "./wire-dialect-core"
import type { HarnessProfile } from "./harness-profile-types"
import {
  optionMetaOf,
} from "./core/catalog-evidence"
import type { ForeignOptionCatalog } from "./core/catalog-evidence"

// --- Semantic facet lookup ---------------------------------------------------

export type CatalogSemanticRole = "mode" | "model" | "effort" | "permissions"

// The default effort-facet id preference order when a profile declares no
// `effortOptionIds`: Antigravity 1.4.0's `thinking_level` first, then
// Devin's `thought_level`, then the generic `thinking` spelling. Matching
// prefers an exact id hit; the wire `category` is the semantic fallback so
// `id: "thinking_level", category: "thought_level"` still resolves.
export const DEFAULT_EFFORT_OPTION_IDS: readonly string[] = [
  "thinking_level",
  "thought_level",
  "thinking",
  "reasoning_effort",
  "effort",
]
const EFFORT_CATEGORIES: ReadonlySet<string> = new Set([
  "thought_level",
  "thinking_level",
  "thinking",
  "reasoning_effort",
  "effort",
])

export type EffortProfile = Pick<HarnessProfile, "effortOptionIds" | "permissionsFacet">

/**
 * Resolve one semantic facet from a wire `configOptions` list. Returns the
 * actual `ConfigOption` — its `.id` is the wire id a write must use — or
 * `undefined` when the facet is absent. Never guesses a fallback id.
 */
export const findCatalogFacet = (
  options: ReadonlyArray<ConfigOption> | undefined,
  semanticRole: CatalogSemanticRole,
  profile?: EffortProfile,
): ConfigOption | undefined => {
  if (options === undefined || options.length === 0) return undefined
  if (semanticRole === "mode") {
    return options.find((option) => option.id === "mode" || option.category === "mode")
  }
  if (semanticRole === "model") {
    return options.find((option) => option.id === "model" || option.category === "model")
  }
  if (semanticRole === "permissions") {
    const declaredId = profile?.permissionsFacet?.id
    if (declaredId !== undefined) {
      const byProfile = options.find((option) => option.id === declaredId)
      if (byProfile !== undefined) return byProfile
    }
    return options.find((option) => option.category === "permissions" || option.id === "permissions" || option.id === "allow_all")
  }
  const ids = profile?.effortOptionIds ?? DEFAULT_EFFORT_OPTION_IDS
  for (const id of ids) {
    const found = options.find((option) => option.id === id)
    if (found !== undefined) return found
  }
  return options.find((option) => option.category !== undefined && EFFORT_CATEGORIES.has(option.category))
}

// --- Catalog projection ------------------------------------------------------

// Where the mode facet's evidence came from on the wire: the independent
// `modes` object on session results, or a `configOptions` entry.
export type ModeSource = "modes" | "configOptions"

export interface ForeignModeCatalog {
  readonly source: ModeSource
  readonly optionId?: string
  readonly currentModeId?: string
  readonly availableModeIds: ReadonlyArray<string>
}

export interface ForeignSessionCatalog {
  readonly rawConfigOptions: ReadonlyArray<ConfigOption>
  readonly rawModes?: NewSessionResult["modes"]
  readonly mode?: ForeignModeCatalog
  readonly model?: ForeignOptionCatalog
  readonly thinking?: ForeignOptionCatalog
  readonly permissions?: ForeignOptionCatalog
  readonly vendorCatalog?: SessionVendorCatalog
  // Every non-role facet the wire returned, keyed by option id — preserved
  // across full-response relearns so unrelated facets are never dropped.
  readonly otherOptions: ReadonlyMap<string, ForeignOptionCatalog>
}

const optionCatalogOf = (option: ConfigOption): ForeignOptionCatalog => {
  const meta = optionMetaOf(option)
  return {
    optionId: option.id,
    ...(option.category === undefined ? {} : { category: option.category }),
    ...(option.type === undefined ? {} : { type: option.type }),
    ...(option.description === undefined ? {} : { description: option.description }),
    ...(option.currentValue === undefined ? {} : { currentValue: option.currentValue }),
    values: (option.options ?? []).map((choice) => choice.value).filter((value) => value.length > 0),
    options: option.options ?? [],
    ...(meta === undefined ? {} : { _meta: meta }),
  }
}

const ROLES: readonly CatalogSemanticRole[] = ["mode", "model", "effort"]

// Build the semantic projection of a complete `configOptions` array plus an
// optional independent `modes` object. When `modes` is present it is the
// authoritative mode evidence; a configOptions mode facet is still kept as
// the writable `optionId` when both exist.
const projectCatalog = (
  configOptions: ReadonlyArray<ConfigOption> | undefined,
  modes: NewSessionResult["modes"] | undefined,
  profile: EffortProfile | undefined,
  previous: ForeignSessionCatalog | undefined,
  vendorCatalog?: SessionVendorCatalog,
): ForeignSessionCatalog => {
  const modelFacet = findCatalogFacet(configOptions, "model", profile)
  const effortFacet = findCatalogFacet(configOptions, "effort", profile)
  const modeFacet = findCatalogFacet(configOptions, "mode", profile)
  const permissionsFacet = findCatalogFacet(configOptions, "permissions", profile)
  const roleIds = new Set<string>(
    [modelFacet?.id, effortFacet?.id, modeFacet?.id, permissionsFacet?.id].filter((id): id is string => id !== undefined),
  )
  const otherOptions = new Map<string, ForeignOptionCatalog>()
  for (const option of configOptions ?? []) {
    if (roleIds.has(option.id)) continue
    otherOptions.set(option.id, optionCatalogOf(option))
  }
  const modesIds = modes?.availableModes?.map((mode: SessionMode) => mode.id).filter((id) => id.length > 0)
  // A `modes` object carried on THIS carrier is the dedicated mode state
  // and its currentModeId wins; a snapshot carried over from the previous
  // catalog is older evidence — a fresh configOptions mode facet on this
  // carrier reports the newer current.
  const modesFresh = modes !== undefined && modes !== previous?.rawModes
  const currentModeId = modesFresh
    ? (modes?.currentModeId ?? modeFacet?.currentValue)
    : (modeFacet?.currentValue ?? modes?.currentModeId)
  let mode: ForeignModeCatalog | undefined
  if (modes !== undefined || modeFacet !== undefined) {
    mode = {
      source: modes !== undefined ? "modes" : "configOptions",
      ...(modeFacet?.id === undefined ? {} : { optionId: modeFacet.id }),
      ...(currentModeId === undefined ? {} : { currentModeId }),
      availableModeIds:
        modesIds !== undefined && modesIds.length > 0
          ? modesIds
          : (modeFacet?.options ?? []).map((choice) => choice.value).filter((value) => value.length > 0),
    }
  }
  const model: ForeignOptionCatalog | undefined = modelFacet === undefined ? undefined : optionCatalogOf(modelFacet)
  const resolvedVendorCatalog = vendorCatalog ?? previous?.vendorCatalog
  return {
    rawConfigOptions: configOptions ?? [],
    ...(modes === undefined ? (previous?.rawModes === undefined ? {} : { rawModes: previous.rawModes }) : { rawModes: modes }),
    ...(mode === undefined ? {} : { mode }),
    ...(model === undefined ? {} : { model }),
    ...(effortFacet === undefined ? {} : { thinking: optionCatalogOf(effortFacet) }),
    ...(permissionsFacet === undefined ? {} : { permissions: optionCatalogOf(permissionsFacet) }),
    ...(resolvedVendorCatalog === undefined ? {} : { vendorCatalog: resolvedVendorCatalog }),
    otherOptions,
  }
}

/**
 * First learn of a session result (`session/new`/`session/load` body or any
 * complete catalog carrier). Facets absent from `configOptions` stay absent;
 * an independent `modes` object is adopted verbatim.
 */
export const learnSessionCatalog = (
  result: {
    readonly configOptions?: ReadonlyArray<ConfigOption>
    readonly modes?: NewSessionResult["modes"]
    readonly vendorCatalog?: SessionVendorCatalog
  },
  profile?: EffortProfile,
): ForeignSessionCatalog =>
  projectCatalog(result.configOptions, result.modes, profile, undefined, result.vendorCatalog)

/**
 * Relearn a catalog from a `configOptions` carrier. Every carrier is a
 * complete list per ACP v1 — `session/set_config_option` responses,
 * session results, and `config_option_update` frames alike ("the full set
 * of configuration options and their current values") — so the carrier
 * replaces every option-derived facet: a facet absent from the list was
 * removed on the wire and drops out, while every unrelated returned facet
 * refreshes `otherOptions`. Independent `modes` evidence is preserved —
 * the mode facet only moves when the carrier actually reports one.
 */
export const mergeConfigOptionsIntoCatalog = (
  previous: ForeignSessionCatalog,
  updatedOptions: ReadonlyArray<ConfigOption>,
  profile?: EffortProfile,
): ForeignSessionCatalog => projectCatalog(updatedOptions, previous.rawModes, profile, previous)

// --- Config-response decoding ------------------------------------------------

export interface SkippedConfigOption {
  readonly index: number
  readonly id?: string
  readonly detail: string
}

export type ConfigResponseDecode =
  | {
      readonly kind: "options"
      readonly configOptions: ReadonlyArray<ConfigOption>
      readonly skipped?: ReadonlyArray<SkippedConfigOption>
    }
  | { readonly kind: "empty" }
  | { readonly kind: "malformed"; readonly detail: string }

export { asRecord }
export const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

// Structural view of an ACP wire error — `AcpError` (src/acp.ts) and
// any other engine's equivalent both qualify. The core never imports the
// wire client for an `instanceof`; a thrown value carries ACP facts when
// it records a numeric JSON-RPC `code` (Node system errors carry string
// codes like "ENOENT" and correctly fail this check).
export interface AcpErrorFacts {
  readonly code: number
  readonly wireMessage?: string
  readonly userMessage?: string
  readonly terminal?: boolean
  readonly failureClass?: FailureClass
  readonly permanentFailure?: string
  readonly operation?: string
  // FB-04: the dialect's positive load verdict — see `ErrorRefinement`.
  readonly loadFailure?: "not-found"
}

const VALID_FAILURE_CLASS_MAP: ReadonlyMap<string, FailureClass> = new Map<string, FailureClass>(
  ([...TERMINAL_FAILURE_CLASSES, "retryable", "unknown"] as const).map((klass) => [klass, klass] as const),
)

const asFailureClass = (value: unknown): FailureClass | undefined => {
  const raw = asString(value)
  return raw === undefined ? undefined : VALID_FAILURE_CLASS_MAP.get(raw)
}

export const acpErrorFacts = (error: unknown): AcpErrorFacts | undefined => {
  const record = asRecord(error)
  if (record === undefined) return undefined
  const code = record.code
  if (typeof code !== "number" || !Number.isFinite(code)) return undefined
  const wireMessage = asString(record.wireMessage)
  const userMessage = asString(record.userMessage)
  const permanentFailure = asString(record.permanentFailure)
  const operation = asString(record.operation)
  const failureClass = asFailureClass(record.failureClass)
  const terminal = typeof record.terminal === "boolean" ? record.terminal : undefined
  const loadFailure = record.loadFailure === "not-found" ? ("not-found" as const) : undefined
  return {
    code,
    ...(wireMessage === undefined ? {} : { wireMessage }),
    ...(userMessage === undefined ? {} : { userMessage }),
    ...(terminal === undefined ? {} : { terminal }),
    ...(failureClass === undefined ? {} : { failureClass }),
    ...(permanentFailure === undefined ? {} : { permanentFailure }),
    ...(operation === undefined ? {} : { operation }),
    ...(loadFailure === undefined ? {} : { loadFailure }),
  }
}

const BOOLEAN_DEFAULT_CHOICES: readonly ConfigOptionChoice[] = [
  { value: "true", name: "Enabled" },
  { value: "false", name: "Disabled" },
]

const decodeFlatChoice = (
  optionId: string,
  choice: unknown,
  seenChoices: Set<string>,
): { readonly ok: true; readonly choice: ConfigOptionChoice } | { readonly ok: false; readonly detail: string } => {
  const choiceRecord = asRecord(choice)
  if (choiceRecord === undefined || typeof choiceRecord.value !== "string" || choiceRecord.value.length === 0) {
    return { ok: false, detail: `config option ${JSON.stringify(optionId)} has a choice with no string value` }
  }
  if (choiceRecord.options !== undefined || choiceRecord.group !== undefined || choiceRecord.groupId !== undefined) {
    return { ok: false, detail: `config option ${JSON.stringify(optionId)} has a grouped/nested choice shape` }
  }
  if (seenChoices.has(choiceRecord.value)) {
    return {
      ok: false,
      detail: `config option ${JSON.stringify(optionId)} has duplicate choice value ${JSON.stringify(choiceRecord.value)}`,
    }
  }
  seenChoices.add(choiceRecord.value)
  let choiceMeta: Record<string, unknown> | null | undefined
  if (choiceRecord._meta !== undefined) {
    if (choiceRecord._meta === null) {
      choiceMeta = null
    } else {
      const metaRecord = asRecord(choiceRecord._meta)
      if (metaRecord === undefined) {
        return {
          ok: false,
          detail: `config option ${JSON.stringify(optionId)} choice ${JSON.stringify(choiceRecord.value)} _meta is not an object or null`,
        }
      }
      choiceMeta = metaRecord
    }
  }
  return {
    ok: true,
    choice: {
      value: choiceRecord.value,
      name: typeof choiceRecord.name === "string" ? choiceRecord.name : choiceRecord.value,
      ...(typeof choiceRecord.description === "string" ? { description: choiceRecord.description } : {}),
      ...(choiceMeta === undefined ? {} : { _meta: choiceMeta }),
    },
  }
}

const decodeOptionChoices = (
  optionId: string,
  rawOptions: unknown,
): { readonly ok: true; readonly choices: ConfigOptionChoice[] } | { readonly ok: false; readonly detail: string } => {
  if (!Array.isArray(rawOptions)) {
    return { ok: false, detail: `config option ${JSON.stringify(optionId)} options is not an array` }
  }
  const choices: ConfigOptionChoice[] = []
  if (rawOptions.length === 0) return { ok: true, choices }
  const first = asRecord(rawOptions[0])
  if (first === undefined) {
    return { ok: false, detail: `config option ${JSON.stringify(optionId)} has a non-object choice` }
  }
  if (first.group !== undefined || first.groupId !== undefined) {
    const seenGroups = new Set<string>()
    const seenAcrossGroups = new Set<string>()
    for (const item of rawOptions) {
      const group = asRecord(item)
      if (group === undefined) {
        return { ok: false, detail: `config option ${JSON.stringify(optionId)} has a non-object group` }
      }
      const groupKey = typeof group.groupId === "string" ? group.groupId : typeof group.group === "string" ? group.group : undefined
      if (groupKey === undefined || groupKey.length === 0 || typeof group.name !== "string") {
        return { ok: false, detail: `config option ${JSON.stringify(optionId)} has a malformed group` }
      }
      if (seenGroups.has(groupKey)) {
        return { ok: false, detail: `config option ${JSON.stringify(optionId)} has duplicate group ${JSON.stringify(groupKey)}` }
      }
      seenGroups.add(groupKey)
      if (!Array.isArray(group.options)) {
        return { ok: false, detail: `config option ${JSON.stringify(optionId)} group ${JSON.stringify(groupKey)} has non-array options` }
      }
      const seenInGroup = new Set<string>()
      for (const child of group.options) {
        const parsedChild = decodeFlatChoice(optionId, child, seenInGroup)
        if (!parsedChild.ok) return parsedChild
        // ACP v1 select groups (e.g. Recommended + All) may repeat the same
        // value across distinct groups; preserve first occurrence deterministically.
        if (!seenAcrossGroups.has(parsedChild.choice.value)) {
          seenAcrossGroups.add(parsedChild.choice.value)
          choices.push(parsedChild.choice)
        }
      }
    }
    return { ok: true, choices }
  }
  const seenChoices = new Set<string>()
  for (const choice of rawOptions) {
    const parsedChoice = decodeFlatChoice(optionId, choice, seenChoices)
    if (!parsedChoice.ok) return parsedChoice
    choices.push(parsedChoice.choice)
  }
  return { ok: true, choices }
}

/**
 * Decode a wire `configOptions` carrier (`session/new`, `session/load`,
 * `session/set_config_option`, `config_option_update` params). ACP v1
 * requires a write response to carry the complete current list; anything
 * else is not a confirmation. Every malformed/unsupported shape —
 * non-record entries, missing or duplicate ids, non-array `options`,
 * malformed groups, duplicate choice values across flat or grouped options,
 * wrong-typed fields — is a typed `malformed` verdict with a named
 * detail, never a fabricated empty success. `{ kind: "empty" }` only when
 * the carrier legitimately carries no list at all (a standard
 * `session/set_mode {}` acknowledgment is the valid example).
 */
const decodeSingleConfigOption = (
  item: unknown,
  seenIds: Set<string>,
):
  | { readonly ok: true; readonly option: ConfigOption & { readonly _meta?: Record<string, unknown> | null } }
  | { readonly ok: false; readonly id?: string; readonly detail: string } => {
  const entry = asRecord(item)
  if (entry === undefined) return { ok: false, detail: "configOptions entry is not an object" }
  if (typeof entry.id !== "string" || entry.id.length === 0) {
    return { ok: false, detail: "configOptions entry has no string id" }
  }
  const id = entry.id
  if (seenIds.has(id)) return { ok: false, id, detail: `duplicate configOptions id ${JSON.stringify(id)}` }
  if (entry.name !== undefined && typeof entry.name !== "string") {
    return { ok: false, id, detail: `config option ${JSON.stringify(id)} name is not a string` }
  }
  if (entry.description !== undefined && entry.description !== null && typeof entry.description !== "string") {
    return { ok: false, id, detail: `config option ${JSON.stringify(id)} description is not a string or null` }
  }
  if (entry.category !== undefined && entry.category !== null && typeof entry.category !== "string") {
    return { ok: false, id, detail: `config option ${JSON.stringify(id)} category is not a string or null` }
  }
  if (entry.type !== undefined && typeof entry.type !== "string") {
    return { ok: false, id, detail: `config option ${JSON.stringify(id)} type is not a string` }
  }

  let currentValue: string | undefined
  if (entry.type === "boolean") {
    if (typeof entry.currentValue === "boolean") {
      currentValue = entry.currentValue ? "true" : "false"
    } else if (entry.currentValue === "true" || entry.currentValue === "false") {
      currentValue = entry.currentValue
    } else {
      return { ok: false, id, detail: `config option ${JSON.stringify(id)} boolean currentValue must be a boolean` }
    }
  } else {
    if (entry.currentValue !== undefined && typeof entry.currentValue !== "string") {
      return { ok: false, id, detail: `config option ${JSON.stringify(id)} currentValue is not a string` }
    }
    // ACP v1: `SessionConfigSelect` REQUIRES `currentValue` — a `select`
    // without it is a malformed carrier, never an "unselected" hint.
    if (entry.type === "select" && (typeof entry.currentValue !== "string" || entry.currentValue.length === 0)) {
      return { ok: false, id, detail: `config option ${JSON.stringify(id)} is a select with no non-empty currentValue` }
    }
    currentValue = typeof entry.currentValue === "string" ? entry.currentValue : undefined
  }

  let meta: Record<string, unknown> | null | undefined
  if (entry._meta !== undefined) {
    if (entry._meta === null) {
      meta = null
    } else {
      const metaRecord = asRecord(entry._meta)
      if (metaRecord === undefined) {
        return { ok: false, id, detail: `config option ${JSON.stringify(id)} _meta is not an object or null` }
      }
      meta = metaRecord
    }
  }

  let choices: readonly ConfigOptionChoice[] | undefined
  if (entry.options !== undefined) {
    const decodedChoices = decodeOptionChoices(id, entry.options)
    if (!decodedChoices.ok) return { ok: false, id, detail: decodedChoices.detail }
    choices = decodedChoices.choices
  } else if (entry.type === "boolean") {
    choices = BOOLEAN_DEFAULT_CHOICES
  }

  seenIds.add(id)
  return {
    ok: true,
    option: {
      id,
      name: typeof entry.name === "string" ? entry.name : id,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      ...(typeof entry.category === "string" ? { category: entry.category } : {}),
      ...(typeof entry.type === "string" ? { type: entry.type } : {}),
      ...(currentValue === undefined ? {} : { currentValue }),
      ...(choices === undefined ? {} : { options: choices }),
      ...(meta === undefined ? {} : { _meta: meta }),
    },
  }
}

export const decodeConfigOptionsResponse = (
  raw: unknown,
  options?: { readonly mode?: "strict" | "resilient" },
): ConfigResponseDecode => {
  const record = asRecord(raw)
  if (record === undefined) return { kind: "empty" }
  const rawList = record.configOptions
  if (rawList === undefined || rawList === null) return { kind: "empty" }
  if (!Array.isArray(rawList)) return { kind: "malformed", detail: "configOptions is not an array" }

  const resilient = options?.mode === "resilient"
  const parsed: ConfigOption[] = []
  const skipped: SkippedConfigOption[] = []
  const seenIds = new Set<string>()
  for (let index = 0; index < rawList.length; index++) {
    const decoded = decodeSingleConfigOption(rawList[index], seenIds)
    if (!decoded.ok) {
      if (!resilient) return { kind: "malformed", detail: decoded.detail }
      skipped.push({ index, ...(decoded.id === undefined ? {} : { id: decoded.id }), detail: decoded.detail })
      continue
    }
    parsed.push(decoded.option)
  }
  if (resilient && rawList.length > 0 && parsed.length === 0) {
    return { kind: "malformed", detail: skipped[0]?.detail ?? "all configOptions entries were malformed" }
  }
  return {
    kind: "options",
    configOptions: parsed,
    ...(skipped.length === 0 ? {} : { skipped }),
  }
}

export type TargetConfigOptionCheck =
  | { readonly ok: true; readonly option: ConfigOption }
  | { readonly ok: false; readonly reason: "duplicate" | "skipped" | "missing"; readonly detail: string }

// Target-specific integrity for resiliently decoded write confirmations: an
// unrelated malformed sibling stays tolerated, while the requested option must
// appear exactly once, decode cleanly, and be reported by exact requested id.
export const validateDecodedTargetOption = (
  raw: unknown,
  decoded: Extract<ConfigResponseDecode, { readonly kind: "options" }>,
  targetId: string,
): TargetConfigOptionCheck => {
  const rawList = asRecord(raw)?.configOptions
  let occurrences = 0
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      if (asRecord(item)?.id === targetId) occurrences += 1
    }
  }
  if (occurrences > 1) {
    return { ok: false, reason: "duplicate", detail: `configOptions repeated target ${JSON.stringify(targetId)} ${occurrences} times` }
  }
  const skipped = decoded.skipped?.find((item) => item.id === targetId)
  if (skipped !== undefined) {
    return { ok: false, reason: "skipped", detail: `target ${JSON.stringify(targetId)} was malformed: ${skipped.detail}` }
  }
  const option = decoded.configOptions.find((item) => item.id === targetId)
  if (option === undefined) {
    return { ok: false, reason: "missing", detail: `configOptions omitted target ${JSON.stringify(targetId)}` }
  }
  return { ok: true, option }
}

export const hasAmbiguousDuplicateConfigOption = (
  decoded: Extract<ConfigResponseDecode, { readonly kind: "options" }>,
): boolean =>
  decoded.skipped?.some((item) => item.id !== undefined && decoded.configOptions.some((option) => option.id === item.id)) ?? false

// --- Catalog evidence --------------------------------------------------------

// The persisted document family lives in `src/core/catalog-evidence.ts`;
// this module re-exports its former surface so existing callers stay stable.
export {
  CATALOG_EVIDENCE_PREFIX, catalogBinaryStampEqual, catalogEvidenceKey, catalogEvidenceRowInScope,
  catalogMembershipExpectation, classifyRowScope, evaluateCatalogEvidenceScope,
  extractCatalogFacetEvidence, freshestCatalogFacetEvidence,
  isCanonicalIsoTimestamp, isCompleteCatalogObservationRow, normalizeWorkspaceIdentity, parseCatalogEvidence,
  parseCatalogMetadata, unchangedContextLimitObservation,
} from "./core/catalog-evidence"
export type {
  CatalogBinaryStamp, CatalogEvidence, CatalogEvidenceObservation, CatalogEvidenceScopeExpectation,
  CatalogFacetEvidence, CatalogHintSummary, CatalogMetadata, CatalogMetadataRow, CatalogMetadataSection,
  CatalogObservationSource, CatalogRowScopeExpectation, CatalogRowScopeVerdict, CatalogScopeIdentity,
  CatalogScopeKind, CatalogScopeMismatchField, CatalogScopeStamp, CatalogSource, ForeignOptionCatalog,
} from "./core/catalog-evidence"

// The single read of the wire-advertised ACP `session/load` capability — the
// shared accessor, so the native driver and the doctor gate identically
// instead of keeping a third copy.
export const advertisesLoadSession = (initialized: InitializeResult | undefined): boolean =>
  initialized?.agentCapabilities?.["loadSession"] === true
