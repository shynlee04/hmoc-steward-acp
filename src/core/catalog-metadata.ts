import type { ArtifactDependencyIdentity, ArtifactIdentity } from "../cross-os-platform"
import { workspaceIdentity } from "../cross-os-platform"
import { asPlainRecord } from "../protocol/plain-record"

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined

const asEpochMs = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

const CATALOG_METADATA_SECTION_KEYS: ReadonlySet<string> = new Set(["id", "label", "tooltip"])
const CATALOG_METADATA_ROW_KEYS: ReadonlySet<string> = new Set([
  "key", "label", "access", "opensAt", "efforts", "defaultEffort", "reasoningEffort",
])

export const parseMetadataSectionsAndRows = (
  rawSections: unknown,
  rawRows: readonly unknown[],
): {
  readonly sections?: readonly { readonly id: string; readonly label?: string; readonly tooltip?: string }[]
  readonly rows: readonly {
    readonly key: string
    readonly label?: string
    readonly access?: string
    readonly opensAt?: number
    readonly efforts?: readonly string[]
    readonly defaultEffort?: string
    readonly reasoningEffort?: string
  }[]
} | undefined => {
  let sections: Array<{ readonly id: string; readonly label?: string; readonly tooltip?: string }> | undefined
  if (rawSections !== undefined) {
    if (!Array.isArray(rawSections)) return undefined
    sections = []
    for (const rawSec of rawSections) {
      const sec = asPlainRecord(rawSec)
      if (sec === undefined) return undefined
      for (const k of Object.keys(sec)) {
        if (!CATALOG_METADATA_SECTION_KEYS.has(k)) return undefined
      }
      const id = asNonEmptyString(sec.id)
      if (id === undefined) return undefined
      if (sec.label !== undefined && asNonEmptyString(sec.label) === undefined) return undefined
      if (sec.tooltip !== undefined && asNonEmptyString(sec.tooltip) === undefined) return undefined
      sections.push({
        id,
        ...(sec.label === undefined ? {} : { label: asNonEmptyString(sec.label)! }),
        ...(sec.tooltip === undefined ? {} : { tooltip: asNonEmptyString(sec.tooltip)! }),
      })
    }
  }
  const rows: Array<{
    readonly key: string
    readonly label?: string
    readonly access?: string
    readonly opensAt?: number
    readonly efforts?: readonly string[]
    readonly defaultEffort?: string
    readonly reasoningEffort?: string
  }> = []
  for (const rawRow of rawRows) {
    const row = asPlainRecord(rawRow)
    if (row === undefined) return undefined
    for (const k of Object.keys(row)) {
      if (!CATALOG_METADATA_ROW_KEYS.has(k)) return undefined
    }
    const key = asNonEmptyString(row.key)
    if (key === undefined) return undefined
    if (row.label !== undefined && asNonEmptyString(row.label) === undefined) return undefined
    if (row.access !== undefined && asNonEmptyString(row.access) === undefined) return undefined
    if (row.opensAt !== undefined && asEpochMs(row.opensAt) === undefined) return undefined
    const rawEfforts = row.efforts
    if (rawEfforts !== undefined && (!isStringArray(rawEfforts) || rawEfforts.some((e) => e.length === 0))) return undefined
    if (row.defaultEffort !== undefined && asNonEmptyString(row.defaultEffort) === undefined) return undefined
    if (row.reasoningEffort !== undefined && asNonEmptyString(row.reasoningEffort) === undefined) return undefined
    rows.push({
      key,
      ...(row.label === undefined ? {} : { label: asNonEmptyString(row.label)! }),
      ...(row.access === undefined ? {} : { access: asNonEmptyString(row.access)! }),
      ...(row.opensAt === undefined ? {} : { opensAt: asEpochMs(row.opensAt)! }),
      ...(rawEfforts === undefined ? {} : { efforts: [...rawEfforts] }),
      ...(row.defaultEffort === undefined ? {} : { defaultEffort: asNonEmptyString(row.defaultEffort)! }),
      ...(row.reasoningEffort === undefined ? {} : { reasoningEffort: asNonEmptyString(row.reasoningEffort)! }),
    })
  }
  return { ...(sections === undefined ? {} : { sections }), rows }
}

export const parseArtifactIdentity = (value: unknown): ArtifactIdentity | undefined => {
  const record = asPlainRecord(value)
  if (record === undefined) return undefined
  const path = asNonEmptyString(record.path)
  const realpath = asNonEmptyString(record.realpath)
  const sha256 = asNonEmptyString(record.sha256)
  if (path === undefined || realpath === undefined || sha256 === undefined || !Array.isArray(record.dependencies)) {
    return undefined
  }
  const dependencies: ArtifactDependencyIdentity[] = []
  for (const raw of record.dependencies) {
    const dep = asPlainRecord(raw)
    const depPath = asNonEmptyString(dep?.path)
    if (dep === undefined || depPath === undefined) return undefined
    if (dep.realpath !== null && dep.realpath !== undefined && asNonEmptyString(dep.realpath) === undefined) return undefined
    if (dep.sha256 !== null && dep.sha256 !== undefined && asNonEmptyString(dep.sha256) === undefined) return undefined
    dependencies.push({
      path: depPath,
      realpath: asNonEmptyString(dep.realpath) ?? null,
      sha256: asNonEmptyString(dep.sha256) ?? null,
    })
  }
  return { path, realpath, sha256, dependencies }
}

export const sameArtifactIdentity = (
  a: ArtifactIdentity | undefined,
  b: ArtifactIdentity | undefined,
  normalizePath: (path: string) => string = workspaceIdentity,
): boolean => {
  if (a === undefined || b === undefined) return a === b
  const samePath = (x: string | null, y: string | null): boolean =>
    x === y || (x !== null && y !== null && normalizePath(x) === normalizePath(y))
  return (
    samePath(a.realpath, b.realpath) &&
    a.sha256 === b.sha256 &&
    a.dependencies.length === b.dependencies.length &&
    a.dependencies.every(
      (dep, index) =>
        normalizePath(dep.path) === normalizePath(b.dependencies[index]!.path) &&
        samePath(dep.realpath, b.dependencies[index]!.realpath) &&
        dep.sha256 === b.dependencies[index]!.sha256,
    )
  )
}
