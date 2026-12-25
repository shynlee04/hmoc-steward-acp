// Public-safe packed npm payload boundary smoke test.
// Verifies that `npm pack --dry-run --json` admits all runtime entrypoints and
// user documentation while excluding tests, CI workflows, private/maintainer
// scripts, and fixture-only Phase 4 protocol preview modules.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { FORBIDDEN_PUBLIC_REPO_RE } from "./support/public-manifest-contract"

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url))

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

describe("public packed npm payload smoke", () => {
  test("npm pack --dry-run --json ships runtime entrypoints + docs and excludes tests, workflows, scripts, and preview protocol files", () => {
    const pkgRaw: unknown = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))
    expect(isRecord(pkgRaw)).toBe(true)
    if (!isRecord(pkgRaw)) return
    const version = pkgRaw.version
    expect(typeof version).toBe("string")

    const res = spawnSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 60_000,
    })
    expect(res.status, res.stderr || res.stdout).toBe(0)

    const parsed: unknown = JSON.parse(res.stdout)
    const first = Array.isArray(parsed)
      ? parsed[0]
      : isRecord(parsed)
        ? Object.values(parsed)[0]
        : undefined
    expect(isRecord(first)).toBe(true)
    if (!isRecord(first) || !Array.isArray(first.files)) return

    const paths = first.files
      .filter(isRecord)
      .map((entry) => (typeof entry.path === "string" ? entry.path : ""))
      .filter((p) => p.length > 0)

    for (const required of [
      "package.json",
      "index.ts",
      "tui.tsx",
      "native-delegate-provider.mjs",
      "dist/tui.js",
      "gui/plugin.toml",
      "gui/init.ts",
      "gui/tsconfig.json",
      "bin/hmoc-steward-acp.mjs",
      "src/acp.ts",
      "src/core/index.ts",
      "src/core/harness-bundle.ts",
      "src/opencode/plugin.ts",
      "src/harness-descriptors.mjs",
      "src/harness-descriptors.d.mts",
      "src/harnesses/devin/index.ts",
      "src/harnesses/devin/detect.mjs",
      "src/harnesses/antigravity/index.ts",
      "src/harnesses/antigravity/detect.mjs",
      "src/harnesses/claude-acp/index.ts",
      "src/harnesses/claude-acp/detect.mjs",
      "src/harnesses/cursor/index.ts",
      "src/harnesses/cursor/detect.mjs",
      "src/harnesses/github-copilot/index.ts",
      "src/harnesses/github-copilot/detect.mjs",
      "src/protocol/canonical.ts",
      "src/protocol/mcp-bridge-types.ts",
      "src/protocol/plain-record.ts",
      "src/protocol/transport-error.ts",
      "src/protocol/v1-translator.ts",
      "README.md",
      "LICENSE",
      "SECURITY.md",
      "CHANGELOG.md",
      "skills/hmoc-steward-acp-onboarding/SKILL.md",
      "skills/hmoc-steward-acp-onboarding/LICENSE",
      "skills/hmoc-steward-acp-onboarding/SECURITY.md",
    ]) {
      expect(paths, `packed npm payload missing ${required}`).toContain(required)
    }

    const ALLOWED_PREPACK_DIST = new Set(["dist/tui.js"])
    for (const p of paths) {
      expect(p.startsWith("test/"), `packed npm payload leaked test file: ${p}`).toBe(false)
      expect(p.startsWith("scripts/"), `packed npm payload leaked script file: ${p}`).toBe(false)
      expect(p.startsWith(".github/"), `packed npm payload leaked workflow/github file: ${p}`).toBe(false)
      if (!ALLOWED_PREPACK_DIST.has(p)) {
        expect(FORBIDDEN_PUBLIC_REPO_RE.test(p), `packed npm payload leaked forbidden path: ${p}`).toBe(false)
      }
    }
  }, 60_000)
})
