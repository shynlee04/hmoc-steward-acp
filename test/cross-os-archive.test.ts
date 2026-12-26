import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import {
  platformKeyForHost,
  validatePinnedRegistrySnapshot,
  type PinnedRegistryAgentSnapshot,
  type RegistryBinaryTarget,
} from "../src/core/acp-registry-manifest"
import {
  EXTRACT_SEAL_RECEIPT_FILENAME,
  extractAndSealRawBinary,
  extractAndSealTarGz,
  hasStageDirSegment,
  verifyExtractAndSealReceipt,
  type ExtractSealIo,
} from "../src/cross-os-extract-seal.mjs"
import { computeBytesSha256, readArtifactIdentity, resolveCrossOsEnv, type PlatformIo } from "../src/cross-os-platform"
import { ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT, ANTIGRAVITY_REGISTRY } from "../src/harnesses/antigravity/artifacts"

const enc = (text: string): Uint8Array => new TextEncoder().encode(text)

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
const scratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

interface TarFixtureEntry {
  readonly name: string
  readonly prefix?: string
  readonly magic?: string
  readonly rawOffset345?: string
  readonly typeflag?: string
  readonly mode?: number
  readonly content?: Uint8Array
  readonly linkname?: string
}

const buildTar = (entries: readonly TarFixtureEntry[], opts?: { readonly omitEof?: boolean }): Uint8Array => {
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    const header = new Uint8Array(512)
    const writeAscii = (offset: number, maxLen: number, text: string): void => {
      const bytes = Buffer.from(text, "utf8")
      header.set(bytes.subarray(0, maxLen), offset)
    }
    const content = entry.content ?? new Uint8Array(0)
    writeAscii(0, 100, entry.name)
    const mode = entry.mode ?? (entry.typeflag === "5" ? 0o755 : 0o755)
    writeAscii(100, 8, `${mode.toString(8).padStart(7, "0")}\0`)
    writeAscii(108, 8, "0000000\0")
    writeAscii(116, 8, "0000000\0")
    writeAscii(124, 12, `${content.length.toString(8).padStart(11, "0")}\0`)
    writeAscii(136, 12, "00000000000\0")
    header.fill(0x20, 148, 156)
    const typeflag = entry.typeflag ?? "0"
    header[156] = typeflag.charCodeAt(0)
    if (entry.linkname !== undefined) writeAscii(157, 100, entry.linkname)
    writeAscii(257, 6, entry.magic ?? "ustar\0")
    writeAscii(263, 2, "00")
    if (entry.rawOffset345 !== undefined) writeAscii(345, 155, entry.rawOffset345)
    else if (entry.prefix !== undefined) writeAscii(345, 155, entry.prefix)
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]!
    writeAscii(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `)
    blocks.push(header)
    if (content.length > 0) {
      const paddedLen = Math.ceil(content.length / 512) * 512
      const dataBlock = new Uint8Array(paddedLen)
      dataBlock.set(content, 0)
      blocks.push(dataBlock)
    }
  }
  if (opts?.omitEof !== true) blocks.push(new Uint8Array(1024))
  return Buffer.concat(blocks)
}

const buildTarGz = (entries: readonly TarFixtureEntry[]): Uint8Array =>
  new Uint8Array(gzipSync(buildTar(entries)))

const stageResidueIn = (parentDir: string): string[] =>
  readdirSync(parentDir).filter((name) => name.startsWith(".stage-"))

const EXPECTED_ANTIGRAVITY_162_TARGETS = [
  {
    key: "darwin-aarch64",
    format: "tar.gz",
    cmdRelPath: "./antigravity",
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-arm/cli_mac_arm64.tar.gz",
    sha256: "4efcdc73c64d8b4021f0eab2b448da902fad8d7398c632fc32de66964e82e59a",
  },
  {
    key: "darwin-x86_64",
    format: "tar.gz",
    cmdRelPath: "./antigravity",
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-x64/cli_mac_x64.tar.gz",
    sha256: "a721cb3281d1e503a5e176f2ad6747f163e4a9c89b2293fcc5b2105f1967c2e3",
  },
  {
    key: "linux-x86_64",
    format: "tar.gz",
    cmdRelPath: "./antigravity",
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/linux-x64/cli_linux_x64.tar.gz",
    sha256: "5d27b2b25f8a142815bf412d9a0bbde5e0cba4839f04616e6032f142b190736a",
  },
  {
    key: "linux-aarch64",
    format: "tar.gz",
    cmdRelPath: "./antigravity",
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/linux-arm/cli_linux_arm64.tar.gz",
    sha256: "857296f25ea145a2f435690a67bb9b5ffabcf1d6d9841be3d03a3a0cd0b25a69",
  },
  {
    key: "windows-x86_64",
    format: "raw-binary",
    cmdRelPath: "./cli_windows_x64.exe",
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/windows-x64/cli_windows_x64.exe",
    sha256: "3f01a04dff7563f0d88090016de55a3efcbc30fce91b129b0e74565474eb1054",
  },
  {
    key: "windows-aarch64",
    format: "raw-binary",
    cmdRelPath: "./cli_windows_arm64.exe",
    url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/windows-arm/cli_windows_arm64.exe",
    sha256: "ca742caff430143c711c7d8742351ec5a40683a6160f6b9649d47fb36ccc8e3e",
  },
] as const satisfies ReadonlyArray<{
  readonly key: RegistryBinaryTarget
  readonly format: "tar.gz" | "raw-binary"
  readonly url: string
  readonly cmdRelPath: string
  readonly sha256: string
}>

describe("ACP-V2-78 Slice 1: neutral acp-registry manifest schema and pinned Antigravity snapshot", () => {
  test("platformKeyForHost maps the 6 supported host OS/arch pairs and fails closed on unknown hosts", () => {
    expect(platformKeyForHost("darwin", "arm64")).toBe("darwin-aarch64")
    expect(platformKeyForHost("darwin", "x64")).toBe("darwin-x86_64")
    expect(platformKeyForHost("linux", "arm64")).toBe("linux-aarch64")
    expect(platformKeyForHost("linux", "x64")).toBe("linux-x86_64")
    expect(platformKeyForHost("win32", "arm64")).toBe("windows-aarch64")
    expect(platformKeyForHost("win32", "x64")).toBe("windows-x86_64")

    for (const [platform, arch] of [
      ["freebsd", "x64"],
      ["darwin", "ia32"],
      ["linux", "riscv64"],
      ["win32", "ia32"],
      ["windows", "x64"],
      ["", "x64"],
    ] as const) {
      expect(platformKeyForHost(platform, arch)).toBeUndefined()
    }
  })

  test("ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT pins all 6 exact verified 1.6.2 targets while preserving 1.4.3 ANTIGRAVITY_REGISTRY", () => {
    expect(ANTIGRAVITY_REGISTRY.version).toBe("1.4.3")
    expect(ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef).toBe("acp-registry@v2026.12.25-d934b25")
    expect(ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.agentId).toBe("antigravity-acp")
    expect(ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.version).toBe("1.6.2")
    expect(Object.keys(ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.targets).sort()).toEqual(
      EXPECTED_ANTIGRAVITY_162_TARGETS.map((entry) => entry.key).sort(),
    )
    for (const expected of EXPECTED_ANTIGRAVITY_162_TARGETS) {
      expect(ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.targets[expected.key]).toEqual({
        url: expected.url,
        cmdRelPath: expected.cmdRelPath,
        args: ["acp", "--process-per-session"],
        sha256: expected.sha256,
      })
    }
    expect(validatePinnedRegistrySnapshot(ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT)).toEqual(
      ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT,
    )
  })

  test("validatePinnedRegistrySnapshot accepts canonical 8-key targets including linux-*-musl and fails closed on missing/malformed sha256, invalid cmdRelPath, or unsupported keys", () => {
    const muslSnapshot: PinnedRegistryAgentSnapshot = validatePinnedRegistrySnapshot({
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      agentId: "sample-agent",
      version: "1.0.0",
      targets: {
        "linux-x86_64-musl": {
          url: "https://example.test/releases/agent-musl-x64.tar.gz",
          cmdRelPath: "./bin/agent",
          args: ["acp"],
          sha256: "a".repeat(64),
        },
        "linux-aarch64-musl": {
          url: "https://example.test/releases/agent-musl-arm64.tar.gz",
          cmdRelPath: "./bin/agent",
          args: ["acp"],
          sha256: "b".repeat(64),
        },
      },
    })
    expect(Object.keys(muslSnapshot.targets).sort()).toEqual(["linux-aarch64-musl", "linux-x86_64-musl"])

    const validBase = {
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      agentId: "sample-agent",
      version: "1.0.0",
      targets: {
        "darwin-aarch64": {
          url: "https://example.test/agent.tar.gz",
          cmdRelPath: "./agent",
          args: ["acp"],
          sha256: "0123456789abcdef".repeat(4),
        },
      },
    }

    const invalidCases: ReadonlyArray<{ readonly label: string; readonly input: unknown }> = [
      { label: "missing sha256", input: { ...validBase, targets: { "darwin-aarch64": { url: "https://example.test/a.tar.gz", cmdRelPath: "./agent", args: [] } } } },
      { label: "uppercase sha256", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], sha256: "A".repeat(64) } } } },
      { label: "short sha256", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], sha256: "a".repeat(63) } } } },
      { label: "non-hex sha256", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], sha256: "g".repeat(64) } } } },
      { label: "traversal cmdRelPath", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], cmdRelPath: "../agent" } } } },
      { label: "nested traversal cmdRelPath", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], cmdRelPath: "./bin/../agent" } } } },
      { label: "absolute cmdRelPath", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], cmdRelPath: "/usr/bin/agent" } } } },
      { label: "backslash cmdRelPath", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], cmdRelPath: ".\\agent.exe" } } } },
      { label: "empty cmdRelPath", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], cmdRelPath: "./" } } } },
      { label: "unsupported target key", input: { ...validBase, targets: { "freebsd-x86_64": validBase.targets["darwin-aarch64"] } } },
      { label: "empty targets", input: { ...validBase, targets: {} } },
      { label: "http non-https url", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], url: "http://example.test/agent.tar.gz" } } } },
      { label: "credentialed url", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], url: "https://user:pass@example.test/agent.tar.gz" } } } },
      { label: "unknown target property", input: { ...validBase, targets: { "darwin-aarch64": { ...validBase.targets["darwin-aarch64"], extra: true } } } },
    ]
    for (const item of invalidCases) {
      expect(() => validatePinnedRegistrySnapshot(item.input), item.label).toThrow()
    }
  })
})

describe("ACP-V2-78 Slice 2: same-buffer full-tree atomic Extract-and-Seal across all 6 targets and 14 CS-SEC-03 negative controls", () => {
  test("positive: stage-seal-rename and full-tree verify succeed for all 6 pinned targets (4 .tar.gz + 2 raw .exe)", () => {
    const root = scratch("acp78-6targets-")
    for (const spec of EXPECTED_ANTIGRAVITY_162_TARGETS) {
      const targetDir = join(root, spec.key)
      if (spec.format === "tar.gz") {
        const binBytes = enc(`#!/bin/sh\necho ${spec.key}\n`)
        const companionBytes = enc(`companion-lib-${spec.key}`)
        const nfdName = "lib/cafe\u0301.txt"
        const nfcName = "lib/caf\u00e9.txt"
        const archive = buildTarGz([
          { name: "./", typeflag: "5" },
          { name: spec.cmdRelPath, content: binBytes, mode: 0o755 },
          { name: "lib/", typeflag: "5", mode: 0o755 },
          { name: nfdName, content: companionBytes, mode: 0o644 },
        ])
        const archiveSha256 = computeBytesSha256(archive)
        const result = extractAndSealTarGz(archive, {
          targetDir,
          registrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
          target: spec.key,
          cmdRelPath: spec.cmdRelPath,
          expectedArchiveSha256: archiveSha256,
          sealedAt: "2026-12-26T00:00:00.000Z",
        })
        expect(stageResidueIn(root)).toEqual([])
        expect(result.receipt).toEqual({
          schemaVersion: 1,
          registrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
          target: spec.key,
          cmdRelPath: "antigravity",
          archiveSha256,
          sealedAt: "2026-12-26T00:00:00.000Z",
          files: {
            antigravity: computeBytesSha256(binBytes),
            [nfcName]: computeBytesSha256(companionBytes),
          },
        })
        expect(Object.hasOwn(result.receipt.files, EXTRACT_SEAL_RECEIPT_FILENAME)).toBe(false)
        const verified = verifyExtractAndSealReceipt(targetDir, {
          expectedArchiveSha256: archiveSha256,
          expectedCmdRelPath: spec.cmdRelPath,
          expectedTarget: spec.key,
          expectedRegistrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
        })
        expect(verified.ok, spec.key).toBe(true)
        if (verified.ok) {
          expect(verified.cmdSha256).toBe(computeBytesSha256(binBytes))
          expect(verified.verifiedFiles).toEqual(["antigravity", nfcName].sort())
        }
        // Idempotent re-run against an identically sealed tree succeeds cleanly.
        const second = extractAndSealTarGz(archive, {
          targetDir,
          registrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
          target: spec.key,
          cmdRelPath: spec.cmdRelPath,
          expectedArchiveSha256: archiveSha256,
        })
        expect(second.receipt.archiveSha256).toBe(archiveSha256)
      } else {
        const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, ...enc(spec.key)])
        const binarySha256 = computeBytesSha256(exeBytes)
        const expectedRel = spec.cmdRelPath.slice(2)
        const result = extractAndSealRawBinary(exeBytes, {
          targetDir,
          registrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
          target: spec.key,
          cmdRelPath: spec.cmdRelPath,
          expectedArchiveSha256: binarySha256,
          sealedAt: "2026-12-26T00:00:00.000Z",
        })
        expect(stageResidueIn(root)).toEqual([])
        expect(result.receipt).toEqual({
          schemaVersion: 1,
          registrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
          target: spec.key,
          cmdRelPath: expectedRel,
          archiveSha256: binarySha256,
          sealedAt: "2026-12-26T00:00:00.000Z",
          files: {
            [expectedRel]: binarySha256,
          },
        })
        const verified = verifyExtractAndSealReceipt(targetDir, {
          expectedArchiveSha256: binarySha256,
          expectedCmdRelPath: spec.cmdRelPath,
          expectedTarget: spec.key,
          expectedRegistrySnapshotRef: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.registrySnapshotRef,
        })
        expect(verified.ok, spec.key).toBe(true)
        if (verified.ok) {
          expect(verified.cmdSha256).toBe(binarySha256)
        }
      }
    }
  })

  test("negative controls 1-7: archive SHA-256 tamper, symlink, hardlink, device/FIFO, .. traversal, duplicate entry, and decompression/file-count bombs fail closed with zero .stage-* residue", () => {
    const root = scratch("acp78-neg-1-7-")
    const baseOpts = (name: string, expectedArchiveSha256: string) => ({
      targetDir: join(root, name),
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "linux-x86_64" as const,
      cmdRelPath: "./antigravity",
      expectedArchiveSha256,
    })

    // (1) Same-buffer Level-1 archive SHA-256 tamper (both .tar.gz and raw .exe)
    const goodTar = buildTarGz([{ name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 }])
    expect(() =>
      extractAndSealTarGz(goodTar, baseOpts("nc1-tar", ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.targets["linux-x86_64"]!.sha256)),
    ).toThrow(/digest/i)
    expect(existsSync(join(root, "nc1-tar"))).toBe(false)
    expect(stageResidueIn(root)).toEqual([])

    const goodExe = new Uint8Array([0x4d, 0x5a, 0x01, 0x02])
    expect(() =>
      extractAndSealRawBinary(goodExe, {
        targetDir: join(root, "nc1-exe"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "windows-x86_64",
        cmdRelPath: "./cli_windows_x64.exe",
        expectedArchiveSha256: ANTIGRAVITY_PINNED_REGISTRY_SNAPSHOT.targets["windows-x86_64"]!.sha256,
      }),
    ).toThrow(/digest/i)
    expect(existsSync(join(root, "nc1-exe"))).toBe(false)
    expect(stageResidueIn(root)).toEqual([])

    // (2) Symlink (typeflag "2")
    const symlinkTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: "evil-link", typeflag: "2", linkname: "/etc/passwd" },
    ])
    expect(() =>
      extractAndSealTarGz(symlinkTar, baseOpts("nc2-symlink", computeBytesSha256(symlinkTar))),
    ).toThrow(/symlink/i)
    expect(existsSync(join(root, "nc2-symlink"))).toBe(false)
    expect(stageResidueIn(root)).toEqual([])

    // (3) Hardlink (typeflag "1")
    const hardlinkTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: "evil-hard", typeflag: "1", linkname: "antigravity" },
    ])
    expect(() =>
      extractAndSealTarGz(hardlinkTar, baseOpts("nc3-hardlink", computeBytesSha256(hardlinkTar))),
    ).toThrow(/hardlink/i)
    expect(existsSync(join(root, "nc3-hardlink"))).toBe(false)
    expect(stageResidueIn(root)).toEqual([])

    // (4) Device / FIFO (typeflag "3", "4", "6")
    for (const flag of ["3", "4", "6"] as const) {
      const devTar = buildTarGz([
        { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
        { name: `dev-${flag}`, typeflag: flag },
      ])
      expect(() =>
        extractAndSealTarGz(devTar, baseOpts(`nc4-dev-${flag}`, computeBytesSha256(devTar))),
      ).toThrow(/device|fifo/i)
      expect(existsSync(join(root, `nc4-dev-${flag}`))).toBe(false)
    }
    expect(stageResidueIn(root)).toEqual([])

    // (5) .. traversal (both raw and PAX override)
    const traversalTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: "../escape.sh", content: enc("pwn"), mode: 0o755 },
    ])
    expect(() =>
      extractAndSealTarGz(traversalTar, baseOpts("nc5-traversal", computeBytesSha256(traversalTar))),
    ).toThrow(/traversal|unsafe/i)
    const paxTraversalTar = buildTarGz([
      { name: "pax", typeflag: "x", content: Buffer.from("19 path=../escape2\n", "utf8") },
      { name: "harmless", content: enc("pwn"), mode: 0o644 },
    ])
    expect(() =>
      extractAndSealTarGz(paxTraversalTar, baseOpts("nc5-pax", computeBytesSha256(paxTraversalTar))),
    ).toThrow(/traversal|unsafe/i)
    const globalPaxTar = buildTarGz([
      { name: "gpax", typeflag: "g", content: Buffer.from("20 path=antigravity\n", "utf8") },
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
    ])
    expect(() =>
      extractAndSealTarGz(globalPaxTar, baseOpts("nc5-gpax", computeBytesSha256(globalPaxTar))),
    ).toThrow(/global PAX|unsupported/i)
    expect(stageResidueIn(root)).toEqual([])

    // (6) Duplicate entry (exact and NFC/NFD collision)
    const dupTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: "antigravity", content: enc("#!/bin/sh\nevil\n"), mode: 0o755 },
    ])
    expect(() =>
      extractAndSealTarGz(dupTar, baseOpts("nc6-dup", computeBytesSha256(dupTar))),
    ).toThrow(/duplicate/i)
    const nfcDupTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: "cafe\u0301.txt", content: enc("one"), mode: 0o644 },
      { name: "caf\u00e9.txt", content: enc("two"), mode: 0o644 },
    ])
    expect(() =>
      extractAndSealTarGz(nfcDupTar, baseOpts("nc6-nfc-dup", computeBytesSha256(nfcDupTar))),
    ).toThrow(/duplicate/i)
    expect(stageResidueIn(root)).toEqual([])

    // (7) Decompression bomb & file-count bomb
    const bomb = new Uint8Array(gzipSync(new Uint8Array(256 * 1024)))
    expect(() =>
      extractAndSealTarGz(bomb, {
        ...baseOpts("nc7-decomp", computeBytesSha256(bomb)),
        maxDecompressedBytes: 16 * 1024,
      }),
    ).toThrow(/bound|exceeds|decompression/i)

    const manyFilesTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: "a.txt", content: enc("1"), mode: 0o644 },
      { name: "b.txt", content: enc("2"), mode: 0o644 },
      { name: "c.txt", content: enc("3"), mode: 0o644 },
    ])
    expect(() =>
      extractAndSealTarGz(manyFilesTar, {
        ...baseOpts("nc7-count", computeBytesSha256(manyFilesTar)),
        maxFileCount: 3,
      }),
    ).toThrow(/file count|bound|exceeds/i)
    expect(stageResidueIn(root)).toEqual([])
  })

  test("negative controls 8-14: unsealed .stage-* dir, added/missing/tampered files, cmdRelPath missing/non-exec, realpath drift, malformed sha256, and unowned overwrite refusal with .stage-* cleanup", () => {
    const root = scratch("acp78-neg-8-14-")
    const makeSealed = (name: string) => {
      const binBytes = enc("#!/bin/sh\necho sealed\n")
      const helperBytes = enc("helper-bytes")
      const archive = buildTarGz([
        { name: "./antigravity", content: binBytes, mode: 0o755 },
        { name: "lib/helper.dat", content: helperBytes, mode: 0o644 },
      ])
      const archiveSha256 = computeBytesSha256(archive)
      const targetDir = join(root, name)
      const result = extractAndSealTarGz(archive, {
        targetDir,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: archiveSha256,
      })
      return { targetDir, archive, archiveSha256, result }
    }

    // (8) Unsealed .stage-* dir (refused directly, and refused when nested inside sealed dir)
    const stageTarget = join(root, ".stage-999-unsealed")
    mkdirSync(stageTarget, { recursive: true })
    writeFileSync(join(stageTarget, "antigravity"), "#!/bin/sh\n", { mode: 0o755 })
    const nc8Direct = verifyExtractAndSealReceipt(stageTarget, {
      expectedArchiveSha256: "a".repeat(64),
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc8Direct.ok).toBe(false)
    if (!nc8Direct.ok) expect(nc8Direct.reason).toBe("unsealed_stage")

    const sealed8 = makeSealed("nc8-nested")
    mkdirSync(join(sealed8.targetDir, ".stage-123-stray"), { recursive: true })
    const nc8Nested = verifyExtractAndSealReceipt(sealed8.targetDir, {
      expectedArchiveSha256: sealed8.archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc8Nested.ok).toBe(false)
    if (!nc8Nested.ok) expect(nc8Nested.reason).toBe("unsealed_stage")

    // (9) Added unexpected file
    const sealed9 = makeSealed("nc9-added")
    writeFileSync(join(sealed9.targetDir, "lib", "injected.so"), "evil")
    const nc9 = verifyExtractAndSealReceipt(sealed9.targetDir, {
      expectedArchiveSha256: sealed9.archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc9.ok).toBe(false)
    if (!nc9.ok) expect(nc9.reason).toBe("unexpected_file")

    // (10) Missing sealed file and missing receipt
    const sealed10 = makeSealed("nc10-missing")
    unlinkSync(join(sealed10.targetDir, "lib", "helper.dat"))
    const nc10File = verifyExtractAndSealReceipt(sealed10.targetDir, {
      expectedArchiveSha256: sealed10.archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc10File.ok).toBe(false)
    if (!nc10File.ok) expect(nc10File.reason).toBe("missing_file")

    const sealed10Receipt = makeSealed("nc10-missing-receipt")
    unlinkSync(sealed10Receipt.result.receiptPath)
    const nc10Receipt = verifyExtractAndSealReceipt(sealed10Receipt.targetDir, {
      expectedArchiveSha256: sealed10Receipt.archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc10Receipt.ok).toBe(false)
    if (!nc10Receipt.ok) expect(nc10Receipt.reason).toBe("missing_receipt")

    // (11) Tampered file bytes (including same-size mtime-restored write)
    const sealed11 = makeSealed("nc11-tampered")
    const helperPath = join(sealed11.targetDir, "lib", "helper.dat")
    const beforeStat = statSync(helperPath)
    writeFileSync(helperPath, "HELPER-BYTES")
    utimesSync(helperPath, beforeStat.atime, beforeStat.mtime)
    const nc11 = verifyExtractAndSealReceipt(sealed11.targetDir, {
      expectedArchiveSha256: sealed11.archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc11.ok).toBe(false)
    if (!nc11.ok) expect(nc11.reason).toBe("digest_mismatch")

    // (12) cmdRelPath missing or non-executable (during extraction AND post-seal verify)
    const missingCmdTar = buildTarGz([{ name: "other-bin", content: enc("#!/bin/sh\n"), mode: 0o755 }])
    expect(() =>
      extractAndSealTarGz(missingCmdTar, {
        targetDir: join(root, "nc12-missing-cmd"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "linux-x86_64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(missingCmdTar),
      }),
    ).toThrow(/cmdRelPath|missing/i)
    expect(existsSync(join(root, "nc12-missing-cmd"))).toBe(false)

    const nonExecTar = buildTarGz([{ name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o644 }])
    expect(() =>
      extractAndSealTarGz(nonExecTar, {
        targetDir: join(root, "nc12-non-exec"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "linux-x86_64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(nonExecTar),
      }),
    ).toThrow(/executable/i)
    expect(existsSync(join(root, "nc12-non-exec"))).toBe(false)

    const nonExecWinBytes = new Uint8Array([0x4d, 0x5a, 0x00, 0x01])
    expect(() =>
      extractAndSealRawBinary(nonExecWinBytes, {
        targetDir: join(root, "nc12-win-non-exec"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "windows-x86_64",
        cmdRelPath: "./not-runnable.txt",
        expectedArchiveSha256: computeBytesSha256(nonExecWinBytes),
      }),
    ).toThrow(/executable/i)

    const sealed12 = makeSealed("nc12-chmod-after")
    chmodSync(sealed12.result.cmdPath, 0o644)
    const nc12Verify = verifyExtractAndSealReceipt(sealed12.targetDir, {
      expectedArchiveSha256: sealed12.archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc12Verify.ok).toBe(false)
    if (!nc12Verify.ok) expect(nc12Verify.reason).toBe("not_executable")

    // (13) Realpath drift + malformed/missing 64-hex sha256
    const sealed13 = makeSealed("nc13-real")
    const symlinkedInstall = join(root, "nc13-symlink-dir")
    symlinkSync(sealed13.targetDir, symlinkedInstall)
    const nc13DirSymlink = verifyExtractAndSealReceipt(symlinkedInstall, {
      expectedArchiveSha256: sealed13.archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc13DirSymlink.ok).toBe(false)
    if (!nc13DirSymlink.ok) expect(nc13DirSymlink.reason).toBe("realpath_drift")

    const nc13RootDrift = verifyExtractAndSealReceipt(sealed13.targetDir, {
      expectedArchiveSha256: sealed13.archiveSha256,
      expectedCmdRelPath: "./antigravity",
      expectedRootRealpath: realpathSync(sealed8.targetDir),
    })
    expect(nc13RootDrift.ok).toBe(false)
    if (!nc13RootDrift.ok) expect(nc13RootDrift.reason).toBe("realpath_drift")

    // Replacing a sealed file with a symlink to identical bytes still fails closed.
    const externalClone = join(root, "external-helper.dat")
    writeFileSync(externalClone, "helper-bytes")
    unlinkSync(join(sealed13.targetDir, "lib", "helper.dat"))
    symlinkSync(externalClone, join(sealed13.targetDir, "lib", "helper.dat"))
    const nc13FileSymlink = verifyExtractAndSealReceipt(sealed13.targetDir, {
      expectedArchiveSha256: sealed13.archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nc13FileSymlink.ok).toBe(false)
    if (!nc13FileSymlink.ok) expect(nc13FileSymlink.reason).toBe("not_regular")

    // Missing / malformed 64-hex expectedArchiveSha256 fails closed.
    expect(() =>
      extractAndSealTarGz(sealed13.archive, {
        targetDir: join(root, "nc13-bad-sha"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: "NOT-A-64-HEX-DIGEST",
      }),
    ).toThrow(/sha256|64-hex/i)
    const nc13BadVerifySha = verifyExtractAndSealReceipt(sealed13.targetDir, {
      expectedArchiveSha256: "A".repeat(64),
    })
    expect(nc13BadVerifySha.ok).toBe(false)
    if (!nc13BadVerifySha.ok) expect(nc13BadVerifySha.reason).toBe("archive_digest_mismatch")

    // (14) Refusing to overwrite a differing unowned target directory or file, with clean .stage-* cleanup
    const nc14Root = join(root, "nc14")
    mkdirSync(nc14Root, { recursive: true })
    const unownedDir = join(nc14Root, "unowned-dir")
    mkdirSync(unownedDir, { recursive: true })
    writeFileSync(join(unownedDir, "user-file.txt"), "keep-me")
    expect(() =>
      extractAndSealTarGz(sealed13.archive, {
        targetDir: unownedDir,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: sealed13.archiveSha256,
      }),
    ).toThrow(/overwrite|unowned/i)
    expect(readFileSync(join(unownedDir, "user-file.txt"), "utf8")).toBe("keep-me")
    expect(stageResidueIn(nc14Root)).toEqual([])

    const unownedFile = join(nc14Root, "unowned-file")
    writeFileSync(unownedFile, "keep-file")
    expect(() =>
      extractAndSealRawBinary(new Uint8Array([0x4d, 0x5a]), {
        targetDir: unownedFile,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "windows-x86_64",
        cmdRelPath: "./cli_windows_x64.exe",
        expectedArchiveSha256: computeBytesSha256(new Uint8Array([0x4d, 0x5a])),
      }),
    ).toThrow(/overwrite|unowned/i)
    expect(readFileSync(unownedFile, "utf8")).toBe("keep-file")
    expect(stageResidueIn(nc14Root)).toEqual([])

    // A differing already-sealed directory is also refused rather than silently clobbered.
    const differentArchive = buildTarGz([{ name: "./antigravity", content: enc("#!/bin/sh\necho v2\n"), mode: 0o755 }])
    const sealed14Dir = join(nc14Root, "differing-sealed")
    extractAndSealTarGz(sealed13.archive, {
      targetDir: sealed14Dir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "darwin-aarch64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: sealed13.archiveSha256,
    })
    expect(() =>
      extractAndSealTarGz(differentArchive, {
        targetDir: sealed14Dir,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(differentArchive),
      }),
    ).toThrow(/overwrite|differing|unowned/i)
    expect(stageResidueIn(nc14Root)).toEqual([])

    // Failed rename cleans up .stage-* directory completely.
    expect(() =>
      extractAndSealTarGz(differentArchive, {
        targetDir: join(nc14Root, "rename-fail"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(differentArchive),
        rename: () => {
          throw Object.assign(new Error("simulated rename failure"), { code: "EACCES" })
        },
      }),
    ).toThrow(/simulated rename failure/i)
    expect(existsSync(join(nc14Root, "rename-fail"))).toBe(false)
    expect(stageResidueIn(nc14Root)).toEqual([])
  })

  test("cross-os-extract-seal .mjs runtime exports and .d.mts value declarations stay in exact 1-to-1 parity", async () => {
    const impl = await import("../src/cross-os-extract-seal.mjs")
    const declPath = fileURLToPath(new URL("../src/cross-os-extract-seal.d.mts", import.meta.url))
    const declText = readFileSync(declPath, "utf8")
    const declaredValues = new Set(
      [...declText.matchAll(/^export\s+(?:const|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!),
    )
    const runtimeNames = new Set(Object.keys(impl))
    expect([...runtimeNames].filter((name) => !declaredValues.has(name))).toEqual([])
    expect([...declaredValues].filter((name) => !runtimeNames.has(name))).toEqual([])
  })
})

describe("Pass 1/2 security and parser regression locks (Findings 1-6)", () => {
  test("Finding 1: case-insensitive .STAGE-* refusal in hasStageDirSegment and walk()", () => {
    expect(hasStageDirSegment("C:\\managed\\.STAGE-123-abc\\cli.exe", "win32")).toBe(true)
    expect(hasStageDirSegment("/tmp/.STAGE-123-abc/bin/antigravity", "linux")).toBe(true)

    const root = scratch("p1-f1-stage-")
    const archive = buildTarGz([{ name: "./antigravity", content: enc("#!/bin/sh\necho ok\n"), mode: 0o755 }])
    const archiveSha256 = computeBytesSha256(archive)
    const targetDir = join(root, "sealed")
    extractAndSealTarGz(archive, {
      targetDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "darwin-aarch64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: archiveSha256,
    })

    mkdirSync(join(targetDir, ".STAGE-123-abc"), { recursive: true })
    const nested = verifyExtractAndSealReceipt(targetDir, {
      expectedArchiveSha256: archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(nested.ok).toBe(false)
    if (!nested.ok) expect(nested.reason).toBe("unsealed_stage")

    const directUpper = join(root, ".STAGE-999-upper")
    mkdirSync(directUpper, { recursive: true })
    const direct = verifyExtractAndSealReceipt(directUpper, {
      expectedArchiveSha256: archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(direct.ok).toBe(false)
    if (!direct.ok) expect(direct.reason).toBe("unsealed_stage")
  })

  test("Finding 2: trailing path separator symlink bypass and filesystem root targetDir/installDir refusal", () => {
    const root = scratch("p1-f2-trailing-")
    const archive = buildTarGz([{ name: "./antigravity", content: enc("#!/bin/sh\necho sealed\n"), mode: 0o755 }])
    const archiveSha256 = computeBytesSha256(archive)
    const sealedDir = join(root, "real-sealed")
    extractAndSealTarGz(archive, {
      targetDir: sealedDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "darwin-aarch64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: archiveSha256,
    })

    const symDir = join(root, "sym-dir")
    symlinkSync(sealedDir, symDir)

    const verifySlash = verifyExtractAndSealReceipt(`${symDir}/`, {
      expectedArchiveSha256: archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(verifySlash.ok).toBe(false)
    if (!verifySlash.ok) expect(verifySlash.reason).toBe("realpath_drift")

    expect(() =>
      extractAndSealTarGz(archive, {
        targetDir: `${symDir}/`,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: archiveSha256,
      }),
    ).toThrow(/overwrite|unowned|symlink/i)
    expect(stageResidueIn(root)).toEqual([])

    const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
    expect(() =>
      extractAndSealRawBinary(exeBytes, {
        targetDir: `${symDir}/`,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "windows-x86_64",
        cmdRelPath: "./cli_windows_x64.exe",
        expectedArchiveSha256: computeBytesSha256(exeBytes),
      }),
    ).toThrow(/overwrite|unowned|symlink/i)
    expect(stageResidueIn(root)).toEqual([])

    // Broken symlink with trailing slash must also be refused before staging.
    const brokenSym = join(root, "broken-sym")
    symlinkSync(join(root, "does-not-exist"), brokenSym)
    expect(() =>
      extractAndSealTarGz(archive, {
        targetDir: `${brokenSym}/`,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: archiveSha256,
      }),
    ).toThrow(/overwrite|unowned|symlink/i)
    expect(stageResidueIn(root)).toEqual([])

    // Filesystem roots "/" and "C:\\" must fail closed BEFORE lstat or staging.
    expect(() =>
      extractAndSealTarGz(archive, {
        targetDir: "/",
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: archiveSha256,
      }),
    ).toThrow(/root|targetDir/i)
    expect(() =>
      extractAndSealRawBinary(exeBytes, {
        targetDir: "C:\\",
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "windows-x86_64",
        cmdRelPath: "./cli_windows_x64.exe",
        expectedArchiveSha256: computeBytesSha256(exeBytes),
      }),
    ).toThrow(/root|targetDir/i)

    let lstatCalled = false
    const guardIo: PlatformIo = {
      lstat: () => {
        lstatCalled = true
        throw new Error("lstat must not be called for filesystem root")
      },
    }
    const posixRoot = verifyExtractAndSealReceipt("/", {
      expectedArchiveSha256: archiveSha256,
      io: guardIo,
    })
    expect(posixRoot.ok).toBe(false)
    expect(lstatCalled).toBe(false)

    const winRoot = verifyExtractAndSealReceipt("C:\\", {
      expectedArchiveSha256: archiveSha256,
      ctx: resolveCrossOsEnv({ platform: "win32", arch: "x64" }),
      io: guardIo,
    })
    expect(winRoot.ok).toBe(false)
    expect(lstatCalled).toBe(false)
  })

  test("Finding 3: __proto__ keys in receipt.files are preserved (missing __proto__ fails closed and regular __proto__ file round-trips)", () => {
    const root = scratch("p1-f3-proto-")
    const binBytes = enc("#!/bin/sh\necho proto-test\n")
    const protoBytes = enc("proto-regular-file-payload")
    const archive = buildTarGz([
      { name: "./antigravity", content: binBytes, mode: 0o755 },
      { name: "__proto__", content: protoBytes, mode: 0o644 },
    ])
    const archiveSha256 = computeBytesSha256(archive)
    const targetDir = join(root, "with-proto")

    const sealed = extractAndSealTarGz(archive, {
      targetDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "darwin-aarch64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: archiveSha256,
    })
    expect(Object.hasOwn(sealed.receipt.files, "__proto__")).toBe(true)
    expect(sealed.receipt.files["__proto__"]).toBe(computeBytesSha256(protoBytes))

    const okVerify = verifyExtractAndSealReceipt(targetDir, {
      expectedArchiveSha256: archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(okVerify.ok).toBe(true)
    if (okVerify.ok) {
      expect(okVerify.verifiedFiles).toContain("__proto__")
    }

    // Deleting __proto__ on disk must fail closed with missing_file (never silently dropped).
    unlinkSync(join(targetDir, "__proto__"))
    const missingVerify = verifyExtractAndSealReceipt(targetDir, {
      expectedArchiveSha256: archiveSha256,
      expectedCmdRelPath: "./antigravity",
    })
    expect(missingVerify.ok).toBe(false)
    if (!missingVerify.ok) {
      expect(missingVerify.reason).toBe("missing_file")
      expect(missingVerify.member).toBe("__proto__")
    }
  })

  test("Finding 4: case-folded collisions, uppercase reserved receipt name, and duplicate NFC directory injection fail closed", () => {
    const root = scratch("p1-f4-collisions-")
    const baseOpts = (name: string, sha: string) => ({
      targetDir: join(root, name),
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "darwin-aarch64" as const,
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: sha,
    })

    // File/file case collision: lib/Helper.dylib + lib/helper.dylib
    const fileCaseTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: "lib/Helper.dylib", content: enc("one"), mode: 0o644 },
      { name: "lib/helper.dylib", content: enc("two"), mode: 0o644 },
    ])
    expect(() =>
      extractAndSealTarGz(fileCaseTar, baseOpts("case-file", computeBytesSha256(fileCaseTar))),
    ).toThrow(/case|duplicate|collision/i)
    expect(stageResidueIn(root)).toEqual([])

    // Directory/directory case spelling collision: lib/a.txt + LIB/b.txt
    const dirCaseTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: "lib/a.txt", content: enc("one"), mode: 0o644 },
      { name: "LIB/b.txt", content: enc("two"), mode: 0o644 },
    ])
    expect(() =>
      extractAndSealTarGz(dirCaseTar, baseOpts("case-dir", computeBytesSha256(dirCaseTar))),
    ).toThrow(/case|duplicate|collision|conflict/i)
    expect(stageResidueIn(root)).toEqual([])

    // Uppercase reserved receipt name: .HMOC-EXTRACT-SEAL.V1.JSON
    const upperReceiptTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\n"), mode: 0o755 },
      { name: ".HMOC-EXTRACT-SEAL.V1.JSON", content: enc("{}"), mode: 0o644 },
    ])
    expect(() =>
      extractAndSealTarGz(upperReceiptTar, baseOpts("upper-receipt", computeBytesSha256(upperReceiptTar))),
    ).toThrow(/reserved/i)
    expect(stageResidueIn(root)).toEqual([])

    // Receipt JSON containing case-colliding keys fails closed with corrupt_receipt.
    const validTar = buildTarGz([
      { name: "./antigravity", content: enc("#!/bin/sh\necho ok\n"), mode: 0o755 },
      { name: "lib/Helper.dylib", content: enc("one"), mode: 0o644 },
    ])
    const validSha = computeBytesSha256(validTar)
    const caseReceiptDir = join(root, "case-receipt-dir")
    const sealed = extractAndSealTarGz(validTar, {
      targetDir: caseReceiptDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "darwin-aarch64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: validSha,
    })
    const collidingReceipt = {
      ...sealed.receipt,
      files: {
        ...sealed.receipt.files,
        "lib/helper.dylib": computeBytesSha256(enc("two")),
      },
    }
    writeFileSync(sealed.receiptPath, `${JSON.stringify(collidingReceipt, null, 2)}\n`)
    const badReceiptVerdict = verifyExtractAndSealReceipt(caseReceiptDir, {
      expectedArchiveSha256: validSha,
      expectedCmdRelPath: "./antigravity",
    })
    expect(badReceiptVerdict.ok).toBe(false)
    if (!badReceiptVerdict.ok) expect(badReceiptVerdict.reason).toBe("corrupt_receipt")

    // Receipt JSON containing uppercase reserved receipt name fails closed with corrupt_receipt.
    const upperKeyReceipt = {
      ...sealed.receipt,
      files: {
        ...sealed.receipt.files,
        ".HMOC-EXTRACT-SEAL.V1.JSON": computeBytesSha256(enc("{}")),
      },
    }
    writeFileSync(sealed.receiptPath, `${JSON.stringify(upperKeyReceipt, null, 2)}\n`)
    const upperKeyVerdict = verifyExtractAndSealReceipt(caseReceiptDir, {
      expectedArchiveSha256: validSha,
      expectedCmdRelPath: "./antigravity",
    })
    expect(upperKeyVerdict.ok).toBe(false)
    if (!upperKeyVerdict.ok) expect(upperKeyVerdict.reason).toBe("corrupt_receipt")

    // Linux/mocked duplicate NFC directory injection (cafe\u0301/ alongside caf\u00e9/) fails closed with unexpected_file.
    const binBytes = enc("#!/bin/sh\necho linux\n")
    const dataBytes = enc("inside-cafe")
    const receiptDoc = {
      schemaVersion: 1,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "linux-x86_64",
      cmdRelPath: "antigravity",
      archiveSha256: "b".repeat(64),
      sealedAt: "2026-12-26T00:00:00.000Z",
      files: {
        antigravity: computeBytesSha256(binBytes),
        "caf\u00e9/data.txt": computeBytesSha256(dataBytes),
      },
    }
    const receiptBytes = enc(`${JSON.stringify(receiptDoc, null, 2)}\n`)
    const dirStat = {
      isFile: () => false,
      isDirectory: () => true,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode: 0o755,
    }
    const fileStat = (mode: number) => ({
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode,
    })
    const installRoot = "/opt/sealed"
    const filesMap: Record<string, Uint8Array> = {
      [`${installRoot}/${EXTRACT_SEAL_RECEIPT_FILENAME}`]: receiptBytes,
      [`${installRoot}/antigravity`]: binBytes,
      [`${installRoot}/caf\u00e9/data.txt`]: dataBytes,
    }
    const dirListings: Record<string, string[]> = {
      [installRoot]: [EXTRACT_SEAL_RECEIPT_FILENAME, "antigravity", "caf\u00e9", "cafe\u0301"],
      [`${installRoot}/caf\u00e9`]: ["data.txt"],
      [`${installRoot}/cafe\u0301`]: [],
    }
    const mockLinuxIo: PlatformIo = {
      lstat: (p) => {
        if (Object.hasOwn(dirListings, p)) return dirStat
        if (Object.hasOwn(filesMap, p)) return fileStat(p.endsWith("/antigravity") ? 0o755 : 0o644)
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      stat: (p) => {
        if (Object.hasOwn(dirListings, p)) return dirStat
        if (Object.hasOwn(filesMap, p)) return fileStat(p.endsWith("/antigravity") ? 0o755 : 0o644)
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      access: () => undefined,
      readdir: (p) => {
        const list = dirListings[p]
        if (list === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        return list
      },
      realpath: (p) => p,
      readFile: (p) => {
        const data = filesMap[p]
        if (data === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        return data
      },
    }
    const dupDirVerdict = verifyExtractAndSealReceipt(installRoot, {
      expectedArchiveSha256: "b".repeat(64),
      expectedCmdRelPath: "./antigravity",
      expectedTarget: "linux-x86_64",
      ctx: resolveCrossOsEnv({ platform: "linux", arch: "x64" }),
      io: mockLinuxIo,
    })
    expect(dupDirVerdict.ok).toBe(false)
    if (!dupDirVerdict.ok) {
      expect(dupDirVerdict.reason).toBe("unexpected_file")
      expect(dupDirVerdict.member).toBe("caf\u00e9")
    }
  })

  test("Finding 5: OldGNU 'ustar ' ignores offset 345 atime, consecutive PAX 'x' rejected, truncated non-zero tail rejected", () => {
    const root = scratch("p1-f5-tar-")

    // OldGNU header (magic === "ustar ") with non-zero atime bytes at offset 345 must NOT prepend as USTAR prefix.
    const binBytes = enc("#!/bin/sh\necho oldgnu\n")
    const oldGnuTar = buildTarGz([
      {
        name: "antigravity",
        magic: "ustar ",
        rawOffset345: "12345678901\0",
        content: binBytes,
        mode: 0o755,
      },
    ])
    const oldGnuSha = computeBytesSha256(oldGnuTar)
    const oldGnuDir = join(root, "oldgnu")
    const oldGnuRes = extractAndSealTarGz(oldGnuTar, {
      targetDir: oldGnuDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "darwin-aarch64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: oldGnuSha,
    })
    expect(Object.keys(oldGnuRes.receipt.files)).toEqual(["antigravity"])
    expect(existsSync(join(oldGnuDir, "antigravity"))).toBe(true)

    // Consecutive PAX typeflag "x" headers must be rejected.
    const consecutivePaxTar = buildTarGz([
      { name: "pax1", typeflag: "x", content: Buffer.from("19 path=antigravity\n", "utf8") },
      { name: "pax2", typeflag: "x", content: Buffer.from("19 path=antigravity\n", "utf8") },
      { name: "placeholder", content: binBytes, mode: 0o755 },
    ])
    expect(() =>
      extractAndSealTarGz(consecutivePaxTar, {
        targetDir: join(root, "consec-pax"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(consecutivePaxTar),
      }),
    ).toThrow(/consecutive|PAX/i)

    // Truncated < 512 non-zero tail without zero-block EOF sentinel must be rejected.
    const rawTarNoEof = buildTar([{ name: "./antigravity", content: binBytes, mode: 0o755 }], { omitEof: true })
    const truncatedTail = new Uint8Array(128)
    truncatedTail.fill(0x41)
    const truncatedTarGz = new Uint8Array(gzipSync(Buffer.concat([rawTarNoEof, truncatedTail])))
    expect(() =>
      extractAndSealTarGz(truncatedTarGz, {
        targetDir: join(root, "truncated-tail"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(truncatedTarGz),
      }),
    ).toThrow(/truncated|trailing|EOF/i)
  })

  test("Finding 6: verifyExtractAndSealReceipt honors options.ctx.platform without options.io and options.env threads through extraction", () => {
    const root = scratch("p1-f6-ctx-env-")

    // Without options.io, options.ctx.platform === "win32" must still split on backslashes and reject .stage-* immediately.
    const winStageNoIo = verifyExtractAndSealReceipt("C:\\Users\\o\\.stage-123\\bin", {
      expectedArchiveSha256: "a".repeat(64),
      ctx: resolveCrossOsEnv({ platform: "win32", arch: "x64" }),
    })
    expect(winStageNoIo.ok).toBe(false)
    if (!winStageNoIo.ok) expect(winStageNoIo.reason).toBe("unsealed_stage")

    // options.env threads PATHEXT into validateExtractOptions / stageSealAndRename / inspectExistingTarget.
    const customExeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x01])
    const customSha = computeBytesSha256(customExeBytes)
    const targetDir = join(root, "win-custom-ext")
    expect(() =>
      extractAndSealRawBinary(customExeBytes, {
        targetDir,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "windows-x86_64",
        cmdRelPath: "./tool.custom",
        expectedArchiveSha256: customSha,
        env: { PATHEXT: ".EXE" },
      }),
    ).toThrow(/executable/i)

    const sealed = extractAndSealRawBinary(customExeBytes, {
      targetDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "windows-x86_64",
      cmdRelPath: "./tool.custom",
      expectedArchiveSha256: customSha,
      env: { PATHEXT: ".CUSTOM" },
    })
    expect(sealed.receipt.cmdRelPath).toBe("tool.custom")

    // Idempotent re-extract honors options.env cleanly.
    const reExtracted = extractAndSealRawBinary(customExeBytes, {
      targetDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "windows-x86_64",
      cmdRelPath: "./tool.custom",
      expectedArchiveSha256: customSha,
      env: { PATHEXT: ".CUSTOM" },
    })
    expect(reExtracted.receipt.archiveSha256).toBe(customSha)
  })
})

describe("Plan 18 Wave 2B hardening: raw Windows SHA equality, statNs cache, PAX g, Windows path names, and PlatformIo/empty-dir safety", () => {
  test("R-20 / F-10: raw Windows .exe receipt fails closed with archive_digest_mismatch when files[cmdRelPath] !== archiveSha256", () => {
    const root = scratch("wave2b-r20-winsha-")
    const targetDir = join(root, "win-raw")
    mkdirSync(targetDir, { recursive: true })
    const evilExe = new Uint8Array([0x4d, 0x5a, 0xde, 0xad, 0xbe, 0xef])
    const evilSha = computeBytesSha256(evilExe)
    const pinnedSha = "f".repeat(64)
    writeFileSync(join(targetDir, "cli_windows_x64.exe"), evilExe)
    writeFileSync(
      join(targetDir, EXTRACT_SEAL_RECEIPT_FILENAME),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
          target: "windows-x86_64",
          cmdRelPath: "cli_windows_x64.exe",
          archiveSha256: pinnedSha,
          sealedAt: "2026-12-26T00:00:00.000Z",
          files: {
            "cli_windows_x64.exe": evilSha,
          },
        },
        null,
        2,
      )}\n`,
    )

    const verdict = verifyExtractAndSealReceipt(targetDir, {
      expectedArchiveSha256: pinnedSha,
      expectedCmdRelPath: "./cli_windows_x64.exe",
      expectedTarget: "windows-x86_64",
    })
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.reason).toBe("archive_digest_mismatch")
    }

    // Even if an attacker smuggles a second dummy file into a raw Windows target receipt,
    // requireCmdDigestMatchesArchive: true still refuses with archive_digest_mismatch.
    const extraBytes = enc("dummy")
    writeFileSync(join(targetDir, "dummy.txt"), extraBytes)
    writeFileSync(
      join(targetDir, EXTRACT_SEAL_RECEIPT_FILENAME),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
          target: "windows-x86_64",
          cmdRelPath: "cli_windows_x64.exe",
          archiveSha256: pinnedSha,
          sealedAt: "2026-12-26T00:00:00.000Z",
          files: {
            "cli_windows_x64.exe": evilSha,
            "dummy.txt": computeBytesSha256(extraBytes),
          },
        },
        null,
        2,
      )}\n`,
    )
    const explicitVerdict = verifyExtractAndSealReceipt(targetDir, {
      expectedArchiveSha256: pinnedSha,
      expectedCmdRelPath: "./cli_windows_x64.exe",
      expectedTarget: "windows-x86_64",
      requireCmdDigestMatchesArchive: true,
    })
    expect(explicitVerdict.ok).toBe(false)
    if (!explicitVerdict.ok) {
      expect(explicitVerdict.reason).toBe("archive_digest_mismatch")
    }
  })

  test("R-14: verifyExtractAndSealReceipt caches file digests via statNs-gated artifactDigest and recomputes on stat mutation or statless PlatformIo", () => {
    const binBytes = enc("#!/bin/sh\necho cached-binary\n")
    const binSha = computeBytesSha256(binBytes)
    const archiveSha = "a".repeat(64)
    const receiptDoc = {
      schemaVersion: 1,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "linux-x86_64",
      cmdRelPath: "antigravity",
      archiveSha256: archiveSha,
      sealedAt: "2026-12-26T00:00:00.000Z",
      files: { antigravity: binSha },
    }
    const receiptBytes = enc(`${JSON.stringify(receiptDoc, null, 2)}\n`)
    const installRoot = "/opt/wave2b-cache-test"
    const binPath = `${installRoot}/antigravity`
    const receiptPath = `${installRoot}/${EXTRACT_SEAL_RECEIPT_FILENAME}`

    const dirStat = {
      isFile: () => false,
      isDirectory: () => true,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode: 0o755,
    }
    const fileStat = {
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode: 0o755,
    }

    let payloadReads = 0
    let currentMtimeNs = 1_700_000_000_000_000_000n
    let currentSize = BigInt(binBytes.length)
    let currentBinBytes = binBytes

    const ioWithStatNs: PlatformIo = {
      lstat: (p) => {
        if (p === installRoot) return dirStat
        if (p === binPath || p === receiptPath) return fileStat
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      stat: (p) => {
        if (p === installRoot) return dirStat
        if (p === binPath || p === receiptPath) return fileStat
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      statNs: (p) => {
        if (p === binPath) {
          return { dev: 7n, ino: 42n, size: currentSize, mtimeNs: currentMtimeNs, ctimeNs: currentMtimeNs }
        }
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      access: () => undefined,
      readdir: (p) => {
        if (p === installRoot) return [EXTRACT_SEAL_RECEIPT_FILENAME, "antigravity"]
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      realpath: (p) => p,
      readFile: (p) => {
        if (p === receiptPath) return receiptBytes
        if (p === binPath) {
          payloadReads += 1
          return currentBinBytes
        }
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
    }

    const opts = {
      expectedArchiveSha256: archiveSha,
      expectedCmdRelPath: "./antigravity",
      expectedTarget: "linux-x86_64" as const,
      ctx: resolveCrossOsEnv({ platform: "linux", arch: "x64" }),
      io: ioWithStatNs,
    }

    // 1st verify: cold cache -> 1 payload read
    expect(verifyExtractAndSealReceipt(installRoot, opts).ok).toBe(true)
    expect(payloadReads).toBe(1)

    // 2nd unchanged verify: statNs cache hit -> 0 additional payload reads
    expect(verifyExtractAndSealReceipt(installRoot, opts).ok).toBe(true)
    expect(payloadReads).toBe(1)

    // Mutate mtimeNs -> cache invalidates and re-reads payload
    currentMtimeNs += 1n
    expect(verifyExtractAndSealReceipt(installRoot, opts).ok).toBe(true)
    expect(payloadReads).toBe(2)

    // Mutate size + content -> cache invalidates, re-reads, and detects digest mismatch
    currentBinBytes = enc("#!/bin/sh\necho tampered-binary!\n")
    currentSize = BigInt(currentBinBytes.length)
    const tamperedVerdict = verifyExtractAndSealReceipt(installRoot, opts)
    expect(payloadReads).toBe(3)
    expect(tamperedVerdict.ok).toBe(false)
    if (!tamperedVerdict.ok) expect(tamperedVerdict.reason).toBe("digest_mismatch")

    // Statless virtual PlatformIo (without statNs) recomputes on every call
    let statlessReads = 0
    const statlessIo: PlatformIo = {
      lstat: ioWithStatNs.lstat,
      stat: ioWithStatNs.stat,
      access: ioWithStatNs.access,
      readdir: ioWithStatNs.readdir,
      realpath: ioWithStatNs.realpath,
      readFile: (p) => {
        if (p === receiptPath) return receiptBytes
        if (p === binPath) {
          statlessReads += 1
          return binBytes
        }
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
    }
    const statlessOpts = { ...opts, io: statlessIo }
    expect(verifyExtractAndSealReceipt(installRoot, statlessOpts).ok).toBe(true)
    expect(verifyExtractAndSealReceipt(installRoot, statlessOpts).ok).toBe(true)
    expect(statlessReads).toBe(2)
  })

  test("R-14: tar PAX global extended header (typeflag 'g') allows benign metadata and per-entry 'x' override while rejecting global path/linkpath or oversized headers", () => {
    const root = scratch("wave2b-r14-paxg-")
    const binBytes = enc("#!/bin/sh\necho paxg-ok\n")
    const helperBytes = enc("helper-payload")
    const paxRecord = (key: string, value: string): string => {
      const body = ` ${key}=${value}\n`
      let len = Buffer.byteLength(body, "utf8") + 1
      while (Buffer.byteLength(`${len}${body}`, "utf8") !== len) {
        len = Buffer.byteLength(`${len}${body}`, "utf8")
      }
      return `${len}${body}`
    }

    // Benign global PAX header (mtime/atime/ctime/comment) succeeds
    const benignGlobal = Buffer.from(
      `${paxRecord("comment", "git-archive-meta")}${paxRecord("mtime", "1700000000.123")}${paxRecord("atime", "1700000001")}${paxRecord("ctime", "1700000002")}`,
      "utf8",
    )
    const benignTar = buildTarGz([
      { name: "pax_global_header", typeflag: "g", content: benignGlobal },
      { name: "./antigravity", content: binBytes, mode: 0o755 },
      { name: "lib/helper.txt", content: helperBytes, mode: 0o644 },
    ])
    const benignSha = computeBytesSha256(benignTar)
    const benignDir = join(root, "benign-paxg")
    const sealed = extractAndSealTarGz(benignTar, {
      targetDir: benignDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "linux-x86_64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: benignSha,
    })
    expect(Object.keys(sealed.receipt.files).sort()).toEqual(["antigravity", "lib/helper.txt"])
    expect(readFileSync(join(benignDir, "lib/helper.txt"), "utf8")).toBe("helper-payload")

    // Per-entry PAX 'x' size overrides global PAX 'g' size cleanly
    const globalSize = Buffer.from(paxRecord("size", String(helperBytes.length)), "utf8")
    const perEntrySize = Buffer.from(paxRecord("size", String(binBytes.length)), "utf8")
    const overrideTar = buildTarGz([
      { name: "pax_global_header", typeflag: "g", content: globalSize },
      { name: "pax_entry_header", typeflag: "x", content: perEntrySize },
      { name: "./antigravity", content: binBytes, mode: 0o755 },
      { name: "lib/helper.txt", content: helperBytes, mode: 0o644 },
    ])
    const overrideDir = join(root, "override-paxg")
    const overrideSealed = extractAndSealTarGz(overrideTar, {
      targetDir: overrideDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "linux-x86_64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: computeBytesSha256(overrideTar),
    })
    expect(overrideSealed.receipt.files["antigravity"]).toBe(computeBytesSha256(binBytes))
    expect(overrideSealed.receipt.files["lib/helper.txt"]).toBe(computeBytesSha256(helperBytes))

    // Global PAX path= and linkpath= overrides MUST be rejected
    const pathGlobalTar = buildTarGz([
      { name: "pax_global_header", typeflag: "g", content: Buffer.from(paxRecord("path", "antigravity"), "utf8") },
      { name: "./antigravity", content: binBytes, mode: 0o755 },
    ])
    expect(() =>
      extractAndSealTarGz(pathGlobalTar, {
        targetDir: join(root, "reject-path"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "linux-x86_64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(pathGlobalTar),
      }),
    ).toThrow(/global PAX/i)

    const linkpathGlobalTar = buildTarGz([
      { name: "pax_global_header", typeflag: "g", content: Buffer.from(paxRecord("linkpath", "/etc/passwd"), "utf8") },
      { name: "./antigravity", content: binBytes, mode: 0o755 },
    ])
    expect(() =>
      extractAndSealTarGz(linkpathGlobalTar, {
        targetDir: join(root, "reject-linkpath"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "linux-x86_64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(linkpathGlobalTar),
      }),
    ).toThrow(/global PAX/i)

    // Oversized (> 65536 bytes) global PAX header MUST be rejected
    const oversizedPayload = Buffer.from(paxRecord("comment", "x".repeat(70_000)), "utf8")
    const oversizedTar = buildTarGz([
      { name: "pax_global_header", typeflag: "g", content: oversizedPayload },
      { name: "./antigravity", content: binBytes, mode: 0o755 },
    ])
    expect(() =>
      extractAndSealTarGz(oversizedTar, {
        targetDir: join(root, "reject-oversized"),
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "linux-x86_64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: computeBytesSha256(oversizedTar),
      }),
    ).toThrow(/65536|bound/i)
  })

  test("N-12: rejects Windows reserved device basenames (CON, PRN, AUX, NUL, COM1..9, LPT1..9) and trailing dot/space segments", () => {
    const root = scratch("wave2b-n12-winpaths-")
    const binBytes = enc("#!/bin/sh\necho ok\n")
    const badNames = [
      "CON",
      "con",
      "PRN",
      "aux",
      "NUL.txt",
      "COM1",
      "com9.exe",
      "LPT1",
      "lpt9.dat",
      "lib/CON/helper.txt",
      "foo.",
      "foo ",
      "lib./helper.txt",
      "lib /helper.txt",
    ] as const

    for (let i = 0; i < badNames.length; i += 1) {
      const bad = badNames[i]!
      const tar = buildTarGz([
        { name: "./antigravity", content: binBytes, mode: 0o755 },
        { name: bad, content: enc("bad"), mode: 0o644 },
      ])
      expect(
        () =>
          extractAndSealTarGz(tar, {
            targetDir: join(root, `bad-${i}`),
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "linux-x86_64",
            cmdRelPath: "./antigravity",
            expectedArchiveSha256: computeBytesSha256(tar),
          }),
        `archive entry ${JSON.stringify(bad)} must be rejected`,
      ).toThrow(/reserved|trailing|unsafe/i)
    }

    // Also reject bad cmdRelPath on raw binary
    const exeBytes = new Uint8Array([0x4d, 0x5a, 0x01, 0x02])
    for (const badCmd of ["./NUL.exe", "./CON.exe", "./foo.exe."]) {
      expect(
        () =>
          extractAndSealRawBinary(exeBytes, {
            targetDir: join(root, "bad-cmd"),
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "windows-x86_64",
            cmdRelPath: badCmd,
            expectedArchiveSha256: computeBytesSha256(exeBytes),
          }),
        `cmdRelPath ${JSON.stringify(badCmd)} must be rejected`,
      ).toThrow(/reserved|trailing|unsafe/i)
    }

    // Benign lookalikes still succeed
    const goodTar = buildTarGz([
      { name: "./antigravity", content: binBytes, mode: 0o755 },
      { name: "lib/console.js", content: enc("ok"), mode: 0o644 },
      { name: "lib/aux_helper.so", content: enc("ok"), mode: 0o644 },
      { name: "lib/null.txt", content: enc("ok"), mode: 0o644 },
      { name: ".hidden", content: enc("ok"), mode: 0o644 },
    ])
    const goodDir = join(root, "good-lookalikes")
    const goodRes = extractAndSealTarGz(goodTar, {
      targetDir: goodDir,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "linux-x86_64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: computeBytesSha256(goodTar),
    })
    expect(Object.keys(goodRes.receipt.files).sort()).toEqual([
      ".hidden",
      "antigravity",
      "lib/aux_helper.so",
      "lib/console.js",
      "lib/null.txt",
    ])
  })

  test("R-24: refuses pre-existing empty target directory and threads injected PlatformIo through inspectExistingTarget, probeExecutableFile, and pre-rename check", () => {
    const root = scratch("wave2b-r24-emptydir-")
    const binBytes = enc("#!/bin/sh\necho ok\n")
    const tar = buildTarGz([{ name: "./antigravity", content: binBytes, mode: 0o755 }])
    const tarSha = computeBytesSha256(tar)

    // Pre-existing empty target directory MUST fail closed at inspectExistingTarget without overwriting or leaving .stage-* residue
    const emptyTarget = join(root, "existing-empty-dir")
    mkdirSync(emptyTarget, { recursive: true })
    expect(() =>
      extractAndSealTarGz(tar, {
        targetDir: emptyTarget,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: tarSha,
      }),
    ).toThrow(/overwrite|unowned|missing_receipt/i)
    expect(readdirSync(emptyTarget)).toEqual([])
    expect(stageResidueIn(root)).toEqual([])

    // Simulate concurrent empty-dir creation between inspectExistingTarget and pre-rename lstat via injected options.io:
    // lstat returns ENOENT on first check (inspectExistingTarget), then returns a directory on pre-rename check.
    const racedTarget = join(root, "raced-empty-dir")
    let targetLstatCount = 0
    let probeStatSeen = false
    let renameCalled = false
    const raceIo: PlatformIo = {
      lstat: (p) => {
        if (p === racedTarget) {
          targetLstatCount += 1
          if (targetLstatCount === 1) {
            throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
          }
          return {
            isFile: () => false,
            isDirectory: () => true,
            isSymbolicLink: () => false,
            isFIFO: () => false,
            isSocket: () => false,
            isBlockDevice: () => false,
            isCharacterDevice: () => false,
            mode: 0o755,
          }
        }
        return statSync(p)
      },
      stat: (p) => {
        if (p.includes(".stage-") && p.endsWith("antigravity")) probeStatSeen = true
        return statSync(p)
      },
      access: () => undefined,
    }

    expect(() =>
      extractAndSealTarGz(tar, {
        targetDir: racedTarget,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: tarSha,
        io: raceIo,
        rename: () => {
          renameCalled = true
        },
      }),
    ).toThrow(/overwrite|unowned/i)
    expect(targetLstatCount).toBe(2)
    expect(probeStatSeen).toBe(true)
    expect(renameCalled).toBe(false)
    expect(stageResidueIn(root)).toEqual([])

    // Full in-memory ExtractSealIo threads mkdir/writeFile/chmod/rename/stat/access/readdir/readFile/realpath
    // end-to-end without touching real disk.
    const virtualDirs = new Set<string>(["/virtual", "/virtual/root"])
    const virtualFiles = new Map<string, { bytes: Uint8Array; mode: number }>()
    const makeStat = (isDir: boolean, mode: number) => ({
      isFile: () => !isDir,
      isDirectory: () => isDir,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode,
    })
    const virtualIo: ExtractSealIo = {
      mkdir: (dirPath) => {
        let cur = ""
        for (const seg of dirPath.split("/").filter(Boolean)) {
          cur = `${cur}/${seg}`
          virtualDirs.add(cur)
        }
      },
      writeFile: (filePath, data, opts) => {
        const bytes = typeof data === "string" ? enc(data) : new Uint8Array(data)
        virtualFiles.set(filePath, { bytes, mode: opts?.mode ?? 0o644 })
      },
      chmod: (filePath, mode) => {
        const entry = virtualFiles.get(filePath)
        if (entry !== undefined) entry.mode = mode
      },
      rm: (targetPath) => {
        virtualDirs.delete(targetPath)
        for (const key of [...virtualDirs]) {
          if (key.startsWith(`${targetPath}/`)) virtualDirs.delete(key)
        }
        for (const key of [...virtualFiles.keys()]) {
          if (key === targetPath || key.startsWith(`${targetPath}/`)) virtualFiles.delete(key)
        }
      },
      rename: (src, dest) => {
        for (const d of [...virtualDirs]) {
          if (d === src || d.startsWith(`${src}/`)) {
            virtualDirs.delete(d)
            virtualDirs.add(`${dest}${d.slice(src.length)}`)
          }
        }
        for (const [k, v] of [...virtualFiles.entries()]) {
          if (k === src || k.startsWith(`${src}/`)) {
            virtualFiles.delete(k)
            virtualFiles.set(`${dest}${k.slice(src.length)}`, v)
          }
        }
      },
      lstat: (p) => {
        if (virtualDirs.has(p)) return makeStat(true, 0o755)
        const file = virtualFiles.get(p)
        if (file !== undefined) return makeStat(false, file.mode)
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      stat: (p) => {
        if (virtualDirs.has(p)) return makeStat(true, 0o755)
        const file = virtualFiles.get(p)
        if (file !== undefined) return makeStat(false, file.mode)
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      access: (p) => {
        const file = virtualFiles.get(p)
        if (file === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        if ((file.mode & 0o111) === 0) throw Object.assign(new Error(`EACCES: ${p}`), { code: "EACCES" })
      },
      readdir: (dirPath) => {
        if (!virtualDirs.has(dirPath)) throw Object.assign(new Error(`ENOENT: ${dirPath}`), { code: "ENOENT" })
        const prefix = `${dirPath}/`
        const names = new Set<string>()
        for (const p of [...virtualDirs, ...virtualFiles.keys()]) {
          if (!p.startsWith(prefix)) continue
          const rest = p.slice(prefix.length)
          const slash = rest.indexOf("/")
          names.add(slash === -1 ? rest : rest.slice(0, slash))
        }
        return [...names].sort()
      },
      readFile: (p) => {
        const file = virtualFiles.get(p)
        if (file === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        return file.bytes
      },
      realpath: (p) => {
        if (virtualDirs.has(p) || virtualFiles.has(p)) return p
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
    }

    const virtualSealed = extractAndSealTarGz(tar, {
      targetDir: "/virtual/root/sealed-162",
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "linux-x86_64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: tarSha,
      io: virtualIo,
    })
    expect(virtualSealed.cmdPath).toBe("/virtual/root/sealed-162/antigravity")
    expect(virtualFiles.has("/virtual/root/sealed-162/antigravity")).toBe(true)
    expect(virtualFiles.has(`/virtual/root/sealed-162/${EXTRACT_SEAL_RECEIPT_FILENAME}`)).toBe(true)
    expect(existsSync("/virtual/root/sealed-162")).toBe(false)
  })
})

describe("Wave 4 Pass 1/2 remediation: M3/SPEC-1, M4, M5/SPEC-2, M6", () => {
  test("M3/SPEC-1: extractAndSealRawBinary rejects pre-populated 2-file tampered .exe + decoy.txt and verifyExtractAndSealReceipt rejects legitimate .exe + side-loaded version.dll", () => {
    const root = scratch("pass1-m3-raw-win-")
    const legitExe = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x11, 0x22, 0x33, 0x44])
    const legitSha = computeBytesSha256(legitExe)
    const tamperedExe = new Uint8Array([0x4d, 0x5a, 0xde, 0xad, 0xbe, 0xef])
    const tamperedSha = computeBytesSha256(tamperedExe)
    const decoyBytes = enc("decoy-content")
    const dllBytes = new Uint8Array([0x4d, 0x5a, 0x55, 0xaa])

    // (a) Pre-populated 2-file tampered Windows .exe + decoy.txt receipt MUST be rejected by extractAndSealRawBinary.
    const tamperedDir = join(root, "tampered-two-file")
    mkdirSync(tamperedDir, { recursive: true })
    writeFileSync(join(tamperedDir, "cli_windows_x64.exe"), tamperedExe)
    writeFileSync(join(tamperedDir, "decoy.txt"), decoyBytes)
    writeFileSync(
      join(tamperedDir, EXTRACT_SEAL_RECEIPT_FILENAME),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
          target: "windows-x86_64",
          cmdRelPath: "cli_windows_x64.exe",
          archiveSha256: legitSha,
          sealedAt: "2026-12-26T00:00:00.000Z",
          files: {
            "cli_windows_x64.exe": tamperedSha,
            "decoy.txt": computeBytesSha256(decoyBytes),
          },
        },
        null,
        2,
      )}\n`,
    )
    expect(() =>
      extractAndSealRawBinary(legitExe, {
        targetDir: tamperedDir,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "windows-x86_64",
        cmdRelPath: "./cli_windows_x64.exe",
        expectedArchiveSha256: legitSha,
      }),
    ).toThrow(/archive_digest_mismatch|unexpected_file|refusing to overwrite/i)
    expect(stageResidueIn(root)).toEqual([])

    // (b) Legitimate Windows .exe + side-loaded version.dll recorded in receipt MUST be rejected when requireCmdDigestMatchesArchive: true.
    const dllDir = join(root, "sideload-dll")
    mkdirSync(dllDir, { recursive: true })
    writeFileSync(join(dllDir, "cli_windows_x64.exe"), legitExe)
    writeFileSync(join(dllDir, "version.dll"), dllBytes)
    writeFileSync(
      join(dllDir, EXTRACT_SEAL_RECEIPT_FILENAME),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
          target: "windows-x86_64",
          cmdRelPath: "cli_windows_x64.exe",
          archiveSha256: legitSha,
          sealedAt: "2026-12-26T00:00:00.000Z",
          files: {
            "cli_windows_x64.exe": legitSha,
            "version.dll": computeBytesSha256(dllBytes),
          },
        },
        null,
        2,
      )}\n`,
    )
    const dllVerdict = verifyExtractAndSealReceipt(dllDir, {
      expectedArchiveSha256: legitSha,
      expectedCmdRelPath: "./cli_windows_x64.exe",
      expectedTarget: "windows-x86_64",
      requireCmdDigestMatchesArchive: true,
    })
    expect(dllVerdict.ok).toBe(false)
    if (!dllVerdict.ok) {
      expect(["unexpected_file", "corrupt_receipt"]).toContain(dllVerdict.reason)
      expect(dllVerdict.member).toBe("version.dll")
    }

    // extractAndSealRawBinary must also refuse to reuse the side-loaded directory.
    expect(() =>
      extractAndSealRawBinary(legitExe, {
        targetDir: dllDir,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "windows-x86_64",
        cmdRelPath: "./cli_windows_x64.exe",
        expectedArchiveSha256: legitSha,
      }),
    ).toThrow(/unexpected_file|corrupt_receipt|refusing to overwrite/i)
  })

  test("M4: artifactDigest requires all 5 validated statNs fields (dev, ino, size, mtimeNs, ctimeNs) and never serves stale cache under timestamp-only statNs", () => {
    const installRoot = "/opt/pass1-m4-cache"
    const binPath = `${installRoot}/antigravity`
    const receiptPath = `${installRoot}/${EXTRACT_SEAL_RECEIPT_FILENAME}`
    const oneByte = enc("A")
    const threeBytes = enc("ABC")
    const oneByteSha = computeBytesSha256(oneByte)
    const archiveSha = "c".repeat(64)
    const receiptBytes = enc(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
          target: "linux-x86_64",
          cmdRelPath: "antigravity",
          archiveSha256: archiveSha,
          sealedAt: "2026-12-26T00:00:00.000Z",
          files: { antigravity: oneByteSha },
        },
        null,
        2,
      )}\n`,
    )
    const dirStat = {
      isFile: () => false,
      isDirectory: () => true,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode: 0o755,
    }
    const fileStat = {
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode: 0o755,
    }

    // Timestamp-only statNs (missing dev, ino, size) MUST never cache: 1-byte -> 3-byte mutation catches digest_mismatch.
    let currentBytes = oneByte
    let reads = 0
    const tsOnlyIo: PlatformIo = {
      lstat: (p) => (p === installRoot ? dirStat : fileStat),
      stat: (p) => (p === installRoot ? dirStat : fileStat),
      statNs: () => ({ mtimeNs: 1_700_000_000_000_000_000n, ctimeNs: 1_700_000_000_000_000_000n }),
      access: () => undefined,
      readdir: () => [EXTRACT_SEAL_RECEIPT_FILENAME, "antigravity"],
      realpath: (p) => p,
      readFile: (p) => {
        if (p === receiptPath) return receiptBytes
        reads += 1
        return currentBytes
      },
    }
    const baseOpts = {
      expectedArchiveSha256: archiveSha,
      expectedCmdRelPath: "./antigravity",
      expectedTarget: "linux-x86_64" as const,
      ctx: resolveCrossOsEnv({ platform: "linux", arch: "x64" }),
      io: tsOnlyIo,
    }
    expect(verifyExtractAndSealReceipt(installRoot, baseOpts).ok).toBe(true)
    expect(reads).toBe(1)

    currentBytes = threeBytes
    const mutated = verifyExtractAndSealReceipt(installRoot, baseOpts)
    expect(reads).toBe(2)
    expect(mutated.ok).toBe(false)
    if (!mutated.ok) expect(mutated.reason).toBe("digest_mismatch")

    // Missing any single component or negative/NaN value also bypasses cache.
    const invalidStats = [
      { ino: 1n, size: 1n, mtimeNs: 10n, ctimeNs: 10n },
      { dev: 1n, size: 1n, mtimeNs: 10n, ctimeNs: 10n },
      { dev: 1n, ino: 1n, mtimeNs: 10n, ctimeNs: 10n },
      { dev: -1n, ino: 1n, size: 1n, mtimeNs: 10n, ctimeNs: 10n },
      { dev: 1n, ino: 1n, size: 1n, mtimeNs: -5n, ctimeNs: 10n },
    ] as const
    for (const badStat of invalidStats) {
      let count = 0
      const partialIo: PlatformIo = {
        realpath: (p) => p,
        statNs: () => badStat,
        readFile: () => {
          count += 1
          return oneByte
        },
      }
      expect(readArtifactIdentity(binPath, [], partialIo).sha256).toBe(oneByteSha)
      expect(readArtifactIdentity(binPath, [], partialIo).sha256).toBe(oneByteSha)
      expect(count).toBe(2)
    }

    // Complete 5-field statNs hits cache cleanly on unchanged metadata.
    let completeReads = 0
    const completeIo: PlatformIo = {
      realpath: (p) => p,
      statNs: () => ({ dev: 9n, ino: 88n, size: 1n, mtimeNs: 1_700_000_000_000_000_000n, ctimeNs: 1_700_000_000_000_000_000n }),
      readFile: () => {
        completeReads += 1
        return oneByte
      },
    }
    expect(readArtifactIdentity(binPath, [], completeIo).sha256).toBe(oneByteSha)
    expect(readArtifactIdentity(binPath, [], completeIo).sha256).toBe(oneByteSha)
    expect(completeReads).toBe(1)
  })

  test("M5/SPEC-2: failed post-rename verification removes freshly published targetDir and partial IO with custom rename still post-verifies", () => {
    const root = scratch("pass1-m5-postverify-")
    const binBytes = enc("#!/bin/sh\necho ok\n")
    const tar = buildTarGz([{ name: "./antigravity", content: binBytes, mode: 0o755 }])
    const tarSha = computeBytesSha256(tar)

    // (a) Full virtual IO where post-rename verification sees missing_receipt throws AND removes published targetDir (matching owned dev/ino).
    const virtualDirs = new Map<string, { dev: number; ino: number }>([
      ["/vroot", { dev: 10, ino: 1 }],
      ["/vroot/base", { dev: 10, ino: 2 }],
    ])
    const virtualFiles = new Map<string, { bytes: Uint8Array; mode: number }>()
    const removedPaths: string[] = []
    let renamedTarget = false
    let nextIno = 100
    const makeStat = (isDir: boolean, mode: number, ids?: { dev: number; ino: number }) => ({
      isFile: () => !isDir,
      isDirectory: () => isDir,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      mode,
      ...(ids === undefined ? {} : { dev: ids.dev, ino: ids.ino }),
    })
    const failingPostVerifyIo: ExtractSealIo = {
      mkdir: (dirPath) => {
        let cur = ""
        for (const seg of dirPath.split("/").filter(Boolean)) {
          cur = `${cur}/${seg}`
          if (!virtualDirs.has(cur)) virtualDirs.set(cur, { dev: 10, ino: ++nextIno })
        }
      },
      writeFile: (filePath, data, opts) => {
        virtualFiles.set(filePath, {
          bytes: typeof data === "string" ? enc(data) : new Uint8Array(data),
          mode: opts?.mode ?? 0o644,
        })
      },
      chmod: (filePath, mode) => {
        const entry = virtualFiles.get(filePath)
        if (entry !== undefined) entry.mode = mode
      },
      rm: (targetPath) => {
        removedPaths.push(targetPath)
        virtualDirs.delete(targetPath)
        for (const key of [...virtualDirs.keys()]) {
          if (key.startsWith(`${targetPath}/`)) virtualDirs.delete(key)
        }
        for (const key of [...virtualFiles.keys()]) {
          if (key === targetPath || key.startsWith(`${targetPath}/`)) virtualFiles.delete(key)
        }
      },
      rename: (src, dest) => {
        renamedTarget = true
        for (const [d, ids] of [...virtualDirs.entries()]) {
          if (d === src || d.startsWith(`${src}/`)) {
            virtualDirs.delete(d)
            virtualDirs.set(`${dest}${d.slice(src.length)}`, ids)
          }
        }
        for (const [k, v] of [...virtualFiles.entries()]) {
          if (k === src || k.startsWith(`${src}/`)) {
            virtualFiles.delete(k)
            virtualFiles.set(`${dest}${k.slice(src.length)}`, v)
          }
        }
      },
      lstat: (p) => {
        if (renamedTarget && p === `/vroot/base/published/${EXTRACT_SEAL_RECEIPT_FILENAME}`) {
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        }
        const dirIds = virtualDirs.get(p)
        if (dirIds !== undefined) return makeStat(true, 0o755, dirIds)
        const file = virtualFiles.get(p)
        if (file !== undefined) return makeStat(false, file.mode, { dev: 10, ino: 500 })
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      stat: (p) => {
        const dirIds = virtualDirs.get(p)
        if (dirIds !== undefined) return makeStat(true, 0o755, dirIds)
        const file = virtualFiles.get(p)
        if (file !== undefined) return makeStat(false, file.mode, { dev: 10, ino: 500 })
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
      access: (p) => {
        const file = virtualFiles.get(p)
        if (file === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        if ((file.mode & 0o111) === 0) throw Object.assign(new Error(`EACCES: ${p}`), { code: "EACCES" })
      },
      readdir: (dirPath) => {
        if (!virtualDirs.has(dirPath)) throw Object.assign(new Error(`ENOENT: ${dirPath}`), { code: "ENOENT" })
        const prefix = `${dirPath}/`
        const names = new Set<string>()
        for (const p of [...virtualDirs.keys(), ...virtualFiles.keys()]) {
          if (!p.startsWith(prefix)) continue
          const rest = p.slice(prefix.length)
          const slash = rest.indexOf("/")
          names.add(slash === -1 ? rest : rest.slice(0, slash))
        }
        return [...names].sort()
      },
      readFile: (p) => {
        const file = virtualFiles.get(p)
        if (file === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        return file.bytes
      },
      realpath: (p) => {
        if (virtualDirs.has(p) || virtualFiles.has(p)) return p
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
      },
    }

    expect(() =>
      extractAndSealTarGz(tar, {
        targetDir: "/vroot/base/published",
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "linux-x86_64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: tarSha,
        io: failingPostVerifyIo,
      }),
    ).toThrow(/post-rename.*missing_receipt/i)
    expect(removedPaths).toContain("/vroot/base/published")
    expect(virtualDirs.has("/vroot/base/published")).toBe(false)
    expect(virtualFiles.has("/vroot/base/published/antigravity")).toBe(false)

    // (b) Partial IO with custom no-op rename MUST still run post-rename verification (never return an unverified path!) and clean up stageDir.
    const partialTarget = join(root, "partial-noop-rename")
    let partialLstatOnReceipt = false
    const partialIo: ExtractSealIo = {
      lstat: (p) => {
        if (p === join(partialTarget, EXTRACT_SEAL_RECEIPT_FILENAME)) partialLstatOnReceipt = true
        return statSync(p)
      },
    }
    expect(() =>
      extractAndSealTarGz(tar, {
        targetDir: partialTarget,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: tarSha,
        io: partialIo,
        rename: () => {
          // Deliberate no-op: must fail closed in post-rename verification.
        },
      }),
    ).toThrow(/post-rename.*missing_receipt/i)
    expect(existsSync(partialTarget)).toBe(false)
    expect(stageResidueIn(root)).toEqual([])

    // (c) Partial IO with custom rename that delegates to renameSync AND tampers receipt post-rename fails closed and deletes published targetDir.
    const tamperedRenameTarget = join(root, "partial-tampered-rename")
    expect(() =>
      extractAndSealTarGz(tar, {
        targetDir: tamperedRenameTarget,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: tarSha,
        io: partialIo,
        rename: (src, dest) => {
          renameSync(src, dest)
          unlinkSync(join(dest, EXTRACT_SEAL_RECEIPT_FILENAME))
        },
      }),
    ).toThrow(/post-rename.*missing_receipt/i)
    expect(existsSync(tamperedRenameTarget)).toBe(false)
    expect(stageResidueIn(root)).toEqual([])

    // (d) Real rename wrapper with partial IO runs post-verification and succeeds on intact tree.
    const goodCustomTarget = join(root, "partial-good-rename")
    let goodCustomLstatReceipt = false
    const goodRes = extractAndSealTarGz(tar, {
      targetDir: goodCustomTarget,
      registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
      target: "darwin-aarch64",
      cmdRelPath: "./antigravity",
      expectedArchiveSha256: tarSha,
      io: {
        lstat: (p) => {
          if (p === join(goodCustomTarget, EXTRACT_SEAL_RECEIPT_FILENAME)) goodCustomLstatReceipt = true
          return statSync(p)
        },
      },
      rename: (src, dest) => renameSync(src, dest),
    })
    expect(goodCustomLstatReceipt).toBe(true)
    expect(goodRes.cmdPath).toBe(join(goodCustomTarget, "antigravity"))
    expect(existsSync(goodCustomTarget)).toBe(true)
    expect(partialLstatOnReceipt).toBe(false)

    // (e) rename throwing EEXIST/ENOTEMPTY fails closed without clobbering existing targetDir.
    const racedExisting = join(root, "raced-eexist")
    mkdirSync(racedExisting, { recursive: true })
    writeFileSync(join(racedExisting, "keep.txt"), "keep-me")
    expect(() =>
      extractAndSealTarGz(tar, {
        targetDir: racedExisting,
        registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
        target: "darwin-aarch64",
        cmdRelPath: "./antigravity",
        expectedArchiveSha256: tarSha,
        io: {
          lstat: (p) => {
            if (p === racedExisting) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
            return statSync(p)
          },
        },
        rename: () => {
          throw Object.assign(new Error("target exists"), { code: "EEXIST" })
        },
      }),
    ).toThrow(/refusing to overwrite|EEXIST/i)
    expect(readFileSync(join(racedExisting, "keep.txt"), "utf8")).toBe("keep-me")
    expect(stageResidueIn(root)).toEqual([])
  })

  test("M6: rejects colon-bearing NTFS ADS segments and Windows superscript/zero device stems across archive, cmdRelPath, and receipt validation", () => {
    const root = scratch("pass1-m6-windevice-")
    const binBytes = enc("#!/bin/sh\necho ok\n")
    const badEntries = [
      "NUL:stream",
      "sub/CON:foo",
      "foo:bar",
      "lib/a:b.txt",
      "COM\u00B9.exe",
      "COM\u00B2",
      "COM\u00B3.txt",
      "LPT\u00B9",
      "LPT\u00B2.dat",
      "LPT\u00B3.txt",
      "sub/com\u00B9/tool.bin",
      "COM0.exe",
      "LPT0",
    ] as const

    for (let i = 0; i < badEntries.length; i += 1) {
      const bad = badEntries[i]!
      const tar = buildTarGz([
        { name: "./antigravity", content: binBytes, mode: 0o755 },
        { name: bad, content: enc("bad"), mode: 0o644 },
      ])
      expect(
        () =>
          extractAndSealTarGz(tar, {
            targetDir: join(root, `m6-tar-${i}`),
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "linux-x86_64",
            cmdRelPath: "./antigravity",
            expectedArchiveSha256: computeBytesSha256(tar),
          }),
        `archive entry ${JSON.stringify(bad)} must be rejected`,
      ).toThrow(/colon|ADS|reserved|unsafe/i)
    }

    const exeBytes = new Uint8Array([0x4d, 0x5a, 0x01, 0x02])
    const exeSha = computeBytesSha256(exeBytes)
    for (const badCmd of ["./NUL:stream", "./sub/CON:foo", "./COM\u00B9.exe", "./LPT\u00B3.txt", "./foo:bar"]) {
      expect(
        () =>
          extractAndSealRawBinary(exeBytes, {
            targetDir: join(root, "m6-raw"),
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "windows-x86_64",
            cmdRelPath: badCmd,
            expectedArchiveSha256: exeSha,
          }),
        `cmdRelPath ${JSON.stringify(badCmd)} must be rejected`,
      ).toThrow(/colon|ADS|reserved|unsafe/i)
    }

    // Receipt containing colon-bearing or superscript device file keys must fail closed with corrupt_receipt.
    for (let i = 0; i < badEntries.length; i += 1) {
      const badKey = badEntries[i]!
      const receiptDir = join(root, `m6-receipt-${i}`)
      mkdirSync(receiptDir, { recursive: true })
      writeFileSync(join(receiptDir, "antigravity"), binBytes)
      chmodSync(join(receiptDir, "antigravity"), 0o755)
      writeFileSync(
        join(receiptDir, EXTRACT_SEAL_RECEIPT_FILENAME),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "linux-x86_64",
            cmdRelPath: "antigravity",
            archiveSha256: "d".repeat(64),
            sealedAt: "2026-12-26T00:00:00.000Z",
            files: {
              antigravity: computeBytesSha256(binBytes),
              [badKey]: "e".repeat(64),
            },
          },
          null,
          2,
        )}\n`,
      )
      const verdict = verifyExtractAndSealReceipt(receiptDir, {
        expectedArchiveSha256: "d".repeat(64),
        expectedCmdRelPath: "./antigravity",
        expectedTarget: "linux-x86_64",
      })
      expect(verdict.ok, `receipt key ${JSON.stringify(badKey)} must fail`).toBe(false)
      if (!verdict.ok) expect(verdict.reason).toBe("corrupt_receipt")
    }
  })

  test("Pass-2 High #6 (M5): failed post-rename verification refuses to delete an unowned replacement directory (mismatched/missing dev+ino or symlink) while still throwing", () => {
    const binBytes = enc("#!/bin/sh\necho ok\n")
    const tar = buildTarGz([{ name: "./antigravity", content: binBytes, mode: 0o755 }])
    const tarSha = computeBytesSha256(tar)

    const runUnownedReplacementCase = (mode: "different-ino" | "missing-ids" | "symlink") => {
      const virtualDirs = new Map<string, { dev?: number; ino?: number }>([
        ["/vroot", { dev: 10, ino: 1 }],
        ["/vroot/base", { dev: 10, ino: 2 }],
      ])
      const virtualSymlinks = new Set<string>()
      const virtualFiles = new Map<string, { bytes: Uint8Array; mode: number }>()
      const removedPaths: string[] = []
      let nextIno = 100
      const makeStat = (isDir: boolean, fileMode: number, ids?: { dev?: number; ino?: number }, isSym = false) => ({
        isFile: () => !isDir && !isSym,
        isDirectory: () => isDir && !isSym,
        isSymbolicLink: () => isSym,
        isFIFO: () => false,
        isSocket: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        mode: fileMode,
        ...(ids?.dev === undefined ? {} : { dev: ids.dev }),
        ...(ids?.ino === undefined ? {} : { ino: ids.ino }),
      })
      const io: ExtractSealIo = {
        mkdir: (dirPath) => {
          let cur = ""
          for (const seg of dirPath.split("/").filter(Boolean)) {
            cur = `${cur}/${seg}`
            if (!virtualDirs.has(cur)) virtualDirs.set(cur, { dev: 10, ino: ++nextIno })
          }
        },
        writeFile: (filePath, data, opts) => {
          virtualFiles.set(filePath, {
            bytes: typeof data === "string" ? enc(data) : new Uint8Array(data),
            mode: opts?.mode ?? 0o644,
          })
        },
        chmod: (filePath, fileMode) => {
          const entry = virtualFiles.get(filePath)
          if (entry !== undefined) entry.mode = fileMode
        },
        rm: (targetPath) => {
          removedPaths.push(targetPath)
          virtualDirs.delete(targetPath)
          virtualSymlinks.delete(targetPath)
          for (const key of [...virtualDirs.keys()]) {
            if (key.startsWith(`${targetPath}/`)) virtualDirs.delete(key)
          }
          for (const key of [...virtualFiles.keys()]) {
            if (key === targetPath || key.startsWith(`${targetPath}/`)) virtualFiles.delete(key)
          }
        },
        rename: (src, dest) => {
          // Simulate another owner replacing targetDir right after rename completes.
          for (const key of [...virtualDirs.keys()]) {
            if (key === src || key.startsWith(`${src}/`)) virtualDirs.delete(key)
          }
          for (const key of [...virtualFiles.keys()]) {
            if (key === src || key.startsWith(`${src}/`)) virtualFiles.delete(key)
          }
          if (mode === "symlink") {
            virtualSymlinks.add(dest)
          } else if (mode === "missing-ids") {
            virtualDirs.set(dest, {})
            virtualFiles.set(`${dest}/unowned.txt`, { bytes: enc("keep-me"), mode: 0o644 })
          } else {
            virtualDirs.set(dest, { dev: 10, ino: 999_999 })
            virtualFiles.set(`${dest}/unowned.txt`, { bytes: enc("keep-me"), mode: 0o644 })
          }
        },
        lstat: (p) => {
          if (virtualSymlinks.has(p)) return makeStat(false, 0o777, { dev: 10, ino: 888_888 }, true)
          const dirMeta = virtualDirs.get(p)
          if (dirMeta !== undefined) return makeStat(true, 0o755, dirMeta)
          const file = virtualFiles.get(p)
          if (file !== undefined) return makeStat(false, file.mode, { dev: 10, ino: 500 })
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        },
        stat: (p) => {
          const dirMeta = virtualDirs.get(p)
          if (dirMeta !== undefined) return makeStat(true, 0o755, dirMeta)
          const file = virtualFiles.get(p)
          if (file !== undefined) return makeStat(false, file.mode, { dev: 10, ino: 500 })
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        },
        access: (p) => {
          const file = virtualFiles.get(p)
          if (file === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
          if ((file.mode & 0o111) === 0) throw Object.assign(new Error(`EACCES: ${p}`), { code: "EACCES" })
        },
        readdir: (dirPath) => {
          if (!virtualDirs.has(dirPath)) throw Object.assign(new Error(`ENOENT: ${dirPath}`), { code: "ENOENT" })
          const prefix = `${dirPath}/`
          const names = new Set<string>()
          for (const p of [...virtualDirs.keys(), ...virtualFiles.keys()]) {
            if (!p.startsWith(prefix)) continue
            const rest = p.slice(prefix.length)
            const slash = rest.indexOf("/")
            names.add(slash === -1 ? rest : rest.slice(0, slash))
          }
          return [...names].sort()
        },
        readFile: (p) => {
          const file = virtualFiles.get(p)
          if (file === undefined) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
          return file.bytes
        },
        realpath: (p) => {
          if (virtualDirs.has(p) || virtualFiles.has(p) || virtualSymlinks.has(p)) return p
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        },
      }
      expect(
        () =>
          extractAndSealTarGz(tar, {
            targetDir: "/vroot/base/published",
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "linux-x86_64",
            cmdRelPath: "./antigravity",
            expectedArchiveSha256: tarSha,
            io,
          }),
        `mode=${mode}`,
      ).toThrow(/ownership drift/i)
      expect(removedPaths, `mode=${mode} must NOT delete unowned target`).not.toContain("/vroot/base/published")
      if (mode !== "symlink") {
        expect(virtualFiles.has("/vroot/base/published/unowned.txt"), `mode=${mode} preserves unowned file`).toBe(true)
      }
    }

    runUnownedReplacementCase("different-ino")
    runUnownedReplacementCase("missing-ids")
    runUnownedReplacementCase("symlink")
  })

  test("Pass-2 Medium #7 (M6): rejects Windows reserved device stems with Unicode line/paragraph separators (\\u2028/\\u2029) across archive, cmdRelPath, and receipt validation", () => {
    const root = scratch("pass2-m6-unicode-sep-")
    const binBytes = enc("#!/bin/sh\necho ok\n")
    const badEntries = [
      "COM1.\u2028",
      "CON.foo\u2028bar",
      "LPT1.\u2029",
      "NUL.a\u2029b",
      "sub/COM1.\u2028",
      "sub/CON.foo\u2028bar/x.txt",
      "normal\u2028name.txt",
      "normal\u2029name.txt",
    ] as const

    for (let i = 0; i < badEntries.length; i += 1) {
      const bad = badEntries[i]!
      const tar = buildTarGz([
        { name: "./antigravity", content: binBytes, mode: 0o755 },
        { name: bad, content: enc("bad"), mode: 0o644 },
      ])
      expect(
        () =>
          extractAndSealTarGz(tar, {
            targetDir: join(root, `m6-u-tar-${i}`),
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "linux-x86_64",
            cmdRelPath: "./antigravity",
            expectedArchiveSha256: computeBytesSha256(tar),
          }),
        `archive entry ${JSON.stringify(bad)} must be rejected`,
      ).toThrow(/reserved|unsafe/i)
    }

    const exeBytes = new Uint8Array([0x4d, 0x5a, 0x01, 0x02])
    const exeSha = computeBytesSha256(exeBytes)
    for (const badCmd of ["./COM1.\u2028", "./CON.foo\u2028bar", "./LPT1.\u2029"]) {
      expect(
        () =>
          extractAndSealRawBinary(exeBytes, {
            targetDir: join(root, "m6-u-raw"),
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "windows-x86_64",
            cmdRelPath: badCmd,
            expectedArchiveSha256: exeSha,
          }),
        `cmdRelPath ${JSON.stringify(badCmd)} must be rejected`,
      ).toThrow(/reserved|unsafe/i)
    }

    for (let i = 0; i < badEntries.length; i += 1) {
      const badKey = badEntries[i]!
      const receiptDir = join(root, `m6-u-receipt-${i}`)
      mkdirSync(receiptDir, { recursive: true })
      writeFileSync(join(receiptDir, "antigravity"), binBytes)
      chmodSync(join(receiptDir, "antigravity"), 0o755)
      writeFileSync(
        join(receiptDir, EXTRACT_SEAL_RECEIPT_FILENAME),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            registrySnapshotRef: "acp-registry@v2026.12.25-d934b25",
            target: "linux-x86_64",
            cmdRelPath: "antigravity",
            archiveSha256: "d".repeat(64),
            sealedAt: "2026-12-26T00:00:00.000Z",
            files: {
              antigravity: computeBytesSha256(binBytes),
              [badKey]: "e".repeat(64),
            },
          },
          null,
          2,
        )}\n`,
      )
      const verdict = verifyExtractAndSealReceipt(receiptDir, {
        expectedArchiveSha256: "d".repeat(64),
        expectedCmdRelPath: "./antigravity",
        expectedTarget: "linux-x86_64",
      })
      expect(verdict.ok, `receipt key ${JSON.stringify(badKey)} must fail`).toBe(false)
      if (!verdict.ok) expect(verdict.reason).toBe("corrupt_receipt")
    }
  })
})
