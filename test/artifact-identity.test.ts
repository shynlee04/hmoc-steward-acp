// MH-28 1B (F5–F7): artifact identity — Two-Level SHA-256 over the official
// 1.4.3 archive/member facts, fixed-root-member bounded ZIP reading, managed
// install protections, launch realpath/identity freeze and the pre-spawn
// artifact-changed refusal. Deterministic on every supported target; no
// foreign binary ever executes — identity coverage is byte/stat evidence.
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { deflateRawSync, gzipSync } from "node:zlib"
import { platformKeyForHost, validatePinnedRegistrySnapshot } from "../src/core/acp-registry-manifest"
import {
  EXTRACT_SEAL_RECEIPT_FILENAME,
  extractAndSealRawBinary,
  extractAndSealTarGz,
} from "../src/cross-os-extract-seal.mjs"
import {
  computeBytesSha256,
  computeFileSha256,
  extractFixedZipMembers,
  isWindowsPlatform,
  readArtifactIdentity,
  resolveManagedArtifactDir,
  resolveCrossOsEnv,
  resolveManagedAcpBinaryPath,
  resolveSupportedTarget,
  verifyArchiveSha256,
  verifyArtifactIdentity,
  verifyInstalledTargetIntegrity,
  type ArtifactMember,
} from "../src/cross-os-platform"
import {
  ANTIGRAVITY_REGISTRY,
  antigravityManagedRoot,
  antigravityPlatform,
  antigravityProfile,
  resolveAntigravityBinaryName,
} from "../src/harness-antigravity"
import { resolveAcpBinary, resolveLaunch } from "../src/launch-resolution"
import type { LaunchSpec } from "../src/launch-resolution"
import { spawnProfileEngine } from "../src/engine-launch"
import { devinProfile } from "../src/harness-profile"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const scratch = (tag: string) => {
  const dir = mkdtempSync(join(tmpdir(), tag))
  dirs.push(dir)
  return dir
}

// Minimal deterministic ZIP writer for the fixed-member reader: stored or
// deflated root members, central directory, EOCD. Never an OS unzip.
const zip = (members: readonly { name: string; bytes: Uint8Array; deflate?: boolean; unixMode?: number }[]): Uint8Array => {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const member of members) {
    const name = Buffer.from(member.name, "utf8")
    const stored = member.deflate === true ? deflateRawSync(Buffer.from(member.bytes)) : Buffer.from(member.bytes)
    const method = member.deflate === true ? 8 : 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // UTF-8 flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(0, 14) // crc unused by reader contract
    local.writeUInt32LE(stored.length, 18)
    local.writeUInt32LE(member.bytes.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, stored)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt16LE(method, 10)
    entry.writeUInt16LE(0, 12)
    entry.writeUInt16LE(0, 14)
    entry.writeUInt32LE(0, 16)
    entry.writeUInt32LE(stored.length, 20)
    entry.writeUInt32LE(member.bytes.length, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(((member.unixMode ?? 0o100755) << 16) >>> 0, 38)
    entry.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([entry, name]))
    offset += local.length + name.length + stored.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(members.length, 8)
  eocd.writeUInt16LE(members.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, cd, eocd])
}

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)
const sha = (text: string): string => computeBytesSha256(enc(text))

// The measured official facts for the primary supported target — the same
// row the registry carries verbatim.
const OFFICIAL_DARWIN_ARM64 = {
  archive: "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.3-darwin-arm64.zip",
  archiveSha256: "c57db0a9b8b712daa9c3c17cdb990a61842ea569f279e8bd79d7aa85a303b20b",
  binary: "agy_acp_server.par",
  binarySha256: "1251927db3e21f3d693fd042d6890d82f65eb00587e97f1f3d8f0d798e7f0954",
  companion: "localharness_external",
  companionSha256: "9e8fdc6e20a3262ca0a771850ca4a8414ca839a642cc964ec5c547cc2c33c200",
} as const

describe("MH-28 F5: two-level SHA-256 verification", () => {
  test("computeBytesSha256/computeFileSha256 hash bytes and files identically", () => {
    const dir = scratch("mh28-f5-")
    const file = join(dir, "artifact")
    writeFileSync(file, "measured bytes")
    expect(computeBytesSha256(enc("measured bytes"))).toMatch(/^[a-f0-9]{64}$/)
    expect(computeFileSha256(file)).toBe(computeBytesSha256(enc("measured bytes")))
  })

  test("verifyArchiveSha256 validates the archive digest before any member read", () => {
    const archive = zip([{ name: "a", bytes: enc("x") }])
    expect(verifyArchiveSha256(archive, computeBytesSha256(archive))).toEqual({ ok: true })
    const verdict = verifyArchiveSha256(archive, "0".repeat(64))
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) expect(verdict.reason).toBe("digest_mismatch")
  })

  test("verifyInstalledTargetIntegrity checks primary + every companion digest", () => {
    const dir = scratch("mh28-f5-")
    writeFileSync(join(dir, "agy_acp_server.par"), "primary-bytes")
    writeFileSync(join(dir, "localharness_external"), "companion-bytes")
    const manifest = {
      binary: { name: "agy_acp_server.par", sha256: sha("primary-bytes") },
      companions: [{ name: "localharness_external", sha256: sha("companion-bytes") }],
    }
    expect(verifyInstalledTargetIntegrity(dir, manifest)).toMatchObject({ ok: true })
    writeFileSync(join(dir, "localharness_external"), "tampered")
    const verdict = verifyInstalledTargetIntegrity(dir, manifest)
    expect(verdict).toMatchObject({ ok: false, reason: "digest_mismatch", member: "localharness_external" })
    unlinkSync(join(dir, "localharness_external"))
    expect(verifyInstalledTargetIntegrity(dir, manifest)).toMatchObject({
      ok: false,
      reason: "missing",
      member: "localharness_external",
    })
    // A symlinked member is never followed — it is not a verified artifact.
    writeFileSync(join(dir, "localharness_external"), "companion-bytes")
    unlinkSync(join(dir, "localharness_external"))
    symlinkSync(join(dir, "agy_acp_server.par"), join(dir, "localharness_external"))
    expect(verifyInstalledTargetIntegrity(dir, manifest)).toMatchObject({
      ok: false,
      reason: "not_regular",
      member: "localharness_external",
    })
  })
})

describe("MH-28 F7: bounded fixed-root-member ZIP reading", () => {
  test("reads named root members, stored and deflated, in request order", () => {
    const archive = zip([
      { name: "agy_acp_server.par", bytes: enc("primary"), deflate: true },
      { name: "localharness_external", bytes: enc("companion") },
      { name: "docs/readme.txt", bytes: enc("ignored") },
    ])
    const members = extractFixedZipMembers(archive, ["agy_acp_server.par", "localharness_external"])
    expect(members.map((m) => m.name)).toEqual(["agy_acp_server.par", "localharness_external"])
    expect(Buffer.from(members[0]!.bytes).toString()).toBe("primary")
    expect(Buffer.from(members[1]!.bytes).toString()).toBe("companion")
  })

  test("refuses missing members, directory entries and archive symlinks", () => {
    const archive = zip([
      { name: "agy_acp_server.par", bytes: enc("primary") },
      { name: "link", bytes: enc("payload"), unixMode: 0o120777 },
      { name: "folder/", bytes: enc(""), unixMode: 0o040755 },
    ])
    expect(() => extractFixedZipMembers(archive, ["absent"])).toThrow(/missing/i)
    expect(() => extractFixedZipMembers(archive, ["link"])).toThrow(/symlink/i)
    expect(() => extractFixedZipMembers(archive, ["folder/"])).toThrow(/not a file|symlink|member/i)
  })

  test("fixed-member contract rejects traversal-shaped names before reading", () => {
    const archive = zip([{ name: "agy_acp_server.par", bytes: enc("primary") }])
    expect(() => extractFixedZipMembers(archive, ["../escape"])).toThrow(/not a fixed root member/i)
    expect(() => extractFixedZipMembers(archive, ["sub/dir"])).toThrow(/not a fixed root member/i)
    expect(() => extractFixedZipMembers(archive, ["C:\\abs"])).toThrow(/not a fixed root member/i)
  })

  test("size bound refuses over-declared members", () => {
    const big = new Uint8Array(64)
    const archive = zip([{ name: "big", bytes: big }])
    expect(() => extractFixedZipMembers(archive, ["big"], { maxMemberBytes: 4 })).toThrow(/bound|size|exceed/i)
  })
})

describe("MH-28 F6: managed artifact layout", () => {
  test("binary name is target-driven; managed dir/binary path compose from the data root", () => {
    expect(resolveAntigravityBinaryName("darwin")).toBe("agy_acp_server.par")
    expect(resolveAntigravityBinaryName("win32")).toBe("agy_acp_server.exe")
    const dir = resolveManagedArtifactDir("/data/opencode", "hmoc-steward-acp", "antigravity-acp", "1.4.0")
    expect(dir).toBe(join("/data/opencode", "hmoc-steward-acp", "antigravity-acp", "1.4.0"))
    expect(resolveManagedAcpBinaryPath(dir, resolveAntigravityBinaryName("darwin"))).toBe(join(dir, "agy_acp_server.par"))
    expect(resolveManagedAcpBinaryPath(dir, resolveAntigravityBinaryName("win32"))).toBe(join(dir, "agy_acp_server.exe"))
  })
})

describe("MH-28 registry facts: 1.4.3, four supported targets", () => {
  test("registry pins the verified commit/tag and measured archive+member digests", () => {
    expect(ANTIGRAVITY_REGISTRY.version).toBe("1.4.3")
    expect(ANTIGRAVITY_REGISTRY.witness).toBe("8770ebd64bc41c175e5eeca90270ca9fa2dc14c0")
    const darwin = antigravityPlatform("darwin", "arm64")
    expect(darwin?.archive).toBe(OFFICIAL_DARWIN_ARM64.archive)
    expect(darwin?.sha256).toBe(OFFICIAL_DARWIN_ARM64.archiveSha256)
    expect(darwin?.members).toEqual([
      { name: "agy_acp_server.par", sha256: OFFICIAL_DARWIN_ARM64.binarySha256 },
      { name: "localharness_external", sha256: OFFICIAL_DARWIN_ARM64.companionSha256 },
    ])
    const winArm = antigravityPlatform("win32", "arm64")
    expect(winArm?.cmd).toBe("./agy_acp_server.exe")
    // Simulated ARM64 keeps the receipt fact: x64 server + ARM64 helper —
    // never a same-architecture inference.
    expect(winArm?.members).toEqual([
      { name: "agy_acp_server.exe", sha256: "4757a4459044010bfdd4748fac463ad4185369a4d3bd60757492c610406adf6c" },
      { name: "localharness_external.exe", sha256: "3d18dc3b5235f35df07bc5847cbc6238bf1b28901f6129947b9f86094aad8386" },
    ])
    expect(antigravityPlatform("win32", "x64")?.members?.map((m) => m.name)).toEqual([
      "agy_acp_server.exe",
      "localharness_external.exe",
    ])
    expect(antigravityPlatform("darwin", "x64")?.members?.map((m) => m.name)).toEqual([
      "agy_acp_server.par",
      "localharness_external",
    ])
    // Linux rows carry verified 1.5.2 archive-level digests (no per-member digests).
    expect(antigravityPlatform("linux", "x64")).not.toHaveProperty("members")
    expect(antigravityPlatform("linux", "x64")).toMatchObject({
      version: "1.5.2",
      sha256: "99dd8612450805011619d7b8447ce374c289e00549d8557f36790e1dd6256852",
      verificationLevel: "archive",
    })
    expect(antigravityPlatform("linux", "arm64")).toMatchObject({
      version: "1.5.2",
      sha256: "e729e05ef54ef0763e48900032466b47fa7c9939cde257f93ba49410ab577acb",
      verificationLevel: "archive",
    })
  })

  test("managed install destination stays XDG-shaped and binary name follows the target", () => {
    const ctx = resolveCrossOsEnv({ platform: "win32", arch: "arm64", env: { USERPROFILE: "C:\\u" } })
    expect(resolveSupportedTarget(ctx.platform, ctx.arch)).toBe("win32-arm64")
    expect(antigravityManagedRoot({ USERPROFILE: "C:\\u" }, "win32")).toContain("1.4.3")
    const winManaged = antigravityProfile.launch.managedInstallFor?.({ USERPROFILE: "C:\\u" }, antigravityProfile.launch.managedInstall, ctx)
    expect(winManaged).toContain("antigravity-acp")
    expect(winManaged?.endsWith("agy_acp_server.exe")).toBe(true)
    const darwinCtx = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: "/u", env: { HOME: "/u" } })
    const darwinManaged = antigravityProfile.launch.managedInstallFor?.({ HOME: "/u" }, antigravityProfile.launch.managedInstall, darwinCtx)
    expect(darwinManaged).toContain("antigravity-acp")
    expect(darwinManaged?.endsWith("agy_acp_server.par")).toBe(true)
    if (antigravityPlatform()?.members !== undefined) {
      expect(antigravityProfile.launch.managedInstall).toContain("antigravity-acp")
      const name = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par"
      expect(antigravityProfile.launch.managedInstall?.endsWith(name)).toBe(true)
    } else {
      expect(antigravityProfile.launch.managedInstall).toBeUndefined()
    }
  })
})

describe("MH-28 artifact identity at launch", () => {
  const binary = (dir: string, name: string, contents?: string) => {
    const file = join(dir, name)
    writeFileSync(file, contents ?? `#!${process.execPath}\n`)
    chmodSync(file, 0o755)
    return file
  }

  test("readArtifactIdentity pins realpath + sha256 + dependencies; metadata-validated refresh", () => {
    const dir = scratch("mh28-identity-")
    const file = binary(dir, "cache")
    const helper = binary(dir, "helper")
    const alias = join(dir, "alias")
    symlinkSync(file, alias)
    const first = readArtifactIdentity(alias, [helper])
    expect(first.realpath).toBe(realpathSync(file))
    for (let i = 0; i < 30; i++) expect(readArtifactIdentity(alias, [helper])).toEqual(first)
    const before = statSync(file)
    writeFileSync(file, readFileSync(file, "utf8") + "\n// mutated\n")
    utimesSync(file, before.atime, before.mtime) // mtime restore must not hide the write
    const changed = readArtifactIdentity(alias, [helper])
    expect(changed.sha256).not.toBe(first.sha256)
    const replacement = binary(dir, "replacement")
    renameSync(replacement, file)
    expect(readArtifactIdentity(alias).sha256).not.toBe(changed.sha256)
    const next = binary(dir, "next-cache")
    unlinkSync(alias)
    symlinkSync(next, alias)
    expect(readArtifactIdentity(alias).realpath).toBe(realpathSync(next))
    writeFileSync(helper, "changed helper")
    expect(readArtifactIdentity(file, [helper]).dependencies[0]?.sha256).not.toBe(first.dependencies[0]?.sha256)
    unlinkSync(helper)
    expect(readArtifactIdentity(file, [helper]).dependencies[0]?.sha256).toBeNull()
  })

  test("resolveLaunch freezes the real executable path + identity; aliases cannot retarget a bound child", () => {
    const dir = scratch("mh28-launch-")
    const old = binary(dir, "old")
    const next = binary(dir, "next")
    const alias = join(dir, "current")
    symlinkSync(old, alias)
    const resolved = resolveLaunch(devinProfile.launch, { optionBin: alias }, dir, {})
    expect(resolved.outcome.kind).toBe("resolved")
    if (resolved.outcome.kind !== "resolved") throw new Error("fixture")
    // The frozen launch is the canonical real path — on hosts whose tmp
    // root is itself a symlink (macOS /var → /private/var) that is the
    // realpath, never the spelling the selector carried.
    expect(resolved.outcome.executable).toBe(realpathSync(old))
    expect(resolved.outcome.identity?.realpath).toBe(realpathSync(old))
    expect(resolved.outcome.identity?.sha256).toMatch(/^[a-f0-9]{64}$/)
    unlinkSync(alias)
    symlinkSync(next, alias)
    // A new resolution sees the new target — the frozen outcome stays bound.
    const current = resolveLaunch(devinProfile.launch, { optionBin: alias }, dir, {})
    expect(current.outcome).toMatchObject({ executable: realpathSync(next) })
    expect(resolved.outcome.executable).toBe(realpathSync(old))
  })

  test("verifyArtifactIdentity detects same-size content and dependency changes", () => {
    const dir = scratch("mh28-verify-")
    const file = binary(dir, "server")
    const helper = binary(dir, "localharness_external")
    const frozen = readArtifactIdentity(file, [helper])
    expect(verifyArtifactIdentity(frozen)).toEqual({ ok: true })
    const before = statSync(file)
    writeFileSync(file, `#!${process.execPath}\n// changed`)
    utimesSync(file, before.atime, before.mtime)
    expect(verifyArtifactIdentity(frozen).ok).toBe(false)
    writeFileSync(helper, "new helper")
    expect(verifyArtifactIdentity(frozen)).toMatchObject({ ok: false })
  })

  test("a dependency symlink retargeted to an identical-byte file refuses — canonical identity is frozen", () => {
    const dir = scratch("mh28-dep-retarget-")
    const primary = binary(dir, "server")
    const companionA = binary(dir, "companion-a", "identical companion bytes")
    const companionB = binary(dir, "companion-b", "identical companion bytes")
    const companion = join(dir, "localharness_external")
    symlinkSync(companionA, companion)
    const frozen = readArtifactIdentity(primary, [companion])
    expect(frozen.dependencies[0]).toMatchObject({
      realpath: realpathSync(companionA),
      sha256: sha("identical companion bytes"),
    })
    expect(verifyArtifactIdentity(frozen)).toEqual({ ok: true })
    unlinkSync(companion)
    symlinkSync(companionB, companion)
    expect(verifyArtifactIdentity(frozen)).toEqual({ ok: false, reason: "artifact_changed" })
  })

  test("an unavailable dependency stays a documented null miss; one that vanishes after freeze refuses", () => {
    const dir = scratch("mh28-dep-missing-")
    const primary = binary(dir, "server")
    const absent = join(dir, "absent-companion")
    const unavailable = readArtifactIdentity(primary, [absent])
    expect(unavailable.dependencies[0]).toEqual({ path: absent, realpath: null, sha256: null })
    expect(verifyArtifactIdentity(unavailable)).toEqual({ ok: true })
    const present = binary(dir, "present-companion", "helper bytes")
    const frozen = readArtifactIdentity(primary, [present])
    expect(verifyArtifactIdentity(frozen)).toEqual({ ok: true })
    unlinkSync(present)
    expect(verifyArtifactIdentity(frozen)).toEqual({ ok: false, reason: "artifact_changed" })
  })

  test("a frozen launch refuses an in-place overwrite before foreign startup", async () => {
    const dir = scratch("mh28-refuse-")
    const old = binary(dir, "old")
    const resolved = resolveLaunch(devinProfile.launch, { optionBin: old }, dir, {})
    if (resolved.outcome.kind !== "resolved") throw new Error("fixture")
    writeFileSync(old, "#!/bin/sh\nexit 73\n")
    await expect(
      spawnProfileEngine(devinProfile, old, {})({ cwd: dir, events: {}, launch: resolved.outcome }),
    ).rejects.toThrow(/artifact.*changed/i)
  })
})

describe("MH-28 P-3: managed resolution verifies measured member pins", () => {
  const MANAGED_MEMBERS: readonly ArtifactMember[] = [
    { name: "agy_acp_server.par", sha256: sha("primary-1.4.0") },
    { name: "localharness_external", sha256: sha("companion-1.4.0") },
  ]

  // A managed-selection spec fixture: the install tree under `dir` plus
  // test-owned pins — the same shape the Antigravity profile fills from
  // its registry row.
  const managedSpec = (dir: string, members: readonly ArtifactMember[] | null = MANAGED_MEMBERS): LaunchSpec => ({
    envOverride: "FIXTURE_MANAGED_ACP_BIN",
    managedInstall: join(dir, "agy_acp_server.par"),
    ...(members === null ? {} : { managedManifest: () => ({ binary: "agy_acp_server.par", members }) }),
    artifactDependencies: (executable) => [join(dirname(executable), "localharness_external")],
    argv: (bin) => [bin],
  })

  const managedTree = (dir: string, primary = "primary-1.4.0", companion: string | null = "companion-1.4.0") => {
    const bin = join(dir, "agy_acp_server.par")
    writeFileSync(bin, primary)
    chmodSync(bin, 0o755)
    if (companion !== null) writeFileSync(join(dir, "localharness_external"), companion)
    return bin
  }

  test("a managed tree matching the pins resolves with a fully measured identity", () => {
    const dir = scratch("mh28-p3-")
    managedTree(dir)
    const resolution = resolveLaunch(managedSpec(dir), {}, dir, {})
    expect(resolution.outcome.kind).toBe("resolved")
    if (resolution.outcome.kind !== "resolved") throw new Error("fixture")
    expect(resolution.outcome.identity?.sha256).toBe(sha("primary-1.4.0"))
    expect(resolution.outcome.identity?.dependencies).toEqual([
      expect.objectContaining({ sha256: sha("companion-1.4.0") }),
    ])
  })

  test("a corrupt managed primary refuses resolution instead of freezing unmeasured bytes", () => {
    const dir = scratch("mh28-p3-")
    managedTree(dir, "tampered-primary")
    const resolution = resolveLaunch(managedSpec(dir), {}, dir, {})
    expect(resolution.outcome).toMatchObject({ kind: "failed", reason: "integrity" })
    // The doctor-visible provenance reports no resolvable binary either.
    expect(resolveAcpBinary(managedSpec(dir), {}, dir, {}).path).toBeNull()
  })

  test("a missing managed companion refuses resolution — never a nullable identity", () => {
    const dir = scratch("mh28-p3-")
    managedTree(dir, "primary-1.4.0", null)
    const resolution = resolveLaunch(managedSpec(dir), {}, dir, {})
    expect(resolution.outcome).toMatchObject({ kind: "failed", reason: "integrity" })
  })

  test("an altered managed companion refuses resolution", () => {
    const dir = scratch("mh28-p3-")
    managedTree(dir, "primary-1.4.0", "companion-2.0.0-tampered")
    const resolution = resolveLaunch(managedSpec(dir), {}, dir, {})
    expect(resolution.outcome).toMatchObject({ kind: "failed", reason: "integrity" })
  })

  test("a managed selection without measured pins is unverifiable and refuses", () => {
    const dir = scratch("mh28-p3-")
    managedTree(dir)
    const resolution = resolveLaunch(managedSpec(dir, null), {}, dir, {})
    expect(resolution.outcome).toMatchObject({ kind: "failed", reason: "integrity" })
  })

  test("explicit unmanaged selections keep their own semantics — pins never gate an override", () => {
    const dir = scratch("mh28-p3-")
    managedTree(dir, "tampered-primary")
    const explicit = join(dir, "user-built-server")
    writeFileSync(explicit, "#!/bin/sh\n")
    chmodSync(explicit, 0o755)
    const resolution = resolveLaunch(managedSpec(dir), { optionBin: explicit }, dir, {})
    expect(resolution.outcome.kind).toBe("resolved")
    if (resolution.outcome.kind !== "resolved") throw new Error("fixture")
    expect(resolution.outcome.executable).toBe(realpathSync(explicit))
    expect(resolution.outcome.identity?.sha256).not.toBe(MANAGED_MEMBERS[0]!.sha256)
  })

  test("ACP-V2-78: verifyManagedSelection keeps legacy 1.4.3 .par read-only launch alongside sealed ExtractAndSealReceipt trees and checks verifyArtifactIdentity", () => {
    const dir = scratch("acp78-dual-")
    const legacyDir = join(dir, "legacy-par")
    mkdirSync(legacyDir, { recursive: true })
    managedTree(legacyDir)

    const hostCtx = resolveCrossOsEnv()
    const hostKey = platformKeyForHost(hostCtx.platform, hostCtx.arch)
    if (hostKey === undefined) throw new Error("expected supported test host")
    const isWin = isWindowsPlatform(hostCtx.platform)
    const cmdRelPath = isWin ? "./cli_windows_x64.exe" : "./antigravity"
    const binBytes = isWin ? new Uint8Array([0x4d, 0x5a, 0x90, 0x00]) : enc("#!/bin/sh\necho sealed\n")
    const buildMiniTarGz = (name: string, bytes: Uint8Array): Uint8Array => {
      const header = new Uint8Array(512)
      header.set(Buffer.from(name, "utf8"), 0)
      header.set(Buffer.from("0000755\0", "utf8"), 100)
      header.set(Buffer.from("0000000\0", "utf8"), 108)
      header.set(Buffer.from("0000000\0", "utf8"), 116)
      header.set(Buffer.from(`${bytes.length.toString(8).padStart(11, "0")}\0`, "utf8"), 124)
      header.set(Buffer.from("00000000000\0", "utf8"), 136)
      header.fill(0x20, 148, 156)
      header[156] = "0".charCodeAt(0)
      header.set(Buffer.from("ustar\x0000", "utf8"), 257)
      let sum = 0
      for (let i = 0; i < 512; i += 1) sum += header[i]!
      header.set(Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "utf8"), 148)
      const body = new Uint8Array(Math.ceil(bytes.length / 512) * 512)
      body.set(bytes, 0)
      return new Uint8Array(gzipSync(Buffer.concat([header, body, new Uint8Array(1024)])))
    }
    const payload = isWin ? binBytes : buildMiniTarGz(cmdRelPath, binBytes)
    const pinnedSha = computeBytesSha256(payload)
    const snapshot = validatePinnedRegistrySnapshot({
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      agentId: "antigravity-acp",
      version: "1.6.2",
      targets: {
        [hostKey]: {
          url: `https://example.test/${hostKey}`,
          cmdRelPath,
          args: ["acp", "--process-per-session"],
          sha256: pinnedSha,
        },
      },
    })

    // Legacy 1.4.3 .par tree without a seal receipt still launches read-only even when snapshot is wired.
    const legacySpec: LaunchSpec = {
      ...managedSpec(legacyDir),
      managedRegistrySnapshot: snapshot,
    }
    const legacyResolved = resolveLaunch(legacySpec, {}, dir, {})
    expect(legacyResolved.outcome.kind).toBe("resolved")
    if (legacyResolved.outcome.kind !== "resolved") throw new Error("expected legacy .par resolution")
    expect(legacyResolved.outcome.identity?.sha256).toBe(sha("primary-1.4.0"))

    // Sealed tree with matching ExtractAndSealReceipt resolves and passes verifyArtifactIdentity.
    const sealedDir = join(dir, "sealed-162")
    const sealed = isWin
      ? extractAndSealRawBinary(payload, {
          targetDir: sealedDir,
          registrySnapshotRef: snapshot.registrySnapshotRef,
          target: hostKey,
          cmdRelPath,
          expectedArchiveSha256: pinnedSha,
        })
      : extractAndSealTarGz(payload, {
          targetDir: sealedDir,
          registrySnapshotRef: snapshot.registrySnapshotRef,
          target: hostKey,
          cmdRelPath,
          expectedArchiveSha256: pinnedSha,
        })
    const sealedSpec: LaunchSpec = {
      envOverride: "FIXTURE_SEALED_ACP_BIN",
      managedInstall: sealed.cmdPath,
      managedRegistrySnapshot: snapshot,
      managedManifest: () => ({ binary: "agy_acp_server.par", members: MANAGED_MEMBERS }),
      argv: (bin) => [bin, "acp", "--process-per-session"],
    }
    const sealedResolved = resolveLaunch(sealedSpec, {}, dir, {})
    expect(sealedResolved.outcome.kind).toBe("resolved")
    if (sealedResolved.outcome.kind !== "resolved") throw new Error("expected sealed resolution")
    expect(sealedResolved.outcome.identity?.sha256).toBe(computeBytesSha256(binBytes))
    expect(verifyArtifactIdentity(sealedResolved.outcome.identity!)).toEqual({ ok: true })

    // Corrupting the receipt on a legacy .par directory fails closed rather than silently bypassing the receipt.
    writeFileSync(join(legacyDir, EXTRACT_SEAL_RECEIPT_FILENAME), "{corrupt")
    expect(resolveLaunch(legacySpec, {}, dir, {}).outcome).toMatchObject({
      kind: "failed",
      reason: "integrity",
    })
  })
})
