import type { CatalogObservationLike } from "./catalog-scope"

export type ResolvedContextLimitSource =
  | "operator-override"
  | "usage_update"
  | "context-overflow"
  | "documented"

export interface ResolvedContextLimit {
  readonly tokens: number
  readonly source: ResolvedContextLimitSource
}

const modelSelectionCandidates = (key: string | undefined): readonly string[] => {
  if (key === undefined || key === "") return []
  const noVariant = key.split("#")[0]!
  const slashIdx = key.indexOf("/")
  const noProvider = slashIdx === -1 ? key : key.slice(slashIdx + 1)
  return [...new Set([key, noVariant, noProvider, noProvider.split("#")[0]!])]
}

export const resolveCatalogContextLimit = (input: {
  readonly modelId: string | undefined
  readonly scopedRows: readonly CatalogObservationLike[]
  readonly operatorLimits?: Readonly<Record<string, number>>
  readonly operatorModelId?: string
  readonly fallbackModelId?: string
  readonly allowNewerOverflowOverride?: boolean
}): ResolvedContextLimit | undefined => {
  if (input.operatorLimits !== undefined) {
    for (const rawKey of [input.operatorModelId, input.modelId, input.fallbackModelId]) {
      for (const candidate of modelSelectionCandidates(rawKey)) {
        const operator = input.operatorLimits[candidate]
        if (operator !== undefined && Number.isSafeInteger(operator) && operator > 0) {
          return { tokens: operator, source: "operator-override" }
        }
      }
    }
  }
  const acceptedModels = input.modelId === undefined ? undefined : new Set(modelSelectionCandidates(input.modelId))
  const matchesModel = (row: CatalogObservationLike): row is CatalogObservationLike & {
    readonly contextLimit: { readonly model: string; readonly tokens: number }
  } =>
    row.contextLimit !== undefined &&
    Number.isFinite(row.contextLimit.tokens) &&
    row.contextLimit.tokens > 0 &&
    (acceptedModels === undefined || acceptedModels.has(row.contextLimit.model))

  let usageIdx = -1
  let overflowIdx = -1
  for (let index = input.scopedRows.length - 1; index >= 0; index -= 1) {
    const row = input.scopedRows[index]!
    if (!matchesModel(row)) continue
    if (usageIdx === -1 && row.source === "usage_update") usageIdx = index
    if (overflowIdx === -1 && row.source === "context-overflow") overflowIdx = index
    if (usageIdx !== -1 && overflowIdx !== -1) break
  }
  if (input.allowNewerOverflowOverride === true && overflowIdx > usageIdx && overflowIdx !== -1) {
    return { tokens: input.scopedRows[overflowIdx]!.contextLimit!.tokens, source: "context-overflow" }
  }
  if (usageIdx !== -1) return { tokens: input.scopedRows[usageIdx]!.contextLimit!.tokens, source: "usage_update" }
  if (overflowIdx !== -1) return { tokens: input.scopedRows[overflowIdx]!.contextLimit!.tokens, source: "context-overflow" }
  for (let index = input.scopedRows.length - 1; index >= 0; index -= 1) {
    const row = input.scopedRows[index]!
    if (matchesModel(row)) return { tokens: row.contextLimit.tokens, source: "documented" }
    const observed = row.modelContextLimits?.find((limit) =>
      Number.isFinite(limit.tokens) &&
      limit.tokens > 0 &&
      (acceptedModels === undefined || acceptedModels.has(limit.model)),
    )
    if (observed !== undefined) return { tokens: observed.tokens, source: "documented" }
  }
  return undefined
}
