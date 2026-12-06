// REL-05: artifact secret scanner — value-pattern checks on real file bytes.
// Positive secrets are synthesized at runtime by concatenation so this file
// never carries a triggerable literal token; negatives prove env-var names,
// placeholders and ordinary prose stay clean.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isManifestArtifactKeySafe, scanContent } from "../scripts/scan-secrets"
import { SUPPORTED_TARGETS, pathFor, platformOfTarget } from "../src/cross-os-platform"
import { SECRET_SCANNER_TIMEOUT_MS } from "./support/timeouts"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
const SCANNER = join(REPO_ROOT, "scripts", "scan-secrets.ts")

function scan(paths: string[]) {
  return spawnSync("bun", [SCANNER, ...paths], { encoding: "utf8" })
}

function dir(): string {
  return mkdtempSync(join(tmpdir(), "rel05-scan-"))
}

function put(root: string, name: string, content: string | Uint8Array) {
  writeFileSync(join(root, name), content)
}

type QuoteKind = "double" | "single" | "escaped" | "none"

function assign(
  key: string,
  value: string,
  sep = " = ",
  quote: QuoteKind = "double",
  tail = "\n",
): string {
  const q =
    quote === "double"
      ? `"`
      : quote === "single"
      ? `'`
      : quote === "escaped"
      ? `\\"`
      : ""
  return `${key}${sep}${q}${value}${q}${tail}`
}

const SYNTH = {
  anthropic: ["sk-ant-api03-", "A".repeat(82)].join(""),
  openai: ["sk-", "B".repeat(49)].join(""),
  githubPat: ["ghp_", "C".repeat(40)].join(""),
  slack: ["xoxb-", "1".repeat(14)].join(""),
  jwt: ["eyJ" + "a".repeat(12), "eyJ" + "b".repeat(12), "c".repeat(16)].join("."),
  privateKey: ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
  assignmentValue: ["Z9xY8wV7uT6sR5qP4oN3", "mL2kJ1hG0fD9sA8zX7cV6b"].join(""),
  alphaValue: ["kXmVbNqWzAsDfGhJkLpO", "iUyTrEwQzXcVbNmAsD"].join(""),
  dottedValue: ["vK9xT2mQ.pL4wR8nY.", "qZ3cF6hJ.bN7sD5gA2eX"].join(""),
  tokenValue: ["T0k3nV4lu3.W1th-", "Substantial_Entropy+9xZq8"].join(""),
  secretValue: ["S3cr3t.Byt3s.With_", "High.Entropy-9xZq8Wv"].join(""),
  keyValue: ["K3y.V4lu3_With.Enough", "+Entropy/9xZq8WvTr"].join(""),
  // 30+ distinct uppercase/digit chars plus an underscore tail — the same
  // bytes an ALL_CAPS env name carries; quoted they are a literal credential.
  upperValue: ["Z9X8W7V6U5T4S3R2Q1P0", "O9N8M7L6K5J4H3G2F1_0"].join(""),
  minOpaque24: ["aB1cD2eF3gH4", "iJ5kL6mN7oP8"].join(""),
  maxOpaque256: [
    "aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV",
    "wXyZ1aB2cD3eF4gH5iJ6kL7mN8oP9qR0",
    "sT1uV2wX3yZ4aB5cD6eF7gH8iJ9kL0mN",
    "1oP2qR3sT4uV5wX6yZ7aB8cD9eF0gH1i",
    "J2kL3mN4oP5qR6sT7uV8wX9yZ0aB1cD2",
    "eF3gH4iJ5kL6mN7oP8qR9sT0uVwXyZ12",
    "34567890AbCdEfGhIjKlMnOpQrStUvWx",
    "Yz0123456789aBcDeFgHiJkLmNoPqRsT",
  ].join(""),
}

describe("REL-05 secret scanner", () => {
  test("secret-scanner-catches-seeded-tokens: vendor value shapes and high-entropy assignments are flagged by path and rule only", () => {
    const root = dir()
    put(root, "a.txt", `key is ${SYNTH.anthropic} ok\n`)
    put(root, "b.txt", `token=${SYNTH.openai}\n`)
    put(root, "c.txt", `pat ${SYNTH.githubPat}\n`)
    put(root, "d.txt", `slack ${SYNTH.slack}\n`)
    put(root, "e.txt", `jwt ${SYNTH.jwt}\n`)
    put(root, "f.pem", `${SYNTH.privateKey}\nMIIxx\n-----END PRIVATE KEY-----\n`)
    put(root, "g.txt", assign("client_secret", SYNTH.assignmentValue))
    const r = scan([root])
    expect(r.status).toBe(1)
    const out = `${r.stdout}\n${r.stderr}`
    for (const name of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.pem", "g.txt"]) {
      expect(out, `missing finding for ${name}`).toContain(name)
    }
    for (const secret of Object.values(SYNTH)) {
      expect(out).not.toContain(secret)
      expect(out).not.toContain(secret.slice(0, 12))
    }
    expect(out).toMatch(/ANTHROPIC|PRIVATE-KEY|HIGH-ENTROPY|GITHUB|SLACK|JWT|OPENAI/)
    expect(out).toMatch(/a\.txt:1\b/)
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("secret-scanner-catches-seeded-tokens: bare token/secret/key and pure-alpha/dotted values are flagged", () => {
    const root = dir()
    put(root, "alpha.txt", assign("secret", SYNTH.alphaValue))
    put(root, "dotted.txt", assign("secret", SYNTH.dottedValue))
    put(root, "bare-token.txt", assign("token", SYNTH.tokenValue))
    put(root, "bare-secret.txt", assign("secret", SYNTH.secretValue, ": "))
    put(root, "bare-key.txt", assign("key", SYNTH.keyValue, " => "))
    const r = scan([root])
    expect(r.status).toBe(1)
    const out = `${r.stdout}\n${r.stderr}`
    for (const name of ["alpha.txt", "dotted.txt", "bare-token.txt", "bare-secret.txt", "bare-key.txt"]) {
      expect(out, `missing finding for ${name}`).toContain(name)
      expect(out).toContain(`${name}:1 HIGH-ENTROPY-ASSIGNMENT`)
    }
    for (const secret of [SYNTH.alphaValue, SYNTH.dottedValue, SYNTH.tokenValue, SYNTH.secretValue, SYNTH.keyValue]) {
      expect(out).not.toContain(secret)
      expect(out).not.toContain(secret.slice(0, 12))
    }
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("secret-scanner-quoted-literals: quoted high-entropy uppercase values and quoted JSON credential literals are flagged", () => {
    const root = dir()
    put(root, "quoted-upper.txt", assign("api_key", SYNTH.upperValue))
    put(root, "quoted-json.json", JSON.stringify({ client_secret: SYNTH.assignmentValue }) + "\n")
    put(root, "escaped.txt", assign("token", SYNTH.upperValue, " = ", "escaped"))
    put(root, "single.txt", assign("password", SYNTH.upperValue, " = ", "single"))
    const r = scan([root])
    expect(r.status).toBe(1)
    const out = `${r.stdout}\n${r.stderr}`
    for (const name of ["quoted-upper.txt", "quoted-json.json", "escaped.txt", "single.txt"]) {
      expect(out, `missing finding for ${name}`).toContain(`${name}:1 HIGH-ENTROPY-ASSIGNMENT`)
    }
    for (const secret of [SYNTH.upperValue, SYNTH.assignmentValue]) {
      expect(out).not.toContain(secret)
      expect(out).not.toContain(secret.slice(0, 12))
    }
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("secret-scanner-reference-contrast: identical bytes stay clean unquoted, short quoted names and prose pass", () => {
    const root = dir()
    // The same uppercase bytes are an env-name reference unquoted and a
    // literal credential quoted — provenance decides, not the value shape.
    put(root, "unquoted.env", assign("api_key", SYNTH.upperValue, " = ", "none"))
    put(root, "dotted.ts", `const token = process.env.MY_AUTH_TOKEN\nconst secret = env.SERVICE_SECRET\nconst key = os.environ.AWS_SECRET_NAME\n`)
    put(root, "short.txt", `${assign("password", "MY_PASSWORD")}${assign("token", "DB_HOST")}`)
    put(root, "placeholder.txt", assign("secret", "your-token-goes-here"))
    put(root, "flat.json", JSON.stringify({ token: "a".repeat(32), note: "rotate credentials quarterly" }) + "\n")
    const r = scan([root])
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("secret-scanner-negative-clean: placeholders, env names and ordinary prose pass", () => {
    const root = dir()
    put(root, "ok.ts", [
      `const apiKey = process.env.MY_API_KEY`,
      `const password = process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD`,
      `const key = Bun.env.SOME_SERVICE_KEY`,
      `const secret = os.environ.AWS_SECRET_NAME`,
      `const token = import.meta.env.VITE_AUTH_TOKEN`,
      `const credential = env.MY_PRIVATE_TOKEN`,
      `const auth = SHELL_ENVIRONMENT_TOKEN_NAME`,
      assign("export const token", "<INSERT-YOUR-TOKEN-HERE>", " = ", "double", ""),
      `// Authorization: Bearer <TOKEN>`,
      assign("const password", "hunter2".repeat(3), " = ", "double", ""),
      `interface Config { secretName: string; anthropic_key?: string }`,
      `const url = "https://example.com/sk-docs-page"`,
      `npm install && bun test`,
    ].join("\n"))
    const r = scan([root])
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("secret-scanner-refuses-unscanned-inputs: binary, symlink and oversize files never silently pass", () => {
    const root = dir()
    const bin = new Uint8Array(64)
    bin[10] = 0
    put(root, "blob.bin", bin)
    symlinkSync("/etc/passwd", join(root, "escape-link"))
    // An undeclared oversize BINARY refuses — text of the same size is
    // scanned, not refused (see REL-08-oversize-text-scanned).
    const big = new Uint8Array(3 * 1024 * 1024)
    big.fill(0x41)
    big[10] = 0
    put(root, "big.txt", big)
    const r = scan([root])
    expect(r.status).not.toBe(0)
    const out = `${r.stdout}\n${r.stderr}`
    expect(out).toContain("blob.bin")
    expect(out).toContain("escape-link")
    expect(out).toContain("big.txt")
    expect(out).toMatch(/UNSCANNED|refus/i)
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("secret-scanner-clean-on-candidate: the scanner's own sources and a benign tree scan clean", () => {
    const r = scan([SCANNER])
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)
    const root = dir()
    put(root, "README.md", "# docs\nplaceholder tokens like YOUR_API_KEY are fine\n")
    const r2 = scan([root])
    expect(r2.status, `${r2.stdout}\n${r2.stderr}`).toBe(0)
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("secret-scanner-cli-guards: unknown flags and missing args fail closed", () => {
    const r = spawnSync("bun", [SCANNER, "--bogus"], { encoding: "utf8" })
    expect(r.status).not.toBe(0)
    const r2 = spawnSync("bun", [SCANNER], { encoding: "utf8" })
    expect(r2.status).not.toBe(0)
    const help = spawnSync("bun", [SCANNER, "--help"], { encoding: "utf8" })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain("usage")
  }, SECRET_SCANNER_TIMEOUT_MS)
})

describe("REL-08 high-entropy opaque secret literals (A06 / REQ-REL-15)", () => {
  test("REL-08-opaque-literals-flagged: catches 24..256 char high-entropy mixed-class literals regardless of LHS identifier", () => {
    const root = dir()
    put(root, "innocuous-const.ts", `const x = "${SYNTH.assignmentValue}"\n`)
    put(root, "innocuous-let.ts", `let payload = '${SYNTH.tokenValue}'\n`)
    put(root, "innocuous-json.json", JSON.stringify({ foo: SYNTH.assignmentValue }) + "\n")
    put(root, "innocuous-prop.ts", `export const cfg = { bar: "${SYNTH.dottedValue}" }\n`)
    put(root, "innocuous-arrow.ts", `const pick = (row: unknown) => "${SYNTH.secretValue}"\n`)
    put(root, "bound-24.ts", `const minBound = "${SYNTH.minOpaque24}"\n`)
    put(root, "bound-256.ts", `const maxBound = "${SYNTH.maxOpaque256}"\n`)

    const r = scan([root])
    expect(r.status).toBe(1)
    const out = `${r.stdout}\n${r.stderr}`
    for (const name of [
      "innocuous-const.ts",
      "innocuous-let.ts",
      "innocuous-json.json",
      "innocuous-prop.ts",
      "innocuous-arrow.ts",
      "bound-24.ts",
      "bound-256.ts",
    ]) {
      expect(out, `missing finding for ${name}`).toContain(`${name}:1 HIGH-ENTROPY-ASSIGNMENT`)
    }
    expect(scanContent(`const x = "${SYNTH.assignmentValue}"\n`, "sample.ts")).toEqual([
      { path: "sample.ts", line: 1, rule: "HIGH-ENTROPY-ASSIGNMENT" },
    ])
    expect(scanContent(JSON.stringify({ foo: SYNTH.assignmentValue }) + "\n", "sample.json")).toEqual([
      { path: "sample.json", line: 1, rule: "HIGH-ENTROPY-ASSIGNMENT" },
    ])
    for (const secret of [
      SYNTH.assignmentValue,
      SYNTH.tokenValue,
      SYNTH.dottedValue,
      SYNTH.secretValue,
      SYNTH.minOpaque24,
      SYNTH.maxOpaque256,
    ]) {
      expect(out).not.toContain(secret)
      expect(out).not.toContain(secret.slice(0, 12))
    }
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("REL-08-opaque-literals-contrast: hex digests, sha512 integrity, paths, URLs, UUIDs, CLI flags, env refs and single-class ids pass", () => {
    const root = dir()
    const hex40 = "0123456789abcdef0123456789ABCDEF01234567"
    const hex64 = "0123456789abcdef0123456789ABCDEF0123456789abcdef0123456789ABCDEF"
    const hex128 = hex64 + hex64
    const sha512Integrity =
      "sha512-oGMAgGoQdBXbZqNG0Ze56CHjDZ1IDYOwGYxYjO5KLSlz5HiNQ9udIXsPZ61VWaHGZ5XW/jyjmr6t2xz2jGVwbQ=="
    const short23 = SYNTH.minOpaque24.slice(0, 23)
    const long257 = SYNTH.maxOpaque256 + "9"

    put(
      root,
      "contrast.ts",
      [
        `const commit40 = "${hex40}"`,
        `const digest64 = "${hex64}"`,
        `const digest128 = "${hex128}"`,
        `const integrity = "${sha512Integrity}"`,
        `const binPath = "bin/hmoc-steward-acp.mjs"`,
        `const relPath = "../src/delegation/hivemind-doctor"`,
        `const homePath = "~/.local/share/opencode/hivemind-steward-oc-devin/antigravity-acp/1.3.0"`,
        `const absPath = "/usr/local/share/Opencode2026/config.json"`,
        `const tsxPath = "src/components/OAuth2CallbackPanel.tsx"`,
        `const archiveUrl = "https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.3.0-darwin-arm64.zip"`,
        `const repoUrl = "https://github.com/shynlee04/hmoc-steward-acp.git"`,
        `const fileUrl = "file:///Users/test/hivemind-steward-oc-devin/package.json"`,
        `const id = "550e8400-e29b-41d4-a716-446655440000"`,
        `const urnId = "urn:uuid:f81d4fae-7dec-11d0-a765-00a0c91e6bf6"`,
        `const cliFlag = "--frozen-lockfile"`,
        `const longFlag = "--experimental-transform-types-2026-X1"`,
        `const env1 = process.env.CUSTOM_SERVICE_CREDENTIAL`,
        `const env2 = Bun.env.APP_SIGNING_MATERIAL`,
        `const slug = "legacy-binding-without-consumed-cursor"`,
        `const method = "_extension.rpc/mcp/serversChanged"`,
        `const underMin = "${short23}"`,
        `const overMax = "${long257}"`,
        `const secretKey = "${hex64}"`,
        `const authToken = "${sha512Integrity}"`,
        `const tokenUuid = "550e8400-e29b-41d4-a716-446655440000"`,
        `const keyPath = "bin/hmoc-steward-acp.mjs"`,
      ].join("\n") + "\n",
    )
    put(
      root,
      "lock-fragment.json",
      JSON.stringify({
        name: "hmoc-steward-acp",
        bin: { "hmoc-steward-acp": "bin/hmoc-steward-acp.mjs" },
        integrity: sha512Integrity,
        shasum: hex40,
      }) + "\n",
    )

    const r = scan([root])
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("REL-08-attested-oversize: a manifest-declared digest attests an oversize binary; undeclared or mismatched stays UNSCANNED", () => {
    const root = dir()
    // Attestation now applies to genuinely unscannable input only — a NUL
    // byte in the head makes each blob binary, so the digest path is the
    // only pass available.
    const big = new Uint8Array(3 * 1024 * 1024)
    big.fill(0x41)
    big[10] = 0
    const digest = createHash("sha256").update(big).digest("hex")

    const good = join(root, "good")
    mkdirSync(good, { recursive: true })
    put(good, "big.bin", big)
    put(good, "manifest.json", JSON.stringify({ artifacts: { "big.bin": digest } }))
    const ok = scan([good])
    const okOut = `${ok.stdout}\n${ok.stderr}`
    expect(ok.status, okOut).toBe(0)
    expect(okOut).toContain(`big.bin ATTESTED sha256=${digest}`)
    expect(okOut).toContain("manifest=")
    expect(okOut).toContain("manifest.json")
    expect(okOut).toMatch(/1 attested, 0 unscanned/)

    // The path alone is never proof: a manifest declaring a different digest
    // for the same path does not attest the bytes actually on disk.
    const bad = join(root, "bad")
    mkdirSync(bad, { recursive: true })
    const other = new Uint8Array(3 * 1024 * 1024)
    other.fill(0x42)
    other[10] = 0
    put(bad, "big.bin", other)
    put(bad, "manifest.json", JSON.stringify({ artifacts: { "big.bin": digest } }))
    const no = scan([bad])
    const noOut = `${no.stdout}\n${no.stderr}`
    expect(no.status, noOut).toBe(1)
    expect(noOut).toContain("big.bin UNSCANNED oversize-digest-mismatch")

    // No declaration at all — the pre-attestation refusal class is unchanged.
    const bare = join(root, "bare")
    mkdirSync(bare, { recursive: true })
    put(bare, "big.bin", big)
    const un = scan([bare])
    const unOut = `${un.stdout}\n${un.stderr}`
    expect(un.status, unOut).toBe(1)
    expect(unOut).toContain("big.bin UNSCANNED oversize")
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("REL-08-oversize-text-scanned: attestation never exempts text — a seeded secret in a declared file still flags", () => {
    const root = dir()
    // The regression case: an oversize text file carrying a vendor-key shape
    // returned ATTESTED with zero findings under the size exemption.
    const seeded = ["sk-", "proj-", "B".repeat(48)].join("")
    const text = `${"A".repeat(2 * 1024 * 1024)}\nkey is ${seeded} ok\n${"C".repeat(1024 * 1024)}`
    const digest = createHash("sha256").update(text).digest("hex")
    put(root, "big-text.bin", text)
    put(root, "manifest.json", JSON.stringify({ artifacts: { "big-text.bin": digest } }))
    const r = scan([root])
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out).toBe(1)
    expect(out).toContain("big-text.bin:2 OPENAI-KEY")
    expect(out).not.toContain("ATTESTED")

    // Clean oversize text is simply scanned — declared or not, it is never
    // attested, never refused.
    const clean = dir()
    const cleanText = "A".repeat(3 * 1024 * 1024)
    put(clean, "big-text.bin", cleanText)
    put(clean, "manifest.json", JSON.stringify({
      artifacts: { "big-text.bin": createHash("sha256").update(cleanText).digest("hex") },
    }))
    const r2 = scan([clean])
    const out2 = `${r2.stdout}\n${r2.stderr}`
    expect(r2.status, out2).toBe(0)
    expect(out2).toMatch(/scanned, 0 finding\(s\), 0 attested, 0 unscanned/)
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("REL-08-charset-literals: all-distinct alphabet constants are not secrets", () => {
    const b62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    const b64 = `${b62}+/`
    expect(scanContent(`const base62Chars = "${b62}"\n`)).toEqual([])
    expect(scanContent(`const base64Chars = "${b64}"\n`)).toEqual([])
    expect(scanContent(`const alphabet = "${b64}="\n`)).toEqual([])
    // Repeated characters keep the finding — the exemption is the
    // all-distinct shape, not entropy or length.
    expect(scanContent(`const x = "${SYNTH.assignmentValue}"\n`, "sample.ts")).toEqual([
      { path: "sample.ts", line: 1, rule: "HIGH-ENTROPY-ASSIGNMENT" },
    ])
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("REL-08-manifest-key-guard: traversal, absolute and drive keys are refused on every supported tuple", () => {
    const escapes = [
      "..\\..\\secret.bin",
      "..\\up.bin",
      "../x.bin",
      "a/../b.bin",
      "a\\..\\b.bin",
      "C:\\other\\x.bin",
      "C:/other/x.bin",
      "C:relative.bin",
      "\\\\server\\share\\x.bin",
      "\\rooted.bin",
      "/abs/x.bin",
      "~/x.bin",
      "..",
    ]
    for (const key of escapes) {
      expect(isManifestArtifactKeySafe(key), `key ${JSON.stringify(key)} must be refused`).toBe(false)
    }
    // The escape is real, not hypothetical: on both win32 tuples these keys
    // resolve outside the manifest directory, so the guard — never the host
    // platform — is what stops the attestation (CS-TEST-02).
    for (const target of SUPPORTED_TARGETS.filter((t) => platformOfTarget(t) === "win32")) {
      const p = pathFor(platformOfTarget(target) as "win32")
      const root = "C:\\repo\\vendor\\freebuff-sdk"
      for (const key of ["..\\..\\secret.bin", "C:\\other\\x.bin", "\\\\server\\share\\x.bin"]) {
        expect(
          p.resolve(root, key).startsWith(root),
          `${target}: ${JSON.stringify(key)} would escape the manifest dir unguarded`,
        ).toBe(false)
      }
    }
    for (const key of ["dist/index.mjs", "dist\\index.mjs", "a/b/c.txt", "bin.dat", "./dist/index.mjs"]) {
      expect(isManifestArtifactKeySafe(key), `key ${JSON.stringify(key)} must pass`).toBe(true)
    }
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("REL-08-manifest-key-guard-e2e: a refused key never attests and exotic filenames fail closed", () => {
    const root = dir()
    const blob = new Uint8Array(3 * 1024 * 1024)
    blob.fill(0x41)
    blob[10] = 0 // NUL in the head — genuinely binary, so attestation is the only pass.
    const digest = createHash("sha256").update(blob).digest("hex")

    // A `../` key naming a real in-root file resolves to it lexically — the
    // key guard alone keeps it out of attestedDigests, so the file falls
    // back to the undeclared refusal rather than passing on its own digest.
    const sub = join(root, "sub")
    mkdirSync(sub, { recursive: true })
    put(root, "escape.bin", blob)
    put(sub, "manifest.json", JSON.stringify({ artifacts: { "../escape.bin": digest } }))
    const r = scan([root])
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out).toBe(1)
    expect(out).toContain("escape.bin UNSCANNED oversize")
    expect(out).not.toContain("ATTESTED")

    // Win32-shaped names are legal POSIX filenames: they must refuse with a
    // verdict line, never crash the walk mid-scan.
    const odd = dir()
    put(odd, "..\\..\\escape.bin", blob)
    put(odd, "C:\\other\\x.bin", blob)
    put(
      odd,
      "manifest.json",
      JSON.stringify({ artifacts: { "..\\..\\escape.bin": digest, "C:\\other\\x.bin": digest } }),
    )
    const r2 = scan([odd])
    const out2 = `${r2.stdout}\n${r2.stderr}`
    expect(r2.status, out2).toBe(1)
    expect(out2).toContain("UNSCANNED")
    expect(out2).not.toMatch(/ATTESTED|ENOENT|realpath/)
  }, SECRET_SCANNER_TIMEOUT_MS)

  test("REL-16-shipped-source-and-tarball-clean: the npm-pack file set and unpacked tarball scan with zero false positives", () => {
    const work = dir()
    try {
      const treeDir = join(work, "tree")
      const packDir = join(work, "pack")
      const unpackDir = join(work, "unpack")
      mkdirSync(treeDir, { recursive: true })
      mkdirSync(packDir, { recursive: true })
      mkdirSync(unpackDir, { recursive: true })

      // The candidate tree is the tracked HEAD bytes — the same bytes the
      // release gate materializes. The scan boundary is the npm-pack file
      // set, never the whole repository: tooling/audit lanes stay out.
      const tarPath = join(work, "src.tar")
      const archive = spawnSync(
        "git",
        ["-C", REPO_ROOT, "archive", "--format=tar", "-o", tarPath, "HEAD"],
        { encoding: "utf8" }
      )
      expect(archive.status, archive.stderr).toBe(0)
      const untarSrc = spawnSync("tar", ["-xf", tarPath, "-C", treeDir], { encoding: "utf8" })
      expect(untarSrc.status, untarSrc.stderr).toBe(0)

      const dry = spawnSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
        cwd: treeDir,
        encoding: "utf8",
      })
      expect(dry.status, dry.stderr).toBe(0)
      // npm pack --json shape varies by npm version: an array of pack
      // entries, or an object keyed by package name. Probe both, like
      // shippingSourcePaths in scripts/release-gate.ts.
      const raw = JSON.parse(dry.stdout) as unknown
      const candidates: unknown[] = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object"
          ? Object.values(raw)
          : []
      const entry = [...candidates, raw].find(
        (c): c is { files: Array<{ path: string }> } =>
          !!c && typeof c === "object" && Array.isArray((c as { files?: unknown }).files),
      )
      const scanPaths = (entry?.files ?? []).map((f) => join(treeDir, f.path))
      expect(scanPaths.length).toBeGreaterThan(0)

      const pack = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", packDir], {
        cwd: treeDir,
        encoding: "utf8",
      })
      expect(pack.status, pack.stderr).toBe(0)
      const tgzName = pack.stdout.trim().split(/\r?\n/).pop() ?? ""
      expect(tgzName.endsWith(".tgz")).toBe(true)

      const untar = spawnSync("tar", ["-xzf", join(packDir, tgzName), "-C", unpackDir], {
        encoding: "utf8",
      })
      expect(untar.status, untar.stderr).toBe(0)

      const r = scan([...scanPaths, unpackDir, SCANNER, fileURLToPath(import.meta.url)])
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)

      // The vendored SDK artifact is oversize but 100% text: it is scanned
      // like any other file — never attested on size, never silently
      // omitted. Nothing in the shipped set may be attested or unscanned.
      const out = `${r.stdout}\n${r.stderr}`
      expect(out).not.toContain(" ATTESTED ")
      expect(out).not.toContain("UNSCANNED")
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, SECRET_SCANNER_TIMEOUT_MS)
})
