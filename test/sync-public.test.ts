// REL-16: the public repository boundary tool — scripts/sync-public.sh
// drives the historical audited prune (.audit/2026-10-22-production-cleanup/
// public-prune.json) and the full-source public sync bound by the
// HEAD-committed .publicignore manifest (public-source-manifest-v3). Fixture
// repos are owned tiny git repos built under os.tmpdir() at runtime; no
// network, no push, no real credentials.
import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { computeCandidatePublicProjection, type PublicProjectedBlob } from "../scripts/release-gate"
import {
  FORBIDDEN_PUBLIC_REPO_RE,
  PUBLIC_REPO_REQUIRED_DOCS,
  PUBLIC_REPO_REQUIRED_GITHUB,
  PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES,
  PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL,
  PUBLIC_REPO_REQUIRED_ROOT,
  PUBLIC_REPO_REQUIRED_SCRIPTS,
  PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR,
  PUBLIC_REPO_REQUIRED_WORKFLOWS,
} from "../scripts/verify-release-readback"
import { RELEASE_PIPELINE_TIMEOUT_MS } from "./support/timeouts"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
const SCRIPT = join(REPO_ROOT, "scripts", "sync-public.sh")
const REAL_MANIFEST = join(
  REPO_ROOT,
  ".audit/2026-10-22-production-cleanup/public-prune.json",
)
const PUBLICIGNORE_PATH = join(REPO_ROOT, ".publicignore")
const HAS_SYNC_SCRIPT = existsSync(SCRIPT)
const HAS_REAL_MANIFEST = existsSync(REAL_MANIFEST)
const HAS_PUBLICIGNORE = existsSync(PUBLICIGNORE_PATH)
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
  const repo = scratch("rel16-sync-fixture-")
  git(repo, ["init", "-q", "-b", "main", "."])
  git(repo, ["config", "user.email", "rel16@example.test"])
  git(repo, ["config", "user.name", "rel16"])
  git(repo, ["config", "commit.gpgsign", "false"])
  return repo
}

function put(repo: string, rel: string, content: string) {
  const abs = join(repo, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
}

function commitAll(repo: string, message: string): string {
  git(repo, ["add", "-A"])
  git(repo, ["commit", "-qm", message])
  return git(repo, ["rev-parse", "HEAD"]).stdout.trim()
}

function lsFiles(repo: string): string[] {
  return git(repo, ["ls-files", "-z"]).stdout.split("\0").filter((p) => p !== "").sort()
}

interface FixtureManifest {
  keep: string[]
  del: string[]
  head: string
}
function writeManifest(dir: string, m: FixtureManifest): string {
  const path = join(dir, "prune.json")
  writeFileSync(
    path,
    JSON.stringify(
      {
        schema: "public-prune/v1",
        repository: "fixture/public",
        expected_head: m.head,
        prune_ready: true,
        counts: { keep: m.keep.length, delete: m.del.length, defer: 0 },
        keep: m.keep.map((p) => ({ path: p, reason: "fixture keep" })),
        delete: m.del.map((p) => ({ path: p, reason: "fixture delete" })),
        defer: [],
      },
      null,
      2,
    ),
  )
  return path
}

// A miniature public checkout: the audited keep files plus the delete set.
function buildPublicRepo(): { repo: string; keep: string[]; del: string[]; head: string } {
  const repo = initRepo()
  const keep = ["README.md", "LICENSE", "docs/quickstart.md"]
  const del = [
    "src/index.ts",
    "package.json",
    "test/ok.test.ts",
    ".github/workflows/ci.yml",
    "bin/cli.mjs",
  ]
  // The fixture README links only inside its own keep set.
  put(repo, "README.md", "# pub\nsee [guide](docs/quickstart.md)\n")
  put(repo, "LICENSE", "MIT\n")
  put(repo, "docs/quickstart.md", "# quickstart\n")
  for (const p of del) put(repo, p, "payload\n")
  const head = commitAll(repo, "public head")
  return { repo, keep, del, head }
}

function runScript(args: string[], cwd: string) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  env.SYNC_PUBLIC_BUN = process.execPath
  for (const k of Object.keys(env)) {
    if (/^(NPM_TOKEN|NODE_AUTH_TOKEN|GH_TOKEN|GITHUB_TOKEN)/.test(k)) delete env[k]
  }
  return spawnSync("bash", [SCRIPT, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: RELEASE_PIPELINE_TIMEOUT_MS,
  })
}

describe.skipIf(!HAS_SYNC_SCRIPT)("REL-16 sync-public prune (audited docs-only delete)", () => {
  test("dry-run prints the exact audited split and changes nothing", () => {
    const { repo, keep, del, head } = buildPublicRepo()
    const manifest = writeManifest(scratch("rel16-mf-"), { keep, del, head })
    const res = runScript(["prune", repo, "--manifest", manifest], REPO_ROOT)
    expect(res.status, res.stderr + res.stdout).toBe(0)
    expect(res.stdout).toContain(`keep ${keep.length}`)
    expect(res.stdout).toContain(`delete ${del.length}`)
    for (const p of del) expect(res.stdout).toContain(p)
    // Dry run wrote nothing: every file still present, index untouched.
    for (const p of [...keep, ...del]) {
      expect(existsSync(join(repo, p)), `${p} vanished during dry run`).toBe(true)
    }
    expect(git(repo, ["status", "--porcelain"]).stdout.trim()).toBe("")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("apply lands one forward commit: delete set gone, keep bytes and links intact", () => {
    const { repo, keep, del, head } = buildPublicRepo()
    const manifest = writeManifest(scratch("rel16-mf-"), { keep, del, head })
    const keptOids = new Map(keep.map((p) => [p, git(repo, ["rev-parse", `HEAD:${p}`]).stdout.trim()]))
    const res = runScript(["prune", repo, "--manifest", manifest, "--apply"], REPO_ROOT)
    expect(res.status, res.stderr + res.stdout).toBe(0)
    expect(lsFiles(repo)).toEqual([...keep].sort())
    for (const p of del) expect(existsSync(join(repo, p))).toBe(false)
    // Forward-only: exactly one new commit whose parent is the audited head.
    expect(git(repo, ["rev-parse", "HEAD^"]).stdout.trim()).toBe(head)
    expect(git(repo, ["rev-list", "--count", `${head}..HEAD`]).stdout.trim()).toBe("1")
    // Kept bytes unchanged.
    for (const [p, oid] of keptOids) {
      expect(git(repo, ["rev-parse", `HEAD:${p}`]).stdout.trim(), `${p} bytes changed`).toBe(oid)
    }
    expect(git(repo, ["status", "--porcelain"]).stdout.trim()).toBe("")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("fails closed: head drift, unlisted tracked path, missing keep/delete entries, dirty tree, symlinked checkout", () => {
    const { repo, keep, del, head } = buildPublicRepo()

    // Live-head guard: a manifest pinned at a foreign head aborts.
    const driftManifest = writeManifest(scratch("rel16-mf-"), {
      keep, del, head: "0".repeat(40),
    })
    const drifted = runScript(["prune", repo, "--manifest", driftManifest], REPO_ROOT)
    expect(drifted.status).toBe(1)
    expect(drifted.stderr + drifted.stdout).toMatch(/head/i)

    // Forbidden path cannot ship: a tracked path absent from both audited lists refuses.
    const blindManifest = writeManifest(scratch("rel16-mf-"), {
      keep, del: del.slice(1), head,
    })
    const blind = runScript(["prune", repo, "--manifest", blindManifest, "--apply"], REPO_ROOT)
    expect(blind.status).toBe(1)
    expect(blind.stderr + blind.stdout).toContain(del[0]!)
    expect(lsFiles(repo).length).toBe(keep.length + del.length)

    // A keep path missing from the tree refuses; so does a delete path.
    const missingKeep = writeManifest(scratch("rel16-mf-"), {
      keep: [...keep, "docs/absent.md"], del, head,
    })
    expect(runScript(["prune", repo, "--manifest", missingKeep], REPO_ROOT).status).toBe(1)
    const missingDel = writeManifest(scratch("rel16-mf-"), {
      keep, del: [...del, "scripts/absent.sh"], head,
    })
    expect(runScript(["prune", repo, "--manifest", missingDel], REPO_ROOT).status).toBe(1)

    // Dirty tree (untracked file and unstaged keep edit both refuse).
    put(repo, "stray.txt", "untracked\n")
    const dirty = runScript(["prune", repo, "--manifest", manifestPathFor(keep, del, head)], REPO_ROOT)
    expect(dirty.status).toBe(1)
    expect(dirty.stderr + dirty.stdout).toMatch(/dirty|clean/i)
    rmSync(join(repo, "stray.txt"))
    writeFileSync(join(repo, "LICENSE"), "dirty\n")
    const dirty2 = runScript(["prune", repo, "--manifest", manifestPathFor(keep, del, head)], REPO_ROOT)
    expect(dirty2.status).toBe(1)
    git(repo, ["checkout", "--", "LICENSE"])

    // A symlinked checkout argument is refused.
    const linkDir = join(scratch("rel16-link-co-"), "co")
    symlinkSync(repo, linkDir)
    const linkRes = runScript(["prune", linkDir, "--manifest", manifestPathFor(keep, del, head)], REPO_ROOT)
    expect(linkRes.status).toBe(1)
    expect(lsFiles(repo).length).toBe(keep.length + del.length)
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("fails closed: kept doc linking outside the keep set refuses before any delete", () => {
    const repo = initRepo()
    put(repo, "README.md", "# pub\nsee [ops](docs/operations.md)\n")
    put(repo, "LICENSE", "MIT\n")
    put(repo, "docs/operations.md", "# ops\n")
    put(repo, "src/x.ts", "export {}\n")
    const head = commitAll(repo, "head")
    // The manifest keeps README but prunes docs/operations.md: the README
    // link would dangle — a real gate the audit's link condition owns.
    const manifest = writeManifest(scratch("rel16-mf-"), {
      keep: ["README.md", "LICENSE"],
      del: ["docs/operations.md", "src/x.ts"],
      head,
    })
    const res = runScript(["prune", repo, "--manifest", manifest, "--apply"], REPO_ROOT)
    expect(res.status).toBe(1)
    expect(res.stderr + res.stdout).toMatch(/link|resolve/i)
    expect(lsFiles(repo)).toContain("docs/operations.md")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test.skipIf(!HAS_REAL_MANIFEST)("the real audited manifest binds 76a4813…: a foreign checkout fails the live-head guard", () => {
    const { repo } = buildPublicRepo()
    const res = runScript(["prune", repo, "--manifest", REAL_MANIFEST], REPO_ROOT)
    expect(res.status).toBe(1)
    expect(res.stderr + res.stdout).toContain("76a4813d681f7cf6646ca110b5007fcac616c8b5")
    expect(git(repo, ["status", "--porcelain"]).stdout.trim()).toBe("")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("the script carries no history-rewrite or remote primitives", () => {
    const body = readFileSync(SCRIPT, "utf8")
    for (const forbidden of [
      /git\s+push\b/,
      /--force\b/,
      /update-ref\b/,
      /rebase\b/,
      /reset\s+--hard/,
      /git\s+tag\b/,
      /git\s+checkout\s+-f/,
    ]) {
      expect(body, `sync-public.sh carries forbidden primitive ${forbidden}`).not.toMatch(forbidden)
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)
})

function manifestPathFor(keep: string[], del: string[], head: string): string {
  return writeManifest(scratch("rel16-mf-"), { keep, del, head })
}

function putWithMode(repo: string, rel: string, content: string, mode?: number) {
  put(repo, rel, content)
  if (mode !== undefined) chmodSync(join(repo, rel), mode)
}

// Build a dev-side source repo carrying a committed v3 .publicignore.
function buildSourceRepoV3(opts: {
  rules: string[]
  files: Record<string, string | { content: string; mode?: number }>
}): { repo: string; head: string } {
  const repo = initRepo()
  put(
    repo,
    ".publicignore",
    [
      "# .publicignore — public full-source boundary manifest",
      "# format: public-source-manifest-v3",
      "",
      ...opts.rules,
      "",
    ].join("\n"),
  )
  for (const [p, entry] of Object.entries(opts.files)) {
    if (typeof entry === "string") put(repo, p, entry)
    else putWithMode(repo, p, entry.content, entry.mode)
  }
  const head = commitAll(repo, "source head")
  return { repo, head }
}

function stagedProjection(repo: string): Map<string, PublicProjectedBlob> {
  const raw = git(repo, ["ls-files", "--stage", "-z"]).stdout
  const out = new Map<string, PublicProjectedBlob>()
  for (const rec of raw.split("\0")) {
    if (!rec) continue
    const tab = rec.indexOf("\t")
    if (tab === -1) throw new Error(`malformed ls-files --stage record: ${rec}`)
    const [mode, sha] = rec.slice(0, tab).split(" ")
    if ((mode !== "100644" && mode !== "100755") || !sha) {
      throw new Error(`unexpected staged entry: ${rec}`)
    }
    out.set(rec.slice(tab + 1), { sha: sha.toLowerCase(), mode })
  }
  const sorted = new Map<string, PublicProjectedBlob>()
  for (const key of [...out.keys()].sort()) {
    const val = out.get(key)
    if (val) sorted.set(key, val)
  }
  return sorted
}

describe.skipIf(!HAS_SYNC_SCRIPT)("REL-16 sync-public sync (public-source-manifest-v3)", () => {
  test("extracts strictly from HEAD, removes stale tracked files, applies ! exclusions, preserves 0755 modes, and stages without committing", () => {
    const src = buildSourceRepoV3({
      rules: [
        "README.md",
        ".github/FUNDING.yml",
        ".github/workflows/triage-public-issues.yml",
        ".github/ISSUE_TEMPLATE/config.yml",
        ".github/ISSUE_TEMPLATE/bug_report.yml",
        ".github/ISSUE_TEMPLATE/harness_compat_conflict.yml",
        "skills/hmoc-steward-acp-onboarding/SKILL.md",
        "bin/",
        "src/",
        "test/",
        "!**/AGENTS.md",
        "!**/GLOSSARY.md",
        "!**/.DS_Store",
      ],
      files: {
        "README.md": "# committed readme\n",
        ".github/FUNDING.yml": "ko_fi: shynlee04\n",
        ".github/workflows/triage-public-issues.yml": "name: triage-public-issues\n",
        ".github/ISSUE_TEMPLATE/config.yml": "blank_issues_enabled: false\n",
        ".github/ISSUE_TEMPLATE/bug_report.yml": "name: Bug report\n",
        ".github/ISSUE_TEMPLATE/harness_compat_conflict.yml": "name: Harness conflict\n",
        ".github/workflows/nightly-upstream-alignment.yml": "name: nightly-upstream-alignment\n",
        "scripts/check-upstream-versions.ts": "export {}\n",
        "skills/hmoc-steward-acp-onboarding/SKILL.md": "---\nname: hmoc-steward-acp-onboarding\n---\n",
        "skills/system/run-workflow/SKILL.md": "# internal dev skill\n",
        "bin/hmoc-steward-acp.mjs": { content: "#!/usr/bin/env node\nconsole.log('0.7.0')\n", mode: 0o755 },
        "src/index.ts": "export const ok = true\n",
        "src/AGENTS.md": "# internal agent instructions\n",
        "src/core/GLOSSARY.md": "# internal core glossary\n",
        "src/.DS_Store": "finder junk\n",
        "test/smoke.test.ts": "export const pass = true\n",
        "PROJECT.md": "# internal project tracker\n",
        ".planning/SPEC.md": "# private spec\n",
        "scripts/sync-public.sh": "#!/bin/sh\n",
      },
    })

    // Uncommitted working-tree edits and untracked files in src must never leak.
    writeFileSync(join(src.repo, "src/index.ts"), "export const ok = 'dirty-uncommitted'\n")
    writeFileSync(join(src.repo, "src/uncommitted.ts"), "export const leaked = true\n")

    const pub = initRepo()
    put(pub, "README.md", "old readme\n")
    put(pub, "docs/hosted-cli.md", "retired doc\n")
    put(pub, "legacy/obsolete.ts", "stale tracked file\n")
    commitAll(pub, "prior public head")

    const preHead = git(pub, ["rev-parse", "HEAD"]).stdout.trim()
    const res = runScript(["sync", src.repo, pub], REPO_ROOT)
    expect(res.status, res.stderr + res.stdout).toBe(0)

    // HEAD-only extraction: committed bytes landed, dirty working tree ignored.
    expect(readFileSync(join(pub, "src/index.ts"), "utf8")).toBe("export const ok = true\n")
    expect(existsSync(join(pub, "src/uncommitted.ts"))).toBe(false)
    // Allowlisted onboarding skill, FUNDING.yml, public triage workflow, and issue templates landed.
    expect(existsSync(join(pub, ".github/FUNDING.yml"))).toBe(true)
    expect(existsSync(join(pub, ".github/workflows/triage-public-issues.yml"))).toBe(true)
    expect(existsSync(join(pub, ".github/ISSUE_TEMPLATE/config.yml"))).toBe(true)
    expect(existsSync(join(pub, ".github/ISSUE_TEMPLATE/bug_report.yml"))).toBe(true)
    expect(existsSync(join(pub, ".github/ISSUE_TEMPLATE/harness_compat_conflict.yml"))).toBe(true)
    expect(existsSync(join(pub, "skills/hmoc-steward-acp-onboarding/SKILL.md"))).toBe(true)
    // Stale tracked files removed.
    expect(existsSync(join(pub, "docs/hosted-cli.md"))).toBe(false)
    expect(existsSync(join(pub, "legacy/obsolete.ts"))).toBe(false)
    // Excluded paths & non-allowlisted dev files omitted.
    expect(existsSync(join(pub, ".github/workflows/nightly-upstream-alignment.yml"))).toBe(false)
    expect(existsSync(join(pub, "scripts/check-upstream-versions.ts"))).toBe(false)
    expect(existsSync(join(pub, "src/AGENTS.md"))).toBe(false)
    expect(existsSync(join(pub, "src/core/GLOSSARY.md"))).toBe(false)
    expect(existsSync(join(pub, "src/.DS_Store"))).toBe(false)
    expect(existsSync(join(pub, "skills/system/run-workflow/SKILL.md"))).toBe(false)
    expect(existsSync(join(pub, "PROJECT.md"))).toBe(false)
    expect(existsSync(join(pub, ".planning/SPEC.md"))).toBe(false)
    expect(existsSync(join(pub, "scripts/sync-public.sh"))).toBe(false)
    // Executable mode 0o755 preserved.
    if (process.platform !== "win32") {
      expect(statSync(join(pub, "bin/hmoc-steward-acp.mjs")).mode & 0o777).toBe(0o755)
    }
    // Staged for review, never committed by sync-public.sh.
    expect(git(pub, ["rev-parse", "HEAD"]).stdout.trim()).toBe(preHead)
    const staged = git(pub, ["diff", "--cached", "--name-only"]).stdout.trim().split("\n")
    expect(staged).toContain("src/index.ts")
    expect(staged).toContain("docs/hosted-cli.md")
    expect(git(pub, ["log", "--format=%s", "-1"]).stdout.trim()).toBe("prior public head")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("fails closed: missing/v1/v2/invalid-grammar allowlist, FORBIDDEN_PUBLIC_RE path, missing HEAD path, symlink, dirty pub, and scan-secrets failure", () => {
    const validSrc = buildSourceRepoV3({
      rules: ["README.md"],
      files: { "README.md": "# clean\n" },
    })

    // Dirty public checkout refuses.
    const dirtyPub = initRepo()
    put(dirtyPub, "README.md", "# clean\n")
    commitAll(dirtyPub, "clean")
    put(dirtyPub, "untracked.txt", "dirty\n")
    expect(runScript(["sync", validSrc.repo, dirtyPub], REPO_ROOT).status).toBe(1)

    const cleanPub = initRepo()
    put(cleanPub, "README.md", "# clean\n")
    commitAll(cleanPub, "clean")

    // Missing .publicignore in source HEAD refuses.
    const noManifest = initRepo()
    put(noManifest, "README.md", "# x\n")
    commitAll(noManifest, "no allowlist")
    expect(runScript(["sync", noManifest, cleanPub], REPO_ROOT).status).toBe(1)

    // Retired v1 & v2 markers fail closed.
    for (const marker of ["# format: public-allowlist-v1", "# format: public-allowlist-v2"]) {
      const legacySrc = initRepo()
      put(legacySrc, ".publicignore", `${marker}\nREADME.md\n`)
      put(legacySrc, "README.md", "# x\n")
      commitAll(legacySrc, "retired marker")
      const r = runScript(["sync", legacySrc, cleanPub], REPO_ROOT)
      expect(r.status).toBe(1)
      expect(r.stderr + r.stdout).toContain("public-source-manifest-v3")
    }

    // Disallowed directory rules (docs/, scripts/, .github/, skills/) and globs fail closed.
    for (const badRule of ["docs/", "scripts/", ".github/", "skills/", "src/*.ts", "../README.md", "/README.md", "!**/README.md"]) {
      const badSrc = initRepo()
      put(badSrc, ".publicignore", `# format: public-source-manifest-v3\n${badRule}\n`)
      put(badSrc, "README.md", "# x\n")
      commitAll(badSrc, "bad rule")
      expect(runScript(["sync", badSrc, cleanPub], REPO_ROOT).status).toBe(1)
    }

    // FORBIDDEN_PUBLIC_RE refuses forbidden exact paths even if allowlisted.
    for (const forbidden of [
      "AGENTS.md",
      "GLOSSARY.md",
      "GLOSSARY-MAP.md",
      "PROJECT.md",
      "ROADMAP.md",
      "CONTRIBUTING.md",
      "STATE.md",
      "opencode.json",
      "src/core/GLOSSARY.md",
      "skills/system/run-workflow/SKILL.md",
      "scripts/sync-public.sh",
      "scripts/check-upstream-versions.ts",
      "docs/hosted-cli.md",
      "docs/vi/README.md",
      ".github/workflows/release-public.yml",
      ".github/workflows/nightly-upstream-alignment.yml",
    ]) {
      const forbSrc = buildSourceRepoV3({
        rules: [forbidden],
        files: { [forbidden]: "forbidden\n" },
      })
      const forbRes = runScript(["sync", forbSrc.repo, cleanPub], REPO_ROOT)
      expect(forbRes.status).toBe(1)
      expect(forbRes.stderr + forbRes.stdout).toContain("FORBIDDEN_PUBLIC_RE")
    }

    // An allowlisted file absent from source HEAD refuses.
    const missingSrc = initRepo()
    put(missingSrc, ".publicignore", "# format: public-source-manifest-v3\nREADME.md\nMISSING.md\n")
    put(missingSrc, "README.md", "# x\n")
    commitAll(missingSrc, "missing")
    const missRes = runScript(["sync", missingSrc, cleanPub], REPO_ROOT)
    expect(missRes.status).toBe(1)
    expect(missRes.stderr + missRes.stdout).toContain("MISSING.md")

    // A symlinked file inside an allowlisted subtree refuses.
    const linkSrc = initRepo()
    put(linkSrc, ".publicignore", "# format: public-source-manifest-v3\nREADME.md\nsrc/\n")
    put(linkSrc, "README.md", "# x\n")
    put(linkSrc, "src/real.ts", "export {}\n")
    symlinkSync("real.ts", join(linkSrc, "src", "link.ts"))
    commitAll(linkSrc, "linked")
    const linkRes = runScript(["sync", linkSrc, cleanPub], REPO_ROOT)
    expect(linkRes.status).toBe(1)
    expect(linkRes.stderr + linkRes.stdout).toMatch(/symlink/i)

    // scan-secrets failure propagates and refuses the sync.
    const leakedToken = ["ghp_", "A".repeat(40)].join("")
    const secretSrc = buildSourceRepoV3({
      rules: ["README.md", "src/"],
      files: {
        "README.md": "# x\n",
        "src/leak.ts": `export const tok = "${leakedToken}"\n`,
      },
    })
    const secretRes = runScript(["sync", secretSrc.repo, cleanPub], REPO_ROOT)
    expect(secretRes.status).toBe(1)
    expect(secretRes.stderr + secretRes.stdout).toMatch(/secret scanner failed|GITHUB-TOKEN/i)
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("golden projection equivalence: sync-public.sh delegates to computeCandidatePublicProjection and matches exact (path, blob OID, mode) on fixture and real repo HEAD", () => {
    const scriptSource = readFileSync(SCRIPT, "utf8")
    expect(scriptSource).toContain("computeCandidatePublicProjection")
    expect(scriptSource).not.toContain("const FORBIDDEN_PUBLIC_RE =")

    // 1. Fixture repo covering exact files, subtrees, 0755 mode, basename exclusions, and exact !<subtree>/<path> exclusions.
    const fixtureSrc = buildSourceRepoV3({
      rules: [
        "README.md",
        "skills/hmoc-steward-acp-onboarding/SKILL.md",
        "bin/",
        "src/",
        "test/",
        "!**/AGENTS.md",
        "!**/GLOSSARY.md",
        "!**/.DS_Store",
        "!src/internal-only.ts",
      ],
      files: {
        "README.md": "# golden fixture\n",
        "skills/hmoc-steward-acp-onboarding/SKILL.md": "---\nname: hmoc-steward-acp-onboarding\n---\n",
        "bin/cli.mjs": { content: "#!/usr/bin/env node\nconsole.log('ok')\n", mode: 0o755 },
        "src/index.ts": "export const value = 1\n",
        "src/internal-only.ts": "export const hidden = true\n",
        "src/nested/AGENTS.md": "# excluded\n",
        "src/nested/GLOSSARY.md": "# excluded\n",
        "src/.DS_Store": "junk\n",
        "test/ok.test.ts": "export const ok = true\n",
        "PROJECT.md": "# private\n",
      },
    })
    const fixturePub = initRepo()
    put(fixturePub, "stale.txt", "remove me\n")
    commitAll(fixturePub, "initial public")

    // Run from outside REPO_ROOT to prove $ROOT/scripts/release-gate.ts import is cwd-independent.
    const fixtureRes = runScript(["sync", fixtureSrc.repo, fixturePub], fixturePub)
    expect(fixtureRes.status, fixtureRes.stderr + fixtureRes.stdout).toBe(0)
    const expectedFixture = computeCandidatePublicProjection(fixtureSrc.repo, fixtureSrc.head)
    expect(stagedProjection(fixturePub)).toEqual(expectedFixture)
    expect(expectedFixture.has("src/internal-only.ts")).toBe(false)

    // 2. Real REPO_ROOT HEAD against the live committed .publicignore.
    if (HAS_PUBLICIGNORE) {
      const realHead = git(REPO_ROOT, ["rev-parse", "HEAD"]).stdout.trim()
      const expectedReal = computeCandidatePublicProjection(REPO_ROOT, realHead)
      const realPub = initRepo()
      put(realPub, "README.md", "prior\n")
      commitAll(realPub, "prior public")
      const realRes = runScript(["sync", REPO_ROOT, realPub], realPub)
      expect(realRes.status, realRes.stderr + realRes.stdout).toBe(0)
      expect(stagedProjection(realPub)).toEqual(expectedReal)
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)
})

describe.skipIf(!HAS_PUBLICIGNORE)("REL-16 .publicignore coverage (dev-repo boundary)", () => {
  function parsePublicManifestV3(): {
    exactFiles: string[]
    subtrees: string[]
    exclusions: string[]
  } {
    const raw = readFileSync(PUBLICIGNORE_PATH, "utf8")
    const lines = raw.split(/\r?\n/)
    expect(lines.some((l) => l.trim() === "# format: public-source-manifest-v3")).toBe(true)
    const exactFiles: string[] = []
    const subtrees: string[] = []
    const exclusions: string[] = []
    for (const rawLine of lines) {
      const stripped = rawLine.replace(/#.*$/, "").trim()
      if (!stripped) continue
      if (stripped.startsWith("!")) exclusions.push(stripped)
      else if (stripped.endsWith("/")) subtrees.push(stripped)
      else exactFiles.push(stripped)
    }
    return {
      exactFiles: exactFiles.sort(),
      subtrees: subtrees.sort(),
      exclusions: exclusions.sort(),
    }
  }

  test("the v3 manifest equals the readback boundary constants and never admits .publicignore", () => {
    const { exactFiles, subtrees, exclusions } = parsePublicManifestV3()
    expect(subtrees).toEqual(["bin/", "src/", "test/"])
    expect(exclusions).toEqual(["!**/.DS_Store", "!**/AGENTS.md", "!**/GLOSSARY.md"])

    const readbackExact = [
      ...[...PUBLIC_REPO_REQUIRED_ROOT.entries()]
        .filter(([, type]) => type === "file")
        .map(([name]) => name),
      ...[...PUBLIC_REPO_REQUIRED_DOCS].map((d) => `docs/${d}`),
      ...[...PUBLIC_REPO_REQUIRED_SCRIPTS].map((s) => `scripts/${s}`),
      ...[...PUBLIC_REPO_REQUIRED_GITHUB.entries()]
        .filter(([, type]) => type === "file")
        .map(([name]) => `.github/${name}`),
      ...[...PUBLIC_REPO_REQUIRED_WORKFLOWS].map((w) => `.github/workflows/${w}`),
      ...[...PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES].map((t) => `.github/ISSUE_TEMPLATE/${t}`),
      ...[...PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR.entries()]
        .filter(([, type]) => type === "dir")
        .flatMap(([dir]) =>
          [...PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL.entries()]
            .filter(([, type]) => type === "file")
            .map(([file]) => `skills/${dir}/${file}`),
        ),
    ].sort()
    expect(exactFiles).toEqual(readbackExact)
    expect(exactFiles).toContain(".github/FUNDING.yml")
    expect(exactFiles).toContain(".github/workflows/triage-public-issues.yml")
    expect(exactFiles).toContain(".github/ISSUE_TEMPLATE/config.yml")
    expect(exactFiles).toContain(".github/ISSUE_TEMPLATE/bug_report.yml")
    expect(exactFiles).toContain(".github/ISSUE_TEMPLATE/harness_compat_conflict.yml")
    expect(exactFiles).toContain("skills/hmoc-steward-acp-onboarding/SKILL.md")
    expect(exactFiles).not.toContain(".github/workflows/nightly-upstream-alignment.yml")
    expect(exactFiles).not.toContain("scripts/check-upstream-versions.ts")
    expect(exactFiles).not.toContain(".publicignore")
    expect(exactFiles).not.toContain("docs/hosted-cli.md")
    expect(exactFiles).not.toContain("docs/vi/README.md")
    expect(exactFiles).not.toContain("PROJECT.md")
    expect(exactFiles).not.toContain("ROADMAP.md")
    expect(exactFiles).not.toContain("GLOSSARY.md")
    expect(exactFiles).not.toContain("GLOSSARY-MAP.md")
    expect(exactFiles).not.toContain("CONTRIBUTING.md")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("every forbidden dev path stays outside the resolved export set while public paths are admitted", () => {
    const { exactFiles, subtrees, exclusions } = parsePublicManifestV3()
    const exactSet = new Set(exactFiles)
    const excludedNames = new Set(exclusions.filter((e) => e.startsWith("!**/")).map((e) => e.slice(4)))
    const isExported = (rel: string): boolean => {
      if (exactSet.has(rel)) return true
      if (subtrees.some((sub) => rel.startsWith(sub))) {
        const base = rel.split("/").pop() ?? ""
        return !excludedNames.has(base)
      }
      return false
    }

    const tracked = git(REPO_ROOT, ["ls-files", "-z"]).stdout.split("\0").filter(Boolean)
    expect(tracked.length).toBeGreaterThan(100)

    for (const forbidden of [
      "scripts/sync-public.sh",
      "scripts/fetch-devin-acp-docs.ts",
      "scripts/antigravity-acp-1.4.0-receipt.json",
      ".github/workflows/release-public.yml",
      ".github/workflows/release-readback.yml",
      ".planning/SPEC.md",
      ".audit/2026-10-22-production-cleanup/public-prune.json",
      "AGENTS.md",
      "src/AGENTS.md",
      "src/core/GLOSSARY.md",
      "CLAUDE.md",
      "CODING_STANDARDS.md",
      "STATE.md",
      "STRUCTURE.md",
      "PROJECT.md",
      "ROADMAP.md",
      "GLOSSARY.md",
      "GLOSSARY-MAP.md",
      "CONTRIBUTING.md",
      "skills/system/run-workflow/SKILL.md",
      "opencode.json",
      ".publicignore",
      "docs/agents/domain.md",
    ]) {
      expect(
        tracked.includes(forbidden),
        `fixture assumption: ${forbidden} is not a tracked dev path`,
      ).toBe(true)
      expect(isExported(forbidden), `${forbidden} must never be exported`).toBe(false)
    }

    for (const kept of [
      "index.ts",
      "tui.tsx",
      "native-delegate-provider.mjs",
      "package.json",
      "bun.lock",
      "bunfig.toml",
      "tsconfig.json",
      ".gitignore",
      ".github/workflows/ci.yml",
      "bin/hmoc-steward-acp.mjs",
      "src/acp.ts",
      "src/opencode/provider-adapter.ts",
      "test/sync-public.test.ts",
      "scripts/release-gate.ts",
      "scripts/verify-release-readback.ts",
      "scripts/scan-secrets.ts",
      "README.md",
      "CHANGELOG.md",
      "LICENSE",
      "SECURITY.md",
      "docs/quickstart.md",
      "docs/quickstart.vi.md",
      "docs/operations.md",
      "docs/operations.vi.md",
      "docs/support.md",
      "docs/support.vi.md",
    ]) {
      expect(tracked, `expected public path ${kept} to be tracked`).toContain(kept)
      expect(isExported(kept), `${kept} must be exported`).toBe(true)
    }

    for (const newPublic of [
      ".github/FUNDING.yml",
      ".github/workflows/triage-public-issues.yml",
      ".github/ISSUE_TEMPLATE/config.yml",
      ".github/ISSUE_TEMPLATE/bug_report.yml",
      ".github/ISSUE_TEMPLATE/harness_compat_conflict.yml",
      "docs/README.vi.md",
      "docs/agent-install.md",
      "docs/agent-install.vi.md",
      "skills/hmoc-steward-acp-onboarding/SKILL.md",
    ]) {
      expect(isExported(newPublic), `${newPublic} must be exported`).toBe(true)
    }

    for (const privateOnly of [
      ".github/workflows/nightly-upstream-alignment.yml",
      "scripts/check-upstream-versions.ts",
    ]) {
      expect(isExported(privateOnly), `${privateOnly} must never be exported`).toBe(false)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test(privateOnly), `${privateOnly} must match FORBIDDEN_PUBLIC_REPO_RE`).toBe(true)
    }

    const exportedTracked = tracked.filter(isExported)
    for (const p of exportedTracked) {
      expect(FORBIDDEN_PUBLIC_REPO_RE.test(p), `exported path ${p} matches FORBIDDEN_PUBLIC_REPO_RE`).toBe(false)
    }
    for (const rule of exactFiles) {
      expect(
        tracked.includes(rule) || existsSync(join(REPO_ROOT, rule)),
        `allowlisted ${rule} is neither tracked nor present in the working checkout`,
      ).toBe(true)
      expect(rule.includes("..") || rule.startsWith("/")).toBe(false)
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)
})
