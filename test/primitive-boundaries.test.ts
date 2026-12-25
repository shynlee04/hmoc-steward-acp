import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import ts from "typescript"
import { BASELINE_TIMEOUT_MS } from "./support/timeouts"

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

  const FACET_OWNERS = new Set([
    "src/acp-session-catalog.ts",
    "src/acp-session-core.ts",
    "src/core/catalog-types.ts",
    "src/harnesses/devin/profile.ts",
    "src/harnesses/antigravity/profile.ts",
    "src/harnesses/claude-acp/profile.ts",
    "src/harnesses/cursor/profile.ts",
    "src/harnesses/github-copilot/profile.ts",
  ])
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
    const privateCheckout = existsSync(resolve(".publicignore"))
    if (privateCheckout) {
      for (const rel of ["scripts/local-build.mjs", "test/development-baseline.test.ts"]) {
        expect(existsSync(resolve(rel)), `private checkout must retain ${rel}`).toBe(true)
      }
    }
    // CS-SEAM-01 — the gate must list the real .mjs entrypoints; the old
    // src-only .ts(x) filter let the installer read process.platform raw.
    const rels = scanFiles().map((f) => f.rel)
    const expected = [
      "bin/hmoc-steward-acp.mjs",
      "scripts/scan-secrets.ts",
      "native-delegate-provider.mjs",
      "src/cross-os-platform.mjs",
      ...(privateCheckout ? ["scripts/local-build.mjs"] : []),
    ]
    for (const rel of expected) {
      expect(rels).toContain(rel)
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

  test("bans hardcoded effort-facet option ids outside src/core/catalog-types.ts, src/acp-session-core.ts, src/acp-session-catalog.ts, and vertical harness profiles", () => {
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
