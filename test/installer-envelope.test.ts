import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "jsonc-parser"
import { parseVersionReport } from "../src/host-detect-fold.mjs"
import { ANTIGRAVITY_REGISTRY } from "../src/harness-antigravity"
import { RUNTIME_PROFILES } from "../src/harness-profile"
import { INSTALLER_TIMEOUT_MS } from "./support/timeouts"

const INSTALLER = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))
const PKG_VERSION = (() => {
  const raw: unknown = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"))
  const version = typeof raw === "object" && raw !== null ? Reflect.get(raw, "version") : undefined
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("package.json missing non-empty string version")
  }
  return version
})()
const AGY_CMD = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par"

const fixture = (label: string) => {
  const root = mkdtempSync(join(tmpdir(), `installer-native-${label}-`))
  const dirs = {
    bin: join(root, "bin"),
    home: join(root, "home"),
    xdgConfig: join(root, "xdg-config"),
    xdgData: join(root, "xdg-data"),
    project: join(root, "project"),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  return { root, ...dirs, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

type Fixture = ReturnType<typeof fixture>

interface Env {
  [key: string]: string | undefined
  PATH: string
  HOME: string
  XDG_CONFIG_HOME: string
  XDG_DATA_HOME: string
  DEVIN_BIN?: string
  AGY_ACP_BIN?: string
}

const exe = (dir: string, name: string, body = "#!/bin/sh\nexit 0\n") => {
  const path = join(dir, name)
  writeFileSync(path, body, { mode: 0o755 })
  return path
}

const opencodeStub = (binDir: string, version = "2.1.4") =>
  exe(binDir, "opencode", `#!/bin/sh\necho ${version}\n`)

const envFor = (f: Fixture, extra: Partial<Env> = {}): Env => ({
  PATH: f.bin,
  HOME: f.home,
  XDG_CONFIG_HOME: f.xdgConfig,
  XDG_DATA_HOME: f.xdgData,
  ...extra,
})

const run = (args: string[], env: Env, cwd?: string) => {
  const result = spawnSync(process.execPath, [INSTALLER, ...args], {
    env,
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: INSTALLER_TIMEOUT_MS - 2000,
  })
  return { code: result.status ?? -1, out: result.stdout ?? "", err: result.stderr ?? "", signal: result.signal ?? null }
}

const configAt = (dir: string) => join(dir, "opencode.json")
const configOf = (path: string): Record<string, unknown> =>
  parse(readFileSync(path, "utf8"), [], { allowTrailingComma: true }) as Record<string, unknown>

describe("installer native-only surface", () => {
  test("version and help expose wiring and checks without envelope or Settings commands", () => {
    const version = run(["--version"], envFor(fixture("version")))
    expect(version.code).toBe(0)
    expect(version.out.trim()).toBe(PKG_VERSION)

    const f = fixture("help")
    try {
      const help = run(["--help"], envFor(f))
      expect(help.code).toBe(0)
      expect(help.out).toContain("--project")
      expect(help.out).toContain("--check")
      expect(help.out).not.toMatch(/preview|apply|permission envelope|hivemind-settings/i)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("retired preview and apply refuse before writing config", () => {
    const f = fixture("retired")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const config = configAt(f.project)
      writeFileSync(config, `{ "permissions": [{ "action": "read", "resource": "*", "effect": "deny" }] }\n`)
      const original = readFileSync(config, "utf8")
      for (const leg of ["preview", "apply", "--preview", "--apply"]) {
        const result = run([leg, "--project", f.project], envFor(f))
        expect(result.code).toBe(3)
        expect(result.err).toContain("retired")
        expect(readFileSync(config, "utf8")).toBe(original)
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("wiring preserves permissions and adds only the plugin entry", () => {
    const f = fixture("wire")
    try {
      opencodeStub(f.bin)
      exe(f.bin, "devin")
      const config = configAt(f.project)
      const permissions = [{ action: "read", resource: "*.env", effect: "deny" }]
      writeFileSync(config, JSON.stringify({ permissions, model: "keep-me" }, null, 2) + "\n")
      const result = run(["--project", f.project], envFor(f))
      expect(result.code, result.err).toBe(0)
      expect(configOf(config)).toEqual({ permissions, model: "keep-me", plugins: ["hmoc-steward-acp"] })
      expect(result.out).toContain("Reload configuration")
      expect(result.out).toContain("opencode reload")
      expect(result.out).not.toMatch(/hivemind-settings|hivemind-setup|session reload|restart OpenCode/i)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("--check reports detected, declared and tested facts separately for both Harnesses", () => {
    const f = fixture("detect")
    try {
      opencodeStub(f.bin)
      const devinStdout = "devin 3000.12.43 (517d03d73926)"
      const devin = exe(f.bin, "devin", `#!/bin/sh\necho "${devinStdout}"\n`)
      const agy = exe(f.root, AGY_CMD)
      const result = run(["--check", "--project", f.project], envFor(f, { AGY_ACP_BIN: agy }))
      expect(result.code, result.err).toBe(0)
      expect(result.out).toContain("ok: opencode v2.1.4")
      expect(result.out).toContain(">=2.1.4 <3")
      expect(result.out).toContain(`devin ${devin}`)
      expect(result.out).toContain(`detected=${parseVersionReport(devinStdout)}`)
      expect(result.out).toMatch(/harness antigravity acpBinary:.*declared=null tested=null verdict=unverified/)
      expect(result.out).toMatch(/harness devin acpBinary:.*verdict=unverified/)

      const managedDir = join(f.xdgData, "opencode", "hivemind-steward-oc-devin", "antigravity-acp", ANTIGRAVITY_REGISTRY.version)
      mkdirSync(managedDir, { recursive: true })
      const managedAgy = exe(managedDir, AGY_CMD)
      const managed = run(["--check", "--project", f.project], envFor(f))
      expect(managed.code, managed.err).toBe(0)
      if (process.platform === "linux") {
        // Linux 1.5.2 is archive-only (no per-member manifest), so --check refuses unmeasured managed fallback.
        expect(managed.out).toMatch(/harness antigravity acpBinary: resolved=null detected=null \(unresolved-binary\) declared=null tested=null verdict=unverified/)
      } else {
        expect(managed.out).toContain(`resolved=${managedAgy}`)
        expect(managed.out).toContain(`declared=${ANTIGRAVITY_REGISTRY.version} tested=${ANTIGRAVITY_REGISTRY.version} verdict=consistent`)
      }
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("--check reports only the bounded five-Harness runtime set", () => {
    const f = fixture("runtime")
    try {
      opencodeStub(f.bin)
      const result = run(["--check", "--project", f.project], envFor(f, { AGY_ACP_BIN: exe(f.root, AGY_CMD) }))
      expect(result.code, result.err).toBe(0)
      expect(RUNTIME_PROFILES.map((profile) => profile.id)).toEqual([
        "devin",
        "antigravity",
        "claude-acp",
        "cursor",
        "github-copilot",
      ])
      for (const profile of RUNTIME_PROFILES) expect(result.out).toContain(`harness ${profile.id} acpBinary:`)
      for (const id of ["freebuff", "claude"]) expect(result.out).not.toContain(`harness ${id} acpBinary:`)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  test("the installer has no envelope import, local permission rows or second spawn path", () => {
    const source = readFileSync(INSTALLER, "utf8")
    expect(source).not.toContain("permission-envelope")
    expect(source).not.toContain("hivemind-settings")
    expect(source).not.toMatch(/(const|function|let|var)\s+(PERMISSION_ENVELOPE_ROWS|evaluatePermissionEnvelope|checkSetPlan)\b/)
    expect(source).not.toContain('"action": "edit"')
    expect(source).not.toContain("child_process")
    expect(source).not.toContain("spawnSync")
    expect(source).toContain('from "../src/cross-os-platform.mjs"')
    expect(source).toContain('from "../src/host-detect-fold.mjs"')
    expect(source).not.toContain("process.stdin")
    expect(existsSync(INSTALLER)).toBe(true)
  }, INSTALLER_TIMEOUT_MS)
})
