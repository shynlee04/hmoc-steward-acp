// REL-16: candidate-pinned private-CI release pipeline — git-archive
// materialization, fetched origin/main ancestry, v2 non-attested manifests,
// the serialized NPM_TOKEN publish seam, manifest-driven readback and the
// docs-only public repository boundary. External network services (npm view,
// gh api) have dedicated executable stubs; every gate runs for real.
import { describe, expect, it } from "bun:test"
import { testToken } from "./support/test-tokens"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, delimiter, dirname, join } from "node:path"
import { developmentBaselineSchema } from "../scripts/check-baseline"
import { FORBIDDEN_PUBLIC_REPO_RE, isForbiddenPublicTreeEntry } from "../scripts/release-gate"
import {
  composeWorkflowIdentityUri,
  PUBLIC_REPO_REQUIRED_DOCS,
  PUBLIC_REPO_REQUIRED_GITHUB,
  PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES,
  PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL,
  PUBLIC_REPO_REQUIRED_ROOT,
  PUBLIC_REPO_REQUIRED_SCRIPTS,
  PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR,
  PUBLIC_REPO_REQUIRED_WORKFLOWS,
} from "../scripts/verify-release-readback"
import { copyScanSecretsFixture } from "./support/scan-secrets-fixture"
import { RELEASE_PIPELINE_TIMEOUT_MS } from "./support/timeouts"

const RELEASE_PIPELINE_LONG_TIMEOUT_MS = RELEASE_PIPELINE_TIMEOUT_MS * 2

const REPO_ROOT = process.cwd()
const RELEASE_GATE = join(REPO_ROOT, "scripts/release-gate.ts")
const READBACK = join(REPO_ROOT, "scripts/verify-release-readback.ts")

const SHA_RE = /^[0-9a-f]{40}$/
const ZERO_SHA = "0".repeat(40)
const FOREIGN_SHA = "f".repeat(40)

interface CmdResult {
  status: number | null
  stdout: string
  stderr: string
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `${prefix}-`))
}

function approvedBunRuntime(): string {
  const raw: unknown = JSON.parse(
    readFileSync(join(REPO_ROOT, "scripts/development-baseline.json"), "utf8"),
  )
  return developmentBaselineSchema.parse(raw).runtime.bun
}

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
  }).trim()
}

function run(script: string, args: string[], cwd: string, env?: Record<string, string>): CmdResult {
  const res = spawnSync("bun", [script, ...args], {
    cwd,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
  })
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" }
}

function gate(args: string[], cwd: string, env?: Record<string, string>): CmdResult {
  return run(RELEASE_GATE, args, cwd, env)
}

function readback(args: string[], cwd: string = REPO_ROOT): CmdResult {
  return run(READBACK, args, cwd)
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2))
}

function sha512Hex(path: string): string {
  return createHash("sha512").update(readFileSync(path)).digest("hex")
}

function sha1Hex(path: string): string {
  return createHash("sha1").update(readFileSync(path)).digest("hex")
}

function readManifest(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
}

interface FixtureOptions {
  withScanner?: boolean
  withBin?: boolean
  typecheckFails?: boolean
  gitattributes?: boolean
}

/**
 * Real fixture repository: real git history on `main`, the real
 * scan-secrets.ts scanner (copied bytes from this repo, committed into the
 * fixture), and refs/remotes/origin/main bound to the candidate — the shape
 * `git fetch origin +refs/heads/main:refs/remotes/origin/main` produces in
 * CI. Every gate the release pipeline runs is exercised for real.
 */
function makeFixtureRepo(dir: string, opts: FixtureOptions = {}): string {
  const { withScanner = true, withBin = true, typecheckFails = false, gitattributes = false } = opts
  mkdirSync(dir, { recursive: true })
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test Runner"])
  git(dir, ["config", "user.email", "test@example.com"])
  git(dir, ["config", "commit.gpgsign", "false"])

  const typecheckScript = typecheckFails
    ? "bun -e \"process.exit(1)\""
    : "bun -e \"const s=await Bun.file('index.ts').text(); if(!s.includes('export')) process.exit(1)\""
  const pkg = {
    name: "hmoc-steward-acp",
    version: "0.1.0",
    type: "module",
    main: "index.ts",
    exports: {
      ".": "./index.ts",
      "./server": "./index.ts",
      "./tui": "./tui.tsx",
      "./package.json": "./package.json",
    },
    bin: { "hmoc-steward-acp": "bin/hmoc-steward-acp.mjs" },
    files: ["index.ts", "tui.tsx", "bin"],
    scripts: { test: "bun test", typecheck: typecheckScript },
  }
  writeJson(join(dir, "package.json"), pkg)
  writeFileSync(join(dir, "index.ts"), "export const version = '0.1.0';\n")
  writeFileSync(join(dir, "tui.tsx"), "export const tuiEntry = true;\n")
  if (withBin) {
    mkdirSync(join(dir, "bin"), { recursive: true })
    const binPath = join(dir, "bin", "hmoc-steward-acp.mjs")
    writeFileSync(
      binPath,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('0.1.0'); process.exit(0); }
process.exit(1);
`
    )
    chmodSync(binPath, 0o755)
  }
  mkdirSync(join(dir, "test"), { recursive: true })
  writeFileSync(
    join(dir, "test", "smoke.test.ts"),
    `import { test, expect } from "bun:test";\ntest("smoke", () => { expect(1).toBe(1); });\n`
  )
  if (withScanner) {
    // Materialize scripts/scan-secrets.ts and its transitive src/*.mjs runtime
    // closure from the repo so the fixture exercises the real scanner.
    copyScanSecretsFixture(REPO_ROOT, dir)
  }
  if (gitattributes) {
    writeFileSync(join(dir, ".gitattributes"), "*.ts export-ignore\n")
  }
  git(dir, ["add", "-A"])
  git(dir, ["commit", "-m", "fixture candidate"])
  const sha = git(dir, ["rev-parse", "HEAD"])
  // The fetched remote-tracking ref the gate requires for --require-main: a
  // real file:// origin whose main carries the candidate, fetched the same way
  // CI fetches it — never a locally hand-set ref.
  const origin = join(dirname(dir), `${basename(dir)}-origin.git`)
  git(dirname(dir), ["init", "--bare", "-b", "main", origin])
  git(dir, ["remote", "add", "origin", origin])
  git(dir, ["push", "origin", "main"])
  git(dir, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"])
  return sha
}

function passEvidenceFile(dir: string, name: string, sha: string): string {
  const path = join(dir, name)
  writeJson(path, {
    state: "pass",
    host: "opencode 2.0.28",
    evidence: "fixture isolated-run evidence",
    candidate_sha: sha,
  })
  return path
}

function verifyArgs(fixture: string, work: string, sha: string, extra: string[] = []): string[] {
  return [
    "verify",
    "--sha",
    sha,
    "--root",
    fixture,
    "--materialize",
    join(work, "tree"),
    "--out",
    join(work, "manifest.json"),
    "--tarball",
    join(work, "package.tgz"),
    ...extra,
  ]
}

/**
 * npm stub for the publish seam: `view` answers per `viewExit`/`viewBody`
 * (default a clean E404), `publish` records argv and NODE_AUTH_TOKEN presence
 * (presence only — never the value) to `log`.
 */
function writeNpmStub(
  dir: string,
  opts: { viewExit?: number; viewBody?: string; viewErr?: string } = {}
): { bin: string; log: string } {
  mkdirSync(dir, { recursive: true })
  const log = join(dir, "npm-stub.log")
  const bin = join(dir, "npm-stub.sh")
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "view" ]; then
${opts.viewBody !== undefined ? `  cat <<'STUBEOF'\n${opts.viewBody}\nSTUBEOF` : "  :"}
${opts.viewErr !== undefined ? `  cat >&2 <<'STUBEOF'\n${opts.viewErr}\nSTUBEOF` : '  echo "npm error code E404" >&2\n  echo "npm error 404 Not Found" >&2'}
  exit ${opts.viewExit ?? 1}
fi
if [ "$1" = "publish" ]; then
  printf 'ARGS:' >> ${JSON.stringify(log)}
  for a in "$@"; do printf ' %s' "$a" >> ${JSON.stringify(log)}; done
  printf '\\n' >> ${JSON.stringify(log)}
  if [ -n "$NODE_AUTH_TOKEN" ]; then
    echo "ENV:token-present" >> ${JSON.stringify(log)}
  else
    echo "ENV:token-absent" >> ${JSON.stringify(log)}
  fi
  exit 0
fi
exit 0
`
  )
  execFileSync("chmod", ["+x", bin])
  return { bin, log }
}

const ENV_DUMP = (log: string) => `{
  printf 'CALL:%s\\n' "$(basename "$0")"
  for k in NODE_AUTH_TOKEN NPM_TOKEN GH_TOKEN GITHUB_TOKEN; do
    v=$(printenv "$k" 2>/dev/null || true)
    if [ -n "$v" ]; then echo "$k:present"; else echo "$k:absent"; fi
  done
} >> ${JSON.stringify(log)}
`

it("readback credential fence: ambient npm/GitHub tokens reach no readback child except the gh metadata call", () => {
  const work = tempDir("rel16-readback-fence")
  try {
    const stubDir = join(work, "bin")
    mkdirSync(stubDir, { recursive: true })
    const log = join(work, "env.log")
    const fakeSha512 = "ab".repeat(64)
    const integrity = `sha512-${Buffer.from(fakeSha512, "hex").toString("base64")}`
    const viewRow = JSON.stringify({
      name: "hmoc-steward-acp",
      version: "9.9.9",
      dist: { integrity },
    })
    const rootJson = JSON.stringify(
      [...PUBLIC_REPO_REQUIRED_ROOT.entries()].map(([name, type]) => ({ name, type }))
    )
    const docsJson = JSON.stringify(
      [...PUBLIC_REPO_REQUIRED_DOCS].map((name) => ({ name, type: "file" }))
    )
    const scriptsJson = JSON.stringify(
      [...PUBLIC_REPO_REQUIRED_SCRIPTS].map((name) => ({ name, type: "file" }))
    )
    const githubJson = JSON.stringify(
      [...PUBLIC_REPO_REQUIRED_GITHUB.entries()].map(([name, type]) => ({ name, type }))
    )
    const workflowsJson = JSON.stringify(
      [...PUBLIC_REPO_REQUIRED_WORKFLOWS].map((name) => ({ name, type: "file" }))
    )
    const issueTemplatesJson = JSON.stringify(
      [...PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES].map((name) => ({ name, type: "file" }))
    )
    const skillsJson = JSON.stringify(
      [...PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR.entries()].map(([name, type]) => ({ name, type }))
    )
    const onboardingSkillJson = JSON.stringify(
      [...PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL.entries()].map(([name, type]) => ({ name, type }))
    )
    const treeJson = JSON.stringify({
      truncated: false,
      tree: [
        ...[...PUBLIC_REPO_REQUIRED_ROOT.entries()]
          .filter(([, type]) => type === "file")
          .map(([path]) => ({ path, type: "blob", mode: "100644" })),
        { path: "bin/hmoc-steward-acp.mjs", type: "blob", mode: "100755" },
        { path: "src/acp.ts", type: "blob", mode: "100644" },
        { path: "test/smoke.test.ts", type: "blob", mode: "100644" },
        ...[...PUBLIC_REPO_REQUIRED_DOCS].map((d) => ({ path: `docs/${d}`, type: "blob", mode: "100644" })),
        ...[...PUBLIC_REPO_REQUIRED_SCRIPTS].map((s) => ({ path: `scripts/${s}`, type: "blob", mode: "100644" })),
        { path: ".github/FUNDING.yml", type: "blob", mode: "100644" },
        ...[...PUBLIC_REPO_REQUIRED_WORKFLOWS].map((w) => ({
          path: `.github/workflows/${w}`,
          type: "blob",
          mode: "100644",
        })),
        ...[...PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES].map((t) => ({
          path: `.github/ISSUE_TEMPLATE/${t}`,
          type: "blob",
          mode: "100644",
        })),
        { path: "skills", type: "tree", mode: "040000" },
        { path: "skills/hmoc-steward-acp-onboarding", type: "tree", mode: "040000" },
        { path: "skills/hmoc-steward-acp-onboarding/SKILL.md", type: "blob", mode: "100644" },
      ],
    })
    writeFileSync(
      join(stubDir, "npm"),
      `#!/bin/sh\n${ENV_DUMP(log)}if [ "$1" = "view" ]; then\n  printf '%s' '${viewRow}'\nfi\nexit 0\n`
    )
    writeFileSync(
      join(stubDir, "npx"),
      `#!/bin/sh\n${ENV_DUMP(log)}echo "9.9.9"\nexit 0\n`
    )
    writeFileSync(
      join(stubDir, "gh"),
      `#!/bin/sh\n${ENV_DUMP(log)}case "$*" in\n  *contents/.github/workflows*) echo '${workflowsJson}' ;;\n  *contents/.github/ISSUE_TEMPLATE*) echo '${issueTemplatesJson}' ;;\n  *contents/.github*) echo '${githubJson}' ;;\n  *contents/skills/hmoc-steward-acp-onboarding*) echo '${onboardingSkillJson}' ;;\n  *contents/skills*) echo '${skillsJson}' ;;\n  *contents/scripts*) echo '${scriptsJson}' ;;\n  *contents/docs*) echo '${docsJson}' ;;\n  *git/trees/HEAD*) echo '${treeJson}' ;;\n  *) echo '${rootJson}' ;;\nesac\nexit 0\n`
    )
    for (const bin of ["npm", "npx", "gh"]) {
      execFileSync("chmod", ["+x", join(stubDir, bin)])
    }
    const res = run(
      READBACK,
      [
        "--version",
        "9.9.9",
        "--mode",
        "non-attested",
        "--expected-sha512",
        fakeSha512,
        "--npm-bin",
        join(stubDir, "npm"),
        "--gh-bin",
        join(stubDir, "gh"),
      ],
      REPO_ROOT,
      {
        PATH: `${stubDir}:${process.env.PATH}`,
        NODE_AUTH_TOKEN: testToken("sentinel-node", "-credential"),
        NPM_TOKEN: testToken("sentinel-npm", "-credential"),
        GH_TOKEN: testToken("sentinel-gh", "-credential"),
        GITHUB_TOKEN: testToken("sentinel-github", "-credential"),
      }
    )
    expect(res.stderr).toBe("")
    expect(res.status).toBe(0)
    const calls = readFileSync(log, "utf8")
      .split("CALL:")
      .filter((block) => block.trim().length > 0)
    const binOf = (block: string) => block.slice(0, block.indexOf("\n"))
    const leaked = (block: string, key: string) =>
      block.includes(`${key}:present`) ? `${key} leaked` : null
    for (const block of calls) {
      const bin = binOf(block)
      expect(leaked(block, "NODE_AUTH_TOKEN")).toBeNull()
      expect(leaked(block, "NPM_TOKEN")).toBeNull()
      if (bin === "gh") {
        expect(block).toContain("GH_TOKEN:present")
        expect(block).toContain("GITHUB_TOKEN:present")
      } else {
        expect(leaked(block, "GH_TOKEN")).toBeNull()
        expect(leaked(block, "GITHUB_TOKEN")).toBeNull()
      }
    }
    // The fence was exercised on every real leg: nine gh api calls (root,
    // docs, scripts, .github, workflows, ISSUE_TEMPLATE, skills, onboarding
    // skill, recursive tree), one npm view, one cold npx install — never a skipped success.
    expect(calls.map(binOf).sort()).toEqual(["gh", "gh", "gh", "gh", "gh", "gh", "gh", "gh", "gh", "npm", "npx"])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}, RELEASE_PIPELINE_TIMEOUT_MS)

describe("release-pipeline gates and verification", () => {
  it("release-ci-candidate-pinned-gates: materializes the committed archive tree, runs every gate, emits a v2 non-attested manifest", () => {
    const work = tempDir("rel16-gate")
    try {
      const fixture = join(work, "repo")
      const sha = makeFixtureRepo(fixture)

      // Dirty the working tree after the commit — the materialized tree must
      // carry the committed bytes, never a working-tree overlay.
      writeFileSync(join(fixture, "index.ts"), "export const version = '9.9.9-dirty';\n")

      const treeDir = join(work, "tree")
      const manifestPath = join(work, "manifest.json")
      const tarballPath = join(work, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)

      const res = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--materialize",
          treeDir,
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture
      )
      expect(res.stderr).toBe("")
      expect(res.status).toBe(0)

      // Pinned bytes: the dirty working-tree overlay must NOT be materialized.
      expect(readFileSync(join(treeDir, "index.ts"), "utf8")).toContain("'0.1.0'")

      const manifest = readManifest(manifestPath)
      expect(manifest.format).toBe("release-candidate-v2")
      expect((manifest.package as { name: string }).name).toBe("hmoc-steward-acp")
      expect((manifest.package as { version: string }).version).toBe("0.1.0")
      expect(manifest.candidate_sha).toBe(sha)
      // archive.tree_sha must equal the candidate's committed tree oid.
      const committedTree = git(fixture, ["rev-parse", `${sha}^{tree}`])
      expect((manifest.archive as { tree_sha: string }).tree_sha).toBe(committedTree)
      expect((manifest.attestation as { mode: string }).mode).toBe("non-attested")
      const gates = manifest.gates as Record<string, string>
      for (const key of [
        "sha_on_main",
        "fresh_deps",
        "typecheck",
        "bun_test",
        "secret_scan_export",
        "secret_scan_tarball",
        "pack_smoke",
      ]) {
        expect(gates[key]).toBe("pass")
      }
      expect((manifest.runtime_envelope as { state: string }).state).toBe("pass")
      expect((manifest.uat as { state: string }).state).toBe("pass")

      const tgz = manifest.tarball as { file: string; sha512: string; shasum: string; bytes: number }
      expect(tgz.sha512).toBe(sha512Hex(tarballPath))
      expect(tgz.shasum).toBe(sha1Hex(tarballPath))
      expect(tgz.bytes).toBe(readFileSync(tarballPath).length)

      // A ref name is never a candidate: only exact 40-hex is accepted.
      const refName = gate(["verify", "--sha", "main", "--root", fixture, "--require-main"], fixture)
      expect(refName.status).toBe(2)

      // A commit the fetched origin/main never saw is refused — even when it
      // sits on the LOCAL main head (local state is never authority).
      git(fixture, ["checkout", "main"])
      git(fixture, ["add", "-A"])
      git(fixture, ["commit", "-m", "local-only commit"])
      const localOnlySha = git(fixture, ["rev-parse", "HEAD"])
      expect(localOnlySha).not.toBe(sha)
      const localOnly = gate(
        verifyArgs(fixture, join(work, "local"), localOnlySha, ["--require-main"]),
        fixture
      )
      expect(localOnly.status).toBe(1)
      expect(localOnly.stderr).toMatch(/not an ancestor|origin\/main/i)

      // A side-lane commit is refused for the same reason.
      git(fixture, ["checkout", "-b", "side-lane", sha])
      writeFileSync(join(fixture, "side.txt"), "not on main\n")
      git(fixture, ["add", "-A"])
      git(fixture, ["commit", "-m", "side commit"])
      const offMainSha = git(fixture, ["rev-parse", "HEAD"])
      expect(offMainSha).not.toBe(sha)
      const offMain = gate(
        verifyArgs(fixture, join(work, "side"), offMainSha, ["--require-main"]),
        fixture
      )
      expect(offMain.status).toBe(1)
      expect(offMain.stderr).toMatch(/not an ancestor|origin\/main/i)

      // A non-empty materialize destination is refused, never wiped.
      const occupied = join(work, "occupied")
      mkdirSync(occupied, { recursive: true })
      writeFileSync(join(occupied, "stay.txt"), "keep me\n")
      const occupiedRes = gate(
        verifyArgs(fixture, work, sha, ["--materialize", occupied, "--require-main"]),
        fixture
      )
      expect(occupiedRes.status).toBe(1)
      expect(occupiedRes.stderr).toMatch(/not empty|refusing/i)
      expect(readFileSync(join(occupied, "stay.txt"), "utf8")).toBe("keep me\n")
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-ci-fail-closed-gates: missing scanner, missing entry point, failing typecheck, gitattributes trap and bogus evidence all fail closed", () => {
    const work = tempDir("rel16-failclosed")
    try {
      // Missing scanner in the candidate: the secret-scan gates fail closed.
      const noScanner = join(work, "repo-noscanner")
      const shaA = makeFixtureRepo(noScanner, { withScanner: false })
      const resA = gate(verifyArgs(noScanner, join(work, "A"), shaA, ["--require-main"]), noScanner)
      expect(resA.status).toBe(1)
      const mA = readManifest(join(work, "A", "manifest.json"))
      expect((mA.gates as Record<string, string>).secret_scan_export).toBe("fail")

      // Missing bin entry point: pack smoke must fail, never pass.
      const noBin = join(work, "repo-nobin")
      const shaB = makeFixtureRepo(noBin, { withBin: false })
      const resB = gate(verifyArgs(noBin, join(work, "B"), shaB, ["--require-main"]), noBin)
      expect(resB.status).toBe(1)
      const mB = readManifest(join(work, "B", "manifest.json"))
      expect((mB.gates as Record<string, string>).pack_smoke).toBe("fail")

      // Failing typecheck propagates.
      const badTc = join(work, "repo-badtc")
      const shaC = makeFixtureRepo(badTc, { typecheckFails: true })
      const resC = gate(verifyArgs(badTc, join(work, "C"), shaC, ["--require-main"]), badTc)
      expect(resC.status).toBe(1)
      const mC = readManifest(join(work, "C", "manifest.json"))
      expect((mC.gates as Record<string, string>).typecheck).toBe("fail")

      // A committed .gitattributes is refused before any archive rewriting.
      const gaRepo = join(work, "repo-gitattr")
      const shaGA = makeFixtureRepo(gaRepo, { gitattributes: true })
      const resGA = gate(verifyArgs(gaRepo, join(work, "GA"), shaGA, ["--require-main"]), gaRepo)
      expect(resGA.status).toBe(1)
      expect(resGA.stderr).toMatch(/gitattributes/i)

      // Evidence bound to a different SHA must not count as pass for this one.
      const repoD = join(work, "repo-evidence")
      const shaD = makeFixtureRepo(repoD)
      const foreign = passEvidenceFile(work, "foreign-env.json", FOREIGN_SHA)
      const resD = gate(
        verifyArgs(repoD, join(work, "D"), shaD, ["--envelope", foreign, "--require-main"]),
        repoD
      )
      expect(resD.status).toBe(0)
      const mD = readManifest(join(work, "D", "manifest.json"))
      expect((mD.runtime_envelope as { state: string }).state).toBe("pending")

      // Unknown / unresolvable SHA is a hard refusal.
      const resF = gate(["verify", "--sha", ZERO_SHA, "--root", repoD, "--require-main"], repoD)
      expect(resF.status).not.toBe(0)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-publish-serialized-nonattested: frozen tarball publishes under exact authority; every downgrade, forgery and credential gap fails closed", () => {
    const work = tempDir("rel16-publish")
    try {
      const fixture = join(work, "repo")
      const sha = makeFixtureRepo(fixture)
      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const manifestPath = join(payload, "manifest.json")
      const tarballPath = join(payload, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)

      const gateRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--materialize",
          join(work, "tree"),
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture
      )
      expect(gateRes.status).toBe(0)

      const publish = (extra: string[], env?: Record<string, string>) =>
        gate(
          ["publish", "--sha", sha, "--root", fixture, "--payload", payload, ...extra],
          fixture,
          env
        )

      const stub404 = writeNpmStub(join(work, "stub404"))

      // Dry run: full checks, `npm publish --dry-run`, receipt, zero published bytes.
      const dry = publish(["--npm-bin", stub404.bin, "--dry-run"])
      expect(dry.status).toBe(0)
      expect(dry.stdout).toMatch(/dry run/i)
      let receipt = JSON.parse(readFileSync(join(payload, "publish-receipt.json"), "utf8")) as {
        dry_run: boolean
        candidate_sha: string
        attestation_mode: string
        authorize_sha?: string
        dist_tag?: string
        published_at?: string
      }
      expect(receipt.dry_run).toBe(true)
      expect(receipt.candidate_sha).toBe(sha)
      expect(receipt.attestation_mode).toBe("non-attested")
      expect(receipt.published_at).toBeUndefined()
      const dryLog = readFileSync(stub404.log, "utf8")
      expect(dryLog).toContain(`publish ${tarballPath}`)
      expect(dryLog).toContain("--dry-run")
      expect(dryLog).not.toContain("--provenance")

      // No authority and no --dry-run: refuse, never guess.
      const noAuth = publish(["--npm-bin", stub404.bin])
      expect(noAuth.status).toBe(1)
      expect(noAuth.stderr).toMatch(/no publish authority|authorize-sha/i)

      // Mismatched authority is a refusal — never silently a dry run.
      const badAuth = publish(["--npm-bin", stub404.bin, "--authorize-sha", FOREIGN_SHA])
      expect(badAuth.status).toBe(1)
      expect(badAuth.stderr).toMatch(/does not equal|candidate/i)
      const nonHexAuth = publish(["--npm-bin", stub404.bin, "--authorize-sha", "main"])
      expect(nonHexAuth.status).toBe(2)

      // Authorized but credentials absent: hard failure, never a skipped success.
      const noToken = publish(
        ["--npm-bin", stub404.bin, "--authorize-sha", sha],
        { NODE_AUTH_TOKEN: "" }
      )
      expect(noToken.status).toBe(1)
      expect(noToken.stderr).toMatch(/NODE_AUTH_TOKEN|credentials|skipped/i)

      // Authorized + token: the frozen tarball path publishes verbatim — no
      // repack, no --provenance — and the receipt records the authority.
      rmSync(stub404.log, { force: true })
      const live = publish(
        ["--npm-bin", stub404.bin, "--authorize-sha", sha, "--dist-tag", "next"],
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(live.status).toBe(0)
      expect(live.stdout).toMatch(/published hmoc-steward-acp@0\.1\.0.*non-attested/i)
      const liveLog = readFileSync(stub404.log, "utf8")
      expect(liveLog).toContain(`publish ${tarballPath}`)
      expect(liveLog).toContain("--access public --tag next")
      expect(liveLog).toContain("--userconfig")
      expect(liveLog).toContain("ENV:token-present")
      expect(liveLog).not.toContain("--provenance")
      expect(liveLog).not.toContain("test-token-value")
      receipt = JSON.parse(readFileSync(join(payload, "publish-receipt.json"), "utf8")) as {
        dry_run: boolean
        candidate_sha: string
        attestation_mode: string
        authorize_sha?: string
        dist_tag?: string
        published_at?: string
      }
      expect(receipt.dry_run).toBe(false)
      expect(receipt.authorize_sha).toBe(sha)
      expect(receipt.dist_tag).toBe("next")
      expect(receipt.published_at).toBeDefined()

      // Serialized section: a held lock refuses a second publish.
      mkdirSync(join(payload, ".publish-lock"))
      const locked = publish(
        ["--npm-bin", stub404.bin, "--authorize-sha", sha],
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(locked.status).toBe(1)
      expect(locked.stderr).toMatch(/serialized|lock/i)
      rmSync(join(payload, ".publish-lock"), { recursive: true, force: true })

      // Registry already carries the version: immutable, refused.
      const stubExists = writeNpmStub(join(work, "stubExists"), {
        viewExit: 0,
        viewBody: JSON.stringify([{ name: "hmoc-steward-acp", version: "0.1.0" }]),
      })
      const exists = publish(["--npm-bin", stubExists.bin, "--authorize-sha", sha], {
        NODE_AUTH_TOKEN: "t",
      })
      expect(exists.status).toBe(1)
      expect(exists.stderr).toMatch(/already carries|immutable/i)

      // Registry error that is not a clean 404 fails closed — never a guess.
      const stubErr = writeNpmStub(join(work, "stubErr"), {
        viewExit: 1,
        viewErr: "npm error code ECONNREFUSED",
      })
      const regErr = publish(["--npm-bin", stubErr.bin, "--authorize-sha", sha], {
        NODE_AUTH_TOKEN: "t",
      })
      expect(regErr.status).toBe(1)
      expect(regErr.stderr).toMatch(/404|refus/i)

      // A non-404 failure whose URL merely contains "404" must still fail
      // closed: only a structured/anchored npm E404 is a clean not-found.
      const stub404Url = writeNpmStub(join(work, "stub404url"), {
        viewExit: 1,
        viewErr:
          "npm error code ECONNREFUSED\nnpm error network request to https://registry.npmjs.org/hmoc-steward-acp/-/hmoc-steward-acp-0.1.0.tgz?cache=404 failed",
      })
      const urlErr = publish(["--npm-bin", stub404Url.bin, "--authorize-sha", sha], {
        NODE_AUTH_TOKEN: "t",
      })
      expect(urlErr.status).toBe(1)
      expect(urlErr.stderr).toMatch(/404|refus/i)

      // Attested manifests are refused — never downgraded.
      const attPayload = join(work, "payload-attested")
      mkdirSync(join(attPayload), { recursive: true })
      cpSync(tarballPath, join(attPayload, "package.tgz"))
      const produced = readManifest(manifestPath)
      writeJson(join(attPayload, "manifest.json"), {
        format: "release-candidate-v1",
        package: produced.package,
        candidate_sha: sha,
        export: { tree_sha: "b".repeat(40) },
        tarball: produced.tarball,
        gates: produced.gates,
        runtime_envelope: produced.runtime_envelope,
        uat: produced.uat,
        provenance: { issuer_repo: "shynlee04/hmoc-steward-acp", workflow: "release-public.yml" },
      })
      const attested = gate(
        [
          "publish",
          "--sha",
          sha,
          "--root",
          fixture,
          "--payload",
          attPayload,
          "--npm-bin",
          stub404.bin,
          "--authorize-sha",
          sha,
        ],
        fixture,
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(attested.status).toBe(1)
      expect(attested.stderr).toMatch(/attested|downgrad/i)

      // A v2 manifest declaring attested mode is refused identically.
      writeJson(join(attPayload, "manifest.json"), {
        ...produced,
        attestation: {
          mode: "attested",
          issuer_repo: "shynlee04/hmoc-steward-acp",
          workflow: "release-public.yml",
        },
      })
      const attestedV2 = gate(
        [
          "publish",
          "--sha",
          sha,
          "--root",
          fixture,
          "--payload",
          attPayload,
          "--npm-bin",
          stub404.bin,
          "--authorize-sha",
          sha,
        ],
        fixture,
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(attestedV2.status).toBe(1)
      expect(attestedV2.stderr).toMatch(/attested|downgrad/i)

      // Tampered tarball bytes: hash binding fails closed.
      writeFileSync(tarballPath, "forged bytes\n")
      const tampered = publish(
        ["--npm-bin", stub404.bin, "--authorize-sha", sha],
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(tampered.status).toBe(1)
      expect(tampered.stderr).toMatch(/sha512|hash/i)
      const restoredGate = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture
      )
      expect(restoredGate.status).toBe(0)

      // A gate that is not pass blocks publish regardless of authority.
      const gatedManifest = readManifest(manifestPath)
      ;(gatedManifest.gates as Record<string, string>).typecheck = "fail"
      writeJson(manifestPath, gatedManifest)
      const gateBlocked = publish(
        ["--npm-bin", stub404.bin, "--authorize-sha", sha],
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(gateBlocked.status).toBe(1)
      expect(gateBlocked.stderr).toMatch(/gates not all pass|typecheck/i)
      writeJson(manifestPath, produced)

      // Failed external evidence blocks; pending is recorded in the receipt.
      const failEv = readManifest(manifestPath)
      ;(failEv.uat as { state: string }).state = "fail"
      writeJson(manifestPath, failEv)
      const evBlocked = publish(
        ["--npm-bin", stub404.bin, "--authorize-sha", sha],
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(evBlocked.status).toBe(1)
      expect(evBlocked.stderr).toMatch(/fail state|evidence/i)
      writeJson(manifestPath, produced)

      // Tag binding on the dev remote: an existing tag must name the candidate.
      const bare = join(work, "remote.git")
      git(work, ["init", "--bare", "-b", "main", bare])
      const tagPass = publish(
        ["--npm-bin", stub404.bin, "--authorize-sha", sha, "--tag-remote", bare, "--dry-run"],
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(tagPass.status).toBe(0)
      const tagger = join(work, "tagger")
      mkdirSync(tagger, { recursive: true })
      git(tagger, ["init", "-b", "main"])
      git(tagger, ["config", "user.name", "T"])
      git(tagger, ["config", "user.email", "t@x"])
      writeFileSync(join(tagger, "f"), "x\n")
      git(tagger, ["add", "-A"])
      git(tagger, ["commit", "-m", "other"])
      const wrongTagSha = git(tagger, ["rev-parse", "HEAD"])
      git(tagger, ["tag", "v0.1.0"])
      git(tagger, ["remote", "add", "origin", bare])
      git(tagger, ["push", "origin", "main", "--tags"])
      expect(wrongTagSha).not.toBe(sha)
      const tagRefused = publish(
        ["--npm-bin", stub404.bin, "--authorize-sha", sha, "--tag-remote", bare, "--dry-run"],
        { NODE_AUTH_TOKEN: "t" }
      )
      expect(tagRefused.status).toBe(1)
      expect(tagRefused.stderr).toMatch(/tag v0\.1\.0|points at/i)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-publish-refetches-authoritative-main: publish re-fetches origin/main itself and refuses stale cached refs, an absent remote, and unmerged candidates even when the manifest claims sha_on_main pass", () => {
    const work = tempDir("rel16-refetch")
    try {
      const fixture = join(work, "repo")
      const sha = makeFixtureRepo(fixture)
      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const manifestPath = join(payload, "manifest.json")
      const tarballPath = join(payload, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)

      const gateRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--materialize",
          join(work, "tree"),
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture
      )
      expect(gateRes.status).toBe(0)

      const manifest = readManifest(manifestPath)
      // The manifest's own claim is not authority — publish must re-derive it.
      expect((manifest.gates as Record<string, string>).sha_on_main).toBe("pass")

      const stub = writeNpmStub(join(work, "stub"))
      const publish = (extra: string[]) =>
        gate(["publish", "--sha", sha, "--root", fixture, "--payload", payload, ...extra], fixture)

      // A freshly fetched real origin/main accepts the candidate.
      const accepted = publish(["--npm-bin", stub.bin, "--dry-run"])
      expect(accepted.status).toBe(0)

      // Case A: the cached refs/remotes/origin/main still names the candidate,
      // but upstream origin/main no longer contains it. A stale cached ref must
      // never be trusted — the fresh fetch overwrites it and refuses.
      const other = join(work, "other")
      mkdirSync(other, { recursive: true })
      git(other, ["init", "-b", "main"])
      git(other, ["config", "user.name", "T"])
      git(other, ["config", "user.email", "t@x"])
      writeFileSync(join(other, "f"), "x\n")
      git(other, ["add", "-A"])
      git(other, ["commit", "-m", "unrelated root"])
      const unrelated = git(other, ["rev-parse", "HEAD"])
      expect(unrelated).not.toBe(sha)
      const originBare = join(dirname(fixture), `${basename(fixture)}-origin.git`)
      git(other, ["push", "--force", originBare, "main:refs/heads/main"])
      git(fixture, ["update-ref", "refs/remotes/origin/main", sha])

      const stale = publish(["--npm-bin", stub.bin, "--dry-run"])
      expect(stale.status).toBe(1)
      expect(stale.stderr).toMatch(/origin\/main|ancestor/i)

      // Case B: no origin remote at all — the fetch itself fails, never a pass.
      git(fixture, ["remote", "remove", "origin"])
      const noRemote = publish(["--npm-bin", stub.bin, "--dry-run"])
      expect(noRemote.status).toBe(1)
      expect(noRemote.stderr).toMatch(/fetch|origin\/main|ancestor/i)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-publish-validates-inner-tarball-identity: a forged manifest whose recomputed hash matches a tarball carrying a different inner package name/version is refused before the registry check", () => {
    const work = tempDir("rel16-inner")
    try {
      const fixture = join(work, "repo")
      const sha = makeFixtureRepo(fixture)
      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const manifestPath = join(payload, "manifest.json")
      const tarballPath = join(payload, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)

      const gateRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--materialize",
          join(work, "tree"),
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture
      )
      expect(gateRes.status).toBe(0)

      // Replace the frozen tarball with one whose INNER package identity differs
      // and recompute the manifest hashes so the byte binding still matches.
      const tamperRoot = join(work, "tamper")
      mkdirSync(join(tamperRoot, "package"), { recursive: true })
      writeJson(join(tamperRoot, "package", "package.json"), {
        name: "evil-pkg",
        version: "9.9.9",
      })
      execFileSync("tar", ["-czf", tarballPath, "-C", tamperRoot, "package"])
      const forged = readManifest(manifestPath)
      forged.tarball = {
        file: "package.tgz",
        sha512: sha512Hex(tarballPath),
        shasum: sha1Hex(tarballPath),
        bytes: readFileSync(tarballPath).length,
      }
      writeJson(manifestPath, forged)

      // The registry stub reports the version already present: if the inner
      // identity check did not run first, the refusal would be "already
      // carries". It must instead be the inner-identity refusal.
      const stub = writeNpmStub(join(work, "stub"), {
        viewExit: 0,
        viewBody: JSON.stringify([{ name: "hmoc-steward-acp", version: "0.1.0" }]),
      })
      const res = gate(
        [
          "publish",
          "--sha",
          sha,
          "--root",
          fixture,
          "--payload",
          payload,
          "--npm-bin",
          stub.bin,
          "--authorize-sha",
          sha,
        ],
        fixture
      )
      expect(res.status).toBe(1)
      expect(res.stderr).toMatch(/inner|identity/i)
      expect(res.stderr).not.toMatch(/already carries/i)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-publish-credential-fence: ambient NODE_AUTH_TOKEN/NPM_TOKEN never reach view or git children; only the publish child receives the explicit token", () => {
    const work = tempDir("rel16-cred")
    try {
      const fixture = join(work, "repo")
      const sha = makeFixtureRepo(fixture)
      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const manifestPath = join(payload, "manifest.json")
      const tarballPath = join(payload, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)

      const gateRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--materialize",
          join(work, "tree"),
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture
      )
      expect(gateRes.status).toBe(0)

      // npm stub records subcommand + token presence (presence only, never a value).
      const npmLog = join(work, "npm.log")
      const npmBin = join(work, "npm-stub.sh")
      writeFileSync(
        npmBin,
        `#!/bin/sh
{
  printf 'CMD:%s\\n' "$1"
  if [ -n "$NODE_AUTH_TOKEN" ]; then echo 'NODE_AUTH_TOKEN:present'; else echo 'NODE_AUTH_TOKEN:absent'; fi
  if [ -n "$NPM_TOKEN" ]; then echo 'NPM_TOKEN:present'; else echo 'NPM_TOKEN:absent'; fi
} >> ${JSON.stringify(npmLog)}
if [ "$1" = "view" ]; then
  echo "npm error code E404" >&2
  echo "npm error 404 Not Found" >&2
  exit 1
fi
exit 0
`
      )
      execFileSync("chmod", ["+x", npmBin])

      // git wrapper records token presence then execs the real git.
      const gitLog = join(work, "git.log")
      const wrapperDir = join(work, "bin")
      mkdirSync(wrapperDir, { recursive: true })
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
      writeFileSync(
        join(wrapperDir, "git"),
        `#!/bin/sh
{
  if [ -n "$NODE_AUTH_TOKEN" ]; then echo 'NODE_AUTH_TOKEN:present'; else echo 'NODE_AUTH_TOKEN:absent'; fi
  if [ -n "$NPM_TOKEN" ]; then echo 'NPM_TOKEN:present'; else echo 'NPM_TOKEN:absent'; fi
} >> ${JSON.stringify(gitLog)}
exec ${JSON.stringify(realGit)} "$@"
`
      )
      execFileSync("chmod", ["+x", join(wrapperDir, "git")])

      const nodeSentinel = "sentinel-node-credential"
      const npmSentinel = "sentinel-npm-credential"
      const res = gate(
        [
          "publish",
          "--sha",
          sha,
          "--root",
          fixture,
          "--payload",
          payload,
          "--npm-bin",
          npmBin,
          "--authorize-sha",
          sha,
          "--tag-remote",
          "origin",
        ],
        fixture,
        {
          NODE_AUTH_TOKEN: nodeSentinel,
          NPM_TOKEN: npmSentinel,
          PATH: `${wrapperDir}:${process.env.PATH ?? ""}`,
        }
      )
      expect(res.status).toBe(0)

      const npmLogText = readFileSync(npmLog, "utf8")
      expect(npmLogText).toMatch(/CMD:view\nNODE_AUTH_TOKEN:absent\nNPM_TOKEN:absent/)
      expect(npmLogText).toMatch(/CMD:publish\nNODE_AUTH_TOKEN:present\nNPM_TOKEN:absent/)

      const gitLogText = readFileSync(gitLog, "utf8")
      expect(gitLogText).toContain("NODE_AUTH_TOKEN:absent")
      expect(gitLogText).not.toContain("present")

      // No real secret material is ever written to any log or stream.
      for (const text of [npmLogText, gitLogText, res.stdout, res.stderr]) {
        expect(text).not.toContain(nodeSentinel)
        expect(text).not.toContain(npmSentinel)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-workflow-shape: ci.yml never publishes and release-public.yml is the one serialized non-attested NPM_TOKEN path", () => {
    const ci = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")
    const relPath = join(REPO_ROOT, ".github/workflows/release-public.yml")

    // CI: fast verification only — no token, no publish, no OIDC anywhere.
    const pkgRaw: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))
    const pkgScripts =
      typeof pkgRaw === "object" && pkgRaw !== null && "scripts" in pkgRaw
        ? pkgRaw.scripts
        : undefined
    const checkFast =
      typeof pkgScripts === "object" && pkgScripts !== null && "check:fast" in pkgScripts
        ? pkgScripts["check:fast"]
        : undefined
    expect(ci).toContain("bun install --frozen-lockfile")
    expect(ci).toContain("bun run check:fast")
    expect(typeof checkFast === "string" ? checkFast : "").toContain("bun run typecheck")
    expect(ci).toContain("npm pack --dry-run")
    expect(ci).toContain("bun run check-baseline -- --deps-only")
    expect(ci).toContain("test/sync-public.test.ts")
    expect(ci).not.toContain("NPM_TOKEN")
    expect(ci).not.toContain("npm publish")
    expect(ci).not.toContain("id-token")
    expect(ci.match(/runs-on: [^\n]+/g)).toEqual(["runs-on: ${{ matrix.os }}", "runs-on: macos-15"])
    expect(ci).toContain("macos-15")
    expect(ci).toContain("ubuntu-latest")
    expect(ci).toContain("windows-latest")
    expect(ci).not.toContain("macos-14")

    if (!existsSync(relPath)) return
    const rel = readFileSync(relPath, "utf8")

    // Canonical release workflow: exact SHA input, serialized, env-gated,
    // artifact-carried, non-attested.
    expect(rel).toContain("name: release")
    expect(rel).toContain("concurrency")
    expect(rel).toContain("group: hmoc-npm-release")
    expect(rel).toContain("cancel-in-progress: false")
    // No `environment:` key: the GitHub repo has no such environment and a
    // decorative key would auto-create an unprotected one, claiming a
    // protection gate that does not exist.
    expect(rel).not.toContain("environment: release")
    expect(rel).not.toMatch(/^\s*environment:/m)
    // Runner contract: verify and single-writer publish stay on macos-15 while
    // readback fans out across macos-15, ubuntu-latest, and windows-latest —
    // upstream retired macos-14 (actions/runner-images#13518).
    expect(rel.match(/runs-on: [^\n]+/g)).toEqual([
      "runs-on: macos-15",
      "runs-on: macos-15",
      "runs-on: ${{ matrix.os }}",
    ])
    expect(rel).toContain("ubuntu-latest")
    expect(rel).toContain("windows-latest")
    expect(rel).toContain("shell: bash")
    expect(rel).not.toContain("macos-14")
    expect(rel).toContain(`bun-version: ${approvedBunRuntime()}`)
    expect(rel).toContain("actions/upload-artifact@v4")
    expect(rel).toContain("actions/download-artifact@v4")
    expect(rel).toContain("scripts/release-gate.ts verify")
    expect(rel).toContain("scripts/release-gate.ts")
    expect(rel).toContain("scripts/verify-release-readback.ts")
    expect(rel).toContain("--require-main")
    expect(rel).toContain("refs/heads/main:refs/remotes/origin/main")
    expect(rel).toContain("inputs.authorize")
    expect(rel).toContain("inputs.public-sha")
    expect(rel).toContain("PUBLIC_SHA")
    expect(rel).toContain("release-publish-receipt")
    expect(rel).toContain("--public-repo shynlee04/hmoc-steward-acp")
    expect(rel).toContain("--public-sha")
    expect(rel).toContain("--dry-run")
    expect(rel).toContain("if: inputs.authorize == inputs.sha")

    // Explicitly non-attested: none of the retired machinery anywhere.
    // Comment lines document the absence — only live YAML is checked.
    const relNoComments = rel.replace(/^[ \t]*#.*$/gm, "")
    for (const forbidden of [
      "id-token",
      "--provenance",
      "sign-release-provenance",
      "sync-public",
      ".publicignore",
      "HMOC_PUBLIC_DEPLOY_KEY",
      "PUBLIC_DEPLOY_KEY",
      "git push",
      "--remote-git",
      "promote",
    ]) {
      expect(relNoComments, `release-public.yml must not contain '${forbidden}'`).not.toContain(
        forbidden,
      )
    }
    expect(relNoComments).not.toMatch(/git\s+push\b[^\n]*(--force|-f)\b/)

    // Token scoping: secrets.NPM_TOKEN appears exactly once, on the publish
    // step's env — never on install, verify or readback steps.
    expect(rel.match(/secrets\.NPM_TOKEN/g)?.length).toBe(1)
    expect(rel).toContain("NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}")

    // No GitHub expression inside any run: block — all bindings go through
    // env/job fields. The block runs to the next step/job/top-level key so
    // flag continuation lines are covered, not just the command head.
    const runBlocks = rel.match(/run: \|\n([\s\S]*?)(?=\n      -|\n    [a-z]|\n  [a-z]|\n[a-z]|$)/g) ?? []
    for (const block of runBlocks) {
      expect(block).not.toContain("${{")
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-workflow-runtime-pin: every setup-bun stage pins the approved development-baseline Bun runtime", () => {
    const approved = approvedBunRuntime()
    const workflows = [
      ".github/workflows/ci.yml",
      ...([
        ".github/workflows/release-public.yml",
        ".github/workflows/release-readback.yml",
        ".github/workflows/nightly-upstream-alignment.yml",
      ].filter((rel) => existsSync(join(REPO_ROOT, rel)))),
    ]
    for (const rel of workflows) {
      const live = readFileSync(join(REPO_ROOT, rel), "utf8").replace(/^[ \t]*#.*$/gm, "")
      const setupStages = live.match(/uses:\s*oven-sh\/setup-bun@/g) ?? []
      const pins = [...live.matchAll(/bun-version:\s*(\S+)/g)].map((match) => match[1])

      expect(setupStages.length, `${rel} must set up Bun`).toBeGreaterThan(0)
      expect(pins.length, `${rel} must pin Bun for every setup-bun stage`).toBe(setupStages.length)
      expect(pins, `${rel} Bun pins must match scripts/development-baseline.json runtime.bun`).toEqual(
        setupStages.map(() => approved),
      )
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-readback-public-boundary: payload verify binds the candidate sha, the gh api leg enforces public-source-manifest-v3, retired flags refuse", () => {
    const work = tempDir("rel16-readback-public")
    try {
      const fixture = join(work, "repo")
      const sha = makeFixtureRepo(fixture)
      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)
      const gateRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--out",
          join(payload, "manifest.json"),
          "--tarball",
          join(payload, "package.tgz"),
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture
      )
      expect(gateRes.status).toBe(0)

      // Payload-only verify: schema, hashes, candidate binding — no network legs.
      const payloadOnly = readback([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--package",
        "hmoc-steward-acp",
        "--sha",
        sha,
        "--require-promoted",
      ])
      expect(payloadOnly.status).toBe(0)

      const wrongSha = readback([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--sha",
        FOREIGN_SHA,
      ])
      expect(wrongSha.status).toBe(1)

      // The public-projection readback leg is retired with it.
      const remoteGit = readback(["--remote-git", "x", "--version", "0.1.0"])
      expect(remoteGit.status).toBe(2)
      expect(remoteGit.stderr).toContain("unknown flag: --remote-git")

      // Full-source public boundary via a gh api stub.
      const keepRoot = [...PUBLIC_REPO_REQUIRED_ROOT.entries()].map(([name, type]) => ({ name, type }))
      const keepDocs = [...PUBLIC_REPO_REQUIRED_DOCS].map((name) => ({ name, type: "file" }))
      const keepScripts = [...PUBLIC_REPO_REQUIRED_SCRIPTS].map((name) => ({ name, type: "file" }))
      const keepGithub = [...PUBLIC_REPO_REQUIRED_GITHUB.entries()].map(([name, type]) => ({ name, type }))
      const keepWorkflows = [...PUBLIC_REPO_REQUIRED_WORKFLOWS].map((name) => ({ name, type: "file" }))
      const keepIssueTemplates = [...PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES].map((name) => ({ name, type: "file" }))
      const keepSkills = [...PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR.entries()].map(([name, type]) => ({ name, type }))
      const keepOnboardingSkill = [...PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL.entries()].map(([name, type]) => ({ name, type }))
      const baseTreeEntries = [
        ...[...PUBLIC_REPO_REQUIRED_ROOT.entries()]
          .filter(([, type]) => type === "file")
          .map(([path]) => ({ path, type: "blob", mode: "100644" })),
        { path: "bin/hmoc-steward-acp.mjs", type: "blob", mode: "100755" },
        { path: "src/acp.ts", type: "blob", mode: "100644" },
        { path: "test/smoke.test.ts", type: "blob", mode: "100644" },
        ...[...PUBLIC_REPO_REQUIRED_DOCS].map((d) => ({ path: `docs/${d}`, type: "blob", mode: "100644" })),
        ...[...PUBLIC_REPO_REQUIRED_SCRIPTS].map((s) => ({ path: `scripts/${s}`, type: "blob", mode: "100644" })),
        { path: ".github/FUNDING.yml", type: "blob", mode: "100644" },
        ...[...PUBLIC_REPO_REQUIRED_WORKFLOWS].map((w) => ({
          path: `.github/workflows/${w}`,
          type: "blob",
          mode: "100644",
        })),
        ...[...PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES].map((t) => ({
          path: `.github/ISSUE_TEMPLATE/${t}`,
          type: "blob",
          mode: "100644",
        })),
        { path: "skills", type: "tree", mode: "040000" },
        { path: "skills/hmoc-steward-acp-onboarding", type: "tree", mode: "040000" },
        { path: "skills/hmoc-steward-acp-onboarding/SKILL.md", type: "blob", mode: "100644" },
      ]
      const writeGhStub = (
        name: string,
        opts: {
          root?: unknown[]
          docs?: unknown[]
          scripts?: unknown[]
          github?: unknown[]
          workflows?: unknown[]
          issueTemplates?: unknown[]
          skills?: unknown[]
          onboardingSkill?: unknown[]
          tree?: { truncated: boolean; tree: unknown[] }
        } = {}
      ): string => {
        const stubPath = join(work, name)
        const rootJson = JSON.stringify(opts.root ?? keepRoot)
        const docsJson = JSON.stringify(opts.docs ?? keepDocs)
        const scriptsJson = JSON.stringify(opts.scripts ?? keepScripts)
        const githubJson = JSON.stringify(opts.github ?? keepGithub)
        const workflowsJson = JSON.stringify(opts.workflows ?? keepWorkflows)
        const issueTemplatesJson = JSON.stringify(opts.issueTemplates ?? keepIssueTemplates)
        const skillsJson = JSON.stringify(opts.skills ?? keepSkills)
        const onboardingSkillJson = JSON.stringify(opts.onboardingSkill ?? keepOnboardingSkill)
        const treeJson = JSON.stringify(opts.tree ?? { truncated: false, tree: baseTreeEntries })
        writeFileSync(
          stubPath,
          `#!/bin/sh
if [ "$1" = "api" ]; then
  case "$2" in
    */contents/.github/workflows) cat <<'STUBEOF'
${workflowsJson}
STUBEOF
      exit 0 ;;
    */contents/.github/ISSUE_TEMPLATE) cat <<'STUBEOF'
${issueTemplatesJson}
STUBEOF
      exit 0 ;;
    */contents/.github) cat <<'STUBEOF'
${githubJson}
STUBEOF
      exit 0 ;;
    */contents/skills/hmoc-steward-acp-onboarding) cat <<'STUBEOF'
${onboardingSkillJson}
STUBEOF
      exit 0 ;;
    */contents/skills) cat <<'STUBEOF'
${skillsJson}
STUBEOF
      exit 0 ;;
    */contents/scripts) cat <<'STUBEOF'
${scriptsJson}
STUBEOF
      exit 0 ;;
    */contents/docs) cat <<'STUBEOF'
${docsJson}
STUBEOF
      exit 0 ;;
    */contents/) cat <<'STUBEOF'
${rootJson}
STUBEOF
      exit 0 ;;
    */git/trees/HEAD*) cat <<'STUBEOF'
${treeJson}
STUBEOF
      exit 0 ;;
  esac
fi
exit 1
`
        )
        execFileSync("chmod", ["+x", stubPath])
        return stubPath
      }

      const ghPass = writeGhStub("gh-pass.sh")
      const pubPass = readback([
        "--gh-bin",
        ghPass,
        "--repo",
        "owner/repo",
        "--version",
        "0.1.0",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(pubPass.status).toBe(0)
      expect(pubPass.stdout).toMatch(/public-source-manifest-v3 boundary/i)

      // An unapproved root path violates the boundary.
      const ghExtra = writeGhStub("gh-extra.sh", {
        root: [...keepRoot, { name: "legacy", type: "dir" }],
      })
      const extraRes = readback([
        "--gh-bin",
        ghExtra,
        "--repo",
        "owner/repo",
        "--version",
        "0.1.0",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(extraRes.status).toBe(1)
      expect(extraRes.stderr).toMatch(/outside the allowlist/i)

      // A missing kept doc violates the boundary.
      const ghMissing = writeGhStub("gh-missing.sh", { docs: keepDocs.slice(1) })
      const missingRes = readback([
        "--gh-bin",
        ghMissing,
        "--repo",
        "owner/repo",
        "--version",
        "0.1.0",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(missingRes.status).toBe(1)
      expect(missingRes.stderr).toMatch(/missing required files/i)

      // A forbidden script violates the boundary.
      const ghExtraScript = writeGhStub("gh-extra-script.sh", {
        scripts: [...keepScripts, { name: "sync-public.sh", type: "file" }],
      })
      const scriptRes = readback([
        "--gh-bin",
        ghExtraScript,
        "--repo",
        "owner/repo",
        "--version",
        "0.1.0",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(scriptRes.status).toBe(1)
      expect(scriptRes.stderr).toMatch(/outside the allowlist/i)

      // A private workflow file violates the boundary.
      const ghExtraWorkflow = writeGhStub("gh-extra-wf.sh", {
        workflows: [...keepWorkflows, { name: "release-public.yml", type: "file" }],
      })
      const wfRes = readback([
        "--gh-bin",
        ghExtraWorkflow,
        "--repo",
        "owner/repo",
        "--version",
        "0.1.0",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(wfRes.status).toBe(1)
      expect(wfRes.stderr).toMatch(/outside the allowlist/i)

      // An extra skills/ directory (e.g., internal skills/system) violates the boundary.
      const ghExtraSkillDir = writeGhStub("gh-extra-skill-dir.sh", {
        skills: [...keepSkills, { name: "system", type: "dir" }],
      })
      const extraSkillRes = readback([
        "--gh-bin",
        ghExtraSkillDir,
        "--repo",
        "owner/repo",
        "--version",
        "0.1.0",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(extraSkillRes.status).toBe(1)
      expect(extraSkillRes.stderr).toMatch(/outside the allowlist/i)

      // A truncated git/trees response must fail closed.
      const ghTruncated = writeGhStub("gh-truncated.sh", {
        tree: { truncated: true, tree: baseTreeEntries },
      })
      const truncRes = readback([
        "--gh-bin",
        ghTruncated,
        "--repo",
        "owner/repo",
        "--version",
        "0.1.0",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(truncRes.status).toBe(1)
      expect(truncRes.stderr).toMatch(/truncated/i)

      // A missing or unexpected issue template violates the boundary.
      const ghMissingTemplate = writeGhStub("gh-missing-template.sh", {
        issueTemplates: keepIssueTemplates.slice(1),
      })
      const missingTmplRes = readback([
        "--gh-bin",
        ghMissingTemplate,
        "--repo",
        "owner/repo",
        "--version",
        "0.1.0",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(missingTmplRes.status).toBe(1)
      expect(missingTmplRes.stderr).toMatch(/missing required files/i)

      // Forbidden paths in the recursive tree fail closed (including skills/system/*,
      // internal dev docs, nested GLOSSARY.md, nested AGENTS.md, and private nightly workflows/scripts).
      for (const [label, forbiddenPath] of [
        ["skills-system", "skills/system/run-workflow/SKILL.md"],
        ["project-md", "PROJECT.md"],
        ["contributing-md", "CONTRIBUTING.md"],
        ["core-glossary-md", "src/core/GLOSSARY.md"],
        ["src-agents-md", "src/AGENTS.md"],
        ["nightly-wf", ".github/workflows/nightly-upstream-alignment.yml"],
        ["upstream-script", "scripts/check-upstream-versions.ts"],
      ] as const) {
        const ghForbiddenNested = writeGhStub(`gh-forbidden-${label}.sh`, {
          tree: {
            truncated: false,
            tree: [...baseTreeEntries, { path: forbiddenPath, type: "blob", mode: "100644" }],
          },
        })
        const nestedRes = readback([
          "--gh-bin",
          ghForbiddenNested,
          "--repo",
          "owner/repo",
          "--version",
          "0.1.0",
          "--skip-npm",
          "--skip-npx",
        ])
        expect(nestedRes.status, `expected refusal for ${forbiddenPath}`).toBe(1)
        expect(nestedRes.stderr, `expected forbidden paths error for ${forbiddenPath}`).toMatch(/forbidden paths/i)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-readback-npx-diagnostic: a failed cold npx readback names the unversioned command actually invoked and the version it had to resolve", () => {
    const work = tempDir("rel16-readback-npx-diag")
    try {
      const stubDir = join(work, "bin")
      mkdirSync(stubDir, { recursive: true })
      const sha512 = "ab".repeat(64)
      const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`
      const row = JSON.stringify([
        { name: "hmoc-steward-acp", version: "9.9.8", dist: { integrity } },
      ])
      const npmStub = join(stubDir, "npm")
      writeFileSync(
        npmStub,
        `#!/bin/sh
if [ "$1" = "view" ]; then
  printf '%s' '${row}'
  exit 0
fi
exit 1
`,
        { mode: 0o755 }
      )
      const npxArgvLog = join(stubDir, "npx-argv.log")
      writeFileSync(
        join(stubDir, "npx"),
        `#!/bin/sh
printf '%s\\n' "$@" > ${JSON.stringify(npxArgvLog)}
if [ "$#" -eq 3 ] && [ "$1" = "--yes" ] && [ "$2" = "hmoc-steward-acp" ] && [ "$3" = "--version" ]; then
  echo "9.9.7"
  exit 0
fi
echo "rejected npx argv: $*" >&2
exit 2
`,
        { mode: 0o755 }
      )

      const versionedControl = spawnSync(
        join(stubDir, "npx"),
        ["--yes", "hmoc-steward-acp@9.9.8", "--version"],
        { encoding: "utf8" }
      )
      expect(versionedControl.status).toBe(2)

      const res = run(
        READBACK,
        [
          "--version",
          "9.9.8",
          "--mode",
          "non-attested",
          "--expected-sha512",
          sha512,
          "--npm-bin",
          npmStub,
          "--skip-github",
        ],
        REPO_ROOT,
        { PATH: `${stubDir}${delimiter}${process.env.PATH ?? ""}` }
      )
      expect(res.status).toBe(1)
      expect(readFileSync(npxArgvLog, "utf8")).toBe("--yes\nhmoc-steward-acp\n--version\n")
      expect(res.stderr).toContain("npx --yes hmoc-steward-acp --version")
      expect(res.stderr).toMatch(/resolve hmoc-steward-acp to exactly 9\.9\.8|expected .*9\.9\.8/)
      expect(res.stderr).not.toContain("hmoc-steward-acp@9.9.8")
      expect(res.stderr).not.toContain("rejected npx argv")
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-readback-requires-explicit-version: payload, npm and npx readback refuse a stale implicit 0.1.0 target instead of verifying the wrong release", () => {
    const work = tempDir("rel16-readback-version")
    try {
      const marker = join(work, "npm-invoked")
      const npmStub = join(work, "npm")
      writeFileSync(
        npmStub,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(marker)}\nexit 0\n`,
        { mode: 0o755 }
      )

      const res = readback(["--skip-github", "--npm-bin", npmStub])
      expect(res.status).toBe(2)
      expect(res.stderr).toMatch(/--version is required/i)
      expect(existsSync(marker)).toBe(false)

      const positive = readback([
        "--version",
        "0.1.0",
        "--skip-github",
        "--npm-bin",
        npmStub,
      ])
      expect(positive.status).not.toBe(2)
      expect(existsSync(marker)).toBe(true)
      expect(readFileSync(marker, "utf8")).toContain("view")

      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const payloadRes = readback(["--payload", payload])
      expect(payloadRes.status).toBe(2)
      expect(payloadRes.stderr).toMatch(/--version is required/i)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-readback-npm-package: manifest-driven attested/non-attested modes, registry readback, and real sigstore provenance for historical attested releases", () => {
    const work = tempDir("rel16-readback-npm")
    try {
      // --- payload mode -----------------------------------------------------
      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const tgzPath = join(payload, "package.tgz")
      writeFileSync(tgzPath, "frozen tarball bytes for readback\n")
      const tgzSha512 = sha512Hex(tgzPath)
      const tgzShasum = sha1Hex(tgzPath)
      const tgzBytes = readFileSync(tgzPath).length

      // A historical v1 manifest still verifies (attested by construction).
      const manifestV1 = {
        format: "release-candidate-v1",
        package: { name: "hmoc-steward-acp", version: "0.1.0" },
        candidate_sha: "a".repeat(40),
        export: { tree_sha: "b".repeat(40), sync_commit: "c".repeat(40) },
        tarball: { file: "package.tgz", sha512: tgzSha512, shasum: tgzShasum, bytes: tgzBytes },
        gates: {
          sha_on_main: "pass",
          fresh_deps: "pass",
          typecheck: "pass",
          bun_test: "pass",
          secret_scan_export: "pass",
          secret_scan_tarball: "pass",
          pack_smoke: "pass",
        },
        runtime_envelope: { state: "pass", host: "opencode 2.0.28", evidence: "ev", candidate_sha: "a".repeat(40) },
        uat: { state: "pass", evidence: "ev", candidate_sha: "a".repeat(40) },
        provenance: { issuer_repo: "shynlee04/hmoc-steward-acp", workflow: "release-public.yml" },
      }
      writeJson(join(payload, "manifest.json"), manifestV1)

      const payloadPass = readback([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--package",
        "hmoc-steward-acp",
        "--sha",
        "a".repeat(40),
        "--require-promoted",
      ])
      expect(payloadPass.status).toBe(0)

      // A canonical v2 non-attested manifest verifies identically.
      const manifestV2 = {
        format: "release-candidate-v2",
        package: { name: "hmoc-steward-acp", version: "0.1.0" },
        candidate_sha: "a".repeat(40),
        archive: { tree_sha: "b".repeat(40) },
        tarball: { file: "package.tgz", sha512: tgzSha512, shasum: tgzShasum, bytes: tgzBytes },
        gates: manifestV1.gates,
        runtime_envelope: manifestV1.runtime_envelope,
        uat: manifestV1.uat,
        attestation: { mode: "non-attested" },
      }
      writeJson(join(payload, "manifest.json"), manifestV2)
      const payloadV2Pass = readback([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--package",
        "hmoc-steward-acp",
        "--sha",
        "a".repeat(40),
        "--require-promoted",
      ])
      expect(payloadV2Pass.status).toBe(0)

      // Malformed manifest (any-shaped junk) is a boundary refusal.
      writeFileSync(join(payload, "manifest.json"), '{"format": 42}')
      const malformed = readback(["--payload", payload, "--version", "0.1.0"])
      expect(malformed.status).not.toBe(0)
      writeJson(join(payload, "manifest.json"), manifestV2)

      // Tampered tarball bytes.
      writeFileSync(tgzPath, "tampered bytes\n")
      const tampered = readback(["--payload", payload, "--version", "0.1.0"])
      expect(tampered.status).toBe(1)
      writeFileSync(tgzPath, "frozen tarball bytes for readback\n")

      // --- npm registry stub + public Sigstore reference fixture ------------
      // Public reference bundle (`sigstore@5.0.0`, workflow
      // `sigstore/sigstore-js/.github/workflows/release.yml@refs/heads/main`),
      // NOT an unpublished `hmoc-steward-acp` release proof.
      const FIXTURE_DIR = join(REPO_ROOT, "test/fixtures/sigstore")
      const ATTEST_FIXTURE = join(FIXTURE_DIR, "sigstore-5.0.0-attestation-fixture.json")
      const TUF_FIXTURE_REPO = join(FIXTURE_DIR, "tuf/tuf-repo-cdn.sigstore.dev")
      const TUF_FIXTURE_FILES = [
        "root.json",
        "snapshot.json",
        "targets.json",
        "timestamp.json",
        "targets/trusted_root.json",
      ] as const

      const sha256Hex = (p: string): string =>
        createHash("sha256").update(readFileSync(p)).digest("hex")

      const fixtureHashesBefore = new Map<string, string>([
        [ATTEST_FIXTURE, sha256Hex(ATTEST_FIXTURE)],
        ...TUF_FIXTURE_FILES.map(
          (rel): [string, string] => [
            join(TUF_FIXTURE_REPO, rel),
            sha256Hex(join(TUF_FIXTURE_REPO, rel)),
          ]
        ),
      ])
      expect(fixtureHashesBefore.get(ATTEST_FIXTURE)).toBe(
        "eb82424f8acabd3b7eb31935bfda5d1bc5ebab511475af4c32ea377ecba6187c"
      )

      // Copy the committed TUF cache into owned scratch so verification never
      // mutates committed fixture files.
      const scratchTufCache = join(work, "tuf-cache")
      const scratchTufRepo = join(scratchTufCache, "tuf-repo-cdn.sigstore.dev")
      mkdirSync(scratchTufRepo, { recursive: true })
      cpSync(TUF_FIXTURE_REPO, scratchTufRepo, { recursive: true })
      const scratchTufRoot = join(scratchTufRepo, "root.json")

      const SIGSTORE_PKG = "sigstore"
      const SIGSTORE_VER = "5.0.0"
      const SIGSTORE_SHA512 =
        "849a897e81bf7b8a8541a6ae40bd3473a27a16b1cb0462ad905bd6dc96d34881053a12eb4a375233f81677fc9439f628fe0b0445e8535c60b5559597fbd5f80e"
      const SIGSTORE_INTEGRITY = `sha512-${Buffer.from(SIGSTORE_SHA512, "hex").toString("base64")}`
      const SIGSTORE_SHASUM = "b08dc7522368e06bc0a091b2537bc2eb5b858d27"
      const SIGSTORE_ISSUER_REPO = "sigstore/sigstore-js"
      const SIGSTORE_ISSUER_WORKFLOW = "release.yml"

      function readbackBounded(args: string[]): CmdResult {
        const res = spawnSync("bun", [READBACK, ...args], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 15_000,
        })
        return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" }
      }

      function writeNpmViewStub(name: string, payloadJson: string): string {
        const stubPath = join(work, name)
        writeFileSync(
          stubPath,
          `#!/bin/sh
if [ "$1" = "view" ]; then
  case "$2" in
    "sigstore@5.0.0"|"sigstore"|"sigstore-other@5.0.0"|"sigstore-other")
      cat << 'EOF'
${payloadJson}
EOF
      exit 0
      ;;
    "hmoc-steward-acp@0.1.0"|"hmoc-steward-acp")
      cat << 'EOF'
${JSON.stringify([
    {
      name: "hmoc-steward-acp",
      version: "0.1.0",
      dist: {
        shasum: tgzShasum,
        integrity: `sha512-${Buffer.from(tgzSha512, "hex").toString("base64")}`,
      },
    },
  ])}
EOF
      exit 0
      ;;
    *)
      echo "npm error code E404" >&2
      echo "npm error 404 Not Found" >&2
      exit 1
      ;;
  esac
fi
exit 1
`
        )
        execFileSync("chmod", ["+x", stubPath])
        return stubPath
      }

      const validRowObj = {
        name: SIGSTORE_PKG,
        version: SIGSTORE_VER,
        dist: {
          shasum: SIGSTORE_SHASUM,
          integrity: SIGSTORE_INTEGRITY,
          attestations: {
            url: "https://registry.npmjs.org/-/npm/v1/attestations/sigstore@5.0.0",
            provenance: {
              predicateType: "https://slsa.dev/provenance/v1",
            },
          },
        },
      }

      const mockNpm = writeNpmViewStub(
        "npm-stub.sh",
        JSON.stringify([validRowObj], null, 2)
      )

      const baseNpmArgs = [
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        ATTEST_FIXTURE,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ]

      // Full provenance chain verified offline via official sigstore.verify
      // against real npm view singleton-array + dist.attestations object shape.
      const npmPass = readbackBounded(["--npm-bin", mockNpm, ...baseNpmArgs])
      expect(npmPass.stderr).toBe("")
      expect(npmPass.status).toBe(0)
      expect(npmPass.stdout).toContain(
        "verify-release-readback: npm package sigstore@5.0.0 verified cleanly (incl. sigstore provenance)"
      )

      // Legacy bare-object compatibility: exact name + version bare object with
      // dist.attestations object normalizes cleanly.
      const bareObjNpm = writeNpmViewStub(
        "npm-bare-obj.sh",
        JSON.stringify(validRowObj, null, 2)
      )
      const bareObjPass = readbackBounded(["--npm-bin", bareObjNpm, ...baseNpmArgs])
      expect(bareObjPass.stderr).toBe("")
      expect(bareObjPass.status).toBe(0)
      expect(bareObjPass.stdout).toContain(
        "verify-release-readback: npm package sigstore@5.0.0 verified cleanly (incl. sigstore provenance)"
      )

      // When no frozen --expected-sha512 is supplied, derive expected digest
      // from registry dist.integrity and explicitly disclose that it is
      // registry integrity, NOT frozen candidate proof.
      const derivedArgs = [
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--attest-file",
        ATTEST_FIXTURE,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ]
      const derivedPass = readbackBounded(derivedArgs)
      expect(derivedPass.stderr).toBe("")
      expect(derivedPass.status).toBe(0)
      expect(derivedPass.stdout).toMatch(/registry.*integrity.*not frozen candidate proof/i)
      expect(derivedPass.stdout).toContain(
        "verify-release-readback: npm package sigstore@5.0.0 verified cleanly (incl. sigstore provenance)"
      )

      // Removed private fake-CA flag (--fulcio-roots) is rejected at CLI boundary.
      const fulcioFlagRes = readbackBounded([
        "--npm-bin",
        mockNpm,
        ...baseNpmArgs,
        "--fulcio-roots",
        scratchTufRoot,
      ])
      expect(fulcioFlagRes.status).toBe(2)
      expect(fulcioFlagRes.stderr).toContain("unknown flag: --fulcio-roots")

      // --- non-attested mode: the canonical private-CI release --------------
      // Registry row WITHOUT attestations verifies: dist.shasum +
      // dist.integrity bind the published bytes; no provenance is required
      // or claimed.
      const noAttestRowNpm = writeNpmViewStub(
        "npm-noattest-row.sh",
        JSON.stringify([
          {
            name: SIGSTORE_PKG,
            version: SIGSTORE_VER,
            dist: { shasum: SIGSTORE_SHASUM, integrity: SIGSTORE_INTEGRITY },
          },
        ])
      )
      const nonAttestedPass = readbackBounded([
        "--npm-bin",
        noAttestRowNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--mode",
        "non-attested",
        "--skip-github",
        "--skip-npx",
      ])
      expect(nonAttestedPass.status).toBe(0)
      expect(nonAttestedPass.stdout).toContain("non-attested")
      expect(nonAttestedPass.stdout).not.toContain("sigstore provenance")

      // Wrong expected hash still fails closed in non-attested mode.
      const nonAttestedMismatch = readbackBounded([
        "--npm-bin",
        noAttestRowNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        "0".repeat(40),
        "--mode",
        "non-attested",
        "--skip-github",
        "--skip-npx",
      ])
      expect(nonAttestedMismatch.status).toBe(1)
      expect(nonAttestedMismatch.stderr).toMatch(/shasum/i)

      // The manifest's declared mode is authoritative: a v2 non-attested
      // payload drives the npm leg without --mode and needs no attestations.
      const manifestDriven = readbackBounded([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--package",
        "hmoc-steward-acp",
        "--sha",
        "a".repeat(40),
        "--npm-bin",
        mockNpm,
        "--skip-github",
        "--skip-npx",
      ])
      expect(manifestDriven.status).toBe(0)
      expect(manifestDriven.stdout).toContain("non-attested")

      // A conflicting --mode against the manifest declaration is refused.
      const modeConflict = readbackBounded([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--package",
        "hmoc-steward-acp",
        "--mode",
        "attested",
        "--skip-github",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(modeConflict.status).toBe(2)
      expect(modeConflict.stderr).toMatch(/conflicts with the manifest/i)

      // An attested v1 manifest conflicts with --mode non-attested likewise.
      writeJson(join(payload, "manifest.json"), manifestV1)
      const modeConflictV1 = readbackBounded([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--package",
        "hmoc-steward-acp",
        "--mode",
        "non-attested",
        "--skip-github",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(modeConflictV1.status).toBe(2)
      expect(modeConflictV1.stderr).toMatch(/conflicts with the manifest/i)

      // An attested manifest never verifies under a registry row without
      // provenance — the declared policy is honored, not downgraded.
      const attestedNoProv = readbackBounded([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--package",
        "hmoc-steward-acp",
        "--npm-bin",
        mockNpm,
        "--skip-github",
        "--skip-npx",
      ])
      expect(attestedNoProv.status).toBe(1)
      expect(attestedNoProv.stderr).toMatch(/provenance attestation|signatures are not provenance/i)

      // Manifest-declared issuer binding: conflicting flags are refused.
      const issuerConflict = readbackBounded([
        "--payload",
        payload,
        "--version",
        "0.1.0",
        "--package",
        "hmoc-steward-acp",
        "--issuer-repo",
        "evilorg/other-repo",
        "--skip-github",
        "--skip-npm",
        "--skip-npx",
      ])
      expect(issuerConflict.status).toBe(2)
      expect(issuerConflict.stderr).toMatch(/conflicts with the manifest's declared issuer/i)
      writeJson(join(payload, "manifest.json"), manifestV2)

      // An invalid --mode value is a boundary refusal.
      const badMode = readbackBounded(["--mode", "signed", "--version", "0.1.0"])
      expect(badMode.status).toBe(2)
      expect(badMode.stderr).toMatch(/--mode must be attested or non-attested/i)

      // Zero matching rows (empty array, wrong package name, wrong version) must refuse.
      const emptyArrayNpm = writeNpmViewStub("npm-empty-arr.sh", "[]")
      const emptyArrayRes = readbackBounded(["--npm-bin", emptyArrayNpm, ...baseNpmArgs])
      expect(emptyArrayRes.status).toBe(1)
      expect(emptyArrayRes.stderr).toMatch(/match|singleton|row/i)

      const wrongPkgNpm = writeNpmViewStub(
        "npm-wrong-pkg.sh",
        JSON.stringify([{ ...validRowObj, name: "other-pkg" }])
      )
      const wrongPkgRes = readbackBounded(["--npm-bin", wrongPkgNpm, ...baseNpmArgs])
      expect(wrongPkgRes.status).toBe(1)
      expect(wrongPkgRes.stderr).toMatch(/match|singleton|row|sigstore/i)

      const wrongVerNpm = writeNpmViewStub(
        "npm-wrong-ver.sh",
        JSON.stringify([{ ...validRowObj, version: "5.0.1" }])
      )
      const wrongVerRes = readbackBounded(["--npm-bin", wrongVerNpm, ...baseNpmArgs])
      expect(wrongVerRes.status).toBe(1)
      expect(wrongVerRes.stderr).toMatch(/match|singleton|row|5\.0\.0/i)

      // Duplicate matching rows and multi-row ambiguous arrays must refuse.
      const dupMatchNpm = writeNpmViewStub(
        "npm-dup-match.sh",
        JSON.stringify([validRowObj, validRowObj])
      )
      const dupMatchRes = readbackBounded(["--npm-bin", dupMatchNpm, ...baseNpmArgs])
      expect(dupMatchRes.status).toBe(1)
      expect(dupMatchRes.stderr).toMatch(/match|singleton|row|duplicate|ambiguous/i)

      const multiRowNpm = writeNpmViewStub(
        "npm-multi-row.sh",
        JSON.stringify([{ ...validRowObj, version: "4.9.0" }, validRowObj])
      )
      const multiRowRes = readbackBounded(["--npm-bin", multiRowNpm, ...baseNpmArgs])
      expect(multiRowRes.status).toBe(1)
      expect(multiRowRes.stderr).toMatch(/match|singleton|row|ambiguous/i)

      // Malformed array elements or missing required name/version must refuse.
      const missingNameNpm = writeNpmViewStub(
        "npm-missing-name.sh",
        JSON.stringify([{ version: SIGSTORE_VER, dist: validRowObj.dist }])
      )
      const missingNameRes = readbackBounded(["--npm-bin", missingNameNpm, ...baseNpmArgs])
      expect(missingNameRes.status).toBe(1)
      expect(missingNameRes.stderr).toMatch(/schema|name/i)

      const malformedArrNpm = writeNpmViewStub(
        "npm-malformed-arr.sh",
        JSON.stringify([validRowObj, "malformed-row"])
      )
      const malformedArrRes = readbackBounded(["--npm-bin", malformedArrNpm, ...baseNpmArgs])
      expect(malformedArrRes.status).toBe(1)
      expect(malformedArrRes.stderr).toMatch(/schema/i)

      // Legacy/imagined dist.attestations array shape must be refused.
      const attestArrNpm = writeNpmViewStub(
        "npm-attest-arr.sh",
        JSON.stringify([
          {
            name: SIGSTORE_PKG,
            version: SIGSTORE_VER,
            dist: {
              shasum: SIGSTORE_SHASUM,
              integrity: SIGSTORE_INTEGRITY,
              attestations: [
                {
                  url: "https://registry.npmjs.org/-/npm/v1/attestations/sigstore@5.0.0",
                  predicateType: "https://slsa.dev/provenance/v1",
                },
              ],
            },
          },
        ])
      )
      const attestArrRes = readbackBounded(["--npm-bin", attestArrNpm, ...baseNpmArgs])
      expect(attestArrRes.status).toBe(1)
      expect(attestArrRes.stderr).toMatch(/schema|attestations/i)

      // Blank/whitespace-only dist.attestations.url must be refused before
      // reading even --attest-file.
      const blankUrlNpm = writeNpmViewStub(
        "npm-blank-url.sh",
        JSON.stringify([
          {
            name: SIGSTORE_PKG,
            version: SIGSTORE_VER,
            dist: {
              shasum: SIGSTORE_SHASUM,
              integrity: SIGSTORE_INTEGRITY,
              attestations: {
                url: "   ",
                provenance: { predicateType: "https://slsa.dev/provenance/v1" },
              },
            },
          },
        ])
      )
      const blankUrlRes = readbackBounded(["--npm-bin", blankUrlNpm, ...baseNpmArgs])
      expect(blankUrlRes.status).toBe(1)
      expect(blankUrlRes.stderr).toMatch(/attestation|provenance/i)

      // Registry signatures without a slsa provenance bundle do not count.
      const noAttestNpm = writeNpmViewStub(
        "npm-sigonly.sh",
        JSON.stringify({
          name: SIGSTORE_PKG,
          version: SIGSTORE_VER,
          dist: {
            shasum: SIGSTORE_SHASUM,
            integrity: SIGSTORE_INTEGRITY,
            signatures: [{ sig: "x", keyid: "y" }],
          },
        })
      )
      const sigOnly = readbackBounded(["--npm-bin", noAttestNpm, ...baseNpmArgs])
      expect(sigOnly.status).toBe(1)
      expect(sigOnly.stderr).toMatch(/attestation|provenance/i)

      // Malformed or missing dist.integrity SRI must fail closed.
      const badSriNpm = writeNpmViewStub(
        "npm-bad-sri.sh",
        JSON.stringify([
          {
            ...validRowObj,
            dist: {
              ...validRowObj.dist,
              integrity: "sha256-notasha512digest==",
            },
          },
        ])
      )
      const badSriRes = readbackBounded(["--npm-bin", badSriNpm, ...baseNpmArgs])
      expect(badSriRes.status).toBe(1)
      expect(badSriRes.stderr).toMatch(/integrity|sha512/i)

      const malformedB64SriNpm = writeNpmViewStub(
        "npm-malformed-b64-sri.sh",
        JSON.stringify([
          {
            ...validRowObj,
            dist: {
              ...validRowObj.dist,
              integrity: "sha512-not_valid_64_byte_sri",
            },
          },
        ])
      )
      const malformedB64SriRes = readbackBounded([
        "--npm-bin",
        malformedB64SriNpm,
        ...baseNpmArgs,
      ])
      expect(malformedB64SriRes.status).toBe(1)
      expect(malformedB64SriRes.stderr).toMatch(/integrity|sha512/i)

      // Registry dist.integrity sha512 mismatching frozen --expected-sha512 must fail closed.
      const otherSha512 = "d".repeat(128)
      const otherIntegrity = `sha512-${Buffer.from(otherSha512, "hex").toString("base64")}`
      const mismatchIntegrityNpm = writeNpmViewStub(
        "npm-mismatch-integrity.sh",
        JSON.stringify([
          {
            ...validRowObj,
            dist: {
              ...validRowObj.dist,
              integrity: otherIntegrity,
            },
          },
        ])
      )
      const mismatchIntegrityRes = readbackBounded([
        "--npm-bin",
        mismatchIntegrityNpm,
        ...baseNpmArgs,
      ])
      expect(mismatchIntegrityRes.status).toBe(1)
      expect(mismatchIntegrityRes.stderr).toMatch(/integrity|sha512|mismatch/i)

      // Mutated bundle fixtures derived from the genuine public bundle in scratch:
      const genuineDoc = JSON.parse(readFileSync(ATTEST_FIXTURE, "utf8")) as {
        attestations: Array<{
          predicateType: string
          bundle: {
            mediaType: string
            dsseEnvelope: {
              payload: string
              payloadType: string
              signatures: Array<{ keyid: string; sig: string }>
            }
            verificationMaterial: {
              certificate?: { rawBytes: string }
              tlogEntries: Array<{
                logIndex: string
                logId: { keyId: string }
                kindVersion: { kind: string; version: string }
                integratedTime: string
                inclusionPromise?: { signedEntryTimestamp: string }
                inclusionProof?: unknown
                canonicalizedBody: string
              }>
              timestampVerificationData?: unknown
            }
          }
        }>
      }

      // 1. Forged integratedTime (+1s inside certificate window: breaks Rekor SET).
      const forgedTimeDoc = structuredClone(genuineDoc)
      const slsaIdx = forgedTimeDoc.attestations.findIndex(
        (a) => a.predicateType === "https://slsa.dev/provenance/v1"
      )
      expect(slsaIdx).toBeGreaterThanOrEqual(0)
      const origTime = Number(
        forgedTimeDoc.attestations[slsaIdx]!.bundle.verificationMaterial.tlogEntries[0]!
          .integratedTime
      )
      forgedTimeDoc.attestations[slsaIdx]!.bundle.verificationMaterial.tlogEntries[0]!.integratedTime =
        String(origTime + 1)
      const attestForgedTime = join(work, "attest-forged-time.json")
      writeJson(attestForgedTime, forgedTimeDoc)

      const forgedTimeRes = readbackBounded([
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        attestForgedTime,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ])
      expect(forgedTimeRes.status).toBe(1)
      expect(forgedTimeRes.stderr).toMatch(
        /TLOG_INCLUSION_PROMISE_ERROR|TIMESTAMP_ERROR|CERTIFICATE_ERROR|inclusion promise|timestamp/i
      )

      // 2. Forged SET (signedEntryTimestamp in inclusionPromise tampered).
      const forgedSetDoc = structuredClone(genuineDoc)
      const setB64 =
        forgedSetDoc.attestations[slsaIdx]!.bundle.verificationMaterial.tlogEntries[0]!
          .inclusionPromise!.signedEntryTimestamp
      const setBuf = Buffer.from(setB64, "base64")
      setBuf[setBuf.length - 1] = (setBuf[setBuf.length - 1] ?? 0) ^ 0xff
      forgedSetDoc.attestations[slsaIdx]!.bundle.verificationMaterial.tlogEntries[0]!.inclusionPromise!.signedEntryTimestamp =
        setBuf.toString("base64")
      const attestForgedSet = join(work, "attest-forged-set.json")
      writeJson(attestForgedSet, forgedSetDoc)

      const forgedSetRes = readbackBounded([
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        attestForgedSet,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ])
      expect(forgedSetRes.status).toBe(1)
      expect(forgedSetRes.stderr).toMatch(/TLOG_INCLUSION_PROMISE_ERROR|inclusion promise/i)

      // 3. Forged DSSE signature.
      const forgedSigDoc = structuredClone(genuineDoc)
      const sigB64 = forgedSigDoc.attestations[slsaIdx]!.bundle.dsseEnvelope.signatures[0]!.sig
      const sigBuf = Buffer.from(sigB64, "base64")
      sigBuf[sigBuf.length - 1] = (sigBuf[sigBuf.length - 1] ?? 0) ^ 0xff
      forgedSigDoc.attestations[slsaIdx]!.bundle.dsseEnvelope.signatures[0]!.sig =
        sigBuf.toString("base64")
      const attestForgedSig = join(work, "attest-forged-sig.json")
      writeJson(attestForgedSig, forgedSigDoc)

      const forgedSigRes = readbackBounded([
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        attestForgedSig,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ])
      expect(forgedSigRes.status).toBe(1)
      expect(forgedSigRes.stderr).toMatch(/TLOG_BODY_ERROR|SIGNATURE_ERROR|signature/i)

      // 4. Wrong issuer repository in certificate identity policy is refused.
      const badIssuer = readbackBounded([
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        ATTEST_FIXTURE,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        "evilorg/other-repo",
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ])
      expect(badIssuer.status).toBe(1)
      expect(badIssuer.stderr).toMatch(/UNTRUSTED_SIGNER_ERROR|certificate identity|issuer/i)

      // 5. Workflow SAN suffix lookalike (release.yml.evil), prefix lookalike
      // (release), and non-main branch ref must all be refused.
      const evilSuffix = readbackBounded([
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        ATTEST_FIXTURE,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        "release.yml.evil",
        "--skip-github",
        "--skip-npx",
      ])
      expect(evilSuffix.status).toBe(1)
      expect(evilSuffix.stderr).toMatch(/UNTRUSTED_SIGNER_ERROR|certificate identity|workflow|issuer/i)

      const prefixLookalike = readbackBounded([
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        ATTEST_FIXTURE,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        "release",
        "--skip-github",
        "--skip-npx",
      ])
      expect(prefixLookalike.status).toBe(1)
      expect(prefixLookalike.stderr).toMatch(
        /UNTRUSTED_SIGNER_ERROR|certificate identity|workflow|issuer/i
      )

      const nonMainBranch = readbackBounded([
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        ATTEST_FIXTURE,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        "release.yml@refs/heads/feature",
        "--skip-github",
        "--skip-npx",
      ])
      expect(nonMainBranch.status).toBe(1)
      expect(nonMainBranch.stderr).toMatch(
        /UNTRUSTED_SIGNER_ERROR|certificate identity|workflow|ref|issuer/i
      )

      // 5b. Explicit --issuer-ref policy:
      // - refs/heads/main is accepted and verifies the genuine main-signed fixture;
      // - refs/tags/v<requested-version> is accepted by policy and composes the exact
      //   tag workflow URI, which then rejects the main-signed fixture because the
      //   certificate SAN is @refs/heads/main rather than @refs/tags/v5.0.0;
      // - arbitrary branches, wildcards, wrong-version tags, and conflicting inline
      //   refs are refused at the ref policy boundary.
      expect(
        composeWorkflowIdentityUri({
          issuerRepo: SIGSTORE_ISSUER_REPO,
          issuerWorkflow: SIGSTORE_ISSUER_WORKFLOW,
          version: SIGSTORE_VER,
        })
      ).toBe("https://github.com/sigstore/sigstore-js/.github/workflows/release.yml@refs/heads/main")
      expect(
        composeWorkflowIdentityUri({
          issuerRepo: SIGSTORE_ISSUER_REPO,
          issuerWorkflow: SIGSTORE_ISSUER_WORKFLOW,
          version: SIGSTORE_VER,
          issuerRef: "refs/heads/main",
        })
      ).toBe("https://github.com/sigstore/sigstore-js/.github/workflows/release.yml@refs/heads/main")
      expect(
        composeWorkflowIdentityUri({
          issuerRepo: SIGSTORE_ISSUER_REPO,
          issuerWorkflow: SIGSTORE_ISSUER_WORKFLOW,
          version: SIGSTORE_VER,
          issuerRef: "refs/tags/v5.0.0",
        })
      ).toBe("https://github.com/sigstore/sigstore-js/.github/workflows/release.yml@refs/tags/v5.0.0")

      for (const badIssuerRef of [
        "",
        "refs/heads/feature",
        "refs/heads/release",
        "refs/tags/v*",
        "refs/tags/*",
        "refs/tags/v5.0.1",
        "refs/tags/v0.1.0",
        "refs/tags/5.0.0",
        "v5.0.0",
        "main",
      ]) {
        expect(() =>
          composeWorkflowIdentityUri({
            issuerRepo: SIGSTORE_ISSUER_REPO,
            issuerWorkflow: SIGSTORE_ISSUER_WORKFLOW,
            version: SIGSTORE_VER,
            issuerRef: badIssuerRef,
          })
        ).toThrow(/--issuer-ref.*not allowed/i)
      }
      expect(() =>
        composeWorkflowIdentityUri({
          issuerRepo: SIGSTORE_ISSUER_REPO,
          issuerWorkflow: "release.yml@refs/heads/main",
          version: SIGSTORE_VER,
          issuerRef: "refs/tags/v5.0.0",
        })
      ).toThrow(/conflict/i)

      const explicitMainRefPass = readbackBounded([
        "--npm-bin",
        mockNpm,
        ...baseNpmArgs,
        "--issuer-ref",
        "refs/heads/main",
      ])
      expect(explicitMainRefPass.stderr).toBe("")
      expect(explicitMainRefPass.status).toBe(0)

      const exactVersionTagRefMismatch = readbackBounded([
        "--npm-bin",
        mockNpm,
        ...baseNpmArgs,
        "--issuer-ref",
        "refs/tags/v5.0.0",
      ])
      expect(exactVersionTagRefMismatch.status).toBe(1)
      expect(exactVersionTagRefMismatch.stderr).toMatch(/UNTRUSTED_SIGNER_ERROR|certificate identity/i)
      expect(exactVersionTagRefMismatch.stderr).toContain(
        "https://github.com/sigstore/sigstore-js/.github/workflows/release.yml@refs/tags/v5.0.0"
      )

      for (const badCliRef of ["refs/heads/feature", "refs/tags/v*", "refs/tags/v5.0.1"]) {
        const badRefRes = readbackBounded([
          "--npm-bin",
          mockNpm,
          ...baseNpmArgs,
          "--issuer-ref",
          badCliRef,
        ])
        expect(badRefRes.status).toBe(1)
        expect(badRefRes.stderr).toMatch(/--issuer-ref|not allowed/i)
      }

      // 6. Authenticated bundle whose signed in-toto subject name
      // (pkg:npm/sigstore@5.0.0) does not match pkg:npm/<requestedpkg>@<version>.
      const wrongSubjectNameNpm = writeNpmViewStub(
        "npm-wrong-subject-name.sh",
        JSON.stringify([
          {
            ...validRowObj,
            name: "sigstore-other",
          },
        ])
      )
      const wrongSubjectNameRes = readbackBounded([
        "--npm-bin",
        wrongSubjectNameNpm,
        "--package",
        "sigstore-other",
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        SIGSTORE_SHA512,
        "--attest-file",
        ATTEST_FIXTURE,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ])
      expect(wrongSubjectNameRes.status).toBe(1)
      expect(wrongSubjectNameRes.stderr).toMatch(/subject|pkg:npm\/sigstore-other@5\.0\.0/i)

      // 7. Authenticated bundle whose signed in-toto subject digest does not
      // match expected-sha512 (even when registry dist.integrity matches expected-sha512).
      const badDigest = readbackBounded([
        "--npm-bin",
        mismatchIntegrityNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        otherSha512,
        "--attest-file",
        ATTEST_FIXTURE,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ])
      expect(badDigest.status).toBe(1)
      expect(badDigest.stderr).toMatch(/subject|digest|sha512/i)

      // 8. Split correlation: Entry A is genuinely signed by the expected
      // workflow identity (carrying SIGSTORE_SHA512), Entry B claims
      // otherSha512 in its payload — no single authenticated entry binds both
      // the expected identity and otherSha512, so verification must fail.
      const splitDoc = structuredClone(genuineDoc)
      const entryB = structuredClone(genuineDoc.attestations[slsaIdx]!)
      entryB.bundle.dsseEnvelope.payload = Buffer.from(
        JSON.stringify({
          _type: "https://in-toto.io/Statement/v1",
          subject: [{ name: "pkg:npm/sigstore@5.0.0", digest: { sha512: otherSha512 } }],
          predicateType: "https://slsa.dev/provenance/v1",
          predicate: {},
        })
      ).toString("base64")
      splitDoc.attestations.push(entryB)
      const attestSplit = join(work, "attest-split.json")
      writeJson(attestSplit, splitDoc)

      const splitEntry = readbackBounded([
        "--npm-bin",
        mismatchIntegrityNpm,
        "--package",
        SIGSTORE_PKG,
        "--version",
        SIGSTORE_VER,
        "--expected-shasum",
        SIGSTORE_SHASUM,
        "--expected-sha512",
        otherSha512,
        "--attest-file",
        attestSplit,
        "--tuf-root",
        scratchTufRoot,
        "--tuf-cache",
        scratchTufCache,
        "--issuer-repo",
        SIGSTORE_ISSUER_REPO,
        "--issuer-workflow",
        SIGSTORE_ISSUER_WORKFLOW,
        "--skip-github",
        "--skip-npx",
      ])
      expect(splitEntry.status).toBe(1)
      expect(splitEntry.stderr).toMatch(/provenance|subject|sha512|TLOG_BODY_ERROR/i)

      // 404 is a designated bootstrap STOP, never a warning-then-publish.
      const npm404 = readbackBounded([
        "--assert-package-exists",
        "--npm-bin",
        mockNpm,
        "--package",
        "never-published-pkg",
      ])
      expect(npm404.status).toBe(1)
      expect(npm404.stderr + npm404.stdout).toMatch(/STOP|bootstrap|404/i)

      // Package present -> assert-package-exists passes.
      const exists = readbackBounded([
        "--assert-package-exists",
        "--npm-bin",
        mockNpm,
        "--package",
        SIGSTORE_PKG,
      ])
      expect(exists.status).toBe(0)

      // Committed fixture files must never be mutated by verification runs.
      for (const [fixturePath, expectedSha] of fixtureHashesBefore.entries()) {
        expect(sha256Hex(fixturePath)).toBe(expectedSha)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_LONG_TIMEOUT_MS)

  it("release-readback-registry-visibility-wait: bounded retries only on clean npm E404, truthful attempt accounting", () => {
    const work = tempDir("rel16-registry-wait")
    try {
      const sha512 = "ab".repeat(64)
      const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`
      const row = JSON.stringify([
        { name: "hmoc-steward-acp", version: "9.9.9", dist: { integrity } },
      ])
      const stubDir = join(work, "bin")
      mkdirSync(stubDir, { recursive: true })

      const countingStub = (
        name: string,
        countFile: string,
        body: string
      ): string => {
        const bin = join(stubDir, name)
        writeFileSync(
          bin,
          `#!/bin/sh
if [ "$1" = "view" ]; then
  n=$(cat ${JSON.stringify(countFile)} 2>/dev/null || echo 0)
  n=$((n + 1))
  printf '%s' "$n" > ${JSON.stringify(countFile)}
${body}
fi
exit 1
`,
          { mode: 0o755 }
        )
        return bin
      }
      const attemptsIn = (countFile: string): number =>
        existsSync(countFile) ? Number(readFileSync(countFile, "utf8") || "0") : 0

      const flakyCount = join(work, "flaky.count")
      const flakyArgv = join(work, "flaky.argv")
      const npmFlaky = countingStub(
        "npm-flaky",
        flakyCount,
        `  printf '%s' "$*" > ${JSON.stringify(flakyArgv)}
  if [ "$n" -lt 3 ]; then
    echo "npm error code E404" >&2
    echo "npm error 404 Not Found - GET https://registry.npmjs.org/hmoc-steward-acp - Not found" >&2
    exit 1
  fi
  printf '%s' '${row}'
  exit 0`
      )

      const base = [
        "--version",
        "9.9.9",
        "--mode",
        "non-attested",
        "--expected-sha512",
        sha512,
        "--skip-github",
        "--skip-npx",
      ]

      // The propagation race: two clean E404s then the row appears — the wait
      // resolves on the third real attempt and reports it truthfully.
      const pass = readback([
        ...base,
        "--npm-bin",
        npmFlaky,
        "--registry-wait-ms",
        "30000",
        "--registry-poll-ms",
        "10",
      ])
      expect(pass.stderr).toBe("")
      expect(pass.status).toBe(0)
      expect(attemptsIn(flakyCount)).toBe(3)
      expect(pass.stdout).toMatch(/visible after 3 attempts/)
      expect(pass.stdout).toContain("non-attested")
      // The registry probe is forced fresh — never a cached packument.
      expect(readFileSync(flakyArgv, "utf8")).toBe(
        "view hmoc-steward-acp@9.9.9 --json --prefer-online"
      )

      // Deadline: an always-absent row burns the wait budget and fails
      // unresolved — bounded attempts, honest failure, never a silent pass.
      const goneCount = join(work, "gone.count")
      const npmGone = countingStub(
        "npm-gone",
        goneCount,
        `  echo "npm error code E404" >&2
  echo "npm error 404 Not Found" >&2
  exit 1`
      )
      const goneStarted = Date.now()
      const gone = readback([
        ...base,
        "--npm-bin",
        npmGone,
        "--registry-wait-ms",
        "2000",
        "--registry-poll-ms",
        "50",
      ])
      const goneElapsed = Date.now() - goneStarted
      expect(gone.status).toBe(1)
      // Either honest terminal mode: clean-404s exhausting the budget reports
      // "not visible/unresolved"; a final attempt overlapping the deadline is
      // killed at its capped child timeout and reported as a transport
      // timeout. Both are bounded nonzero failures — never a silent pass.
      expect(gone.stderr).toMatch(/not visible|unresolved|timed out/i)
      // The wait actually ran to its wall-bounded deadline: a single-shot exit
      // lands in milliseconds, while load only ever inflates elapsed — the
      // lower bound can never false-fail. Exact deadline semantics (loop-top
      // guard, budget cap, attempt accounting) are proven deterministically by
      // the injected-clock seam test below.
      expect(goneElapsed).toBeGreaterThanOrEqual(1800)
      expect(attemptsIn(goneCount)).toBeLessThanOrEqual(50)

      // Default stays single-shot: no wait flags -> exactly one attempt, the
      // bootstrap STOP contract preserved.
      rmSync(goneCount, { force: true })
      const single = readback([...base, "--npm-bin", npmGone])
      expect(single.status).toBe(1)
      expect(single.stderr).toMatch(/STOP|bootstrap/i)
      expect(attemptsIn(goneCount)).toBe(1)

      // A non-clean failure is never retried: network-error output dies on
      // the first attempt even with a generous wait budget.
      const netCount = join(work, "net.count")
      const npmNet = countingStub(
        "npm-net",
        netCount,
        `  echo "npm error code ENETWORK" >&2
  echo "npm error network request to https://registry.npmjs.org failed" >&2
  exit 1`
      )
      const net = readback([
        ...base,
        "--npm-bin",
        npmNet,
        "--registry-wait-ms",
        "30000",
        "--registry-poll-ms",
        "10",
      ])
      expect(net.status).toBe(1)
      expect(net.stderr).toMatch(/npm view failed|network/i)
      expect(attemptsIn(netCount)).toBe(1)

      // A stray "404" anywhere else in the output is never a clean absence —
      // the classifier demands npm's structured E404 / anchored code line.
      const urlCount = join(work, "url.count")
      const npmUrl404 = countingStub(
        "npm-url404",
        urlCount,
        `  echo "npm error FetchError: GET https://registry.example.com/v1/404/status -> 500" >&2
  exit 1`
      )
      const urlRes = readback([
        ...base,
        "--npm-bin",
        npmUrl404,
        "--registry-wait-ms",
        "30000",
        "--registry-poll-ms",
        "10",
      ])
      expect(urlRes.status).toBe(1)
      expect(urlRes.stderr).toMatch(/npm view failed/i)
      expect(attemptsIn(urlCount)).toBe(1)

      // A visible-but-wrong row fails on its own merits on the first attempt —
      // the wait never rescues an integrity mismatch.
      const badRow = JSON.stringify([
        {
          name: "hmoc-steward-acp",
          version: "9.9.9",
          dist: {
            integrity: `sha512-${Buffer.from("cd".repeat(64), "hex").toString("base64")}`,
          },
        },
      ])
      const badCount = join(work, "bad.count")
      const npmBad = countingStub(
        "npm-bad",
        badCount,
        `  printf '%s' '${badRow}'
  exit 0`
      )
      const bad = readback([
        ...base,
        "--npm-bin",
        npmBad,
        "--registry-wait-ms",
        "30000",
        "--registry-poll-ms",
        "10",
      ])
      expect(bad.status).toBe(1)
      expect(bad.stderr).toMatch(/sha512|integrity/i)
      expect(attemptsIn(badCount)).toBe(1)

      // A visible-but-wrong-version row likewise fails immediately — the wait
      // never manufactures a pass for a different release.
      const wrongVerRow = JSON.stringify([
        { name: "hmoc-steward-acp", version: "9.9.8", dist: { integrity } },
      ])
      const wvCount = join(work, "wv.count")
      const npmWrongVer = countingStub(
        "npm-wver",
        wvCount,
        `  printf '%s' '${wrongVerRow}'
  exit 0`
      )
      const wv = readback([
        ...base,
        "--npm-bin",
        npmWrongVer,
        "--registry-wait-ms",
        "30000",
        "--registry-poll-ms",
        "10",
      ])
      expect(wv.status).toBe(1)
      expect(wv.stderr).toMatch(/singleton|matching|row/i)
      expect(attemptsIn(wvCount)).toBe(1)

      // Flag boundaries refuse at the CLI edge — a 400-digit input must never
      // parse to an infinite wait.
      for (const bad of ["-1", "1.5", "9".repeat(400), "abc"]) {
        const badWait = readback([
          ...base,
          "--npm-bin",
          npmBad,
          "--registry-wait-ms",
          bad,
        ])
        expect(badWait.status, `--registry-wait-ms '${bad}'`).toBe(2)
      }
      for (const badPoll of ["0", "-5", "9".repeat(400)]) {
        const badPollRes = readback([
          ...base,
          "--npm-bin",
          npmBad,
          "--registry-poll-ms",
          badPoll,
        ])
        expect(badPollRes.status, `--registry-poll-ms '${badPoll}'`).toBe(2)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-readback-spawn-errors: subprocess timeout, launch failure and signal death are diagnosed precisely, never a clean E404", () => {
    const work = tempDir("rel16-spawn-errors")
    try {
      const sha512 = "ab".repeat(64)
      const stubDir = join(work, "bin")
      mkdirSync(stubDir, { recursive: true })
      const base = [
        "--version",
        "9.9.9",
        "--mode",
        "non-attested",
        "--expected-sha512",
        sha512,
        "--skip-github",
        "--skip-npx",
      ]

      // A wedged npm view is killed at the remaining wait budget — reported as
      // a timeout, never confused with a clean absence.
      const npmSlow = join(stubDir, "npm-slow")
      writeFileSync(
        npmSlow,
        `#!/bin/sh\nif [ "$1" = "view" ]; then\n  sleep 3\nfi\nexit 1\n`,
        { mode: 0o755 }
      )
      const wedged = readback([
        ...base,
        "--npm-bin",
        npmSlow,
        "--registry-wait-ms",
        "400",
        "--registry-poll-ms",
        "50",
      ])
      expect(wedged.status).toBe(1)
      expect(wedged.stderr).toMatch(/timed out|timeout/i)
      expect(wedged.stderr).not.toMatch(/STOP|bootstrap/i)

      // A missing executable retains the precise launch error — the message is
      // never an empty shrug.
      const enoent = readback([
        ...base,
        "--npm-bin",
        join(stubDir, "npm-missing"),
      ])
      expect(enoent.status).toBe(1)
      expect(enoent.stderr).toMatch(/ENOENT|failed to launch/i)
      expect(enoent.stderr).not.toMatch(/timed out/i)

      // A child killed by a foreign signal is a signal death, not a timeout.
      const npmSigkill = join(stubDir, "npm-sigkill")
      writeFileSync(
        npmSigkill,
        `#!/bin/sh\nif [ "$1" = "view" ]; then\n  kill -9 $$\nfi\nexit 1\n`,
        { mode: 0o755 }
      )
      const killed = readback([...base, "--npm-bin", npmSigkill])
      expect(killed.status).toBe(1)
      expect(killed.stderr).toMatch(/SIGKILL|signal/i)
      expect(killed.stderr).not.toMatch(/timed out/i)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-readback-wait-seam: the injected clock proves the deadline guard, per-attempt budget capping and timeout classification without real time", async () => {
    const { npmViewRow } = await import("../scripts/verify-release-readback")

    let t = 0
    const calls: Array<{ args: string[]; timeoutMs: number; at: number }> = []
    const cleanE404 = {
      status: 1,
      stdout: "",
      stderr: "npm error code E404\nnpm error 404 Not Found\n",
      timedOut: false,
    }
    const exec = (_cmd: string, args: string[], timeoutMs: number) => {
      calls.push({ args, timeoutMs, at: t })
      return cleanE404
    }
    const err = await npmViewRow({
      npmBin: "npm",
      spec: "hmoc-steward-acp@9.9.9",
      waitMs: 300,
      pollMs: 100,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms
      },
      exec,
    }).then(
      () => null,
      (e: unknown) => e as Error & { code?: number }
    )
    expect(err).not.toBeNull()
    expect(err!.code).toBe(1)
    expect(err!.message).toMatch(/not visible|unresolved/i)
    expect(err!.message).toContain("3 attempt")
    // Attempts at t=0,100,200 — the would-be t=300 attempt is guarded at the
    // loop top and never spawns; each child's own timeout is capped to the
    // remaining budget, so no attempt can overrun the deadline.
    expect(calls.map((c) => c.at)).toEqual([0, 100, 200])
    expect(calls.map((c) => c.timeoutMs)).toEqual([300, 200, 100])
    expect(calls[0]!.args).toEqual([
      "view",
      "hmoc-steward-acp@9.9.9",
      "--json",
      "--prefer-online",
    ])

    // A timed-out child is a transport timeout, distinct from a clean E404.
    const timedOut = await npmViewRow({
      npmBin: "npm",
      spec: "hmoc-steward-acp@9.9.9",
      waitMs: 0,
      pollMs: 10,
      exec: () => ({
        status: 1,
        stdout: "",
        stderr: "verify-release-readback: npm timed out after 120000ms\n",
        timedOut: true,
      }),
    }).then(
      () => null,
      (e: unknown) => e as Error & { code?: number }
    )
    expect(timedOut!.code).toBe(1)
    expect(timedOut!.message).toMatch(/timed out|timeout/i)
    expect(timedOut!.message).not.toMatch(/STOP|bootstrap/i)
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-readback-npx-no-retry: a wrong cold-install result fails on the first and only npx invocation", () => {
    const work = tempDir("rel16-npx-noretry")
    try {
      const sha512 = "ab".repeat(64)
      const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`
      const row = JSON.stringify([
        { name: "hmoc-steward-acp", version: "9.9.9", dist: { integrity } },
      ])
      const stubDir = join(work, "bin")
      mkdirSync(stubDir, { recursive: true })
      const npmCount = join(work, "npm.count")
      const npxCount = join(work, "npx.count")
      const npmStub = join(stubDir, "npm")
      writeFileSync(
        npmStub,
        `#!/bin/sh
if [ "$1" = "view" ]; then
  n=$(cat ${JSON.stringify(npmCount)} 2>/dev/null || echo 0)
  n=$((n + 1))
  printf '%s' "$n" > ${JSON.stringify(npmCount)}
  printf '%s' '${row}'
  exit 0
fi
exit 1
`,
        { mode: 0o755 }
      )
      writeFileSync(
        join(stubDir, "npx"),
        `#!/bin/sh
n=$(cat ${JSON.stringify(npxCount)} 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s' "$n" > ${JSON.stringify(npxCount)}
echo "simulated npx stderr detail" >&2
echo "9.9.8"
exit 0
`,
        { mode: 0o755 }
      )

      const res = run(
        READBACK,
        [
          "--version",
          "9.9.9",
          "--mode",
          "non-attested",
          "--expected-sha512",
          sha512,
          "--npm-bin",
          npmStub,
          "--skip-github",
          "--registry-wait-ms",
          "30000",
          "--registry-poll-ms",
          "10",
        ],
        REPO_ROOT,
        { PATH: `${stubDir}${delimiter}${process.env.PATH ?? ""}` }
      )
      expect(res.status).toBe(1)
      expect(res.stderr).toContain("npx --yes hmoc-steward-acp --version")
      // A failed npx child keeps its stderr detail — the diagnostic is never
      // silently dropped.
      expect(res.stderr).toContain("simulated npx stderr detail")
      expect(readFileSync(npmCount, "utf8")).toBe("1")
      expect(readFileSync(npxCount, "utf8")).toBe("1")
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it.skipIf(!existsSync(join(REPO_ROOT, ".github/workflows/release-readback.yml")))("release-readback-workflow-shape: the manual readback workflow is no-publish, artifact-rerunnable and expression-free; release readback opts into the bounded wait", () => {
    const rbPath = join(REPO_ROOT, ".github/workflows/release-readback.yml")
    const rb = readFileSync(rbPath, "utf8")

    // Manual rerunnable shape: a prior run id + the exact expected candidate
    // binding, all inputs bound through env — never inside run blocks.
    expect(rb).toContain("workflow_dispatch")
    expect(rb).toContain("run-id")
    expect(rb).toContain("RUN_ID")
    expect(rb).toContain("EXPECTED_SHA")
    expect(rb).toContain("EXPECTED_VERSION")
    expect(rb).toContain("public-sha")
    expect(rb).toContain("public-tree-sha")
    expect(rb).toContain("PUBLIC_SHA")
    expect(rb).toContain("PUBLIC_TREE_SHA")
    expect(rb).toContain("fetch-depth: 0")
    expect(rb).toContain("gh run download")
    expect(rb).toContain("release-payload")
    expect(rb).toContain("release-publish-receipt")
    expect(rb).toContain("--pinned-npx")
    expect(rb).toContain("--public-sha")
    expect(rb).toContain("--public-tree-sha")
    expect(rb).toContain("scripts/verify-release-readback.ts")
    expect(rb.match(/runs-on: [^\n]+/g)).toEqual(["runs-on: ${{ matrix.os }}"])
    expect(rb).toContain("macos-15")
    expect(rb).toContain("ubuntu-latest")
    expect(rb).toContain("windows-latest")
    expect(rb).toContain("shell: bash")
    expect(rb).not.toContain("macos-14")
    expect(rb).toContain(`bun-version: ${approvedBunRuntime()}`)

    // Readback-only permissions: reading repo content and a prior run's
    // artifacts — nothing that could publish or mutate.
    const permBlock = rb.match(/permissions:\n((?:\s+[a-z-]+:\s*[a-z]+\n)+)/i)
    expect(permBlock).not.toBeNull()
    const perms = permBlock![1]!
    expect(perms).toContain("contents: read")
    expect(perms).toContain("actions: read")
    expect(perms).not.toMatch(/:\s*write/)

    // No publish machinery, no token, no second release authority anywhere in
    // live YAML (comments documenting the absence are ignored).
    const rbNoComments = rb.replace(/^[ \t]*#.*$/gm, "")
    for (const forbidden of [
      "NPM_TOKEN",
      "NODE_AUTH_TOKEN",
      "npm publish",
      "release-gate.ts publish",
      "id-token",
      "secrets.",
      "authorize",
      "--provenance",
      "environment:",
    ]) {
      expect(rbNoComments, `release-readback.yml must not contain '${forbidden}'`).not.toContain(
        forbidden,
      )
    }

    // The readback revision is decoupled from the candidate: the checkout must
    // not pin itself to inputs.sha.
    expect(rb).toContain("actions/checkout@v4")
    expect(rb).not.toContain("ref: ${{ inputs.sha }}")

    // Untrusted inputs are validated before use and expressions stay out of
    // every run: block.
    expect(rb).toContain("^[0-9]+$")
    expect(rb).toContain("^[0-9a-fA-F]{40}$")
    expect(rb).toMatch(/\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/)
    // A run: block extends to the next step item (`      -`), job-level key
    // (`    key:`/`  key:`) or top-level key — flag continuation lines are
    // inside the block, so expression and flag assertions cover them.
    const runBlocksOf = (yml: string): string[] =>
      yml.match(/run: \|\n([\s\S]*?)(?=\n      -|\n    [a-z]|\n  [a-z]|\n[a-z]|$)/g) ?? []
    const rbBlocks = runBlocksOf(rb)
    expect(rbBlocks.length).toBeGreaterThan(0)
    for (const block of rbBlocks) {
      expect(block).not.toContain("${{")
    }

    // The bounded wait is wired on the actual readback invocation in BOTH
    // workflows — concrete 8-minute budget with a 15s poll, not comments.
    const relPath = join(REPO_ROOT, ".github/workflows/release-public.yml")
    const workflowPairs: Array<readonly [string, string]> = [["release-readback.yml", rb]]
    if (existsSync(relPath)) {
      workflowPairs.push(["release-public.yml", readFileSync(relPath, "utf8")])
    }
    for (const [name, yml] of workflowPairs) {
      const blocks = runBlocksOf(yml).filter((block) =>
        block.includes("verify-release-readback.ts")
      )
      expect(blocks.length, `${name} must invoke verify-release-readback.ts`).toBe(1)
      expect(blocks[0]).toContain("--registry-wait-ms 480000")
      expect(blocks[0]).toContain("--registry-poll-ms 15000")
      expect(yml.match(/--registry-wait-ms/g)?.length).toBe(1)
      expect(yml.match(/--registry-poll-ms/g)?.length).toBe(1)
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-publish-public-mirror-parity: prepublish refuses blob, extra/missing path, or mode drift before npm publish, passes on exact match with receipt public_mirror + workflow_run, and fences GH_TOKEN from npm/git", () => {
    const work = tempDir("rel16-mirror-parity")
    try {
      const fixture = join(work, "repo")
      makeFixtureRepo(fixture)
      writeFileSync(
        join(fixture, ".publicignore"),
        [
          "# format: public-source-manifest-v3",
          "package.json",
          "index.ts",
          "tui.tsx",
          "bin/",
          "test/",
          "!**/AGENTS.md",
          "!**/GLOSSARY.md",
          "!**/.DS_Store",
          "",
        ].join("\n"),
      )
      writeFileSync(join(fixture, "NOTES.md"), "private planning notes\n")
      writeFileSync(join(fixture, "test", "AGENTS.md"), "private agent guide\n")
      git(fixture, ["add", "-A"])
      git(fixture, ["commit", "-m", "add public manifest and private exclusions"])
      git(fixture, ["push", "origin", "main"])
      git(fixture, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"])
      const sha = git(fixture, ["rev-parse", "HEAD"])

      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const manifestPath = join(payload, "manifest.json")
      const tarballPath = join(payload, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)

      const verifyRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--materialize",
          join(work, "tree"),
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture,
      )
      expect(verifyRes.status, verifyRes.stderr).toBe(0)

      // Independently compute expected (path, sha, mode) from git ls-tree for the 5 projected files.
      const projectedPaths = new Set([
        "package.json",
        "index.ts",
        "tui.tsx",
        "bin/hmoc-steward-acp.mjs",
        "test/smoke.test.ts",
      ])
      const rawTree = execFileSync("git", ["ls-tree", "-r", "-z", "--full-tree", sha], {
        cwd: fixture,
        encoding: "utf8",
      })
      const exactTreeEntries: Array<{ path: string; type: string; mode: string; sha: string }> = [
        { path: "bin", type: "tree", mode: "040000", sha: "1".repeat(40) },
        { path: "test", type: "tree", mode: "040000", sha: "2".repeat(40) },
      ]
      for (const rec of rawTree.split("\0")) {
        if (!rec) continue
        const tab = rec.indexOf("\t")
        const meta = rec.slice(0, tab).split(" ")
        const path = rec.slice(tab + 1)
        if (!projectedPaths.has(path)) continue
        exactTreeEntries.push({
          path,
          type: meta[1] ?? "blob",
          mode: meta[0] ?? "100644",
          sha: meta[2] ?? "",
        })
      }
      expect(exactTreeEntries.filter((e) => e.type === "blob")).toHaveLength(5)

      const pubCommitSha = "a".repeat(40)
      const pubTreeSha = "b".repeat(40)

      const writeGhMirrorStub = (
        name: string,
        treeEntries: ReadonlyArray<{ path: string; type: string; mode: string; sha: string }>,
        ghLogPath: string,
        opts: { truncated?: boolean; treeShaOverride?: string } = {},
      ): string => {
        const stubPath = join(work, name)
        const commitJson = JSON.stringify({ sha: pubCommitSha, tree: { sha: pubTreeSha } })
        const treeJson = JSON.stringify({
          sha: opts.treeShaOverride ?? pubTreeSha,
          truncated: opts.truncated ?? false,
          tree: treeEntries,
        })
        writeFileSync(
          stubPath,
          `#!/bin/sh
{
  printf 'GH:%s %s\\n' "$1" "$2"
  for k in NODE_AUTH_TOKEN NPM_TOKEN GH_TOKEN GITHUB_TOKEN; do
    v=$(printenv "$k" 2>/dev/null || true)
    if [ -n "$v" ]; then echo "$k:present"; else echo "$k:absent"; fi
  done
} >> ${JSON.stringify(ghLogPath)}
if [ "$1" = "api" ] && [ "$2" = "repos/owner/public-mirror/git/commits/${pubCommitSha}" ]; then
  cat <<'STUBEOF'
${commitJson}
STUBEOF
  exit 0
fi
if [ "$1" = "api" ] && [ "$2" = "repos/owner/public-mirror/git/trees/${pubTreeSha}?recursive=1" ]; then
  cat <<'STUBEOF'
${treeJson}
STUBEOF
  exit 0
fi
echo "unexpected gh invocation: $*" >&2
exit 1
`,
          { mode: 0o755 },
        )
        return stubPath
      }

      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
      const writeGitProbeWrapper = (caseDir: string): { wrapperDir: string; gitLog: string } => {
        const wrapperDir = join(caseDir, "git-wrap")
        mkdirSync(wrapperDir, { recursive: true })
        const gitLog = join(caseDir, "git.log")
        writeFileSync(
          join(wrapperDir, "git"),
          `#!/bin/sh
{
  printf 'GIT:%s\\n' "$1"
  for k in NODE_AUTH_TOKEN NPM_TOKEN GH_TOKEN GITHUB_TOKEN; do
    v=$(printenv "$k" 2>/dev/null || true)
    if [ -n "$v" ]; then echo "$k:present"; else echo "$k:absent"; fi
  done
} >> ${JSON.stringify(gitLog)}
exec ${JSON.stringify(realGit)} "$@"
`,
          { mode: 0o755 },
        )
        return { wrapperDir, gitLog }
      }

      const writePublishProbeNpm = (caseDir: string): { bin: string; npmLog: string; publishedFlag: string } => {
        mkdirSync(caseDir, { recursive: true })
        const npmLog = join(caseDir, "npm.log")
        const publishedFlag = join(caseDir, "published.flag")
        const bin = join(caseDir, "npm-stub.sh")
        writeFileSync(
          bin,
          `#!/bin/sh
{
  printf 'CMD:%s\\n' "$1"
  for k in NODE_AUTH_TOKEN NPM_TOKEN GH_TOKEN GITHUB_TOKEN; do
    v=$(printenv "$k" 2>/dev/null || true)
    if [ -n "$v" ]; then echo "$k:present"; else echo "$k:absent"; fi
  done
} >> ${JSON.stringify(npmLog)}
if [ "$1" = "view" ]; then
  echo "npm error code E404" >&2
  echo "npm error 404 Not Found" >&2
  exit 1
fi
if [ "$1" = "publish" ]; then
  echo "called" > ${JSON.stringify(publishedFlag)}
  exit 0
fi
exit 0
`,
          { mode: 0o755 },
        )
        return { bin, npmLog, publishedFlag }
      }

      const nodeSentinel = "sentinel-node-token-mirror"
      const npmSentinel = "sentinel-npm-token-mirror"
      const ghSentinel = "sentinel-gh-token-mirror"
      const githubSentinel = "sentinel-github-token-mirror"

      const runMirrorPublish = (
        caseName: string,
        treeEntries: ReadonlyArray<{ path: string; type: string; mode: string; sha: string }>,
        extraEnv: Record<string, string> = {},
        stubOpts: { truncated?: boolean; treeShaOverride?: string; wrapGit?: boolean } = {},
      ) => {
        const caseDir = join(work, caseName)
        const npm = writePublishProbeNpm(caseDir)
        const ghLog = join(caseDir, "gh.log")
        const ghBin = writeGhMirrorStub(`${caseName}-gh.sh`, treeEntries, ghLog, stubOpts)
        const gitWrap = stubOpts.wrapGit ? writeGitProbeWrapper(caseDir) : undefined
        const receiptPath = join(caseDir, "publish-receipt.json")
        const res = gate(
          [
            "publish",
            "--sha",
            sha,
            "--root",
            fixture,
            "--payload",
            payload,
            "--authorize-sha",
            sha,
            "--npm-bin",
            npm.bin,
            "--public-repo",
            "owner/public-mirror",
            "--public-sha",
            pubCommitSha,
            "--gh-bin",
            ghBin,
            "--receipt",
            receiptPath,
          ],
          fixture,
          {
            NODE_AUTH_TOKEN: nodeSentinel,
            NPM_TOKEN: npmSentinel,
            GH_TOKEN: ghSentinel,
            GITHUB_TOKEN: githubSentinel,
            ...(gitWrap ? { PATH: `${gitWrap.wrapperDir}${delimiter}${process.env.PATH ?? ""}` } : {}),
            ...extraEnv,
          },
        )
        return { res, npm, ghLog, gitLog: gitWrap?.gitLog, receiptPath }
      }

      // 1. Mismatched blob OID at an existing path stops BEFORE npm publish.
      const blobDrift = runMirrorPublish(
        "blob-drift",
        exactTreeEntries.map((e) =>
          e.path === "index.ts" ? { ...e, sha: "c".repeat(40) } : e,
        ),
      )
      expect(blobDrift.res.status).toBe(1)
      expect(blobDrift.res.stderr).toMatch(/index\.ts/i)
      expect(existsSync(blobDrift.npm.publishedFlag)).toBe(false)

      // 2. Extra path in public mirror stops BEFORE npm publish.
      const extraPath = runMirrorPublish("extra-path", [
        ...exactTreeEntries,
        { path: "NOTES.md", type: "blob", mode: "100644", sha: "d".repeat(40) },
      ])
      expect(extraPath.res.status).toBe(1)
      expect(extraPath.res.stderr).toMatch(/NOTES\.md/i)
      expect(existsSync(extraPath.npm.publishedFlag)).toBe(false)

      // 3. Missing path from public mirror stops BEFORE npm publish.
      const missingPath = runMirrorPublish(
        "missing-path",
        exactTreeEntries.filter((e) => e.path !== "tui.tsx"),
      )
      expect(missingPath.res.status).toBe(1)
      expect(missingPath.res.stderr).toMatch(/tui\.tsx/i)
      expect(existsSync(missingPath.npm.publishedFlag)).toBe(false)

      // 4. Mismatched file mode (100644 vs 100755) stops BEFORE npm publish.
      const modeDrift = runMirrorPublish(
        "mode-drift",
        exactTreeEntries.map((e) =>
          e.path === "bin/hmoc-steward-acp.mjs" ? { ...e, mode: "100644" } : e,
        ),
      )
      expect(modeDrift.res.status).toBe(1)
      expect(modeDrift.res.stderr).toMatch(/bin\/hmoc-steward-acp\.mjs/i)
      expect(existsSync(modeDrift.npm.publishedFlag)).toBe(false)

      // 4b. Mismatched tree response SHA stops BEFORE npm publish.
      const treeShaMismatch = runMirrorPublish("tree-sha-mismatch", exactTreeEntries, {}, {
        treeShaOverride: "e".repeat(40),
      })
      expect(treeShaMismatch.res.status).toBe(1)
      expect(treeShaMismatch.res.stderr).toMatch(/tree SHA mismatch/i)
      expect(existsSync(treeShaMismatch.npm.publishedFlag)).toBe(false)

      // 4c. Truncated recursive GitHub tree stops BEFORE npm publish.
      const truncatedTree = runMirrorPublish("truncated-tree", exactTreeEntries, {}, {
        truncated: true,
      })
      expect(truncatedTree.res.status).toBe(1)
      expect(truncatedTree.res.stderr).toMatch(/truncated/i)
      expect(existsSync(truncatedTree.npm.publishedFlag)).toBe(false)

      // 4d. Symlink (120000) and gitlink (160000) entries stop BEFORE npm publish.
      const symlinkEntry = runMirrorPublish("symlink-entry", [
        ...exactTreeEntries,
        { path: "escape-link", type: "blob", mode: "120000", sha: "e".repeat(40) },
      ])
      expect(symlinkEntry.res.status).toBe(1)
      expect(symlinkEntry.res.stderr).toMatch(/non-regular.*escape-link\(120000\)/i)
      expect(existsSync(symlinkEntry.npm.publishedFlag)).toBe(false)

      const gitlinkEntry = runMirrorPublish("gitlink-entry", [
        ...exactTreeEntries,
        { path: "submod", type: "commit", mode: "160000", sha: "e".repeat(40) },
      ])
      expect(gitlinkEntry.res.status).toBe(1)
      expect(gitlinkEntry.res.stderr).toMatch(/non-regular.*submod\(160000\)/i)
      expect(existsSync(gitlinkEntry.npm.publishedFlag)).toBe(false)

      // 5. Exact (path, blob OID, mode) match reaches npm publish, writes public_mirror + workflow_run, and enforces token isolation across gh, npm, and git.
      const exactMatch = runMirrorPublish(
        "exact-match",
        exactTreeEntries,
        {
          GITHUB_RUN_ID: "987654321",
          GITHUB_RUN_ATTEMPT: "2",
        },
        { wrapGit: true },
      )
      expect(exactMatch.res.status).toBe(0)
      expect(existsSync(exactMatch.npm.publishedFlag)).toBe(true)

      const receiptRaw: unknown = JSON.parse(readFileSync(exactMatch.receiptPath, "utf8"))
      expect(receiptRaw).toMatchObject({
        format: "publish-receipt-v1",
        candidate_sha: sha,
        public_mirror: {
          repo: "owner/public-mirror",
          commit_sha: pubCommitSha,
          tree_sha: pubTreeSha,
          file_count: 5,
        },
        workflow_run: {
          id: "987654321",
          attempt: "2",
        },
      })

      const ghLogText = readFileSync(exactMatch.ghLog, "utf8")
      expect(ghLogText).toContain("GH_TOKEN:present")
      expect(ghLogText).toContain("GITHUB_TOKEN:present")
      expect(ghLogText).toContain("NODE_AUTH_TOKEN:absent")
      expect(ghLogText).toContain("NPM_TOKEN:absent")
      expect(ghLogText).not.toContain("NODE_AUTH_TOKEN:present")
      expect(ghLogText).not.toContain("NPM_TOKEN:present")

      const npmLogText = readFileSync(exactMatch.npm.npmLog, "utf8")
      expect(npmLogText).toMatch(
        /CMD:view\nNODE_AUTH_TOKEN:absent\nNPM_TOKEN:absent\nGH_TOKEN:absent\nGITHUB_TOKEN:absent/,
      )
      expect(npmLogText).toMatch(
        /CMD:publish\nNODE_AUTH_TOKEN:present\nNPM_TOKEN:absent\nGH_TOKEN:absent\nGITHUB_TOKEN:absent/,
      )

      expect(exactMatch.gitLog).toBeDefined()
      const gitLogText = readFileSync(exactMatch.gitLog ?? "", "utf8")
      expect(gitLogText).toContain("GIT:fetch")
      expect(gitLogText).toContain("GH_TOKEN:absent")
      expect(gitLogText).toContain("GITHUB_TOKEN:absent")
      expect(gitLogText).toContain("NODE_AUTH_TOKEN:absent")
      expect(gitLogText).toContain("NPM_TOKEN:absent")
      expect(gitLogText).not.toContain(":present")

      for (const text of [
        ghLogText,
        npmLogText,
        gitLogText,
        exactMatch.res.stdout,
        exactMatch.res.stderr,
        readFileSync(exactMatch.receiptPath, "utf8"),
      ]) {
        expect(text).not.toContain(nodeSentinel)
        expect(text).not.toContain(npmSentinel)
        expect(text).not.toContain(ghSentinel)
        expect(text).not.toContain(githubSentinel)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-publish-tag-peeling: accepts matching lightweight and annotated remote tags while refusing wrong-target lightweight and annotated tags before npm publish", () => {
    const work = tempDir("rel16-tag-peeling")
    try {
      const fixture = join(work, "repo")
      const sha = makeFixtureRepo(fixture)
      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const manifestPath = join(payload, "manifest.json")
      const tarballPath = join(payload, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)

      const verifyRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--materialize",
          join(work, "tree"),
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture,
      )
      expect(verifyRes.status, verifyRes.stderr).toBe(0)

      // Create an independent commit so wrong-target tags point to a real commit != sha.
      const otherRepo = join(work, "other")
      mkdirSync(otherRepo, { recursive: true })
      git(otherRepo, ["init", "-b", "main"])
      git(otherRepo, ["config", "user.name", "Tagger"])
      git(otherRepo, ["config", "user.email", "tagger@example.test"])
      git(otherRepo, ["config", "commit.gpgsign", "false"])
      writeFileSync(join(otherRepo, "other.txt"), "other commit\n")
      git(otherRepo, ["add", "-A"])
      git(otherRepo, ["commit", "-m", "other commit"])
      const otherSha = git(otherRepo, ["rev-parse", "HEAD"])
      expect(otherSha).not.toBe(sha)

      const runTagCase = (
        caseName: string,
        setupTag: (remoteBare: string) => void,
      ): { res: CmdResult; published: boolean } => {
        const caseDir = join(work, caseName)
        mkdirSync(caseDir, { recursive: true })
        const bare = join(caseDir, "tag-remote.git")
        git(caseDir, ["init", "--bare", "-b", "main", bare])
        setupTag(bare)

        const publishedFlag = join(caseDir, "published.flag")
        const npmBin = join(caseDir, "npm-stub.sh")
        writeFileSync(
          npmBin,
          `#!/bin/sh
if [ "$1" = "view" ]; then
  echo "npm error code E404" >&2
  echo "npm error 404 Not Found" >&2
  exit 1
fi
if [ "$1" = "publish" ]; then
  echo "called" > ${JSON.stringify(publishedFlag)}
  exit 0
fi
exit 0
`,
          { mode: 0o755 },
        )

        const res = gate(
          [
            "publish",
            "--sha",
            sha,
            "--root",
            fixture,
            "--payload",
            payload,
            "--authorize-sha",
            sha,
            "--npm-bin",
            npmBin,
            "--tag-remote",
            bare,
            "--receipt",
            join(caseDir, "publish-receipt.json"),
          ],
          fixture,
          { NODE_AUTH_TOKEN: testToken("test", "-token") },
        )
        return { res, published: existsSync(publishedFlag) }
      }

      // 1. Matching lightweight tag -> passes and reaches publish stub.
      const matchLightweight = runTagCase("match-lightweight", (bare) => {
        git(fixture, ["tag", "-f", "v0.1.0", sha])
        git(fixture, ["push", bare, "refs/tags/v0.1.0"])
        git(fixture, ["tag", "-d", "v0.1.0"])
      })
      expect(matchLightweight.res.status).toBe(0)
      expect(matchLightweight.published).toBe(true)

      // 2. Matching annotated tag (tag object OID != sha, peeled ^{} == sha) -> passes and reaches publish stub.
      let annotatedTagObjSha = ""
      const matchAnnotated = runTagCase("match-annotated", (bare) => {
        git(fixture, ["tag", "-a", "-f", "v0.1.0", "-m", "annotated release 0.1.0", sha])
        annotatedTagObjSha = git(fixture, ["rev-parse", "refs/tags/v0.1.0"])
        expect(annotatedTagObjSha).not.toBe(sha)
        expect(git(fixture, ["rev-parse", "refs/tags/v0.1.0^{commit}"])).toBe(sha)
        git(fixture, ["push", bare, "refs/tags/v0.1.0"])
        git(fixture, ["tag", "-d", "v0.1.0"])
      })
      expect(matchAnnotated.res.status).toBe(0)
      expect(matchAnnotated.published).toBe(true)

      // 3. Wrong-target lightweight tag -> fails BEFORE publish stub.
      const wrongLightweight = runTagCase("wrong-lightweight", (bare) => {
        git(otherRepo, ["tag", "-f", "v0.1.0", otherSha])
        git(otherRepo, ["push", bare, "refs/tags/v0.1.0"])
        git(otherRepo, ["tag", "-d", "v0.1.0"])
      })
      expect(wrongLightweight.res.status).toBe(1)
      expect(wrongLightweight.res.stderr).toMatch(/tag v0\.1\.0.*points at/i)
      expect(wrongLightweight.res.stderr).toContain(otherSha)
      expect(wrongLightweight.published).toBe(false)

      // 4. Wrong-target annotated tag -> fails BEFORE publish stub and cites peeled commit + annotated tag object.
      let wrongAnnotatedObjSha = ""
      const wrongAnnotated = runTagCase("wrong-annotated", (bare) => {
        git(otherRepo, ["tag", "-a", "-f", "v0.1.0", "-m", "wrong annotated tag", otherSha])
        wrongAnnotatedObjSha = git(otherRepo, ["rev-parse", "refs/tags/v0.1.0"])
        expect(wrongAnnotatedObjSha).not.toBe(otherSha)
        git(otherRepo, ["push", bare, "refs/tags/v0.1.0"])
        git(otherRepo, ["tag", "-d", "v0.1.0"])
      })
      expect(wrongAnnotated.res.status).toBe(1)
      expect(wrongAnnotated.res.stderr).toMatch(/tag v0\.1\.0.*resolves to/i)
      expect(wrongAnnotated.res.stderr).toContain(otherSha)
      expect(wrongAnnotated.res.stderr).toContain(wrongAnnotatedObjSha)
      expect(wrongAnnotated.published).toBe(false)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-readback-historical-pinned-vs-live-tip: pinned historical readback survives newer latest and moved public HEAD via flags or publish-receipt.json, checks --root parity, and keeps live-tip smoke independent", () => {
    const work = tempDir("rel16-historical-readback")
    try {
      // Build a real self-contained historical fixture repo whose committed v3
      // .publicignore intentionally lacks newer PUBLIC_REPO_REQUIRED_* files
      // (such as .github/workflows/triage-public-issues.yml and .github/ISSUE_TEMPLATE/*).
      const fixture = join(work, "repo")
      makeFixtureRepo(fixture)
      mkdirSync(join(fixture, "src"), { recursive: true })
      writeFileSync(join(fixture, "src", "acp.ts"), "export const acp = true\n")
      mkdirSync(join(fixture, ".github", "workflows"), { recursive: true })
      writeFileSync(join(fixture, ".github", "workflows", "ci.yml"), "name: CI\n")
      const exactManifestPaths = [
        "package.json",
        "index.ts",
        "tui.tsx",
        ".github/workflows/ci.yml",
      ]
      writeFileSync(
        join(fixture, ".publicignore"),
        [
          "# format: public-source-manifest-v3",
          ...exactManifestPaths,
          "bin/",
          "src/",
          "test/",
          "!**/AGENTS.md",
          "!**/GLOSSARY.md",
          "!**/.DS_Store",
          "",
        ].join("\n"),
      )
      writeFileSync(join(fixture, "PROJECT.md"), "private project doc\n")
      git(fixture, ["add", "-A"])
      git(fixture, ["commit", "-m", "commit v3 public manifest fixture"])
      git(fixture, ["push", "origin", "main"])
      git(fixture, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"])
      const sha = git(fixture, ["rev-parse", "HEAD"])

      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const manifestPath = join(payload, "manifest.json")
      const tarballPath = join(payload, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)
      const verifyRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--materialize",
          join(work, "tree"),
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture,
      )
      expect(verifyRes.status, verifyRes.stderr).toBe(0)

      const tgzShasum = sha1Hex(tarballPath)
      const tgzSha512 = sha512Hex(tarballPath)
      const tgzIntegrity = `sha512-${Buffer.from(tgzSha512, "hex").toString("base64")}`

      // Independently build the exact pinned public tree entries from git ls-tree of sha.
      const exactSet = new Set(exactManifestPaths)
      const rawTree = execFileSync("git", ["ls-tree", "-r", "-z", "--full-tree", sha], {
        cwd: fixture,
        encoding: "utf8",
      })
      const pinnedTreeEntries: Array<{ path: string; type: string; mode: string; sha: string }> = [
        { path: ".github", type: "tree", mode: "040000", sha: "6".repeat(40) },
        { path: ".github/workflows", type: "tree", mode: "040000", sha: "7".repeat(40) },
        { path: "bin", type: "tree", mode: "040000", sha: "3".repeat(40) },
        { path: "src", type: "tree", mode: "040000", sha: "4".repeat(40) },
        { path: "test", type: "tree", mode: "040000", sha: "5".repeat(40) },
      ]
      for (const rec of rawTree.split("\0")) {
        if (!rec) continue
        const tab = rec.indexOf("\t")
        const meta = rec.slice(0, tab).split(" ")
        const rel = rec.slice(tab + 1)
        const inSubtree =
          rel.startsWith("bin/") || rel.startsWith("src/") || rel.startsWith("test/")
        const base = rel.slice(rel.lastIndexOf("/") + 1)
        const excluded = base === "AGENTS.md" || base === "GLOSSARY.md" || base === ".DS_Store"
        if (!exactSet.has(rel) && !(inSubtree && !excluded)) continue
        pinnedTreeEntries.push({
          path: rel,
          type: meta[1] ?? "blob",
          mode: meta[0] ?? "100644",
          sha: meta[2] ?? "",
        })
      }
      const pinnedBlobPaths = pinnedTreeEntries.filter((e) => e.type === "blob").map((e) => e.path)
      const pinnedBlobCount = pinnedBlobPaths.length
      expect(pinnedBlobCount).toBeGreaterThanOrEqual(7)
      expect(pinnedBlobPaths).toContain(".github/workflows/ci.yml")
      expect(pinnedBlobPaths).not.toContain(".github/workflows/triage-public-issues.yml")
      expect(pinnedBlobPaths.some((p) => p.startsWith(".github/ISSUE_TEMPLATE/"))).toBe(false)

      const oldPublicSha = "1".repeat(40)
      const oldTreeSha = "2".repeat(40)

      const keepRoot = [...PUBLIC_REPO_REQUIRED_ROOT.entries()].map(([name, type]) => ({ name, type }))
      const keepDocs = [...PUBLIC_REPO_REQUIRED_DOCS].map((name) => ({ name, type: "file" }))
      const keepScripts = [...PUBLIC_REPO_REQUIRED_SCRIPTS].map((name) => ({ name, type: "file" }))
      const keepGithub = [...PUBLIC_REPO_REQUIRED_GITHUB.entries()].map(([name, type]) => ({ name, type }))
      const keepWorkflows = [...PUBLIC_REPO_REQUIRED_WORKFLOWS].map((name) => ({ name, type: "file" }))
      const keepIssueTemplates = [...PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES].map((name) => ({ name, type: "file" }))
      const keepSkills = [...PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR.entries()].map(([name, type]) => ({ name, type }))
      const keepOnboardingSkill = [...PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL.entries()].map(([name, type]) => ({ name, type }))

      const writeHistoricalGhStub = (
        name: string,
        opts: {
          headBroken: boolean
          headMissingNewerWorkflow?: boolean
          treeEntries?: ReadonlyArray<{ path: string; type: string; mode: string; sha: string }>
        },
        ghLogPath: string,
      ): string => {
        const stubPath = join(work, name)
        const commitJson = JSON.stringify({ sha: oldPublicSha, tree: { sha: oldTreeSha } })
        const pinnedTreeJson = JSON.stringify({
          sha: oldTreeSha,
          truncated: false,
          tree: opts.treeEntries ?? pinnedTreeEntries,
        })
        const headRootJson = JSON.stringify(
          opts.headBroken ? [...keepRoot, { name: "legacy", type: "dir" }] : keepRoot,
        )
        const headWorkflowsJson = JSON.stringify(
          opts.headMissingNewerWorkflow
            ? keepWorkflows.filter((w) => w.name !== "triage-public-issues.yml")
            : keepWorkflows,
        )
        const headTreeJson = JSON.stringify({
          truncated: false,
          tree: opts.headBroken
            ? [...pinnedTreeEntries, { path: "PROJECT.md", type: "blob", mode: "100644", sha: "e".repeat(40) }]
            : pinnedTreeEntries,
        })
        // Deliberately omit all `contents/...?ref=${oldPublicSha}` routes so pinned
        // historical `--root` + `--public-sha` readback cannot rely on faked
        // current-HEAD PUBLIC_REPO_REQUIRED_* directory listings.
        writeFileSync(
          stubPath,
          `#!/bin/sh
printf '%s %s\\n' "$1" "$2" >> ${JSON.stringify(ghLogPath)}
if [ "$1" = "api" ]; then
  case "$2" in
    repos/owner/repo/git/commits/${oldPublicSha}) cat <<'STUBEOF'
${commitJson}
STUBEOF
      exit 0 ;;
    repos/owner/repo/git/trees/${oldTreeSha}\\?recursive=1) cat <<'STUBEOF'
${pinnedTreeJson}
STUBEOF
      exit 0 ;;
    repos/owner/repo/contents/.github/workflows) cat <<'STUBEOF'
${headWorkflowsJson}
STUBEOF
      exit 0 ;;
    repos/owner/repo/contents/.github/ISSUE_TEMPLATE) cat <<'STUBEOF'
${JSON.stringify(keepIssueTemplates)}
STUBEOF
      exit 0 ;;
    repos/owner/repo/contents/.github) cat <<'STUBEOF'
${JSON.stringify(keepGithub)}
STUBEOF
      exit 0 ;;
    repos/owner/repo/contents/skills/hmoc-steward-acp-onboarding) cat <<'STUBEOF'
${JSON.stringify(keepOnboardingSkill)}
STUBEOF
      exit 0 ;;
    repos/owner/repo/contents/skills) cat <<'STUBEOF'
${JSON.stringify(keepSkills)}
STUBEOF
      exit 0 ;;
    repos/owner/repo/contents/scripts) cat <<'STUBEOF'
${JSON.stringify(keepScripts)}
STUBEOF
      exit 0 ;;
    repos/owner/repo/contents/docs) cat <<'STUBEOF'
${JSON.stringify(keepDocs)}
STUBEOF
      exit 0 ;;
    repos/owner/repo/contents/) cat <<'STUBEOF'
${headRootJson}
STUBEOF
      exit 0 ;;
    repos/owner/repo/git/trees/HEAD\\?recursive=1) cat <<'STUBEOF'
${headTreeJson}
STUBEOF
      exit 0 ;;
  esac
fi
echo "unexpected gh api call: $*" >&2
exit 1
`,
          { mode: 0o755 },
        )
        return stubPath
      }

      const binDir = join(work, "bin")
      mkdirSync(binDir, { recursive: true })
      const npxLog = join(work, "npx.log")
      const npmBin = join(binDir, "npm")
      const row010 = JSON.stringify([
        { name: "hmoc-steward-acp", version: "0.1.0", dist: { shasum: tgzShasum, integrity: tgzIntegrity } },
      ])
      const newerSha512 = "cd".repeat(64)
      const newerIntegrity = `sha512-${Buffer.from(newerSha512, "hex").toString("base64")}`
      const row020 = JSON.stringify([
        { name: "hmoc-steward-acp", version: "0.2.0", dist: { integrity: newerIntegrity } },
      ])
      writeFileSync(
        npmBin,
        `#!/bin/sh
if [ "$1" = "view" ] && [ "$2" = "hmoc-steward-acp@0.1.0" ]; then
  printf '%s' '${row010}'
  exit 0
fi
if [ "$1" = "view" ] && [ "$2" = "hmoc-steward-acp@0.2.0" ]; then
  printf '%s' '${row020}'
  exit 0
fi
exit 1
`,
        { mode: 0o755 },
      )
      writeFileSync(
        join(binDir, "npx"),
        `#!/bin/sh
printf 'NPX:%s\\n' "$*" >> ${JSON.stringify(npxLog)}
if [ "$2" = "hmoc-steward-acp@0.1.0" ]; then
  echo "0.1.0"
  exit 0
fi
if [ "$2" = "hmoc-steward-acp" ]; then
  echo "0.2.0"
  exit 0
fi
echo "unexpected npx args: $*" >&2
exit 1
`,
        { mode: 0o755 },
      )
      const stubEnv = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` }

      // 1. Explicit historical pinned readback survives newer npm `latest` (0.2.0) AND broken public HEAD.
      const ghLog1 = join(work, "gh1.log")
      const ghBrokenHead = writeHistoricalGhStub("gh-broken-head.sh", { headBroken: true }, ghLog1)
      const pinnedRes = run(
        READBACK,
        [
          "--payload",
          payload,
          "--sha",
          sha,
          "--version",
          "0.1.0",
          "--package",
          "hmoc-steward-acp",
          "--repo",
          "owner/repo",
          "--npm-bin",
          npmBin,
          "--gh-bin",
          ghBrokenHead,
          "--pinned-npx",
          "--public-sha",
          oldPublicSha,
          "--public-tree-sha",
          oldTreeSha,
          "--root",
          fixture,
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(pinnedRes.status, pinnedRes.stderr).toBe(0)
      expect(readFileSync(npxLog, "utf8")).toContain("NPX:--yes hmoc-steward-acp@0.1.0 --version")
      const ghLog1Text = readFileSync(ghLog1, "utf8")
      expect(ghLog1Text).toContain(`repos/owner/repo/git/commits/${oldPublicSha}`)
      expect(ghLog1Text).toContain(`repos/owner/repo/git/trees/${oldTreeSha}?recursive=1`)
      expect(ghLog1Text).not.toContain("git/trees/HEAD")
      expect(ghLog1Text).not.toContain("contents")

      // 1b. Unrooted --public-sha (without --root) still enforces PUBLIC_REPO_REQUIRED_* contents checks at that ref.
      const ghLogUnrooted = join(work, "gh-unrooted.log")
      const ghUnrooted = writeHistoricalGhStub("gh-unrooted.sh", { headBroken: true }, ghLogUnrooted)
      const unrootedRes = run(
        READBACK,
        [
          "--repo",
          "owner/repo",
          "--gh-bin",
          ghUnrooted,
          "--public-sha",
          oldPublicSha,
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(unrootedRes.status).toBe(1)
      expect(readFileSync(ghLogUnrooted, "utf8")).toContain(`repos/owner/repo/contents?ref=${oldPublicSha}`)

      // 2. Wrong --public-tree-sha fails closed.
      const wrongTreeRes = run(
        READBACK,
        [
          "--payload",
          payload,
          "--sha",
          sha,
          "--version",
          "0.1.0",
          "--repo",
          "owner/repo",
          "--gh-bin",
          ghBrokenHead,
          "--public-sha",
          oldPublicSha,
          "--public-tree-sha",
          "9".repeat(40),
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(wrongTreeRes.status).toBe(1)
      expect(wrongTreeRes.stderr).toMatch(/tree.*does not match/i)

      // 3. --root exact projection parity fails closed if a blob OID drifted in the pinned tree.
      const ghLogDrift = join(work, "gh-drift.log")
      const ghBlobDrift = writeHistoricalGhStub(
        "gh-blob-drift.sh",
        {
          headBroken: true,
          treeEntries: pinnedTreeEntries.map((e) =>
            e.path === "index.ts" ? { ...e, sha: "f".repeat(40) } : e,
          ),
        },
        ghLogDrift,
      )
      const rootDriftRes = run(
        READBACK,
        [
          "--payload",
          payload,
          "--sha",
          sha,
          "--version",
          "0.1.0",
          "--repo",
          "owner/repo",
          "--gh-bin",
          ghBlobDrift,
          "--public-sha",
          oldPublicSha,
          "--root",
          fixture,
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(rootDriftRes.status).toBe(1)
      expect(rootDriftRes.stderr).toMatch(/index\.ts/i)

      // 4. Auto-reading publish-receipt.json from --payload pins public-sha & tree-sha without CLI flags, and refuses conflicting CLI flags.
      const receiptPayload = join(work, "receipt-payload")
      cpSync(payload, receiptPayload, { recursive: true })
      const manifestRaw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"))
      const tarballObj =
        typeof manifestRaw === "object" && manifestRaw !== null && "tarball" in manifestRaw
          ? manifestRaw.tarball
          : undefined
      writeJson(join(receiptPayload, "publish-receipt.json"), {
        format: "publish-receipt-v1",
        dry_run: false,
        package: { name: "hmoc-steward-acp", version: "0.1.0" },
        candidate_sha: sha,
        authorize_sha: sha,
        dist_tag: "latest",
        tarball: tarballObj,
        attestation_mode: "non-attested",
        runtime_envelope: "pass",
        uat: "pass",
        public_mirror: {
          repo: "owner/repo",
          commit_sha: oldPublicSha,
          tree_sha: oldTreeSha,
          file_count: pinnedBlobCount,
        },
      })
      const ghLogReceipt = join(work, "gh-receipt.log")
      const ghForReceipt = writeHistoricalGhStub("gh-for-receipt.sh", { headBroken: true }, ghLogReceipt)
      const receiptAutoRes = run(
        READBACK,
        [
          "--payload",
          receiptPayload,
          "--sha",
          sha,
          "--version",
          "0.1.0",
          "--npm-bin",
          npmBin,
          "--gh-bin",
          ghForReceipt,
          "--pinned-npx",
          "--root",
          fixture,
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(receiptAutoRes.status, receiptAutoRes.stderr).toBe(0)
      expect(readFileSync(ghLogReceipt, "utf8")).toContain(`repos/owner/repo/git/commits/${oldPublicSha}`)

      const receiptConflictRes = run(
        READBACK,
        [
          "--payload",
          receiptPayload,
          "--sha",
          sha,
          "--version",
          "0.1.0",
          "--gh-bin",
          ghForReceipt,
          "--public-sha",
          "8".repeat(40),
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(receiptConflictRes.status).toBe(1)
      expect(receiptConflictRes.stderr).toMatch(/conflict|publish-receipt/i)

      // 4b. Publish receipt custody negative checks & payload-only dry-run ordering.
      const baseLiveReceipt = {
        format: "publish-receipt-v1",
        dry_run: false,
        package: { name: "hmoc-steward-acp", version: "0.1.0" },
        candidate_sha: sha,
        authorize_sha: sha,
        dist_tag: "latest",
        tarball: tarballObj,
        attestation_mode: "non-attested",
        runtime_envelope: "pass",
        uat: "pass",
        public_mirror: {
          repo: "owner/repo",
          commit_sha: oldPublicSha,
          tree_sha: oldTreeSha,
          file_count: pinnedBlobCount,
        },
      }
      const makeReceiptDir = (caseName: string, receipt: Record<string, unknown>): string => {
        const dir = join(work, caseName)
        cpSync(payload, dir, { recursive: true })
        writeJson(join(dir, "publish-receipt.json"), receipt)
        return dir
      }

      // dry_run: true receipt passes payload-only verification (no external readback flags),
      // while failing closed on external readback.
      const dryRunPayload = makeReceiptDir("receipt-dry-run", {
        ...baseLiveReceipt,
        dry_run: true,
      })
      const dryRunPayloadOnlyRes = run(
        READBACK,
        ["--payload", dryRunPayload, "--version", "0.1.0", "--sha", sha],
        REPO_ROOT,
      )
      expect(dryRunPayloadOnlyRes.status, dryRunPayloadOnlyRes.stderr).toBe(0)

      const dryRunExternalRes = run(
        READBACK,
        [
          "--payload",
          dryRunPayload,
          "--version",
          "0.1.0",
          "--sha",
          sha,
          "--gh-bin",
          ghForReceipt,
          "--root",
          fixture,
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(dryRunExternalRes.status).toBe(1)
      expect(dryRunExternalRes.stderr).toMatch(/dry_run/i)

      // Missing authorize_sha in a live receipt fails closed on external readback.
      const { authorize_sha: _omittedAuthorizeSha, ...receiptWithoutAuthorizeSha } = baseLiveReceipt
      const missingAuthPayload = makeReceiptDir("receipt-missing-auth", receiptWithoutAuthorizeSha)
      const missingAuthRes = run(
        READBACK,
        [
          "--payload",
          missingAuthPayload,
          "--version",
          "0.1.0",
          "--sha",
          sha,
          "--gh-bin",
          ghForReceipt,
          "--root",
          fixture,
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(missingAuthRes.status).toBe(1)
      expect(missingAuthRes.stderr).toMatch(/authorize_sha/i)

      // Mismatched authorize_sha in a live receipt fails closed on external readback.
      const wrongAuthPayload = makeReceiptDir("receipt-wrong-auth", {
        ...baseLiveReceipt,
        authorize_sha: "7".repeat(40),
      })
      const wrongAuthRes = run(
        READBACK,
        [
          "--payload",
          wrongAuthPayload,
          "--version",
          "0.1.0",
          "--sha",
          sha,
          "--gh-bin",
          ghForReceipt,
          "--root",
          fixture,
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(wrongAuthRes.status).toBe(1)
      expect(wrongAuthRes.stderr).toMatch(/authorize_sha/i)

      // Conflicting receipt candidate_sha fails closed.
      const wrongCandidatePayload = makeReceiptDir("receipt-wrong-candidate", {
        ...baseLiveReceipt,
        candidate_sha: "6".repeat(40),
      })
      const wrongCandidateRes = run(
        READBACK,
        [
          "--payload",
          wrongCandidatePayload,
          "--version",
          "0.1.0",
          "--sha",
          sha,
          "--gh-bin",
          ghForReceipt,
          "--root",
          fixture,
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(wrongCandidateRes.status).toBe(1)
      expect(wrongCandidateRes.stderr).toMatch(/candidate_sha/i)

      // Conflicting receipt tarball digests fail closed.
      const wrongTarballPayload = makeReceiptDir("receipt-wrong-tarball", {
        ...baseLiveReceipt,
        tarball: {
          file: "package.tgz",
          sha512: "0".repeat(128),
          shasum: tgzShasum,
          bytes: readFileSync(tarballPath).length,
        },
      })
      const wrongTarballRes = run(
        READBACK,
        [
          "--payload",
          wrongTarballPayload,
          "--version",
          "0.1.0",
          "--sha",
          sha,
          "--gh-bin",
          ghForReceipt,
          "--root",
          fixture,
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(wrongTarballRes.status).toBe(1)
      expect(wrongTarballRes.stderr).toMatch(/tarball/i)

      // Conflicting --public-tree-sha CLI flag against receipt public_mirror.tree_sha fails closed.
      const treeFlagConflictRes = run(
        READBACK,
        [
          "--payload",
          receiptPayload,
          "--version",
          "0.1.0",
          "--sha",
          sha,
          "--gh-bin",
          ghForReceipt,
          "--public-tree-sha",
          "5".repeat(40),
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(treeFlagConflictRes.status).toBe(1)
      expect(treeFlagConflictRes.stderr).toMatch(/--public-tree-sha.*conflicts.*public_mirror\.tree_sha/i)

      // 5. Independent live-tip smoke (no --pinned-npx, no --public-sha, no receipt):
      //    - Fails when public HEAD is broken or lacks newer PUBLIC_REPO_REQUIRED_* files.
      //    - Fails when unversioned npx resolves 0.2.0 instead of 0.1.0.
      //    - Passes when checking live 0.2.0 against clean public HEAD.
      const ghLogHeadMissingNewer = join(work, "gh-head-missing-newer.log")
      const ghHeadMissingNewerStub = writeHistoricalGhStub(
        "gh-head-missing-newer.sh",
        { headBroken: false, headMissingNewerWorkflow: true },
        ghLogHeadMissingNewer,
      )
      const liveHeadMissingNewerRes = run(
        READBACK,
        [
          "--version",
          "0.2.0",
          "--mode",
          "non-attested",
          "--expected-sha512",
          newerSha512,
          "--repo",
          "owner/repo",
          "--gh-bin",
          ghHeadMissingNewerStub,
          "--skip-npm",
          "--skip-npx",
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(liveHeadMissingNewerRes.status).toBe(1)
      expect(liveHeadMissingNewerRes.stderr).toMatch(/missing required files:.*triage-public-issues\.yml/i)
      expect(readFileSync(ghLogHeadMissingNewer, "utf8")).toContain("repos/owner/repo/contents/.github/workflows")
      const ghLogHeadBroken = join(work, "gh-head-broken.log")
      const ghHeadBrokenStub = writeHistoricalGhStub("gh-head-broken.sh", { headBroken: true }, ghLogHeadBroken)
      const liveHeadBrokenRes = run(
        READBACK,
        [
          "--version",
          "0.2.0",
          "--mode",
          "non-attested",
          "--expected-sha512",
          newerSha512,
          "--repo",
          "owner/repo",
          "--npm-bin",
          npmBin,
          "--gh-bin",
          ghHeadBrokenStub,
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(liveHeadBrokenRes.status).toBe(1)
      expect(liveHeadBrokenRes.stderr).toMatch(/outside the allowlist/i)
      expect(readFileSync(ghLogHeadBroken, "utf8")).toContain("repos/owner/repo/contents/")

      const ghLogHeadClean = join(work, "gh-head-clean.log")
      const ghHeadCleanStub = writeHistoricalGhStub("gh-head-clean.sh", { headBroken: false }, ghLogHeadClean)
      const liveTipOldVerRes = run(
        READBACK,
        [
          "--payload",
          payload,
          "--sha",
          sha,
          "--version",
          "0.1.0",
          "--repo",
          "owner/repo",
          "--npm-bin",
          npmBin,
          "--gh-bin",
          ghHeadCleanStub,
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(liveTipOldVerRes.status).toBe(1)
      expect(liveTipOldVerRes.stderr).toContain("npx --yes hmoc-steward-acp --version")

      const liveTipCurrentRes = run(
        READBACK,
        [
          "--version",
          "0.2.0",
          "--mode",
          "non-attested",
          "--expected-sha512",
          newerSha512,
          "--repo",
          "owner/repo",
          "--npm-bin",
          npmBin,
          "--gh-bin",
          ghHeadCleanStub,
        ],
        REPO_ROOT,
        stubEnv,
      )
      expect(liveTipCurrentRes.status, liveTipCurrentRes.stderr).toBe(0)
      expect(readFileSync(ghLogHeadClean, "utf8")).toContain("repos/owner/repo/git/trees/HEAD?recursive=1")
      expect(readFileSync(npxLog, "utf8")).toContain("NPX:--yes hmoc-steward-acp --version")
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  it("release-gate-verify-npm-bin-and-uppercase-sha: verify honors --npm-bin for npm pack and publish normalizes uppercase 40-hex SHAs across manifest, --authorize-sha, and --tag-remote", () => {
    const work = tempDir("rel16-npmbin-upper")
    try {
      const fixture = join(work, "repo")
      const sha = makeFixtureRepo(fixture)
      const upperSha = sha.toUpperCase()
      const payload = join(work, "payload")
      mkdirSync(payload, { recursive: true })
      const manifestPath = join(payload, "manifest.json")
      const tarballPath = join(payload, "package.tgz")
      const envelope = passEvidenceFile(work, "envelope.json", sha)
      const uat = passEvidenceFile(work, "uat.json", sha)

      const npmLog = join(work, "verify-npm.log")
      const customNpm = join(work, "custom-npm.sh")
      writeFileSync(
        customNpm,
        `#!/bin/sh\necho "$*" >> ${JSON.stringify(npmLog)}\nexec npm "$@"\n`
      )
      execFileSync("chmod", ["+x", customNpm])

      const gateRes = gate(
        [
          "verify",
          "--sha",
          sha,
          "--root",
          fixture,
          "--npm-bin",
          customNpm,
          "--out",
          manifestPath,
          "--tarball",
          tarballPath,
          "--envelope",
          envelope,
          "--uat",
          uat,
          "--require-main",
        ],
        fixture
      )
      expect(gateRes.status, gateRes.stderr).toBe(0)
      const logged = readFileSync(npmLog, "utf8")
      expect(logged).toContain("pack --dry-run")
      expect(logged).toContain("pack --pack-destination")

      const bare = join(work, "remote-tags.git")
      git(work, ["init", "--bare", "-b", "main", bare])
      git(fixture, ["tag", "v0.1.0", sha])
      git(fixture, ["push", bare, "refs/tags/v0.1.0"])

      const stub404 = writeNpmStub(join(work, "stub404"))
      const pubRes = gate(
        [
          "publish",
          "--sha",
          upperSha,
          "--root",
          fixture,
          "--payload",
          payload,
          "--npm-bin",
          stub404.bin,
          "--authorize-sha",
          upperSha,
          "--tag-remote",
          bare,
          "--dry-run",
        ],
        fixture
      )
      expect(pubRes.status, pubRes.stderr).toBe(0)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("skills")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("skills/hmoc-steward-acp-onboarding")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("skills/hmoc-steward-acp-onboarding/SKILL.md")).toBe(false)
      expect(isForbiddenPublicTreeEntry({ path: "skills", type: "tree" })).toBe(false)
      expect(isForbiddenPublicTreeEntry({ path: "skills/hmoc-steward-acp-onboarding", type: "tree" })).toBe(false)
      expect(isForbiddenPublicTreeEntry({ path: "skills", type: "blob" })).toBe(true)
      expect(isForbiddenPublicTreeEntry({ path: "skills/hmoc-steward-acp-onboarding", type: "blob" })).toBe(true)
      expect(isForbiddenPublicTreeEntry({ path: "skills/system", type: "tree" })).toBe(true)

      // Uppercase --sha verifies payload readback case-insensitively end to end.
      const upperReadbackRes = run(
        READBACK,
        ["--payload", payload, "--version", "0.1.0", "--sha", upperSha],
        REPO_ROOT,
      )
      expect(upperReadbackRes.status, upperReadbackRes.stderr).toBe(0)

      // --root without any external readback flag in --payload mode fails cleanly with exit 2.
      const payloadOnlyRootRes = run(
        READBACK,
        ["--payload", payload, "--version", "0.1.0", "--sha", sha, "--root", fixture],
        REPO_ROOT,
      )
      expect(payloadOnlyRootRes.status).toBe(2)
      expect(payloadOnlyRootRes.stderr).toContain(
        "--root requires an external public-repo readback flag such as --repo or --public-sha",
      )
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)
})
