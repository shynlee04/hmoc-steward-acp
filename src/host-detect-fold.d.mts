// Type declarations for src/host-detect-fold.mjs — the detection fold's
// shared pure leaves (SET-24/SET-28): version-report parse, verdict
// pairing, documented version surfaces and shipped tested baselines.
// Keep in sync with the .mjs exports.

export type DetectedDetail =
  | "probed"
  | "no-documented-version-surface"
  | "runtime-version-not-the-artifact"
  | "unverified-version-recipe"
  | "unresolved-binary"
  | "timeout"
  | "spawn-failed"
  | "nonzero-exit"
  | "unparsed-report"

export type VersionDisagreement =
  | "detected-declared"
  | "detected-testedBaseline"
  | "declared-testedBaseline"

export type VersionVerdict = "consistent" | "newer" | "mismatch" | "unverified"

export interface OpenCodeHostVersionBounds {
  readonly minVersion?: string
  readonly maxMajorExclusive?: number
}

export interface OpenCodeHostVersionVerdict {
  readonly detected: string | null
  readonly supported: boolean
  readonly status: "supported" | "unsupported"
  readonly verdict: "consistent" | "newer" | "mismatch"
  readonly range: string
  readonly testedBaseline: string
  readonly warning?: string
}

// A documented per-artifact version surface: an argv probe to run, or a
// named reason no probe exists.
export type ArtifactVersionSurface =
  | { readonly kind: "argv"; readonly argv: readonly string[] }
  | { readonly kind: "none"; readonly reason: DetectedDetail }

export const UNVERIFIED_SURFACE: ArtifactVersionSurface
export const ACP_VERSION_SURFACES: Readonly<Record<string, ArtifactVersionSurface>>
export const CLI_VERSION_SURFACES: Readonly<Record<string, ArtifactVersionSurface>>
export const TESTED_BASELINES: Readonly<Record<string, string>>

// The registered source/stored-data ids and the smaller MVP runtime/installer
// set, plus the declared acpVersion pins and per-harness resolution contract.
// Both id lists are parity-pinned to the profile declarations by
// test/installer-independence.test.ts.
export const REGISTERED_HARNESS_IDS: readonly string[]
export const RUNTIME_HARNESS_IDS: readonly string[]
export const DECLARED_ACP_VERSIONS: Readonly<Record<string, string>>
export const DECLARED_ACP_VERSIONS_BY_TARGET: Readonly<Record<string, Readonly<Record<string, string>>>>

export function declaredAcpVersionFor(
  harnessId: string,
  platform?: string,
  arch?: string,
  resolvedPath?: string,
): string | null
export interface HarnessAcpResolution {
  readonly precedence: "configured-first" | "env-first"
  readonly envOverride: string | null
  readonly envOverrideAliases?: readonly string[]
  readonly optionBin: string | null
  readonly defaultCommand: string | null
  readonly acpSubcommand?: readonly string[]
  readonly installPackage?: string
  readonly variantCommand?: string
  readonly variantInstallPackage?: string
  readonly variantInstallVersion?: string
  readonly defaultRuntimeVariant?: "cli" | "language-server"
  readonly signInLabel?: string
  readonly fallbackCommands?: readonly string[]
  readonly commands?: readonly string[]
  readonly configAliases?: readonly string[]
  readonly homeFallback: readonly {
    readonly base: "home" | "localAppData"
    readonly relPath: string
    readonly extensions?: readonly string[]
  }[]
  readonly managedInstall: boolean
}
export const HARNESS_ACP_RESOLUTION: Readonly<Record<string, HarnessAcpResolution>>

export function parseVersionReport(stdout: string): string | null

export function verdictOf(fields: {
  readonly detected: string | null
  readonly declared: string | null
  readonly testedBaseline: string | null
}): { readonly verdict: VersionVerdict; readonly disagreement?: readonly VersionDisagreement[] }

export function classifyOpenCodeHostVersion(
  raw: string,
  bounds?: OpenCodeHostVersionBounds,
): OpenCodeHostVersionVerdict

export function formatMissingHarnessHint(harnessId: string, platform?: string, cmdLabel?: string): string
