// ADR-014 (ADR-F): Steward advertises strictly `["text"]` input capability
// until non-text parts are transported end-to-end; unsupported media parts are
// normalized/dropped at the prompt/history boundary instead of failing turns.
export const ADVERTISED_INPUT_MODALITIES: readonly ["text"] = ["text"]
