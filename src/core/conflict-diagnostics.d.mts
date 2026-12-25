// Type declarations for src/core/conflict-diagnostics.mjs — pure,
// Node-importable true-conflict classifier and secret-redacted diagnostic
// report builder (ADR-17D Part 2 / ACP-V2-18). Keep in sync with the .mjs exports.

export const COMPAT_CONFLICT_ISSUE_URL: string

export type TrueConflictKind =
  | "provider-collision"
  | "host-contract-missing"
  | "acp-protocol-incompatible"
  | "mode-uri-unrecognized"
  | "permission-hook-mismatch"
  | "protocol-schema-mismatch"
  | "jsonc-edit-invariant"
  | "upstream-drift-conflict"

export type RecoverableFaultKind =
  | "binary-missing"
  | "missing-binary"
  | "signed-out"
  | "auth-required"
  | "quota"
  | "quota-exhausted"
  | "user-denied"
  | "network-transient"
  | "workspace-excluded"
  | "optional-hook-absent"
  | "unknown-option-key"

export type DiagnosticFaultKind = TrueConflictKind | RecoverableFaultKind

export type TemplateConflictKind =
  | "provider-collision"
  | "host-contract-missing"
  | "acp-protocol-incompatible"
  | "mode-uri-unrecognized"
  | "permission-hook-mismatch"
  | "Other / Unknown"

export const TRUE_CONFLICT_KINDS: readonly TrueConflictKind[]
export const RECOVERABLE_FAULT_KINDS: readonly RecoverableFaultKind[]

export interface DiagnosticRedactionOptions {
  readonly homeDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: string
  readonly harnessLabels?: Readonly<Record<string, string>>
}

export interface DiagnosticFaultInput extends DiagnosticRedactionOptions {
  readonly kind: DiagnosticFaultKind
  readonly harness?: string
  readonly provider?: string
  readonly owner?: string
  readonly contract?: string
  readonly opencodeVersion?: string
  readonly harnessVersion?: string
  readonly arch?: string
  readonly isWsl?: boolean
  readonly title?: string
  readonly detail?: string
}

export interface TrueConflictIssueUrlInput extends DiagnosticRedactionOptions {
  readonly kind: TrueConflictKind
  readonly harness?: string
  readonly opencodeVersion?: string
  readonly harnessVersion?: string
  readonly arch?: string
  readonly isWsl?: boolean
  readonly title?: string
}

export interface TrueConflictVerdict {
  readonly severity: "true-conflict"
  readonly isTrueConflict: true
  readonly kind: TrueConflictKind
  readonly templateConflictKind: TemplateConflictKind
  readonly summary: string
  readonly nextStep: string
  readonly issueUrl: string
  readonly harness?: string
  readonly provider?: string
  readonly owner?: string
  readonly contract?: string
  readonly detail?: string
}

export interface RecoverableFaultVerdict {
  readonly severity: "recoverable"
  readonly isTrueConflict: false
  readonly kind: RecoverableFaultKind
  readonly summary: string
  readonly nextStep: string
  readonly issueUrl: undefined
  readonly harness?: string
  readonly detail?: string
}

export type DiagnosticVerdict = TrueConflictVerdict | RecoverableFaultVerdict

export interface DiagnosticsDesktopApp {
  readonly app: string
  readonly bundleId: string | null
  readonly version: string | null
}

export interface DiagnosticsDesktopProbe {
  readonly status: "evidence" | "unknown"
  readonly reason?: string
  readonly apps: readonly DiagnosticsDesktopApp[]
}

export interface DiagnosticsHarnessEntry {
  readonly id: string
  readonly path: string | null
  readonly detected: string | null
  readonly detectedDetail: string
  readonly declared: string | null
  readonly testedBaseline: string | null
  readonly verdict: string
  readonly disagreement?: readonly string[]
}

export type OpenCodeHostVerdict = "consistent" | "newer" | "mismatch" | "unverified"

export interface DiagnosticsReportInput {
  readonly package: { readonly name: string; readonly version: string }
  readonly host: {
    readonly platform: string
    readonly arch: string
    readonly target: string
    readonly isWsl: boolean
    readonly nodeVersion: string
    readonly bunVersion: string | null
  }
  readonly opencode: {
    readonly resolved: string | null
    readonly detected: string | null
    readonly supported: boolean
    readonly range: string
    readonly status: "supported" | "unsupported" | "missing"
    readonly verdict?: OpenCodeHostVerdict
    readonly desktop: DiagnosticsDesktopProbe
  }
  readonly harnesses: readonly DiagnosticsHarnessEntry[]
  readonly configPath?: string
  readonly configError?: string
  readonly invalidClaims?: readonly string[]
  readonly runtimeVariantConflicts?: readonly string[]
  readonly missingLocalSpecs?: readonly string[]
  readonly conflicts?: readonly DiagnosticFaultInput[]
  readonly harnessLabels?: Readonly<Record<string, string>>
}

export interface RedactedDiagnosticsReport {
  readonly schemaVersion: 1
  readonly package: DiagnosticsReportInput["package"]
  readonly host: DiagnosticsReportInput["host"]
  readonly opencode: DiagnosticsReportInput["opencode"] & { readonly verdict: OpenCodeHostVerdict }
  readonly harnesses: readonly DiagnosticsHarnessEntry[]
  readonly targetConfig?: string
  readonly configError?: string
  readonly invalidClaims?: readonly string[]
  readonly runtimeVariantConflicts?: readonly string[]
  readonly missingLocalSpecs?: readonly string[]
  readonly trueConflicts: readonly TrueConflictVerdict[]
  readonly recoverableStates: readonly RecoverableFaultVerdict[]
  readonly issueUrl?: string
}

export function isUnsupportedOptionalHookError(error: unknown): boolean
export function redactDiagnosticText(text: string, options?: DiagnosticRedactionOptions): string
export function redactDiagnosticValue<T>(value: T, options?: DiagnosticRedactionOptions): T
export function buildCompatConflictIssueUrl(input: TrueConflictIssueUrlInput): string
export function classifyDiagnosticFault(
  input: Omit<DiagnosticFaultInput, "kind"> & { readonly kind: TrueConflictKind },
): TrueConflictVerdict
export function classifyDiagnosticFault(
  input: Omit<DiagnosticFaultInput, "kind"> & { readonly kind: RecoverableFaultKind },
): RecoverableFaultVerdict
export function classifyDiagnosticFault(input: DiagnosticFaultInput): DiagnosticVerdict
export function buildRedactedDiagnosticsReport(
  input: DiagnosticsReportInput,
  redactOptions?: DiagnosticRedactionOptions,
): RedactedDiagnosticsReport
export function formatRedactedDiagnosticsMarkdown(
  report: Omit<RedactedDiagnosticsReport, "opencode"> & { readonly opencode: DiagnosticsReportInput["opencode"] },
  redactOptions?: DiagnosticRedactionOptions,
): string
export function formatDiagnosticsCliOutput(
  input: DiagnosticsReportInput,
  options?: DiagnosticRedactionOptions & { readonly json?: boolean },
): string
export function formatEditInvariantFailure(input: {
  readonly packageName?: string
  readonly configPath: string
  readonly platform?: string
  readonly arch?: string
  readonly isWsl?: boolean
  readonly opencodeVersion?: string
  readonly homeDir?: string
  readonly diagnosticsCommand?: string
}): readonly [string, string]
