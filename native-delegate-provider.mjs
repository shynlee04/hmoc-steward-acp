// Shipped `aisdk:` provider package for every self-registered Harness
// provider (ND-17, REQ-HARN-04; REQ-HARN-33 moved the canonical namespace to
// `<harness>`). The host strips `aisdk:`, imports this file by its `file://`
// URL, and synchronously calls the first export whose name starts with
// `create` — passing the provider's own `name` — before any language hook
// runs, so import and factory initialization must succeed. The plugin's
// provider-scoped `aisdk.hook("language")` replaces the model with the real
// delegation driver; a request that reaches this sentinel means that hook did
// not install, so only the two generation verbs fail, loudly and without any
// network work. All five active canonical harness providers (devin,
// antigravity, claude-acp, cursor, and github-copilot) load it.
export function createNativeDelegateProvider(options) {
  const providerID = typeof options?.name === "string" && options.name !== "" ? options.name : "devin"
  const missingDriver = (verb, modelID) => async () => {
    throw new Error(
      `${providerID}/${modelID}: ${verb} reached the sentinel model — the native delegation driver was not installed by the language hook`,
    )
  }
  return {
    specificationVersion: "v3",
    languageModel(modelID) {
      return {
        specificationVersion: "v3",
        provider: providerID,
        modelId: modelID,
        supportedUrls: {},
        doGenerate: missingDriver("doGenerate", modelID),
        doStream: missingDriver("doStream", modelID),
      }
    },
  }
}
