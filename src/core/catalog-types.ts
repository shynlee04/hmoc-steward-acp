// Neutral catalog & discovery contract types shared inside `src/core/` so core
// modules carry zero v1-wire imports (`src/acp-*.ts`, `src/wire-dialect*.ts`).
import { asPlainRecord } from "../protocol/plain-record"
import type { AuthObservationState, ObservedModelContextLimit } from "./discovery-helpers"

export type SessionVendorCatalog = {
  readonly availableModelIds: readonly string[]
}

export interface CatalogOptionChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
  readonly _meta?: Record<string, unknown> | null
}

export interface CatalogConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly type?: string
  readonly currentValue?: string
  readonly options?: ReadonlyArray<CatalogOptionChoice>
  readonly _meta?: Record<string, unknown> | null
}

export interface CatalogSessionMode {
  readonly id: string
  readonly name?: string
}

export type CatalogMcpServerEntry =
  | {
      readonly type?: "stdio"
      readonly name: string
      readonly command: string
      readonly args?: readonly string[]
      readonly env?: ReadonlyArray<{ readonly name: string; readonly value: string }> | Record<string, string>
    }
  | {
      readonly type: "http" | "sse"
      readonly name: string
      readonly url: string
      readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }> | Record<string, string>
    }

export interface CatalogDiscoverySessionResult {
  readonly sessionId: string
  readonly modes?: { readonly currentModeId?: string; readonly availableModes?: ReadonlyArray<CatalogSessionMode> }
  readonly configOptions?: ReadonlyArray<CatalogConfigOption>
  readonly vendorCatalog?: SessionVendorCatalog
  readonly vendorCatalogStatus?: "malformed"
  readonly modelContextLimits?: readonly ObservedModelContextLimit[]
  readonly latestAuthStatus?: {
    readonly state: AuthObservationState
    readonly source: string
  }
}

export interface CatalogEffortProfile {
  readonly effortOptionIds?: readonly string[]
  readonly permissionsFacet?: { readonly id: string }
}

const DEFAULT_EFFORT_OPTION_IDS: readonly string[] = [
  "thinking_level",
  "thought_level",
  "thinking",
  "reasoning_effort",
  "effort",
]

export const findDiscoveryCatalogFacet = (
  options: ReadonlyArray<CatalogConfigOption> | undefined,
  semanticRole: "mode" | "model" | "effort" | "permissions",
  profile?: CatalogEffortProfile,
): CatalogConfigOption | undefined => {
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
  const effortIds = profile?.effortOptionIds ?? DEFAULT_EFFORT_OPTION_IDS
  for (const id of effortIds) {
    const found = options.find((option) => option.id === id)
    if (found !== undefined) return found
  }
  const effortCategories = new Set<string>([...effortIds, ...DEFAULT_EFFORT_OPTION_IDS])
  return options.find((option) => option.category !== undefined && effortCategories.has(option.category))
}

export interface CatalogErrorFacts {
  readonly code: number
  readonly failureClass?: string
  readonly permanentFailure?: string
}

export const readCatalogErrorFacts = (error: unknown): CatalogErrorFacts | undefined => {
  const record = asPlainRecord(error)
  if (record === undefined) return undefined
  const code = record.code
  if (typeof code !== "number" || !Number.isFinite(code)) return undefined
  const failureClass = typeof record.failureClass === "string" ? record.failureClass : undefined
  const permanentFailure = typeof record.permanentFailure === "string" ? record.permanentFailure : undefined
  return {
    code,
    ...(failureClass === undefined ? {} : { failureClass }),
    ...(permanentFailure === undefined ? {} : { permanentFailure }),
  }
}
