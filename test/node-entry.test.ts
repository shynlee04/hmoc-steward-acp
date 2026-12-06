// SET-31: the published entry runs under node. The bin ships a
// `#!/usr/bin/env node` shebang and package.json declares no `engines`,
// so `npx` and any node drive hit the same legs — while every other
// spawned-leg test rides `process.execPath`, which is Bun under
// `bun test` and masks the runtime this package actually claims.
// These cases spawn the real `node` binary; they skip with an explicit
// reason when node is not on PATH.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { RUNTIME_HARNESS_IDS } from "../src/host-detect-fold.mjs"
import { INSTALLER_TIMEOUT_MS } from "./support/timeouts"

const INSTALLER = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))
const SEAM = fileURLToPath(new URL("../src/cross-os-platform.mjs", import.meta.url))

// The fixtures strip PATH down to their stub bin dir, so the node drive
// must ride the resolved absolute executable, never a bare `node` lookup.
const nodeProbe = spawnSync("node", ["-e", "console.log(process.execPath)"], {
  encoding: "utf8",
  timeout: 10_000,
})
const NODE_BIN = nodeProbe.status === 0 ? nodeProbe.stdout.trim() : null
const NODE_MISSING_REASON = "node binary not on PATH — the published npx entry cannot be exercised"
const itNode = NODE_BIN === null ? test.skip : test
const itPosix = process.platform === "win32" ? test.skip : itNode

const fixture = (label: string) => {
  const root = mkdtempSync(join(tmpdir(), `set31-${label}-`))
  const dirs = {
    bin: join(root, "bin"),
    home: join(root, "home"),
    xdgConfig: join(root, "xdg-config"),
    xdgData: join(root, "xdg-data"),
    project: join(root, "project"),
  }
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true })
  return { root, ...dirs, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}
type Fixture = ReturnType<typeof fixture>

const exe = (dir: string, name: string, body: string) => {
  const p = join(dir, name)
  writeFileSync(p, body, { mode: 0o755 })
  return p
}

const envFor = (f: Fixture, extra: Record<string, string | undefined> = {}) => ({
  PATH: f.bin,
  HOME: f.home,
  XDG_CONFIG_HOME: f.xdgConfig,
  XDG_DATA_HOME: f.xdgData,
  ...extra,
})

describe("SET-31: the published node entry", () => {
  if (NODE_BIN === null) test.skip(`node legs [${NODE_MISSING_REASON}]`, () => {}, INSTALLER_TIMEOUT_MS)
  itPosix("node bin --check exits 0 with the shipped-harness detection report", () => {
    const f = fixture("check")
    try {
      exe(f.bin, "opencode", "#!/bin/sh\necho 2.1.4\n")
      const agy = exe(f.bin, "agy_acp_server.par", "#!/bin/sh\nexit 0\n")
      const r = spawnSync(NODE_BIN!, [INSTALLER, "--check", "--project", f.project], {
        env: envFor(f, { AGY_ACP_BIN: agy }),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: INSTALLER_TIMEOUT_MS - 2000,
      })
      expect(r.status).toBe(0)
      expect([...RUNTIME_HARNESS_IDS].sort()).toEqual(["antigravity", "claude-acp", "cursor", "devin", "github-copilot"])
      for (const id of RUNTIME_HARNESS_IDS) {
        expect(r.stdout).toContain(`harness ${id} acpBinary:`)
      }
      for (const id of ["freebuff", "freebuff-native", "claude"]) expect(r.stdout).not.toContain(`harness ${id} acpBinary:`)
    } finally {
      f.cleanup()
    }
  }, INSTALLER_TIMEOUT_MS)

  itNode("an awaited versionSpawn against a wedged child resolves its verdict under node — never exit 13", () => {
    const dir = mkdtempSync(join(tmpdir(), "set31-probe-"))
    try {
      const script = join(dir, "probe.mjs")
      // Nothing else pins the fixture's loop: if the awaited probe unrefs
      // its own deadline, node's loop empties and the process exits 13
      // before the verdict can land.
      writeFileSync(
        script,
        `import { versionSpawn } from ${JSON.stringify(pathToFileURL(SEAM).href)}
const verdict = await versionSpawn(process.execPath, ["-e", "setTimeout(() => {}, 25e3)"], { timeoutMs: 1500 })
console.log(JSON.stringify(verdict))
`,
      )
      const r = spawnSync(NODE_BIN!, [script], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: INSTALLER_TIMEOUT_MS - 2000,
      })
      expect(r.status).toBe(0)
      expect(JSON.parse(r.stdout.trim())).toMatchObject({
        ok: false,
        exitCode: null,
        reason: "timeout",
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, INSTALLER_TIMEOUT_MS)
})
