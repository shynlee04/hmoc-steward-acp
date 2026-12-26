import { createHash } from "node:crypto"
import { accessSync, chmodSync, closeSync, constants as fsConstants, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs"
import * as path from "node:path"
import { gunzipSync, inflateRawSync } from "node:zlib"

export const errorCode = (cause) => (cause !== null && typeof cause === "object" && "code" in cause ? cause.code : undefined)

const defaultIo = {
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

const opsCacheOwner = new WeakMap()
const customIdentityCaches = new WeakMap()

export const ioOps = (io) => {
  if (io === undefined) return defaultIo
  if (io === defaultIo || opsCacheOwner.has(io)) return io
  const resolved = { ...defaultIo, ...io, statNs: io.statNs }
  opsCacheOwner.set(resolved, io)
  return resolved
}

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

const validStatComponent = (value) => {
  if (typeof value === "bigint") return value >= 0n ? value : undefined
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return undefined
}

const statMetaKey = (ops, realpath) => {
  if (typeof ops.statNs !== "function") return undefined
  let info
  try {
    info = ops.statNs(realpath)
  } catch {
    return undefined
  }
  if (info === null || typeof info !== "object") return undefined
  const dev = validStatComponent(info.dev)
  const ino = validStatComponent(info.ino)
  const size = validStatComponent(info.size)
  const mtimeNs = validStatComponent(info.mtimeNs)
  const ctimeNs = validStatComponent(info.ctimeNs)
  if (dev === undefined || ino === undefined || size === undefined || mtimeNs === undefined || ctimeNs === undefined) {
    return undefined
  }
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`
}

const cacheForOps = (ops) => {
  const owner = opsCacheOwner.get(ops)
  if (owner === undefined) return identityCache
  let cache = customIdentityCaches.get(owner)
  if (cache === undefined) {
    cache = new Map()
    customIdentityCaches.set(owner, cache)
  }
  return cache
}

export const artifactDigest = (realpath, ops) => {
  const resolvedOps = ioOps(ops)
  const key = statMetaKey(resolvedOps, realpath)
  const cache = cacheForOps(resolvedOps)
  const cached = key === undefined ? undefined : cache.get(realpath)
  if (cached !== undefined && cached.key === key) return cached.sha256
  const sha256 = computeFileSha256(realpath, resolvedOps)
  if (key !== undefined) {
    if (cache.size >= IDENTITY_CACHE_CAP) cache.delete(cache.keys().next().value)
    cache.set(realpath, { key, sha256 })
  } else {
    cache.delete(realpath)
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

// ---- F7b: bounded fixed-member TAR.GZ reading -------------------------------
// Pure-Node POSIX ustar reader over bounded gunzipSync: zero external `tar`
// subprocess, allowlisted member names only, strict refusal of traversal,
// absolute paths, symlinks, hardlinks, devices, FIFOs, duplicate members,
// checksum errors, and oversized streams (CS-SEC-03).

const TAR_BLOCK = 512

const isZeroTarBlock = (bytes, offset) => {
  for (let i = 0; i < TAR_BLOCK; i += 1) {
    if (bytes[offset + i] !== 0) return false
  }
  return true
}

const readTarString = (bytes, offset, length) => {
  let end = offset
  const limit = offset + length
  while (end < limit && bytes[end] !== 0) end += 1
  return Buffer.from(bytes.buffer, bytes.byteOffset + offset, end - offset).toString("utf8")
}

const parseTarOctal = (bytes, offset, length, label) => {
  const first = bytes[offset]
  if ((first & 0x80) !== 0) {
    if (first !== 0x80) throw new Error(`tar header ${label} uses unsupported negative base-256 value`)
    let value = 0
    for (let i = 1; i < length; i += 1) {
      value = value * 256 + bytes[offset + i]
      if (!Number.isSafeInteger(value)) throw new Error(`tar header ${label} overflows safe integer`)
    }
    return value
  }
  const raw = readTarString(bytes, offset, length).trim()
  if (raw === "") return 0
  if (!/^[0-7]+$/.test(raw)) throw new Error(`tar header ${label} has malformed octal value`)
  const parsed = Number.parseInt(raw, 8)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`tar header ${label} is out of bounds`)
  return parsed
}

const verifyTarChecksum = (bytes, offset) => {
  const rawChecksum = readTarString(bytes, offset + 148, 8).trim()
  if (rawChecksum === "" || !/^[0-7]+$/.test(rawChecksum)) {
    throw new Error("tar header checksum is blank or malformed")
  }
  const expected = Number.parseInt(rawChecksum, 8)
  let unsignedSum = 0
  let signedSum = 0
  for (let i = 0; i < TAR_BLOCK; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : bytes[offset + i]
    unsignedSum += byte
    signedSum += byte > 127 ? byte - 256 : byte
  }
  if (unsignedSum !== expected && signedSum !== expected) {
    throw new Error("tar header checksum mismatch")
  }
}

const WINDOWS_RESERVED_STEM_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9\u00B9\u00B2\u00B3]|LPT[0-9\u00B9\u00B2\u00B3])$/i

export const normalizeSafeTarPath = (raw, { allowRootDir = false } = {}) => {
  if (typeof raw !== "string" || raw.length === 0 || /[\0\p{Cc}\u2028\u2029]/u.test(raw)) {
    throw new Error(`unsafe tar member name ${JSON.stringify(raw)}`)
  }
  if (raw.includes("\\")) throw new Error(`unsafe backslash in tar member name ${JSON.stringify(raw)}`)
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`tar member name ${JSON.stringify(raw)} uses an absolute path — extraction refused`)
  }
  let cleaned = raw
  if (cleaned.startsWith("./")) cleaned = cleaned.slice(2)
  if (allowRootDir) cleaned = cleaned.replace(/\/+$/, "")
  if (cleaned === "" || cleaned === ".") {
    if (allowRootDir) return ""
    throw new Error(`unsafe tar member name ${JSON.stringify(raw)}`)
  }
  const segments = cleaned.split("/")
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error(`tar member name ${JSON.stringify(raw)} contains path traversal — extraction refused`)
    }
    if (seg === "" || seg === ".") {
      throw new Error(`unsafe tar member name ${JSON.stringify(raw)}`)
    }
    if (seg.includes(":")) {
      throw new Error(`tar member name ${JSON.stringify(raw)} contains a colon (NTFS ADS / drive specifier) — extraction refused`)
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      throw new Error(`tar member name ${JSON.stringify(raw)} has a trailing dot or space segment — extraction refused`)
    }
    const dotIdx = seg.indexOf(".")
    const stem = (dotIdx === -1 ? seg : seg.slice(0, dotIdx)).trimEnd()
    if (WINDOWS_RESERVED_STEM_RE.test(stem)) {
      throw new Error(`tar member name ${JSON.stringify(raw)} uses a Windows reserved device name — extraction refused`)
    }
  }
  return cleaned.normalize("NFC")
}

const PAX_LEN_RE = /^[1-9]\d*$/
const PAX_SIZE_RE = /^(?:0|[1-9]\d*)$/

const parsePaxOverrides = (payload, { global = false } = {}) => {
  const label = global ? "tar global PAX extended header" : "tar PAX extended header"
  const out = {}
  let pos = 0
  while (pos < payload.length) {
    const sp = payload.indexOf(0x20, pos)
    if (sp === -1 || sp === pos) {
      throw new Error(`${label} record is missing length delimiter`)
    }
    const lenText = Buffer.from(payload.buffer, payload.byteOffset + pos, sp - pos).toString("utf8")
    if (!PAX_LEN_RE.test(lenText)) {
      throw new Error(`${label} record has malformed length`)
    }
    const len = Number(lenText)
    const end = pos + len
    if (!Number.isSafeInteger(len) || len <= sp - pos + 2 || end > payload.length) {
      throw new Error(`${label} record length is out of bounds`)
    }
    if (payload[end - 1] !== 0x0a) {
      throw new Error(`${label} record is missing trailing newline`)
    }
    const body = payload.subarray(sp + 1, end - 1)
    const eq = body.indexOf(0x3d)
    if (eq <= 0) {
      throw new Error(`${label} record is missing key=value pair`)
    }
    const key = Buffer.from(body.buffer, body.byteOffset, eq).toString("utf8")
    const val = Buffer.from(body.buffer, body.byteOffset + eq + 1, body.length - eq - 1).toString("utf8")
    if (global && (key === "path" || key === "linkpath")) {
      throw new Error('tar global PAX extended header (typeflag "g") must not override path or linkpath — extraction refused')
    }
    if (key === "path") {
      if (val === "") throw new Error(`${label} path override is empty`)
      out.path = val
    } else if (key === "size") {
      if (!PAX_SIZE_RE.test(val)) {
        throw new Error(`${label} size override is malformed`)
      }
      const parsed = Number(val)
      if (!Number.isSafeInteger(parsed)) {
        throw new Error(`${label} size override overflows safe integer`)
      }
      out.size = parsed
    }
    pos = end
  }
  return out
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const DEFAULT_MAX_FILE_COUNT = 4096

const resolveDecompressBound = (maxTotalBytes, explicitBound) => {
  if (explicitBound !== undefined) return explicitBound
  return Math.min(
    maxTotalBytes <= 16 * 1024 * 1024
      ? Math.max(maxTotalBytes * 4 + 65536, 128 * 1024)
      : maxTotalBytes + 64 * 1024 * 1024,
    3 * 1024 * 1024 * 1024,
  )
}

const decompressTarGz = (bytes, maxDecompressedBytes) => {
  try {
    return gunzipSync(bytes, { maxOutputLength: maxDecompressedBytes })
  } catch (cause) {
    if (errorCode(cause) === "ERR_BUFFER_TOO_LARGE") {
      throw new Error(`tar.gz archive exceeds the ${maxDecompressedBytes}-byte decompression bound`)
    }
    throw new Error(`tar.gz archive gzip decompression failed: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
}

const registerTarDirPath = (dirPath, seenFilesLower, seenDirExactByLower) => {
  const segments = dirPath.split("/")
  let current = ""
  for (let i = 0; i < segments.length; i += 1) {
    current = current === "" ? segments[i] : `${current}/${segments[i]}`
    const lower = current.toLowerCase()
    if (seenFilesLower.has(lower)) {
      throw new Error(`archive member ${dirPath} conflicts with existing file ${current}`)
    }
    const existing = seenDirExactByLower.get(lower)
    if (existing !== undefined && existing !== current) {
      throw new Error(`archive contains case-colliding directory entries ${existing} and ${current}`)
    }
    seenDirExactByLower.set(lower, current)
  }
}

const walkTarEntries = (tar, { maxHeaderCount = Number.POSITIVE_INFINITY, onDir, onFile }) => {
  let headerCount = 0
  let offset = 0
  let nextPax = null
  let globalPax = null
  let sawZeroEof = false
  while (offset + TAR_BLOCK <= tar.length) {
    if (isZeroTarBlock(tar, offset)) {
      sawZeroEof = true
      break
    }
    headerCount += 1
    if (headerCount > maxHeaderCount) {
      throw new Error(`archive exceeds the ${maxHeaderCount}-entry header bound`)
    }
    verifyTarChecksum(tar, offset)
    const rawName = readTarString(tar, offset, 100)
    const mode = parseTarOctal(tar, offset + 100, 8, "mode") & 0o777
    const magic = readTarString(tar, offset + 257, 6)
    const prefix = magic === "ustar" ? readTarString(tar, offset + 345, 155) : ""
    const headerSize = parseTarOctal(tar, offset + 124, 12, "size")
    const typeCode = tar[offset + 156]
    const typeflag = typeCode === 0 ? "0" : String.fromCharCode(typeCode)
    const dataStart = offset + TAR_BLOCK
    const pendingPax = nextPax
    nextPax = null
    if (typeflag === "x") {
      if (pendingPax !== null) {
        throw new Error('tar archive contains consecutive PAX extended headers (typeflag "x") — extraction refused')
      }
      if (!Number.isSafeInteger(headerSize) || headerSize < 0 || headerSize > tar.length - dataStart) {
        throw new Error("tar PAX extended header payload exceeds archive bounds")
      }
      if (headerSize > 65536) throw new Error("tar PAX extended header exceeds 65536-byte bound")
      nextPax = parsePaxOverrides(tar.subarray(dataStart, dataStart + headerSize))
      offset = dataStart + Math.ceil(headerSize / TAR_BLOCK) * TAR_BLOCK
      continue
    }
    if (typeflag === "g") {
      if (pendingPax !== null) {
        throw new Error('tar PAX extended header (typeflag "x") cannot precede global PAX header (typeflag "g") — extraction refused')
      }
      if (!Number.isSafeInteger(headerSize) || headerSize < 0 || headerSize > tar.length - dataStart) {
        throw new Error("tar global PAX extended header payload exceeds archive bounds")
      }
      if (headerSize > 65536) throw new Error("tar global PAX extended header exceeds 65536-byte bound")
      const parsedGlobal = parsePaxOverrides(tar.subarray(dataStart, dataStart + headerSize), { global: true })
      globalPax = globalPax === null ? parsedGlobal : { ...globalPax, ...parsedGlobal }
      offset = dataStart + Math.ceil(headerSize / TAR_BLOCK) * TAR_BLOCK
      continue
    }
    const size = typeflag === "5" ? headerSize : (pendingPax?.size ?? globalPax?.size ?? headerSize)
    const entryName = pendingPax?.path ?? (prefix !== "" ? `${prefix}/${rawName}` : rawName)
    if (!Number.isSafeInteger(size) || size < 0 || size > tar.length - dataStart) {
      throw new Error(`tar member ${JSON.stringify(entryName)} payload exceeds archive bounds`)
    }
    const nextOffset = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    if (typeflag === "2") throw new Error(`archive member ${entryName} is a symlink — extraction refused`)
    if (typeflag === "1") throw new Error(`archive member ${entryName} is a hardlink — extraction refused`)
    if (typeflag === "3" || typeflag === "4" || typeflag === "6") {
      throw new Error(`archive member ${entryName} is a device or FIFO — extraction refused`)
    }
    if (typeflag === "5") {
      onDir(normalizeSafeTarPath(entryName, { allowRootDir: true }))
      offset = nextOffset
      continue
    }
    if (typeflag !== "0") {
      throw new Error(`archive member ${entryName} uses unsupported tar typeflag ${JSON.stringify(typeflag)}`)
    }
    onFile({
      name: normalizeSafeTarPath(entryName),
      size,
      mode,
      slice: () => new Uint8Array(tar.subarray(dataStart, dataStart + size)),
    })
    offset = nextOffset
  }
  if (nextPax !== null) {
    throw new Error("tar PAX extended header is not followed by an entry")
  }
  if (!sawZeroEof && offset < tar.length) {
    for (let i = offset; i < tar.length; i += 1) {
      if (tar[i] !== 0) {
        throw new Error("tar archive has truncated non-zero trailing bytes without EOF sentinel")
      }
    }
  }
}

export const readTarGzEntries = (archiveBytes, limits = {}) => {
  const maxFileCount = limits.maxFileCount ?? DEFAULT_MAX_FILE_COUNT
  if (!Number.isSafeInteger(maxFileCount) || maxFileCount <= 0) {
    throw new Error("maxFileCount must be a positive safe integer")
  }
  const maxMemberBytes = limits.maxMemberBytes ?? 1024 * 1024 * 1024
  const maxTotalBytes = limits.maxTotalBytes ?? 3 * 1024 * 1024 * 1024
  const maxDecompressedBytes = resolveDecompressBound(maxTotalBytes, limits.maxDecompressedBytes)
  const bytes = Buffer.from(archiveBytes)
  const archiveSha256 = computeBytesSha256(bytes)
  if (limits.expectedArchiveSha256 !== undefined) {
    if (typeof limits.expectedArchiveSha256 !== "string" || !SHA256_HEX_RE.test(limits.expectedArchiveSha256)) {
      throw new Error("expectedArchiveSha256 must be a lowercase 64-hex sha256 digest")
    }
    if (archiveSha256 !== limits.expectedArchiveSha256) {
      throw new Error("archive digest mismatch")
    }
  }
  const tar = decompressTarGz(bytes, maxDecompressedBytes)
  const entries = []
  const seenFilesLower = new Set()
  const seenDirExactByLower = new Map()
  let total = 0
  walkTarEntries(tar, {
    maxHeaderCount: Math.max(maxFileCount * 4, 16384),
    onDir: (normalizedDir) => {
      if (normalizedDir === "") return
      registerTarDirPath(normalizedDir, seenFilesLower, seenDirExactByLower)
    },
    onFile: ({ name, size, mode, slice }) => {
      const lowerName = name.toLowerCase()
      if (seenFilesLower.has(lowerName)) {
        throw new Error(`archive contains duplicate or case-colliding entry for member ${name}`)
      }
      if (seenDirExactByLower.has(lowerName)) {
        throw new Error(`archive member ${name} conflicts with directory entry`)
      }
      const lastSlash = name.lastIndexOf("/")
      if (lastSlash > 0) {
        registerTarDirPath(name.slice(0, lastSlash), seenFilesLower, seenDirExactByLower)
      }
      if (entries.length + 1 > maxFileCount) {
        throw new Error(`archive exceeds the ${maxFileCount}-file count bound`)
      }
      if (size > maxMemberBytes) {
        throw new Error(`archive member ${name} exceeds the ${maxMemberBytes}-byte member bound`)
      }
      total += size
      if (total > maxTotalBytes) {
        throw new Error(`archive members exceed the ${maxTotalBytes}-byte extraction bound`)
      }
      seenFilesLower.add(lowerName)
      entries.push({ name, bytes: slice(), mode })
    },
  })
  return { archiveSha256, entries }
}

export const extractFixedTarGzMembers = (archiveBytes, names, limits = {}) => {
  const maxMemberBytes = limits.maxMemberBytes ?? 1024 * 1024 * 1024
  const maxTotalBytes = limits.maxTotalBytes ?? 3 * 1024 * 1024 * 1024
  const maxDecompressedBytes = resolveDecompressBound(maxTotalBytes, limits.maxDecompressedBytes)
  const requested = []
  const requestedSet = new Set()
  for (const name of names) {
    const safe = normalizeSafeTarPath(name)
    if (safe !== name) throw new Error(`unsafe tar member name ${JSON.stringify(name)}`)
    requested.push(safe)
    requestedSet.add(safe)
  }
  const bytes = Buffer.isBuffer(archiveBytes) ? archiveBytes : Buffer.from(archiveBytes)
  if (limits.expectedArchiveSha256 !== undefined) {
    const check = verifyArchiveSha256(bytes, limits.expectedArchiveSha256)
    if (!check.ok) throw check.cause ?? new Error("archive digest mismatch")
  }
  const tar = decompressTarGz(bytes, maxDecompressedBytes)
  const found = new Map()
  let total = 0
  walkTarEntries(tar, {
    onDir: (normalizedDir) => {
      if (normalizedDir !== "" && requestedSet.has(normalizedDir)) {
        throw new Error(`archive member ${normalizedDir} is not a regular file (directory)`)
      }
    },
    onFile: ({ name, size, slice }) => {
      if (!requestedSet.has(name)) return
      if (found.has(name)) {
        throw new Error(`archive contains duplicate entry for member ${name}`)
      }
      if (size > maxMemberBytes) {
        throw new Error(`archive member ${name} exceeds the ${maxMemberBytes}-byte member bound`)
      }
      total += size
      if (total > maxTotalBytes) {
        throw new Error(`archive members exceed the ${maxTotalBytes}-byte extraction bound`)
      }
      found.set(name, slice())
    },
  })
  const out = []
  for (const name of requested) {
    const memberBytes = found.get(name)
    if (memberBytes === undefined) throw new Error(`pinned archive is missing its fixed member ${name}`)
    out.push({ name, bytes: memberBytes })
  }
  return out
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

