import { createHash } from "node:crypto"
import { accessSync, chmodSync, closeSync, constants as fsConstants, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs"
import * as path from "node:path"
import { inflateRawSync } from "node:zlib"

export const errorCode = (cause) => (cause !== null && typeof cause === "object" && "code" in cause ? cause.code : undefined)

export const defaultIo = {
  lstat: (filePath) => lstatSync(filePath),
  stat: (filePath) => statSync(filePath),
  access: (filePath, mode) => accessSync(filePath, mode),
  chmod: (filePath, mode) => chmodSync(filePath, mode),
  readHead: (filePath, bytes) => {
    const fd = openSync(filePath, "r")
    try {
      const buffer = Buffer.alloc(bytes)
      const read = readSync(fd, buffer, 0, bytes, 0)
      return new Uint8Array(buffer.subarray(0, read))
    } finally {
      closeSync(fd)
    }
  },
  readFile: (filePath) => new Uint8Array(readFileSync(filePath)),
  readdir: (dirPath) => readdirSync(dirPath),
  realpath: (filePath) => realpathSync(filePath),
  // Nanosecond-precision stat for identity-cache keys — `mtime`/`ctime`
  // doubles quantize to ms and two in-place writes can collide inside one
  // tick; kernel-stamped ctimeNs cannot be restored by utimes and never
  // aliases two byte-versions of one inode.
  statNs: (filePath) => statSync(filePath, { bigint: true }),
}

export const ioOps = (io) => ({ ...defaultIo, ...io })

export const statFailure = (cause) => {
  const code = errorCode(cause)
  if (code === "ENOENT" || code === "ENOTDIR") return "missing"
  if (code === "ELOOP") return "symlink_loop"
  return undefined
}

const archivePathFor = (platform) => (platform === "win32" ? path.win32 : path.posix)

// ---- F5: two-level artifact integrity -------------------------------------

export const computeBytesSha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

export const computeFileSha256 = (filePath, io = undefined) => computeBytesSha256(ioOps(io).readFile(filePath))

// Level one: the downloaded archive's digest — verified before any member
// is ever read.
export const verifyArchiveSha256 = (archiveBytes, expectedSha256) =>
  computeBytesSha256(archiveBytes) === expectedSha256
    ? { ok: true }
    : { ok: false, reason: "digest_mismatch", cause: new Error("archive digest mismatch") }

// Level two: every installed member — the primary binary and each
// companion — must be a regular non-symlink file hashing to its measured
// digest. Runs after extraction/install and at doctor/launch verification.
export const verifyInstalledTargetIntegrity = (dir, manifest, ctx, io = undefined) => {
  if (!ctx || typeof ctx.platform !== "string") {
    throw new Error("verifyInstalledTargetIntegrity requires a cross-os context with platform")
  }
  const ops = ioOps(io)
  const p = archivePathFor(ctx.platform)
  const members = [manifest.binary, ...(manifest.companions ?? [])]
  for (const member of members) {
    const memberPath = p.join(dir, member.name)
    let info
    try {
      info = ops.lstat(memberPath)
    } catch (cause) {
      const reason = statFailure(cause)
      if (reason === undefined) throw cause
      return { ok: false, reason: "missing", member: member.name, cause }
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      return {
        ok: false,
        reason: "not_regular",
        member: member.name,
        cause: new Error(`installed member ${member.name} is not a regular file`),
      }
    }
    let digest
    try {
      // Digest through the statNs-gated identity cache (MH-28/P-3): the
      // managed pins re-verify on every launch resolution, and the real
      // members are hundreds of megabytes — without the stat-tuple cache a
      // repeated resolve would re-read and re-hash the whole artifact each
      // time. Injected io without statNs still recomputes every read, so
      // byte/stat fixtures observe honest digests.
      digest = artifactDigest(memberPath, ops)
    } catch (cause) {
      const reason = statFailure(cause)
      if (reason === undefined) throw cause
      return { ok: false, reason, member: member.name, cause }
    }
    if (digest !== member.sha256) {
      return {
        ok: false,
        reason: "digest_mismatch",
        member: member.name,
        cause: new Error(`installed member ${member.name} digest mismatch`),
      }
    }
  }
  return { ok: true, verified: members.map((member) => member.name) }
}

// ---- F5b: artifact identity (realpath + digest + dependencies) -------------
// A resolved launch freezes the artifact it was selected against: the
// executable's canonical path, its content digest, and each declared
// dependency's digest. Hashing a hundred-megabyte foreign binary on every
// resolve/spawn is the real cost, so digests cache per realpath — gated by
// an ns-precision stat tuple (dev, ino, size, mtimeNs, ctimeNs). A restored
// mtime or an in-place replacement lands a new kernel ctimeNs, never a
// cache hit; injected io without statNs recomputes every read.

const IDENTITY_CACHE_CAP = 256
const identityCache = new Map()

const statMetaKey = (ops, realpath) => {
  if (typeof ops.statNs !== "function") return undefined
  let info
  try {
    info = ops.statNs(realpath)
  } catch {
    return undefined
  }
  if (info === null || typeof info !== "object" || typeof info.mtimeNs !== "bigint" || typeof info.ctimeNs !== "bigint") {
    return undefined
  }
  const field = (value) => (typeof value === "bigint" ? value : typeof value === "number" ? BigInt(value) : 0n)
  return `${field(info.dev)}:${field(info.ino)}:${field(info.size)}:${info.mtimeNs}:${info.ctimeNs}`
}

const artifactDigest = (realpath, ops) => {
  const key = statMetaKey(ops, realpath)
  const cached = key === undefined ? undefined : identityCache.get(realpath)
  if (cached !== undefined && cached.key === key) return cached.sha256
  const sha256 = computeFileSha256(realpath, ops)
  if (key !== undefined) {
    if (identityCache.size >= IDENTITY_CACHE_CAP) identityCache.delete(identityCache.keys().next().value)
    identityCache.set(realpath, { key, sha256 })
  }
  return sha256
}

export const readArtifactIdentity = (filePath, dependencies = [], io = undefined) => {
  const ops = ioOps(io)
  const realpath = ops.realpath(filePath)
  const sha256 = artifactDigest(realpath, ops)
  const deps = dependencies.map((dep) => {
    try {
      const depReal = ops.realpath(dep)
      const info = ops.stat(depReal)
      if (!info.isFile()) return { path: dep, realpath: depReal, sha256: null }
      return { path: dep, realpath: depReal, sha256: artifactDigest(depReal, ops) }
    } catch {
      return { path: dep, realpath: null, sha256: null }
    }
  })
  return { path: filePath, realpath, sha256, dependencies: deps }
}

// Re-read an identity's current bytes and compare against the frozen claim:
// any canonical-path or digest drift — main artifact or a dependency — means
// the bytes a bound child was promised are gone. A dependency symlink
// retargeted to another file with identical bytes is still a different
// artifact: the canonical realpath is part of the frozen identity.
export const verifyArtifactIdentity = (frozen, io = undefined) => {
  try {
    const fresh = readArtifactIdentity(
      frozen.path,
      frozen.dependencies.map((dep) => dep.path),
      io,
    )
    if (fresh.realpath !== frozen.realpath || fresh.sha256 !== frozen.sha256) {
      return { ok: false, reason: "artifact_changed" }
    }
    for (let index = 0; index < fresh.dependencies.length; index++) {
      const current = fresh.dependencies[index]
      const claimed = frozen.dependencies[index]
      if (current.realpath !== claimed.realpath || current.sha256 !== claimed.sha256) {
        return { ok: false, reason: "artifact_changed" }
      }
    }
    return { ok: true }
  } catch (cause) {
    return { ok: false, reason: "artifact_changed", cause }
  }
}


// ---- F7: bounded fixed-root-member ZIP reading ------------------------------
// Reads exactly the named root members from an already digest-verified
// archive — central-directory parse, local-header bound, stored+deflate.
// No archive path is ever followed: member names come from the offer's
// fixed allowlist, symlink/directory entries are refused, traversal-shaped
// names are refused before any read, and decompression is byte-bounded.

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50
const ZIP64_EOCD_LOCATOR = 0x07064b50
const ZIP64_EOCD = 0x06064b50

const findEocd = (view, length) => {
  for (let i = length - 22; i >= Math.max(0, length - 22 - 65558); i--) {
    if (view.getUint32(i, true) === EOCD_SIG) return i
  }
  return -1
}

const centralDirectory = (bytes) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = findEocd(view, bytes.length)
  if (eocd === -1) throw new Error("archive has no end-of-central-directory record")
  let count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  if (count === 0xffff || offset === 0xffffffff) {
    const locator = eocd - 20
    if (locator < 0 || view.getUint32(locator, true) !== ZIP64_EOCD_LOCATOR) {
      throw new Error("zip64 archive has no end-of-central-directory locator")
    }
    const record = Number(view.getBigUint64(locator + 8, true))
    if (!Number.isSafeInteger(record) || record < 0 || record + 56 > bytes.length) {
      throw new Error("zip64 end-of-central-directory offset is out of bounds")
    }
    if (view.getUint32(record, true) !== ZIP64_EOCD) throw new Error("zip64 end-of-central-directory missing")
    count = Number(view.getBigUint64(record + 32, true))
    offset = Number(view.getBigUint64(record + 48, true))
  }
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(offset) || offset < 0 || offset > eocd || offset + count * 46 > bytes.length) {
    throw new Error("archive central directory count or offset is out of bounds")
  }
  const entries = new Map()
  let cursor = offset
  for (let i = 0; i < count; i++) {
    if (cursor < 0 || cursor + 46 > bytes.length) throw new Error(`central directory entry ${i} is truncated`)
    if (view.getUint32(cursor, true) !== CENTRAL_SIG) throw new Error(`central directory entry ${i} is malformed`)
    const method = view.getUint16(cursor + 10, true)
    const compSize = view.getUint32(cursor + 20, true)
    const size = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const extAttrs = view.getUint32(cursor + 38, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen
    if (entryEnd > bytes.length) throw new Error(`central directory entry ${i} exceeds archive bounds`)
    const name = Buffer.from(bytes.buffer, bytes.byteOffset + cursor + 46, nameLen).toString("utf8")
    if (name.includes("\0")) throw new Error(`central directory entry ${i} contains null byte`)
    const entry = { method, compSize, size, extAttrs, localOffset, dir: name.endsWith("/") }
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      // zip64 extra: ordered u64 fields for whichever u32 slots overflowed.
      let extra = cursor + 46 + nameLen
      const extraEnd = extra + extraLen
      const queue = [size === 0xffffffff ? "size" : undefined, compSize === 0xffffffff ? "compSize" : undefined, localOffset === 0xffffffff ? "localOffset" : undefined].filter((field) => field !== undefined)
      while (extra + 4 <= extraEnd) {
        const tag = view.getUint16(extra, true)
        const len = view.getUint16(extra + 2, true)
        if (extra + 4 + len > extraEnd) throw new Error(`central directory entry ${i} zip64 extra field exceeds bounds`)
        if (tag === 0x0001) {
          let pos = extra + 4
          for (const field of queue) {
            if (pos + 8 > extra + 4 + len) throw new Error(`central directory entry ${i} zip64 extra field is truncated`)
            entry[field] = Number(view.getBigUint64(pos, true))
            pos += 8
          }
          break
        }
        extra += 4 + len
      }
    }
    entries.set(name, entry)
    cursor = entryEnd
  }
  return { bytes, view, entries }
}

export const extractFixedZipMembers = (archiveBytes, names, limits = {}) => {
  const maxMemberBytes = limits.maxMemberBytes ?? 1024 * 1024 * 1024
  const maxTotalBytes = limits.maxTotalBytes ?? 3 * 1024 * 1024 * 1024
  for (const name of names) {
    if (typeof name !== "string" || !/^[^/\\]+$/.test(name) || name.includes("..")) {
      throw new Error(`member name ${JSON.stringify(name)} is not a fixed root member`)
    }
  }
  const bytes = Buffer.isBuffer(archiveBytes) ? archiveBytes : Buffer.from(archiveBytes)
  const { view, entries } = centralDirectory(bytes)
  const out = []
  let total = 0
  for (const name of names) {
    const entry = entries.get(name)
    if (entry === undefined) throw new Error(`pinned archive is missing its fixed member ${name}`)
    const unixMode = (entry.extAttrs >>> 16) & 0o170000
    if (unixMode === 0o120000) throw new Error(`archive member ${name} is a symlink — extraction refused`)
    if (entry.dir || unixMode === 0o040000) throw new Error(`archive member ${name} is not a file`)
    if (!Number.isSafeInteger(entry.size) || entry.size < 0 || !Number.isSafeInteger(entry.compSize) || entry.compSize < 0) {
      throw new Error(`archive member ${name} has invalid size metadata`)
    }
    if (entry.size > maxMemberBytes) throw new Error(`archive member ${name} exceeds the ${maxMemberBytes}-byte member bound`)
    total += entry.size
    if (total > maxTotalBytes) throw new Error(`archive members exceed the ${maxTotalBytes}-byte extraction bound`)
    if (!Number.isSafeInteger(entry.localOffset) || entry.localOffset < 0 || entry.localOffset + 30 > bytes.length) {
      throw new Error(`archive member ${name} local header offset is out of bounds`)
    }
    if (view.getUint32(entry.localOffset, true) !== LOCAL_SIG) throw new Error(`archive member ${name} has no local header`)
    const nameLen = view.getUint16(entry.localOffset + 26, true)
    const extraLen = view.getUint16(entry.localOffset + 28, true)
    const dataStart = entry.localOffset + 30 + nameLen + extraLen
    if (dataStart > bytes.length || entry.compSize > bytes.length - dataStart) {
      throw new Error(`archive member ${name} payload exceeds archive bounds`)
    }
    if (entry.method === 0 && entry.compSize !== entry.size) {
      throw new Error(`archive member ${name} stored size mismatch`)
    }
    const stored = bytes.subarray(dataStart, dataStart + entry.compSize)
    const data =
      entry.method === 0
        ? stored
        : entry.method === 8
          ? inflateRawSync(stored, { maxOutputLength: entry.size + 1 })
          : undefined
    if (data === undefined) throw new Error(`archive member ${name} uses unsupported compression method ${entry.method}`)
    if (data.length !== entry.size) {
      throw new Error(`archive member ${name} decoded to ${data.length} bytes, expected ${entry.size}`)
    }
    out.push({ name, bytes: new Uint8Array(data) })
  }
  return out
}

// ---- Lexical workspace cwd semantics (DSH-19, REQ-DS-10/11) ----
// Windows drive and UNC spellings fold case and slash direction; POSIX paths
// keep their exact case and a lone `/` stays the absolute root.
const WINDOWS_ABSOLUTE_CWD = /^(?:[a-zA-Z]:[\\/]|\\\\[^\\]|\/\/[^/])/
const WINDOWS_DRIVE_ROOT = /^[a-z]:\/+$/

export const isLocalWorkspaceCwd = (value) => {
  if (typeof value !== "string") return false
  const trimmed = value.trim()
  if (trimmed === "") return false
  return trimmed.startsWith("/") || trimmed.startsWith("~") || /^\\\\[^\\]/.test(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)
}

export const normalizeWorkspaceCwd = (value) => {
  const trimmed = value.trim()
  if (WINDOWS_ABSOLUTE_CWD.test(trimmed)) {
    const slashed = trimmed.replace(/\\/g, "/").toLowerCase()
    if (WINDOWS_DRIVE_ROOT.test(slashed)) return `${slashed.slice(0, 2)}/`
    return slashed.replace(/\/+$/, "")
  }
  const stripped = trimmed.replace(/\/+$/, "")
  return stripped === "" && trimmed.startsWith("/") ? "/" : stripped
}

export const sameWorkspaceCwd = (candidate, activeCwd) => {
  if (!isLocalWorkspaceCwd(candidate) || !isLocalWorkspaceCwd(activeCwd)) return false
  return normalizeWorkspaceCwd(candidate) === normalizeWorkspaceCwd(activeCwd)
}

const plistString = (text, key) => {
  const match = new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>\\s*([^<]*)\\s*</string>`).exec(text)
  return match === null ? null : match[1].trim() || null
}

// Desktop host evidence: OpenCode* bundles under /Applications and
// ~/Applications read for CFBundleIdentifier/CFBundleShortVersionString.
export const probeOpenCodeDesktopFor = (platform, home, io = undefined) => {
  if (platform !== "darwin") {
    return { status: "unknown", reason: "no-desktop-evidence-surface", apps: Object.freeze([]) }
  }
  const ops = ioOps(io)
  const roots = ["/Applications", path.posix.join(home, "Applications")]
  const apps = []
  for (const root of roots) {
    let entries
    try {
      entries = ops.readdir(root)
    } catch {
      continue
    }
    for (const name of entries) {
      if (typeof name !== "string" || !name.startsWith("OpenCode")) continue
      const app = path.posix.join(root, name)
      let text = null
      try {
        text = Buffer.from(ops.readFile(path.posix.join(app, "Contents", "Info.plist"))).toString("utf8")
      } catch {
        // bundle present, plist unreadable — still report with unknown fields
      }
      apps.push({
        app,
        bundleId: text === null ? null : plistString(text, "CFBundleIdentifier"),
        version: text === null ? null : plistString(text, "CFBundleShortVersionString"),
      })
    }
  }
  return apps.length === 0
    ? { status: "unknown", reason: "no-desktop-evidence", apps: Object.freeze([]) }
    : { status: "evidence", apps: Object.freeze(apps) }
}

const LINUX_CA_BUNDLE_CANDIDATES = Object.freeze([
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
  "/etc/ssl/cert.pem",
])

const isReadableCaFile = (candidate, ops, customIo) => {
  const checkStat = customIo === undefined || customIo.stat !== undefined
  const checkAccess = customIo === undefined || customIo.access !== undefined
  try {
    if (checkStat) {
      const stat = ops.stat(candidate)
      if (!stat.isFile()) return false
      if (typeof stat.size === "number" && stat.size <= 0) return false
    }
    if (checkAccess) {
      ops.access(candidate, fsConstants.R_OK)
    }
    return checkStat || checkAccess
  } catch {
    return false
  }
}

export const probeLinuxCaBundleFor = (platform, env = {}, io = undefined) => {
  if (platform !== "linux") return undefined
  const explicitSsl = typeof env.SSL_CERT_FILE === "string" ? env.SSL_CERT_FILE.trim() : ""
  if (explicitSsl.length > 0) return explicitSsl
  const explicitNode = typeof env.NODE_EXTRA_CA_CERTS === "string" ? env.NODE_EXTRA_CA_CERTS.trim() : ""
  if (explicitNode.length > 0) return explicitNode
  const ops = ioOps(io)
  for (const candidate of LINUX_CA_BUNDLE_CANDIDATES) {
    if (isReadableCaFile(candidate, ops, io)) return candidate
  }
  return undefined
}

