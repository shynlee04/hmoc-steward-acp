import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { LOCAL_BUILD_TIMEOUT_MS } from "./support/timeouts"

const SCRIPT = fileURLToPath(new URL("../scripts/local-build.mjs", import.meta.url))

function run(args: string[], cwd: string) {
  const r = spawnSync("node", [SCRIPT, ...args], { cwd, encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" })
  if (r.error) throw r.error
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
}

const out = (r: { out: string }) => JSON.parse(r.out)

interface FixtureOpts {
  files?: readonly string[]
  indexBody?: string
  withConfig?: (checkout: string) => unknown
}

function makeCheckout(base: string, name: string, opts: FixtureOpts = {}) {
  const dir = join(base, name)
  mkdirSync(join(dir, "src"), { recursive: true })
  mkdirSync(join(dir, "bin"), { recursive: true })
  mkdirSync(join(dir, "node_modules"), { recursive: true })
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "fixture-plugin",
      version: "0.0.0",
      type: "module",
      exports: { ".": "./index.ts" },
      files: opts.files ?? ["index.ts", "src", "bin", "provider.mjs"],
      bin: { "fixture-cli": "bin/fixture-cli.mjs" },
    }),
  )
  writeFileSync(
    join(dir, "index.ts"),
    opts.indexBody ??
      `import { a } from "./src/a"\nconst PROVIDER = new URL("./provider.mjs", import.meta.url).href\nexport { a, PROVIDER }\n`,
  )
  writeFileSync(join(dir, "src", "a.ts"), `export const a = "a-bytes-v1"\n`)
  writeFileSync(join(dir, "src", "legacy.cjs"), `const p = require("../provider.mjs")\nmodule.exports = p\n`)
  writeFileSync(join(dir, "bin", "fixture-cli.mjs"), `#!/usr/bin/env node\nconsole.log("cli")\n`)
  writeFileSync(join(dir, "bin", "tool.mjs"), `console.log("tool")\n`)
  chmodSync(join(dir, "bin", "tool.mjs"), 0o700)
  writeFileSync(join(dir, "provider.mjs"), `export default "provider-asset"\n`)
  writeFileSync(join(dir, "bun.lock"), "fixture-lock-bytes-v1\n")
  if (opts.withConfig) {
    writeFileSync(join(dir, "opencode.json"), JSON.stringify(opts.withConfig(dir), null, 2))
  }
  return dir
}

function buildOk(dir: string) {
  const r = run(["build", "--checkout", dir], dir)
  expect(r.code).toBe(0)
  return out(r)
}

interface SpawnedBuild {
  code: number | null
  out: string
  err: string
}

function spawnBuild(dir: string, env: Record<string, string> = {}, timeoutMs = 5_000) {
  return new Promise<SpawnedBuild>((resolvePromise, reject) => {
    const p = spawn("node", [SCRIPT, "build", "--checkout", dir], {
      cwd: dir,
      env: { ...process.env, ...env },
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    })
    let out = ""
    let err = ""
    p.stdout.on("data", (d) => (out += d))
    p.stderr.on("data", (d) => (err += d))
    p.on("error", reject)
    p.on("close", (code) => resolvePromise({ code, out: out.trim(), err: err.trim() }))
  })
}

describe("local-build build", () => {
  test("development baseline alone changes snapshot identity and freshness; absence stays optional", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co")
      const config = join(dir, "opencode.json")
      const select = (digest: string) => writeFileSync(
        config,
        JSON.stringify({ plugins: [join(dir, ".local-builds", digest)] }),
      )
      const historical = buildOk(dir)
      select(historical.digest)
      expect(out(run(["check", "--checkout", dir], dir)).entries[0].status).toBe("fresh")
      const pkg = readFileSync(join(dir, "package.json"), "utf8")
      const lock = readFileSync(join(dir, "bun.lock"), "utf8")
      const rel = "scripts/development-baseline.json"
      mkdirSync(join(dir, "scripts"))
      writeFileSync(join(dir, rel), '{"fixtureBinary":"v1"}\n')
      chmodSync(join(dir, rel), 0o644)
      const added = run(["check", "--checkout", dir], dir)
      expect(added.code).toBe(1)
      expect(out(added).entries[0].drift).toContain(`added in source: ${rel}`)
      const first = buildOk(dir)
      expect(first.digest).not.toBe(historical.digest)
      select(first.digest)
      expect(run(["check", "--checkout", dir], dir).code).toBe(0)
      writeFileSync(join(dir, rel), '{"fixtureBinary":"v2"}\n')
      chmodSync(join(dir, rel), 0o644)
      const changed = run(["check", "--checkout", dir], dir)
      expect(changed.code).toBe(1)
      expect(out(changed).entries[0].status).toBe("stale")
      expect(out(changed).entries[0].drift).toContain(rel)
      const second = buildOk(dir)
      expect(second.status).toBe("created")
      expect(second.digest).not.toBe(first.digest)
      for (const [build, bytes, hash] of [
        [first, '{"fixtureBinary":"v1"}\n', "73a3a355269cfe97bebbf569f595302468f496f9993ee9ec9ebf8f89c5b1f42f"],
        [second, '{"fixtureBinary":"v2"}\n', "45489a510d0ebf28bcffeedae4581236128942ccc031b0ecef53e54e3702f75a"],
      ] as const) {
        const snap = join(dir, ".local-builds", build.digest)
        const manifest = JSON.parse(readFileSync(join(snap, "MANIFEST.json"), "utf8"))
        expect(manifest.files.filter((f: { path: string }) => f.path === rel)).toEqual([
          { path: rel, sha256: hash, mode: "644" },
        ])
        expect(readFileSync(join(snap, rel), "utf8")).toBe(bytes)
      }
      expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(pkg)
      expect(readFileSync(join(dir, "bun.lock"), "utf8")).toBe(lock)
      select(second.digest)
      const manifestPath = join(second.path, "MANIFEST.json")
      const before = [config, manifestPath, join(dir, rel)].map((p) => [readFileSync(p, "utf8"), statSync(p).mtimeMs])
      const builds = readdirSync(join(dir, ".local-builds"))
      expect(out(run(["check", "--checkout", dir], dir)).entries[0].status).toBe("fresh")
      expect([config, manifestPath, join(dir, rel)].map((p) => [readFileSync(p, "utf8"), statSync(p).mtimeMs])).toEqual(before)
      expect(readdirSync(join(dir, ".local-builds"))).toEqual(builds)
      expect(buildOk(dir).status).toBe("exists")
      rmSync(join(dir, rel))
      const removed = run(["check", "--checkout", dir], dir)
      expect(removed.code).toBe(1)
      expect(out(removed).entries[0].drift).toContain(`removed in source: ${rel}`)
      expect(buildOk(dir).digest).toBe(historical.digest)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test.each(["file-link", "parent-link", "parent-dangling-link", "parent-empty-link", "dangling-link", "directory", "declared-missing"])(
    "development baseline rejects %s before publication",
    (kind) => {
      const base = mkdtempSync(join(tmpdir(), "lb-"))
      try {
        const outside = join(base, "outside")
        mkdirSync(outside)
        writeFileSync(join(outside, "development-baseline.json"), "outside\n")
        const rel = "scripts/development-baseline.json"
        const dir = makeCheckout(base, "co", kind === "declared-missing"
          ? { files: ["index.ts", "src", "bin", "provider.mjs", rel] }
          : {})
        if (kind === "parent-link") symlinkSync(outside, join(dir, "scripts"))
        else if (kind === "parent-dangling-link") symlinkSync(join(base, "absent"), join(dir, "scripts"))
        else if (kind === "parent-empty-link") {
          const empty = join(base, "empty")
          mkdirSync(empty)
          symlinkSync(empty, join(dir, "scripts"))
        } else {
          mkdirSync(join(dir, "scripts"))
          if (kind === "file-link") symlinkSync(join(outside, "development-baseline.json"), join(dir, rel))
          if (kind === "dangling-link") symlinkSync(join(outside, "missing.json"), join(dir, rel))
          if (kind === "directory") mkdirSync(join(dir, rel))
        }
        const result = run(["build", "--checkout", dir], dir)
        expect(result.code).toBe(2)
        expect(result.err).toContain("blocked")
        expect(result.err).toContain(rel)
        expect(existsSync(join(dir, ".local-builds"))).toBe(false)
        expect(readFileSync(join(outside, "development-baseline.json"), "utf8")).toBe("outside\n")
      } finally {
        rmSync(base, { recursive: true, force: true })
      }
    }, LOCAL_BUILD_TIMEOUT_MS)

  test.each([
    { files: ["index.ts", "src", "bin", "provider.mjs", "!index.ts"], diagnostic: "declared exclusion removes a forced runtime entry: !index.ts -> index.ts" },
    { files: ["index.ts", "src", "bin", "provider.mjs", "!**/index.ts"], diagnostic: "declared exclusion removes a forced runtime entry: !**/index.ts -> index.ts" },
    { files: ["index.ts", "src", "bin", "provider.mjs", "!missing.ts"], diagnostic: "declared exclusion matches nothing: !missing.ts" },
    { files: ["index.ts", "src", "bin", "provider.mjs", "!**/missing.md"], diagnostic: "declared exclusion matches nothing: !**/missing.md" },
  ])("local-build files-negation: refuses $diagnostic", ({ files, diagnostic }) => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co", { files })
      const result = run(["build", "--checkout", dir], dir)
      expect(result.code).toBe(2)
      expect(result.err).toContain("blocked")
      expect(result.err).toContain(diagnostic)
      expect(existsSync(join(dir, ".local-builds"))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("local-build files-negation: !**/<basename> excludes nested docs and honors public-checkout zero-match exemption", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const files = ["index.ts", "src", "bin", "provider.mjs", "!**/AGENTS.md", "!**/GLOSSARY.md"]
      const privateDir = makeCheckout(base, "co-private", { files })
      writeFileSync(join(privateDir, ".publicignore"), "# format: public-source-manifest-v3\n")
      mkdirSync(join(privateDir, "src", "deep", "sub"), { recursive: true })
      writeFileSync(join(privateDir, "src", "AGENTS.md"), "# top src agents\n")
      writeFileSync(join(privateDir, "src", "deep", "sub", "AGENTS.md"), "# nested agents\n")
      writeFileSync(join(privateDir, "src", "deep", "sub", "GLOSSARY.md"), "# nested glossary\n")
      writeFileSync(join(privateDir, "src", "deep", "sub", "keep.ts"), "export const keep = 1\n")

      const built = buildOk(privateDir)
      const snap = join(privateDir, ".local-builds", built.digest)
      const manifest = JSON.parse(readFileSync(join(snap, "MANIFEST.json"), "utf8"))
      const paths = manifest.files.map((f: { path: string }) => f.path)
      expect(paths).toContain("src/deep/sub/keep.ts")
      expect(paths).not.toContain("src/AGENTS.md")
      expect(paths).not.toContain("src/deep/sub/AGENTS.md")
      expect(paths).not.toContain("src/deep/sub/GLOSSARY.md")
      expect(existsSync(join(snap, "src", "deep", "sub", "AGENTS.md"))).toBe(false)
      expect(existsSync(join(snap, "src", "deep", "sub", "GLOSSARY.md"))).toBe(false)

      // In a private checkout carrying .publicignore, zero-match !**/AGENTS.md refuses.
      const privateEmpty = makeCheckout(base, "co-private-empty", { files })
      writeFileSync(join(privateEmpty, ".publicignore"), "# format: public-source-manifest-v3\n")
      const privateEmptyRes = run(["build", "--checkout", privateEmpty], privateEmpty)
      expect(privateEmptyRes.code).toBe(2)
      expect(privateEmptyRes.err).toContain("declared exclusion matches nothing: !**/AGENTS.md")

      // In a public checkout (no root AGENTS.md or .publicignore), zero-match !**/AGENTS.md and !**/GLOSSARY.md pass.
      const publicDir = makeCheckout(base, "co-public", { files })
      const publicBuilt = buildOk(publicDir)
      expect(publicBuilt.status).toBe("created")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("build-digest-manifest: deterministic digest, idempotent exists, real snapshot payload, exact modes", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co")
      const b1 = buildOk(dir)
      expect(b1.status).toBe("created")
      expect(b1.digest).toMatch(/^[0-9a-f]{64}$/)
      const r2 = run(["build", "--checkout", dir], dir)
      expect(r2.code).toBe(0)
      expect(out(r2).status).toBe("exists")
      expect(out(r2).digest).toBe(b1.digest)

      const snap = join(dir, ".local-builds", b1.digest)
      expect(readFileSync(join(snap, "index.ts"), "utf8")).toBe(
        readFileSync(join(dir, "index.ts"), "utf8"),
      )
      expect(readFileSync(join(snap, "src", "a.ts"), "utf8")).toBe(`export const a = "a-bytes-v1"\n`)
      expect(lstatSync(join(snap, "node_modules")).isSymbolicLink()).toBe(true)
      expect(readlinkSync(join(snap, "node_modules"))).toBe(join("..", "..", "node_modules"))

      const manifest = JSON.parse(readFileSync(join(snap, "MANIFEST.json"), "utf8"))
      expect(manifest.schema).toBe(1)
      expect(manifest.generator).toContain("local-build.mjs")
      expect(manifest.digest).toBe(b1.digest)
      expect(manifest.dependencies.bunLock).toMatch(/^[0-9a-f]{64}$/)
      const paths = manifest.files.map((f: { path: string }) => f.path)
      expect(paths).toEqual([...paths].sort())
      for (const p of ["index.ts", "package.json", "src/a.ts", "bin/fixture-cli.mjs", "provider.mjs"]) {
        expect(paths).toContain(p)
      }
      const aEntry = manifest.files.find((f: { path: string }) => f.path === "src/a.ts")
      expect(aEntry.sha256).toBe("ee8e66c0329becc3a64426460d8fad743003028d48c796fcb997a047f7e14603")
      // Exact executable bits: 700 stays distinct from 755/644 through copy.
      const tool = manifest.files.find((f: { path: string }) => f.path === "bin/tool.mjs")
      expect(tool.mode).toBe("700")
      expect(statSync(join(snap, "bin", "tool.mjs")).mode & 0o777).toBe(0o700)
      expect(manifest.external.node_modules.mutable).toBe(true)
      expect(manifest.external.node_modules.kind).toBe("symlink")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("blocked on missing, escaping, symlinked, or build-root-capturing declared inputs", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const missing = makeCheckout(base, "co-missing", { files: ["index.ts", "src", "absent.txt"] })
      const r1 = run(["build", "--checkout", missing], missing)
      expect(r1.code).toBe(2)
      expect(r1.err + r1.out).toContain("absent.txt")

      const escape = makeCheckout(base, "co-escape", { files: ["index.ts", "../outside.txt"] })
      writeFileSync(join(base, "outside.txt"), "secret\n")
      const r2 = run(["build", "--checkout", escape], escape)
      expect(r2.code).toBe(2)

      const sym = makeCheckout(base, "co-sym", { files: ["index.ts", "linked.txt"] })
      symlinkSync(join(base, "outside.txt"), join(sym, "linked.txt"))
      const r3 = run(["build", "--checkout", sym], sym)
      expect(r3.code).toBe(2)

      // Declared "." recursively captures the build root: rejected.
      const dot = makeCheckout(base, "co-dot", { files: ["."] })
      const r4 = run(["build", "--checkout", dot], dot)
      expect(r4.code).toBe(2)
      expect(r4.err + r4.out).toMatch(/build root|\./)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("completeness: dynamic provider asset must be a declared input", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const ok = makeCheckout(base, "co-ok")
      expect(run(["build", "--checkout", ok], ok).code).toBe(0)

      const bad = makeCheckout(base, "co-bad", { files: ["index.ts", "src", "bin"] })
      const r = run(["build", "--checkout", bad], bad)
      expect(r.code).toBe(2)
      expect(r.err + r.out).toContain("provider.mjs")

      const broken = makeCheckout(base, "co-broken", {
        files: ["index.ts", "bin", "provider.mjs"],
        indexBody: `import { a } from "./src/nonexistent"\nexport { a }\n`,
      })
      const r2 = run(["build", "--checkout", broken], broken)
      expect(r2.code).toBe(2)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("build-unowned-refused: unowned collision and empty foreign dir both block without overwrite/adopt", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co")
      const b1 = buildOk(dir)
      const snap = join(dir, ".local-builds", b1.digest)

      // Empty foreign dir at the digest: never silently replaced.
      rmSync(snap, { recursive: true })
      mkdirSync(snap)
      const rEmpty = run(["build", "--checkout", dir], dir)
      expect(rEmpty.code).toBe(2)
      expect(rEmpty.err + rEmpty.out).toContain("unowned")
      expect(readdirSync(snap)).toEqual([])

      // Foreign populated dir: contents untouched.
      writeFileSync(join(snap, "foreign.txt"), "foreign\n")
      const r2 = run(["build", "--checkout", dir], dir)
      expect(r2.code).toBe(2)
      expect(readFileSync(join(snap, "foreign.txt"), "utf8")).toBe("foreign\n")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("extra payload file blocks exists and fails check; owned staging dir reconciles", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co", {
        withConfig: (d) => ({ plugins: [join(d, ".local-builds", "PLACEHOLDER")], references: {} }),
      })
      const b = buildOk(dir)
      const snap = join(dir, ".local-builds", b.digest)
      const configPath = join(dir, "opencode.json")
      writeFileSync(configPath, readFileSync(configPath, "utf8").replace("PLACEHOLDER", b.digest))

      // Exact-set violation: extra file must break both check and exists.
      writeFileSync(join(snap, "extra.txt"), "surplus\n")
      const stale = run(["check", "--checkout", dir], dir)
      expect(stale.code).toBe(1)
      expect(JSON.stringify(out(stale))).toContain("extra.txt")
      const r2 = run(["build", "--checkout", dir], dir)
      expect(r2.code).toBe(2)

      // Real node_modules dir in place of the recorded symlink: not fresh.
      rmSync(join(snap, "extra.txt"))
      rmSync(join(snap, "node_modules"))
      mkdirSync(join(snap, "node_modules"))
      const stale2 = run(["check", "--checkout", dir], dir)
      expect(stale2.code).toBe(1)
      expect(out(stale2).entries[0].status).toBe("stale")

      // Incomplete owned staging (marker, no manifest): honest blocked, dir kept.
      rmSync(join(snap, "node_modules"), { recursive: true })
      rmSync(join(snap, "MANIFEST.json"))
      writeFileSync(join(snap, ".local-build-staging"), JSON.stringify({ generator: "local-build.mjs/1" }))
      const r3 = run(["build", "--checkout", dir], dir)
      expect(r3.code).toBe(2)
      expect(r3.err + r3.out).toMatch(/incomplete|staging/i)
      expect(existsSync(snap)).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("concurrent builds of identical inputs converge on one verified digest", async () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co")
      const results = await Promise.all([spawnBuild(dir), spawnBuild(dir)])
      for (const r of results) expect(r.code, r.err).toBe(0)
      const digests = results.map((r) => JSON.parse(r.out).digest)
      expect(digests[0]).toBe(digests[1])
      const statuses = results.map((r) => JSON.parse(r.out).status).sort()
      expect(statuses).toEqual(["created", "exists"])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("a failing concurrent build reports the losing child's captured stderr", async () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co")
      const broken = makeCheckout(base, "co-broken", { files: ["index.ts", "absent.txt"] })
      const [good, failed] = await Promise.all([spawnBuild(dir), spawnBuild(broken)])
      expect(good.code, good.err).toBe(0)
      expect(failed.code, failed.err).toBe(2)
      expect(failed.err).toContain("blocked")
      expect(failed.err).toContain("absent.txt")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("concurrent builds converge while the reserved stage is still progressing", async () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co", {
        files: ["index.ts", "src", "bin", "provider.mjs", "bulk"],
      })
      const bulk = join(dir, "bulk")
      mkdirSync(bulk)
      for (let i = 0; i < 200; i++) {
        writeFileSync(join(bulk, `bulk-${String(i).padStart(4, "0")}.txt`), `bulk-bytes-${i}\n`)
      }
      const started = Date.now()
      const results = await Promise.all([
        spawnBuild(dir, { LOCAL_BUILD_STAGE_DELAY_MS: "20" }, 12_000),
        spawnBuild(dir, { LOCAL_BUILD_STAGE_DELAY_MS: "20" }, 12_000),
      ])
      const elapsed = Date.now() - started
      expect(elapsed).toBeGreaterThan(3_000)
      for (const r of results) expect(r.code, r.err).toBe(0)
      const digests = results.map((r) => JSON.parse(r.out).digest)
      expect(digests[0]).toBe(digests[1])
      const statuses = results.map((r) => JSON.parse(r.out).status).sort()
      expect(statuses).toEqual(["created", "exists"])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("checkout path containing spaces works", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co with spaces")
      expect(out(run(["build", "--checkout", dir], dir)).status).toBe("created")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)
})

describe("local-build check", () => {
  function builtCheckout(base: string) {
    const dir = makeCheckout(base, "co", {
      withConfig: (d) => ({
        plugins: [join(d, ".local-builds", "PLACEHOLDER")],
        references: { "keep-me": { path: "./docs", description: "preserve" } },
      }),
    })
    const b = buildOk(dir)
    const configPath = join(dir, "opencode.json")
    writeFileSync(configPath, readFileSync(configPath, "utf8").replace("PLACEHOLDER", b.digest))
    return { dir, configPath, digest: b.digest }
  }

  test("fresh; stale names drifted file; exact mode flip; lock-only drift named", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const { dir, configPath } = builtCheckout(base)
      const fresh = run(["check", "--checkout", dir], dir)
      expect(fresh.code).toBe(0)
      expect(out(fresh).entries[0].status).toBe("fresh")

      writeFileSync(join(dir, "src", "a.ts"), `export const a = "a-bytes-v2-CHANGED"\n`)
      const stale = run(["check", "--checkout", dir], dir)
      expect(stale.code).toBe(1)
      const entry = out(stale).entries[0]
      expect(entry.status).toBe("stale")
      expect(JSON.stringify(entry)).toContain("src/a.ts")

      writeFileSync(join(dir, "src", "a.ts"), `export const a = "a-bytes-v1"\n`)
      chmodSync(join(dir, "bin", "fixture-cli.mjs"), 0o755)
      const modeStale = run(["check", "--checkout", dir], dir)
      expect(modeStale.code).toBe(1)
      expect(JSON.stringify(out(modeStale))).toContain("bin/fixture-cli.mjs")
      expect(out(modeStale).references["keep-me"].path).toBe("./docs")

      // Lock-only drift: files identical, bun.lock changed -> named, not empty.
      chmodSync(join(dir, "bin", "fixture-cli.mjs"), 0o644)
      writeFileSync(join(dir, "bun.lock"), "fixture-lock-bytes-v2\n")
      const lockStale = run(["check", "--checkout", dir], dir)
      expect(lockStale.code).toBe(1)
      expect(JSON.stringify(out(lockStale))).toContain("bun.lock")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("tampered or unsafe MANIFEST never attests fresh; digest recomputed", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const { dir } = builtCheckout(base)
      const snap = join(dir, ".local-builds", out(run(["list", "--checkout", dir], dir)).builds[0].name)
      const manifestPath = join(snap, "MANIFEST.json")
      const good = JSON.parse(readFileSync(manifestPath, "utf8"))

      // Traversal path inside manifest.files: error, never a payload read outside.
      const evil = { ...good, files: [{ path: "../outside.txt", sha256: "0".repeat(64), mode: "644" }] }
      writeFileSync(manifestPath, JSON.stringify(evil, null, 2))
      const r1 = run(["check", "--checkout", dir], dir)
      expect(r1.code).toBe(1)
      expect(out(r1).entries[0].status).toBe("error")

      // Stored digest/lock tampering caught by recomputation.
      const tampered = { ...good, dependencies: { bunLock: "1".repeat(64) } }
      writeFileSync(manifestPath, JSON.stringify(tampered, null, 2))
      const r2 = run(["check", "--checkout", dir], dir)
      expect(r2.code).toBe(1)
      expect(out(r2).entries[0].status).toBe("error")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("dependency alias identity: symlinked install dir stays fresh; retarget, dangling and vanished target refuse", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co", {
        withConfig: (d) => ({ plugins: [join(d, ".local-builds", "PLACEHOLDER")], references: {} }),
      })
      const install = join(base, "install", "node_modules")
      mkdirSync(join(install, "dep"), { recursive: true })
      writeFileSync(join(install, "dep", "package.json"), '{"name":"dep"}\n')
      rmSync(join(dir, "node_modules"), { recursive: true })
      symlinkSync(install, join(dir, "node_modules"))
      const built = buildOk(dir)
      writeFileSync(
        join(dir, "opencode.json"),
        readFileSync(join(dir, "opencode.json"), "utf8").replace("PLACEHOLDER", built.digest),
      )

      const fresh = run(["check", "--checkout", dir], dir)
      expect(fresh.code, fresh.out + fresh.err).toBe(0)
      expect(out(fresh).entries[0].status).toBe("fresh")

      const other = join(base, "other", "node_modules")
      mkdirSync(other, { recursive: true })
      rmSync(join(dir, "node_modules"))
      symlinkSync(other, join(dir, "node_modules"))
      const retargeted = run(["check", "--checkout", dir], dir)
      expect(retargeted.code, retargeted.out + retargeted.err).toBe(1)
      expect(out(retargeted).entries[0].status).toBe("stale")
      expect(JSON.stringify(out(retargeted))).toContain("node_modules: symlink target mismatch")

      rmSync(join(dir, "node_modules"))
      symlinkSync(join(base, "absent-install", "node_modules"), join(dir, "node_modules"))
      const dangling = run(["check", "--checkout", dir], dir)
      expect(dangling.code, dangling.out + dangling.err).toBe(1)
      expect(out(dangling).entries[0].status).toBe("stale")
      expect(JSON.stringify(out(dangling))).toContain("node_modules: symlink target mismatch")

      const snap = join(dir, ".local-builds", built.digest)
      const recorded = realpathSync(install)
      rmSync(join(snap, "node_modules"))
      symlinkSync(recorded, join(snap, "node_modules"))
      expect(readlinkSync(join(snap, "node_modules"))).toBe(recorded)
      expect(realpathSync(join(snap, "node_modules"))).toBe(recorded)
      const direct = run(["check", "--checkout", dir], dir)
      expect(direct.code, direct.out + direct.err).toBe(0)
      expect(out(direct).entries[0].status).toBe("fresh")

      rmSync(join(base, "install"), { recursive: true })
      const vanished = run(["check", "--checkout", dir], dir)
      expect(vanished.code, vanished.out + vanished.err).toBe(1)
      expect(out(vanished).entries[0].status).toBe("stale")
      expect(JSON.stringify(out(vanished))).toContain("node_modules: symlink target mismatch")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("entry normalization: object form, file URL, invalid types, alias resolution", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const { dir, digest } = builtCheckout(base)
      const snap = join(dir, ".local-builds", digest)

      // Object-form {package, options} selects the same candidate.
      writeFileSync(
        join(dir, "opencode.json"),
        JSON.stringify({ plugins: [{ package: snap, options: {} }], references: {} }),
      )
      const obj = run(["check", "--checkout", dir], dir)
      expect(obj.code).toBe(0)
      expect(out(obj).entries[0].status).toBe("fresh")

      // file: URL to the checkout selects source.
      writeFileSync(
        join(dir, "opencode.json"),
        JSON.stringify({ plugins: [pathToFileURL(dir).href], references: {} }),
      )
      const fileUrl = run(["check", "--checkout", dir], dir)
      expect(fileUrl.code).toBe(0)
      expect(out(fileUrl).entries[0].status).toBe("source")

      // Symlink alias to the snapshot dir still classifies as our candidate.
      const alias = join(base, "alias-to-snap")
      symlinkSync(snap, alias)
      writeFileSync(
        join(dir, "opencode.json"),
        JSON.stringify({ plugins: [alias], references: {} }),
      )
      const aliased = run(["check", "--checkout", dir], dir)
      expect(aliased.code).toBe(0)
      expect(["fresh", "stale"]).toContain(out(aliased).entries[0].status)

      // Invalid-typed entries are errors, never silently filtered to clean.
      writeFileSync(
        join(dir, "opencode.json"),
        JSON.stringify({ plugins: [{ options: {} }, dir], references: {} }),
      )
      const bad = run(["check", "--checkout", dir], dir)
      expect(bad.code).toBe(1)
      expect(out(bad).entries[0].status).toBe("error")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("zero or multiple selected candidates fail with a clear count", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co", {
        withConfig: () => ({ plugins: ["some-npm-plugin", "npm:other"], references: {} }),
      })
      const zero = run(["check", "--checkout", dir], dir)
      expect(zero.code).toBe(1)
      expect(JSON.stringify(out(zero))).toMatch(/no candidate|candidate.*0|count/i)

      writeFileSync(
        join(dir, "opencode.json"),
        JSON.stringify({ plugins: [dir, dir], references: {} }),
      )
      const multi = run(["check", "--checkout", dir], dir)
      expect(multi.code).toBe(1)
      expect(JSON.stringify(out(multi))).toMatch(/candidate|multiple|count/i)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("source selection reports source exit 0; unmanaged snapshot never fresh", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co", {
        withConfig: (d) => ({ plugins: [d], references: {} }),
      })
      const src = run(["check", "--checkout", dir], dir)
      expect(src.code).toBe(0)
      expect(out(src).entries[0].status).toBe("source")

      const foreign = join(dir, ".local-builds", "f".repeat(64))
      mkdirSync(foreign, { recursive: true })
      writeFileSync(join(foreign, "index.ts"), "foreign payload\n")
      writeFileSync(join(dir, "opencode.json"), JSON.stringify({ plugins: [foreign], references: {} }))
      const un = run(["check", "--checkout", dir], dir)
      expect(un.code).toBe(1)
      expect(out(un).entries[0].status).toBe("unmanaged")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("home-relative plugin specs do not count as direct snapshot selections", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const checkout = makeCheckout(base, "~")
      const { digest } = buildOk(checkout)
      const homeRelative = `~/.local-builds/${digest}`
      const snapshot = join(checkout, ".local-builds", digest)
      const configPath = join(base, "opencode.json")
      const check = (plugins: unknown[]) => {
        writeFileSync(configPath, JSON.stringify({ plugins }))
        return run(["check", "--checkout", checkout, "--config", configPath], base)
      }

      for (const spec of ["~", homeRelative, "~/missing-snapshot"]) {
        const result = check([spec])
        expect(result.code).toBe(1)
        expect(out(result)).toMatchObject({
          status: "drift",
          candidates: 0,
          entries: [{ plugin: spec, status: "unsupported", detail: expect.stringContaining("absolute path") }],
        })
      }

      const homeEntry = { package: homeRelative, options: {} }
      for (const direct of [snapshot, `./${homeRelative}`, pathToFileURL(snapshot).href]) {
        const result = check([direct, homeEntry, "some-npm-plugin"])
        expect(result.code).toBe(0)
        expect(out(result)).toMatchObject({
          status: "clean",
          candidates: 1,
          entries: [
            { plugin: direct, status: "fresh" },
            { plugin: homeEntry, status: "unsupported" },
            { plugin: "some-npm-plugin", status: "unrelated" },
          ],
        })
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("bare dot-prefixed plugin specs do not count as direct snapshot selections (opencode localSource parity)", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const checkout = makeCheckout(base, "co")
      const { digest } = buildOk(checkout)
      const configPath = join(checkout, "opencode.json")
      const check = (plugins: unknown[]) => {
        writeFileSync(configPath, JSON.stringify({ plugins }))
        return run(["check", "--checkout", checkout, "--config", configPath], checkout)
      }

      const bareDot = `.local-builds/${digest}`
      const bareResult = check([bareDot])
      expect(bareResult.code).toBe(1)
      expect(out(bareResult)).toMatchObject({
        status: "drift",
        candidates: 0,
        entries: [{ plugin: bareDot, status: "unrelated" }],
      })

      const explicitRel = `./.local-builds/${digest}`
      const explicitResult = check([explicitRel, bareDot])
      expect(explicitResult.code).toBe(0)
      expect(out(explicitResult)).toMatchObject({
        status: "clean",
        candidates: 1,
        entries: [
          { plugin: explicitRel, status: "fresh" },
          { plugin: bareDot, status: "unrelated" },
        ],
      })

      const bareDotSource = check(["."])
      expect(bareDotSource.code).toBe(1)
      expect(out(bareDotSource)).toMatchObject({
        status: "drift",
        candidates: 0,
        entries: [{ plugin: ".", status: "unrelated" }],
      })

      const explicitDotSource = check(["./"])
      expect(explicitDotSource.code).toBe(0)
      expect(out(explicitDotSource)).toMatchObject({
        status: "clean",
        candidates: 1,
        entries: [{ plugin: "./", status: "source" }],
      })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("local-build-check: check is read-only, creates nothing, mutates nothing", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co", {
        withConfig: (d) => ({ plugins: [d], references: {} }),
      })
      const before = readdirSync(dir).sort()
      expect(run(["check", "--checkout", dir], dir).code).toBe(0)
      expect(readdirSync(dir).sort()).toEqual(before)
      expect(existsSync(join(dir, ".local-builds"))).toBe(false)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)
})

describe("local-build list", () => {
  test("prints sorted source paths and reports unowned foreign build dirs", () => {
    const base = mkdtempSync(join(tmpdir(), "lb-"))
    try {
      const dir = makeCheckout(base, "co")
      mkdirSync(join(dir, ".local-builds", "e".repeat(64)), { recursive: true })
      const r = run(["list", "--checkout", dir], dir)
      expect(r.code).toBe(0)
      const l = out(r)
      expect(l.sources).toEqual([...l.sources].sort())
      expect(l.sources).toContain("src/a.ts")
      expect(l.builds[0].status).toBe("unowned")
      expect(l.builds[0].name).toBe("e".repeat(64))
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, LOCAL_BUILD_TIMEOUT_MS)
})
