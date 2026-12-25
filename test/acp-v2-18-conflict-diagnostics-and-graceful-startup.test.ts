import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { LOCAL_BUILD_TIMEOUT_MS } from "./support/timeouts"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import plugin from "../index"
import { scanContent } from "../scripts/scan-secrets"
import * as bridgeCatalogMod from "../src/delegation/bridge-catalog-port"
import { registerContextReplay } from "../src/delegation/context-replay"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { RUNTIME_PROFILES, cursorProfile, devinProfile } from "../src/harness-profile"
import { HARNESS_DIAGNOSTIC_LABELS } from "../src/harness-descriptors.mjs"
import { createNativeIntegrationBridge } from "../src/opencode/native-integration-bridge"
import { createOAuthIntegrationController } from "../src/opencode/oauth-integration"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"
import { createMemorySecretStore } from "./support/memory-secret-store"
import { mountPsychoscriptGui, nodeText } from "./support/psychoscript-gui"
import { parseSetupOptions, resolveOptionsBin, resolveOptionsBridgeMode } from "../src/project-options"
import { resolveCrossOsEnv } from "../src/cross-os-platform"
import { isPlainRecord } from "../src/protocol/plain-record"
import { STEWARD_PROVIDER_RPC } from "../src/protocol/provider-rpc"
import { hostDoubleCalls, hostDoubleProviderBase, hostStorage, pluginHostDouble } from "./support/plugin-host"
import {
  COMPAT_CONFLICT_ISSUE_URL,
  RECOVERABLE_FAULT_KINDS,
  TRUE_CONFLICT_KINDS,
  buildCompatConflictIssueUrl,
  buildRedactedDiagnosticsReport,
  classifyDiagnosticFault,
  formatDiagnosticsCliOutput,
  formatEditInvariantFailure,
  formatRedactedDiagnosticsMarkdown,
  isUnsupportedOptionalHookError,
  redactDiagnosticText,
  redactDiagnosticValue,
} from "../src/core/conflict-diagnostics.mjs"

const CONFLICT_DIAG_MJS = fileURLToPath(new URL("../src/core/conflict-diagnostics.mjs", import.meta.url))
const CONFLICT_DIAG_DMTS = fileURLToPath(new URL("../src/core/conflict-diagnostics.d.mts", import.meta.url))

// Synthesize test-only secret shapes dynamically so the test file itself stays clean under scan-secrets.
const syntheticAnthropicKeyTrailingDash = (): string =>
  ["sk", "ant", "api03", `${"A1b2C3d4E5f6G7h8I9j0".repeat(4)}xyz-`].join("-")
const syntheticOpenAiKeyTrailingDash = (): string =>
  ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2-"].join("-")
const syntheticJwtTrailingDash = (): string => [
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiIxMjM0NTY3ODkwIiwiZW1haWwiOiJhbGljZUBleGFtcGxlLmNvbSJ9",
  "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c-",
].join(".")
const syntheticOpenAiKey = (): string => ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2"].join("-")
const syntheticGithubToken = (): string => ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_")
const syntheticGithubPat = (): string => ["github", "pat", "11ABCDEFG0123456789_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"].join("_")
const syntheticXaiKey = (): string => ["xai", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("-")
const syntheticGoogleKey = (): string => ["AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("")
const syntheticGoogleOAuth = (): string => ["ya29", "a0AfH6SMC1234567890abcdef_ghij-klmn"].join(".")
const syntheticRawAuth = (): string => ["customraw", "secretvalue", "12345"].join("")
const syntheticBearerSecret = (): string => ["secret", "BearerTok", "9876543210"].join("")
const syntheticNpmToken = (): string => ["npm", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_")
const syntheticJwt = (): string => [
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiIxMjM0NTY3ODkwIiwiZW1haWwiOiJhbGljZUBleGFtcGxlLmNvbSJ9",
  "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
].join(".")

describe("ACP-V2-18 conflict-diagnostics: Node-importable pure classifier & redactor", () => {
  test("every .mjs runtime export is declared in .d.mts and vice versa, and plain Node.js imports it directly", async () => {
    const impl: Record<string, unknown> = await import("../src/core/conflict-diagnostics.mjs")
    const declText = readFileSync(CONFLICT_DIAG_DMTS, "utf8")
    const declaredValues = new Set(
      [...declText.matchAll(/^export\s+(?:const|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!),
    )
    const runtimeNames = new Set(Object.keys(impl))
    expect([...runtimeNames].filter((name) => !declaredValues.has(name))).toEqual([])
    expect([...declaredValues].filter((name) => !runtimeNames.has(name))).toEqual([])

    const nodeProbe = spawnSync(
      "node",
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(new URL("../src/core/conflict-diagnostics.mjs", import.meta.url).href)}); console.log(JSON.stringify({ url: m.COMPAT_CONFLICT_ISSUE_URL, exports: Object.keys(m).sort() }))`,
      ],
      { encoding: "utf8" },
    )
    expect(nodeProbe.status, nodeProbe.stderr).toBe(0)
    const parsed: unknown = JSON.parse(nodeProbe.stdout.trim())
    expect(parsed).toMatchObject({
      url: "https://github.com/shynlee04/hmoc-steward-acp/issues/new?template=harness_compat_conflict.yml",
    })
    expect(readFileSync(CONFLICT_DIAG_MJS, "utf8").split("\n").length).toBeLessThan(500)
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("classifies every true compatibility conflict with severity='true-conflict' and a prefilled harness_compat_conflict.yml issueUrl", () => {
    expect(TRUE_CONFLICT_KINDS).toEqual(
      expect.arrayContaining([
        "provider-collision",
        "host-contract-missing",
        "acp-protocol-incompatible",
        "mode-uri-unrecognized",
        "permission-hook-mismatch",
        "protocol-schema-mismatch",
        "jsonc-edit-invariant",
        "upstream-drift-conflict",
      ]),
    )
    for (const kind of TRUE_CONFLICT_KINDS) {
      const verdict = classifyDiagnosticFault({
        kind,
        harness: "cursor",
        provider: "cursor",
        owner: "npm:third-party-cursor",
        contract: "session.hook",
        opencodeVersion: "2.4.5",
        harnessVersion: "2.0.13",
        platform: "darwin",
        arch: "arm64",
        detail: `failure at /Users/alice/secret with ${syntheticOpenAiKey()}`,
        homeDir: "/Users/alice",
      })
      expect(verdict.severity).toBe("true-conflict")
      expect(verdict.isTrueConflict).toBe(true)
      expect(verdict.kind).toBe(kind)
      expect(verdict.issueUrl.startsWith(COMPAT_CONFLICT_ISSUE_URL)).toBe(true)
      expect(verdict.summary.length).toBeGreaterThan(0)
      expect(verdict.nextStep.length).toBeGreaterThan(0)
      expect(verdict.issueUrl).not.toContain("/Users/alice")
      expect(verdict.issueUrl).not.toContain(syntheticOpenAiKey())
      expect(verdict.detail ?? "").not.toContain("/Users/alice")
      expect(verdict.detail ?? "").not.toContain(syntheticOpenAiKey())
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("classifies every recoverable user/environment state with severity='recoverable' and issueUrl=undefined (NEVER emits GitHub issue URL)", () => {
    expect(RECOVERABLE_FAULT_KINDS).toEqual(
      expect.arrayContaining([
        "binary-missing",
        "missing-binary",
        "signed-out",
        "auth-required",
        "quota",
        "quota-exhausted",
        "user-denied",
        "network-transient",
        "workspace-excluded",
        "optional-hook-absent",
        "unknown-option-key",
      ]),
    )
    for (const kind of RECOVERABLE_FAULT_KINDS) {
      const verdict = classifyDiagnosticFault({
        kind,
        harness: "devin",
        detail: "local environment issue",
      })
      expect(verdict.severity).toBe("recoverable")
      expect(verdict.isTrueConflict).toBe(false)
      expect(verdict.issueUrl).toBeUndefined()
      expect(verdict.summary).not.toContain("github.com")
      expect(verdict.nextStep).not.toContain("github.com")
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("scrubs $HOME/$USERPROFILE paths, emails, auth headers, vendor tokens, JWTs, PEM headers, and credentialed URLs with zero scan-secrets findings", () => {
    const raw = [
      "mac=/Users/alice/.opencode/bin/opencode",
      "linux=/home/bob/.local/bin/devin",
      "win=C:\\Users\\carol\\AppData\\Local\\opencode\\opencode.exe",
      "wsl=/mnt/c/Users/dave/bin/agy.exe",
      "email=alice.dev@corp.example.com",
      `auth=Authorization: Bearer ${syntheticJwt()}`,
      "basic=Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==",
      `openai=${syntheticOpenAiKey()}`,
      `gh=${syntheticGithubToken()}`,
      `ghpat=${syntheticGithubPat()}`,
      `xai=${syntheticXaiKey()}`,
      `gkey=${syntheticGoogleKey()}`,
      `npm=${syntheticNpmToken()}`,
      "url=https://alice:s3cr3tPass!@proxy.internal.example/api?token=topsecret123456&api_key=mykey999&safe=1#access_token=fragsecret",
      [`-----BEGIN ${"RSA PRIVATE KEY"}-----`, "MIIEpAIBAAKCAQEA", `-----END ${"RSA PRIVATE KEY"}-----`].join("\n"),
    ].join("\n")

    const redacted = redactDiagnosticText(raw, {
      homeDir: "/Users/alice",
      env: { HOME: "/Users/alice", USERPROFILE: "C:\\Users\\carol" },
      platform: "darwin",
    })
    expect(redacted).toContain("<HOME>/.opencode/bin/opencode")
    expect(redacted).toContain("<HOME>/.local/bin/devin")
    expect(redacted).toContain("<HOME>\\AppData\\Local\\opencode\\opencode.exe")
    expect(redacted).toContain("<HOME>/bin/agy.exe")
    expect(redacted).not.toContain("/Users/alice")
    expect(redacted).not.toContain("/home/bob")
    expect(redacted).not.toContain("C:\\Users\\carol")
    expect(redacted).not.toContain("/mnt/c/Users/dave")
    expect(redacted).not.toContain("alice.dev@corp.example.com")
    expect(redacted).not.toContain("s3cr3tPass!")
    expect(redacted).not.toContain("topsecret123456")
    expect(redacted).not.toContain("mykey999")
    expect(redacted).not.toContain("fragsecret")
    expect(redacted).toContain("safe=1")
    expect(redacted).not.toContain("BEGIN RSA PRIVATE KEY")
    for (const secret of [
      syntheticOpenAiKey(),
      syntheticGithubToken(),
      syntheticGithubPat(),
      syntheticXaiKey(),
      syntheticGoogleKey(),
      syntheticNpmToken(),
      syntheticJwt(),
    ]) {
      expect(redacted).not.toContain(secret)
    }
    expect(scanContent(redacted, "redacted.txt")).toEqual([])

    const nested = redactDiagnosticValue(
      {
        path: "/Users/alice/project",
        nested: { apiKey: syntheticOpenAiKey(), note: "contact bob@example.org" },
      },
      { homeDir: "/Users/alice" },
    )
    expect(nested).toEqual({
      path: "<HOME>/project",
      nested: { apiKey: "<REDACTED>", note: "contact <REDACTED_EMAIL>" },
    })
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("buildCompatConflictIssueUrl maps WSL/OS/harness fields to harness_compat_conflict.yml dropdown values", () => {
    const url = buildCompatConflictIssueUrl({
      kind: "provider-collision",
      harness: "cursor",
      harnessLabels: HARNESS_DIAGNOSTIC_LABELS,
      opencodeVersion: "2.4.5",
      harnessVersion: "2.0.13",
      platform: "linux",
      arch: "x64",
      isWsl: true,
      title: "provider collision at /Users/alice",
      homeDir: "/Users/alice",
    })
    const parsed = new URL(url)
    expect(parsed.origin + parsed.pathname).toBe("https://github.com/shynlee04/hmoc-steward-acp/issues/new")
    expect(parsed.searchParams.get("template")).toBe("harness_compat_conflict.yml")
    expect(parsed.searchParams.get("conflict_kind")).toBe("provider-collision")
    expect(parsed.searchParams.get("os_arch")).toBe("WSL (Windows Subsystem for Linux)")
    expect(parsed.searchParams.get("harness")).toBe("Cursor / Grok Build (cursor)")
    expect(parsed.searchParams.get("opencode_version")).toBe("2.4.5")
    expect(parsed.searchParams.get("harness_version")).toBe("2.0.13")
    expect(parsed.searchParams.get("title")).not.toContain("/Users/alice")

    const unlabeled = new URL(buildCompatConflictIssueUrl({
      kind: "provider-collision",
      harness: "cursor",
      platform: "darwin",
      arch: "arm64",
    }))
    expect(unlabeled.searchParams.get("harness")).toBe("Multiple / Host Contract")

    const unknownHarness = new URL(buildCompatConflictIssueUrl({
      kind: "provider-collision",
      harness: "unknown-harness",
      harnessLabels: HARNESS_DIAGNOSTIC_LABELS,
      platform: "darwin",
      arch: "arm64",
    }))
    expect(unknownHarness.searchParams.get("harness")).toBe("Multiple / Host Contract")
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("buildRedactedDiagnosticsReport and formatRedactedDiagnosticsMarkdown omit issueUrl on recoverable-only reports and emit it on true conflicts", () => {
    const cleanReport = buildRedactedDiagnosticsReport(
      {
        package: { name: "hmoc-steward-acp", version: "0.7.0" },
        host: { platform: "darwin", arch: "arm64", target: "darwin-arm64", isWsl: false, nodeVersion: "22.0.0", bunVersion: null },
        opencode: { resolved: "/Users/alice/.opencode/bin/opencode", detected: "2.4.5", supported: true, range: ">=2.1.4 <3", status: "supported", desktop: { status: "unknown", reason: "no-desktop-evidence", apps: [] } },
        harnesses: [
          { id: "devin", path: "/Users/alice/.local/bin/devin", detected: "3000.16.16", detectedDetail: "probed", declared: null, testedBaseline: null, verdict: "unverified" },
          { id: "cursor", path: null, detected: null, detectedDetail: "unresolved-binary", declared: null, testedBaseline: null, verdict: "unverified" },
        ],
      },
      { homeDir: "/Users/alice" },
    )
    expect(cleanReport.trueConflicts).toEqual([])
    expect(cleanReport.issueUrl).toBeUndefined()
    expect(cleanReport.recoverableStates.some((s) => s.kind === "binary-missing" && s.harness === "cursor")).toBe(true)
    const cleanMd = formatRedactedDiagnosticsMarkdown(cleanReport)
    expect(cleanMd).not.toContain("harness_compat_conflict.yml")
    expect(cleanMd).not.toContain("/Users/alice")
    expect(scanContent(cleanMd, "clean-report.md")).toEqual([])

    const conflictReport = buildRedactedDiagnosticsReport(
      {
        package: { name: "hmoc-steward-acp", version: "0.7.0" },
        host: { platform: "darwin", arch: "arm64", target: "darwin-arm64", isWsl: false, nodeVersion: "22.0.0", bunVersion: null },
        opencode: { resolved: "/Users/alice/.opencode/bin/opencode", detected: "3.0.0", supported: false, range: ">=2.1.4 <3", status: "unsupported", desktop: { status: "unknown", reason: "no-desktop-evidence", apps: [] } },
        harnesses: [],
      },
      { homeDir: "/Users/alice" },
    )
    expect(conflictReport.trueConflicts).toHaveLength(1)
    expect(conflictReport.trueConflicts[0]?.kind).toBe("host-contract-missing")
    expect(conflictReport.issueUrl?.startsWith(COMPAT_CONFLICT_ISSUE_URL)).toBe(true)
    const conflictMd = formatRedactedDiagnosticsMarkdown(conflictReport)
    expect(conflictMd).toContain("harness_compat_conflict.yml")
    expect(conflictMd).not.toContain("/Users/alice")
    expect(scanContent(conflictMd, "conflict-report.md")).toEqual([])
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("redacts file:// home URIs without explicit homeDir, ya29/case-insensitive bearer/raw Authorization headers, and custom Windows homeDir inside JSON fences", () => {
    const fileUriText = [
      "mac=" + ["file", ":///Users/alice/my-plugin.mjs"].join(""),
      "local=" + ["file", "://localhost/home/bob/p.mjs"].join(""),
      "wsl=" + ["file", ":///mnt/c/Users/dave/p.mjs"].join(""),
      "win=" + ["file", ":///C:/Users/carol/p.mjs"].join(""),
    ].join(" ")
    const redactedFileUris = redactDiagnosticText(fileUriText)
    expect(redactedFileUris).not.toContain("/Users/alice")
    expect(redactedFileUris).not.toContain("/home/bob")
    expect(redactedFileUris).not.toContain("/mnt/c/Users/dave")
    expect(redactedFileUris).not.toContain("C:/Users/carol")
    expect(redactedFileUris).toContain("file://<HOME>/my-plugin.mjs")
    expect(redactedFileUris).toContain("file://localhost<HOME>/p.mjs")
    expect(redactedFileUris).toContain("file://<HOME>/p.mjs")
    expect(redactedFileUris).not.toContain("file:///C:")
    expect(redactedFileUris).not.toContain("file:///<HOME>")
    expect(redactedFileUris).toContain("win=file://<HOME>/p.mjs")

    // encodeURI home variants with spaces on macOS and Windows.
    const encodedUriText = [
      "mac=" + ["file", ":///Users/alice%20smith/project/a.ts"].join(""),
      "win=" + ["file", ":///C:/Users/carol%20jones/project/b.ts"].join(""),
    ].join(" ")
    const redactedEncodedMac = redactDiagnosticText(encodedUriText, { homeDir: "/Users/alice smith", platform: "darwin" })
    expect(redactedEncodedMac).toContain("mac=file://<HOME>/project/a.ts")
    expect(redactedEncodedMac).not.toContain("alice%20smith")
    const redactedEncodedWin = redactDiagnosticText(encodedUriText, { homeDir: "C:\\Users\\carol jones", platform: "win32" })
    expect(redactedEncodedWin).toContain("win=file://<HOME>/project/b.ts")
    expect(redactedEncodedWin).not.toContain("carol%20jones")

    // Token boundaries aligned with scan-secrets: prefixed sk-ant / eyJ and trailing '-' tokens never leak.
    const antKey = syntheticAnthropicKeyTrailingDash()
    const openaiDash = syntheticOpenAiKeyTrailingDash()
    const jwtDash = syntheticJwtTrailingDash()
    const ya29Dash = `${syntheticGoogleOAuth()}-`
    const boundaryPayload = [
      `prefixed_ant=tok_${antKey} tail`,
      `prefixed_jwt=tok_${jwtDash} tail`,
      `openai_dash=${openaiDash} tail`,
      `ya29_dash=${ya29Dash} tail`,
    ].join("\n")
    const redactedBoundaries = redactDiagnosticText(boundaryPayload)
    expect(redactedBoundaries).not.toContain(antKey)
    expect(redactedBoundaries).not.toContain(openaiDash)
    expect(redactedBoundaries).not.toContain(jwtDash)
    expect(redactedBoundaries).not.toContain(ya29Dash)
    expect(redactedBoundaries).not.toContain("<REDACTED_TOKEN>-")
    expect(scanContent(redactedBoundaries, "boundary-redacted.txt")).toEqual([])

    // Hash-route queries (#callback?sig=...&token=...) redact cleanly while preserving route and safe params.
    const hashUrl = "url=https://app.example.com/oauth#callback?sig=abc123&token=short1&safe=1"
    const redactedHashUrl = redactDiagnosticText(hashUrl)
    expect(redactedHashUrl).toBe("url=https://app.example.com/oauth#callback?sig=REDACTED&token=REDACTED&safe=1")
    expect(redactedHashUrl).not.toContain("abc123")
    expect(redactedHashUrl).not.toContain("short1")

    const oauthTok = syntheticGoogleOAuth()
    const rawAuth = syntheticRawAuth()
    const bearerTok = syntheticBearerSecret()
    const authPayload = [
      `oauth=${oauthTok}`,
      `lower=bearer ${bearerTok}`,
      `rawHeader=Authorization: ${rawAuth}`,
      `assign=authorization=${rawAuth}`,
    ].join("\n")
    const redactedAuth = redactDiagnosticText(authPayload)
    expect(redactedAuth).not.toContain(oauthTok)
    expect(redactedAuth).not.toContain(bearerTok)
    expect(redactedAuth).not.toContain(rawAuth)
    expect(redactedAuth).toContain("oauth=<REDACTED_TOKEN>")
    expect(redactedAuth).toContain("lower=Bearer <REDACTED>")
    expect(redactedAuth).toContain("rawHeader=Authorization: <REDACTED>")
    expect(redactedAuth).toContain("assign=authorization=<REDACTED>")
    expect(scanContent(redactedAuth, "auth-redacted.txt")).toEqual([])

    const customWinHome = "D:\\Profiles\\Alice"
    const rawWinReport = {
      schemaVersion: 1 as const,
      package: { name: "hmoc-steward-acp", version: "0.7.0" },
      host: { platform: "win32", arch: "x64", target: "win32-x64", isWsl: false, nodeVersion: "22.0.0", bunVersion: null },
      opencode: {
        resolved: `${customWinHome}\\AppData\\Local\\opencode.exe`,
        detected: "2.4.5",
        supported: true,
        range: ">=2.1.4 <3",
        status: "supported" as const,
        desktop: { status: "unknown" as const, reason: "no-desktop-evidence", apps: [] },
      },
      harnesses: [
        {
          id: "devin",
          path: `${customWinHome}\\bin\\devin.exe`,
          detected: "3000.16.16",
          detectedDetail: "probed",
          declared: null,
          testedBaseline: null,
          verdict: "unverified",
        },
      ],
      trueConflicts: [],
      recoverableStates: [],
    }
    const winMd = formatRedactedDiagnosticsMarkdown(rawWinReport, { homeDir: customWinHome, platform: "win32" })
    expect(winMd).not.toContain("D:\\Profiles\\Alice")
    expect(winMd).not.toContain("D:\\\\Profiles\\\\Alice")
    expect(winMd).not.toContain("Profiles")
    expect(winMd).toContain("<HOME>")
    expect(scanContent(winMd, "win-report.md")).toEqual([])
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("isUnsupportedOptionalHookError accepts explicit unsupported/absent hook codes and messages while rejecting transport/lifecycle and generic errors", () => {
    for (const supported of [
      Object.assign(new Error("hook missing"), { code: "ENOTSUP" }),
      Object.assign(new Error("hook missing"), { code: "ERR_UNSUPPORTED" }),
      Object.assign(new Error("hook missing"), { code: "UNSUPPORTED_HOOK" }),
      Object.assign(new Error("hook missing"), { code: "UNKNOWN_HOOK" }),
      Object.assign(new Error("hook missing"), { name: "UnsupportedOperation" }),
      Object.assign(new Error("hook missing"), { name: "NotImplementedError" }),
      Object.assign(new Error("hook missing"), { name: "NotSupportedError" }),
      new Error("unsupported hook: fork"),
      new Error("unknown session hook generate"),
      new Error("unrecognized hook name"),
      new Error("session.hook('fork') is not supported by this host"),
      new Error("hook not implemented"),
      new Error("invalid hook: generate"),
    ]) {
      expect(isUnsupportedOptionalHookError(supported)).toBe(true)
    }

    for (const failClosed of [
      new Error("ECONNREFUSED: host IPC socket closed"),
      Object.assign(new Error("unsupported hook: fork"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("unsupported hook: generate"), { code: "ECONNRESET" }),
      Object.assign(new Error("not supported"), { code: "ETIMEDOUT" }),
      Object.assign(new Error("unknown hook"), { code: "EPIPE" }),
      Object.assign(new Error("not supported"), { name: "AbortError" }),
      Object.assign(new Error("not supported"), { name: "TimeoutError" }),
      new Error("database locked"),
      new TypeError("cannot read properties of undefined"),
      null,
      undefined,
      {},
    ]) {
      expect(isUnsupportedOptionalHookError(failClosed)).toBe(false)
    }
  }, LOCAL_BUILD_TIMEOUT_MS)
})

describe("ACP-V2-18 project-options: warn-and-ignore unknown future keys while keeping retired/conflicting keys fail-closed", () => {
  test("warns and ignores unknown future top-level and harnesses.<id>.* keys without throwing", () => {
    const parsed = parseSetupOptions({
      futureTopLevelFlag: true,
      experimentalHint: "beta",
      harnesses: {
        devin: {
          bin: "/opt/devin",
          bridge: "same-provider",
          futureTimeoutMs: 5000,
          experimentalMode: "fast",
        },
        cursor: {
          futureOption: { nested: true },
        },
      },
    })
    expect(resolveOptionsBin(parsed, "devin", "devin_bin")).toBe("/opt/devin")
    expect(resolveOptionsBridgeMode(parsed, "devin")).toBe("same-provider")
    expect(parsed.otherKeys).toEqual(["experimentalHint", "futureTopLevelFlag"])
    expect(parsed.warnings.some((w) => w.includes("futureTopLevelFlag"))).toBe(true)
    expect(parsed.warnings.some((w) => w.includes("experimentalHint"))).toBe(true)
    expect(parsed.warnings.some((w) => w.includes("harnesses.devin.futureTimeoutMs"))).toBe(true)
    expect(parsed.warnings.some((w) => w.includes("harnesses.devin.experimentalMode"))).toBe(true)
    expect(parsed.warnings.some((w) => w.includes("harnesses.cursor.futureOption"))).toBe(true)
    for (const warning of parsed.warnings) {
      expect(warning).not.toContain("github.com")
      expect(warning).not.toContain("harness_compat_conflict.yml")
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("continues to refuse retired keys and conflicting alias bins fail-closed", () => {
    for (const retired of [
      { delegate_model: "swe-2" },
      { delegate_custom_future: "x" },
      { harness_rank: ["devin"] },
      { harness_custom_retired: true },
      { harnesses: { devin: { thinking: "high" } } },
      { harnesses: { devin: { enabled: false } } },
      { harnesses: { devin: { permissionPolicy: "ask" } } },
    ]) {
      expect(() => parseSetupOptions(retired)).toThrow("is retired")
    }
    expect(() => parseSetupOptions({ devin_bin: "/a", harnesses: { devin: { bin: "/b" } } })).toThrow("conflicts with")
    expect(() =>
      parseSetupOptions({ harnesses: { claude: { bin: "/a" }, "claude-acp": { bin: "/b" } } }),
    ).toThrow("conflicts with")
  }, LOCAL_BUILD_TIMEOUT_MS)
})

describe("ACP-V2-18 graceful server startup: collision isolation and optional hook degradation", () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => void | Promise<void>> = []
  const spies: Array<{ mockRestore(): void }> = []
  let hadBridgeLog = false
  let savedBridgeLog: string | undefined
  let hadHome = false
  let savedHome: string | undefined

  const setBridgeLog = (logPath: string): void => {
    if (!hadBridgeLog) {
      hadBridgeLog = "ND_BRIDGE_LOG" in process.env
      savedBridgeLog = process.env.ND_BRIDGE_LOG
    }
    process.env.ND_BRIDGE_LOG = logPath
  }

  const setTestHome = (homePath: string): void => {
    if (!hadHome) {
      hadHome = "HOME" in process.env
      savedHome = process.env.HOME
    }
    process.env.HOME = homePath
  }

  const readJournalLines = (logPath: string): ReadonlyArray<Record<string, unknown>> =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const parsed: unknown = JSON.parse(line)
        if (!isPlainRecord(parsed)) throw new Error(`expected JSON object line, got ${line}`)
        return parsed
      })

  afterEach(async () => {
    for (const spy of spies.splice(0)) spy.mockRestore()
    for (const cleanup of cleanups.splice(0).reverse()) await Promise.resolve(cleanup()).catch(() => {})
    if (hadBridgeLog) process.env.ND_BRIDGE_LOG = savedBridgeLog
    else delete process.env.ND_BRIDGE_LOG
    hadBridgeLog = false
    savedBridgeLog = undefined
    if (hadHome) process.env.HOME = savedHome
    else delete process.env.HOME
    hadHome = false
    savedHome = undefined
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  test("a colliding third-party 'cursor' provider isolates ONLY cursor, records a provider-collision true-conflict diagnostic with issue URL, and mounts the remaining 4 healthy Harnesses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-v2-18-collision-"))
    tempDirs.push(dir)
    const logPath = join(dir, "bridge.ndjson")
    setBridgeLog(logPath)
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    spies.push(warnSpy)

    const host = pluginHostDouble({ directory: dir })
    const externalCursor = {
      provider: { id: "cursor", name: "Third-Party Cursor", package: "npm:third-party-cursor" },
      models: new Map([["external-composer", { id: "external-composer" }]]),
    }
    hostDoubleProviderBase(host.context).set("cursor", externalCursor)

    const teardown = await plugin.setup(host.context)
    if (typeof teardown === "function") cleanups.push(teardown)

    // External cursor record stays completely untouched, with zero Steward language/agent rows for cursor.
    expect(hostDoubleProviderBase(host.context).get("cursor")).toBe(externalCursor)
    expect(host.languages.has("cursor")).toBe(false)
    expect(hostDoubleCalls(host.context).agentRows.has("cursor-delegate")).toBe(false)

    // The remaining 4 healthy Harnesses are mounted and operational.
    expect([...host.languages.keys()].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "devin",
      "github-copilot-acp",
    ])
    for (const providerId of ["antigravity", "claude-acp", "devin", "github-copilot-acp"]) {
      expect(host.providers.has(providerId)).toBe(true)
    }

    // Both console.warn and ND_BRIDGE_LOG carry the true-conflict diagnostic and issue URL.
    const warned = warnSpy.mock.calls.flat().map(String).join("\n")
    expect(warned).toContain("provider-collision")
    expect(warned).toContain("harness_compat_conflict.yml")

    const entries = readJournalLines(logPath)
    const collisionRow = entries.find((row) => row["event"] === "provider-collision")
    expect(collisionRow).toBeDefined()
    expect(collisionRow?.["severity"]).toBe("true-conflict")
    expect(collisionRow?.["harness"]).toBe("cursor")
    expect(collisionRow?.["provider"]).toBe("cursor")
    expect(String(collisionRow?.["issueUrl"] ?? "")).toContain(COMPAT_CONFLICT_ISSUE_URL)
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("a colliding external 'cursor' provider never mutates ctx.integration or Steward KV and is omitted from STEWARD_PROVIDER_RPC providers.list (pre-scan and late collision)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-v2-18-integration-iso-"))
    tempDirs.push(dir)
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    spies.push(warnSpy)

    const attachRecordingIntegration = (ctx: object) => {
      const updatedIds: string[] = []
      const methodIds: string[] = []
      const getIds: string[] = []
      const activeNames = new Map<string, string>()
      const activeMethods = new Map<string, number>()
      const transforms: Array<(editor: {
        update: (id: string, mutate: (entry: Record<string, unknown>) => void) => void
        method: { update: (entry: { readonly integrationID: string }) => void }
      }) => void> = []
      const replay = (): void => {
        activeNames.clear()
        activeMethods.clear()
        for (const fn of transforms) {
          fn({
            update: (id, mutate) => {
              updatedIds.push(id)
              const entry: Record<string, unknown> = {}
              mutate(entry)
              if (typeof entry["name"] === "string") activeNames.set(id, entry["name"])
            },
            method: {
              update: (entry) => {
                methodIds.push(entry.integrationID)
                activeMethods.set(entry.integrationID, (activeMethods.get(entry.integrationID) ?? 0) + 1)
              },
            },
          })
        }
      }
      Reflect.set(ctx, "integration", {
        transform: async (fn: (editor: {
          update: (id: string, mutate: (entry: Record<string, unknown>) => void) => void
          method: { update: (entry: { readonly integrationID: string }) => void }
        }) => void) => {
          transforms.push(fn)
          replay()
          return {
            dispose: async () => {
              const idx = transforms.indexOf(fn)
              if (idx >= 0) transforms.splice(idx, 1)
            },
          }
        },
        reload: async () => {
          replay()
        },
        get: async ({ integrationID }: { readonly integrationID: string }) => {
          getIds.push(integrationID)
          return { data: { id: integrationID, connections: [] } }
        },
        list: async () => ({ data: [] }),
      })
      return { updatedIds, methodIds, getIds, activeNames, activeMethods }
    }

    const origBridgeCatalogPort = bridgeCatalogMod.bridgeCatalogPort
    const capturedCatalogPorts: Array<ReturnType<typeof bridgeCatalogMod.bridgeCatalogPort>> = []
    const catalogSpy = spyOn(bridgeCatalogMod, "bridgeCatalogPort").mockImplementation((ctx, osEnv, profiles) => {
      const port = origBridgeCatalogPort(ctx, osEnv, profiles)
      capturedCatalogPorts.push(port)
      return port
    })
    spies.push(catalogSpy)

    // Pre-scan collision: external cursor is visible to ctx.provider.get.
    const host = pluginHostDouble({ directory: dir })
    const rec = attachRecordingIntegration(host.context)
    hostDoubleProviderBase(host.context).set("cursor", {
      provider: { id: "cursor", name: "External Cursor", package: "npm:third-party-cursor" },
      models: new Map([["ext", { id: "ext" }]]),
    })

    const teardown = await plugin.setup(host.context)
    if (typeof teardown === "function") cleanups.push(teardown)

    // Prove recording channel is live on the 4 healthy providers while cursor is untouched.
    expect(rec.updatedIds.sort()).toEqual(["antigravity", "claude-acp", "devin", "github-copilot-acp"])
    expect(new Set(rec.methodIds)).toEqual(new Set(["antigravity", "claude-acp", "devin", "github-copilot-acp"]))
    expect(rec.activeNames.has("cursor")).toBe(false)
    expect(rec.activeMethods.has("cursor")).toBe(false)
    expect(rec.getIds).not.toContain("cursor")
    expect(rec.getIds).toContain("devin")
    expect(host.storage.map.has("auth-state/cursor")).toBe(false)

    // bridgeCatalog for mounted providers omits skipped colliding cursor.
    expect(capturedCatalogPorts.length).toBe(4)
    const preScanCatalog = await capturedCatalogPorts[0]!("ses_pre_scan")
    expect(preScanCatalog.profiles.map((p) => p.id).sort()).toEqual([
      "antigravity",
      "claude-acp",
      "devin",
      "github-copilot",
    ])

    // providers.list RPC omits skipped colliding cursor.
    const rpc = host.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
    expect(rpc).toBeDefined()
    const listHandler = rpc?.handlers["providers.list"]
    expect(typeof listHandler).toBe("function")
    const listRes: unknown = await listHandler?.(
      { scope: { kind: "project", directory: dir } },
      { signal: new AbortController().signal, error: (k: string, m: string) => ({ error: k, message: m }) },
    )
    expect(isPlainRecord(listRes)).toBe(true)
    const providers = isPlainRecord(listRes) && Array.isArray(listRes["providers"]) ? listRes["providers"] : []
    const listedIds = providers
      .map((entry) => (isPlainRecord(entry) && typeof entry["harnessId"] === "string" ? entry["harnessId"] : ""))
      .sort()
    expect(listedIds).toEqual(["antigravity", "claude-acp", "devin", "github-copilot"])

    // Late model.transform collision: ctx.provider.get hides cursor and provider.transform does not collide,
    // then ctx.model.transform exposes external cursor ownership and throws ProviderCollisionError.
    capturedCatalogPorts.length = 0
    const lateHost = pluginHostDouble({ directory: dir })
    const lateRec = attachRecordingIntegration(lateHost.context)
    Reflect.set(lateHost.context.provider, "get", async () => ({ data: undefined }))
    Reflect.set(lateHost.context.model, "transform", async (fn: (editor: {
      provider: { get: (id: string) => { provider: Record<string, unknown> } | undefined }
    }) => void) => {
      fn({
        provider: {
          get: (id: string) =>
            id === "cursor"
              ? { provider: { id: "cursor", name: "External Cursor", package: "npm:third-party-cursor" } }
              : undefined,
        },
      })
      return { dispose: async () => {} }
    })
    const lateTeardown = await plugin.setup(lateHost.context)
    if (typeof lateTeardown === "function") cleanups.push(lateTeardown)

    // After late collision reload, committed integration leaves cursor untouched and omits cursor from subsequent events.
    expect(lateRec.activeNames.has("cursor")).toBe(false)
    expect(lateRec.activeMethods.has("cursor")).toBe(false)
    expect(lateRec.activeNames.has("devin")).toBe(true)

    const getsBeforeEvent = lateRec.getIds.length
    lateHost.emitEvent({ type: "credential.updated", data: { integrationID: "cursor" } })
    lateHost.emitEvent({ type: "credential.switched", data: {} })
    await Bun.sleep(25)
    expect(lateRec.getIds.slice(getsBeforeEvent)).not.toContain("cursor")
    expect(lateRec.getIds.slice(getsBeforeEvent)).toContain("devin")

    // bridgeCatalog captured on devin (mounted BEFORE cursor collided!) reflects mountedProfiles without cursor.
    expect(capturedCatalogPorts.length).toBeGreaterThanOrEqual(4)
    const lateCatalog = await capturedCatalogPorts[0]!("ses_late_collision")
    expect(lateCatalog.profiles.map((p) => p.id).sort()).toEqual([
      "antigravity",
      "claude-acp",
      "devin",
      "github-copilot",
    ])

    const lateRpc = lateHost.rpcRegistrations.get(STEWARD_PROVIDER_RPC.id)
    const lateListRes: unknown = await lateRpc?.handlers["providers.list"]?.(
      { scope: { kind: "project", directory: dir } },
      { signal: new AbortController().signal, error: (k: string, m: string) => ({ error: k, message: m }) },
    )
    const lateProviders = isPlainRecord(lateListRes) && Array.isArray(lateListRes["providers"]) ? lateListRes["providers"] : []
    const lateListedIds = lateProviders
      .map((entry) => (isPlainRecord(entry) && typeof entry["harnessId"] === "string" ? entry["harnessId"] : ""))
      .sort()
    expect(lateListedIds).toEqual(["antigravity", "claude-acp", "devin", "github-copilot"])
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("createNativeIntegrationBridge honors live isExcluded predicate across transform replay, handleEvent, reconcileHarness, and reconcileAll", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-v2-18-bridge-excluded-"))
    tempDirs.push(dir)
    const excluded = new Set<string>()
    const osEnv = resolveCrossOsEnv({ platform: "darwin", arch: "arm64", homedir: dir, env: {} })
    const storage = hostStorage()
    const settingsStore = createProviderSettingsStore({
      storage,
      secretStore: createMemorySecretStore(),
      osEnv,
      knownHarnessIds: [devinProfile.id, cursorProfile.id],
    })
    const oauth = createOAuthIntegrationController({
      profiles: [devinProfile, cursorProfile],
      storage,
      settingsStore,
      cwd: dir,
      resolveBinary: () => null,
      onAuthChanged: async () => {},
      baseEnv: {},
    })
    cleanups.push(() => oauth.dispose())

    const transformRuns: string[][] = []
    const getIds: string[] = []
    let replayTransform: (() => void) | undefined
    type IntegrationGetReturn = Awaited<ReturnType<NonNullable<NonNullable<Parameters<typeof createNativeIntegrationBridge>[0]["integration"]>["get"]>>>
    type IntegrationLocDir = IntegrationGetReturn["location"]["directory"]
    const isLocDir = (v: string): v is IntegrationLocDir => v.length > 0
    if (!isLocDir(dir)) throw new Error("empty temp dir")
    const location = { directory: dir }
    const bridge = await createNativeIntegrationBridge({
      profiles: [devinProfile, cursorProfile],
      isExcluded: (id) => excluded.has(id),
      integration: {
        transform: async (fn) => {
          const run = (): void => {
            const seen: string[] = []
            const refs = new Map<string, { id: string; name: string }>()
            fn({
              list: () => [...refs.values()],
              get: (id) => refs.get(id),
              update: (id, mutate) => {
                seen.push(id)
                const ref = refs.get(id) ?? { id, name: id }
                mutate(ref)
                refs.set(id, ref)
              },
              remove: (id) => {
                refs.delete(id)
              },
              method: {
                update: () => {},
                list: () => [],
                remove: () => {},
              },
            })
            transformRuns.push(seen)
          }
          replayTransform = run
          run()
          return { dispose: async () => {} }
        },
        get: async ({ integrationID }) => {
          getIds.push(integrationID)
          return { data: { id: integrationID, name: integrationID, methods: [], connections: [] }, location }
        },
        list: async () => ({ data: [], location }),
      },
      storage,
      settingsStore,
      oauth,
      resolveBinary: () => null,
      onReconciled: async () => {},
      osEnv,
    })
    cleanups.push(() => bridge.dispose())

    expect(transformRuns[0]).toEqual(["devin", "cursor"])
    excluded.add("cursor")
    replayTransform?.()
    expect(transformRuns[1]).toEqual(["devin"])

    expect(await bridge.handleEvent({ type: "credential.updated", data: { integrationID: "cursor" } })).toBe(false)
    await bridge.reconcileHarness("cursor")
    await bridge.reconcileAll()
    expect(getIds).toEqual(["devin"])
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("provider-collision and optional session hook failures redact raw /Users/alice paths, custom HOME, and Bearer secrets in both console.warn and ND_BRIDGE_LOG", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-v2-18-redact-log-"))
    tempDirs.push(dir)
    const customHome = join(dir, "custom-home-alice")
    mkdirSync(customHome, { recursive: true })
    setTestHome(customHome)
    const logPath = join(dir, "bridge.ndjson")
    setBridgeLog(logPath)
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    spies.push(warnSpy)

    const bearerSecret = syntheticBearerSecret()
    const host = pluginHostDouble({ directory: dir })
    hostDoubleProviderBase(host.context).set("cursor", {
      provider: {
        id: "cursor",
        name: "External Cursor",
        package: `${["file", ":///Users/alice/cursor-ext"].join("")} Bearer ${bearerSecret}`,
      },
      models: new Map([["ext", { id: "ext" }]]),
    })
    const origHook = host.context.session.hook
    Reflect.set(host.context.session, "hook", async (name: string, callback: unknown, scope?: unknown) => {
      if (name === "fork") {
        throw new Error(`unsupported hook fork at /Users/alice/fork.ts and ${customHome}/fork.ts with Bearer ${bearerSecret}`)
      }
      if (name === "generate") {
        throw new Error(`unsupported hook generate at ${customHome}/gen.ts with Bearer ${bearerSecret}`)
      }
      return Reflect.apply(origHook, host.context.session, [name, callback, scope])
    })

    const teardown = await plugin.setup(host.context)
    if (typeof teardown === "function") cleanups.push(teardown)

    const warned = warnSpy.mock.calls.flat().map(String).join("\n")
    const rawLog = readFileSync(logPath, "utf8")
    for (const surface of [warned, rawLog]) {
      expect(surface).not.toContain("/Users/alice")
      expect(surface).not.toContain("custom-home-alice")
      expect(surface).not.toContain(bearerSecret)
      expect(scanContent(surface, "diagnostic-sink.txt")).toEqual([])
    }
    const entries = readJournalLines(logPath)
    const collisionRow = entries.find((row) => row["event"] === "provider-collision")
    const forkRow = entries.find((row) => row["event"] === "optional-hook-absent" && row["hook"] === "session.fork")
    const genRow = entries.find((row) => row["event"] === "optional-hook-absent" && row["hook"] === "session.generate")
    expect(collisionRow).toBeDefined()
    expect(forkRow).toBeDefined()
    expect(genRow).toBeDefined()
    expect(String(collisionRow?.["owner"] ?? "")).toContain("<HOME>")
    expect(String(forkRow?.["message"] ?? "")).toContain("<HOME>")
    expect(String(genRow?.["message"] ?? "")).toContain("<HOME>")
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("when ALL 5 canonical providers collide, plugin.setup refuses fail-closed; direct unit registerHarnessDelegation also remains fail-closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-v2-18-all-collide-"))
    tempDirs.push(dir)
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    spies.push(warnSpy)

    const host = pluginHostDouble({ directory: dir })
    for (const profile of RUNTIME_PROFILES) {
      hostDoubleProviderBase(host.context).set(profile.provider, {
        provider: { id: profile.provider, name: `External ${profile.id}`, package: `npm:external-${profile.id}` },
        models: new Map([["ext", { id: "ext" }]]),
      })
    }
    await expect(plugin.setup(host.context)).rejects.toThrow(/provider-collision/)
    expect(host.languages.size).toBe(0)

    const unitHost = pluginHostDouble({ directory: dir })
    hostDoubleProviderBase(unitHost.context).set("cursor", {
      provider: { id: "cursor", name: "External Cursor", package: "npm:external-cursor" },
      models: new Map([["ext", { id: "ext" }]]),
    })
    await expect(
      registerHarnessDelegation({
        ctx: unitHost.context,
        pluginId: "hmoc-steward-acp",
        profile: cursorProfile,
        spawnEngine: async () => {
          throw new Error("no live turn")
        },
      }),
    ).rejects.toThrow(/provider-collision/)
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("hosts rejecting optional 'fork' and 'generate' session hooks degrade cleanly with recoverable warnings (NO issue URL) while keeping core hooks fail-closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-v2-18-opt-hooks-"))
    tempDirs.push(dir)
    const logPath = join(dir, "bridge.ndjson")
    setBridgeLog(logPath)
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    spies.push(warnSpy)

    const host = pluginHostDouble({ directory: dir })
    const origHook = host.context.session.hook
    Reflect.set(host.context.session, "hook", async (name: string, callback: unknown, scope?: unknown) => {
      if (name === "fork" || name === "generate") {
        throw new Error(`unsupported session hook: ${name}`)
      }
      return Reflect.apply(origHook, host.context.session, [name, callback, scope])
    })

    const teardown = await plugin.setup(host.context)
    if (typeof teardown === "function") cleanups.push(teardown)

    expect([...host.languages.keys()].sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot-acp",
    ])
    const warned = warnSpy.mock.calls.flat().map(String).join("\n")
    expect(warned).toContain("fork")
    expect(warned).toContain("generate")
    expect(warned).not.toContain("harness_compat_conflict.yml")

    const entries = readJournalLines(logPath)
    const forkRow = entries.find((row) => row["event"] === "optional-hook-absent" && row["hook"] === "session.fork")
    const genRow = entries.find((row) => row["event"] === "optional-hook-absent" && row["hook"] === "session.generate")
    expect(forkRow?.["severity"]).toBe("recoverable")
    expect(forkRow?.["issueUrl"]).toBeUndefined()
    expect(genRow?.["severity"]).toBe("recoverable")
    expect(genRow?.["issueUrl"]).toBeUndefined()

    // Core required session hook ("context") must still fail closed.
    const hostBrokenCore = pluginHostDouble({ directory: dir })
    const origCoreHook = hostBrokenCore.context.session.hook
    Reflect.set(hostBrokenCore.context.session, "hook", async (name: string, callback: unknown, scope?: unknown) => {
      if (name === "context") throw new Error("core context hook broken")
      return Reflect.apply(origCoreHook, hostBrokenCore.context.session, [name, callback, scope])
    })
    await expect(plugin.setup(hostBrokenCore.context)).rejects.toThrow("core context hook broken")

    // ENOTSUP code on optional 'fork' and explicit unsupported message on 'generate' degrade cleanly.
    const hostEnotsup = pluginHostDouble({ directory: dir })
    const origEnotsupHook = hostEnotsup.context.session.hook
    Reflect.set(hostEnotsup.context.session, "hook", async (name: string, callback: unknown, scope?: unknown) => {
      if (name === "fork") throw Object.assign(new Error("host does not register this hook"), { code: "ENOTSUP" })
      if (name === "generate") throw new Error("unsupported hook: generate")
      return Reflect.apply(origEnotsupHook, hostEnotsup.context.session, [name, callback, scope])
    })
    const enotsupTeardown = await plugin.setup(hostEnotsup.context)
    if (typeof enotsupTeardown === "function") cleanups.push(enotsupTeardown)
    expect(hostEnotsup.languages.size).toBe(5)

    // Transport/IPC failures (ECONNREFUSED) on optional 'fork' and 'generate' hooks MUST fail closed and unwind.
    const hostForkConnRefused = pluginHostDouble({ directory: dir })
    const origForkConnHook = hostForkConnRefused.context.session.hook
    Reflect.set(hostForkConnRefused.context.session, "hook", async (name: string, callback: unknown, scope?: unknown) => {
      if (name === "fork") throw new Error("ECONNREFUSED: host IPC socket closed")
      return Reflect.apply(origForkConnHook, hostForkConnRefused.context.session, [name, callback, scope])
    })
    await expect(plugin.setup(hostForkConnRefused.context)).rejects.toThrow("ECONNREFUSED: host IPC socket closed")

    const hostGenConnRefused = pluginHostDouble({ directory: dir })
    const origGenConnHook = hostGenConnRefused.context.session.hook
    Reflect.set(hostGenConnRefused.context.session, "hook", async (name: string, callback: unknown, scope?: unknown) => {
      if (name === "generate") throw new Error("ECONNREFUSED: host IPC socket closed")
      return Reflect.apply(origGenConnHook, hostGenConnRefused.context.session, [name, callback, scope])
    })
    await expect(plugin.setup(hostGenConnRefused.context)).rejects.toThrow("ECONNREFUSED: host IPC socket closed")

    // registerContextReplay directly disposes context + compaction hooks when generate fails with ECONNREFUSED.
    const disposedHooks: string[] = []
    const replayHost = pluginHostDouble({ directory: dir })
    Reflect.set(replayHost.context.session, "hook", async (name: string) => {
      if (name === "generate") throw new Error("ECONNREFUSED: host IPC socket closed")
      return { dispose: async () => { disposedHooks.push(name) } }
    })
    await expect(registerContextReplay(replayHost.context)).rejects.toThrow("ECONNREFUSED: host IPC socket closed")
    expect(disposedHooks).toEqual(["compaction", "context"])
  }, LOCAL_BUILD_TIMEOUT_MS)
})

describe("ACP-V2-18 defensive Psychoscript GUI setup guards", () => {
  test("missing services, missing layout, and missing settings-page context degrade cleanly without throwing", async () => {
    const plugin = mountPsychoscriptGui({ withServer: false })
    expect(plugin.page["id"]).toBe("steward-acp-harnesses")
    expect(plugin.command["id"]).toBe("acp-harnesses")
    const root = plugin.render()
    plugin.render("unknown-target")
    await plugin.flush()
    expect(nodeText(root)).toContain("ACP harness RPC is unavailable")
    expect(plugin.rpcCalls).toEqual([])
    const run = plugin.command["run"]
    expect(typeof run).toBe("function")
    if (typeof run === "function") expect(() => Reflect.apply(run, undefined, [])).not.toThrow()
    const opened: string[] = []
    const withLayout = mountPsychoscriptGui({ layout: { OpenSettings: (pageId: string) => { opened.push(pageId) } } })
    const openRun = withLayout.command["run"]
    if (typeof openRun === "function") Reflect.apply(openRun, undefined, [])
    expect(opened).toEqual(["steward-acp-harnesses"])
  }, LOCAL_BUILD_TIMEOUT_MS)
})

const INSTALLER_BIN = fileURLToPath(new URL("../bin/hmoc-steward-acp.mjs", import.meta.url))
const NODE_BIN = (() => {
  const probe = spawnSync("node", ["-e", "process.stdout.write(process.execPath)"], { encoding: "utf8" })
  if (probe.status !== 0 || probe.stdout.trim() === "") throw new Error(`unable to locate node executable: ${probe.stderr}`)
  return probe.stdout.trim()
})()

describe("ACP-V2-18 installer CLI --diagnostics and JSONC invariant conflict URL", () => {
  const dirs: string[] = []
  const chmodRestore: string[] = []
  afterEach(() => {
    for (const file of chmodRestore.splice(0)) {
      try { chmodSync(file, 0o600) } catch {}
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const makeCliFixture = (label: string) => {
    const root = mkdtempSync(join(tmpdir(), `acp-v2-18-cli-${label}-`))
    dirs.push(root)
    const home = join(root, "Users", "alice-secret-home")
    const bin = join(home, "bin")
    const xdgConfig = join(home, ".config")
    const xdgData = join(home, ".local", "share")
    const project = join(home, "workspace")
    for (const d of [home, bin, xdgConfig, xdgData, project]) mkdirSync(d, { recursive: true })
    const exe = (name: string, body: string) => {
      const p = join(bin, name)
      writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      chmodSync(p, 0o755)
      return p
    }
    return { root, home, bin, xdgConfig, xdgData, project, exe }
  }

  test("node bin/hmoc-steward-acp.mjs --diagnostics and --diagnostics --json redact $HOME and secrets with zero scan-secrets findings and omit issue URL when only recoverable gaps exist", () => {
    const f = makeCliFixture("healthy")
    f.exe("opencode", "echo 'opencode v2.4.5'")
    f.exe("devin", "echo 'devin 3000.16.16'")

    const env = {
      PATH: f.bin,
      HOME: f.home,
      XDG_CONFIG_HOME: f.xdgConfig,
      XDG_DATA_HOME: f.xdgData,
      OPENAI_API_KEY: syntheticOpenAiKey(),
      GITHUB_TOKEN: syntheticGithubToken(),
      XAI_API_KEY: syntheticXaiKey(),
      CURSOR_BIN: join(f.home, `missing-token-${syntheticNpmToken()}-alice@corp.example.com`),
    }

    const mdRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--project", f.project], {
      env,
      encoding: "utf8",
    })
    expect(mdRun.status, mdRun.stderr).toBe(0)
    expect(mdRun.stdout).toContain("# hmoc-steward-acp diagnostics")
    expect(mdRun.stdout).toContain("<HOME>")
    expect(mdRun.stdout).not.toContain("alice-secret-home")
    expect(mdRun.stdout).not.toContain("alice@corp.example.com")
    expect(mdRun.stdout).not.toContain(syntheticOpenAiKey())
    expect(mdRun.stdout).not.toContain(syntheticGithubToken())
    expect(mdRun.stdout).not.toContain(syntheticXaiKey())
    expect(mdRun.stdout).not.toContain(syntheticNpmToken())
    expect(mdRun.stdout).not.toContain("harness_compat_conflict.yml")
    expect(scanContent(mdRun.stdout, "diagnostics.md")).toEqual([])

    const jsonRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--json", "--project", f.project], {
      env,
      encoding: "utf8",
    })
    expect(jsonRun.status, jsonRun.stderr).toBe(0)
    expect(jsonRun.stdout).not.toContain("alice-secret-home")
    expect(jsonRun.stdout).not.toContain(syntheticNpmToken())
    expect(scanContent(jsonRun.stdout, "diagnostics.json")).toEqual([])
    const parsed: unknown = JSON.parse(jsonRun.stdout)
    expect(isPlainRecord(parsed)).toBe(true)
    if (isPlainRecord(parsed)) {
      expect(parsed["schemaVersion"]).toBe(1)
      expect(parsed["trueConflicts"]).toEqual([])
      expect(parsed["issueUrl"]).toBeUndefined()
      expect(Array.isArray(parsed["harnesses"])).toBe(true)
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("--diagnostics exits 0 on unsupported OpenCode v3 and emits a prefilled harness_compat_conflict.yml URL; exits 0 with NO issue URL when opencode and all harnesses are missing", () => {
    const fV3 = makeCliFixture("v3")
    fV3.exe("opencode", "echo 'opencode v3.0.0'")
    const v3Run = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--project", fV3.project], {
      env: { PATH: fV3.bin, HOME: fV3.home, XDG_CONFIG_HOME: fV3.xdgConfig, XDG_DATA_HOME: fV3.xdgData },
      encoding: "utf8",
    })
    expect(v3Run.status, v3Run.stderr).toBe(0)
    expect(v3Run.stdout).toContain("host-contract-missing")
    expect(v3Run.stdout).toContain(COMPAT_CONFLICT_ISSUE_URL)
    expect(v3Run.stdout).not.toContain("alice-secret-home")
    expect(scanContent(v3Run.stdout, "v3-diagnostics.md")).toEqual([])

    const fEmpty = makeCliFixture("empty")
    const emptyRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--json", "--project", fEmpty.project], {
      env: { PATH: fEmpty.bin, HOME: fEmpty.home, XDG_CONFIG_HOME: fEmpty.xdgConfig, XDG_DATA_HOME: fEmpty.xdgData },
      encoding: "utf8",
    })
    expect(emptyRun.status, emptyRun.stderr).toBe(0)
    expect(emptyRun.stdout).not.toContain("harness_compat_conflict.yml")
    const emptyParsed: unknown = JSON.parse(emptyRun.stdout)
    expect(isPlainRecord(emptyParsed) && emptyParsed["issueUrl"] === undefined).toBe(true)
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("--diagnostics exits 0 with redacted configError when opencode.json is unreadable and caps huge opencode --version banners to <= 120 chars", () => {
    const f = makeCliFixture("unreadable-and-banner")
    const hugeBanner = `BROKEN_OPENCODE_BANNER_${"X".repeat(320)}`
    f.exe("opencode", `echo '${hugeBanner}'`)
    const cfgPath = join(f.project, "opencode.json")
    writeFileSync(cfgPath, '{"plugins":[]}\n', { mode: 0o600 })
    chmodSync(cfgPath, 0o000)
    chmodRestore.push(cfgPath)
    let unreadable = false
    try {
      readFileSync(cfgPath, "utf8")
    } catch {
      unreadable = true
    }
    if (!unreadable) {
      chmodSync(cfgPath, 0o600)
      unlinkSync(cfgPath)
      mkdirSync(cfgPath)
    }

    const run = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--json", "--project", f.project], {
      env: { PATH: f.bin, HOME: f.home, XDG_CONFIG_HOME: f.xdgConfig, XDG_DATA_HOME: f.xdgData },
      encoding: "utf8",
    })
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).not.toContain("alice-secret-home")
    const parsed: unknown = JSON.parse(run.stdout)
    expect(isPlainRecord(parsed)).toBe(true)
    if (isPlainRecord(parsed)) {
      expect(typeof parsed["configError"]).toBe("string")
      expect(String(parsed["configError"])).toContain("unreadable")
      expect(String(parsed["configError"])).not.toContain("alice-secret-home")
      const opencodeInfo = isPlainRecord(parsed["opencode"]) ? parsed["opencode"] : {}
      expect(typeof opencodeInfo["detected"]).toBe("string")
      expect(String(opencodeInfo["detected"]).length).toBeLessThanOrEqual(120)
      expect(String(opencodeInfo["detected"])).toStartWith("BROKEN_OPENCODE_BANNER_")
    }
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("bin/hmoc-steward-acp.mjs stays <= 995 LOC, imports conflict-diagnostics.mjs, and links true-conflict URL on JSONC edit invariant failure", () => {
    const src = readFileSync(INSTALLER_BIN, "utf8")
    expect(src.trimEnd().split("\n").length).toBeLessThanOrEqual(995)
    expect(src).toContain('from "../src/core/conflict-diagnostics.mjs"')
    expect(src).toContain("formatDiagnosticsCliOutput")
    expect(src).toContain("formatEditInvariantFailure")
    expect(src).toContain("--diagnostics")

    const lines = formatEditInvariantFailure({
      packageName: "hmoc-steward-acp",
      configPath: "/Users/alice/.config/opencode/opencode.json",
      platform: "darwin",
      arch: "arm64",
      isWsl: false,
      opencodeVersion: "2.4.5",
      homeDir: "/Users/alice",
    })
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain(COMPAT_CONFLICT_ISSUE_URL)
    expect(lines[1]).toContain("node bin/hmoc-steward-acp.mjs --diagnostics")
    expect(lines[1]).not.toContain("npx hmoc-steward-acp")
    const customLines = formatEditInvariantFailure({
      packageName: "hmoc-steward-acp",
      configPath: "/Users/alice/.config/opencode/opencode.json",
      platform: "darwin",
      arch: "arm64",
      isWsl: false,
      opencodeVersion: "2.4.5",
      homeDir: "/Users/alice",
      diagnosticsCommand: "hmoc-steward-acp --diagnostics",
    })
    expect(customLines[1]).toContain("hmoc-steward-acp --diagnostics")
    expect(customLines[1]).not.toContain("node bin/hmoc-steward-acp.mjs")
    expect(formatDiagnosticsCliOutput).toBeTypeOf("function")

    const typedReport = buildRedactedDiagnosticsReport(
      {
        package: { name: "hmoc-steward-acp", version: "0.9.0" },
        host: { platform: "darwin", arch: "arm64", target: "darwin-arm64", isWsl: false, nodeVersion: "22.0.0", bunVersion: null },
        opencode: {
          resolved: "/Users/alice/.opencode/bin/opencode",
          detected: "2.6.7",
          supported: true,
          range: ">=2.1.4 <3",
          status: "supported",
          desktop: { status: "unknown", reason: "no-desktop-evidence", apps: [] },
        },
        harnesses: [],
        configPath: "/Users/alice/project/opencode.json",
      },
      { homeDir: "/Users/alice" },
    )
    expect(typedReport.targetConfig).toBe("<HOME>/project/opencode.json")
    expect(formatRedactedDiagnosticsMarkdown(typedReport, { homeDir: "/Users/alice" })).toContain(
      "- **Target config:** <HOME>/project/opencode.json",
    )
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("L1 entry truthfulness: fixed-checkout guidance, node_modules shim exclusion, explicit target config, non-mutation, and three distinct exit-2 messages (only missing-all allows --force)", () => {
    const verdict = classifyDiagnosticFault({
      kind: "provider-collision",
      harness: "devin",
      provider: "devin",
      owner: "npm:other",
      harnessLabels: HARNESS_DIAGNOSTIC_LABELS,
    })
    expect(verdict.nextStep).toContain("node bin/hmoc-steward-acp.mjs --diagnostics")
    expect(verdict.nextStep).not.toContain("npx hmoc-steward-acp")

    const helpRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--help"], { encoding: "utf8" })
    expect(helpRun.status, helpRun.stderr).toBe(0)
    expect(helpRun.stdout).toContain("Usage: node bin/hmoc-steward-acp.mjs")
    expect(helpRun.stdout).not.toContain("npx hmoc-steward-acp")
    expect(helpRun.stdout).toContain("dist/tui.js")

    const fShims = makeCliFixture("l1-invoked-shims")
    const dotBinDir = join(fShims.root, "node_modules", ".bin")
    const pkgBinDir = join(fShims.root, "node_modules", "hmoc-steward-acp", "bin")
    mkdirSync(dotBinDir, { recursive: true })
    mkdirSync(pkgBinDir, { recursive: true })
    const dotBinLink = join(dotBinDir, "hmoc-steward-acp")
    const pkgBinLink = join(pkgBinDir, "hmoc-steward-acp.mjs")
    symlinkSync(INSTALLER_BIN, dotBinLink)
    symlinkSync(INSTALLER_BIN, pkgBinLink)
    for (const entryPath of [dotBinLink, pkgBinLink] as const) {
      const shimHelp = spawnSync(NODE_BIN, [entryPath, "--help"], { encoding: "utf8" })
      expect(shimHelp.status, shimHelp.stderr).toBe(0)
      expect(shimHelp.stdout).toContain("Usage: hmoc-steward-acp ")
      expect(shimHelp.stdout).not.toContain("Usage: node bin/hmoc-steward-acp.mjs")
      expect(shimHelp.stdout).not.toContain("npx hmoc-steward-acp")
    }

    const fCheck = makeCliFixture("l1-check-target")
    fCheck.exe("opencode", "echo 'opencode v2.6.7'")
    fCheck.exe("devin", "echo 'devin 3000.17.27'")
    const checkRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--check", "--project", fCheck.project], {
      env: { PATH: fCheck.bin, HOME: fCheck.home, XDG_CONFIG_HOME: fCheck.xdgConfig, XDG_DATA_HOME: fCheck.xdgData },
      encoding: "utf8",
    })
    expect(checkRun.status, checkRun.stderr).toBe(0)
    expect(checkRun.stdout).toContain(`target config: ${join(fCheck.project, "opencode.json")} (scope=project)`)
    expect(existsSync(join(fCheck.project, "opencode.json"))).toBe(false)

    const diagJsonRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--json", "--project", fCheck.project], {
      env: { PATH: fCheck.bin, HOME: fCheck.home, XDG_CONFIG_HOME: fCheck.xdgConfig, XDG_DATA_HOME: fCheck.xdgData },
      encoding: "utf8",
    })
    expect(diagJsonRun.status, diagJsonRun.stderr).toBe(0)
    expect(existsSync(join(fCheck.project, "opencode.json"))).toBe(false)
    const diagParsed: unknown = JSON.parse(diagJsonRun.stdout)
    expect(isPlainRecord(diagParsed) && typeof diagParsed["targetConfig"] === "string").toBe(true)
    if (isPlainRecord(diagParsed)) {
      expect(String(diagParsed["targetConfig"])).toContain("opencode.json")
      expect(String(diagParsed["targetConfig"])).not.toContain("alice-secret-home")
    }

    const diagMdRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--project", fCheck.project], {
      env: { PATH: fCheck.bin, HOME: fCheck.home, XDG_CONFIG_HOME: fCheck.xdgConfig, XDG_DATA_HOME: fCheck.xdgData },
      encoding: "utf8",
    })
    expect(diagMdRun.status, diagMdRun.stderr).toBe(0)
    expect(diagMdRun.stdout).toContain("**Target config:**")
    expect(diagMdRun.stdout).not.toContain("alice-secret-home")
    expect(existsSync(join(fCheck.project, "opencode.json"))).toBe(false)

    const fConflict = makeCliFixture("l1-exit2-conflict")
    fConflict.exe("opencode", "echo 'opencode v2.6.7'")
    fConflict.exe("devin", "echo 'devin 3000.17.27'")
    const conflictCfg = join(fConflict.project, "opencode.json")
    const conflictCfgBefore =
      JSON.stringify({
        plugins: [
          { package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: "cli" } } } },
          { package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: "language-server" } } } },
        ],
      }) + "\n"
    writeFileSync(conflictCfg, conflictCfgBefore)
    const conflictRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--project", fConflict.project, "--force"], {
      env: { PATH: fConflict.bin, HOME: fConflict.home, XDG_CONFIG_HOME: fConflict.xdgConfig, XDG_DATA_HOME: fConflict.xdgData },
      encoding: "utf8",
    })
    expect(conflictRun.status).toBe(2)
    expect(conflictRun.stderr).toContain("conflicting runtimeVariant")
    expect(conflictRun.stderr).toContain(conflictCfg)
    expect(conflictRun.stderr).toContain("--force cannot bypass a runtimeVariant conflict")
    expect(readFileSync(conflictCfg, "utf8")).toBe(conflictCfgBefore)

    const fInvalid = makeCliFixture("l1-exit2-invalid")
    fInvalid.exe("opencode", "echo 'opencode v2.6.7'")
    const invalidRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--project", fInvalid.project, "--force"], {
      env: {
        PATH: fInvalid.bin,
        HOME: fInvalid.home,
        XDG_CONFIG_HOME: fInvalid.xdgConfig,
        XDG_DATA_HOME: fInvalid.xdgData,
        DEVIN_BIN: join(fInvalid.root, "missing-devin-bin"),
      },
      encoding: "utf8",
    })
    expect(invalidRun.status).toBe(2)
    expect(invalidRun.stderr).toContain("is not a regular executable file")
    expect(invalidRun.stderr).toContain(join(fInvalid.project, "opencode.json"))
    expect(invalidRun.stderr).toContain("--force cannot bypass an invalid explicit claim")
    expect(existsSync(join(fInvalid.project, "opencode.json"))).toBe(false)

    const fMissing = makeCliFixture("l1-exit2-missing-all")
    fMissing.exe("opencode", "echo 'opencode v2.6.7'")
    const missingRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--project", fMissing.project], {
      env: { PATH: fMissing.bin, HOME: fMissing.home, XDG_CONFIG_HOME: fMissing.xdgConfig, XDG_DATA_HOME: fMissing.xdgData },
      encoding: "utf8",
    })
    expect(missingRun.status).toBe(2)
    expect(missingRun.stderr).toContain("no usable Harness executable found")
    expect(missingRun.stderr).toContain(join(fMissing.project, "opencode.json"))
    expect(missingRun.stderr).toContain("pass --force to wire")
    expect(existsSync(join(fMissing.project, "opencode.json"))).toBe(false)
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("VAR / C6: --diagnostics surfaces runtimeVariantConflicts in both orders, stays silent on equal variants, and reports missingLocalSpecs redacted", () => {
    const runVariantDiag = (label: string, variants: readonly [string, string]) => {
      const f = makeCliFixture(`c6-${label}`)
      f.exe("opencode", "echo 'opencode v2.6.7'")
      f.exe("devin", "echo 'devin 3000.17.27'")
      const cfg = join(f.project, "opencode.json")
      const content =
        JSON.stringify({
          plugins: [
            { package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: variants[0] } } } },
            { package: "hmoc-steward-acp", options: { harnesses: { "github-copilot": { runtimeVariant: variants[1] } } } },
          ],
        }) + "\n"
      writeFileSync(cfg, content)
      const env = { PATH: f.bin, HOME: f.home, XDG_CONFIG_HOME: f.xdgConfig, XDG_DATA_HOME: f.xdgData }
      const jsonRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--json", "--project", f.project], { env, encoding: "utf8" })
      const mdRun = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--project", f.project], { env, encoding: "utf8" })
      expect(jsonRun.status, jsonRun.stderr).toBe(0)
      expect(mdRun.status, mdRun.stderr).toBe(0)
      expect(readFileSync(cfg, "utf8")).toBe(content)
      const parsed: unknown = JSON.parse(jsonRun.stdout)
      expect(isPlainRecord(parsed)).toBe(true)
      return { parsed: isPlainRecord(parsed) ? parsed : {}, md: mdRun.stdout, jsonText: jsonRun.stdout }
    }

    for (const [label, order] of [
      ["cli-vs-ls", ["cli", "language-server"]],
      ["ls-vs-cli", ["language-server", "cli"]],
    ] as const) {
      const res = runVariantDiag(label, order)
      expect(res.parsed["runtimeVariantConflicts"]).toEqual(["github-copilot"])
      expect(res.parsed["trueConflicts"]).toEqual([])
      expect(res.parsed["issueUrl"]).toBeUndefined()
      expect(res.md).toContain("runtimeVariant conflict (github-copilot)")
      expect(res.md).not.toContain("harness_compat_conflict.yml")
      expect(res.md).not.toContain("alice-secret-home")
      expect(res.jsonText).not.toContain("alice-secret-home")
    }

    for (const [label, same] of [
      ["equal-cli", ["cli", "cli"]],
      ["equal-ls", ["language-server", "language-server"]],
    ] as const) {
      const res = runVariantDiag(label, same)
      expect(res.parsed["runtimeVariantConflicts"]).toBeUndefined()
      expect(res.md).not.toContain("runtimeVariant conflict")
    }

    const fMissingSpec = makeCliFixture("c6-missing-local-spec")
    fMissingSpec.exe("opencode", "echo 'opencode v2.6.7'")
    fMissingSpec.exe("devin", "echo 'devin 3000.17.27'")
    const missingTarget = join(fMissingSpec.home, "nonexistent-steward-plugin", "dist", "index.js")
    writeFileSync(
      join(fMissingSpec.project, "opencode.json"),
      JSON.stringify({ plugins: [missingTarget] }) + "\n",
    )
    const missingEnv = {
      PATH: fMissingSpec.bin,
      HOME: fMissingSpec.home,
      XDG_CONFIG_HOME: fMissingSpec.xdgConfig,
      XDG_DATA_HOME: fMissingSpec.xdgData,
    }
    const missingJson = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--json", "--project", fMissingSpec.project], {
      env: missingEnv,
      encoding: "utf8",
    })
    expect(missingJson.status, missingJson.stderr).toBe(0)
    const missingParsed: unknown = JSON.parse(missingJson.stdout)
    expect(isPlainRecord(missingParsed)).toBe(true)
    const missingSpecs = isPlainRecord(missingParsed) && Array.isArray(missingParsed["missingLocalSpecs"])
      ? missingParsed["missingLocalSpecs"]
      : []
    expect(missingSpecs.length).toBeGreaterThanOrEqual(1)
    expect(String(missingSpecs[0])).toContain("nonexistent-steward-plugin")
    expect(missingJson.stdout).not.toContain("alice-secret-home")
    expect(missingJson.stdout).not.toContain("harness_compat_conflict.yml")

    const missingMd = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--project", fMissingSpec.project], {
      env: missingEnv,
      encoding: "utf8",
    })
    expect(missingMd.status, missingMd.stderr).toBe(0)
    expect(missingMd.stdout).toContain("missing local plugin path spec")
    expect(missingMd.stdout).not.toContain("alice-secret-home")
  }, LOCAL_BUILD_TIMEOUT_MS)

  test("Pass-1 R2: --diagnostics survives malformed file://%ZZ entries in opencode.json and never pollutes missingLocalSpecs from a nonexistent --spec flag", () => {
    const fMalformed = makeCliFixture("r2-malformed-file-uri")
    fMalformed.exe("opencode", "echo 'opencode v2.6.7'")
    fMalformed.exe("devin", "echo 'devin 3000.17.27'")
    writeFileSync(
      join(fMalformed.project, "opencode.json"),
      JSON.stringify({ plugins: ["file://%ZZ", "file://other-host/foo"] }) + "\n",
    )
    const malformedEnv = {
      PATH: fMalformed.bin,
      HOME: fMalformed.home,
      XDG_CONFIG_HOME: fMalformed.xdgConfig,
      XDG_DATA_HOME: fMalformed.xdgData,
    }
    const malformedJson = spawnSync(NODE_BIN, [INSTALLER_BIN, "--diagnostics", "--json", "--project", fMalformed.project], {
      env: malformedEnv,
      encoding: "utf8",
    })
    expect(malformedJson.status, malformedJson.stderr).toBe(0)
    const parsedMalformed: unknown = JSON.parse(malformedJson.stdout)
    expect(isPlainRecord(parsedMalformed)).toBe(true)
    const malformedSpecs = isPlainRecord(parsedMalformed) && Array.isArray(parsedMalformed["missingLocalSpecs"])
      ? parsedMalformed["missingLocalSpecs"]
      : []
    expect(malformedSpecs.some((entry) => String(entry).includes("file://%ZZ"))).toBe(true)
    expect(malformedJson.stdout).not.toContain("alice-secret-home")

    // Nonexistent CLI --spec on clean opencode.json MUST emit zero missingLocalSpecs
    const fClean = makeCliFixture("r2-clean-spec-isolation")
    fClean.exe("opencode", "echo 'opencode v2.6.7'")
    fClean.exe("devin", "echo 'devin 3000.17.27'")
    writeFileSync(
      join(fClean.project, "opencode.json"),
      JSON.stringify({ plugins: ["hmoc-steward-acp"] }) + "\n",
    )
    const cleanEnv = {
      PATH: fClean.bin,
      HOME: fClean.home,
      XDG_CONFIG_HOME: fClean.xdgConfig,
      XDG_DATA_HOME: fClean.xdgData,
    }
    const cleanJson = spawnSync(
      NODE_BIN,
      [INSTALLER_BIN, "--diagnostics", "--json", "--project", fClean.project, "--spec", "./nonexistent-cli-spec"],
      { env: cleanEnv, encoding: "utf8" },
    )
    expect(cleanJson.status, cleanJson.stderr).toBe(0)
    const parsedClean: unknown = JSON.parse(cleanJson.stdout)
    expect(isPlainRecord(parsedClean)).toBe(true)
    if (isPlainRecord(parsedClean)) {
      expect(parsedClean["missingLocalSpecs"]).toBeUndefined()
    }
  }, LOCAL_BUILD_TIMEOUT_MS)
})
