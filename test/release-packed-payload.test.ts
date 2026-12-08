// REL-05 / REL-06 Unit 2(b): Packed-artifact production-payload assertions in
// scripts/release-gate.ts (`pack_smoke`).
//
// Proves that the release gate inspects the extracted frozen npm tarball itself:
// 1. Canonical runtime-only file boundary (refuses tests, CI workflows, dev/release
//    scripts, and private agent/planning/audit paths).
// 2. CLI `--version` matches `package.version`.
// 3. Declared module entry points import cleanly under Bun from extracted bytes
//    (including `./tui.tsx` in an extracted directory with no `bunfig.toml`).
// 4. The packed plugin registers exactly the five active providers (Devin,
//    Antigravity, Claude Agent ACP, Cursor, GitHub Copilot), the five native
//    delegate agents, the native language/session hooks, and the allowlisted
//    provider RPC/TUI command surface — and no custom tool, command, skill,
//    unallowlisted RPC contract, or custom TUI page.
//
// The staged candidate is the current checkout, never HEAD alone:
// `stageCurrentProduct` overlays the working bytes of the product paths (tracked
// edits, deletions of moved modules, owned untracked sources) onto HEAD's tree
// through a temporary git index, so uncommitted native registration ships and
// retired modules stay out.
//
// Offline disclosure: these tests stub process-boundary dependency installation
// (`bun install` inside the extracted tarball) by symlinking the repo's local
// `node_modules` into the extracted package directory before `bun install` is
// invoked. Zero network downloads occur in worker tests. This proves the
// packed-payload validation logic on real `npm pack` tarballs and extracted
// bytes, NOT a fresh registry `bun install`.

import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import ts from "typescript"
import * as releaseGate from "../scripts/release-gate"
import type { ReleaseManifest } from "../scripts/release-gate"

const EXCLUDED_PREVIEW_PROTOCOL_FILES = [
  "src/protocol/v2-transport.ts",
  "src/protocol/negotiate.ts",
  "src/protocol/v2-request-bridge.ts",
  "src/protocol/v2-permission.ts",
  "src/protocol/v1-permission.ts",
] as const

const packedStaticSdkImports = (pkgDir: string): string[] => {
  const hits: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(?:ts|tsx|mjs)$/.test(entry.name)) continue
      const rel = relative(pkgDir, full).replace(/\\/g, "/")
      const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true)
      const visit = (node: ts.Node): void => {
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          const spec = node.moduleSpecifier.text
          if (spec === "@agentclientprotocol/sdk" || spec.startsWith("@agentclientprotocol/sdk/")) {
            hits.push(`${rel} -> ${spec}`)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
  }
  walk(pkgDir)
  return hits
}

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
const PKG_VERSION = (() => {
  const raw: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))
  const version = typeof raw === "object" && raw !== null ? Reflect.get(raw, "version") : undefined
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("package.json missing non-empty string version")
  }
  return version
})()
// In a linked worktree there is no local node_modules — deps resolve upward
// to the main checkout. Point dependency symlinks at the directory that
// actually resolves a declared runtime dep, never a guessed sibling path.
const REPO_NODE_MODULES = dirname(
  dirname(Bun.resolveSync("jsonc-parser/package.json", REPO_ROOT))
)
const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm"
const SUBPROCESS_TIMEOUT_MS = 15_000
// A cold-cache `npm pack` (fresh NPM_CONFIG_CACHE per spawn) over the full
// tracked tree measures several seconds; five sequential packs must not share
// the 15s ceiling used for git/tar probes.
const PACK_TIMEOUT_MS = 60_000
// The full-product round (cold-cache `npm pack`, tar extraction, module-import
// probes) measures 19.3s on 2026-10-25, so the outer ceiling must not undercut
// the 60s inner pack ceiling: an outer cap below it kills the test opaquely
// before the pack's own timeout diagnostic can surface.
const TEST_TIMEOUT_MS = 60_000
// The cmdVerify child's own inner ceiling is the gate's 120s default command
// budget (its `npm pack` runs under CMD_TIMEOUT_DEFAULT_MS). An outer spawn cap
// below that kills the child opaquely — no manifest, no timeout diagnostic —
// which is exactly the failure the TEST_TIMEOUT_MS invariant above exists to
// prevent. Measured sandbox wall for a completing verify: ~28-50s.
const VERIFY_TIMEOUT_MS = 180_000
// A bun-test budget for tests that drive runVerifyOnStagedRepo: it must exceed
// the verify-child cap plus staging and post-verify seam slack, or bun kills
// the test while the child's own gate diagnostics were still the next output.
const VERIFY_TEST_TIMEOUT_MS = 240_000

const SCRATCH_ROOT = (() => {
  const base = realpathSync(tmpdir())
  const oc = join(base, "opencode")
  return existsSync(oc) ? oc : base
})()

const createdScratchDirs: string[] = []

// A staged tree + extraction is a full tracked checkout; several of them
// deleted synchronously can outlive the default hook budget, so the cleanup
// hook gets an explicit, realistic budget. Cleanup is deterministic and
// in-process: no detached `rm` process is left behind on any platform, and a
// failed removal is propagated instead of silently swallowed.
const CLEANUP_TIMEOUT_MS = 120_000
afterAll(() => {
  const failures: string[] = []
  for (const dir of createdScratchDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (err) {
      failures.push(`${dir}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (failures.length > 0) {
    throw new Error(`scratch cleanup failed:\n${failures.join("\n")}`)
  }
}, CLEANUP_TIMEOUT_MS)

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(SCRATCH_ROOT, prefix))
  createdScratchDirs.push(dir)
  return dir
}

function shasum256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function cleanSubprocessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const repoBin = resolve(REPO_NODE_MODULES, ".bin")
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(DOTENV|NPM_TOKEN|NPM_HMOC_|HMOC_PUBLIC_DEPLOY_KEY|GITHUB_TOKEN|GH_TOKEN|OPENAI_|ANTHROPIC_)/i.test(k)) {
      continue
    }
    env[k] = v
  }
  if (typeof env.PATH === "string") {
    env.PATH = env.PATH
      .split(delimiter)
      .filter((entry) => entry && resolve(entry) !== repoBin)
      .join(delimiter)
  }
  const npmCache = scratch("rel06-packed-npm-cache-")
  env.NPM_CONFIG_CACHE = npmCache
  env.npm_config_cache = npmCache
  env.NPM_CONFIG_UPDATE_NOTIFIER = "false"
  env.npm_config_update_notifier = "false"
  return env
}

// Paths that carry the current candidate product. The release gate ships a
// pinned commit; these tests exercise the working checkout instead, so this
// overlay re-stages exactly these paths from disk — tracked edits, deletions of
// moved modules, and the owned untracked sources — on top of HEAD's tree.
// Anything else dirty (owner notes, session exports, editor state) is never
// read, so it can never reach the stage.
const PRODUCT_PATHS = [
  "src",
  "test",
  "scripts",
  "bin",
  "legacy",
  "index.ts",
  "tui.tsx",
  "native-delegate-provider.mjs",
  "package.json",
  "bun.lock",
  "README.md",
  "CHANGELOG.md",
  "SECURITY.md",
  "LICENSE",
  "docs/README.vi.md",
  "docs/quickstart.md",
  "docs/quickstart.vi.md",
  "docs/operations.md",
  "docs/operations.vi.md",
  "docs/support.md",
  "docs/support.vi.md",
  "docs/agent-install.md",
  "docs/agent-install.vi.md",
  "skills/hmoc-steward-acp-onboarding/SKILL.md",
].filter((p) => existsSync(join(REPO_ROOT, p)))

let masterProductTemplateDir: string | undefined

function currentProductTree(): string {
  const indexFile = join(scratch("rel06-product-index-"), "index")
  const env = { ...process.env, GIT_INDEX_FILE: indexFile }
  const run = (args: string[]): string => {
    const res = spawnSync("git", ["-C", REPO_ROOT, ...args], {
      encoding: "utf8",
      env,
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(res.status, res.stderr).toBe(0)
    return res.stdout.trim()
  }
  run(["read-tree", "HEAD"])
  run(["add", "-A", "--", ...PRODUCT_PATHS])
  const tree = run(["write-tree"])
  expect(tree).toMatch(/^[0-9a-f]{40}$/)
  return tree
}

/**
 * Materialize the current candidate product into an owned scratch directory:
 * HEAD's tracked tree with the working bytes of `PRODUCT_PATHS` overlaid through
 * a temporary git index and `git archive`. Never `.git`, `node_modules`, or an
 * unrelated dirty owner file.
 */
function stageCurrentProduct(): string {
  if (!masterProductTemplateDir) {
    const templateDir = join(scratch("rel06-master-stage-"), "template")
    mkdirSync(templateDir, { recursive: true })
    const tarPath = join(scratch("rel06-master-tar-"), "src.tar")
    const archive = spawnSync(
      "git",
      ["-C", REPO_ROOT, "archive", "--format=tar", "-o", tarPath, currentProductTree()],
      { encoding: "utf8", timeout: SUBPROCESS_TIMEOUT_MS }
    )
    expect(archive.status, archive.stderr).toBe(0)
    const untar = spawnSync("tar", ["-xf", tarPath, "-C", templateDir], {
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(untar.status, untar.stderr).toBe(0)
    masterProductTemplateDir = templateDir
  }
  const stageDir = join(scratch("rel06-stage-"), "product")
  mkdirSync(dirname(stageDir), { recursive: true })
  const cpRes = spawnSync("cp", ["-R", masterProductTemplateDir, stageDir], {
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT_MS,
  })
  expect(cpRes.status, cpRes.stderr).toBe(0)
  return stageDir
}

/**
 * Pack a staged directory with real `npm pack` and extract into a fresh
 * isolated directory (`<extractDir>/package`) without pre-linking `node_modules`
 * so `verifyPackedArtifactPayload` inspects the raw extracted tarball first.
 */
function packAndExtract(
  stageDir: string,
  opts?: { ignoreScripts?: boolean }
): { tarballPath: string; extractDir: string; pkgDir: string } {
  const env = cleanSubprocessEnv()
  const packOut = join(scratch("rel06-pack-"), "out")
  mkdirSync(packOut, { recursive: true })
  if (!existsSync(join(stageDir, "node_modules"))) {
    symlinkSync(REPO_NODE_MODULES, join(stageDir, "node_modules"), "dir")
  }
  const args = ["pack", ...(opts?.ignoreScripts ? ["--ignore-scripts"] : []), "--pack-destination", packOut]
  const pack = spawnSync(NPM_BIN, args, {
    cwd: stageDir,
    encoding: "utf8",
    env,
    timeout: PACK_TIMEOUT_MS,
  })
  expect(pack.status, pack.stderr).toBe(0)
  const tgz = readdirSync(packOut).find((f) => f.endsWith(".tgz"))
  expect(tgz).toBeDefined()
  const tarballPath = join(packOut, tgz!)

  const extractDir = join(scratch("rel06-extract-"), "ex")
  mkdirSync(extractDir, { recursive: true })
  const untar = spawnSync("tar", ["-xzf", tarballPath, "-C", extractDir], {
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT_MS,
  })
  expect(untar.status, untar.stderr).toBe(0)
  const pkgDir = join(extractDir, "package")
  expect(existsSync(pkgDir)).toBe(true)
  expect(existsSync(join(pkgDir, "node_modules"))).toBe(false)

  return { tarballPath, extractDir, pkgDir }
}

/**
 * Build a minimal git commit around a staged tree so `cmdVerify` can exercise
 * the full `release-gate` `pack_smoke` path on real `npm pack` bytes while
 * stubbing only process-boundary `bun install` / `bun test` / `bun run typecheck`
 * via a local `bun` wrapper in PATH (no network).
 */
function runVerifyOnStagedRepo(
  stageDir: string,
  opts?: { stubTuiExport?: boolean; provisionDeps?: boolean; gateHangs?: "fresh_deps" | "typecheck" | "bun_test" }
): {
  exitCode: number
  stderr: string
  manifest: ReleaseManifest
  tarballPath: string
} {
  if (opts?.stubTuiExport) {
    // Isolate server payload assertions from the optional TUI entry.
    const pkgPath = join(stageDir, "package.json")
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>
    const exportsObj = { ...(pkg.exports as Record<string, unknown>) }
    delete exportsObj["./tui"]
    pkg.exports = exportsObj
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n")
  }
  const initRes = spawnSync("git", ["init", "-q", "-b", "main"], { cwd: stageDir, encoding: "utf8" })
  expect(initRes.status).toBe(0)
  spawnSync("git", ["config", "user.name", "Rel06 Packed Test"], { cwd: stageDir })
  spawnSync("git", ["config", "user.email", "rel06-packed@example.test"], { cwd: stageDir })
  spawnSync("git", ["config", "commit.gpgsign", "false"], { cwd: stageDir })
  const addRes = spawnSync("git", ["add", "-A"], { cwd: stageDir, encoding: "utf8" })
  expect(addRes.status).toBe(0)
  const commitRes = spawnSync("git", ["commit", "-qm", "staged candidate"], { cwd: stageDir, encoding: "utf8" })
  expect(commitRes.status).toBe(0)
  const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: stageDir, encoding: "utf8" }).stdout.trim()

  const realBun = process.execPath
  const wrapperDir = scratch("rel06-bun-wrap-")
  const bunWrapper = join(wrapperDir, "bun")
  // Process-boundary wrapper:
  // - `bun install`: symlinks REPO_ROOT/node_modules into cwd instead of hitting network
  //   (with `provisionDeps: false` it claims success while installing nothing, which is
  //   exactly what a dependency-less lane looks like to the artifact probes)
  // - `bun test` / `bun run typecheck`: exits 0 (tested separately; keeps packed-payload test fast & focused)
  // - `bun <scannerTmp> ...`: runs lightweight clean exit 0 so cmdVerify reaches and isolates `pack_smoke`
  // - All other `bun` invocations (e.g. `bun -e ...` / `bun --preload ...` module & skill checks inside pack_smoke):
  //   delegates directly to the real Bun binary!
  const installStep =
    opts?.provisionDeps === false
      ? "  exit 0\n"
      : `  if [ ! -e "node_modules" ]; then
    ln -s ${JSON.stringify(REPO_NODE_MODULES)} node_modules
  fi
  exit 0
`
  const hang = opts?.gateHangs ?? ""
  writeFileSync(
    bunWrapper,
    `#!/bin/sh
hang=${JSON.stringify(hang)}
if [ "$1" = "install" ]; then
  if [ "$hang" = "fresh_deps" ] && [ "$2" = "--frozen-lockfile" ]; then
    kill -TERM $$
  fi
${installStep}fi
if [ "$1" = "test" ]; then
  if [ "$hang" = "bun_test" ]; then
    kill -TERM $$
  fi
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "typecheck" ]; then
  if [ "$hang" = "typecheck" ]; then
    kill -TERM $$
  fi
  exit 0
fi
case "$1" in
  *scan-secrets.ts)
    exit 0
    ;;
esac
# The candidate's prepack build (bun --no-env-file scripts/build-npm.ts, run
# by npm inside the gated tree) needs declared deps regardless of the
# gate-under-test's install outcome — a TERM'd fresh_deps or a dependency-less
# lane still leaves the build needing node_modules. Ambient bun auto-install
# covered this on the authoring machine; link it deterministically instead.
case "$*" in
  *build-npm.ts)
    if [ ! -e "node_modules" ]; then
      ln -s ${JSON.stringify(REPO_NODE_MODULES)} node_modules
    fi
    ;;
esac
exec ${JSON.stringify(realBun)} "$@"
`,
    { mode: 0o755 }
  )

  const outDir = scratch("rel06-verify-out-")
  const manifestPath = join(outDir, "manifest.json")
  const tarballPath = join(outDir, "package.tgz")
  const env = cleanSubprocessEnv()
  env.PATH = `${wrapperDir}${delimiter}${env.PATH ?? ""}`

  const res = spawnSync(
    realBun,
    [
      join(REPO_ROOT, "scripts", "release-gate.ts"),
      "verify",
      "--sha",
      sha,
      "--root",
      stageDir,
      "--out",
      manifestPath,
      "--tarball",
      tarballPath,
    ],
    {
      cwd: stageDir,
      encoding: "utf8",
      env,
      timeout: VERIFY_TIMEOUT_MS,
    }
  )
  if (!existsSync(manifestPath)) {
    throw new Error(
      `release-gate verify produced no manifest (exit ${res.status ?? "null"}, signal ${res.signal ?? "none"}): ${(res.stderr ?? "").trim().slice(-2000)}`
    )
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ReleaseManifest
  return { exitCode: res.status ?? 1, stderr: res.stderr ?? "", manifest, tarballPath }
}

interface PackedPayloadResult {
  ok: boolean
  diagnostics: string[]
  verdict:
    | { outcome: "pass" | "payload-failure" }
    | {
        outcome: "environment-defect"
        environment: { missingPackage: string; remediation: string }
      }
}

function runPackedPayloadSeam(
  extractDir: string,
  expectedPkg: { name: string; version: string; files?: string[] }
): PackedPayloadResult {
  const verifyFn = (
    releaseGate as Record<string, unknown>
  ).verifyPackedArtifactPayload as
    | ((
        extractDir: string,
        expectedPkg: { name: string; version: string; files?: string[] },
        opts?: { installDeps?: (pkgDir: string) => { ok: boolean; stderr?: string } }
      ) => PackedPayloadResult)
    | undefined
  expect(typeof verifyFn, "release-gate must export verifyPackedArtifactPayload").toBe("function")
  return verifyFn!(extractDir, expectedPkg, {
    installDeps: (pkgDir: string) => {
      // Offline dependency reuse at process boundary after pre-install file list inspection
      // (disclosed: does NOT prove a fresh registry bun install).
      if (!existsSync(join(pkgDir, "node_modules"))) {
        symlinkSync(REPO_NODE_MODULES, join(pkgDir, "node_modules"), "dir")
      }
      return { ok: true }
    },
  })
}

function linkProdAndPeerNodeModules(
  pkgDir: string,
  repoNodeModules: string,
  pkg: {
    readonly dependencies?: Readonly<Record<string, string>>
    readonly peerDependencies?: Readonly<Record<string, string>>
  },
): void {
  const destNm = join(pkgDir, "node_modules")
  mkdirSync(destNm, { recursive: true })
  const visited = new Set<string>()
  const queue = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ]
  while (queue.length > 0) {
    const name = queue.shift()!
    if (visited.has(name)) continue
    const segments = name.split("/")
    const srcPkgDir = join(repoNodeModules, ...segments)
    const srcManifestPath = join(srcPkgDir, "package.json")
    if (!existsSync(srcManifestPath)) continue
    visited.add(name)
    const destPkgDir = join(destNm, ...segments)
    mkdirSync(dirname(destPkgDir), { recursive: true })
    if (!existsSync(destPkgDir)) symlinkSync(srcPkgDir, destPkgDir, "dir")
    try {
      const manifest = JSON.parse(readFileSync(srcManifestPath, "utf8")) as {
        readonly dependencies?: Readonly<Record<string, string>>
        readonly optionalDependencies?: Readonly<Record<string, string>>
        readonly peerDependencies?: Readonly<Record<string, string>>
      }
      for (const dep of [
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.optionalDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ]) {
        if (!visited.has(dep)) queue.push(dep)
      }
    } catch {
      // Ignore unreadable third-party manifests; top-level dep is already linked.
    }
  }
}

function runPackedPayloadSeamWithoutDeps(
  extractDir: string,
  expectedPkg: { name: string; version: string }
): PackedPayloadResult {
  const verifyFn = (
    releaseGate as Record<string, unknown>
  ).verifyPackedArtifactPayload as
    | ((
        extractDir: string,
        expectedPkg: { name: string; version: string },
        opts?: { installDeps?: (pkgDir: string) => { ok: boolean } }
      ) => PackedPayloadResult)
    | undefined
  expect(typeof verifyFn, "release-gate must export verifyPackedArtifactPayload").toBe("function")
  return verifyFn!(extractDir, expectedPkg, { installDeps: () => ({ ok: true }) })
}

function makeBinTarFixture(mode: number | "symlink"): string {
  const root = scratch("rel06-tar-mode-")
  const pkgDir = join(root, "package")
  mkdirSync(join(pkgDir, "bin"), { recursive: true })
  if (mode === "symlink") {
    mkdirSync(join(pkgDir, "lib"), { recursive: true })
    writeFileSync(join(pkgDir, "lib", "x.mjs"), "#!/usr/bin/env node\n")
    chmodSync(join(pkgDir, "lib", "x.mjs"), 0o755)
    symlinkSync("../lib/x.mjs", join(pkgDir, "bin", "x.mjs"))
  } else {
    writeFileSync(join(pkgDir, "bin", "x.mjs"), "#!/usr/bin/env node\n")
    chmodSync(join(pkgDir, "bin", "x.mjs"), mode)
  }
  const tgz = join(root, "payload.tgz")
  const res = spawnSync("tar", ["-czf", tgz, "-C", root, "package"], {
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT_MS,
  })
  expect(res.status, res.stderr).toBe(0)
  return tgz
}

function extractPackedTarball(tgz: string): string {
  const extractDir = join(scratch("rel06-pax-extract-"), "ex")
  mkdirSync(extractDir, { recursive: true })
  const res = spawnSync("tar", ["-xzf", tgz, "-C", extractDir], {
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT_MS,
  })
  expect(res.status, res.stderr).toBe(0)
  return extractDir
}

function packBinProbe(relPath: string, mode: number): { tgz: string; pkgDir: string } {
  const root = scratch("rel06-pax-pack-")
  const pkgDir = join(root, "package")
  const binPath = join(pkgDir, ...relPath.split("/"))
  mkdirSync(dirname(binPath), { recursive: true })
  writeFileSync(binPath, "#!/usr/bin/env node\nconsole.log('1.0.0')\n")
  chmodSync(binPath, mode)
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify(
      {
        name: "pax-bin-probe",
        version: "1.0.0",
        files: ["bin"],
        bin: { "pax-bin-probe": relPath },
      },
      null,
      2
    ) + "\n"
  )
  const out = join(root, "out")
  mkdirSync(out, { recursive: true })
  const pack = spawnSync(
    NPM_BIN,
    ["pack", "--ignore-scripts", "--pack-destination", out],
    { cwd: pkgDir, encoding: "utf8", env: cleanSubprocessEnv(), timeout: PACK_TIMEOUT_MS }
  )
  expect(pack.status, pack.stderr).toBe(0)
  const tgzName = readdirSync(out).find((name) => name.endsWith(".tgz"))
  expect(tgzName).toBeDefined()
  return { tgz: join(out, tgzName!), pkgDir }
}

function tarHeader(name: string, size: number, mode: number, type: string): Buffer {
  const header = Buffer.alloc(512)
  header.write(name.slice(0, 100), 0, 100, "utf8")
  header.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, 8, "ascii")
  header.write("0000000\0", 108, 8, "ascii")
  header.write("0000000\0", 116, 8, "ascii")
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii")
  header.write("00000000000\0", 136, 12, "ascii")
  header.write("        ", 148, 8, "ascii")
  header.write(type, 156, 1, "ascii")
  header.write("ustar\0", 257, 6, "ascii")
  header.write("00", 263, 2, "ascii")
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii")
  return header
}

function padTarPayload(payload: Buffer): Buffer {
  const padded = Buffer.alloc(Math.ceil(payload.length / 512) * 512)
  payload.copy(padded)
  return padded
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  const bodyBytes = Buffer.byteLength(body, "utf8")
  let length = bodyBytes + 1
  while (`${length}`.length + bodyBytes !== length) {
    length = `${length}`.length + bodyBytes
  }
  return `${length}${body}`
}

function makeSyntheticPaxTarball(opts: { corruptRecord?: boolean } = {}): string {
  const root = scratch("rel06-pax-synthetic-")
  const content = Buffer.concat([
    Buffer.from("#!/usr/bin/env node\n"),
    Buffer.alloc(700 - "#!/usr/bin/env node\n".length, 0x20),
  ])
  const paxPayload = Buffer.from(
    opts.corruptRecord
      ? "999 path=package/bin/x.mjs\n"
      : paxRecord("path", "package/bin/x.mjs") + paxRecord("size", String(content.length)),
    "utf8"
  )
  const bytes = Buffer.concat([
    tarHeader("PaxHeader/x", paxPayload.length, 0o644, "x"),
    padTarPayload(paxPayload),
    tarHeader("package/bin/x.mjs", 0, 0o755, "0"),
    padTarPayload(content),
    Buffer.alloc(1024),
  ])
  const tgz = join(root, "synthetic-pax.tgz")
  writeFileSync(tgz, gzipSync(bytes))
  return tgz
}

interface SyntheticTarMember {
  name: string
  mode: number
  type?: string
  content?: Buffer
  headerSize?: number
}

function packSyntheticTarball(members: SyntheticTarMember[]): string {
  const root = scratch("rel06-synthetic-tar-")
  const chunks: Buffer[] = []
  for (const member of members) {
    const content = member.content ?? Buffer.alloc(0)
    chunks.push(
      tarHeader(member.name, member.headerSize ?? content.length, member.mode, member.type ?? "0"),
      padTarPayload(content)
    )
  }
  chunks.push(Buffer.alloc(1024))
  const tgz = join(root, "synthetic.tgz")
  writeFileSync(tgz, gzipSync(Buffer.concat(chunks)))
  return tgz
}

describe("REL-05 / REL-06 Unit 2(b): release-gate packed-artifact production payload", () => {
  test("packed-payload-accepts-native-only-runtime: checks version, module imports, runtime files and native-only registration", () => {
    const stageDir = stageCurrentProduct()
    const rootPkg = JSON.parse(readFileSync(join(stageDir, "package.json"), "utf8")) as {
      name: string
      version: string
      files: string[]
      dependencies?: Record<string, string>
    }
    expect(rootPkg.name).toBe("hmoc-steward-acp")
    expect(rootPkg.version).toBe(PKG_VERSION)
    expect(Object.keys(rootPkg.dependencies ?? {}).sort()).toEqual(["@opencode/client", "diff", "jsonc-parser"])

    // 1. Exercise full cmdVerify -> pack_smoke on the staged candidate (including ./tui.tsx):
    const verified = runVerifyOnStagedRepo(stageDir)
    expect(verified.stderr).toBe("")
    expect(verified.manifest.gates.pack_smoke).toBe("pass")
    expect(verified.exitCode).toBe(0)

    // 2. Also exercise the extracted tarball directly via verifyPackedArtifactPayload:
    const { extractDir, pkgDir } = packAndExtract(stageDir, { ignoreScripts: false })
    expect(existsSync(join(pkgDir, "docs", "hosted-cli.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "docs", "vi", "README.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "docs", "README.vi.md"))).toBe(true)
    expect(existsSync(join(pkgDir, "docs", "agent-install.md"))).toBe(true)
    expect(existsSync(join(pkgDir, "docs", "agent-install.vi.md"))).toBe(true)
    expect(existsSync(join(pkgDir, "skills", "hmoc-steward-acp-onboarding", "SKILL.md"))).toBe(true)
    expect(existsSync(join(pkgDir, "skills", "system"))).toBe(false)
    expect(existsSync(join(pkgDir, "PROJECT.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "ROADMAP.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "GLOSSARY.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "GLOSSARY-MAP.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "CONTRIBUTING.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "hosted"))).toBe(false)
    expect(existsSync(join(pkgDir, "tui.tsx"))).toBe(true)
    expect(existsSync(join(pkgDir, "dist", "tui.js"))).toBe(true)
    expect(existsSync(join(pkgDir, "dist", "gui-experimental.cjs"))).toBe(true)
    expect(existsSync(join(pkgDir, "src", "gui.tsx"))).toBe(true)
    expect(existsSync(join(pkgDir, "legacy"))).toBe(false)
    expect(existsSync(join(pkgDir, "AGENTS.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "AGENTS.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "core", "AGENTS.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "core", "GLOSSARY.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "settings-contract.ts"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "settings-page.tsx"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "delegation", "delegate-tool.ts"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "delegation", "setup-steps.ts"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "delegation", "hivemind-doctor.ts"))).toBe(false)
    for (const excluded of EXCLUDED_PREVIEW_PROTOCOL_FILES) {
      expect(existsSync(join(pkgDir, excluded))).toBe(false)
    }
    expect(packedStaticSdkImports(pkgDir)).toEqual([])
    expect(
      shasum256(readFileSync(join(pkgDir, "src", "delegation", "native-registration.ts")))
    ).toBe(
      shasum256(readFileSync(join(REPO_ROOT, "src", "delegation", "native-registration.ts")))
    )

    const res = runPackedPayloadSeam(extractDir, rootPkg)
    expect(res.diagnostics).toEqual([])
    expect(res.ok).toBe(true)
  }, VERIFY_TEST_TIMEOUT_MS)

  test("packed-tarball-bin-mode-requires-real-tar-executable-bit: mode 0700/0755 pass, mode 0644 fails, symlink bins are not misclassified as non-executable", () => {
    const expectedPkg = { bin: { sample: "bin/x.mjs" } }
    expect(releaseGate.verifyPackedTarballBinModes(makeBinTarFixture(0o700), expectedPkg)).toEqual([])
    expect(releaseGate.verifyPackedTarballBinModes(makeBinTarFixture(0o755), expectedPkg)).toEqual([])

    const nonExec = releaseGate.verifyPackedTarballBinModes(makeBinTarFixture(0o644), expectedPkg)
    expect(nonExec.join("\n")).toMatch(/bin\/x\.mjs.*(?:0o644|0644).*executable|executable.*(?:0o644|0644)/i)

    const symlink = releaseGate.verifyPackedTarballBinModes(makeBinTarFixture("symlink"), expectedPkg)
    expect(symlink.join("\n")).toMatch(/symlink|regular file/i)
    expect(symlink.join("\n")).not.toMatch(/executable bit required/i)
  }, TEST_TIMEOUT_MS)

  test("packed-tarball-bin-mode-honors-pax-path-and-size: a real npm pack with a >100-byte bin basename and a PAX size override resolves the packed manifest bin", () => {
    const longName = `${"q".repeat(120)}.mjs`
    expect(longName.length).toBeGreaterThan(100)
    const rel = `bin/${longName}`

    const good = packBinProbe(rel, 0o755)
    expect(releaseGate.verifyPackedTarballBinModes(good.tgz, { bin: { probe: rel } })).toEqual([])
    const goodRes = releaseGate.verifyPackedArtifactPayload(
      extractPackedTarball(good.tgz),
      { name: "pax-bin-probe", version: "1.0.0", files: ["bin"] },
      { installDeps: () => ({ ok: true }), tarballPath: good.tgz }
    )
    expect(goodRes.diagnostics).toEqual([])
    expect(goodRes.ok).toBe(true)

    const bad = packBinProbe(rel, 0o644)
    expect(
      releaseGate.verifyPackedTarballBinModes(bad.tgz, { bin: { probe: rel } }).join("\n")
    ).toMatch(/0o644.*executable|executable.*0o644/i)
    const badRes = releaseGate.verifyPackedArtifactPayload(
      extractPackedTarball(bad.tgz),
      { name: "pax-bin-probe", version: "1.0.0", files: ["bin"] },
      { installDeps: () => ({ ok: true }), tarballPath: bad.tgz }
    )
    expect(badRes.ok).toBe(false)
    expect(badRes.diagnostics.join("\n")).toMatch(/0o644.*executable|executable.*0o644/i)

    expect(
      releaseGate.verifyPackedTarballBinModes(makeSyntheticPaxTarball(), {
        bin: { probe: "bin/x.mjs" },
      })
    ).toEqual([])
  }, PACK_TIMEOUT_MS)

  test("packed-tarball-bin-mode-fails-closed-on-corrupt-pax: malformed length-prefixed records are refused", () => {
    const diagnostics = releaseGate.verifyPackedTarballBinModes(
      makeSyntheticPaxTarball({ corruptRecord: true }),
      { bin: { probe: "bin/x.mjs" } }
    )
    expect(diagnostics.join("\n")).toMatch(/cannot read packed tarball|pax|length/i)
  }, TEST_TIMEOUT_MS)

  test("packed-tarball-bin-mode-honors-pax-size-for-a-preceding-member: PAX size 700 on README with header size 0 keeps the later bin aligned", () => {
    const readme = Buffer.alloc(700, 0x41)
    const bin = Buffer.from("#!/usr/bin/env node\nconsole.log('1.0.0')\n")
    const paxPayload = Buffer.from(paxRecord("size", String(readme.length)), "utf8")
    const tgz = packSyntheticTarball([
      { name: "PaxHeader/README.md", mode: 0o644, type: "x", content: paxPayload },
      { name: "package/README.md", mode: 0o644, headerSize: 0, content: readme },
      { name: "package/bin/x.mjs", mode: 0o755, content: bin },
    ])
    expect(releaseGate.verifyPackedTarballBinModes(tgz, { bin: { probe: "bin/x.mjs" } })).toEqual(
      []
    )
  }, TEST_TIMEOUT_MS)

  test("packed-tarball-bin-mode-normalizes-safe-duplicate-paths: // and /./ collapse and the later 0644 wins", () => {
    const bin = Buffer.from("#!/usr/bin/env node\n")
    const tgz = packSyntheticTarball([
      { name: "package//bin/x.mjs", mode: 0o755, content: bin },
      { name: "package/./bin/x.mjs", mode: 0o644, content: bin },
    ])
    expect(
      releaseGate.verifyPackedTarballBinModes(tgz, { bin: { probe: "bin/x.mjs" } }).join("\n")
    ).toMatch(/0o644.*executable|executable.*0o644/i)
  }, TEST_TIMEOUT_MS)

  test("packed-tarball-bin-mode-preserves-legal-name-whitespace: a trailing-space bin name is not trimmed", () => {
    const tgz = packSyntheticTarball([
      { name: "package/bin/x.mjs ", mode: 0o755, content: Buffer.from("#!/usr/bin/env node\n") },
    ])
    expect(releaseGate.verifyPackedTarballBinModes(tgz, { bin: { probe: "bin/x.mjs " } })).toEqual(
      []
    )
  }, TEST_TIMEOUT_MS)

  test("packed-tarball-bin-mode-rejects-unsafe-paths: .. fails closed", () => {
    const tgz = packSyntheticTarball([
      { name: "package/bin/../x.mjs", mode: 0o755, content: Buffer.from("#!/usr/bin/env node\n") },
    ])
    expect(
      releaseGate.verifyPackedTarballBinModes(tgz, { bin: { probe: "bin/x.mjs" } }).join("\n")
    ).toMatch(/unsafe tar path|\.\./i)
  }, TEST_TIMEOUT_MS)

  test("packed-tarball-bin-mode-rejects-global-pax: g headers are not silently skipped", () => {
    const paxPayload = Buffer.from(paxRecord("comment", "x"), "utf8")
    const tgz = packSyntheticTarball([
      { name: "PaxHeader/global", mode: 0o644, type: "g", content: paxPayload },
      { name: "package/bin/x.mjs", mode: 0o755, content: Buffer.from("#!/usr/bin/env node\n") },
    ])
    expect(
      releaseGate.verifyPackedTarballBinModes(tgz, { bin: { probe: "bin/x.mjs" } }).join("\n")
    ).toMatch(/global PAX/i)
  }, TEST_TIMEOUT_MS)

  test("packed-payload-refuses-non-executable-bin: cmdVerify fails pack_smoke when the real packed tarball carries a non-executable bin mode", () => {
    const stageDir = stageCurrentProduct()
    chmodSync(join(stageDir, "bin", "hmoc-steward-acp.mjs"), 0o644)

    const verified = runVerifyOnStagedRepo(stageDir, { stubTuiExport: true })
    expect(verified.exitCode).toBe(1)
    expect(verified.manifest.gates.pack_smoke).toBe("fail")
    // The verify child re-materializes the committed 0o644 through `tar -x`,
    // which masks the mode by its inherited umask; npm pack then preserves that
    // on-disk mode verbatim. The reported packed mode is 0o644 & ~umask of this
    // process — 0o644 under a permissive umask, 0o600 under 077.
    const packedMode = `0o${(0o644 & ~process.umask()).toString(8)}`
    expect(verified.stderr).toMatch(
      new RegExp(`bin/hmoc-steward-acp\\.mjs is mode ${packedMode}; executable bit required`)
    )
  }, VERIFY_TEST_TIMEOUT_MS)

  test("packed-payload-refuses-forbidden-extra-files: cmdVerify pack_smoke and verifyPackedArtifactPayload refuse tarballs carrying test/, .github/workflows/, scripts/, node_modules/, or private instructions/planning files", () => {
    const baseStage = stageCurrentProduct()
    const rootPkg = JSON.parse(readFileSync(join(baseStage, "package.json"), "utf8")) as {
      name: string
      version: string
      files: string[]
    }

    // Exercise real cmdVerify on a candidate whose package.json widens `files` to ship `test/` and `scripts/` and `.github/`:
    const stageWidened = stageCurrentProduct()
    const widenedPkg = {
      ...rootPkg,
      files: [...rootPkg.files, "test/release-packed-payload.test.ts", "scripts/local-build.mjs", ".github/workflows/ci.yml"],
    }
    writeFileSync(join(stageWidened, "package.json"), JSON.stringify(widenedPkg, null, 2) + "\n")
    const verifyWidened = runVerifyOnStagedRepo(stageWidened, { stubTuiExport: true })
    expect(verifyWidened.manifest.gates.pack_smoke).toBe("fail")
    expect(verifyWidened.exitCode).toBe(1)
    expect(verifyWidened.stderr).toMatch(/test\/release-packed-payload\.test\.ts|scripts\/local-build\.mjs|\.github\/workflows\/ci\.yml/)

    // Exercise each forbidden category on real `npm pack --ignore-scripts` tarballs:
    const cases: Array<{
      label: string
      widenFiles: string[]
      seedRelPath: string
      seedContent: string
      expectedPattern: RegExp
    }> = [
      {
        label: "test suite file leaked into tarball",
        widenFiles: ["test/leaked.test.ts"],
        seedRelPath: "test/leaked.test.ts",
        seedContent: "export const leakedTest = true\n",
        expectedPattern: /test\/leaked\.test\.ts/,
      },
      {
        label: "CI workflow leaked into tarball",
        widenFiles: [".github/workflows/ci.yml"],
        seedRelPath: ".github/workflows/ci.yml",
        seedContent: "name: leaked-ci\n",
        expectedPattern: /\.github\/workflows\/ci\.yml/,
      },
      {
        label: "dev/release script helper leaked into tarball",
        widenFiles: ["scripts/local-build.mjs"],
        seedRelPath: "scripts/local-build.mjs",
        seedContent: "// leaked helper\n",
        expectedPattern: /scripts\/local-build\.mjs/,
      },
      {
        label: "private instructions / planning artifact leaked into tarball",
        widenFiles: ["AGENTS.md", ".planning/leak.md"],
        seedRelPath: ".planning/leak.md",
        seedContent: "private planning note\n",
        expectedPattern: /AGENTS\.md|\.planning\/leak\.md/,
      },
    ]

    for (const c of cases) {
      const stageDir = stageCurrentProduct()
      const mutatedPkg = {
        ...rootPkg,
        files: [...rootPkg.files, ...c.widenFiles],
      }
      writeFileSync(join(stageDir, "package.json"), JSON.stringify(mutatedPkg, null, 2) + "\n")
      if (c.widenFiles.includes("AGENTS.md")) {
        writeFileSync(join(stageDir, "AGENTS.md"), "# private instructions\n")
      }
      const target = join(stageDir, c.seedRelPath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, c.seedContent)

      const { extractDir, pkgDir } = packAndExtract(stageDir, { ignoreScripts: true })
      expect(existsSync(join(pkgDir, c.seedRelPath)), `fixture tarball must contain ${c.seedRelPath}`).toBe(true)

      const res = runPackedPayloadSeam(extractDir, rootPkg)
      expect(res.ok, `expected refusal for ${c.label}`).toBe(false)
      expect(res.diagnostics.join("\n")).toMatch(c.expectedPattern)
    }

    // Also verify that pre-existing `node_modules` inside the extracted tarball before `installDeps` is refused (R2):
    const { extractDir: nmExtractDir, pkgDir: nmPkgDir } = packAndExtract(stageCurrentProduct(), {
      ignoreScripts: true,
    })
    mkdirSync(join(nmPkgDir, "node_modules", "bundled-pkg"), { recursive: true })
    writeFileSync(join(nmPkgDir, "node_modules", "bundled-pkg", "index.js"), "module.exports = 1\n")
    const nmRes = runPackedPayloadSeam(nmExtractDir, rootPkg)
    expect(nmRes.ok).toBe(false)
    expect(nmRes.diagnostics.join("\n")).toMatch(/node_modules\/bundled-pkg\/index\.js/)

    // Nested src/**/AGENTS.md inside an extracted tarball must also be refused.
    const { extractDir: agentsExtractDir, pkgDir: agentsPkgDir } = packAndExtract(stageCurrentProduct(), {
      ignoreScripts: true,
    })
    mkdirSync(join(agentsPkgDir, "src", "core"), { recursive: true })
    writeFileSync(join(agentsPkgDir, "src", "core", "AGENTS.md"), "# nested private instructions\n")
    const agentsRes = runPackedPayloadSeam(agentsExtractDir, rootPkg)
    expect(agentsRes.ok).toBe(false)
    expect(agentsRes.diagnostics.join("\n")).toMatch(/src\/core\/AGENTS\.md/)
  }, VERIFY_TEST_TIMEOUT_MS)

  test("packed-payload-refuses-quarantined-active-surfaces: a tarball carrying a retired Settings, setup/doctor, custom-delegation or legacy path is refused before probing", () => {
    const extractDir = join(scratch("rel06-quarantine-"), "extract")
    const pkgDir = join(extractDir, "package")
    const quarantined = [
      "src/settings-contract.ts",
      "src/delegation/setup-steps.ts",
      "src/delegation/delegate-tool.ts",
      "src/delegation/hivemind-doctor.ts",
      "legacy/surfaces/setup-doctor/settings-rpc.ts",
    ]
    for (const rel of quarantined) {
      mkdirSync(dirname(join(pkgDir, rel)), { recursive: true })
      writeFileSync(join(pkgDir, rel), "export {}\n")
    }
    const files = ["index.ts", ...quarantined]
    writeFileSync(join(pkgDir, "index.ts"), "export {}\n")
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "hmoc-steward-acp", version: "0.0.0", files }),
    )
    const res = runPackedPayloadSeam(extractDir, { name: "hmoc-steward-acp", version: "0.0.0", files })
    expect(res.ok).toBe(false)
    const diagnostics = res.diagnostics.join("\n")
    expect(diagnostics).toMatch(/quarantined surfaces/)
    for (const rel of quarantined) {
      expect(diagnostics, `quarantined ${rel} must be named in the refusal`).toContain(rel)
    }
  }, TEST_TIMEOUT_MS)

  test("packed-payload-refuses-missing-native-registration: fails when the packed plugin registers no provider or its native registration module is missing", () => {
    const staged = stageCurrentProduct()
    const rootPkg = JSON.parse(readFileSync(join(staged, "package.json"), "utf8")) as {
      name: string
      version: string
      files: string[]
    }
    const serverPath = join(staged, "src", "delegation", "server.ts")
    const original = readFileSync(serverPath, "utf8")
    const stripped = original.replace("const profiles = RUNTIME_PROFILES", "const profiles = []")
    expect(stripped).not.toBe(original)
    writeFileSync(serverPath, stripped)

    const verification = runVerifyOnStagedRepo(staged, { stubTuiExport: true })
    expect(verification.manifest.gates.pack_smoke, verification.stderr).toBe("fail")
    expect(verification.exitCode).toBe(1)
    expect(verification.stderr).toMatch(/packed plugin registered providers \[\]/)

    const { extractDir, pkgDir } = packAndExtract(stageCurrentProduct(), { ignoreScripts: true })
    rmSync(join(pkgDir, "src", "delegation", "native-registration.ts"))
    const missingRegistration = runPackedPayloadSeam(extractDir, rootPkg)
    expect(missingRegistration.ok).toBe(false)
    expect(missingRegistration.diagnostics.join("\n")).toMatch(/native-registration/)
  }, VERIFY_TEST_TIMEOUT_MS)

  test("packed-payload-refuses-custom-surfaces: fails when a packed plugin re-registers a Settings RPC, a custom delegation tool or command, or a custom TUI page", () => {
    const staged = stageCurrentProduct()
    const serverPath = join(staged, "src", "delegation", "server.ts")
    const original = readFileSync(serverPath, "utf8")
    const anchor = "  registrations.push(...await registerContextReplay(ctx))"
    expect(original).toContain(anchor)
    const injected = original.replace(
      anchor,
      `${anchor}
  registrations.push(await ctx.rpc.register({ id: "hivemind-settings" }, {}))
  registrations.push(await ctx.tool.transform((editor) => { editor.add({ name: "hivemind-delegate", execute: async () => ({}) }) }))
  registrations.push(await ctx.command.transform((editor) => { editor.add({ name: "hivemind-setup", execute: async () => {} }) }))`,
    )
    expect(injected).not.toBe(original)
    writeFileSync(serverPath, injected)

    const verification = runVerifyOnStagedRepo(staged, { stubTuiExport: true })
    expect(verification.manifest.gates.pack_smoke, verification.stderr).toBe("fail")
    expect(verification.exitCode).toBe(1)
    expect(verification.stderr).toMatch(/rpc hivemind-settings/)
    expect(verification.stderr).toMatch(/tool hivemind-delegate/)
    expect(verification.stderr).toMatch(/command hivemind-setup/)

    const tuiStage = stageCurrentProduct()
    const tuiPkg = JSON.parse(readFileSync(join(tuiStage, "package.json"), "utf8")) as {
      name: string
      version: string
      files: string[]
    }
    writeFileSync(
      join(tuiStage, "tui.tsx"),
      `import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "hivemind-steward-oc-devin",
  setup: (context) => {
    context.ui.router.register({ name: "hivemind-settings", render: () => null })
  },
})
`,
    )
    const { extractDir } = packAndExtract(tuiStage, { ignoreScripts: false })
    const tuiRes = runPackedPayloadSeam(extractDir, tuiPkg)
    expect(tuiRes.ok).toBe(false)
    expect(tuiRes.diagnostics.join("\n")).toMatch(/TUI entry contributed a custom page.*hivemind-settings/)
  }, VERIFY_TEST_TIMEOUT_MS)

  test("packed-payload-refuses-wrong-bin-version-or-broken-entry: refuses tarball when bin --version is not exact package.version, module entry fails import, or native-delegate-provider.mjs is missing", () => {
    const stageBadVer = stageCurrentProduct()
    const rootPkg = JSON.parse(readFileSync(join(stageBadVer, "package.json"), "utf8")) as {
      name: string
      version: string
      files: string[]
    }
    const binPath = join(stageBadVer, "bin", "hmoc-steward-acp.mjs")
    const origBin = readFileSync(binPath, "utf8")
    const wrongVerBin = origBin.replace(/const VERSION = "[^"]+"/, 'const VERSION = "0.0.9-wrong"')
    expect(wrongVerBin).not.toBe(origBin)
    writeFileSync(binPath, wrongVerBin)

    const verifyBadVer = runVerifyOnStagedRepo(stageBadVer, { stubTuiExport: true })
    expect(verifyBadVer.manifest.gates.pack_smoke).toBe("fail")
    expect(verifyBadVer.exitCode).toBe(1)
    expect(verifyBadVer.stderr).toMatch(/--version|0\.0\.9-wrong/)

    // Also verify missing native-delegate-provider.mjs on real product payload is refused (O1):
    const { extractDir: noProviderExtractDir, pkgDir: noProviderPkgDir } = packAndExtract(
      stageCurrentProduct(),
      { ignoreScripts: true }
    )
    rmSync(join(noProviderPkgDir, "native-delegate-provider.mjs"))
    const noProviderRes = runPackedPayloadSeam(noProviderExtractDir, rootPkg)
    expect(noProviderRes.ok).toBe(false)
    expect(noProviderRes.diagnostics.join("\n")).toMatch(/native-delegate-provider\.mjs/)
  }, VERIFY_TEST_TIMEOUT_MS)

  test("packed-payload-classifies-unresolvable-runtime-deps-as-environment-verdict: names the missing declared package and the lane remediation instead of reporting an artifact import failure", () => {
    const stageDir = stageCurrentProduct()
    const productPkg = JSON.parse(readFileSync(join(stageDir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const declared = new Set([
      ...Object.keys(productPkg.dependencies ?? {}),
      ...Object.keys(productPkg.devDependencies ?? {}),
    ])
    const { extractDir } = packAndExtract(stageDir, { ignoreScripts: true })

    // `installDeps` claims success while providing no resolvable modules, which is
    // exactly what a dependency-less worktree lane shows the artifact probes.
    const res = runPackedPayloadSeamWithoutDeps(extractDir, {
      name: "hmoc-steward-acp",
      version: PKG_VERSION,
    })

    expect(res.ok).toBe(false)
    expect(res.verdict.outcome).toBe("environment-defect")
    const verdict = res.verdict
    if (verdict.outcome !== "environment-defect") throw new Error("unexpected verdict")
    expect(declared.has(verdict.environment.missingPackage)).toBe(true)
    const joined = res.diagnostics.join("\n")
    expect(joined).toMatch(new RegExp(`env-missing: ${verdict.environment.missingPackage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))
    expect(joined).toMatch(/bun install --frozen-lockfile/)
    expect(joined).not.toMatch(/import of .* failed|--version failed|packed native plugin setup probe|packed TUI setup probe/)
  }, TEST_TIMEOUT_MS)

  test("verify-classifies-missing-runtime-deps-as-environment-defect-not-a-product-baseline: manifest carries environment_defect and stderr names env-missing, never a payload failure", () => {
    const verified = runVerifyOnStagedRepo(stageCurrentProduct(), { stubTuiExport: true, provisionDeps: false })

    expect(verified.exitCode).toBe(1)
    expect(verified.manifest.gates.pack_smoke, verified.stderr).toBe("environment-defect")
    const defect = verified.manifest.environment_defect
    expect(defect?.missing_package).toMatch(/\S/)
    expect(defect?.remediation).toBe("bun install --frozen-lockfile")
    expect(verified.stderr).toMatch(/env-missing:/)
    expect(verified.stderr).toMatch(/bun install --frozen-lockfile/)
    expect(verified.stderr).not.toMatch(/import of .* failed|packed native plugin setup probe|packed TUI setup probe|bin .* --version failed/)
  }, VERIFY_TEST_TIMEOUT_MS)

  for (const gate of ["fresh_deps", "typecheck", "bun_test"] as const) {
    test(`verify-gate-battery-surfaces-timeout-diagnostic-${gate}: a gate-battery subprocess that expires is reported as a timeout diagnostic, not a bare failure`, () => {
      const verified = runVerifyOnStagedRepo(stageCurrentProduct(), {
        stubTuiExport: true,
        gateHangs: gate,
      })

      expect(verified.exitCode).toBe(1)
      expect(verified.manifest.gates[gate]).toBe("fail")
      expect(verified.stderr).toMatch(
        /release-gate: bun (?:install --frozen-lockfile|run typecheck|test) timed out after \d+ms/
      )
    }, VERIFY_TEST_TIMEOUT_MS)
  }

  test("packed-payload-quarantines-legacy-and-preserves-saved-config: tarball excludes legacy/ and rejects leaked legacy paths, while an extracted install keeps saved Freebuff config untouched without registering a Freebuff route", async () => {
    const currentPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      name: string
      version: string
      files: string[]
    }
    const packOut = join(scratch("acpv2-pack-"), "out")
    mkdirSync(packOut, { recursive: true })
    const packed = spawnSync(NPM_BIN, ["pack", "--ignore-scripts", "--pack-destination", packOut], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: cleanSubprocessEnv(),
      timeout: PACK_TIMEOUT_MS,
    })
    expect(packed.status, packed.stderr).toBe(0)
    const tgzName = readdirSync(packOut).find((f) => f.endsWith(".tgz"))
    expect(tgzName).toBeDefined()
    const extractDir = extractPackedTarball(join(packOut, tgzName!))
    const pkgDir = join(extractDir, "package")

    expect(existsSync(join(pkgDir, "legacy"))).toBe(false)
    expect(existsSync(join(pkgDir, "AGENTS.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "AGENTS.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "core", "AGENTS.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "core", "GLOSSARY.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "PROJECT.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "ROADMAP.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "GLOSSARY.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "GLOSSARY-MAP.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "CONTRIBUTING.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "docs", "vi", "README.md"))).toBe(false)
    expect(existsSync(join(pkgDir, "skills", "system"))).toBe(false)
    expect(existsSync(join(pkgDir, "vendor", "freebuff-sdk"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "harness-freebuff.ts"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "harness-claude.ts"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "harness-cursor.ts"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "freebuff-worker.ts"))).toBe(false)
    expect(existsSync(join(pkgDir, "src", "wire-dialect-freebuff.ts"))).toBe(false)

    // A tarball carrying any legacy/ path must be rejected by the release gate.
    const leakedStage = stageCurrentProduct()
    const leakedPkg = { ...currentPkg, files: [...currentPkg.files, "legacy/harnesses/freebuff/freebuff-worker.ts"] }
    writeFileSync(join(leakedStage, "package.json"), JSON.stringify(leakedPkg, null, 2) + "\n")
    mkdirSync(join(leakedStage, "legacy", "harnesses", "freebuff"), { recursive: true })
    writeFileSync(join(leakedStage, "legacy", "harnesses", "freebuff", "freebuff-worker.ts"), "// leaked legacy\n")
    const { extractDir: leakedExtract } = packAndExtract(leakedStage, { ignoreScripts: true })
    const leakedRes = runPackedPayloadSeam(leakedExtract, currentPkg)
    expect(leakedRes.ok).toBe(false)
    expect(leakedRes.diagnostics.join("\n")).toMatch(/legacy\/harnesses\/freebuff\/freebuff-worker\.ts/)

    // Extracted install registers no quarantined route or custom surface and
    // leaves stored setup policy untouched.
    symlinkSync(REPO_NODE_MODULES, join(pkgDir, "node_modules"), "dir")
    const { pathToFileURL } = await import("node:url")
    const { hostStorage, pluginHostDouble } = await import("./support/plugin-host")
    const { default: plugin } = await import(pathToFileURL(join(pkgDir, "index.ts")).href) as typeof import("../index")
    const storage = hostStorage()
    const oldConfig = { v: 1, revision: 1, harnesses: [{ id: "freebuff", rank: 0, enabled: true }] }
    storage.map.set("config/delegate", oldConfig)
    const host = pluginHostDouble({ directory: pkgDir, storage })
    const dispose = await plugin.setup(host.context)
    try {
      expect([...host.providers.keys()].sort()).toEqual(["antigravity", "claude-acp", "cursor", "devin", "github-copilot-acp"])
      expect(host.providers.has("freebuff")).toBe(false)
      expect(host.providers.has("freebuff-native")).toBe(false)
      expect(host.providers.has("claude")).toBe(false)
      expect(host.tools.size).toBe(0)
      expect([...host.rpcRegistrations.keys()]).toEqual(["hmoc-steward.providers"])
      expect(storage.map.get("config/delegate")).toEqual(oldConfig)
    } finally {
      if (typeof dispose === "function") await dispose()
    }
  }, VERIFY_TEST_TIMEOUT_MS)

  test("packed-payload-prod-and-peer-only-install: packed tarball imports cleanly without devDependencies and fails as payload-failure when a dev-only SDK import is planted", () => {
    const releaseGateSource = readFileSync(join(REPO_ROOT, "scripts", "release-gate.ts"), "utf8")
    expect(releaseGateSource).toContain('runCmd("bun", ["install", "--production"], pkgDir')

    const stageDir = stageCurrentProduct()
    const rootPkg = JSON.parse(readFileSync(join(stageDir, "package.json"), "utf8")) as {
      name: string
      version: string
      files: string[]
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    const { extractDir, pkgDir } = packAndExtract(stageDir, { ignoreScripts: false })
    const res = releaseGate.verifyPackedArtifactPayload(extractDir, rootPkg, {
      installDeps: (dir) => {
        linkProdAndPeerNodeModules(dir, REPO_NODE_MODULES, rootPkg)
        return { ok: true }
      },
    })
    expect(existsSync(join(pkgDir, "node_modules", "@agentclientprotocol"))).toBe(false)
    for (const excluded of EXCLUDED_PREVIEW_PROTOCOL_FILES) {
      expect(existsSync(join(pkgDir, excluded))).toBe(false)
    }
    expect(packedStaticSdkImports(pkgDir)).toEqual([])
    expect(res.diagnostics).toEqual([])
    expect(res.ok).toBe(true)

    const badStage = stageCurrentProduct()
    const indexPath = join(badStage, "index.ts")
    writeFileSync(indexPath, `import "@agentclientprotocol/sdk/experimental/v2"\n${readFileSync(indexPath, "utf8")}`)
    const { extractDir: badExtract } = packAndExtract(badStage, { ignoreScripts: false })
    const badRes = releaseGate.verifyPackedArtifactPayload(badExtract, rootPkg, {
      installDeps: (dir) => {
        linkProdAndPeerNodeModules(dir, REPO_NODE_MODULES, rootPkg)
        return { ok: true }
      },
    })
    expect(badRes.ok).toBe(false)
    expect(badRes.verdict.outcome).toBe("payload-failure")
    expect(badRes.diagnostics.join("\n")).toContain("@agentclientprotocol/sdk/experimental/v2")
  }, VERIFY_TEST_TIMEOUT_MS)
})
