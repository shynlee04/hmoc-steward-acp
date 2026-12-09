// MH-59 (REQ-HARN-30): the scoped capability record. ACP `initialize`
// advertises agent-level `agentCapabilities.promptCapabilities`
// {image, audio, embeddedContext}, which is not session-scoped and so can
// never ride `CatalogEvidence` (every observation there requires a foreign
// session id). The record stamps the same identity tuple the version-posture
// document carries and is dropped the moment the live scope moves off it —
// provider-catalog membership is (harness, acpBinary, authEpoch) and `cwd`
// stays provenance on the stamp (decision 147). Scope comparison delegates
// to the shared `classifyRowScope` seam, never a second implementation.
// MH-60 supplies the record; this slice only defines it and projects it.
import { catalogMembershipExpectation, classifyRowScope, normalizeWorkspaceIdentity } from "./acp-session-core"
import type { CatalogBinaryStamp, CatalogEvidenceScopeExpectation } from "./acp-session-core"

// ACP v1 `PromptCapabilities`: which content types beyond the text and
// resource_link baseline the agent accepts in `session/prompt`. `image` and
// `audio` are input modalities; `embeddedContext` permits `resource` blocks
// — context embedding, not a modality — so it is recorded informationally
// and never projected into a model row's `capabilities.input`.
export type PromptCapabilities = {
  readonly image?: boolean
  readonly audio?: boolean
  readonly embeddedContext?: boolean
}

// `type` (not `interface`) so the document satisfies the plugin-storage Json
// contract — the same boundary convention `VersionPostureDocument` keeps.
export type ModelCapabilityRecord = {
  readonly v: 1
  readonly harness: string
  readonly acpBinary: CatalogBinaryStamp
  readonly authEpoch: number
  readonly accountId?: string
  readonly cwd: string
  readonly observedAt?: string
  readonly promptCapabilities: PromptCapabilities
}

// Whether a stamped capability record provably belongs to the expected
// scope — the shared row-scope verdict applied under the caller's declared
// lens. The provider-catalog lens reads (harness, acpBinary, authEpoch) —
// `cwd` stays provenance on the record, never a membership key; the
// workspace-observation lens keeps comparing the full tuple.
export const modelCapabilityInScope = (
  record: ModelCapabilityRecord,
  expected: CatalogEvidenceScopeExpectation,
  normalizeCwd: (cwd: string) => string = normalizeWorkspaceIdentity,
): boolean => classifyRowScope(record, catalogMembershipExpectation(expected), normalizeCwd).kind === "in-scope"

// ADR-014 (ADR-F): Steward advertises strictly `["text"]` input capability
// until non-text parts are transported end-to-end; unsupported media parts are
// normalized/dropped at the prompt/history boundary instead of failing turns.
export const advertisedInputModalities = (_capabilities: PromptCapabilities | undefined): readonly string[] => ["text"]
