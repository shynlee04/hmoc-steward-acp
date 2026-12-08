// REL-05 / REL-16: the candidate boundary — git-archive materialization of a
// pinned commit (destination/path-escape/symlink/gitlink/gitattributes
// safety guards and tree-oid proof) and the isolated npm-pack seam that turns
// those bytes into the shipped artifact. Fixture repos are owned tiny git
// repos built under os.tmpdir() at runtime.
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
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
import { delimiter, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildGuiBundle } from "../scripts/build-npm"
import {
  CANONICAL_RUNTIME_FILES,
  FORBIDDEN_PACKED_PATH_RE,
  GateExit,
  initCandidateRepo,
  matchesDeclaredExclusion,
  materializeCandidateTree,
  verifyPackedArtifactPayload,
} from "../scripts/release-gate"
import { PUBLIC_EXPORT_TIMEOUT_MS } from "./support/timeouts"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
const NPX_BIN = process.platform === "win32" ? "npm.cmd" : "npm"
const SUBPROCESS_TIMEOUT_MS = 15_000

const SCRATCH_ROOT = (() => {
  const base = realpathSync(tmpdir())
  const oc = join(base, "opencode")
  return existsSync(oc) ? oc : base
})()

const createdScratchDirs: string[] = []

afterAll(() => {
  for (const dir of createdScratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(SCRATCH_ROOT, prefix))
  createdScratchDirs.push(dir)
  return dir
}

function cleanSubprocessEnv(opts?: { stripRepoNodeModulesBin?: boolean }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const repoBin = resolve(REPO_ROOT, "node_modules", ".bin")
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (/^(DOTENV|NPM_TOKEN|NPM_HMOC_|HMOC_PUBLIC_DEPLOY_KEY|GITHUB_TOKEN|GH_TOKEN|OPENAI_|ANTHROPIC_)/i.test(k)) {
      continue
    }
    env[k] = v
  }
  if (opts?.stripRepoNodeModulesBin && typeof env.PATH === "string") {
    env.PATH = env.PATH
      .split(delimiter)
      .filter((entry) => entry && resolve(entry) !== repoBin)
      .join(delimiter)
  }
  const npmCache = scratch("rel05-npm-cache-")
  env.NPM_CONFIG_CACHE = npmCache
  env.npm_config_cache = npmCache
  env.NPM_CONFIG_UPDATE_notifier = "false"
  env.npm_config_update_notifier = "false"
  return env
}

// Paths that carry the current candidate product. The release gate ships a
// pinned commit; this test exercises the working checkout instead, so the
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

/**
 * Materialize the current candidate product into an owned scratch directory:
 * HEAD's tracked tree with the working bytes of `PRODUCT_PATHS` overlaid through
 * a temporary git index and `git archive`. Never `.git`, `node_modules`, or an
 * unrelated dirty owner file.
 */
function stageCurrentProduct(): string {
  const stageDir = join(scratch("rel16-stage-"), "product")
  mkdirSync(stageDir, { recursive: true })
  const indexFile = join(scratch("rel16-product-index-"), "index")
  const env = { ...process.env, GIT_INDEX_FILE: indexFile }
  const run = (args: string[]): void => {
    const res = spawnSync("git", ["-C", REPO_ROOT, ...args], {
      encoding: "utf8",
      env,
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(res.status, res.stderr).toBe(0)
  }
  run(["read-tree", "HEAD"])
  run(["add", "-A", "--", ...PRODUCT_PATHS])
  const tree = spawnSync("git", ["-C", REPO_ROOT, "write-tree"], {
    encoding: "utf8",
    env,
    timeout: SUBPROCESS_TIMEOUT_MS,
  })
  expect(tree.status, tree.stderr).toBe(0)
  const treeSha = tree.stdout.trim()
  expect(treeSha).toMatch(/^[0-9a-f]{40}$/)
  const tarPath = join(scratch("rel16-src-tar-"), "src.tar")
  const archive = spawnSync(
    "git",
    ["-C", REPO_ROOT, "archive", "--format=tar", "-o", tarPath, treeSha],
    { encoding: "utf8", timeout: SUBPROCESS_TIMEOUT_MS }
  )
  expect(archive.status, archive.stderr).toBe(0)
  const untar = spawnSync("tar", ["-xf", tarPath, "-C", stageDir], {
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT_MS,
  })
  expect(untar.status, untar.stderr).toBe(0)
  return stageDir
}

function git(repo: string, args: string[], allowFail = false) {
  const r = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    timeout: SUBPROCESS_TIMEOUT_MS,
  })
  if (!allowFail && r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr}`)
  }
  return r
}

function initRepo(): string {
  const repo = scratch("rel16-fixture-repo-")
  git(repo, ["init", "-q", "-b", "main", "."])
  git(repo, ["config", "user.email", "rel16@example.test"])
  git(repo, ["config", "user.name", "rel16"])
  git(repo, ["config", "commit.gpgsign", "false"])
  return repo
}

function put(repo: string, rel: string, content: string, mode?: number) {
  const abs = join(repo, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  if (mode !== undefined) chmodSync(abs, mode)
}

function commitAll(repo: string, message: string): string {
  // -f: the fixture deliberately commits one path its own .gitignore matches.
  git(repo, ["add", "-A", "-f"])
  git(repo, ["commit", "-qm", message])
  return git(repo, ["rev-parse", "HEAD"]).stdout.trim()
}

function listTree(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) walk(join(dir, e.name), rel)
      else out.push(rel)
    }
  }
  walk(root, "")
  return out.sort()
}

// The fixture payload exercises every boundary class: runtime files, private
// dirs, dev-only paths, and a clean internal symlink.
function buildFixtureRepo(): { repo: string; sha1: string; sha2: string } {
  const repo = initRepo()
  put(repo, "package.json", JSON.stringify({
    name: "rel16-fixture-pkg",
    version: "0.0.0",
    files: ["bin", "src", "README.md", "LICENSE", "docs/quickstart.md", "package.json"],
    bin: { "rel16-fixture": "bin/cli.mjs" },
  }, null, 2))
  put(repo, "README.md", "# fixture readme\n")
  put(repo, "LICENSE", "MIT fixture\n")
  put(repo, "src/index.ts", "export const version = 'v1'\n")
  put(repo, "src/tool.sh", "#!/bin/sh\necho fixture\n", 0o755)
  // Tracked yet matched by the committed .gitignore: the same shape this
  // repository has for its own tracked `*.log` paths.
  put(repo, "src/tool.log", "fixture log bytes\n")
  put(repo, "bin/cli.mjs", "#!/usr/bin/env node\nif (process.argv[2] === '--version') console.log('0.0.0')\n", 0o755)
  put(repo, "docs/quickstart.md", "# quickstart doc\n")
  put(repo, "docs/agents/internal.md", "internal doc placeholder\n")
  put(repo, "test/ok.test.ts", "// fixture test\n")
  put(repo, ".planning/secret.md", "placeholder\n")
  put(repo, ".audit/run.md", "placeholder\n")
  put(repo, "AGENTS.md", "placeholder\n")
  put(repo, ".gitignore", "node_modules\n*.log\n")
  symlinkSync("./index.ts", join(repo, "src", "ok-link"))
  const sha1 = commitAll(repo, "v1")
  put(repo, "src/index.ts", "export const version = 'v2'\n")
  const sha2 = commitAll(repo, "v2")
  git(repo, ["update-ref", "refs/remotes/origin/main", sha2])
  return { repo, sha1, sha2 }
}

function materialize(repo: string, sha: string, dest: string): string {
  return materializeCandidateTree(repo, sha, dest, scratch("rel16-mat-scratch-"))
}

function materializeError(repo: string, sha: string, dest: string): { code: number; message: string } {
  try {
    materialize(repo, sha, dest)
  } catch (err) {
    if (err instanceof GateExit) return { code: err.code, message: err.message }
    throw err
  }
  throw new Error(`materialize unexpectedly succeeded for ${sha}`)
}

describe("REL-16 candidate materialization boundary", () => {
  test("materialize-pinned-bytes: the committed tree is bound byte-for-byte and HEAD drift plus a dirty working tree never leak", () => {
    const { repo, sha1, sha2 } = buildFixtureRepo()
    expect(sha1).not.toBe(sha2)

    // HEAD moved to sha2 AND the working tree is dirty — the materialized
    // tree must carry exactly sha1's committed bytes.
    put(repo, "src/index.ts", "export const version = 'dirty'\n")
    put(repo, "src/untracked.ts", "untracked placeholder\n")

    const dest = join(scratch("rel16-dest-"), "tree")
    const treeSha = materialize(repo, sha1, dest)

    expect(treeSha).toBe(git(repo, ["rev-parse", `${sha1}^{tree}`]).stdout.trim())
    expect(readFileSync(join(dest, "src/index.ts"), "utf8")).toBe("export const version = 'v1'\n")
    expect(existsSync(join(dest, "src/untracked.ts"))).toBe(false)
    expect(existsSync(join(dest, ".git"))).toBe(false)
    // The internal symlink materializes as a symlink.
    const linkStat = git(repo, ["ls-tree", sha1, "src/ok-link"])
    expect(linkStat.stdout).toContain("120000")
    const extracted = listTree(dest)
    expect(extracted).toContain("src/ok-link")
    // Private lanes materialize (the full tracked tree is the candidate) —
    // the npm-pack projection, not the export, owns what ships.
    expect(extracted).toContain(".planning/secret.md")
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("materialize-safety-guards: refuses nonempty, inside/containing-root, non-directory destinations before any write", () => {
    const { repo, sha2 } = buildFixtureRepo()

    // Nonempty destination: refused, never wiped.
    const occupied = join(scratch("rel16-occupied-"), "tree")
    mkdirSync(occupied, { recursive: true })
    writeFileSync(join(occupied, "stay.txt"), "keep me\n")
    const occ = materializeError(repo, sha2, occupied)
    expect(occ.code).toBe(1)
    expect(occ.message).toMatch(/not empty|refusing/i)
    expect(readFileSync(join(occupied, "stay.txt"), "utf8")).toBe("keep me\n")

    // Destination inside the source root and destination containing it.
    const inside = materializeError(repo, sha2, join(repo, "export-dest"))
    expect(inside.code).toBe(2)
    const containing = materializeError(repo, sha2, dirname(repo))
    expect(containing.code).toBe(2)

    // A symlink destination is not a real directory.
    const linkDest = join(scratch("rel16-link-dest-"), "link")
    symlinkSync(occupied, linkDest)
    const linkRes = materializeError(repo, sha2, linkDest)
    expect(linkRes.code).toBe(2)
    expect(linkRes.message).toMatch(/not a real directory/i)
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("materialize-safety-guards: refuses committed .gitattributes, gitlinks, unsafe member paths and escaping symlinks", () => {
    // .gitattributes: export-ignore/export-subst rewriting must never apply.
    const gaRepo = initRepo()
    put(gaRepo, "package.json", '{"name":"x","version":"0.0.0"}')
    put(gaRepo, "index.ts", "export {}\n")
    put(gaRepo, ".gitattributes", "*.ts export-ignore\n")
    const gaSha = commitAll(gaRepo, "attrs")
    const gaErr = materializeError(gaRepo, gaSha, join(scratch("rel16-ga-"), "tree"))
    expect(gaErr.code).toBe(1)
    expect(gaErr.message).toMatch(/gitattributes/i)

    // A committed gitlink (submodule) can never materialize cleanly.
    const glRepo = initRepo()
    put(glRepo, "package.json", '{"name":"x","version":"0.0.0"}')
    put(glRepo, "index.ts", "export {}\n")
    const someSha = commitAll(glRepo, "base")
    git(glRepo, ["update-index", "--add", "--cacheinfo", `160000,${someSha},vendor/sub`])
    // commitAll's `git add -A` would unstage the gitlink (no working-tree
    // dir backs it); commit the staged index entry directly.
    git(glRepo, ["commit", "-qm", "gitlink"])
    const glSha = git(glRepo, ["rev-parse", "HEAD"]).stdout.trim()
    const glErr = materializeError(glRepo, glSha, join(scratch("rel16-gl-"), "tree"))
    expect(glErr.code).toBe(1)
    expect(glErr.message).toMatch(/gitlink|submodule/i)

    // An unsafe member path (backslash/colon) is refused before writing.
    const usRepo = initRepo()
    put(usRepo, "package.json", '{"name":"x","version":"0.0.0"}')
    put(usRepo, "index.ts", "export {}\n")
    put(usRepo, "C:\\evil.ts", "export {}\n")
    const usSha = commitAll(usRepo, "unsafe")
    const usErr = materializeError(usRepo, usSha, join(scratch("rel16-us-"), "tree"))
    expect(usErr.code).toBe(1)
    expect(usErr.message).toMatch(/unsafe archive member/i)

    // A symlink whose target escapes the tree is refused after extraction.
    const esRepo = initRepo()
    put(esRepo, "package.json", '{"name":"x","version":"0.0.0"}')
    put(esRepo, "src/index.ts", "export {}\n")
    symlinkSync("../../etc/passwd", join(esRepo, "src", "escape"))
    const esSha = commitAll(esRepo, "escape")
    const esErr = materializeError(esRepo, esSha, join(scratch("rel16-es-"), "tree"))
    expect(esErr.code).toBe(1)
    expect(esErr.message).toMatch(/unsafe entries|symlink/i)
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("materialize-git-addressable: the materialized candidate tree carries its own repository whose tracked set equals the archive file set", () => {
    const { repo, sha1 } = buildFixtureRepo()
    const dest = join(scratch("rel16-gitaddr-"), "tree")
    materialize(repo, sha1, dest)

    // Without a repository of its own, a candidate test that reads the tree
    // root (`git -C . ls-files`) dies with "not a git repository", the
    // failure this helper exists to prevent.
    expect(initCandidateRepo(dest, sha1, repo)).toBe(
      git(repo, ["ls-tree", "-r", "--name-only", sha1]).stdout.trim().split("\n").length
    )

    const archiveFiles = git(repo, ["ls-tree", "-r", "-z", "--name-only", sha1])
      .stdout.split("\0")
      .filter((p) => p !== "")
      .sort()
    const tracked = git(dest, ["ls-files", "-z"]).stdout.split("\0").filter((p) => p !== "").sort()

    expect(tracked).toEqual(archiveFiles)
    // A tracked path the committed .gitignore matches must survive staging.
    expect(tracked).toContain("src/tool.log")
    expect(git(dest, ["rev-parse", "--verify", "HEAD"]).stdout.trim()).toMatch(/^[0-9a-f]{40}$/)
    // Candidate tests read the ambient history (`rev-parse HEAD^`), so HEAD
    // must carry a parent, and HEAD's tree must be the archive's own tree.
    expect(git(dest, ["rev-parse", "--verify", "HEAD^"]).stdout.trim()).toMatch(/^[0-9a-f]{40}$/)
    expect(git(dest, ["rev-parse", "HEAD^{tree}"]).stdout.trim()).toBe(
      git(repo, ["rev-parse", `${sha1}^{tree}`]).stdout.trim()
    )
    // Local only: the candidate repository never carries a remote.
    expect(git(dest, ["remote"]).stdout.trim()).toBe("")
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("package-projection-runtime-only: npm pack of the materialized product ships runtime files only and excludes tests, workflows and dev/release scripts", () => {
    const stageDir = stageCurrentProduct()
    const stagedFiles = listTree(stageDir)
    // The materialized candidate tree retains curated tests, workflows and
    // repo scripts — the pack projection, not the export, owns the boundary.
    for (const repoOnly of [
      "test/release-pipeline.test.ts",
      "test/support/timeouts.ts",
      "scripts/release-gate.ts",
      "scripts/verify-release-readback.ts",
      "scripts/scan-secrets.ts",
      ".github/workflows/ci.yml",
      ...(existsSync(join(REPO_ROOT, ".github/workflows/release-public.yml"))
        ? [".github/workflows/release-public.yml"]
        : []),
    ]) {
      expect(stagedFiles, `materialized stage missing ${repoOnly}`).toContain(repoOnly)
    }

    const packOut = join(scratch("rel16-pack-"), "out")
    mkdirSync(packOut, { recursive: true })
    const env = cleanSubprocessEnv({ stripRepoNodeModulesBin: true })
    const pack = spawnSync(NPX_BIN, ["pack", "--ignore-scripts", "--pack-destination", packOut], {
      cwd: stageDir,
      encoding: "utf8",
      env,
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(pack.status, pack.stderr).toBe(0)
    const tgz = readdirSync(packOut).find((f) => f.endsWith(".tgz"))
    expect(tgz).toBeDefined()

    const list = spawnSync("tar", ["-tzf", join(packOut, tgz!)], {
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(list.status, list.stderr).toBe(0)
    const members = list.stdout.trim().split("\n").sort()

    for (const runtimeMember of [
      "package/package.json",
      "package/index.ts",
      "package/tui.tsx",
      "package/src/gui.tsx",
      "package/src/tui/providers-dialog.tsx",
      "package/src/gui/providers-page.tsx",
      "package/native-delegate-provider.mjs",
      "package/bin/hmoc-steward-acp.mjs",
      "package/src/acp.ts",
      "package/src/opencode/plugin.ts",
      "package/src/opencode/provider-adapter.ts",
      "package/src/delegation/native-registration.ts",
      "package/src/delegation/server.ts",
      "package/README.md",
      "package/LICENSE",
      "package/SECURITY.md",
      "package/CHANGELOG.md",
      "package/docs/README.vi.md",
      "package/docs/quickstart.md",
      "package/docs/quickstart.vi.md",
      "package/docs/operations.md",
      "package/docs/operations.vi.md",
      "package/docs/support.md",
      "package/docs/support.vi.md",
      "package/docs/agent-install.md",
      "package/docs/agent-install.vi.md",
      "package/skills/hmoc-steward-acp-onboarding/SKILL.md",
    ]) {
      expect(members, `tarball missing runtime member ${runtimeMember}`).toContain(runtimeMember)
    }

    expect(members.filter((m) => m.startsWith("package/scripts/"))).toEqual([])
    expect(members.filter((m) => m.startsWith("package/test/"))).toEqual([])
    expect(members.filter((m) => m.startsWith("package/.github/"))).toEqual([])
    expect(members.filter((m) => m.startsWith("package/legacy/"))).toEqual([])
    for (const retired of [
      "package/src/settings-contract.ts",
      "package/src/settings-page.tsx",
      "package/src/delegation/delegate-tool.ts",
      "package/src/delegation/setup-steps.ts",
      "package/src/delegation/hivemind-doctor.ts",
      "package/src/wire-dialect-freebuff.ts",
      "package/src/protocol/v2-transport.ts",
      "package/src/protocol/negotiate.ts",
      "package/src/protocol/v2-request-bridge.ts",
      "package/src/protocol/v2-permission.ts",
      "package/src/protocol/v1-permission.ts",
    ]) {
      expect(members, `tarball must not include excluded ${retired}`).not.toContain(retired)
    }
    expect(
      members.filter((m) => FORBIDDEN_PACKED_PATH_RE.test(m.replace(/^package\//, ""))),
    ).toEqual([])
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("packed-payload-refuses-files-declared-excluded: an artifact carrying a path its own files negation removes is refused", () => {
    const extractDir = join(scratch("rel16-excl-"), "extract")
    const pkgDir = join(extractDir, "package")
    mkdirSync(join(pkgDir, "src"), { recursive: true })
    const files = ["index.ts", "!src/quarantined.ts"]
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "rel16-excluded-pkg", version: "0.0.0", files }),
    )
    writeFileSync(join(pkgDir, "src", "index.ts"), "export {}\n")
    writeFileSync(join(pkgDir, "src", "quarantined.ts"), "export {}\n")
    const res = verifyPackedArtifactPayload(
      extractDir,
      { name: "rel16-excluded-pkg", version: "0.0.0", files },
      { installDeps: () => ({ ok: true }) },
    )
    expect(res.ok).toBe(false)
    expect(res.diagnostics.join("\n")).toContain('declared "files" exclusions forbid: src/quarantined.ts')

    // **/<basename> exclusions match nested files at any depth.
    const nestedExtractDir = join(scratch("rel16-excl-glob-"), "extract")
    const nestedPkgDir = join(nestedExtractDir, "package")
    mkdirSync(join(nestedPkgDir, "src", "deep", "sub"), { recursive: true })
    const globFiles = ["index.ts", "src", "!**/AGENTS.md", "!**/GLOSSARY.md", "!**/internal-notes.txt"]
    writeFileSync(
      join(nestedPkgDir, "package.json"),
      JSON.stringify({ name: "rel16-excluded-glob-pkg", version: "0.0.0", files: globFiles }),
    )
    writeFileSync(join(nestedPkgDir, "index.ts"), "export {}\n")
    writeFileSync(join(nestedPkgDir, "src", "deep", "sub", "AGENTS.md"), "# nested\n")
    writeFileSync(join(nestedPkgDir, "src", "deep", "sub", "GLOSSARY.md"), "# nested\n")
    writeFileSync(join(nestedPkgDir, "src", "deep", "sub", "internal-notes.txt"), "notes\n")
    const globRes = verifyPackedArtifactPayload(
      nestedExtractDir,
      { name: "rel16-excluded-glob-pkg", version: "0.0.0", files: globFiles },
      { installDeps: () => ({ ok: true }) },
    )
    expect(globRes.ok).toBe(false)
    expect(globRes.diagnostics.join("\n")).toContain('declared "files" exclusions forbid:')
    expect(globRes.diagnostics.join("\n")).toContain("src/deep/sub/AGENTS.md")
    expect(globRes.diagnostics.join("\n")).toContain("src/deep/sub/GLOSSARY.md")
    expect(globRes.diagnostics.join("\n")).toContain("src/deep/sub/internal-notes.txt")
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("packed-payload-refuses-junk-ide-and-freebuff: refuses .DS_Store, .log, editor dirs, and quarantined src/wire-dialect-freebuff.ts", () => {
    for (const badRel of [
      "src/.DS_Store",
      "src/debug.log",
      ".kiro/steering/rule.md",
      ".cursor/rules.md",
      ".obsidian/workspace.json",
    ]) {
      const extractDir = join(scratch("rel16-forb-"), "extract")
      const pkgDir = join(extractDir, "package")
      mkdirSync(dirname(join(pkgDir, badRel)), { recursive: true })
      const files = ["index.ts", "src", badRel.split("/")[0] ?? badRel]
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "rel16-forb-pkg", version: "0.0.0", files }),
      )
      writeFileSync(join(pkgDir, "index.ts"), "export {}\n")
      writeFileSync(join(pkgDir, badRel), "junk\n")
      const res = verifyPackedArtifactPayload(
        extractDir,
        { name: "rel16-forb-pkg", version: "0.0.0", files },
        { installDeps: () => ({ ok: true }) },
      )
      expect(res.ok, `${badRel} must be refused`).toBe(false)
      expect(res.diagnostics.join("\n")).toContain(badRel)
    }

    const fbExtract = join(scratch("rel16-freebuff-"), "extract")
    const fbPkg = join(fbExtract, "package")
    mkdirSync(join(fbPkg, "src"), { recursive: true })
    writeFileSync(
      join(fbPkg, "package.json"),
      JSON.stringify({ name: "rel16-fb-pkg", version: "0.0.0", files: ["index.ts", "src"] }),
    )
    writeFileSync(join(fbPkg, "index.ts"), "export {}\n")
    writeFileSync(join(fbPkg, "src", "wire-dialect-freebuff.ts"), "export {}\n")
    const fbRes = verifyPackedArtifactPayload(
      fbExtract,
      { name: "rel16-fb-pkg", version: "0.0.0", files: ["index.ts", "src"] },
      { installDeps: () => ({ ok: true }) },
    )
    expect(fbRes.ok).toBe(false)
    expect(fbRes.diagnostics.join("\n")).toContain("quarantined surfaces")
    expect(fbRes.diagnostics.join("\n")).toContain("src/wire-dialect-freebuff.ts")
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("prep-smoke-isolated-pack-executes: real npm pack of the materialized candidate extracts and the CLI runs", () => {
    const { repo, sha1 } = buildFixtureRepo()
    const dest = join(scratch("rel16-export-"), "tree")
    materialize(repo, sha1, dest)

    const env = cleanSubprocessEnv({ stripRepoNodeModulesBin: true })
    const packOut = join(scratch("rel16-pack-"), "out")
    mkdirSync(packOut, { recursive: true })
    const pack = spawnSync(NPX_BIN, ["pack", "--pack-destination", packOut], {
      cwd: dest,
      encoding: "utf8",
      env,
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(pack.status, pack.stderr).toBe(0)
    const tgz = readdirSync(packOut).find((f) => f.endsWith(".tgz"))
    expect(tgz).toBeDefined()

    const list = spawnSync("tar", ["-tzf", join(packOut, tgz!)], {
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(list.status).toBe(0)
    const members = list.stdout.trim().split("\n")
    expect(members).toContain("package/bin/cli.mjs")
    expect(members).toContain("package/package.json")
    expect(members.some((m) => m.includes(".planning") || m.includes("AGENTS.md"))).toBe(false)

    const unpack = join(scratch("rel16-unpack-"), "u")
    mkdirSync(unpack, { recursive: true })
    const untar = spawnSync("tar", ["-xzf", join(packOut, tgz!), "-C", unpack], {
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(untar.status).toBe(0)
    const cli = join(unpack, "package", "bin", "cli.mjs")
    expect(existsSync(cli)).toBe(true)
    const ver = spawnSync("node", [cli, "--version"], {
      encoding: "utf8",
      env,
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(ver.status, ver.stderr).toBe(0)
    expect(ver.stdout.trim()).toBe("0.0.0")
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("npm-files-allowlist-boundary: package.json files entries resolve to tracked paths inside the canonical runtime set and never admit private lanes", () => {
    const pkgRaw = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      exports?: Record<string, unknown>
      files?: string[]
    }
    expect(pkgRaw.exports?.["./gui-experimental"]).toBe("./dist/gui-experimental.cjs")
    const listed = pkgRaw.files ?? []
    expect(listed).toContain("dist/gui-experimental.cjs")
    const entries = listed
      .filter((entry) => !entry.startsWith("!"))
      .map((entry) => entry.replace(/^\.\//, "").replace(/\/+$/, ""))
    const exclusions = listed
      .filter((entry) => entry.startsWith("!"))
      .map((entry) => entry.slice(1).replace(/^\.\//, "").replace(/\/+$/, ""))
    expect(entries.length).toBeGreaterThan(0)
    // docs/vi/README.md is a repository-only Vietnamese snapshot and must
    // never re-enter the npm projection; the public keep-set exclusion is
    // checked in test/docs-links.test.ts.
    expect(entries, "files must not admit repository-only docs/vi/README.md").not.toContain(
      "docs/vi/README.md",
    )
    expect(
      entries.some((entry) => "docs/vi/README.md".startsWith(`${entry}/`)),
      "a files directory entry must not cover repository-only docs/vi/README.md",
    ).toBe(false)

    // Single-sourced canonical runtime set and forbidden-path regex from release-gate.ts.
    const CANONICAL = new Set<string>(CANONICAL_RUNTIME_FILES)
    expect(
      CANONICAL.has("docs/vi/README.md"),
      "the canonical runtime set must exclude the repository-only docs/vi/README.md",
    ).toBe(false)
    for (const entry of entries) {
      // An entry is admissible when it is itself canonical or sits inside a
      // canonical directory (e.g. files may narrow "dist" to "dist/tui.js").
      const admissible = [...CANONICAL].some((c) => entry === c || entry.startsWith(`${c}/`))
      expect(admissible, `files entry ${entry} outside canonical runtime set`).toBe(true)
    }

    const tracked = spawnSync("git", ["-C", REPO_ROOT, "ls-files", "-z"], {
      encoding: "utf8",
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(tracked.status, tracked.stderr).toBe(0)
    const trackedPaths = tracked.stdout.split("\0").filter((p) => p.length > 0)

    const isPublicCheckout =
      !existsSync(join(REPO_ROOT, "AGENTS.md")) && !existsSync(join(REPO_ROOT, ".publicignore"))

    // A negated entry is an exclusion of authored bytes: it must stay inside
    // the canonical runtime set (or be a valid **/<basename> pattern) and match
    // tracked paths. In a public checkout (where AGENTS.md and .publicignore
    // are absent), absent AGENTS.md/GLOSSARY.md negations are exempted to match
    // scripts/local-build.mjs.
    for (const entry of exclusions) {
      if (entry.startsWith("**/")) {
        const base = entry.slice(3)
        expect(
          base.length > 0 && !base.includes("/") && !/[*?]/.test(base),
          `files exclusion !${entry} must be a valid **/<basename> pattern`,
        ).toBe(true)
        if (isPublicCheckout && (base === "AGENTS.md" || base === "GLOSSARY.md")) {
          continue
        }
        expect(
          trackedPaths.some((p) => matchesDeclaredExclusion(p, entry)),
          `files exclusion !${entry} matches no tracked path`,
        ).toBe(true)
        continue
      }
      const admissible = [...CANONICAL].some((c) => entry === c || entry.startsWith(`${c}/`))
      expect(admissible, `files exclusion ${entry} outside canonical runtime set`).toBe(true)
      if (isPublicCheckout && /^src\/(?:.+\/)?(?:AGENTS|GLOSSARY)\.md$/.test(entry)) {
        continue
      }
      expect(trackedPaths, `files exclusion ${entry} is not a tracked path`).toContain(entry)
    }

    for (const entry of entries) {
      // Every entry resolves to a real tracked path; directories expand to
      // their tracked closure which must carry no forbidden member outside the
      // declared `!` exclusions.
      const covered = trackedPaths.filter((p) => p === entry || p.startsWith(`${entry}/`))
      if (covered.length === 0) {
        if (existsSync(join(REPO_ROOT, entry))) continue
        // Untracked and absent on disk is only admissible for a generated
        // artifact (e.g. dist/tui.js built by prepack) — proven by
        // git-ignore, never by guessing at the path name.
        const ignored = git(REPO_ROOT, ["check-ignore", "-q", entry], true)
        expect(ignored.status, `files entry ${entry} is untracked and not a generated artifact`).toBe(0)
        continue
      }
      for (const p of covered) {
        if (exclusions.some((ex) => matchesDeclaredExclusion(p, ex))) continue
        expect(FORBIDDEN_PACKED_PATH_RE.test(p), `files entry ${entry} admits forbidden path ${p}`).toBe(false)
      }
    }
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("rel16-retired-machinery-gone: provenance signing and the legacy public-export workflow carry no tracked bytes", () => {
    // scripts/sync-public.sh and .publicignore are NOT retired: REL-16 revives
    // them as the docs-only public-allowlist-v2 boundary, owned and covered by
    // test/sync-public.test.ts. What stays gone is the v1 source-export leg —
    // the legacy publish workflow and provenance-signing machinery.
    for (const retired of [
      "scripts/sign-release-provenance.ts",
      "test/release-signing.test.ts",
      ".github/workflows/publish-public.yml",
    ]) {
      const tracked = git(REPO_ROOT, ["ls-files", "--error-unmatch", retired], true)
      expect(tracked.status, `${retired} is still tracked`).not.toBe(0)
      expect(existsSync(join(REPO_ROOT, retired))).toBe(false)
    }

    const releasePublicPath = join(REPO_ROOT, ".github/workflows/release-public.yml")
    if (existsSync(releasePublicPath)) {
      const canonicalWorkflow = readFileSync(releasePublicPath, "utf8")
      const canonicalNoComments = canonicalWorkflow.replace(/^[ \t]*#.*$/gm, "")
      expect(canonicalWorkflow).toContain("name: release")
      expect(canonicalWorkflow).toContain("bun install --frozen-lockfile")
      expect(canonicalNoComments).not.toContain("id-token")
      expect(canonicalNoComments).not.toContain("--provenance")
      expect(canonicalNoComments).not.toMatch(/git\s+push\b[^\n]*(--force|-f)\b/)
    }
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("rel08-frozen-lockfile-materialize-gate: release-gate verify enforces --frozen-lockfile on the materialized tree while keeping packed-tar smoke lockfile-free", () => {
    const repo = initRepo()
    put(repo, "index.ts", "export const version = '0.0.0';\n")
    put(repo, "bin/local-dep/package.json",
      JSON.stringify({ name: "local-dep", version: "1.0.0", main: "index.js" }, null, 2))
    put(repo, "bin/local-dep/index.js", "export const ok = 1;\n")
    put(repo, "bin/cli.mjs", "#!/usr/bin/env node\nif (process.argv[2] === '--version') console.log('0.0.0')\n", 0o755)
    put(repo, "src/cross-os-platform.mjs", readFileSync(join(REPO_ROOT, "src/cross-os-platform.mjs"), "utf8"))
    put(repo, "src/cross-os-archive.mjs", readFileSync(join(REPO_ROOT, "src/cross-os-archive.mjs"), "utf8"))
    put(repo, "src/cross-os-process.mjs", readFileSync(join(REPO_ROOT, "src/cross-os-process.mjs"), "utf8"))
    put(repo, "scripts/scan-secrets.ts", readFileSync(join(REPO_ROOT, "scripts/scan-secrets.ts"), "utf8"))
    put(repo, "tui.tsx", "export const t = 1;\n")
    put(
      repo,
      "package.json",
      JSON.stringify(
        {
          name: "rel08-fixture-pkg",
          version: "0.0.0",
          type: "module",
          main: "index.ts",
          exports: { ".": "./index.ts", "./tui": "./tui.tsx", "./package.json": "./package.json" },
          files: ["index.ts", "tui.tsx", "bin", "package.json"],
          bin: { "rel08-fixture": "bin/cli.mjs" },
          dependencies: { "local-dep": "file:./bin/local-dep" },
          scripts: { typecheck: 'bun -e "process.exit(0)"', test: "bun test" },
        },
        null,
        2,
      ),
    )
    put(repo, "test/ok.test.ts",
      'import { expect, test } from "bun:test";\ntest("ok", () => { expect(1).toBe(1); });\n')
    // Commit a drifted bun.lock that omits local-dep: unfrozen `bun install`
    // silently mutates the lockfile and passes, whereas `bun install
    // --frozen-lockfile` fails `fresh_deps`.
    put(repo, "bun.lock",
      '{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": {\n      "name": "rel08-fixture-pkg"\n    }\n  },\n  "packages": {}\n}\n')
    const driftedSha = commitAll(repo, "drifted-lockfile")
    git(repo, ["update-ref", "refs/remotes/origin/main", driftedSha])

    const env = cleanSubprocessEnv()
    const releaseGateScript = join(REPO_ROOT, "scripts", "release-gate.ts")

    const driftedWork = scratch("rel08-drifted-")
    const driftedManifestPath = join(driftedWork, "manifest.json")
    const driftedRes = spawnSync(
      "bun",
      [
        releaseGateScript,
        "verify",
        "--sha",
        driftedSha,
        "--root",
        repo,
        "--materialize",
        join(driftedWork, "tree"),
        "--out",
        driftedManifestPath,
        "--tarball",
        join(driftedWork, "package.tgz"),
        "--require-main",
      ],
      { cwd: repo, encoding: "utf8", env, timeout: SUBPROCESS_TIMEOUT_MS },
    )
    const driftedManifest = JSON.parse(readFileSync(driftedManifestPath, "utf8")) as {
      gates: Record<string, string>
    }
    expect(driftedManifest.gates.fresh_deps).toBe("fail")
    expect(driftedRes.status).toBe(1)

    // Sync bun.lock with package.json and re-verify: the materialized tree
    // passes `bun install --frozen-lockfile` and the unpacked tarball (which
    // ships no lockfile) still passes `pack_smoke: "pass"`.
    const lockSync = spawnSync("bun", ["install", "--lockfile-only"], {
      cwd: repo,
      encoding: "utf8",
      env,
      timeout: SUBPROCESS_TIMEOUT_MS,
    })
    expect(lockSync.status, lockSync.stderr).toBe(0)
    const lockedSha = commitAll(repo, "synced-lockfile")
    git(repo, ["update-ref", "refs/remotes/origin/main", lockedSha])

    const lockedWork = scratch("rel08-locked-")
    const lockedManifestPath = join(lockedWork, "manifest.json")
    const lockedRes = spawnSync(
      "bun",
      [
        releaseGateScript,
        "verify",
        "--sha",
        lockedSha,
        "--root",
        repo,
        "--materialize",
        join(lockedWork, "tree"),
        "--out",
        lockedManifestPath,
        "--tarball",
        join(lockedWork, "package.tgz"),
        "--require-main",
      ],
      { cwd: repo, encoding: "utf8", env, timeout: SUBPROCESS_TIMEOUT_MS },
    )
    expect(lockedRes.status, lockedRes.stderr).toBe(0)
    const lockedManifest = JSON.parse(readFileSync(lockedManifestPath, "utf8")) as {
      gates: Record<string, string>
    }
    expect(lockedManifest.gates.fresh_deps).toBe("pass")
    expect(lockedManifest.gates.pack_smoke).toBe("pass")
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("build-npm-rootdir-babel-resolution: buildGuiBundle resolves Babel from the target rootDir rather than scripts/build-npm.ts", async () => {
    const targetRoot = scratch("build-npm-rootdir-")
    mkdirSync(join(targetRoot, "node_modules", "@babel", "core"), { recursive: true })
    writeFileSync(join(targetRoot, "package.json"), JSON.stringify({ name: "target-root", version: "0.0.0" }))
    writeFileSync(
      join(targetRoot, "node_modules", "@babel", "core", "package.json"),
      JSON.stringify({ name: "@babel/core", version: "0.0.0", main: "index.js" }),
    )
    writeFileSync(
      join(targetRoot, "node_modules", "@babel", "core", "index.js"),
      'throw new Error("RESOLVED_BABEL_FROM_TARGET_ROOT_DIR")\n',
    )

    await expect(buildGuiBundle({ rootDir: targetRoot })).rejects.toThrow("RESOLVED_BABEL_FROM_TARGET_ROOT_DIR")
  }, PUBLIC_EXPORT_TIMEOUT_MS)

  test("build-npm-declared-dependencies: every bare package imported or loaded by scripts/build-npm.ts is declared in package.json", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const declared = new Set<string>([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ])
    const src = readFileSync(join(REPO_ROOT, "scripts", "build-npm.ts"), "utf8")
    const bareSpecifiers = new Set<string>()
    for (const pattern of [
      /(?:import|export)\s[^'";]*?from\s*["']([^"']+)["']/g,
      /loadUnknownCjs\s*\(\s*[^,]+,\s*["']([^"']+)["']\s*\)/g,
      /Bun\.resolveSync\s*\(\s*["']([^"']+)["']/g,
    ]) {
      for (const match of src.matchAll(pattern)) {
        const spec = match[1] ?? ""
        if (!spec || spec.startsWith(".") || spec.startsWith("node:") || spec === "bun") continue
        const pkgName = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!
        bareSpecifiers.add(pkgName)
      }
    }
    expect([...bareSpecifiers].sort()).toEqual([
      "@babel/core",
      "@babel/preset-typescript",
      "@opencode/plugin",
      "@opentui/solid",
      "babel-preset-solid",
    ])
    for (const pkgName of bareSpecifiers) {
      expect(declared.has(pkgName), `scripts/build-npm.ts uses undeclared package ${pkgName}`).toBe(true)
    }
  }, PUBLIC_EXPORT_TIMEOUT_MS)
})
