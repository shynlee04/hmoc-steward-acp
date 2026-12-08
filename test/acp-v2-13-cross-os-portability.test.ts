import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  isHostPlatformFs,
  normalizeSpawnArgv,
  probeProcessIdentity,
  resolveCrossOsEnv,
  resolveSupportedTarget,
  type PlatformIo,
} from "../src/cross-os-platform"
import {
  ANTIGRAVITY_REGISTRY,
  antigravityInstallOffer,
  antigravityProfile,
} from "../src/harness-antigravity"
import { devinProfile } from "../src/harness-profile"
import { TESTED_BASELINES } from "../src/host-detect-fold.mjs"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { createProviderSettingsStore, type SecretStore } from "../src/opencode/provider-settings-store"
import { createWorkspaceGuard, type WorkspaceGuardIo } from "../src/opencode/workspace-guard"
import { pathToFileURL } from "node:url"
import { hostStorage } from "./support/plugin-host"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (prefix = "acp-v2-13-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const memorySecrets = (): SecretStore => {
  const map = new Map<string, string>()
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const REPO_ROOT = resolve(import.meta.dir, "..")

const listSourceFiles = (dir: string): string[] => {
  const files: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      files.push(...listSourceFiles(full))
      continue
    }
    if (/\.(ts|tsx|js|mjs)$/.test(entry)) files.push(full)
  }
  return files
}

const stripComments = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")

const verifiedWinCmdIo = (allowedPaths: readonly string[]): PlatformIo => {
  const allowed = new Set(allowedPaths.map((p) => p.toLowerCase()))
  return {
    stat: (filePath: string) => {
      if (!allowed.has(filePath.toLowerCase())) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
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
      if (!allowed.has(filePath.toLowerCase())) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" })
      return new Uint8Array([0x4d, 0x5a, 0x90, 0x00])
    },
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const streamOf = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      if (text !== "") controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })

const findBunGlobalRefs = (source: string, fileLabel: string): Array<{ readonly file: string; readonly match: string }> => {
  const hits: Array<{ readonly file: string; readonly match: string }> = []
  const code = stripComments(source)
  const lines = code.split("\n")
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!
    if (/\bBun\./.test(line)) {
      hits.push({ file: `${fileLabel}:${idx + 1}`, match: line.trim() })
    }
  }
  return hits
}

describe("ACP-V2-13: Cross-OS hardening, Node.js portability, Linux Antigravity 1.5.2, and keychains", () => {
  test("A17.1: zero Bun. runtime global references in active src/ code (with planted failure and clean control)", () => {
    const srcDir = join(REPO_ROOT, "src")
    const hits: Array<{ readonly file: string; readonly match: string }> = []
    for (const file of listSourceFiles(srcDir)) {
      hits.push(...findBunGlobalRefs(readFileSync(file, "utf8"), file))
    }
    expect(hits).toEqual([])

    // Planted violation control: detector must catch real Bun.* references.
    const plantedBad = [
      'const proc = Bun.spawn(["echo", "hi"])',
      "await Bun.sleep(5)",
    ].join("\n")
    expect(findBunGlobalRefs(plantedBad, "planted-bad.ts")).toEqual([
      { file: "planted-bad.ts:1", match: 'const proc = Bun.spawn(["echo", "hi"])' },
      { file: "planted-bad.ts:2", match: "await Bun.sleep(5)" },
    ])

    // Clean control: comments and unrelated identifiers pass with zero hits.
    const cleanControl = [
      "// Bun.spawn in line comment must not trigger",
      "/* Bun.file and Bun.sleep in block comment must not trigger */",
      "const myBun = { spawn: () => 1 }",
      "const ok = myBun.spawn()",
    ].join("\n")
    expect(findBunGlobalRefs(cleanControl, "clean-control.ts")).toEqual([])
  }, 10_000)

  describe("ADR-F & Round 2 #9: Dynamic antigravityPlatform, Linux 1.5.2 archive offers, --uid=, and Linux CA bundle probe", () => {
    test("antigravityProfile.launch.argv resolves dynamically for linux and includes --uid= on agy_acp_server.par", () => {
      const origDesc = Object.getOwnPropertyDescriptor(process, "platform")
      try {
        Object.defineProperty(process, "platform", { value: "linux", configurable: true })
        const argv = antigravityProfile.launch.argv("/opt/agy/agy_acp_server.par")
        expect(argv.some((arg) => arg.startsWith("--uid"))).toBe(true)
      } finally {
        if (origDesc !== undefined) Object.defineProperty(process, "platform", origDesc)
      }
    }, 10_000)

    test("resolveSupportedTarget and antigravityInstallOffer support linux-x64 and linux-arm64 at 1.5.2 while keeping ANTIGRAVITY_REGISTRY.version === 1.4.3", () => {
      expect(ANTIGRAVITY_REGISTRY.version).toBe("1.4.3")
      expect(TESTED_BASELINES.antigravity).toBe("1.4.3")

      const linuxX64Target: string | undefined = resolveSupportedTarget("linux", "x64")
      const linuxArm64Target: string | undefined = resolveSupportedTarget("linux", "arm64")
      expect(linuxX64Target).toBe("linux-x64")
      expect(linuxArm64Target).toBe("linux-arm64")

      const x64Offer = antigravityInstallOffer(process.env, "linux", "x64")
      expect(x64Offer).toBeDefined()
      expect(x64Offer?.version).toBe("1.5.2")
      expect(x64Offer?.sha256).toBe("99dd8612450805011619d7b8447ce374c289e00549d8557f36790e1dd6256852")
      expect(x64Offer?.target).toBe("linux-x64")

      const arm64Offer = antigravityInstallOffer(process.env, "linux", "arm64")
      expect(arm64Offer).toBeDefined()
      expect(arm64Offer?.version).toBe("1.5.2")
      expect(arm64Offer?.sha256).toBe("e729e05ef54ef0763e48900032466b47fa7c9939cde257f93ba49410ab577acb")
      expect(arm64Offer?.target).toBe("linux-arm64")
    }, 10_000)

    test("Linux 1.5.2 archive-only managed par is refused by installer without --force and never mislabeled consistent 1.4.3 by --check", () => {
      const dir = scratchDir("acp-v2-13-linux-installer-")
      const binDir = join(dir, "bin")
      const homeDir = join(dir, "home")
      const xdgData = join(dir, "xdg-data")
      const xdgConfig = join(dir, "xdg-config")
      const projDir = join(dir, "proj")
      const managedPar = join(xdgData, "opencode", "hivemind-steward-oc-devin", "antigravity-acp", "1.5.2", "agy_acp_server.par")
      mkdirSync(binDir, { recursive: true })
      mkdirSync(homeDir, { recursive: true })
      mkdirSync(xdgConfig, { recursive: true })
      mkdirSync(projDir, { recursive: true })
      mkdirSync(join(xdgData, "opencode", "hivemind-steward-oc-devin", "antigravity-acp", "1.5.2"), { recursive: true })

      writeFileSync(join(binDir, "opencode"), "#!/bin/sh\necho 'opencode v2.4.5'\n", { mode: 0o755 })
      writeFileSync(managedPar, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      writeFileSync(join(projDir, "opencode.json"), "{}\n")

      const runner = join(dir, "run-installer.mjs")
      writeFileSync(
        runner,
        `Object.defineProperty(process, "platform", { value: "linux", configurable: true });
await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "bin/hmoc-steward-acp.mjs")).href)});
`,
        "utf8",
      )
      const baseEnv = {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: homeDir,
        XDG_DATA_HOME: xdgData,
        XDG_CONFIG_HOME: xdgConfig,
      }

      // Without CLI binaries on PATH, an unmeasured Linux 1.5.2 managed binary cannot satisfy installer without --force
      const noForce = Bun.spawnSync([process.execPath, runner, "--project", projDir], { cwd: dir, env: baseEnv })
      expect(noForce.exitCode).toBe(2)

      // Even if explicitly pointed via AGY_ACP_BIN, --check must NOT stamp declared=1.4.3 tested=1.4.3 verdict=consistent
      const checkRun = Bun.spawnSync([process.execPath, runner, "--check", "--project", projDir], {
        cwd: dir,
        env: { ...baseEnv, AGY_ACP_BIN: managedPar },
      })
      expect(checkRun.exitCode).toBe(0)
      const checkOut = decoder.decode(checkRun.stdout)
      expect(checkOut).toContain("harness antigravity acpBinary:")
      expect(checkOut).toContain("declared=1.5.2")
      expect(checkOut).toContain("tested=null")
      expect(checkOut).toContain("verdict=unverified")
      expect(checkOut).toContain("archive-only-unmeasured")
    }, 20_000)

    test("Linux system CA bundle discovery injects SSL_CERT_FILE / NODE_EXTRA_CA_CERTS on simulated linux and preserves explicit user overrides", async () => {
      const dir = scratchDir("acp-v2-13-linux-ca-")
      const probeBin = join(dir, "env-probe")
      const outDefault = join(dir, "default-env.json")
      const outOverride = join(dir, "override-env.json")
      writeFileSync(
        probeBin,
        `#!/bin/sh
exec ${JSON.stringify(process.execPath)} -e '
const fs = require("node:fs");
const out = process.env.OUT_FILE;
if (out) fs.writeFileSync(out, JSON.stringify({ SSL_CERT_FILE: process.env.SSL_CERT_FILE ?? null, NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS ?? null }));
process.exit(0);
'
`,
        { mode: 0o755 },
      )
      const runner = join(dir, "run-probe.mjs")
      writeFileSync(
        runner,
        `Object.defineProperty(process, "platform", { value: "linux", configurable: true });
        const { prepareProfileEngine } = await import(${JSON.stringify(join(REPO_ROOT, "src/engine-launch.ts"))});
        const { devinProfile } = await import(${JSON.stringify(join(REPO_ROOT, "src/harness-profile.ts"))});
        const prep1 = prepareProfileEngine(devinProfile, ${JSON.stringify(probeBin)}, { PATH: process.env.PATH, OUT_FILE: ${JSON.stringify(outDefault)} });
        const l1 = prep1({ cwd: ${JSON.stringify(dir)}, events: {} });
        await l1.spawn().catch(() => {});
        const prep2 = prepareProfileEngine(devinProfile, ${JSON.stringify(probeBin)}, { PATH: process.env.PATH, OUT_FILE: ${JSON.stringify(outOverride)}, SSL_CERT_FILE: "/custom/ca.pem", NODE_EXTRA_CA_CERTS: "/custom/extra.pem" });
        const l2 = prep2({ cwd: ${JSON.stringify(dir)}, events: {} });
        await l2.spawn().catch(() => {});
        `,
        "utf8",
      )
      const proc = Bun.spawnSync([process.execPath, runner], { cwd: dir, env: { PATH: process.env.PATH ?? "" } })
      if (proc.exitCode !== 0) {
        throw new Error(`probe runner exited ${proc.exitCode}: ${decoder.decode(proc.stderr)}`)
      }

      const defaultEnv: unknown = JSON.parse(readFileSync(outDefault, "utf8"))
      const sslFile = typeof defaultEnv === "object" && defaultEnv !== null ? Reflect.get(defaultEnv, "SSL_CERT_FILE") : undefined
      const nodeExtra = typeof defaultEnv === "object" && defaultEnv !== null ? Reflect.get(defaultEnv, "NODE_EXTRA_CA_CERTS") : undefined
      expect(typeof sslFile === "string" || typeof nodeExtra === "string").toBe(true)

      const overrideEnv: unknown = JSON.parse(readFileSync(outOverride, "utf8"))
      expect(typeof overrideEnv === "object" && overrideEnv !== null ? Reflect.get(overrideEnv, "SSL_CERT_FILE") : undefined).toBe("/custom/ca.pem")
      expect(typeof overrideEnv === "object" && overrideEnv !== null ? Reflect.get(overrideEnv, "NODE_EXTRA_CA_CERTS") : undefined).toBe("/custom/extra.pem")
    }, 20_000)
  })

  describe("A17.2, A17.3, A17.4: POSIX LC_ALL=C ps, Windows probeProcessIdentity, and safe Windows launcher", () => {
    test("A17.2: probeProcessIdentity spawns POSIX ps with LC_ALL='C' in env", async () => {
      const dir = scratchDir("acp-v2-13-ps-locale-")
      const binDir = join(dir, "bin")
      const lcLog = join(dir, "ps-lc.txt")
      Bun.spawnSync(["mkdir", "-p", binDir])
      writeFileSync(
        join(binDir, "ps"),
        `#!/bin/sh
        printf "%s" "$LC_ALL" > ${JSON.stringify(lcLog)}
        echo "Mon Dec  5 15:00:00 2026 /usr/bin/fake-agent --flag"
        `,
        { mode: 0o755 },
      )
      const runner = join(dir, "check-ps.mjs")
      writeFileSync(
        runner,
        `const { probeProcessIdentity } = await import(${JSON.stringify(join(REPO_ROOT, "src/cross-os-platform.mjs"))});
        const id = await probeProcessIdentity(4242);
        console.log(JSON.stringify(id));
        `,
        "utf8",
      )
      const run = Bun.spawnSync([process.execPath, runner], {
        cwd: dir,
        env: { PATH: `${binDir}:${process.env.PATH ?? ""}`, LC_ALL: "fr_FR.UTF-8" },
      })
      expect(run.exitCode).toBe(0)
      expect(readFileSync(lcLog, "utf8")).toBe("C")
      const parsed: unknown = JSON.parse(decoder.decode(run.stdout).trim())
      expect(typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "command") : undefined).toContain("/usr/bin/fake-agent")
    }, 20_000)

    test("A17.3: probeProcessIdentity parses process creation time on simulated win32 instead of returning undefined", async () => {
      const dir = scratchDir("acp-v2-13-win-probe-")
      const binDir = join(dir, "bin")
      Bun.spawnSync(["mkdir", "-p", binDir])
      // Stub powershell.exe, powershell, pwsh, and wmic so any standard Windows query parses cleanly
      const psStub = `#!/bin/sh
      echo '{"CreationDate":"2026-12-05T15:00:00Z","CommandLine":"C:\\\\bin\\\\devin.exe acp"}'
      `
      for (const name of ["powershell.exe", "powershell", "pwsh"]) {
        writeFileSync(join(binDir, name), psStub, { mode: 0o755 })
      }
      writeFileSync(
        join(binDir, "wmic"),
        `#!/bin/sh
        echo "CommandLine=C:\\\\bin\\\\devin.exe acp"
        echo "CreationDate=20261205150000.000000+000"
        `,
        { mode: 0o755 },
      )
      writeFileSync(
        join(binDir, "wmic.exe"),
        `#!/bin/sh
        echo "CommandLine=C:\\\\bin\\\\devin.exe acp"
        echo "CreationDate=20261205150000.000000+000"
        `,
        { mode: 0o755 },
      )
      const runner = join(dir, "check-win-probe.mjs")
      writeFileSync(
        runner,
        `Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        const { probeProcessIdentity } = await import(${JSON.stringify(join(REPO_ROOT, "src/cross-os-platform.mjs"))});
        const id = await probeProcessIdentity(4242);
        console.log(JSON.stringify(id ?? null));
        `,
        "utf8",
      )
      const run = Bun.spawnSync([process.execPath, runner], {
        cwd: dir,
        env: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
      })
      expect(run.exitCode).toBe(0)
      const parsed: unknown = JSON.parse(decoder.decode(run.stdout).trim())
      expect(parsed).not.toBeNull()
      if (typeof parsed === "object" && parsed !== null) {
        expect(typeof Reflect.get(parsed, "startedAt")).toBe("string")
        expect(String(Reflect.get(parsed, "startedAt")).length).toBeGreaterThan(0)
      }
    }, 20_000)

    test("A17.4: Windows .cmd/.bat launcher via normalizeSpawnArgv/escapeCmdArgv handles clean args verbatim, spaced paths, quotes, trailing backslashes, metacharacters, and control-char refusals", () => {
      const ctx = resolveCrossOsEnv({
        platform: "win32",
        arch: "x64",
        env: { USERPROFILE: "C:\\u", ComSpec: "C:\\Win\\cmd.exe", HOME: "/u" },
      })
      const io = verifiedWinCmdIo(["C:\\Win\\cmd.exe"])

      // Clean metachar-free, space-free args stay verbatim.
      const cleanArgs = ["C:\\bin\\tool.cmd", "acp", "--version", "plain-token_1"]
      const cleanResult = normalizeSpawnArgv(cleanArgs, ctx, io)
      expect(cleanResult).toEqual(["C:\\Win\\cmd.exe", "/d", "/s", "/c", ...cleanArgs])

      // Unquoted metacharacters (& | < > ^ % ! ( )) are caret-escaped; empty arg quotes cleanly.
      const metaArgs = ["C:\\bin\\tool.cmd", "hello&calc.exe", "a|b", "c<d", "e>f", "%PATH%", "!BANG!", "caret^test", "(group)", ""]
      const metaResult = normalizeSpawnArgv(metaArgs, ctx, io)
      expect(metaResult.slice(0, 4)).toEqual(["C:\\Win\\cmd.exe", "/d", "/s", "/c"])
      expect(metaResult.slice(4)).toEqual([
        "C:\\bin\\tool.cmd",
        "hello^&calc.exe",
        "a^|b",
        "c^<d",
        "e^>f",
        "^%PATH^%",
        "^!BANG^!",
        "caret^^test",
        "^(group^)",
        '""',
      ])

      // Spaced .cmd/.bat paths, embedded double quotes, trailing backslashes, and %/!/metachars inside quoted args.
      const quotedArgs = [
        "C:\\Program Files\\My Tools\\devin.bat",
        'say "hi"',
        "C:\\dir with space\\",
        'C:\\dir\\ "q"',
        "a %PATH% !VAR! & | (x) ^ y",
      ]
      const quotedResult = normalizeSpawnArgv(quotedArgs, ctx, io)
      expect(quotedResult.slice(4)).toEqual([
        '"C:\\Program Files\\My Tools\\devin.bat"',
        '"say \\"hi\\""',
        '"C:\\dir with space\\\\"',
        '"C:\\dir\\ \\"q\\""',
        '"a "^%"PATH"^%" "^!"VAR"^!" & | (x) ^ y"',
      ])

      // Disallowed control characters (\0, \r, \n) refuse fail-closed.
      for (const badArg of ["arg\0nul", "arg\rcr", "arg\nlf"]) {
        expect(() => normalizeSpawnArgv(["C:\\bin\\tool.cmd", badArg], ctx, io)).toThrow(/disallowed control character/i)
      }
    }, 10_000)
  })

  describe("A17.5: Case-insensitive APFS/NTFS containment & strict POSIX Linux sensitivity in workspace-guard.ts", () => {
    test("macOS APFS & Windows NTFS case variants inside workspace allow without skipping canonical symlink checks, while Linux denies case mismatches", async () => {
      const macIo: WorkspaceGuardIo = {
        realpath: async (p) => {
          const lower = p.toLowerCase()
          if (lower === "/users/dev/repo") return "/Users/Dev/Repo"
          if (lower === "/users/dev/repo/src/a.ts") return "/Users/Dev/Repo/src/a.ts"
          if (lower === "/users/dev/repo/escape-link") return "/outside/secret.txt"
          if (lower === "/users/dev/repo-evil/a.ts") return "/Users/Dev/Repo-evil/a.ts"
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        },
        lstat: async (p) => ({ isSymbolicLink: () => p.toLowerCase() === "/users/dev/repo/escape-link" }),
        readlink: async (p) => (p.toLowerCase() === "/users/dev/repo/escape-link" ? "/outside/secret.txt" : ""),
      }
      const macGuard = createWorkspaceGuard({ cwd: "/Users/Dev/Repo", platform: "darwin", io: macIo })
      // Synchronous contains() fails closed on Darwin so case-sensitive APFS volumes never skip external_directory;
      // authorize() probes the volume via macIo and allows the verified APFS case-insensitive match.
      expect(macGuard.contains("/Users/Dev/Repo", "/users/dev/repo/src/a.ts")).toBe(false)
      const macDecision = await macGuard.authorize({
        sessionId: "ses_apfs",
        action: "edit",
        resources: ["/users/dev/repo/src/a.ts"],
      })
      expect(macDecision.kind).toBe("allow")

      // Symlink canonical escape under a case-variant path still fails closed
      const macSymlinkEscape = await macGuard.authorize({
        sessionId: "ses_apfs",
        action: "edit",
        resources: ["/users/dev/repo/escape-link"],
      })
      expect(macSymlinkEscape.kind).toBe("deny")

      const macEscape = await macGuard.authorize({
        sessionId: "ses_apfs",
        action: "edit",
        resources: ["/users/dev/repo-evil/a.ts"],
      })
      expect(macEscape.kind).toBe("deny")

      const winIo: WorkspaceGuardIo = {
        realpath: async (p) => {
          const lower = p.toLowerCase()
          if (lower === "c:\\users\\dev\\repo") return "C:\\Users\\Dev\\Repo"
          if (lower === "c:\\users\\dev\\repo\\src\\a.ts") return "C:\\Users\\Dev\\Repo\\src\\a.ts"
          if (lower === "c:\\users\\dev\\repo\\escape-link") return "D:\\outside\\secret.txt"
          if (lower === "c:\\users\\dev\\repo-evil\\a.ts") return "C:\\Users\\Dev\\Repo-evil\\a.ts"
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        },
        lstat: async (p) => ({ isSymbolicLink: () => p.toLowerCase() === "c:\\users\\dev\\repo\\escape-link" }),
        readlink: async (p) => (p.toLowerCase() === "c:\\users\\dev\\repo\\escape-link" ? "D:\\outside\\secret.txt" : ""),
      }
      const winGuard = createWorkspaceGuard({ cwd: "C:\\Users\\Dev\\Repo", platform: "win32", io: winIo })
      expect(winGuard.contains("C:\\Users\\Dev\\Repo", "c:\\users\\dev\\repo\\src\\a.ts")).toBe(true)
      const winDecision = await winGuard.authorize({
        sessionId: "ses_ntfs",
        action: "edit",
        resources: ["c:\\users\\dev\\repo\\src\\a.ts"],
      })
      expect(winDecision.kind).toBe("allow")

      const winSymlinkEscape = await winGuard.authorize({
        sessionId: "ses_ntfs",
        action: "edit",
        resources: ["c:\\users\\dev\\repo\\escape-link"],
      })
      expect(winSymlinkEscape.kind).toBe("deny")

      const winEscape = await winGuard.authorize({
        sessionId: "ses_ntfs",
        action: "edit",
        resources: ["c:\\users\\dev\\repo-evil\\a.ts"],
      })
      expect(winEscape.kind).toBe("deny")

      // Linux stays strictly case-sensitive (no case folding)
      const linuxIo: WorkspaceGuardIo = {
        realpath: async (p) => p,
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async () => "",
      }
      const linuxGuard = createWorkspaceGuard({ cwd: "/Users/Dev/Repo", platform: "linux", io: linuxIo })
      expect(linuxGuard.contains("/Users/Dev/Repo", "/users/dev/repo/src/a.ts")).toBe(false)
      expect(await linuxGuard.authorize({
        sessionId: "ses_linux",
        action: "edit",
        resources: ["/users/dev/repo/src/a.ts"],
      })).toMatchObject({ kind: "deny", attribution: "workspace" })
      expect(await linuxGuard.authorize({
        sessionId: "ses_linux",
        action: "edit",
        resources: ["/Users/Dev/Repo/src/a.ts"],
      })).toEqual({ kind: "allow" })
    }, 10_000)

    test("Darwin case-sensitive APFS volumes are probed live and reject case mismatches instead of blindly case-folding", async () => {
      // 1. Swapped-case directory probe throws ENOENT -> volume is case-sensitive.
      const caseSensitiveIo: WorkspaceGuardIo = {
        realpath: async (p) => {
          if (p === "/Volumes/CaseVol/Repo") return "/Volumes/CaseVol/Repo"
          if (p === "/Volumes/CaseVol/Repo/src/a.ts") return "/Volumes/CaseVol/Repo/src/a.ts"
          if (p === "/Volumes/CaseVol/Home") return "/Volumes/CaseVol/Home"
          if (p === "/Volumes/CaseVol/Home/.opencode/plan") return "/Volumes/CaseVol/Home/.opencode/plan"
          if (p === "/Volumes/CaseVol/Home/.opencode/plan/p.md") return "/Volumes/CaseVol/Home/.opencode/plan/p.md"
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        },
        lstat: async (p) => {
          if (
            p === "/Volumes/CaseVol/Home" ||
            p === "/Volumes/CaseVol/Home/.opencode" ||
            p === "/Volumes/CaseVol/Home/.opencode/plan" ||
            p === "/Volumes/CaseVol/Repo"
          ) {
            return { isSymbolicLink: () => false }
          }
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        },
        readlink: async () => "",
      }
      const csGuard = createWorkspaceGuard({
        cwd: "/Volumes/CaseVol/Repo",
        platform: "darwin",
        homedir: "/Volumes/CaseVol/Home",
        io: caseSensitiveIo,
      })
      expect(await csGuard.authorize({
        sessionId: "ses_cs",
        action: "edit",
        resources: ["/Volumes/CaseVol/Repo/src/a.ts"],
      })).toEqual({ kind: "allow" })
      expect(await csGuard.authorize({
        sessionId: "ses_cs",
        action: "edit",
        resources: ["/Volumes/CaseVol/repo/src/a.ts"],
      })).toMatchObject({ kind: "deny", attribution: "workspace" })

      // Plan-mode directory on a case-sensitive Darwin volume also enforces exact case.
      csGuard.setPlanWriteAllowed?.("ses_cs_plan", true)
      expect(await csGuard.authorize({
        sessionId: "ses_cs_plan",
        action: "edit",
        resources: ["/Volumes/CaseVol/Home/.opencode/plan/p.md"],
      })).toEqual({ kind: "allow" })
      expect(await csGuard.authorize({
        sessionId: "ses_cs_plan",
        action: "edit",
        resources: ["/Volumes/CaseVol/Home/.opencode/Plan/p.md"],
      })).toMatchObject({ kind: "deny", attribution: "workspace" })

      // 2. Swapped-case directory exists as a DISTINCT sibling directory -> also case-sensitive!
      const distinctSiblingIo: WorkspaceGuardIo = {
        realpath: async (p) => {
          if (p === "/Volumes/CaseVol/Repo") return "/Volumes/CaseVol/Repo"
          if (p === "/Volumes/CaseVol/repo") return "/Volumes/CaseVol/repo"
          if (p === "/Volumes/CaseVol/repo/secret.ts") return "/Volumes/CaseVol/repo/secret.ts"
          if (p === "/Volumes/CaseVol/Repo/ok.ts") return "/Volumes/CaseVol/Repo/ok.ts"
          throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" })
        },
        lstat: async () => ({ isSymbolicLink: () => false }),
        readlink: async () => "",
      }
      const distinctGuard = createWorkspaceGuard({
        cwd: "/Volumes/CaseVol/Repo",
        platform: "darwin",
        io: distinctSiblingIo,
      })
      expect(await distinctGuard.authorize({
        sessionId: "ses_cs_sibling",
        action: "edit",
        resources: ["/Volumes/CaseVol/Repo/ok.ts"],
      })).toEqual({ kind: "allow" })
      expect(await distinctGuard.authorize({
        sessionId: "ses_cs_sibling",
        action: "edit",
        resources: ["/Volumes/CaseVol/repo/secret.ts"],
      })).toMatchObject({ kind: "deny", attribution: "workspace" })
    }, 10_000)
  })

  describe("A16: macOS Keychain agy >= 1.5.16 multi-account safeguard", () => {
    test("macOS OAuth flow surfaces shared-Keychain warning instead of SSH_CONNECTION isolation spoof and avoids silent primary Keychain logout revocation", async () => {
      const dir = scratchDir("acp-v2-13-macos-keychain-")
      const kv = hostStorage()
      const osEnv = resolveCrossOsEnv({
        platform: "darwin",
        arch: "arm64",
        homedir: dir,
        env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir },
      })
      const settingsStore = createProviderSettingsStore({
        storage: kv,
        secretStore: memorySecrets(),
        osEnv,
        knownHarnessIds: ["antigravity"],
      })

      const spawnEnvs: Array<Readonly<Record<string, string>>> = []
      const logoutCalls: Array<readonly string[]> = []
      const darwinCrossOs = !isHostPlatformFs("darwin")
      const darwinAccountsRoot = darwinCrossOs ? "/tmp/acp-v2-13-macos/accounts" : join(dir, "accounts")
      const oauth = createOAuthIntegrationController({
        profiles: [antigravityProfile],
        storage: kv,
        settingsStore,
        cwd: darwinCrossOs ? "/tmp/acp-v2-13-macos" : dir,
        resolveBinary: () => "/Applications/Antigravity.app/Contents/MacOS/agy",
        onAuthChanged: async () => {},
        osEnv,
        accountsRoot: darwinAccountsRoot,
        ...(darwinCrossOs ? { fs: { mkdir: async () => {}, rm: async () => {} } } : {}),
        spawnProcess: ({ env }) => {
          spawnEnvs.push(env)
          return {
            pid: 9999,
            stdin: { write: () => {}, end: () => {} },
            stdout: streamOf("https://accounts.google.com/o/oauth2/v2/auth?code_challenge=1\n"),
            stderr: streamOf(""),
            exited: Promise.resolve(0),
            kill: () => {},
          }
        },
        runAcpLogout: async ({ argv }) => {
          logoutCalls.push(argv)
        },
      })
      cleanups.push(() => oauth.dispose())

      const started = await oauth.start({ harnessId: "antigravity", methodId: "oauth-personal", label: "Work" })
      expect(spawnEnvs.length).toBe(1)
      // Must NOT inject fake SSH_CONNECTION="127.0.0.1 0 127.0.0.1 0" claiming Keychain isolation
      expect(spawnEnvs[0]?.["SSH_CONNECTION"]).toBeUndefined()
      // Must surface explicit shared macOS Keychain safeguard warning
      expect((started.instructions ?? "").toLowerCase()).toContain("keychain")

      const acct = await oauth.complete({ harnessId: "antigravity", attemptId: started.attemptId, codeOrRedirect: "auth-code-1" })
      await oauth.logout({ harnessId: "antigravity", accountId: acct.accountId })
      // Must NOT silently run destructive acp logout against the shared primary Keychain on macOS
      expect(logoutCalls).toHaveLength(0)
    }, 10_000)
  })
})
