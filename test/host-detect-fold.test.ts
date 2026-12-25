// SET-28 repair (standards finding 1): the detection fold's pure leaves —
// version-report parse, verdict pairing, documented version surfaces and
// shipped tested baselines — live once in src/host-detect-fold.mjs. The
// installer bin and TypeScript callers consume the .mjs directly: one
// evaluator, never a second copy.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  ACP_VERSION_SURFACES,
  CLI_VERSION_SURFACES,
  HARNESS_ACP_RESOLUTION,
  TESTED_BASELINES,
  UNVERIFIED_SURFACE,
  declaredAcpVersionFor,
  formatMissingHarnessHint,
  parseVersionReport,
  verdictOf,
} from "../src/host-detect-fold.mjs"
import { HARNESS_MANAGED_ARTIFACTS } from "../src/harness-descriptors.mjs"
import { ANTIGRAVITY_REGISTRY } from "../src/harness-antigravity"

const INSTALLER = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))

describe("host-detect-fold: the fold's pure leaves are owned once", () => {
  test("parseVersionReport: a devin-style report, a vendor prefix and bare semver yield the version token; noise is null", () => {
    expect(parseVersionReport("devin 3000.12.43 (517d03d73926)\n")).toBe("3000.12.43")
    expect(parseVersionReport("opencode v2.2.7\n")).toBe("2.2.7")
    expect(parseVersionReport("\n\n  2.1.4  \n")).toBe("2.1.4")
    expect(parseVersionReport("1.2.3~rc1+\n")).toBe("1.2.3~rc1")
    expect(parseVersionReport("no version token here\n")).toBeNull()
    expect(parseVersionReport("")).toBeNull()
  })

  test("version surfaces: devin/claude-acp/cursor/github-copilot probe --version, antigravity probes agy --version, an unlisted id is an unverified recipe", () => {
    expect(ACP_VERSION_SURFACES.devin).toEqual({ kind: "argv", argv: ["--version"] })
    expect(ACP_VERSION_SURFACES["claude-acp"]).toEqual({ kind: "argv", argv: ["--version"] })
    expect(ACP_VERSION_SURFACES.cursor).toEqual({ kind: "argv", argv: ["--version"] })
    expect(ACP_VERSION_SURFACES["github-copilot"]).toEqual({ kind: "argv", argv: ["--version"] })
    expect(ACP_VERSION_SURFACES.antigravity).toEqual({ kind: "argv", argv: ["--version"] })
    expect("freebuff" in ACP_VERSION_SURFACES).toBe(false)
    expect(ACP_VERSION_SURFACES["stranger"] ?? UNVERIFIED_SURFACE).toEqual({
      kind: "none",
      reason: "unverified-version-recipe",
    })
    // The CLI companion table is its own surface family — agy and cursor-agent are probed.
    expect(CLI_VERSION_SURFACES.antigravity).toEqual({ kind: "argv", argv: ["--version"] })
    expect(CLI_VERSION_SURFACES.cursor).toEqual({ kind: "argv", argv: ["--version"] })
    expect(CLI_VERSION_SURFACES["stranger"] ?? UNVERIFIED_SURFACE).toEqual(UNVERIFIED_SURFACE)
  })

  test("verdictOf: equal fields are consistent, differing fields name every disagreeing pair, fewer than two are unverified", () => {
    expect(verdictOf({ detected: "1.4.3", declared: "1.4.3", testedBaseline: "1.4.3" })).toEqual({
      verdict: "consistent",
    })
    expect(verdictOf({ detected: null, declared: "1.4.3", testedBaseline: "1.4.3" })).toEqual({
      verdict: "consistent",
    })
    expect(verdictOf({ detected: "3000.12.43", declared: "3000.12.0", testedBaseline: "3000.12.43" })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared", "declared-testedBaseline"],
    })
    expect(verdictOf({ detected: "1", declared: "2", testedBaseline: "3" })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared", "detected-testedBaseline", "declared-testedBaseline"],
    })
    expect(verdictOf({ detected: "1.0.0", declared: null, testedBaseline: null })).toEqual({
      verdict: "unverified",
    })
    expect(verdictOf({ detected: null, declared: null, testedBaseline: null })).toEqual({
      verdict: "unverified",
    })
  })

  test("verdictOf: Cursor build-suffix reports match the declared release pin without conflating prereleases or differing SHAs", () => {
    expect(verdictOf({ detected: "2026.12.02-5c6ebdc", declared: "2026.12.02", testedBaseline: null })).toEqual({
      verdict: "consistent",
    })
    expect(verdictOf({ detected: "2026.12.02+build.42", declared: "2026.12.02", testedBaseline: null })).toEqual({
      verdict: "consistent",
    })
    expect(verdictOf({ detected: "2026.12.01-5c6ebdc", declared: "2026.12.02", testedBaseline: null })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared"],
    })
    expect(verdictOf({ detected: "2026.12.02-5c6ebdc", declared: "2026.12.02-abcdef1", testedBaseline: null })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared"],
    })
    expect(verdictOf({ detected: "2.1.4-beta.1", declared: "2.1.4", testedBaseline: null })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared"],
    })
    expect(verdictOf({ detected: "1.2.3-rc.1", declared: "1.2.3", testedBaseline: null })).toEqual({
      verdict: "mismatch",
      disagreement: ["detected-declared"],
    })
  })

  test("the shipped baseline map carries the registry pin — pinned equal to the profile's declared version, never a second spelling", () => {
    expect(TESTED_BASELINES.antigravity).toBe(ANTIGRAVITY_REGISTRY.version)
    expect(TESTED_BASELINES.devin).toBeUndefined()
  })

  test("prototype-chain keys never leak through descriptor records or fold lookups", () => {
    expect(Object.getPrototypeOf(ACP_VERSION_SURFACES)).toBeNull()
    expect(Object.getPrototypeOf(CLI_VERSION_SURFACES)).toBeNull()
    expect(Object.getPrototypeOf(TESTED_BASELINES)).toBeNull()
    expect(Object.getPrototypeOf(HARNESS_ACP_RESOLUTION)).toBeNull()
    expect(Object.getPrototypeOf(HARNESS_MANAGED_ARTIFACTS)).toBeNull()
    for (const key of ["constructor", "toString", "__proto__"] as const) {
      expect(Object.hasOwn(ACP_VERSION_SURFACES, key), key).toBe(false)
      expect(Object.hasOwn(TESTED_BASELINES, key), key).toBe(false)
      expect(Object.hasOwn(HARNESS_ACP_RESOLUTION, key), key).toBe(false)
      expect(Object.hasOwn(HARNESS_MANAGED_ARTIFACTS, key), key).toBe(false)
      expect(ACP_VERSION_SURFACES[key] ?? UNVERIFIED_SURFACE, key).toEqual(UNVERIFIED_SURFACE)
      expect(declaredAcpVersionFor(key), key).toBeNull()
      expect(declaredAcpVersionFor(key, "darwin", "arm64"), key).toBeNull()
      expect(declaredAcpVersionFor(key, "darwin", "arm64", "/usr/local/bin/agy"), key).toBeNull()
      expect(TESTED_BASELINES[key], key).toBeUndefined()
      expect(HARNESS_ACP_RESOLUTION[key], key).toBeUndefined()
      expect(HARNESS_MANAGED_ARTIFACTS[key], key).toBeUndefined()
      const hint = formatMissingHarnessHint(key, "linux")
      expect(hint.startsWith(`${key} (`), key).toBe(true)
      expect(hint, key).toContain(`no \`${key}\` on PATH`)
      expect(hint, key).not.toContain("managed")
      expect(hint, key).not.toContain("function")
    }
    const filteredHint = formatMissingHarnessHint("constructor", "linux", "custom-bin")
    expect(filteredHint).toContain("no `custom-bin` on PATH")
    expect(filteredHint).not.toContain("managed")
  })

  test("the installer imports the fold .mjs — no local mirror of the parse, verdict, surfaces or baselines", () => {
    const src = readFileSync(INSTALLER, "utf8")
    expect(src).toContain('from "../src/host-detect-fold.mjs"')
    // A re-introduced local evaluator fails here — the mirror names and
    // any const/function re-definition of the fold's leaves are banned.
    for (const banned of ["parseVersionReportBin", "BIN_ACP_SURFACES", "ENVELOPE_VERSION_TOKEN"]) {
      expect(src).not.toContain(banned)
    }
    expect(src).not.toMatch(
      /(?:const|function|let|var)\s+(?:parseVersionReport|verdictOf|ACP_VERSION_SURFACES|CLI_VERSION_SURFACES|UNVERIFIED_SURFACE|TESTED_BASELINES|VERSION_TOKEN)\b/,
    )
  })
})

// mjs ↔ d.mts parity — every runtime export is declared and every declared
// value export exists at runtime (the cross-os-platform precedent).
describe("host-detect-fold: declaration/implementation parity", () => {
  test("every .mjs runtime export is declared in .d.mts and vice versa", async () => {
    const impl = await import("../src/host-detect-fold.mjs")
    const declPath = fileURLToPath(new URL("../src/host-detect-fold.d.mts", import.meta.url))
    const declText = readFileSync(declPath, "utf8")
    const declaredValues = new Set(
      [...declText.matchAll(/^export\s+(?:const|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!),
    )
    const runtimeNames = new Set(Object.keys(impl))
    expect([...runtimeNames].filter((name) => !declaredValues.has(name))).toEqual([])
    expect([...declaredValues].filter((name) => !runtimeNames.has(name))).toEqual([])
  })
})
