// Pure upstream version math, bounded official metadata HTTP policy, and
// symlink-safe contained local file readers shared by scripts/check-upstream-versions.ts.
// Public-safe module: zero private planning/doc references and zero private script imports.
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  isDarwinPlatform,
  isStrictPathDescendant,
  isWindowsPlatform,
  pathFor,
  resolveCrossOsEnv,
} from "../src/cross-os-platform.mjs"

export type UpstreamDriftStatus = "aligned" | "informational-drift" | "true-conflict"

export interface PinHoldNote {
  readonly reason: string
  readonly heldTo?: string
  readonly heldVersion?: string
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly string[]
}

const FETCH_TIMEOUT_MS = 15_000
export const MAX_METADATA_RESPONSE_BYTES = 2 * 1024 * 1024
export const MAX_METADATA_REDIRECTS = 3
const MAX_LOCAL_MANIFEST_BYTES = 4 * 1024 * 1024

export const ALLOWED_OFFICIAL_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "registry.npmjs.org",
  "api.github.com",
  "github.com",
  "raw.githubusercontent.com",
  "docs.devin.ai",
])

const METADATA_FORBIDDEN_PATH_RE =
  /(?:\/releases\/download\/|\/-\/|\.(?:zip|tar\.gz|tgz|tar\.xz|tar\.bz2|gz|bz2|7z|dmg|pkg|msi|deb|rpm|exe|par)$)/i

export function assertOfficialMetadataUrl(
  rawUrl: string,
  options?: { readonly allowGitRemote?: boolean },
): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error("invalid official URL refused")
  }
  if (parsed.protocol !== "https:") throw new Error(`non-HTTPS URL refused (${parsed.protocol})`)
  if (parsed.username !== "" || parsed.password !== "") throw new Error(`credentialed URL refused for host ${parsed.hostname}`)
  if (parsed.port !== "") throw new Error(`non-standard HTTPS port refused (${parsed.port})`)
  const host = parsed.hostname.toLowerCase()
  if (!ALLOWED_OFFICIAL_METADATA_HOSTS.has(host)) throw new Error(`untrusted host refused: ${parsed.hostname}`)
  if (options?.allowGitRemote === true) {
    if (host !== "github.com" || !parsed.pathname.endsWith(".git") || parsed.search !== "" || parsed.hash !== "") {
      throw new Error(`untrusted git metadata remote refused for host ${parsed.hostname}`)
    }
    return parsed
  }
  if (host === "github.com") {
    throw new Error("github.com HTTP fetch refused (use api.github.com metadata endpoints only)")
  }
  if (METADATA_FORBIDDEN_PATH_RE.test(parsed.pathname)) {
    throw new Error("binary/archive/tarball URL refused by metadata-only policy")
  }
  return parsed
}

async function readBoundedResponseBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const lenHeader = res.headers.get("content-length")
  if (lenHeader !== null) {
    const declared = Number(lenHeader.trim())
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`official metadata response exceeds byte limit (${declared} > ${maxBytes})`)
    }
  }
  if (res.body === null) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      const chunk = next.value
      total += chunk.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`official metadata response exceeds byte limit (> ${maxBytes} bytes)`)
      }
      chunks.push(chunk)
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export async function fetchBoundedOfficialMetadata(
  rawUrl: string,
  options?: {
    readonly maxBytes?: number
    readonly timeoutMs?: number
    readonly userAgent?: string
    readonly rawFetch?: typeof fetch
  },
): Promise<{ readonly ok: boolean; readonly status: number; readonly bytes: Uint8Array }> {
  const maxBytes = options?.maxBytes ?? MAX_METADATA_RESPONSE_BYTES
  const timeoutMs = options?.timeoutMs ?? FETCH_TIMEOUT_MS
  const userAgent = options?.userAgent ?? "hmoc-steward-acp-metadata-check"
  const rawFetch = options?.rawFetch ?? globalThis.fetch
  const initialUrl = assertOfficialMetadataUrl(rawUrl)
  const initialOrigin = initialUrl.origin
  let current = initialUrl

  for (let hop = 0; hop <= MAX_METADATA_REDIRECTS; hop += 1) {
    const headers: Record<string, string> = {
      "User-Agent": userAgent,
      Accept:
        current.hostname.toLowerCase() === "api.github.com"
          ? "application/vnd.github+json"
          : "application/json, text/plain;q=0.9, */*;q=0.8",
    }
    const res = await rawFetch(current.href, {
      headers,
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {})
      if (hop >= MAX_METADATA_REDIRECTS) {
        throw new Error(`too many redirects (> ${MAX_METADATA_REDIRECTS})`)
      }
      const location = res.headers.get("location")
      if (location === null || location.trim() === "") {
        throw new Error(`redirect response (${res.status}) missing Location header`)
      }
      let nextUrl: URL
      try {
        nextUrl = new URL(location, current.href)
      } catch {
        throw new Error("invalid redirect target refused")
      }
      if (nextUrl.origin !== initialOrigin) {
        throw new Error(`redirect origin refused: ${nextUrl.origin} differs from initial origin ${initialOrigin}`)
      }
      current = assertOfficialMetadataUrl(nextUrl.href)
      continue
    }
    const bytes = await readBoundedResponseBytes(res, maxBytes)
    return { ok: res.ok, status: res.status, bytes }
  }
  throw new Error(`too many redirects (> ${MAX_METADATA_REDIRECTS})`)
}

export function hasPathEntry(targetPath: string): boolean {
  try {
    lstatSync(targetPath)
    return true
  } catch {
    return false
  }
}

export function assertNoSymlinkPathSync(
  filePath: string,
  platform: string = resolveCrossOsEnv().platform,
  maxBytes: number = MAX_LOCAL_MANIFEST_BYTES,
): string {
  const p = pathFor(platform)
  let abs = resolve(filePath)
  if (isDarwinPlatform(platform)) {
    if (abs.startsWith("/var/")) abs = `/private${abs}`
    else if (abs.startsWith("/tmp/")) abs = `/private${abs}`
  }
  const segmentsToCheck: string[] = []
  let cursor = abs
  while (true) {
    segmentsToCheck.push(cursor)
    const parent = p.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  segmentsToCheck.reverse()
  for (let i = 0; i < segmentsToCheck.length; i += 1) {
    const seg = segmentsToCheck[i]!
    const st = lstatSync(seg)
    if (st.isSymbolicLink()) {
      throw new Error(`symlink path refused: ${filePath} (symlink segment: ${seg})`)
    }
    if (i === segmentsToCheck.length - 1) {
      if (!st.isFile()) throw new Error(`non-regular file refused: ${filePath}`)
      if (st.size > maxBytes) throw new Error(`file exceeds maximum read limit (${st.size} > ${maxBytes}): ${filePath}`)
    } else if (!st.isDirectory()) {
      throw new Error(`non-directory parent segment refused: ${seg}`)
    }
  }
  const canonical = realpathSync(abs)
  const fold = (v: string) => (isWindowsPlatform(platform) ? v.toLowerCase() : v)
  if (fold(canonical) !== fold(abs)) {
    throw new Error(`symlink path refused: ${filePath} resolves to ${canonical}`)
  }
  return canonical
}

export function readContainedTextFileSync(
  rootDir: string,
  relPath: string,
  maxBytes: number = MAX_LOCAL_MANIFEST_BYTES,
): string {
  if (
    relPath.length === 0 ||
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    relPath.includes(":") ||
    /[\0\r\n]/.test(relPath)
  ) {
    throw new Error(`unsafe relative path refused: ${relPath}`)
  }
  const parts = relPath.split("/").filter((seg) => seg.length > 0)
  if (parts.length === 0 || parts.some((seg) => seg === "." || seg === ".." || seg.includes("\\"))) {
    throw new Error(`path traversal refused: ${relPath}`)
  }
  const platform = resolveCrossOsEnv().platform
  const rootReal = realpathSync(resolve(rootDir))
  let cur = rootReal
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]!)
    const st = lstatSync(cur)
    if (st.isSymbolicLink()) {
      throw new Error(`symlink escape refused: ${relPath} (segment ${parts[i]})`)
    }
    if (i === parts.length - 1) {
      if (!st.isFile()) throw new Error(`non-regular file refused: ${relPath}`)
      if (st.size > maxBytes) throw new Error(`file exceeds byte limit (${st.size} > ${maxBytes}): ${relPath}`)
    } else if (!st.isDirectory()) {
      throw new Error(`non-directory segment refused: ${relPath}`)
    }
  }
  const leafReal = realpathSync(cur)
  if (!isStrictPathDescendant(leafReal, rootReal, platform)) {
    throw new Error(`path escapes repository root: ${relPath}`)
  }
  return readFileSync(leafReal, "utf8")
}

export function normalizeVersionToken(raw: string): string {
  return raw.trim().replace(/^v(?=\d)/i, "")
}

export function parseSemver(raw: string): ParsedSemver | undefined {
  const cleaned = normalizeVersionToken(raw)
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined
  }
  const prerelease = match[4] !== undefined ? match[4].split(".") : []
  return { major, minor, patch, prerelease }
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNum = /^\d+$/.test(left)
    const rightNum = /^\d+$/.test(right)
    if (leftNum && rightNum) {
      const diff = Number(left) - Number(right)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (leftNum !== rightNum) {
      return leftNum ? -1 : 1
    } else if (left !== right) {
      return left < right ? -1 : 1
    }
  }
  return 0
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  return comparePrerelease(a.prerelease, b.prerelease)
}

function parseComparatorTarget(raw: string, op: string): ParsedSemver | undefined {
  const full = parseSemver(raw)
  if (full !== undefined) return full
  const partial = /^v?(\d+)(?:\.(\d+))?$/i.exec(raw.trim())
  if (partial === null) return undefined
  const major = Number(partial[1])
  const minor = partial[2] !== undefined ? Number(partial[2]) : 0
  // `<3` in npm semver excludes `3.0.0-0` and every 3.x prerelease.
  const prerelease = op === "<" ? ["0"] : []
  return { major, minor, patch: 0, prerelease }
}

export function isVersionInSupportedRange(version: string, range: string): boolean {
  const parsed = parseSemver(version)
  if (parsed === undefined) return false
  const tokens = range.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return false
  for (const token of tokens) {
    const match = /^(>=|<=|>|<|=|\^)?(.+)$/.exec(token)
    if (match === null) return false
    const op = match[1] ?? "="
    const targetRaw = match[2] ?? ""
    if (op === "^") {
      const low = parseSemver(targetRaw)
      if (low === undefined) return false
      const high: ParsedSemver =
        low.major > 0
          ? { major: low.major + 1, minor: 0, patch: 0, prerelease: ["0"] }
          : low.minor > 0
            ? { major: 0, minor: low.minor + 1, patch: 0, prerelease: ["0"] }
            : { major: 0, minor: 0, patch: low.patch + 1, prerelease: ["0"] }
      if (compareSemver(parsed, low) < 0 || compareSemver(parsed, high) >= 0) return false
      continue
    }
    const bound = parseComparatorTarget(targetRaw, op)
    if (bound === undefined) return false
    const cmp = compareSemver(parsed, bound)
    if (op === ">=" && cmp < 0) return false
    if (op === "<=" && cmp > 0) return false
    if (op === ">" && cmp <= 0) return false
    if (op === "<" && cmp >= 0) return false
    if (op === "=" && cmp !== 0) return false
  }
  return true
}

function isCalVerDate(version: string): boolean {
  return /^20\d{2}\.\d{2}\.\d{2}(?:\.\d+)?$/.test(normalizeVersionToken(version))
}

export function classifyVersionDelta(input: {
  readonly pinnedVersion: string | null
  readonly upstreamVersion: string | null
  readonly supportedRange?: string
  readonly pinHold?: PinHoldNote
  readonly versionScheme?: "semver" | "calver"
  readonly contractError?: string
  readonly unreachableError?: string
  readonly repoMismatchError?: string
}): { readonly status: UpstreamDriftStatus; readonly reason: string } {
  if (input.repoMismatchError !== undefined) {
    return { status: "true-conflict", reason: input.repoMismatchError }
  }
  if (input.contractError !== undefined) {
    return { status: "true-conflict", reason: input.contractError }
  }
  if (input.unreachableError !== undefined) {
    return { status: "informational-drift", reason: `upstream-unreachable: ${input.unreachableError}` }
  }
  if (input.upstreamVersion === null) {
    return { status: "true-conflict", reason: "missing-required-contract: upstream version absent" }
  }

  const upstream = normalizeVersionToken(input.upstreamVersion)
  if (input.pinnedVersion === null) {
    if (input.supportedRange !== undefined && !isVersionInSupportedRange(upstream, input.supportedRange)) {
      return {
        status: "true-conflict",
        reason: `outside-supported-range: ${upstream} does not satisfy ${input.supportedRange}`,
      }
    }
    return { status: "aligned", reason: "tracked-upstream-contract-present" }
  }

  const pinned = normalizeVersionToken(input.pinnedVersion)
  if (upstream === pinned) {
    return { status: "aligned", reason: "exact-pin-match" }
  }

  if (input.pinHold !== undefined) {
    const reason =
      input.pinHold.heldTo !== undefined && input.pinHold.heldVersion !== undefined
        ? `pin-held-to-${input.pinHold.heldTo}-v${input.pinHold.heldVersion}: ${pinned} -> ${upstream}`
        : `pin-held: ${pinned} -> ${upstream} (${input.pinHold.reason})`
    return { status: "informational-drift", reason }
  }

  if (input.supportedRange !== undefined && !isVersionInSupportedRange(upstream, input.supportedRange)) {
    return {
      status: "true-conflict",
      reason: `outside-supported-range: ${upstream} does not satisfy ${input.supportedRange}`,
    }
  }

  if (input.versionScheme === "calver" || (isCalVerDate(pinned) && isCalVerDate(upstream))) {
    return {
      status: "informational-drift",
      reason: `calver-update: ${pinned} -> ${upstream}`,
    }
  }

  const pinnedSem = parseSemver(pinned)
  const upstreamSem = parseSemver(upstream)
  if (pinnedSem === undefined || upstreamSem === undefined) {
    return {
      status: "true-conflict",
      reason: `unparseable-version-delta: ${pinned} -> ${upstream}`,
    }
  }

  if (upstreamSem.major !== pinnedSem.major) {
    return {
      status: "true-conflict",
      reason: `major-version-bump: ${pinned} -> ${upstream}`,
    }
  }

  return {
    status: "informational-drift",
    reason: `minor-or-patch-drift: ${pinned} -> ${upstream}`,
  }
}

export function parseDevinChangelogLatestVersion(markdown: string): string | undefined {
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    const atxMatch = /^#{1,4}\s+(?:v)?(\d{3,4}\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed)
    if (atxMatch?.[1] !== undefined) return atxMatch[1]
    const boldMatch = /^\*\*\s*(?:v)?(\d{3,4}\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*\*\*$/.exec(trimmed)
    if (boldMatch?.[1] !== undefined) return boldMatch[1]
  }
  return undefined
}
