import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "jsonc-parser"
import { HARNESS_ACP_RESOLUTION, RUNTIME_HARNESS_IDS } from "../src/host-detect-fold.mjs"
import { planInstallerPluginEntries } from "../src/installer-config-scope.mjs"
import { applyConfiguredPluginEntry, runInteractiveConfigure } from "../src/installer-configure.mjs"
import { parseSetupOptions } from "../src/project-options"
import { INSTALLER_TIMEOUT_MS, RELEASE_PIPELINE_TIMEOUT_MS } from "./support/timeouts"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
const INSTALL_SH = join(REPO_ROOT, "scripts", "install.sh")
const INSTALL_PS1 = join(REPO_ROOT, "scripts", "install.ps1")
const INSTALLER_BIN = join(REPO_ROOT, "bin", "hmoc-steward-acp.mjs")

const scratchDirs: string[] = []
afterEach(() => { for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const scratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

const writeExe = (dir: string, name: string, body: string): string => {
  mkdirSync(dir, { recursive: true })
  const target = join(dir, name)
  writeFileSync(target, body, { mode: 0o755 })
  chmodSync(target, 0o755)
  return target
}

const gitExec = (cwd: string, args: readonly string[]): void => {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: INSTALLER_TIMEOUT_MS })
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`)
}

const runBash = (args: readonly string[], env: Record<string, string>, input?: string, cwd?: string) =>
  spawnSync("bash", [INSTALL_SH, ...args], {
    env,
    ...(cwd === undefined ? {} : { cwd }),
    encoding: "utf8",
    ...(input === undefined ? {} : { stdio: ["pipe", "pipe", "pipe"] as const, input }),
    timeout: RELEASE_PIPELINE_TIMEOUT_MS,
  })

const runInstaller = (args: readonly string[], env: Record<string, string>, input?: string) =>
  spawnSync(process.execPath, [INSTALLER_BIN, ...args], {
    env,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
    timeout: INSTALLER_TIMEOUT_MS,
  })

const cfgJson = (file: string): unknown => parse(readFileSync(file, "utf8"), [], { allowTrailingComma: true })

const createFixtureSourceRepo = (root: string): string => {
  const work = join(root, "fixture-work")
  const remote = join(root, "fixture-remote.git")
  mkdirSync(join(work, "scripts"), { recursive: true })
  mkdirSync(join(work, "bin"), { recursive: true })
  writeFileSync(join(work, ".gitignore"), "node_modules/\n/dist/\n")
  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "hmoc-steward-acp", version: "0.9.1" }, null, 2))
  writeFileSync(join(work, "bun.lock"), "{}\n")
  writeFileSync(join(work, "scripts", "build-npm.ts"), "// stub build\n")
  writeExe(
    join(work, "bin"),
    "hmoc-steward-acp.mjs",
    [
      "#!/usr/bin/env node",
      'import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"',
      'import path from "node:path"',
      "const args = process.argv.slice(2)",
      'const projIdx = args.indexOf("--project"), specIdx = args.indexOf("--spec")',
      'const spec = specIdx >= 0 ? args[specIdx + 1] : "hmoc-steward-acp"',
      'const dir = projIdx >= 0 ? args[projIdx + 1] : process.env.OPENCODE_CONFIG_DIR',
      'const cfg = path.join(dir, "opencode.json")',
      'if (args.includes("--check")) { console.log("check-mode target=" + cfg + (args.includes("--force") ? " force=true" : "")); process.exit(0) }',
      "mkdirSync(dir, { recursive: true })",
      'const doc = existsSync(cfg) ? JSON.parse(readFileSync(cfg, "utf8")) : {}',
      "const plugins = Array.isArray(doc.plugins) ? doc.plugins : []",
      "if (!plugins.includes(spec)) plugins.push(spec)",
      'writeFileSync(cfg, JSON.stringify({ ...doc, plugins }, null, 2) + "\\n")',
      "",
    ].join("\n"),
  )
  gitExec(work, ["init", "-q", "-b", "main", "."])
  gitExec(work, ["config", "user.email", "bootstrap@example.test"])
  gitExec(work, ["config", "user.name", "Bootstrap Test"])
  gitExec(work, ["config", "commit.gpgsign", "false"])
  gitExec(work, ["add", "-A"])
  gitExec(work, ["commit", "-qm", "initial fixture"])
  const bare = spawnSync("git", ["clone", "--bare", "-q", work, remote], { encoding: "utf8", timeout: INSTALLER_TIMEOUT_MS })
  if (bare.status !== 0) throw new Error(`git bare clone failed: ${bare.stderr}`)
  return remote
}

const createStubEnv = (root: string, buildCreatesTui = true): Record<string, string> => {
  const binDir = join(root, "stub-bin")
  const home = join(root, "home")
  const configDir = join(root, "opencode-config")
  const dataDir = join(root, "xdg-data")
  for (const d of [binDir, home, configDir, dataDir]) mkdirSync(d, { recursive: true })
  const buildAction = buildCreatesTui ? 'mkdir -p dist && echo "export default {}" > dist/tui.js && exit 0' : "exit 0"
  writeExe(
    binDir,
    "bun",
    `#!/bin/sh\nif [ "$1" = "install" ]; then exit 0; fi\nif [ "$1" = "scripts/build-npm.ts" ]; then ${buildAction}; fi\nexit 0\n`,
  )
  writeExe(binDir, "opencode", "#!/bin/sh\necho 'opencode v2.6.7'\n")
  writeExe(binDir, "devin", "#!/bin/sh\necho 'devin 3000.17.27'\n")
  return {
    PATH: `${binDir}:${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home,
    XDG_DATA_HOME: dataDir,
    OPENCODE_CONFIG_DIR: configDir,
    CI: "1",
  }
}

const queuedAsker = (answers: ReadonlyArray<string | null>) => {
  let idx = 0
  return async () => (idx < answers.length ? answers[idx++] : null)
}

describe("P1A GitHub bootstrap scripts (install.sh & install.ps1)", () => {
  test("scripts/install.sh is executable, passes bash -n syntax check, and --help prints flags and exits 0", () => {
    expect(existsSync(INSTALL_SH)).toBe(true)
    if (process.platform !== "win32") expect(statSync(INSTALL_SH).mode & 0o111).toBeGreaterThan(0)
    const syntax = spawnSync("bash", ["-n", INSTALL_SH], { encoding: "utf8", timeout: INSTALLER_TIMEOUT_MS })
    expect(syntax.status, syntax.stderr).toBe(0)

    const help = runBash(["--help"], { PATH: "/usr/bin:/bin", HOME: tmpdir() })
    expect(help.status, help.stderr).toBe(0)
    for (const flag of ["--dir", "--project", "--configure", "--check", "--force", "--repo", "--branch", "--help"]) {
      expect(help.stdout).toContain(flag)
    }
    expect(help.stdout).toContain("when no active Harness CLI is detected")
    expect(help.stdout).not.toContain("when all Harness CLIs are missing")
  }, INSTALLER_TIMEOUT_MS)

  test("scripts/install.sh refuses dirty or non-git existing --dir without touching OPENCODE_CONFIG_DIR/opencode.json", () => {
    const root = scratch("p1a-dirty-")
    const env = createStubEnv(root)
    const configPath = join(env.OPENCODE_CONFIG_DIR!, "opencode.json")
    const original = '{\n  "plugins": ["existing-plugin"]\n}\n'
    writeFileSync(configPath, original)

    const nonGitDir = join(root, "existing-non-git")
    mkdirSync(nonGitDir, { recursive: true })
    writeFileSync(join(nonGitDir, "user-file.txt"), "keep-me\n")
    const resNonGit = runBash(["--dir", nonGitDir], env)
    expect(resNonGit.status).toBe(1)
    expect(resNonGit.stderr.toLowerCase()).toContain("git")
    expect(readFileSync(configPath, "utf8")).toBe(original)
    expect(readFileSync(join(nonGitDir, "user-file.txt"), "utf8")).toBe("keep-me\n")

    const dirtyRepo = join(root, "existing-dirty-git")
    mkdirSync(dirtyRepo, { recursive: true })
    gitExec(dirtyRepo, ["init", "-q", "-b", "main", "."])
    gitExec(dirtyRepo, ["config", "user.email", "test@example.test"])
    gitExec(dirtyRepo, ["config", "user.name", "Test"])
    gitExec(dirtyRepo, ["config", "commit.gpgsign", "false"])
    writeFileSync(join(dirtyRepo, "tracked.txt"), "v1\n")
    gitExec(dirtyRepo, ["add", "-A"])
    gitExec(dirtyRepo, ["commit", "-qm", "init"])
    writeFileSync(join(dirtyRepo, "tracked.txt"), "dirty-edit\n")

    const resDirty = runBash(["--dir", dirtyRepo], env)
    expect(resDirty.status).toBe(1)
    expect(resDirty.stderr.toLowerCase()).toMatch(/dirty|uncommitted|clean/)
    expect(readFileSync(configPath, "utf8")).toBe(original)
    expect(readFileSync(join(dirtyRepo, "tracked.txt"), "utf8")).toBe("dirty-edit\n")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("scripts/install.sh refuses unreachable --repo and missing dist/tui.js without touching opencode.json", () => {
    const root = scratch("p1a-failclosed-")
    const env = createStubEnv(root)
    const configPath = join(env.OPENCODE_CONFIG_DIR!, "opencode.json")
    const original = '{\n  "plugins": ["working-plugin"]\n}\n'
    writeFileSync(configPath, original)

    const unreachable = runBash(["--dir", join(root, "t1"), "--repo", join(root, "missing-remote.git")], env)
    expect(unreachable.status).toBe(1)
    expect(readFileSync(configPath, "utf8")).toBe(original)

    const remote = createFixtureSourceRepo(root)
    const noTuiEnv = createStubEnv(join(root, "notui"), false)
    const noTuiCfg = join(noTuiEnv.OPENCODE_CONFIG_DIR!, "opencode.json")
    writeFileSync(noTuiCfg, original)
    const missingTui = runBash(["--dir", join(root, "t2"), "--repo", remote, "--branch", "main"], noTuiEnv)
    expect(missingTui.status).toBe(1)
    expect(missingTui.stderr).toContain("dist/tui.js")
    expect(readFileSync(noTuiCfg, "utf8")).toBe(original)
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("scripts/install.sh clones, builds dist/tui.js, and wires global, --project, --check, and non-TTY --configure cleanly", () => {
    const root = scratch("p1a-e2e-")
    const remote = createFixtureSourceRepo(root)
    const env = createStubEnv(root)
    const installDir = join(root, "steward-install")
    const globalCfg = join(env.OPENCODE_CONFIG_DIR!, "opencode.json")

    const globalRes = runBash(["--dir", installDir, "--repo", remote, "--branch", "main"], env)
    expect(globalRes.status, globalRes.stderr + globalRes.stdout).toBe(0)
    expect(existsSync(join(installDir, "dist", "tui.js"))).toBe(true)
    const canonicalInstallDir = realpathSync(installDir)
    expect(cfgJson(globalCfg)).toEqual({ plugins: [canonicalInstallDir] })

    const relEnv = createStubEnv(join(root, "rel-env"))
    const relRes = runBash(["--dir", "./rel-steward", "--repo", remote, "--branch", "main"], relEnv, undefined, root)
    expect(relRes.status, relRes.stderr + relRes.stdout).toBe(0)
    expect(cfgJson(join(relEnv.OPENCODE_CONFIG_DIR!, "opencode.json"))).toEqual({ plugins: [realpathSync(join(root, "rel-steward"))] })
    for (const badArgs of [["--dir", "-bad"], ["--repo", "-bad"], ["--branch", "-bad"]]) expect(runBash(badArgs, env).status).toBe(3)

    const projectDir = join(root, "my-project")
    mkdirSync(projectDir, { recursive: true })
    const projRes = runBash(["--dir", installDir, "--repo", remote, "--branch", "main", "--project", projectDir], env)
    expect(projRes.status, projRes.stderr + projRes.stdout).toBe(0)
    expect(cfgJson(join(projectDir, "opencode.json"))).toEqual({ plugins: [canonicalInstallDir] })

    const checkProject = join(root, "check-project")
    mkdirSync(checkProject, { recursive: true })
    const checkRes = runBash(["--dir", installDir, "--repo", remote, "--branch", "main", "--check", "--project", checkProject], env)
    expect(checkRes.status, checkRes.stderr + checkRes.stdout).toBe(0)
    expect(checkRes.stdout).toContain("check-mode")
    expect(checkRes.stdout).not.toContain("force=true")
    expect(existsSync(join(checkProject, "opencode.json"))).toBe(false)

    const checkForceRes = runBash(["--dir", installDir, "--repo", remote, "--branch", "main", "--check", "--force", "--project", checkProject], env)
    expect(checkForceRes.status, checkForceRes.stderr + checkForceRes.stdout).toBe(0)
    expect(checkForceRes.stdout).toContain("check-mode")
    expect(checkForceRes.stdout).toContain("force=true")
    expect(existsSync(join(checkProject, "opencode.json"))).toBe(false)

    const ciCfg = runBash(["--dir", installDir, "--repo", remote, "--branch", "main", "--force", "--configure"], { ...env, CI: "true" }, "")
    expect(ciCfg.status).toBe(3)
    expect(ciCfg.stderr).toContain(`--spec "${canonicalInstallDir}"`)
    expect(ciCfg.stderr).toContain("--force")
    expect(ciCfg.stderr).toContain("--configure")
    const pipedOutCfg = runBash(["--dir", installDir, "--repo", remote, "--branch", "main", "--configure"], { ...env, CI: "" }, "")
    expect(pipedOutCfg.status).toBe(3)
    expect(pipedOutCfg.stderr).toContain("--configure")

    const tildeRoot = scratch("sbh1-tilde-")
    const tildeEnv = createStubEnv(tildeRoot)
    const workCwd = join(tildeRoot, "unrelated-cwd")
    mkdirSync(workCwd, { recursive: true })
    const homeTildeProject = join(tildeEnv.HOME!, "tilde-project-test")
    mkdirSync(homeTildeProject, { recursive: true })

    const cliCheckTilde = spawnSync(
      process.execPath,
      [INSTALLER_BIN, "--check", "--project", "~/tilde-project-test"],
      { cwd: workCwd, env: tildeEnv, encoding: "utf8", timeout: INSTALLER_TIMEOUT_MS },
    )
    expect(cliCheckTilde.status, cliCheckTilde.stderr + cliCheckTilde.stdout).toBe(0)
    expect(cliCheckTilde.stdout).toContain(`target config: ${join(homeTildeProject, "opencode.json")} (scope=project)`)
    expect(cliCheckTilde.stdout).not.toContain(join(workCwd, "~"))

    const cliWireTilde = spawnSync(
      process.execPath,
      [INSTALLER_BIN, "--project", "~/tilde-project-test"],
      { cwd: workCwd, env: tildeEnv, encoding: "utf8", timeout: INSTALLER_TIMEOUT_MS },
    )
    expect(cliWireTilde.status, cliWireTilde.stderr + cliWireTilde.stdout).toBe(0)
    expect(existsSync(join(homeTildeProject, "opencode.json"))).toBe(true)
    expect(existsSync(join(workCwd, "~"))).toBe(false)

    const shHomeProj = join(tildeEnv.HOME!, "sh-tilde-proj")
    mkdirSync(shHomeProj, { recursive: true })
    const shTildeRes = runBash(
      ["--dir", "~/sh-tilde-steward", "--repo", remote, "--branch", "main", "--project", "~/sh-tilde-proj"],
      tildeEnv,
      undefined,
      workCwd,
    )
    expect(shTildeRes.status, shTildeRes.stderr + shTildeRes.stdout).toBe(0)
    const canonicalShTildeInstall = realpathSync(join(tildeEnv.HOME!, "sh-tilde-steward"))
    expect(cfgJson(join(shHomeProj, "opencode.json"))).toEqual({ plugins: [canonicalShTildeInstall] })
    expect(existsSync(join(workCwd, "~"))).toBe(false)

    const noHomeEnv = { ...tildeEnv }
    delete noHomeEnv.HOME
    const shNoHomeDir = runBash(["--dir", "~/no-home-dir", "--repo", remote, "--branch", "main"], noHomeEnv, undefined, workCwd)
    expect(shNoHomeDir.status).toBe(1)
    expect(shNoHomeDir.stderr).toContain("HOME")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("scripts/install.ps1 enforces PowerShell bootstrap contract, env-var fallbacks, safety checks, and zero unpublished versions", () => {
    expect(existsSync(INSTALL_PS1)).toBe(true)
    const ps1 = readFileSync(INSTALL_PS1, "utf8")
    expect(ps1).toMatch(/param\s*\(/i)
    expect(ps1).not.toContain("$MyInvocation.MyCommand.Path")
    expect(ps1).not.toContain('Join-Path $InstallDir "dist\\tui.js"')
    expect(ps1).not.toContain('Join-Path $InstallDir "bin\\hmoc-steward-acp.mjs"')
    expect(ps1).toContain('Join-Path (Join-Path $InstallDir "dist") "tui.js"')
    expect(ps1).toContain('Join-Path (Join-Path $InstallDir "bin") "hmoc-steward-acp.mjs"')
    expect(ps1).not.toMatch(/hmoc-steward-acp@\d+\.\d+\.\d+/)
    expect(ps1).not.toContain('".local\\share\\hmoc-steward-acp"')
    expect(ps1).toContain("$ResolvedHome")
    expect(ps1).toContain("$env:USERPROFILE")
    expect(ps1).toContain("$env:XDG_DATA_HOME")
    expect(ps1).toContain('Join-Path (Join-Path (Join-Path $ResolvedHome ".local") "share") "hmoc-steward-acp"')
    expect(ps1).toMatch(/StartsWith\("~\\"\).*-or.*StartsWith\("~\/"\)/)
    expect(ps1).toMatch(/Expand-HomeToken\s+\$InstallDir/)
    expect(ps1).toMatch(/Expand-HomeToken\s+\$ProjectDir/)
    expect(ps1).toContain("when no active Harness CLI is detected")
    expect(ps1).not.toContain("when all Harness CLIs are missing")
    const checkBlockMatch = /if\s*\(\$UseCheck\)\s*\{[\s\S]*?\n\}/m.exec(ps1)
    expect(checkBlockMatch?.[0]).toContain("$UseForce")
    expect(checkBlockMatch?.[0]).toContain('"--force"')
    for (const token of [
      '$ErrorActionPreference = "Stop"', '$ErrorActionPreference = "Continue"', "$PSCommandPath",
      "[Console]::Error.WriteLine", "Push-Location -LiteralPath", "-- $Repo $InstallDir", "-- $FetchTarget $Branch",
      "Resolve-Path -LiteralPath", "[System.IO.Path]::GetFullPath",
      "$InstallDir", "$Project", "$Configure", "$Check", "$Force", "$Repo", "$Branch", "$Help",
      "HMOC_INSTALL_DIR", "HMOC_PROJECT_DIR", "HMOC_CONFIGURE", "HMOC_CHECK", "HMOC_FORCE", "HMOC_REPO", "HMOC_BRANCH",
      "Get-Command", "rev-parse", "--porcelain", "bun install --frozen-lockfile", "scripts/build-npm.ts", "hmoc-steward-acp.mjs",
    ]) {
      expect(ps1, `missing token ${token}`).toContain(token)
    }

    const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8", timeout: 5_000 })
    if (pwsh.status === 0) {
      const parseCheck = spawnSync("pwsh", [
        "-NoProfile", "-Command",
        `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(INSTALL_PS1)}, [ref]$null, [ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { Write-Error $_.Message }; exit 1 }`,
      ], { encoding: "utf8", timeout: INSTALLER_TIMEOUT_MS })
      expect(parseCheck.status, parseCheck.stderr).toBe(0)
    }
  }, INSTALLER_TIMEOUT_MS)

  test("node bin/hmoc-steward-acp.mjs --configure fails closed on non-TTY stdin and rejects --check/--diagnostics with exit 3", () => {
    const root = scratch("p1a-cli-nontty-")
    const env = createStubEnv(root)
    const projectDir = join(root, "proj")
    mkdirSync(projectDir, { recursive: true })
    const configPath = join(projectDir, "opencode.json")
    const original = '// preserve me\n{\n  "plugins": ["other-plugin"]\n}\n'
    writeFileSync(configPath, original)

    const help = runInstaller(["--help"], env)
    expect(help.status, help.stderr).toBe(0)
    expect(help.stdout).toContain("--configure")

    const nonTty = runInstaller(["--configure", "--project", projectDir], { ...env, CI: "" }, "\n\n\n")
    expect(nonTty.status).toBe(3)
    expect(nonTty.stderr.toLowerCase()).toContain("interactive")
    expect(readFileSync(configPath, "utf8")).toBe(original)

    const ciBlocked = runInstaller(["--configure", "--project", projectDir], { ...env, CI: "true" }, "\n\n\n")
    expect(ciBlocked.status).toBe(3)
    expect(ciBlocked.stderr.toLowerCase()).toContain("interactive")
    expect(readFileSync(configPath, "utf8")).toBe(original)

    expect(runInstaller(["--configure", "--check", "--project", projectDir], env).status).toBe(3)
    expect(runInstaller(["--configure", "--diagnostics"], env).status).toBe(3)
    expect(readFileSync(configPath, "utf8")).toBe(original)
  }, INSTALLER_TIMEOUT_MS)

  test("local checkout --spec honors disable selectors, refuses duplicate plugin IDs, and keeps blocked entries immutable", () => {
    const root = scratch("p1a-local-spec-")
    const env = createStubEnv(root)
    const checkoutDir = join(root, "local-steward")
    mkdirSync(checkoutDir, { recursive: true })
    writeFileSync(join(checkoutDir, "package.json"), JSON.stringify({ name: "hmoc-steward-acp", version: "0.9.1" }))
    const projectDir = join(root, "proj")
    mkdirSync(projectDir, { recursive: true })
    const configPath = join(projectDir, "opencode.json")

    const disableOnly = '{\n  "plugins": ["-hmoc-steward-acp"]\n}\n'
    writeFileSync(configPath, disableOnly)
    const res1 = runInstaller(["--project", projectDir, "--spec", checkoutDir], env)
    expect(res1.status, res1.stderr).toBe(0)
    expect(res1.stdout).toContain("disabled")
    expect(readFileSync(configPath, "utf8")).toBe(disableOnly)

    const coveredDisabled = JSON.stringify(
      { plugins: [{ package: "hmoc-steward-acp", options: { granularDenyPolicy: "explicit-only" } }, "-hmoc-steward-acp"] },
      null,
      2,
    ) + "\n"
    writeFileSync(configPath, coveredDisabled)
    const res2 = runInstaller(["--project", projectDir, "--spec", checkoutDir], env)
    expect(res2.status, res2.stderr).toBe(0)
    expect(res2.stdout).toContain("disabled")
    expect(readFileSync(configPath, "utf8")).toBe(coveredDisabled)

    const blockedEntries = [{ package: "hmoc-steward-acp", options: { granularDenyPolicy: "explicit-only" } }, "-hmoc-steward-acp"]
    const isStewardSpec = (t: string) => t === checkoutDir
    const blockedPlan = planInstallerPluginEntries(blockedEntries, checkoutDir, "hmoc-steward-acp", { isStewardSpec })
    expect(blockedPlan.ok).toBe(true)
    if (blockedPlan.ok) {
      expect(blockedPlan.blocked).toBe(true)
      const applied = applyConfiguredPluginEntry(
        coveredDisabled, blockedEntries, blockedPlan.plans, blockedPlan.dropped, blockedPlan.covered, blockedPlan.blocked,
        checkoutDir, { granularDenyPolicy: "persist-plain-reject" }, undefined, { isStewardSpec },
      )
      expect(applied.ok).toBe(true)
      if (applied.ok) { expect(applied.changed).toBe(false); expect(applied.text).toBe(coveredDisabled) }
    }

    const activeNpm = '{\n  "plugins": ["hmoc-steward-acp"]\n}\n'
    writeFileSync(configPath, activeNpm)
    const res3 = runInstaller(["--project", projectDir, "--spec", checkoutDir], env)
    expect(res3.status).toBe(3)
    expect(res3.stderr).toContain("multiple distinct specs")
    expect(readFileSync(configPath, "utf8")).toBe(activeNpm)
  }, INSTALLER_TIMEOUT_MS)
})

describe("P1A interactive guided configuration and JSONC merge", () => {
  test("runInteractiveConfigure handles recommended defaults, strict same-provider isolation, custom options with bin validation, and cancel/EOF", async () => {
    const rec = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: false,
      initialProjectScope: false,
      resolveScopeTarget: (proj) => (proj ? "/tmp/proj/opencode.json" : "/tmp/global/opencode.json"),
      existingEntry: undefined,
      detectedHarnesses: {},
      resolveExe: () => undefined,
      ask: queuedAsker(["", "", ""]),
      write: () => {},
    })
    expect(rec).toEqual({
      cancelled: false,
      projectScope: false,
      configPath: "/tmp/global/opencode.json",
      preset: "recommended",
      configuredOptions: null,
      projectedEntry: "hmoc-steward-acp",
    })

    const aliasedIds = RUNTIME_HARNESS_IDS.filter((id) => (HARNESS_ACP_RESOLUTION[id]?.configAliases?.length ?? 0) > 0)
    expect(aliasedIds.length).toBeGreaterThanOrEqual(2)
    const [aliasFoldId, aliasConflictId] = [aliasedIds[0]!, aliasedIds[1]!]
    const foldAlias = HARNESS_ACP_RESOLUTION[aliasFoldId]!.configAliases![0]!
    const conflictAlias = HARNESS_ACP_RESOLUTION[aliasConflictId]!.configAliases![0]!
    const credentialField = ["api", "Key"].join("")
    const pollutedOptions: unknown = JSON.parse(JSON.stringify({
      delegate_model: "legacy-model",
      [credentialField]: "placeholder-should-strip",
      extraKeep: true,
      harnesses: {
        [foldAlias]: { bin: "/opt/bin/from-alias", permissionPolicy: "auto" },
        [conflictAlias]: { bin: "/opt/bin/alias-loses" },
        [aliasConflictId]: { bin: "/opt/bin/canonical-wins", permissionPolicy: "ask" },
      },
    }).replace("{", '{"__proto__":{"polluted":true},'))

    const iso = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: true,
      initialProjectScope: true,
      resolveScopeTarget: () => "/tmp/proj/opencode.json",
      existingEntry: { package: "hmoc-steward-acp", options: pollutedOptions },
      detectedHarnesses: {},
      resolveExe: () => undefined,
      ask: queuedAsker(["2", "y"]),
      write: () => {},
    })
    expect(Reflect.get(Object.prototype, "polluted")).toBeUndefined()
    expect(iso.cancelled).toBe(false)
    if (!iso.cancelled) {
      expect(iso.configuredOptions).not.toBeNull()
      expect(Object.hasOwn(iso.configuredOptions!, "__proto__")).toBe(false)
      const tier1Ids = RUNTIME_HARNESS_IDS.filter(
        (id) => !(typeof HARNESS_ACP_RESOLUTION[id]?.installPackage === "string" && HARNESS_ACP_RESOLUTION[id]?.fallbackCommands?.includes("npx")),
      )
      const expectedIsoIds = [...new Set([...tier1Ids, aliasFoldId, aliasConflictId])]
      expect(iso.configuredOptions).toEqual({
        granularDenyPolicy: "explicit-only",
        harnesses: Object.fromEntries(
          RUNTIME_HARNESS_IDS.filter((id) => expectedIsoIds.includes(id)).map((id) => [
            id,
            {
              bridge: "same-provider",
              ...(id === aliasFoldId ? { bin: "/opt/bin/from-alias" } : {}),
              ...(id === aliasConflictId ? { bin: "/opt/bin/canonical-wins" } : {}),
            },
          ]),
        ),
      })
      const parsed = parseSetupOptions(iso.configuredOptions ?? undefined)
      expect(parsed.warnings).toEqual([])
      expect(parsed.otherKeys).toEqual([])
    }

    let askedAfterAbort = false
    const aborted = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: true,
      initialProjectScope: true,
      resolveScopeTarget: () => ({ configPath: "/tmp/proj/opencode.json", abortReason: "blocked" }),
      resolveExe: () => undefined,
      ask: async () => { askedAfterAbort = true; return "" },
      write: () => {},
    })
    expect(aborted.cancelled).toBe(true)
    expect(askedAfterAbort).toBe(false)

    const firstHarness = RUNTIME_HARNESS_IDS[0]!
    const customOut: string[] = []
    const custom = await runInteractiveConfigure({
      spec: "/opt/steward",
      scopeFixed: false,
      initialProjectScope: false,
      resolveScopeTarget: (proj) => (proj ? "/tmp/proj/opencode.json" : "/tmp/global/opencode.json"),
      existingEntry: undefined,
      detectedHarnesses: { [firstHarness]: "/usr/local/bin/default-cli" },
      resolveExe: (candidate) => (candidate === "/valid/custom-bin" ? candidate : undefined),
      ask: queuedAsker([
        "2", "3", "3", "2", "n", "y",
        "/bad/not-exe", "/valid/custom-bin", ...RUNTIME_HARNESS_IDS.slice(1).map(() => ""), "y",
      ]),
      write: (s) => { customOut.push(s) },
    })
    expect(customOut.join("")).toContain("Not a regular executable file: /bad/not-exe")
    expect(custom.cancelled).toBe(false)
    if (!custom.cancelled) {
      expect(custom.projectScope).toBe(true)
      const tier1Ids = RUNTIME_HARNESS_IDS.filter(
        (id) => !(typeof HARNESS_ACP_RESOLUTION[id]?.installPackage === "string" && HARNESS_ACP_RESOLUTION[id]?.fallbackCommands?.includes("npx")),
      )
      const expectedCustomIds = [...new Set([...tier1Ids, firstHarness])]
      expect(custom.configuredOptions).toEqual({
        granularDenyPolicy: "persist-plain-reject",
        harnesses: Object.fromEntries(
          RUNTIME_HARNESS_IDS.filter((id) => expectedCustomIds.includes(id)).map((id) => [
            id,
            {
              bridge: "same-provider-auto",
              ...(id === firstHarness ? { bin: "/valid/custom-bin" } : {}),
            },
          ]),
        ),
      })
      expect(parseSetupOptions(custom.configuredOptions ?? undefined).warnings).toEqual([])
    }

    for (const answers of [["1", "n"], [null]]) {
      expect(await runInteractiveConfigure({
        spec: "hmoc-steward-acp", scopeFixed: true, initialProjectScope: false,
        resolveScopeTarget: () => "/tmp/global/opencode.json", resolveExe: () => undefined,
        ask: queuedAsker(answers), write: () => {},
      })).toEqual({ cancelled: true })
    }

    const firstId = RUNTIME_HARNESS_IDS[0]
    expect(firstId).toBeDefined()
    if (firstId === undefined) return
    const globalOnlyBin = "/global/only/harness-bin"
    const switchedToEmptyProject = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: false,
      initialProjectScope: false,
      existingEntry: { package: "hmoc-steward-acp@0.8.0", options: { harnesses: { [firstId]: { bin: globalOnlyBin } } } },
      resolveScopeTarget: (isProject) => (isProject
        ? { configPath: "/tmp/project/opencode.json", existingEntry: undefined }
        : { configPath: "/tmp/global/opencode.json", existingEntry: { package: "hmoc-steward-acp@0.8.0", options: { harnesses: { [firstId]: { bin: globalOnlyBin } } } } }),
      resolveExe: () => undefined,
      ask: queuedAsker(["2", "2", "y"]),
      write: () => {},
    })
    expect(switchedToEmptyProject.cancelled).toBe(false)
    if (!switchedToEmptyProject.cancelled) {
      expect(switchedToEmptyProject.projectScope).toBe(true)
      const tier1Ids = RUNTIME_HARNESS_IDS.filter(
        (id) => !(typeof HARNESS_ACP_RESOLUTION[id]?.installPackage === "string" && HARNESS_ACP_RESOLUTION[id]?.fallbackCommands?.includes("npx")),
      )
      expect(switchedToEmptyProject.projectedEntry).toEqual({
        package: "hmoc-steward-acp",
        options: {
          granularDenyPolicy: "explicit-only",
          harnesses: Object.fromEntries(tier1Ids.map((id) => [id, { bridge: "same-provider" }])),
        },
      })
      expect(JSON.stringify(switchedToEmptyProject.configuredOptions)).not.toContain(globalOnlyBin)
    }
  }, INSTALLER_TIMEOUT_MS)

  test("F-05 / R-07: --configure preserves optIn across presets unless reset, omits compat bridge overlays unless opted-in/configured, and --check classifies compat CLIs cleanly", async () => {
    const existingOptInEntry = {
      package: "hmoc-steward-acp",
      options: {
        harnesses: {
          "claude-acp": { optIn: true },
          "github-copilot": { optIn: false },
        },
      },
    }

    // 1. Recommended preset preserves boolean optIn (true & false) unless reset: true is passed.
    const recPreserved = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: true,
      initialProjectScope: true,
      resolveScopeTarget: () => ({ configPath: "/tmp/proj/opencode.json", existingEntry: existingOptInEntry }),
      resolveExe: () => undefined,
      ask: queuedAsker(["1", "y"]),
      write: () => {},
    })
    expect(recPreserved.cancelled).toBe(false)
    if (!recPreserved.cancelled) {
      expect(recPreserved.configuredOptions).toEqual({
        harnesses: {
          "claude-acp": { optIn: true },
          "github-copilot": { optIn: false },
        },
      })
      expect(parseSetupOptions(recPreserved.configuredOptions ?? undefined).warnings).toEqual([])
    }

    // 2. same-provider preset writes bridge onto Tier-1 + opted-in compat (claude-acp), while preserving
    //    github-copilot optIn: false WITHOUT adding a Signal-1 bridge overlay.
    const isoPreserved = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: true,
      initialProjectScope: true,
      resolveScopeTarget: () => ({ configPath: "/tmp/proj/opencode.json", existingEntry: existingOptInEntry }),
      resolveExe: () => undefined,
      ask: queuedAsker(["2", "y"]),
      write: () => {},
    })
    expect(isoPreserved.cancelled).toBe(false)
    if (!isoPreserved.cancelled) {
      expect(isoPreserved.configuredOptions).toEqual({
        granularDenyPolicy: "explicit-only",
        harnesses: {
          devin: { bridge: "same-provider" },
          antigravity: { bridge: "same-provider" },
          "claude-acp": { optIn: true, bridge: "same-provider" },
          cursor: { bridge: "same-provider" },
          "github-copilot": { optIn: false },
        },
      })
      expect(parseSetupOptions(isoPreserved.configuredOptions ?? undefined).warnings).toEqual([])
    }

    // 3. Explicit reset: true clears saved optIn rows cleanly.
    const recReset = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: true,
      initialProjectScope: true,
      reset: true,
      resolveScopeTarget: () => ({ configPath: "/tmp/proj/opencode.json", existingEntry: existingOptInEntry }),
      resolveExe: () => undefined,
      ask: queuedAsker(["1", "y"]),
      write: () => {},
    })
    expect(recReset.cancelled).toBe(false)
    if (!recReset.cancelled) {
      expect(recReset.configuredOptions).toBeNull()
    }

    // 4. --check classifies absent unconfigured compat CLIs as info (not warn), keeps Tier-1 / opted-in compat as warn,
    //    and requires >= 1 active provider (rejecting ambient unconfigured compat CLI alone without --force).
    const root = scratch("f05-check-compat-")
    const binDir = join(root, "bin")
    const home = join(root, "home")
    const xdgConfig = join(root, "xdg-config")
    const xdgData = join(root, "xdg-data")
    const projectDir = join(root, "proj")
    for (const d of [binDir, home, xdgConfig, xdgData, projectDir]) mkdirSync(d, { recursive: true })
    writeExe(binDir, "opencode", "#!/bin/sh\necho 'opencode v2.6.7'\n")
    writeExe(binDir, "copilot", "#!/bin/sh\necho 'copilot 1.0.129'\n")
    const baseEnv: Record<string, string> = {
      PATH: binDir,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
    }

    // Ambient unconfigured copilot alone -> exit 2 (0 active providers!).
    const ambientCompatOnly = runInstaller(["--check", "--project", projectDir], baseEnv)
    expect(ambientCompatOnly.status).toBe(2)
    expect(ambientCompatOnly.stderr).toContain("no usable Harness executable found")

    // Explicitly opting in github-copilot satisfies >= 1 active provider -> exit 0; absent unconfigured claude-acp is info, not warn!
    const cfgPath = join(projectDir, "opencode.json")
    writeFileSync(
      cfgPath,
      JSON.stringify({
        plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { optIn: true } } } }],
      }) + "\n",
    )
    const optedInCheck = runInstaller(["--check", "--project", projectDir], baseEnv)
    expect(optedInCheck.status, optedInCheck.stderr).toBe(0)
    expect(optedInCheck.stderr).toContain("info: optional compatibility harness claude-acp")
    expect(optedInCheck.stderr).not.toContain("warn: no usable claude-acp")
    expect(optedInCheck.stderr).toContain("warn: no usable devin")

    // Opting in absent claude-acp upgrades its missing diagnostic from info to warn.
    writeFileSync(
      cfgPath,
      JSON.stringify({
        plugins: [{
          package: "hmoc-steward-acp",
          options: { harnesses: { "github-copilot": { optIn: true }, "claude-acp": { optIn: true } } },
        }],
      }) + "\n",
    )
    const optedInMissingCheck = runInstaller(["--check", "--project", projectDir], baseEnv)
    expect(optedInMissingCheck.status, optedInMissingCheck.stderr).toBe(0)
    expect(optedInMissingCheck.stderr).toContain("warn: no usable claude-acp")
    expect(optedInMissingCheck.stderr).not.toContain("info: optional compatibility harness claude-acp")

    // --reset without --configure rejects with exit 3.
    expect(runInstaller(["--reset", "--check", "--project", projectDir], baseEnv).status).toBe(3)
  }, INSTALLER_TIMEOUT_MS)

  test("M2: installer rejects conflicting canonical/alias optIn values and --configure --reset recounts active providers before writing", async () => {
    const root = scratch("m2-configure-recount-")
    const binDir = join(root, "bin")
    const home = join(root, "home")
    const xdgConfig = join(root, "xdg-config")
    const xdgData = join(root, "xdg-data")
    const projectDir = join(root, "proj")
    for (const d of [binDir, home, xdgConfig, xdgData, projectDir]) mkdirSync(d, { recursive: true })
    writeExe(binDir, "opencode", "#!/bin/sh\necho 'opencode v2.6.7'\n")
    writeExe(binDir, "copilot", "#!/bin/sh\necho 'copilot 1.0.129'\n")
    const baseEnv: Record<string, string> = {
      PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
    }
    const cfgPath = join(projectDir, "opencode.json")

    // 1. Conflicting canonical/alias optIn values (claude vs claude-acp) must be rejected with exit 2 (and --force cannot bypass).
    writeFileSync(
      cfgPath,
      JSON.stringify({
        plugins: [{
          package: "hmoc-steward-acp",
          options: {
            harnesses: {
              "github-copilot": { optIn: true },
              claude: { optIn: false },
              "claude-acp": { optIn: true },
            },
          },
        }],
      }) + "\n",
    )
    const conflictCheck = runInstaller(["--check", "--project", projectDir], baseEnv)
    expect(conflictCheck.status).toBe(2)
    expect(conflictCheck.stderr).toMatch(/optIn.*conflicts/i)
    const conflictForce = runInstaller(["--project", projectDir, "--force"], baseEnv)
    expect(conflictForce.status).toBe(2)
    expect(conflictForce.stderr).toMatch(/optIn.*conflicts/i)

    // Direct runInteractiveConfigure also rejects conflicting canonical/alias optIn when reset is false.
    await expect(
      runInteractiveConfigure({
        spec: "hmoc-steward-acp",
        scopeFixed: true,
        initialProjectScope: true,
        resolveScopeTarget: () => ({
          configPath: cfgPath,
          existingEntry: {
            package: "hmoc-steward-acp",
            options: {
              harnesses: {
                claude: { optIn: false },
                "claude-acp": { optIn: true },
              },
            },
          },
        }),
        resolveExe: () => undefined,
        ask: queuedAsker(["1", "y"]),
        write: () => {},
      }),
    ).rejects.toThrow(/optIn.*conflicts/i)

    // 2. Host with ONLY an opted-in compat CLI (copilot): --configure --reset strips optIn leaving 0 active providers ->
    //    MUST fail with exit 2 and leave config untouched unless --force is passed!
    const optedInOnly = JSON.stringify(
      {
        plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { optIn: true } } } }],
      },
      null,
      2,
    ) + "\n"
    writeFileSync(cfgPath, optedInOnly)

    if (process.platform !== "win32") {
      const runPty = (args: readonly string[], answers: readonly string[], cwd?: string) => {
        const pyScript = [
          "import os, pty, select, subprocess, sys, time",
          "args = sys.argv[1:]",
          "answers = os.environ.get('PTY_ANSWERS', '').split('|')",
          "master, slave = pty.openpty()",
          "proc = subprocess.Popen(args, stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
          "os.close(slave)",
          "out = bytearray()",
          "idx = 0",
          "last_read = time.time()",
          "while True:",
          "  r, _, _ = select.select([master], [], [], 0.05)",
          "  if r:",
          "    try:",
          "      chunk = os.read(master, 4096)",
          "    except OSError:",
          "      break",
          "    if not chunk: break",
          "    out.extend(chunk)",
          "    last_read = time.time()",
          "    if idx < len(answers) and (b'Choose [' in chunk or b'[Y/n]' in chunk or b'[y/N]' in chunk or b'(Enter to keep):' in chunk):",
          "      os.write(master, (answers[idx] + '\\n').encode())",
          "      idx += 1",
          "  elif proc.poll() is not None:",
          "    break",
          "  elif time.time() - last_read > 10:",
          "    proc.kill()",
          "    break",
          "os.close(master)",
          "code = proc.wait()",
          "sys.stdout.buffer.write(out)",
          "sys.exit(code)",
        ].join("\n")
        return spawnSync(
          "python3",
          ["-c", pyScript, process.execPath, INSTALLER_BIN, ...args],
          {
            env: { ...baseEnv, PTY_ANSWERS: answers.join("|") },
            ...(cwd === undefined ? {} : { cwd }),
            encoding: "utf8",
            timeout: INSTALLER_TIMEOUT_MS,
          },
        )
      }

      // Interactive scope switch from empty global (0 active) -> opted-in project (1 active) MUST succeed!
      const scopeSwitch = runPty(["--configure"], ["2", "1", "y"], projectDir)
      expect(scopeSwitch.status, scopeSwitch.stdout + scopeSwitch.stderr).toBe(0)
      expect(cfgJson(cfgPath)).toEqual({
        plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { optIn: true } } } }],
      })

      const resetBlocked = runPty(["--configure", "--reset", "--project", projectDir], ["1", "y"])
      expect(resetBlocked.status, resetBlocked.stdout + resetBlocked.stderr).toBe(2)
      expect(resetBlocked.stdout + resetBlocked.stderr).toContain("no usable Harness executable found")
      expect(readFileSync(cfgPath, "utf8")).toBe(optedInOnly)

      const resetForced = runPty(["--configure", "--reset", "--project", projectDir, "--force"], ["1", "y"])
      expect(resetForced.status, resetForced.stdout + resetForced.stderr).toBe(0)
      expect(cfgJson(cfgPath)).toEqual({ plugins: ["hmoc-steward-acp"] })

      // B4: --configure --reset repairs conflicting optIn aliases + missing bin override without failing with exit 2.
      writeExe(binDir, "devin", "#!/bin/sh\necho 'devin 3000.18.13'\n")
      const brokenCfg = JSON.stringify(
        {
          plugins: [{
            package: "hmoc-steward-acp",
            options: {
              harnesses: {
                devin: { bin: "/nonexistent/broken-devin" },
                claude: { optIn: false },
                "claude-acp": { optIn: true },
              },
            },
          }],
        },
        null,
        2,
      ) + "\n"
      writeFileSync(cfgPath, brokenCfg)
      const resetRepairFixed = runPty(["--configure", "--reset", "--project", projectDir], ["1", "y"])
      expect(resetRepairFixed.status, resetRepairFixed.stdout + resetRepairFixed.stderr).toBe(0)
      expect(cfgJson(cfgPath)).toEqual({ plugins: ["hmoc-steward-acp"] })

      writeFileSync(cfgPath, brokenCfg)
      const resetRepairPicker = runPty(["--configure", "--reset"], ["2", "1", "y"], projectDir)
      expect(resetRepairPicker.status, resetRepairPicker.stdout + resetRepairPicker.stderr).toBe(0)
      expect(cfgJson(cfgPath)).toEqual({ plugins: ["hmoc-steward-acp"] })

      // B9.1: switching from global -> project inside --configure shows project scope's detected binary hints, not stale global claims.
      const globalDevin = writeExe(join(root, "global-devin-dir"), "devin", "#!/bin/sh\necho 'devin 3000.18.13'\n")
      const projectDevin = writeExe(join(root, "project-devin-dir"), "devin", "#!/bin/sh\necho 'devin 3000.18.13'\n")
      const globalCfgPath = join(xdgConfig, "opencode", "opencode.json")
      mkdirSync(dirname(globalCfgPath), { recursive: true })
      writeFileSync(
        globalCfgPath,
        JSON.stringify({ plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { devin: { bin: globalDevin } } } }] }) + "\n",
      )
      writeFileSync(
        cfgPath,
        JSON.stringify({ plugins: [{ package: "hmoc-steward-acp", options: { harnesses: { devin: { bin: projectDevin } } } }] }) + "\n",
      )
      const scopeHintRun = runPty(
        ["--configure"],
        ["2", "3", "1", "1", "n", "y", ...RUNTIME_HARNESS_IDS.map(() => ""), "n"],
        projectDir,
      )
      expect(scopeHintRun.status, scopeHintRun.stdout + scopeHintRun.stderr).toBe(0)
      expect(scopeHintRun.stdout).toContain(`(detected: ${projectDevin})`)
      expect(scopeHintRun.stdout).not.toContain(`(detected: ${globalDevin})`)
    }

    // VB-8: custom --configure can toggle claude-acp and github-copilot optIn cleanly.
    const compatEnable = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: true,
      initialProjectScope: true,
      resolveScopeTarget: () => ({ configPath: "/tmp/proj/opencode.json", existingEntry: undefined }),
      resolveExe: () => undefined,
      ask: queuedAsker(["3", "2", "1", "y", "y", "", "n", "y"]),
      write: () => {},
    })
    expect(compatEnable.cancelled).toBe(false)
    if (!compatEnable.cancelled) {
      expect(compatEnable.configuredOptions).toEqual({
        harnesses: {
          devin: { bridge: "same-provider" },
          antigravity: { bridge: "same-provider" },
          "claude-acp": { optIn: true, bridge: "same-provider" },
          cursor: { bridge: "same-provider" },
        },
      })
      expect(parseSetupOptions(compatEnable.configuredOptions ?? undefined).warnings).toEqual([])
    }

    const compatFlip = await runInteractiveConfigure({
      spec: "hmoc-steward-acp",
      scopeFixed: true,
      initialProjectScope: true,
      resolveScopeTarget: () => ({
        configPath: "/tmp/proj/opencode.json",
        existingEntry: {
          package: "hmoc-steward-acp",
          options: { harnesses: { "claude-acp": { optIn: true } } },
        },
      }),
      resolveExe: () => undefined,
      ask: queuedAsker(["3", "2", "1", "y", "n", "y", "n", "y"]),
      write: () => {},
    })
    expect(compatFlip.cancelled).toBe(false)
    if (!compatFlip.cancelled) {
      expect(compatFlip.configuredOptions).toEqual({
        harnesses: {
          devin: { bridge: "same-provider" },
          antigravity: { bridge: "same-provider" },
          "claude-acp": { optIn: false },
          cursor: { bridge: "same-provider" },
          "github-copilot": { optIn: true, bridge: "same-provider" },
        },
      })
      expect(parseSetupOptions(compatFlip.configuredOptions ?? undefined).warnings).toEqual([])
    }
  }, INSTALLER_TIMEOUT_MS)

  test("applyConfiguredPluginEntry preserves JSONC comments, unrelated keys/plugins, and disable selectors across upgrade, downgrade, and idempotence", () => {
    const initialJsonc = [
      "// header comment", "{", '  "model": "keep-model",', "  /* plugins block comment */",
      '  "plugins": [', '    "unrelated-plugin", // inline unrelated comment', '    "hmoc-steward-acp"', "  ]", "}", "",
    ].join("\n")

    const entries1 = ["unrelated-plugin", "hmoc-steward-acp"]
    const plan1 = planInstallerPluginEntries(entries1, "hmoc-steward-acp", "hmoc-steward-acp")
    expect(plan1.ok).toBe(true)
    if (!plan1.ok) return
    const opts = { granularDenyPolicy: "persist-plain-reject" }
    const upgraded = applyConfiguredPluginEntry(initialJsonc, entries1, plan1.plans, plan1.dropped, plan1.covered, plan1.blocked, "hmoc-steward-acp", opts)
    expect(upgraded.ok).toBe(true)
    if (!upgraded.ok) return
    expect(upgraded.changed).toBe(true)
    for (const c of ["// header comment", "/* plugins block comment */", "// inline unrelated comment"]) expect(upgraded.text).toContain(c)
    expect(parse(upgraded.text, [], { allowTrailingComma: true })).toEqual({
      model: "keep-model", plugins: ["unrelated-plugin", { package: "hmoc-steward-acp", options: opts }],
    })

    const entries2 = ["unrelated-plugin", { package: "hmoc-steward-acp", options: opts }]
    const plan2 = planInstallerPluginEntries(entries2, "hmoc-steward-acp", "hmoc-steward-acp")
    expect(plan2.ok).toBe(true)
    if (!plan2.ok) return
    const idempotent = applyConfiguredPluginEntry(upgraded.text, entries2, plan2.plans, plan2.dropped, plan2.covered, plan2.blocked, "hmoc-steward-acp", opts)
    expect(idempotent.ok && !idempotent.changed && idempotent.text === upgraded.text).toBe(true)

    const downgraded = applyConfiguredPluginEntry(upgraded.text, entries2, plan2.plans, plan2.dropped, plan2.covered, plan2.blocked, "hmoc-steward-acp", null)
    expect(downgraded.ok).toBe(true)
    if (!downgraded.ok) return
    expect(downgraded.changed).toBe(true)
    expect(downgraded.text).toContain("// header comment")
    expect(downgraded.text).toContain("/* plugins block comment */")
    expect(parse(downgraded.text, [], { allowTrailingComma: true })).toEqual({ model: "keep-model", plugins: ["unrelated-plugin", "hmoc-steward-acp"] })

    const disabledJsonc = '// disabled config\n{\n  "plugins": ["-hmoc-steward-acp"]\n}\n'
    const disabledPlan = planInstallerPluginEntries(["-hmoc-steward-acp"], "hmoc-steward-acp", "hmoc-steward-acp")
    expect(disabledPlan.ok && disabledPlan.blocked).toBe(true)
    if (!disabledPlan.ok) return
    const disabledApplied = applyConfiguredPluginEntry(disabledJsonc, ["-hmoc-steward-acp"], disabledPlan.plans, disabledPlan.dropped, disabledPlan.covered, disabledPlan.blocked, "hmoc-steward-acp", opts)
    expect(disabledApplied.ok && !disabledApplied.changed && disabledApplied.text === disabledJsonc).toBe(true)
  }, INSTALLER_TIMEOUT_MS)
})
