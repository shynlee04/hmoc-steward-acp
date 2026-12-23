import type { AcpJson, AcpJsonObject, McpServerEntry } from "../acp"
import { isReservedAcpProperty } from "../acp-frames"
import type { WireDialect } from "../wire-dialect-core"

const MAX_META_MERGE_DEPTH = 16

const isPlainMetaObject = (value: unknown): value is AcpJsonObject => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const isJsonScalar = (value: unknown): value is null | boolean | number | string =>
  value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean"

const cloneJsonValue = (value: AcpJson, depth: number, seen: WeakSet<object>): AcpJson | undefined => {
  if (isJsonScalar(value)) return value
  if (typeof value !== "object" || depth >= MAX_META_MERGE_DEPTH || seen.has(value)) return undefined
  if (Array.isArray(value)) {
    seen.add(value)
    try {
      const out: AcpJson[] = []
      for (const item of value) {
        const cloned = cloneJsonValue(item, depth + 1, seen)
        if (cloned !== undefined) out.push(cloned)
      }
      return out
    } finally {
      seen.delete(value)
    }
  }
  if (isPlainMetaObject(value)) {
    seen.add(value)
    try {
      const out: AcpJsonObject = {}
      for (const [key, entry] of Object.entries(value)) {
        if (isReservedAcpProperty(key)) continue
        const cloned = cloneJsonValue(entry, depth + 1, seen)
        if (cloned !== undefined) out[key] = cloned
      }
      return out
    } finally {
      seen.delete(value)
    }
  }
  return undefined
}

const deepMergeJsonObjects = (
  base: AcpJsonObject | undefined,
  override: AcpJsonObject | undefined,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): AcpJsonObject | undefined => {
  const hasBase = base !== undefined && isPlainMetaObject(base) && !seen.has(base)
  const hasOverride = override !== undefined && isPlainMetaObject(override) && !seen.has(override)
  if (!hasBase && !hasOverride) return undefined
  if (depth >= MAX_META_MERGE_DEPTH) return undefined
  if (hasBase) seen.add(base)
  if (hasOverride) seen.add(override)
  try {
    const out: AcpJsonObject = {}
    if (hasBase) {
      for (const [key, entry] of Object.entries(base)) {
        if (isReservedAcpProperty(key)) continue
        const cloned = cloneJsonValue(entry, depth + 1, seen)
        if (cloned !== undefined) out[key] = cloned
      }
    }
    if (hasOverride) {
      for (const [key, entry] of Object.entries(override)) {
        if (isReservedAcpProperty(key)) continue
        const existing = Object.hasOwn(out, key) ? out[key] : undefined
        if (isPlainMetaObject(existing) && isPlainMetaObject(entry)) {
          const merged = deepMergeJsonObjects(existing, entry, depth + 1, seen)
          if (merged !== undefined) out[key] = merged
        } else {
          const cloned = cloneJsonValue(entry, depth + 1, seen)
          if (cloned !== undefined) out[key] = cloned
          else delete out[key]
        }
      }
    }
    return out
  } finally {
    if (hasBase) seen.delete(base)
    if (hasOverride) seen.delete(override)
  }
}

export const sessionCallMeta = (
  systemPrompt: string | undefined,
  mcpServers: readonly McpServerEntry[] | undefined,
  explicitMeta: AcpJsonObject | undefined,
  systemPromptMeta: ((prompt: string) => AcpJsonObject) | undefined,
  sessionMcpMeta: WireDialect["sessionMcpMeta"] | undefined,
): AcpJsonObject | undefined => {
  const promptMeta = systemPrompt !== undefined && systemPrompt.length > 0 && systemPromptMeta !== undefined
    ? systemPromptMeta(systemPrompt)
    : undefined
  const mcpMeta = mcpServers !== undefined && mcpServers.length > 0 && sessionMcpMeta !== undefined
    ? sessionMcpMeta(mcpServers)
    : undefined
  return deepMergeJsonObjects(deepMergeJsonObjects(promptMeta, mcpMeta), explicitMeta)
}
