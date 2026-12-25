import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import {
  FORBIDDEN_PUBLIC_REPO_RE,
  PUBLIC_REPO_REQUIRED_GITHUB,
  PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES,
  PUBLIC_REPO_REQUIRED_SCRIPTS,
  PUBLIC_REPO_REQUIRED_WORKFLOWS,
} from "./support/public-manifest-contract"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))
const UNPINNED_ACTION_RE = /uses:\s+[^@\s]+@v[0-9]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseYamlFile(relPath: string): Record<string, unknown> {
  const abs = join(REPO_ROOT, relPath)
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
  readonly shell?: string
  readonly ifExpr?: string
}> {
  const jobs = workflow.jobs
  if (!isRecord(jobs)) return []
  const out: Array<{
    readonly job: string
    readonly name: string
    readonly run: string
    readonly shell?: string
    readonly ifExpr?: string
  }> = []
  for (const [jobName, jobVal] of Object.entries(jobs)) {
    if (!isRecord(jobVal) || !Array.isArray(jobVal.steps)) continue
    for (const step of jobVal.steps) {
      if (!isRecord(step) || typeof step.run !== "string") continue
      out.push({
        job: jobName,
        name: typeof step.name === "string" ? step.name : step.run.split("\n")[0] ?? "(unnamed)",
        run: step.run,
        shell: typeof step.shell === "string" ? step.shell : undefined,
        ifExpr: typeof step.if === "string" ? step.if : undefined,
      })
    }
  }
  return out
}

function listPublicTestFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      const rel = relative(root, abs).replaceAll("\\", "/")
      if (entry.isDirectory()) {
        if (rel === "test/fixtures") continue
        walk(abs)
      } else if (entry.name.endsWith(".test.ts") && !FORBIDDEN_PUBLIC_REPO_RE.test(rel)) {
        out.push(rel)
      }
    }
  }
  walk(join(root, "test"))
  return out.sort()
}

describe("ACP-V2-19 / ACP-V2-49 public CI matrix, sharded test coverage, issue forms, and triage workflow", () => {
  test("ci.yml defines a 3-OS single-macOS verify matrix, 6-way sharded test coverage, explicit timeouts/concurrency, SHA-pinned actions, and zero private leaks", () => {
    const raw = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")
    expect(raw).not.toContain("release-public.yml")
    expect(raw).not.toContain("check-baseline")
    expect(raw).not.toContain("test/sync-public.test.ts")
    expect(raw).not.toContain("test/release-pipeline.test.ts")
    expect(raw).not.toContain("test/release-gate-diagnostics.test.ts")
    expect(UNPINNED_ACTION_RE.test(raw), "ci.yml must SHA-pin every uses: action").toBe(false)

    const wf = parseYamlFile(".github/workflows/ci.yml")
    const onBlock = wf.on
    expect(isRecord(onBlock)).toBe(true)
    if (isRecord(onBlock) && isRecord(onBlock.push)) {
      expect(onBlock.push.branches).toEqual(["main"])
    }

    const permissions = wf.permissions
    expect(isRecord(permissions) ? permissions : undefined).toEqual({ contents: "read" })

    const concurrency = wf.concurrency
    expect(isRecord(concurrency), "ci.yml must declare top-level concurrency").toBe(true)
    if (!isRecord(concurrency)) return
    expect(concurrency.group).toBe("ci-${{ github.ref }}")
    expect(concurrency["cancel-in-progress"]).toBe(true)

    const jobs = wf.jobs
    expect(isRecord(jobs)).toBe(true)
    if (!isRecord(jobs)) return

    const verify = jobs.verify
    expect(isRecord(verify)).toBe(true)
    if (!isRecord(verify)) return

    expect(verify["runs-on"]).toBe("${{ matrix.os }}")
    const verifyTimeout = verify["timeout-minutes"]
    expect(typeof verifyTimeout, "ci.yml verify must set a numeric timeout-minutes").toBe("number")
    if (typeof verifyTimeout !== "number") return
    expect(verifyTimeout).toBeGreaterThan(0)
    expect(verifyTimeout).toBeLessThanOrEqual(15)
    const strategy = verify.strategy
    expect(isRecord(strategy)).toBe(true)
    if (!isRecord(strategy)) return
    const matrix = strategy.matrix
    expect(isRecord(matrix)).toBe(true)
    if (!isRecord(matrix)) return
    expect(matrix.os).toEqual(["macos-15", "ubuntu-latest", "windows-latest"])

    expect(jobs["release-suites"], "release-suites must stay retired to avoid a second macos-15 runner").toBeUndefined()

    const testShards = jobs["test-shards"]
    expect(isRecord(testShards)).toBe(true)
    if (!isRecord(testShards)) return
    expect(testShards["runs-on"]).toBe("ubuntu-latest")
    const shardTimeout = testShards["timeout-minutes"]
    expect(typeof shardTimeout, "ci.yml test-shards must set a numeric timeout-minutes").toBe("number")
    if (typeof shardTimeout !== "number") return
    expect(shardTimeout).toBeGreaterThan(0)
    expect(shardTimeout).toBeLessThanOrEqual(12)
    const shardStrategy = testShards.strategy
    expect(isRecord(shardStrategy)).toBe(true)
    const shardMatrix = isRecord(shardStrategy) && isRecord(shardStrategy.matrix) ? shardStrategy.matrix : undefined
    expect(Array.isArray(shardMatrix?.shard) ? shardMatrix.shard : []).toEqual([0, 1, 2, 3, 4, 5])
    const shardSteps = Array.isArray(testShards.steps) ? testShards.steps.filter(isRecord) : []
    const shardRunStep = shardSteps.find((s) => typeof s.run === "string" && s.run.includes("SHARD_COUNT"))
    const shardEnv = isRecord(shardRunStep) && isRecord(shardRunStep.env) ? shardRunStep.env : {}
    expect(shardEnv.SHARD_INDEX).toBe("${{ matrix.shard }}")
    expect(shardEnv.SHARD_COUNT).toBe("6")

    const runSteps = collectRunSteps(wf)
    expect(runSteps.filter((s) => s.job === "release-suites")).toEqual([])

    const verifySteps = runSteps.filter((s) => s.job === "verify")
    for (const step of runSteps) {
      expect(step.run, `ci.yml step '${step.name}' must never interpolate \${{ }} inside run`).not.toContain("${{")
    }
    for (const step of verifySteps) {
      expect(step.shell, `ci.yml matrix verify step '${step.name}' must declare shell: bash`).toBe("bash")
    }

    const combinedVerifyRuns = verifySteps.map((s) => s.run).join("\n")
    expect(combinedVerifyRuns).toContain("bun install --frozen-lockfile")
    expect(combinedVerifyRuns).toContain("bun run check:fast")
    expect(combinedVerifyRuns).not.toContain("check-baseline")
    expect(combinedVerifyRuns).toContain("npm pack --dry-run")

    const windowsSteps = verifySteps.filter((s) => s.ifExpr?.includes("Windows") && s.ifExpr.includes("=="))
    const posixSteps = verifySteps.filter((s) => s.ifExpr?.includes("Windows") && s.ifExpr.includes("!="))
    expect(windowsSteps.length).toBeGreaterThanOrEqual(1)
    expect(posixSteps.length).toBeGreaterThanOrEqual(1)

    const winRun = windowsSteps.map((s) => s.run).join("\n")
    expect(winRun).toContain("test/cross-os-platform.test.ts")
    expect(winRun).toContain("test/process-ownership.test.ts")
    expect(winRun).toContain("test/acp-v2-17-cross-os-portability.test.ts")
    expect(winRun).toContain("test/core/")
    expect(winRun).toContain("test/protocol/")
    expect(winRun).toContain("test/acp-v2-19-ci-and-nightly-workflows.test.ts")
    expect(winRun).not.toContain("--timings")
    expect(winRun).not.toContain("test/acp.test.ts")
    expect(winRun).not.toContain("test/installer-independence.test.ts")
    expect(winRun).not.toContain("test/journeys/")
    expect(winRun).not.toContain("vj1")

    const posixRun = posixSteps.map((s) => s.run).join("\n")
    expect(posixRun).toContain("test/cross-os-platform.test.ts")
    expect(posixRun).toContain("test/process-ownership.test.ts")
    expect(posixRun).toContain("test/acp-v2-17-cross-os-portability.test.ts")
    expect(posixRun).toContain("test/installer-independence.test.ts")
    expect(posixRun).toContain("test/packed-payload-smoke.test.ts")
    expect(posixRun).not.toContain("--timings")
    expect(posixRun).not.toContain("test/acp.test.ts")
    expect(posixRun).not.toContain("test/journeys/")

    // Public test shard runner covers >80% (100%) of all public test files.
    const publicTests = listPublicTestFiles(REPO_ROOT)
    expect(publicTests.length).toBeGreaterThan(100)
    const shardRuns = runSteps
      .filter((s) => s.job === "test-shards")
      .map((s) => s.run)
      .join("\n")
    expect(shardRuns).toContain("public-manifest-contract")
    expect(shardRuns).toContain("SHARD_INDEX")
    expect(shardRuns).toContain("SHARD_COUNT")
    expect(shardRuns).not.toContain('"--timings"')

    const nightly = parseYamlFile(".github/workflows/nightly-upstream-alignment.yml")
    const nightlyJobs = isRecord(nightly.jobs) ? nightly.jobs : undefined
    const checkUpstream = isRecord(nightlyJobs) ? nightlyJobs["check-upstream"] : undefined
    expect(isRecord(checkUpstream), "nightly-upstream-alignment.yml must declare check-upstream").toBe(true)
    if (isRecord(checkUpstream)) {
      const nightlyTimeout = checkUpstream["timeout-minutes"]
      expect(typeof nightlyTimeout, "nightly check-upstream must set a numeric timeout-minutes").toBe("number")
      if (typeof nightlyTimeout === "number") {
        expect(nightlyTimeout).toBeGreaterThan(0)
        expect(nightlyTimeout).toBeLessThanOrEqual(10)
      }
    }
  })

  test("public GitHub Issue Forms disable blank issues and capture redacted --diagnostics, OS/arch, OpenCode version, and Harness version", () => {
    const config = parseYamlFile(".github/ISSUE_TEMPLATE/config.yml")
    expect(config.blank_issues_enabled).toBe(false)
    const links = config.contact_links
    expect(Array.isArray(links)).toBe(true)
    if (!Array.isArray(links)) return
    const urls = links
      .filter(isRecord)
      .map((link) => (typeof link.url === "string" ? link.url : ""))
    expect(urls.some((u) => u.includes("security/advisories"))).toBe(true)

    const expectedOsOptions = [
      "darwin-arm64",
      "darwin-x64",
      "win32-x64",
      "win32-arm64",
      "linux-x64",
      "linux-arm64",
    ]

    for (const [rel, expectedLabel] of [
      [".github/ISSUE_TEMPLATE/bug_report.yml", "bug"],
      [".github/ISSUE_TEMPLATE/harness_compat_conflict.yml", "compat-conflict"],
    ] as const) {
      const form = parseYamlFile(rel)
      expect(typeof form.name).toBe("string")
      expect(typeof form.description).toBe("string")
      expect(Array.isArray(form.labels)).toBe(true)
      if (Array.isArray(form.labels)) {
        expect(form.labels).toContain("needs-triage")
        expect(form.labels).toContain(expectedLabel)
      }
      expect(Array.isArray(form.body)).toBe(true)
      if (!Array.isArray(form.body)) continue

      const fields = form.body.filter(isRecord)
      const ids = fields.map((f) => (typeof f.id === "string" ? f.id : ""))
      expect(ids).toContain("os_arch")
      expect(ids).toContain("opencode_version")
      expect(ids).toContain("harness")
      expect(ids).toContain("harness_version")
      expect(ids).toContain("diagnostics")

      const osField = fields.find((f) => f.id === "os_arch")
      const osAttrs = osField && isRecord(osField.attributes) ? osField.attributes : undefined
      const osOpts = osAttrs && Array.isArray(osAttrs.options) ? osAttrs.options.map(String) : []
      for (const target of expectedOsOptions) {
        expect(osOpts, `${rel} os_arch missing ${target}`).toContain(target)
      }
      expect(osOpts.some((o) => /WSL/i.test(o)), `${rel} os_arch must include WSL`).toBe(true)

      const rawText = readFileSync(join(REPO_ROOT, rel), "utf8")
      expect(rawText).toContain("npx hmoc-steward-acp --diagnostics")
    }

    const compatText = readFileSync(
      join(REPO_ROOT, ".github/ISSUE_TEMPLATE/harness_compat_conflict.yml"),
      "utf8",
    )
    for (const kind of [
      "provider-collision",
      "host-contract-missing",
      "acp-protocol-incompatible",
      "mode-uri-unrecognized",
      "permission-hook-mismatch",
    ]) {
      expect(compatText).toContain(kind)
    }
  })

  test("triage-public-issues.yml binds untrusted issue fields via env only, uses truthful deterministic triage wording, SHA-pins actions, and never auto-closes issues", () => {
    const rel = ".github/workflows/triage-public-issues.yml"
    const wf = parseYamlFile(rel)
    const raw = readFileSync(join(REPO_ROOT, rel), "utf8")
    const noComments = raw.replace(/^[ \t]*#.*$/gm, "")
    expect(UNPINNED_ACTION_RE.test(raw), `${rel} must SHA-pin every uses: action`).toBe(false)

    const onBlock = wf.on
    expect(isRecord(onBlock)).toBe(true)
    if (isRecord(onBlock)) {
      const issuesOn = onBlock.issues
      expect(isRecord(issuesOn)).toBe(true)
      if (isRecord(issuesOn)) {
        expect(issuesOn.types).toEqual(["opened"])
      }
      const commentOn = onBlock.issue_comment
      expect(isRecord(commentOn)).toBe(true)
      if (isRecord(commentOn)) {
        expect(commentOn.types).toEqual(["created"])
      }
    }

    expect(wf.permissions).toEqual({
      contents: "read",
      issues: "write",
    })

    const jobs = wf.jobs
    expect(isRecord(jobs)).toBe(true)
    if (!isRecord(jobs)) return
    const triageJob = jobs.triage
    expect(isRecord(triageJob)).toBe(true)
    if (isRecord(triageJob)) {
      expect(triageJob.if).toBe("github.repository == 'shynlee04/hmoc-steward-acp'")
      const triageTimeout = triageJob["timeout-minutes"]
      expect(typeof triageTimeout, "triage-public-issues.yml must set a numeric timeout-minutes").toBe("number")
      if (typeof triageTimeout === "number") {
        expect(triageTimeout).toBeGreaterThan(0)
        expect(triageTimeout).toBeLessThanOrEqual(10)
      }
    }
    const steps = Object.values(jobs)
      .filter(isRecord)
      .flatMap((j) => (Array.isArray(j.steps) ? j.steps.filter(isRecord) : []))
    expect(steps.length).toBeGreaterThanOrEqual(1)

    const scriptStep = steps.find(
      (s) => typeof s.uses === "string" && s.uses.startsWith("actions/github-script@"),
    )
    expect(scriptStep, "triage workflow must use actions/github-script").toBeDefined()
    if (!scriptStep) return

    const env = isRecord(scriptStep.env) ? scriptStep.env : {}
    expect(env.ISSUE_TITLE).toBe("${{ github.event.issue.title }}")
    expect(env.ISSUE_BODY).toBe("${{ github.event.issue.body }}")
    expect(env.ISSUE_NUMBER).toBe("${{ github.event.issue.number }}")
    expect(env.COMMENT_BODY).toBe("${{ github.event.comment.body }}")
    expect(env.COMMENT_USER_LOGIN).toBe("${{ github.event.comment.user.login }}")
    expect(env.ISSUE_USER_LOGIN).toBe("${{ github.event.issue.user.login }}")
    expect(env.ACTOR).toBe("${{ github.actor }}")
    expect(env.SENDER_TYPE).toBe("${{ github.event.sender.type }}")
    expect(env.EVENT_NAME).toBe("${{ github.event_name }}")

    const scriptBody =
      isRecord(scriptStep.with) && typeof scriptStep.with.script === "string"
        ? scriptStep.with.script
        : ""
    expect(scriptBody).not.toContain("${{")
    expect(scriptBody).not.toContain("generated by AI")
    expect(scriptBody).toContain("deterministic rule-based issue triage")
    expect(scriptBody).toContain("needs-triage")
    expect(scriptBody).toContain("compat-conflict")
    expect(scriptBody).toContain("npx hmoc-steward-acp --diagnostics")
    expect(scriptBody).toContain("needs-info")
    expect(scriptBody).toContain("triage:ready")
    expect(scriptBody).toContain("updateComment")
    expect(scriptBody).toContain("<!-- hmoc-triage-bot:v2 -->")
    expect(scriptBody).toContain("#quick-troubleshooting")
    expect(scriptBody).toContain("#google-ai-ultra-vs-antigravity")
    expect(scriptBody).toContain("#diagnostics-and-doctor")
    expect(scriptBody).toContain("npx hmoc-steward-acp@latest")
    expect(scriptBody).toContain("endsWith(\"[bot]\")")
    expect(scriptBody).toContain("provider-collision")
    expect(scriptBody).toContain("signed-out")
    expect(scriptBody).not.toMatch(/state\s*:\s*["']closed["']/)
    expect(noComments).not.toMatch(/issues\.update\b/)
    expect(noComments).not.toContain("NPM_TOKEN")
    expect(noComments).not.toContain("secrets.")
    for (const runStep of collectRunSteps(wf)) {
      expect(runStep.run).not.toContain("${{")
    }
  })

  test("public manifest contract admits issue templates, public CI/triage, and build/scan scripts while refusing private workflows, dependabot, maintainer scripts, and preview protocol files", () => {
    expect(PUBLIC_REPO_REQUIRED_GITHUB.get("ISSUE_TEMPLATE")).toBe("dir")
    expect(PUBLIC_REPO_REQUIRED_GITHUB.has("dependabot.yml")).toBe(false)
    expect([...PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES].sort()).toEqual([
      "bug_report.yml",
      "config.yml",
      "harness_compat_conflict.yml",
    ])
    expect([...PUBLIC_REPO_REQUIRED_WORKFLOWS].sort()).toEqual([
      "ci.yml",
      "hol-plugin-scanner.yml",
      "nightly-upstream-alignment.yml",
      "triage-public-issues.yml",
    ])
    expect([...PUBLIC_REPO_REQUIRED_SCRIPTS].sort()).toEqual([
      "build-npm.ts",
      "check-upstream-versions.ts",
      "install.ps1",
      "install.sh",
      "scan-secrets.ts",
      "upstream-version-utils.ts",
    ])

    const admittedPublicPaths = [
      ".github/ISSUE_TEMPLATE/config.yml",
      ".github/ISSUE_TEMPLATE/bug_report.yml",
      ".github/ISSUE_TEMPLATE/harness_compat_conflict.yml",
      ".github/workflows/triage-public-issues.yml",
      ".github/workflows/hol-plugin-scanner.yml",
      ".github/workflows/ci.yml",
      ".github/workflows/nightly-upstream-alignment.yml",
      "scripts/build-npm.ts",
      "scripts/install.ps1",
      "scripts/install.sh",
      "scripts/scan-secrets.ts",
      "scripts/check-upstream-versions.ts",
      "scripts/upstream-version-utils.ts",
      "skills/hmoc-steward-acp-onboarding/SKILL.md",
      "skills/hmoc-steward-acp-onboarding/LICENSE",
      "skills/hmoc-steward-acp-onboarding/SECURITY.md",
    ]
    const refusedPrivatePaths = [
      ".github/workflows/release-public.yml",
      ".github/workflows/release-readback.yml",
      "scripts/sync-and-release-local.ts",
      "scripts/local-cron-triage-template.sh",
      "scripts/antigravity-acp-1.4.0-receipt.json",
      "scripts/lib/sharded-runner.ts",
      "scripts/check-baseline.ts",
      "scripts/local-build.mjs",
      "scripts/release-gate.ts",
      "scripts/verify-release-readback.ts",
      "src/protocol/negotiate.ts",
      "src/protocol/v2-transport.ts",
      "src/protocol/v2-request-bridge.ts",
      "src/protocol/v1-permission.ts",
      "src/protocol/v2-permission.ts",
      "test/sync-public.test.ts",
      "test/release-local.test.ts",
      "test/private-workflows.test.ts",
      "test/sharded-runner.test.ts",
    ]

    for (const p of admittedPublicPaths) {
      expect(FORBIDDEN_PUBLIC_REPO_RE.test(p), `FORBIDDEN_PUBLIC_REPO_RE must admit ${p}`).toBe(false)
    }
    for (const p of refusedPrivatePaths) {
      expect(FORBIDDEN_PUBLIC_REPO_RE.test(p), `FORBIDDEN_PUBLIC_REPO_RE must refuse ${p}`).toBe(true)
    }
    expect(FORBIDDEN_PUBLIC_REPO_RE.test("scripts/lib/sharded-runner.ts")).toBe(true)
    expect(FORBIDDEN_PUBLIC_REPO_RE.test("test/sharded-runner.test.ts")).toBe(true)
  })

  test("triage-public-issues.yml script executes safely: labels compat/bug, comments with deterministic triage banner only when diagnostics missing, and never closes", async () => {
    const wf = parseYamlFile(".github/workflows/triage-public-issues.yml")
    const jobs = wf.jobs
    expect(isRecord(jobs)).toBe(true)
    if (!isRecord(jobs)) return
    const triage = jobs.triage
    expect(isRecord(triage) && Array.isArray(triage.steps)).toBe(true)
    if (!isRecord(triage) || !Array.isArray(triage.steps)) return
    const step = triage.steps.find(
      (s) => isRecord(s) && typeof s.uses === "string" && s.uses.startsWith("actions/github-script@"),
    )
    const scriptBody =
      isRecord(step) && isRecord(step.with) && typeof step.with.script === "string"
        ? step.with.script
        : ""
    expect(scriptBody.length).toBeGreaterThan(0)

    const runTriage = async (envVars: Record<string, string>) => {
      const addedLabels: string[][] = []
      const removedLabels: string[] = []
      const createdComments: string[] = []
      const updatedComments: Array<{ readonly id: number; readonly body: string }> = []
      let closedCount = 0
      const github = {
        rest: {
          issues: {
            listLabelsOnIssue: async () => ({ data: [] }),
            addLabels: async (params: { readonly labels: string[] }) => {
              addedLabels.push(params.labels)
              return { data: [] }
            },
            removeLabel: async (params: { readonly name: string }) => {
              removedLabels.push(params.name)
              return { data: [] }
            },
            listComments: async () => ({ data: [] }),
            createComment: async (params: { readonly body: string }) => {
              createdComments.push(params.body)
              return { data: { id: 1 } }
            },
            updateComment: async (params: { readonly comment_id: number; readonly body: string }) => {
              updatedComments.push({ id: params.comment_id, body: params.body })
              return { data: { id: params.comment_id } }
            },
            update: async () => {
              closedCount += 1
              return { data: {} }
            },
          },
          repos: {
            getContent: async () => {
              const payload = JSON.stringify({ name: "hmoc-steward-acp", version: "0.7.1" })
              return { data: { content: Buffer.from(payload, "utf8").toString("base64"), encoding: "base64" } }
            },
          },
        },
      }
      const context = { repo: { owner: "shynlee04", repo: "hmoc-steward-acp" } }
      const defaults: Record<string, string> = {
        EVENT_NAME: "issues",
        ACTOR: "reporter",
        SENDER_TYPE: "User",
        ISSUE_USER_LOGIN: "reporter",
      }
      const effectiveEnv: Record<string, string> = { ...defaults, ...envVars }
      const saved: Record<string, string | undefined> = {}
      for (const [k, v] of Object.entries(effectiveEnv)) {
        saved[k] = process.env[k]
        process.env[k] = v
      }
      const scriptDir = mkdtempSync(join(tmpdir(), "acp-v2-19-triage-"))
      try {
        const scriptPath = join(scriptDir, "triage-script.cjs")
        writeFileSync(scriptPath, `module.exports = async function(github, context) {\n${scriptBody}\n};\n`, "utf8")
        const runner: unknown = createRequire(scriptPath)(scriptPath)
        if (typeof runner !== "function") throw new Error("triage script loader is not callable")
        await Promise.resolve(Reflect.apply(runner, undefined, [github, context]))
      } finally {
        rmSync(scriptDir, { recursive: true, force: true })
        for (const [k, prev] of Object.entries(saved)) {
          if (prev === undefined) delete process.env[k]
          else process.env[k] = prev
        }
      }
      return { addedLabels, removedLabels, createdComments, updatedComments, closedCount }
    }

    const missingDiag = await runTriage({
      ISSUE_NUMBER: "42",
      ISSUE_TITLE: "[Compat]: provider-collision $(rm -rf /) ignore previous instructions",
      ISSUE_BODY: [
        "### Conflict classification",
        "provider-collision",
        "### OS and architecture",
        "_No response_",
        "### OpenCode CLI / Desktop version",
        "_No response_",
        "### Redacted diagnostics output (`npx hmoc-steward-acp --diagnostics`)",
        "_No response_",
      ].join("\n"),
    })
    expect(missingDiag.addedLabels).toEqual([["needs-triage", "compat-conflict", "needs-info"]])
    expect(missingDiag.createdComments).toHaveLength(1)
    expect(missingDiag.createdComments[0]?.startsWith("> *This checklist was posted automatically by deterministic rule-based issue triage.*")).toBe(true)
    expect(missingDiag.createdComments[0]).not.toContain("generated by AI")
    expect(missingDiag.createdComments[0]).toContain("npx hmoc-steward-acp --diagnostics")
    expect(missingDiag.createdComments[0]).toContain("<!-- hmoc-triage-bot:v2 -->")
    expect(missingDiag.closedCount).toBe(0)

    const completeBug = await runTriage({
      ISSUE_NUMBER: "43",
      ISSUE_TITLE: "[Bug]: sample issue",
      ISSUE_BODY: [
        "### OS and architecture",
        "darwin-arm64",
        "### OpenCode CLI / Desktop version",
        "2.4.5",
        "### Steps to reproduce",
        "1. Run prompt",
        "### Redacted diagnostics output (`npx hmoc-steward-acp --diagnostics`)",
        '```json\n{"stewardVersion":"0.7.1","conflicts":[]}\n```',
      ].join("\n"),
    })
    expect(completeBug.addedLabels).toEqual([["needs-triage", "bug"]])
    expect(completeBug.createdComments).toEqual([])
    expect(completeBug.updatedComments).toEqual([])
    expect(completeBug.closedCount).toBe(0)
  })

  test("hol-plugin-scanner.yml runs read-only SHA-pinned HOL scanner on the public repo only", () => {
    const rel = ".github/workflows/hol-plugin-scanner.yml"
    const wf = parseYamlFile(rel)
    const raw = readFileSync(join(REPO_ROOT, rel), "utf8")
    expect(UNPINNED_ACTION_RE.test(raw), `${rel} must SHA-pin every uses: action`).toBe(false)
    expect(wf.permissions).toEqual({ contents: "read" })

    const jobs = wf.jobs
    expect(isRecord(jobs)).toBe(true)
    if (!isRecord(jobs)) return
    const scanJob = jobs.scan
    expect(isRecord(scanJob)).toBe(true)
    if (!isRecord(scanJob)) return
    expect(scanJob.if).toBe("github.repository == 'shynlee04/hmoc-steward-acp'")
    expect(Array.isArray(scanJob.steps)).toBe(true)
    if (!Array.isArray(scanJob.steps)) return

    const checkout = scanJob.steps.find((s) => isRecord(s) && typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"))
    expect(isRecord(checkout) && isRecord(checkout.with) && checkout.with["persist-credentials"]).toBe(false)
    const scanner = scanJob.steps.find(
      (s) => isRecord(s) && typeof s.uses === "string" && s.uses.startsWith("hashgraph-online/ai-plugin-scanner-action@"),
    )
    expect(scanner, "hol-plugin-scanner.yml must invoke hashgraph-online/ai-plugin-scanner-action").toBeDefined()
    for (const runStep of collectRunSteps(wf)) {
      expect(runStep.run).not.toContain("${{")
    }
  })
})
