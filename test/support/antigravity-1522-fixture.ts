export interface Agy1522ThinkingOptionSpec {
  readonly optionId: string
  readonly currentValue: string
  readonly options: ReadonlyArray<{ readonly value: string; readonly name: string }>
}

export const AGY_1_5_22_MODEL_IDS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "gemini-pro-orchestrator-neon",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-argon",
] as const

export const AGY_1_5_22_VENDOR_AVAILABLE_MODELS = [
  { modelId: "gemini-4-neon-low", name: "Neon Low" },
  { modelId: "gemini-4-neon-medium", name: "Neon Medium" },
  { modelId: "gemini-4-neon-high", name: "Neon High" },
  { modelId: "gemini-4-neon-xhigh", name: "Neon XHigh" },
  { modelId: "gemini-4-carbon-low", name: "Carbon Low" },
  { modelId: "gemini-4-carbon-medium", name: "Carbon Medium" },
  { modelId: "gemini-4-carbon-high", name: "Carbon High" },
  { modelId: "gemini-4-hydrogen-low", name: "Hydrogen Low" },
  { modelId: "gemini-4-hydrogen-medium", name: "Hydrogen Medium" },
  { modelId: "gemini-4-hydrogen-high", name: "Hydrogen High" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Hydrogen XHigh" },
  { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator Neon" },
  { modelId: "gemini-pro-orchestrator", name: "Orchestrator" },
  { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator Argon" },
] as const

export const AGY_1_5_22_VENDOR_CATALOG = {
  availableModelIds: AGY_1_5_22_VENDOR_AVAILABLE_MODELS.map((entry) => entry.modelId),
} as const

export const agy1522VendorModels = (currentModelId = "gemini-4-neon-high") => ({
  currentModelId,
  availableModels: AGY_1_5_22_VENDOR_AVAILABLE_MODELS.map((entry) => ({ ...entry })),
})

export const AGY_1_5_22_MODEL_THINKING: Readonly<Record<string, Agy1522ThinkingOptionSpec | null>> = {
  "gemini-4-neon": {
    optionId: "thought_level",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
  },
  "gemini-4-carbon": {
    optionId: "thought_level",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
  "gemini-4-hydrogen": {
    optionId: "thought_level",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
  },
  "gemini-pro-orchestrator-neon": null,
  "gemini-pro-orchestrator": null,
  "gemini-pro-orchestrator-argon": null,
}

export const agy1522ModelThinkingJson = (
  overrides?: Readonly<Record<string, Agy1522ThinkingOptionSpec | null>>,
): string => JSON.stringify({ ...AGY_1_5_22_MODEL_THINKING, ...overrides })

export const agy1522ConfigOptions = (
  currentModel: string,
  withThoughtLevel: boolean,
  thoughtCurrentValue = "high",
): Record<string, unknown>[] => [
  {
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [{ value: "default", name: "Default" }],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModel,
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator Neon" },
      { value: "gemini-pro-orchestrator", name: "Orchestrator" },
      { value: "gemini-pro-orchestrator-argon", name: "Orchestrator Argon" },
    ],
  },
  ...(withThoughtLevel
    ? [{
        id: "thought_level",
        name: "Thought Level",
        category: "thought_level",
        type: "select",
        currentValue: thoughtCurrentValue,
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
      }]
    : []),
]
