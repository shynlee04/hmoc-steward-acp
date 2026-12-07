import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, normalize, resolve } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { z } from "zod"
import { resolveCrossOsEnv, resolveHome } from "../src/cross-os-platform"

const allowlistEntrySchema = z.object({
  allowlistIndices: z.array(z.number().int().min(1).max(11)).min(1),
  pathTemplate: z.string().min(1),
  kind: z.string().min(1),
  skillRoot: z.boolean(),
  citation: z.string().min(1),
})

const deniedRootSchema = z.object({
  pathTemplate: z.string().min(1),
  structuredFileTools: z.literal("denied"),
  shellTool: z.string().min(1),
  witnessedDenialMessage: z.string().min(1),
  citation: z.string().min(1),
})

const skippedLargeSkillSchema = z.object({
  name: z.string().min(1),
  bytes: z.number().int().positive(),
  files: z.number().int().positive(),
  reason: z.string().min(1),
})

const foreignWorkspacePolicySchema = z.object({
  schemaVersion: z.literal(1),
  role: z.literal("external-rule-mirror"),
  authority: z.literal("mirror-only-not-source-of-truth"),
  description: z.string().min(1),
  harness: z.object({
    id: z.literal("antigravity"),
    providerId: z.literal("antigravity-native"),
    bundleVersion: z.string().min(1),
    acpBinary: z.object({
      name: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    companionBinary: z.object({
      name: z.literal("localharness_external"),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      witnessStrings: z.array(z.string().min(1)).min(1),
    }),
  }),
  envOverrides: z.object({
    homeEnvVar: z.string().min(1),
    workspaceEnvVar: z.string().min(1),
    tmpDirEnvVar: z.string().min(1),
    allowedRootsOverrideEnvVar: z.string().min(1),
    optOutEnvVar: z.string().min(1),
  }),
  witnessedAllowlist: z.array(allowlistEntrySchema).min(1),
  witnessedDeniedRoots: z.array(deniedRootSchema).min(1),
  committedGuidancePaths: z.undefined().optional(),
  committedGuidanceSources: z.array(z.string().min(1)).min(1),
  knownHomeScopedSkillNames: z.array(z.string().min(1)).min(1),
  nonScopedCitationNames: z.array(
    z.object({ name: z.string().min(1), reason: z.string().min(1) }),
  ),
  skippedLargeSkills: z.array(skippedLargeSkillSchema),
})

type ForeignWorkspacePolicy = z.infer<typeof foreignWorkspacePolicySchema>

type SkillReachabilityRow = {
  readonly skill: string
  readonly citations: ReadonlyArray<string>
  readonly homeSkillFile: string
  readonly reachablePath: string | null
  readonly reachableRootKind: string | null
}

type SkillReachabilityVerdict =
  | {
      readonly kind: "skipped"
      readonly reason: string
    }
  | {
      readonly kind: "passed"
      readonly requiredSkills: ReadonlyArray<SkillReachabilityRow>
      readonly allowedRootsSearched: ReadonlyArray<string>
      readonly allowedSkillRootsSearched: ReadonlyArray<string>
    }
  | {
      readonly kind: "failed"
      readonly reason:
        | "unreachable-skills"
        | "invalid-opt-out"
        | "required-set-exceeds-cap"
        | "invalid-allowed-roots-override"
      readonly unreachable: ReadonlyArray<SkillReachabilityRow>
      readonly requiredSkills: ReadonlyArray<SkillReachabilityRow>
      readonly allowedRootsSearched: ReadonlyArray<string>
      readonly allowedSkillRootsSearched: ReadonlyArray<string>
      readonly message: string
    }

const REQUIRED_SKILL_SET_CAP = 60

type EvaluateReachabilityOptions = {
  readonly policy: ForeignWorkspacePolicy
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly defaultWorkspaceRoot: string
  readonly defaultHomeDir: string
  readonly defaultTmpDir: string
  readonly readCommittedFile: (repoRelativePath: string) => string
  readonly fileExists?: (absPath: string) => boolean
}

function expandPolicyTemplate(
  template: string,
  vars: { readonly workspace: string; readonly home: string; readonly tmpDir: string },
): string {
  return normalize(
    template
      .replaceAll("${WORKSPACE}", vars.workspace)
      .replaceAll("${HOME}", vars.home)
      .replaceAll("${TMPDIR}", vars.tmpDir),
  )
}

const AFFIRMATIVE_LEAD =
  /(?:^|[^\w])(?:loads?|loading|loaded|invoke[ds]?|activates?|uses?|using|requires?|via|needs?|reads?)\s+(?:(?:the|a|an|every|each|all|those|these|its|their|named|through)\s+)*$/i
const AFFIRMATIVE_TRAIL = /^\s*(?:skills?|bundle|specialist|leaves?|verifier|walk-tree)\b/i

type SkillCitation = { citations: string[]; affirmative: boolean }

function extractReferencedSkillsFromGuidance(
  guidanceSources: ReadonlyArray<string>,
  readCommittedFile: (repoRelativePath: string) => string,
  skippedSkillNames: ReadonlySet<string>,
): ReadonlyMap<string, SkillCitation> {
  const bySkill = new Map<string, SkillCitation>()
  for (const sourcePath of guidanceSources) {
    const raw = readCommittedFile(sourcePath)
    const scrubbed = raw.replace(/Do not load[^.\n]*?here\./g, match => match.replace(/[^\n]/g, " "))
    const lines = scrubbed.split("\n")
    lines.forEach((line, index) => {
      for (const match of line.matchAll(/`(\/?)([a-z0-9][a-z0-9_-]*)`/g)) {
        const token = match[2]
        if (!token || skippedSkillNames.has(token)) continue
        const before = line.slice(0, match.index)
        const after = line.slice((match.index ?? 0) + match[0].length)
        const affirmative =
          match[1] === "/" || AFFIRMATIVE_LEAD.test(before) || AFFIRMATIVE_TRAIL.test(after)
        const existing = bySkill.get(token) ?? { citations: [], affirmative: false }
        const ref = `${sourcePath}:${index + 1}`
        if (!existing.citations.includes(ref)) {
          existing.citations.push(ref)
        }
        existing.affirmative = existing.affirmative || affirmative
        bySkill.set(token, existing)
      }
    })
  }
  return bySkill
}

function evaluateDelegatedSkillReachability(
  options: EvaluateReachabilityOptions,
): SkillReachabilityVerdict {
  const env = options.env ?? {}
  const optOutRaw = env[options.policy.envOverrides.optOutEnvVar]?.trim()
  if (optOutRaw !== undefined && optOutRaw.length > 0) {
    if (optOutRaw === "1" || optOutRaw.toLowerCase() === "true" || optOutRaw.toLowerCase() === "yes") {
      return {
        kind: "failed",
        reason: "invalid-opt-out",
        unreachable: [],
        requiredSkills: [],
        allowedRootsSearched: [],
        allowedSkillRootsSearched: [],
        message:
          `${options.policy.envOverrides.optOutEnvVar}=${JSON.stringify(optOutRaw)} is bare; ` +
          `opt-out must state an explicit human-readable reason (never silently pass).`,
      }
    }
    return {
      kind: "skipped",
      reason: `Skipped via ${options.policy.envOverrides.optOutEnvVar}: ${optOutRaw}`,
    }
  }

  const workspace = env[options.policy.envOverrides.workspaceEnvVar]?.trim() || options.defaultWorkspaceRoot
  const home = env[options.policy.envOverrides.homeEnvVar]?.trim() || options.defaultHomeDir
  const tmpDir = env[options.policy.envOverrides.tmpDirEnvVar]?.trim() || options.defaultTmpDir
  const vars = { workspace, home, tmpDir }

  const overrideRootsRaw = env[options.policy.envOverrides.allowedRootsOverrideEnvVar]?.trim()
  let resolvedAllowlist: unknown
  if (overrideRootsRaw && overrideRootsRaw.length > 0) {
    try {
      resolvedAllowlist = JSON.parse(overrideRootsRaw)
    } catch {
      return {
        kind: "failed",
        reason: "invalid-allowed-roots-override",
        unreachable: [],
        requiredSkills: [],
        allowedRootsSearched: [],
        allowedSkillRootsSearched: [],
        message:
          `${options.policy.envOverrides.allowedRootsOverrideEnvVar} is not valid JSON; ` +
          `refusing to evaluate reachability against an unparsed allowlist.`,
      }
    }
  } else {
    resolvedAllowlist = options.policy.witnessedAllowlist.map(entry => ({
      kind: entry.kind,
      skillRoot: entry.skillRoot,
      path: expandPolicyTemplate(entry.pathTemplate, vars),
    }))
  }

  const allowedEntriesResult = z
    .array(
      z.object({
        kind: z.string().min(1),
        skillRoot: z.boolean(),
        path: z.string().min(1),
      }),
    )
    .safeParse(resolvedAllowlist)
  if (!allowedEntriesResult.success) {
    return {
      kind: "failed",
      reason: "invalid-allowed-roots-override",
      unreachable: [],
      requiredSkills: [],
      allowedRootsSearched: [],
      allowedSkillRootsSearched: [],
      message:
        `${options.policy.envOverrides.allowedRootsOverrideEnvVar} failed allowed-root shape validation; ` +
        `expected an array of { kind, skillRoot, path } entries.`,
    }
  }
  const allowedEntries = allowedEntriesResult.data

  const allowedRootsSearched = allowedEntries.map(e => e.path)
  const allowedSkillEntries = allowedEntries.filter(e => e.skillRoot)
  const allowedSkillRootsSearched = allowedSkillEntries.map(e => e.path)

  const homeSkillsRoot = join(home, ".agents", "skills")
  const fileExists = options.fileExists ?? existsSync

  const indexedNames = new Set(options.policy.knownHomeScopedSkillNames)
  const nonScopedNames = new Set(options.policy.nonScopedCitationNames.map(s => s.name))
  const skippedNames = new Set(options.policy.skippedLargeSkills.map(s => s.name))
  const referenced = extractReferencedSkillsFromGuidance(
    options.policy.committedGuidanceSources,
    options.readCommittedFile,
    skippedNames,
  )

  const rows: SkillReachabilityRow[] = [...referenced.entries()]
    .filter(
      ([skill, citation]) =>
        indexedNames.has(skill) || (citation.affirmative && !nonScopedNames.has(skill)),
    )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([skill, citation]) => {
      const citations = citation.citations
      const homeSkillFile = join(homeSkillsRoot, skill, "SKILL.md")
      let reachablePath: string | null = null
      let reachableRootKind: string | null = null
      for (const rootEntry of allowedSkillEntries) {
        const candidate = join(rootEntry.path, skill, "SKILL.md")
        if (fileExists(candidate)) {
          reachablePath = candidate
          reachableRootKind = rootEntry.kind
          break
        }
      }
      return {
        skill,
        citations,
        homeSkillFile,
        reachablePath,
        reachableRootKind,
      }
    })

  if (rows.length > REQUIRED_SKILL_SET_CAP) {
    return {
      kind: "failed",
      reason: "required-set-exceeds-cap",
      unreachable: rows.filter(r => r.reachablePath === null),
      requiredSkills: rows,
      allowedRootsSearched,
      allowedSkillRootsSearched,
      message: `Computed required home-scoped skill set (${rows.length}) exceeds the ${REQUIRED_SKILL_SET_CAP}-skill vendoring cap: ${rows.map(r => r.skill).join(", ")}`,
    }
  }

  const unreachable = rows.filter(r => r.reachablePath === null)
  if (unreachable.length > 0) {
    const details = unreachable
      .map(
        row =>
          `  - ${row.skill}: denied at ${row.homeSkillFile} (required by HEAD ${row.citations.slice(0, 3).join(", ")})`,
      )
      .join("\n")
    return {
      kind: "failed",
      reason: "unreachable-skills",
      unreachable,
      requiredSkills: rows,
      allowedRootsSearched,
      allowedSkillRootsSearched,
      message:
        `Delegated Antigravity structured file tools cannot reach ${unreachable.length} of ${rows.length} required skill(s):\n` +
        `${details}\n` +
        `Allowed workspace roots searched: [${allowedRootsSearched.join(", ")}]\n` +
        `Allowed skill roots searched: [${allowedSkillRootsSearched.join(", ")}]`,
    }
  }

  return {
    kind: "passed",
    requiredSkills: rows,
    allowedRootsSearched,
    allowedSkillRootsSearched,
  }
}

const repoRoot = resolve(import.meta.dir, "..")
const policyRepoPath = ".agents/policies/foreign-workspace-paths.json"
const HAS_LOCAL_POLICY = existsSync(join(repoRoot, policyRepoPath))
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function loadCommittedPolicy(): ForeignWorkspacePolicy {
  const raw: unknown = JSON.parse(readGitHeadFile(policyRepoPath))
  return foreignWorkspacePolicySchema.parse(raw)
}

function readGitHeadFile(repoRelativePath: string): string {
  return execFileSync("git", ["show", `HEAD:${repoRelativePath}`], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  })
}

describe("MH-37 delegated skill reachability pure schema and fixture controls", () => {
  const inlinePolicy = (): ForeignWorkspacePolicy =>
    foreignWorkspacePolicySchema.parse({
      schemaVersion: 1,
      role: "external-rule-mirror",
      authority: "mirror-only-not-source-of-truth",
      description: "Inline portable schema fixture for public and dev checkouts.",
      harness: {
        id: "antigravity",
        providerId: "antigravity-native",
        bundleVersion: "1.4.3",
        acpBinary: {
          name: "agy_acp_server.par",
          sha256: "a".repeat(64),
        },
        companionBinary: {
          name: "localharness_external",
          sha256: "b".repeat(64),
          witnessStrings: [
            "Access to path %q is denied. It is outside the allowed workspace directories: %v",
          ],
        },
      },
      envOverrides: {
        homeEnvVar: "HIVEMIND_HOME",
        workspaceEnvVar: "HIVEMIND_WORKSPACE",
        tmpDirEnvVar: "TMPDIR",
        allowedRootsOverrideEnvVar: "HIVEMIND_ALLOWED_ROOTS",
        optOutEnvVar: "HIVEMIND_SKIP_SKILL_REACHABILITY_GUARD",
      },
      witnessedAllowlist: [
        {
          allowlistIndices: [1],
          pathTemplate: "${WORKSPACE}/.agents/skills",
          kind: "workspace-agents-skills",
          skillRoot: true,
          citation: "fixture-allowlist",
        },
      ],
      witnessedDeniedRoots: [
        {
          pathTemplate: "${HOME}/.agents/skills",
          structuredFileTools: "denied",
          shellTool: "denied",
          witnessedDenialMessage: "outside the allowed workspace directories",
          citation: "fixture-denied",
        },
      ],
      committedGuidanceSources: ["AGENTS.md"],
      knownHomeScopedSkillNames: ["atomic-git-commit", "wayfinder"],
      nonScopedCitationNames: [],
      skippedLargeSkills: [],
    })

  test("pure policy schema rejects malformed policy and empty-HOME control catches unreachable skill then passes once vendored", () => {
    expect(() => foreignWorkspacePolicySchema.parse({ schemaVersion: 2 })).toThrow()

    const policy = inlinePolicy()
    const sandbox = mkdtempSync(join(tmpdir(), "mh37-portable-"))
    tempDirs.push(sandbox)
    const emptyHome = join(sandbox, "empty-home")
    const workspace = join(sandbox, "workspace")
    mkdirSync(join(workspace, ".agents", "skills"), { recursive: true })
    const guidance = new Map<string, string>([
      ["AGENTS.md", "Load `wayfinder` for routing.\n"],
    ])

    const red = evaluateDelegatedSkillReachability({
      policy,
      defaultWorkspaceRoot: workspace,
      defaultHomeDir: emptyHome,
      defaultTmpDir: join(sandbox, "tmp"),
      readCommittedFile: path => guidance.get(path) ?? "",
    })
    expect(red.kind).toBe("failed")
    if (red.kind === "failed") {
      expect(red.reason).toBe("unreachable-skills")
      expect(red.unreachable.map(u => u.skill)).toEqual(["wayfinder"])
    }

    mkdirSync(join(workspace, ".agents", "skills", "wayfinder"), { recursive: true })
    writeFileSync(join(workspace, ".agents", "skills", "wayfinder", "SKILL.md"), "---\nname: wayfinder\n---\n")

    const green = evaluateDelegatedSkillReachability({
      policy,
      defaultWorkspaceRoot: workspace,
      defaultHomeDir: emptyHome,
      defaultTmpDir: join(sandbox, "tmp"),
      readCommittedFile: path => guidance.get(path) ?? "",
    })
    expect(green.kind).toBe("passed")
  }, { timeout: 15_000 })
})

describe.skipIf(!HAS_LOCAL_POLICY)("MH-37 delegated skill reachability guard (Gap A)", () => {
  test("policy file is an explicit external-rule mirror with complete 11-entry allowlist indices and binary/transcript citations", () => {
    const policy = loadCommittedPolicy()
    expect(policy.role).toBe("external-rule-mirror")
    expect(policy.authority).toBe("mirror-only-not-source-of-truth")
    expect(policy.harness.companionBinary.name).toBe("localharness_external")
    expect(policy.harness.companionBinary.sha256).toBe(
      "e7d236a0761ef904cee649e6f42e56861ca953457f8f62bcd0cdf649640d0ff5",
    )
    expect(policy.harness.companionBinary.witnessStrings).toContain(
      "Access to path %q is denied. It is outside the allowed workspace directories: %v",
    )
    expect(policy.harness.companionBinary.witnessStrings).toContain("denied by pre-tool hook")

    const coveredIndices = new Set<number>()
    for (const entry of policy.witnessedAllowlist) {
      expect(entry.citation).toContain("ses_ead1e4d2fffedglSPWcm1QJEz8")
      for (const idx of entry.allowlistIndices) coveredIndices.add(idx)
    }
    expect([...coveredIndices].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])

    const deniedTemplates = policy.witnessedDeniedRoots.map(d => d.pathTemplate)
    expect(deniedTemplates).toContain("${HOME}/.agents/skills")
    for (const denied of policy.witnessedDeniedRoots) {
      expect(denied.citation).toContain("E1")
      expect(denied.witnessedDenialMessage).toContain("outside the allowed workspace directories")
    }
  }, { timeout: 15_000 })

  test("negative and positive controls: fails naming every unreachable skill, denied path, and searched roots, then passes once vendored into project .agents/skills", () => {
    const policy = loadCommittedPolicy()
    const sandbox = mkdtempSync(join(tmpdir(), "mh37-reachability-"))
    tempDirs.push(sandbox)

    const fakeHome = join(sandbox, "home")
    const fakeWorkspace = join(sandbox, "workspace")
    mkdirSync(join(fakeWorkspace, ".agents", "skills"), { recursive: true })

    const fakeGuidance = new Map<string, string>([
      ["AGENTS.md", "Load `ultra-subagent` and `atomic-git-commit` before committing.\n"],
    ])

    const redVerdict = evaluateDelegatedSkillReachability({
      policy: {
        ...policy,
        committedGuidanceSources: ["AGENTS.md"],
      },
      defaultWorkspaceRoot: fakeWorkspace,
      defaultHomeDir: fakeHome,
      defaultTmpDir: join(sandbox, "tmp"),
      readCommittedFile: path => fakeGuidance.get(path) ?? "",
    })

    expect(redVerdict.kind).toBe("failed")
    if (redVerdict.kind !== "failed") throw new Error("Expected failed verdict")
    expect(redVerdict.reason).toBe("unreachable-skills")
    expect(redVerdict.unreachable.map(u => u.skill)).toEqual(["atomic-git-commit", "ultra-subagent"])
    expect(redVerdict.message).toContain(join(fakeHome, ".agents", "skills", "ultra-subagent", "SKILL.md"))
    expect(redVerdict.message).toContain(join(fakeHome, ".agents", "skills", "atomic-git-commit", "SKILL.md"))
    expect(redVerdict.message).toContain(join(fakeWorkspace, ".agents", "skills"))

    mkdirSync(join(fakeWorkspace, ".agents", "skills", "ultra-subagent"), { recursive: true })
    mkdirSync(join(fakeWorkspace, ".agents", "skills", "atomic-git-commit"), { recursive: true })
    writeFileSync(
      join(fakeWorkspace, ".agents", "skills", "ultra-subagent", "SKILL.md"),
      "---\nname: ultra-subagent\n---\n",
    )
    writeFileSync(
      join(fakeWorkspace, ".agents", "skills", "atomic-git-commit", "SKILL.md"),
      "---\nname: atomic-git-commit\n---\n",
    )

    const greenVerdict = evaluateDelegatedSkillReachability({
      policy: {
        ...policy,
        committedGuidanceSources: ["AGENTS.md"],
      },
      defaultWorkspaceRoot: fakeWorkspace,
      defaultHomeDir: fakeHome,
      defaultTmpDir: join(sandbox, "tmp"),
      readCommittedFile: path => fakeGuidance.get(path) ?? "",
    })

    expect(greenVerdict.kind).toBe("passed")
    if (greenVerdict.kind !== "passed") throw new Error("Expected passed verdict")
    expect(greenVerdict.requiredSkills.map(r => r.skill)).toEqual(["atomic-git-commit", "ultra-subagent"])
    expect(greenVerdict.requiredSkills.every(r => r.reachableRootKind === "workspace-agents-skills")).toBe(true)
  }, { timeout: 15_000 })

  test("env-var overrides and explicit opt-out: bare opt-out fails closed; descriptive opt-out returns skipped with reason", () => {
    const policy = loadCommittedPolicy()
    const bareOptOut = evaluateDelegatedSkillReachability({
      policy,
      env: { [policy.envOverrides.optOutEnvVar]: "true" },
      defaultWorkspaceRoot: repoRoot,
      defaultHomeDir: "/nonexistent-home",
      defaultTmpDir: "/tmp",
      readCommittedFile: () => "",
    })
    expect(bareOptOut.kind).toBe("failed")
    if (bareOptOut.kind === "failed") {
      expect(bareOptOut.reason).toBe("invalid-opt-out")
      expect(bareOptOut.message).toContain("explicit human-readable reason")
    }

    const descriptiveOptOut = evaluateDelegatedSkillReachability({
      policy,
      env: { [policy.envOverrides.optOutEnvVar]: "CI container without host ~/.agents/skills" },
      defaultWorkspaceRoot: repoRoot,
      defaultHomeDir: "/nonexistent-home",
      defaultTmpDir: "/tmp",
      readCommittedFile: () => "",
    })
    expect(descriptiveOptOut).toEqual({
      kind: "skipped",
      reason: "Skipped via HIVEMIND_SKIP_SKILL_REACHABILITY_GUARD: CI container without host ~/.agents/skills",
    })

    const malformedOverride = evaluateDelegatedSkillReachability({
      policy,
      env: { [policy.envOverrides.allowedRootsOverrideEnvVar]: "{" },
      defaultWorkspaceRoot: repoRoot,
      defaultHomeDir: "/nonexistent-home",
      defaultTmpDir: "/tmp",
      readCommittedFile: () => "",
    })
    expect(malformedOverride.kind).toBe("failed")
    if (malformedOverride.kind === "failed") {
      expect(malformedOverride.reason).toBe("invalid-allowed-roots-override")
      expect(malformedOverride.message).toContain(policy.envOverrides.allowedRootsOverrideEnvVar)
    }

    const wrongShapeOverride = evaluateDelegatedSkillReachability({
      policy,
      env: { [policy.envOverrides.allowedRootsOverrideEnvVar]: "{\"not\":\"an-array\"}" },
      defaultWorkspaceRoot: repoRoot,
      defaultHomeDir: "/nonexistent-home",
      defaultTmpDir: "/tmp",
      readCommittedFile: () => "",
    })
    expect(wrongShapeOverride.kind).toBe("failed")
    if (wrongShapeOverride.kind === "failed") {
      expect(wrongShapeOverride.reason).toBe("invalid-allowed-roots-override")
    }
  }, { timeout: 15_000 })

  test("integrity controls: HEAD-derived oracle (no home catalog read), bounded span scrub, unknown-name retention, HEAD-pinned policy read", () => {
    const policy = loadCommittedPolicy()
    const sandbox = mkdtempSync(join(tmpdir(), "mh37-integrity-"))
    tempDirs.push(sandbox)

    const fakeHome = join(sandbox, "home-does-not-exist")
    const fakeWorkspace = join(sandbox, "workspace")
    mkdirSync(join(fakeWorkspace, ".agents", "skills"), { recursive: true })

    const scrubAndGrammarGuidance = new Map<string, string>([
      [
        "AGENTS.md",
        [
          "Do not load `ultra-subagent` until told to load it here.",
          "Load `atomic-git-commit` for commit hygiene.",
          "Do not load `wayfinder`.",
          "A later sentence mentions here.",
          "Load `fictional-new-skill` before delegating.",
          "Load `subagent` for the probe step.",
          "The `node_modules` cache and `subagent` tool stay ordinary tokens.",
        ].join("\n"),
      ],
    ])

    const verdict = evaluateDelegatedSkillReachability({
      policy: {
        ...policy,
        committedGuidanceSources: ["AGENTS.md"],
      },
      defaultWorkspaceRoot: fakeWorkspace,
      defaultHomeDir: fakeHome,
      defaultTmpDir: join(sandbox, "tmp"),
      readCommittedFile: path => scrubAndGrammarGuidance.get(path) ?? "",
    })

    expect(verdict.kind).toBe("failed")
    if (verdict.kind !== "failed") throw new Error("Expected failed verdict")
    const unreachableNames = verdict.unreachable.map(u => u.skill)
    const requiredNames = verdict.requiredSkills.map(r => r.skill)
    expect(requiredNames).toContain("atomic-git-commit")
    expect(requiredNames).toContain("wayfinder")
    expect(requiredNames).toContain("fictional-new-skill")
    expect(unreachableNames).toEqual(
      expect.arrayContaining(["atomic-git-commit", "fictional-new-skill", "wayfinder"]),
    )
    expect(requiredNames).not.toContain("ultra-subagent")
    expect(requiredNames).not.toContain("node_modules")
    expect(requiredNames).not.toContain("subagent")
    expect(verdict.message).toContain(
      join(fakeHome, ".agents", "skills", "fictional-new-skill", "SKILL.md"),
    )

    const policyFsPath = join(repoRoot, policyRepoPath)
    const worktreeRaw = readFileSync(policyFsPath, "utf8")
    const committedRaw = execFileSync("git", ["show", `HEAD:${policyRepoPath}`], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    })
    writeFileSync(policyFsPath, '{"schemaVersion":999,"role":"tampered"}')
    try {
      const reloaded = loadCommittedPolicy()
      expect(reloaded).toEqual(foreignWorkspacePolicySchema.parse(JSON.parse(committedRaw)))
    } finally {
      writeFileSync(policyFsPath, worktreeRaw)
    }
  }, { timeout: 15_000 })

  test("empty-HOME control: a cited indexed skill missing from the workspace names exactly that skill with its denied path, then goes green once vendored", () => {
    const policy = loadCommittedPolicy()
    const sandbox = mkdtempSync(join(tmpdir(), "mh37-empty-home-"))
    tempDirs.push(sandbox)

    const emptyHome = join(sandbox, "home-never-created")
    const emptyWorkspace = join(sandbox, "workspace")
    mkdirSync(join(emptyWorkspace, ".agents", "skills"), { recursive: true })

    const guidance = new Map<string, string>([
      ["AGENTS.md", "Load `wayfinder` for ticket routing.\n"],
    ])

    const evaluate = () =>
      evaluateDelegatedSkillReachability({
        policy: {
          ...policy,
          committedGuidanceSources: ["AGENTS.md"],
        },
        defaultWorkspaceRoot: emptyWorkspace,
        defaultHomeDir: emptyHome,
        defaultTmpDir: join(sandbox, "tmp"),
        readCommittedFile: path => guidance.get(path) ?? "",
      })

    const redVerdict = evaluate()
    expect(redVerdict.kind).toBe("failed")
    if (redVerdict.kind !== "failed") throw new Error("Expected failed verdict")
    expect(redVerdict.unreachable.map(u => u.skill)).toEqual(["wayfinder"])
    expect(redVerdict.requiredSkills.map(r => r.skill)).toEqual(["wayfinder"])
    expect(redVerdict.message).toContain(
      join(emptyHome, ".agents", "skills", "wayfinder", "SKILL.md"),
    )

    mkdirSync(join(emptyWorkspace, ".agents", "skills", "wayfinder"), { recursive: true })
    writeFileSync(
      join(emptyWorkspace, ".agents", "skills", "wayfinder", "SKILL.md"),
      "---\nname: wayfinder\n---\n",
    )

    const greenVerdict = evaluate()
    expect(greenVerdict.kind).toBe("passed")
  }, { timeout: 15_000 })

  test("every skill required by HEAD committed agent-facing guidance is reachable in an allowed workspace skill root — identical derived set under real and isolated empty HOME", () => {
    const policy = loadCommittedPolicy()

    const isolatedSandbox = mkdtempSync(join(tmpdir(), "mh37-isolated-env-"))
    tempDirs.push(isolatedSandbox)
    const isolatedVerdict = evaluateDelegatedSkillReachability({
      policy,
      env: {},
      defaultWorkspaceRoot: repoRoot,
      defaultHomeDir: join(isolatedSandbox, "empty-home"),
      defaultTmpDir: join(isolatedSandbox, "empty-tmp"),
      readCommittedFile: readGitHeadFile,
    })
    if (isolatedVerdict.kind === "failed") {
      throw new Error(`isolated-HOME evaluation failed: ${isolatedVerdict.message}`)
    }
    expect(isolatedVerdict.kind).toBe("passed")
    if (isolatedVerdict.kind !== "passed") throw new Error("Expected passed verdict")
    expect(isolatedVerdict.requiredSkills.map(r => r.skill)).toEqual(expect.arrayContaining([
      "atomic-git-commit", "domain-modeling", "principle-build-the-lever", "prototype",
    ]))
    expect(isolatedVerdict.requiredSkills.length).toBeLessThanOrEqual(REQUIRED_SKILL_SET_CAP)
    expect(isolatedVerdict.requiredSkills.every(r => r.reachablePath !== null)).toBe(true)

    const resolvedHome = resolveHome(resolveCrossOsEnv())
    const verdict = evaluateDelegatedSkillReachability({
      policy,
      env: process.env,
      defaultWorkspaceRoot: repoRoot,
      defaultHomeDir: resolvedHome,
      defaultTmpDir: tmpdir(),
      readCommittedFile: readGitHeadFile,
    })

    if (verdict.kind === "skipped") {
      console.warn(`[MH-37 SKIP] ${verdict.reason}`)
      expect(verdict.reason.length).toBeGreaterThan(10)
      return
    }

    if (verdict.kind === "failed") {
      throw new Error(verdict.message)
    }

    expect(verdict.kind).toBe("passed")
    if (verdict.kind !== "passed") throw new Error("Expected passed verdict")
    expect(verdict.requiredSkills.map(r => r.skill)).toEqual(
      isolatedVerdict.requiredSkills.map(r => r.skill),
    )
    expect(verdict.requiredSkills.length).toBeLessThanOrEqual(REQUIRED_SKILL_SET_CAP)
    expect(verdict.requiredSkills.every(r => r.reachablePath !== null)).toBe(true)
  }, { timeout: 15_000 })
})
