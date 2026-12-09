import { describe, expect, test } from "bun:test"
import {
  classifyModeAgentPair,
  classifyPrimaryAgentTransition,
  isPrimaryExecuteAgent,
  isPrimaryModeAgent,
} from "../../src/core/mode-policy"
import {
  createSessionBindingReader,
  isForeignObservedChildBinding,
  isOwnedTrajectoryBinding,
} from "../../src/core/native-binding"
import {
  classifyScopeRoleTransition,
  decideScopeAdmission,
  foreignPermissionFloor,
  type NativeForeignCoverage,
  type NativePermissionRule,
  type NativeScopePolicy,
} from "../../src/core/permission-policy"
import {
  planTrajectoryTransition,
  type TrajectoryTransitionInput,
} from "../../src/core/trajectory-transition-planner"
import { githubCopilotProfile } from "../../src/harness-profile"
import { buildLiveCatalogSnapshot } from "../../src/opencode/native-switch"

const makeInput = (overrides?: {
  readonly parentage?: TrajectoryTransitionInput["parentage"]
  readonly attachment?: TrajectoryTransitionInput["attachment"]
  readonly bound?: Partial<TrajectoryTransitionInput["bound"]>
  readonly requested?: Partial<TrajectoryTransitionInput["requested"]>
  readonly liveCatalog?: TrajectoryTransitionInput["liveCatalog"]
}): TrajectoryTransitionInput => ({
  parentage: overrides?.parentage ?? "root",
  attachment: overrides?.attachment ?? "warm",
  bound: {
    harness: "devin",
    foreignSessionID: "for_1",
    creationTransportRef: "devin/swe-2#medium",
    currentTransportRef: "devin/swe-2#medium",
    currentModeAgent: "build",
    currentWireModel: "swe-2",
    currentEffort: "medium",
    ...overrides?.bound,
  },
  requested: {
    harness: "devin",
    targetTransportRef: "devin/swe-2#medium",
    targetWireModel: "swe-2",
    targetEffort: "medium",
    targetModeAgent: "build",
    selectionOrigin: "explicit",
    roleTransition: "same",
    hasForeignRoleCoverage: true,
    ...overrides?.requested,
  },
  ...(overrides?.liveCatalog === undefined
    ? {
        liveCatalog: {
          supportsModelWrite: true,
          supportsThinkingWrite: true,
          supportsModeOption: true,
          supportsPlanMode: true,
          supportsExecuteMode: true,
          modelOptions: ["swe-2", "swe-2-high", "swe-2-flash"],
          thinkingOptions: ["low", "medium", "high"],
          supportsCompact: true,
        },
      }
    : { liveCatalog: overrides.liveCatalog }),
})

describe("TrajectoryTransitionPlanner (M1B)", () => {
  test("ADR-016C roleTransition: refuses broadened and uncovered tightened; rotates covered tightened", () => {
    const broadened = planTrajectoryTransition(
      makeInput({
        parentage: "child",
        bound: { currentModeAgent: "explore" },
        requested: { targetModeAgent: "build", roleTransition: "broadened", hasForeignRoleCoverage: true },
      }),
    )
    expect(broadened).toMatchObject({ kind: "refuse", reason: "role-broadened" })

    const uncovered = planTrajectoryTransition(
      makeInput({
        parentage: "child",
        bound: { currentModeAgent: "build" },
        requested: { targetModeAgent: "explore", roleTransition: "tightened", hasForeignRoleCoverage: false },
      }),
    )
    expect(uncovered).toMatchObject({ kind: "refuse", reason: "role-tightening-uncovered" })

    const covered = planTrajectoryTransition(
      makeInput({
        parentage: "child",
        bound: { currentModeAgent: "build" },
        requested: {
          targetModeAgent: "explore",
          roleTransition: "tightened",
          hasForeignRoleCoverage: true,
          hostBarrierID: "msg_compact_9",
        },
      }),
    )
    expect(covered).toEqual({
      kind: "rotate-fresh",
      cause: "role-tightened",
      archivePrevious: true,
      syncBarrierID: "msg_compact_9",
    })
  })

  test("cross-harness switch rotates fresh with harness-switch cause", () => {
    const decision = planTrajectoryTransition(
      makeInput({
        bound: { harness: "devin" },
        requested: { harness: "antigravity", targetTransportRef: "antigravity/gemini-4#high", targetWireModel: "gemini-4", targetEffort: "high" },
      }),
    )
    expect(decision).toEqual({
      kind: "rotate-fresh",
      cause: "harness-switch",
      archivePrevious: true,
    })
  })

  test("ADR-016A compaction barrier mismatch rotates fresh; matching barrier stays warm", () => {
    const rotated = planTrajectoryTransition(
      makeInput({
        bound: { lastSyncedBarrierID: "msg_compact_1" },
        requested: { hostBarrierID: "msg_compact_2" },
      }),
    )
    expect(rotated).toEqual({
      kind: "rotate-fresh",
      cause: "compaction",
      archivePrevious: true,
      syncBarrierID: "msg_compact_2",
    })

    const warm = planTrajectoryTransition(
      makeInput({
        bound: { lastSyncedBarrierID: "msg_compact_2" },
        requested: { hostBarrierID: "msg_compact_2" },
      }),
    )
    expect(warm).toEqual({ kind: "stay-warm" })
  })

  test("BUG-7 generalized mode transitions handle non-'build' primary execute agents", () => {
    const warmSupported = planTrajectoryTransition(
      makeInput({
        bound: { currentModeAgent: "code" },
        requested: { targetModeAgent: "plan" },
        liveCatalog: {
          supportsModelWrite: true,
          supportsThinkingWrite: true,
          supportsModeOption: true,
          supportsPlanMode: true,
          supportsExecuteMode: true,
        },
      }),
    )
    expect(warmSupported).toEqual({
      kind: "switch-in-place",
      deferEffortCheck: false,
      writeMode: "plan",
      nextTransportRef: "devin/swe-2#medium",
      nextModeAgent: "plan",
    })

    const warmUnsupported = planTrajectoryTransition(
      makeInput({
        bound: { currentModeAgent: "plan" },
        requested: { targetModeAgent: "code" },
        liveCatalog: {
          supportsModelWrite: true,
          supportsThinkingWrite: true,
          supportsModeOption: true,
          supportsPlanMode: true,
          supportsExecuteMode: false,
        },
      }),
    )
    expect(warmUnsupported).toEqual({
      kind: "rotate-fresh",
      cause: "mode-switch",
      archivePrevious: true,
    })

    const coldSwitch = planTrajectoryTransition(
      makeInput({
        attachment: "cold",
        bound: { currentModeAgent: "code" },
        requested: { targetModeAgent: "plan" },
      }),
    )
    expect(coldSwitch).toEqual({
      kind: "rotate-fresh",
      cause: "mode-switch",
      archivePrevious: true,
    })
  })

  test("BUG-3 root round-trip A -> B -> A compares against currentTransportRef even when selectionOrigin is unknown", () => {
    const backToA = planTrajectoryTransition(
      makeInput({
        parentage: "root",
        attachment: "warm",
        bound: {
          creationTransportRef: "devin/swe-2#medium",
          currentTransportRef: "devin/swe-2-high#high",
          currentWireModel: "swe-2-high",
          currentEffort: "high",
        },
        requested: {
          targetTransportRef: "devin/swe-2#medium",
          targetWireModel: "swe-2",
          targetEffort: "medium",
          selectionOrigin: "unknown",
        },
      }),
    )
    expect(backToA).toEqual({
      kind: "switch-in-place",
      writeModel: "swe-2",
      deferEffortCheck: true,
      writeEffort: "medium",
      nextTransportRef: "devin/swe-2#medium",
      nextModeAgent: "build",
    })

    const coldMatchingCurrent = planTrajectoryTransition(
      makeInput({
        attachment: "cold",
        bound: {
          creationTransportRef: "devin/swe-2#low",
          currentTransportRef: "devin/swe-2-high#high",
          currentWireModel: "swe-2-high",
          currentEffort: "high",
          currentModeAgent: "code",
        },
        requested: {
          targetTransportRef: "devin/swe-2-high#high",
          targetWireModel: "swe-2-high",
          targetEffort: "high",
          targetModeAgent: "code",
          selectionOrigin: "unknown",
        },
      }),
    )
    expect(coldMatchingCurrent).toEqual({
      kind: "attach-cold",
      reassertTransportRef: "devin/swe-2-high#high",
      reassertModeAgent: "code",
    })
  })

  test("BUG-4 cold switch with different model or effort rotates fresh without reasserting old settings", () => {
    const coldModel = planTrajectoryTransition(
      makeInput({
        attachment: "cold",
        bound: {
          currentTransportRef: "devin/swe-2#medium",
          currentWireModel: "swe-2",
          currentEffort: "medium",
        },
        requested: {
          targetTransportRef: "devin/swe-2-high#high",
          targetWireModel: "swe-2-high",
          targetEffort: "high",
        },
      }),
    )
    expect(coldModel).toEqual({
      kind: "rotate-fresh",
      cause: "model-switch",
      archivePrevious: true,
    })

    const coldEffort = planTrajectoryTransition(
      makeInput({
        attachment: "cold",
        bound: {
          currentTransportRef: "devin/swe-2#medium",
          currentWireModel: "swe-2",
          currentEffort: "medium",
        },
        requested: {
          targetTransportRef: "devin/swe-2#high",
          targetWireModel: "swe-2",
          targetEffort: "high",
        },
      }),
    )
    expect(coldEffort).toEqual({
      kind: "rotate-fresh",
      cause: "effort-switch",
      archivePrevious: true,
    })
  })

  test("BUG-18 warm dual (model, effort) switch emits deferEffortCheck: true even when old model lacked thinkingOptions", () => {
    const dual = planTrajectoryTransition(
      makeInput({
        attachment: "warm",
        bound: {
          currentTransportRef: "devin/swe-2-flash",
          currentWireModel: "swe-2-flash",
          currentEffort: undefined,
        },
        requested: {
          targetTransportRef: "devin/swe-2-high#xhigh",
          targetWireModel: "swe-2-high",
          targetEffort: "xhigh",
        },
        liveCatalog: {
          supportsModelWrite: true,
          supportsThinkingWrite: false,
          modelOptions: ["swe-2-flash", "swe-2-high"],
          thinkingOptions: [],
        },
      }),
    )
    expect(dual).toEqual({
      kind: "switch-in-place",
      writeModel: "swe-2-high",
      deferEffortCheck: true,
      writeEffort: "xhigh",
      nextTransportRef: "devin/swe-2-high#xhigh",
      nextModeAgent: "build",
    })
  })

  test("warm unadvertised model or effort refuses fail-closed as unverifiable instead of rotating fresh", () => {
    const supported = planTrajectoryTransition(
      makeInput({
        bound: {
          currentTransportRef: "devin/swe-2#low",
          currentWireModel: "swe-2",
          currentEffort: "low",
        },
        requested: {
          targetTransportRef: "devin/swe-2#high",
          targetWireModel: "swe-2",
          targetEffort: "high",
        },
      }),
    )
    expect(supported).toEqual({
      kind: "switch-in-place",
      deferEffortCheck: false,
      writeEffort: "high",
      nextTransportRef: "devin/swe-2#high",
      nextModeAgent: "build",
    })

    const unadvertisedEffort = planTrajectoryTransition(
      makeInput({
        bound: {
          currentTransportRef: "devin/swe-2#low",
          currentWireModel: "swe-2",
          currentEffort: "low",
        },
        requested: {
          targetTransportRef: "devin/swe-2#xhigh",
          targetWireModel: "swe-2",
          targetEffort: "xhigh",
        },
      }),
    )
    expect(unadvertisedEffort).toMatchObject({
      kind: "refuse",
      reason: "unverifiable",
    })

    const unadvertisedModel = planTrajectoryTransition(
      makeInput({
        bound: {
          currentTransportRef: "devin/swe-2#medium",
          currentWireModel: "swe-2",
          currentEffort: "medium",
        },
        requested: {
          targetTransportRef: "devin/swe-9-unknown#medium",
          targetWireModel: "swe-9-unknown",
          targetEffort: "medium",
        },
      }),
    )
    expect(unadvertisedModel).toMatchObject({
      kind: "refuse",
      reason: "unverifiable",
    })
  })
})

describe("Generalized mode-policy (BUG-7)", () => {
  test("isPrimaryExecuteAgent and classifyModeAgentPair support custom primary agents", () => {
    expect(isPrimaryExecuteAgent("code")).toBe(true)
    expect(isPrimaryExecuteAgent("plan")).toBe(false)
    expect(isPrimaryExecuteAgent("  ")).toBe(false)
    expect(isPrimaryExecuteAgent("explore", new Set(["build", "code", "plan"]))).toBe(false)
    expect(isPrimaryExecuteAgent("code", new Set(["build", "code", "plan"]))).toBe(true)

    expect(classifyModeAgentPair("code", "plan")).toBe("execute-to-plan")
    expect(classifyModeAgentPair("plan", "code")).toBe("plan-to-execute")
    expect(classifyModeAgentPair("code", "build")).toBe("same")

    expect(
      classifyPrimaryAgentTransition(
        { posture: "resolved", agent: "code", rules: [], denied: [], complete: true },
        { kind: "resolved", agent: "plan" },
      ),
    ).toEqual({ kind: "build-to-plan" })
    expect(
      classifyPrimaryAgentTransition(
        { posture: "resolved", agent: "plan", rules: [], denied: [], complete: true },
        { kind: "resolved", agent: "code" },
      ),
    ).toEqual({ kind: "plan-to-build" })
    expect(isPrimaryModeAgent({ kind: "resolved", agent: "code" })).toBe(true)
  })
})

describe("SessionBindingDocument discriminated union & decoder (R3.1)", () => {
  const readBinding = createSessionBindingReader({
    grant: () => undefined,
    scopePolicy: () => undefined,
    harnessPin: () => undefined,
    foreignSubagent: (raw) => {
      if (typeof raw !== "object" || raw === null) return undefined
      const parentSessionID = Reflect.get(raw, "parentSessionID")
      const foreignSessionId = Reflect.get(raw, "foreignSessionId")
      const toolCallId = Reflect.get(raw, "toolCallId")
      const status = Reflect.get(raw, "status")
      if (
        typeof parentSessionID !== "string" ||
        typeof foreignSessionId !== "string" ||
        typeof toolCallId !== "string" ||
        (status !== "running" && status !== "idle" && status !== "failed")
      ) {
        return undefined
      }
      return { parentSessionID, foreignSessionId, toolCallId, status }
    },
  })

  const baseOwned = {
    version: 1,
    harness: "devin",
    childSessionID: "ses_1",
    foreignSessionID: "for_1",
    turn: 1,
    phase: "acknowledged",
    digest: "d1",
    foreignAck: { turn: 1, stopReason: "end_turn" },
  }

  test("decodes explicit owned-trajectory fields and ignores legacy pendingCompaction", () => {
    const res = readBinding({
      ...baseOwned,
      kind: "owned-trajectory",
      currentTransportRef: "devin/swe-2#high",
      currentModeAgent: "code",
      lastSyncedBarrierID: "msg_compact_1",
      supportsCompact: true,
      promotedFromForeignObserved: true,
      pendingCompaction: { summary: "legacy", recordedAt: "2026-12-05T00:00:00.000Z" },
    })
    expect(res.kind).toBe("ok")
    if (res.kind !== "ok") return
    expect(isOwnedTrajectoryBinding(res.binding)).toBe(true)
    expect(isForeignObservedChildBinding(res.binding)).toBe(false)
    if (res.binding.kind !== "owned-trajectory") return
    expect(res.binding.currentTransportRef).toBe("devin/swe-2#high")
    expect(res.binding.currentModeAgent).toBe("code")
    expect(res.binding.lastSyncedBarrierID).toBe("msg_compact_1")
    expect(res.binding.supportsCompact).toBe(true)
    expect(res.binding.promotedFromForeignObserved).toBe(true)
    expect("pendingCompaction" in res.binding).toBe(false)
  })

  test("backfills legacy owned rows without kind and decodes foreignExecuted rows as foreign-observed-child", () => {
    const legacyOwned = readBinding({
      ...baseOwned,
      creationTransportRef: "devin/swe-2#medium",
      currentApplied: { model: "swe-2-high", thinking: "high" },
      roleDelivery: { agent: "code", digest: "r1" },
      pendingCompaction: "stale-legacy-format-ignored",
    })
    expect(legacyOwned.kind).toBe("ok")
    if (legacyOwned.kind === "ok" && legacyOwned.binding.kind === "owned-trajectory") {
      expect(legacyOwned.binding.currentTransportRef).toBe("swe-2-high#high")
      expect(legacyOwned.binding.currentModeAgent).toBe("code")
      expect("pendingCompaction" in legacyOwned.binding).toBe(false)
    }

    const legacyForeign = readBinding({
      ...baseOwned,
      turn: 0,
      phase: "bound",
      digest: "",
      foreignAck: null,
      foreignExecuted: true,
      foreignSubagent: {
        parentSessionID: "ses_parent",
        foreignSessionId: "for_sub",
        toolCallId: "tc_1",
        status: "running",
      },
    })
    expect(legacyForeign.kind).toBe("ok")
    if (legacyForeign.kind !== "ok") return
    expect(isForeignObservedChildBinding(legacyForeign.binding)).toBe(true)
    expect(isOwnedTrajectoryBinding(legacyForeign.binding)).toBe(false)
    expect(legacyForeign.binding.kind).toBe("foreign-observed-child")
  })

  test("fails closed as corrupt on invalid kind or mismatched foreignExecuted", () => {
    expect(readBinding({ ...baseOwned, kind: "bogus" })).toEqual({ kind: "corrupt" })
    expect(
      readBinding({
        ...baseOwned,
        kind: "owned-trajectory",
        foreignExecuted: true,
        foreignSubagent: { parentSessionID: "p", foreignSessionId: "f", toolCallId: "t", status: "idle" },
      }),
    ).toEqual({ kind: "corrupt" })
    expect(readBinding({ ...baseOwned, kind: "foreign-observed-child" })).toEqual({ kind: "corrupt" })
    expect(
      readBinding({
        ...baseOwned,
        foreignSubagent: { parentSessionID: "p", foreignSessionId: "f", toolCallId: "t", status: "idle" },
      }),
    ).toEqual({ kind: "corrupt" })
    expect(readBinding({ ...baseOwned, supportsCompact: "yes" })).toEqual({ kind: "corrupt" })
  })
})

describe("decideScopeAdmission ADR-016C child role narrowing", () => {
  const floor = foreignPermissionFloor("/workspace/project")
  const allowAll: NativePermissionRule = { action: "*", resource: "*", effect: "allow" }
  const buildFrozen: NativeScopePolicy = {
    posture: "resolved",
    agent: "build",
    rules: [allowAll],
    denied: [],
    complete: true,
  }
  const exploreFrozen: NativeScopePolicy = {
    posture: "resolved",
    agent: "explore",
    rules: [allowAll, { action: "edit", resource: "*", effect: "deny" }],
    denied: ["edit"],
    complete: true,
  }
  const editCoverage: NativeForeignCoverage = {
    channels: [{ id: "fs-deny", actions: ["edit"], evidence: "fixture coverage" }],
  }

  test("covered child cross-role tightening emits rotate-for-tightened-role", () => {
    const verdict = decideScopeAdmission({
      floor,
      parentage: "child",
      frozen: buildFrozen,
      scope: {
        kind: "resolved",
        agent: "explore",
        rules: [allowAll, { action: "edit", resource: "*", effect: "deny" }],
        complete: true,
      },
      coverage: editCoverage,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("rotate-for-tightened-role")
    if (verdict.kind !== "rotate-for-tightened-role") return
    expect(verdict.newlyRestricted).toEqual(["edit"])
    expect(verdict.policy.posture).toBe("resolved")
    if (verdict.policy.posture === "resolved") {
      expect(verdict.policy.agent).toBe("explore")
      expect(verdict.policy.coverage).toEqual(["fs-deny"])
    }
  })

  test("uncovered child cross-role tightening refuses fail-closed", () => {
    const verdict = decideScopeAdmission({
      floor,
      parentage: "child",
      frozen: buildFrozen,
      scope: {
        kind: "resolved",
        agent: "explore",
        rules: [allowAll, { action: "edit", resource: "*", effect: "deny" }],
        complete: true,
      },
      coverage: undefined,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("role-tightened")
    expect(verdict.uncovered).toEqual(["edit"])
  })

  test("child cross-role broadening refuses fail-closed as role-broadened", () => {
    const verdict = decideScopeAdmission({
      floor,
      parentage: "child",
      frozen: exploreFrozen,
      scope: {
        kind: "resolved",
        agent: "build",
        rules: [allowAll],
        complete: true,
      },
      coverage: editCoverage,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("role-broadened")
    expect(verdict.denied).toEqual(["edit"])
  })

  test("child plan <-> build transitions follow ADR-016C: build -> plan rotates when covered and plan -> build refuses as role-broadened", () => {
    const planRules: readonly NativePermissionRule[] = [
      allowAll,
      { action: "edit", resource: "*", effect: "deny" },
    ]
    const planFrozen: NativeScopePolicy = {
      posture: "resolved",
      agent: "plan",
      rules: planRules,
      denied: ["edit"],
      complete: true,
    }
    const childToPlan = decideScopeAdmission({
      floor,
      parentage: "child",
      frozen: buildFrozen,
      scope: { kind: "resolved", agent: "plan", rules: planRules, complete: true },
      coverage: editCoverage,
      delegatedMode: "plan",
      harness: "devin",
    })
    expect(childToPlan.kind).toBe("rotate-for-tightened-role")

    const childPlanToBuild = decideScopeAdmission({
      floor,
      parentage: "child",
      frozen: planFrozen,
      scope: { kind: "resolved", agent: "build", rules: [allowAll], complete: true },
      coverage: editCoverage,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(childPlanToBuild.kind).toBe("refuse")
    if (childPlanToBuild.kind === "refuse") {
      expect(childPlanToBuild.reason).toBe("role-broadened")
      expect(childPlanToBuild.denied).toEqual(["edit"])
    }
  })

  test("buildLiveCatalogSnapshot resolves URI-addressed Copilot modes for in-place plan switching", () => {
    const uriPrefix = "https://agentclientprotocol.com/protocol/session-modes#"
    const snapshot = buildLiveCatalogSnapshot({
      profile: githubCopilotProfile,
      observed: {
        rawConfigOptions: [],
        otherOptions: new Map(),
        model: { optionId: "model", values: ["gpt-5"], currentValue: "gpt-5", options: [] },
        mode: { source: "modes", availableModeIds: [`${uriPrefix}agent`, `${uriPrefix}plan`, `${uriPrefix}ask`], currentModeId: `${uriPrefix}agent` },
      },
      baselineModeId: `${uriPrefix}agent`,
    })
    expect(snapshot?.supportsPlanMode).toBe(true)
    expect(snapshot?.supportsExecuteMode).toBe(true)
  })

  test("classifyScopeRoleTransition reports same, tightened, and broadened accurately", () => {
    expect(classifyScopeRoleTransition(buildFrozen, exploreFrozen, floor)).toBe("tightened")
    expect(classifyScopeRoleTransition(exploreFrozen, buildFrozen, floor)).toBe("broadened")
    expect(classifyScopeRoleTransition(exploreFrozen, exploreFrozen, floor)).toBe("same")
  })
})
