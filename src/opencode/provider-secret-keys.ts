import { computeBytesSha256, RESERVED_HARNESS_ENV, workspaceIdentity } from "../cross-os-platform"
import type { ProviderEnvScope, ProviderScope } from "../protocol/provider-rpc"

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

export const isEnvKeyName = (key: string): boolean => ENV_KEY_RE.test(key)

export const validateEnvKey = (key: string): string => {
  const trimmed = key.trim()
  if (!ENV_KEY_RE.test(trimmed)) {
    throw new Error(`Invalid environment variable name "${key}": must match [A-Za-z_][A-Za-z0-9_]*`)
  }
  const upper = trimmed.toUpperCase()
  if (RESERVED_HARNESS_ENV.has(upper) || upper.startsWith("LD_") || upper.startsWith("DYLD_") || upper.startsWith("PYTHON")) {
    throw new Error(`Environment variable "${trimmed}" is reserved and cannot be configured for harnesses`)
  }
  return trimmed
}

export const scopeHash = (directory: string, platform?: string): string =>
  computeBytesSha256(new TextEncoder().encode(workspaceIdentity(directory, platform)))

export const secretEntryKey = (scope: ProviderScope, envScope: ProviderEnvScope, key: string, platform?: string): string => {
  const scopePart = scope.kind === "global" ? "global" : `project:${scopeHash(scope.directory, platform)}`
  const targetPart = envScope.kind === "shared-global" ? "shared-global" : `harness:${envScope.harnessId}`
  return `${scopePart}\0${targetPart}\0${key}`
}

// Account secrets are NUL-joined (account ids may contain most printable
// text); the legacy ":"-joined key remains readable for stored secrets.
export const accountSecretKey = (harnessId: string, accountId: string, key: string): string =>
  `account\0${harnessId}\0${accountId}\0${key}`

export const legacyAccountSecretKey = (harnessId: string, accountId: string, key: string): string =>
  `account:${harnessId}:${accountId}:${key}`
