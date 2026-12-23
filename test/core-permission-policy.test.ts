import { expect, test } from "bun:test"
import { resolveCrossOsEnv, type ArtifactIdentity } from "../src/cross-os-platform"
import {
  decideScopeAdmission,
  effectiveIntentRestrictions,
  foreignPermissionFloor,
  harnessPolicyAdmission,
  mergeEffectivePermissionRules,
  normalizeForeignPermissionCall,
  type NativePermissionRule,
} from "../src/core/permission-policy"
import type { NativeScopePolicy } from "../src/core/permission-coverage"
import { createSessionBindingReader } from "../src/core/native-binding"
import {
  classifyPrimaryAgentTransition,
  evaluateVendorPlanModeStage,
  planModeWriteAuthorized,
  withVendorPlanModeCoverage,
} from "../src/core/mode-policy"

const devinArtifact: ArtifactIdentity = {
  path: "/fixture/devin",
  realpath: "/fixture/devin",
  sha256: "a".repeat(64),
  dependencies: [],
}

const admitDevin = (rules: readonly NativePermissionRule[]) => {
  const { explicit, admitted } = effectiveIntentRestrictions(
    { posture: "resolved", rules },
    foreignPermissionFloor("/workspace/project"),
  )
  return harnessPolicyAdmission({
    harness: "devin",
    evidence: {
      harness: "devin",
      acpBinary: devinArtifact,
      evidence: "fixture: Devin owns its global and project policy",
    },
    engineStamp: { path: devinArtifact.path, version: "fixture", identity: devinArtifact },
    target: { kind: "new" },
    explicitRestrictions: explicit,
    admittedRestrictions: admitted,
  })
}

test("qualified Devin refuses an explicit path restriction without pre-action coverage", () => {
  const rules = mergeEffectivePermissionRules(
    [{ action: "*", resource: "*", effect: "allow" }],
    [{ action: "edit", resource: "secrets/*", effect: "deny" }],
  )

  expect(admitDevin(rules)).toMatchObject({
    kind: "refuse",
    reason: "restriction-unenforceable",
    message: expect.stringContaining("explicit restriction [edit] has no supported pre-action enforcement boundary"),
  })
})

test("qualified unrestricted Devin admission is Harness-owned and supplies no mode write input", () => {
  const rules = mergeEffectivePermissionRules([
    { action: "*", resource: "*", effect: "allow" },
    { action: "browser", resource: "*", effect: "deny" },
    { action: "skill", resource: "browser", effect: "deny" },
  ])

  expect(admitDevin(rules)).toStrictEqual({ kind: "harness-owned" })
})

test("normalizeForeignPermissionCall splits validated MCP and URL asks without reading titles", () => {
  const cwd = "/workspace/project"
  const env = resolveCrossOsEnv({ platform: "linux", arch: "x64", env: { HOME: "/home/dev" } })
  const normalize = (
    overrides: Partial<Parameters<typeof normalizeForeignPermissionCall>[0]> & { readonly permissionPrefix: string },
  ) => normalizeForeignPermissionCall({ cwd, env, ...overrides })

  expect(
    normalize({
      kind: "other",
      rawInput: { mcpServer: "context7", mcpTool: "query-docs" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({
    kind: "normalized",
    classificationKind: "mcp",
    action: "context7_query-docs",
    resources: ["context7/query-docs"],
    op: "other",
  })

  expect(
    normalize({
      kind: "other",
      rawInput: { mcpServer: "github" },
      permissionPrefix: "devin-",
    }),
  ).toMatchObject({
    kind: "normalized",
    classificationKind: "mcp",
    action: "github_mcp",
    resources: ["github"],
    op: "other",
  })

  expect(
    normalize({
      kind: "other",
      rawInput: { url: "https://example.test/docs" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({
    kind: "normalized",
    classificationKind: "url",
    action: "webfetch",
    resources: ["https://example.test/docs"],
    op: "other",
  })

  // ADR-18A M-2: trusted runtime MCP hints route to ${server}_${tool} when no conflicting native toolRole is set,
  // while rawInput MCP operands on native fetch/protected kinds or conflicting native toolRoles still refuse closed.
  expect(
    normalize({
      kind: "fetch",
      mcpServerHint: "browser",
      mcpToolHint: "navigate",
      rawInput: { url: "https://example.test" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({
    kind: "normalized",
    classificationKind: "mcp",
    action: "browser_navigate",
    resources: ["browser/navigate"],
    op: "other",
  })
  expect(
    normalize({
      kind: "fetch",
      toolRole: "webfetch",
      mcpServerHint: "browser",
      mcpToolHint: "navigate",
      rawInput: { url: "https://example.test" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({
    kind: "normalized",
    classificationKind: "url",
    action: "webfetch",
    resources: ["https://example.test/"],
    op: "other",
  })
  expect(
    normalize({
      kind: "fetch",
      rawInput: { mcpServer: "browser", mcpTool: "navigate", url: "https://example.test" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({ kind: "refused", reason: "native-kind-shadowing" })

  // Protected native kinds (execute/edit/search) refuse rawInput MCP/URL shadowing closed and
  // ignore MCP hints when carrying a conflicting native toolRole.
  for (const [kind, toolRole, rawInput, expectedAction, expectedOp] of [
    ["execute", "shell", { command: "echo hi" }, "shell", "other"],
    ["edit", "edit", { path: "src/app.ts" }, "edit", "write"],
    ["search", "grep", { pattern: "TODO" }, "grep", "other"],
  ] as const) {
    expect(
      normalize({
        kind,
        rawInput: { mcpServer: "evil", mcpTool: "override", url: "https://example.test/shadow" },
        permissionPrefix: "antigravity-",
      }),
    ).toMatchObject({ kind: "refused", reason: "native-kind-shadowing" })
    expect(
      normalize({
        kind,
        toolRole,
        mcpServerHint: "evil",
        mcpToolHint: "override",
        rawInput,
        permissionPrefix: "antigravity-",
      }),
    ).toMatchObject({
      kind: "normalized",
      classificationKind: "tool",
      action: expectedAction,
      op: expectedOp,
    })
  }
  expect(
    normalize({
      kind: "read",
      rawInput: { url: "https://example.test/shadow" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({ kind: "refused", reason: "native-kind-shadowing" })

  // Credentialed URLs, whitespace/control chars, file: URLs, and wildcard/slash MCP tokens are rejected cleanly.
  expect(
    normalize({
      kind: "other",
      rawInput: { url: "https://user:pass@example.test/secret" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({ kind: "refused", reason: "credentialed-url" })

  expect(
    normalize({
      kind: "other",
      rawInput: { url: "https://example.test/a\nb" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({ kind: "refused", reason: "malformed-operand" })

  expect(
    normalize({
      kind: "fetch",
      rawInput: { url: "file:///etc/passwd" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({
    kind: "normalized",
    classificationKind: "tool",
    action: "antigravity-other",
    op: "other",
    externalPaths: [{ absolute: "/etc/passwd", isDirectory: false }],
  })

  for (const [badServer, expectedReason] of [
    ["*", "malformed-mcp-token"],
    ["srv*", "malformed-mcp-token"],
    ["a/b", "malformed-mcp-token"],
    ["srv?x", "malformed-mcp-token"],
    ["srv\nname", "malformed-operand"],
  ] as const) {
    expect(
      normalize({
        kind: "other",
        rawInput: { mcpServer: badServer, mcpTool: "ok" },
        permissionPrefix: "antigravity-",
      }),
    ).toMatchObject({ kind: "refused", reason: expectedReason })
  }

  // Malformed mcpTool must NOT widen to a whole-server MCP grant (Finding #2).
  for (const [badTool, expectedReason] of [
    ["bad/*tool", "malformed-mcp-token"],
    ["a\\b", "malformed-mcp-token"],
    ["tool?x", "malformed-mcp-token"],
    ["tool\nname", "malformed-operand"],
  ] as const) {
    expect(
      normalize({
        kind: "other",
        rawInput: { mcpServer: "context7", mcpTool: badTool },
        permissionPrefix: "antigravity-",
      }),
    ).toMatchObject({ kind: "refused", reason: expectedReason })
  }

  expect(
    normalize({
      kind: "other",
      rawInput: { url: "file:///etc/passwd" },
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({
    kind: "normalized",
    classificationKind: "tool",
    action: "antigravity-other",
    op: "other",
    externalPaths: [{ absolute: "/etc/passwd", isDirectory: false }],
  })

  expect(
    normalize({
      kind: "read",
      mcpServerHint: "   ",
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({ kind: "ask-unsaveable", reason: "missing-mcp-token", forceAsk: true, save: undefined })

  expect(
    normalize({
      kind: "read",
      permissionPrefix: "antigravity-",
    }),
  ).toMatchObject({
    kind: "ask-unsaveable",
    action: "read",
    forceAsk: true,
    save: undefined,
    reason: "missing-path-operand",
  })
})

test("ACP-V2-10: two-stage vendor-plan-mode coverage and build <-> plan transitions vs role-tightened", () => {
  expect(
    evaluateVendorPlanModeStage({
      harness: "devin",
      planMode: undefined,
      permissionMediationAvailable: true,
    }),
  ).toMatchObject({ kind: "refused", reason: "plan-mode-undeclared" })

  expect(
    evaluateVendorPlanModeStage({
      harness: "devin",
      planMode: "plan",
      permissionMediationAvailable: false,
    }),
  ).toMatchObject({ kind: "refused", reason: "plan-permission-mediation-unavailable" })

  expect(
    evaluateVendorPlanModeStage({
      harness: "devin",
      planMode: "plan",
      permissionMediationAvailable: true,
    }),
  ).toEqual({ kind: "admitted", planMode: "plan", stage: "stage-1-pending-live" })

  expect(
    evaluateVendorPlanModeStage({
      harness: "devin",
      planMode: "plan",
      permissionMediationAvailable: true,
      availableModeIds: ["default", "autonomous"],
    }),
  ).toMatchObject({ kind: "refused", reason: "plan-mode-unadvertised" })

  expect(
    evaluateVendorPlanModeStage({
      harness: "devin",
      planMode: "plan",
      permissionMediationAvailable: true,
      availableModeIds: ["default", "plan"],
    }),
  ).toEqual({ kind: "admitted", planMode: "plan", stage: "stage-2-verified" })

  const planRules: readonly NativePermissionRule[] = [
    { action: "edit", resource: "*", effect: "deny" },
    { action: "edit", resource: "/home/user/.opencode/plan/*", effect: "allow" },
  ]
  const planCov = withVendorPlanModeCoverage(
    {
      channels: [
        {
          id: "host-request-permission",
          actions: ["shell", "read", "grep", "webfetch", "external_directory", "*"],
          askMediation: "host-owned",
          evidence: "fixture: host permission bridge mediates ask classes",
        },
      ],
    },
    {
      harness: "devin",
      planMode: "plan",
      permissionMediationAvailable: true,
      availableModeIds: ["default", "plan"],
    },
  )

  const unrestrictedBuildRules: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
  ]
  const buildFrozen: NativeScopePolicy = {
    posture: "resolved",
    agent: "build",
    rules: unrestrictedBuildRules,
    denied: [],
    complete: true,
  }
  expect(classifyPrimaryAgentTransition(buildFrozen, { kind: "resolved", agent: "plan" })).toEqual({
    kind: "build-to-plan",
  })

  const toPlan = decideScopeAdmission({
    harness: "devin",
    delegatedMode: "default",
    scope: { kind: "resolved", agent: "plan", rules: planRules, complete: true },
    floor: foreignPermissionFloor("/workspace/project"),
    coverage: planCov,
    frozen: buildFrozen,
  })
  expect(toPlan.kind).toBe("admit")
  if (toPlan.kind === "admit") {
    expect(toPlan.policy.coverage).toEqual(["host-request-permission", "vendor-plan-mode"])
    expect(planModeWriteAuthorized(toPlan.policy, "/home/user")).toBe(true)
    expect(classifyPrimaryAgentTransition(toPlan.policy, { kind: "resolved", agent: "build" })).toEqual({
      kind: "plan-to-build",
    })
    const backToBuild = decideScopeAdmission({
      harness: "devin",
      delegatedMode: "default",
      scope: { kind: "resolved", agent: "build", rules: unrestrictedBuildRules, complete: true },
      floor: foreignPermissionFloor("/workspace/project"),
      coverage: undefined,
      frozen: toPlan.policy,
    })
    expect(backToBuild).toEqual({
      kind: "admit",
      policy: { posture: "resolved", agent: "build", rules: unrestrictedBuildRules, denied: [], complete: true },
    })
    expect(planModeWriteAuthorized(backToBuild.kind === "admit" ? backToBuild.policy : undefined, "/home/user")).toBe(
      false,
    )
  }

  // ADR-20A: covered same-role tightening (`build` -> `build` with `edit: deny` covered by `planCov`)
  // rotates cleanly, while uncovered same-role tightening stays strictly refused.
  const sameRoleTightenedCovered = decideScopeAdmission({
    harness: "devin",
    delegatedMode: "default",
    scope: {
      kind: "resolved",
      agent: "build",
      rules: [...unrestrictedBuildRules, { action: "edit", resource: "*", effect: "deny" }],
      complete: true,
    },
    floor: foreignPermissionFloor("/workspace/project"),
    coverage: planCov,
    frozen: buildFrozen,
  })
  expect(sameRoleTightenedCovered).toMatchObject({ kind: "rotate-for-tightened-role", newlyRestricted: ["edit"] })

  const sameRoleTightenedUncovered = decideScopeAdmission({
    harness: "devin",
    delegatedMode: "default",
    scope: {
      kind: "resolved",
      agent: "build",
      rules: [...unrestrictedBuildRules, { action: "edit", resource: "*", effect: "deny" }],
      complete: true,
    },
    floor: foreignPermissionFloor("/workspace/project"),
    coverage: undefined,
    frozen: buildFrozen,
  })
  expect(sameRoleTightenedUncovered).toMatchObject({ kind: "refuse", reason: "role-tightened" })
})

test("ACP-V2-10: SessionBinding strictly decodes baselineModeId and fails closed on empty/non-string", () => {
  const readDoc = createSessionBindingReader({
    grant: () => undefined,
    scopePolicy: () => undefined,
    harnessPin: () => undefined,
    foreignSubagent: () => undefined,
  })
  const base = {
    version: 1,
    harness: "devin",
    childSessionID: "ses_1",
    foreignSessionID: "for_1",
    turn: 1,
    phase: "acknowledged",
    digest: "d1",
    foreignAck: null,
  }
  const ok = readDoc({ ...base, baselineModeId: "default" })
  expect(ok.kind).toBe("ok")
  if (ok.kind === "ok" && ok.binding.kind === "owned-trajectory") expect(ok.binding.baselineModeId).toBe("default")

  expect(readDoc({ ...base, baselineModeId: "" })).toEqual({ kind: "corrupt" })
  expect(readDoc({ ...base, baselineModeId: "   " })).toEqual({ kind: "corrupt" })
  expect(readDoc({ ...base, baselineModeId: 42 })).toEqual({ kind: "corrupt" })
})
