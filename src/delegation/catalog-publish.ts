// MH-24 (REQ-HARN-26): the observed-catalog publication unit — one instance
// per Harness registration. It owns the evidence/scope pair the public
// provider inventory projects from, the publisher's held editor push, and
// the driver's catalog-observation callback. `registerHarnessDelegation`
// composes it; the host's `provider.reload()` seam replays the registration
// transform, which re-reads `inventory()` for the freshest projection.
import { Model, Plugin, Provider } from "@opencode/plugin"
import {
  lkgProviderCatalogEvidence,
  projectCatalogToProviderModels,
  providerCatalogPublicationInput,
  type ProviderCatalogLastKnownGood,
} from "../acp-session-core"
import type { CatalogBinaryStamp, CatalogEvidence, ProjectedProviderModel } from "../acp-session-core"
import { catalogBinaryStampMatchesOneWay } from "../core/catalog-evidence"
import { ADVERTISED_INPUT_MODALITIES } from "../model-capabilities"
import { DEFAULT_HARNESS_OUTPUT_LIMIT, type HarnessProfile } from "../harness-profile"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
type ProviderEditor = Parameters<Parameters<PluginContext["provider"]["transform"]>[0]>[0]
type ProviderAddInput = Parameters<ProviderEditor["add"]>[0]
type ModelInfo = ProviderAddInput["models"][number]
export type CatalogProviderEditor = {
  readonly models?: { readonly set?: (providerID: string, models: readonly ModelInfo[]) => void }
}

// The expected observation scope the composition supplies: the CURRENT
// registry view's provenance — harness, the resolved ACP binary
// (path+version+identity; `path` stays nullable because an unresolved
// launch is an honest "cannot prove" scope, not a fabricated stamp), the
// live auth epoch and the lane cwd. Provider-inventory membership reads
// only (harness, acpBinary, authEpoch) — the provider catalog scope —
// while `cwd` stays as workspace provenance (the restamped document's
// stamp and the workspace-observation consumers keep comparing it).
export interface CatalogPublishScope {
  readonly harness: string
  readonly acpBinary:
  | CatalogBinaryStamp
  | { readonly path: string | null; readonly version: string | null; readonly identity?: CatalogBinaryStamp["identity"]; readonly package?: string }
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
}

export type CatalogInvalidationReason = "environment" | "transient-auth-refresh" | "signed-out" | "auth-failure"

export interface CatalogPublishDeps {
  readonly profile: HarnessProfile
  // `seed` is the raw `catalog-evidence/<harness>` document read at
  // registration; `scope` resolves the live expected scope. Absent or
  // unprovable scope leaves the provider at its honest sentinel-only
  // inventory; a scope-stale doc contributes only its in-scope rows.
  readonly catalog?: {
    readonly seed?: CatalogEvidence
    readonly scope?: () => CatalogPublishScope | undefined
    readonly contextLimits?: () => Readonly<Record<string, number>> | undefined
  }
  // The provider domain, read lazily on every push — `reload` replays the
  // registration transform onto a fresh editor, while `bindEditor` supports
  // minimal host mocks without `reload`.
  readonly provider: () => { readonly reload?: () => Promise<void> } | undefined
  readonly enabled?: () => boolean
  readonly journalDrift: (subject: string, detail: string) => void
}

export interface CatalogPublisher {
  // Re-reads the latest scope-valid evidence on every call — the provider
  // transform's `inventory` supplier, so a `provider.reload()` replay
  // publishes the freshest projection.
  readonly inventory: () => readonly ModelInfo[]
  readonly publishedContextLimit?: (modelId: string) => number | undefined
  // Runs inside each provider transform invocation for fallback hosts without
  // `reload()`.
  readonly bindEditor: (editor: CatalogProviderEditor) => void
  // The driver's catalog-observation port: a landed evidence write updates
  // the last-observed scope and republishes the inventory.
  readonly observe: (doc: CatalogEvidence) => Promise<void>
  // The scope-invalidation port: the caller has already advanced the live
  // scope (authEpoch) — this republishes so rows the new scope no longer
  // proves withdraw instead of waiting for the next observation or reload.
  readonly invalidate: (reason?: CatalogInvalidationReason) => Promise<void>
}

// A projected observed-catalog row takes the sentinel row's declared field
// shape — same capabilities/cost/status literals — with only identity,
// display name, the per-model observed effort `variants` and the scoped
// context bound differing. `limit` carries only evidence (ND-51):
// the scoped bound the projection resolves for that published id, else 0 —
// the host's honest unknown (opencode v2.2.7
// `session/compaction.ts` inputWindow reports unknown limits as 0 and a
// non-positive window yields an infinite ceiling, so auto-compaction can
// only fire on a real provider rejection; `model-request.ts` outputLimit
// maps a non-positive output bound to its fallback). No invented window.
// The mode surface is real: a deny-mode harness cannot run tools, and its
// sentinel is a routing placeholder, not a selectable main model. The
// pinned host hides `deprecated` rows from every picker while `enabled: true`
// keeps the row resolvable for the internal child session that still needs
// the worker's named bootstrap message.
// Vendor ids stay verbatim: `id`/`modelID` carry the wire id unchanged,
// encoded ids (`gemini-4-argon-high`) are never re-parsed into variants,
// and no universal effort enum is synthesized. The literal mirrors the
// sentinel's declared shape at this pinned host version — a host upgrade
// can drift its defaults (fresh `time.released`, real `cost`/`limit`
// figures) without this projection tracking them.
// MH-51 (REQ-HARN-26, owner decision 130): the sentinel's published row is
// the named foreign-default route — a distinctly labelled selection in its
// own domain, never a vendor model claim. It keeps the stable sentinel id
// so `<harness>/nd-delegate` refs — and their historical
// `<harness>-native/nd-delegate` read-compat spellings — and the internal
// agent binding are unchanged; its name names the route, and it carries no
// observed-catalog weight — no concrete id, no effort variant, no
// membership among the wire-evidenced rows. On absent or stale evidence it
// is the only row — an honest "default route only" surface.
const FOREIGN_DEFAULT_ROUTE_NAME = "Foreign-default route"

const positiveSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined

const nonNegativeSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined

// `limit.context` stays strictly evidence-backed (`0` when unobserved), while
// `limit.output` publishes observed wire output limits when present else the
// profile's conservative `defaultOutputLimit` so OpenCode has truthful output
// headroom without fabricating vendor SKUs.
const resolvedOutputLimit = (
  row: ProjectedProviderModel,
  profile: HarnessProfile,
  providerEnabled: boolean,
  denyMode: boolean,
): number => {
  if (!providerEnabled || denyMode) return 0
  const observed = positiveSafeInt(Reflect.get(row, "outputLimit"))
  if (observed !== undefined) return observed
  return nonNegativeSafeInt(profile.defaultOutputLimit) ?? DEFAULT_HARNESS_OUTPUT_LIMIT
}

const projectedModelInfo = (
  row: ProjectedProviderModel,
  profile: HarnessProfile,
  contextLimit: number,
  providerEnabled: boolean,
  route: "unverified" | "sole-default" | "with-alternatives",
): ModelInfo => {
  const denyMode = profile.delegatedMode === "deny"
  const isRoute = row.id === profile.sentinelModel
  return {
    id: Model.ID.make(row.id),
    modelID: Model.ID.make(row.baseModelId),
    providerID: Provider.ID.make(row.providerID),
    name: isRoute && route !== "sole-default" ? FOREIGN_DEFAULT_ROUTE_NAME : row.name,
    capabilities: { tools: !denyMode && providerEnabled, input: [...ADVERTISED_INPUT_MODALITIES], output: ["text"] },
    variants: row.variants.map((variant) => ({ id: Model.VariantID.make(variant.id) })),
    time: { released: 0 },
    cost: [],
    status: !providerEnabled || (isRoute && (denyMode || route === "with-alternatives")) ? "deprecated" : row.status,
    enabled: providerEnabled,
    limit: { context: contextLimit, output: resolvedOutputLimit(row, profile, providerEnabled, denyMode) },
  }
}

export const createCatalogPublisher = (deps: CatalogPublishDeps): CatalogPublisher => {
  const { profile } = deps
  // `latestEvidence` starts at the registration-time seed document and
  // advances with each driver observation push. The LIVE scope supplier
  // wins over `latestScope`: an auth-epoch advance or acpBinary move
  // re-partitions the tail on the next projection — rows stamped under the
  // old provider scope stop publishing immediately instead of pinning the
  // inventory to the last observation's provenance (a cwd move alone never
  // repartitions provider membership — decision 147). `latestScope` — the
  // newest observed row's own stamps — remains only the fallback for the
  // window where the supplier cannot prove a scope at all.
  let latestEvidence: CatalogEvidence | undefined = deps.catalog?.seed
  let latestScope: CatalogPublishScope | undefined
  // Per-`(harness, acpBinary)` last-known-good effort cache: prevents reloads
  // or truncated evidence tails from republishing active models with empty
  // `variants: []` while clearing immediately on explicit withdrawal, binary
  // swap, or environment invalidation.
  let lkgBinaryStamp: CatalogBinaryStamp | undefined
  const lkgEfforts = new Map<string, ReadonlyArray<string>>()
  let lkgModels: ProviderCatalogLastKnownGood | undefined
  let retainLkgAcrossAuthBump = false
  const publishedLimits = new Map<string, number>()
  const expectedScope = () => deps.catalog?.scope?.() ?? latestScope
  const binaryStampOf = (scope: CatalogPublishScope | undefined): CatalogBinaryStamp | undefined =>
    scope !== undefined && scope.acpBinary.path !== null
      ? {
        path: scope.acpBinary.path,
        version: scope.acpBinary.version,
        ...(scope.acpBinary.identity === undefined ? {} : { identity: scope.acpBinary.identity }),
        ...(scope.acpBinary.package === undefined ? {} : { package: scope.acpBinary.package }),
      }
      : undefined
  const recordLkg = (
    activeBinary: CatalogBinaryStamp | undefined,
    projected: ReturnType<typeof projectCatalogToProviderModels>,
  ): void => {
    if (activeBinary === undefined || !projected.catalogSustainable) return
    for (const withdrawn of projected.explicitlyWithdrawnEfforts ?? []) lkgEfforts.delete(withdrawn)
    for (const row of Object.values(projected.models)) {
      if (row.id === projected.sentinelModelId) continue
      if (row.availableEffortVariants.length > 0) {
        lkgEfforts.set(row.id, [...row.availableEffortVariants])
      }
    }
  }
  const syncLkgBinary = (activeBinary: CatalogBinaryStamp | undefined): void => {
    if (activeBinary === undefined) return
    if (lkgBinaryStamp !== undefined && !catalogBinaryStampMatchesOneWay(lkgBinaryStamp, activeBinary)) {
      lkgEfforts.clear()
      lkgModels = undefined
      retainLkgAcrossAuthBump = false
    }
    lkgBinaryStamp = activeBinary
  }
  const clearLkgModels = (): void => {
    lkgModels = undefined
    retainLkgAcrossAuthBump = false
  }
  const retainableLkg = (scope: CatalogPublishScope | undefined): CatalogEvidence | undefined =>
    lkgProviderCatalogEvidence(lkgModels, scope)
  const projectedInventory = (): readonly ModelInfo[] => {
    // Provider-inventory membership reads the PROVIDER CATALOG scope
    // (decision 147): the shared seam derives the expected lens and the
    // publishable evidence — the doc wholesale when its own stamps still
    // prove the scope, else an ephemeral restamp keeping only rows that
    // self-certify against it. `cwd` never joins membership; it rides
    // the restamp as workspace provenance.
    const scope = expectedScope()
    const publication = providerCatalogPublicationInput(latestEvidence, scope)
    const activeBinary = binaryStampOf(scope)
    syncLkgBinary(activeBinary)
    if (
      lkgModels !== undefined &&
      (lkgModels.accountId ?? "default") !== (scope?.accountId ?? "default")
    ) {
      clearLkgModels()
    }
    const operatorLimits = deps.catalog?.contextLimits?.()
    const projectionOptions = {
      ...(operatorLimits === undefined ? {} : { operatorContextLimits: operatorLimits }),
      ...(activeBinary !== undefined && lkgEfforts.size > 0 ? { lastKnownGoodEfforts: lkgEfforts } : {}),
    }
    let projected = projectCatalogToProviderModels(profile, "provider-catalog", publication?.evidence, projectionOptions)
    const lkgEvidence = projected.sessionAuthRejected
      ? undefined
      : retainLkgAcrossAuthBump
        ? retainableLkg(scope)
        : undefined
    const retainedLkg = lkgEvidence !== undefined && !projected.catalogSustainable
    if (retainedLkg && lkgEvidence !== undefined) {
      projected = projectCatalogToProviderModels(profile, "provider-catalog", lkgEvidence, projectionOptions)
    }
    if (projected.sessionAuthRejected) clearLkgModels()
    recordLkg(activeBinary, projected)
    if (
      !retainedLkg &&
      !projected.sessionAuthRejected &&
      publication?.evidence !== undefined &&
      projected.catalogSustainable &&
      activeBinary !== undefined
    ) {
      lkgModels = {
        evidence: publication.evidence,
        acpBinary: activeBinary,
        ...(scope?.accountId === undefined ? {} : { accountId: scope.accountId }),
      }
      retainLkgAcrossAuthBump = false
    }
    const providerEnabled = deps.enabled?.() ?? true
    const projectedModels = Object.values(projected.models)
    const route = projectedModels.length > 1 ? "with-alternatives" : projected.catalogSustainable ? "sole-default" : "unverified"
    publishedLimits.clear()
    return projectedModels.map((row) => {
      const contextLimit = row.contextLimit ?? 0
      publishedLimits.set(row.id, contextLimit)
      return projectedModelInfo(row, profile, contextLimit, providerEnabled, route)
    })
  }
  let providerEditor: CatalogProviderEditor | undefined
  const pushProviderInventory = async (): Promise<void> => {
    const provider = deps.provider()
    const reload = provider?.reload
    if (typeof reload === "function") {
      // OpenCode V2 deep-freezes Provider snapshots between rebuilds; release
      // any held editor and replay transform() onto a fresh mutable one.
      providerEditor = undefined
      try {
        await reload.call(provider)
      } catch (error: unknown) {
        deps.journalDrift(
          `provider "${profile.provider}"`,
          `inventory reload failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      return
    }
    if (providerEditor === undefined) return
    if (typeof providerEditor.models?.set !== "function") {
      deps.journalDrift(
        `provider "${profile.provider}"`,
        `editor exposes no models.set — observed vendor models cannot be published`,
      )
      return
    }
    try {
      providerEditor.models.set(profile.provider, projectedInventory())
    } catch (error) {
      deps.journalDrift(
        `provider "${profile.provider}"`,
        `inventory push failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return {
    inventory: projectedInventory,
    publishedContextLimit: (modelId) => publishedLimits.get(modelId),
    bindEditor: (editor) => {
      providerEditor = editor
    },
    observe: (doc) => {
      if (latestEvidence !== undefined && (lkgEfforts.size === 0 || lkgModels === undefined)) {
        const priorScope = expectedScope()
        const priorBinary = binaryStampOf(priorScope)
        const priorPublication = providerCatalogPublicationInput(latestEvidence, priorScope)
        if (priorBinary !== undefined && priorPublication?.evidence !== undefined) {
          syncLkgBinary(priorBinary)
          const priorProjected = projectCatalogToProviderModels(profile, "provider-catalog", priorPublication.evidence)
          if (lkgEfforts.size === 0) recordLkg(priorBinary, priorProjected)
          if (lkgModels === undefined && priorProjected.catalogSustainable) {
            lkgModels = {
              evidence: priorPublication.evidence,
              acpBinary: priorBinary,
              ...(priorScope?.accountId === undefined ? {} : { accountId: priorScope.accountId }),
            }
          }
        }
      }
      latestEvidence = doc
      const newest = doc.updates.at(-1)
      if (
        newest !== undefined && newest.harness === profile.id &&
        newest.acpBinary !== undefined && newest.authEpoch !== undefined && typeof newest.cwd === "string"
      ) {
        latestScope = {
          harness: newest.harness,
          acpBinary: newest.acpBinary,
          authEpoch: newest.authEpoch,
          ...(newest.accountId === undefined ? {} : { accountId: newest.accountId }),
          cwd: newest.cwd,
        }
      }
      const scope = expectedScope()
      const publication = providerCatalogPublicationInput(latestEvidence, scope)
      if (publication?.evidence !== undefined && projectCatalogToProviderModels(profile, "provider-catalog", publication.evidence).sessionAuthRejected) {
        clearLkgModels()
      }
      return pushProviderInventory()
    },
    invalidate: (reason) => {
      if (reason === "environment" || reason === "signed-out" || reason === "auth-failure") {
        latestEvidence = undefined
        latestScope = undefined
        lkgBinaryStamp = undefined
        lkgEfforts.clear()
        clearLkgModels()
      } else if (reason === "transient-auth-refresh") {
        retainLkgAcrossAuthBump = true
        if (lkgModels === undefined && latestEvidence !== undefined) {
          const scope = expectedScope()
          const activeBinary = binaryStampOf(scope)
          const sameBinary = activeBinary !== undefined &&
            latestEvidence.acpBinary !== undefined &&
            latestEvidence.harness === profile.id &&
            catalogBinaryStampMatchesOneWay(latestEvidence.acpBinary, activeBinary) &&
            (latestEvidence.accountId ?? "default") === (scope?.accountId ?? "default")
          const registered = sameBinary && activeBinary !== undefined
            ? { evidence: latestEvidence, acpBinary: activeBinary, ...(scope?.accountId === undefined ? {} : { accountId: scope.accountId }) }
            : undefined
          if (registered !== undefined && projectCatalogToProviderModels(profile, "provider-catalog", registered.evidence).catalogSustainable) {
            lkgModels = registered
          }
        }
      } else {
        clearLkgModels()
      }
      return pushProviderInventory()
    },
  }
}
