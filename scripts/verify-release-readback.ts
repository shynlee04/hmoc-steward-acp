#!/usr/bin/env bun
// scripts/verify-release-readback.ts — External release readback and payload
// integrity validation.
//
// Usage:
//   bun scripts/verify-release-readback.ts [options]
//
// Modes (combine freely):
//   --payload <dir>           Verify a release payload dir (manifest.json +
//                             frozen tarball): schema, hashes, gates, and —
//                             with --require-promoted — runtime/UAT evidence.
//   (default remote)          The public repository is read via `gh api`:
//                             public-repo boundary check — the root, docs/,
//                             scripts/, .github/workflows/, and recursive git
//                             tree must match the public-source-manifest-v3
//                             allowlist with zero forbidden paths.
//
// Selection rules: with no flags at all every external readback runs. When
// --payload is the only mode flag, the run is payload-only; the GitHub/npm/
// npx legs require an explicit readback flag (--repo, --gh-bin, --npm-bin,
// --attest-file, --expected-*, --issuer-*, --mode).
//   --assert-package-exists   npm bootstrap probe: exit 1 (STOP) when the
//                             package is absent from the registry (clean E404)
//                             — a designated human stop, never a soft warning.
//   npm readback              Registry propagation can lag a publish: a clean
//                             npm E404 is retried inside --registry-wait-ms
//                             at --registry-poll-ms until the row resolves or
//                             the budget is spent (default 0 = single shot).
//                             Only the strict E404 classifier is retryable;
//                             any other failure is immediate.
//                             Mode-conditional. `non-attested` (the canonical
//                             private-CI mode): singleton registry row,
//                             dist.shasum and dist.integrity sha512 bound to
//                             the frozen candidate tarball — no provenance is
//                             claimed. `attested` (declared by the manifest or
//                             --mode, and the default with no manifest):
//                             additionally requires ONE registry attestation
//                             entry carrying the SLSA predicate, subject
//                             digest == tarball sha512, certificate SAN naming
//                             the issuer repo + workflow, a DSSE signature
//                             verifying over PAE, a leaf chaining to the
//                             Fulcio roots inside its logged validity window,
//                             and a non-empty Rekor tlog entry. A manifest
//                             that declares attested and lacks the attestation
//                             FAILS — it is never silently downgraded.
//   npx readback              `npx --yes <pkg> --version` in a fresh
//                             HOME and fresh npm cache; output must equal
//                             the version exactly.
//
// Options:
//   --sha <40-hex>            Expected private candidate commit SHA
//   --public-sha <40-hex>     Pin GitHub public-repo readback to exact commit SHA
//   --public-tree-sha <40-hex> Expected root tree SHA for --public-sha
//   --pinned-npx              Run version-pinned `npx --yes <pkg>@<version> --version`
//                             for historical/non-latest readback
//   --root <dir>              Optional private source repo root; with --sha and
//                             --public-sha, also checks exact (path, blob, mode) parity
//   --version <x.y.z>         Expected package version (required for payload,
//                             npm and npx readback; pass the candidate's
//                             version explicitly)
//   --package <name>          Expected package name (default: hmoc-steward-acp)
//   --repo <owner/repo>       Public GitHub repository (default: shynlee04/hmoc-steward-acp)
//   --gh-bin <path>           gh executable (default: gh)
//   --mode <m>                attested|non-attested — the manifest's declared
//                             mode wins; a conflicting flag is refused
//   --npm-bin <path>          npm executable (default: npm)
//   --expected-shasum <hex>   Expected tarball sha1 (registry dist.shasum)
//   --expected-sha512 <hex>   Expected tarball sha512 (registry dist.integrity)
//   --registry-wait-ms <ms>   Bounded npm-visibility wait; default 0 = 1 attempt
//   --registry-poll-ms <ms>   Delay between npm view attempts (default 15000)
//   --attest-file <file>      Registry attestations JSON (skips URL fetch)
//   --tuf-root <file>         TUF root.json trust anchor for offline/pinned verification
//   --tuf-cache <dir>         TUF metadata cache directory (used with forceCache)
//   --issuer-repo <o/r>       Required provenance issuer repo (default: shynlee04/hmoc-steward-acp)
//   --issuer-workflow <file>  Required provenance workflow filename (default: release-public.yml)
//   --issuer-ref <ref>        Required provenance workflow ref: refs/heads/main or refs/tags/v<version> (default: refs/heads/main)
//   --require-promoted        Require runtime_envelope.state and uat.state "pass"
//   --skip-github / --skip-npm / --skip-npx
//   --help                    Print usage and exit
//
// Exit codes: 0 pass | 1 readback/integrity failure | 2 usage/boundary.

import { get as httpsGet } from "node:https"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  verify as sigstoreVerify,
  type Bundle as SigstoreBundle,
  type VerifyOptions as SigstoreVerifyOptions,
} from "sigstore"
import { z } from "zod"
import {
  findExecutable,
  isWindowsPlatform,
  mergePlatformEnv,
  normalizeSpawnArgv,
  resolveCrossOsEnv,
  type CrossOsEnv,
  type PlatformIo,
} from "../src/cross-os-platform.mjs"
import {
  assertPublicTreeProjectionParity,
  computeCandidatePublicProjection,
  FORBIDDEN_PUBLIC_REPO_RE,
  GATE_KEYS,
  GateExit,
  isCleanNpmNotFound,
  isForbiddenPublicTreeEntry,
  publishReceiptSchema,
  releaseManifestSchema,
  manifestAttestationPolicy,
  shaHex,
  semver,
  type AttestationPolicy,
  type CmdResult,
  type PublishReceipt,
  type ReleaseManifest,
} from "./release-gate"

export { FORBIDDEN_PUBLIC_REPO_RE }

class ReadbackExit extends Error {
  readonly code: 1 | 2
  constructor(message: string, code: 1 | 2) {
    super(message)
    this.code = code
  }
}

function fail1(msg: string): never {
  throw new ReadbackExit(msg, 1)
}

function fail2(msg: string): never {
  throw new ReadbackExit(msg, 2)
}

const HELP = `usage: bun scripts/verify-release-readback.ts [options]

Verifies release payload integrity and external distribution readbacks:
- payload mode: schema-validate manifest.json, re-hash the frozen tarball,
  require every candidate gate (and with --require-promoted, the runtime
  envelope and UAT states) to be "pass"
- GitHub readback: the public repository must match the public-source-manifest-v3
  allowlist across root, docs/, scripts/, .github/workflows/, and recursive
  git/trees/HEAD?recursive=1 (failing closed on truncation or forbidden paths);
  pass --public-sha (and optional --public-tree-sha / --root) or include
  publish-receipt.json in --payload to pin historical readback to an exact
  public commit and tree instead of moving HEAD
- npm readback: registry version + dist.shasum + dist.integrity, plus — when
  the effective mode is attested — a real sigstore provenance attestation
  verified via official sigstore.verify (issuer
  https://token.actions.githubusercontent.com, exact workflow SAN on
  @refs/heads/main or @refs/tags/v<version>, tlogThreshold: 1) whose
  authenticated in-toto statement binds subject pkg:npm/<pkg>@<version> and
  sha512 on the same entry — plain registry signatures are not provenance
- --assert-package-exists: npm registry presence probe; a 404 is a hard
  first-publish bootstrap STOP (exit 1)
- npx readback: isolated npx execution of the documented package name prints
  exactly the expected version (add --pinned-npx to run <pkg>@<version> for
  historical/non-latest readback)
- --registry-wait-ms/--registry-poll-ms: bounded retry of the npm row fetch while
  the registry reports a clean E404 (post-publish propagation lag); other
  failures are immediate and a resolved row is still checked fully. Default 0
  = the original single attempt.

--version <x.y.z> is required for payload, npm and npx readback; pass the
manifest/candidate version explicitly rather than relying on a stale default.

Exit codes: 0 pass | 1 readback or integrity failure | 2 usage error.
`

function printHelpAndExit(code: number): never {
  process.stdout.write(HELP)
  process.exit(code)
}

const KNOWN_FLAGS = new Set([
  "sha",
  "public-sha",
  "public-tree-sha",
  "pinned-npx",
  "root",
  "version",
  "package",
  "repo",
  "gh-bin",
  "mode",
  "npm-bin",
  "expected-shasum",
  "expected-sha512",
  "attest-file",
  "tuf-root",
  "tuf-cache",
  "issuer-repo",
  "issuer-workflow",
  "issuer-ref",
  "payload",
  "require-promoted",
  "assert-package-exists",
  "registry-wait-ms",
  "registry-poll-ms",
  "skip-github",
  "skip-npm",
  "skip-npx",
])
const BOOLEAN_FLAGS = new Set([
  "pinned-npx",
  "require-promoted",
  "assert-package-exists",
  "skip-github",
  "skip-npm",
  "skip-npx",
])

function parseArgs(args: string[]): Record<string, string | boolean> {
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--help" || a === "-h") printHelpAndExit(0)
    if (a.startsWith("--")) {
      const key = a.slice(2)
      if (key === "") fail2("empty flag name")
      if (!KNOWN_FLAGS.has(key)) fail2(`unknown flag: --${key}`)
      if (i + 1 < args.length && !args[i + 1]!.startsWith("--")) {
        flags[key] = args[i + 1]!
        i++
      } else {
        if (!BOOLEAN_FLAGS.has(key)) fail2(`--${key} requires a value`)
        flags[key] = true
      }
    } else {
      fail2(`unexpected argument: ${a}`)
    }
  }
  return flags
}

// Every readback child starts credential-free: npm auth never reaches any
// child (this script has no publish leg), and GitHub tokens are stripped
// from npm/npx/git children — only the `gh` metadata call re-receives
// them, explicitly.
const NPM_CREDENTIAL_KEYS = ["NODE_AUTH_TOKEN", "NPM_TOKEN"] as const
const GH_CREDENTIAL_KEYS = ["GH_TOKEN", "GITHUB_TOKEN"] as const

function sanitizedBaseEnv(): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { ...process.env }
  const blocked = new Set(
    [...NPM_CREDENTIAL_KEYS, ...GH_CREDENTIAL_KEYS].map((key) => key.toUpperCase()),
  )
  for (const key of Object.keys(base)) {
    if (blocked.has(key.toUpperCase())) delete base[key]
  }
  return base
}

function ghEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of GH_CREDENTIAL_KEYS) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

/**
 * Per-call subprocess budgets: an unbounded `spawnSync` wedges the readback —
 * the event loop is blocked, so nothing can preempt it. Metadata calls get the
 * default bound; the cold npx install gets its own larger one.
 */
export const READBACK_CMD_TIMEOUT_MS = 120_000
export const READBACK_NPX_TIMEOUT_MS = 300_000

/**
 * Resolves `cmd` through the cross-OS executable seam (so bare `npx`/`npm`
 * resolve to `npx.cmd`/`npm.cmd` via PATHEXT on Windows) and normalizes the
 * spawn argv via `normalizeSpawnArgv` (wrapping `.cmd`/`.bat`/`.ps1` safely
 * without `shell: true`). Missing executables pass through verbatim so
 * `spawnSync` reports the exact ENOENT launch diagnostic.
 */
export function resolveReadbackSpawnArgv(
  cmd: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  ctxOverride?: CrossOsEnv,
  io?: PlatformIo,
): readonly string[] {
  const ctx = ctxOverride ?? resolveCrossOsEnv({ env })
  const search = findExecutable(cmd, process.cwd(), ctx, io ? { io } : undefined)
  const resolvedCmd = search.resolved ?? cmd
  return normalizeSpawnArgv([resolvedCmd, ...args], ctx, io)
}

export interface ReadbackSpawnSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly windowsVerbatimArguments: boolean
}

export interface BuildReadbackSpawnSpecOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly ctx?: CrossOsEnv
  readonly io?: PlatformIo
}

export function buildReadbackSpawnSpec(
  cmd: string,
  args: readonly string[],
  options: BuildReadbackSpawnSpecOptions = {},
): ReadbackSpawnSpec {
  const env = options.env ?? options.ctx?.env ?? {}
  const ctx = options.ctx ?? resolveCrossOsEnv({ env })
  const spawnArgv = resolveReadbackSpawnArgv(cmd, args, env, ctx, options.io)
  const command = spawnArgv[0] ?? cmd
  if (
    isWindowsPlatform(ctx.platform) &&
    spawnArgv.length >= 5 &&
    spawnArgv[1] === "/d" &&
    spawnArgv[2] === "/s" &&
    spawnArgv[3] === "/c"
  ) {
    // Match Node.js core child_process /s /c quoting so paths with spaces
    // (e.g. "C:\Program Files\nodejs\npx.cmd") are not double-escaped by libuv.
    return {
      command,
      args: ["/d", "/s", "/c", `"${spawnArgv.slice(4).join(" ")}"`],
      windowsVerbatimArguments: true,
    }
  }
  return {
    command,
    args: spawnArgv.slice(1),
    windowsVerbatimArguments: false,
  }
}

function runCmd(
  cmd: string,
  args: string[],
  env?: Record<string, string>,
  timeoutMs: number = READBACK_CMD_TIMEOUT_MS
): CmdResult {
  const mergedEnv = mergePlatformEnv(sanitizedBaseEnv(), env)
  let spec: ReadbackSpawnSpec
  try {
    spec = buildReadbackSpawnSpec(cmd, args, { env: mergedEnv })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return {
      status: 1,
      stdout: "",
      stderr: `verify-release-readback: ${cmd} failed to launch (${detail})\n`,
      timedOut: false,
    }
  }
  const res = spawnSync(spec.command, spec.args, {
    encoding: "utf8",
    env: mergedEnv,
    timeout: timeoutMs,
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  })
  const stderr = res.stderr ?? ""
  const spawnErr = res.error as NodeJS.ErrnoException | undefined
  // Timeout is detected specifically via the ETIMEDOUT error Node sets when
  // the requested budget expires — a signal-killed child is never mislabeled.
  const timedOut = spawnErr?.code === "ETIMEDOUT"
  let diag = ""
  if (timedOut) {
    diag = `verify-release-readback: ${cmd} timed out after ${timeoutMs}ms\n`
  } else if (spawnErr) {
    diag = `verify-release-readback: ${cmd} failed to launch (${spawnErr.code ?? spawnErr.message})\n`
  } else if (res.status === null && res.signal !== null) {
    diag = `verify-release-readback: ${cmd} terminated by signal ${res.signal}\n`
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: `${diag}${stderr}`,
    timedOut,
  }
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/
const NPM_NAME_RE = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i
const SHA512_HEX_RE = /^[0-9a-f]{128}$/i
const WORKFLOW_FILE_RE = /^[A-Za-z0-9._-]+\.(?:yml|yaml)$/
const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com"
const MAIN_WORKFLOW_REF = "@refs/heads/main"
const TUF_REMOTE_CACHE_SUBDIR = "tuf-repo-cdn.sigstore.dev"

function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const raw = flags[key]
  return typeof raw === "string" && raw !== "" ? raw : undefined
}

// ---------------------------------------------------------------------------
// Boundary schemas
// ---------------------------------------------------------------------------

const npmViewRowSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  dist: z
    .object({
      shasum: z.string().optional(),
      integrity: z.string().optional(),
      attestations: z
        .object({
          url: z.string().optional(),
          provenance: z
            .object({
              predicateType: z.string().optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
})

const npmViewSchema = z.union([npmViewRowSchema, z.array(npmViewRowSchema)])

const inTotoSubjectSchema = z.object({
  name: z.string().min(1),
  digest: z.record(z.string(), z.string()),
})

const dsseStatementSchema = z.object({
  _type: z.string().optional(),
  subject: z.array(inTotoSubjectSchema),
  predicateType: z.string().min(1),
})

const dsseEnvelopeSchema = z.object({
  payloadType: z.string().min(1),
  payload: z.string().min(1),
  signatures: z
    .array(
      z.object({
        keyid: z.string().optional(),
        sig: z.string().min(1),
      })
    )
    .min(1),
})

const attestationEntrySchema = z.object({
  version: z.string().optional(),
  predicateType: z.string().optional(),
  bundle: z
    .object({
      mediaType: z.string().min(1),
      dsseEnvelope: dsseEnvelopeSchema,
      verificationMaterial: z.record(z.string(), z.unknown()),
    })
    .passthrough(),
})

const attestationsDocSchema = z.object({
  attestations: z.array(attestationEntrySchema).min(1),
})

// ---------------------------------------------------------------------------
// Payload verification
// ---------------------------------------------------------------------------

function locateManifest(payloadDir: string, version: string): string {
  for (const candidate of [
    join(payloadDir, "manifest.json"),
    join(payloadDir, "release", version, "manifest.json"),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  fail1(`manifest.json not found in ${payloadDir}`)
}

function locatePublishReceipt(payloadDir: string, version: string): string | undefined {
  for (const candidate of [
    join(payloadDir, "publish-receipt.json"),
    join(payloadDir, "release", version, "publish-receipt.json"),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function readVerifiedPublishReceipt(opts: {
  payloadDir: string
  expectedVersion: string
  expectedPkg: string
  manifest: ReleaseManifest
}): PublishReceipt | undefined {
  const receiptPath = locatePublishReceipt(opts.payloadDir, opts.expectedVersion)
  if (receiptPath === undefined) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(receiptPath, "utf8"))
  } catch (err) {
    fail1(`failed to parse ${receiptPath}: ${err}`)
  }
  const parsed = publishReceiptSchema.safeParse(raw)
  if (!parsed.success) {
    fail1(`publish-receipt schema validation failed: ${parsed.error.message}`)
  }
  const receipt = parsed.data
  if (receipt.dry_run) {
    fail1("publish-receipt.json records dry_run: true — refusing dry-run receipt for external readback")
  }
  if (receipt.package.name !== opts.expectedPkg || receipt.package.version !== opts.expectedVersion) {
    fail1(
      `publish-receipt package ${receipt.package.name}@${receipt.package.version} does not match expected ${opts.expectedPkg}@${opts.expectedVersion}`
    )
  }
  if (receipt.candidate_sha.toLowerCase() !== opts.manifest.candidate_sha.toLowerCase()) {
    fail1(
      `publish-receipt candidate_sha ${receipt.candidate_sha} conflicts with manifest candidate_sha ${opts.manifest.candidate_sha}`
    )
  }
  if (
    receipt.authorize_sha === undefined ||
    receipt.authorize_sha.toLowerCase() !== opts.manifest.candidate_sha.toLowerCase()
  ) {
    fail1(
      `publish-receipt authorize_sha ${receipt.authorize_sha ?? "(missing)"} does not match manifest candidate_sha ${opts.manifest.candidate_sha}`
    )
  }
  if (
    receipt.tarball.sha512 !== opts.manifest.tarball.sha512 ||
    receipt.tarball.shasum !== opts.manifest.tarball.shasum ||
    receipt.tarball.bytes !== opts.manifest.tarball.bytes
  ) {
    fail1("publish-receipt tarball digests conflict with manifest tarball")
  }
  return receipt
}

export function verifyPayload(opts: {
  payloadDir: string
  expectedVersion: string
  expectedPkg: string
  expectedSha?: string
  requirePromoted?: boolean
}): ReleaseManifest {
  const manifestPath = locateManifest(opts.payloadDir, opts.expectedVersion)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"))
  } catch (err) {
    fail1(`failed to parse ${manifestPath}: ${err}`)
  }
  const parsed = releaseManifestSchema.safeParse(raw)
  if (!parsed.success) {
    fail1(`manifest schema validation failed: ${parsed.error.message}`)
  }
  const manifest = parsed.data

  if (manifest.package.name !== opts.expectedPkg) {
    fail1(`package name mismatch: expected ${opts.expectedPkg}, got ${manifest.package.name}`)
  }
  if (manifest.package.version !== opts.expectedVersion) {
    fail1(`package version mismatch: expected ${opts.expectedVersion}, got ${manifest.package.version}`)
  }
  if (opts.expectedSha && manifest.candidate_sha.toLowerCase() !== opts.expectedSha.toLowerCase()) {
    fail1(
      `candidate SHA mismatch: expected ${opts.expectedSha}, got ${manifest.candidate_sha}`
    )
  }

  const tarballPath = join(dirname(manifestPath), manifest.tarball.file)
  if (!existsSync(tarballPath)) {
    fail1(`tarball ${manifest.tarball.file} not found next to ${manifestPath}`)
  }
  const bytes = readFileSync(tarballPath)
  if (createHash("sha512").update(bytes).digest("hex") !== manifest.tarball.sha512) {
    fail1("tarball sha512 hash mismatch")
  }
  if (createHash("sha1").update(bytes).digest("hex") !== manifest.tarball.shasum) {
    fail1("tarball shasum hash mismatch")
  }
  if (bytes.length !== manifest.tarball.bytes) fail1("tarball byte length mismatch")

  for (const g of GATE_KEYS) {
    if (manifest.gates[g] !== "pass") {
      fail1(`gate ${g} is not pass (${manifest.gates[g] ?? "missing"})`)
    }
  }

  if (opts.requirePromoted) {
    if (manifest.runtime_envelope.state !== "pass") {
      fail1(`prerequisite stop: runtime envelope is ${manifest.runtime_envelope.state}`)
    }
    if (manifest.uat.state !== "pass") {
      fail1(`prerequisite stop: uat state is ${manifest.uat.state}`)
    }
  }

  process.stdout.write(`verify-release-readback: payload in ${opts.payloadDir} verified cleanly\n`)
  return manifest
}

// ---------------------------------------------------------------------------
// Public repository readback — public-source-manifest-v3 boundary
// ---------------------------------------------------------------------------

/**
 * Required root entries for the full-source public repository
 * (shynlee04/hmoc-steward-acp, public-source-manifest-v3). Anything extra at
 * root or missing from this exact set is a boundary violation.
 */
export const PUBLIC_REPO_REQUIRED_ROOT = new Map<string, "file" | "dir">([
  ["README.md", "file"],
  ["CHANGELOG.md", "file"],
  ["LICENSE", "file"],
  ["SECURITY.md", "file"],
  ["package.json", "file"],
  ["bun.lock", "file"],
  ["bunfig.toml", "file"],
  ["tsconfig.json", "file"],
  [".gitignore", "file"],
  ["index.ts", "file"],
  ["tui.tsx", "file"],
  ["native-delegate-provider.mjs", "file"],
  ["bin", "dir"],
  ["src", "dir"],
  ["test", "dir"],
  ["scripts", "dir"],
  ["docs", "dir"],
  ["skills", "dir"],
  [".github", "dir"],
])

export const PUBLIC_REPO_REQUIRED_DOCS = new Set([
  "README.vi.md",
  "quickstart.md",
  "quickstart.vi.md",
  "operations.md",
  "operations.vi.md",
  "support.md",
  "support.vi.md",
  "agent-install.md",
  "agent-install.vi.md",
])

export const PUBLIC_REPO_REQUIRED_SCRIPTS = new Set([
  "build-npm.ts",
  "check-baseline.ts",
  "development-baseline.json",
  "antigravity-acp-1.4.3-receipt.json",
  "local-build.mjs",
  "release-gate.ts",
  "scan-secrets.ts",
  "verify-release-readback.ts",
])

export const PUBLIC_REPO_REQUIRED_GITHUB = new Map<string, "file" | "dir">([
  ["workflows", "dir"],
  ["ISSUE_TEMPLATE", "dir"],
  ["FUNDING.yml", "file"],
  ["dependabot.yml", "file"],
])

export const PUBLIC_REPO_REQUIRED_WORKFLOWS = new Set([
  "ci.yml",
  "triage-public-issues.yml",
])

export const PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES = new Set([
  "config.yml",
  "bug_report.yml",
  "harness_compat_conflict.yml",
])

export const PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR = new Map<string, "file" | "dir">([
  ["hmoc-steward-acp-onboarding", "dir"],
])

export const PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL = new Map<string, "file" | "dir">([
  ["SKILL.md", "file"],
])

const ghContentsEntrySchema = z.object({
  name: z.string().min(1),
  type: z.string().min(1),
})
const ghContentsSchema = z.array(ghContentsEntrySchema)

const ghGitCommitSchema = z.object({
  sha: shaHex,
  tree: z.object({ sha: shaHex }),
})

const ghGitTreeSchema = z.object({
  sha: z.string().optional(),
  truncated: z.boolean(),
  tree: z.array(
    z.object({
      path: z.string().min(1),
      type: z.string().min(1),
      mode: z.string().optional(),
      sha: z.string().optional(),
    })
  ),
})

function ghContents(
  repo: string,
  path: string,
  ghBin: string,
  ref?: string
): z.infer<typeof ghContentsSchema> {
  const endpoint =
    ref === undefined
      ? `repos/${repo}/contents/${path}`
      : path === ""
        ? `repos/${repo}/contents?ref=${ref}`
        : `repos/${repo}/contents/${path}?ref=${ref}`
  const res = runCmd(ghBin, ["api", endpoint], ghEnv())
  if (res.status !== 0) {
    fail1(`gh api ${endpoint} failed: ${(res.stderr || res.stdout).trim()}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(res.stdout)
  } catch {
    fail1(`gh api returned non-JSON output for ${endpoint}`)
  }
  const parsed = ghContentsSchema.safeParse(raw)
  if (!parsed.success) {
    fail1(`gh api contents listing for ${path || "/"} failed schema validation`)
  }
  return parsed.data
}

function ghGitCommit(
  repo: string,
  commitSha: string,
  ghBin: string
): z.infer<typeof ghGitCommitSchema> {
  const endpoint = `repos/${repo}/git/commits/${commitSha}`
  const res = runCmd(ghBin, ["api", endpoint], ghEnv())
  if (res.status !== 0) {
    fail1(`gh api ${endpoint} failed: ${(res.stderr || res.stdout).trim()}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(res.stdout)
  } catch {
    fail1(`gh api returned non-JSON output for ${endpoint}`)
  }
  const parsed = ghGitCommitSchema.safeParse(raw)
  if (!parsed.success) {
    fail1(`gh api ${endpoint} failed schema validation`)
  }
  if (parsed.data.sha.toLowerCase() !== commitSha.toLowerCase()) {
    fail1(
      `public repository ${repo} commit mismatch: expected ${commitSha}, got ${parsed.data.sha}`
    )
  }
  return parsed.data
}

function ghGitTree(
  repo: string,
  ghBin: string,
  treeRef: string = "HEAD"
): z.infer<typeof ghGitTreeSchema> {
  const endpoint = `repos/${repo}/git/trees/${treeRef}?recursive=1`
  const res = runCmd(ghBin, ["api", endpoint], ghEnv())
  if (res.status !== 0) {
    fail1(`gh api ${endpoint} failed: ${(res.stderr || res.stdout).trim()}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(res.stdout)
  } catch {
    fail1(`gh api returned non-JSON output for ${endpoint}`)
  }
  const parsed = ghGitTreeSchema.safeParse(raw)
  if (!parsed.success) {
    fail1(`gh api recursive git tree listing failed schema validation`)
  }
  return parsed.data
}

function verifyExactPublicDir(
  repo: string,
  subpath: string,
  requiredFiles: ReadonlySet<string>,
  ghBin: string,
  ref?: string
): void {
  const entries = ghContents(repo, subpath, ghBin, ref)
  const names = new Set(entries.map((e) => e.name))
  const extra = entries.filter((e) => !requiredFiles.has(e.name) || e.type !== "file")
  if (extra.length > 0) {
    fail1(
      `public repository ${repo} ${subpath}/ carries entries outside the allowlist: ${extra.map((e) => e.name).join(", ")}`
    )
  }
  const missing = [...requiredFiles].filter((n) => !names.has(n))
  if (missing.length > 0) {
    fail1(`public repository ${repo} ${subpath}/ is missing required files: ${missing.join(", ")}`)
  }
}

function verifyTypedPublicDir(
  repo: string,
  subpath: string,
  requiredEntries: ReadonlyMap<string, "file" | "dir">,
  ghBin: string,
  ref?: string
): void {
  const entries = ghContents(repo, subpath, ghBin, ref)
  const names = new Set(entries.map((e) => e.name))
  const extra = entries.filter((e) => !requiredEntries.has(e.name))
  if (extra.length > 0) {
    fail1(
      `public repository ${repo} ${subpath}/ carries entries outside the allowlist: ${extra.map((e) => e.name).join(", ")}`
    )
  }
  const missing = [...requiredEntries.keys()].filter((n) => !names.has(n))
  if (missing.length > 0) {
    fail1(`public repository ${repo} ${subpath}/ is missing required entries: ${missing.join(", ")}`)
  }
  for (const entry of entries) {
    const expected = requiredEntries.get(entry.name)
    if (expected && entry.type !== expected) {
      fail1(
        `public repository ${repo} ${subpath}/${entry.name} is a ${entry.type}, expected ${expected}`
      )
    }
  }
}

/**
 * Full-source public repository boundary check (public-source-manifest-v3):
 * validates root, docs/, scripts/, .github/, .github/workflows/, skills/,
 * skills/hmoc-steward-acp-onboarding/, and the recursive git tree (failing
 * closed on truncation, symlinks/gitlinks, or forbidden paths).
 *
 * When `publicSha` is supplied, pins every GitHub API read to that commit and
 * its resolved root tree SHA (`expectedTreeSha` binding) rather than moving
 * `HEAD`. When `publicSha`, `candidateRoot`, and `candidateSha` are all
 * supplied, exact candidate projection parity (`computeCandidatePublicProjection`
 * + `assertPublicTreeProjectionParity`) replaces the current-HEAD
 * `PUBLIC_REPO_REQUIRED_*` directory checks so historical readback remains
 * stable across manifest evolution.
 */
export function verifyPublicRepo(opts: {
  repo: string
  ghBin: string
  publicSha?: string
  expectedTreeSha?: string
  candidateRoot?: string
  candidateSha?: string
}): void {
  const { publicSha, candidateRoot, candidateSha } = opts
  let treeRef = "HEAD"
  if (publicSha !== undefined) {
    const commit = ghGitCommit(opts.repo, publicSha, opts.ghBin)
    if (
      opts.expectedTreeSha !== undefined &&
      commit.tree.sha.toLowerCase() !== opts.expectedTreeSha.toLowerCase()
    ) {
      fail1(
        `public repository ${opts.repo} commit ${publicSha} tree ${commit.tree.sha} does not match expected tree ${opts.expectedTreeSha}`
      )
    }
    treeRef = commit.tree.sha
  }

  const hasExactCandidateParity =
    publicSha !== undefined && candidateRoot !== undefined && candidateSha !== undefined

  if (!hasExactCandidateParity) {
    const ref = publicSha
    const root = ghContents(opts.repo, "", opts.ghBin, ref)
    const rootNames = new Set(root.map((e) => e.name))
    const extraRoot = root.filter((e) => !PUBLIC_REPO_REQUIRED_ROOT.has(e.name))
    if (extraRoot.length > 0) {
      fail1(
        `public repository ${opts.repo} root carries entries outside the allowlist: ${extraRoot.map((e) => e.name).join(", ")}`
      )
    }
    const missingRoot = [...PUBLIC_REPO_REQUIRED_ROOT.keys()].filter((n) => !rootNames.has(n))
    if (missingRoot.length > 0) {
      fail1(`public repository ${opts.repo} is missing required root entries: ${missingRoot.join(", ")}`)
    }
    for (const entry of root) {
      const expected = PUBLIC_REPO_REQUIRED_ROOT.get(entry.name)
      if (expected && entry.type !== expected) {
        fail1(`public repository ${opts.repo}: ${entry.name} is a ${entry.type}, expected ${expected}`)
      }
    }
    verifyExactPublicDir(opts.repo, "docs", PUBLIC_REPO_REQUIRED_DOCS, opts.ghBin, ref)
    verifyExactPublicDir(opts.repo, "scripts", PUBLIC_REPO_REQUIRED_SCRIPTS, opts.ghBin, ref)
    verifyTypedPublicDir(opts.repo, ".github", PUBLIC_REPO_REQUIRED_GITHUB, opts.ghBin, ref)
    verifyExactPublicDir(opts.repo, ".github/workflows", PUBLIC_REPO_REQUIRED_WORKFLOWS, opts.ghBin, ref)
    verifyExactPublicDir(
      opts.repo,
      ".github/ISSUE_TEMPLATE",
      PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES,
      opts.ghBin,
      ref,
    )
    verifyTypedPublicDir(opts.repo, "skills", PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR, opts.ghBin, ref)
    verifyTypedPublicDir(
      opts.repo,
      "skills/hmoc-steward-acp-onboarding",
      PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL,
      opts.ghBin,
      ref,
    )
  }

  const recursive = ghGitTree(opts.repo, opts.ghBin, treeRef)
  if (
    publicSha !== undefined &&
    recursive.sha !== undefined &&
    recursive.sha.toLowerCase() !== treeRef.toLowerCase()
  ) {
    fail1(
      `public repository ${opts.repo} recursive git tree SHA mismatch: expected ${treeRef}, got ${recursive.sha}`
    )
  }
  if (recursive.truncated) {
    fail1(`public repository ${opts.repo} recursive git tree is truncated; refusing unverified boundary`)
  }
  const forbiddenPaths = recursive.tree
    .filter((entry) => isForbiddenPublicTreeEntry(entry))
    .map((entry) => entry.path)
  if (forbiddenPaths.length > 0) {
    fail1(
      `public repository ${opts.repo} recursive tree contains forbidden paths: ${forbiddenPaths.slice(0, 10).join(", ")}`
    )
  }
  const nonRegular = recursive.tree
    .filter((entry) => entry.type === "commit" || entry.mode === "160000" || entry.mode === "120000")
    .map((entry) => `${entry.path}(${entry.mode ?? entry.type})`)
  if (nonRegular.length > 0) {
    fail1(
      `public repository ${opts.repo} recursive tree contains non-regular entries: ${nonRegular.slice(0, 10).join(", ")}`
    )
  }
  if (publicSha !== undefined && candidateRoot !== undefined && candidateSha !== undefined) {
    try {
      const expectedProjection = computeCandidatePublicProjection(candidateRoot, candidateSha)
      assertPublicTreeProjectionParity(
        expectedProjection,
        recursive.tree,
        `${opts.repo}@${publicSha}`,
      )
    } catch (err) {
      if (err instanceof GateExit) {
        throw new ReadbackExit(err.message, err.code)
      }
      throw err
    }
  }
  if (publicSha !== undefined) {
    process.stdout.write(
      `verify-release-readback: public repository ${opts.repo}@${publicSha} (tree ${treeRef}) matches the public-source-manifest-v3 boundary\n`
    )
    return
  }
  process.stdout.write(
    `verify-release-readback: public repository ${opts.repo} matches the public-source-manifest-v3 boundary\n`
  )
}

// ---------------------------------------------------------------------------
// npm readback — registry metadata + official sigstore provenance
// ---------------------------------------------------------------------------

const PROVENANCE_PREFIX = "https://slsa.dev/provenance"
const INTOTO_PAYLOAD_TYPE = "application/vnd.in-toto+json"

async function fetchText(url: string): Promise<string> {
  if (!url.startsWith("https://")) fail2(`refusing non-https attestation URL: ${url}`)
  return await new Promise<string>((resolvePromise, reject) => {
    const req = httpsGet(url, { timeout: 15000 }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`GET ${url} -> HTTP ${res.statusCode}`))
        res.resume()
        return
      }
      const chunks: Buffer[] = []
      res.on("data", (c: Buffer) => chunks.push(c))
      res.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")))
    })
    req.on("timeout", () => req.destroy(new Error(`GET ${url} timed out`)))
    req.on("error", reject)
  })
}

function parseSriSha512Hex(sri: string | undefined, pkg: string, version: string): string {
  const trimmed = typeof sri === "string" ? sri.trim() : ""
  if (trimmed.length === 0) {
    fail1(`npm dist.integrity is missing for ${pkg}@${version}`)
  }
  const tokens = trimmed.split(/\s+/)
  if (tokens.length !== 1 || !tokens[0]!.startsWith("sha512-")) {
    fail1(
      `npm dist.integrity for ${pkg}@${version} must be a single sha512-<base64> SRI digest (got '${trimmed}')`
    )
  }
  const b64 = tokens[0]!.slice("sha512-".length)
  if (!/^[A-Za-z0-9+/]{86}==$/.test(b64)) {
    fail1(
      `npm dist.integrity for ${pkg}@${version} carries malformed sha512 base64 payload`
    )
  }
  const bytes = Buffer.from(b64, "base64")
  if (bytes.length !== 64 || bytes.toString("base64") !== b64) {
    fail1(
      `npm dist.integrity for ${pkg}@${version} did not decode to 64 canonical sha512 bytes`
    )
  }
  return bytes.toString("hex").toLowerCase()
}

export function composeWorkflowIdentityUri(opts: {
  issuerRepo: string
  issuerWorkflow: string
  version: string
  issuerRef?: string
}): string {
  if (!REPO_RE.test(opts.issuerRepo)) {
    fail1(`--issuer-repo must be owner/repo, got '${opts.issuerRepo}'`)
  }
  const trimmed = opts.issuerWorkflow.trim()
  let workflowFile = trimmed
  let inlineRef: string | undefined
  if (trimmed.includes("@")) {
    const atIdx = trimmed.indexOf("@")
    workflowFile = trimmed.slice(0, atIdx)
    inlineRef = trimmed.slice(atIdx + 1)
  }
  if (!WORKFLOW_FILE_RE.test(workflowFile) || workflowFile.includes("..")) {
    fail1(
      `--issuer-workflow must be a workflow filename ending in .yml or .yaml, got '${opts.issuerWorkflow}'`
    )
  }
  if (
    opts.issuerRef !== undefined &&
    inlineRef !== undefined &&
    opts.issuerRef.trim() !== inlineRef
  ) {
    fail1(
      `--issuer-workflow inline ref '@${inlineRef}' conflicts with --issuer-ref '${opts.issuerRef}'`
    )
  }
  const resolvedRef =
    opts.issuerRef !== undefined
      ? opts.issuerRef.trim()
      : (inlineRef ?? MAIN_WORKFLOW_REF.slice(1))
  const expectedTagRef = `refs/tags/v${opts.version}`
  if (resolvedRef !== "refs/heads/main" && resolvedRef !== expectedTagRef) {
    fail1(
      `--issuer-ref '${resolvedRef}' is not allowed: certificate identity workflow ref must be 'refs/heads/main' or '${expectedTagRef}'`
    )
  }
  return `https://github.com/${opts.issuerRepo}/.github/workflows/${workflowFile}@${resolvedRef}`
}

function stageOfflineTufOptions(opts: {
  tufRoot?: string
  tufCache?: string
  tmp: string
}): Pick<SigstoreVerifyOptions, "tufRootPath" | "tufCachePath" | "tufForceCache" | "retry"> {
  if (!opts.tufRoot && !opts.tufCache) {
    return {}
  }
  const stagedCacheRoot = join(opts.tmp, "tuf-cache")
  const stagedRepoDir = join(stagedCacheRoot, TUF_REMOTE_CACHE_SUBDIR)
  let resolvedRootPath = opts.tufRoot ? resolve(opts.tufRoot) : undefined
  if (opts.tufCache) {
    const srcCache = resolve(opts.tufCache)
    const nestedRepoDir = join(srcCache, TUF_REMOTE_CACHE_SUBDIR)
    const copyFrom = existsSync(nestedRepoDir) ? nestedRepoDir : srcCache
    cpSync(copyFrom, stagedRepoDir, { recursive: true })
    if (!resolvedRootPath) {
      const candidateRoot = join(stagedRepoDir, "root.json")
      if (existsSync(candidateRoot)) {
        resolvedRootPath = candidateRoot
      }
    }
  }
  return {
    ...(resolvedRootPath ? { tufRootPath: resolvedRootPath } : {}),
    ...(opts.tufCache ? { tufCachePath: stagedCacheRoot, tufForceCache: true, retry: 0 } : {}),
  }
}

function formatSigstoreError(err: unknown): string {
  if (err && typeof err === "object") {
    const code = "code" in err && typeof err.code === "string" ? err.code : undefined
    const message = "message" in err && typeof err.message === "string" ? err.message : String(err)
    const cause =
      "cause" in err && err.cause && typeof err.cause === "object" && "message" in err.cause
        ? String((err.cause as { message: unknown }).message)
        : undefined
    return [code, message, cause].filter(Boolean).join(": ")
  }
  return String(err)
}

/**
 * Registry visibility wait: after a publish the registry CDN can lag, so a
 * clean npm E404 inside `--registry-wait-ms` is retried at `--registry-poll-ms`
 * until the row resolves or the budget is spent. Only the strict classifier's
 * clean E404 is retryable — any other failure (network, malformed, timeout)
 * fails immediately, and a resolved row that fails integrity or shape checks
 * is never rescued by the wait. Default 0 keeps the original single-shot.
 *
 * The deadline is guarded at the loop top so a spent budget can never spawn
 * another attempt, and each child's own timeout is capped to the remaining
 * budget — no attempt can overrun the deadline. `sleep`/`now`/`exec` are the
 * injected seams that keep the wait testable without real time.
 */
export async function npmViewRow(opts: {
  npmBin: string
  spec: string
  waitMs: number
  pollMs: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  exec?: (cmd: string, args: string[], timeoutMs: number) => CmdResult
}): Promise<CmdResult> {
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)))
  const now = opts.now ?? Date.now
  const exec = opts.exec ?? ((cmd, args, timeoutMs) => runCmd(cmd, args, undefined, timeoutMs))
  const deadline = opts.waitMs > 0 ? now() + opts.waitMs : undefined
  const unresolved = (attempts: number): never =>
    fail1(
      `npm package ${opts.spec} still not visible in the registry after ${attempts} attempt(s) inside the ${opts.waitMs}ms registry-wait budget — propagation unresolved, never assumed`
    )
  let attempts = 0
  for (;;) {
    if (deadline !== undefined && deadline - now() <= 0) unresolved(attempts)
    const budget =
      deadline === undefined
        ? READBACK_CMD_TIMEOUT_MS
        : Math.min(READBACK_CMD_TIMEOUT_MS, Math.max(1, Math.ceil(deadline - now())))
    attempts += 1
    const res = exec(opts.npmBin, ["view", opts.spec, "--json", "--prefer-online"], budget)
    if (res.status === 0) {
      if (attempts > 1) {
        process.stdout.write(
          `verify-release-readback: ${opts.spec} became visible after ${attempts} attempts\n`
        )
      }
      return res
    }
    if (res.timedOut) {
      fail1(`npm view ${opts.spec}: ${res.stderr.trim()} — transport timeout, not a clean absence`)
    }
    if (!isCleanNpmNotFound(`${res.stderr}\n${res.stdout}`)) {
      fail1(`npm view failed: ${res.stderr.trim()}`)
    }
    if (deadline === undefined) {
      fail1(
        `[STOP] npm package ${opts.spec} not found (404) — first-publish trusted-publisher bootstrap required`
      )
    }
    const remaining = deadline - now()
    if (remaining <= 0) unresolved(attempts)
    await sleep(Math.min(opts.pollMs, remaining))
  }
}

async function verifyNpm(opts: {
  pkg: string
  version: string
  npmBin: string
  mode: AttestationPolicy["mode"]
  registryWaitMs?: number
  registryPollMs?: number
  expectedShasum?: string
  expectedSha512?: string
  attestFile?: string
  tufRoot?: string
  tufCache?: string
  issuerRepo: string
  issuerWorkflow: string
  issuerRef?: string
}): Promise<void> {
  const expectedIdentityURI =
    opts.mode === "attested"
      ? composeWorkflowIdentityUri({
          issuerRepo: opts.issuerRepo,
          issuerWorkflow: opts.issuerWorkflow,
          version: opts.version,
          issuerRef: opts.issuerRef,
        })
      : ""
  const expectedSubjectName = `pkg:npm/${opts.pkg}@${opts.version}`
  const normalizedExpectedSha512 = opts.expectedSha512?.toLowerCase()
  if (normalizedExpectedSha512 !== undefined && !SHA512_HEX_RE.test(normalizedExpectedSha512)) {
    fail1(`--expected-sha512 must be a 128-character hex digest, got '${opts.expectedSha512}'`)
  }

  const viewRes = await npmViewRow({
    npmBin: opts.npmBin,
    spec: `${opts.pkg}@${opts.version}`,
    waitMs: opts.registryWaitMs ?? 0,
    pollMs: opts.registryPollMs ?? 15_000,
  })
  let viewRaw: unknown
  try {
    viewRaw = JSON.parse(viewRes.stdout)
  } catch {
    fail1(`npm view returned non-JSON output for ${opts.pkg}@${opts.version}`)
  }
  const info = npmViewSchema.safeParse(viewRaw)
  if (!info.success) fail1(`npm view output failed schema validation: ${info.error.message}`)
  const rows = Array.isArray(info.data) ? info.data : [info.data]
  const matchingRows = rows.filter(
    (r) => r.name === opts.pkg && r.version === opts.version
  )
  if (rows.length !== 1 || matchingRows.length !== 1) {
    fail1(
      `npm view output for ${opts.pkg}@${opts.version} must resolve to a singleton matching metadata row (got ${rows.length} row(s), ${matchingRows.length} matching ${opts.pkg}@${opts.version})`
    )
  }
  const row = matchingRows[0]!
  if (opts.expectedShasum && row.dist?.shasum !== opts.expectedShasum) {
    fail1(
      `npm dist.shasum mismatch: expected ${opts.expectedShasum}, got ${row.dist?.shasum ?? "absent"}`
    )
  }

  const registrySha512 = parseSriSha512Hex(row.dist?.integrity, opts.pkg, opts.version)
  if (normalizedExpectedSha512 !== undefined && registrySha512 !== normalizedExpectedSha512) {
    fail1(
      `npm dist.integrity sha512 mismatch: expected ${normalizedExpectedSha512}, got ${registrySha512}`
    )
  }
  const targetSha512 = normalizedExpectedSha512 ?? registrySha512
  if (normalizedExpectedSha512 === undefined) {
    process.stdout.write(
      `verify-release-readback: note: no frozen --expected-sha512 supplied; subject digest bound to registry dist.integrity (${targetSha512}) — registry integrity only, NOT frozen candidate proof\n`
    )
  }

  // Non-attested mode (the canonical private-CI release): registry integrity
  // and shasum bound the published bytes to the frozen candidate tarball.
  // No provenance is asserted, required, or claimed — it does not exist.
  if (opts.mode === "non-attested") {
    process.stdout.write(
      `verify-release-readback: npm package ${opts.pkg}@${opts.version} verified cleanly (non-attested: registry dist.shasum + dist.integrity bound; no provenance claimed)\n`
    )
    return
  }

  // Provenance: an actual sigstore attestation bundle must be advertised by
  // the registry record — registry signatures alone are not provenance.
  // --attest-file replaces only the document FETCH, never this requirement.
  const attestationObj = row.dist?.attestations
  const attestationUrl =
    typeof attestationObj?.url === "string" ? attestationObj.url.trim() : ""
  if (attestationUrl.length === 0) {
    fail1(
      `npm package ${opts.pkg}@${opts.version} carries no provenance attestation (registry signatures are not provenance)`
    )
  }
  if (
    attestationObj?.provenance?.predicateType !== undefined &&
    !attestationObj.provenance.predicateType.startsWith(PROVENANCE_PREFIX)
  ) {
    fail1(
      `npm package ${opts.pkg}@${opts.version} provenance predicateType mismatch: ${attestationObj.provenance.predicateType}`
    )
  }

  let docText: string
  try {
    docText = opts.attestFile
      ? readFileSync(opts.attestFile, "utf8")
      : await fetchText(attestationUrl)
  } catch (err) {
    fail1(`could not fetch/read attestation document: ${err}`)
  }
  let docRaw: unknown
  try {
    docRaw = JSON.parse(docText)
  } catch {
    fail1(`attestations document is not valid JSON`)
  }
  const doc = attestationsDocSchema.safeParse(docRaw)
  if (!doc.success) fail1(`attestations document failed schema validation: ${doc.error.message}`)

  const tmp = mkdtempSync(join(tmpdir(), "attest-"))
  try {
    const tufOpts = stageOfflineTufOptions({
      tufRoot: opts.tufRoot,
      tufCache: opts.tufCache,
      tmp,
    })
    const verifyOpts: SigstoreVerifyOptions = {
      certificateIdentityURI: expectedIdentityURI,
      certificateIssuer: GITHUB_OIDC_ISSUER,
      tlogThreshold: 1,
      ...tufOpts,
    }

    // Same-entry correlation: a single SLSA attestation entry must pass
    // official sigstore.verify (cryptographic DSSE signature, Fulcio chain
    // within validity window, Rekor SET / tlogThreshold: 1, and OIDC issuer +
    // exact workflow SAN on @refs/heads/main or @refs/tags/v<version>) AND its
    // authenticated in-toto statement must bind exact subject
    // pkg:npm/<pkg>@<version> and sha512. Split entries or mixed invalid SLSA
    // entries fail closed.
    let qualifyingCount = 0
    const entryFailures: string[] = []
    for (const [idx, entry] of doc.data.attestations.entries()) {
      if (entry.version !== undefined && entry.version !== opts.version) {
        entryFailures.push(`entry[${idx}]: version mismatch (${entry.version} != ${opts.version})`)
        continue
      }
      const pred = entry.predicateType ?? ""
      if (!pred.startsWith(PROVENANCE_PREFIX)) {
        continue
      }

      let signer: Awaited<ReturnType<typeof sigstoreVerify>>
      try {
        signer = await sigstoreVerify(entry.bundle as unknown as SigstoreBundle, verifyOpts)
      } catch (err) {
        entryFailures.push(`entry[${idx}]: sigstore.verify failed (${formatSigstoreError(err)})`)
        continue
      }

      // Guard against @sigstore/verify's unanchored String.prototype.match on
      // certificateIdentityURI: require exact literal equality on both SAN and
      // OIDC issuer extension from the cryptographic verification result.
      const actualSan = signer.identity?.subjectAlternativeName
      const actualIssuer = signer.identity?.extensions?.issuer
      if (actualSan !== expectedIdentityURI || actualIssuer !== GITHUB_OIDC_ISSUER) {
        entryFailures.push(
          `entry[${idx}]: UNTRUSTED_SIGNER_ERROR: signer identity mismatch (expected SAN '${expectedIdentityURI}' and issuer '${GITHUB_OIDC_ISSUER}', got SAN '${actualSan ?? "absent"}' and issuer '${actualIssuer ?? "absent"}')`
        )
        continue
      }

      const env = entry.bundle.dsseEnvelope
      if (env.payloadType !== INTOTO_PAYLOAD_TYPE) {
        entryFailures.push(
          `entry[${idx}]: unexpected DSSE payloadType '${env.payloadType}' (expected '${INTOTO_PAYLOAD_TYPE}')`
        )
        continue
      }
      let stmtRaw: unknown
      try {
        stmtRaw = JSON.parse(Buffer.from(env.payload, "base64").toString("utf8"))
      } catch {
        entryFailures.push(`entry[${idx}]: authenticated DSSE payload is not valid JSON`)
        continue
      }
      const statement = dsseStatementSchema.safeParse(stmtRaw)
      if (!statement.success) {
        entryFailures.push(
          `entry[${idx}]: authenticated in-toto statement failed schema validation (${statement.error.message})`
        )
        continue
      }
      if (!statement.data.predicateType.startsWith(PROVENANCE_PREFIX)) {
        entryFailures.push(
          `entry[${idx}]: authenticated in-toto predicateType '${statement.data.predicateType}' does not match '${PROVENANCE_PREFIX}'`
        )
        continue
      }
      if (statement.data.subject.length !== 1) {
        entryFailures.push(
          `entry[${idx}]: authenticated in-toto subject must contain exactly 1 subject (got ${statement.data.subject.length})`
        )
        continue
      }
      const subject = statement.data.subject[0]!
      if (subject.name !== expectedSubjectName) {
        entryFailures.push(
          `entry[${idx}]: authenticated in-toto subject name mismatch (expected '${expectedSubjectName}', got '${subject.name}')`
        )
        continue
      }
      const subjectSha512 = subject.digest.sha512?.toLowerCase()
      if (subjectSha512 !== targetSha512) {
        entryFailures.push(
          `entry[${idx}]: authenticated in-toto subject sha512 mismatch (expected '${targetSha512}', got '${subjectSha512 ?? "absent"}')`
        )
        continue
      }
      qualifyingCount++
    }

    if (qualifyingCount !== 1 || entryFailures.length > 0) {
      const detail = entryFailures.length > 0 ? `: ${entryFailures.join("; ")}` : ""
      fail1(
        `no provenance attestation binds issuer ${expectedIdentityURI}, subject ${expectedSubjectName}, and artifact sha512 ${targetSha512} on a single verified entry${detail}`
      )
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  process.stdout.write(
    `verify-release-readback: npm package ${opts.pkg}@${opts.version} verified cleanly (incl. sigstore provenance)\n`
  )
}

export function assertPackageExists(pkg: string, npmBin: string): void {
  const res = runCmd(npmBin, ["view", pkg, "--json", "--prefer-online"])
  if (res.status !== 0) {
    if (isCleanNpmNotFound(`${res.stderr}\n${res.stdout}`)) {
      fail1(
        `[STOP] npm package ${pkg} not found (404) — first-publish trusted-publisher bootstrap required before this pipeline can publish`
      )
    }
    fail1(`npm view ${pkg} failed: ${res.stderr.trim()}`)
  }
  process.stdout.write(`verify-release-readback: npm package ${pkg} exists in the registry\n`)
}

export function buildNpxReadbackEnv(tempHome: string): Record<string, string> {
  const npmCache = join(tempHome, "npm-cache")
  return {
    HOME: tempHome,
    USERPROFILE: tempHome,
    APPDATA: join(tempHome, "AppData", "Roaming"),
    LOCALAPPDATA: join(tempHome, "AppData", "Local"),
    npm_config_cache: npmCache,
    NPM_CONFIG_CACHE: npmCache,
  }
}

function verifyNpx(pkg: string, version: string, pinned = false): void {
  const tempHome = mkdtempSync(join(tmpdir(), "npx-readback-"))
  try {
    // Fresh HOME/USERPROFILE/APPDATA/LOCALAPPDATA AND a fresh npm cache: a cold
    // install is the readback — cached bytes must never satisfy it. The printed
    // output must equal the requested version exactly, not merely contain it.
    const env = buildNpxReadbackEnv(tempHome)
    mkdirSync(env.APPDATA!, { recursive: true })
    mkdirSync(env.LOCALAPPDATA!, { recursive: true })
    const target = pinned ? `${pkg}@${version}` : pkg
    const argv = ["--yes", target, "--version"]
    const invoked = `npx ${argv.join(" ")}`
    const res = runCmd("npx", argv, env, READBACK_NPX_TIMEOUT_MS)
    if (res.status !== 0 || res.stdout.trim() !== version) {
      const detail = res.stderr.trim()
      const expectation = pinned
        ? `expected the pinned invocation to resolve ${target} to exactly ${version}`
        : `expected the unversioned invocation to resolve ${pkg} to exactly ${version}`
      fail1(
        `${invoked} failed or printed '${res.stdout.trim()}' (${expectation})${detail ? `: ${detail}` : ""}`
      )
    }
    process.stdout.write(`verify-release-readback: ${invoked} verified cleanly (cold install, resolved ${version})\n`)
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------

export async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2))
  const rawVersion = flagString(flags, "version")
  const version = rawVersion?.replace(/^v/, "")
  if (version !== undefined && !semver.safeParse(version).success) {
    fail2(`--version must be MAJOR.MINOR.PATCH, got '${rawVersion}'`)
  }
  const pkgName = flagString(flags, "package") ?? "hmoc-steward-acp"
  if (!NPM_NAME_RE.test(pkgName)) fail2(`--package is not a valid npm package name: ${pkgName}`)
  const repoFlag = flagString(flags, "repo")
  const repoDefault = repoFlag ?? "shynlee04/hmoc-steward-acp"
  if (!REPO_RE.test(repoDefault)) fail2(`--repo must be owner/repo, got '${repoDefault}'`)
  const sha = flagString(flags, "sha")
  if (sha !== undefined && !shaHex.safeParse(sha).success) {
    fail2("--sha must be a 40-character hex commit SHA")
  }
  const publicShaFlag = flagString(flags, "public-sha")
  if (publicShaFlag !== undefined && !shaHex.safeParse(publicShaFlag).success) {
    fail2("--public-sha must be a 40-character hex commit SHA")
  }
  const publicTreeShaFlag = flagString(flags, "public-tree-sha")
  if (publicTreeShaFlag !== undefined && !shaHex.safeParse(publicTreeShaFlag).success) {
    fail2("--public-tree-sha must be a 40-character hex git tree SHA")
  }
  const pinnedNpx = Boolean(flags["pinned-npx"])
  const rootDirRaw = flagString(flags, "root")
  const candidateRoot = rootDirRaw !== undefined ? resolve(rootDirRaw) : undefined
  if (candidateRoot !== undefined && !existsSync(candidateRoot)) {
    fail2(`--root does not exist: ${rootDirRaw}`)
  }
  const npmBin = flagString(flags, "npm-bin") ?? "npm"
  const ghBin = flagString(flags, "gh-bin") ?? "gh"
  const modeFlag = flagString(flags, "mode")
  if (modeFlag !== undefined && modeFlag !== "attested" && modeFlag !== "non-attested") {
    fail2(`--mode must be attested or non-attested, got '${modeFlag}'`)
  }
  const issuerRepoFlag = flagString(flags, "issuer-repo")
  const issuerRepo = issuerRepoFlag ?? "shynlee04/hmoc-steward-acp"
  if (!REPO_RE.test(issuerRepo)) fail2(`--issuer-repo must be owner/repo, got '${issuerRepo}'`)
  const issuerWorkflowFlag = flagString(flags, "issuer-workflow")
  const issuerWorkflowFlagResolved = issuerWorkflowFlag ?? "release-public.yml"
  const rawIssuerRef = flags["issuer-ref"]
  const issuerRef = typeof rawIssuerRef === "string" ? rawIssuerRef : undefined
  const payloadDirRaw = flagString(flags, "payload")
  const attestFile = flagString(flags, "attest-file")
  if (attestFile !== undefined && !existsSync(attestFile)) {
    fail2(`--attest-file does not exist: ${attestFile}`)
  }
  const tufRoot = flagString(flags, "tuf-root")
  if (tufRoot !== undefined && !existsSync(tufRoot)) {
    fail2(`--tuf-root does not exist: ${tufRoot}`)
  }
  const tufCache = flagString(flags, "tuf-cache")
  if (tufCache !== undefined && !existsSync(tufCache)) {
    fail2(`--tuf-cache does not exist: ${tufCache}`)
  }
  const millisFlag = (key: string, min: number, max: number): number | undefined => {
    const raw = flagString(flags, key)
    if (raw === undefined) return undefined
    const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      fail2(`--${key} must be an integer between ${min} and ${max}ms, got '${raw}'`)
    }
    return n
  }
  const registryWaitMs = millisFlag("registry-wait-ms", 0, 3_600_000) ?? 0
  const registryPollMs = millisFlag("registry-poll-ms", 1, 600_000) ?? 15_000

  // Bootstrap probe mode: package existence on the registry (404 = STOP).
  if (flags["assert-package-exists"]) {
    assertPackageExists(pkgName, npmBin)
    return
  }

  // Payload-only mode: `--payload` with no explicit readback flag verifies the
  // payload and returns — it must not reach for gh/npm/npx or consume external
  // publish-receipt.json custody implicitly (so payload-only checks still pass
  // after a `--dry-run` publish).
  const explicitReadback = Boolean(
    flags["repo"] !== undefined ||
      flags["public-sha"] !== undefined ||
      flags["public-tree-sha"] !== undefined ||
      flags["pinned-npx"] !== undefined ||
      flags["gh-bin"] !== undefined ||
      flags["mode"] !== undefined ||
      flags["npm-bin"] !== undefined ||
      flags["attest-file"] !== undefined ||
      flags["tuf-root"] !== undefined ||
      flags["tuf-cache"] !== undefined ||
      flags["expected-shasum"] !== undefined ||
      flags["expected-sha512"] !== undefined ||
      flags["registry-wait-ms"] !== undefined ||
      flags["registry-poll-ms"] !== undefined ||
      flags["issuer-repo"] !== undefined ||
      flags["issuer-workflow"] !== undefined ||
      flags["issuer-ref"] !== undefined
  )
  const payloadOnly = payloadDirRaw !== undefined && !explicitReadback
  if (payloadOnly && candidateRoot !== undefined) {
    fail2("--root requires an external public-repo readback flag such as --repo or --public-sha")
  }

  let payloadManifest: ReleaseManifest | undefined
  let publishReceipt: PublishReceipt | undefined
  if (payloadDirRaw) {
    if (version === undefined) {
      fail2("--version is required when verifying a release payload; pass the manifest version explicitly")
    }
    const payloadDir = resolve(payloadDirRaw)
    if (!existsSync(payloadDir)) fail2(`--payload does not exist: ${payloadDirRaw}`)
    payloadManifest = verifyPayload({
      payloadDir,
      expectedVersion: version,
      expectedPkg: pkgName,
      expectedSha: sha,
      requirePromoted: Boolean(flags["require-promoted"]),
    })
    if (payloadOnly) return
    publishReceipt = readVerifiedPublishReceipt({
      payloadDir,
      expectedVersion: version,
      expectedPkg: pkgName,
      manifest: payloadManifest,
    })
  }

  // Reconcile pinned public mirror target from explicit flags and optional publish-receipt.json.
  const receiptMirror = publishReceipt?.public_mirror
  if (receiptMirror !== undefined) {
    if (repoFlag !== undefined && repoFlag !== receiptMirror.repo) {
      fail1(
        `--repo ${repoFlag} conflicts with publish-receipt.json public_mirror.repo ${receiptMirror.repo}`
      )
    }
    if (
      publicShaFlag !== undefined &&
      publicShaFlag.toLowerCase() !== receiptMirror.commit_sha.toLowerCase()
    ) {
      fail1(
        `--public-sha ${publicShaFlag} conflicts with publish-receipt.json public_mirror.commit_sha ${receiptMirror.commit_sha}`
      )
    }
    if (
      publicTreeShaFlag !== undefined &&
      publicTreeShaFlag.toLowerCase() !== receiptMirror.tree_sha.toLowerCase()
    ) {
      fail1(
        `--public-tree-sha ${publicTreeShaFlag} conflicts with publish-receipt.json public_mirror.tree_sha ${receiptMirror.tree_sha}`
      )
    }
  }
  const effectiveRepo = repoFlag ?? receiptMirror?.repo ?? repoDefault
  const effectivePublicSha = publicShaFlag ?? receiptMirror?.commit_sha
  const effectivePublicTreeSha = publicTreeShaFlag ?? receiptMirror?.tree_sha
  if (effectivePublicTreeSha !== undefined && effectivePublicSha === undefined) {
    fail2("--public-tree-sha requires --public-sha or a publish-receipt.json with public_mirror")
  }

  // Effective attestation mode: the manifest's declaration is authoritative —
  // a --mode that conflicts with it is refused rather than quietly
  // downgrading an attested manifest. With no manifest the default is
  // `attested`, the strictest reading.
  const manifestPolicy: AttestationPolicy | undefined = payloadManifest
    ? manifestAttestationPolicy(payloadManifest)
    : undefined
  if (modeFlag !== undefined && manifestPolicy !== undefined && modeFlag !== manifestPolicy.mode) {
    fail2(
      `--mode ${modeFlag} conflicts with the manifest's declared attestation mode '${manifestPolicy.mode}'`
    )
  }
  const effectiveMode: AttestationPolicy["mode"] = manifestPolicy?.mode ?? modeFlag ?? "attested"

  // Issuer binding when the effective mode is attested: a manifest-declared
  // issuer is authoritative; flag values that conflict with it are refused.
  let issuerWorkflow = issuerWorkflowFlagResolved
  let issuerRepoEffective = issuerRepo
  if (manifestPolicy !== undefined && manifestPolicy.mode === "attested") {
    if (issuerRepoFlag !== undefined && issuerRepoFlag !== manifestPolicy.issuer_repo) {
      fail2(
        `--issuer-repo ${issuerRepoFlag} conflicts with the manifest's declared issuer ${manifestPolicy.issuer_repo}`
      )
    }
    if (issuerWorkflowFlag !== undefined && issuerWorkflowFlag !== manifestPolicy.workflow) {
      fail2(
        `--issuer-workflow ${issuerWorkflowFlag} conflicts with the manifest's declared workflow ${manifestPolicy.workflow}`
      )
    }
    issuerRepoEffective = manifestPolicy.issuer_repo
    issuerWorkflow = manifestPolicy.workflow
  }

  if (!flags["skip-github"]) {
    verifyPublicRepo({
      repo: effectiveRepo,
      ghBin,
      publicSha: effectivePublicSha,
      expectedTreeSha: effectivePublicTreeSha,
      candidateRoot,
      candidateSha: sha ?? payloadManifest?.candidate_sha,
    })
  }

  if (!flags["skip-npm"]) {
    if (version === undefined) {
      fail2("--version is required for npm/npx readback; pass the candidate version explicitly")
    }
    await verifyNpm({
      pkg: pkgName,
      version,
      npmBin,
      mode: effectiveMode,
      registryWaitMs,
      registryPollMs,
      expectedShasum: flagString(flags, "expected-shasum") ?? payloadManifest?.tarball.shasum,
      expectedSha512: flagString(flags, "expected-sha512") ?? payloadManifest?.tarball.sha512,
      attestFile,
      tufRoot,
      tufCache,
      issuerRepo: issuerRepoEffective,
      issuerWorkflow,
      issuerRef,
    })
    if (!flags["skip-npx"]) {
      verifyNpx(pkgName, version, pinnedNpx)
    }
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch (err) {
    if (err instanceof ReadbackExit || err instanceof GateExit) {
      process.stderr.write(`verify-release-readback: ${err.message}\n`)
      process.exit(err.code)
    }
    throw err
  }
}
