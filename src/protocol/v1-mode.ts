import type { CanonicalConfigOption, CanonicalConfigSelectOption } from "./canonical"

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const stringOf = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

export const v1ModeChangeToConfigOption = (modeId: string): CanonicalConfigOption => ({
  configId: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  currentValue: modeId,
  options: [{ value: modeId, name: modeId }],
})

export const v1ModesToCanonicalConfigOption = (modes: unknown): CanonicalConfigOption | undefined => {
  const record = isRecord(modes) ? modes : undefined
  const currentValue = stringOf(record?.["currentModeId"])
  const available = record?.["availableModes"]
  if (record === undefined || currentValue === undefined || currentValue === "" || !Array.isArray(available) || available.length === 0) return undefined
  const options: CanonicalConfigSelectOption[] = []
  for (const entry of available) {
    const mode = isRecord(entry) ? entry : undefined
    const value = stringOf(mode?.["id"])
    const name = stringOf(mode?.["name"])
    if (value === undefined || name === undefined) return undefined
    options.push({ value, name })
  }
  return { configId: "mode", name: "Mode", category: "mode", type: "select", currentValue, options }
}

export const applyV1ModeChange = (
  currentModeId: string,
  prior: readonly CanonicalConfigOption[],
): readonly CanonicalConfigOption[] => {
  const replacement = v1ModeChangeToConfigOption(currentModeId)
  let found = false
  const options = prior.map((option) => {
    if (option.configId !== "mode") return option
    found = true
    return option.type === "select" ? { ...option, currentValue: currentModeId } : replacement
  })
  return found ? options : [...options, replacement]
}
