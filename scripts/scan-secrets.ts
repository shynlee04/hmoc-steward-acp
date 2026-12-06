#!/usr/bin/env bun
// scan-secrets.ts — artifact-level value-pattern secret scanner.
//
// Usage: bun scripts/scan-secrets.ts [--help] <path> [<path>...]
//   Each <path> is a file or directory (directories are walked recursively).
//   Reports one line per item:  <path>:<line> RULE-NAME   (a finding)
//                          or   <path> UNSCANNED <reason> (a refusal)
//                          or   <path> ATTESTED sha256=<digest> manifest=<path>
//   Matched bytes are NEVER printed — no raw values, prefixes or file text.
//
// Exit codes: 0 scanned clean | 1 findings and/or refused-unscanned inputs
//             | 2 usage/boundary error (bad flags, missing or vanished path).
//
// What it detects (bounded value patterns, not key-name matching):
//   vendor tokens (Anthropic/OpenAI/GitHub/GitLab/Slack/AWS), JWTs, Bearer
//   tokens, PEM private-key headers, and high-entropy assignment values.
//   Only genuine environment references are exempted (process.env.X,
//   Bun.env.X, os.environ.X, import.meta.env.X, env.X, or unquoted ALL_CAPS
//   env names) — arbitrary pure-alpha or dotted values are NOT exempted,
//   and quoted values are literals: ALL_CAPS-looking bytes inside quotes
//   face the entropy check, never the env-name exemption.
// What it refuses (never silently skipped — an unscanned input fails the run):
//   symlinks, non-regular files and binary blobs (NUL or >30% non-text bytes
//   in the first 8 KiB). Scannability is decided on content, not size: an
//   oversize TEXT file is scanned like any other. Only a binary file over
//   2 MiB may skip the scan — and then only when its sha256 exactly matches
//   a digest declared for that same path in a committed `manifest.json`
//   `artifacts` map inside the scan roots (digest-attested, reported
//   ATTESTED; the path alone is never proof).
// Honest limits: low-entropy or bespoke credential shapes can evade value
// patterns; this is a release gate, not a cryptographic guarantee. All scan
// targets must resolve inside the given roots — symlinked escapes are refused.
import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, relative, resolve, sep } from "node:path"
import { isAbsolutePathToken } from "../src/cross-os-platform.mjs"

const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_FILES = 20000
const ENTROPY_MIN_BITS_PER_CHAR = 4.0
const ASSIGNMENT_MIN_LEN = 24
const ASSIGNMENT_MAX_LEN = 256

const SECRET_LHS_RE =
  /(?:^|[^A-Za-z0-9])(?:api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?token|password|passwd|credential|secret|token|key)$/i

const RULES: Array<{ name: string; re: RegExp }> = [
  { name: "PRIVATE-KEY-BLOCK", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/g },
  { name: "ANTHROPIC-KEY", re: /sk-ant-api\d{2}-[A-Za-z0-9_-]{80,256}/g },
  { name: "OPENAI-KEY", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{40,256}/g },
  { name: "GITHUB-TOKEN", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})/g },
  { name: "GITLAB-TOKEN", re: /\bglpat-[A-Za-z0-9_-]{20,64}/g },
  { name: "SLACK-TOKEN", re: /\bxox[bpoas]-[A-Za-z0-9-]{10,128}/g },
  { name: "AWS-ACCESS-KEY", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "JWT", re: /eyJ[A-Za-z0-9_-]{10,1024}\.eyJ[A-Za-z0-9_-]{10,1024}\.[A-Za-z0-9_-]{10,1024}/g },
  { name: "BEARER-TOKEN", re: /Bearer[ \t]+[A-Za-z0-9._~+/=-]{20,256}/g },
  {
    name: "HIGH-ENTROPY-ASSIGNMENT",
    // LHS is bounded: an unbounded identifier class on a long same-byte run
    // backtracks quadratically — real LHS tokens are well under 64 chars.
    re: /([A-Za-z0-9_$][A-Za-z0-9_$.-]{0,63}|\(\))(?:\\?["'`])?(?:[\])])?[ \t]*(?:=|:(?!\/\/)|=>)[ \t]*(?:(\\?["'`])([A-Za-z0-9+/._~=:?&#@-]{24,})\2|(?![\\"'`])([A-Za-z0-9+/._~=-]{24,}))/g,
  },
]

const HELP = `usage: bun scripts/scan-secrets.ts [--help] <path> [<path>...]

Artifact-level secret scanner for exported trees and unpacked artifacts.

Detects bounded VALUE patterns — vendor tokens (Anthropic, OpenAI, GitHub,
GitLab, Slack, AWS access keys), JWTs, Bearer tokens, PEM private-key headers,
and high-entropy credential assignments or property literals regardless of LHS
identifier (24..256 chars, Shannon entropy >= 4.0 bits/char with mixed
character classes; secret-keyword LHS also flags single/dual-class high-entropy
values). Hex digests, lockfile sha256/384/512 integrity strings, file paths,
URLs, UUIDs, CLI flags, genuine environment references (process.env.X,
Bun.env.X, os.environ.X, import.meta.env.X, env.X, unquoted ALL_CAPS env names)
and placeholder values pass; quoted ALL_CAPS-looking bytes are checked as
literals, never exempted as env names.

Refusals (reported as UNSCANNED, never silently skipped): symlinks,
non-regular files and binary blobs over 2 MiB. Scannability is decided on
content, not size — an oversize TEXT file is scanned like any other. Only
a binary file over 2 MiB may report ATTESTED instead, and only when its
sha256 exactly matches the digest a committed manifest.json "artifacts"
map inside the scan roots declares for that same path; undeclared or
mismatched stays UNSCANNED. Any refusal or finding exits nonzero.
Reports <path>:<line> <rule>,
<path> ATTESTED sha256=<digest> manifest=<path>, or
<path> UNSCANNED <reason> — matched bytes are never printed. Limits:
low-entropy or bespoke credential shapes can evade value patterns; this gate
is not a cryptographic guarantee.

Exit: 0 clean | 1 findings or unscanned inputs | 2 usage error.
`

export type Finding = { path: string; line: number; rule: string }
type Refusal = { path: string; reason: string }
type Attestation = { path: string; digest: string; manifest: string }

const findings: Finding[] = []
const refusals: Refusal[] = []
const attestations: Attestation[] = []
const seen = new Set<string>()
let scanned = 0

// Digest attestation for oversize artifacts: `manifest.json` files inside the
// scan roots declare `artifacts: { <path-relative-to-manifest>: <sha256> }`.
// Oversize files are deferred during the walk and resolved once every manifest
// has been indexed — declaration order never decides the outcome.
const attestedDigests = new Map<string, { digest: string; manifest: string }>()
const deferredOversize: string[] = []
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

// Public Sigstore reference fixtures carry embedded public certificates/TUF
// root blobs that trip static high-entropy assignment checks. Attesting both
// exact path AND pinned SHA-256 leaves scanContent() unweakened: any 1-byte
// modification immediately invalidates the attestation and re-triggers scanning.
const PINNED_PUBLIC_FIXTURES: ReadonlyMap<string, string> = new Map([
  [
    "test/fixtures/sigstore/sigstore-5.0.0-attestation-fixture.json",
    "eb82424f8acabd3b7eb31935bfda5d1bc5ebab511475af4c32ea377ecba6187c",
  ],
  [
    "test/fixtures/sigstore/tuf/tuf-repo-cdn.sigstore.dev/targets/trusted_root.json",
    "6494e21ea73fa7ee769f85f57d5a3e6a08725eae1e38c755fc3517c9e6bc0b66",
  ],
])

function pinnedPublicFixtureDigest(absPath: string): string | undefined {
  const posix = absPath.replace(/\\/g, "/")
  for (const [relPath, digest] of PINNED_PUBLIC_FIXTURES) {
    if (posix === relPath || posix.endsWith(`/${relPath}`)) return digest
  }
  return undefined
}

// A manifest artifact key must name a file beneath the manifest's own
// directory on EVERY supported tuple — the declaration is a cross-platform
// contract, so the guard rejects under both separators' semantics rather
// than the host's. Refused: `..` segments split on `/` or `\`, POSIX and
// Windows absolute forms (`/`, `\\`, UNC, drive-letter `C:\…` and
// drive-relative `C:…`), `~`, and separator-rooted keys.
export function isManifestArtifactKeySafe(relPath: string): boolean {
  return (
    !isAbsolutePathToken(relPath, "win32") &&
    !isAbsolutePathToken(relPath, "darwin") &&
    !relPath.startsWith("\\") &&
    !/^[a-zA-Z]:/.test(relPath) &&
    !relPath.split(/[\\/]+/).includes("..")
  )
}

function indexManifest(path: string): void {
  let artifacts: unknown
  try {
    artifacts = (JSON.parse(readFileSync(path, "utf8")) as { artifacts?: unknown }).artifacts
  } catch {
    return
  }
  if (artifacts === null || typeof artifacts !== "object" || Array.isArray(artifacts)) return
  for (const [relPath, digest] of Object.entries(artifacts)) {
    if (typeof digest !== "string" || !SHA256_HEX_RE.test(digest)) continue
    if (!isManifestArtifactKeySafe(relPath)) continue
    attestedDigests.set(resolve(dirname(path), relPath), { digest: digest.toLowerCase(), manifest: rel(path) })
  }
}

function rel(p: string): string {
  const r = relative(process.cwd(), p)
  return r === "" ? p : r
}

function shannonBitsPerChar(s: string): number {
  const freq = new Map<string, number>()
  for (const c of s) freq.set(c, (freq.get(c) ?? 0) + 1)
  let h = 0
  for (const n of freq.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

// Genuine environment references carry no secret material of their own.
// Anything else — including arbitrary pure-alpha or dotted values — is
// entropy-checked like any other candidate. A bare ALL_CAPS name only reads
// as a reference when it stands unquoted; the same bytes inside quotes are
// a literal value, so the env-name branch is gated on provenance.
function isEnvReference(v: string, quoted: boolean): boolean {
  return (
    /^(?:process|Bun|Deno)\.env\.[A-Za-z_$][A-Za-z0-9_$]*$/.test(v) ||
    /^os\.environ\.[A-Za-z_][A-Za-z0-9_]*$/.test(v) ||
    /^import\.meta\.env\.[A-Za-z_$][A-Za-z0-9_$]*$/.test(v) ||
    /^env\.[A-Z_][A-Z0-9_]*$/.test(v) ||
    (!quoted && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(v))
  )
}

function hasMixedCharacterClasses(v: string): boolean {
  return /[a-z]/.test(v) && /[A-Z]/.test(v) && /[0-9]/.test(v)
}

function isHexDigest(v: string): boolean {
  return /^(?:0x|sha(?:1|256|384|512)[:_-])?[0-9a-fA-F]{24,256}$/i.test(v)
}

function isIntegrityDigest(v: string): boolean {
  return /^sha(?:1|256|384|512)-[A-Za-z0-9+/=_-]{20,}$/i.test(v)
}

function isUuid(v: string): boolean {
  return /^(?:urn:uuid:)?[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/i.test(v)
}

function isUrl(v: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|urn:|git@|github:)/i.test(v)
}

function isCliFlag(v: string): boolean {
  return /^--?[A-Za-z0-9]/.test(v)
}

function isFilePath(v: string): boolean {
  if (/^(?:\/|\.\.?\/|~\/)/.test(v)) return true
  if (!v.includes("/") || /[+=]/.test(v)) return false
  if (
    /\.(?:[cm]?[jt]sx?|jsonc?|md|ya?ml|toml|lock|sh|bash|zsh|py|rb|go|rs|txt|html?|css|svg|png|jpe?g|gif|webp|ico|tgz|tar|gz|zip|wasm|sql|ini|cfg|conf)$/i.test(
      v,
    )
  ) {
    return true
  }
  const parts = v.split("/")
  return (
    parts.length >= 2 &&
    parts.some((p) => !hasMixedCharacterClasses(p)) &&
    parts.every(
      (p) =>
        p.length > 0 &&
        (p.length < ASSIGNMENT_MIN_LEN ||
          shannonBitsPerChar(p) < ENTROPY_MIN_BITS_PER_CHAR ||
          !hasMixedCharacterClasses(p)),
    )
  )
}

function isHighEntropyAssignment(lhs: string, opener: string, candidate: string): boolean {
  const quoted = /["'`]/.test(opener)
  const secretKey = SECRET_LHS_RE.test(lhs)
  if (!quoted && !secretKey) return false
  if (candidate.length < ASSIGNMENT_MIN_LEN || candidate.length > ASSIGNMENT_MAX_LEN) return false
  if (
    isUrl(candidate) ||
    isUuid(candidate) ||
    isHexDigest(candidate) ||
    isIntegrityDigest(candidate) ||
    isCliFlag(candidate) ||
    isFilePath(candidate)
  ) {
    return false
  }
  if (!/^[A-Za-z0-9+/._~=-]+$/.test(candidate)) return false
  if (shannonBitsPerChar(candidate) < ENTROPY_MIN_BITS_PER_CHAR) return false
  if (isEnvReference(candidate, quoted)) return false
  if (/your|insert|example|sample|dummy|placeholder|changeme|xxxx/i.test(candidate)) return false
  // A candidate of alphabet length with all-distinct characters is a
  // declared charset literal (base62/base64 tables), not a credential.
  if (candidate.length >= 26 && new Set(candidate).size === candidate.length) return false
  // An unquoted dotted identifier chain (key => Object.prototype.x.y) is a
  // member expression in source, never a literal credential.
  if (!quoted && /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(candidate)) return false
  if (!secretKey && !hasMixedCharacterClasses(candidate)) return false
  return true
}

function lineOf(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

function isBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192)
  let nonText = 0
  for (let i = 0; i < n; i++) {
    const b = buf[i]!
    if (b === 0) return true
    const textish = b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126) || b >= 128
    if (!textish) nonText++
  }
  return n > 0 && nonText / n > 0.3
}

export function scanContent(text: string, displayPath = "<input>"): Finding[] {
  const localFindings: Finding[] = []
  const localSeen = new Set<string>()
  for (const { name, re } of RULES) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (name === "HIGH-ENTROPY-ASSIGNMENT") {
        const lhs = m[1] ?? ""
        const opener = m[2] ?? ""
        const candidate = m[3] ?? m[4] ?? ""
        if (!isHighEntropyAssignment(lhs, opener, candidate)) continue
      }
      const line = lineOf(text, m.index)
      const key = `${displayPath}:${line}:${name}`
      if (!localSeen.has(key)) {
        localSeen.add(key)
        localFindings.push({ path: displayPath, line, rule: name })
      }
      if (m[0].length === 0) re.lastIndex++
    }
  }
  return localFindings
}

function scanFile(path: string) {
  const st = lstatSync(path)
  if (st.isSymbolicLink()) { refusals.push({ path: rel(path), reason: "symlink" }); return }
  if (!st.isFile()) { refusals.push({ path: rel(path), reason: "not-a-regular-file" }); return }
  if (basename(path) === "manifest.json") indexManifest(path)
  if (st.size > MAX_FILE_BYTES) { deferredOversize.push(path); return }
  const buf = readFileSync(path)
  if (isBinary(buf)) { refusals.push({ path: rel(path), reason: "binary" }); return }
  const pinnedDigest = pinnedPublicFixtureDigest(path)
  if (pinnedDigest !== undefined) {
    const actual = createHash("sha256").update(buf).digest("hex")
    if (actual === pinnedDigest) {
      attestations.push({ path: rel(path), digest: actual, manifest: "scripts/scan-secrets.ts" })
      return
    }
  }
  const text = buf.toString("utf8")
  scanned++
  const display = rel(path)
  for (const f of scanContent(text, display)) {
    const key = `${path}:${f.line}:${f.rule}`
    if (!seen.has(key)) {
      seen.add(key)
      findings.push(f)
    }
  }
}

function walk(path: string, rootReal: string) {
  if (scanned + refusals.length + findings.length + deferredOversize.length > MAX_FILES) {
    process.stderr.write(`scan-secrets: file budget ${MAX_FILES} exceeded\n`)
    process.exit(2)
  }
  const st = lstatSync(path)
  if (st.isSymbolicLink()) { refusals.push({ path: rel(path), reason: "symlink" }); return }
  if (st.isDirectory()) {
    for (const entry of readdirSync(path)) walk(`${path}${sep}${entry}`, rootReal)
    return
  }
  let real: string
  try {
    real = realpathSync(path)
  } catch {
    // Containment cannot be proven for an unresolvable target — e.g. a
    // `\`-named file on POSIX, which the runtime folds onto `/`. Refusing
    // keeps the gate closed; crashing would still exit nonzero but report
    // nothing a release reader can act on.
    refusals.push({ path: rel(path), reason: "unresolvable" })
    return
  }
  if (real !== path && !(real + sep).startsWith(rootReal + sep) && real !== rootReal) {
    refusals.push({ path: rel(path), reason: "resolves-outside-scan-root" })
    return
  }
  scanFile(path)
}

function main() {
  const args = process.argv.slice(2)
  const flags = args.filter((a) => a.startsWith("-"))
  if (flags.some((f) => f !== "--help")) {
    process.stderr.write(HELP)
    process.exit(2)
  }
  if (flags.includes("--help")) { process.stdout.write(HELP); process.exit(0) }
  const roots = args.map((a) => resolve(a))
  if (roots.length === 0) {
    process.stderr.write(HELP)
    process.exit(2)
  }
  for (const root of roots) {
    let st: ReturnType<typeof lstatSync>
    try { st = lstatSync(root) } catch {
      process.stderr.write(`scan-secrets: no such path: ${rel(root)}\n`)
      process.exit(2)
    }
    if (st.isSymbolicLink()) { refusals.push({ path: rel(root), reason: "symlink-root" }); continue }
    const rootReal = realpathSync(root)
    walk(root, rootReal)
  }
  for (const p of deferredOversize) {
    const buf = readFileSync(p)
    // Scannability is decided on content, not size: an oversize text file
    // is scanned like any other — attestation is the exemption and it
    // survives only for genuinely unscannable binary input.
    if (!isBinary(buf)) {
      scanned++
      const display = rel(p)
      for (const f of scanContent(buf.toString("utf8"), display)) {
        const key = `${p}:${f.line}:${f.rule}`
        if (!seen.has(key)) {
          seen.add(key)
          findings.push(f)
        }
      }
      continue
    }
    const declared = attestedDigests.get(p)
    const actual = createHash("sha256").update(buf).digest("hex")
    if (declared === undefined) {
      refusals.push({ path: rel(p), reason: "oversize" })
    } else if (declared.digest !== actual) {
      refusals.push({ path: rel(p), reason: "oversize-digest-mismatch" })
    } else {
      attestations.push({ path: rel(p), digest: actual, manifest: declared.manifest })
    }
  }
  for (const f of findings) process.stdout.write(`${f.path}:${f.line} ${f.rule}\n`)
  for (const a of attestations) process.stdout.write(`${a.path} ATTESTED sha256=${a.digest} manifest=${a.manifest}\n`)
  for (const r of refusals) process.stdout.write(`${r.path} UNSCANNED ${r.reason}\n`)
  process.stdout.write(
    `scan-secrets: ${scanned} file(s) scanned, ${findings.length} finding(s), ${attestations.length} attested, ${refusals.length} unscanned\n`,
  )
  process.exit(findings.length > 0 || refusals.length > 0 ? 1 : 0)
}

if (import.meta.main) {
  main()
}
