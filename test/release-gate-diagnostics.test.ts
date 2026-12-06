// A gated command that fails must say WHY. The pre-fix gate printed only
// `release-gate: gates failed: bun_test`, which cost two blind CI cycles: the
// failing test name lived inside the captured child output and was thrown away.
//
// These tests drive the real exported diagnostic seam — no mocks of the gate —
// and observe the write on process.stderr itself.

import { describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  cmdVerify,
  GATE_FAILURE_LOG_MAX_BYTES,
  GATE_FAILURE_TAIL_LINES,
  gateFailureDiagnostic,
  gateStateFromCmd,
  redactGateDiagnosticText,
  runCmd,
  type CmdResult,
} from "../scripts/release-gate"
import { copyScanSecretsFixture } from "./support/scan-secrets-fixture"
import { RELEASE_PIPELINE_TIMEOUT_MS } from "./support/timeouts"

function cmd(partial: Partial<CmdResult>): CmdResult {
  return { status: 1, stdout: "", stderr: "", timedOut: false, ...partial }
}

function captureStderr<T>(run: () => T): { value: T; written: string } {
  const original = process.stderr.write
  let written = ""
  process.stderr.write = ((chunk: unknown) => {
    written += String(chunk)
    return true
  }) as typeof process.stderr.write
  try {
    return { value: run(), written }
  } finally {
    process.stderr.write = original
  }
}

describe("release-gate failure diagnostics", () => {
  test("failing gate emits the tail of captured stdout+stderr under a prefix naming the gate", () => {
    const res = cmd({
      status: 1,
      stdout: "bun test v1.4.3\nfirst line\nsecond line\n",
      stderr: "error: expect(received).toBe(expected)\n",
    })

    const { value: state, written } = captureStderr(() => gateStateFromCmd("bun_test", res))

    expect(state).toBe("fail")
    expect(written).toContain("release-gate: bun_test failed; tail:")
    expect(written).toContain("first line")
    expect(written).toContain("second line")
    expect(written).toContain("error: expect(received).toBe(expected)")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("a passing gate stays silent", () => {
    const { value: state, written } = captureStderr(() =>
      gateStateFromCmd("bun_test", cmd({ status: 0, stdout: "all good" }))
    )

    expect(state).toBe("pass")
    expect(written).toBe("")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("long output keeps the newest lines and never drops a failing test name", () => {
    const noise = Array.from({ length: 300 }, (_, i) => `noise line ${i}`)
    const res = cmd({
      status: 1,
      stdout: ["(fail) early-test-that-must-survive [0.42ms]", ...noise, "(fail) late-test [0.10ms]"].join("\n"),
    })

    const out = gateFailureDiagnostic("bun_test", res)
    const tail = out.slice(out.indexOf("tail:"))

    expect(tail).toContain("noise line 299")
    expect(tail).not.toContain("noise line 0\n")
    expect(tail).toContain(`lines omitted]`)
    expect(out).toContain("(fail) early-test-that-must-survive")
    expect(out).toContain("(fail) late-test")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("the tail window is bounded and its overflow is disclosed", () => {
    const res = cmd({
      status: 1,
      stdout: Array.from({ length: GATE_FAILURE_TAIL_LINES + 40 }, (_, i) => `line ${i}`).join("\n"),
    })

    const out = gateFailureDiagnostic("typecheck", res)
    expect(out).toContain("release-gate: typecheck failed; tail:")
    expect(out).toContain("40 earlier lines omitted")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("an expired budget keeps its timeout diagnostic alongside the tail without double-printing", () => {
    const diagLine = "release-gate: bun test timed out after 600000ms"
    const res = cmd({
      status: 1,
      stdout: "",
      stderr: `${diagLine}\npartial output\n`,
      timedOut: true,
    })

    const { written } = captureStderr(() => gateStateFromCmd("bun_test", res))

    expect(written).toContain("timed out after 600000ms")
    expect(written).toContain("release-gate: bun_test failed; tail:")
    expect(written).toContain("partial output")
    expect(written.split(diagLine).length - 1).toBe(1)
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("a gate that fails with no captured output still names itself", () => {
    const { written } = captureStderr(() => gateStateFromCmd("fresh_deps", cmd({ status: 1 })))

    expect(written).toContain("release-gate: fresh_deps failed")
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("persists full failure output next to --out under gate-failures/<label>.log preserving assertion context omitted from console tail, while keeping passing gates clean", () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-diag-"))
    try {
      const earlyAssertion = [
        "test/early.test.ts:",
        "error: expect(received).toEqual(expected)",
        "Expected: \"alpha\"",
        "Received: \"beta\"",
        "      at <anonymous> (/repo/test/early.test.ts:14:22)",
        "(fail) early-test-1 [0.42ms]",
      ].join("\n")
      const laterFailures = Array.from(
        { length: 40 },
        (_, i) => `test/suite-${i}.test.ts:\nerror: boom ${i}\n(fail) suite-${i} [0.10ms]`
      ).join("\n")
      const res = cmd({
        status: 1,
        stdout: `${earlyAssertion}\n${laterFailures}\n`,
        stderr: "41 fail\n",
      })

      // Passing gate creates no gate-failures directory or files
      const passState = gateStateFromCmd("fresh_deps", cmd({ status: 0, stdout: "installed" }), dir)
      expect(passState).toBe("pass")
      expect(existsSync(join(dir, "gate-failures"))).toBe(false)

      // Failing gate writes full output under gate-failures/<label>.log and points stderr to it
      const { value: failState, written } = captureStderr(() =>
        gateStateFromCmd("bun_test", res, dir)
      )
      expect(failState).toBe("fail")
      const logPath = join(dir, "gate-failures", "bun_test.log")
      expect(existsSync(logPath)).toBe(true)
      expect(written).toContain(logPath)
      // Console tail omits the early assertion block because 40 later failures exceed the 60-line window
      expect(written).not.toContain("Expected: \"alpha\"")
      // Full log preserves the omitted assertion context, stack trace, and failure lines verbatim
      const persisted = readFileSync(logPath, "utf8")
      expect(persisted).toContain("Expected: \"alpha\"")
      expect(persisted).toContain("at <anonymous> (/repo/test/early.test.ts:14:22)")
      expect(persisted).toContain("(fail) early-test-1 [0.42ms]")
      expect(persisted).toContain("(fail) suite-39 [0.10ms]")
      expect(persisted).toContain("41 fail")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("redacts canary credentials and authorization tokens before writing console diagnostics or persistent gate-failures logs", () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-diag-redact-"))
    try {
      const fakeOpenAi = ["sk-proj-", "A".repeat(48)].join("")
      const fakeGithub = ["ghp_", "B".repeat(40)].join("")
      const fakeNpm = ["npm_", "C".repeat(36)].join("")
      const fakeBearer = ["Bearer ", "eyJ", "D".repeat(30)].join("")
      const fakeEnvSecret = ["S3cr3tCanaryValue", "9xZq8WvTr2pL4mN6"].join("_")
      const res = cmd({
        status: 1,
        stdout: [
          `authorization: ${fakeBearer}`,
          `token = "${fakeEnvSecret}"`,
          `leaked ${fakeOpenAi} and ${fakeGithub} and ${fakeNpm}`,
        ].join("\n"),
        stderr: `NODE_AUTH_TOKEN=${fakeEnvSecret}\n`,
      })

      const { written } = captureStderr(() =>
        gateStateFromCmd("bun_test", res, dir, [fakeEnvSecret])
      )
      const logPath = join(dir, "gate-failures", "bun_test.log")
      const persisted = readFileSync(logPath, "utf8")
      const direct = redactGateDiagnosticText(`${res.stdout}\n${res.stderr}`, [fakeEnvSecret])

      for (const surface of [written, persisted, direct]) {
        expect(surface).not.toContain(fakeOpenAi)
        expect(surface).not.toContain(fakeGithub)
        expect(surface).not.toContain(fakeNpm)
        expect(surface).not.toContain("eyJ" + "D".repeat(30))
        expect(surface).not.toContain(fakeEnvSecret)
        expect(surface).toContain("<redacted>")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("leaves assertion text mentioning token/secret words byte-identical while still redacting credential-shaped values", () => {
    const cancelKey = "cancelToken"
    const pathKey = "path_to_token"
    const invalidKey = "invalid_token"
    const genericKey = "token"
    const pemBegin = "-----" + "BEGIN PRIVATE KEY" + "-----"
    const pemEnd = "-----" + "END PRIVATE KEY" + "-----"
    const assertionLines = [
      `Expected: { ${cancelKey}: "unexpected-state" }`,
      `Received: { ${cancelKey}: "active" }`,
      `${pathKey}: "/repo/test/fixtures/foo.json"`,
      `error: ${invalidKey}: expected_active_session`,
    ]
    const skKey = ["sk-proj-", "E".repeat(48)].join("")
    const ghToken = ["ghp_", "F".repeat(40)].join("")
    const npmToken = ["npm_", "J".repeat(36)].join("")
    const jwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    ].join(".")
    const base64Value = "AbCdEf0123456789GhIjKlMnOp"
    const pem = [
      pemBegin,
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ",
      pemEnd,
    ].join("\n")

    const assertionsOnly = assertionLines.join("\n")
    expect(redactGateDiagnosticText(assertionsOnly)).toBe(assertionsOnly)
    expect(redactGateDiagnosticText(`${genericKey}: "${base64Value}"`)).toBe(`${genericKey}: "<redacted>"`)

    const stdout = [
      ...assertionLines,
      `leaked ${skKey}`,
      `leaked ${ghToken}`,
      `Authorization: Bearer ${jwt}`,
      `NPM_TOKEN=${npmToken}`,
      `secret: ${base64Value}`,
      pem,
    ].join("\n")
    const dir = mkdtempSync(join(tmpdir(), "rel-diag-shape-"))
    try {
      const { written } = captureStderr(() =>
        gateStateFromCmd("bun_test", cmd({ status: 1, stdout }), dir)
      )
      const persisted = readFileSync(join(dir, "gate-failures", "bun_test.log"), "utf8")

      for (const surface of [written, persisted]) {
        for (const line of assertionLines) expect(surface).toContain(line)
        expect(surface).not.toContain(skKey)
        expect(surface).not.toContain(ghToken)
        expect(surface).not.toContain(npmToken)
        expect(surface).not.toContain(jwt)
        expect(surface).not.toContain(base64Value)
        expect(surface).not.toContain(pemBegin)
        expect(surface).toContain("<redacted>")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("caps the persisted gate-failures log at 16 MiB with a truncation marker and writes it mode 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-diag-cap-"))
    try {
      const line = `${"x".repeat(63)}\n`
      const body = line.repeat(Math.ceil((17 * 1024 * 1024) / line.length))
      const res = cmd({ status: 1, stdout: `HEAD-MARKER-LINE\n${body}TAIL-MARKER-LINE\n` })

      const { written } = captureStderr(() => gateStateFromCmd("bun_test", res, dir))
      const logPath = join(dir, "gate-failures", "bun_test.log")
      const persisted = readFileSync(logPath, "utf8")

      expect(Buffer.byteLength(persisted, "utf8")).toBeLessThanOrEqual(GATE_FAILURE_LOG_MAX_BYTES)
      expect(persisted).toContain("bytes omitted")
      expect(persisted.startsWith("HEAD-MARKER-LINE\n")).toBe(true)
      expect(persisted.endsWith("TAIL-MARKER-LINE\n")).toBe(true)
      expect(written).toContain(logPath)
      if (process.platform !== "win32") {
        expect(statSync(logPath).mode & 0o777).toBe(0o600)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("cmdVerify persists gate-failures/<label>.log next to --out when a gate fails and keeps the directory absent when all gates pass", () => {
    const work = mkdtempSync(join(tmpdir(), "rel-diag-verify-"))
    try {
      const repo = join(work, "repo")
      mkdirSync(repo, { recursive: true })
      const git = (args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })
        if (res.exitCode !== 0) throw new Error(res.stderr.toString())
        return res.stdout.toString().trim()
      }
      git(["init", "-b", "main"])
      git(["config", "user.name", "Test"])
      git(["config", "user.email", "test@example.com"])
      git(["config", "commit.gpgsign", "false"])

      const pkg = {
        name: "hmoc-steward-acp",
        version: "0.1.0",
        type: "module",
        main: "index.ts",
        exports: { ".": "./index.ts", "./package.json": "./package.json" },
        files: ["index.ts"],
        scripts: {
          test: "bun test",
          typecheck: 'bun -e "console.error(\'TS2322: early type error context\'); process.exit(1)"',
        },
      }
      writeFileSync(join(repo, "package.json"), JSON.stringify(pkg, null, 2))
      writeFileSync(join(repo, "index.ts"), "export const version = '0.1.0';\n")
      mkdirSync(join(repo, "test"), { recursive: true })
      writeFileSync(
        join(repo, "test", "smoke.test.ts"),
        'import { test, expect } from "bun:test";\ntest("smoke", () => { expect(1).toBe(1); });\n'
      )
      copyScanSecretsFixture(resolve(import.meta.dirname, ".."), repo)
      git(["add", "-A"])
      git(["commit", "-m", "failing typecheck candidate"])
      const failSha = git(["rev-parse", "HEAD"])

      const failPayload = join(work, "fail-payload")
      let caught: unknown
      const { written: failStderr } = captureStderr(() => {
        try {
          cmdVerify({
            sha: failSha,
            root: repo,
            materialize: join(work, "fail-tree"),
            out: join(failPayload, "manifest.json"),
            tarball: join(failPayload, "package.tgz"),
          })
        } catch (err) {
          caught = err
        }
      })
      expect(caught).toBeDefined()
      const tcLog = join(failPayload, "gate-failures", "typecheck.log")
      expect(existsSync(tcLog)).toBe(true)
      expect(existsSync(join(failPayload, "gate-failures", "fresh_deps.log"))).toBe(false)
      expect(existsSync(join(failPayload, "gate-failures", "bun_test.log"))).toBe(false)
      expect(readFileSync(tcLog, "utf8")).toContain("TS2322: early type error context")
      expect(failStderr).toContain(tcLog)

      // Passing candidate creates zero gate-failures directory or files
      pkg.scripts.typecheck = 'bun -e "process.exit(0)"'
      writeFileSync(join(repo, "package.json"), JSON.stringify(pkg, null, 2))
      git(["add", "package.json"])
      git(["commit", "-m", "passing candidate"])
      const passSha = git(["rev-parse", "HEAD"])
      const passPayload = join(work, "pass-payload")
      cmdVerify({
        sha: passSha,
        root: repo,
        materialize: join(work, "pass-tree"),
        out: join(passPayload, "manifest.json"),
        tarball: join(passPayload, "package.tgz"),
      })
      expect(existsSync(join(passPayload, "manifest.json"))).toBe(true)
      expect(existsSync(join(passPayload, "gate-failures"))).toBe(false)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("a child writing past the old 1 MiB default completes untimed and keeps its footer", () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-capture-"))
    try {
      const script = [
        'const line = "x".repeat(64)',
        "for (let i = 0; i < 49152; i++) console.error(line)",
        'console.error("CHILD-FOOTER-MARKER")',
      ].join(";")
      const res = runCmd(process.execPath, ["-e", script], dir)

      expect(res.status).toBe(0)
      expect(res.timedOut).toBe(false)
      expect(res.stderr).toContain("CHILD-FOOTER-MARKER")
      expect(res.stderr).not.toContain("timed out after")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("a child exceeding the finite captured-output cap is named an output limit, never a timeout", () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-capture-cap-"))
    try {
      const script = 'const c = "y".repeat(1048576); for (let i = 0; i < 40; i++) console.log(c)'
      const res = runCmd(process.execPath, ["-e", script], dir)

      expect(res.timedOut).toBe(false)
      expect(res.status).not.toBe(0)
      expect(res.stderr).toContain("release-gate:")
      expect(res.stderr).toContain("captured-output limit")
      expect(res.stderr).toContain("33554432")
      expect(res.stderr).not.toContain("timed out after")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test("a genuinely blocked child still reports an actual timeout with the budget label", () => {
    const dir = mkdtempSync(join(tmpdir(), "rel-capture-timeout-"))
    try {
      const res = runCmd(process.execPath, ["-e", "setInterval(() => {}, 1000)"], dir, undefined, 500)

      expect(res.timedOut).toBe(true)
      expect(res.stderr).toContain("timed out after 500ms")
      expect(res.stderr).not.toContain("captured-output limit")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, RELEASE_PIPELINE_TIMEOUT_MS)

  test.skipIf(!existsSync(resolve(import.meta.dirname, "..", ".github", "workflows", "release-public.yml")))("release-public.yml uploads a separate failure-only diagnostic artifact with strict allowlist and keeps release-payload success-only", () => {
    const wfPath = resolve(import.meta.dirname, "..", ".github", "workflows", "release-public.yml")
    const wf = readFileSync(wfPath, "utf8")

    expect(wf).toContain("if: failure()")
    expect(wf).toContain("name: release-gate-diagnostics")
    expect(wf).toContain("${{ runner.temp }}/payload/manifest.json")
    expect(wf).toContain("${{ runner.temp }}/payload/gate-failures/*.log")
    expect(wf).not.toMatch(/gate-failures[^\n]*package\.tgz/)
    expect(wf).not.toMatch(/release-gate-diagnostics[\s\S]*?package\.tgz/)
    expect(wf).not.toMatch(/release-gate-diagnostics[\s\S]*?candidate-tree/)
  }, RELEASE_PIPELINE_TIMEOUT_MS)
})

