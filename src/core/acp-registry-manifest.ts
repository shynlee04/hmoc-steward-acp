import { asPlainRecord } from "../protocol/plain-record"

export type RegistryBinaryTarget =
  | "darwin-aarch64"
  | "darwin-x86_64"
  | "linux-aarch64"
  | "linux-aarch64-musl"
  | "linux-x86_64"
  | "linux-x86_64-musl"
  | "windows-aarch64"
  | "windows-x86_64"

export interface PinnedRegistryBinaryTarget {
  readonly url: string
  readonly cmdRelPath: string
  readonly args: readonly string[]
  readonly sha256: string
}

export interface PinnedRegistryAgentSnapshot {
  readonly registrySnapshotRef: string
  readonly agentId: string
  readonly version: string
  readonly targets: Readonly<Partial<Record<RegistryBinaryTarget, PinnedRegistryBinaryTarget>>>
}

export interface ExtractAndSealReceipt {
  readonly schemaVersion: 1
  readonly registrySnapshotRef: string
  readonly target: RegistryBinaryTarget
  readonly cmdRelPath: string
  readonly archiveSha256: string
  readonly sealedAt: string
  readonly files: Readonly<Record<string, string>>
}

const REGISTRY_BINARY_TARGETS: readonly RegistryBinaryTarget[] = [
  "darwin-aarch64",
  "darwin-x86_64",
  "linux-aarch64",
  "linux-aarch64-musl",
  "linux-x86_64",
  "linux-x86_64-musl",
  "windows-aarch64",
  "windows-x86_64",
]

const REGISTRY_BINARY_TARGET_SET: ReadonlySet<string> = new Set<RegistryBinaryTarget>(REGISTRY_BINARY_TARGETS)
const SNAPSHOT_KEYS: ReadonlySet<string> = new Set(["registrySnapshotRef", "agentId", "version", "targets"])
const TARGET_KEYS: ReadonlySet<string> = new Set(["url", "cmdRelPath", "args", "sha256"])

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const AGENT_ID_RE = /^[a-z][a-z0-9-]*$/
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/
const CONTROL_OR_SPACE_RE = /[\s\p{Cc}]/u
const CONTROL_CHAR_RE = /[\0\p{Cc}]/u

const isRegistryBinaryTarget = (value: string): value is RegistryBinaryTarget =>
  REGISTRY_BINARY_TARGET_SET.has(value)

export const platformKeyForHost = (
  platform: string,
  arch: string,
): RegistryBinaryTarget | undefined => {
  if (platform === "darwin" && arch === "arm64") return "darwin-aarch64"
  if (platform === "darwin" && arch === "x64") return "darwin-x86_64"
  if (platform === "linux" && arch === "arm64") return "linux-aarch64"
  if (platform === "linux" && arch === "x64") return "linux-x86_64"
  if (platform === "win32" && arch === "arm64") return "windows-aarch64"
  if (platform === "win32" && arch === "x64") return "windows-x86_64"
  return undefined
}

const assertClosedKeys = (
  record: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  label: string,
): void => {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new Error(`pinned registry ${label} contains unsupported field ${JSON.stringify(key)}`)
    }
  }
}

const validateHttpsUrl = (raw: unknown, targetKey: string): string => {
  if (typeof raw !== "string" || raw.length === 0 || CONTROL_OR_SPACE_RE.test(raw)) {
    throw new Error(`pinned registry target ${targetKey} has invalid archive url`)
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`pinned registry target ${targetKey} has unparseable archive url`)
  }
  if (parsed.protocol !== "https:" || parsed.hostname === "") {
    throw new Error(`pinned registry target ${targetKey} archive url must use https`)
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`pinned registry target ${targetKey} archive url must not carry credentials`)
  }
  return raw
}

const validateCmdRelPath = (raw: unknown, targetKey: string): string => {
  if (typeof raw !== "string" || raw.length === 0 || CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`pinned registry target ${targetKey} has invalid cmdRelPath`)
  }
  if (raw.includes("\\") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.endsWith("/")) {
    throw new Error(`pinned registry target ${targetKey} cmdRelPath must be a safe relative POSIX path`)
  }
  const stripped = raw.startsWith("./") ? raw.slice(2) : raw
  if (stripped.length === 0) {
    throw new Error(`pinned registry target ${targetKey} cmdRelPath must name a file`)
  }
  const segments = stripped.split("/")
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`pinned registry target ${targetKey} cmdRelPath contains an unsafe path segment`)
    }
  }
  return raw
}

const validateArgs = (raw: unknown, targetKey: string): readonly string[] => {
  if (!Array.isArray(raw)) {
    throw new Error(`pinned registry target ${targetKey} args must be a string array`)
  }
  const args: string[] = []
  for (const item of raw) {
    if (typeof item !== "string" || item.includes("\0")) {
      throw new Error(`pinned registry target ${targetKey} args contains an invalid argument`)
    }
    args.push(item)
  }
  return Object.freeze(args)
}

const validateTarget = (raw: unknown, targetKey: string): PinnedRegistryBinaryTarget => {
  const record = asPlainRecord(raw)
  if (record === undefined) {
    throw new Error(`pinned registry target ${targetKey} must be an object`)
  }
  assertClosedKeys(record, TARGET_KEYS, `target ${targetKey}`)
  const url = validateHttpsUrl(record["url"], targetKey)
  const cmdRelPath = validateCmdRelPath(record["cmdRelPath"], targetKey)
  const args = validateArgs(record["args"], targetKey)
  const sha256 = record["sha256"]
  if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) {
    throw new Error(`pinned registry target ${targetKey} requires a lowercase 64-hex sha256 digest`)
  }
  return Object.freeze({ url, cmdRelPath, args, sha256 })
}

export const validatePinnedRegistrySnapshot = (raw: unknown): PinnedRegistryAgentSnapshot => {
  const record = asPlainRecord(raw)
  if (record === undefined) {
    throw new Error("pinned registry snapshot must be an object")
  }
  assertClosedKeys(record, SNAPSHOT_KEYS, "snapshot")

  const registrySnapshotRef = record["registrySnapshotRef"]
  if (
    typeof registrySnapshotRef !== "string" ||
    registrySnapshotRef.length === 0 ||
    registrySnapshotRef.length > 256 ||
    CONTROL_OR_SPACE_RE.test(registrySnapshotRef)
  ) {
    throw new Error("pinned registry snapshot requires a non-empty registrySnapshotRef")
  }

  const agentId = record["agentId"]
  if (typeof agentId !== "string" || !AGENT_ID_RE.test(agentId)) {
    throw new Error("pinned registry snapshot requires a lowercase slug agentId")
  }

  const version = record["version"]
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    throw new Error("pinned registry snapshot requires a semantic version")
  }

  const rawTargets = asPlainRecord(record["targets"])
  if (rawTargets === undefined) {
    throw new Error("pinned registry snapshot requires a targets object")
  }
  const targetKeys = Object.keys(rawTargets)
  if (targetKeys.length === 0) {
    throw new Error("pinned registry snapshot requires at least one pinned target")
  }

  const targets: Partial<Record<RegistryBinaryTarget, PinnedRegistryBinaryTarget>> = {}
  for (const key of targetKeys) {
    if (!isRegistryBinaryTarget(key)) {
      throw new Error(`pinned registry snapshot contains unsupported target ${JSON.stringify(key)}`)
    }
    targets[key] = validateTarget(rawTargets[key], key)
  }

  return Object.freeze({
    registrySnapshotRef,
    agentId,
    version,
    targets: Object.freeze(targets),
  })
}
