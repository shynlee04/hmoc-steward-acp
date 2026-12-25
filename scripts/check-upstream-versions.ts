#!/usr/bin/env bun
// scripts/check-upstream-versions.ts — Upstream release alignment checker.
//
// Compares pinned versions across package.json, optional scripts/development-baseline.json,
// vertical harness detect/profile declarations, and generated src/harness-descriptors.mjs
// against upstream releases and classifies every delta strictly into:
//   - "aligned"             (exit 0)
//   - "informational-drift" (patch/minor within supported range or pin-held; exit 0)
//   - "true-conflict"       (major bump, unsupported host range, or missing contract; exit 2)
//
// In public checkouts without scripts/development-baseline.json, pins fall back
// to package.json, src/harness-descriptors.mjs, and tracked-upstream contracts.
//
// Usage:
//   bun scripts/check-upstream-versions.ts [--json | --markdown] [--check-docs] [--baseline <file>] [--root <dir>]

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { normalizeSpawnArgv, resolveCrossOsEnv } from "../src/cross-os-platform.mjs"
import {
  ALLOWED_OFFICIAL_METADATA_HOSTS,
  MAX_METADATA_REDIRECTS,
  MAX_METADATA_RESPONSE_BYTES,
  assertNoSymlinkPathSync,
  assertOfficialMetadataUrl,
  classifyVersionDelta,
  compareSemver,
  fetchBoundedOfficialMetadata,
  hasPathEntry,
  isVersionInSupportedRange,
  normalizeVersionToken,
  parseDevinChangelogLatestVersion,
  parseSemver,
  readContainedTextFileSync,
  type PinHoldNote,
  type UpstreamDriftStatus,
} from "./upstream-version-utils"

export {
  ALLOWED_OFFICIAL_METADATA_HOSTS,
  MAX_METADATA_REDIRECTS,
  MAX_METADATA_RESPONSE_BYTES,
  assertNoSymlinkPathSync,
  assertOfficialMetadataUrl,
  classifyVersionDelta,
  compareSemver,
  fetchBoundedOfficialMetadata,
  isVersionInSupportedRange,
  normalizeVersionToken,
  parseDevinChangelogLatestVersion,
  parseSemver,
  readContainedTextFileSync,
  type PinHoldNote,
  type UpstreamDriftStatus,
}

export type UpstreamSourceKind =
  | "npm"
  | "github-release"
  | "acp-registry"
  | "devin-changelog"
  | "docs-check"

export interface UpstreamCheckItem {
  readonly id: string
  readonly label: string
  readonly sourceKind: UpstreamSourceKind
  readonly sourceUrl: string
  readonly pinSource: string
  readonly pinnedVersion: string | null
  readonly upstreamVersion: string | null
  readonly supportedRange?: string
  readonly status: UpstreamDriftStatus
  readonly reason: string
  readonly pinHold?: PinHoldNote
}

export interface UpstreamCheckReport {
  readonly schemaVersion: 1
  readonly checkedAt: string
  readonly hostVersion: string
  readonly status: UpstreamDriftStatus
  readonly exitCode: 0 | 2
  readonly counts: {
    readonly aligned: number
    readonly informationalDrift: number
    readonly trueConflict: number
  }
  readonly items: readonly UpstreamCheckItem[]
  readonly pinHolds: readonly {
    readonly id: string
    readonly pinnedVersion: string
    readonly heldTo?: string
    readonly heldVersion?: string
    readonly reason: string
  }[]
}

export interface UpstreamFetchResponse {
  readonly ok: boolean
  readonly status: number
  readonly text: string
}

export type UpstreamFetch = (url: string) => Promise<UpstreamFetchResponse>

export interface UpstreamCommandOutcome {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

export type UpstreamCommandRunner = (
  argv: readonly string[],
  cwd: string,
) => UpstreamCommandOutcome

export interface CheckUpstreamOptions {
  readonly rootDir?: string
  readonly fetchImpl?: UpstreamFetch
  readonly runCommand?: UpstreamCommandRunner
  readonly checkDocs?: boolean
  readonly baselinePath?: string
  readonly extraTargets?: readonly UpstreamTargetDeclaration[]
  readonly now?: () => Date
}

export interface RepoVersionPins {
  readonly hostVersion: string
  readonly opencodePeerRange: string
  readonly opencodeClientRange: string
  readonly opencodePlugin: string
  readonly opencodeClient: string
  readonly opencodeTheme: string
  readonly opentuiCore: string
  readonly opentuiSolid: string
  readonly baselineOpentuiCore: string
  readonly baselineOpentuiSolid: string
  readonly acpSdk: string
  readonly devinCli: string | null
  readonly antigravityCli: string | null
  readonly antigravityAcp: string
  readonly claudeAcp: string
  readonly cursorAcp: string
  readonly copilotCli: string
  readonly copilotLanguageServer: string
  readonly baselinePresent: boolean
  readonly declaredMismatches: ReadonlyMap<string, string>
  readonly extraUpstreamTargets: readonly UpstreamTargetDeclaration[]
  readonly pinHoldsByUpstreamId: ReadonlyMap<string, PinHoldNote>
}

const safeIdToken = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, "invalid upstream target id")
const safeNpmPkg = z
  .string()
  .regex(/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/, "invalid npm package name")
  .refine((v) => !v.includes(".."), "invalid npm package name")
const safeGithubRepo = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "invalid github repo")
  .refine((v) => !v.includes(".."), "invalid github repo")

const upstreamHoldSubsetSchema = z.object({
  reason: z.string().min(1),
  heldTo: safeIdToken.optional(),
  heldVersion: z.string().min(1).optional(),
}).strict().superRefine((hold, ctx) => {
  if ((hold.heldTo !== undefined) !== (hold.heldVersion !== undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["heldTo"],
      message: "heldTo and heldVersion must be declared together",
    })
  }
})

export const upstreamTargetRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("npm"), id: safeIdToken.optional(), label: z.string().min(1).optional(), packageName: safeNpmPkg, supportedRange: z.string().min(1).optional() }).strict(),
  z.object({ kind: z.literal("github-release"), id: safeIdToken.optional(), label: z.string().min(1).optional(), repo: safeGithubRepo, supportedRange: z.string().min(1).optional() }).strict(),
  z.object({ kind: z.literal("acp-registry"), id: safeIdToken.optional(), label: z.string().min(1).optional(), agentId: safeIdToken, versionScheme: z.enum(["semver", "calver"]).optional() }).strict(),
  z.object({ kind: z.literal("devin-changelog"), id: safeIdToken.optional(), label: z.string().min(1).optional() }).strict(),
])

export const upstreamTargetDeclarationSchema = z.object({
  id: safeIdToken,
  label: z.string().min(1).optional(),
  pinSource: z.string().min(1).optional(),
  pinnedVersion: z.string().min(1).nullable(),
  supportedRange: z.string().min(1).optional(),
  pinHold: upstreamHoldSubsetSchema.optional(),
  upstream: upstreamTargetRefSchema,
}).strict()

export type UpstreamTargetDeclaration = z.infer<typeof upstreamTargetDeclarationSchema>

const baselineExtraToolEntrySchema = z.object({
  version: z.string().min(1),
  supportedRange: z.string().min(1).optional(),
  hold: upstreamHoldSubsetSchema.optional(),
  upstreamId: safeIdToken.optional(),
  upstream: upstreamTargetRefSchema.optional(),
})

const packageJsonSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
})

const baselineSubsetSchema = z.object({
  host: z.object({ version: z.string().min(1) }),
  artifacts: z.object({
    opencode: baselineExtraToolEntrySchema,
    agy: baselineExtraToolEntrySchema,
    devin: baselineExtraToolEntrySchema,
  }).catchall(baselineExtraToolEntrySchema),
  optionalArtifacts: z.record(z.string(), baselineExtraToolEntrySchema).optional(),
  tools: z.record(z.string(), baselineExtraToolEntrySchema).optional(),
  selectedAcp: baselineExtraToolEntrySchema,
  dependencies: z.record(z.string(), z.string()),
})

const npmLatestSchema = z.object({
  name: z.string().min(1).optional(),
  version: z.string().min(1),
})

const githubReleaseSchema = z.object({
  tag_name: z.string().min(1),
})

const acpRegistryAgentSchema = z.object({
  version: z.string().min(1),
  distribution: z.record(z.string(), z.unknown()).refine(
    (obj) => Object.keys(obj).length > 0,
    "distribution must declare at least one launch channel",
  ),
})

const DOCS_CMD_TIMEOUT_MS = 30_000

const BUILTIN_UPSTREAM_ID_BY_TOOL: Readonly<Record<string, string>> = {
  opencode: "opencode-host",
  agy: "antigravity-cli",
  devin: "devin-cli",
  "antigravity-acp": "antigravity-acp-registry",
  cursor: "cursor-acp-registry",
  copilot: "github-copilot-cli",
  "claude-acp": "claude-agent-acp",
  "copilot-ls": "github-copilot-language-server",
}

const HELP = `usage: bun scripts/check-upstream-versions.ts [options]

Checks upstream release alignment for OpenCode V2, OpenTUI (pin-held to OpenCode),
@agentclientprotocol/sdk, Devin CLI, Antigravity CLI + ACP registry, Claude Agent ACP,
Cursor / Grok Build + ACP registry, and GitHub Copilot CLI + Language Server.

Options:
  --json         Emit structured JSON report to stdout
  --markdown     Emit Markdown drift summary table (default)
  --check-docs   Also run scripts/fetch-devin-acp-docs.ts --check when present
  --baseline <f> Explicit baseline manifest path (default: scripts/development-baseline.json when present)
  --root <dir>   Repository root directory
  --help         Print usage and exit

Exit codes:
  0  aligned or informational-drift only (patch/minor within range or pin-held)
  2  true-conflict detected (major bump, unsupported host range, or missing contract)
  1  usage or local manifest read error
`

function toPinHoldNote(hold: z.infer<typeof upstreamHoldSubsetSchema> | undefined): PinHoldNote | undefined {
  if (hold === undefined) return undefined
  return hold.heldTo !== undefined && hold.heldVersion !== undefined
    ? { heldTo: hold.heldTo, heldVersion: hold.heldVersion, reason: hold.reason }
    : { reason: hold.reason }
}

function readDeclaredAcpVersions(rootDir: string): Record<string, string> {
  const relPath = "src/harness-descriptors.mjs"
  const source = readContainedTextFileSync(rootDir, relPath)
  const blockMatch =
    /export\s+const\s+DECLARED_ACP_VERSIONS\s*=\s*(?:Object\.freeze\s*\(\s*)?\{([\s\S]*?)\}\s*\)?/.exec(source)
  if (blockMatch?.[1] === undefined) {
    throw new Error(`unable to locate DECLARED_ACP_VERSIONS in ${join(rootDir, relPath)}`)
  }
  const body = blockMatch[1].replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")
  const versions: Record<string, string> = {}
  const entryRe = /(?:["']([^"']+)["']|([A-Za-z_$][\w$]*))\s*:\s*["']([^"']+)["']/g
  for (const match of body.matchAll(entryRe)) {
    const key = match[1] ?? match[2]
    const value = match[3]
    if (key !== undefined && value !== undefined) {
      versions[key] = value
    }
  }
  return versions
}

function readMatch(source: string, pattern: RegExp, label: string, relPath: string): string {
  const match = pattern.exec(source)
  const value = match?.[1]?.trim()
  if (value === undefined || value.length === 0) {
    throw new Error(`unable to locate ${label} in ${relPath}`)
  }
  return value
}

export function readRepoVersionPins(rootDir: string, baselinePath?: string): RepoVersionPins {
  const pkgRaw: unknown = JSON.parse(readContainedTextFileSync(rootDir, "package.json"))
  const pkg = packageJsonSchema.parse(pkgRaw)

  const defaultBaselinePath = join(rootDir, "scripts", "development-baseline.json")
  const baselineRequired = baselinePath !== undefined
  let baseline: z.infer<typeof baselineSubsetSchema> | undefined
  if (baselineRequired) {
    const resolvedBaseline = resolve(rootDir, baselinePath)
    if (!hasPathEntry(resolvedBaseline)) {
      throw new Error(`baseline file not found: ${resolvedBaseline}`)
    }
    const safeBaselinePath = assertNoSymlinkPathSync(resolvedBaseline)
    const baselineRaw: unknown = JSON.parse(readFileSync(safeBaselinePath, "utf8"))
    baseline = baselineSubsetSchema.parse(baselineRaw)
  } else if (hasPathEntry(defaultBaselinePath)) {
    const baselineRaw: unknown = JSON.parse(readContainedTextFileSync(rootDir, "scripts/development-baseline.json"))
    baseline = baselineSubsetSchema.parse(baselineRaw)
  }

  const claudeDetectPath = "src/harnesses/claude-acp/detect.mjs"
  const cursorDetectPath = "src/harnesses/cursor/detect.mjs"
  const copilotDetectPath = "src/harnesses/github-copilot/detect.mjs"
  const copilotProfilePath = "src/harnesses/github-copilot/profile.ts"
  const claudeAcp = readMatch(
    readContainedTextFileSync(rootDir, claudeDetectPath),
    /const\s+CLAUDE_ACP_VERSION\s*=\s*"([^"]+)"/,
    "CLAUDE_ACP_VERSION",
    claudeDetectPath,
  )
  const cursorAcp = readMatch(
    readContainedTextFileSync(rootDir, cursorDetectPath),
    /const\s+CURSOR_ACP_VERSION\s*=\s*"([^"]+)"/,
    "CURSOR_ACP_VERSION",
    cursorDetectPath,
  )
  const copilotCli = readMatch(
    readContainedTextFileSync(rootDir, copilotDetectPath),
    /const\s+COPILOT_CLI_VERSION\s*=\s*"([^"]+)"/,
    "COPILOT_CLI_VERSION",
    copilotDetectPath,
  )
  const copilotLanguageServer = readMatch(
    readContainedTextFileSync(rootDir, copilotProfilePath),
    /const\s+COPILOT_LS_PACKAGE\s*=\s*"@github\/copilot-language-server@([^"]+)"/,
    "COPILOT_LS_PACKAGE",
    copilotProfilePath,
  )

  const requirePin = (value: string | undefined, label: string): string => {
    if (value === undefined || value.trim().length === 0) {
      throw new Error(`missing required repo version pin: ${label}`)
    }
    return value.trim()
  }

  const opencodePlugin = requirePin(pkg.devDependencies?.["@opencode/plugin"], "devDependencies.@opencode/plugin")
  const opencodeClientRange = requirePin(pkg.dependencies?.["@opencode/client"], "dependencies.@opencode/client")
  const opencodeTheme = requirePin(pkg.devDependencies?.["@opencode/theme"], "devDependencies.@opencode/theme")
  const opencodePeerRange = requirePin(pkg.peerDependencies?.["@opencode/plugin"], "peerDependencies.@opencode/plugin")
  const opentuiCore = requirePin(pkg.devDependencies?.["@opentui/core"], "devDependencies.@opentui/core")
  const opentuiSolid = requirePin(pkg.devDependencies?.["@opentui/solid"], "devDependencies.@opentui/solid")
  const acpSdk = requirePin(pkg.devDependencies?.["@agentclientprotocol/sdk"], "devDependencies.@agentclientprotocol/sdk")

  const declaredAcpVersions = readDeclaredAcpVersions(rootDir)
  const hostVersion = baseline !== undefined ? baseline.host.version : opencodePlugin
  const opencodeClient =
    baseline !== undefined
      ? requirePin(baseline.dependencies["@opencode/client"], "baseline.dependencies.@opencode/client")
      : opencodePlugin
  const baselineOpentuiCore =
    baseline !== undefined
      ? requirePin(baseline.dependencies["@opentui/core"], "baseline.dependencies.@opentui/core")
      : opentuiCore
  const baselineOpentuiSolid =
    baseline !== undefined
      ? requirePin(baseline.dependencies["@opentui/solid"], "baseline.dependencies.@opentui/solid")
      : opentuiSolid
  const antigravityAcp =
    baseline !== undefined
      ? baseline.selectedAcp.version
      : requirePin(declaredAcpVersions.antigravity, "DECLARED_ACP_VERSIONS.antigravity")

  const declaredMismatches = new Map<string, string>()
  if (declaredAcpVersions["claude-acp"] !== claudeAcp) {
    declaredMismatches.set(
      "claude-agent-acp",
      `repo-pin-mismatch: claude-acp/detect.mjs=${claudeAcp} vs harness-descriptors=${declaredAcpVersions["claude-acp"] ?? "missing"}`,
    )
  }
  if (declaredAcpVersions.cursor !== cursorAcp) {
    declaredMismatches.set(
      "cursor-acp-registry",
      `repo-pin-mismatch: cursor/detect.mjs=${cursorAcp} vs harness-descriptors=${declaredAcpVersions.cursor ?? "missing"}`,
    )
  }
  if (declaredAcpVersions["github-copilot"] !== copilotCli) {
    declaredMismatches.set(
      "github-copilot-cli",
      `repo-pin-mismatch: github-copilot/detect.mjs=${copilotCli} vs harness-descriptors=${declaredAcpVersions["github-copilot"] ?? "missing"}`,
    )
  }
  if (baseline !== undefined && declaredAcpVersions.antigravity !== baseline.selectedAcp.version) {
    declaredMismatches.set(
      "antigravity-acp-registry",
      `repo-pin-mismatch: development-baseline=${baseline.selectedAcp.version} vs harness-descriptors=${declaredAcpVersions.antigravity ?? "missing"}`,
    )
  }
  if (opentuiCore !== baselineOpentuiCore || opentuiCore !== opentuiSolid) {
    declaredMismatches.set(
      "opentui-core",
      `pin-hold-mismatch: package.json core=${opentuiCore} solid=${opentuiSolid} baseline=${baselineOpentuiCore}`,
    )
  }
  if (opentuiSolid !== baselineOpentuiSolid || opentuiSolid !== opentuiCore) {
    declaredMismatches.set(
      "opentui-solid",
      `pin-hold-mismatch: package.json solid=${opentuiSolid} core=${opentuiCore} baseline=${baselineOpentuiSolid}`,
    )
  }

  const extraUpstreamTargets: UpstreamTargetDeclaration[] = []
  const pinHoldsByUpstreamId = new Map<string, PinHoldNote>()
  if (baseline !== undefined) {
    const selectedHold = toPinHoldNote(baseline.selectedAcp.hold)
    if (selectedHold !== undefined) {
      const selectedTargetId = baseline.selectedAcp.upstreamId ?? baseline.selectedAcp.upstream?.id ?? "antigravity-acp-registry"
      pinHoldsByUpstreamId.set(selectedTargetId, selectedHold)
    }

    const collectSection = (
      section: Readonly<Record<string, z.infer<typeof baselineExtraToolEntrySchema>>> | undefined,
      skipBuiltinExtraTargets: boolean,
    ) => {
      for (const [toolId, entry] of Object.entries(section ?? {})) {
        const pinHold = toPinHoldNote(entry.hold)
        const isBuiltinArtifact = skipBuiltinExtraTargets && (toolId === "opencode" || toolId === "agy" || toolId === "devin")
        if (entry.upstream !== undefined && !isBuiltinArtifact) {
          const targetId = entry.upstream.id ?? toolId
          extraUpstreamTargets.push(
            upstreamTargetDeclarationSchema.parse({
              id: targetId,
              ...(entry.upstream.label !== undefined ? { label: entry.upstream.label } : {}),
              pinSource: "scripts/development-baseline.json",
              pinnedVersion: entry.version,
              ...(entry.supportedRange !== undefined ? { supportedRange: entry.supportedRange } : {}),
              ...(pinHold !== undefined ? { pinHold } : {}),
              upstream: entry.upstream,
            }),
          )
        } else if (pinHold !== undefined) {
          const mappedId = entry.upstreamId ?? BUILTIN_UPSTREAM_ID_BY_TOOL[toolId]
          if (mappedId !== undefined) pinHoldsByUpstreamId.set(mappedId, pinHold)
        }
      }
    }
    collectSection(baseline.artifacts, true)
    collectSection(baseline.optionalArtifacts, false)
    collectSection(baseline.tools, false)
  }

  return {
    hostVersion, opencodePeerRange, opencodeClientRange, opencodePlugin, opencodeClient, opencodeTheme,
    opentuiCore, opentuiSolid, baselineOpentuiCore, baselineOpentuiSolid, acpSdk,
    devinCli: baseline !== undefined ? baseline.artifacts.devin.version : null,
    antigravityCli: baseline !== undefined ? baseline.artifacts.agy.version : null,
    antigravityAcp, claudeAcp, cursorAcp, copilotCli, copilotLanguageServer,
    baselinePresent: baseline !== undefined, declaredMismatches, extraUpstreamTargets, pinHoldsByUpstreamId,
  }
}

async function defaultFetch(url: string): Promise<UpstreamFetchResponse> {
  const res = await fetchBoundedOfficialMetadata(url, {
    userAgent: "hmoc-steward-acp-nightly-upstream-check",
  })
  return { ok: res.ok, status: res.status, text: new TextDecoder().decode(res.bytes) }
}

const DOCS_COMMAND_ALLOWLIST_ENV = new Set([
  "PATH", "HOME", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TZ",
  "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA",
])

function scrubDocsCommandEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(env)) {
    if (val !== undefined && DOCS_COMMAND_ALLOWLIST_ENV.has(key.toUpperCase())) {
      out[key] = val
    }
  }
  return out
}

function defaultRunCommand(argv: readonly string[], cwd: string): UpstreamCommandOutcome {
  const ctx = resolveCrossOsEnv()
  const normalized = normalizeSpawnArgv(argv, ctx)
  const cmd = normalized[0]
  if (cmd === undefined) return { status: 1, stdout: "", stderr: "empty command argv" }
  const res = spawnSync(cmd, normalized.slice(1), {
    cwd,
    env: scrubDocsCommandEnv(process.env),
    encoding: "utf8",
    timeout: DOCS_CMD_TIMEOUT_MS,
    windowsHide: true,
  })
  const rawStderr = res.stderr ?? ""
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: rawStderr.trim().length > 0 ? rawStderr : res.error ? String(res.error.message) : "",
  }
}

interface ProbeSpec {
  readonly id: string
  readonly label: string
  readonly sourceKind: Exclude<UpstreamSourceKind, "docs-check">
  readonly sourceUrl: string
  readonly pinSource: string
  readonly pinnedVersion: string | null
  readonly supportedRange?: string
  readonly pinHold?: PinHoldNote
  readonly versionScheme?: "semver" | "calver"
}

const npmLatestUrl = (pkg: string): string => `https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`

function makeCheckItem(
  spec: ProbeSpec,
  upstreamVersion: string | null,
  delta: {
    readonly contractError?: string
    readonly unreachableError?: string
    readonly repoMismatchError?: string
  },
): UpstreamCheckItem {
  const classified = classifyVersionDelta({
    pinnedVersion: spec.pinnedVersion,
    upstreamVersion,
    supportedRange: spec.supportedRange,
    pinHold: spec.pinHold,
    versionScheme: spec.versionScheme,
    ...delta,
  })
  return {
    id: spec.id,
    label: spec.label,
    sourceKind: spec.sourceKind,
    sourceUrl: spec.sourceUrl,
    pinSource: spec.pinSource,
    pinnedVersion: spec.pinnedVersion,
    upstreamVersion,
    ...(spec.supportedRange !== undefined ? { supportedRange: spec.supportedRange } : {}),
    ...(spec.pinHold !== undefined ? { pinHold: spec.pinHold } : {}),
    status: classified.status,
    reason: classified.reason,
  }
}

function formatZodIssuesSummary(error: z.ZodError): string {
  const parts = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map((segment) => String(segment)).join(".") : "<root>"
    return `${path}: ${issue.message}`.replace(/\r?\n+/g, " ").trim()
  })
  return parts.length > 0 ? parts.join("; ") : "schema validation failed"
}

function parseUpstreamPayload(
  sourceKind: ProbeSpec["sourceKind"],
  bodyText: string,
): { readonly version: string } | { readonly error: string } {
  if (sourceKind === "devin-changelog") {
    const found = parseDevinChangelogLatestVersion(bodyText)
    return found === undefined
      ? { error: "missing-required-contract: could not parse Devin CLI version heading" }
      : { version: found }
  }
  let rawJson: unknown
  try {
    rawJson = JSON.parse(bodyText)
  } catch {
    return { error: "missing-required-contract: upstream response is not valid JSON" }
  }
  if (sourceKind === "npm") {
    const parsed = npmLatestSchema.safeParse(rawJson)
    return parsed.success
      ? { version: normalizeVersionToken(parsed.data.version) }
      : { error: `missing-required-contract: invalid npm metadata (${formatZodIssuesSummary(parsed.error)})` }
  }
  if (sourceKind === "github-release") {
    const parsed = githubReleaseSchema.safeParse(rawJson)
    return parsed.success
      ? { version: normalizeVersionToken(parsed.data.tag_name) }
      : { error: `missing-required-contract: invalid GitHub release metadata (${formatZodIssuesSummary(parsed.error)})` }
  }
  const parsed = acpRegistryAgentSchema.safeParse(rawJson)
  return parsed.success
    ? { version: normalizeVersionToken(parsed.data.version) }
    : { error: `missing-required-contract: invalid acp-registry agent.json (${formatZodIssuesSummary(parsed.error)})` }
}

async function probeTarget(
  spec: ProbeSpec,
  fetchImpl: UpstreamFetch,
  repoMismatchError?: string,
): Promise<UpstreamCheckItem> {
  let response: UpstreamFetchResponse
  try {
    response = await fetchImpl(spec.sourceUrl)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return makeCheckItem(spec, null, { unreachableError: detail, repoMismatchError })
  }
  if (!response.ok) {
    const missingContract = response.status === 404 || response.status === 410
    return makeCheckItem(spec, null, {
      ...(missingContract
        ? { contractError: `missing-required-contract: HTTP ${response.status}` }
        : { unreachableError: `HTTP ${response.status}` }),
      repoMismatchError,
    })
  }
  const parsed = parseUpstreamPayload(spec.sourceKind, response.text)
  return "error" in parsed
    ? makeCheckItem(spec, null, { contractError: parsed.error, repoMismatchError })
    : makeCheckItem(spec, parsed.version, { repoMismatchError })
}

function buildDocsCheckItem(
  scriptPath: string,
  rootDir: string,
  runCommand: UpstreamCommandRunner,
): UpstreamCheckItem {
  const item = (
    pinnedVersion: string,
    upstreamVersion: string,
    status: UpstreamDriftStatus,
    reason: string,
  ): UpstreamCheckItem => ({
    id: "devin-acp-docs",
    label: "Devin ACP docs mirror",
    sourceKind: "docs-check",
    sourceUrl: "https://docs.devin.ai/cli/changelog/stable.md",
    pinSource: "scripts/fetch-devin-acp-docs.ts",
    pinnedVersion,
    upstreamVersion,
    status,
    reason,
  })
  if (!existsSync(scriptPath)) {
    return item(
      "skipped",
      "skipped",
      "informational-drift",
      "docs-mirror-skipped: scripts/fetch-devin-acp-docs.ts is absent in this checkout",
    )
  }
  const outcome = runCommand([process.execPath, scriptPath, "--check"], rootDir)
  const detail = `${outcome.stdout}\n${outcome.stderr}`.trim().split(/\r?\n/).slice(-3).join(" | ")
  if (outcome.status === 0) {
    return item("mirrored", "mirrored", "aligned", "docs-mirror-current")
  }
  return item(
    "mirrored",
    "drifted",
    "informational-drift",
    detail.length > 0 ? `docs-mirror-drift: ${detail}` : `docs-mirror-drift (exit ${outcome.status})`,
  )
}

export async function checkUpstreamVersions(
  options: CheckUpstreamOptions = {},
): Promise<UpstreamCheckReport> {
  const rootDir = resolve(options.rootDir ?? dirname(dirname(fileURLToPath(import.meta.url))))
  const fetchImpl = options.fetchImpl ?? defaultFetch
  const runCommand = options.runCommand ?? defaultRunCommand
  const now = options.now ?? (() => new Date())
  const pins = readRepoVersionPins(rootDir, options.baselinePath)
  const hostPinSource = pins.baselinePresent
    ? "scripts/development-baseline.json"
    : "package.json devDependencies.@opencode/plugin"
  const clientPinSource = pins.baselinePresent
    ? "scripts/development-baseline.json + package.json"
    : "package.json devDependencies.@opencode/plugin"
  const antigravityAcpPinSource = pins.baselinePresent
    ? "scripts/development-baseline.json + src/harness-descriptors.mjs"
    : "src/harness-descriptors.mjs"

  const opentuiPinHold: PinHoldNote = {
    heldTo: "opencode",
    heldVersion: pins.hostVersion,
    reason: `Pin-hold: @opentui/* must remain aligned with OpenCode v${pins.hostVersion}; do not bump independently of the OpenCode host release.`,
  }

  const withManifestHold = (spec: ProbeSpec): ProbeSpec => {
    if (spec.pinHold !== undefined) return spec
    const hold = pins.pinHoldsByUpstreamId.get(spec.id)
    return hold !== undefined ? { ...spec, pinHold: hold } : spec
  }

  const npmSpec = (
    id: string,
    pkg: string,
    pinSource: string,
    pinnedVersion: string | null,
    extra: Pick<ProbeSpec, "supportedRange" | "pinHold"> = {},
  ): ProbeSpec =>
    withManifestHold({
      id,
      label: pkg,
      sourceKind: "npm",
      sourceUrl: npmLatestUrl(pkg),
      pinSource,
      pinnedVersion,
      ...extra,
    })

  const declarationToSpec = (rawDecl: UpstreamTargetDeclaration): ProbeSpec => {
    const decl = upstreamTargetDeclarationSchema.parse(rawDecl)
    const ref = decl.upstream
    const base = {
      id: decl.id,
      pinSource: decl.pinSource ?? "declared-target",
      pinnedVersion: decl.pinnedVersion,
      ...(decl.pinHold !== undefined ? { pinHold: toPinHoldNote(decl.pinHold) } : {}),
    }
    if (ref.kind === "npm") {
      const supportedRange = ref.supportedRange ?? decl.supportedRange
      return { ...base, label: decl.label ?? ref.label ?? ref.packageName, sourceKind: "npm", sourceUrl: npmLatestUrl(ref.packageName), ...(supportedRange !== undefined ? { supportedRange } : {}) }
    }
    if (ref.kind === "github-release") {
      const supportedRange = ref.supportedRange ?? decl.supportedRange
      return { ...base, label: decl.label ?? ref.label ?? ref.repo, sourceKind: "github-release", sourceUrl: `https://api.github.com/repos/${ref.repo}/releases/latest`, ...(supportedRange !== undefined ? { supportedRange } : {}) }
    }
    if (ref.kind === "acp-registry") {
      return { ...base, label: decl.label ?? ref.label ?? `acp-registry ${ref.agentId}`, sourceKind: "acp-registry", sourceUrl: `https://raw.githubusercontent.com/agentclientprotocol/registry/main/${ref.agentId}/agent.json`, ...(ref.versionScheme !== undefined ? { versionScheme: ref.versionScheme } : {}) }
    }
    return { ...base, label: decl.label ?? ref.label ?? "Devin CLI", sourceKind: "devin-changelog", sourceUrl: "https://docs.devin.ai/cli/changelog/stable.md" }
  }

  const specs: ProbeSpec[] = [
    withManifestHold({ id: "opencode-host", label: "OpenCode V2 (anomalyco/opencode)", sourceKind: "github-release", sourceUrl: "https://api.github.com/repos/anomalyco/opencode/releases/latest", pinSource: hostPinSource, pinnedVersion: pins.hostVersion, supportedRange: pins.opencodePeerRange }),
    npmSpec("opencode-plugin", "@opencode/plugin", "package.json", pins.opencodePlugin, { supportedRange: pins.opencodePeerRange }),
    npmSpec("opencode-client", "@opencode/client", clientPinSource, pins.opencodeClient, { supportedRange: pins.opencodeClientRange }),
    npmSpec("opencode-theme", "@opencode/theme", "package.json", pins.opencodeTheme),
    npmSpec("opentui-core", "@opentui/core", "package.json", pins.opentuiCore, { pinHold: opentuiPinHold }),
    npmSpec("opentui-solid", "@opentui/solid", "package.json", pins.opentuiSolid, { pinHold: opentuiPinHold }),
    npmSpec("acp-sdk", "@agentclientprotocol/sdk", "package.json", pins.acpSdk),
    withManifestHold({ id: "devin-cli", label: "Devin CLI", sourceKind: "devin-changelog", sourceUrl: "https://docs.devin.ai/cli/changelog/stable.md", pinSource: pins.devinCli === null ? "tracked-upstream" : "scripts/development-baseline.json", pinnedVersion: pins.devinCli }),
    withManifestHold({ id: "antigravity-cli", label: "Antigravity CLI (google-antigravity/antigravity-cli)", sourceKind: "github-release", sourceUrl: "https://api.github.com/repos/google-antigravity/antigravity-cli/releases/latest", pinSource: pins.antigravityCli === null ? "tracked-upstream" : "scripts/development-baseline.json", pinnedVersion: pins.antigravityCli }),
    withManifestHold({ id: "antigravity-acp-registry", label: "acp-registry antigravity-acp", sourceKind: "acp-registry", sourceUrl: "https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json", pinSource: antigravityAcpPinSource, pinnedVersion: pins.antigravityAcp }),
    npmSpec("claude-agent-acp", "@agentclientprotocol/claude-agent-acp", "src/harnesses/claude-acp/detect.mjs + src/harness-descriptors.mjs", pins.claudeAcp),
    { ...npmSpec("cursor-grok-cli", "@xai-official/grok", "src/harnesses/cursor/profile.ts", null), label: "Grok Build CLI (@xai-official/grok)" },
    withManifestHold({ id: "cursor-acp-registry", label: "acp-registry cursor", sourceKind: "acp-registry", sourceUrl: "https://raw.githubusercontent.com/agentclientprotocol/registry/main/cursor/agent.json", pinSource: "src/harnesses/cursor/detect.mjs + src/harness-descriptors.mjs", pinnedVersion: pins.cursorAcp, versionScheme: "calver" }),
    npmSpec("github-copilot-cli", "@github/copilot", "src/harnesses/github-copilot/detect.mjs + src/harness-descriptors.mjs", pins.copilotCli),
    npmSpec("github-copilot-language-server", "@github/copilot-language-server", "src/harnesses/github-copilot/profile.ts", pins.copilotLanguageServer),
  ]

  const seenTargetIds = new Set(specs.map((spec) => spec.id))
  for (const extra of [...pins.extraUpstreamTargets, ...(options.extraTargets ?? [])]) {
    const spec = declarationToSpec(extra)
    if (seenTargetIds.has(spec.id)) throw new Error(`duplicate upstream target id: ${spec.id}`)
    seenTargetIds.add(spec.id)
    specs.push(spec)
  }

  const items: UpstreamCheckItem[] = await Promise.all(
    specs.map((spec) => probeTarget(spec, fetchImpl, pins.declaredMismatches.get(spec.id))),
  )
  if (options.checkDocs === true) items.push(buildDocsCheckItem(join(rootDir, "scripts", "fetch-devin-acp-docs.ts"), rootDir, runCommand))

  let aligned = 0, informationalDrift = 0, trueConflict = 0
  for (const item of items) {
    if (item.status === "aligned") aligned += 1
    else if (item.status === "informational-drift") informationalDrift += 1
    else trueConflict += 1
  }
  const status: UpstreamDriftStatus = trueConflict > 0 ? "true-conflict" : informationalDrift > 0 ? "informational-drift" : "aligned"
  const pinHolds = items
    .filter((item): item is UpstreamCheckItem & { readonly pinHold: PinHoldNote; readonly pinnedVersion: string } => item.pinHold !== undefined && item.pinnedVersion !== null)
    .map((item) => ({
      id: item.id,
      pinnedVersion: item.pinnedVersion,
      ...(item.pinHold.heldTo !== undefined ? { heldTo: item.pinHold.heldTo } : {}),
      ...(item.pinHold.heldVersion !== undefined ? { heldVersion: item.pinHold.heldVersion } : {}),
      reason: item.pinHold.reason,
    }))

  return { schemaVersion: 1, checkedAt: now().toISOString(), hostVersion: pins.hostVersion, status, exitCode: status === "true-conflict" ? 2 : 0, counts: { aligned, informationalDrift, trueConflict }, items, pinHolds }
}

const escapeMarkdownCell = (value: string): string => value.replace(/\r?\n+/g, " ").replaceAll("|", "\\|").trim()

export function formatMarkdownReport(report: UpstreamCheckReport): string {
  const lines: string[] = [
    `## Upstream Alignment Report (${report.status})`, "",
    `- **Checked at:** \`${report.checkedAt}\``,
    `- **OpenCode host baseline:** \`v${report.hostVersion}\``,
    `- **Summary:** ${report.counts.aligned} aligned, ${report.counts.informationalDrift} informational-drift, ${report.counts.trueConflict} true-conflict`, "",
    "| Target | Pinned | Upstream | Status | Reason |", "| --- | --- | --- | --- | --- |",
  ]
  for (const item of report.items) {
    lines.push(`| ${escapeMarkdownCell(item.label)} | \`${escapeMarkdownCell(item.pinnedVersion ?? "*(tracked)*")}\` | \`${escapeMarkdownCell(item.upstreamVersion ?? "*(unavailable)*")}\` | \`${escapeMarkdownCell(item.status)}\` | ${escapeMarkdownCell(item.reason)} |`)
  }
  if (report.pinHolds.length > 0) {
    lines.push("", "### Active Pin Holds", "")
    for (const hold of report.pinHolds) {
      const bound =
        hold.heldTo !== undefined && hold.heldVersion !== undefined
          ? ` (bound to \`${hold.heldTo}\` \`v${hold.heldVersion}\`)`
          : ""
      lines.push(`- \`${hold.id}\` held at \`${hold.pinnedVersion}\`${bound}: ${escapeMarkdownCell(hold.reason)}`)
    }
  }
  return `${lines.join("\n")}\n`
}

function parseCliArgs(argv: readonly string[]): { readonly format: "json" | "markdown"; readonly checkDocs: boolean; readonly rootDir?: string; readonly baselinePath?: string; readonly help: boolean } {
  let format: "json" | "markdown" = "markdown", checkDocs = false, rootDir: string | undefined, baselinePath: string | undefined, help = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") help = true
    else if (arg === "--json") format = "json"
    else if (arg === "--markdown" || arg === "--md") format = "markdown"
    else if (arg === "--check-docs") checkDocs = true
    else if (arg === "--root" || arg === "--baseline") {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} requires a ${arg === "--root" ? "directory" : "file"} path`)
      if (arg === "--root") rootDir = next
      else baselinePath = next
      i += 1
    } else throw new Error(`unknown argument: ${arg ?? ""}`)
  }
  return { format, checkDocs, rootDir, baselinePath, help }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const opts = parseCliArgs(argv)
  if (opts.help) { process.stdout.write(HELP); return 0 }
  const report = await checkUpstreamVersions({ rootDir: opts.rootDir, checkDocs: opts.checkDocs, baselinePath: opts.baselinePath })
  process.stdout.write(opts.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatMarkdownReport(report))
  return report.exitCode
}

if (import.meta.main) {
  try { process.exitCode = await main() }
  catch (err) { process.stderr.write(`check-upstream-versions: ${err instanceof Error ? err.message : String(err)}\n`); process.exitCode = 1 }
}
