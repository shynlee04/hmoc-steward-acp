// MH-28 Task 1: the cross-OS platform seam (F1–F10 + two-level integrity).
// Target-parameterized over the four supported targets — never relying on
// the Darwin test host's default `path` behavior. Windows cases drive the
// seam through injected env/fs; no Windows command or binary ever runs here.
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import {
  SUPPORTED_TARGETS,
  atomicRenameWithRetryAsync,
  envVar,
  expandFallbackCandidates,
  expandHomePath,
  explicitExecutableCandidates,
  extractFixedZipMembers,
  hasPathSeparator,
  isAbsolutePathToken,
  isRootOnlyToken,
  isWindowsPlatform,
  mergePlatformEnv,
  normalizePathSlashes,
  normalizeSpawnArgv,
  pathExtensions,
  pathFor,
  pathSearchCandidates,
  platformOfTarget,
  probeExecutableFile,
  copyRegularFileNoFollow,
  readRegularFileNoFollow,
  resolveCrossOsEnv,
  resolveGlobalOpenCodeConfigDir,
  resolveHome,
  resolveOsDirs,
  resolveSupportedTarget,
  splitPathList,
  terminateSubprocess,
  verifyExecutableFile,
  versionSpawn,
  workspaceIdentity,
} from "../src/cross-os-platform"
import type { CrossOsEnv, PlatformIo, SupportedTargetKey } from "../src/cross-os-platform"
import { enc, fakeIo, type FakeFile } from "./support/cross-os-fs"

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

// A win32-target fake filesystem: keys are literal win32 paths; the io
// surface is what the seam reads, so Darwin test bytes never pretend to be
// a Windows filesystem. `fakeIo`/`enc`/`FakeFile` live in test/support.

describe("cross-os-platform F1: supported target resolution", () => {
  test("maps platform/arch onto the six supported target keys and refuses the rest", () => {
    expect(resolveSupportedTarget("darwin", "arm64")).toBe("darwin-arm64")
    expect(resolveSupportedTarget("darwin", "x64")).toBe("darwin-x64")
    expect(resolveSupportedTarget("linux", "x64")).toBe("linux-x64")
    expect(resolveSupportedTarget("linux", "arm64")).toBe("linux-arm64")
    expect(resolveSupportedTarget("win32", "x64")).toBe("win32-x64")
    expect(resolveSupportedTarget("win32", "arm64")).toBe("win32-arm64")
    expect(resolveSupportedTarget("freebsd", "x64")).toBeUndefined()
    expect(resolveSupportedTarget("win32", "riscv64")).toBeUndefined()
    expect([...SUPPORTED_TARGETS].sort()).toEqual([
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
      "win32-arm64",
      "win32-x64",
    ])
  }, 10_000)

  test("resolveCrossOsEnv carries injected platform/arch/env/homedir; the host is only a default", () => {
    const ctx = ctxFor("win32-arm64", { USERPROFILE: "C:\\Users\\o" }, "C:\\Users\\o")
    expect(ctx.platform).toBe("win32")
    expect(ctx.arch).toBe("arm64")
    expect(resolveSupportedTarget(ctx.platform, ctx.arch)).toBe("win32-arm64")
    expect(isWindowsPlatform(ctx.platform)).toBe(true)
    expect(isWindowsPlatform("darwin")).toBe(false)
    const host = resolveCrossOsEnv()
    expect(host.platform).toBe(process.platform)
    expect(resolveSupportedTarget(host.platform, host.arch)).toBe(resolveSupportedTarget(process.platform, process.arch))
  }, 10_000)
})

describe("cross-os-platform F2/F3: target path semantics, env keys, roots and tilde", () => {
  for (const target of SUPPORTED_TARGETS) {
    test(`${target}: pathFor joins and delimits with target semantics, not the host's`, () => {
      const win = TARGET_PLATFORM[target] === "win32"
      const p = pathFor(TARGET_PLATFORM[target])
      const joined = p.join("root", "a", "b")
      const resolved = win ? p.resolve("C:\\root", "a", "b") : p.resolve("/root", "a", "b")
      if (win) {
        expect(joined).toBe("root\\a\\b")
        expect(resolved).toBe("C:\\root\\a\\b")
      } else {
        expect(joined).toBe("root/a/b")
        expect(resolved).toBe("/root/a/b")
      }
    }, 10_000)
  }

  test("envVar reads PATH/Path case-insensitively on win32 and exactly on POSIX", () => {
    expect(envVar({ Path: "C:\\a;C:\\b" }, "PATH", "win32")).toBe("C:\\a;C:\\b")
    expect(envVar({ path: "C:\\a" }, "PATH", "win32")).toBe("C:\\a")
    expect(envVar({ PATH: "/a:/b" }, "PATH", "darwin")).toBe("/a:/b")
    expect(envVar({ Path: "/a" }, "PATH", "darwin")).toBeUndefined()
  }, 10_000)

  test("splitPathList uses ';' on win32 honoring quoted segments, ':' elsewhere", () => {
    expect(splitPathList("C:\\a;C:\\b;D:\\z", "win32")).toEqual(["C:\\a", "C:\\b", "D:\\z"])
    expect(splitPathList('"C:\\Program Files\\x";C:\\b', "win32")).toEqual(["C:\\Program Files\\x", "C:\\b"])
    expect(splitPathList("/a:/b", "darwin")).toEqual(["/a", "/b"])
    // An empty POSIX segment means cwd — preserved, never dropped.
    expect(splitPathList(":/a", "darwin")).toEqual(["", "/a"])
  }, 10_000)

  test("pathExtensions returns the PATHEXT order on win32, a single empty suffix on POSIX", () => {
    expect(pathExtensions({ PATHEXT: ".COM;.EXE;.BAT;.CMD" }, "win32")).toEqual([".COM", ".EXE", ".BAT", ".CMD"])
    expect(pathExtensions({}, "win32")).toEqual([".COM", ".EXE", ".BAT", ".CMD"])
    expect(pathExtensions({ PATHEXT: ".exe;.cmd" }, "win32")).toEqual([".EXE", ".CMD"])
    expect(pathExtensions({}, "darwin")).toEqual([""])
  }, 10_000)

  test("resolveHome/envVar: USERPROFILE on win32, HOME elsewhere", () => {
    expect(resolveHome(ctxFor("win32-x64", { USERPROFILE: "C:\\Users\\o" }))).toBe("C:\\Users\\o")
    expect(resolveHome(ctxFor("win32-x64", {}, "F:\\Users\\fb"))).toBe("F:\\Users\\fb")
    expect(resolveHome(ctxFor("darwin-arm64", { HOME: "/Users/o" }))).toBe("/Users/o")
    expect(resolveHome(ctxFor("darwin-arm64", {}, "/Users/fb"))).toBe("/Users/fb")
  }, 10_000)

  test("resolveOsDirs stays XDG-shaped on every target — never a guessed APPDATA fallback", () => {
    const win = ctxFor("win32-x64", { USERPROFILE: "C:\\Users\\o", XDG_CONFIG_HOME: "C:\\cfg", XDG_DATA_HOME: "C:\\data" })
    expect(resolveOsDirs(win)).toEqual({ home: "C:\\Users\\o", config: "C:\\cfg\\opencode", data: "C:\\data\\opencode" })
    const winDefault = ctxFor("win32-x64", { USERPROFILE: "C:\\Users\\o" })
    expect(resolveOsDirs(winDefault)).toEqual({
      home: "C:\\Users\\o",
      config: "C:\\Users\\o\\.config\\opencode",
      data: "C:\\Users\\o\\.local\\share\\opencode",
    })
    const mac = ctxFor("darwin-arm64", { HOME: "/Users/o" })
    expect(resolveOsDirs(mac)).toEqual({
      home: "/Users/o",
      config: "/Users/o/.config/opencode",
      data: "/Users/o/.local/share/opencode",
    })
  }, 10_000)

  test("resolveGlobalOpenCodeConfigDir prioritizes OPENCODE_CONFIG_DIR, then XDG primary, then existing win32 APPDATA/opencode fallback on a win32 host", () => {
    expect(
      resolveGlobalOpenCodeConfigDir(
        ctxFor("darwin-arm64", { HOME: "/Users/o", XDG_CONFIG_HOME: "/xdg", OPENCODE_CONFIG_DIR: "/custom/oc" }),
      ),
    ).toBe("/custom/oc")
    expect(
      resolveGlobalOpenCodeConfigDir(
        ctxFor("win32-x64", { USERPROFILE: "C:\\Users\\o", APPDATA: "C:\\Users\\o\\AppData\\Roaming", OPENCODE_CONFIG_DIR: "D:\\oc-cfg" }),
      ),
    ).toBe("D:\\oc-cfg")
    expect(
      resolveGlobalOpenCodeConfigDir(ctxFor("darwin-arm64", { HOME: "/Users/o", XDG_CONFIG_HOME: "/xdg" })),
    ).toBe("/xdg/opencode")
    expect(
      resolveGlobalOpenCodeConfigDir(ctxFor("darwin-arm64", { HOME: "/Users/o" })),
    ).toBe("/Users/o/.config/opencode")
    if (process.platform !== "win32") {
      expect(
        resolveGlobalOpenCodeConfigDir(
          ctxFor("win32-x64", { USERPROFILE: "C:\\Users\\o", APPDATA: "C:\\Users\\o\\AppData\\Roaming" }),
        ),
      ).toBe("C:\\Users\\o\\.config\\opencode")
    }

    const moduleUrl = new URL("../src/cross-os-platform.mjs", import.meta.url).href
    const script = `
import { mock } from "bun:test";
import * as realFs from "node:fs";
const existing = new Set();
mock.module("node:fs", () => ({
  ...realFs,
  existsSync: (target) => existing.has(String(target)),
}));
Object.defineProperty(process, "platform", { value: "win32", configurable: true });
const { resolveGlobalOpenCodeConfigDir } = await import(${JSON.stringify(moduleUrl)});
const env = { USERPROFILE: "C:\\\\Users\\\\o", APPDATA: "C:\\\\Users\\\\o\\\\AppData\\\\Roaming" };
const xdgPrimary = "C:\\\\Users\\\\o\\\\.config\\\\opencode";
const appDataAlt = "C:\\\\Users\\\\o\\\\AppData\\\\Roaming\\\\opencode";

existing.clear();
const bothAbsent = resolveGlobalOpenCodeConfigDir({ platform: "win32", arch: "x64", env, homedir: "C:\\\\Users\\\\o" });

existing.clear();
existing.add(appDataAlt);
const fallbackWhenPrimaryAbsent = resolveGlobalOpenCodeConfigDir({ platform: "win32", arch: "x64", env, homedir: "C:\\\\Users\\\\o" });

existing.clear();
existing.add(xdgPrimary);
existing.add(appDataAlt);
const primaryWinsWhenPresent = resolveGlobalOpenCodeConfigDir({ platform: "win32", arch: "x64", env, homedir: "C:\\\\Users\\\\o" });

const explicitWins = resolveGlobalOpenCodeConfigDir({
  platform: "win32",
  arch: "x64",
  env: { ...env, OPENCODE_CONFIG_DIR: "E:\\\\explicit-oc" },
  homedir: "C:\\\\Users\\\\o",
});

console.log(JSON.stringify({ bothAbsent, fallbackWhenPrimaryAbsent, primaryWinsWhenPresent, explicitWins }));
`
    const res = Bun.spawnSync(["bun", "--no-env-file", "-e", script])
    expect(res.exitCode, res.stderr.toString()).toBe(0)
    const observed = z
      .object({
        bothAbsent: z.string(),
        fallbackWhenPrimaryAbsent: z.string(),
        primaryWinsWhenPresent: z.string(),
        explicitWins: z.string(),
      })
      .parse(JSON.parse(res.stdout.toString().trim().split("\n").pop() ?? ""))
    expect(observed).toEqual({
      bothAbsent: "C:\\Users\\o\\.config\\opencode",
      fallbackWhenPrimaryAbsent: "C:\\Users\\o\\AppData\\Roaming\\opencode",
      primaryWinsWhenPresent: "C:\\Users\\o\\.config\\opencode",
      explicitWins: "E:\\explicit-oc",
    })
  }, 10_000)

  test("expandHomePath expands ~, ~/ and ~\\ per target semantics", () => {
    expect(expandHomePath("~", ctxFor("darwin-arm64", { HOME: "/h" }))).toBe("/h")
    expect(expandHomePath("~/x/y", ctxFor("darwin-arm64", { HOME: "/h" }))).toBe("/h/x/y")
    expect(expandHomePath("~\\x\\y", ctxFor("win32-x64", { USERPROFILE: "C:\\h" }))).toBe("C:\\h\\x\\y")
    expect(expandHomePath("~/x/y", ctxFor("win32-x64", { USERPROFILE: "C:\\h" }))).toBe("C:\\h\\x\\y")
    expect(expandHomePath("/abs", ctxFor("darwin-arm64", { HOME: "/h" }))).toBe("/abs")
    expect(expandHomePath("plain", ctxFor("win32-x64", { USERPROFILE: "C:\\h" }))).toBe("plain")
    // MH-28 S-1: on POSIX a backslash is an ordinary filename byte, never a
    // separator — `~/repo\secret` is ONE segment (the external sibling
    // `repo\secret`), not `repo/secret`. Windows keeps both separators.
    expect(expandHomePath("~/repo\\secret", ctxFor("darwin-arm64", { HOME: "/h" }))).toBe("/h/repo\\secret")
    expect(expandHomePath("~/repo\\secret", ctxFor("win32-x64", { USERPROFILE: "C:\\h" }))).toBe("C:\\h\\repo\\secret")
  }, 10_000)

  test("hasPathSeparator/isAbsolutePathToken/isRootOnlyToken cover drive, UNC and POSIX shapes", () => {
    expect(hasPathSeparator("a/b", "darwin")).toBe(true)
    expect(hasPathSeparator("a\\b", "darwin")).toBe(false)
    expect(hasPathSeparator("a\\b", "win32")).toBe(true)
    expect(hasPathSeparator("a/b", "win32")).toBe(true)
    expect(hasPathSeparator("bare", "win32")).toBe(false)

    expect(isAbsolutePathToken("/x", "darwin")).toBe(true)
    expect(isAbsolutePathToken("~/x", "darwin")).toBe(true)
    expect(isAbsolutePathToken("C:\\x", "darwin")).toBe(false)
    expect(isAbsolutePathToken("C:\\x", "win32")).toBe(true)
    expect(isAbsolutePathToken("C:/x", "win32")).toBe(true)
    expect(isAbsolutePathToken("\\\\srv\\sh", "win32")).toBe(true)
    expect(isAbsolutePathToken("\\\\srv\\sh", "darwin")).toBe(false)
    expect(isAbsolutePathToken("rel/x", "win32")).toBe(false)

    expect(isRootOnlyToken("/", "darwin")).toBe(true)
    expect(isRootOnlyToken("///", "darwin")).toBe(true)
    expect(isRootOnlyToken("C:\\", "win32")).toBe(true)
    expect(isRootOnlyToken("\\\\srv\\sh", "win32")).toBe(false)
    expect(isRootOnlyToken("x", "darwin")).toBe(false)
  }, 10_000)

  // CS-SEAM-01: canonical workspace identity is OS-owned. A win32
  // workspace folds separator spellings to `/` and lowercases the drive
  // letter (`C:\Repo\` ≡ `c:/Repo`); on POSIX a backslash is an ordinary
  // filename byte and never folds — `/repo\secret` and `/repo/secret` are
  // distinct real directories that must stay distinct.
  test("workspaceIdentity: win32 folds separators and drive-letter case; POSIX keeps a backslash literal", () => {
    expect(workspaceIdentity("C:\\Repo\\", "win32")).toBe("c:/Repo")
    expect(workspaceIdentity("c:/Repo", "win32")).toBe("c:/Repo")
    expect(workspaceIdentity("D:\\Work\\Sub\\", "win32")).toBe("d:/Work/Sub")
    // POSIX lexical normalization still applies — repeated separators,
    // `.` segments and the trailing slash fold; the backslash stays.
    expect(workspaceIdentity("/repo//sub/./x/", "darwin")).toBe("/repo/sub/x")
    expect(workspaceIdentity("/repo\\secret", "darwin")).toBe("/repo\\secret")
    expect(workspaceIdentity("/repo\\secret", "darwin")).not.toBe(workspaceIdentity("/repo/secret", "darwin"))
  }, 10_000)
})

describe("cross-os-platform F3: executable candidate search and Devin fallbacks", () => {
  test("pathSearchCandidates sweeps PATH × PATHEXT without prepending untrusted cwd on any platform", () => {
    const ctx = ctxFor("win32-x64", { USERPROFILE: "C:\\u", PATH: '"C:\\Program Files\\d";C:\\bin', PATHEXT: ".EXE;.CMD" })
    expect(pathSearchCandidates("devin", "C:\\work", ctx)).toEqual([
      "C:\\Program Files\\d\\devin.EXE",
      "C:\\Program Files\\d\\devin.CMD",
      "C:\\bin\\devin.EXE",
      "C:\\bin\\devin.CMD",
    ])
    expect(pathSearchCandidates("agy", "C:\\work", ctx)).not.toContain("C:\\work\\agy.CMD")
    expect(pathSearchCandidates("agy", "C:\\work", ctx)).not.toContain("C:\\work\\agy.EXE")
    const mac = ctxFor("darwin-arm64", { HOME: "/u", PATH: "/a:/b" })
    expect(pathSearchCandidates("devin", "/work", mac)).toEqual(["/a/devin", "/b/devin"])
    // An already-suffixed win32 name is not re-suffixed.
    const suffixed = ctxFor("win32-x64", { USERPROFILE: "C:\\u", PATH: "C:\\bin", PATHEXT: ".EXE;.CMD" })
    expect(pathSearchCandidates("devin.exe", "C:\\work", suffixed)).toEqual(["C:\\bin\\devin.exe"])
  }, 10_000)

  test("explicitExecutableCandidates resolve path-shaped commands; win32 appends PATHEXT when no runnable suffix", () => {
    const win = ctxFor("win32-x64", { USERPROFILE: "C:\\u", PATHEXT: ".EXE;.CMD;.BAT" })
    expect(explicitExecutableCandidates("C:\\x\\devin", "C:\\work", win)).toEqual([
      "C:\\x\\devin",
      "C:\\x\\devin.EXE",
      "C:\\x\\devin.CMD",
      "C:\\x\\devin.BAT",
    ])
    expect(explicitExecutableCandidates("C:\\x\\devin.exe", "C:\\work", win)).toEqual(["C:\\x\\devin.exe"])
    expect(explicitExecutableCandidates(".\\bin\\tool", "C:\\work", win)).toEqual([
      "C:\\work\\bin\\tool",
      "C:\\work\\bin\\tool.EXE",
      "C:\\work\\bin\\tool.CMD",
      "C:\\work\\bin\\tool.BAT",
    ])
    const mac = ctxFor("darwin-arm64", { HOME: "/u" })
    expect(explicitExecutableCandidates("./bin/tool", "/work", mac)).toEqual(["/work/bin/tool"])
    expect(explicitExecutableCandidates("/abs/tool", "/work", mac)).toEqual(["/abs/tool"])
    expect(explicitExecutableCandidates("~/bin/devin", "/work", mac)).toEqual(["/u/bin/devin"])
    expect(explicitExecutableCandidates("~/bin/repo\\tool", "/work", mac)).toEqual(["/u/bin/repo\\tool"])
    expect(explicitExecutableCandidates("~\\bin\\devin.exe", "C:\\work", win)).toEqual(["C:\\u\\bin\\devin.exe"])
    expect(explicitExecutableCandidates("~/bin/devin", "C:\\work", win)).toEqual([
      "C:\\u\\bin\\devin",
      "C:\\u\\bin\\devin.EXE",
      "C:\\u\\bin\\devin.CMD",
      "C:\\u\\bin\\devin.BAT",
    ])
  }, 10_000)

  test("expandFallbackCandidates expands a declared spec table per target (MH-33)", () => {
    // The Devin install candidates as a declared table — verbatim suffixes
    // on the home base, verbatim localAppData member paths.
    const devinTable = [
      { base: "home", relPath: ".local/bin/devin", extensions: [".exe", ".cmd"] },
      { base: "localAppData", relPath: "devin/cli/bin/devin.exe" },
      { base: "localAppData", relPath: "Microsoft/WindowsApps/devin.exe" },
    ] as const
    // POSIX targets see only the home base, verbatim — localAppData is a
    // Windows root and expands to nothing elsewhere.
    expect(expandFallbackCandidates(devinTable, ctxFor("darwin-arm64", { HOME: "/u" }))).toEqual(["/u/.local/bin/devin"])
    expect(expandFallbackCandidates(devinTable, ctxFor("darwin-x64", { HOME: "/u" }))).toEqual(["/u/.local/bin/devin"])
    const win = expandFallbackCandidates(devinTable, ctxFor("win32-x64", {
      USERPROFILE: "C:\\u",
      LOCALAPPDATA: "C:\\u\\AppData\\Local",
      PATHEXT: ".EXE;.CMD",
    }))
    expect(win).toEqual([
      "C:\\u\\.local\\bin\\devin.exe",
      "C:\\u\\.local\\bin\\devin.cmd",
      "C:\\u\\AppData\\Local\\devin\\cli\\bin\\devin.exe",
      "C:\\u\\AppData\\Local\\Microsoft\\WindowsApps\\devin.exe",
    ])
    // LOCALAPPDATA unset derives from the resolved home — AppData/Local.
    const winDerived = expandFallbackCandidates(devinTable, ctxFor("win32-arm64", { USERPROFILE: "C:\\u" }))
    expect(winDerived).toEqual([
      "C:\\u\\.local\\bin\\devin.exe",
      "C:\\u\\.local\\bin\\devin.cmd",
      "C:\\u\\AppData\\Local\\devin\\cli\\bin\\devin.exe",
      "C:\\u\\AppData\\Local\\Microsoft\\WindowsApps\\devin.exe",
    ])
  }, 10_000)

  test("expandFallbackCandidates without declared extensions keeps PATHEXT-derived suffixes", () => {
    expect(expandFallbackCandidates([{ base: "home", relPath: ".local/bin/devin" }], ctxFor("darwin-arm64", { HOME: "/u" }))).toEqual(["/u/.local/bin/devin"])
    expect(expandFallbackCandidates([{ base: "home", relPath: ".local/bin/devin" }], ctxFor("win32-x64", { USERPROFILE: "C:\\u", PATHEXT: ".EXE;.CMD" }))).toEqual([
      "C:\\u\\.local\\bin\\devin.exe",
      "C:\\u\\.local\\bin\\devin.cmd",
    ])
    // A relPath already carrying a runnable extension emits verbatim.
    expect(expandFallbackCandidates([{ base: "home", relPath: "bin/tool.exe" }], ctxFor("win32-x64", { USERPROFILE: "C:\\u", PATHEXT: ".EXE;.CMD" }))).toEqual([
      "C:\\u\\bin\\tool.exe",
    ])
  }, 10_000)

  test("the platform seam's public surface names no Harness vendor (MH-33)", async () => {
    const seam = await import("../src/cross-os-platform.mjs")
    const vendorNamed = Object.keys(seam).filter((name) => /devin|antigravity|localharness|agy_acp/i.test(name))
    expect(vendorNamed).toEqual([])
  }, 10_000)

  test("hasPathSeparator drives explicit-vs-search in resolveExecutable's shape", () => {
    expect(hasPathSeparator("devin", "darwin")).toBe(false)
    expect(hasPathSeparator("./devin", "darwin")).toBe(true)
    expect(hasPathSeparator("devin.exe", "win32")).toBe(false)
    expect(hasPathSeparator("devin", "win32")).toBe(false)
    expect(hasPathSeparator("C:\\x\\devin", "win32")).toBe(true)
    expect(hasPathSeparator("./devin", "win32")).toBe(true)
  }, 10_000)
})

describe("cross-os-platform F4: executable verification", () => {
  const dir = mkdtempSync(join(tmpdir(), "mh28-verify-"))

  test.skipIf(isWindowsPlatform())("POSIX: probe preserves permission semantics (X_OK, regular file, symlink evidence)", () => {
    const mac = ctxFor("darwin-arm64", {})
    const ok = join(dir, "ok.sh")
    writeFileSync(ok, "#!/bin/sh\nexit 0\n")
    chmodSync(ok, 0o755)
    expect(probeExecutableFile(ok, mac)).toEqual({ ok: true })
    const nonexec = join(dir, "noexec.sh")
    writeFileSync(nonexec, "#!/bin/sh\nexit 0\n")
    chmodSync(nonexec, 0o644)
    expect(probeExecutableFile(nonexec, mac)).toMatchObject({ ok: false, reason: "not_executable" })
    mkdirSync(join(dir, "asdir"), { recursive: true })
    expect(probeExecutableFile(join(dir, "asdir"), mac)).toMatchObject({ ok: false, reason: "not_regular" })
    expect(probeExecutableFile(join(dir, "absent"), mac)).toMatchObject({ ok: false, reason: "missing" })
    symlinkSync(join(dir, "gone-target"), join(dir, "broken"))
    expect(probeExecutableFile(join(dir, "broken"), mac)).toMatchObject({ ok: false, reason: "missing" })
    symlinkSync(join(dir, "loop"), join(dir, "loop"))
    expect(probeExecutableFile(join(dir, "loop"), mac)).toMatchObject({ ok: false, reason: "symlink_loop" })
  })

  test.skipIf(isWindowsPlatform())("POSIX: verify recognizes Mach-O/ELF/shebang and rejects malformed headers and empties", () => {
    const mac = ctxFor("darwin-arm64", {})
    const script = join(dir, "verify.sh")
    writeFileSync(script, "#!/bin/sh\nexit 0\n")
    chmodSync(script, 0o755)
    expect(verifyExecutableFile(script, mac)).toEqual({ ok: true })
    const relInterp = join(dir, "rel.sh")
    writeFileSync(relInterp, "#!bin/sh\nexit 0\n")
    chmodSync(relInterp, 0o755)
    expect(verifyExecutableFile(relInterp, mac)).toMatchObject({ ok: false, reason: "malformed_header" })
    const empty = join(dir, "empty")
    writeFileSync(empty, "")
    chmodSync(empty, 0o755)
    expect(verifyExecutableFile(empty, mac)).toMatchObject({ ok: false, reason: "malformed_header" })
    const bogus = join(dir, "bogus")
    writeFileSync(bogus, "not-an-executable-header")
    chmodSync(bogus, 0o755)
    expect(verifyExecutableFile(bogus, mac)).toMatchObject({ ok: false, reason: "malformed_header" })
    const elf = join(dir, "elf")
    writeFileSync(elf, new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0]))
    chmodSync(elf, 0o755)
    expect(verifyExecutableFile(elf, mac)).toEqual({ ok: true })
    const macho = join(dir, "macho")
    writeFileSync(macho, new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]))
    chmodSync(macho, 0o755)
    expect(verifyExecutableFile(macho, mac)).toEqual({ ok: true })
    const fat = join(dir, "fat")
    writeFileSync(fat, new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2]))
    chmodSync(fat, 0o755)
    expect(verifyExecutableFile(fat, mac)).toEqual({ ok: true })
  })

  test("win32: MZ/PE .exe and non-empty .cmd verify; missing, wrong header and non-PATHEXT fail", () => {
    const ctx = ctxFor("win32-x64", { PATHEXT: ".COM;.EXE;.BAT;.CMD" })
    const io = fakeIo({
      "C:\\bin\\ok.exe": { kind: "file", bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), mode: 0o777 },
      "C:\\bin\\ok.cmd": { kind: "file", bytes: enc("@echo off\r\n"), mode: 0o777 },
      "C:\\bin\\bad.exe": { kind: "file", bytes: enc("not mz"), mode: 0o777 },
      "C:\\bin\\empty.cmd": { kind: "file", bytes: enc(""), mode: 0o777 },
      "C:\\bin\\tool": { kind: "file", bytes: new Uint8Array([0x4d, 0x5a]), mode: 0o777 },
      "C:\\bin\\asdir.exe": { kind: "directory" },
      "C:\\bin\\fifo.exe": { kind: "fifo" },
      "C:\\bin\\loop.exe": { kind: "symlink-loop" },
      "C:\\bin\\broken.exe": { kind: "broken-symlink", target: "C:\\bin\\gone.exe" },
      "C:\\bin\\link.exe": { kind: "symlink", target: "C:\\bin\\ok.exe" },
    })
    expect(verifyExecutableFile("C:\\bin\\ok.exe", ctx, io)).toEqual({ ok: true })
    expect(verifyExecutableFile("C:\\bin\\ok.cmd", ctx, io)).toEqual({ ok: true })
    expect(verifyExecutableFile("C:\\bin\\link.exe", ctx, io)).toEqual({ ok: true })
    expect(verifyExecutableFile("C:\\bin\\bad.exe", ctx, io)).toMatchObject({ ok: false, reason: "malformed_header" })
    expect(verifyExecutableFile("C:\\bin\\empty.cmd", ctx, io)).toMatchObject({ ok: false, reason: "malformed_header" })
    expect(verifyExecutableFile("C:\\bin\\tool", ctx, io)).toMatchObject({ ok: false, reason: "not_executable" })
    expect(verifyExecutableFile("C:\\bin\\asdir.exe", ctx, io)).toMatchObject({ ok: false, reason: "not_regular" })
    expect(verifyExecutableFile("C:\\bin\\fifo.exe", ctx, io)).toMatchObject({ ok: false, reason: "not_regular" })
    expect(verifyExecutableFile("C:\\bin\\loop.exe", ctx, io)).toMatchObject({ ok: false, reason: "symlink_loop" })
    expect(verifyExecutableFile("C:\\bin\\broken.exe", ctx, io)).toMatchObject({ ok: false, reason: "missing" })
    expect(verifyExecutableFile("C:\\bin\\absent.exe", ctx, io)).toMatchObject({ ok: false, reason: "missing" })
  }, 10_000)

  test("win32 probe: regular file + runnable extension only — no content read", () => {
    const ctx = ctxFor("win32-x64", { PATHEXT: ".EXE;.CMD" })
    const io = fakeIo({
      "C:\\bin\\ok.exe": { kind: "file", bytes: enc("anything"), mode: 0o777 },
      "C:\\bin\\ok.txt": { kind: "file", bytes: enc("anything"), mode: 0o777 },
    })
    expect(probeExecutableFile("C:\\bin\\ok.exe", ctx, io)).toEqual({ ok: true })
    expect(probeExecutableFile("C:\\bin\\ok.txt", ctx, io)).toMatchObject({ ok: false, reason: "not_executable" })
  }, 10_000)

  test("normalizePathSlashes maps separators to the target's", () => {
    expect(normalizePathSlashes("a/b/c", "win32")).toBe("a\\b\\c")
    expect(normalizePathSlashes("a\\b\\c", "darwin")).toBe("a\\b\\c")
    expect(normalizePathSlashes("a/b", "darwin")).toBe("a/b")
  }, 10_000)
})

describe("cross-os-platform F8: spawn argv normalization", () => {
  const verifiedCmdIo = (verifiedPaths: readonly string[]) => {
    const allowed = new Set(verifiedPaths.map((p) => p.toLowerCase()))
    return {
      stat: (filePath: string) => {
        if (!allowed.has(filePath.toLowerCase())) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
        return {
          isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false,
          isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false, mode: 0o100755,
        }
      },
      readHead: (filePath: string) => {
        if (!allowed.has(filePath.toLowerCase())) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
        return new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
      },
    }
  }

  for (const target of SUPPORTED_TARGETS) {
    test(`${target}: .cmd/.bat wrap via verified ComSpec, everything else passes through`, () => {
      const win = TARGET_PLATFORM[target] === "win32"
      const ctx = ctxFor(target, { USERPROFILE: "C:\\u", ComSpec: "C:\\Win\\cmd.exe", HOME: "/u" })
      const io = verifiedCmdIo(["C:\\Win\\cmd.exe"])
      const cmd = normalizeSpawnArgv(["C:\\bin\\tool.cmd", "run", "x"], ctx, io)
      const bat = normalizeSpawnArgv(["C:\\bin\\tool.BAT"], ctx, io)
      const exe = normalizeSpawnArgv(["C:\\bin\\tool.exe", "run"], ctx, io)
      if (win) {
        expect(cmd).toEqual(["C:\\Win\\cmd.exe", "/d", "/s", "/c", "C:\\bin\\tool.cmd", "run", "x"])
        expect(bat).toEqual(["C:\\Win\\cmd.exe", "/d", "/s", "/c", "C:\\bin\\tool.BAT"])
      } else {
        expect(cmd).toEqual(["C:\\bin\\tool.cmd", "run", "x"])
        expect(bat).toEqual(["C:\\bin\\tool.BAT"])
      }
      expect(exe).toEqual(["C:\\bin\\tool.exe", "run"])
    }, 10_000)
  }

  test("Finding #8: win32 ComSpec lookup is case-insensitive, falls back to verified SystemRoot/windir, rejects untrusted/missing processors, and rejects untrusted PATH roots", () => {
    const lower = ctxFor("win32-x64", { comspec: "D:\\shell\\cmd.exe" })
    expect(normalizeSpawnArgv(["a.cmd"], lower, verifiedCmdIo(["D:\\shell\\cmd.exe"]))).toEqual([
      "D:\\shell\\cmd.exe", "/d", "/s", "/c", "a.cmd",
    ])
    // Untrusted non-cmd ComSpec falls back to verified SystemRoot\System32\cmd.exe.
    const spoofed = ctxFor("win32-x64", { ComSpec: "C:\\evil\\pwsh.exe", SystemRoot: "C:\\Windows" })
    expect(normalizeSpawnArgv(["a.cmd"], spoofed, verifiedCmdIo(["C:\\evil\\pwsh.exe", "C:\\Windows\\System32\\cmd.exe"]))).toEqual([
      "C:\\Windows\\System32\\cmd.exe", "/d", "/s", "/c", "a.cmd",
    ])
    // Missing or unverified command processor fails closed (never bare "cmd.exe").
    const none = ctxFor("win32-x64", {})
    expect(() => normalizeSpawnArgv(["a.cmd"], none, verifiedCmdIo([]))).toThrow(/command processor/i)

    // Untrusted PATH roots (empty, '.', relative, drive-relative, UNC) never enter pathSearchCandidates.
    const winPathCtx = ctxFor("win32-x64", {
      PATH: ';.;relative\\dir;C:drive-rel;\\\\evil\\share;C:\\Trusted\\Bin',
      PATHEXT: ".EXE;.CMD",
    })
    expect(pathSearchCandidates("agy", "C:\\workspace\\untrusted", winPathCtx)).toEqual([
      "C:\\Trusted\\Bin\\agy.EXE",
      "C:\\Trusted\\Bin\\agy.CMD",
    ])
    const posixPathCtx = ctxFor("darwin-arm64", {
      PATH: ":.:./local:rel/bin:/usr/local/bin",
    })
    expect(pathSearchCandidates("agy", "/workspace/untrusted", posixPathCtx)).toEqual([
      "/usr/local/bin/agy",
    ])
  }, 10_000)
})

describe("cross-os-platform F9: subprocess tree termination", () => {
  const fakeProc = (opts?: { exitAfter?: number }) => {
    const calls: Array<string | number | undefined> = []
    const stdinCalls: string[] = []
    let resolveExit: (v: number) => void = () => { }
    const exited = new Promise<number>((resolve) => { resolveExit = resolve })
    if (opts?.exitAfter !== undefined) setTimeout(() => resolveExit(143), opts.exitAfter)
    return {
      calls,
      stdinCalls,
      resolveExit,
      proc: {
        pid: 4242,
        exited,
        stdin: { end: () => { stdinCalls.push("end") } },
        kill: (signal?: number | NodeJS.Signals) => { calls.push(signal) },
      },
    }
  }

  test("posix: closes stdin, SIGTERM, escalates to SIGKILL after grace", async () => {
    const { proc, calls, stdinCalls } = fakeProc()
    await terminateSubprocess(proc, { graceMs: 20, ctx: { platform: "darwin" } })
    expect(stdinCalls).toEqual(["end"])
    expect(calls).toEqual([undefined, 9])
  }, 10_000)

  test("posix: exits within grace — no escalation", async () => {
    const { proc, calls } = fakeProc({ exitAfter: 5 })
    await terminateSubprocess(proc, { graceMs: 2_000, ctx: { platform: "darwin" } })
    expect(calls).toEqual([undefined])
  }, 10_000)

  test("win32: taskkill /T then /T /F plus direct kill on hang", async () => {
    const { proc, calls } = fakeProc()
    const taskkills: string[][] = []
    await terminateSubprocess(proc, {
      graceMs: 20,
      ctx: { platform: "win32", env: { SystemRoot: "C:\\Windows" } },
      runTaskkill: async (argv) => { taskkills.push([...argv]) },
    })
    expect(taskkills).toEqual([
      ["C:\\Windows\\System32\\taskkill.exe", "/PID", "4242", "/T"],
      ["C:\\Windows\\System32\\taskkill.exe", "/PID", "4242", "/T", "/F"],
    ])
    expect(calls).toEqual([undefined])
  }, 10_000)

  test("win32: no pid — falls back to direct kill in both stages", async () => {
    const calls: Array<string | number | undefined> = []
    let resolveExit: (v: number) => void = () => { }
    const exited = new Promise<number>((resolve) => { resolveExit = resolve })
    const proc = { exited, kill: (s?: number | NodeJS.Signals) => calls.push(s) }
    const taskkills: string[][] = []
    await terminateSubprocess(proc, {
      graceMs: 20,
      ctx: { platform: "win32" },
      runTaskkill: async (argv) => { taskkills.push([...argv]) },
    })
    expect(taskkills).toEqual([])
    expect(calls).toEqual([undefined, undefined])
    resolveExit(1)
  }, 10_000)

  // MH-28 P-6: teardown must be bounded on every stage and must terminate
  // the OWNED process tree, not just its leader. All ops below are
  // injected — no Windows binary executes on this host and no real
  // process is signalled.
  test("win32: a never-settling taskkill cannot stall teardown — each stage is bounded and the escalation fires exactly once (MH-28 P-6)", async () => {
    const { proc, calls } = fakeProc()
    const taskkills: string[][] = []
    const started = Date.now()
    await terminateSubprocess(proc, {
      graceMs: 20,
      stageMs: 25,
      settleMs: 15,
      ctx: { platform: "win32", env: { SystemRoot: "C:\\Windows" } },
      // The injected op NEVER settles — the hang the finding names. Under
      // the unfixed await-per-stage shape this call never returned.
      runTaskkill: (argv) => {
        taskkills.push([...argv])
        return new Promise(() => { })
      },
    })
    // Both stages still ran — graceful /T then exactly one /T /F escalation.
    expect(taskkills).toEqual([
      ["C:\\Windows\\System32\\taskkill.exe", "/PID", "4242", "/T"],
      ["C:\\Windows\\System32\\taskkill.exe", "/PID", "4242", "/T", "/F"],
    ])
    expect(calls).toEqual([undefined])
    // Worst case = stageMs + graceMs + stageMs + settleMs (~85ms here), never
    // an unbounded hang.
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 10_000)

  test("posix: owned descendants take the same SIGTERM→SIGKILL escalation — a leader settling inside grace does not discharge them (MH-28 P-6)", async () => {
    const { proc, calls } = fakeProc({ exitAfter: 5 })
    const signalled: Array<readonly [number, string | number | NodeJS.Signals | undefined]> = []
    await terminateSubprocess(proc, {
      graceMs: 200,
      stageMs: 50,
      settleMs: 30,
      ctx: { platform: "darwin" },
      // The census names the owned tree — two children of the leader.
      listDescendants: async (pid) => (pid === 4242 ? [4300, 4301] : []),
      signalPid: (pid, signal) => {
        signalled.push([pid, signal])
      },
    })
    // The leader got its usual SIGTERM (proc.kill) and settled inside
    // grace — never SIGKILL'd — while its owned descendants still took the
    // one escalation. No other pid was touched.
    expect(calls).toEqual([undefined])
    expect(signalled).toEqual([
      [4300, "SIGTERM"],
      [4301, "SIGTERM"],
      [4300, "SIGKILL"],
      [4301, "SIGKILL"],
    ])
  }, 10_000)

  test("posix: a hung leader plus owned descendants escalates once — tree SIGKILL, leader kill(9), bounded settle (MH-28 P-6)", async () => {
    const { proc, calls } = fakeProc()
    const signalled: Array<readonly [number, string | number | NodeJS.Signals | undefined]> = []
    const started = Date.now()
    await terminateSubprocess(proc, {
      graceMs: 20,
      stageMs: 25,
      settleMs: 15,
      ctx: { platform: "darwin" },
      listDescendants: async (pid) => (pid === 4242 ? [4400] : []),
      signalPid: (pid, signal) => {
        signalled.push([pid, signal])
      },
    })
    expect(calls).toEqual([undefined, 9])
    expect(signalled).toEqual([
      [4400, "SIGTERM"],
      [4400, "SIGKILL"],
    ])
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 10_000)

  // MH-28 P-6 residual (CS-SEC-04): the post-grace re-census walks ppid
  // chains rooted at the leader — a leader that already exited reparents
  // survivors to init, so the re-census reads them missing. The SIGKILL
  // stage must signal the UNION of the TERM-time census and the re-census,
  // never the re-census alone.
  test("posix: a TERM-time descendant the re-census loses (leader exited, orphan reparented) still receives SIGKILL (CS-SEC-04)", async () => {
    const { proc, calls } = fakeProc({ exitAfter: 5 })
    const signalled: Array<readonly [number, string | number | NodeJS.Signals | undefined]> = []
    let census = 0
    await terminateSubprocess(proc, {
      graceMs: 200,
      stageMs: 50,
      settleMs: 30,
      ctx: { platform: "darwin" },
      // First census captures the owned child; the post-grace re-census
      // runs after the leader exited, so the reparented orphan is gone
      // from the ppid walk — exactly the escape the finding names.
      listDescendants: async (pid) => {
        census += 1
        return pid === 4242 && census === 1 ? [4300] : []
      },
      signalPid: (pid, signal) => {
        signalled.push([pid, signal])
      },
    })
    // The leader settled inside grace — never killed — while the owned
    // orphan still took its single escalation from the captured census.
    expect(calls).toEqual([undefined])
    expect(signalled).toEqual([
      [4300, "SIGTERM"],
      [4300, "SIGKILL"],
    ])
  }, 10_000)

  test("posix: the SIGKILL union also reaches a late child the re-census discovers, and nothing else (CS-SEC-04)", async () => {
    const { proc, calls } = fakeProc()
    const signalled: Array<readonly [number, string | number | NodeJS.Signals | undefined]> = []
    let census = 0
    await terminateSubprocess(proc, {
      graceMs: 20,
      stageMs: 25,
      settleMs: 15,
      ctx: { platform: "darwin" },
      listDescendants: async (pid) => {
        census += 1
        // TERM-time tree {4300}; post-grace re-census finds only the
        // late-spawned {4400}. Union kills both — and only the owned set.
        return pid === 4242 ? (census === 1 ? [4300] : [4400]) : []
      },
      signalPid: (pid, signal) => {
        signalled.push([pid, signal])
      },
    })
    expect(calls).toEqual([undefined, 9])
    expect(signalled).toEqual([
      [4300, "SIGTERM"],
      [4300, "SIGKILL"],
      [4400, "SIGKILL"],
    ])
  }, 10_000)

  test("posix: a descendant census that never settles degrades to leader-only teardown — bounded, not hung (MH-28 P-6)", async () => {
    const { proc, calls } = fakeProc()
    const started = Date.now()
    await terminateSubprocess(proc, {
      graceMs: 15,
      stageMs: 20,
      settleMs: 10,
      ctx: { platform: "darwin" },
      listDescendants: () => new Promise(() => { }),
    })
    expect(calls).toEqual([undefined, 9])
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 10_000)

  test("posix: settled leaders with clean trees return promptly — stage timers are cleared, not left pending (MH-28 P-6)", async () => {
    const { proc } = fakeProc({ exitAfter: 2 })
    const started = Date.now()
    await terminateSubprocess(proc, {
      graceMs: 60_000,
      stageMs: 60_000,
      settleMs: 60_000,
      ctx: { platform: "darwin" },
      listDescendants: async () => [],
    })
    // The exit settles in ~2ms; leaked stage timers would hold the answer.
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 10_000)

  // MH-28 remediation-3: `proc.exited` resolves the exit CODE — a clean
  // exit (0) is falsy. The grace probe must compare against the timeout
  // sentinel, never the resolved value's truthiness, or a clean leader
  // takes the kill path it never needed.
  test("posix: exit code 0 counts as settled — a cleanly-exited leader never takes the kill path", async () => {
    const { proc, calls, resolveExit } = fakeProc()
    const pending = terminateSubprocess(proc, { graceMs: 200, ctx: { platform: "darwin" } })
    resolveExit(0)
    const receipt = await pending
    // One SIGTERM (the bare proc.kill()) and nothing else — `exited`
    // resolved the falsy 0, which is a settled leader, not a timeout.
    expect(calls).toEqual([undefined])
    expect(receipt).toEqual({ cleared: true, escalated: false, survivors: [] })
  }, 10_000)

  test("win32: exit code 0 counts as settled — no taskkill /F escalation on a clean exit", async () => {
    const { proc, calls, resolveExit } = fakeProc()
    const taskkills: string[][] = []
    const pending = terminateSubprocess(proc, {
      graceMs: 200,
      ctx: { platform: "win32", env: { SystemRoot: "C:\\Windows" } },
      runTaskkill: async (argv) => { taskkills.push([...argv]) },
    })
    resolveExit(0)
    const receipt = await pending
    // Graceful /T ran; the clean exit must return before the /F
    // escalation and its direct proc.kill().
    expect(taskkills).toEqual([["C:\\Windows\\System32\\taskkill.exe", "/PID", "4242", "/T"]])
    expect(calls).toEqual([])
    expect(receipt).toEqual({ cleared: true, escalated: false, survivors: [] })
  }, 10_000)

  test("posix: exit code 0 with owned descendants still escalates the tree once — only the leader's kill(9) is skipped", async () => {
    const { proc, calls, resolveExit } = fakeProc()
    const signalled: Array<readonly [number, string | number | NodeJS.Signals | undefined]> = []
    const pending = terminateSubprocess(proc, {
      graceMs: 200,
      stageMs: 50,
      settleMs: 30,
      ctx: { platform: "darwin" },
      listDescendants: async (pid) => (pid === 4242 ? [4300] : []),
      signalPid: (pid, signal) => {
        signalled.push([pid, signal])
      },
      probePid: () => "dead",
    })
    resolveExit(0)
    const receipt = await pending
    // The falsy-but-settled leader skips only its own escalation kill;
    // the descendant-union SIGKILL stage is unchanged.
    expect(calls).toEqual([undefined])
    expect(signalled).toEqual([
      [4300, "SIGTERM"],
      [4300, "SIGKILL"],
    ])
    expect(receipt.cleared).toBe(true)
    expect(receipt.escalated).toBe(true)
  }, 10_000)

  // MH-46: a reap must never report silent success on a tree it could not
  // observe. A leader that already exited reparents survivors to init, so a
  // descendant census rooted at its (possibly reused) pid is uninformative
  // — or worse, names a stranger's tree. The pre-exited leader path never
  // runs the census and never signals a discovered pid; it reports the
  // tree unobserved instead of claiming cleared.
  test("posix: a leader already exited before teardown reports unobserved — no census, no descendant signals (MH-46)", async () => {
    const { proc, calls, resolveExit } = fakeProc()
    resolveExit(0)
    let censuses = 0
    const signalled: Array<readonly [number, string | number | NodeJS.Signals | undefined]> = []
    const receipt = await terminateSubprocess(proc, {
      graceMs: 50,
      ctx: { platform: "darwin" },
      listDescendants: async (pid) => {
        censuses += 1
        return pid === 4242 ? [4300] : []
      },
      signalPid: (pid, signal) => {
        signalled.push([pid, signal])
      },
    })
    // The handle-level leader kill is still attempted (a no-op on a dead
    // process), but the census never ran and no raw pid was signalled.
    expect(calls).toEqual([undefined])
    expect(censuses).toBe(0)
    expect(signalled).toEqual([])
    expect(receipt).toEqual({ cleared: false, escalated: false, survivors: [], reason: "unobserved" })
  }, 10_000)

  test("posix: a descendant census that never settles reports unobserved — the leader's own death cannot clear an unknown tree (MH-46)", async () => {
    const { proc, calls } = fakeProc()
    const receipt = await terminateSubprocess(proc, {
      graceMs: 15,
      stageMs: 20,
      settleMs: 10,
      ctx: { platform: "darwin" },
      listDescendants: () => new Promise(() => { }),
      probePid: () => "dead",
    })
    expect(calls).toEqual([undefined, 9])
    expect(receipt).toEqual({ cleared: false, escalated: true, survivors: [], reason: "unobserved" })
  }, 10_000)

  test("posix: a pidless handle reports unobserved — the leader settled but the tree was never enumerable (MH-46)", async () => {
    const calls: Array<string | number | undefined> = []
    let resolveExit: (v: number) => void = () => { }
    const exited = new Promise<number>((resolve) => { resolveExit = resolve })
    const proc = { exited, kill: (s?: number | NodeJS.Signals) => calls.push(s) }
    const pending = terminateSubprocess(proc, { graceMs: 50, ctx: { platform: "darwin" } })
    resolveExit(0)
    const receipt = await pending
    expect(calls).toEqual([undefined])
    expect(receipt).toEqual({ cleared: false, escalated: false, survivors: [], reason: "unobserved" })
  }, 10_000)

  test("posix: survivors after SIGKILL are enumerated by live probe, not assumed (MH-46)", async () => {
    const { proc, calls } = fakeProc()
    const receipt = await terminateSubprocess(proc, {
      graceMs: 15,
      stageMs: 20,
      settleMs: 10,
      ctx: { platform: "darwin" },
      listDescendants: async (pid) => (pid === 4242 ? [4300] : []),
      signalPid: () => { },
      probePid: (pid) => (pid === 4300 ? "alive" : "dead"),
    })
    expect(calls).toEqual([undefined, 9])
    expect(receipt).toEqual({ cleared: false, escalated: true, survivors: [4300], reason: "survivors" })
  }, 10_000)

  test("win32: a leader already exited before teardown never runs taskkill — the tree is unobservable (MH-46)", async () => {
    const { proc, calls, resolveExit } = fakeProc()
    resolveExit(0)
    const taskkills: string[][] = []
    const receipt = await terminateSubprocess(proc, {
      graceMs: 50,
      ctx: { platform: "win32" },
      runTaskkill: async (argv) => { taskkills.push([...argv]) },
    })
    expect(taskkills).toEqual([])
    expect(calls).toEqual([undefined])
    expect(receipt).toEqual({ cleared: false, escalated: false, survivors: [], reason: "unobserved" })
  }, 10_000)

  // MH-46 group-owned reaps: `processGroupId` names the owned POSIX
  // process group minted at a detached spawn. Group membership survives
  // the leader's exit, so it is the one census that still sees reparented
  // orphans. Probes before signals keep a second close signal-free.
  test("posix group: an already-dead owned group returns cleared with zero signals (MH-46)", async () => {
    const { proc } = fakeProc()
    const groupSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const pidSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const receipt = await terminateSubprocess(proc, {
      ctx: { platform: "darwin" },
      processGroupId: 4242,
      probeGroup: () => "dead",
      probePid: () => "dead",
      signalGroup: (pgid, signal) => { groupSignals.push([pgid, signal]) },
      signalPid: (pid, signal) => { pidSignals.push([pid, signal]) },
      listGroupMembers: async () => [],
      listDescendants: async () => { throw new Error("census must never run in group mode") },
    })
    expect(receipt).toEqual({ cleared: true, escalated: false, survivors: [] })
    expect(groupSignals).toEqual([])
    expect(pidSignals).toEqual([])
  }, 10_000)

  test("posix group: SIGTERM drains the group — cleared without escalation even after the leader exited (MH-46)", async () => {
    const { proc, resolveExit } = fakeProc()
    let groupAlive = true
    const groupSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const pidSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const pending = terminateSubprocess(proc, {
      graceMs: 50,
      ctx: { platform: "darwin" },
      processGroupId: 4242,
      probeGroup: () => (groupAlive ? "alive" : "dead"),
      signalGroup: (pgid, signal) => {
        groupSignals.push([pgid, signal])
        if (signal === "SIGTERM") groupAlive = false
      },
      probePid: () => "dead",
      signalPid: (pid, signal) => { pidSignals.push([pid, signal]) },
      listGroupMembers: async () => (groupAlive ? [4401] : []),
      listDescendants: async () => { throw new Error("census must never run in group mode") },
    })
    resolveExit(0)
    const receipt = await pending
    expect(receipt).toEqual({ cleared: true, escalated: false, survivors: [] })
    // The group got one TERM; the already-exited leader got no raw-pid
    // signal — its pid may already be reused.
    expect(groupSignals).toEqual([[4242, "SIGTERM"]])
    expect(pidSignals).toEqual([])
  }, 10_000)

  test("posix group: a TERM-surviving member escalates once and the survivors are reported by name (MH-46)", async () => {
    const { proc } = fakeProc()
    let memberAlive = true
    let leaderAlive = true
    const groupSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const pidSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const receipt = await terminateSubprocess(proc, {
      graceMs: 15,
      stageMs: 20,
      settleMs: 10,
      ctx: { platform: "darwin" },
      processGroupId: 4242,
      probeGroup: () => (memberAlive ? "alive" : "dead"),
      signalGroup: (pgid, signal) => {
        groupSignals.push([pgid, signal])
        if (signal === "SIGKILL") memberAlive = false
      },
      // The leader is live (it may have left its group); its own KILL is
      // what finally drops it.
      probePid: (pid) => (pid === 4242 && leaderAlive ? "alive" : "dead"),
      signalPid: (pid, signal) => {
        pidSignals.push([pid, signal])
        if (pid === 4242 && signal === "SIGKILL") leaderAlive = false
      },
      listGroupMembers: async () => (memberAlive ? [4401] : []),
    })
    // Group and leader each get TERM then KILL on their own channel — a
    // group-signal-twice or leader-signal-never mutation cannot pass.
    expect(groupSignals).toEqual([
      [4242, "SIGTERM"],
      [4242, "SIGKILL"],
    ])
    expect(pidSignals).toEqual([
      [4242, "SIGTERM"],
      [4242, "SIGKILL"],
    ])
    expect(receipt).toEqual({ cleared: true, escalated: true, survivors: [] })
  }, 10_000)

  test("posix group: a member that survives SIGKILL is reported by pid, never silently cleared (MH-46)", async () => {
    const { proc } = fakeProc()
    const groupSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const pidSignals: Array<readonly [number, number | NodeJS.Signals]> = []
    const receipt = await terminateSubprocess(proc, {
      graceMs: 15,
      stageMs: 20,
      settleMs: 10,
      ctx: { platform: "darwin" },
      processGroupId: 4242,
      probeGroup: () => "alive",
      signalGroup: (pgid, signal) => { groupSignals.push([pgid, signal]) },
      probePid: () => "dead",
      signalPid: (pid, signal) => { pidSignals.push([pid, signal]) },
      listGroupMembers: async () => [4401],
    })
    expect(groupSignals).toEqual([
      [4242, "SIGTERM"],
      [4242, "SIGKILL"],
    ])
    expect(pidSignals).toEqual([])
    expect(receipt).toEqual({ cleared: false, escalated: true, survivors: [4401], reason: "survivors" })
  }, 10_000)
})

// MH-28/S-3: platformOfTarget fails closed. Anything outside the four
// supported tuples — including a bare "darwin" or an unknown OS/arch —
// yields undefined; the historical darwin default masked unsupported
// installs as supported Darwin targets.
describe("cross-os-platform: platformOfTarget fails closed (S-3)", () => {
  test("returns the OS only for supported target keys", () => {
    expect(platformOfTarget("darwin-arm64")).toBe("darwin")
    expect(platformOfTarget("darwin-x64")).toBe("darwin")
    expect(platformOfTarget("linux-x64")).toBe("linux")
    expect(platformOfTarget("linux-arm64")).toBe("linux")
    expect(platformOfTarget("win32-x64")).toBe("win32")
    expect(platformOfTarget("win32-arm64")).toBe("win32")
  }, 10_000)
  test("refuses every non-tuple string — no silent Darwin default", () => {
    for (const bogus of ["darwin", "linux", "win32", "darwin-mips", "freebsd-x64", "", "darwin-arm64-extra"]) {
      expect(platformOfTarget(bogus)).toBeUndefined()
    }
  }, 10_000)
})

// MH-28/S-11: the .d.mts declaration is a contract for the .mjs runtime —
// every declared VALUE export must exist at runtime and every runtime
// export must be declared. Type-only exports (interface/type) are erased
// by compilation and are intentionally excluded from parity.
describe("cross-os-platform: declaration/implementation parity (S-11)", () => {
  test("every .mjs runtime export is declared in .d.mts and vice versa", async () => {
    const impl = await import("../src/cross-os-platform.mjs")
    const declPath = fileURLToPath(new URL("../src/cross-os-platform.d.mts", import.meta.url))
    const declText = readFileSync(declPath, "utf8")
    const declaredValues = new Set(
      [...declText.matchAll(/^export\s+(?:const|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]!),
    )
    const runtimeNames = new Set(Object.keys(impl))
    const undeclared = [...runtimeNames].filter(name => !declaredValues.has(name))
    const phantom = [...declaredValues].filter(name => !runtimeNames.has(name))
    expect(undeclared).toEqual([])
    expect(phantom).toEqual([])
  }, 10_000)
})

// SET-24/F11 repair (set-24-r1 MAJOR-1): the default runner itself, driven
// through real fake executables — no injected `spawn` double. The timeout
// SIGKILL, the 64 KiB stdout cap and the exit/failure mapping are proved by
// observable process effects (a pidfile, a truncated payload), not stubs.
describe("cross-os-platform F11: versionSpawn default runner against real executables", () => {
  const POSIX = process.platform !== "win32"
  const scratchDirs: string[] = []
  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const scratch = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    scratchDirs.push(dir)
    return dir
  }
  const fakeBin = (name: string, body: string) => {
    const dir = scratch("set24-runner-")
    const bin = join(dir, name)
    writeFileSync(bin, body, { mode: 0o755 })
    return { dir, bin }
  }

  ;(POSIX ? test : test.skip)("a zero-exit fake executable reports ok with captured stdout", async () => {
    const { bin } = fakeBin("fake-harness", `#!/bin/sh\necho "fake-harness 1.2.3"\n`)
    const result = await versionSpawn(bin, ["--version"], { timeoutMs: 5_000 })
    expect(result).toEqual({ ok: true, exitCode: 0, stdout: "fake-harness 1.2.3\n" })
  })

  ;(POSIX ? test : test.skip)("a non-zero exit keeps its exit code and reports nonzero-exit", async () => {
    const { bin } = fakeBin("fake-harness", `#!/bin/sh\necho partial\nexit 3\n`)
    const result = await versionSpawn(bin, ["--version"], { timeoutMs: 5_000 })
    expect(result).toEqual({ ok: false, exitCode: 3, stdout: "partial\n", reason: "nonzero-exit" })
  })

  ;(POSIX ? test : test.skip)("a child that ignores SIGTERM is SIGKILLed at the deadline — nothing survives the probe", async () => {
    const dir = scratch("set24-sleeper-")
    const pidFile = join(dir, "pid")
    const bin = join(dir, "sleeper")
    writeFileSync(
      bin,
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\ntrap '' TERM\nwhile :; do sleep 1; done\n`,
      { mode: 0o755 },
    )
    const result = await versionSpawn(bin, ["--version"], { timeoutMs: 1500 })
    expect(result).toMatchObject({ ok: false, exitCode: null, reason: "timeout" })
    const pid = Number(readFileSync(pidFile, "utf8").trim())
    let alive = true
    try {
      for (let attempt = 0; attempt < 50 && alive; attempt++) {
        try {
          process.kill(pid, 0)
        } catch {
          alive = false
        }
        if (alive) await new Promise((resolve) => setTimeout(resolve, 40))
      }
      expect(alive).toBe(false)
    } finally {
      // If the runner's kill is ever removed the probe leaks a live child —
      // clean it up so the mutation leaves no stray process behind.
      try {
        process.kill(pid, "SIGKILL")
      } catch {
        // already reaped
      }
    }
  })

  ;(POSIX ? test : test.skip)("stdout beyond the 64 KiB cap is truncated — the probe never buffers unbounded", async () => {
    const dir = scratch("set24-cap-")
    const payload = join(dir, "payload")
    writeFileSync(payload, "x".repeat(200 * 1024))
    const bin = join(dir, "cat-payload")
    writeFileSync(bin, `#!/bin/sh\nexec cat ${JSON.stringify(payload)}\n`, { mode: 0o755 })
    const result = await versionSpawn(bin, ["--version"], { timeoutMs: 5_000 })
    expect(result).toMatchObject({ ok: true, exitCode: 0 })
    expect(result.stdout).toBe("x".repeat(64 * 1024))
  })

  ;(POSIX ? test : test.skip)("a missing executable reports spawn-failed — the probe never throws", async () => {
    const missing = join(scratch("set24-missing-"), "no-such-bin")
    const result = await versionSpawn(missing, ["--version"], { timeoutMs: 5_000 })
    expect(result).toEqual({ ok: false, exitCode: null, stdout: "", reason: "spawn-failed" })
  })
})

describe("Item #7: fallback root trust, relPath sanitization, pinned commandProcessor, and win32 env merge", () => {
  test("expandFallbackCandidates skips untrusted home/LOCALAPPDATA roots and unsafe relPath entries", () => {
    const table = [
      { base: "home", relPath: ".local/bin/tool", extensions: [".exe"] },
      { base: "localAppData", relPath: "vendor/bin/tool.exe" },
    ] as const
    expect(expandFallbackCandidates(table, ctxFor("darwin-arm64", { HOME: "relative/home" }))).toEqual([])
    expect(expandFallbackCandidates(table, ctxFor("darwin-arm64", { HOME: "" }, "relative/homedir"))).toEqual([])
    expect(expandFallbackCandidates(table, ctxFor("win32-x64", { USERPROFILE: "\\\\evil\\share", LOCALAPPDATA: "C:drive-rel" }))).toEqual([])
    expect(expandFallbackCandidates(table, ctxFor("win32-x64", { USERPROFILE: "C:\\Users\\o", LOCALAPPDATA: "\\\\evil\\local" }))).toEqual([
      "C:\\Users\\o\\.local\\bin\\tool.exe",
    ])

    const unsafeRelPaths = [
      { base: "home", relPath: "" },
      { base: "home", relPath: "../escape/tool" },
      { base: "home", relPath: "sub/./tool" },
      { base: "home", relPath: "/abs/tool" },
      { base: "home", relPath: "\\\\unc\\tool" },
      { base: "home", relPath: "C:\\abs\\tool" },
      { base: "home", relPath: "bad\x00/tool" },
    ] as const
    expect(expandFallbackCandidates(unsafeRelPaths, ctxFor("darwin-arm64", { HOME: "/u" }))).toEqual([])
    expect(expandFallbackCandidates(unsafeRelPaths, ctxFor("win32-x64", { USERPROFILE: "C:\\u" }))).toEqual([])
  }, 10_000)

  test("normalizeSpawnArgv honors an explicit pinned commandProcessor and fails closed if pinned is untrusted or unverified", () => {
    const ctx = ctxFor("win32-x64", { ComSpec: "C:\\Windows\\System32\\cmd.exe", SystemRoot: "C:\\Windows" })
    const cmdBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
    const io = fakeIo({
      "C:\\Windows\\System32\\cmd.exe": { kind: "file", bytes: cmdBytes, mode: 0o755 },
      "D:\\Pinned\\cmd.exe": { kind: "file", bytes: cmdBytes, mode: 0o755 },
      "C:\\evil\\pwsh.exe": { kind: "file", bytes: cmdBytes, mode: 0o755 },
    })
    expect(normalizeSpawnArgv(["C:\\bin\\agy.cmd", "acp"], ctx, io, "D:\\Pinned\\cmd.exe")).toEqual([
      "D:\\Pinned\\cmd.exe",
      "/d",
      "/s",
      "/c",
      "C:\\bin\\agy.cmd",
      "acp",
    ])
    expect(() => normalizeSpawnArgv(["C:\\bin\\agy.cmd"], ctx, io, "\\\\evil\\cmd.exe")).toThrow(/command processor/i)
    expect(() => normalizeSpawnArgv(["C:\\bin\\agy.cmd"], ctx, io, "C:\\evil\\pwsh.exe")).toThrow(/command processor/i)
    expect(() => normalizeSpawnArgv(["C:\\bin\\agy.cmd"], ctx, io, "D:\\Missing\\cmd.exe")).toThrow(/command processor/i)
  }, 10_000)

  test("mergePlatformEnv applies case-insensitive override precedence on win32 and exact-case on posix", () => {
    const winMerged = mergePlatformEnv(
      { ComSpec: "C:\\Windows\\System32\\cmd.exe", Path: "C:\\bin", KEEP: "1" },
      { comspec: "D:\\Custom\\cmd.exe", PATH: "D:\\tools" },
      "win32",
    )
    expect(winMerged).toEqual({
      KEEP: "1",
      comspec: "D:\\Custom\\cmd.exe",
      PATH: "D:\\tools",
    })
    expect(envVar(winMerged, "ComSpec", "win32")).toBe("D:\\Custom\\cmd.exe")

    const posixMerged = mergePlatformEnv(
      { ComSpec: "a", PATH: "/usr/bin" },
      { comspec: "b" },
      "darwin",
    )
    expect(posixMerged).toEqual({ ComSpec: "a", PATH: "/usr/bin", comspec: "b" })
  }, 10_000)

  test("extractFixedZipMembers enforces central-directory, Zip64, local-header, and size bounds", () => {
    // Craft a minimal valid Zip with 1 stored entry ("bin.txt") and corrupt bounds selectively.
    const makeZip = (mutate?: (buf: Uint8Array, view: DataView) => void): Uint8Array => {
      const nameBytes = new TextEncoder().encode("bin.txt")
      const content = new TextEncoder().encode("ok")
      const localLen = 30 + nameBytes.length + content.length
      const cdLen = 46 + nameBytes.length
      const buf = new Uint8Array(localLen + cdLen + 22)
      const view = new DataView(buf.buffer)
      // Local file header at 0
      view.setUint32(0, 0x04034b50, true)
      view.setUint16(26, nameBytes.length, true)
      buf.set(nameBytes, 30)
      buf.set(content, 30 + nameBytes.length)
      // Central directory at localLen
      view.setUint32(localLen, 0x02014b50, true)
      view.setUint32(localLen + 20, content.length, true)
      view.setUint32(localLen + 24, content.length, true)
      view.setUint16(localLen + 28, nameBytes.length, true)
      view.setUint32(localLen + 42, 0, true)
      buf.set(nameBytes, localLen + 46)
      // EOCD at localLen + cdLen
      const eocd = localLen + cdLen
      view.setUint32(eocd, 0x06054b50, true)
      view.setUint16(eocd + 10, 1, true)
      view.setUint32(eocd + 12, cdLen, true)
      view.setUint32(eocd + 16, localLen, true)
      mutate?.(buf, view)
      return buf
    }

    expect(extractFixedZipMembers(makeZip(), ["bin.txt"], { maxMemberBytes: 100 })).toEqual([
      { name: "bin.txt", bytes: new TextEncoder().encode("ok") },
    ])

    // Central directory count overflow against archive size
    expect(() =>
      extractFixedZipMembers(
        makeZip((buf, view) => view.setUint16(buf.length - 22 + 10, 500, true)),
        ["bin.txt"],
        { maxMemberBytes: 100 },
      ),
    ).toThrow(/out of bounds/i)

    // Out-of-bounds compressed payload
    expect(() =>
      extractFixedZipMembers(
        makeZip((_buf, view) => view.setUint32(30 + 7 + 2 + 20, 99, true)),
        ["bin.txt"],
        { maxMemberBytes: 100 },
      ),
    ).toThrow(/exceeds archive bounds/i)

    // Stored compressedSize !== uncompressedSize within archive bounds
    expect(() =>
      extractFixedZipMembers(
        makeZip((_buf, view) => view.setUint32(30 + 7 + 2 + 20, 1, true)),
        ["bin.txt"],
        { maxMemberBytes: 100 },
      ),
    ).toThrow(/mismatch/i)

    // Zip64 marker without valid locator
    expect(() =>
      extractFixedZipMembers(
        makeZip((buf, view) => view.setUint16(buf.length - 22 + 10, 0xffff, true)),
        ["bin.txt"],
        { maxMemberBytes: 100 },
      ),
    ).toThrow(/zip64/i)
  }, 10_000)

  test("readRegularFileNoFollow reads regular files, enforces maxBytes, and rejects symlinks, directories, and FIFOs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-nofollow-"))
    try {
      const regFile = join(dir, "ok.txt")
      writeFileSync(regFile, "hello-nofollow")
      const subDir = join(dir, "subdir")
      mkdirSync(subDir)
      const linkFile = join(dir, "link.txt")
      symlinkSync(regFile, linkFile)
      const bigFile = join(dir, "big.bin")
      writeFileSync(bigFile, "x".repeat(1024))

      // Regular file succeeds on POSIX and simulated Windows branch
      const posixBytes = await readRegularFileNoFollow(regFile, { maxBytes: 1024 })
      expect(Buffer.from(posixBytes).toString("utf8")).toBe("hello-nofollow")
      const winBytes = await readRegularFileNoFollow(regFile, { maxBytes: 1024, platform: "win32" })
      expect(Buffer.from(winBytes).toString("utf8")).toBe("hello-nofollow")

      // Symlink refused on both POSIX (O_NOFOLLOW -> ELOOP) and Windows (lstat/realpath -> ELOOP)
      await expect(readRegularFileNoFollow(linkFile)).rejects.toThrow()
      await expect(readRegularFileNoFollow(linkFile, { platform: "win32" })).rejects.toThrow()

      // Directory refused on both branches
      await expect(readRegularFileNoFollow(subDir)).rejects.toThrow()
      await expect(readRegularFileNoFollow(subDir, { platform: "win32" })).rejects.toThrow()

      // maxBytes enforced on both branches
      await expect(readRegularFileNoFollow(bigFile, { maxBytes: 128 })).rejects.toThrow(/limit/i)
      await expect(readRegularFileNoFollow(bigFile, { maxBytes: 128, platform: "win32" })).rejects.toThrow(/limit/i)

      // FIFO (named pipe) on POSIX must fail immediately via O_NONBLOCK without hanging
      if (process.platform !== "win32") {
        const fifoPath = join(dir, "pipe.fifo")
        const mk = Bun.spawnSync(["mkfifo", fifoPath])
        if (mk.exitCode === 0) {
          await expect(readRegularFileNoFollow(fifoPath)).rejects.toThrow(/non-regular/i)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)

  test("copyRegularFileNoFollow streams multi-chunk files, preserves modes, skips existing destinations exclusively, and refuses symlinks and directories", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-copy-nofollow-"))
    try {
      const src = join(dir, "large.bin")
      const payload = Buffer.alloc(160 * 1024 + 7)
      for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 7) & 0xff
      writeFileSync(src, payload, { mode: 0o644 })
      const dest = join(dir, "out", "copy.bin")
      mkdirSync(dirname(dest), { recursive: true })

      expect(await copyRegularFileNoFollow(src, dest, { mode: 0o700 })).toBe("written")
      expect(readFileSync(dest).equals(payload)).toBe(true)
      if (process.platform !== "win32") expect(statSync(dest).mode & 0o777).toBe(0o700)

      // An existing destination is never overwritten or mode-changed by skipIfExists.
      expect(await copyRegularFileNoFollow(src, dest, { mode: 0o600, skipIfExists: true })).toBe("skipped")
      expect(readFileSync(dest).equals(payload)).toBe(true)
      if (process.platform !== "win32") expect(statSync(dest).mode & 0o777).toBe(0o700)
      expect(readdirSync(dirname(dest))).toEqual(["copy.bin"])

      // Non-skip copies replace atomically with the requested mode and leave no temp residue.
      const replacement = Buffer.from("replacement-bytes\n")
      writeFileSync(src, replacement)
      expect(await copyRegularFileNoFollow(src, dest, { mode: 0o600 })).toBe("written")
      expect(readFileSync(dest).equals(replacement)).toBe(true)
      if (process.platform !== "win32") expect(statSync(dest).mode & 0o777).toBe(0o600)
      expect(readdirSync(dirname(dest))).toEqual(["copy.bin"])

      // The simulated Windows branches copy and skip exclusively as well.
      const winDest = join(dir, "out", "win-copy.bin")
      expect(await copyRegularFileNoFollow(src, winDest, { mode: 0o600, platform: "win32" })).toBe("written")
      expect(readFileSync(winDest).equals(replacement)).toBe(true)
      expect(await copyRegularFileNoFollow(src, winDest, { mode: 0o600, platform: "win32", skipIfExists: true })).toBe("skipped")
      expect(readFileSync(winDest).equals(replacement)).toBe(true)

      // Symlink and directory sources fail closed on both platform branches.
      const linkSrc = join(dir, "link.bin")
      symlinkSync(src, linkSrc)
      for (const platform of [undefined, "win32"] as const) {
        await expect(copyRegularFileNoFollow(linkSrc, join(dir, "out", "link-out.bin"), { mode: 0o600, platform })).rejects.toThrow()
        await expect(copyRegularFileNoFollow(dir, join(dir, "out", "dir-out.bin"), { mode: 0o600, platform })).rejects.toThrow()
      }
      expect(readdirSync(dirname(dest)).filter((name) => name.includes(".tmp"))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)

  test("copyRegularFileNoFollow Windows skipIfExists stages and verifies before atomic exclusive link, falls back on ENOSYS, and preserves no-clobber cleanup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-copy-enosys-"))
    try {
      const sourcePath = join(dir, "src.bin")
      const outDir = join(dir, "out")
      mkdirSync(outDir)
      writeFileSync(sourcePath, "staged-windows-copy\n")
      writeFileSync(join(outDir, "existing.bin"), "keep-existing\n")
      const moduleUrl = new URL("../src/cross-os-platform.mjs", import.meta.url).href
      const script = `
import { mock } from "bun:test";
import * as realFsp from "node:fs/promises";
import { readFileSync, readdirSync, existsSync } from "node:fs";
const dir = ${JSON.stringify(dir)};
const outDir = ${JSON.stringify(outDir)};
const sourcePath = ${JSON.stringify(sourcePath)};
let linkCalls = 0;
let srcRealpathCalls = 0;
let failVerifyAfter = false;
let openCalls = [];
const realOpen = realFsp.open;
const realRealpath = realFsp.realpath;
mock.module("node:fs/promises", () => ({
  ...realFsp,
  link: async () => {
    linkCalls += 1;
    throw Object.assign(new Error("Function not implemented"), { code: "ENOSYS" });
  },
  realpath: async (target) => {
    if (target === sourcePath) {
      srcRealpathCalls += 1;
      if (failVerifyAfter && srcRealpathCalls > 1) return dir + "/swapped-source";
    }
    return realRealpath(target);
  },
  open: async (target, flags, mode) => {
    openCalls.push(String(target));
    return realOpen(target, flags, mode);
  },
}));
const { copyRegularFileNoFollow } = await import(${JSON.stringify(moduleUrl)});
const reset = () => { linkCalls = 0; srcRealpathCalls = 0; openCalls = []; };
const newDest = outDir + "/new.bin";
reset();
const newOutcome = await copyRegularFileNoFollow(sourcePath, newDest, { mode: 0o600, platform: "win32", skipIfExists: true });
const newDestResult = {
  outcome: newOutcome,
  linkCalls,
  openCalls: [...openCalls],
  content: readFileSync(newDest, "utf8"),
  files: readdirSync(outDir).sort(),
};
const existingDest = outDir + "/existing.bin";
reset();
const existingOutcome = await copyRegularFileNoFollow(sourcePath, existingDest, { mode: 0o600, platform: "win32", skipIfExists: true });
const existingDestResult = {
  outcome: existingOutcome,
  linkCalls,
  content: readFileSync(existingDest, "utf8"),
  files: readdirSync(outDir).sort(),
};
const verifyFailDest = outDir + "/verify-fail.bin";
reset();
failVerifyAfter = true;
let verifyFailError = null;
try {
  await copyRegularFileNoFollow(sourcePath, verifyFailDest, { mode: 0o600, platform: "win32", skipIfExists: true });
} catch (error) {
  verifyFailError = error && typeof error === "object" && "code" in error ? String(error.code) : String(error);
}
const verifyFailResult = {
  error: verifyFailError,
  linkCalls,
  openCalls: [...openCalls],
  destExists: existsSync(verifyFailDest),
  destOpened: openCalls.includes(verifyFailDest),
  files: readdirSync(outDir).sort(),
};
console.log(JSON.stringify({ newDestResult, existingDestResult, verifyFailResult }));
`
      const res = Bun.spawnSync(["bun", "--no-env-file", "-e", script], { cwd: dir })
      const stderr = res.stderr.toString()
      expect(res.exitCode, stderr).toBe(0)
      const line = res.stdout.toString().trim().split("\n").pop() ?? ""
      const observed = z
        .object({
          newDestResult: z.object({
            outcome: z.string(),
            linkCalls: z.number(),
            openCalls: z.array(z.string()),
            content: z.string(),
            files: z.array(z.string()),
          }),
          existingDestResult: z.object({
            outcome: z.string(),
            linkCalls: z.number(),
            content: z.string(),
            files: z.array(z.string()),
          }),
          verifyFailResult: z.object({
            error: z.string().nullable(),
            linkCalls: z.number(),
            openCalls: z.array(z.string()),
            destExists: z.boolean(),
            destOpened: z.boolean(),
            files: z.array(z.string()),
          }),
        })
        .parse(JSON.parse(line))
      expect(observed.newDestResult).toMatchObject({ outcome: "written", content: "staged-windows-copy\n", files: ["existing.bin", "new.bin"] })
      expect(observed.newDestResult.linkCalls).toBeGreaterThan(0)
      expect(observed.newDestResult.openCalls.some((pathOpened) => pathOpened.includes(".tmp"))).toBe(true)
      expect(observed.existingDestResult).toMatchObject({ outcome: "skipped", content: "keep-existing\n", files: ["existing.bin", "new.bin"] })
      expect(observed.existingDestResult.linkCalls).toBeGreaterThan(0)
      expect(observed.verifyFailResult).toMatchObject({ error: "ELOOP", linkCalls: 0, destExists: false, destOpened: false, files: ["existing.bin", "new.bin"] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)

  test("atomicRenameWithRetryAsync retries EPERM/EACCES/EBUSY asynchronously on win32 and fails immediately on ENOENT or POSIX", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hmoc-rename-async-"))
    try {
      const src = join(dir, "tmp.json")
      const dest = join(dir, "final.json")
      writeFileSync(src, '{"ok":true}\n', "utf8")

      const sleeps: number[] = []
      let calls = 0
      await atomicRenameWithRetryAsync(src, dest, {
        platform: "win32",
        maxAttempts: 5,
        baseDelayMs: 10,
        sleep: async (ms: number) => {
          sleeps.push(ms)
        },
        rename: async (from: string, to: string) => {
          calls += 1
          if (calls === 1) throw Object.assign(new Error("locked"), { code: "EPERM" })
          if (calls === 2) throw Object.assign(new Error("access denied"), { code: "EACCES" })
          if (calls === 3) throw Object.assign(new Error("busy"), { code: "EBUSY" })
          writeFileSync(to, readFileSync(from, "utf8"), "utf8")
          rmSync(from, { force: true })
        },
      })
      expect(calls).toBe(4)
      expect(sleeps).toEqual([10, 20, 30])
      expect(readFileSync(dest, "utf8")).toBe('{"ok":true}\n')

      let defaultTimerCalls = 0
      let microtaskRan = false
      const pending = atomicRenameWithRetryAsync(src, dest, {
        platform: "win32",
        maxAttempts: 3,
        baseDelayMs: 1,
        rename: async () => {
          defaultTimerCalls += 1
          if (defaultTimerCalls === 1) throw Object.assign(new Error("transient busy"), { code: "EBUSY" })
        },
      })
      Promise.resolve().then(() => { microtaskRan = true })
      await pending
      expect(defaultTimerCalls).toBe(2)
      expect(microtaskRan).toBe(true)

      let exhaustCalls = 0
      const exhaustSleeps: number[] = []
      await expect(
        atomicRenameWithRetryAsync(src, dest, {
          platform: "win32",
          maxAttempts: 3,
          baseDelayMs: 5,
          sleep: async (ms: number) => { exhaustSleeps.push(ms) },
          rename: async () => {
            exhaustCalls += 1
            throw Object.assign(new Error("still locked"), { code: "EACCES" })
          },
        }),
      ).rejects.toThrow("still locked")
      expect(exhaustCalls).toBe(3)
      expect(exhaustSleeps).toEqual([5, 10])

      let winEnoentCalls = 0
      const winEnoentSleeps: number[] = []
      await expect(
        atomicRenameWithRetryAsync(src, dest, {
          platform: "win32",
          maxAttempts: 5,
          sleep: async (ms: number) => { winEnoentSleeps.push(ms) },
          rename: async () => {
            winEnoentCalls += 1
            throw Object.assign(new Error("missing"), { code: "ENOENT" })
          },
        }),
      ).rejects.toThrow("missing")
      expect(winEnoentCalls).toBe(1)
      expect(winEnoentSleeps).toEqual([])

      let posixCalls = 0
      const posixSleeps: number[] = []
      await expect(
        atomicRenameWithRetryAsync(src, dest, {
          platform: "linux",
          maxAttempts: 5,
          sleep: async (ms: number) => { posixSleeps.push(ms) },
          rename: async () => {
            posixCalls += 1
            throw Object.assign(new Error("posix eperm"), { code: "EPERM" })
          },
        }),
      ).rejects.toThrow("posix eperm")
      expect(posixCalls).toBe(1)
      expect(posixSleeps).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)
})
