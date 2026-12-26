import type { ExtractAndSealReceipt, RegistryBinaryTarget } from "./core/acp-registry-manifest"
import type { CrossOsEnv, PlatformIo } from "./cross-os-platform.d.mts"

export const EXTRACT_SEAL_RECEIPT_FILENAME: ".hmoc-extract-seal.v1.json"

export function hasStageDirSegment(filePath: string, platform: string): boolean
export function resolveSealedInstallDir(resolvedPath: string, cmdRelPath: string, platform: string): string

export interface ExtractSealIo extends PlatformIo {
  mkdir?(path: string, options?: { readonly recursive?: boolean; readonly mode?: number }): void
  writeFile?(path: string, data: Uint8Array | string, options?: { readonly mode?: number }): void
  rm?(path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }): void
  rename?(src: string, dest: string): void
}

export interface ExtractAndSealOptions {
  readonly targetDir: string
  readonly registrySnapshotRef: string
  readonly target: RegistryBinaryTarget
  readonly cmdRelPath: string
  readonly expectedArchiveSha256: string
  readonly sealedAt?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly maxFileCount?: number
  readonly maxMemberBytes?: number
  readonly maxTotalBytes?: number
  readonly maxDecompressedBytes?: number
  readonly mode?: number
  readonly io?: ExtractSealIo
  readonly rename?: (src: string, dest: string) => void
}

export interface ExtractAndSealResult {
  readonly targetDir: string
  readonly cmdPath: string
  readonly receiptPath: string
  readonly receipt: ExtractAndSealReceipt
}

export function extractAndSealTarGz(
  archiveBytes: Uint8Array,
  options: ExtractAndSealOptions,
): ExtractAndSealResult

export function extractAndSealRawBinary(
  binaryBytes: Uint8Array,
  options: ExtractAndSealOptions,
): ExtractAndSealResult

export type VerifyExtractSealFailureReason =
  | "unsealed_stage"
  | "missing_receipt"
  | "corrupt_receipt"
  | "archive_digest_mismatch"
  | "target_mismatch"
  | "snapshot_mismatch"
  | "cmd_mismatch"
  | "missing_file"
  | "unexpected_file"
  | "digest_mismatch"
  | "not_regular"
  | "not_executable"
  | "realpath_drift"
  | "io_error"

export type VerifyExtractSealVerdict =
  | {
      readonly ok: true
      readonly receipt: ExtractAndSealReceipt
      readonly cmdPath: string
      readonly cmdRealpath: string
      readonly cmdSha256: string
      readonly verifiedFiles: readonly string[]
    }
  | {
      readonly ok: false
      readonly reason: VerifyExtractSealFailureReason
      readonly member?: string
      readonly cause: Error
    }

export interface VerifyExtractSealOptions {
  readonly expectedArchiveSha256: string
  readonly expectedCmdRelPath?: string
  readonly expectedTarget?: RegistryBinaryTarget
  readonly expectedRegistrySnapshotRef?: string
  readonly expectedRootRealpath?: string
  readonly requireCmdDigestMatchesArchive?: boolean
  readonly ctx?: CrossOsEnv
  readonly io?: PlatformIo
}

export function verifyExtractAndSealReceipt(
  installDir: string,
  options: VerifyExtractSealOptions,
): VerifyExtractSealVerdict
