import { afterEach, describe, expect, test } from "bun:test"
import { BASELINE_TIMEOUT_MS } from "./support/timeouts"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { gzipSync } from "node:zlib"
import { collectBaseline, developmentBaselineSchema, evaluateBaseline } from "../scripts/check-baseline"
import { FAKE_BIN, fakeEngineSpawn } from "./support/engine"
import {
  SUPPORTED_TARGETS,
  atomicRenameWithRetry,
  computeBytesSha256,
  extractFixedTarGzMembers,
  isStrictPathDescendant,
  isWindowsPlatform,
  isWslEnvironment,
  normalizeSpawnArgv,
  pathExtensions,
  pathSearchCandidates,
  probeExecutableFile,
  probeProcessIdentity,
  resolveCrossOsEnv,
  terminateSubprocess,
  verifyExecutableFile,
  type CrossOsEnv,
  type PlatformIo,
  type SupportedTargetKey,
} from "../src/cross-os-platform"
import { createProcessOwnership } from "../src/process-ownership"
import { enc, fakeIo } from "./support/cross-os-fs"

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix = "acp-v2-17-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const TARGET_PLATFORM: Record<SupportedTargetKey, "darwin" | "linux" | "win32"> = {
  "darwin-arm64": "darwin",
  "darwin-x64": "darwin",
  "linux-x64": "linux",
  "linux-arm64": "linux",
  "win32-x64": "win32",
  "win32-arm64": "win32",
}

const ctxFor = (target: SupportedTargetKey, env: Record<string, string | undefined>, homedir?: string): CrossOsEnv => {
  const platform = TARGET_PLATFORM[target]
  const arch = target.endsWith("arm64") ? "arm64" : "x64"
  return resolveCrossOsEnv({ platform, arch, env, homedir })
}

const verifiedWinIo = (entries: Record<string, Uint8Array>): PlatformIo => {
  const map = new Map(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    stat: (filePath: string) => {
      if (!map.has(filePath.toLowerCase())) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        isFIFO: () => false,
        isSocket: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        mode: 0o100755,
      }
    },
    readHead: (filePath: string) => {
      const bytes = map.get(filePath.toLowerCase())
      if (bytes === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      return bytes
    },
  }
}

const MZ_PE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])

describe("ACP-V2-17 Slice 1: Windows .ps1 shims, windowsHide, taskkill race, Win11 wmic fallback, WSL MZ/PE, atomicRenameWithRetry, and process-ownership pathFor", () => {
  test("PATHEXT prefers .COM/.EXE/.BAT/.CMD over .PS1 and admits explicit .ps1 shims on win32", () => {
    expect(pathExtensions({ PATHEXT: ".PS1;.CMD;.EXE" }, "win32")).toEqual([".CMD", ".EXE", ".PS1"])
    expect(pathExtensions({ PATHEXT: ".COM;.PS1;.EXE;.BAT;.CMD" }, "win32")).toEqual([".COM", ".EXE", ".BAT", ".CMD", ".PS1"])

    const winCtx = ctxFor("win32-x64", {
      USERPROFILE: "C:\\Users\\dev",
      PATH: "C:\\tools",
      PATHEXT: ".PS1;.EXE;.CMD",
    })
    expect(pathSearchCandidates("devin", "C:\\work", winCtx)).toEqual([
      "C:\\tools\\devin.EXE",
      "C:\\tools\\devin.CMD",
      "C:\\tools\\devin.PS1",
    ])

    const ps1Io = fakeIo({
      "C:\\tools\\devin.ps1": { kind: "file", bytes: enc("Write-Output 'ok'\r\n"), mode: 0o777 },
      "C:\\tools\\empty.ps1": { kind: "file", bytes: enc(""), mode: 0o777 },
    })
    const defaultWinCtx = ctxFor("win32-arm64", { USERPROFILE: "C:\\Users\\dev" })
    expect(probeExecutableFile("C:\\tools\\devin.ps1", defaultWinCtx, ps1Io)).toEqual({ ok: true })
    expect(verifyExecutableFile("C:\\tools\\devin.ps1", defaultWinCtx, ps1Io)).toEqual({ ok: true })
    expect(verifyExecutableFile("C:\\tools\\empty.ps1", defaultWinCtx, ps1Io)).toMatchObject({
      ok: false,
      reason: "malformed_header",
    })
  }, BASELINE_TIMEOUT_MS)

  test("normalizeSpawnArgv wraps Windows .ps1 via pwsh.exe / powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File across all 6 targets", () => {
    for (const target of SUPPORTED_TARGETS) {
      const win = TARGET_PLATFORM[target] === "win32"
      const ctx = ctxFor(target, {
        USERPROFILE: "C:\\Users\\dev",
        HOME: "/home/dev",
        PATH: win ? "C:\\Program Files\\PowerShell\\7;C:\\Windows\\System32\\WindowsPowerShell\\v1.0" : "/usr/bin",
        SystemRoot: "C:\\Windows",
      })
      const io = verifiedWinIo({
        "C:\\Program Files\\PowerShell\\7\\pwsh.exe": MZ_PE,
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe": MZ_PE,
      })
      const result = normalizeSpawnArgv(["C:\\tools\\devin.ps1", "acp", "--flag", "a&b|c"], ctx, io)
      if (win) {
        expect(result).toEqual([
          "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          "C:\\tools\\devin.ps1",
          "acp",
          "--flag",
          "a&b|c",
        ])
      } else {
        expect(result).toEqual(["C:\\tools\\devin.ps1", "acp", "--flag", "a&b|c"])
      }
    }

    // Falls back to %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe when pwsh is absent.
    const fallbackCtx = ctxFor("win32-x64", { SystemRoot: "C:\\Windows", PATH: "" })
    const psOnlyIo = verifiedWinIo({
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe": MZ_PE,
    })
    expect(normalizeSpawnArgv(["C:\\tools\\agy.PS1", "acp"], fallbackCtx, psOnlyIo)).toEqual([
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      "C:\\tools\\agy.PS1",
      "acp",
    ])

    // Rejects NUL bytes fail-closed and rejects missing PowerShell binaries fail-closed.
    expect(() => normalizeSpawnArgv(["C:\\tools\\agy.ps1", "bad\0arg"], fallbackCtx, psOnlyIo)).toThrow(/control character|null/i)
    expect(() => normalizeSpawnArgv(["C:\\tools\\agy.ps1"], ctxFor("win32-x64", {}), verifiedWinIo({}))).toThrow(/powershell/i)
  }, BASELINE_TIMEOUT_MS)

  test("terminateSubprocess resolves %SystemRoot%\\System32\\taskkill.exe and handles exit 128 already-exited race cleanly", async () => {
    const taskkills: string[][] = []
    const killCalls: Array<string | number | undefined> = []
    let resolveExit: (code: number) => void = () => {}
    const exited = new Promise<number>((resolve) => {
      resolveExit = resolve
    })
    const proc = {
      pid: 4242,
      exited,
      kill: (sig?: number | NodeJS.Signals) => {
        killCalls.push(sig)
      },
    }
    const receipt = await terminateSubprocess(proc, {
      graceMs: 250,
      ctx: { platform: "win32", env: { SystemRoot: "C:\\Windows" } },
      probePid: () => "dead",
      runTaskkill: async (argv) => {
        taskkills.push([...argv])
        // Simulate process exiting right before taskkill runs: exit code 128 ("not found").
        throw Object.assign(new Error('ERROR: The process "4242" not found.'), { code: 128 })
      },
    })
    expect(taskkills).toEqual([["C:\\Windows\\System32\\taskkill.exe", "/PID", "4242", "/T"]])
    expect(killCalls).toEqual([])
    expect(receipt).toEqual({ cleared: true, escalated: false, survivors: [] })
    resolveExit(0)
  }, BASELINE_TIMEOUT_MS)

  test("probeProcessIdentity uses Get-CimInstance primary without calling wmic and returns undefined cleanly on Win11 24H2+ when wmic is absent", async () => {
    const invoked: string[] = []

    // Case 1: PowerShell Get-CimInstance answers -> wmic is never called.
    const found = await probeProcessIdentity(
      4242,
      { SystemRoot: "C:\\Windows" },
      "win32",
      async (file, args) => {
        invoked.push(file)
        expect(args.join(" ")).toContain("Get-CimInstance")
        return { ok: true, stdout: '{"c":"2026-12-07T01:02:03.0000000Z","l":"C:\\\\bin\\\\devin.exe acp"}' }
      },
    )
    expect(found).toEqual({ startedAt: "2026-12-07T01:02:03.0000000Z", command: "C:\\bin\\devin.exe acp" })
    expect(invoked.every((cmd) => !/wmic/i.test(cmd))).toBe(true)

    // Case 2: PowerShell runs and returns empty stdout (process gone) -> returns undefined without calling wmic.
    const emptyInvoked: string[] = []
    const gone = await probeProcessIdentity(
      4242,
      { SystemRoot: "C:\\Windows" },
      "win32",
      async (file) => {
        emptyInvoked.push(file)
        return { ok: true, stdout: "" }
      },
    )
    expect(gone).toBeUndefined()
    expect(emptyInvoked.every((cmd) => !/wmic/i.test(cmd))).toBe(true)

    // Case 3: Neither PowerShell nor wmic exists (Win11 24H2+ minimal env) -> returns undefined cleanly.
    const absent = await probeProcessIdentity(
      4242,
      { SystemRoot: "C:\\Windows" },
      "win32",
      async () => ({ ok: false, code: "ENOENT", stdout: "" }),
    )
    expect(absent).toBeUndefined()
  }, BASELINE_TIMEOUT_MS)

  test("WSL detection admits Windows MZ/PE executables under linux with WSL_DISTRO_NAME/WSL_INTEROP while rejecting on pure linux/darwin", () => {
    const wslDistroCtx = ctxFor("linux-x64", { HOME: "/home/dev", WSL_DISTRO_NAME: "Ubuntu" })
    const wslInteropCtx = ctxFor("linux-arm64", { HOME: "/home/dev", WSL_INTEROP: "/run/WSL/123_interop" })
    const pureLinuxCtx = ctxFor("linux-x64", { HOME: "/home/dev" })
    const darwinWithWslVarCtx = ctxFor("darwin-arm64", { HOME: "/Users/dev", WSL_DISTRO_NAME: "Ubuntu" })

    expect(isWslEnvironment(wslDistroCtx)).toBe(true)
    expect(isWslEnvironment(wslInteropCtx)).toBe(true)
    expect(isWslEnvironment(pureLinuxCtx)).toBe(false)
    expect(isWslEnvironment(darwinWithWslVarCtx)).toBe(false)

    const mzIo = fakeIo({
      "/mnt/c/Users/dev/bin/devin.exe": { kind: "file", bytes: MZ_PE, mode: 0o755 },
      "/mnt/c/Users/dev/bin/not-exe.bin": { kind: "file", bytes: enc("plain-text"), mode: 0o755 },
    })

    expect(verifyExecutableFile("/mnt/c/Users/dev/bin/devin.exe", wslDistroCtx, mzIo)).toEqual({ ok: true })
    expect(verifyExecutableFile("/mnt/c/Users/dev/bin/devin.exe", wslInteropCtx, mzIo)).toEqual({ ok: true })
    expect(verifyExecutableFile("/mnt/c/Users/dev/bin/not-exe.bin", wslDistroCtx, mzIo)).toMatchObject({
      ok: false,
      reason: "malformed_header",
    })
    expect(verifyExecutableFile("/mnt/c/Users/dev/bin/devin.exe", pureLinuxCtx, mzIo)).toMatchObject({
      ok: false,
      reason: "malformed_header",
    })
    expect(verifyExecutableFile("/mnt/c/Users/dev/bin/devin.exe", darwinWithWslVarCtx, mzIo)).toMatchObject({
      ok: false,
      reason: "malformed_header",
    })
  }, BASELINE_TIMEOUT_MS)

  test("atomicRenameWithRetry retries EPERM/EBUSY on win32 with bounded backoff and fails immediately on non-retryable or POSIX errors", () => {
    const dir = scratchDir("acp-v2-17-rename-")
    const src = join(dir, "tmp.json")
    const dest = join(dir, "final.json")
    writeFileSync(src, '{"ok":true}\n', "utf8")

    const sleeps: number[] = []
    let calls = 0
    atomicRenameWithRetry(src, dest, {
      platform: "win32",
      maxAttempts: 5,
      baseDelayMs: 10,
      sleep: (ms: number) => {
        sleeps.push(ms)
      },
      rename: (from: string, to: string) => {
        calls += 1
        if (calls === 1) throw Object.assign(new Error("locked"), { code: "EPERM" })
        if (calls === 2) throw Object.assign(new Error("busy"), { code: "EBUSY" })
        writeFileSync(to, readFileSync(from, "utf8"), "utf8")
        rmSync(from, { force: true })
      },
    })
    expect(calls).toBe(3)
    expect(sleeps).toEqual([10, 20])
    expect(existsSync(dest)).toBe(true)
    expect(readFileSync(dest, "utf8")).toBe('{"ok":true}\n')

    // On POSIX, EPERM fails immediately without retrying.
    let posixCalls = 0
    expect(() => {
      atomicRenameWithRetry(src, dest, {
        platform: "linux",
        maxAttempts: 5,
        sleep: () => {},
        rename: () => {
          posixCalls += 1
          throw Object.assign(new Error("nope"), { code: "EPERM" })
        },
      })
    }).toThrow("nope")
    expect(posixCalls).toBe(1)

    // Non-retryable ENOENT fails immediately on win32 without retrying.
    let winNonRetryCalls = 0
    expect(() => {
      atomicRenameWithRetry(src, dest, {
        platform: "win32",
        maxAttempts: 5,
        sleep: () => {},
        rename: () => {
          winNonRetryCalls += 1
          throw Object.assign(new Error("missing"), { code: "ENOENT" })
        },
      })
    }).toThrow("missing")
    expect(winNonRetryCalls).toBe(1)
  }, BASELINE_TIMEOUT_MS)

  test("createProcessOwnership builds storeDir with target platform separators via pathFor", () => {
    const winOwnership = createProcessOwnership({
      ctx: ctxFor("win32-x64", { USERPROFILE: "C:\\Users\\dev" }),
      runId: "run-win-store",
      report: () => {},
    })
    expect(winOwnership.storeDir).toBe("C:\\Users\\dev\\.local\\share\\opencode\\hivemind-steward-oc-devin\\owned-processes")

    const linuxOwnership = createProcessOwnership({
      ctx: ctxFor("linux-arm64", { HOME: "/home/dev" }),
      runId: "run-linux-store",
      report: () => {},
    })
    expect(linuxOwnership.storeDir).toBe("/home/dev/.local/share/opencode/hivemind-steward-oc-devin/owned-processes")
  }, BASELINE_TIMEOUT_MS)

  test("defaultVersionRunner passes windowsHide: true on child spawns", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "cross-os-process.mjs"), "utf8")
    const runnerBlock = src.slice(src.indexOf("const defaultVersionRunner"))
    expect(runnerBlock).toContain("windowsHide: true")
  }, BASELINE_TIMEOUT_MS)

  test("isStrictPathDescendant rejects Windows UNC paths under rooted backslash '\\' while admitting valid UNC descendants", () => {
    expect(isStrictPathDescendant("\\\\server\\share\\x", "\\", "win32")).toBe(false)
    expect(isStrictPathDescendant("\\\\?\\C:\\dir\\x", "\\", "win32")).toBe(false)
    expect(isStrictPathDescendant("\\\\server\\share\\sub\\x", "\\\\server\\share", "win32")).toBe(true)
    expect(isStrictPathDescendant("\\\\SERVER\\SHARE\\sub\\x", "\\\\server\\share\\", "win32")).toBe(true)
    expect(isStrictPathDescendant("\\\\server\\other\\x", "\\\\server\\share", "win32")).toBe(false)
    expect(isStrictPathDescendant("\\\\server\\share", "\\\\server\\share", "win32")).toBe(false)
    expect(isStrictPathDescendant("\\sub\\x", "\\", "win32")).toBe(true)
  }, BASELINE_TIMEOUT_MS)
})

interface TarFixtureEntry {
  readonly name: string
  readonly prefix?: string
  readonly typeflag?: string
  readonly content?: Uint8Array
  readonly linkname?: string
  readonly corruptChecksum?: boolean
  readonly blankChecksumZeroSignedSum?: boolean
  readonly overrideSize?: number
}

const buildTar = (entries: readonly TarFixtureEntry[]): Uint8Array => {
  const blocks: Uint8Array[] = []
  for (const entry of entries) {
    const header = new Uint8Array(512)
    const content = entry.content ?? new Uint8Array(0)
    const size = entry.overrideSize ?? content.length
    const writeAscii = (offset: number, maxLen: number, text: string) => {
      const encoded = Buffer.from(text, "utf8")
      header.set(encoded.subarray(0, maxLen), offset)
    }
    writeAscii(0, 100, entry.name)
    writeAscii(100, 8, "0000755\0")
    writeAscii(108, 8, "0000000\0")
    writeAscii(116, 8, "0000000\0")
    writeAscii(124, 12, `${size.toString(8).padStart(11, "0")}\0`)
    writeAscii(136, 12, "00000000000\0")
    header.fill(0x20, 148, 156)
    const tf = entry.typeflag ?? "0"
    header[156] = tf.charCodeAt(0)
    if (entry.linkname !== undefined) writeAscii(157, 100, entry.linkname)
    writeAscii(257, 6, "ustar\0")
    writeAscii(263, 2, "00")
    if (entry.prefix !== undefined) writeAscii(345, 155, entry.prefix)
    if (entry.blankChecksumZeroSignedSum) {
      let signedSum = 0
      for (let i = 0; i < 512; i += 1) {
        const b = header[i]!
        signedSum += b > 127 ? b - 256 : b
      }
      // Balance unused uname/gname bytes (265..328) with negative signed bytes so signedSum === 0 while checksum stays blank spaces.
      let pos = 265
      while (signedSum > 0 && pos < 329) {
        const dec = Math.min(signedSum, 128)
        header[pos] = 256 - dec
        signedSum -= dec
        pos += 1
      }
    } else {
      let sum = 0
      for (let i = 0; i < 512; i += 1) sum += header[i]!
      if (entry.corruptChecksum) sum += 17
      writeAscii(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `)
    }
    blocks.push(header)
    if (content.length > 0) {
      const paddedLen = Math.ceil(content.length / 512) * 512
      const dataBlock = new Uint8Array(paddedLen)
      dataBlock.set(content, 0)
      blocks.push(dataBlock)
    }
  }
  blocks.push(new Uint8Array(1024))
  return Buffer.concat(blocks)
}

const buildTarGz = (entries: readonly TarFixtureEntry[]): Uint8Array => new Uint8Array(gzipSync(buildTar(entries)))

describe("ACP-V2-17 Slice 2: Bounded pure-Node extractFixedTarGzMembers (CS-SEC-03)", () => {
  test("extracts allowlisted regular files (including ./ prefix and ustar prefix) in requested order and verifies archive SHA-256", () => {
    const binBytes = enc("#!/bin/sh\necho ok\n")
    const helperBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])
    const nestedBytes = enc("nested-payload")
    const archive = buildTarGz([
      { name: "./", typeflag: "5" },
      { name: "./agy_acp_server.par", content: binBytes },
      { name: "localharness_external", content: helperBytes },
      { name: "ignored.txt", content: enc("skip-me") },
      { name: "tool", prefix: "bin", content: nestedBytes },
    ])
    const sha = computeBytesSha256(archive)

    const extracted = extractFixedTarGzMembers(
      archive,
      ["localharness_external", "agy_acp_server.par", "bin/tool"],
      { expectedArchiveSha256: sha, maxMemberBytes: 1024, maxTotalBytes: 4096 },
    )
    expect(extracted).toEqual([
      { name: "localharness_external", bytes: helperBytes },
      { name: "agy_acp_server.par", bytes: binBytes },
      { name: "bin/tool", bytes: nestedBytes },
    ])

    expect(() =>
      extractFixedTarGzMembers(archive, ["agy_acp_server.par"], {
        expectedArchiveSha256: "0".repeat(64),
      }),
    ).toThrow(/digest/i)
  }, BASELINE_TIMEOUT_MS)

  test("rejects traversal, absolute paths, symlinks, hardlinks, devices, directories, oversized payloads, and malformed archives", () => {
    const good = buildTarGz([{ name: "ok.bin", content: enc("hello") }])
    expect(() => extractFixedTarGzMembers(good, ["../escape"])).toThrow(/member name|traversal|unsafe/i)
    expect(() => extractFixedTarGzMembers(good, ["/etc/passwd"])).toThrow(/member name|absolute|unsafe/i)
    expect(() => extractFixedTarGzMembers(good, ["missing.bin"])).toThrow(/missing/i)

    const traversalArchive = buildTarGz([
      { name: "ok.bin", content: enc("hello") },
      { name: "../evil.bin", content: enc("pwn") },
    ])
    expect(() => extractFixedTarGzMembers(traversalArchive, ["ok.bin"])).toThrow(/traversal|unsafe/i)

    const absoluteArchive = buildTarGz([
      { name: "/etc/passwd", content: enc("root:x:0:0") },
      { name: "ok.bin", content: enc("hello") },
    ])
    expect(() => extractFixedTarGzMembers(absoluteArchive, ["ok.bin"])).toThrow(/absolute|unsafe/i)

    const symlinkArchive = buildTarGz([
      { name: "ok.bin", typeflag: "2", linkname: "/etc/passwd" },
    ])
    expect(() => extractFixedTarGzMembers(symlinkArchive, ["ok.bin"])).toThrow(/symlink/i)

    const hardlinkArchive = buildTarGz([
      { name: "ok.bin", typeflag: "1", linkname: "/etc/passwd" },
    ])
    expect(() => extractFixedTarGzMembers(hardlinkArchive, ["ok.bin"])).toThrow(/hardlink/i)

    const deviceArchive = buildTarGz([
      { name: "devnull", typeflag: "3" },
      { name: "ok.bin", content: enc("hello") },
    ])
    expect(() => extractFixedTarGzMembers(deviceArchive, ["ok.bin"])).toThrow(/device|unsupported/i)

    const dirAsMember = buildTarGz([{ name: "ok.bin", typeflag: "5" }])
    expect(() => extractFixedTarGzMembers(dirAsMember, ["ok.bin"])).toThrow(/not a regular file|directory/i)

    const bigArchive = buildTarGz([{ name: "big.bin", content: new Uint8Array(2048).fill(0x41) }])
    expect(() => extractFixedTarGzMembers(bigArchive, ["big.bin"], { maxMemberBytes: 1024 })).toThrow(/bound|exceeds/i)
    expect(() => extractFixedTarGzMembers(bigArchive, ["big.bin"], { maxTotalBytes: 1024 })).toThrow(/bound|exceeds/i)

    // Gzip bomb exceeds decompressed stream bound before allocating giant tar buffers.
    const bomb = new Uint8Array(gzipSync(new Uint8Array(256 * 1024)))
    expect(() =>
      extractFixedTarGzMembers(bomb, ["ok.bin"], { maxDecompressedBytes: 16 * 1024 }),
    ).toThrow(/bound|exceeds|gzip/i)

    // Malformed gzip payload and corrupt tar header checksum fail closed.
    expect(() => extractFixedTarGzMembers(enc("not-a-gzip-stream"), ["ok.bin"])).toThrow(/gzip/i)
    const badChecksum = buildTarGz([{ name: "ok.bin", content: enc("hello"), corruptChecksum: true }])
    expect(() => extractFixedTarGzMembers(badChecksum, ["ok.bin"])).toThrow(/checksum/i)

    // Duplicate entry for an allowlisted member fails closed.
    const dupArchive = buildTarGz([
      { name: "ok.bin", content: enc("first") },
      { name: "ok.bin", content: enc("second") },
    ])
    expect(() => extractFixedTarGzMembers(dupArchive, ["ok.bin"])).toThrow(/duplicate/i)
  }, BASELINE_TIMEOUT_MS)

  test("parses PAX records by UTF-8 byte length and fails closed on multi-byte UTF-8 traversal, malformed PAX, blank size=, typeflag g, and blank checksums", () => {
    // Multi-byte UTF-8 PAX record (`é` is 2 bytes in UTF-8, 1 UTF-16 code unit):
    // `"14 comment=é\n"` is exactly 14 UTF-8 bytes, followed by `"16 path=../evil\n"` (16 bytes).
    const utf8TraversalPax = buildTarGz([
      { name: "pax.hdr", typeflag: "x", content: Buffer.from("14 comment=é\n16 path=../evil\n", "utf8") },
      { name: "ok.bin", content: enc("hello") },
    ])
    expect(() => extractFixedTarGzMembers(utf8TraversalPax, ["ok.bin"])).toThrow(/traversal|unsafe/i)

    // Positive control: valid multi-byte UTF-8 PAX followed by valid path override extracts cleanly.
    const utf8ValidPax = buildTarGz([
      { name: "pax.hdr", typeflag: "x", content: Buffer.from("14 comment=é\n18 path=bin/ok.js\n", "utf8") },
      { name: "placeholder", content: enc("valid-payload") },
    ])
    expect(extractFixedTarGzMembers(utf8ValidPax, ["bin/ok.js"])).toEqual([
      { name: "bin/ok.js", bytes: enc("valid-payload") },
    ])

    // Malformed PAX records MUST fail closed rather than silently breaking.
    for (const badPax of [
      "20 path=ok.bin\n",
      "garbage-no-space\n",
      "14 path=ok.bin",
      "10 noequals\n",
      "0 \n",
      "08 a=b\n",
    ]) {
      const archive = buildTarGz([
        { name: "pax.hdr", typeflag: "x", content: Buffer.from(badPax, "utf8") },
        { name: "ok.bin", content: enc("hello") },
      ])
      expect(() => extractFixedTarGzMembers(archive, ["ok.bin"])).toThrow(/PAX/i)
    }

    // Blank `size=` PAX override MUST fail closed (never coerced to 0).
    const blankSizePax = buildTarGz([
      { name: "pax.hdr", typeflag: "x", content: Buffer.from("8 size=\n", "utf8") },
      { name: "ok.bin", content: enc("hello") },
    ])
    expect(() => extractFixedTarGzMembers(blankSizePax, ["ok.bin"])).toThrow(/PAX.*size/i)

    // Unsupported global PAX header (`typeflag === "g"`) MUST fail closed.
    const globalPax = buildTarGz([
      { name: "global.pax", typeflag: "g", content: Buffer.from("15 path=ok.bin\n", "utf8") },
      { name: "ok.bin", content: enc("hello") },
    ])
    expect(() => extractFixedTarGzMembers(globalPax, ["ok.bin"])).toThrow(/global PAX|unsupported/i)

    // All-blank checksum field MUST fail closed even when signed byte sum equals 0.
    const blankChecksum = buildTarGz([
      { name: "ok.bin", content: enc("hello"), blankChecksumZeroSignedSum: true },
    ])
    expect(() => extractFixedTarGzMembers(blankChecksum, ["ok.bin"])).toThrow(/checksum/i)
  }, BASELINE_TIMEOUT_MS)
})

const REPO_ROOT = resolve(import.meta.dir, "..")
const INSTALLER_PATH = join(REPO_ROOT, "bin", "hmoc-steward-acp.mjs")

const writeStubExe = (dir: string, name: string, body = "#!/bin/sh\nexit 0\n"): string => {
  mkdirSync(dir, { recursive: true })
  const target = join(dir, name)
  writeFileSync(target, body, { mode: 0o755 })
  return target
}

describe("ACP-V2-17 Slice 3: Installer portability (bin/hmoc-steward-acp.mjs)", () => {
  test.skipIf(isWindowsPlatform())("honors OPENCODE_CONFIG_DIR via resolveGlobalOpenCodeConfigDir and resolves ~/.opencode/bin/opencode fallback", () => {
    const dir = scratchDir("acp-v2-17-inst-fallback-")
    const emptyBin = join(dir, "empty-bin")
    const home = join(dir, "home")
    const xdgConfig = join(dir, "xdg-config")
    const xdgData = join(dir, "xdg-data")
    const overrideConfigDir = join(dir, "custom-opencode-config")
    mkdirSync(emptyBin, { recursive: true })
    mkdirSync(xdgConfig, { recursive: true })
    mkdirSync(xdgData, { recursive: true })

    // Place opencode ONLY in ~/.opencode/bin/opencode (absent from PATH), and devin in ~/.local/bin/devin.
    const fallbackOpencode = writeStubExe(join(home, ".opencode", "bin"), "opencode", "#!/bin/sh\necho 'opencode v2.4.5'\n")
    writeStubExe(join(home, ".local", "bin"), "devin", "#!/bin/sh\necho 'devin 3000.16.16'\n")

    const env = {
      PATH: emptyBin,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      OPENCODE_CONFIG_DIR: overrideConfigDir,
    }
    const res = spawnSync(process.execPath, [INSTALLER_PATH], { env, encoding: "utf8" })
    expect(res.status, res.stderr).toBe(0)
    expect(existsSync(join(overrideConfigDir, "opencode.json"))).toBe(true)
    expect(existsSync(join(xdgConfig, "opencode", "opencode.json"))).toBe(false)
    expect(readFileSync(join(overrideConfigDir, "opencode.json"), "utf8")).toContain("hmoc-steward-acp")

    const check = spawnSync(process.execPath, [INSTALLER_PATH, "--check"], { env, encoding: "utf8" })
    expect(check.status, check.stderr).toBe(0)
    expect(check.stdout).toContain(`resolved=${fallbackOpencode}`)
  }, 15_000)

  test.skipIf(isWindowsPlatform())("enforces semver >= 2.1.4 and < 3.0.0-0 (admitting 2.4.6-rc.1, build metadata, multiline; rejecting 2.1.4-beta.1 and 3.0.0-alpha.1/rc.1)", () => {
    const dir = scratchDir("acp-v2-17-inst-semver-")
    const bin = join(dir, "bin")
    const home = join(dir, "home")
    const xdgConfig = join(dir, "xdg-config")
    const xdgData = join(dir, "xdg-data")
    const proj = join(dir, "proj")
    mkdirSync(proj, { recursive: true })
    writeStubExe(bin, "devin")

    const baseEnv = { PATH: bin, HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData }

    const writeVersionStub = (text: string) => {
      const lines = text.split("\n").map((line) => `printf '%s\\n' ${JSON.stringify(line)}`).join("\n")
      writeStubExe(bin, "opencode", `#!/bin/sh\n${lines}\n`)
    }

    for (const admitted of [
      "2.4.6-rc.1",
      "opencode v2.5.0-beta.2",
      "opencode v2.4.5+abc123",
      "opencode v2.4.6-rc.1+sha.9f8e7d\nNew version available",
    ]) {
      writeVersionStub(admitted)
      rmSync(join(proj, "opencode.json"), { force: true })
      const res = spawnSync(process.execPath, [INSTALLER_PATH, "--project", proj], { env: baseEnv, encoding: "utf8" })
      expect(res.status, `expected admitted for ${admitted}: ${res.stderr}`).toBe(0)
      expect(existsSync(join(proj, "opencode.json"))).toBe(true)
    }

    for (const rejected of ["2.1.4-beta.1", "3.0.0-alpha.1", "3.0.0-rc.1", "3.0.0-0", "opencode v3.0.0-rc.1"]) {
      writeVersionStub(rejected)
      rmSync(join(proj, "opencode.json"), { force: true })
      const res = spawnSync(process.execPath, [INSTALLER_PATH, "--project", proj], { env: baseEnv, encoding: "utf8" })
      expect(res.status, `expected rejected for ${rejected}: ${res.stdout}`).toBe(1)
      expect(existsSync(join(proj, "opencode.json"))).toBe(false)
    }
  }, 15_000)

  test.skipIf(isWindowsPlatform())("tolerates single-harness probe failure and defensively consumes HARNESS_ACP_RESOLUTION secondary commands and configAliases", () => {
    const dir = scratchDir("acp-v2-17-inst-aliases-")
    const bin = join(dir, "bin")
    const home = join(dir, "home")
    const xdgConfig = join(dir, "xdg-config")
    const xdgData = join(dir, "xdg-data")
    const proj = join(dir, "proj")
    mkdirSync(proj, { recursive: true })

    writeStubExe(bin, "opencode", "#!/bin/sh\necho 'opencode v2.4.5'\n")
    // Broken devin binary exits non-zero on --version while secondary `grok` binary for cursor is healthy.
    writeStubExe(bin, "devin", "#!/bin/sh\nexit 17\n")
    const grokBin = writeStubExe(bin, "grok", "#!/bin/sh\necho 'grok 2.0.13'\n")

    const env = { PATH: bin, HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData }
    const check = spawnSync(process.execPath, [INSTALLER_PATH, "--check", "--project", proj], {
      env,
      encoding: "utf8",
    })
    expect(check.status, check.stderr).toBe(0)
    expect(check.stdout).toContain(`cursor ${grokBin}`)
    expect(check.stdout).toContain("harness devin acpBinary:")
    expect(check.stdout).toContain("nonzero-exit")

    // configAliases ("grok-build") in opencode.json resolves cursor override cleanly.
    const altBin = writeStubExe(join(dir, "alt"), "agent-host", "#!/bin/sh\necho '2.0.13'\n")
    writeFileSync(
      join(proj, "opencode.json"),
      JSON.stringify({ plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { "grok-build": { bin: altBin } } } }] }),
    )
    const aliasCheck = spawnSync(process.execPath, [INSTALLER_PATH, "--check", "--project", proj], {
      env,
      encoding: "utf8",
    })
    expect(aliasCheck.status, aliasCheck.stderr).toBe(0)
    expect(aliasCheck.stdout).toContain(`cursor ${altBin}`)
  }, 15_000)

  test("atomicConfigWrite uses atomicRenameWithRetry rather than raw renameSync", () => {
    const src = readFileSync(INSTALLER_PATH, "utf8")
    expect(src).toContain("atomicRenameWithRetry(")
    expect(src).not.toMatch(/\brenameSync\b/)
  }, BASELINE_TIMEOUT_MS)
})

const CHECK_BASELINE_CLI = join(REPO_ROOT, "scripts", "check-baseline.ts")
const LOCAL_BUILD_PATH = join(REPO_ROOT, "scripts", "local-build.mjs")

const buildDepsOnlyFixture = (root: string) => {
  const manifest = developmentBaselineSchema.parse(
    JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "development-baseline.json"), "utf8")),
  )
  mkdirSync(join(root, "scripts"), { recursive: true })
  mkdirSync(join(root, "src"), { recursive: true })
  const dependencies = manifest.dependencies
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      dependencies,
      peerDependencies: manifest.peerDeclarations,
      overrides: manifest.overrides,
    }),
  )
  writeFileSync(
    join(root, "bun.lock"),
    JSON.stringify(
      {
        workspaces: { "": { dependencies } },
        packages: Object.fromEntries(Object.entries(dependencies).map(([name, version]) => [name, [`${name}@${version}`, "", {}]])),
      },
      null,
      2,
    ),
  )
  for (const [name, version] of Object.entries(dependencies)) {
    const dir = join(root, "node_modules", name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }))
  }
  const versionFor = (dep: string) => (dep === "bun" ? manifest.runtime.bun : dependencies[dep])
  for (const bundle of manifest.bundles) {
    const dir = join(root, ".agents", "skills", `stack-${bundle.name}`)
    mkdirSync(dir, { recursive: true })
    const version = versionFor(bundle.versionFrom)
    const axes = Object.entries(bundle.axes)
      .map(([axis, dep]) => `\`${axis}:${versionFor(dep)}\``)
      .join(" ")
    writeFileSync(join(dir, "SKILL.md"), `**Pin:** \`stack:${bundle.stack}\` \`version:${version}\` ${axes}\n`)
  }
  const freshnessDir = join(root, ".agents", "skills", "stack-synthesis", "scripts")
  mkdirSync(freshnessDir, { recursive: true })
  const realFreshness = join(REPO_ROOT, ".agents", "skills", "stack-synthesis", "scripts", "stack-freshness.sh")
  writeFileSync(
    join(freshnessDir, "stack-freshness.sh"),
    existsSync(realFreshness)
      ? readFileSync(realFreshness)
      : [
          "#!/bin/sh",
          "set -eu",
          'STACK="${1:-}"',
          'ROOT="${2:-.}"',
          'BUNDLE="$ROOT/.agents/skills/stack-$STACK/SKILL.md"',
          '[ -f "$BUNDLE" ] || { echo MISSING; exit 0; }',
          'PIN_STACK=$(sed -n \'s/.*`stack:\\([^`]*\\)`.*/\\1/p\' "$BUNDLE" | head -n 1)',
          'PIN=$(sed -n \'s/.*`stack:[^`]*`[[:space:]]*`version:\\([^`]*\\)`.*/\\1/p\' "$BUNDLE" | head -n 1)',
          '[ -n "$PIN" ] || { echo UNPINNED; exit 0; }',
          'DEP="${PIN_STACK:-$STACK}"',
          'LOCKV=$(sed -n "s|.*\\"$DEP@\\([^\\"]*\\)\\".*|\\1|p" "$ROOT/bun.lock" | head -n 1)',
          '[ -n "${LOCKV:-}" ] || { echo UNKNOWN-ECOSYSTEM; exit 0; }',
          '[ "$PIN" = "$LOCKV" ] && { echo CURRENT; exit 0; }',
          "echo STALE; exit 0",
          "",
        ].join("\n"),
  )
  writeFileSync(
    join(root, "src", "harness-antigravity.ts"),
    `export const ANTIGRAVITY_REGISTRY = { version: ${JSON.stringify(manifest.selectedAcp.version)} } as const\n`,
  )
  const tsgoBin = writeStubExe(
    join(root, "node_modules", ".bin"),
    "tsgo",
    `#!/bin/sh\necho 'Version ${manifest.runtime.tsgo}'\n`,
  )
  chmodSync(tsgoBin, 0o755)
  writeFileSync(join(root, "scripts", "development-baseline.json"), JSON.stringify(manifest))
  return { manifest, tsgoBin }
}

describe("ACP-V2-17 Slice 4: scripts/local-build.mjs junction + modes & scripts/check-baseline.ts --deps-only + win32", () => {
  test("scripts/local-build.mjs passes path.resolve(nmSrc) with 'junction' on win32, falls back to copy on EPERM, and uses platform-aware mode comparison", () => {
    const dir = scratchDir("acp-v2-17-lb-")
    const checkout = join(dir, "checkout")
    const target = join(dir, ".local-builds", "a".repeat(64))
    mkdirSync(join(checkout, "node_modules"), { recursive: true })
    mkdirSync(target, { recursive: true })

    const probeScript = [
      `import { linkNodeModules, modesMatch } from ${JSON.stringify(pathToFileURL(LOCAL_BUILD_PATH).href)};`,
      `const checkout = ${JSON.stringify(checkout)};`,
      `const target = ${JSON.stringify(target)};`,
      `const symlinkCalls = [];`,
      `const res = linkNodeModules(checkout, target, ${JSON.stringify("b".repeat(64))}, {`,
      `  isWindows: true,`,
      `  symlink: (src, dst, type) => symlinkCalls.push({ src, dst, type }),`,
      `});`,
      `const copyCalls = [];`,
      `const fallbackRes = linkNodeModules(checkout, target, ${JSON.stringify("b".repeat(64))}, {`,
      `  isWindows: true,`,
      `  symlink: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); },`,
      `  cp: (src, dst) => copyCalls.push({ src, dst }),`,
      `});`,
      `console.log(JSON.stringify({`,
      `  symlinkCalls,`,
      `  res,`,
      `  copyCalls,`,
      `  fallbackRes,`,
      `  modes: [modesMatch("666", "755", "win32"), modesMatch("644", "755", "darwin"), modesMatch("755", "755", "linux")],`,
      `}));`,
    ].join("\n")

    const run = spawnSync("node", ["--input-type=module", "-e", probeScript], { encoding: "utf8", timeout: 10_000 })
    expect(run.status, run.stderr).toBe(0)
    const parsed: unknown = JSON.parse(run.stdout.trim())
    expect(parsed).toMatchObject({
      symlinkCalls: [{ src: resolve(checkout, "node_modules"), dst: join(target, "node_modules"), type: "junction" }],
      res: { kind: "symlink", mutable: true },
      copyCalls: [{ src: resolve(checkout, "node_modules"), dst: join(target, "node_modules") }],
      fallbackRes: { kind: "copy", mutable: true },
      modes: [true, false, true],
    })

    const src = readFileSync(LOCAL_BUILD_PATH, "utf8")
    expect(src).toContain("isWindowsPlatform")
    expect(src).toContain("windowsHide: true")
  }, 15_000)

  test("scripts/local-build.mjs cmdCheck handles Windows drive-letter plugin paths, case-folds checkout realpath comparison, and marks home-relative ~\\ selections unsupported only on win32", () => {
    const dir = scratchDir("acp-v2-17-lb-win-")
    const checkout = join(dir, "checkout")
    const root = join(checkout, ".local-builds")
    mkdirSync(join(checkout, "node_modules"), { recursive: true })
    writeFileSync(
      join(checkout, "package.json"),
      JSON.stringify({ name: "win-fixture", version: "0.0.0", type: "module", files: ["index.ts"] }),
    )
    writeFileSync(join(checkout, "index.ts"), "export const ok = 1\n")
    writeFileSync(join(checkout, "bun.lock"), "lock-v1\n")

    const configMixedCase = join(checkout, "opencode.json")
    writeFileSync(
      configMixedCase,
      JSON.stringify({
        plugins: [
          "c:\\Users\\Dev\\Checkout",
          "npm:unrelated-plugin",
          "D:\\Other\\Plugin",
        ],
      }),
    )
    const configForwardSlash = join(checkout, "opencode-slash.json")
    writeFileSync(
      configForwardSlash,
      JSON.stringify({
        plugins: ["C:/users/dev/checkout"],
      }),
    )
    const configUnmanaged = join(checkout, "opencode-unmanaged.json")
    writeFileSync(
      configUnmanaged,
      JSON.stringify({
        plugins: ["c:\\Users\\Dev\\Checkout\\.local-builds\\not-a-digest"],
      }),
    )
    const configHomeRelative = join(checkout, "opencode-home-relative.json")
    writeFileSync(
      configHomeRelative,
      JSON.stringify({
        plugins: ["~\\plugins\\local-plugin"],
      }),
    )

    const probeScript = [
      `import { cmdCheck } from ${JSON.stringify(pathToFileURL(LOCAL_BUILD_PATH).href)};`,
      `const checkout = ${JSON.stringify(checkout)};`,
      `const root = ${JSON.stringify(root)};`,
      `const realpath = (target) => target === checkout ? "C:\\\\Users\\\\Dev\\\\Checkout" : target === root ? "C:\\\\Users\\\\Dev\\\\Checkout\\\\.local-builds" : target;`,
      `const mixed = cmdCheck(checkout, root, ${JSON.stringify(configMixedCase)}, { platform: "win32", realpath });`,
      `const slash = cmdCheck(checkout, root, ${JSON.stringify(configForwardSlash)}, { platform: "win32", realpath });`,
      `const unmanaged = cmdCheck(checkout, root, ${JSON.stringify(configUnmanaged)}, { platform: "win32", realpath });`,
      `const home = cmdCheck(checkout, root, ${JSON.stringify(configHomeRelative)}, { platform: "win32", realpath });`,
      `const homePosix = cmdCheck(checkout, root, ${JSON.stringify(configHomeRelative)}, { platform: "darwin" });`,
      `console.log(JSON.stringify({ mixed, slash, unmanaged, home, homePosix }));`,
    ].join("\n")

    const run = spawnSync("node", ["--input-type=module", "-e", probeScript], { encoding: "utf8", timeout: 10_000 })
    expect(run.status, run.stderr).toBe(0)
    const parsed: unknown = JSON.parse(run.stdout.trim())
    expect(parsed).toMatchObject({
      mixed: {
        code: 0,
        out: {
          status: "clean",
          candidates: 1,
          entries: [
            { plugin: "c:\\Users\\Dev\\Checkout", status: "source" },
            { plugin: "npm:unrelated-plugin", status: "unrelated" },
            { plugin: "D:\\Other\\Plugin", status: "unrelated" },
          ],
        },
      },
      slash: {
        code: 0,
        out: {
          status: "clean",
          candidates: 1,
          entries: [{ plugin: "C:/users/dev/checkout", status: "source" }],
        },
      },
      unmanaged: {
        code: 1,
        out: {
          status: "drift",
          candidates: 1,
          entries: [{ plugin: "c:\\Users\\Dev\\Checkout\\.local-builds\\not-a-digest", status: "unmanaged" }],
        },
      },
      home: {
        code: 1,
        out: {
          status: "drift",
          candidates: 0,
          detail: "no candidate for this checkout selected (0)",
          entries: [
            {
              plugin: "~\\plugins\\local-plugin",
              status: "unsupported",
              detail: expect.stringContaining("use an absolute path"),
            },
          ],
        },
      },
      homePosix: {
        code: 1,
        out: {
          status: "drift",
          candidates: 0,
          entries: [{ plugin: "~\\plugins\\local-plugin", status: "unrelated" }],
        },
      },
    })
  }, 15_000)

  test.skipIf(isWindowsPlatform())("scripts/check-baseline.ts --deps-only exits 0 without local vendor binaries and still fails on dependency/peer/override drift", () => {
    const root = scratchDir("acp-v2-17-deps-only-")
    const { manifest } = buildDepsOnlyFixture(root)

    const isolatedEnv = { PATH: "/usr/bin:/bin", HOME: join(root, "empty-home") }
    // No opencode, agy, devin, agy_acp_server.par, or local acquisition receipt exist anywhere!
    const ok = spawnSync(
      process.execPath,
      [CHECK_BASELINE_CLI, "--root", root, "--deps-only", "--json"],
      {
        env: isolatedEnv,
        encoding: "utf8",
        timeout: 15_000,
      },
    )
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    const parsed: unknown = JSON.parse(ok.stdout)
    expect(typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "status") : undefined).toBe("aligned")

    // Dependency drift still blocks under --deps-only.
    writeFileSync(
      join(root, "node_modules", "@opencode", "plugin", "package.json"),
      JSON.stringify({ name: "@opencode/plugin", version: "2.1.4" }),
    )
    const depDrift = spawnSync(
      process.execPath,
      [CHECK_BASELINE_CLI, "--root", root, "--deps-only", "--json"],
      {
        env: isolatedEnv,
        encoding: "utf8",
        timeout: 15_000,
      },
    )
    expect(depDrift.status).toBe(1)
    expect(depDrift.stdout).toContain(`@opencode/plugin installed: expected ${manifest.dependencies["@opencode/plugin"]}, observed 2.1.4`)

    // Restore installed dep and introduce peer + override drift -> must still block.
    writeFileSync(
      join(root, "node_modules", "@opencode", "plugin", "package.json"),
      JSON.stringify({ name: "@opencode/plugin", version: manifest.dependencies["@opencode/plugin"] }),
    )
    const pkgPath = join(root, "package.json")
    const pkg: unknown = JSON.parse(readFileSync(pkgPath, "utf8"))
    const nextPkg = {
      ...(typeof pkg === "object" && pkg !== null ? pkg : {}),
      peerDependencies: { ...manifest.peerDeclarations, "@opentui/core": ">=0.1.0" },
    }
    writeFileSync(pkgPath, JSON.stringify(nextPkg))
    const peerDrift = spawnSync(
      process.execPath,
      [CHECK_BASELINE_CLI, "--root", root, "--deps-only", "--json"],
      {
        env: isolatedEnv,
        encoding: "utf8",
        timeout: 15_000,
      },
    )
    expect(peerDrift.status).toBe(1)
    expect(peerDrift.stdout).toContain("@opentui/core peer declaration")
  }, 20_000)

  test.skipIf(isWindowsPlatform())("scripts/check-baseline.ts --deps-only skips host-local Schema-3 stack Sources while still blocking bundle pin drift", () => {
    const root = scratchDir("acp-v2-17-deps-only-schema3-")
    const { manifest } = buildDepsOnlyFixture(root)
    const opencodeSkill = join(root, ".agents", "skills", "stack-opencode", "SKILL.md")
    const baseSkill = readFileSync(opencodeSkill, "utf8")
    writeFileSync(
      opencodeSkill,
      [
        baseSkill.trimEnd(),
        "**Schema:** 3",
        "**Sources:**",
        "- `installed` = `path:.local-builds/.aligned-246-072/node_modules/@opencode/plugin`",
        "- `upstream` = `ref:opencode-v2@v2.4.6`",
        "",
      ].join("\n"),
    )

    const isolatedEnv = { PATH: "/usr/bin:/bin", HOME: join(root, "empty-home") }
    const ok = spawnSync(
      process.execPath,
      [CHECK_BASELINE_CLI, "--root", root, "--deps-only", "--json"],
      { env: isolatedEnv, encoding: "utf8", timeout: 15_000 },
    )
    expect(ok.status, ok.stdout + ok.stderr).toBe(0)
    const parsed: unknown = JSON.parse(ok.stdout)
    expect(typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "status") : undefined).toBe("aligned")

    writeFileSync(
      opencodeSkill,
      baseSkill.replace(`version:${manifest.dependencies["@opencode/plugin"]}`, "version:2.4.2"),
    )
    const pinDrift = spawnSync(
      process.execPath,
      [CHECK_BASELINE_CLI, "--root", root, "--deps-only", "--json"],
      { env: isolatedEnv, encoding: "utf8", timeout: 15_000 },
    )
    expect(pinDrift.status).toBe(1)
    expect(pinDrift.stdout).toContain("stack-opencode version")
  }, 20_000)

  test("scripts/check-baseline.ts skips POSIX sh stack-freshness.sh on win32 and resolves tsgo.cmd cleanly via cross-os-platform", () => {
    const root = scratchDir("acp-v2-17-win-baseline-")
    const { manifest } = buildDepsOnlyFixture(root)
    // Remove POSIX tsgo and place a tsgo.cmd shim to verify Windows resolution.
    rmSync(join(root, "node_modules", ".bin", "tsgo"), { force: true })
    const tsgoCmdPosix = join(root, "node_modules", ".bin", "tsgo.cmd")
    const tsgoCmdWin = tsgoCmdPosix.replaceAll("/", "\\")
    const tsgoBytes = enc(`@echo off\r\necho Version ${manifest.runtime.tsgo}\r\n`)
    writeFileSync(tsgoCmdPosix, tsgoBytes)

    const spawnedArgvs: string[][] = []
    const winCtx = ctxFor("win32-x64", {
      USERPROFILE: "C:\\Users\\ci",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    })
    const facts = collectBaseline(root, manifest, new Map(), {
      depsOnly: true,
      ctx: winCtx,
      runCommand: (argv: readonly string[]) => {
        spawnedArgvs.push([...argv])
        return `Version ${manifest.runtime.tsgo}`
      },
      io: {
        ...verifiedWinIo({
          "C:\\Windows\\System32\\cmd.exe": MZ_PE,
          [tsgoCmdWin]: tsgoBytes,
        }),
        realpath: (p: string) => p,
        readFile: (p: string) => (p.toLowerCase() === tsgoCmdWin.toLowerCase() ? tsgoBytes : MZ_PE),
      },
    })
    const checks = evaluateBaseline(manifest, facts, { depsOnly: true, ctx: winCtx })
    expect(checks.every((c) => c.status === "aligned" || c.status === "skipped")).toBe(true)
    const skippedFreshness = checks.filter((c) => c.label.endsWith(" freshness") && c.status === "skipped")
    expect(skippedFreshness.length).toBeGreaterThanOrEqual(4)
    // POSIX `sh` was NEVER invoked on win32; tsgo.cmd was wrapped via cmd.exe /d /s /c.
    expect(spawnedArgvs.some((a) => a[0] === "sh")).toBe(false)
    expect(
      spawnedArgvs.some(
        (a) => a[0] === "C:\\Windows\\System32\\cmd.exe" && a.some((arg) => arg.toLowerCase().endsWith("tsgo.cmd")),
      ),
    ).toBe(true)
  }, BASELINE_TIMEOUT_MS)

  test("scripts/check-baseline.ts resolves AGY_ACP_BIN and DEVIN_BIN via envVar(ctx.env, ..., ctx.platform) case-insensitively on win32", () => {
    const root = scratchDir("acp-v2-17-win-envvar-")
    const { manifest } = buildDepsOnlyFixture(root)
    const devinExe = "C:\\custom-tools\\devin.exe"
    const acpExe = "C:\\custom-tools\\agy_acp_server.exe"
    const devinBytes = MZ_PE
    const acpBytes = new Uint8Array([0x4d, 0x5a, 0x01, 0x02])
    const winCtx = ctxFor("win32-x64", {
      USERPROFILE: "C:\\Users\\ci",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      devin_bin: devinExe,
      agy_acp_bin: acpExe,
    })

    const facts = collectBaseline(root, manifest, new Map(), {
      ctx: winCtx,
      runCommand: () => `devin ${manifest.artifacts.devin.version}`,
      io: {
        ...verifiedWinIo({
          [devinExe]: devinBytes,
          [acpExe]: acpBytes,
        }),
        realpath: (p: string) => p,
        readFile: (p: string) => (p.toLowerCase() === acpExe.toLowerCase() ? acpBytes : devinBytes),
      },
    })

    expect(facts.executables.devin.identity).toMatchObject({
      kind: "known",
      value: { selected: devinExe, realpath: devinExe },
    })
    expect(facts.acp).toMatchObject({
      kind: "known",
      value: { selected: acpExe, realpath: acpExe },
    })
  }, BASELINE_TIMEOUT_MS)
})

describe("ACP-V2-17 Slice 5: test/support/engine.ts cross-OS fileURLToPath + process.execPath launch", () => {
  test("resolves FAKE_BIN via fileURLToPath and spawns fake-acp.ts through process.execPath without relying on Unix shebang", async () => {
    expect(FAKE_BIN).toBe(fileURLToPath(new URL("./fake-acp.ts", import.meta.url)))
    const engineSrc = readFileSync(join(REPO_ROOT, "test", "support", "engine.ts"), "utf8")
    expect(engineSrc).toContain("fileURLToPath(")
    expect(engineSrc).not.toContain('.pathname')
    expect(engineSrc).toContain("[process.execPath, FAKE_BIN,")

    const cwd = scratchDir("acp-v2-17-engine-")
    const client = await fakeEngineSpawn({ scenario: "basic" })({ cwd, events: {} })
    try {
      const session = await client.newSession(cwd)
      expect(typeof session.sessionId).toBe("string")
      expect(session.sessionId.length).toBeGreaterThan(0)
    } finally {
      await client.close()
    }
  }, 15_000)
})
