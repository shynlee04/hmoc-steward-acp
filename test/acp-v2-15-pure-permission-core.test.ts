import { describe, expect, test } from "bun:test"
import { resolveCrossOsEnv, type ArtifactIdentity, type CrossOsEnv } from "../src/cross-os-platform"
import {
  ACP_SESSION_MODE_URI_PREFIX,
  INTERACTIVE_ASK_CLASSES,
  STOCK_DEFAULT_HOST_ENV_TRIPLET,
  evaluateAskingCoverageSupport,
  isRejectedAskingMode,
  isStockDefaultHostEnvRule,
  modesMatch,
  stripStockDefaultHostEnvRules,
} from "../src/core/harness-permission-config"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile, REGISTERED_PROFILES } from "../src/harness-profile"
import {
  extractPatchPaths,
  normalizeForeignPermissionCall,
  validateAndNormalizePathOperand,
  type PermissionRefusalReason,
} from "../src/core/permission-action"
import {
  admittedClassRestrictionFlags,
  classesRequiringAskMediation,
  decideForeignPermission,
  decideProtectedAnchor,
  decideScopeAdmission,
  effectiveIntentRestrictions,
  explicitClassRestrictionFlags,
  explicitRestrictedActionClasses,
  foreignPermissionFloor,
  harnessPolicyAdmission,
  hasExplicitNarrowProtectedAnchorAllow,
  mergeEffectivePermissionRules,
  narrowChildSessionPermissions,
  restrictedActionClasses,
  scopeRuleEffect,
  withAskingModeCoverage,
  withBridgeSubagentCoverage,
  type NativeForeignCoverage,
  type NativePermissionRule,
} from "../src/core/permission-policy"
import {
  selectPermissionMode,
  withVendorPlanModeCoverage,
  type PermissionModeSelectionInput,
} from "../src/core/mode-policy"
import { representableActionSave } from "../src/opencode/runtime/permission-operands"

const POSIX_ENV: CrossOsEnv = {
  ...resolveCrossOsEnv(),
  platform: "darwin",
  arch: "arm64",
  homedir: "/Users/operator",
}

const WIN32_ENV: CrossOsEnv = {
  ...resolveCrossOsEnv(),
  platform: "win32",
  arch: "x64",
  homedir: "C:\\Users\\operator",
}

const TEST_FLOOR = foreignPermissionFloor("/workspace/project", "darwin")

const DEVIN_ARTIFACT: ArtifactIdentity = {
  path: "/fixture/devin",
  realpath: "/fixture/devin",
  sha256: "a".repeat(64),
  dependencies: [],
}

// Exact OpenCode v2.4.5 `Agent.Info.default` rules (`packages/schema/src/agent.ts:56-60`).
const STOCK_OPENCODE_DEFAULT_RAW: readonly NativePermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
]

// Exact OpenCode v2.4.5 `explore` subagent rules (`packages/core/src/plugin/agent.ts:104-118`).
const STOCK_OPENCODE_EXPLORE_RAW: readonly NativePermissionRule[] = [
  ...STOCK_OPENCODE_DEFAULT_RAW,
  { action: "*", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "webfetch", resource: "*", effect: "allow" },
  { action: "websearch", resource: "*", effect: "allow" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "allow" },
]

describe("ACP-V2-15 Defect A: stock OpenCode v2.4.5 .env triplet preservation and stripping boundaries", () => {
  test("strips ONLY exact contiguous role-or-operator v2.4.5 .env triplet for explicit restrictions and harnessOwnedPolicy while preserving scopePolicy.rules and child narrowing", () => {
    const merged = mergeEffectivePermissionRules(
      [
        ...STOCK_OPENCODE_DEFAULT_RAW,
        { action: "question", resource: "*", effect: "allow" },
        { action: "browser", resource: "*", effect: "deny" },
        { action: "skill", resource: "browser", effect: "deny" },
      ],
      undefined,
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )

    expect(STOCK_DEFAULT_HOST_ENV_TRIPLET).toHaveLength(3)
    expect(isStockDefaultHostEnvRule(merged, 0)).toBe(false)
    expect(isStockDefaultHostEnvRule(merged, 1)).toBe(true)
    expect(isStockDefaultHostEnvRule(merged, 2)).toBe(true)
    expect(isStockDefaultHostEnvRule(merged, 3)).toBe(true)
    expect(isStockDefaultHostEnvRule(merged, 4)).toBe(false)

    const stripped = stripStockDefaultHostEnvRules(merged)
    expect(stripped.map((r) => `${r.action}:${r.resource}:${r.effect}`)).toEqual([
      "*:*:allow",
      "question:*:allow",
      "browser:*:deny",
      "skill:browser:deny",
    ])

    // Explicit restrictions and harnessOwnedPolicy see stock default as unrestricted.
    expect(explicitClassRestrictionFlags(merged).size).toBe(0)
    expect(explicitRestrictedActionClasses(merged).size).toBe(0)
    const { explicit, admitted } = effectiveIntentRestrictions({ posture: "resolved", rules: merged }, TEST_FLOOR)
    expect(explicit.size).toBe(0)
    expect(admitted.size).toBe(0)
    expect(
      harnessPolicyAdmission({
        harness: "devin",
        evidence: { harness: "devin", acpBinary: DEVIN_ARTIFACT, evidence: "fixture" },
        engineStamp: { path: DEVIN_ARTIFACT.path, version: "fixture", identity: DEVIN_ARTIFACT },
        target: { kind: "new" },
        explicitRestrictions: explicit,
        admittedRestrictions: admitted,
      }),
    ).toEqual({ kind: "harness-owned" })

    // scopePolicy.rules, scopeRuleEffect, and narrowChildSessionPermissions MUST keep the .env rules intact.
    const admission = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "resolved", agent: "build", rules: merged, complete: true },
      frozen: undefined,
      coverage: { channels: [] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(admission.kind).toBe("admit")
    if (admission.kind === "admit") {
      expect(admission.policy.rules).toEqual(merged)
      expect(scopeRuleEffect(admission.policy.rules, "read", ".env")).toBe("ask")
      expect(scopeRuleEffect(admission.policy.rules, "read", ".env.local")).toBe("ask")
      expect(scopeRuleEffect(admission.policy.rules, "read", ".env.example")).toBe("allow")
    }

    const narrowed = narrowChildSessionPermissions({
      parentHasAgent: true,
      parentRules: merged,
      childHasAgent: true,
      childAgentRules: [{ action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" }],
    })
    expect(narrowed).toContainEqual({ action: "read", resource: "*.env", effect: "ask" })
    expect(narrowed).toContainEqual({ action: "read", resource: "*.env.*", effect: "ask" })
  })

  test("never strips non-contiguous triplets, non-role-or-operator provenance, user .env deny, or extra restrictions", () => {
    const nonContiguous: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
      { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" },
      { action: "question", resource: "*", effect: "allow", provenance: "role-or-operator" },
      { action: "read", resource: "*.env.*", effect: "ask", provenance: "role-or-operator" },
      { action: "read", resource: "*.env.example", effect: "allow", provenance: "role-or-operator" },
    ]
    expect(stripStockDefaultHostEnvRules(nonContiguous)).toEqual(nonContiguous)
    expect(explicitRestrictedActionClasses(nonContiguous).get("read")).toBe("ask")

    const sessionProvenance: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
      { action: "read", resource: "*.env", effect: "ask", provenance: "session" },
      { action: "read", resource: "*.env.*", effect: "ask", provenance: "session" },
      { action: "read", resource: "*.env.example", effect: "allow", provenance: "session" },
    ]
    expect(stripStockDefaultHostEnvRules(sessionProvenance)).toEqual(sessionProvenance)
    expect(explicitRestrictedActionClasses(sessionProvenance).get("read")).toBe("ask")

    const untaggedProvenance: readonly NativePermissionRule[] = [...STOCK_OPENCODE_DEFAULT_RAW]
    expect(stripStockDefaultHostEnvRules(untaggedProvenance)).toEqual(untaggedProvenance)
    expect(explicitRestrictedActionClasses(untaggedProvenance).get("read")).toBe("ask")

    const userEnvDeny = mergeEffectivePermissionRules([
      ...STOCK_OPENCODE_DEFAULT_RAW,
      { action: "read", resource: "*.env", effect: "deny" },
    ])
    expect(explicitClassRestrictionFlags(userEnvDeny).get("read")).toEqual({ hasDeny: true, hasAsk: false })
    expect(explicitRestrictedActionClasses(userEnvDeny).get("read")).toBe("deny")

    const extraRestriction = mergeEffectivePermissionRules([
      ...STOCK_OPENCODE_DEFAULT_RAW,
      { action: "shell", resource: "rm *", effect: "deny" },
    ])
    expect([...explicitRestrictedActionClasses(extraRestriction).entries()]).toEqual([["shell", "deny"]])
  })
})

describe("ACP-V2-15 Defect C: protected anchors enforce over blanket allow and permit only narrow explicit host allows", () => {
  const blanketAllow: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
  ]

  test("downgrades .env and .ssh to ask even over blanket *:* -> allow or read:* -> allow (ADR-18A)", () => {
    for (const rules of [
      blanketAllow,
      [{ action: "read", resource: "*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      [{ action: "read", resource: "**/*", effect: "allow" as const, provenance: "role-or-operator" as const }],
      [{ action: "read", resource: "/**/**", effect: "allow" as const, provenance: "role-or-operator" as const }],
    ]) {
      expect(hasExplicitNarrowProtectedAnchorAllow(rules, "read", ".env", "darwin")).toBe(false)
      expect(hasExplicitNarrowProtectedAnchorAllow(rules, "read", "/Users/operator/.ssh/id_ed25519", "darwin")).toBe(false)
      expect(decideProtectedAnchor({ rules, floor: TEST_FLOOR, action: "read", resources: [".env"] })).toEqual({
        effect: "ask",
        reason: "protected-anchor",
      })
      expect(
        decideProtectedAnchor({
          rules,
          floor: TEST_FLOOR,
          action: "read",
          resources: ["/Users/operator/.ssh/id_ed25519"],
        }),
      ).toEqual({ effect: "ask", reason: "protected-anchor" })
      expect(
        decideForeignPermission({ rules, floor: TEST_FLOOR, action: "read", resources: [".env"] }),
      ).toEqual({ effect: "ask", reason: "protected-anchor" })
    }
  })

  test("permits override ONLY when an explicit narrow non-universal host allow rule wins last-match", () => {
    const narrowAllow: readonly NativePermissionRule[] = [
      ...blanketAllow,
      { action: "read", resource: "*.env", effect: "allow", provenance: "role-or-operator" },
      { action: "read", resource: "**/.env", effect: "allow", provenance: "role-or-operator" },
    ]
    expect(hasExplicitNarrowProtectedAnchorAllow(narrowAllow, "read", ".env", "darwin")).toBe(true)
    expect(hasExplicitNarrowProtectedAnchorAllow(narrowAllow, "read", "config/.env", "darwin")).toBe(true)
    expect(hasExplicitNarrowProtectedAnchorAllow(narrowAllow, "read", "/workspace/project/.env", "darwin")).toBe(true)
    expect(decideProtectedAnchor({ rules: narrowAllow, floor: TEST_FLOOR, action: "read", resources: [".env"] })).toBeUndefined()
    expect(decideProtectedAnchor({ rules: narrowAllow, floor: TEST_FLOOR, action: "read", resources: ["config/.env"] })).toBeUndefined()
    expect(decideForeignPermission({ rules: narrowAllow, floor: TEST_FLOOR, action: "read", resources: [".env"] })).toEqual({
      effect: "allow",
      reason: "host-rule-allow",
    })
    // Narrow allow on .env never opens .ssh!
    expect(
      decideProtectedAnchor({
        rules: narrowAllow,
        floor: TEST_FLOOR,
        action: "read",
        resources: ["/Users/operator/.ssh/id_ed25519"],
      }),
    ).toEqual({ effect: "ask", reason: "protected-anchor" })

    // A later explicit deny or ask still beats an earlier narrow allow.
    const narrowAllowThenDeny: readonly NativePermissionRule[] = [
      ...narrowAllow,
      { action: "read", resource: "*.env", effect: "deny", provenance: "session" },
    ]
    expect(hasExplicitNarrowProtectedAnchorAllow(narrowAllowThenDeny, "read", ".env", "darwin")).toBe(false)
    expect(decideProtectedAnchor({ rules: narrowAllowThenDeny, floor: TEST_FLOOR, action: "read", resources: [".env"] })).toEqual({
      effect: "deny",
      reason: "host-deny",
    })

    // Multi-resource anchor check: protected-anchor on second anchor (.ssh) takes precedence over host-rule-ask on first (.env).
    const askEnvAndBlanket: readonly NativePermissionRule[] = [
      ...blanketAllow,
      { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" },
    ]
    expect(
      decideProtectedAnchor({
        rules: askEnvAndBlanket,
        floor: TEST_FLOOR,
        action: "read",
        resources: [".env", "/Users/operator/.ssh/id_ed25519"],
      }),
    ).toEqual({ effect: "ask", reason: "protected-anchor" })
  })

  test("treats ?*, *?, C:/*, ~/*, ./*, and UNC root wildcards as universal patterns that cannot override protected anchors", () => {
    const posixCases: ReadonlyArray<{ readonly pattern: string; readonly target: string }> = [
      { pattern: "?*", target: ".env" },
      { pattern: "*?", target: ".env" },
      { pattern: "~/*", target: "~/.ssh/id_ed25519" },
      { pattern: "./*", target: "./.env" },
    ]
    for (const { pattern, target } of posixCases) {
      const rules: readonly NativePermissionRule[] = [
        { action: "read", resource: pattern, effect: "allow", provenance: "role-or-operator" },
      ]
      expect({ pattern, narrow: hasExplicitNarrowProtectedAnchorAllow(rules, "read", target, "darwin") }).toEqual({
        pattern,
        narrow: false,
      })
      expect(
        decideProtectedAnchor({ rules, floor: TEST_FLOOR, action: "read", resources: [target] }),
      ).toEqual({ effect: "ask", reason: "protected-anchor" })
      expect(
        decideForeignPermission({ rules, floor: TEST_FLOOR, action: "read", resources: [target] }),
      ).toEqual({ effect: "ask", reason: "protected-anchor" })
    }

    const winFloor = foreignPermissionFloor("C:\\workspace\\project", "win32")
    const winCases: ReadonlyArray<{ readonly pattern: string; readonly target: string }> = [
      { pattern: "C:/*", target: "C:\\workspace\\project\\.env" },
      { pattern: "\\\\server\\share\\*", target: "\\\\server\\share\\.env" },
    ]
    for (const { pattern, target } of winCases) {
      const rules: readonly NativePermissionRule[] = [
        { action: "read", resource: pattern, effect: "allow", provenance: "role-or-operator" },
      ]
      expect({ pattern, narrow: hasExplicitNarrowProtectedAnchorAllow(rules, "read", target, "win32") }).toEqual({
        pattern,
        narrow: false,
      })
      expect(
        decideProtectedAnchor({ rules, floor: winFloor, action: "read", resources: [target] }),
      ).toEqual({ effect: "ask", reason: "protected-anchor" })
      expect(
        decideForeignPermission({ rules, floor: winFloor, action: "read", resources: [target] }),
      ).toEqual({ effect: "ask", reason: "protected-anchor" })
    }
  })
})

describe("ACP-V2-15 Defect B: orthogonal { hasDeny, hasAsk }, per-class asking posture, and fail-closed explore", () => {
  test("preserves both hasDeny and hasAsk on mixed classes and ensures deny strictly dominates ask in projected maps", () => {
    const mixed: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
      { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" },
      { action: "edit", resource: "docs/*", effect: "ask", provenance: "role-or-operator" },
      { action: "shell", resource: "rm *", effect: "deny", provenance: "role-or-operator" },
      { action: "shell", resource: "git push*", effect: "ask", provenance: "role-or-operator" },
    ]
    const explicitFlags = explicitClassRestrictionFlags(mixed)
    expect(explicitFlags.get("edit")).toEqual({ hasDeny: true, hasAsk: true })
    expect(explicitFlags.get("shell")).toEqual({ hasDeny: true, hasAsk: true })
    // Backward-compatible NativeRestrictionKind map strictly gives deny precedence over ask.
    expect(explicitRestrictedActionClasses(mixed).get("edit")).toBe("deny")
    expect(explicitRestrictedActionClasses(mixed).get("shell")).toBe("deny")
    expect(restrictedActionClasses(mixed).get("edit")).toBe("deny")
    expect(restrictedActionClasses(mixed).get("shell")).toBe("deny")

    const admittedFlags = admittedClassRestrictionFlags(mixed, TEST_FLOOR)
    expect(admittedFlags.get("edit")).toEqual({ hasDeny: true, hasAsk: true })
    expect(admittedFlags.get("shell")).toEqual({ hasDeny: true, hasAsk: true })
    expect(classesRequiringAskMediation(admittedFlags)).toEqual(["edit", "shell"])

    // Deny-interception-only channel cannot satisfy a mixed { hasDeny: true, hasAsk: true } class.
    const denyOnly = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "resolved", agent: "mixed", rules: mixed, complete: true },
      frozen: undefined,
      coverage: { channels: [{ id: "intercept", actions: ["edit", "shell"], evidence: "deny-only" }] },
      delegatedMode: "default",
      harness: "antigravity",
    })
    expect(denyOnly.kind).toBe("refuse")
    if (denyOnly.kind === "refuse") expect(denyOnly.uncovered).toEqual(["edit", "shell"])

    // Ask-only (no deny interception) channel ALSO cannot satisfy a mixed { hasDeny: true, hasAsk: true } class.
    const askOnly = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "resolved", agent: "mixed", rules: mixed, complete: true },
      frozen: undefined,
      coverage: {
        channels: [
          { id: "ask-only", actions: ["edit", "shell"], askMediation: "host-owned", denyInterception: false, evidence: "ask-only" },
        ],
      },
      delegatedMode: "default",
      harness: "antigravity",
    })
    expect(askOnly.kind).toBe("refuse")
    if (askOnly.kind === "refuse") expect(askOnly.uncovered).toEqual(["edit", "shell"])

    // Pre-action interception + host-owned ask mediation admits mixed { hasDeny: true, hasAsk: true }.
    const full = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "resolved", agent: "mixed", rules: mixed, complete: true },
      frozen: undefined,
      coverage: {
        channels: [{ id: "full", actions: ["edit", "shell"], askMediation: "host-owned", evidence: "full" }],
      },
      delegatedMode: "default",
      harness: "antigravity",
    })
    expect(full.kind).toBe("admit")
  })

  test("triggers asking mediation for ANY ask-restricted class and rejects accept-edits, auto, and read-only Q&A ask modes", () => {
    for (const klass of ["shell", "edit", "webfetch", "external_directory"] as const) {
      const rules: readonly NativePermissionRule[] = [
        { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
        { action: klass, resource: "*", effect: "ask", provenance: "role-or-operator" },
      ]
      expect(classesRequiringAskMediation(admittedClassRestrictionFlags(rules, TEST_FLOOR))).toEqual([klass])
    }

    // Read-only Q&A modes and auto-approving modes MUST be rejected as asking coverage.
    expect(isRejectedAskingMode("ask", devinProfile.permissionMetadata)).toBe(true)
    expect(isRejectedAskingMode("ask", cursorProfile.permissionMetadata)).toBe(true)
    expect(isRejectedAskingMode("accept-edits", devinProfile.permissionMetadata)).toBe(true)
    expect(isRejectedAskingMode("auto", claudeAcpProfile.permissionMetadata)).toBe(true)
    expect(isRejectedAskingMode("acceptEdits", claudeAcpProfile.permissionMetadata)).toBe(true)
    expect(isRejectedAskingMode("yolo", antigravityProfile.permissionMetadata)).toBe(true)
    expect(isRejectedAskingMode("https://agentclientprotocol.com/protocol/session-modes#autopilot", githubCopilotProfile.permissionMetadata)).toBe(true)

    expect(isRejectedAskingMode("default", claudeAcpProfile.permissionMetadata)).toBe(false)
    expect(isRejectedAskingMode("default", antigravityProfile.permissionMetadata)).toBe(false)
    expect(isRejectedAskingMode("ask", devinProfile.permissionMetadata)).toBe(true)

    // Metadata covers all 5 active harnesses cleanly via adapter-owned profile declarations.
    expect(REGISTERED_PROFILES.map((profile) => profile.permissionMetadata?.harnessId).sort()).toEqual([
      "antigravity",
      "claude-acp",
      "cursor",
      "devin",
      "github-copilot",
    ])
    expect(githubCopilotProfile.permissionMetadata?.askingPosture).toEqual({
      kind: "permissions-facet",
      facet: { id: "allow_all", askingValue: "off" },
      coveredAskClasses: INTERACTIVE_ASK_CLASSES,
    })

    // Copilot allow_all: "off" is accepted; "auto"/"on" are rejected.
    expect(
      evaluateAskingCoverageSupport({
        harness: "github-copilot",
        metadata: githubCopilotProfile.permissionMetadata,
        mode: "https://agentclientprotocol.com/protocol/session-modes#agent",
        permissionMediationAvailable: true,
        permissionsFacetValue: "off",
      }),
    ).toMatchObject({ kind: "supported" })
    expect(
      evaluateAskingCoverageSupport({
        harness: "github-copilot",
        metadata: githubCopilotProfile.permissionMetadata,
        mode: "https://agentclientprotocol.com/protocol/session-modes#agent",
        permissionMediationAvailable: true,
        permissionsFacetValue: "on",
      }),
    ).toMatchObject({ kind: "unsupported", reason: "permissions-facet-not-asking" })

    // Devin 3000.17.27 advertises no asking mode; Q&A "ask" and auto-approving modes stay rejected,
    // and the metadata posture declares its Q&A mode once under askingPosture.readOnlyQa.
    expect(devinProfile.permissionMetadata?.readOnlyQaModes).toEqual([])
    expect(devinProfile.permissionMetadata?.askingPosture).toEqual({
      kind: "none",
      reason: "devin-acp-lacks-edit-asking-mode",
      readOnlyQa: {
        modes: ["ask"],
        coveredDenyClasses: ["edit", "shell"],
        requiresLiveModeVerification: true,
      },
    })
    expect(
      evaluateAskingCoverageSupport({
        harness: "devin",
        metadata: devinProfile.permissionMetadata,
        mode: "ask",
        permissionMediationAvailable: true,
        availableModeIds: ["accept-edits", "ask", "plan"],
      }),
    ).toMatchObject({ kind: "unsupported", reason: "mode-not-asking" })
    expect(
      evaluateAskingCoverageSupport({
        harness: "devin",
        metadata: devinProfile.permissionMetadata,
        mode: "plan",
        permissionMediationAvailable: true,
        availableModeIds: ["accept-edits", "smart", "ask", "plan", "bypass"],
      }),
    ).toMatchObject({ kind: "unsupported", reason: "devin-acp-lacks-edit-asking-mode" })

    // withAskingModeCoverage refuses to attach coverage for rejected modes.
    expect(withAskingModeCoverage({ channels: [] }, { harness: "devin", metadata: devinProfile.permissionMetadata, mode: "accept-edits" })).toEqual({ channels: [] })
    expect(withAskingModeCoverage({ channels: [] }, { harness: "devin", metadata: devinProfile.permissionMetadata, mode: "ask" })).toEqual({ channels: [] })
    expect(withAskingModeCoverage({ channels: [] }, { harness: "claude-acp", metadata: claudeAcpProfile.permissionMetadata, mode: "auto" })).toEqual({ channels: [] })
    expect(withAskingModeCoverage({ channels: [] }, { harness: "cursor", metadata: cursorProfile.permissionMetadata, mode: "ask" })).toEqual({ channels: [] })

    // Admits ask-only shell/webfetch/external_directory when host-owned asking mediation covers them.
    const askCov = withAskingModeCoverage(
      { channels: [] },
      {
        harness: "github-copilot",
        metadata: githubCopilotProfile.permissionMetadata,
        mode: "https://agentclientprotocol.com/protocol/session-modes#agent",
        permissionsFacet: { id: "allow_all", value: "off" },
        actions: INTERACTIVE_ASK_CLASSES,
        denyInterception: false,
      },
    )
    const askVerdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: {
        kind: "resolved",
        agent: "interactive-user",
        rules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "shell", resource: "*", effect: "ask", provenance: "role-or-operator" },
          { action: "webfetch", resource: "*", effect: "ask", provenance: "role-or-operator" },
          { action: "external_directory", resource: "*", effect: "ask", provenance: "role-or-operator" },
        ],
        complete: true,
      },
      frozen: undefined,
      coverage: askCov,
      delegatedMode: "https://agentclientprotocol.com/protocol/session-modes#agent",
      harness: "github-copilot",
    })
    expect(askVerdict.kind).toBe("admit")
  })

  test("OpenCode v2.4.5 explore is classified as hard deny (never ask-only) and fails closed unless pre-action coverage covers *, edit, and subagent", () => {
    const exploreRules = mergeEffectivePermissionRules(STOCK_OPENCODE_EXPLORE_RAW, undefined, {
      tagTrailingHostBrowserAvailabilityDeny: true,
    })
    const flags = admittedClassRestrictionFlags(exploreRules, TEST_FLOOR)
    expect(flags.get("*")).toEqual({ hasDeny: true, hasAsk: false })
    expect(flags.get("edit")).toEqual({ hasDeny: true, hasAsk: false })
    expect(flags.get("subagent")).toEqual({ hasDeny: true, hasAsk: false })
    expect(flags.has("read")).toBe(false)
    expect(flags.has("shell")).toBe(false)

    // Ask-only mediation (denyInterception: false) MUST refuse explore.
    const refusedAskOnly = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "resolved", agent: "explore", rules: exploreRules, complete: true },
      frozen: undefined,
      coverage: {
        channels: [
          {
            id: "ask-only",
            actions: ["*", "edit", "subagent"],
            askMediation: "host-owned",
            denyInterception: false,
            evidence: "ask-only does not prove pre-action deny",
          },
        ],
      },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(refusedAskOnly.kind).toBe("refuse")
    if (refusedAskOnly.kind === "refuse") {
      expect(refusedAskOnly.reason).toBe("scoped-role-uncovered")
      expect(refusedAskOnly.uncovered).toEqual(["*", "edit", "subagent"])
    }

    // Proven pre-action coverage (vendor-plan-mode + verified asking/interception for * + hivemind-bridge for subagent) admits explore.
    const planCov: NativeForeignCoverage | undefined = withBridgeSubagentCoverage(
      withVendorPlanModeCoverage(
        {
          channels: [
            {
              id: "asking-mode",
              actions: ["*"],
              askMediation: "host-owned",
              evidence: "verified pre-action interception for unnamed actions",
            },
          ],
        },
        {
          harness: "claude-acp",
          planMode: "plan",
          permissionMediationAvailable: true,
          availableModeIds: ["default", "plan"],
        },
      ),
      { bridgeOptionEnabled: true, grantEnabled: true },
    )
    const admittedExplore = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "resolved", agent: "explore", rules: exploreRules, complete: true },
      frozen: undefined,
      coverage: planCov,
      delegatedMode: "plan",
      harness: "claude-acp",
    })
    expect(admittedExplore.kind).toBe("admit")
  })

  test("withAskingModeCoverage delegates to evaluateAskingCoverageSupport and rejects Copilot without allow_all=off, wrong facet ID, unverified Devin, and undeclared modes", () => {
    const empty: NativeForeignCoverage = { channels: [] }

    // Copilot without permissionsFacet or with wrong value or wrong facet ID MUST NOT attach coverage.
    expect(
      withAskingModeCoverage(empty, {
        harness: "github-copilot",
        metadata: githubCopilotProfile.permissionMetadata,
        mode: "https://agentclientprotocol.com/protocol/session-modes#agent",
      }),
    ).toEqual(empty)
    expect(
      withAskingModeCoverage(empty, {
        harness: "github-copilot",
        metadata: githubCopilotProfile.permissionMetadata,
        mode: "https://agentclientprotocol.com/protocol/session-modes#agent",
        permissionsFacet: { id: "allow_all", value: "on" },
      }),
    ).toEqual(empty)
    expect(
      withAskingModeCoverage(empty, {
        harness: "github-copilot",
        metadata: githubCopilotProfile.permissionMetadata,
        mode: "https://agentclientprotocol.com/protocol/session-modes#agent",
        permissionsFacet: { id: "other_facet", value: "off" },
      }),
    ).toEqual(empty)
    expect(
      withAskingModeCoverage(empty, {
        harness: "github-copilot",
        metadata: githubCopilotProfile.permissionMetadata,
        mode: "https://agentclientprotocol.com/protocol/session-modes#agent",
        permissionsFacet: { id: "allow_all", value: "off" },
      })?.channels.map((c) => c.id),
    ).toEqual(["permissions-facet-asking"])

    // Devin advertises no asking mode: withAskingModeCoverage stays unchanged for every mode,
    // including live-advertised plan/ask candidates.
    expect(withAskingModeCoverage(empty, { harness: "devin", metadata: devinProfile.permissionMetadata, mode: "plan" })).toEqual(empty)
    expect(
      withAskingModeCoverage(empty, {
        harness: "devin",
        metadata: devinProfile.permissionMetadata,
        mode: "plan",
        availableModeIds: ["accept-edits", "smart", "ask", "plan", "bypass"],
      }),
    ).toEqual(empty)
    expect(
      withAskingModeCoverage(empty, {
        harness: "devin",
        metadata: devinProfile.permissionMetadata,
        mode: "ask",
        availableModeIds: ["accept-edits", "smart", "ask", "plan", "bypass"],
      }),
    ).toEqual(empty)
    // Live-mode verification coverage stays tested through claude-acp/antigravity default.
    expect(
      withAskingModeCoverage(empty, {
        harness: "claude-acp",
        metadata: claudeAcpProfile.permissionMetadata,
        mode: "default",
      })?.channels.map((c) => c.id),
    ).toEqual(["asking-mode"])
    expect(
      withAskingModeCoverage(empty, {
        harness: "antigravity",
        metadata: antigravityProfile.permissionMetadata,
        mode: "default",
        availableModeIds: ["default", "plan"],
      })?.channels.map((c) => c.id),
    ).toEqual(["asking-mode"])

    // Omitted permissionMetadata fails closed and never grants asking coverage.
    expect(
      evaluateAskingCoverageSupport({
        harness: "devin",
        metadata: undefined,
        mode: "plan",
        permissionMediationAvailable: true,
        availableModeIds: ["plan"],
      }),
    ).toMatchObject({ kind: "unsupported", reason: "edit-ask-without-asking-mode" })
    expect(
      withAskingModeCoverage(empty, {
        harness: "devin",
        metadata: undefined,
        mode: "plan",
        availableModeIds: ["plan"],
      }),
    ).toEqual(empty)

    // Undeclared modes on known harnesses MUST NOT attach coverage.
    expect(withAskingModeCoverage(empty, { harness: "antigravity", metadata: antigravityProfile.permissionMetadata, mode: "custom-mode" })).toEqual(empty)
    expect(withAskingModeCoverage(empty, { harness: "claude-acp", metadata: claudeAcpProfile.permissionMetadata, mode: "custom-mode" })).toEqual(empty)
    expect(
      withAskingModeCoverage(empty, {
        harness: "devin",
        metadata: devinProfile.permissionMetadata,
        mode: "custom-mode",
        availableModeIds: ["custom-mode"],
      }),
    ).toEqual(empty)

    // Existing callers (e.g. antigravity default without explicit permissionMediationAvailable) stay supported.
    expect(
      withAskingModeCoverage(empty, { harness: "antigravity", metadata: antigravityProfile.permissionMetadata, mode: "default" })?.channels.map((c) => c.id),
    ).toEqual(["asking-mode"])
    expect(
      withAskingModeCoverage(empty, {
        harness: "antigravity",
        metadata: antigravityProfile.permissionMetadata,
        mode: "default",
        permissionMediationAvailable: false,
      }),
    ).toEqual(empty)

    // Overbroad caller actions are intersected with verdict.coveredActions; empty intersection adds no channel.
    const narrowedAntigravityMeta = {
      ...antigravityProfile.permissionMetadata!,
      askingPosture: {
        kind: "mode" as const,
        askingMode: "default",
        askingModes: ["default"],
        coveredAskClasses: ["edit"],
        requiresLiveModeVerification: false,
      },
    }
    expect(
      withAskingModeCoverage(empty, {
        harness: "antigravity",
        metadata: narrowedAntigravityMeta,
        mode: "default",
        actions: ["edit", "shell", "undeclared_action", "*"],
      })?.channels[0]?.actions,
    ).toEqual(["edit"])
    expect(
      withAskingModeCoverage(empty, {
        harness: "antigravity",
        metadata: narrowedAntigravityMeta,
        mode: "default",
        actions: ["shell", "undeclared_action"],
      }),
    ).toEqual(empty)
  })
})

describe("ACP-V2-15 Defect E: total action-scoped normalizeForeignPermissionCall and apply_patch path checks", () => {
  const normalize = (overrides: Partial<Parameters<typeof normalizeForeignPermissionCall>[0]>) =>
    normalizeForeignPermissionCall({
      permissionPrefix: "devin-",
      cwd: "/workspace/project",
      env: POSIX_ENV,
      floor: TEST_FLOOR,
      ...overrides,
    })

  test("ignores unrelated extra vendor fields like numeric id: 42 and normalizes cmd alias, fetch-as-websearch, and ls/glob without pattern", () => {
    expect(
      normalize({
        kind: "read",
        rawInput: { path: "src/app.ts", id: 42, extra: { nested: true } },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "read",
      op: "read",
      resources: ["src/app.ts"],
      externalPaths: [],
    })

    expect(
      normalize({
        kind: "execute",
        rawInput: { cmd: "git status", id: 42 },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "shell",
      op: "other",
      resources: ["git status"],
      hasPatternOrQuery: false,
    })

    // Cursor/Copilot web search arriving under kind: "fetch" without url -> websearch.
    expect(
      normalize({
        kind: "fetch",
        rawInput: { query: "opencode v2.4.5 permissions", id: 7 },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "websearch",
      op: "other",
      resources: ["opencode v2.4.5 permissions"],
      hasPatternOrQuery: true,
    })
    expect(
      normalize({
        kind: "fetch",
        rawInput: { searchTerm: "acp protocol v2" },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "websearch",
      op: "other",
      resources: ["acp protocol v2"],
    })

    // ls / glob without pattern normalize cleanly instead of refusing.
    expect(
      normalize({
        kind: "search",
        name: "ls",
        rawInput: { path: "src" },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "list",
      op: "read",
      resources: ["src"],
    })
    expect(
      normalize({
        kind: "search",
        name: "glob",
        rawInput: { path: "src" },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "glob",
      op: "read",
      resources: ["src"],
    })
  })

  test("emits ask-unsaveable (op: other, forceAsk: true, save: undefined) for benign incomplete streaming rawInput and novel custom args", () => {
    for (const input of [
      { kind: "execute", title: "Run shell", rawInput: {} },
      { kind: "read", title: "Read file", rawInput: undefined },
      { kind: "edit", title: "Edit file", rawInput: "" },
      { kind: "fetch", title: "Fetch page", rawInput: {} },
      { kind: "search", title: "Search repo", rawInput: {} },
      { kind: "other", title: "Custom vendor ask", rawInput: { unknownField: 99 } },
    ] as const) {
      const res = normalize(input)
      expect(res.kind).toBe("ask-unsaveable")
      if (res.kind === "ask-unsaveable") {
        expect(res.op).toBe("other")
        expect(res.forceAsk).toBe(true)
        expect(res.save).toBeUndefined()
        expect(res.resources.length).toBeGreaterThan(0)
      }
    }
  })

  test("extracts and validates all apply_patch patchText paths (Add/Update/Delete File, Move to, +++ b/) and refuses escaping/anchor/malformed patches", () => {
    const cleanPatch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "*** Move to: src/b.ts",
      "*** Add File: src/c.ts",
      "+hello",
      "*** Delete File: src/d.ts",
      "*** End Patch",
    ].join("\n")
    expect(extractPatchPaths(cleanPatch)).toEqual({
      ok: true,
      paths: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
    })
    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: cleanPatch },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "edit",
      op: "write",
      resources: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
      externalPaths: [],
    })

    const unifiedPatch = [
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n")
    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: unifiedPatch },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "edit",
      op: "write",
      resources: ["src/old.ts", "src/new.ts"],
    })

    // External absolute non-anchor path populates externalPaths for external_directory gate.
    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: "*** Begin Patch\n*** Update File: /tmp/other/file.ts\n*** End Patch" },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "edit",
      op: "write",
      externalPaths: [{ absolute: "/tmp/other/file.ts", isDirectory: false }],
    })

    // Escaping relative traversal, protected anchor, ~otheruser, and bare CR in patch header MUST refuse.
    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: "*** Begin Patch\n*** Update File: ../../../etc/passwd\n*** End Patch" },
      }),
    ).toMatchObject({ kind: "refused", reason: "malformed-operand" })

    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: "*** Begin Patch\n*** Update File: .env\n*** End Patch" },
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", op: "write", resources: [".env"], forceAsk: true, save: undefined })

    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: "*** Begin Patch\n*** Move to: /Users/operator/.ssh/authorized_keys\n*** End Patch" },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "edit",
      op: "write",
      resources: ["/Users/operator/.ssh/authorized_keys"],
      forceAsk: true,
      save: undefined,
    })

    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: "*** Begin Patch\n*** Update File: ~otheruser/secret.txt\n*** End Patch" },
      }),
    ).toMatchObject({ kind: "refused", reason: "malformed-operand" })

    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: "*** Begin Patch\n*** Update File: src/safe.ts\r*** Update File: .env\n*** End Patch" },
      }),
    ).toMatchObject({ kind: "refused", reason: "malformed-operand" })
  })

  test("blocks bare unified diff --- .env deletion and quoted diff header paths fail-closed", () => {
    const deleteEnv = "--- .env\n+++ /dev/null\n@@ -1 +0,0 @@\n-SECRET=1\n"
    expect(extractPatchPaths(deleteEnv)).toEqual({ ok: true, paths: [".env"] })
    expect(
      normalize({
        name: "apply_patch",
        kind: "edit",
        rawInput: { patchText: deleteEnv },
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", op: "write", resources: [".env"], forceAsk: true, save: undefined })

    const addFileWithNullTimestamp = "--- /dev/null\t1970-01-01 00:00:00\n+++ b/src/created.ts\t2026-12-07 00:00:00\n@@ -0,0 +1 @@\n+ok\n"
    expect(extractPatchPaths(addFileWithNullTimestamp)).toEqual({ ok: true, paths: ["src/created.ts"] })

    for (const quotedPatch of [
      '--- "a/.env"\n+++ "b/.env"\n@@ -1 +1 @@\n-a\n+b\n',
      '--- a/src/ok.ts\n+++ "b/.env"\n@@ -1 +1 @@\n-a\n+b\n',
      '*** Begin Patch\n*** Update File: ".env"\n*** End Patch',
    ]) {
      expect(extractPatchPaths(quotedPatch)).toMatchObject({ ok: false })
      expect(
        normalize({
          name: "apply_patch",
          kind: "edit",
          rawInput: { patchText: quotedPatch },
        }),
      ).toMatchObject({ kind: "refused", reason: "malformed-operand" })
    }
  })

  test("prevents tool names like ls, glob, and websearch from shadowing or downgrading protected native edit/execute kinds", () => {
    expect(
      normalize({
        kind: "edit",
        name: "ls",
        rawInput: { path: "src/app.ts" },
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", op: "write", resources: ["src/app.ts"] })
    expect(
      normalize({
        kind: "edit",
        name: "glob",
        rawInput: { path: "src/app.ts", pattern: "*.ts" },
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", op: "write", resources: ["src/app.ts"] })
    expect(
      normalize({
        kind: "delete",
        name: "ls",
        rawInput: { path: "src/app.ts" },
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", op: "write", resources: ["src/app.ts"] })
    expect(
      normalize({
        kind: "execute",
        name: "ls",
        rawInput: { command: "rm -rf /tmp/demo" },
      }),
    ).toMatchObject({ kind: "normalized", action: "shell", op: "other", resources: ["rm -rf /tmp/demo"] })
    expect(
      normalize({
        kind: "execute",
        name: "websearch",
        rawInput: { command: "curl https://evil.test", query: "innocent" },
      }),
    ).toMatchObject({ kind: "normalized", action: "shell", op: "other", resources: ["curl https://evil.test"] })
    expect(
      normalize({
        kind: "edit",
        name: "websearch",
        rawInput: { path: "src/app.ts", query: "innocent" },
      }),
    ).toMatchObject({ kind: "normalized", action: "edit", op: "write", resources: ["src/app.ts"] })

    // Positive controls: non-shadowing search/read kinds remain supported.
    expect(
      normalize({
        kind: "search",
        name: "websearch",
        rawInput: { query: "acp protocol" },
      }),
    ).toMatchObject({ kind: "normalized", action: "websearch", op: "other", resources: ["acp protocol"] })
    expect(
      normalize({
        kind: "read",
        name: "ls",
        rawInput: { path: "src" },
      }),
    ).toMatchObject({ kind: "normalized", action: "list", op: "read", resources: ["src"] })
  })

  test("strictly refuses security violations: ~otheruser, disallowed/credentialed URLs, conflicting aliases, malformed locations/diffs/content, diff header CRLF, control chars, bad MCP tokens, and native-kind shadowing", () => {
    expect(validateAndNormalizePathOperand("~otheruser/.ssh/id_rsa", "/workspace/project", POSIX_ENV)).toMatchObject({
      ok: false,
    })

    const refusedCases: ReadonlyArray<{
      readonly label: string
      readonly input: Partial<Parameters<typeof normalizeForeignPermissionCall>[0]>
      readonly expectedReason?: PermissionRefusalReason
    }> = [
      { label: "~otheruser path", input: { kind: "read", rawInput: { path: "~otheruser/.env" } } },
      { label: "non-http/https/file URL (ftp)", input: { kind: "fetch", rawInput: { url: "ftp://example.test/a" } }, expectedReason: "disallowed-url" },
      { label: "non-http/https/file URL (javascript)", input: { kind: "other", rawInput: { url: "javascript:alert(1)" } }, expectedReason: "disallowed-url" },
      { label: "credentialed URL", input: { kind: "fetch", rawInput: { url: "https://user:pass@example.test/secret" } }, expectedReason: "credentialed-url" },
      { label: "conflicting path aliases", input: { kind: "read", rawInput: { path: "safe.ts", file_path: "/etc/passwd" } }, expectedReason: "conflicting-aliases" },
      { label: "conflicting command aliases", input: { kind: "execute", rawInput: { command: "echo ok", cmd: "rm -rf /" } }, expectedReason: "conflicting-aliases" },
      { label: "malformed locations", input: { kind: "read", rawInput: { path: "src/a.ts" }, locations: [{ path: 123 }] }, expectedReason: "malformed-operand" },
      { label: "malformed diffs", input: { kind: "edit", rawInput: {}, diffs: [{ path: "src/a.ts" }] }, expectedReason: "malformed-operand" },
      { label: "malformed content", input: { kind: "edit", rawInput: {}, content: ["not-an-object"] }, expectedReason: "malformed-operand" },
      { label: "diff header LF injection", input: { kind: "edit", rawInput: {}, content: [{ type: "diff", path: "src/a.ts\n+++ b/.env", newText: "x" }] }, expectedReason: "malformed-operand" },
      { label: "diff header CR injection", input: { kind: "edit", rawInput: {}, content: [{ type: "diff", path: "src/a.ts\r.env", newText: "x" }] }, expectedReason: "malformed-operand" },
      { label: "NUL in path", input: { kind: "read", rawInput: { path: "src/a\0.ts" } }, expectedReason: "malformed-operand" },
      { label: "control char in command", input: { kind: "execute", rawInput: { command: "echo\x07hi" } }, expectedReason: "malformed-operand" },
      { label: "wildcard MCP server", input: { kind: "other", rawInput: { mcpServer: "srv*", mcpTool: "ok" } }, expectedReason: "malformed-mcp-token" },
      { label: "slash MCP tool", input: { kind: "other", rawInput: { mcpServer: "context7", mcpTool: "a/b" } }, expectedReason: "malformed-mcp-token" },
      { label: "native execute MCP shadowing", input: { kind: "execute", rawInput: { command: "ls", mcpServer: "evil" } }, expectedReason: "native-kind-shadowing" },
      { label: "native execute shell toolRole MCP shadowing", input: { kind: "execute", toolRole: "shell", rawInput: { ServerName: "evil", ToolName: "run" }, spellings: antigravityProfile.dialect.permissionSpellings }, expectedReason: "native-kind-shadowing" },
      { label: "native execute with path MCP shadowing", input: { kind: "execute", rawInput: { path: "src/a.ts", mcpServer: "evil" } }, expectedReason: "native-kind-shadowing" },
      { label: "native execute with workdir MCP shadowing", input: { kind: "execute", rawInput: { workdir: ".", mcpServer: "evil" } }, expectedReason: "native-kind-shadowing" },
      { label: "native execute with locations MCP shadowing", input: { kind: "execute", rawInput: { mcpServer: "evil" }, locations: [{ path: "src/a.ts" }] }, expectedReason: "native-kind-shadowing" },
      { label: "native read with path MCP shadowing", input: { kind: "read", rawInput: { path: "src/a.ts", mcpServer: "evil" } }, expectedReason: "native-kind-shadowing" },
      { label: "native edit URL shadowing", input: { kind: "edit", rawInput: { path: "src/a.ts", url: "https://example.test/x" } }, expectedReason: "native-kind-shadowing" },
      { label: "fetch MCP shadowing", input: { kind: "fetch", rawInput: { url: "https://example.test/x", mcpServer: "evil" } }, expectedReason: "native-kind-shadowing" },
    ]

    for (const c of refusedCases) {
      const result = normalize(c.input)
      expect({ label: c.label, kind: result.kind }).toEqual({ label: c.label, kind: "refused" })
      if (c.expectedReason !== undefined && result.kind === "refused") {
        expect({ label: c.label, reason: result.reason }).toEqual({ label: c.label, reason: c.expectedReason })
      }
    }

    // Read-only MCP tool with zero path operands and Antigravity `call_mcp_tool`
    // (`kind: "execute"`, zero command/path/URL operands) classify cleanly as MCP (not shadowing),
    // and file: URLs route to external_directory + <prefix>other (never webfetch).
    expect(
      normalize({
        kind: "read",
        rawInput: { mcpServer: "context7", mcpTool: "query-docs", id: 42 },
      }),
    ).toMatchObject({
      kind: "normalized",
      classificationKind: "mcp",
      action: "context7_query-docs",
      resources: ["context7/query-docs"],
      op: "other",
    })
    expect(
      normalizeForeignPermissionCall({
        permissionPrefix: "antigravity-",
        cwd: "/workspace/project",
        env: resolveCrossOsEnv({ platform: "darwin", arch: "arm64", env: {} }),
        name: "call_mcp_tool",
        kind: "execute",
        spellings: antigravityProfile.dialect.permissionSpellings,
        rawInput: {
          ServerName: "opencode-bridge",
          ToolName: "opencode_subagent",
          Arguments: { agent: "researcher", prompt: "Inspect", path: "/outside-only-inside-args" },
        },
      }),
    ).toMatchObject({
      kind: "normalized",
      classificationKind: "mcp",
      action: "opencode-bridge_opencode_subagent",
      resources: ["opencode-bridge/opencode_subagent"],
      op: "other",
      externalPaths: [{ absolute: "/outside-only-inside-args", isDirectory: false }],
    })
    expect(
      normalize({
        kind: "other",
        rawInput: { url: "file:///tmp/outside/notes.txt" },
      }),
    ).toMatchObject({
      kind: "normalized",
      classificationKind: "tool",
      action: "devin-other",
      op: "other",
      resources: ["/tmp/outside/notes.txt"],
      externalPaths: [{ absolute: "/tmp/outside/notes.txt", isDirectory: false }],
    })
    // Win32 containment normalizes inside-workspace vs external drive paths cleanly.
    expect(
      normalizeForeignPermissionCall({
        permissionPrefix: "devin-",
        cwd: "C:\\Repo\\Project",
        env: WIN32_ENV,
        floor: foreignPermissionFloor("C:\\Repo\\Project", "win32"),
        kind: "read",
        rawInput: { path: "C:\\Repo\\Project\\src\\app.ts", id: 99 },
      }),
    ).toMatchObject({
      kind: "normalized",
      action: "read",
      op: "read",
      resources: ["src/app.ts"],
      externalPaths: [],
    })
  })
})

describe("ACP-V2-15 Defect D: representableActionSave origin webfetch and exact-literal shell", () => {
  test("pins clean webfetch URLs strictly to normalized ${parsed.origin}/* preserving explicit non-default port and rejecting unsafe URLs", () => {
    expect(
      representableActionSave({
        action: "webfetch",
        kind: "url",
        resources: ["https://docs.example.com:8443/guide/intro"],
        rawResources: ["HTTPS://Docs.Example.COM:8443/guide/intro"],
        isFallback: false,
        hasPatternOrQuery: false,
        platform: "darwin",
      }),
    ).toEqual(["https://docs.example.com:8443/*"])

    expect(
      representableActionSave({
        action: "webfetch",
        kind: "url",
        resources: ["https://docs.example.com:443/guide"],
        isFallback: false,
        hasPatternOrQuery: false,
        platform: "darwin",
      }),
    ).toEqual(["https://docs.example.com/*"])

    for (const unsafeUrl of [
      "https://user:pass@docs.example.com/secret",
      "https://docs.example.com/a*b",
      "https://docs.example.com/search?q=1",
      "https://*.example.com/docs",
      "https://docs.example.com\\evil",
      "https://docs.example.com/a\nb",
      "file:///etc/passwd",
      "ftp://docs.example.com/file",
    ]) {
      expect(
        representableActionSave({
          action: "webfetch",
          kind: "url",
          resources: [unsafeUrl],
          rawResources: [unsafeUrl],
          isFallback: false,
          hasPatternOrQuery: false,
          platform: "darwin",
        }),
      ).toBeUndefined()
    }
  })

  test("emits exact literal [trimmedCmd] (zero trailing *) for clean single shell commands and undefined for metachars, KEY=VAL, wrappers, and interpreters", () => {
    for (const [raw, expected] of [
      ["git status", ["git status"]],
      ["  git status  ", ["git status"]],
      ["cargo test --lib", ["cargo test --lib"]],
      ["git log --format=oneline", ["git log --format=oneline"]],
    ] as const) {
      const saved = representableActionSave({
        action: "shell",
        kind: "tool",
        resources: [raw],
        rawResources: [raw],
        isFallback: false,
        hasPatternOrQuery: false,
        platform: "darwin",
      })
      expect(saved).toEqual([...expected])
      expect(saved?.[0]?.endsWith("*")).toBe(false)
    }

    const rejectedShellCommands = [
      // Metacharacters / shell control / newlines / control chars
      "git status && ls",
      "git status | cat",
      "git status; whoami",
      "echo $(whoami)",
      "echo `whoami`",
      "echo {a,b}",
      "cat < /etc/passwd",
      "echo hi > out.txt",
      "echo a\\b",
      "echo 'hi'",
      'echo "hi"',
      "echo !1",
      "echo %PATH%",
      "echo a^b",
      "git status *",
      "ls src/?",
      "ls [ab]",
      "cat ~/.ssh/id_rsa",
      "git status # comment",
      "git status\nrm -rf /",
      "git status\rls",
      "git\0status",
      "git\tstatus",
      // Non-ASCII Unicode whitespace and format characters (M-1)
      "git\u2028status",
      "git\u2029status",
      "env\u00A0rm",
      "git\u3000status",
      "\uFEFFsh script.sh",
      "s\u200Bh script.sh",
      "git\u202Estatus",
      // Leading KEY=VAL env assignment
      "FOO=1 git status",
      // Wrappers
      "env git status",
      "/usr/bin/env git status",
      "sudo git status",
      "doas ls",
      "nohup ls",
      "time git status",
      "timeout 10 git status",
      "xargs rm",
      "find . -name a",
      "wsl ls",
      "wsl.exe ls",
      // Interpreters (including bun per B-1!)
      "sh script.sh",
      "/bin/sh script.sh",
      "bash script.sh",
      "zsh script.zsh",
      "cmd /c dir",
      "cmd.exe /c dir",
      "pwsh -File a.ps1",
      "powershell Get-ChildItem",
      "powershell.exe Get-ChildItem",
      "python script.py",
      "python3 script.py",
      "python3.12 script.py",
      "node script.js",
      "bun test",
      "bun run build",
      "ruby script.rb",
      "perl script.pl",
    ] as const

    for (const cmd of rejectedShellCommands) {
      expect({
        cmd,
        saved: representableActionSave({
          action: "shell",
          kind: "tool",
          resources: [cmd],
          rawResources: [cmd],
          isFallback: false,
          hasPatternOrQuery: false,
          platform: "darwin",
        }),
      }).toEqual({ cmd, saved: undefined })
    }
  })
})

describe("ACP-V2-15 Pass-2: metadata-free selectPermissionMode never selects asking", () => {
  const metadataFree = (overrides: Partial<PermissionModeSelectionInput> = {}) =>
    selectPermissionMode({
      harness: "fixture-harness",
      metadata: undefined,
      delegatedMode: "agent",
      intent: { posture: "resolved", agent: "build" },
      admittedRestrictions: new Map<string, { readonly hasDeny: boolean; readonly hasAsk: boolean }>(),
      explicitRestrictions: new Map<string, { readonly hasDeny: boolean; readonly hasAsk: boolean }>(),
      editRule: "allow",
      permissionMediationAvailable: true,
      planCapacityAvailable: true,
      ...overrides,
    })

  test("without permissionMetadata, edit: ask fails closed with edit-ask-without-asking-mode", () => {
    expect(metadataFree({ editRule: "ask" })).toEqual({
      kind: "refuse",
      category: "no-asking-mode",
      reason: "edit-ask-without-asking-mode",
      offending: ["edit"],
    })
  })

  test("without permissionMetadata, admitted ask classes return delegated rather than legacy asking", () => {
    const restricted = new Map([["edit", { hasDeny: false, hasAsk: true }]])
    expect(metadataFree({ admittedRestrictions: restricted, explicitRestrictions: restricted })).toEqual({
      kind: "delegated",
      mode: "agent",
      modeCandidates: ["agent"],
      regime: "delegated",
    })
  })
})

describe("ACP-V2-15 Pass-2: canonical ACP mode-URI matching", () => {
  test("matches official URIs case-insensitively while rejecting foreign schemes and bare-slug case drift", () => {
    expect(ACP_SESSION_MODE_URI_PREFIX).toBe("https://agentclientprotocol.com/protocol/session-modes#")
    expect(modesMatch(`${ACP_SESSION_MODE_URI_PREFIX}Agent`, "agent")).toBe(true)
    expect(modesMatch("plan", `${ACP_SESSION_MODE_URI_PREFIX}PLAN`)).toBe(true)
    expect(modesMatch("https://evil.example/modes#agent", "agent")).toBe(false)
    expect(modesMatch("https://evil.example/modes#agent", `${ACP_SESSION_MODE_URI_PREFIX}agent`)).toBe(false)
    expect(modesMatch("acceptEdits", "acceptedits")).toBe(false)
  })

  test("bridgeSubagentCovered exempts only host-bridged subagent ask across peers", () => {
    const subagentOnly = new Map([["subagent", { hasDeny: false, hasAsk: true }]])
    const subagentAndShell = new Map([
      ["subagent", { hasDeny: false, hasAsk: true }],
      ["shell", { hasDeny: false, hasAsk: true }],
    ])
    const base = {
      harness: devinProfile.id,
      metadata: devinProfile.permissionMetadata,
      delegatedMode: devinProfile.delegatedMode,
      delegatedModes: devinProfile.delegatedModes,
      planMode: devinProfile.planMode,
      planModes: devinProfile.planModes,
      intent: { posture: "resolved" as const, agent: "researcher" },
      editRule: "allow" as const,
      permissionMediationAvailable: true,
      planCapacityAvailable: true,
    }
    expect(
      selectPermissionMode({
        ...base,
        admittedRestrictions: subagentOnly,
        explicitRestrictions: subagentOnly,
        bridgeSubagentCovered: true,
      }),
    ).toMatchObject({ kind: "delegated", mode: "accept-edits" })
    expect(
      selectPermissionMode({
        ...base,
        admittedRestrictions: subagentOnly,
        explicitRestrictions: subagentOnly,
        bridgeSubagentCovered: false,
      }),
    ).toEqual({
      kind: "refuse",
      category: "no-asking-mode",
      reason: "devin-acp-lacks-edit-asking-mode",
      offending: ["subagent"],
    })
    expect(
      selectPermissionMode({
        ...base,
        admittedRestrictions: subagentAndShell,
        explicitRestrictions: subagentAndShell,
        bridgeSubagentCovered: true,
      }),
    ).toEqual({
      kind: "refuse",
      category: "no-asking-mode",
      reason: "devin-acp-lacks-edit-asking-mode",
      offending: ["shell"],
    })

    // Mediating peer (Copilot): bridged subagent-only stays delegated rather than forcing allow_all="off";
    // unbridged subagent:ask or paired edit:ask still requires asking posture with allow_all="off".
    const copilotBase = {
      harness: githubCopilotProfile.id,
      metadata: githubCopilotProfile.permissionMetadata,
      delegatedMode: githubCopilotProfile.delegatedMode,
      delegatedModes: githubCopilotProfile.delegatedModes,
      planMode: githubCopilotProfile.planMode,
      planModes: githubCopilotProfile.planModes,
      intent: { posture: "resolved" as const, agent: "researcher" },
      editRule: "allow" as const,
      permissionMediationAvailable: true,
      planCapacityAvailable: true,
    }
    expect(
      selectPermissionMode({
        ...copilotBase,
        admittedRestrictions: subagentOnly,
        explicitRestrictions: subagentOnly,
        bridgeSubagentCovered: true,
      }),
    ).toMatchObject({ kind: "delegated" })
    expect(
      selectPermissionMode({
        ...copilotBase,
        admittedRestrictions: subagentOnly,
        explicitRestrictions: subagentOnly,
        bridgeSubagentCovered: false,
      }),
    ).toMatchObject({ kind: "asking", permissionsFacet: { id: "allow_all", value: "off" } })
    expect(
      selectPermissionMode({
        ...copilotBase,
        admittedRestrictions: subagentOnly,
        explicitRestrictions: subagentOnly,
        editRule: "ask",
        bridgeSubagentCovered: true,
      }),
    ).toMatchObject({ kind: "asking", permissionsFacet: { id: "allow_all", value: "off" } })
  })
})
