// Canonical public full-source repository boundary contract
// (shynlee04/hmoc-steward-acp, public-source-manifest-v3).
//
// Kept public-safe under test/support/ with zero dependency on private release
// scripts so both public tests (test/docs-links.test.ts,
// test/acp-v2-19-ci-and-nightly-workflows.test.ts) and private release tools
// (scripts/release-gate.ts, scripts/verify-release-readback.ts) share one
// single-sourced contract.

const privateVerificationPaths = /^(?:scripts\/(?:verified-release|verify(?:-[\w-]+)?)\.ts|test\/support\/verify-cache-fixtures\.ts|test\/(?:verified-release|verify-(?:engine|cache)[\w-]*)\.test\.ts)$/
const privateProjectPaths =
  /^(?:\.(?:publicignore|planning|audit|agents|opencode|obsidian|claude|codex|cursor|devin|copilot|gemini|augment|bob|crush|iflow|kiro|qoder|roo|trae|windsurf|zcode|hivemind-extracted|local-builds|worktree)|copilot|legacy|prototypes|verify-journeys|vendor|release|node_modules|dist|private)(?:\/|$)|(?:^|\/)\.gemini(?:\/|$)|^skills(?:$|\/(?!hmoc-steward-acp-onboarding\/(?:SKILL\.md|LICENSE|SECURITY\.md)$))|^docs\/(?:owner-notes|agents|acp|antigravity|freebuff|teach-me|vi)(?:\/|$)|^docs\/hosted-cli\.md$|(?:^|\/)(?:AGENTS|GLOSSARY)\.md$|(?:^|\/)\.DS_Store$|^(?:CLAUDE\.md|CODING_STANDARDS\.md|STATE\.md|STRUCTURE\.md|SPEC\.md|CONTRIBUTING\.md|PROJECT\.md|ROADMAP\.md|GLOSSARY-MAP\.md|opencode\.jsonc?|skills-lock\.json|delta-install\.sh)$|^scripts\/(?:lib\/.*|sync-public\.sh|sync-and-release-local\.ts|local-cron-triage-template\.sh|fetch-devin-acp-docs\.ts|antigravity-acp-1\.4\.0-receipt\.json|antigravity-acp-1\.4\.3-receipt\.json|release-local\.ts|development-baseline\.json|check-baseline\.ts|baseline-tool-schema\.ts|baseline-tool-registry\.ts|baseline-alignment-policy\.ts|align-baseline\.ts|baseline-corroboration\.ts|baseline-pin-rendering\.ts|baseline-lockfile-guard\.ts|baseline-apply-containment\.ts|baseline-apply-transaction\.ts|baseline-alignment-apply\.ts|local-build\.mjs|render-harness-descriptors\.ts|release-gate\.ts|verify-release-readback\.ts|uat-checkout(?:-[\w-]+)?\.ts)$|^\.github\/(?:dependabot\.yml|workflows\/(?:release-.*\.yml))$|^src\/protocol\/(?:negotiate|v2-transport|v2-request-bridge|v1-permission|v2-permission)\.ts$|^test\/(?:acp-preview-conformance|core-session-bridge-v2|sync-public|release-local|release-pipeline|release-gate-diagnostics|release-gate-timeout|release-packed-payload|public-export-boundary|development-baseline|align-baseline|local-build|active-surface-quarantine|delegated-skill-reachability|private-workflows|sharded-runner|uat-checkout)\.test\.ts$|^test\/protocol\/(?:canonical-contract|negotiate|permission-contract|sdk-212-alignment|v2-transport)\.test\.ts$|^test\/support\/canonical-v2-peer\.ts$|^session-|^(?:Obsidian Plugins\.canvas|Pasted image .*\.png|The Hivemind Ecosystem and Hierarchy\.md|The trajectory\.md|Untitled\.base|about-custom-tools\.md|guidelines-to-custom-tools\.md|hivemind-steward-oc-devin-dev\.code-workspace)$|\.log$/

export const FORBIDDEN_PUBLIC_REPO_RE = new RegExp(`${privateProjectPaths.source}|${privateVerificationPaths.source}`)

/**
 * Required root entries for the full-source public repository
 * (shynlee04/hmoc-steward-acp, public-source-manifest-v3). Anything extra at
 * root or missing from this exact set is a boundary violation.
 */
export const PUBLIC_REPO_REQUIRED_ROOT: ReadonlyMap<string, "file" | "dir"> = new Map<string, "file" | "dir">([
  ["README.md", "file"],
  ["CHANGELOG.md", "file"],
  ["LICENSE", "file"],
  ["SECURITY.md", "file"],
  ["package.json", "file"],
  ["bun.lock", "file"],
  ["bunfig.toml", "file"],
  ["tsconfig.json", "file"],
  [".gitignore", "file"],
  ["index.ts", "file"],
  ["tui.tsx", "file"],
  ["native-delegate-provider.mjs", "file"],
  ["gui", "dir"],
  ["bin", "dir"],
  ["src", "dir"],
  ["test", "dir"],
  ["scripts", "dir"],
  ["docs", "dir"],
  ["skills", "dir"],
  [".github", "dir"],
])

export const PUBLIC_REPO_REQUIRED_DOCS: ReadonlySet<string> = new Set([
  "README.vi.md",
  "quickstart.md",
  "quickstart.vi.md",
  "operations.md",
  "operations.vi.md",
  "support.md",
  "support.vi.md",
  "agent-install.md",
  "agent-install.vi.md",
])

export const PUBLIC_REPO_REQUIRED_GUI: ReadonlyMap<string, "file" | "dir"> = new Map<string, "file" | "dir">([
  ["plugin.toml", "file"],
  ["init.ts", "file"],
  ["tsconfig.json", "file"],
])

export const PUBLIC_REPO_REQUIRED_SCRIPTS: ReadonlySet<string> = new Set([
  "build-npm.ts",
  "check-upstream-versions.ts",
  "install.ps1",
  "install.sh",
  "scan-secrets.ts",
  "upstream-version-utils.ts",
])

export const PUBLIC_REPO_REQUIRED_GITHUB: ReadonlyMap<string, "file" | "dir"> = new Map<string, "file" | "dir">([
  ["workflows", "dir"],
  ["ISSUE_TEMPLATE", "dir"],
  ["FUNDING.yml", "file"],
])

export const PUBLIC_REPO_REQUIRED_WORKFLOWS: ReadonlySet<string> = new Set([
  "ci.yml",
  "hol-plugin-scanner.yml",
  "nightly-upstream-alignment.yml",
  "triage-public-issues.yml",
])

export const PUBLIC_REPO_REQUIRED_ISSUE_TEMPLATES: ReadonlySet<string> = new Set([
  "config.yml",
  "bug_report.yml",
  "harness_compat_conflict.yml",
])

export const PUBLIC_REPO_REQUIRED_SKILLS_SUBDIR: ReadonlyMap<string, "file" | "dir"> = new Map<string, "file" | "dir">([
  ["hmoc-steward-acp-onboarding", "dir"],
])

export const PUBLIC_REPO_REQUIRED_ONBOARDING_SKILL: ReadonlyMap<string, "file" | "dir"> = new Map<string, "file" | "dir">([
  ["SKILL.md", "file"],
  ["LICENSE", "file"],
  ["SECURITY.md", "file"],
])

export const PUBLIC_EXCLUDED_SUBTREE_PATHS: readonly string[] = [
  "src/protocol/negotiate.ts",
  "src/protocol/v1-permission.ts",
  "src/protocol/v2-permission.ts",
  "src/protocol/v2-request-bridge.ts",
  "src/protocol/v2-transport.ts",
  "test/acp-preview-conformance.test.ts",
  "test/active-surface-quarantine.test.ts",
  "test/align-baseline.test.ts",
  "test/core-session-bridge-v2.test.ts",
  "test/delegated-skill-reachability.test.ts",
  "test/development-baseline.test.ts",
  "test/local-build.test.ts",
  "test/private-workflows.test.ts",
  "test/protocol/canonical-contract.test.ts",
  "test/protocol/negotiate.test.ts",
  "test/protocol/permission-contract.test.ts",
  "test/protocol/sdk-212-alignment.test.ts",
  "test/protocol/v2-transport.test.ts",
  "test/public-export-boundary.test.ts",
  "test/release-gate-diagnostics.test.ts",
  "test/release-gate-timeout.test.ts",
  "test/release-local.test.ts",
  "test/release-packed-payload.test.ts",
  "test/release-pipeline.test.ts",
  "test/sharded-runner.test.ts",
  "test/support/canonical-v2-peer.ts",
  "test/support/verify-cache-fixtures.ts",
  "test/sync-public.test.ts",
  "test/uat-checkout.test.ts",
  "test/verified-release.test.ts",
  "test/verify-cache.test.ts",
  "test/verify-cache-trust.test.ts",
  "test/verify-engine-plan.test.ts",
  "test/verify-engine-deps.test.ts",
  "test/verify-engine-resume.test.ts",
  "test/verify-engine-release.test.ts",
]
