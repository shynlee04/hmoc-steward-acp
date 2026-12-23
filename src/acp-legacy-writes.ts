// Legacy `result.models`-only peers route model writes through
// `session/set_model` while reporting the remaining configOptions separately.
// This cache owns that per-session attachment evidence so write responses and
// notifications apply in wire order at settlement rather than after an
// awaited caller resumes.
import {
  decodeConfigOptionsResponse,
  findCatalogFacet,
  hasAmbiguousDuplicateConfigOption,
  type ConfigResponseDecode,
  type EffortProfile,
  type SkippedConfigOption,
} from "./acp-session-catalog"
import { asRecord, asString, type ConfigOption } from "./acp-types"

export interface LegacyModelSession {
  readonly model: ConfigOption
  readonly others: ReadonlyArray<ConfigOption>
}

export const decodeLegacyModelsOption = (
  record: Readonly<Record<string, unknown>> | undefined,
): ConfigOption | undefined => {
  const models = asRecord(record?.models)
  if (models === undefined) return undefined
  const rawCurrent = models.currentModelId
  if (rawCurrent !== undefined && (typeof rawCurrent !== "string" || rawCurrent.trim() === "")) return undefined
  const currentValue = typeof rawCurrent === "string" ? rawCurrent : undefined
  const choices: Array<{ readonly value: string; readonly name: string; readonly description?: string }> = []
  if (models.availableModels !== undefined) {
    if (!Array.isArray(models.availableModels)) return undefined
    const seen = new Set<string>()
    for (const entry of models.availableModels) {
      const rec = asRecord(entry)
      const id = asString(rec?.modelId) ?? asString(rec?.id)
      if (rec === undefined || id === undefined || id.trim() === "") return undefined
      if (seen.has(id)) continue
      seen.add(id)
      const name = asString(rec.name)
      const description = asString(rec.description)
      choices.push({
        value: id,
        name: name !== undefined && name.trim() !== "" ? name : id,
        ...(description === undefined ? {} : { description }),
      })
    }
  }
  if (currentValue === undefined && choices.length === 0) return undefined
  return {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    ...(currentValue === undefined ? {} : { currentValue }),
    options: choices,
  }
}

const rawConfigOptionsTouchesFacet = (
  raw: unknown,
  facet: "mode" | "model",
  targetOptionId?: string,
): boolean => {
  const list = asRecord(raw)?.configOptions
  if (!Array.isArray(list)) return false
  for (const item of list) {
    const entry = asRecord(item)
    if (entry === undefined) continue
    if (
      entry.id === facet ||
      entry.category === facet ||
      (targetOptionId !== undefined && entry.id === targetOptionId)
    ) {
      return true
    }
  }
  return false
}

export const isCleanNonModeConfigOptionsAck = (
  response: unknown,
  decoded: ConfigResponseDecode,
  targetModeOptionId: string,
  profile?: EffortProfile,
): decoded is Extract<ConfigResponseDecode, { readonly kind: "options" }> =>
  decoded.kind === "options" &&
  !hasAmbiguousDuplicateConfigOption(decoded) &&
  findCatalogFacet(decoded.configOptions, "mode", profile) === undefined &&
  !rawConfigOptionsTouchesFacet(response, "mode", targetModeOptionId)

export const summarizeSkippedConfigOptions = (skipped: ReadonlyArray<SkippedConfigOption>): string =>
  skipped
    .slice(0, 5)
    .map((item) => `[${item.index}${item.id === undefined ? "" : `:${item.id}`}] ${item.detail}`)
    .join("; ")

const mergeLegacyModelAckResponse = (
  raw: unknown,
  effective: ReadonlyArray<ConfigOption>,
  frameOrders: WeakMap<object, number>,
): Record<string, unknown> => {
  const base = asRecord(raw)
  const merged: Record<string, unknown> = base === undefined ? { configOptions: effective } : { ...base, configOptions: effective }
  if (typeof raw === "object" && raw !== null) {
    const order = frameOrders.get(raw)
    if (order !== undefined) frameOrders.set(merged, order)
  }
  return merged
}

export const readLegacyWriteAck = (
  raw: unknown,
  method: "session/set_model" | "session/set_mode",
  dialectId: string,
): { readonly options?: ReadonlyArray<ConfigOption> } => {
  const record = asRecord(raw)
  if (record === undefined) throw new Error(`${dialectId} acp ${method} returned malformed acknowledgment`)
  if (record.configOptions === undefined) return {}
  if (!Array.isArray(record.configOptions)) {
    throw new Error(`${dialectId} acp ${method} returned malformed configOptions`)
  }
  const decoded = decodeConfigOptionsResponse(record, { mode: "resilient" })
  if (decoded.kind === "malformed") {
    throw new Error(`${dialectId} acp ${method} returned malformed configOptions: ${decoded.detail}`)
  }
  if (decoded.kind === "options" && hasAmbiguousDuplicateConfigOption(decoded)) {
    throw new Error(`${dialectId} acp ${method} returned ambiguous duplicate configOptions`)
  }
  const targetFacet = method === "session/set_model" ? "model" : "mode"
  if (decoded.kind === "options" && decoded.skipped !== undefined) {
    for (const item of decoded.skipped) {
      const rawEntry = asRecord(record.configOptions[item.index])
      if (item.id === targetFacet || rawEntry?.id === targetFacet || rawEntry?.category === targetFacet) {
        throw new Error(`${dialectId} acp ${method} returned malformed ${targetFacet} option: ${item.detail}`)
      }
    }
  }
  return decoded.kind === "options" ? { options: decoded.configOptions } : {}
}

export class LegacyModelWriteCache {
  private readonly sessions = new Map<string, LegacyModelSession>()

  get(sessionId: string): LegacyModelSession | undefined {
    return this.sessions.get(sessionId)
  }

  set(sessionId: string, model: ConfigOption, others: ReadonlyArray<ConfigOption>): void {
    this.sessions.set(sessionId, { model, others })
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  clear(): void {
    this.sessions.clear()
  }

  effectiveOptions(sessionId: string, options: ReadonlyArray<ConfigOption>): ReadonlyArray<ConfigOption> {
    const legacy = this.sessions.get(sessionId)
    return legacy === undefined ? options : [legacy.model, ...legacy.others]
  }

  recordOptions(sessionId: string, options: ReadonlyArray<ConfigOption>): void {
    if (options.some((option) => option.id === "model" || option.category === "model")) {
      this.sessions.delete(sessionId)
      return
    }
    const legacy = this.sessions.get(sessionId)
    if (legacy !== undefined) this.sessions.set(sessionId, { model: legacy.model, others: options })
  }

  recordModelValue(sessionId: string, modelId: string): void {
    const legacy = this.sessions.get(sessionId)
    if (legacy !== undefined) {
      this.sessions.set(sessionId, { model: { ...legacy.model, currentValue: modelId }, others: legacy.others })
    }
  }

  applyMode(sessionId: string, modeId: string): void {
    const legacy = this.sessions.get(sessionId)
    if (legacy === undefined) return
    let changed = false
    const others = legacy.others.map((option) => {
      if (option.id !== "mode" && option.category !== "mode") return option
      changed = true
      return { ...option, currentValue: modeId }
    })
    if (changed) this.sessions.set(sessionId, { model: legacy.model, others })
  }

  settleSetMode(
    sessionId: string,
    modeId: string,
    raw: unknown,
    dialectId: string,
  ): ReadonlyArray<ConfigOption> | undefined {
    const ack = readLegacyWriteAck(raw, "session/set_mode", dialectId)
    if (ack.options !== undefined) this.recordOptions(sessionId, ack.options)
    if (ack.options === undefined || !ack.options.some((option) => option.id === "mode" || option.category === "mode")) {
      this.applyMode(sessionId, modeId)
    }
    return ack.options === undefined ? undefined : this.effectiveOptions(sessionId, ack.options)
  }

  settleSetModel(
    sessionId: string,
    modelId: string,
    raw: unknown,
    dialectId: string,
    frameOrders: WeakMap<object, number>,
  ): { readonly response: unknown; readonly effective?: ReadonlyArray<ConfigOption> } {
    const ack = readLegacyWriteAck(raw, "session/set_model", dialectId)
    this.recordModelValue(sessionId, modelId)
    if (ack.options === undefined) return { response: raw }
    this.recordOptions(sessionId, ack.options)
    const legacy = this.sessions.get(sessionId)
    if (legacy === undefined) return { response: raw, effective: ack.options }
    const effective = [legacy.model, ...legacy.others]
    return { response: mergeLegacyModelAckResponse(raw, effective, frameOrders), effective }
  }
}
