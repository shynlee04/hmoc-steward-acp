import { preserveOpenTypeVariant } from "./canonical"
import type {
  CanonicalConfigOption,
  CanonicalConfigSelectGroup,
  CanonicalConfigSelectOption,
  CanonicalConfigSelectOptions,
} from "./canonical"
import { asPlainRecord as recordOf } from "./plain-record"

export type V1TranslationIssue =
  | { readonly kind: "unsupported-update"; readonly tag: string }
  | { readonly kind: "malformed-update"; readonly tag: string | null }
  | { readonly kind: "invalid-config-option"; readonly index: number }
  | { readonly kind: "invalid-config-options" }

export interface V1ConfigOptionTranslation {
  readonly options: readonly CanonicalConfigOption[]
  readonly issues: readonly V1TranslationIssue[]
}

const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

const decodeSelectOption = (value: unknown): CanonicalConfigSelectOption | undefined => {
  const record = recordOf(value)
  const optionValue = record === undefined ? undefined : stringOf(record["value"])
  const name = record === undefined ? undefined : stringOf(record["name"])
  if (record === undefined || optionValue === undefined || name === undefined) return undefined
  if (record["options"] !== undefined || record["group"] !== undefined || record["groupId"] !== undefined) return undefined
  const description = stringOf(record["description"])
  return { value: optionValue, name, ...(description === undefined ? {} : { description }) }
}

const decodeSelectOptions = (value: unknown): CanonicalConfigSelectOptions | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const first = recordOf(value[0])
  if (first === undefined) return undefined
  if (first["group"] === undefined && first["groupId"] === undefined) {
    const flat: CanonicalConfigSelectOption[] = []
    for (const item of value) {
      const option = decodeSelectOption(item)
      if (option === undefined) return undefined
      flat.push(option)
    }
    return flat
  }
  const groups: CanonicalConfigSelectGroup[] = []
  for (const entry of value) {
    const group = recordOf(entry)
    if (group === undefined) return undefined
    const groupId = stringOf(group["groupId"]) ?? stringOf(group["group"])
    const name = stringOf(group["name"])
    if (groupId === undefined || groupId.length === 0 || name === undefined || !Array.isArray(group["options"]) || group["options"].length === 0) {
      return undefined
    }
    const options: CanonicalConfigSelectOption[] = []
    for (const child of group["options"]) {
      const option = decodeSelectOption(child)
      if (option === undefined) return undefined
      options.push(option)
    }
    groups.push({ groupId, name, options })
  }
  return groups
}

const decodeConfigOption = (value: unknown): CanonicalConfigOption | undefined => {
  const record = recordOf(value)
  const configId = record === undefined ? undefined : stringOf(record["id"])
  const name = record === undefined ? undefined : stringOf(record["name"])
  const type = record === undefined ? undefined : stringOf(record["type"])
  if (record === undefined || configId === undefined || name === undefined || type === undefined) return undefined
  const description = stringOf(record["description"]), category = stringOf(record["category"])
  const base = { configId, name, ...(description === undefined ? {} : { description }), ...(category === undefined ? {} : { category }) }
  if (type === "boolean") {
    const currentValue = record["currentValue"]
    return typeof currentValue === "boolean" ? { ...base, type, currentValue } : undefined
  }
  if (type === "select") {
    const currentValue = stringOf(record["currentValue"])
    const options = decodeSelectOptions(record["options"])
    return currentValue === undefined || currentValue === "" || options === undefined ? undefined : { ...base, type, currentValue, options }
  }
  const open = preserveOpenTypeVariant({ ...record, type })
  return open === undefined ? undefined : { ...open, configId, name }
}

export const v1ConfigOptionsToCanonical = (value: unknown): V1ConfigOptionTranslation => {
  if (!Array.isArray(value)) return { options: [], issues: [{ kind: "invalid-config-options" }] }
  const options: CanonicalConfigOption[] = [], issues: V1TranslationIssue[] = []
  value.forEach((entry, index) => {
    const decoded = decodeConfigOption(entry)
    if (decoded === undefined) issues.push({ kind: "invalid-config-option", index })
    else options.push(decoded)
  })
  return { options, issues }
}

interface ProjectedChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
}

interface ProjectedGroup {
  readonly group: string
  readonly name: string
  readonly options: readonly ProjectedChoice[]
}

interface ProjectedConfigOption {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly category?: string
  readonly type: string
  readonly currentValue?: string | boolean
  readonly options?: readonly (ProjectedChoice | ProjectedGroup)[]
}

const projectChoice = ({ value, name, description }: CanonicalConfigSelectOption): ProjectedChoice => ({
  value,
  name,
  ...(typeof description === "string" ? { description } : {}),
})

const projectChoiceOrGroup = (choice: CanonicalConfigSelectOption | CanonicalConfigSelectGroup): ProjectedChoice | ProjectedGroup =>
  "groupId" in choice
    ? { group: choice.groupId, name: choice.name, options: choice.options.map(projectChoice) }
    : projectChoice(choice)

const isSelect = (option: CanonicalConfigOption): option is Extract<CanonicalConfigOption, { readonly type: "select" }> =>
  option.type === "select" && typeof option.currentValue === "string" && Array.isArray(option.options)

export const projectConfigOptions = (options: readonly CanonicalConfigOption[]): readonly ProjectedConfigOption[] =>
  options.map((option) => ({
    id: option.configId,
    name: option.name,
    type: option.type,
    ...(typeof option.category === "string" ? { category: option.category } : {}),
    ...(typeof option.description === "string" ? { description: option.description } : {}),
    ...(isSelect(option)
      ? { currentValue: option.currentValue, options: option.options.map(projectChoiceOrGroup) }
      : option.type === "boolean" && typeof option.currentValue === "boolean"
        ? { currentValue: option.currentValue }
        : {}),
  }))
