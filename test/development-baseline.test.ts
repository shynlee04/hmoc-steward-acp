import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import ts from "typescript"
import { developmentBaselineSchema } from "../scripts/check-baseline"
import { BASELINE_TIMEOUT_MS } from "./support/timeouts"

const cli = resolve("scripts/check-baseline.ts")
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mh28-baseline-"))
  roots.push(root)
  const input: unknown = JSON.parse(readFileSync("scripts/development-baseline.json", "utf8"))
  const manifest = developmentBaselineSchema.parse(input)
  mkdirSync(join(root, "scripts"), { recursive: true })
  const dependencies: Record<string, string> = manifest.dependencies
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies }))
  writeFileSync(join(root, "bun.lock"), JSON.stringify({
    workspaces: { "": { dependencies } }, packages:
      Object.fromEntries(Object.entries(dependencies).map(([name, version]) => [name, [`${name}@${version}`, "", {}]]))
  }, null, 2))
  for (const [name, version] of Object.entries(dependencies)) {
    const dir = join(root, "node_modules", name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }))
  }
  const versionFor = (dep: string) => dep === "bun" ? manifest.runtime.bun : dependencies[dep]
  for (const bundle of manifest.bundles) {
    const dir = join(root, ".agents/skills", `stack-${bundle.name}`)
    mkdirSync(dir, { recursive: true })
    const version = versionFor(bundle.versionFrom)
    const axes = Object.entries(bundle.axes).map(([axis, dep]) => `\`${axis}:${versionFor(dep)}\``).join(" ")
    writeFileSync(join(dir, "SKILL.md"), `**Pin:** \`stack:${bundle.stack}\` \`version:${version}\` ${axes}\n`)
  }
  const freshness = join(root, ".agents/skills/stack-synthesis/scripts")
  mkdirSync(freshness, { recursive: true })
  const realFreshness = resolve(".agents/skills/stack-synthesis/scripts/stack-freshness.sh")
  writeFileSync(
    join(freshness, "stack-freshness.sh"),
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
  const binary = (name: string, body: string) => {
    const path = join(root, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }
  const host = binary("host", `echo '${manifest.artifacts.opencode.versionOutput}'`)
  const tsgo = binary("tsgo", "echo 'Version 7.0.0-dev.20260707.2'")
  const agy = binary("agy", `echo ${manifest.artifacts.agy.versionOutput}`)
  const devin = binary("devin", `echo '${manifest.artifacts.devin.versionOutput}'`)
  const acp = binary("acp", "exit 99")
  const helper = binary("localharness_external", "exit 98")
  mkdirSync(join(root, "src"))
  writeFileSync(join(root, "src/harness-antigravity.ts"), 'export const ANTIGRAVITY_REGISTRY = { version: "1.4.3" } as const\n')
  for (const name of ["opencode", "agy", "devin"] as const) {
    const path = { opencode: host, agy, devin }[name]
    manifest.artifacts[name].sha256 = createHash("sha256").update(readFileSync(path)).digest("hex")
    manifest.artifacts[name].platform = `${process.platform}-${process.arch}`
    manifest.artifacts[name].realpath = realpathSync(path)
  }
  manifest.selectedAcp.sha256 = createHash("sha256").update(readFileSync(acp)).digest("hex")
  manifest.selectedAcp.realpath = realpathSync(acp)
  manifest.selectedAcp.platform = `${process.platform}-${process.arch}`
  manifest.selectedAcp.companions = [{ name: "localharness_external", realpath: realpathSync(helper), sha256: createHash("sha256").update(readFileSync(helper)).digest("hex") }]
  writeFileSync(join(root, "scripts/development-baseline.json"), JSON.stringify(manifest))
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies, peerDependencies: manifest.peerDeclarations, overrides: manifest.overrides }))
  const evidence = join(root, manifest.selectedAcp.evidence)
  mkdirSync(resolve(evidence, ".."), { recursive: true })
  writeFileSync(evidence, JSON.stringify({ artifactLine: manifest.selectedAcp.line, version: manifest.selectedAcp.version, platform: manifest.selectedAcp.platform, registryCommit: manifest.selectedAcp.registryCommit, archive: { sha256: manifest.selectedAcp.archiveSha256 }, members: [{ name: "agy_acp_server.par", realpath: manifest.selectedAcp.realpath, sha256: manifest.selectedAcp.sha256 }, ...manifest.selectedAcp.companions] }))
  function run(extra: string[] = []) {
    const result = Bun.spawnSync([process.execPath, cli, "--root", root, "--host", host, "--tsgo", tsgo, "--agy", agy, "--devin", devin, "--acp", acp, "--json", ...extra], {
      env: { ...process.env, BUN_ENV: "test" }, stdout: "pipe", stderr: "pipe", timeout: 15000,
    })
    return { exit: result.exitCode, text: result.stdout.toString(), error: result.stderr.toString() }
  }
  const save = () => writeFileSync(join(root, "scripts/development-baseline.json"), JSON.stringify(manifest))
  return { root, host, tsgo, agy, devin, acp, helper, binary, run, manifest, save }
}

test("CLI rejects stale installed SDK even when the selected host matches the manifest", () => {
  const f = fixture()
  writeFileSync(join(f.root, "node_modules/@opencode/plugin/package.json"), JSON.stringify({ name: "@opencode/plugin", version: "2.1.1" }))
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain(`@opencode/plugin installed: expected ${f.manifest.dependencies["@opencode/plugin"]}, observed 2.1.1`)
  expect(result.text).toContain("bun install --frozen-lockfile")
}, BASELINE_TIMEOUT_MS)

test("CLI --deps-root reads installed packages and the default tsgo from an alternate tree while --root keeps lock and bundle authority", () => {
  const f = fixture()
  const deps = mkdtempSync(join(tmpdir(), "mh28-deps-root-"))
  roots.push(deps)
  cpSync(join(f.root, "node_modules"), join(deps, "node_modules"), { recursive: true })
  mkdirSync(join(deps, "node_modules/.bin"), { recursive: true })
  const depsTsgo = join(deps, "node_modules/.bin/tsgo")
  writeFileSync(depsTsgo, `#!/bin/sh\necho 'Version ${f.manifest.runtime.tsgo}'\n`)
  chmodSync(depsTsgo, 0o755)
  writeFileSync(join(f.root, "node_modules/@opencode/plugin/package.json"), JSON.stringify({ name: "@opencode/plugin", version: "2.1.1" }))
  const run = (extra: string[] = []) => {
    const result = Bun.spawnSync([process.execPath, cli, "--root", f.root, "--host", f.host, "--agy", f.agy, "--devin", f.devin, "--acp", f.acp, "--json", ...extra], {
      env: { ...process.env, BUN_ENV: "test" }, stdout: "pipe", stderr: "pipe", timeout: 15000,
    })
    return { exit: result.exitCode, text: result.stdout.toString(), error: result.stderr.toString() }
  }

  const stale = run()
  expect(stale.exit).toBe(1)
  expect(stale.text).toContain(`@opencode/plugin installed: expected ${f.manifest.dependencies["@opencode/plugin"]}, observed 2.1.1`)

  const split = run(["--deps-root", deps])
  expect(split.error).toBe("")
  expect(split.exit).toBe(0)
  expect(split.text).toContain('"status": "aligned"')
  expect(split.text).toContain(`@opencode/plugin installed: expected ${f.manifest.dependencies["@opencode/plugin"]}, observed ${f.manifest.dependencies["@opencode/plugin"]}`)
  expect(split.text).toContain(`tsgo runtime: expected Version ${f.manifest.runtime.tsgo}, observed Version ${f.manifest.runtime.tsgo}`)

  const zod = join(f.root, ".agents/skills/stack-zod/SKILL.md")
  const currentZod = readFileSync(zod, "utf8")
  writeFileSync(zod, "**Pin:** `stack:zod` `version:4.5.4`\n")
  const staleBundle = run(["--deps-root", deps])
  expect(staleBundle.exit).toBe(1)
  expect(staleBundle.text).toContain("stack-zod freshness: expected CURRENT, observed STALE")
  writeFileSync(zod, currentZod)

  const lock = join(f.root, "bun.lock")
  writeFileSync(lock, readFileSync(lock, "utf8").replace("effect@4.1.0", "effect@4.0.0-rc.112"))
  const staleLock = run(["--deps-root", deps])
  expect(staleLock.exit).toBe(1)
  expect(staleLock.text).toContain("effect locked: expected 4.1.0, observed 4.0.0-rc.112")
}, BASELINE_TIMEOUT_MS)

test("CLI accepts Bun JSONC trailing commas but rejects malformed lock syntax", () => {
  const f = fixture(), path = join(f.root, "bun.lock")
  const body = readFileSync(path, "utf8")
  writeFileSync(path, body.replace(/\n}$/, ",\n}"))
  expect(f.run().exit).toBe(0)
  writeFileSync(path, '{"workspaces": broken,}')
  expect(f.run().exit).toBe(1)
}, BASELINE_TIMEOUT_MS)

test("CLI rejects peer-floor and nested override drift against the approved manifest", () => {
  const f = fixture(), path = join(f.root, "package.json")
  const pkg = JSON.parse(readFileSync(path, "utf8"))
  pkg.peerDependencies["@opentui/core"] = ">=0.5.14"
  pkg.overrides["@opencode/theme"]["@opentui/core"] = "0.5.14"
  writeFileSync(path, JSON.stringify(pkg))
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain(`@opentui/core peer declaration: expected ${f.manifest.peerDeclarations["@opentui/core"]}, observed >=0.5.14`)
  expect(result.text).toContain("@opencode/theme/@opentui/core override")
}, BASELINE_TIMEOUT_MS)

test("approved dependency tuple is literal: OpenCode 2.4.6, OpenTUI 0.9.13, Bun 1.4.5, and unchanged peer floors", () => {
  const manifest = developmentBaselineSchema.parse(JSON.parse(readFileSync("scripts/development-baseline.json", "utf8")))
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
  }
  expect(manifest.runtime.bun).toBe("1.4.5")
  expect(manifest.dependencies["@opencode/plugin"]).toBe("2.4.6")
  expect(manifest.dependencies["@opentui/core"]).toBe("0.9.13")
  expect(manifest.peerDeclarations["@opencode/plugin"]).toBe(">=2.1.4 <3")
  expect(manifest.peerDeclarations["@opentui/core"]).toBe(">=0.8.4")
  expect(pkg.dependencies?.["@opencode/plugin"] ?? pkg.devDependencies?.["@opencode/plugin"]).toBe("2.4.6")
  expect(pkg.peerDependencies?.["@opencode/plugin"]).toBe(">=2.1.4 <3")
  expect(pkg.peerDependencies?.["@opentui/core"]).toBe(">=0.8.4")
}, BASELINE_TIMEOUT_MS)

test("CLI rejects an unapproved plugin version and peer floors against the literal approved tuple", () => {
  const f = fixture()
  writeFileSync(join(f.root, "node_modules/@opencode/plugin/package.json"), JSON.stringify({ name: "@opencode/plugin", version: "2.1.4" }))
  const path = join(f.root, "package.json")
  const pkg = JSON.parse(readFileSync(path, "utf8"))
  pkg.peerDependencies["@opencode/plugin"] = ">=2.1.4"
  pkg.peerDependencies["@opentui/core"] = ">=0.5.14"
  writeFileSync(path, JSON.stringify(pkg))
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("@opencode/plugin installed: expected 2.4.6, observed 2.1.4")
  expect(result.text).toContain("@opencode/plugin peer declaration: expected >=2.1.4 <3, observed >=2.1.4")
  expect(result.text).toContain("@opentui/core peer declaration: expected >=0.8.4, observed >=0.5.14")
}, BASELINE_TIMEOUT_MS)

test("CLI rejects an explicitly missing source and a missing or misbound required evidence pointer", () => {
  const f = fixture()
  expect(f.run(["--source", join(f.root, "missing")]).exit).toBe(1)
  const evidence = join(f.root, f.manifest.selectedAcp.evidence)
  writeFileSync(evidence, JSON.stringify({ artifactLine: "antigravity-cli" }))
  expect(f.run().exit).toBe(1)
  rmSync(evidence)
  expect(f.run().exit).toBe(1)
}, BASELINE_TIMEOUT_MS)

test("CLI selected source must have HEAD at the approved tag, not merely contain that tag", () => {
  const f = fixture(), source = join(f.root, "source")
  const output = (args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" })
    if (result.exitCode !== 0) throw Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  output(["init", source])
  const head = output(["rev-parse", "HEAD"]), parent = output(["rev-parse", "HEAD^"])
  const objects = resolve(output(["rev-parse", "--git-path", "objects"]))
  writeFileSync(join(source, ".git/objects/info/alternates"), objects + "\n")
  writeFileSync(join(source, ".git/HEAD"), parent + "\n")
  writeFileSync(join(source, ".git/refs/tags", f.manifest.host.source.tag), head + "\n")
  f.manifest.host.source.commit = head; f.save()
  const result = f.run(["--source", source])
  expect(result.exit).toBe(1)
  expect(result.text).toContain("differs from selected tag")
  writeFileSync(join(source, ".git/HEAD"), head + "\n")
  expect(f.run(["--source", source]).exit).toBe(0)
}, BASELINE_TIMEOUT_MS)

test("aligned CLI reports actual identities, distinct compiler/runtime axes and honest optional unknowns without writing", () => {
  const f = fixture()
  const before = readFileSync(join(f.root, "scripts/development-baseline.json"), "utf8")
  const result = f.run()
  expect(result.error).toBe("")
  expect(result.exit).toBe(0)
  expect(result.text).toContain('"status": "aligned"')
  expect(result.text).toContain(f.host)
  expect(result.text).toContain("Bun runtime: expected 1.4.5, observed 1.4.5")
  expect(result.text).toContain("tsgo runtime: expected Version 7.0.0-dev.20260707.2, observed Version 7.0.0-dev.20260707.2")
  expect(result.text).toContain("optional source mirror not selected")
  expect(result.text).toContain("Foreign source verification: unknown")
  expect(result.text).toContain("recorded version 1.4.3; version not executed/observed")
  expect(result.text).toContain("UNKNOWN-ECOSYSTEM")
  expect(readFileSync(join(f.root, "scripts/development-baseline.json"), "utf8")).toBe(before)
}, BASELINE_TIMEOUT_MS)

test("manifest/package declaration/lock resolution drift cannot borrow installed-package proof", () => {
  const f = fixture()
  const dependencies = { ...f.manifest.dependencies, effect: "4.0.0-rc.112" }
  writeFileSync(join(f.root, "package.json"), JSON.stringify({ dependencies }))
  writeFileSync(join(f.root, "bun.lock"), JSON.stringify({ workspaces: { "": { dependencies: f.manifest.dependencies } }, packages: {} }))
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("effect declared: expected 4.1.0, observed 4.0.0-rc.112")
  expect(result.text).toContain("effect locked: unknown")
}, BASELINE_TIMEOUT_MS)

test("resolved lock version mismatch is rejected even with aligned declarations", () => {
  const f = fixture()
  const path = join(f.root, "bun.lock")
  writeFileSync(path, readFileSync(path, "utf8").replace("effect@4.1.0", "effect@4.0.0-rc.112"))
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("effect locked: expected 4.1.0, observed 4.0.0-rc.112")
}, BASELINE_TIMEOUT_MS)

test("same-version executable byte change invalidates identity", () => {
  const f = fixture()
  writeFileSync(f.host, `#!/bin/sh\n# changed bytes\necho '${f.manifest.artifacts.opencode.versionOutput}'\n`)
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("opencode sha256: expected")
  expect(result.text).toContain("invalidate prior evidence")
}, BASELINE_TIMEOUT_MS)

test("selected symlink resolves to the pinned realpath; same bytes at another realpath fail", () => {
  const f = fixture()
  const link = join(f.root, "host-link")
  symlinkSync(f.host, link)
  expect(f.run(["--source", join(f.root, "missing-source")]).text).toContain("Source mirror: unknown")
  // Replace the default host selector in a separate public invocation.
  const run = (host: string) => Bun.spawnSync([process.execPath, cli, "--root", f.root, "--host", host, "--tsgo", f.tsgo, "--agy", f.agy, "--devin", f.devin, "--acp", f.acp, "--json"], { stdout: "pipe", stderr: "pipe", timeout: 15000 })
  expect(run(link).exitCode).toBe(0)
  const copy = f.binary("host-copy", `echo '${f.manifest.artifacts.opencode.versionOutput}'`)
  const moved = run(copy)
  expect(moved.exitCode).toBe(1)
  expect(moved.stdout.toString()).toContain("opencode realpath: expected")
}, BASELINE_TIMEOUT_MS)

test("missing executable and selected ACP are actionable unknowns, not an agy fallback", () => {
  const f = fixture()
  rmSync(f.devin)
  rmSync(f.acp)
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("devin version: unknown")
  expect(result.text).toContain("antigravity-acp sha256: unknown")
  expect(result.text).toContain("agy CLI is not an ACP substitute")
}, BASELINE_TIMEOUT_MS)

test("stale bundle version and independent type/compiler axes block", () => {
  const f = fixture()
  writeFileSync(join(f.root, ".agents/skills/stack-zod/SKILL.md"), "**Pin:** `stack:zod` `version:4.5.4`\n")
  writeFileSync(join(f.root, ".agents/skills/stack-bun/SKILL.md"), `**Pin:** \`stack:bun-types\` \`version:${f.manifest.dependencies["bun-types"]}\` \`runtime:1.4.2\`\n`)
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("stack-zod freshness: expected CURRENT, observed STALE")
  expect(result.text).toContain("stack-bun runtime: expected 1.4.5, observed 1.4.2")
  expect(result.text).toContain("stack-synthesis REFRESH")
}, BASELINE_TIMEOUT_MS)

test("wrong version and platform block independently of binary digest", () => {
  const f = fixture()
  f.manifest.artifacts.agy.platform = "linux-x64"
  f.manifest.runtime.bun = "0.0.0"
  f.save()
  writeFileSync(f.tsgo, "#!/bin/sh\necho 'Version 5.9.3'\n")
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("agy platform: expected linux-x64")
  expect(result.text).toContain("Bun runtime: expected 0.0.0, observed 1.4.5")
  expect(result.text).toContain("tsgo runtime: expected Version 7.0.0-dev.20260707.2, observed Version 5.9.3")
}, BASELINE_TIMEOUT_MS)

test("missing or malformed baseline inputs and unknown arguments fail closed", () => {
  const f = fixture()
  expect(f.run(["--bogus"]).exit).toBe(1)
  writeFileSync(join(f.root, "scripts/development-baseline.json"), "{}")
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.error).toContain("Development baseline BLOCKED")
}, BASELINE_TIMEOUT_MS)

test("newly installed ACP cannot borrow the old source selection or helper identity", () => {
  const f = fixture()
  writeFileSync(join(f.root, "src/harness-antigravity.ts"), 'export const ANTIGRAVITY_REGISTRY = { version: "1.3.0" } as const\n')
  writeFileSync(f.helper, "#!/bin/sh\nexit 97\n")
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("antigravity-acp source selection: expected 1.4.3, observed 1.3.0")
  expect(result.text).toContain("antigravity-acp localharness_external sha256: expected")
  expect(result.text).toContain("installed is not activated")
}, BASELINE_TIMEOUT_MS)

test("version commands stop at five seconds and report timeout instead of alignment", () => {
  const f = fixture()
  writeFileSync(f.host, "#!/bin/sh\nexec sleep 30\n")
  const start = performance.now()
  const result = f.run()
  expect(result.exit).toBe(1)
  expect(result.text).toContain("5000ms timeout")
  expect(result.text).toContain("opencode version: unknown")
  expect(performance.now() - start).toBeLessThan(10000)
}, BASELINE_TIMEOUT_MS)

test("CLI skips .agents/skills bundle checks cleanly when .agents/skills is absent (public checkout)", () => {
  const f = fixture()
  rmSync(join(f.root, ".agents"), { recursive: true, force: true })
  const result = f.run()
  expect(result.error).toBe("")
  expect(result.exit).toBe(0)
  const parsed = JSON.parse(result.text) as {
    status: string
    checks: Array<{ label: string; status: string; detail: string }>
    notes: string[]
  }
  expect(parsed.status).toBe("aligned")
  const bundleChecks = parsed.checks.filter((c) => c.label.startsWith("stack-") && c.label.endsWith(" bundle"))
  expect(bundleChecks).toHaveLength(f.manifest.bundles.length)
  expect(bundleChecks.every((c) => c.status === "skipped" && c.detail.includes("unavailable in this checkout"))).toBe(true)
  expect(parsed.notes.some((n) => n.includes("Stack skill bundles: skipped"))).toBe(true)
}, BASELINE_TIMEOUT_MS)

// Layer 0 structural lint (Module 1 boundary): the cross-OS seam owns every
// platform primitive. Callers route through src/cross-os-platform — raw
// process.platform/process.arch/homedir()/PATH-split/file://-slice/unzip-
// spawn literals outside it are a boundary breach, not a style issue. The
// second rule is Module 2's: effort-facet spellings live only in
// src/acp-session-core.ts (semantic alias table) and src/harness-profile.ts
// (profile declarations) — every other caller resolves through
// findCatalogFacet.
describe("structural boundary lint (Wave 1 deep modules)", () => {
  // Scan coverage (CS-SEAM-01): the src tree in every runtime extension
  // plus the real .mjs/.ts entrypoints outside it — the packaged Node
  // installer, the build/release scripts and the shipped provider
  // sentinel. The old src-only .ts(x) filter never scanned the installer,
  // which read process.platform/process.arch raw.
  const SCAN_ROOTS: ReadonlyArray<{ dir: string; ext: RegExp }> = [
    { dir: "src", ext: /\.(?:ts|tsx|mjs|mts|cjs)$/ },
    { dir: "bin", ext: /\.mjs$/ },
    { dir: "scripts", ext: /\.(?:mjs|ts)$/ },
  ]
  const SCAN_FILES = ["native-delegate-provider.mjs"]

  function listFiles(dir: string, ext: RegExp): string[] {
    const out: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) out.push(...listFiles(full, ext))
      else if (entry.isFile() && ext.test(entry.name)) out.push(full)
    }
    return out.sort()
  }

  // Comment stripping must be syntax-aware: a "//" or "/*" inside a string
  // or template literal is text, never a comment, while ${} contents are
  // code, not text. Regex stripping got both wrong — it erased real
  // primitives between a quoted "/*" and a later "*/", and could flag a
  // comment-shaped string. The TypeScript tokenizer has the real
  // string/template grammar, so run it with trivia on and drop only the
  // two comment token kinds; every other byte (string quotes included, so
  // the facet rule still sees the quoted wire spellings) copies through.
  // The one thing the bare scanner cannot see is a `}` closing a template
  // substitution — the parser re-scans it as `}-…-` or `}-…-${`. Track
  // substitution depth ourselves and re-scan the same way: TemplateHead
  // opens a ${} at depth 0, `{` inside it deepens, and a `}` found at
  // depth 0 is the substitution's own close.
  function stripComments(source: string): string {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source)
    const templateBraceDepth: number[] = []
    const out: string[] = []
    let cursor = 0
    for (
      let kind = scanner.scan();
      kind !== ts.SyntaxKind.EndOfFileToken;
      kind = scanner.scan()
    ) {
      const top = templateBraceDepth.length - 1
      const depth = templateBraceDepth[top]
      if (kind === ts.SyntaxKind.TemplateHead) {
        templateBraceDepth.push(0)
      } else if (kind === ts.SyntaxKind.OpenBraceToken && depth !== undefined) {
        templateBraceDepth[top] = depth + 1
      } else if (kind === ts.SyntaxKind.CloseBraceToken && depth !== undefined) {
        if (depth === 0) {
          kind = scanner.reScanTemplateToken(false)
          if (kind === ts.SyntaxKind.TemplateTail) templateBraceDepth.pop()
          // TemplateMiddle is `}-…-${`: the substitution closed and a fresh
          // one opened — depth stays 0 for it.
        } else {
          templateBraceDepth[top] = depth - 1
        }
      }
      const start = scanner.getStartPos()
      const end = scanner.getTextPos()
      if (start > cursor) out.push(source.slice(cursor, start))
      if (
        kind !== ts.SyntaxKind.SingleLineCommentTrivia &&
        kind !== ts.SyntaxKind.MultiLineCommentTrivia
      ) {
        out.push(source.slice(start, end))
      }
      cursor = end
    }
    out.push(source.slice(cursor))
    return out.join("")
  }

  // The seam modules own the primitives: the typed facade and the packaged
  // .mjs process/platform implementation bodies are exempt — everywhere else
  // a raw primitive is a boundary breach. (The exemption is primitive-only;
  // the facet rule below still scans the seam files.) Evasions intentionally
  // out of reach: runtime-assembled property names, `.slice(8)` URI slicing
  // (a real non-URI use exists at server.ts), and constructs the tokenizer
  // cannot resolve without parser context — a regex literal spelling `//`
  // or `/*` unescaped, a `}` inside a regex within ${}, or `//` inside JSX
  // text — none of which exist in the covered tree.
  const PRIMITIVE_SEAMS = new Set(["src/cross-os-platform.ts", "src/cross-os-platform.mjs", "src/cross-os-process.mjs"])
  const primitiveRules: ReadonlyArray<{ label: string; regex: RegExp }> = [
    { label: "raw process.platform", regex: /\bprocess(?:\.platform\b|\s*\[\s*["']platform["']\s*\])/ },
    { label: "raw process.arch", regex: /\bprocess(?:\.arch\b|\s*\[\s*["']arch["']\s*\])/ },
    { label: "destructured platform/arch from process", regex: /\{[^}]*\b(?:platform|arch)\b[^}]*\}\s*=\s*process\b/ },
    { label: "hardcoded /usr/bin/unzip", regex: /\/usr\/bin\/unzip/ },
    { label: "raw unzip/tar/powershell archive spawn", regex: /\b(?:unzip|Expand-Archive)\b/ },
    { label: "raw PATH .split(':')", regex: /\.split\(\s*["']:["']\s*\)/ },
    { label: "raw PATH .split(';')", regex: /\.split\(\s*["'];["']\s*\)/ },
    { label: "raw file:// .slice(7)", regex: /\.slice\(\s*7\s*\)/ },
    { label: "file:// string literal", regex: /["'`]file:\/\// },
    { label: "POSIX-only constants.O_NOFOLLOW / O_NONBLOCK", regex: /\bconstants\.O_(?:NOFOLLOW|NONBLOCK)\b/ },
    { label: "direct homedir() call outside the cross-os-platform seam", regex: /\bhomedir\s*\(/ },
  ]

  const FACET_OWNERS = new Set(["src/acp-session-catalog.ts", "src/acp-session-core.ts", "src/harness-profile.ts"])
  // The wire spellings themselves — a quoted string literal. (Persisted
  // journal field names that merely share the spelling, e.g. the
  // session-policy row's `thought_level:` key, are not option-id
  // literals and stay out of scope.)
  const facetLiteralRegex = /["'`](?:thought_level|thinking_level)["'`]/

  const scanFiles = () =>
    [
      ...SCAN_ROOTS.flatMap(({ dir, ext }) => listFiles(resolve(dir), ext)),
      ...SCAN_FILES.map((file) => resolve(file)),
    ].map((file) => ({
      rel: relative(resolve(), file).replace(/\\/g, "/"),
      code: readFileSync(file, "utf8"),
    }))

  // Each scanner strips its own input so planted sources and real files go
  // through the identical pipeline — a mutation can't pass only because it
  // skipped the stripper.
  const scanPrimitives = (files: ReadonlyArray<{ rel: string; code: string }>): string[] => {
    const violations: string[] = []
    for (const { rel, code } of files) {
      if (PRIMITIVE_SEAMS.has(rel)) continue
      const stripped = stripComments(code)
      for (const rule of primitiveRules) {
        if (rule.regex.test(stripped)) violations.push(`${rel}: ${rule.label}`)
      }
    }
    return violations
  }

  const scanFacetLiterals = (files: ReadonlyArray<{ rel: string; code: string }>): string[] => {
    const violations: string[] = []
    for (const { rel, code } of files) {
      if (FACET_OWNERS.has(rel)) continue
      if (facetLiteralRegex.test(stripComments(code))) {
        violations.push(`${rel}: hardcoded effort-facet option id`)
      }
    }
    return violations
  }

  test("bans raw OS platform, spawn, unzip, PATH split, and file:// slice primitives outside the cross-os-platform seam", () => {
    expect(scanPrimitives(scanFiles())).toEqual([])
  }, BASELINE_TIMEOUT_MS)

  test("primitive lint catches planted violations and evasions (positive mutation control)", () => {
    const planted = [
      { rel: "src/fake.ts", code: `if (process.platform === "win32") {}` },
      { rel: "src/fake.ts", code: `const arch = process["arch"]` },
      { rel: "src/fake.ts", code: `const { platform } = process` },
      { rel: "src/fake.ts", code: `spawnSync("/usr/bin/unzip", ["-o", zip])` },
      { rel: "src/fake.ts", code: `pathEnv.split(":")` },
      { rel: "src/fake.ts", code: `pathEnv.split(";")` },
      { rel: "src/fake.ts", code: `const p = uri.slice(7)` },
      { rel: "src/fake.ts", code: `load("file://localhost/x")` },
      { rel: "src/fake.ts", code: `openSync(p, constants.O_NOFOLLOW)` },
      { rel: "src/fake.ts", code: `const home = homedir()` },
    ]
    for (const { code } of planted) {
      expect(
        scanPrimitives([{ rel: "src/fake.ts", code }]).length,
        `expected a lint violation for: ${code}`,
      ).toBeGreaterThanOrEqual(1)
    }
    // Owning seam pair is exempt — a violation inside either the facade or
    // its .mjs implementation body must NOT be reported.
    for (const seam of PRIMITIVE_SEAMS) {
      expect(
        scanPrimitives([{ rel: seam, code: `process.platform` }]),
      ).toEqual([])
    }
    // Valid protocol/metadata and non-PATH slicing survive (negative control).
    const valid = [
      { rel: "src/hosted/fake.ts", code: `const parts = name.split("/")` },
      { rel: "src/hosted/fake.ts", code: `const task = args.slice(8).trim()` },
      { rel: "src/hosted/fake.ts", code: `// file:// is mentioned in this comment` },
      { rel: "src/hosted/fake.ts", code: `const platformKind = profile.platform` },
    ]
    expect(scanPrimitives(valid)).toEqual([])
  }, BASELINE_TIMEOUT_MS)

  test("coverage and syntax-aware stripping: .mjs entrypoints are scanned, strings cannot erase code, comments cannot smuggle, ${} is code", () => {
    // CS-SEAM-01 — the gate must list the real .mjs entrypoints; the old
    // src-only .ts(x) filter let the installer read process.platform raw.
    const rels = scanFiles().map((f) => f.rel)
    for (const expected of [
      "bin/hmoc-steward-acp.mjs",
      "scripts/local-build.mjs",
      "native-delegate-provider.mjs",
      "src/cross-os-platform.mjs",
    ]) {
      expect(rels).toContain(expected)
    }

    // A primitive in an .mjs entrypoint is a violation like any other.
    expect(
      scanPrimitives([{ rel: "bin/fake.mjs", code: `if (process.platform === "win32") {}` }]),
    ).not.toEqual([])

    // A comment opener inside a string is text — the regex stripper treated
    // `/*` … `*/` across statements as one comment and erased the primitive.
    const delimitersInStrings = `const a = "/*"\nconst p = process.platform\nconst b = "*/"`
    expect(stripComments(delimitersInStrings)).toContain("process.platform")
    expect(
      scanPrimitives([{ rel: "bin/fake.mjs", code: delimitersInStrings }]),
    ).not.toEqual([])

    // A real comment is stripped — its payload never reaches a rule.
    expect(
      scanPrimitives([{ rel: "src/fake.ts", code: "// process.platform\n/* process.arch */\nconst x = 1" }]),
    ).toEqual([])

    // A template expression is code — ${} contents stay reachable.
    expect(
      scanPrimitives([{ rel: "bin/fake.mjs", code: "const s = `x ${process.platform} y`" }]),
    ).not.toEqual([])
  }, BASELINE_TIMEOUT_MS)

  test("bans hardcoded effort-facet option ids outside src/acp-session-core.ts and src/harness-profile.ts", () => {
    expect(scanFacetLiterals(scanFiles())).toEqual([])
  }, BASELINE_TIMEOUT_MS)

  test("facet lint catches a planted literal and honors its owners (positive mutation control)", () => {
    expect(
      scanFacetLiterals([{ rel: "src/hosted/fake.ts", code: `o.id === "thought_level"` }]),
    ).toEqual(["src/hosted/fake.ts: hardcoded effort-facet option id"])
    expect(
      scanFacetLiterals([{ rel: "src/hosted/fake.ts", code: "id === 'thinking_level'" }]),
    ).toEqual(["src/hosted/fake.ts: hardcoded effort-facet option id"])
    // Owners may declare the wire spellings.
    for (const owner of FACET_OWNERS) {
      expect(scanFacetLiterals([{ rel: owner, code: `"thought_level"` }])).toEqual([])
    }
    // Persisted field names and unrelated option ids are not option-id literals.
    const valid = [
      { rel: "src/delegation/fake.ts", code: `journal: { thought_level: x }` },
      { rel: "src/hosted/fake.ts", code: `o.id === "model" || o.category === "mode"` },
    ]
    expect(scanFacetLiterals(valid)).toEqual([])
  }, BASELINE_TIMEOUT_MS)
})
