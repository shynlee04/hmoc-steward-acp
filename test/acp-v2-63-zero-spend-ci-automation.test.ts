import { afterAll, describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  checkUpstreamVersions,
  formatMarkdownReport,
  readRepoVersionPins,
} from "../scripts/check-upstream-versions"
import { testToken } from "./support/test-tokens"
import { formatDiagnosticsCliOutput } from "../src/core/conflict-diagnostics.mjs"
import {
  FORBIDDEN_PUBLIC_REPO_RE,
  PUBLIC_REPO_REQUIRED_SCRIPTS,
  PUBLIC_REPO_REQUIRED_WORKFLOWS,
} from "./support/public-manifest-contract"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const IS_PRIVATE_CHECKOUT = existsSync(join(ROOT, ".publicignore"))
const SCRATCH_ROOT = (() => {
  const base = realpathSync(tmpdir())
  const oc = join(base, "opencode")
  return existsSync(oc) ? oc : base
})()

const createdDirs: string[] = []
afterAll(() => {
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(SCRATCH_ROOT, prefix))
  createdDirs.push(dir)
  return dir
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseYamlFile(relPath: string): Record<string, unknown> {
  const abs = join(ROOT, relPath)
  expect(existsSync(abs), `missing YAML file: ${relPath}`).toBe(true)
  const raw: unknown = Bun.YAML.parse(readFileSync(abs, "utf8"))
  expect(isRecord(raw), `${relPath} must parse to a YAML mapping`).toBe(true)
  if (!isRecord(raw)) throw new Error(`${relPath} did not parse to an object`)
  return raw
}

function collectRunSteps(workflow: Record<string, unknown>): Array<{
  readonly job: string
  readonly name: string
  readonly run: string
}> {
  const jobs = workflow.jobs
  if (!isRecord(jobs)) return []
  const out: Array<{ readonly job: string; readonly name: string; readonly run: string }> = []
  for (const [jobName, jobVal] of Object.entries(jobs)) {
    if (!isRecord(jobVal) || !Array.isArray(jobVal.steps)) continue
    for (const step of jobVal.steps) {
      if (!isRecord(step) || typeof step.run !== "string") continue
      out.push({
        job: jobName,
        name: typeof step.name === "string" ? step.name : step.run.split("\n")[0] ?? "(unnamed)",
        run: step.run,
      })
    }
  }
  return out
}

function assertAllActionsShaPinned(relPath: string): void {
  const raw = readFileSync(join(ROOT, relPath), "utf8")
  expect(raw).not.toMatch(/uses:\s+[^@\s]+@v\d/)
  for (const match of raw.matchAll(/uses:\s+([^\s#]+)/g)) {
    expect(match[1], `${relPath} action ${match[1] ?? ""} must be SHA-pinned`).toMatch(
      /@[0-9a-f]{40}$/,
    )
  }
}

function diagnosticsInput(version: string) {
  return {
    package: { name: "hmoc-steward-acp", version },
    host: {
      platform: "darwin",
      arch: "arm64",
      target: "darwin-arm64",
      isWsl: false,
      nodeVersion: "22.0.0",
      bunVersion: null,
    },
    opencode: {
      resolved: "/Users/alice/.opencode/bin/opencode",
      detected: "2.6.6",
      supported: true,
      range: ">=2.1.4 <3",
      status: "supported" as const,
      desktop: { status: "unknown" as const, reason: "no-desktop-evidence", apps: [] },
    },
    harnesses: [
      {
        id: "devin",
        path: "/Users/alice/.local/bin/devin",
        detected: "3000.17.27",
        detectedDetail: "probed",
        declared: null,
        testedBaseline: null,
        verdict: "unverified",
      },
    ],
  }
}

function makePublicRoot(): string {
  const root = scratch("acp-v2-63-public-root-")
  const files = [
    "package.json",
    "src/harnesses/claude-acp/detect.mjs",
    "src/harnesses/cursor/detect.mjs",
    "src/harnesses/github-copilot/detect.mjs",
    "src/harnesses/github-copilot/profile.ts",
    "src/harness-descriptors.mjs",
    "src/host-detect-fold.mjs",
  ]
  for (const rel of files) {
    const dest = join(root, rel)
    mkdirSync(join(dest, ".."), { recursive: true })
    writeFileSync(dest, readFileSync(join(ROOT, rel), "utf8"))
  }
  return root
}

describe("ACP-V2-63 public nightly upstream alignment workflow", () => {
  test("nightly-upstream-alignment.yml is public-repo-gated, ubuntu-latest, Bun 1.5.0, SHA-pinned, github.token-only, and deduplicates one [Upstream Alignment] issue", () => {
    const rel = ".github/workflows/nightly-upstream-alignment.yml"
    const wf = parseYamlFile(rel)
    const raw = readFileSync(join(ROOT, rel), "utf8")
    assertAllActionsShaPinned(rel)

    const onBlock = wf.on
    expect(isRecord(onBlock)).toBe(true)
    if (isRecord(onBlock)) {
      const schedule = onBlock.schedule
      expect(Array.isArray(schedule)).toBe(true)
      if (Array.isArray(schedule)) {
        expect(schedule.filter(isRecord).map((entry) => entry.cron)).toContain("0 3 * * *")
      }
      expect("workflow_dispatch" in onBlock).toBe(true)
    }

    expect(wf.permissions).toEqual({ contents: "read", issues: "write" })
    const jobs = wf.jobs
    expect(isRecord(jobs)).toBe(true)
    if (isRecord(jobs)) {
      const job = jobs["check-upstream"]
      expect(isRecord(job)).toBe(true)
      if (isRecord(job)) {
        expect(job["runs-on"]).toBe("ubuntu-latest")
        expect(job.if).toBe(
          "github.repository == 'shynlee04/hmoc-steward-acp' || github.event_name == 'workflow_dispatch'",
        )
        expect(Array.isArray(job.steps)).toBe(true)
        if (Array.isArray(job.steps)) {
          const setupBun = job.steps.find(
            (step) =>
              isRecord(step) &&
              typeof step.uses === "string" &&
              step.uses.startsWith("oven-sh/setup-bun@"),
          )
          expect(isRecord(setupBun)).toBe(true)
          if (isRecord(setupBun) && isRecord(setupBun.with)) {
            expect(setupBun.with["bun-version"]).toBe("1.5.0")
          }
        }
      }
    }

    expect(raw).toContain("scripts/check-upstream-versions.ts")
    expect(raw).toContain("--json")
    expect(raw).toContain("--check-docs")
    expect(raw).toContain("${{ github.token }}")
    expect(raw).toContain("<!-- hmoc-nightly-upstream-alignment -->")
    expect(raw).toContain("[Upstream Alignment]")
    expect(raw).toContain("compat-drift")
    expect(raw).toContain("needs-triage")
    expect(raw).not.toContain("secrets.")
    expect(raw).not.toContain("NPM_TOKEN")
    expect(raw).not.toContain("npm publish")
    expect(raw).not.toContain("git push")
    expect(raw).not.toContain("git commit")
    for (const secretEnv of [
      "ANTHROPIC_",
      "OPENAI_",
      "GEMINI_",
      "GOOGLE_",
      "DEVIN_",
      "CURSOR_",
      "OPENCODE_",
    ]) {
      expect(raw, `nightly workflow must not reference ${secretEnv}`).not.toContain(secretEnv)
    }
    for (const step of collectRunSteps(wf)) {
      expect(step.run, `nightly step '${step.name}' must not interpolate ${{ }}`).not.toContain("${{")
    }
  }, 15_000)
})

describe("ACP-V2-63 public-mode check-upstream-versions", () => {
  test("resolves fallback pins from package.json and DECLARED_ACP_VERSIONS without private baseline or docs script, and skips --check-docs gracefully", async () => {
    const root = makePublicRoot()
    const pkg: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    if (!isRecord(pkg) || !isRecord(pkg.devDependencies)) throw new Error("package.json fixture invalid")
    const devDeps = pkg.devDependencies
    const depVersion = (name: string): string => {
      const value = devDeps[name]
      if (typeof value !== "string") throw new Error(`missing devDependency ${name}`)
      return value
    }

    const pins = readRepoVersionPins(root)
    expect(pins.hostVersion).toBe(depVersion("@opencode/plugin"))
    expect(pins.opencodeClient).toBe(depVersion("@opencode/plugin"))
    expect(pins.opencodePlugin).toBe(depVersion("@opencode/plugin"))
    expect(pins.opentuiCore).toBe(depVersion("@opentui/core"))
    expect(pins.opentuiSolid).toBe(depVersion("@opentui/solid"))
    expect(pins.acpSdk).toBe(depVersion("@agentclientprotocol/sdk"))
    expect(pins.antigravityAcp).toBe("1.4.3")
    expect(pins.devinCli).toBeNull()
    expect(pins.antigravityCli).toBeNull()
    expect(pins.declaredMismatches.size).toBe(0)

    expect(() => readRepoVersionPins(root, "scripts/development-baseline.json")).toThrow(/baseline/i)

    const table: Record<string, string> = {
      "https://api.github.com/repos/anomalyco/opencode/releases/latest": JSON.stringify({
        tag_name: `v${pins.hostVersion}`,
      }),
      "https://registry.npmjs.org/%40opencode%2Fplugin/latest": JSON.stringify({
        name: "@opencode/plugin",
        version: pins.opencodePlugin,
      }),
      "https://registry.npmjs.org/%40opencode%2Fclient/latest": JSON.stringify({
        name: "@opencode/client",
        version: pins.opencodeClient,
      }),
      "https://registry.npmjs.org/%40opencode%2Ftheme/latest": JSON.stringify({
        name: "@opencode/theme",
        version: pins.opencodeTheme,
      }),
      "https://registry.npmjs.org/%40opentui%2Fcore/latest": JSON.stringify({
        name: "@opentui/core",
        version: pins.opentuiCore,
      }),
      "https://registry.npmjs.org/%40opentui%2Fsolid/latest": JSON.stringify({
        name: "@opentui/solid",
        version: pins.opentuiSolid,
      }),
      "https://registry.npmjs.org/%40agentclientprotocol%2Fsdk/latest": JSON.stringify({
        name: "@agentclientprotocol/sdk",
        version: pins.acpSdk,
      }),
      "https://docs.devin.ai/cli/changelog/stable.md": "## Changelog\n\n## 3000.17.27\n",
      "https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest":
        JSON.stringify({ tag_name: "v1.6.1" }),
      "https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json":
        JSON.stringify({ id: "antigravity-acp", version: pins.antigravityAcp, distribution: { binary: {} } }),
      "https://registry.npmjs.org/%40agentclientprotocol%2Fclaude-agent-acp/latest": JSON.stringify({
        name: "@agentclientprotocol/claude-agent-acp",
        version: pins.claudeAcp,
      }),
      "https://registry.npmjs.org/%40xai-official%2Fgrok/latest": JSON.stringify({
        name: "@xai-official/grok",
        version: "1.0.106",
      }),
      "https://raw.githubusercontent.com/agentclientprotocol/registry/main/cursor/agent.json":
        JSON.stringify({ id: "cursor", version: pins.cursorAcp, distribution: { binary: {} } }),
      "https://registry.npmjs.org/%40github%2Fcopilot/latest": JSON.stringify({
        name: "@github/copilot",
        version: pins.copilotCli,
      }),
      "https://registry.npmjs.org/%40github%2Fcopilot-language-server/latest": JSON.stringify({
        name: "@github/copilot-language-server",
        version: pins.copilotLanguageServer,
      }),
    }
    const makeFetch =
      (overrides: Record<string, { readonly ok: boolean; readonly status: number; readonly text: string }> = {}) =>
      async (url: string) => {
        const override = overrides[url]
        if (override !== undefined) return override
        const text = table[url]
        return text === undefined
          ? { ok: false, status: 404, text: "not found" }
          : { ok: true, status: 200, text }
      }

    let runCommandCalls = 0
    const report = await checkUpstreamVersions({
      rootDir: root,
      fetchImpl: makeFetch(),
      checkDocs: true,
      runCommand: () => {
        runCommandCalls += 1
        return { status: 1, stdout: "", stderr: "should not run" }
      },
      now: () => new Date("2026-12-21T03:00:00Z"),
    })

    expect(runCommandCalls).toBe(0)
    expect(report.hostVersion).toBe(depVersion("@opencode/plugin"))
    expect(report.exitCode).toBe(0)
    expect(report.counts.trueConflict).toBe(0)
    const docsItem = report.items.find((item) => item.id === "devin-acp-docs")
    expect(docsItem).toBeDefined()
    expect(docsItem?.status).toBe("informational-drift")
    expect(docsItem?.reason).toMatch(/skip/i)
    for (const item of report.items) {
      if (item.id === "devin-acp-docs") continue
      expect(item.status, `${item.id} should align: ${item.reason}`).toBe("aligned")
    }
    expect(report.items.find((item) => item.id === "devin-cli")?.pinnedVersion).toBeNull()
    expect(report.items.find((item) => item.id === "antigravity-cli")?.pinnedVersion).toBeNull()
    const markdown = formatMarkdownReport(report)
    expect(markdown).toContain("informational-drift")
    expect(markdown).toContain("docs-mirror-skipped")

    const drift = await checkUpstreamVersions({
      rootDir: root,
      fetchImpl: makeFetch({
        "https://api.github.com/repos/anomalyco/opencode/releases/latest": {
          ok: true,
          status: 200,
          text: JSON.stringify({ tag_name: "v3.0.0" }),
        },
      }),
      now: () => new Date("2026-12-21T03:00:00Z"),
    })
    expect(drift.status).toBe("true-conflict")
    expect(drift.exitCode).toBe(2)
    expect(drift.items.find((item) => item.id === "opencode-host")?.status).toBe("true-conflict")

    const unreachable = await checkUpstreamVersions({
      rootDir: root,
      fetchImpl: async (url: string) => {
        if (url.includes("google-antigravity/antigravity-cli")) throw new Error("ETIMEDOUT")
        return makeFetch()(url)
      },
      now: () => new Date("2026-12-21T03:00:00Z"),
    })
    const antigravityCli = unreachable.items.find((item) => item.id === "antigravity-cli")
    expect(antigravityCli?.status).toBe("informational-drift")
    expect(antigravityCli?.reason).toContain("ETIMEDOUT")
  }, 15_000)

  test("scripts/check-upstream-versions.ts and scripts/upstream-version-utils.ts carry zero private planning/doc references and zero private script imports", () => {
    for (const rel of ["scripts/check-upstream-versions.ts", "scripts/upstream-version-utils.ts"] as const) {
      const source = readFileSync(join(ROOT, rel), "utf8")
      expect(source, rel).not.toContain(".planning/")
      expect(source, rel).not.toContain("docs/agents")
      expect(source, rel).not.toContain("STATE.md")
      expect(source, rel).not.toContain("NPM_TOKEN")
      expect(source, rel).not.toMatch(/from\s+["'][^"']*(?:check-baseline|baseline-tool-schema|baseline-tool-registry|baseline-pin-rendering|align-baseline|baseline-corroboration|baseline-alignment-apply)/)
    }
  }, 15_000)

  test("check-upstream-versions probes data-declared 6th through 10th tools from baseline manifest and honors holds without code switches", async () => {
    const root = makePublicRoot()
    mkdirSync(join(root, "scripts"), { recursive: true })
    const baselineBase: Record<string, unknown> = existsSync(join(ROOT, "scripts", "development-baseline.json"))
      ? JSON.parse(readFileSync(join(ROOT, "scripts", "development-baseline.json"), "utf8"))
      : {
          host: { version: "2.6.7" },
          artifacts: {
            opencode: { version: "2.6.7" },
            agy: { version: "1.6.1" },
            devin: { version: "3000.17.27" },
          },
          selectedAcp: { version: "1.4.3" },
          dependencies: {
            "@opencode/client": "2.6.7",
            "@opentui/core": "0.9.18",
            "@opentui/solid": "0.9.18",
          },
        }
    baselineBase.tools = {
      "tool-6": {
        kind: "local-binary",
        version: "1.2.3",
        upstream: { kind: "npm", id: "tool-6-upstream", label: "Tool Six", packageName: "@synthetic/tool-six" },
      },
      "tool-7": {
        kind: "local-binary",
        version: "2.4.0",
        upstream: { kind: "github-release", id: "tool-7-upstream", label: "Tool Seven", repo: "synthetic-org/tool-seven" },
      },
      "tool-8": {
        kind: "packaged",
        version: "2026.12.20",
        upstream: { kind: "acp-registry", id: "tool-8-upstream", label: "Tool Eight", agentId: "tool-eight", versionScheme: "calver" },
      },
      "tool-9": {
        kind: "managed-artifact",
        version: "3.1.0",
        hold: { heldTo: "opencode", heldVersion: "2.6.7", reason: "Synthetic pin hold on tool-9" },
        upstream: { kind: "npm", id: "tool-9-upstream", label: "Tool Nine", packageName: "@synthetic/tool-nine" },
      },
      "tool-10": {
        kind: "packaged",
        version: "4.0.1",
        upstream: { kind: "npm", id: "tool-10-upstream", label: "Tool Ten", packageName: "@synthetic/tool-ten", supportedRange: ">=4.0.0 <5" },
      },
    }
    const baselineFile = join(root, "scripts", "development-baseline.json")
    const before = JSON.stringify(baselineBase, null, 2)
    writeFileSync(baselineFile, before)

    const pins = readRepoVersionPins(root)
    const table: Record<string, string> = {
      "https://api.github.com/repos/anomalyco/opencode/releases/latest": JSON.stringify({ tag_name: `v${pins.hostVersion}` }),
      "https://registry.npmjs.org/%40opencode%2Fplugin/latest": JSON.stringify({ version: pins.opencodePlugin }),
      "https://registry.npmjs.org/%40opencode%2Fclient/latest": JSON.stringify({ version: pins.opencodeClient }),
      "https://registry.npmjs.org/%40opencode%2Ftheme/latest": JSON.stringify({ version: pins.opencodeTheme }),
      "https://registry.npmjs.org/%40opentui%2Fcore/latest": JSON.stringify({ version: pins.opentuiCore }),
      "https://registry.npmjs.org/%40opentui%2Fsolid/latest": JSON.stringify({ version: pins.opentuiSolid }),
      "https://registry.npmjs.org/%40agentclientprotocol%2Fsdk/latest": JSON.stringify({ version: pins.acpSdk }),
      "https://docs.devin.ai/cli/changelog/stable.md": `## ${pins.devinCli ?? "3000.17.27"}\n`,
      "https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest": JSON.stringify({ tag_name: `v${pins.antigravityCli ?? "1.6.1"}` }),
      "https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json": JSON.stringify({ version: pins.antigravityAcp, distribution: { binary: {} } }),
      "https://registry.npmjs.org/%40agentclientprotocol%2Fclaude-agent-acp/latest": JSON.stringify({ version: pins.claudeAcp }),
      "https://registry.npmjs.org/%40xai-official%2Fgrok/latest": JSON.stringify({ version: "1.0.106" }),
      "https://raw.githubusercontent.com/agentclientprotocol/registry/main/cursor/agent.json": JSON.stringify({ version: pins.cursorAcp, distribution: { binary: {} } }),
      "https://registry.npmjs.org/%40github%2Fcopilot/latest": JSON.stringify({ version: pins.copilotCli }),
      "https://registry.npmjs.org/%40github%2Fcopilot-language-server/latest": JSON.stringify({ version: pins.copilotLanguageServer }),
      "https://registry.npmjs.org/%40synthetic%2Ftool-six/latest": JSON.stringify({ version: "1.2.4" }),
      "https://api.github.com/repos/synthetic-org/tool-seven/releases/latest": JSON.stringify({ tag_name: "v2.4.0" }),
      "https://raw.githubusercontent.com/agentclientprotocol/registry/main/tool-eight/agent.json": JSON.stringify({ version: "2026.12.23", distribution: { binary: {} } }),
      "https://registry.npmjs.org/%40synthetic%2Ftool-nine/latest": JSON.stringify({ version: "9.0.0" }),
      "https://registry.npmjs.org/%40synthetic%2Ftool-ten/latest": JSON.stringify({ version: "4.0.1" }),
    }
    const report = await checkUpstreamVersions({
      rootDir: root,
      fetchImpl: async (url) => {
        const text = table[url]
        return text === undefined
          ? { ok: false, status: 404, text: "not found" }
          : { ok: true, status: 200, text }
      },
      now: () => new Date("2026-12-23T03:00:00Z"),
    })

    expect(report.exitCode).toBe(0)
    expect(report.items.find((i) => i.id === "tool-6-upstream")).toMatchObject({ status: "informational-drift", upstreamVersion: "1.2.4" })
    expect(report.items.find((i) => i.id === "tool-7-upstream")).toMatchObject({ status: "aligned", upstreamVersion: "2.4.0" })
    expect(report.items.find((i) => i.id === "tool-8-upstream")).toMatchObject({ status: "informational-drift", upstreamVersion: "2026.12.23" })
    expect(report.items.find((i) => i.id === "tool-9-upstream")).toMatchObject({
      status: "informational-drift",
      upstreamVersion: "9.0.0",
      pinHold: { heldTo: "opencode", heldVersion: "2.6.7" },
    })
    expect(report.items.find((i) => i.id === "tool-10-upstream")).toMatchObject({ status: "aligned", upstreamVersion: "4.0.1" })
    expect(report.pinHolds.some((h) => h.id === "tool-9-upstream")).toBe(true)
    expect(readFileSync(baselineFile, "utf8")).toBe(before)

    // Public fallback (no development-baseline.json): extraTargets still drives synthetic 6th-10th targets cleanly.
    const pubRoot = makePublicRoot()
    expect(existsSync(join(pubRoot, "scripts", "development-baseline.json"))).toBe(false)
    const pubReport = await checkUpstreamVersions({
      rootDir: pubRoot,
      extraTargets: [
        { id: "tool-6-public", pinnedVersion: "1.2.3", upstream: { kind: "npm", packageName: "@synthetic/tool-six" } },
        {
          id: "tool-9-public",
          pinnedVersion: "3.1.0",
          pinHold: { heldTo: "opencode", heldVersion: "2.6.7", reason: "Public hold test" },
          upstream: { kind: "npm", packageName: "@synthetic/tool-nine" },
        },
      ],
      fetchImpl: async (url) => {
        const text = table[url]
        return text === undefined ? { ok: false, status: 404, text: "not found" } : { ok: true, status: 200, text }
      },
      now: () => new Date("2026-12-23T03:00:00Z"),
    })
    expect(pubReport.exitCode).toBe(0)
    expect(pubReport.items.find((i) => i.id === "tool-6-public")).toMatchObject({ status: "informational-drift", upstreamVersion: "1.2.4" })
    expect(pubReport.items.find((i) => i.id === "tool-9-public")).toMatchObject({ status: "informational-drift", upstreamVersion: "9.0.0" })

    // Malformed / unsupported upstream declaration in baseline fails closed before any network call.
    const badRoot = makePublicRoot()
    mkdirSync(join(badRoot, "scripts"), { recursive: true })
    writeFileSync(
      join(badRoot, "scripts", "development-baseline.json"),
      JSON.stringify({
        ...baselineBase,
        tools: {
          "tool-bad": {
            version: "1.0.0",
            upstream: { kind: "shell-exec", command: "id" },
          },
        },
      }),
    )
    let badFetchCalls = 0
    await expect(
      checkUpstreamVersions({
        rootDir: badRoot,
        fetchImpl: async () => {
          badFetchCalls += 1
          return { ok: true, status: 200, text: "{}" }
        },
      }),
    ).rejects.toThrow()
    expect(badFetchCalls).toBe(0)
  }, 15_000)

  test("T64 Seat C Finding 5: maps reason-only holds including selectedAcp, validates heldTo/heldVersion pairs, and keeps public fallback report-only", async () => {
    const root = makePublicRoot()
    mkdirSync(join(root, "scripts"), { recursive: true })
    const baselineObj = {
      host: { version: "2.6.7" },
      artifacts: {
        opencode: { version: "2.6.7" },
        agy: { version: "1.6.1" },
        devin: { version: "3000.17.27" },
      },
      selectedAcp: {
        version: "1.4.3",
        hold: { reason: "Managed Antigravity ACP 1.4.3 requires manual operator verification." },
      },
      tools: {
        "tool-held-reason": {
          kind: "managed-artifact",
          version: "1.0.0",
          hold: { reason: "Reason-only hold without heldTo pair." },
          upstream: { kind: "npm", id: "tool-held-reason-up", label: "Held Tool", packageName: "@synthetic/held-tool" },
        },
      },
      dependencies: {
        "@opencode/client": "2.6.7",
        "@opentui/core": "0.9.18",
        "@opentui/solid": "0.9.18",
      },
    }
    const baselinePath = join(root, "scripts", "development-baseline.json")
    const before = JSON.stringify(baselineObj, null, 2)
    writeFileSync(baselinePath, before)

    const report = await checkUpstreamVersions({
      rootDir: root,
      fetchImpl: async (url) => {
        if (url.includes("antigravity-acp/agent.json")) return { ok: true, status: 200, text: JSON.stringify({ version: "2.0.0", distribution: { binary: {} } }) }
        if (url.includes("held-tool/latest")) return { ok: true, status: 200, text: JSON.stringify({ version: "9.0.0" }) }
        if (url.includes("anomalyco/opencode/releases/latest")) return { ok: true, status: 200, text: JSON.stringify({ tag_name: "v2.6.7" }) }
        if (url.includes("antigravity-cli/releases/latest")) return { ok: true, status: 200, text: JSON.stringify({ tag_name: "v1.6.1" }) }
        if (url.includes("docs.devin.ai")) return { ok: true, status: 200, text: "## 3000.17.27\n" }
        if (url.includes("cursor/agent.json")) return { ok: true, status: 200, text: JSON.stringify({ version: "2026.12.10", distribution: { binary: {} } }) }
        if (url.includes("claude-agent-acp")) return { ok: true, status: 200, text: JSON.stringify({ version: "0.118.1" }) }
        if (url.includes("copilot-language-server")) return { ok: true, status: 200, text: JSON.stringify({ version: "1.582.0" }) }
        if (url.includes("copilot/latest")) return { ok: true, status: 200, text: JSON.stringify({ version: "1.0.129" }) }
        if (url.includes("grok/latest")) return { ok: true, status: 200, text: JSON.stringify({ version: "1.0.106" }) }
        if (url.includes("sdk/latest")) return { ok: true, status: 200, text: JSON.stringify({ version: "2.15.0" }) }
        if (url.includes("opentui")) return { ok: true, status: 200, text: JSON.stringify({ version: "0.9.18" }) }
        return { ok: true, status: 200, text: JSON.stringify({ version: "2.6.7" }) }
      },
      now: () => new Date("2026-12-23T03:00:00Z"),
    })
    expect(report.exitCode).toBe(0)
    expect(report.counts.trueConflict).toBe(0)
    expect(report.items.find((i) => i.id === "antigravity-acp-registry")).toMatchObject({
      status: "informational-drift",
      pinHold: { reason: "Managed Antigravity ACP 1.4.3 requires manual operator verification." },
    })
    expect(report.items.find((i) => i.id === "tool-held-reason-up")).toMatchObject({
      status: "informational-drift",
      pinHold: { reason: "Reason-only hold without heldTo pair." },
    })
    expect(report.pinHolds.some((h) => h.id === "antigravity-acp-registry")).toBe(true)
    expect(report.pinHolds.some((h) => h.id === "tool-held-reason-up")).toBe(true)
    const md = formatMarkdownReport(report)
    expect(md).toContain("`antigravity-acp-registry` held at `1.4.3`: Managed Antigravity ACP 1.4.3")
    expect(md).not.toContain("bound to `undefined`")
    expect(readFileSync(baselinePath, "utf8")).toBe(before)

    // Half-paired heldTo / heldVersion must fail closed before any network request!
    for (const badHold of [
      { reason: "missing heldVersion", heldTo: "opencode" },
      { reason: "missing heldTo", heldVersion: "2.6.7" },
    ]) {
      const badRoot = makePublicRoot()
      mkdirSync(join(badRoot, "scripts"), { recursive: true })
      writeFileSync(
        join(badRoot, "scripts", "development-baseline.json"),
        JSON.stringify({ ...baselineObj, selectedAcp: { version: "1.4.3", hold: badHold } }),
      )
      let fetches = 0
      await expect(
        checkUpstreamVersions({ rootDir: badRoot, fetchImpl: async () => { fetches += 1; return { ok: true, status: 200, text: "{}" } } }),
      ).rejects.toThrow(/heldTo|heldVersion/i)
      expect(fetches).toBe(0)
    }

    // Public fallback (no development-baseline.json) remains report-only and accepts reason-only extraTarget holds while rejecting half-paired holds.
    const pubRoot = makePublicRoot()
    expect(existsSync(join(pubRoot, "scripts", "development-baseline.json"))).toBe(false)
    let pubBadFetches = 0
    await expect(
      checkUpstreamVersions({
        rootDir: pubRoot,
        extraTargets: [{
          id: "pub-bad-hold",
          pinnedVersion: "1.0.0",
          pinHold: { heldTo: "opencode", heldVersion: "", reason: "bad pair" },
          upstream: { kind: "npm", packageName: "@synthetic/pub-bad" },
        }],
        fetchImpl: async () => { pubBadFetches += 1; return { ok: true, status: 200, text: "{}" } },
      }),
    ).rejects.toThrow()
    expect(pubBadFetches).toBe(0)
  }, 15_000)

  test("T64 Seat A Finding 4 & 5: default metadata fetch pins official hosts, refuses unsafe redirects before contact, bounds streams before buffering, strips tokens, and rejects symlinked baselines", async () => {
    const root = makePublicRoot()
    const outside = scratch("acp-v2-63-sym-outside-")
    const outsideBaseline = join(outside, "development-baseline.json")
    writeFileSync(outsideBaseline, JSON.stringify({
      host: { version: "2.6.7" },
      artifacts: { opencode: { version: "2.6.7" }, agy: { version: "1.6.1" }, devin: { version: "3000.17.27" } },
      selectedAcp: { version: "1.4.3" },
      dependencies: { "@opencode/client": "2.6.7", "@opentui/core": "0.9.18", "@opentui/solid": "0.9.18" },
    }))
    mkdirSync(join(root, "scripts"), { recursive: true })
    symlinkSync(outsideBaseline, join(root, "scripts", "development-baseline.json"))
    expect(() => readRepoVersionPins(root)).toThrow(/symlink/i)

    const cleanRoot = makePublicRoot()
    const prevFetch = globalThis.fetch
    const prevGhToken = process.env.GH_TOKEN
    const prevGithubToken = process.env.GITHUB_TOKEN
    const ghTokenCanary = `gh-canary-${randomBytes(12).toString("hex")}`
    const githubTokenCanary = `github-canary-${randomBytes(12).toString("hex")}`
    try {
      process.env.GH_TOKEN = ghTokenCanary
      process.env.GITHUB_TOKEN = githubTokenCanary
      const seenAuthHeaders: Array<string | null> = []
      const contactedUrls: string[] = []
      let bigChunksPulled = 0

      const stub: typeof fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
          contactedUrls.push(url)
          const headers = new Headers(init?.headers)
          seenAuthHeaders.push(headers.get("authorization"))
          expect(init?.redirect).toBe("manual")
          if (url.includes("anomalyco/opencode/releases/latest")) {
            return new Response(null, { status: 302, headers: { location: "https://evil.example/redirected" } })
          }
          if (url.includes("docs.devin.ai")) {
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                bigChunksPulled += 1
                if (bigChunksPulled > 40) {
                  controller.close()
                  return
                }
                controller.enqueue(new Uint8Array(256 * 1024))
              },
            })
            return new Response(stream, { status: 200 })
          }
          if (url.includes("agent.json")) {
            return new Response(JSON.stringify({ version: "1.4.3", distribution: { binary: {} } }), { status: 200 })
          }
          if (url.includes("releases/latest")) {
            return new Response(JSON.stringify({ tag_name: "v1.6.1" }), { status: 200 })
          }
          return new Response(JSON.stringify({ version: "2.6.7" }), { status: 200 })
        },
        { preconnect: prevFetch.preconnect },
      )
      globalThis.fetch = stub

      const report = await checkUpstreamVersions({ rootDir: cleanRoot, now: () => new Date("2026-12-23T03:00:00Z") })
      expect(seenAuthHeaders.every((h) => h === null)).toBe(true)
      expect(contactedUrls.some((u) => u.includes("evil.example"))).toBe(false)
      expect(bigChunksPulled).toBeLessThan(20)
      expect(report.items.find((i) => i.id === "opencode-host")?.reason).toMatch(/unreachable|untrusted|redirect/i)
      expect(report.items.find((i) => i.id === "devin-cli")?.reason).toMatch(/unreachable|byte limit|exceed/i)
    } finally {
      globalThis.fetch = prevFetch
      if (prevGhToken === undefined) delete process.env.GH_TOKEN
      else process.env.GH_TOKEN = prevGhToken
      if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN
      else process.env.GITHUB_TOKEN = prevGithubToken
    }
  }, 15_000)
})

interface TriageRecorder {
  readonly apiCalls: string[]
  readonly addedLabels: string[][]
  readonly removedLabels: string[]
  readonly createdComments: string[]
  readonly updatedComments: Array<{ readonly id: number; readonly body: string }>
  readonly closedCount: number
}

interface TriageCommentFixture {
  readonly id: number
  readonly body: string
  readonly user?: { readonly login: string; readonly type: string }
}

async function executeTriage(
  envVars: Record<string, string>,
  opts: {
    readonly existingLabels?: readonly string[]
    readonly existingComments?: readonly TriageCommentFixture[]
    readonly latestVersion?: string
    readonly pullRequestPayload?: boolean
  } = {},
): Promise<TriageRecorder> {
  const wf = parseYamlFile(".github/workflows/triage-public-issues.yml")
  const jobs = wf.jobs
  if (!isRecord(jobs)) throw new Error("triage workflow has no jobs")
  const triage = jobs.triage
  if (!isRecord(triage) || !Array.isArray(triage.steps)) throw new Error("triage workflow has no steps")
  const step = triage.steps.find(
    (entry) =>
      isRecord(entry) &&
      typeof entry.uses === "string" &&
      entry.uses.startsWith("actions/github-script@"),
  )
  if (!isRecord(step) || !isRecord(step.with) || typeof step.with.script !== "string") {
    throw new Error("triage workflow missing github-script body")
  }
  const scriptBody = step.with.script

  const apiCalls: string[] = []
  const addedLabels: string[][] = []
  const removedLabels: string[] = []
  const createdComments: string[] = []
  const updatedComments: Array<{ readonly id: number; readonly body: string }> = []
  let closedCount = 0
  const github = {
    rest: {
      issues: {
        listLabelsOnIssue: async () => {
          apiCalls.push("listLabelsOnIssue")
          return { data: (opts.existingLabels ?? []).map((name) => ({ name })) }
        },
        addLabels: async (params: { readonly labels: string[] }) => {
          apiCalls.push("addLabels")
          addedLabels.push(params.labels)
          return { data: [] }
        },
        removeLabel: async (params: { readonly name: string }) => {
          apiCalls.push("removeLabel")
          removedLabels.push(params.name)
          return { data: {} }
        },
        listComments: async () => {
          apiCalls.push("listComments")
          return {
            data: (opts.existingComments ?? []).map((comment) => ({
              id: comment.id,
              body: comment.body,
              user: comment.user ?? { login: "github-actions[bot]", type: "Bot" },
            })),
          }
        },
        createComment: async (params: { readonly body: string }) => {
          apiCalls.push("createComment")
          createdComments.push(params.body)
          return { data: { id: 900 } }
        },
        updateComment: async (params: { readonly comment_id: number; readonly body: string }) => {
          apiCalls.push("updateComment")
          updatedComments.push({ id: params.comment_id, body: params.body })
          return { data: { id: params.comment_id } }
        },
        update: async () => {
          apiCalls.push("update")
          closedCount += 1
          return { data: {} }
        },
      },
      repos: {
        getContent: async () => {
          apiCalls.push("getContent")
          const payload = JSON.stringify({
            name: "hmoc-steward-acp",
            version: opts.latestVersion ?? "0.8.1",
          })
          return {
            data: {
              content: Buffer.from(payload, "utf8").toString("base64"),
              encoding: "base64",
            },
          }
        },
      },
    },
  }
  const context =
    opts.pullRequestPayload === true
      ? {
          repo: { owner: "shynlee04", repo: "hmoc-steward-acp" },
          payload: {
            issue: {
              pull_request: { url: "https://api.github.com/repos/shynlee04/hmoc-steward-acp/pulls/9" },
            },
          },
        }
      : { repo: { owner: "shynlee04", repo: "hmoc-steward-acp" } }
  const defaults: Record<string, string> = {
    EVENT_NAME: "issues",
    ACTOR: "reporter",
    SENDER_TYPE: "User",
    ISSUE_NUMBER: "42",
    ISSUE_USER_LOGIN: "reporter",
    COMMENT_USER_LOGIN: "reporter",
  }
  const effectiveEnv: Record<string, string> = { ...defaults, ...envVars }
  const saved: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(effectiveEnv)) {
    saved[key] = process.env[key]
    process.env[key] = value
  }
  const dir = scratch("acp-v2-63-triage-")
  try {
    const scriptPath = join(dir, "triage-script.cjs")
    writeFileSync(scriptPath, `module.exports = async function(github, context) {\n${scriptBody}\n};\n`, "utf8")
    const runner: unknown = createRequire(scriptPath)(scriptPath)
    if (typeof runner !== "function") throw new Error("triage script loader is not callable")
    await Promise.resolve(Reflect.apply(runner, undefined, [github, context]))
  } finally {
    for (const [key, prev] of Object.entries(saved)) {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
  }
  return { apiCalls, addedLabels, removedLabels, createdComments, updatedComments, closedCount }
}

describe("ACP-V2-63 upgraded deterministic public triage workflow", () => {
  test("triage-public-issues.yml handles issues:opened and issue_comment:created with env-only bindings, bot guard, SHA pins, and updateComment-only refresh", () => {
    const rel = ".github/workflows/triage-public-issues.yml"
    const wf = parseYamlFile(rel)
    const raw = readFileSync(join(ROOT, rel), "utf8")
    assertAllActionsShaPinned(rel)

    const onBlock = wf.on
    expect(isRecord(onBlock)).toBe(true)
    if (isRecord(onBlock)) {
      expect(isRecord(onBlock.issues) ? onBlock.issues.types : undefined).toEqual(["opened"])
      expect(isRecord(onBlock.issue_comment) ? onBlock.issue_comment.types : undefined).toEqual([
        "created",
      ])
    }
    expect(wf.permissions).toEqual({ contents: "read", issues: "write" })
    const jobs = wf.jobs
    expect(isRecord(jobs)).toBe(true)
    if (!isRecord(jobs)) return
    const triage = jobs.triage
    expect(isRecord(triage)).toBe(true)
    if (!isRecord(triage)) return
    expect(triage.if).toBe("github.repository == 'shynlee04/hmoc-steward-acp'")
    if (!Array.isArray(triage.steps)) return
    const scriptStep = triage.steps.find(
      (step) =>
        isRecord(step) && typeof step.uses === "string" && step.uses.startsWith("actions/github-script@"),
    )
    expect(isRecord(scriptStep)).toBe(true)
    if (!isRecord(scriptStep)) return
    const env = isRecord(scriptStep.env) ? scriptStep.env : {}
    expect(env.EVENT_NAME).toBe("${{ github.event_name }}")
    expect(env.ISSUE_NUMBER).toBe("${{ github.event.issue.number }}")
    expect(env.ISSUE_TITLE).toBe("${{ github.event.issue.title }}")
    expect(env.ISSUE_BODY).toBe("${{ github.event.issue.body }}")
    expect(env.ISSUE_USER_LOGIN).toBe("${{ github.event.issue.user.login }}")
    expect(env.COMMENT_BODY).toBe("${{ github.event.comment.body }}")
    expect(env.COMMENT_USER_LOGIN).toBe("${{ github.event.comment.user.login }}")
    expect(env.ACTOR).toBe("${{ github.actor }}")
    expect(env.SENDER_TYPE).toBe("${{ github.event.sender.type }}")
    expect(env.IS_PULL_REQUEST).toBe("${{ github.event.issue.pull_request != null }}")
    expect(env.ISSUE_STATE).toBe("${{ github.event.issue.state }}")

    const scriptBody =
      isRecord(scriptStep.with) && typeof scriptStep.with.script === "string"
        ? scriptStep.with.script
        : ""
    expect(scriptBody.length).toBeGreaterThan(0)
    expect(scriptBody).not.toContain("${{")
    expect(scriptBody).toContain("endsWith(\"[bot]\")")
    expect(scriptBody).toContain("Bot")
    expect(scriptBody).toContain("<!-- hmoc-triage-bot:v2 -->")
    expect(scriptBody).toContain("updateComment")
    expect(scriptBody).toContain("needs-info")
    expect(scriptBody).toContain("triage:ready")
    expect(scriptBody).toContain("#quick-troubleshooting")
    expect(scriptBody).toContain("#google-ai-ultra-vs-antigravity")
    expect(scriptBody).toContain("#diagnostics-and-doctor")
    expect(scriptBody).toContain("npx hmoc-steward-acp@latest")
    expect(scriptBody).toContain("provider-collision")
    expect(scriptBody).toContain("signed-out")
    expect(scriptBody).not.toMatch(/issues\.update\b/)
    expect(scriptBody).not.toMatch(/state\s*:\s*["']closed["']/)

    const withoutComments = raw.replace(/^[ \t]*#.*$/gm, "")
    expect(withoutComments).not.toMatch(/issues\.update\b/)
    expect(withoutComments).not.toContain("secrets.")
    expect(withoutComments).not.toContain("NPM_TOKEN")
    for (const secretEnv of [
      "ANTHROPIC_",
      "OPENAI_",
      "GEMINI_",
      "GOOGLE_",
      "DEVIN_",
      "CURSOR_",
      "OPENCODE_",
    ]) {
      expect(withoutComments, `triage workflow must not reference ${secretEnv}`).not.toContain(
        secretEnv,
      )
    }
    for (const step of collectRunSteps(wf)) {
      expect(step.run).not.toContain("${{")
    }
  }, 15_000)

  test("triage script classifies true-conflict vs recoverable, detects stale Steward versions, links canonical docs, and flags needs-info", async () => {
    const missing = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity google-ai-plan",
        ISSUE_BODY: [
          "### Conflict classification",
          "provider-collision",
          "### OS and architecture",
          "_No response_",
          "### OpenCode CLI / Desktop version",
          "_No response_",
          "### Redacted diagnostics output (`npx hmoc-steward-acp --diagnostics`)",
          "_No response_",
          'Reported stewardVersion "0.7.0"; signed out auth login; missing binary; permissions; compaction continuity; GUI TUI',
        ].join("\n"),
      },
      { latestVersion: "0.8.1" },
    )
    expect(missing.closedCount).toBe(0)
    expect(missing.apiCalls).not.toContain("update")
    expect(missing.addedLabels.flat()).toEqual(["needs-triage", "compat-conflict", "needs-info"])
    expect(missing.createdComments).toHaveLength(1)
    expect(missing.updatedComments).toEqual([])
    const body = missing.createdComments[0] ?? ""
    expect(body).toContain("<!-- hmoc-triage-bot:v2 -->")
    expect(body.startsWith("> *This checklist was posted automatically by deterministic rule-based issue triage.*")).toBe(true)
    expect(body).toContain("npx hmoc-steward-acp@latest")
    expect(body).toContain("docs/support.md#quick-troubleshooting")
    expect(body).toContain("docs/support.md#google-ai-ultra-vs-antigravity")
    expect(body).toContain("docs/support.md#diagnostics-and-doctor")
    expect(body).toContain("docs/quickstart.md")
    expect(body).toContain("docs/operations.md")

    const recoverable = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Bug]: signed out and quota exhausted",
        ISSUE_BODY: [
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Steps to reproduce",
          "1. open picker",
          "signed-out quota-exhausted",
        ].join("\n"),
      },
      { latestVersion: "0.8.1" },
    )
    expect(recoverable.addedLabels.flat()).toContain("bug")
    expect(recoverable.addedLabels.flat()).not.toContain("compat-conflict")
    expect(recoverable.addedLabels.flat()).toContain("needs-info")
    expect(recoverable.closedCount).toBe(0)
  }, 15_000)

  test("triage script guards bot loops and non-author comments", async () => {
    const actorBot = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ACTOR: "dependabot[bot]",
        SENDER_TYPE: "User",
        COMMENT_BODY: "### Redacted diagnostics output\n```json\n{\"stewardVersion\":\"0.8.1\"}\n```",
      },
      { existingLabels: ["needs-triage", "needs-info"] },
    )
    expect(actorBot.apiCalls).toEqual([])
    expect(actorBot.addedLabels).toEqual([])
    expect(actorBot.removedLabels).toEqual([])
    expect(actorBot.updatedComments).toEqual([])

    const senderBot = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ACTOR: "human-login",
        SENDER_TYPE: "Bot",
        COMMENT_BODY: "### Redacted diagnostics output\n```json\n{\"stewardVersion\":\"0.8.1\"}\n```",
      },
      { existingLabels: ["needs-triage", "needs-info"] },
    )
    expect(senderBot.apiCalls).toEqual([])

    const nonAuthor = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "maintainer",
        COMMENT_BODY: [
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Redacted diagnostics output",
          '```json\n{"stewardVersion":"0.8.1","conflicts":[]}\n```',
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
        ].join("\n"),
      },
      { existingLabels: ["needs-triage", "needs-info"] },
    )
    expect(nonAuthor.apiCalls).toEqual([])
  }, 15_000)

  test("triage script removes needs-info, adds triage:ready, and refreshes the single marker comment in place via updateComment", async () => {
    const resolved = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_NUMBER: "42",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: ["### Conflict classification", "provider-collision"].join("\n"),
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: [
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
          "### Redacted diagnostics output",
          '```json\n{"stewardVersion":"0.8.1","conflicts":[],"harnesses":[]}\n```',
        ].join("\n"),
      },
      {
        existingLabels: ["needs-triage", "compat-conflict", "needs-info"],
        existingComments: [
          { id: 77, body: "old checklist\n<!-- hmoc-triage-bot:v2 -->" },
          { id: 78, body: "unrelated human comment" },
        ],
        latestVersion: "0.8.1",
      },
    )
    expect(resolved.closedCount).toBe(0)
    expect(resolved.apiCalls).not.toContain("update")
    expect(resolved.removedLabels).toEqual(["needs-info"])
    expect(resolved.addedLabels.flat()).toEqual(["triage:ready"])
    expect(resolved.updatedComments).toHaveLength(1)
    expect(resolved.updatedComments[0]?.id).toBe(77)
    expect(resolved.updatedComments[0]?.body).toContain("<!-- hmoc-triage-bot:v2 -->")
    expect(resolved.updatedComments[0]?.body).toContain("triage:ready")
    expect(resolved.updatedComments[0]?.body).toContain("docs/support.md#quick-troubleshooting")
    expect(resolved.createdComments).toEqual([])

    const stillMissing = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_NUMBER: "42",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: "### Conflict classification\nprovider-collision",
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: "still reproducing on my machine",
      },
      {
        existingLabels: ["needs-triage", "needs-info"],
        existingComments: [{ id: 88, body: "old checklist\n<!-- hmoc-triage-bot:v2 -->" }],
      },
    )
    expect(stillMissing.removedLabels).toEqual([])
    expect(stillMissing.addedLabels.flat()).not.toContain("triage:ready")
    expect(stillMissing.updatedComments).toHaveLength(1)
    expect(stillMissing.updatedComments[0]?.id).toBe(88)
    expect(stillMissing.updatedComments[0]?.body).toContain("<!-- hmoc-triage-bot:v2 -->")
    expect(stillMissing.updatedComments[0]?.body).toContain("npx hmoc-steward-acp --diagnostics")
    expect(stillMissing.closedCount).toBe(0)
  }, 15_000)

  test("triage script ignores issue_comment events on pull requests, closed issues, and already-complete open issues without needs-info", async () => {
    const prEnv = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: "### Conflict classification\nprovider-collision",
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: [
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
          "### Redacted diagnostics output",
          '```json\n{"stewardVersion":"0.8.1","conflicts":[]}\n```',
        ].join("\n"),
        IS_PULL_REQUEST: "true",
      },
      { existingLabels: ["needs-triage", "compat-conflict", "needs-info"], latestVersion: "0.8.1" },
    )
    expect(prEnv.apiCalls).toEqual([])
    expect(prEnv.addedLabels).toEqual([])
    expect(prEnv.removedLabels).toEqual([])
    expect(prEnv.createdComments).toEqual([])
    expect(prEnv.updatedComments).toEqual([])
    expect(prEnv.closedCount).toBe(0)

    const prPayload = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: "### Conflict classification\nprovider-collision",
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: "### OS and architecture\ndarwin-arm64",
      },
      {
        pullRequestPayload: true,
        existingLabels: ["needs-triage", "compat-conflict", "needs-info"],
        latestVersion: "0.8.1",
      },
    )
    expect(prPayload.apiCalls).toEqual([])
    expect(prPayload.addedLabels).toEqual([])
    expect(prPayload.removedLabels).toEqual([])
    expect(prPayload.updatedComments).toEqual([])
    expect(prPayload.createdComments).toEqual([])

    const closed = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_STATE: "closed",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: "### Conflict classification\nprovider-collision",
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: [
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
          "### Redacted diagnostics output",
          '```json\n{"stewardVersion":"0.8.1","conflicts":[]}\n```',
        ].join("\n"),
      },
      { existingLabels: ["needs-triage", "compat-conflict", "needs-info"], latestVersion: "0.8.1" },
    )
    expect(closed.apiCalls).toEqual([])
    expect(closed.addedLabels).toEqual([])
    expect(closed.removedLabels).toEqual([])
    expect(closed.updatedComments).toEqual([])
    expect(closed.createdComments).toEqual([])

    const alreadyComplete = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_STATE: "open",
        ISSUE_TITLE: "[Bug]: sample issue",
        ISSUE_BODY: [
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Steps to reproduce",
          "1. open picker",
          "2. choose harness",
          "### Redacted diagnostics output",
          '```json\n{"stewardVersion":"0.8.1","conflicts":[]}\n```',
        ].join("\n"),
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: "Confirmed on the latest build.",
      },
      { existingLabels: ["needs-triage", "bug"], latestVersion: "0.8.1" },
    )
    expect(alreadyComplete.addedLabels).toEqual([])
    expect(alreadyComplete.removedLabels).toEqual([])
    expect(alreadyComplete.createdComments).toEqual([])
    expect(alreadyComplete.updatedComments).toEqual([])
    expect(alreadyComplete.closedCount).toBe(0)
  }, 15_000)

  test("triage script skips issue_comment events without needs-info on triage:ready and enhancement issues", async () => {
    const triageReady = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_NUMBER: "42",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: [
          "### Conflict classification",
          "provider-collision",
          'Reported stewardVersion "0.7.0"',
        ].join("\n"),
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: "Thanks for looking into it!",
      },
      {
        existingLabels: ["needs-triage", "compat-conflict", "triage:ready"],
        existingComments: [{ id: 77, body: "old checklist\n<!-- hmoc-triage-bot:v2 -->" }],
        latestVersion: "0.8.1",
      },
    )
    expect(triageReady.apiCalls).toEqual(["listLabelsOnIssue"])
    expect(triageReady.addedLabels).toEqual([])
    expect(triageReady.removedLabels).toEqual([])
    expect(triageReady.createdComments).toEqual([])
    expect(triageReady.updatedComments).toEqual([])
    expect(triageReady.closedCount).toBe(0)

    const enhancement = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_NUMBER: "43",
        ISSUE_TITLE: "Add Windows ARM64 installer example",
        ISSUE_BODY: "Would be nice to document the Windows ARM64 install path.",
        ISSUE_USER_LOGIN: "bob",
        COMMENT_USER_LOGIN: "bob",
        COMMENT_BODY: "Bumping this gently",
      },
      {
        existingLabels: ["enhancement"],
        latestVersion: "0.8.1",
      },
    )
    expect(enhancement.apiCalls).toEqual(["listLabelsOnIssue"])
    expect(enhancement.addedLabels).toEqual([])
    expect(enhancement.removedLabels).toEqual([])
    expect(enhancement.createdComments).toEqual([])
    expect(enhancement.updatedComments).toEqual([])
    expect(enhancement.closedCount).toBe(0)
  }, 15_000)

  test("triage script skips _No response_ section placeholders in favor of author follow-ups across multiple comments", async () => {
    const diag = formatDiagnosticsCliOutput(diagnosticsInput("0.8.1"), { homeDir: "/Users/alice" })
    const placeholderForm = [
      "### Conflict classification",
      "provider-collision",
      "### OS and architecture",
      "_No response_",
      "### OpenCode CLI / Desktop version",
      "_No response_",
      "### Harness CLI / ACP binary version",
      "_No response_",
      "### Redacted diagnostics output",
      "_No response_",
    ].join("\n")

    const followUp = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: placeholderForm,
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: [
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "see diagnostics below",
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
          "### Redacted diagnostics output",
          diag,
        ].join("\n"),
      },
      {
        existingLabels: ["needs-triage", "compat-conflict", "needs-info"],
        existingComments: [{ id: 77, body: "old checklist\n<!-- hmoc-triage-bot:v2 -->" }],
        latestVersion: "0.8.1",
      },
    )
    expect(followUp.removedLabels).toEqual(["needs-info"])
    expect(followUp.addedLabels.flat()).toEqual(["triage:ready"])
    expect(followUp.updatedComments).toHaveLength(1)
    expect(followUp.updatedComments[0]?.id).toBe(77)
    expect(followUp.updatedComments[0]?.body).toContain("needs-info")

    const multiComment = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: placeholderForm,
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: ["### Redacted diagnostics output", diag].join("\n"),
      },
      {
        existingLabels: ["needs-triage", "compat-conflict", "needs-info"],
        existingComments: [
          {
            id: 55,
            body: [
              "### OS and architecture",
              "darwin-arm64",
              "### OpenCode CLI / Desktop version",
              "opencode 2.6.6",
            ].join("\n"),
            user: { login: "alice", type: "User" },
          },
          { id: 77, body: "old checklist\n<!-- hmoc-triage-bot:v2 -->" },
        ],
        latestVersion: "0.8.1",
      },
    )
    expect(multiComment.removedLabels).toEqual(["needs-info"])
    expect(multiComment.addedLabels.flat()).toEqual(["triage:ready"])
    expect(multiComment.updatedComments).toHaveLength(1)
    expect(multiComment.updatedComments[0]?.id).toBe(77)
  }, 15_000)

  test("triage script recognizes real --diagnostics markdown and JSON output for OpenCode version", async () => {
    const markdownIssue = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: [
          "### Conflict classification",
          "provider-collision",
          "### OS and architecture",
          "_No response_",
          "### OpenCode CLI / Desktop version",
          "_No response_",
          "### Harness CLI / ACP binary version",
          "_No response_",
          "### Redacted diagnostics output",
          formatDiagnosticsCliOutput(diagnosticsInput("0.8.1"), { homeDir: "/Users/alice" }),
        ].join("\n"),
      },
      { latestVersion: "0.8.1" },
    )
    expect(markdownIssue.addedLabels.flat()).toEqual(["needs-triage", "compat-conflict"])
    expect(markdownIssue.createdComments).toEqual([])

    const jsonIssue = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: [
          "### Conflict classification",
          "provider-collision",
          "### OS and architecture",
          "_No response_",
          "### OpenCode CLI / Desktop version",
          "_No response_",
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
          "### Redacted diagnostics output",
          formatDiagnosticsCliOutput(diagnosticsInput("0.8.1"), {
            homeDir: "/Users/alice",
            json: true,
          }),
        ].join("\n"),
      },
      { latestVersion: "0.8.1" },
    )
    expect(jsonIssue.addedLabels.flat()).toEqual(["needs-triage", "compat-conflict"])
    expect(jsonIssue.createdComments).toEqual([])
  }, 15_000)

  test("triage script detects stale Steward versions from real --diagnostics JSON output and prefers the latest author comment", async () => {
    const staleJson = formatDiagnosticsCliOutput(diagnosticsInput("0.7.0"), {
      homeDir: "/Users/alice",
      json: true,
    })
    const staleIssues = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: [
          "### Conflict classification",
          "provider-collision",
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
          "### Redacted diagnostics output",
          staleJson,
        ].join("\n"),
      },
      { latestVersion: "0.8.1" },
    )
    expect(staleIssues.createdComments).toHaveLength(1)
    expect(staleIssues.createdComments[0]).toContain("Stale Steward version")
    expect(staleIssues.createdComments[0]).toContain("0.7.0")
    expect(staleIssues.createdComments[0]).toContain("npx hmoc-steward-acp@latest")

    const versionFirst = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: [
          "### Conflict classification",
          "provider-collision",
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
          "### Redacted diagnostics output",
          '```json\n{"package":{"version":"0.7.0","name":"hmoc-steward-acp"},"conflicts":[],"harnesses":[]}\n```',
        ].join("\n"),
      },
      { latestVersion: "0.8.1" },
    )
    expect(versionFirst.createdComments).toHaveLength(1)
    expect(versionFirst.createdComments[0]).toContain("0.7.0")

    const freshJson = formatDiagnosticsCliOutput(diagnosticsInput("0.8.1"), {
      homeDir: "/Users/alice",
      json: true,
    })
    const upgraded = await executeTriage(
      {
        EVENT_NAME: "issue_comment",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: [
          "### Conflict classification",
          "provider-collision",
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Harness CLI / ACP binary version",
          "devin 3000.17.27",
          "### Redacted diagnostics output",
          '```json\n{"stewardVersion":"0.7.0","conflicts":[]}\n```',
        ].join("\n"),
        ISSUE_USER_LOGIN: "alice",
        COMMENT_USER_LOGIN: "alice",
        COMMENT_BODY: ["### Redacted diagnostics output", freshJson].join("\n"),
      },
      {
        existingLabels: ["needs-triage", "compat-conflict", "needs-info"],
        existingComments: [{ id: 77, body: "old checklist\n<!-- hmoc-triage-bot:v2 -->" }],
        latestVersion: "0.8.1",
      },
    )
    expect(upgraded.removedLabels).toEqual(["needs-info"])
    expect(upgraded.addedLabels.flat()).toEqual(["triage:ready"])
    expect(upgraded.updatedComments).toHaveLength(1)
    expect(upgraded.updatedComments[0]?.body).not.toContain("Stale Steward version")
    expect(upgraded.updatedComments[0]?.body).not.toContain("0.7.0")
  }, 15_000)

  test("triage script flags a _No response_ Steps to reproduce placeholder as needs-info", async () => {
    const missingRepro = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Bug]: duplicate permission prompt on restart",
        ISSUE_BODY: [
          "### OS and architecture",
          "darwin-arm64",
          "### OpenCode CLI / Desktop version",
          "opencode 2.6.6",
          "### Steps to reproduce",
          "",
          "_No response_",
          "### Redacted diagnostics output",
          '```json\n{"stewardVersion":"0.8.1","conflicts":[]}\n```',
        ].join("\n"),
      },
      { latestVersion: "0.8.1" },
    )
    expect(missingRepro.addedLabels.flat()).toContain("needs-info")
    expect(missingRepro.createdComments).toHaveLength(1)
    expect(missingRepro.createdComments[0]).toContain("Steps to reproduce")
  }, 15_000)

  test("triage script ignores non-bot comments carrying the HTML marker and updates only its own bot checklist", async () => {
    const spoofedOnly = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: "### Conflict classification\nprovider-collision",
      },
      {
        existingComments: [
          {
            id: 501,
            body: "spoofed checklist\n<!-- hmoc-triage-bot:v2 -->",
            user: { login: "mallory", type: "User" },
          },
        ],
      },
    )
    expect(spoofedOnly.updatedComments).toEqual([])
    expect(spoofedOnly.createdComments).toHaveLength(1)
    expect(spoofedOnly.createdComments[0]).toContain("<!-- hmoc-triage-bot:v2 -->")

    const spoofedPlusBot = await executeTriage(
      {
        EVENT_NAME: "issues",
        ISSUE_TITLE: "[Compat]: provider-collision on antigravity",
        ISSUE_BODY: "### Conflict classification\nprovider-collision",
      },
      {
        existingComments: [
          {
            id: 501,
            body: "spoofed checklist\n<!-- hmoc-triage-bot:v2 -->",
            user: { login: "mallory", type: "User" },
          },
          {
            id: 502,
            body: "real bot checklist\n<!-- hmoc-triage-bot:v2 -->",
            user: { login: "github-actions[bot]", type: "Bot" },
          },
        ],
      },
    )
    expect(spoofedPlusBot.createdComments).toEqual([])
    expect(spoofedPlusBot.updatedComments).toHaveLength(1)
    expect(spoofedPlusBot.updatedComments[0]?.id).toBe(502)
  }, 15_000)
})

describe.skipIf(!IS_PRIVATE_CHECKOUT)(
  "ACP-V2-63 private-only manifest exclusions and retired local automation refusal",
  () => {
    test("public manifest allowlists check-upstream-versions.ts and nightly workflow while refusing private-only local automation scripts", () => {
      expect(PUBLIC_REPO_REQUIRED_SCRIPTS.has("check-upstream-versions.ts")).toBe(true)
      expect(PUBLIC_REPO_REQUIRED_SCRIPTS.has("upstream-version-utils.ts")).toBe(true)
      expect(PUBLIC_REPO_REQUIRED_WORKFLOWS.has("nightly-upstream-alignment.yml")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/sync-and-release-local.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/local-cron-triage-template.sh")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-tool-schema.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-tool-registry.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-alignment-policy.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-pin-rendering.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-lockfile-guard.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-apply-containment.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-apply-transaction.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/align-baseline.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-corroboration.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/baseline-alignment-apply.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("test/align-baseline.test.ts")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test(".gemini/skills/ultra-mode/SKILL.md")).toBe(true)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/check-upstream-versions.ts")).toBe(false)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/upstream-version-utils.ts")).toBe(false)
      expect(FORBIDDEN_PUBLIC_REPO_RE.test(".github/workflows/nightly-upstream-alignment.yml")).toBe(false)

      const raw = readFileSync(join(ROOT, ".publicignore"), "utf8")
      const rules = raw
        .split(/\r?\n/)
        .map((line) => line.replace(/#.*$/, "").trim())
        .filter(Boolean)
      expect(rules).toContain("scripts/check-upstream-versions.ts")
      expect(rules).toContain("scripts/upstream-version-utils.ts")
      expect(rules).toContain(".github/workflows/nightly-upstream-alignment.yml")
      expect(rules).not.toContain("scripts/sync-and-release-local.ts")
      expect(rules).not.toContain("scripts/local-cron-triage-template.sh")
    }, 15_000)
  },
)
