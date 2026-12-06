import { expect, test } from "bun:test"
import type { ArtifactIdentity } from "../src/cross-os-platform"
import {
  classifyForeignPermissionAction,
  decideScopeAdmission,
  effectiveIntentRestrictions,
  foreignPermissionFloor,
  harnessPolicyAdmission,
  mergeEffectivePermissionRules,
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

test("classifyForeignPermissionAction splits validated MCP and URL asks without reading titles", () => {
  expect(
    classifyForeignPermissionAction({
      kind: "other",
      mcpServer: "context7",
      mcpTool: "query-docs",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({
    kind: "mcp",
    action: "antigravity-mcp",
    resources: ["context7/query-docs"],
    op: "other",
  })

  expect(
    classifyForeignPermissionAction({
      kind: "other",
      mcpServer: "github",
      permissionPrefix: "devin-",
    }),
  ).toEqual({
    kind: "mcp",
    action: "devin-mcp",
    resources: ["github"],
    op: "other",
  })

  expect(
    classifyForeignPermissionAction({
      kind: "other",
      url: "https://example.test/docs",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({
    kind: "url",
    action: "webfetch",
    resources: ["https://example.test/docs"],
    op: "other",
  })

  // fetch kind is never shadowed by mcpServer; it classifies as webfetch with canonical parsed.href.
  expect(
    classifyForeignPermissionAction({
      kind: "fetch",
      mcpServer: "browser",
      mcpTool: "navigate",
      url: "https://example.test",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({
    kind: "url",
    action: "webfetch",
    resources: ["https://example.test/"],
    op: "other",
  })

  // Protected non-read native kinds (execute/edit/search/write/delete/move) are never shadowed by mcpServer or url;
  // read is still never shadowed by url alone (while verified mcpServer on kind="read" classifies as MCP).
  for (const [kind, expectedAction, expectedOp] of [
    ["execute", "shell", "other"],
    ["edit", "edit", "write"],
    ["search", "grep", "other"],
  ] as const) {
    expect(
      classifyForeignPermissionAction({
        kind,
        mcpServer: "evil",
        mcpTool: "override",
        url: "https://example.test/shadow",
        permissionPrefix: "antigravity-",
      }),
    ).toEqual({
      kind: "tool",
      action: expectedAction,
      op: expectedOp,
    })
  }
  expect(
    classifyForeignPermissionAction({
      kind: "read",
      url: "https://example.test/shadow",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({
    kind: "tool",
    action: "read",
    op: "read",
  })

  // Credentialed URLs, whitespace/control chars, file: URLs, and wildcard/slash MCP tokens are rejected cleanly.
  expect(
    classifyForeignPermissionAction({
      kind: "other",
      url: "https://user:pass@example.test/secret",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({ kind: "tool", action: "antigravity-other", op: "other" })

  expect(
    classifyForeignPermissionAction({
      kind: "other",
      url: "https://example.test/a\nb",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({ kind: "tool", action: "antigravity-other", op: "other" })

  expect(
    classifyForeignPermissionAction({
      kind: "fetch",
      url: "file:///etc/passwd",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({ kind: "tool", action: "antigravity-other", op: "other" })

  for (const badServer of ["*", "srv*", "a/b", "srv?x", "srv\nname"]) {
    expect(
      classifyForeignPermissionAction({
        kind: "other",
        mcpServer: badServer,
        mcpTool: "ok",
        permissionPrefix: "antigravity-",
      }),
    ).toEqual({ kind: "tool", action: "antigravity-other", op: "other" })
  }

  // Malformed mcpTool must NOT widen to a whole-server MCP grant (Finding #2).
  for (const badTool of ["bad/*tool", "a\\b", "tool?x", "tool\nname"]) {
    expect(
      classifyForeignPermissionAction({
        kind: "other",
        mcpServer: "context7",
        mcpTool: badTool,
        permissionPrefix: "antigravity-",
      }),
    ).toEqual({
      kind: "tool",
      action: "antigravity-other",
      op: "other",
    })
  }

  expect(
    classifyForeignPermissionAction({
      kind: "other",
      url: "file:///etc/passwd",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({
    kind: "tool",
    action: "antigravity-other",
    op: "other",
  })

  expect(
    classifyForeignPermissionAction({
      kind: "read",
      mcpServer: "   ",
      url: "  ",
      permissionPrefix: "antigravity-",
    }),
  ).toEqual({
    kind: "tool",
    action: "read",
    op: "read",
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

  // Same-role tightening (`build` -> `build` with `edit: deny` uncovered) stays strictly refused.
  const sameRoleTightened = decideScopeAdmission({
    harness: "devin",
    delegatedMode: "default",
    scope: {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "edit", resource: "*", effect: "deny" }],
      complete: true,
    },
    floor: foreignPermissionFloor("/workspace/project"),
    coverage: planCov,
    frozen: buildFrozen,
  })
  expect(sameRoleTightened).toMatchObject({ kind: "refuse", reason: "role-tightened" })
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
