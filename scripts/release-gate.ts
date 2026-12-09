#!/usr/bin/env bun
// scripts/release-gate.ts — Candidate-pinned release gating, manifest
// generation and the serialized non-attested npm publish step (REL-16).
//
// Usage:
//   bun scripts/release-gate.ts verify  --sha <40-hex> [options]
//   bun scripts/release-gate.ts publish --sha <40-hex> --payload <dir> [--authorize-sha <40-hex> | --dry-run]
//
// verify options:
//   --sha <40-hex>          Candidate commit SHA (required)
//   --root <dir>            Source repository root (default: cwd)
//   --materialize <dir>     Archive destination (default: isolated temp dir)
//   --out <file>            Manifest JSON output (default: ./manifest.json)
//   --tarball <file>        Frozen tarball output (default: ./package.tgz)
//   --envelope <file>       REQ-REL-20 runtime envelope evidence JSON
//   --uat <file>            Owner UAT evidence JSON
//   --require-main          Hard-require --sha to be an ancestor of the fetched
//                           `origin/main` ref (never HEAD, never a local branch)
//   --help                  Print usage and exit
//
// publish options:
//   --sha <40-hex>          Candidate commit SHA (must match manifest)
//   --payload <dir>         Directory containing manifest.json + the tarball
//   --authorize-sha <40-hex>  Live-publish authority: must equal --sha exactly
//   --dry-run               Exercise the package check without publishing
//   --dist-tag <tag>        npm dist-tag (default: latest)
//   --npm-bin <path>        npm executable (default: npm)
//   --tag-remote <name>     Optional dev-remote tag binding (refs/tags/v<ver>)
//   --public-repo <o/r>     Optional public mirror repository (owner/repo) for
//                           prepublish exact (path, blob OID, mode) parity check
//   --public-sha <40-hex>   Optional public mirror commit SHA (paired with --public-repo)
//   --gh-bin <path>         gh executable for public mirror verification (default: gh)
//   --receipt <file>        Publish receipt output (default: <payload>/publish-receipt.json)
//
// Exit codes: 0 pass | 1 gate failure / prerequisite stop | 2 usage/boundary.
//
// Tool pinning: the gated tree is materialized from `git archive <sha>` and
// the secret scanner (scripts/scan-secrets.ts) is read out of the CANDIDATE
// COMMIT via `git show <sha>:<path>` — never from the working tree — so a
// dirty tree or local edit cannot alter what the gates execute. The scanner
// must be committed at the candidate or the scan gates fail closed.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { z } from "zod"

// ---------------------------------------------------------------------------
// Boundary schemas — the typed seams shared with verify-release-readback.ts
// ---------------------------------------------------------------------------

export const shaHex = z.string().regex(/^[0-9a-f]{40}$/i, "expected 40-hex git SHA")
export const semver = z.string().regex(/^\d+\.\d+\.\d+$/, "expected MAJOR.MINOR.PATCH")
export const gateState = z.enum(["pass", "fail", "skip", "environment-defect"])
export type GateState = z.infer<typeof gateState>

export const GATE_KEYS = [
  "sha_on_main",
  "fresh_deps",
  "typecheck",
  "bun_test",
  "secret_scan_export",
  "secret_scan_tarball",
  "pack_smoke",
] as const
export type GateKey = (typeof GATE_KEYS)[number]

export const evidenceSchema = z.object({
  state: z.enum(["pending", "pass", "fail"]),
  candidate_sha: shaHex.optional(),
  host: z.string().optional(),
  evidence: z.string().optional(),
})
export type Evidence = z.infer<typeof evidenceSchema>

const manifestTarballSchema = z.object({
  file: z.string().min(1),
  sha512: z.string().regex(/^[0-9a-f]{128}$/),
  shasum: z.string().regex(/^[0-9a-f]{40}$/),
  bytes: z.number().int().positive(),
})

const manifestEvidenceBlock = {
  package: z.object({ name: z.string().min(1), version: semver }),
  candidate_sha: shaHex,
  tarball: manifestTarballSchema,
  gates: z.record(z.string(), gateState),
  environment_defect: z
    .object({
      gate: z.string().min(1),
      missing_package: z.string().min(1),
      remediation: z.string().min(1),
    })
    .optional(),
  runtime_envelope: evidenceSchema,
  uat: evidenceSchema,
} as const

export const attestationPolicySchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("non-attested") }),
  z.object({
    mode: z.literal("attested"),
    issuer_repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    workflow: z.string().min(1),
  }),
])
export type AttestationPolicy = z.infer<typeof attestationPolicySchema>

/**
 * v1 is the retired public-projection format: `export.tree_sha` bound the
 * curated sync-public tree and `provenance` declared the OIDC/Sigstore issuer
 * — every v1 manifest is therefore an ATTESTED manifest. Kept so historical
 * readback stays meaningful; never written for new releases.
 */
export const releaseManifestV1Schema = z.object({
  format: z.literal("release-candidate-v1"),
  ...manifestEvidenceBlock,
  export: z.object({ tree_sha: shaHex, sync_commit: shaHex.optional() }),
  provenance: z.object({
    issuer_repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    workflow: z.string().min(1),
  }),
})
export type ReleaseManifestV1 = z.infer<typeof releaseManifestV1Schema>

/**
 * v2 is the canonical private-CI format: `archive.tree_sha` binds the full
 * tracked candidate tree materialized via `git archive`, and `attestation`
 * declares the publish mode explicitly. The current canonical path only ever
 * writes `non-attested`.
 */
export const releaseManifestV2Schema = z.object({
  format: z.literal("release-candidate-v2"),
  ...manifestEvidenceBlock,
  archive: z.object({ tree_sha: shaHex }),
  attestation: attestationPolicySchema,
})
export type ReleaseManifestV2 = z.infer<typeof releaseManifestV2Schema>

export const releaseManifestSchema = z.union([releaseManifestV2Schema, releaseManifestV1Schema])
export type ReleaseManifest = z.infer<typeof releaseManifestSchema>

export const publicMirrorReceiptSchema = z.object({
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  commit_sha: shaHex,
  tree_sha: shaHex,
  file_count: z.number().int().positive(),
})
export type PublicMirrorReceipt = z.infer<typeof publicMirrorReceiptSchema>

export const publishReceiptSchema = z.object({
  format: z.literal("publish-receipt-v1"),
  dry_run: z.boolean(),
  package: z.object({ name: z.string().min(1), version: semver }),
  candidate_sha: shaHex,
  authorize_sha: shaHex.optional(),
  dist_tag: z.string().min(1),
  tarball: manifestTarballSchema,
  attestation_mode: z.literal("non-attested"),
  runtime_envelope: z.enum(["pending", "pass", "fail"]),
  uat: z.enum(["pending", "pass", "fail"]),
  public_mirror: publicMirrorReceiptSchema.optional(),
  workflow_run: z
    .object({
      id: z.string().min(1),
      attempt: z.string().min(1).optional(),
    })
    .optional(),
  published_at: z.string().optional(),
})
export type PublishReceipt = z.infer<typeof publishReceiptSchema>

/** The mode a manifest declares — v1 manifests are attested by construction. */
export function manifestAttestationPolicy(manifest: ReleaseManifest): AttestationPolicy {
  if (manifest.format === "release-candidate-v2") return manifest.attestation
  return {
    mode: "attested",
    issuer_repo: manifest.provenance.issuer_repo,
    workflow: manifest.provenance.workflow,
  }
}

const packageJsonSchema = z.object({
  name: z.string().min(1),
  version: semver,
  main: z.string().optional(),
  bin: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  exports: z.unknown().optional(),
  files: z.array(z.string()).optional(),
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
})
export type PackageJson = z.infer<typeof packageJsonSchema>

// ---------------------------------------------------------------------------
// Process + exit plumbing — errors are thrown so `finally` cleanup always runs
// ---------------------------------------------------------------------------

export interface CmdResult {
  status: number
  stdout: string
  stderr: string
  timedOut: boolean
}

export class GateExit extends Error {
  readonly code: 1 | 2
  constructor(message: string, code: 1 | 2) {
    super(message)
    this.code = code
  }
}

function fail1(msg: string): never {
  throw new GateExit(msg, 1)
}

function fail2(msg: string): never {
  throw new GateExit(msg, 2)
}

/**
 * Per-call subprocess budgets (REL-11). A synchronous `spawnSync` without a
 * bound wedges the whole gate — the event loop is blocked, so nothing can
 * preempt it. Every call site runs under one of these classes:
 * - PROBE: in-artifact `node --version` / `bun -e` import + skill probes.
 * - DEFAULT: git plumbing, scanners, git archive/tar, npm pack.
 * - LONG: dependency installs and the candidate typecheck, where registry
 *   latency legitimately needs minutes.
 * - SUITE: the full candidate test suite, which is a whole different scale
 *   from the other three and needs its own budget (REL-23).
 */
export const CMD_TIMEOUT_PROBE_MS = 30_000
export const CMD_TIMEOUT_DEFAULT_MS = 120_000
export const CMD_TIMEOUT_LONG_MS = 600_000

/**
 * The measured cost of the full candidate suite, on an idle machine, as
 * observed on 2026-11-10 for the tree at commit `0388d9b2`: 176 test files,
 * 3,446 tests, 23,804 `expect()` calls, **660,910 ms** (11.0 min). Recorded
 * as a fact so the suite budget below can be checked against a real
 * measurement instead of a guess (REL-23).
 */
export const MEASURED_SUITE_MS = 660_910

/**
 * Budget for the full candidate suite (`bun test`). It must exceed the
 * measured suite duration with real headroom, because the gate's suite runs
 * inside a freshly materialised candidate tree where caches are cold and
 * the machine may be shared.
 *
 * Before this constant the suite shared `CMD_TIMEOUT_LONG_MS` (600,000 ms)
 * with `bun install` and `bun run typecheck`. The suite's real duration had
 * already overtaken that budget, so the gate failed on a **green** suite with
 * `release-gate: bun test timed out after 600000ms` — no test failed. The
 * bound itself stays: REL-11 exists so a hung child surfaces a diagnostic
 * instead of wedging the gate. Only the size was wrong.
 */
export const CMD_TIMEOUT_SUITE_MS = 1_800_000

/**
 * Per-stream captured-output bound for every gate child (REL-16). Without an
 * explicit `maxBuffer` the spawnSync default (1 MiB) kills a chatty child —
 * `error.code "ENOBUFS"`, `status: null`, `signal: SIGTERM` — and the timeout
 * heuristic below then lies that the budget elapsed. 32 MiB keeps the gate
 * suite's worst-case output plus headroom while still bounding memory per
 * stream; a child beyond it fails named, never silently.
 */
export const CMD_MAX_BUFFER_BYTES = 32 * 1024 * 1024

interface SpawnOutcome {
  status: number | null
  signal: NodeJS.Signals | null
  error?: Error
}

function spawnTimedOut(res: SpawnOutcome): boolean {
  return (
    (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ||
    (res.status === null && (res.signal === "SIGTERM" || res.signal === "SIGKILL"))
  )
}

// A killed-for-output child also lands on `status: null` + `SIGTERM`, so the
// real errno must be read first — ENOBUFS is the captured-output bound, never
// elapsed budget. Anything without a real ENOBUFS error keeps the timeout
// classification, including a genuine external kill.
function spawnOutputCapped(res: SpawnOutcome): boolean {
  return (res.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS"
}

function timeoutDiagnostic(cmd: string, args: string[], timeoutMs: number): string {
  const label = `${cmd} ${args.join(" ")}`.replace(/\s+/g, " ").trim()
  const shown = label.length > 120 ? `${label.slice(0, 117)}...` : label
  return `release-gate: ${shown} timed out after ${timeoutMs}ms`
}

function outputLimitDiagnostic(cmd: string, args: string[]): string {
  const label = `${cmd} ${args.join(" ")}`.replace(/\s+/g, " ").trim()
  const shown = label.length > 120 ? `${label.slice(0, 117)}...` : label
  return `release-gate: ${shown} exceeded the ${CMD_MAX_BUFFER_BYTES}-byte captured-output limit and was killed`
}

/**
 * The process environment every gate child starts from, with ambient npm and
 * GitHub credential variables stripped. Only an explicit `env` argument on
 * `runCmd` can reintroduce a token: live `npm publish` receives only
 * `NODE_AUTH_TOKEN`, and `gh` mirror parity calls receive only `GH_TOKEN` /
 * `GITHUB_TOKEN`. Every view/git/install/pack/scanner child runs token-free.
 */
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

export function runCmd(
  cmd: string,
  args: string[],
  cwd: string,
  env?: Record<string, string>,
  timeoutMs: number = CMD_TIMEOUT_DEFAULT_MS
): CmdResult {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    fail2(`runCmd timeoutMs must be a positive integer, got ${timeoutMs}`)
  }
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: { ...sanitizedBaseEnv(), ...env },
    timeout: timeoutMs,
    maxBuffer: CMD_MAX_BUFFER_BYTES,
  })
  const status = res.status ?? 1
  const stdout = res.stdout ?? ""
  const stderr = res.stderr ?? ""
  if (spawnOutputCapped(res)) {
    const diag = outputLimitDiagnostic(cmd, args)
    return { status, stdout, stderr: stderr ? `${diag}\n${stderr}` : diag, timedOut: false }
  }
  if (spawnTimedOut(res)) {
    const diag = timeoutDiagnostic(cmd, args, timeoutMs)
    return { status, stdout, stderr: stderr ? `${diag}\n${stderr}` : diag, timedOut: true }
  }
  return { status, stdout, stderr, timedOut: false }
}

/**
 * How much of a failed gate's captured output is echoed. A gate that reports
 * only `gates failed: bun_test` costs a blind CI cycle: the failing test name
 * lives in the child's own output and is thrown away. The window is wide enough
 * for the failing-test block plus the runner summary.
 */
export const GATE_FAILURE_TAIL_LINES = 60

const FAILED_TEST_LINE_RE = /^\(fail\)\s+.*$/

/**
 * Provider-prefixed and JWT credential grammars: safe to redact anywhere in
 * captured output because each carries its own unmistakable prefix.
 */
const PREFIXED_CREDENTIAL_SHAPE = [
  String.raw`sk-ant-api\d{2}-[A-Za-z0-9_-]{80,256}`,
  String.raw`sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{40,256}`,
  String.raw`gh[pousr]_[A-Za-z0-9]{36,255}`,
  String.raw`github_pat_[A-Za-z0-9_]{22,255}`,
  String.raw`npm_[A-Za-z0-9]{36,255}`,
  String.raw`glpat-[A-Za-z0-9_-]{20,64}`,
  String.raw`xox[bpoas]-[A-Za-z0-9-]{10,128}`,
  String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}`,
  String.raw`eyJ[A-Za-z0-9_-]{10,1024}\.eyJ[A-Za-z0-9_-]{10,1024}\.[A-Za-z0-9_-]{10,1024}`,
].join("|")

/**
 * The value grammar accepted under a generic key such as `token` or `secret`:
 * a prefixed shape, or a long base64/hex run. Assertion text that merely names a
 * token field, carries a fixture path under a token-ish key, or states a
 * snake_case token state is not a credential and survives byte-identical, while
 * a bare 40-hex commit SHA in gate output stays readable because the run is only
 * a credential when a credential key precedes it.
 */
const KEYED_CREDENTIAL_VALUE = [
  PREFIXED_CREDENTIAL_SHAPE,
  String.raw`[A-Za-z0-9+/]{24,}={0,2}`,
].join("|")

/** Assignment keys whose value is a credential whatever its shape. */
const CREDENTIAL_ASSIGNMENT_KEYS = [
  String.raw`NODE_AUTH_TOKEN`,
  String.raw`NPM_TOKEN`,
  String.raw`GH_TOKEN`,
  String.raw`GITHUB_TOKEN`,
  String.raw`OPENAI_API_KEY`,
  String.raw`ANTHROPIC_API_KEY`,
  String.raw`HMOC_PUBLIC_DEPLOY_KEY`,
  String.raw`_authToken`,
  String.raw`password`,
  String.raw`passwd`,
  String.raw`credential`,
  String.raw`(?:api|access|secret|client|auth|refresh|session|private)[_-]?(?:key|token|secret)`,
].join("|")

const DIAGNOSTIC_SECRET_PATTERNS: ReadonlyArray<{
  readonly re: RegExp
  readonly replace: string
}> = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    replace: "<redacted>",
  },
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g, replace: "<redacted>" },
  {
    re: new RegExp(String.raw`\b(?:${PREFIXED_CREDENTIAL_SHAPE})`, "g"),
    replace: "<redacted>",
  },
  { re: /(Bearer[ \t]+)[A-Za-z0-9._~+/=-]{20,256}/gi, replace: "$1<redacted>" },
  {
    re: new RegExp(
      String.raw`\b((?:${CREDENTIAL_ASSIGNMENT_KEYS})\s*(?:=|:)\s*["']?)([^\s"'` + "`" + String.raw`]{8,})(["']?)`,
      "gi"
    ),
    replace: "$1<redacted>$3",
  },
  {
    re: new RegExp(
      String.raw`\b((?:token|secret|authorization)\s*(?:=|:)\s*["']?)(?:${KEYED_CREDENTIAL_VALUE})(?![A-Za-z0-9_./+-])(["']?)`,
      "gi"
    ),
    replace: "$1<redacted>$2",
  },
]

/**
 * Redact credential/authorization value patterns and any explicit secret
 * literals before gate failure text reaches stderr or persistent `gate-failures/*.log`
 * files (`CS-SEC-01`). `sanitizedBaseEnv()` already strips `NODE_AUTH_TOKEN`
 * and `NPM_TOKEN` before spawning gate children; this boundary catches inline
 * token patterns or test canary values in captured child output.
 */
export function redactGateDiagnosticText(
  input: string,
  extraSecrets: readonly string[] = []
): string {
  let output = input
  for (const secret of extraSecrets) {
    if (secret.length > 0 && output.includes(secret)) {
      output = output.split(secret).join("<redacted>")
    }
  }
  for (const { re, replace } of DIAGNOSTIC_SECRET_PATTERNS) {
    output = output.replace(re, replace)
  }
  return output
}

function combinedGateOutput(res: CmdResult, extraSecrets: readonly string[] = []): string {
  const raw = [res.stdout, res.stderr].filter((stream) => stream !== "").join("\n")
  return redactGateDiagnosticText(raw, extraSecrets)
}

/**
 * The diagnostic block for a failed gated command: the newest lines of its
 * captured stdout+stderr under a prefix naming the gate, then — because a
 * truncated window can drop the failure blocks that preceded it — every
 * failing-test line found anywhere in the full output.
 */
export function gateFailureDiagnostic(
  label: string,
  res: CmdResult,
  maxLines: number = GATE_FAILURE_TAIL_LINES,
  extraSecrets: readonly string[] = []
): string {
  return gateFailureDiagnosticFromText(label, combinedGateOutput(res, extraSecrets), maxLines)
}

function gateFailureDiagnosticFromText(label: string, combined: string, maxLines: number): string {
  const lines = combined.replace(/\s+$/, "").split("\n").filter((line, i, all) => line !== "" || all.length === 1)
  const dropped = Math.max(0, lines.length - maxLines)
  const tail = lines.slice(dropped)
  const header = `release-gate: ${label} failed; tail:`
  const body =
    lines.length === 0
      ? `${header} (no output captured)`
      : [`${header}${dropped > 0 ? `\n[... ${dropped} earlier lines omitted]` : ""}`, ...tail].join("\n")
  if (dropped === 0) return `${body}\n`
  const failed = lines.filter((line) => FAILED_TEST_LINE_RE.test(line))
  if (failed.length === 0) return `${body}\n`
  return `${body}\nrelease-gate: ${label} failing tests (from the full output):\n${failed.join("\n")}\n`
}

export const GATE_FAILURES_DIR = "gate-failures"
export const GATE_FAILURE_LOG_MAX_BYTES = 16 * 1024 * 1024

const LOG_TRUNCATION_MARKER_SLACK_BYTES = 64

/**
 * Bound the persisted failure log to `maxBytes` (default 16 MiB), keeping the
 * head and the tail around a truncation marker so the runner summary at the end
 * and the first failure at the start both survive. Cuts land on line
 * boundaries, so a split UTF-8 sequence never widens the result past the cap.
 */
export function capGateLogText(text: string, maxBytes: number = GATE_FAILURE_LOG_MAX_BYTES): string {
  const buf = Buffer.from(text, "utf8")
  if (buf.byteLength <= maxBytes) return text
  const budget = Math.max(0, maxBytes - LOG_TRUNCATION_MARKER_SLACK_BYTES)
  const headBudget = Math.floor(budget / 2)
  const tailBudget = budget - headBudget
  const headEnd = buf.lastIndexOf(0x0a, headBudget)
  const tailStart = buf.indexOf(0x0a, Math.max(0, buf.byteLength - tailBudget))
  const head = (headEnd >= 0 ? buf.subarray(0, headEnd + 1) : buf.subarray(0, headBudget)).toString("utf8")
  const tail =
    tailStart >= 0 ? buf.subarray(tailStart + 1).toString("utf8") : buf.subarray(buf.byteLength - tailBudget).toString("utf8")
  const omitted = buf.byteLength - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8")
  return `${head}\n[... ${omitted} bytes omitted ...]\n${tail}`
}

const SAFE_GATE_LOG_LABELS = new Set(["fresh_deps", "typecheck", "bun_test"])

/**
 * Map a gate-battery command result to its gate state, surfacing the child's
 * captured output tail (including any `timedOut` diagnostic already prepended
 * to `res.stderr` by `runCmd`) without double-printing, and persisting the
 * complete redacted output to `<failureLogRoot>/gate-failures/<label>.log`
 * when `failureLogRoot` is supplied.
 */
export function gateStateFromCmd(
  label: string,
  res: CmdResult,
  failureLogRoot?: string,
  extraSecrets: readonly string[] = []
): GateState {
  if (res.status === 0) return "pass"
  const fullText = combinedGateOutput(res, extraSecrets)
  process.stderr.write(gateFailureDiagnosticFromText(label, fullText, GATE_FAILURE_TAIL_LINES))
  if (failureLogRoot && SAFE_GATE_LOG_LABELS.has(label)) {
    const logDir = join(failureLogRoot, GATE_FAILURES_DIR)
    const logPath = join(logDir, `${label}.log`)
    const capped = capGateLogText(fullText)
    mkdirSync(logDir, { recursive: true })
    writeFileSync(logPath, capped.endsWith("\n") || capped === "" ? capped : `${capped}\n`, { mode: 0o600 })
    chmodSync(logPath, 0o600)
    process.stderr.write(`release-gate: ${label} full output -> ${logPath}\n`)
  }
  return "fail"
}

const HELP = `usage:
  bun scripts/release-gate.ts verify  --sha <40-hex> [options]
  bun scripts/release-gate.ts publish --sha <40-hex> --payload <dir> [--authorize-sha <40-hex> | --dry-run]

verify: materialize the complete tracked candidate tree via git archive,
        run the release gate battery (fetched origin/main ancestry when
        --require-main, fresh deps, typecheck, full bun test suite, secret
        scans of the shipping source set and the tarball, packed-artifact
        smoke), then emit the candidate manifest + frozen tarball.

publish: serialized non-attested npm publish of the frozen tarball bytes —
         halt unless the manifest proves all gates pass, the declared mode
         is non-attested (attested manifests are refused, never downgraded),
         the registry does not already carry the version, and live authority
         is bound by --authorize-sha equal to the candidate SHA. An absent
         NODE_AUTH_TOKEN is a failure, never a skipped success.

Exit codes: 0 pass | 1 gate failure / prerequisite stop | 2 usage/boundary.
`

function printHelpAndExit(code: number): never {
  process.stdout.write(HELP)
  process.exit(code)
}

interface ParsedArgs {
  command: string | null
  flags: Record<string, string | boolean>
}

const KNOWN_FLAGS = new Set([
  "sha",
  "root",
  "materialize",
  "out",
  "tarball",
  "envelope",
  "uat",
  "require-main",
  "payload",
  "authorize-sha",
  "dry-run",
  "dist-tag",
  "npm-bin",
  "tag-remote",
  "public-repo",
  "public-sha",
  "gh-bin",
  "receipt",
])
const BOOLEAN_FLAGS = new Set(["require-main", "dry-run"])

export function parseArgs(args: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {}
  let command: string | null = null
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
    } else if (command === null && (a === "verify" || a === "publish")) {
      command = a
    } else {
      fail2(`unexpected argument: ${a}`)
    }
  }
  return { command, flags }
}

function requireString(flags: Record<string, string | boolean>, key: string): string {
  const raw = flags[key]
  if (typeof raw !== "string" || raw === "") fail2(`--${key} is required`)
  return raw
}

function requireDir(flags: Record<string, string | boolean>, key: string): string {
  const raw = requireString(flags, key)
  const dir = resolve(raw)
  if (!existsSync(dir)) fail2(`--${key} does not exist: ${raw}`)
  return dir
}

function optionalPath(flags: Record<string, string | boolean>, key: string): string | undefined {
  const raw = flags[key]
  if (raw === undefined || raw === true) return undefined
  return resolve(String(raw))
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[], env?: Record<string, string>): CmdResult {
  return runCmd("git", args, cwd, env)
}

function gitStdout(cwd: string, args: string[], env?: Record<string, string>): string | null {
  const res = git(cwd, args, env)
  return res.status === 0 ? res.stdout.trim() : null
}

function resolveCommit(root: string, sha: string): string | null {
  return gitStdout(root, ["rev-parse", "--verify", `${sha}^{commit}`])
}

/**
 * Resolve the fetched `origin/main` remote-tracking ref — the only ref that
 * states what main actually is upstream. A local branch head is never
 * consulted: a private checkout can move refs/heads/main anywhere. Returns
 * null when the fetched ref is absent; callers fail closed and the diagnostic
 * says to fetch it first.
 */
function resolveFetchedMainRef(root: string): string | null {
  const ref = "refs/remotes/origin/main"
  return gitStdout(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) !== null
    ? ref
    : null
}

/**
 * Publish-side candidate authority. Fetch `origin`'s `main` into the
 * remote-tracking ref the verify seam trusts, then prove the candidate is an
 * ancestor of exactly that ref. A cached ref, a locally-set ref and the
 * manifest's own `sha_on_main` claim are never authority: the fetch happens
 * here, fresh, on every publish and dry run.
 */
function assertCandidateOnFetchedOriginMain(root: string, sha: string): void {
  const fetch = git(root, ["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"])
  if (fetch.status !== 0) {
    fail1(
      `cannot fetch origin/main from origin in ${root} — a cached or local ref is never publish authority: ${(fetch.stderr || fetch.stdout).trim()}`
    )
  }
  const mainRef = resolveFetchedMainRef(root)
  if (!mainRef) {
    fail1(
      `cannot resolve refs/remotes/origin/main after fetching in ${root} — refusing to publish without an authoritative main`
    )
  }
  const commitSha = resolveCommit(root, sha)
  if (!commitSha) fail1(`candidate SHA ${sha} does not resolve to a commit in ${root}`)
  if (git(root, ["merge-base", "--is-ancestor", commitSha, mainRef]).status !== 0) {
    fail1(`SHA ${sha} is not an ancestor of ${mainRef}`)
  }
}

/** Extract a file's exact bytes from the candidate commit (pinned tooling). */
function fileAtCommit(root: string, sha: string, path: string): Buffer | null {
  const args = ["-C", root, "show", `${sha}:${path}`]
  const res = spawnSync("git", args, {
    encoding: "buffer",
    env: sanitizedBaseEnv(),
    timeout: CMD_TIMEOUT_DEFAULT_MS,
  })
  if (spawnTimedOut(res)) {
    process.stderr.write(`${timeoutDiagnostic("git", args, CMD_TIMEOUT_DEFAULT_MS)}\n`)
    return null
  }
  if (res.status !== 0 || !res.stdout) return null
  return res.stdout as Buffer
}

/**
 * Compute the git tree oid of an arbitrary directory without creating a
 * commit: a throwaway scratch repository's object store plus a GIT_WORK_TREE
 * index write produces the same oid a real commit of those bytes would carry.
 */
function treeOidOf(dir: string, scratch: string): string | null {
  const scratchRepo = join(scratch, `objstore-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(scratchRepo, { recursive: true })
  if (git(scratch, ["init", "-q", scratchRepo]).status !== 0) return null
  const env = {
    GIT_DIR: join(scratchRepo, ".git"),
    GIT_WORK_TREE: dir,
    GIT_INDEX_FILE: join(scratchRepo, ".git", "index"),
  }
  // -f: a .gitignore inside the measured tree must not exclude bytes that are
  // part of that tree — everything present is, by construction, tree content.
  if (git(dir, ["add", "-A", "-f"], env).status !== 0) return null
  const out = git(dir, ["write-tree"], env)
  return out.status === 0 && out.stdout.trim() !== "" ? out.stdout.trim() : null
}

// ---------------------------------------------------------------------------
// Candidate tree materialization — the full tracked tree via `git archive`
// ---------------------------------------------------------------------------

const UNSAFE_ARCHIVE_MEMBER_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)|^[\\/]|[\\:]/

/** A relative symlink target that resolves inside the materialized tree. */
function linkTargetStaysInside(linkPath: string, destRoot: string): boolean {
  const target = readlinkSync(linkPath)
  if (target === "" || target.startsWith("/") || target.startsWith("\\") || target.includes(":")) {
    return false
  }
  // A `..` segment is admissible — what matters is where resolve() lands.
  // Anything escaping destRoot (e.g. `../../outside`) fails the bound check.
  const resolved = resolve(dirname(linkPath), target)
  return resolved === destRoot || resolved.startsWith(`${destRoot}/`)
}

/**
 * Materialize the complete tracked tree of the candidate commit into `dest`
 * via `git archive` — never the working tree. Refuses a committed
 * .gitattributes (export-ignore/export-subst rewriting must never apply to
 * release bytes), committed gitlinks, unsafe member paths, a dest inside or
 * containing the source root, and a non-empty dest. Committed symlinks are
 * materialized only when their target stays inside the tree; anything else
 * is removed and fails the materialization. Returns the committed tree oid —
 * proven equal to the extracted bytes.
 */
export function materializeCandidateTree(
  root: string,
  commitSha: string,
  dest: string,
  scratch: string
): string {
  const resolvedDest = resolve(dest)
  const resolvedRoot = resolve(root)
  if (
    resolvedDest === resolvedRoot ||
    resolvedDest.startsWith(`${resolvedRoot}/`) ||
    resolvedRoot.startsWith(`${resolvedDest}/`)
  ) {
    fail2(`materialize destination must not be inside or contain the source root: ${dest}`)
  }
  if (existsSync(resolvedDest)) {
    const st = lstatSync(resolvedDest)
    if (!st.isDirectory() || st.isSymbolicLink()) {
      fail2(`materialize destination is not a real directory: ${resolvedDest}`)
    }
    if (readdirSync(resolvedDest).length > 0) {
      fail1(`materialize destination is not empty; refusing to wipe: ${resolvedDest}`)
    }
  }
  mkdirSync(resolvedDest, { recursive: true })

  if (fileAtCommit(resolvedRoot, commitSha, ".gitattributes")) {
    fail1(
      `candidate ${commitSha} commits .gitattributes — export-ignore/export-subst rewriting must never apply to release bytes`
    )
  }

  const listing = runCmd(
    "git",
    ["-C", resolvedRoot, "ls-tree", "-r", "-z", "--full-tree", commitSha],
    resolvedRoot
  )
  if (listing.status !== 0) {
    fail1(`git ls-tree failed for ${commitSha}: ${listing.stderr.trim()}`)
  }
  for (const rec of listing.stdout.split("\0")) {
    if (rec === "") continue
    const tab = rec.indexOf("\t")
    const meta = tab === -1 ? rec : rec.slice(0, tab)
    const path = tab === -1 ? "" : rec.slice(tab + 1)
    const mode = meta.split(" ")[0] ?? ""
    if (mode === "160000") {
      fail1(`candidate commits a gitlink (submodule), refusing to materialize: ${path}`)
    }
    if (path === "" || UNSAFE_ARCHIVE_MEMBER_RE.test(path)) {
      fail1(`candidate commits an unsafe archive member path: ${path || "<empty>"}`)
    }
  }

  const archivePath = join(scratch, `candidate-${Math.random().toString(36).slice(2, 8)}.tar`)
  const archive = runCmd(
    "git",
    ["-C", resolvedRoot, "archive", "--format=tar", "-o", archivePath, commitSha],
    resolvedRoot
  )
  if (archive.status !== 0) fail1(`git archive failed: ${archive.stderr.trim()}`)
  const extract = runCmd("tar", ["-xf", archivePath, "-C", resolvedDest], scratch)
  if (extract.status !== 0) fail1(`tar extraction failed: ${extract.stderr.trim()}`)

  // Post-extract sweep: a symlink must stay inside the tree; a hardlink is
  // removed either way. Every removed entry is named and fails the gate.
  const unsafe: string[] = []
  const sweep = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        if (!linkTargetStaysInside(p, resolvedDest)) unsafe.push(`symlink ${p}`)
        continue
      }
      if (entry.isDirectory()) {
        sweep(p)
      } else if (entry.isFile() && statSync(p).nlink > 1) {
        unsafe.push(`hardlink ${p}`)
        unlinkSync(p)
      }
    }
  }
  sweep(resolvedDest)
  if (unsafe.length > 0) {
    fail1(`materialized tree contains unsafe entries: ${unsafe.join(", ")}`)
  }

  const committedTree = gitStdout(resolvedRoot, ["rev-parse", `${commitSha}^{tree}`])
  const written = treeOidOf(resolvedDest, scratch)
  if (!committedTree || !written || written !== committedTree) {
    fail1(
      `materialized tree ${written ?? "<uncomputable>"} does not equal committed tree ${committedTree ?? "<unresolved>"}`
    )
  }
  return committedTree
}

/**
 * Command-scoped identity for the candidate repository. Never written to any
 * config file, global or local, and never signed.
 */
const CANDIDATE_REPO_IDENTITY = [
  "-c",
  "user.email=release-gate@invalid",
  "-c",
  "user.name=release-gate",
  "-c",
  "commit.gpgsign=false",
]

/**
 * Make a materialized candidate tree git-addressable in place. `git archive`
 * carries no `.git`, so a candidate test that reads the tree as a repository
 * (`git -C <root> ls-files`, `rev-parse HEAD^`) dies with "fatal: not a git
 * repository" on exactly the bytes the gate is about to ship.
 *
 * The repository is local: no remote, no fetch, no signature, no config
 * write. A synthetic root commit gives HEAD a parent, because the suite reads
 * the ambient history; the candidate's own bytes land in the commit above it
 * and that commit's tree is proven equal to the archive's tree oid.
 *
 * The index is filled with `read-tree` from the archive's own tree rather
 * than by re-staging: `add -A -f` over this repository's 3124 files writes
 * 59MB of loose objects and costs ~3.6s per gate invocation, which pushed the
 * packed-payload suite past its own per-test budget. The objects are borrowed
 * from the source repository's store through a local alternates pointer — the
 * gate cannot run without that repository in the first place, and the tree
 * oid assertions below still bind the committed tree to the archive. Nothing
 * ignored can enter the index this way: the index is the archive's tree, and
 * any divergence from the archive's file set fails the gate closed.
 *
 * Returns the number of tracked paths.
 */
export function initCandidateRepo(dest: string, commitSha: string, root: string): number {
  const listing = git(root, ["ls-tree", "-r", "-z", "--name-only", commitSha])
  if (listing.status !== 0) fail1(`git ls-tree failed for ${commitSha}: ${listing.stderr.trim()}`)
  const expected = listing.stdout.split("\0").filter((p) => p !== "").sort()
  const expectedTree = gitStdout(root, ["rev-parse", `${commitSha}^{tree}`])
  if (!expectedTree) fail1(`cannot resolve the committed tree of ${commitSha}`)
  const sourceObjects = gitStdout(root, ["rev-parse", "--git-path", "objects"])
  if (!sourceObjects) fail1(`cannot resolve the object store of ${root}`)

  if (git(dest, ["init", "-q"]).status !== 0) {
    fail1(`git init failed in the materialized tree: ${dest}`)
  }
  writeFileSync(
    join(dest, ".git", "objects", "info", "alternates"),
    `${resolve(root, sourceObjects)}\n`
  )
  const rootCommit = git(dest, [
    ...CANDIDATE_REPO_IDENTITY,
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "release-gate candidate root (synthetic; candidate tests read HEAD^)",
  ])
  if (rootCommit.status !== 0) {
    fail1(`git commit of the synthetic root failed in the materialized tree: ${rootCommit.stderr.trim()}`)
  }
  if (git(dest, ["read-tree", expectedTree]).status !== 0) {
    fail1(`git read-tree failed in the materialized tree: ${dest}`)
  }
  const staged = git(dest, ["ls-files", "-z"])
  if (staged.status !== 0) {
    fail1(`git ls-files failed in the materialized tree: ${staged.stderr.trim()}`)
  }
  const tracked = staged.stdout.split("\0").filter((p) => p !== "").sort()
  if (tracked.length !== expected.length || tracked.some((p, i) => p !== expected[i])) {
    const unexpected = tracked.filter((p) => !expected.includes(p)).slice(0, 5)
    const missing = expected.filter((p) => !tracked.includes(p)).slice(0, 5)
    fail1(
      `materialized tree tracks ${tracked.length} paths but candidate ${commitSha} commits ${expected.length}` +
        (unexpected.length > 0 ? `; unexpected: ${unexpected.join(", ")}` : "") +
        (missing.length > 0 ? `; missing: ${missing.join(", ")}` : "")
    )
  }
  // The index is the archive's tree, so it cannot itself carry extra bytes;
  // this walk is what proves the tree on disk holds nothing else (ignored
  // build output included) before any install runs.
  const extra = git(dest, ["ls-files", "-o", "--directory", "-z"])
  if (extra.status !== 0) {
    fail1(`git ls-files -o failed in the materialized tree: ${extra.stderr.trim()}`)
  }
  const untracked = extra.stdout.split("\0").filter((p) => p !== "")
  if (untracked.length > 0) {
    fail1(
      `materialized tree holds ${untracked.length} paths outside candidate ${commitSha}: ` +
        untracked.slice(0, 5).join(", ")
    )
  }

  const commit = git(dest, [
    ...CANDIDATE_REPO_IDENTITY,
    "commit",
    "-q",
    "-m",
    `release-gate candidate ${commitSha}`,
  ])
  if (commit.status !== 0) {
    fail1(`git commit failed in the materialized tree: ${commit.stderr.trim()}`)
  }
  const writtenTree = gitStdout(dest, ["rev-parse", "HEAD^{tree}"])
  if (writtenTree !== expectedTree) {
    fail1(
      `candidate commit tree ${writtenTree ?? "<unresolvable>"} does not equal archive tree ${expectedTree}`
    )
  }
  return tracked.length
}

// ---------------------------------------------------------------------------
// Evidence binding — a `pass` must explicitly name this candidate SHA
// ---------------------------------------------------------------------------

function bindEvidence(doc: Evidence | undefined, sha: string): Evidence {
  if (!doc) return { state: "pending" }
  const bound = doc.candidate_sha?.toLowerCase() === sha.toLowerCase()
  const state: Evidence["state"] = !bound
    ? "pending"
    : doc.state === "pass"
      ? doc.evidence && doc.evidence.length > 0
        ? "pass"
        : "pending"
      : doc.state
  const out: Evidence = { state }
  if (doc.candidate_sha !== undefined) out.candidate_sha = doc.candidate_sha
  if (doc.host !== undefined) out.host = doc.host
  if (doc.evidence !== undefined) out.evidence = doc.evidence
  return out
}

function readEvidenceFile(path: string | undefined): Evidence | undefined {
  if (!path || !existsSync(path)) return undefined
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (err) {
    fail2(`evidence file ${path} is not valid JSON: ${err}`)
  }
  const parsed = evidenceSchema.safeParse(raw)
  if (!parsed.success) {
    fail2(`evidence file ${path} failed schema validation: ${parsed.error.message}`)
  }
  return parsed.data
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

function collectModuleEntries(
  pkg: Pick<PackageJson, "bin" | "main" | "exports">
): { bins: string[]; modules: string[] } {
  const bins: string[] = []
  if (typeof pkg.bin === "string") bins.push(pkg.bin)
  else if (pkg.bin) bins.push(...Object.values(pkg.bin))
  const modules = new Set<string>()
  if (pkg.main) modules.add(pkg.main)
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (/\.(?:ts|tsx|mjs|cjs|js)$/.test(v)) modules.add(v)
      return
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const inner of Object.values(v)) walk(inner)
    }
  }
  walk(pkg.exports)
  return { bins, modules: [...modules] }
}

export const CANONICAL_RUNTIME_FILES = [
  "index.ts",
  "native-delegate-provider.mjs",
  "tui.tsx",
  "dist",
  "bin",
  "src",
  "README.md",
  "LICENSE",
  "SECURITY.md",
  "CHANGELOG.md",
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
] as const

export const FORBIDDEN_PACKED_PATH_RE =
  /^(?:node_modules|test|scripts|\.github|\.planning|\.audit|\.agents|\.devin|\.claude|\.opencode|\.kiro|\.obsidian|\.codex|\.cursor|\.copilot|\.windsurf|\.qoder|\.zcode|\.roo|\.trae|\.augment|\.bob|\.crush|\.iflow|verify-journeys|prototypes|legacy|docs\/(?:acp|agents|antigravity|freebuff|owner-notes|teach-me|vi))(?:\/|$)|^skills(?:$|\/(?!hmoc-steward-acp-onboarding\/SKILL\.md$))|(?:^|\/)(?:AGENTS|GLOSSARY)\.md$|(?:^|\/)\.DS_Store$|\.log$|^(?:CLAUDE\.md|CODING_STANDARDS\.md|STATE\.md|STRUCTURE\.md|SPEC\.md|opencode\.jsonc?|skills-lock\.json|CONTRIBUTING\.md|PROJECT\.md|ROADMAP\.md|GLOSSARY-MAP\.md|\.gitignore|\.publicignore|bun\.lock|bunfig\.toml|tsconfig\.json)$|^docs\/hosted-cli\.md$/

// A quarantined surface must not ship at all: `legacy/` is a directory, and the
// named setup, doctor, Settings, custom-delegation and policy modules must not
// reappear at their retired active paths. A stale build or widened `files` list
// cannot use either route to revive ACP-V2-01B quarantine.
const QUARANTINED_ACTIVE_PATH_RE =
  /^(?:legacy|src\/settings-(?:page\.tsx|contract\.ts|rpc\.ts)|src\/delegation\/(?:hivemind-doctor|setup-(?:steps|probe|tool-registration)|settings-(?:doc|setup)|harness-install|delegate-(?:tool|config|selector)|child-inventory|admission-ledger|native-consent|native-creation-slot|permission-envelope)\.(?:ts|mjs|d\.mts)|src\/(?:creation-slots|retired-policy|wire-dialect-freebuff)\.ts|src\/permission-envelope\.(?:ts|mjs|d\.mts))(?:\/|$)/

function listExtractedRelativeFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), rel)
      else out.push(rel)
    }
  }
  if (existsSync(root)) walk(root, "")
  return out.sort()
}

function isAllowedRuntimeFile(relPath: string, allowedList: readonly string[]): boolean {
  if (relPath === "package.json") return true
  if (FORBIDDEN_PACKED_PATH_RE.test(relPath)) return false
  for (const raw of allowedList) {
    const clean = raw.replace(/^\.\//, "").replace(/\/+$/, "")
    if (clean === "") continue
    if (relPath === clean || relPath.startsWith(`${clean}/`)) return true
  }
  return false
}

// `files` negations are the candidate's own payload boundary: npm removes
// those paths from the tarball, so a packed artifact carrying one has
// escaped its declaration (REQ-HM-18 quarantine uses this shape).
export function matchesDeclaredExclusion(relPath: string, exclusion: string): boolean {
  if (exclusion.startsWith("**/")) {
    const base = exclusion.slice(3)
    if (base.length === 0 || base.includes("/") || /[*?]/.test(base)) return false
    return relPath === base || relPath.endsWith(`/${base}`)
  }
  return relPath === exclusion || relPath.startsWith(`${exclusion}/`)
}

function declaredExclusions(files: readonly string[] | undefined): string[] {
  return (files ?? [])
    .filter((entry) => entry.startsWith("!"))
    .map((entry) => entry.slice(1).replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((entry) => entry.length > 0)
}

function declaredExcludedPresent(extracted: readonly string[], exclusions: readonly string[]): string[] {
  return extracted.filter((rel) => exclusions.some((entry) => matchesDeclaredExclusion(rel, entry)))
}

export interface PackedPayloadCheckOptions {
  readonly installDeps?: (pkgDir: string) => { readonly ok: boolean; readonly stderr?: string }
  readonly tarballPath?: string
}

export const ENV_PROVISION_REMEDIATION = "bun install --frozen-lockfile"

/**
 * Outcome classes for the packed-artifact check. An unresolved runtime
 * dependency is an ENVIRONMENT defect: the artifact bytes were never probed,
 * so no payload or product conclusion is available. It must never be read as
 * a product baseline failure.
 */
export type PackedPayloadVerdict =
  | { readonly outcome: "pass" }
  | { readonly outcome: "payload-failure" }
  | {
      readonly outcome: "environment-defect"
      readonly environment: {
        readonly missingPackage: string
        readonly remediation: string
        readonly probeDir: string
      }
    }

export interface PackedPayloadCheckResult {
  readonly ok: boolean
  readonly diagnostics: string[]
  readonly verdict: PackedPayloadVerdict
}

const MISSING_PACKAGE_RE =
  /(?:Cannot find (?:package|module)|ERR_MODULE_NOT_FOUND)[^'"\n]*?['"]([^'"\n]+)['"]/

function missingPackageFromProbeOutput(output: string): string | null {
  const match = MISSING_PACKAGE_RE.exec(output)
  const name = match?.[1]
  if (!name) return null
  return name.startsWith("/") || name.startsWith(".") ? null : name
}

function packageRootName(specifier: string): string {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : (specifier.split("/")[0] ?? specifier)
}

function isDevOnlyPackage(specifier: string, pkg: PackageJson): boolean {
  const root = packageRootName(specifier)
  return Boolean(pkg.devDependencies?.[root]) && !pkg.dependencies?.[root] && !pkg.peerDependencies?.[root]
}

function environmentDiagnostic(missingPackage: string, probeDir: string): string {
  return `release-gate: env-missing: ${missingPackage} is not resolvable from the packed-artifact probe directory ${probeDir} — this is an environment defect, not a payload or product failure; provision the checkout with \`${ENV_PROVISION_REMEDIATION}\``
}

function payloadFailure(diagnostics: string[]): PackedPayloadCheckResult {
  return { ok: false, diagnostics, verdict: { outcome: "payload-failure" } }
}

function environmentDefect(
  missingPackage: string,
  probeDir: string,
  diagnostics: string[]
): PackedPayloadCheckResult {
  diagnostics.push(environmentDiagnostic(missingPackage, probeDir))
  return {
    ok: false,
    diagnostics,
    verdict: {
      outcome: "environment-defect",
      environment: { missingPackage, remediation: ENV_PROVISION_REMEDIATION, probeDir },
    },
  }
}

/**
 * Resolve every declared runtime (`dependencies`) module from the probe
 * execution directory before any probe runs. Dev-only modules are covered by
 * the probe-failure environment classification instead, because `bun install`
 * legitimately leaves uninstalled platform dev entries in some checkouts.
 */
function firstUnresolvableDependency(pkgDir: string, pkg: PackageJson): string | null {
  const declared = Object.keys(pkg.dependencies ?? {}).sort()
  for (const dependency of declared) {
    try {
      Bun.resolveSync(dependency, pkgDir)
    } catch {
      return dependency
    }
  }
  return null
}

/**
 * The packed plugin's own registration proof, executed against the extracted
 * artifact. Every host surface that could carry a retired setup/doctor surface,
 * a custom delegation tool, a Settings RPC contract or a custom TUI page is
 * instrumented: the server probe records provider, agent, hook, tool, command,
 * skill and rpc registrations, and the TUI probe records page, slot, panel and
 * keymap-layer contributions. The native product registers exactly five
 * providers, five agents, host hooks, and the allowlisted provider RPC/TUI
 * command surface, and nothing else.
 *
 * `HMOC_STEWARD_STARTUP_DISCOVERY=0` keeps the probe off vendor processes: it
 * proves what setup registers, not what a live ACP peer would answer.
 */
const PACKED_NATIVE_PROBE_SCRIPT = `
process.env.HMOC_STEWARD_STARTUP_DISCOVERY = "0";
const mod = await import("./index.ts");
const plugin = mod.default ?? (typeof mod.createDevinPlugin === "function" ? mod.createDevinPlugin() : undefined);
if (!plugin || typeof plugin.setup !== "function") {
  console.error("packed plugin entry does not export a valid Plugin with setup(ctx)");
  process.exit(1);
}
const registration = { dispose: async () => {} };
const providers = [];
const agents = [];
const hooks = [];
const tools = [];
const commands = [];
const skills = [];
const rpc = [];
const dispose = await plugin.setup({
  app: { name: "opencode", version: "2.4.6" },
  location: { directory: process.cwd() },
  options: {},
  storage: {
    get: async () => undefined,
    set: async () => {},
    remove: async () => {},
    scan: async () => ({ entries: [] }),
  },
  tool: {
    transform: async (fn) => (
      fn({
        add: (tool) => tools.push(tool.name),
        get: () => undefined,
        update: () => {},
        remove: () => {},
        list: () => [],
        namespace: () => {},
      }),
      registration
    ),
    hook: async (name) => { hooks.push("tool:" + name); return registration; },
    list: async () => [],
  },
  skill: {
    transform: async (fn) => (
      fn({ add: (skill) => skills.push(skill.id), get: () => undefined, update: () => {}, remove: () => {}, list: () => [] }),
      registration
    ),
  },
  command: {
    transform: async (fn) => (fn({ add: (command) => commands.push(command.name) }), registration),
  },
  provider: {
    transform: async (fn) => (
      fn({
        get: () => undefined,
        add: ({ info }) => providers.push(info.id),
        update: () => {},
        models: { set: () => {} },
      }),
      registration
    ),
    reload: async () => {},
    get: async () => ({ data: undefined }),
  },
  model: { list: async () => ({ data: [] }) },
  agent: {
    transform: async (fn) => (fn({ get: () => undefined, update: (id) => agents.push(id) }), registration),
    get: async () => ({ data: undefined }),
    list: async () => ({ data: [] }),
  },
  aisdk: { hook: async (name) => { hooks.push("aisdk:" + name); return registration; } },
  rpc: {
    register: (definition) => {
      rpc.push(definition.id);
      return { ...registration, events: { emit: async () => {} } };
    },
  },
  permission: { assert: async () => {}, reply: async () => {}, hook: async () => registration },
  session: {
    hook: async (name) => { hooks.push("session:" + name); return registration; },
    create: async () => ({ id: "ses_probe" }),
    get: async () => { throw new Error("session not found"); },
    prompt: async () => {},
    context: async () => [],
  },
  event: {
    subscribe: ({ signal }) => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
        }),
      }),
    }),
  },
});
const tui = { pages: [], slots: 0, panels: 0, layers: 0, layerCommands: [] };
let tuiFailure;
try {
  const tuiMod = await import("./dist/tui.js");
  const tuiPlugin = tuiMod.default;
  if (!tuiPlugin || typeof tuiPlugin.setup !== "function") {
    throw new Error("packed TUI entry does not export a valid Plugin with setup(context)");
  }
  const cleanup = await tuiPlugin.setup({
    options: {},
    location: { directory: process.cwd() },
    app: { version: "2.4.6", channel: "test" },
    renderer: {},
    client: {},
    data: {},
    attention: { notify: async () => ({ ok: false, notification: false, sound: false }) },
    theme: {},
    themeMode: "dark",
    markdown: { registerCodeBlockRenderer: () => () => {} },
    keymap: {
      layer: (factory) => {
        tui.layers += 1;
        if (typeof factory === "function") {
          const layer = factory();
          for (const cmd of layer?.commands ?? []) {
            if (typeof cmd?.id === "string") tui.layerCommands.push(cmd.id);
          }
        }
      },
    },
    storage: { store: () => [{}, async () => {}], memory: () => [{}, () => {}] },
    ui: {
      dialog: {},
      toast: { show: () => {} },
      format: { path: (value) => value },
      router: {
        register: (page) => { tui.pages.push(page.name); return () => {}; },
        navigate: () => {},
        current: () => ({ type: "home" }),
      },
      panel: {
        open: () => { tui.panels += 1; return true; },
        close: () => {},
        current: () => undefined,
      },
      tabs: { enabled: () => false, list: () => [], open: () => false, focus: () => false, move: () => false, close: () => false },
      model: { current: () => undefined, variant: { list: () => [], set: () => false } },
      slot: () => { tui.slots += 1; return () => {}; },
    },
  });
  if (typeof cleanup === "function") await cleanup();
} catch (error) {
  tuiFailure = error instanceof Error ? error.message : String(error);
}
try {
  if (tuiFailure !== undefined) {
    console.error("packed TUI setup probe failed: " + tuiFailure);
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ providers, agents, hooks, tools, commands, skills, rpc, tui }));
  }
} finally {
  if (typeof dispose === "function") await dispose();
}
`

const packedNativeProbeSchema = z.object({
  providers: z.array(z.string()),
  agents: z.array(z.string()),
  hooks: z.array(z.string()),
  tools: z.array(z.string()),
  commands: z.array(z.string()),
  skills: z.array(z.string()),
  rpc: z.array(z.string()),
  tui: z.object({
    pages: z.array(z.string()),
    slots: z.number(),
    panels: z.number(),
    layers: z.number(),
    layerCommands: z.array(z.string()).default([]),
  }),
})

const NATIVE_PROVIDERS = "antigravity,claude-acp,cursor,devin,github-copilot-acp"
const NATIVE_AGENTS = "antigravity-delegate,claude-acp-delegate,cursor-delegate,devin-delegate,github-copilot-delegate"
const NATIVE_HOOKS = ["aisdk:language", "session:model.request", "session:context"] as const

const TAR_BLOCK_BYTES = 512
const TAR_USTAR_MAGIC = Buffer.from("ustar\0", "ascii")

interface TarEntryMode {
  mode: number
  type: string
}

function readTarString(block: Buffer, start: number, length: number): string {
  const raw = block.subarray(start, start + length)
  const nul = raw.indexOf(0)
  return raw.subarray(0, nul === -1 ? raw.length : nul).toString("utf8")
}

function readTarOctal(block: Buffer, start: number, length: number): number {
  const text = readTarString(block, start, length).trim()
  return text === "" ? 0 : Number.parseInt(text, 8)
}

function tarPaddedSize(size: number): number {
  return Math.ceil(size / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES
}

function isPosixUstar(header: Buffer): boolean {
  return header.subarray(257, 263).equals(TAR_USTAR_MAGIC)
}

function parsePaxRecords(payload: Buffer): Map<string, string> {
  const records = new Map<string, string>()
  let offset = 0
  while (offset < payload.length) {
    if (payload[offset] === 0) break
    const space = payload.indexOf(0x20, offset)
    if (space <= offset) {
      throw new Error(`malformed PAX record at byte ${offset}: missing length separator`)
    }
    const lengthText = payload.subarray(offset, space).toString("ascii")
    if (!/^[0-9]+$/.test(lengthText)) {
      throw new Error(`malformed PAX record at byte ${offset}: invalid length '${lengthText}'`)
    }
    const length = Number(lengthText)
    const prefixLength = space - offset + 1
    if (
      !Number.isSafeInteger(length) ||
      length <= prefixLength + 1 ||
      offset + length > payload.length
    ) {
      throw new Error(
        `malformed PAX record at byte ${offset}: length ${lengthText} exceeds payload ${payload.length}`
      )
    }
    const record = payload.subarray(offset, offset + length)
    if (record[record.length - 1] !== 0x0a) {
      throw new Error(`malformed PAX record at byte ${offset}: missing trailing newline`)
    }
    const body = record.subarray(prefixLength, record.length - 1).toString("utf8")
    const equals = body.indexOf("=")
    if (equals <= 0) {
      throw new Error(`malformed PAX record at byte ${offset}: missing key=value`)
    }
    records.set(body.slice(0, equals), body.slice(equals + 1))
    offset += length
  }
  return records
}

function normalizeTarEntryPath(raw: string): string {
  const safe: string[] = []
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") throw new Error(`unsafe tar path contains '..': ${raw}`)
    safe.push(part)
  }
  if (safe.length === 0) throw new Error(`unsafe empty tar path: ${raw}`)
  return safe.join("/")
}

function readTarEntries(tarballPath: string): Map<string, TarEntryMode> {
  const bytes = gunzipSync(readFileSync(tarballPath))
  const entries = new Map<string, TarEntryMode>()
  let offset = 0
  let longName: string | undefined
  let paxPath: string | undefined
  let paxSize: number | undefined
  while (offset + TAR_BLOCK_BYTES <= bytes.length) {
    const header = bytes.subarray(offset, offset + TAR_BLOCK_BYTES)
    if (header.every((byte) => byte === 0)) break
    const headerName = readTarString(header, 0, 100)
    const headerSize = readTarOctal(header, 124, 12)
    const mode = readTarOctal(header, 100, 8)
    if (!Number.isSafeInteger(headerSize) || headerSize < 0) {
      throw new Error(`unreadable tar size for member ${headerName}`)
    }
    if (!Number.isFinite(mode)) {
      throw new Error(`unreadable tar mode for member ${headerName}`)
    }
    const type = String.fromCharCode(header[156] ?? 0)
    if (offset + TAR_BLOCK_BYTES + headerSize > bytes.length) {
      throw new Error(`truncated tar member ${headerName}`)
    }
    const payload = bytes.subarray(offset + TAR_BLOCK_BYTES, offset + TAR_BLOCK_BYTES + headerSize)

    if (type === "x") {
      const records = parsePaxRecords(payload)
      const nextPath = records.get("path")
      if (nextPath !== undefined) paxPath = nextPath
      const nextSize = records.get("size")
      if (nextSize !== undefined) {
        const parsedSize = Number(nextSize)
        if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) {
          throw new Error(`unreadable PAX size '${nextSize}'`)
        }
        paxSize = parsedSize
      }
      offset += TAR_BLOCK_BYTES + tarPaddedSize(headerSize)
      continue
    }
    if (type === "g") {
      throw new Error("unsupported global PAX header; refusing ambiguous archive metadata")
    }
    if (type === "K") {
      offset += TAR_BLOCK_BYTES + tarPaddedSize(headerSize)
      continue
    }
    if (type === "L") {
      longName = payload.toString("utf8").replace(/\0[\s\S]*$/, "")
      offset += TAR_BLOCK_BYTES + tarPaddedSize(headerSize)
      continue
    }

    const effectiveSize = paxSize ?? headerSize
    if (offset + TAR_BLOCK_BYTES + effectiveSize > bytes.length) {
      throw new Error(`truncated tar member ${headerName}`)
    }
    const prefix = isPosixUstar(header) ? readTarString(header, 345, 155) : ""
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${headerName}` : headerName)
    entries.set(normalizeTarEntryPath(name), { mode, type })
    offset += TAR_BLOCK_BYTES + tarPaddedSize(effectiveSize)
    longName = undefined
    paxPath = undefined
    paxSize = undefined
  }
  return entries
}

function tarEntryKind(type: string): "regular file" | "symlink" | "hard link" | "directory" | "other entry" {
  if (type === "\0" || type === "0" || type === "7") return "regular file"
  if (type === "2") return "symlink"
  if (type === "1") return "hard link"
  if (type === "5") return "directory"
  return "other entry"
}

/**
 * POSIX release packaging hygiene, not an npm bin-link guarantee: npm creates
 * bin links itself, but a tarball whose declared bin lacks an executable bit
 * extracts non-executable for POSIX consumers. The tar header is authoritative
 * because extraction may apply a umask and Windows has no POSIX mode to
 * inspect; the archived mode bytes are platform independent. Any owner, group
 * or other exec bit passes. Symlinks and hard links are rejected as
 * non-regular entries rather than judged by their placeholder mode.
 *
 * Supported archive layouts: POSIX ustar names/prefixes, PAX `x` path/size
 * records, and GNU `L` long names. Global PAX headers are rejected instead of
 * applied silently; GNU `K` link metadata is skipped because link bins fail.
 */
export function verifyPackedTarballBinModes(
  tarballPath: string,
  expectedPkg: Pick<PackageJson, "bin">
): string[] {
  const { bins } = collectModuleEntries(expectedPkg)
  if (bins.length === 0) return []
  let entries: Map<string, TarEntryMode>
  try {
    entries = readTarEntries(tarballPath)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return [`release-gate: cannot read packed tarball ${basename(tarballPath)} for bin mode checks: ${reason}`]
  }
  const diagnostics: string[] = []
  for (const rel of bins) {
    const clean = rel.replace(/^\.\//, "")
    const entry = entries.get(`package/${clean}`)
    if (!entry) {
      diagnostics.push(`release-gate: packed tarball is missing declared bin entry ${rel}`)
      continue
    }
    const kind = tarEntryKind(entry.type)
    if (kind !== "regular file") {
      diagnostics.push(`release-gate: packed tarball bin entry ${rel} is a ${kind}, not a regular file`)
      continue
    }
    if ((entry.mode & 0o111) === 0) {
      diagnostics.push(
        `release-gate: packed tarball bin entry ${rel} is mode 0o${entry.mode.toString(8)}; executable bit required (e.g. 0o755)`
      )
    }
  }
  return diagnostics
}

/**
 * Validate an extracted `npm pack` artifact (`<extractDir>/package`):
 * 1. Package identity (`name`, `version`) matches expected manifest.
 * 2. Every packed file is inside the canonical runtime-only boundary (refuses
 *    tests, workflows, dev/release scripts, private planning/agent files,
 *    `legacy/`, and the setup/doctor/Settings/custom-delegation/policy modules
 *    quarantined under `legacy/`).
 * 3. Fresh dependency install inside `<extractDir>/package` succeeds.
 * 4. Every declared `bin` entry prints exact `package.version` on `--version`.
 * 5. Every declared module entry imports cleanly under Bun (using `@opentui/solid/preload`
 *    when `.tsx` entries are imported and `@opentui/solid` is installed).
 * 6. The packed plugin registers exactly five providers, five agents, and the
 *    native language/session hooks, with no custom tool, command, skill,
 *    unallowlisted RPC contract, or custom TUI page.
 */
export function verifyPackedArtifactPayload(
  extractDir: string,
  expectedPkg: Pick<PackageJson, "name" | "version" | "files">,
  opts?: PackedPayloadCheckOptions
): PackedPayloadCheckResult {
  const diagnostics: string[] = []
  const pkgDir = join(extractDir, "package")
  const packedPkgPath = join(pkgDir, "package.json")
  let packedPkg: PackageJson | null = null
  if (existsSync(packedPkgPath)) {
    try {
      const parsed = packageJsonSchema.safeParse(JSON.parse(readFileSync(packedPkgPath, "utf8")))
      packedPkg = parsed.success ? parsed.data : null
    } catch {
      packedPkg = null
    }
  }
  if (!packedPkg || packedPkg.name !== expectedPkg.name || packedPkg.version !== expectedPkg.version) {
    diagnostics.push("release-gate: packed package identity does not match manifest")
    return payloadFailure(diagnostics)
  }

  // Validate extracted file list BEFORE running `bun install` so we inspect the
  // exact unpacked tarball tree without `node_modules` or lockfile mutations.
  const extractedFiles = listExtractedRelativeFiles(pkgDir)
  const exclusions = [
    ...new Set([...declaredExclusions(expectedPkg.files), ...declaredExclusions(packedPkg.files)]),
  ]
  const excludedFiles = declaredExcludedPresent(extractedFiles, exclusions)
  if (excludedFiles.length > 0) {
    diagnostics.push(
      `release-gate: packed artifact carries files its declared "files" exclusions forbid: ${excludedFiles.join(", ")}`
    )
    return payloadFailure(diagnostics)
  }
  const quarantinedFiles = extractedFiles.filter((rel) => QUARANTINED_ACTIVE_PATH_RE.test(rel))
  if (quarantinedFiles.length > 0) {
    diagnostics.push(
      `release-gate: packed artifact carries quarantined surfaces that ACP-V2-01B moved under legacy/: ${quarantinedFiles.join(", ")}`
    )
    return payloadFailure(diagnostics)
  }
  const isRealProductPayload =
    packedPkg.name === "hmoc-steward-acp" &&
    existsSync(join(pkgDir, "src", "delegation", "native-registration.ts"))
  const declaredFiles = isRealProductPayload
    ? CANONICAL_RUNTIME_FILES
    : expectedPkg.files && expectedPkg.files.length > 0
      ? expectedPkg.files
      : packedPkg.files && packedPkg.files.length > 0
        ? packedPkg.files
        : CANONICAL_RUNTIME_FILES
  const effectiveAllowed = declaredFiles.filter((entry) => {
    const clean = entry.replace(/^\.\//, "").replace(/\/+$/, "")
    return !FORBIDDEN_PACKED_PATH_RE.test(clean)
  })
  const disallowedFiles = extractedFiles.filter((rel) => !isAllowedRuntimeFile(rel, effectiveAllowed))
  if (disallowedFiles.length > 0) {
    diagnostics.push(
      `release-gate: packed artifact contains non-runtime or disallowed files: ${disallowedFiles.join(", ")}`
    )
    return payloadFailure(diagnostics)
  }

  // Executable-bit inspection is a pure artifact check: it must not be masked
  // by a dependency or probe environment defect.
  if (opts?.tarballPath) {
    const modeDiagnostics = verifyPackedTarballBinModes(opts.tarballPath, packedPkg)
    if (modeDiagnostics.length > 0) {
      diagnostics.push(...modeDiagnostics)
      return payloadFailure(diagnostics)
    }
  }

  const installOutcome = opts?.installDeps
    ? opts.installDeps(pkgDir)
    : (() => {
        const res = runCmd("bun", ["install", "--production"], pkgDir, undefined, CMD_TIMEOUT_LONG_MS)
        return { ok: res.status === 0, stderr: res.stderr }
      })()
  if (!installOutcome.ok) {
    const installStderr = (installOutcome.stderr ?? "").trim()
    const missingOnInstall = missingPackageFromProbeOutput(installStderr)
    if (missingOnInstall) {
      return environmentDefect(missingOnInstall, pkgDir, diagnostics)
    }
    diagnostics.push(`release-gate: dependency install inside artifact failed: ${installStderr}`)
    return payloadFailure(diagnostics)
  }

  // Environment precondition (REL-13): an artifact probe is only meaningful
  // when its declared runtime dependencies resolve from the probe directory.
  // A dependency-less checkout must yield an environment verdict here, never a
  // payload failure and never a pass with skipped probes.
  const unresolvedDependency = firstUnresolvableDependency(pkgDir, packedPkg)
  if (unresolvedDependency) {
    return environmentDefect(unresolvedDependency, pkgDir, diagnostics)
  }

  const { bins, modules } = collectModuleEntries(packedPkg)
  let smoke = bins.length > 0 || modules.length > 0

  for (const rel of bins) {
    const binPath = join(pkgDir, rel)
    if (!existsSync(binPath)) {
      diagnostics.push(`release-gate: bin entry ${rel} missing from packed artifact`)
      smoke = false
      continue
    }
    const v = runCmd("node", [binPath, "--version"], pkgDir, undefined, CMD_TIMEOUT_PROBE_MS)
    if (v.status !== 0 || v.stdout.trim() !== packedPkg.version) {
      const missingOnProbe = missingPackageFromProbeOutput(v.stderr || v.stdout)
      if (missingOnProbe && !isDevOnlyPackage(missingOnProbe, packedPkg)) {
        return environmentDefect(missingOnProbe, pkgDir, diagnostics)
      }
      diagnostics.push(
        `release-gate: bin ${rel} --version failed or printed '${v.stdout.trim()}' (expected exactly ${packedPkg.version})${v.stderr.trim() ? `: ${v.stderr.trim()}` : ""}`
      )
      smoke = false
    }
  }

  const hasSolidPreload = existsSync(join(pkgDir, "node_modules", "@opentui", "solid"))
  if (isRealProductPayload && !existsSync(join(pkgDir, "native-delegate-provider.mjs"))) {
    diagnostics.push("release-gate: packed runtime is missing native-delegate-provider.mjs")
    smoke = false
  }

  for (const rel of modules) {
    const entry = join(pkgDir, rel)
    if (!existsSync(entry)) {
      diagnostics.push(`release-gate: module entry ${rel} missing from packed artifact`)
      smoke = false
      continue
    }
    const bunArgs =
      rel.endsWith("gui-experimental.cjs")
        ? [
            "--no-env-file",
            "-e",
            `import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
globalThis.document = { createElement: () => ({ style: {} }), createTextNode: () => ({}), importNode: () => ({}), addEventListener: () => {} };
globalThis.window = { document: globalThis.document };
const solidPkg = dirname(Bun.resolveSync("solid-js/package.json", process.cwd()));
const mods = {
  "@opencode/plugin/gui": await import("@opencode/plugin/gui"),
  "@opencode/schema/rpc": await import("@opencode/schema/rpc"),
  "solid-js": await import("solid-js"),
  "solid-js/web": await import(join(solidPkg, "web/dist/web.js")),
};
const src = readFileSync(${JSON.stringify(entry)}, "utf8");
const mod = { exports: {} };
const probeDir = mkdtempSync(join(tmpdir(), "hmoc-gui-probe-"));
try {
  const wrapperPath = join(probeDir, "load-gui.cjs");
  writeFileSync(wrapperPath, "module.exports = function(require, module, exports) {\\n" + src + "\\n};\\n", "utf8");
  const load = createRequire(wrapperPath)(wrapperPath);
  load(
    (name) => {
      if (!(name in mods)) throw new Error("disallowed GUI bundle require: " + name);
      return mods[name];
    },
    mod,
    mod.exports
  );
} finally {
  rmSync(probeDir, { recursive: true, force: true });
}
if (!mod.exports.default || typeof mod.exports.default.setup !== "function") {
  throw new Error("GUI bundle did not export default Plugin.define({ setup })");
}
const added = [];
mod.exports.default.setup({ add: (reg, item) => { added.push({ reg: reg?.id, id: item?.id }); return () => {}; } });
if (!added.some((item) => item.reg === "settings-page" && item.id === "steward-acp-harnesses")) {
  throw new Error("GUI bundle did not register SettingsPage steward-acp-harnesses");
}`,
          ]
        : rel.endsWith(".tsx") && hasSolidPreload
          ? ["--no-env-file", "--preload", "@opentui/solid/preload", "-e", `await import(${JSON.stringify(entry)})`]
          : ["--no-env-file", "-e", `await import(${JSON.stringify(entry)})`]
    const imp = runCmd("bun", bunArgs, pkgDir, undefined, CMD_TIMEOUT_PROBE_MS)
    if (imp.status !== 0) {
      const missingOnProbe = missingPackageFromProbeOutput(imp.stderr || imp.stdout)
      if (missingOnProbe && !isDevOnlyPackage(missingOnProbe, packedPkg)) {
        return environmentDefect(missingOnProbe, pkgDir, diagnostics)
      }
      diagnostics.push(`release-gate: import of ${rel} failed: ${imp.stderr.trim()}`)
      smoke = false
    }
  }

  if (isRealProductPayload) {
    const probeRes = runCmd(
      "bun",
      ["--no-env-file", "-e", PACKED_NATIVE_PROBE_SCRIPT],
      pkgDir,
      undefined,
      CMD_TIMEOUT_PROBE_MS
    )
    if (probeRes.status !== 0) {
      const probeText = (probeRes.stderr || probeRes.stdout).trim()
      const missingOnProbe = missingPackageFromProbeOutput(probeText)
      if (missingOnProbe && !isDevOnlyPackage(missingOnProbe, packedPkg)) {
        return environmentDefect(missingOnProbe, pkgDir, diagnostics)
      }
      diagnostics.push(`release-gate: packed native plugin setup probe failed: ${probeText}`)
      smoke = false
    } else {
      let parsedProbe: z.infer<typeof packedNativeProbeSchema> | undefined
      try {
        const lastLine = probeRes.stdout.trim().split("\n").pop() ?? ""
        const parsed = packedNativeProbeSchema.safeParse(JSON.parse(lastLine))
        if (parsed.success) parsedProbe = parsed.data
        else diagnostics.push(`release-gate: invalid packed native probe output: ${parsed.error.message}`)
      } catch (error) {
        diagnostics.push(`release-gate: could not parse packed native probe output: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (parsedProbe === undefined) {
        smoke = false
      } else {
        const providers = [...parsedProbe.providers].sort()
        if (providers.join(",") !== NATIVE_PROVIDERS) {
          diagnostics.push(
            `release-gate: packed plugin registered providers [${providers.join(", ")}]; expected exactly ${NATIVE_PROVIDERS}`
          )
          smoke = false
        }
        const agents = [...parsedProbe.agents].sort()
        if (agents.join(",") !== NATIVE_AGENTS) {
          diagnostics.push(
            `release-gate: packed plugin registered agents [${agents.join(", ")}]; expected exactly the five active native delegate agents (${NATIVE_AGENTS})`
          )
          smoke = false
        }
        const missingHooks = NATIVE_HOOKS.filter((hook) => !parsedProbe.hooks.includes(hook))
        if (missingHooks.length > 0) {
          diagnostics.push(
            `release-gate: packed plugin registered no ${missingHooks.join(", ")} hook; native language and session hooks are required`
          )
          smoke = false
        }
        const ALLOWED_PACKED_RPCS = new Set(["hmoc-steward.providers"])
        const customSurfaces = [
          ...parsedProbe.tools.map((name) => `tool ${name}`),
          ...parsedProbe.commands.map((name) => `command ${name}`),
          ...parsedProbe.skills.map((name) => `skill ${name}`),
          ...parsedProbe.rpc.filter((id) => !ALLOWED_PACKED_RPCS.has(id)).map((id) => `rpc ${id}`),
        ]
        if (customSurfaces.length > 0) {
          diagnostics.push(
            `release-gate: packed plugin registered custom surfaces: ${customSurfaces.join(", ")}; setup must register no custom tool, command, skill, or unallowlisted RPC`
          )
          smoke = false
        }
        const tui = parsedProbe.tui
        const ALLOWED_TUI_COMMANDS = new Set(["steward.acp.harnesses"])
        const unexpectedTuiCommands = tui.layerCommands.filter((id) => !ALLOWED_TUI_COMMANDS.has(id))
        if (tui.pages.length > 0 || tui.slots > 0 || tui.panels > 0 || tui.layers > 1 || unexpectedTuiCommands.length > 0) {
          diagnostics.push(
            `release-gate: packed TUI entry contributed a custom page or UI surface: pages [${tui.pages.join(", ")}], slots ${tui.slots}, panels ${tui.panels}, layers ${tui.layers}`
          )
          smoke = false
        }
      }
    }
  }

  const ok = smoke && diagnostics.length === 0
  return {
    ok,
    diagnostics,
    verdict: ok ? { outcome: "pass" } : { outcome: "payload-failure" },
  }
}

const packEntryFileListSchema = z.object({
  files: z.array(z.object({ path: z.string().min(1) })).min(1),
})

/**
 * The exact source paths npm would ship, computed by `npm pack --dry-run
 * --ignore-scripts --json` inside the gated tree — the same `files`
 * allowlist + default-ignore resolution the real pack uses, without running
 * prepack (built artifacts are covered by the tarball scan, not this one).
 */
function shippingSourcePaths(npmBin: string, dir: string): string[] {
  const dry = runCmd(npmBin, ["pack", "--dry-run", "--ignore-scripts", "--json"], dir)
  if (dry.status !== 0) {
    fail1(`npm pack --dry-run --json failed: ${(dry.stderr || dry.stdout).trim()}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(dry.stdout)
  } catch {
    fail1("npm pack --dry-run --json returned non-JSON output")
  }
  const candidates: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? Object.values(raw)
      : []
  const all: unknown[] = [...candidates, raw]
  for (const candidate of all) {
    const parsed = packEntryFileListSchema.safeParse(candidate)
    if (parsed.success) return parsed.data.files.map((f) => f.path)
  }
  fail1("could not parse the file list out of npm pack --dry-run --json output")
}

export function cmdVerify(flags: Record<string, string | boolean>): void {
  const sha = requireString(flags, "sha")
  if (!shaHex.safeParse(sha).success) fail2("--sha must be a 40-character hex commit SHA")
  const rootDir = flags["root"] ? resolve(String(flags["root"])) : process.cwd()
  if (!existsSync(join(rootDir, ".git"))) fail2(`--root is not a git repository: ${rootDir}`)
  const requireMain = Boolean(flags["require-main"])
  const materializeFlag = optionalPath(flags, "materialize")
  const npmBin = typeof flags["npm-bin"] === "string" ? flags["npm-bin"] : "npm"

  const tempDir = mkdtempSync(join(tmpdir(), "rel-gate-"))
  try {
    const gates = Object.fromEntries(GATE_KEYS.map((k) => [k, "fail" as GateState])) as Record<
      GateKey,
      GateState
    >
    let environmentDefectEvidence: ReleaseManifestV2["environment_defect"]

    // --- candidate ancestry -------------------------------------------------
    const commitSha = resolveCommit(rootDir, sha)
    if (!commitSha) fail1(`candidate SHA ${sha} does not resolve to a commit in ${rootDir}`)

    if (requireMain) {
      const mainRef = resolveFetchedMainRef(rootDir)
      if (!mainRef) {
        fail1(
          `cannot resolve refs/remotes/origin/main in ${rootDir} — fetch it first (\`git fetch origin +refs/heads/main:refs/remotes/origin/main\`); a local branch head is never trusted`
        )
      }
      if (git(rootDir, ["merge-base", "--is-ancestor", commitSha, mainRef]).status !== 0) {
        fail1(`SHA ${sha} is not an ancestor of ${mainRef}`)
      }
      gates.sha_on_main = "pass"
    } else {
      gates.sha_on_main = "skip"
    }

    // --- gated tree: the complete tracked candidate bytes via git archive ---
    const gatedDir = materializeFlag ?? join(tempDir, "candidate-tree")
    const treeSha = materializeCandidateTree(rootDir, commitSha, gatedDir, tempDir)
    // The candidate suite reads its own tree as a repository; the archive
    // carries no `.git`, so the materialized bytes get their own before any
    // gate runs.
    initCandidateRepo(gatedDir, commitSha, rootDir)

    const pkgPath = join(gatedDir, "package.json")
    if (!existsSync(pkgPath)) fail1(`gated tree ${gatedDir} has no package.json`)
    let pkg: PackageJson
    try {
      pkg = packageJsonSchema.parse(JSON.parse(readFileSync(pkgPath, "utf8")))
    } catch (err) {
      fail1(`gated package.json is malformed: ${err instanceof z.ZodError ? err.message : err}`)
    }

    // --- battery -------------------------------------------------------------
    // Scan the shipping source bytes BEFORE dependency install so the scanner
    // sees exactly what enters the package; prepack-built outputs are covered
    // by the tarball scan.
    const scannerBytes = fileAtCommit(rootDir, commitSha, "scripts/scan-secrets.ts")
    // The scanner's one repo dependency is the cross-OS path seam; both are
    // materialized at repo-relative paths from pinned bytes so the scanner's
    // `../src/` import resolves identically inside tempDir.
    const seamBytes = fileAtCommit(rootDir, commitSha, "src/cross-os-platform.mjs")
    const archiveBytes = fileAtCommit(rootDir, commitSha, "src/cross-os-archive.mjs")
    const processBytes = fileAtCommit(rootDir, commitSha, "src/cross-os-process.mjs")
    const scannerTmp = join(tempDir, "scripts", "scan-secrets.ts")
    if (scannerBytes && seamBytes) {
      mkdirSync(join(tempDir, "scripts"), { recursive: true })
      mkdirSync(join(tempDir, "src"), { recursive: true })
      writeFileSync(scannerTmp, scannerBytes)
      writeFileSync(join(tempDir, "src", "cross-os-platform.mjs"), seamBytes)
      if (archiveBytes) writeFileSync(join(tempDir, "src", "cross-os-archive.mjs"), archiveBytes)
      if (processBytes) writeFileSync(join(tempDir, "src", "cross-os-process.mjs"), processBytes)
      const scanTargets = shippingSourcePaths(npmBin, gatedDir).map((p) => join(gatedDir, p))
      gates.secret_scan_export =
        runCmd("bun", [scannerTmp, ...scanTargets], rootDir).status === 0 ? "pass" : "fail"
    } else {
      process.stderr.write(
        "release-gate: candidate does not contain scripts/scan-secrets.ts and src/cross-os-platform.mjs — scan gates fail closed\n"
      )
    }

    const outManifest = optionalPath(flags, "out") ?? resolve("manifest.json")
    const failureLogRoot = dirname(outManifest)

    gates.fresh_deps = gateStateFromCmd(
      "fresh_deps",
      runCmd("bun", ["install", "--frozen-lockfile"], gatedDir, undefined, CMD_TIMEOUT_LONG_MS),
      failureLogRoot
    )

    if (pkg.scripts?.typecheck) {
      gates.typecheck = gateStateFromCmd(
        "typecheck",
        runCmd("bun", ["run", "typecheck"], gatedDir, undefined, CMD_TIMEOUT_LONG_MS),
        failureLogRoot
      )
    } else {
      process.stderr.write("release-gate: package.json declares no typecheck script\n")
    }

    gates.bun_test = gateStateFromCmd(
      "bun_test",
      runCmd("bun", ["test"], gatedDir, undefined, CMD_TIMEOUT_SUITE_MS),
      failureLogRoot
    )

    // --- pack + extract + artifact gates --------------------------------------
    const packDest = join(tempDir, "pack")
    mkdirSync(packDest, { recursive: true })
    const packRes = runCmd(npmBin, ["pack", "--pack-destination", packDest], gatedDir)
    let tarballOut: string | null = null
    let extractDir: string | null = null
    if (packRes.status !== 0) {
      process.stderr.write(`release-gate: npm pack failed: ${packRes.stderr.trim()}\n`)
    } else {
      const tgz = readdirSync(packDest).find((f: string) => f.endsWith(".tgz"))
      if (!tgz) fail1("npm pack produced no tarball")
      const outPath = optionalPath(flags, "tarball") ?? resolve("package.tgz")
      const exDir = join(tempDir, "extracted")
      mkdirSync(dirname(outPath), { recursive: true })
      copyFileSync(join(packDest, tgz), outPath)
      mkdirSync(exDir, { recursive: true })
      if (runCmd("tar", ["-xzf", outPath, "-C", exDir], tempDir).status !== 0) {
        fail1("tarball extraction failed")
      }
      tarballOut = outPath
      extractDir = exDir
    }

    if (extractDir && scannerBytes) {
      gates.secret_scan_tarball =
        runCmd("bun", [scannerTmp, extractDir], rootDir).status === 0 ? "pass" : "fail"
    }

    if (extractDir) {
      const packedCheck = verifyPackedArtifactPayload(
        extractDir,
        pkg,
        tarballOut ? { tarballPath: tarballOut } : undefined
      )
      for (const diag of packedCheck.diagnostics) {
        process.stderr.write(`${diag}\n`)
      }
      gates.pack_smoke =
        packedCheck.verdict.outcome === "environment-defect"
          ? "environment-defect"
          : packedCheck.ok
            ? "pass"
            : "fail"
      if (packedCheck.verdict.outcome === "environment-defect") {
        const { missingPackage, remediation } = packedCheck.verdict.environment
        environmentDefectEvidence = {
          gate: "pack_smoke",
          missing_package: missingPackage,
          remediation,
        }
        process.stderr.write(
          `release-gate: environment defect (not a product or payload failure): pack_smoke did not probe the artifact because ${missingPackage} is unresolvable here\n`
        )
      }
    }

    // --- evidence + manifest ---------------------------------------------------
    const envelopeDoc = readEvidenceFile(
      optionalPath(flags, "envelope") ?? join(rootDir, "release", "req-rel-20-envelope.json")
    )
    const uatDoc = readEvidenceFile(
      optionalPath(flags, "uat") ?? join(rootDir, "release", "uat-evidence.json")
    )
    const manifest: ReleaseManifestV2 = {
      format: "release-candidate-v2",
      package: { name: pkg.name, version: pkg.version },
      candidate_sha: commitSha,
      archive: { tree_sha: treeSha },
      tarball: { file: "", sha512: "", shasum: "", bytes: 0 },
      gates,
      ...(environmentDefectEvidence ? { environment_defect: environmentDefectEvidence } : {}),
      runtime_envelope: bindEvidence(envelopeDoc, commitSha),
      uat: bindEvidence(uatDoc, commitSha),
      attestation: { mode: "non-attested" },
    }
    if (tarballOut) {
      const bytes = readFileSync(tarballOut)
      manifest.tarball = {
        file: basename(tarballOut),
        sha512: createHash("sha512").update(bytes).digest("hex"),
        shasum: createHash("sha1").update(bytes).digest("hex"),
        bytes: bytes.length,
      }
      releaseManifestV2Schema.parse(manifest)
      mkdirSync(dirname(outManifest), { recursive: true })
      writeFileSync(outManifest, JSON.stringify(manifest, null, 2) + "\n")
      process.stdout.write(`release-gate: manifest -> ${outManifest}\nrelease-gate: tarball  -> ${tarballOut}\n`)
    }

    const failed = GATE_KEYS.filter(
      (k) => gates[k] === "fail" || gates[k] === "environment-defect"
    )
    if (failed.length > 0) {
      process.stderr.write(`release-gate: gates failed: ${failed.join(", ")}\n`)
      throw new GateExit("candidate gates did not all pass", 1)
    }
    process.stdout.write(`release-gate: all gates passed for ${commitSha}\n`)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Public mirror projection & exact (path, blob OID, mode) parity
// ---------------------------------------------------------------------------

export const FORBIDDEN_PUBLIC_REPO_RE =
  /^(?:\.(?:publicignore|planning|audit|agents|opencode|obsidian|claude|codex|cursor|devin|copilot|augment|bob|crush|iflow|kiro|qoder|roo|trae|windsurf|zcode|hivemind-extracted|local-builds|worktree)|copilot|legacy|prototypes|verify-journeys|vendor|release|node_modules|dist|private)(?:\/|$)|^skills(?:$|\/(?!hmoc-steward-acp-onboarding\/SKILL\.md$))|^docs\/(?:owner-notes|agents|acp|antigravity|freebuff|teach-me|vi)(?:\/|$)|^docs\/hosted-cli\.md$|(?:^|\/)(?:AGENTS|GLOSSARY)\.md$|(?:^|\/)\.DS_Store$|^(?:CLAUDE\.md|CODING_STANDARDS\.md|STATE\.md|STRUCTURE\.md|SPEC\.md|CONTRIBUTING\.md|PROJECT\.md|ROADMAP\.md|GLOSSARY-MAP\.md|opencode\.jsonc?|skills-lock\.json|delta-install\.sh)$|^scripts\/(?:sync-public\.sh|fetch-devin-acp-docs\.ts|antigravity-acp-1\.4\.0-receipt\.json|check-upstream-versions\.ts)$|^\.github\/workflows\/(?:release-.*\.yml|nightly-upstream-alignment\.yml)$|^session-|^(?:Obsidian Plugins\.canvas|Pasted image .*\.png|The Hivemind Ecosystem and Hierarchy\.md|The trajectory\.md|Untitled\.base|about-custom-tools\.md|guidelines-to-custom-tools\.md|hivemind-steward-oc-devin-dev\.code-workspace)$|\.log$/

const ALLOWED_PUBLIC_SKILL_TREES = new Set(["skills", "skills/hmoc-steward-acp-onboarding"])

const PUBLIC_REPO_RE = /^[\w.-]+\/[\w.-]+$/
const PUBLIC_ALLOWED_SUBTREES = new Set(["bin/", "src/", "test/"])

export type PublicRegularFileMode = "100644" | "100755"

export interface PublicProjectedBlob {
  readonly sha: string
  readonly mode: PublicRegularFileMode
}

export interface PublicTreeApiEntry {
  readonly path: string
  readonly type: string
  readonly mode?: string
  readonly sha?: string
}

export type PublicTreeParityDiff =
  | { readonly ok: true; readonly fileCount: number }
  | {
      readonly ok: false
      readonly missing: readonly string[]
      readonly extra: readonly string[]
      readonly blobMismatches: readonly string[]
      readonly modeMismatches: readonly string[]
      readonly forbidden: readonly string[]
      readonly nonRegular: readonly string[]
      readonly malformed: readonly string[]
    }

function isPublicRegularMode(mode: string | undefined): mode is PublicRegularFileMode {
  return mode === "100644" || mode === "100755"
}

function isForbiddenPublicBlobPath(path: string): boolean {
  return FORBIDDEN_PUBLIC_REPO_RE.test(path)
}

export function isForbiddenPublicTreeEntry(entry: Pick<PublicTreeApiEntry, "path" | "type">): boolean {
  if (entry.type === "tree" && ALLOWED_PUBLIC_SKILL_TREES.has(entry.path)) return false
  return FORBIDDEN_PUBLIC_REPO_RE.test(entry.path)
}

function parsePublicManifestV3(manifestText: string): {
  readonly exactFiles: readonly string[]
  readonly subtrees: readonly string[]
  readonly nameExclusions: ReadonlySet<string>
  readonly exactExclusions: ReadonlySet<string>
} {
  const lines = manifestText.split(/\r?\n/)
  const hasV3 = lines.some((line) => line.trim() === "# format: public-source-manifest-v3")
  if (!hasV3) {
    if (manifestText.includes("# format: public-allowlist-v1")) {
      fail1(".publicignore is the retired v1 format — public-source-manifest-v3 is required")
    }
    if (manifestText.includes("# format: public-allowlist-v2")) {
      fail1(".publicignore is the retired v2 format — public-source-manifest-v3 is required")
    }
    fail1(".publicignore lacks the 'format: public-source-manifest-v3' marker")
  }

  const exactFiles: string[] = []
  const subtrees: string[] = []
  const nameExclusions = new Set<string>()
  const exactExclusions = new Set<string>()

  for (const rawLine of lines) {
    const stripped = rawLine.replace(/#.*$/, "").trim()
    if (!stripped) continue
    if (/\s/.test(stripped) || stripped.includes("\\") || stripped.includes(":")) {
      fail1(`invalid public manifest allowlist rule: ${stripped}`)
    }
    if (stripped.startsWith("!")) {
      const body = stripped.slice(1)
      if (body === "**/AGENTS.md" || body === "**/GLOSSARY.md" || body === "**/.DS_Store") {
        nameExclusions.add(body.slice(3))
        continue
      }
      if (
        !body.startsWith("/") &&
        !body.endsWith("/") &&
        !/[*?[\]]/.test(body) &&
        !body.includes("//") &&
        !body.split("/").some((seg) => seg === "" || seg === "." || seg === "..") &&
        (body.startsWith("bin/") || body.startsWith("src/") || body.startsWith("test/"))
      ) {
        exactExclusions.add(body)
        continue
      }
      fail1(
        `v3 exclusion rule refused (only !**/AGENTS.md, !**/GLOSSARY.md, !**/.DS_Store, or exact !<subtree>/<path> allowed): ${stripped}`
      )
    }
    if (stripped.endsWith("/")) {
      if (!PUBLIC_ALLOWED_SUBTREES.has(stripped)) {
        fail1(
          `v3 admits subtree rules only for bin/, src/, test/ — directory rule refused: ${stripped}`
        )
      }
      subtrees.push(stripped)
      continue
    }
    if (
      stripped.startsWith("/") ||
      stripped.includes("//") ||
      /[*?[\]]/.test(stripped) ||
      stripped.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      fail1(`invalid public manifest allowlist rule: ${stripped}`)
    }
    exactFiles.push(stripped)
  }

  if (exactFiles.length === 0 && subtrees.length === 0) {
    fail1(".publicignore contains no allow rules")
  }
  return { exactFiles, subtrees, nameExclusions, exactExclusions }
}

/**
 * Compute the exact public-source-manifest-v3 blob projection (`path -> { sha, mode }`)
 * from a committed candidate revision (never the working tree).
 */
export function computeCandidatePublicProjection(
  rootDir: string,
  commitSha: string
): Map<string, PublicProjectedBlob> {
  const manifestBuf = fileAtCommit(rootDir, commitSha, ".publicignore")
  if (manifestBuf === null) {
    fail1(`candidate ${commitSha} does not commit .publicignore — public projection is unverifiable`)
  }
  const { exactFiles, subtrees, nameExclusions, exactExclusions } = parsePublicManifestV3(
    manifestBuf.toString("utf8")
  )

  const listing = git(rootDir, ["ls-tree", "-r", "-z", "--full-tree", commitSha])
  if (listing.status !== 0) {
    fail1(`git ls-tree failed for ${commitSha}: ${listing.stderr.trim()}`)
  }

  const committed = new Map<string, { readonly mode: string; readonly type: string; readonly sha: string }>()
  for (const rec of listing.stdout.split("\0")) {
    if (!rec) continue
    const tab = rec.indexOf("\t")
    if (tab === -1) fail1(`malformed git ls-tree record: ${rec}`)
    const meta = rec.slice(0, tab).split(" ")
    const mode = meta[0] ?? ""
    const type = meta[1] ?? ""
    const oid = meta[2] ?? ""
    const relPath = rec.slice(tab + 1)
    if (!shaHex.safeParse(oid).success) {
      fail1(`malformed git ls-tree object id for ${relPath}: ${oid}`)
    }
    committed.set(relPath, { mode, type, sha: oid.toLowerCase() })
  }

  const selected = new Map<string, PublicProjectedBlob>()
  const admitBlob = (relPath: string, entry: { readonly mode: string; readonly type: string; readonly sha: string }): void => {
    if (entry.type !== "blob" || !isPublicRegularMode(entry.mode)) {
      fail1(
        `public projection path is not a regular file at ${commitSha} (symlink/gitlink refused): ${relPath} (${entry.mode} ${entry.type})`
      )
    }
    if (isForbiddenPublicBlobPath(relPath)) {
      fail1(`forbidden public path refused by FORBIDDEN_PUBLIC_REPO_RE: ${relPath}`)
    }
    selected.set(relPath, { sha: entry.sha, mode: entry.mode })
  }

  for (const relPath of exactFiles) {
    const entry = committed.get(relPath)
    if (!entry) {
      fail1(`allowlisted public source path missing at ${commitSha}: ${relPath}`)
    }
    admitBlob(relPath, entry)
  }

  for (const sub of subtrees) {
    for (const [relPath, entry] of committed) {
      if (!relPath.startsWith(sub)) continue
      const slash = relPath.lastIndexOf("/")
      const base = slash === -1 ? relPath : relPath.slice(slash + 1)
      if (nameExclusions.has(base) || exactExclusions.has(relPath)) continue
      admitBlob(relPath, entry)
    }
  }

  if (selected.size === 0) {
    fail1(`resolved public projection for ${commitSha} is empty`)
  }

  const sorted = new Map<string, PublicProjectedBlob>()
  for (const key of [...selected.keys()].sort()) {
    const value = selected.get(key)
    if (value) sorted.set(key, value)
  }
  return sorted
}

/**
 * Pure exact `(path, blob OID, mode)` parity comparator between a candidate's
 * committed public-source-manifest-v3 projection and a GitHub recursive git tree.
 */
export function comparePublicTreeProjection(
  expected: ReadonlyMap<string, PublicProjectedBlob>,
  actual: readonly PublicTreeApiEntry[]
): PublicTreeParityDiff {
  const missing: string[] = []
  const extra: string[] = []
  const blobMismatches: string[] = []
  const modeMismatches: string[] = []
  const forbidden: string[] = []
  const nonRegular: string[] = []
  const malformed: string[] = []

  const actualBlobs = new Map<string, PublicProjectedBlob>()
  for (const entry of actual) {
    if (entry.type === "commit" || entry.mode === "160000" || entry.mode === "120000") {
      nonRegular.push(`${entry.path}(${entry.mode ?? entry.type})`)
      continue
    }
    if (entry.type === "tree") {
      if (isForbiddenPublicTreeEntry(entry)) {
        forbidden.push(entry.path)
      }
      continue
    }
    if (entry.type !== "blob") {
      nonRegular.push(`${entry.path}(${entry.type})`)
      continue
    }
    if (isForbiddenPublicBlobPath(entry.path)) {
      forbidden.push(entry.path)
    }
    if (
      entry.sha === undefined ||
      !shaHex.safeParse(entry.sha).success ||
      !isPublicRegularMode(entry.mode)
    ) {
      malformed.push(`${entry.path}(mode=${entry.mode ?? "missing"},sha=${entry.sha ?? "missing"})`)
      continue
    }
    if (actualBlobs.has(entry.path)) {
      malformed.push(`${entry.path}(duplicate)`)
      continue
    }
    actualBlobs.set(entry.path, { sha: entry.sha.toLowerCase(), mode: entry.mode })
  }

  for (const [relPath, exp] of expected) {
    const act = actualBlobs.get(relPath)
    if (!act) {
      missing.push(relPath)
      continue
    }
    if (act.sha !== exp.sha.toLowerCase()) {
      blobMismatches.push(`${relPath} (expected ${exp.sha.toLowerCase()}, got ${act.sha})`)
    }
    if (act.mode !== exp.mode) {
      modeMismatches.push(`${relPath} (expected ${exp.mode}, got ${act.mode})`)
    }
  }

  for (const relPath of actualBlobs.keys()) {
    if (!expected.has(relPath)) {
      extra.push(relPath)
    }
  }

  if (
    missing.length === 0 &&
    extra.length === 0 &&
    blobMismatches.length === 0 &&
    modeMismatches.length === 0 &&
    forbidden.length === 0 &&
    nonRegular.length === 0 &&
    malformed.length === 0
  ) {
    return { ok: true, fileCount: expected.size }
  }
  return {
    ok: false,
    missing: missing.sort(),
    extra: extra.sort(),
    blobMismatches: blobMismatches.sort(),
    modeMismatches: modeMismatches.sort(),
    forbidden: forbidden.sort(),
    nonRegular: nonRegular.sort(),
    malformed: malformed.sort(),
  }
}

export function formatPublicTreeParityFailure(
  diff: Exclude<PublicTreeParityDiff, { readonly ok: true }>,
  targetLabel: string
): string {
  const parts: string[] = []
  const pushSection = (label: string, items: readonly string[]): void => {
    if (items.length === 0) return
    const shown = items.slice(0, 10).join(", ")
    const tail = items.length > 10 ? ` (+${items.length - 10} more)` : ""
    parts.push(`${label}: ${shown}${tail}`)
  }
  pushSection("forbidden", diff.forbidden)
  pushSection("non-regular", diff.nonRegular)
  pushSection("malformed", diff.malformed)
  pushSection("missing", diff.missing)
  pushSection("extra", diff.extra)
  pushSection("blob mismatch", diff.blobMismatches)
  pushSection("mode mismatch", diff.modeMismatches)
  return `public mirror ${targetLabel} diverges from candidate public projection — ${parts.join("; ")}`
}

export function assertPublicTreeProjectionParity(
  expected: ReadonlyMap<string, PublicProjectedBlob>,
  actual: readonly PublicTreeApiEntry[],
  targetLabel: string
): number {
  const diff = comparePublicTreeProjection(expected, actual)
  if (!diff.ok) {
    fail1(formatPublicTreeParityFailure(diff, targetLabel))
  }
  return diff.fileCount
}

const ghMirrorCommitSchema = z.object({
  sha: shaHex,
  tree: z.object({ sha: shaHex }),
})

const ghMirrorTreeSchema = z.object({
  sha: shaHex.optional(),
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

function verifyPublicMirrorParityBeforePublish(opts: {
  readonly rootDir: string
  readonly candidateSha: string
  readonly payloadDir: string
  readonly publicRepo: string
  readonly publicSha: string
  readonly ghBin: string
}): PublicMirrorReceipt {
  const expected = computeCandidatePublicProjection(opts.rootDir, opts.candidateSha)
  const commitEndpoint = `repos/${opts.publicRepo}/git/commits/${opts.publicSha}`
  const commitRes = runCmd(opts.ghBin, ["api", commitEndpoint], opts.payloadDir, ghEnv())
  if (commitRes.status !== 0) {
    fail1(
      `gh api ${commitEndpoint} failed while verifying public mirror parity: ${(commitRes.stderr || commitRes.stdout).trim()}`
    )
  }
  let commitRaw: unknown
  try {
    commitRaw = JSON.parse(commitRes.stdout)
  } catch {
    fail1(`gh api returned non-JSON output for ${commitEndpoint}`)
  }
  const commitParsed = ghMirrorCommitSchema.safeParse(commitRaw)
  if (!commitParsed.success) {
    fail1(`gh api ${commitEndpoint} failed schema validation: ${commitParsed.error.message}`)
  }
  if (commitParsed.data.sha.toLowerCase() !== opts.publicSha.toLowerCase()) {
    fail1(
      `public mirror commit SHA mismatch for ${opts.publicRepo}: expected ${opts.publicSha}, got ${commitParsed.data.sha}`
    )
  }
  const treeSha = commitParsed.data.tree.sha
  const treeEndpoint = `repos/${opts.publicRepo}/git/trees/${treeSha}?recursive=1`
  const treeRes = runCmd(opts.ghBin, ["api", treeEndpoint], opts.payloadDir, ghEnv())
  if (treeRes.status !== 0) {
    fail1(
      `gh api ${treeEndpoint} failed while verifying public mirror parity: ${(treeRes.stderr || treeRes.stdout).trim()}`
    )
  }
  let treeRaw: unknown
  try {
    treeRaw = JSON.parse(treeRes.stdout)
  } catch {
    fail1(`gh api returned non-JSON output for ${treeEndpoint}`)
  }
  const treeParsed = ghMirrorTreeSchema.safeParse(treeRaw)
  if (!treeParsed.success) {
    fail1(`gh api ${treeEndpoint} failed schema validation: ${treeParsed.error.message}`)
  }
  if (
    treeParsed.data.sha !== undefined &&
    treeParsed.data.sha.toLowerCase() !== treeSha.toLowerCase()
  ) {
    fail1(
      `public mirror tree SHA mismatch for ${opts.publicRepo}@${opts.publicSha}: expected ${treeSha}, got ${treeParsed.data.sha}`
    )
  }
  if (treeParsed.data.truncated) {
    fail1(
      `public mirror ${opts.publicRepo}@${opts.publicSha} recursive git tree is truncated; refusing unverified publish`
    )
  }
  const fileCount = assertPublicTreeProjectionParity(
    expected,
    treeParsed.data.tree,
    `${opts.publicRepo}@${opts.publicSha}`
  )
  return {
    repo: opts.publicRepo,
    commit_sha: commitParsed.data.sha,
    tree_sha: treeSha,
    file_count: fileCount,
  }
}

export interface ResolvedRemoteTag {
  readonly rawSha: string
  readonly commitSha: string
  readonly annotated: boolean
}

/**
 * Parse `git ls-remote <remote> refs/tags/<tagName> refs/tags/<tagName>^{}`
 * output, preferring the peeled commit OID (`^{}`) for annotated tags while
 * supporting lightweight tags directly.
 */
export function resolveRemoteTagCommit(stdout: string, tagName: string): ResolvedRemoteTag | null {
  const directRef = `refs/tags/${tagName}`
  const peeledRef = `${directRef}^{}`
  let rawSha: string | undefined
  let peeledSha: string | undefined
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const [oid, ref] = trimmed.split(/\s+/)
    if (!oid || !ref) continue
    if (ref === directRef) rawSha = oid
    else if (ref === peeledRef) peeledSha = oid
  }
  if (rawSha === undefined) return null
  return {
    rawSha,
    commitSha: peeledSha ?? rawSha,
    annotated: peeledSha !== undefined,
  }
}

// ---------------------------------------------------------------------------
// publish — serialized non-attested npm publish of the frozen tarball (REL-16)
// ---------------------------------------------------------------------------

const NPM_REGISTRY_URL = "https://registry.npmjs.org/"
const PUBLISH_LOCK_DIR = ".publish-lock"
const PUBLISH_NPMRC = ".npmrc-publish"

function optionalString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const raw = flags[key]
  return typeof raw === "string" && raw !== "" ? raw : undefined
}

function writePublishReceipt(
  path: string,
  receipt: Record<string, unknown>
): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`)
}

/**
 * A real npm "not found" line, anchored to the whole line. An unanchored
 * `404` search is unsafe: a network error whose URL or version merely contains
 * `404` would be read as a clean absence.
 */
const NPM_NOT_FOUND_LINE_RE = /^npm (?:error|ERR!) code E404$/

/** npm's structured error envelope (`{ code: "E404" }`), when npm emits JSON. */
function npmNotFoundFromStructured(output: string): boolean {
  const candidates = [output.trim()]
  for (const line of output.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) candidates.push(trimmed)
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { code?: unknown; error?: { code?: unknown } }
      const code = typeof parsed.code === "string" ? parsed.code : parsed.error?.code
      if (code === "E404") return true
    } catch {
      // not JSON
    }
  }
  return false
}

export function isCleanNpmNotFound(output: string): boolean {
  if (npmNotFoundFromStructured(output)) return true
  return output
    .split("\n")
    .some((line) => NPM_NOT_FOUND_LINE_RE.test(line.trim()))
}

/**
 * The frozen tarball's own `package/package.json` identity, read straight out
 * of the bytes that will be published. This is the same strict parser and
 * identity comparison `verifyPackedArtifactPayload` applies to an extracted
 * artifact, without repacking or re-running the artifact battery.
 */
function frozenTarballPackageIdentity(tarballPath: string): PackageJson | null {
  const res = runCmd("tar", ["-xzOf", tarballPath, "package/package.json"], dirname(tarballPath))
  if (res.status !== 0) return null
  try {
    const parsed = packageJsonSchema.safeParse(JSON.parse(res.stdout))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function cmdPublish(flags: Record<string, string | boolean>): void {
  const sha = requireString(flags, "sha")
  if (!shaHex.safeParse(sha).success) fail2("--sha must be a 40-character hex commit SHA")
  const rootDir = flags["root"] ? resolve(String(flags["root"])) : process.cwd()
  const payloadDir = requireDir(flags, "payload")
  const distTag = optionalString(flags, "dist-tag") ?? "latest"
  const authorizeSha = optionalString(flags, "authorize-sha")
  const dryRun = Boolean(flags["dry-run"])
  const npmBin = optionalString(flags, "npm-bin") ?? "npm"
  const tagRemote = optionalString(flags, "tag-remote")
  const publicRepo = optionalString(flags, "public-repo")
  const publicSha = optionalString(flags, "public-sha")
  const ghBin = optionalString(flags, "gh-bin") ?? "gh"
  if ((publicRepo !== undefined) !== (publicSha !== undefined)) {
    fail2("--public-repo and --public-sha must be provided together")
  }
  if (publicRepo !== undefined && !PUBLIC_REPO_RE.test(publicRepo)) {
    fail2(`--public-repo must be owner/repo, got '${publicRepo}'`)
  }
  if (publicSha !== undefined && !shaHex.safeParse(publicSha).success) {
    fail2("--public-sha must be a 40-character hex commit SHA")
  }
  const receiptPath = optionalString(flags, "receipt") ?? join(payloadDir, "publish-receipt.json")

  // --- payload + binding preconditions, before any network I/O ---------------
  const manifestPath = join(payloadDir, "manifest.json")
  if (!existsSync(manifestPath)) fail1(`payload manifest missing: ${manifestPath}`)
  let manifestRaw: unknown
  try {
    manifestRaw = JSON.parse(readFileSync(manifestPath, "utf8"))
  } catch (err) {
    fail1(`payload manifest is not valid JSON: ${err}`)
  }
  const manifestParsed = releaseManifestSchema.safeParse(manifestRaw)
  if (!manifestParsed.success) {
    fail1(`payload manifest failed schema validation: ${manifestParsed.error.message}`)
  }
  const manifest = manifestParsed.data

  if (manifest.candidate_sha.toLowerCase() !== sha.toLowerCase()) {
    fail1(`payload candidate_sha ${manifest.candidate_sha} does not match --sha ${sha}`)
  }
  const notPass = GATE_KEYS.filter((k) => manifest.gates[k] !== "pass")
  if (notPass.length > 0) {
    fail1(`prerequisite stop: candidate gates not all pass (${notPass.join(", ")})`)
  }
  // Explicitly-failed external evidence blocks a publish; pending states are
  // recorded in the receipt, never upgraded to a pass.
  if (manifest.runtime_envelope.state === "fail" || manifest.uat.state === "fail") {
    fail1("prerequisite stop: runtime envelope or UAT evidence records a fail state")
  }
  const policy = manifestAttestationPolicy(manifest)
  if (policy.mode !== "non-attested") {
    fail1(
      `manifest declares attestation mode '${policy.mode}' — this publish path is explicitly non-attested; refusing rather than downgrading or inventing a signature`
    )
  }

  const tarballPath = join(payloadDir, manifest.tarball.file)
  if (!existsSync(tarballPath)) fail1(`payload tarball missing: ${tarballPath}`)
  const tgzBytes = readFileSync(tarballPath)
  const tgzSha512 = createHash("sha512").update(tgzBytes).digest("hex")
  if (tgzSha512 !== manifest.tarball.sha512) {
    fail1("payload tarball sha512 does not match manifest")
  }
  if (createHash("sha1").update(tgzBytes).digest("hex") !== manifest.tarball.shasum) {
    fail1("payload tarball shasum does not match manifest")
  }
  if (tgzBytes.length !== manifest.tarball.bytes) {
    fail1("payload tarball byte length does not match manifest")
  }

  // The frozen bytes must also carry the manifest's package identity. A
  // manifest whose hashes were recomputed over a tarball naming a different
  // package is refused before any registry check or publish.
  const innerPkg = frozenTarballPackageIdentity(tarballPath)
  if (!innerPkg) {
    fail1(
      "frozen tarball has no readable package/package.json — refusing to publish an unverifiable artifact"
    )
  }
  if (innerPkg.name !== manifest.package.name || innerPkg.version !== manifest.package.version) {
    fail1(
      `frozen tarball inner package identity ${innerPkg.name}@${innerPkg.version} does not match manifest package ${manifest.package.name}@${manifest.package.version}`
    )
  }

  // --- publish authority -----------------------------------------------------
  // A mismatched --authorize-sha is never silently a dry run: the authority
  // input binds one exact candidate SHA. With no authority and no --dry-run
  // the command refuses to guess.
  if (authorizeSha !== undefined) {
    if (!shaHex.safeParse(authorizeSha).success) {
      fail2("--authorize-sha must be a 40-character hex commit SHA")
    }
    if (authorizeSha.toLowerCase() !== sha.toLowerCase()) {
      fail1(`--authorize-sha ${authorizeSha} does not equal the candidate ${sha}`)
    }
  } else if (!dryRun) {
    fail1(
      "no publish authority: pass --authorize-sha equal to the candidate SHA for a real publish, or --dry-run"
    )
  }

  const { name, version } = manifest.package
  const spec = `${name}@${version}`

  // --- candidate authority: re-fetched origin/main ancestry ------------------
  assertCandidateOnFetchedOriginMain(rootDir, sha)

  // --- serialized section ------------------------------------------------------
  const lockDir = join(payloadDir, PUBLISH_LOCK_DIR)
  try {
    mkdirSync(lockDir)
  } catch {
    fail1(`another publish holds ${lockDir} — publishes are serialized`)
  }
  try {
    // Registry version check: an existing version is immutable and refused;
    // a clean npm not-found is the ONLY condition that permits proceeding;
    // anything else (network, auth, registry error) fails closed — never a
    // guess. The not-found signal must be npm's structured `E404` or its
    // anchored `npm error code E404` line; a stray `404` inside a network
    // error's URL or version is never a clean absence.
    const view = runCmd(npmBin, ["view", spec, "--json"], payloadDir)
    if (view.status === 0) {
      fail1(`npm already carries ${spec} — registry versions are immutable, refusing to overwrite`)
    }
    if (!isCleanNpmNotFound(`${view.stderr}\n${view.stdout}`)) {
      fail1(
        `registry check for ${spec} failed and was not a clean 404 — refusing to guess availability: ${(view.stderr || view.stdout).trim()}`
      )
    }

    // Optional tag binding on the dev remote: when refs/tags/v<version>
    // exists it must resolve (peeling annotated tags via `^{}`) to the
    // candidate commit; a mismatch is a refusal, an absent tag is ignored.
    if (tagRemote) {
      const tagName = `v${version}`
      const ls = git(rootDir, [
        "ls-remote",
        tagRemote,
        `refs/tags/${tagName}`,
        `refs/tags/${tagName}^{}`,
      ])
      if (ls.status !== 0) {
        fail1(`ls-remote ${tagRemote} failed: ${ls.stderr.trim()}`)
      }
      const resolved = resolveRemoteTagCommit(ls.stdout, tagName)
      if (resolved !== null && resolved.commitSha.toLowerCase() !== sha.toLowerCase()) {
        const detail = resolved.annotated
          ? `resolves to ${resolved.commitSha} (annotated tag ${resolved.rawSha})`
          : `points at ${resolved.commitSha}`
        fail1(`remote tag ${tagName} ${detail}, not at candidate ${sha}`)
      }
    }

    const publicMirror =
      publicRepo !== undefined && publicSha !== undefined
        ? verifyPublicMirrorParityBeforePublish({
            rootDir,
            candidateSha: sha,
            payloadDir,
            publicRepo,
            publicSha,
            ghBin,
          })
        : undefined

    const runId = process.env.GITHUB_RUN_ID?.trim()
    const runAttempt = process.env.GITHUB_RUN_ATTEMPT?.trim()
    const workflowRun = runId
      ? { id: runId, ...(runAttempt ? { attempt: runAttempt } : {}) }
      : undefined

    const receiptBase: Record<string, unknown> = {
      format: "publish-receipt-v1",
      dry_run: dryRun,
      package: { name, version },
      candidate_sha: sha.toLowerCase(),
      ...(authorizeSha ? { authorize_sha: authorizeSha.toLowerCase() } : {}),
      dist_tag: distTag,
      tarball: manifest.tarball,
      attestation_mode: "non-attested",
      runtime_envelope: manifest.runtime_envelope.state,
      uat: manifest.uat.state,
      ...(publicMirror ? { public_mirror: publicMirror } : {}),
      ...(workflowRun ? { workflow_run: workflowRun } : {}),
    }

    if (dryRun) {
      const dry = runCmd(
        npmBin,
        ["publish", tarballPath, "--access", "public", "--tag", distTag, "--dry-run"],
        payloadDir
      )
      if (dry.status !== 0) {
        fail1(`npm publish --dry-run failed: ${(dry.stderr || dry.stdout).trim()}`)
      }
      writePublishReceipt(receiptPath, receiptBase)
      process.stdout.write(
        `release-gate: dry run — ${spec} package check passed; nothing was published (receipt -> ${receiptPath})\n`
      )
      return
    }

    // Live publish: the token is required HERE — its absence is a failure,
    // never a skipped success. It is passed only to the npm publish child,
    // expanded through a scoped userconfig; it never reaches install, scan,
    // pack or view commands.
    const token = process.env.NODE_AUTH_TOKEN?.trim()
    if (!token) {
      fail1("NODE_AUTH_TOKEN is absent — missing credentials fail, never a skipped success")
    }
    const rcFile = join(payloadDir, PUBLISH_NPMRC)
    writeFileSync(
      rcFile,
      `registry=${NPM_REGISTRY_URL}\n//registry.npmjs.org/:_authToken=\${NODE_AUTH_TOKEN}\n`,
      { mode: 0o600 }
    )
    const pub = runCmd(
      npmBin,
      ["publish", tarballPath, "--access", "public", "--tag", distTag, "--userconfig", rcFile],
      payloadDir,
      { NODE_AUTH_TOKEN: token },
      CMD_TIMEOUT_LONG_MS
    )
    try {
      unlinkSync(rcFile)
    } catch {
      // best-effort; the file contains no token material itself
    }
    if (pub.status !== 0) {
      fail1(`npm publish failed: ${(pub.stderr || pub.stdout).trim()}`)
    }

    writePublishReceipt(receiptPath, { ...receiptBase, published_at: new Date().toISOString() })
    process.stdout.write(
      `release-gate: published ${spec} (non-attested, dist-tag ${distTag}); receipt -> ${receiptPath}\n`
    )
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
  }
}

export function main(): void {
  try {
    const { command, flags } = parseArgs(process.argv.slice(2))
    if (command === "verify") return cmdVerify(flags)
    if (command === "publish") return cmdPublish(flags)
    process.stdout.write(HELP)
    process.exit(2)
  } catch (err) {
    if (err instanceof GateExit) {
      process.stderr.write(`release-gate: ${err.message}\n`)
      process.exit(err.code)
    }
    throw err
  }
}

if (import.meta.main) main()
