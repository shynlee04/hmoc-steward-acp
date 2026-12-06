import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")

test("the npm TUI loads as a no-op without the repo JSX config", () => {
  const scratch = mkdtempSync(join(tmpdir(), "hmoc-npm-tui-"))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(DOTENV|NPM_TOKEN|NPM_HMOC_|HMOC_PUBLIC_DEPLOY_KEY|GITHUB_TOKEN|GH_TOKEN|OPENAI_|ANTHROPIC_)/i.test(key),
  ))
  try {
    const pack = spawnSync("npm", ["pack", "--pack-destination", scratch], { cwd: ROOT, env, encoding: "utf8", timeout: 30_000 })
    expect(pack.status, pack.stderr).toBe(0)
    const archive = readdirSync(scratch).find(name => name.endsWith(".tgz"))
    expect(archive).toBeDefined()
    const installed = join(scratch, "install", "node_modules", "hmoc-steward-acp")
    mkdirSync(installed, { recursive: true })
    const unpack = spawnSync("tar", ["-xzf", join(scratch, archive!), "--strip-components=1", "-C", installed], { encoding: "utf8", timeout: 10_000 })
    expect(unpack.status, unpack.stderr).toBe(0)
    expect(existsSync(join(ROOT, "node_modules"))).toBe(true)
    expect(existsSync(join(installed, "src", "settings-page.tsx"))).toBe(false)
    symlinkSync(join(ROOT, "node_modules"), join(scratch, "node_modules"), "dir")
    const runner = join(scratch, "check.ts")
    writeFileSync(runner, `
      import { join } from "node:path"
      const installed = ${JSON.stringify(installed)}
      const manifest = JSON.parse(await Bun.file(join(installed, "package.json")).text())
      const { default: plugin } = await import(join(installed, manifest.exports["./tui"]))
      if (plugin.id !== "hivemind-steward-oc-devin") throw new Error("wrong TUI plugin")
      const cleanup = await plugin.setup({})
      if (cleanup !== undefined) throw new Error("no-op TUI returned a registration")
      console.log("NPM_TUI_NOOP_OK")
    `)
    const result = spawnSync(process.execPath, ["--no-env-file", "--preload", "@opentui/solid/preload", runner], {
      cwd: scratch, env, encoding: "utf8", timeout: 20_000,
    })
    expect(result.status, `${result.error ?? ""}\n${result.stderr}\n${result.stdout}`).toBe(0)
    expect(result.stdout).toContain("NPM_TUI_NOOP_OK")
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}, 60_000)
