import { describe, expect, test } from "bun:test"
import * as permissionPolicy from "../src/core/permission-policy"
import {
  narrowChildSessionPermissions,
  scopeRuleEffect,
  type NativePermissionRule,
  type PlainPermissionRule,
} from "../src/core/permission-policy"

const EFFECT_RANK = { deny: 0, ask: 1, allow: 2 } as const

const effectiveWithImplicitAsk = (
  hasAgent: boolean,
  rules: readonly NativePermissionRule[],
  action: string,
  resource: string,
): "allow" | "deny" | "ask" => {
  const intent = rules.filter((rule) => rule.provenance !== "host-availability")
  if (!hasAgent && intent.length === 0) return "ask"
  return scopeRuleEffect(intent, action, resource)
}

const assertMonotonicNarrowing = (
  input: {
    readonly parentHasAgent: boolean
    readonly parentRules: readonly NativePermissionRule[]
    readonly childHasAgent: boolean
    readonly childAgentRules: readonly NativePermissionRule[]
  },
  probes: readonly { readonly action: string; readonly resource: string }[],
): readonly PlainPermissionRule[] => {
  const narrowed = narrowChildSessionPermissions(input)
  const combinedChild: readonly NativePermissionRule[] = [...input.childAgentRules, ...narrowed]
  for (const probe of probes) {
    const parentEff = effectiveWithImplicitAsk(input.parentHasAgent, input.parentRules, probe.action, probe.resource)
    const childEff = effectiveWithImplicitAsk(input.childHasAgent, input.childAgentRules, probe.action, probe.resource)
    const narrowedEff = scopeRuleEffect(combinedChild, probe.action, probe.resource)
    const expectedCeiling = EFFECT_RANK[parentEff] <= EFFECT_RANK[childEff] ? parentEff : childEff
    expect({
      probe,
      narrowedEff,
      expectedCeiling,
      withinCeiling: EFFECT_RANK[narrowedEff] <= EFFECT_RANK[expectedCeiling],
    }).toEqual({
      probe,
      narrowedEff,
      expectedCeiling,
      withinCeiling: true,
    })
  }
  return narrowed
}

describe("permission-narrowing: public export surface and monotonic child narrowing", () => {
  test("permission-policy exports narrowChildSessionPermissions and does NOT export isCoveredByRule or patternsMayOverlap", () => {
    expect(typeof permissionPolicy.narrowChildSessionPermissions).toBe("function")
    expect("isCoveredByRule" in permissionPolicy).toBe(false)
    expect("patternsMayOverlap" in permissionPolicy).toBe(false)
  })

  test("unrestricted parent with trailing wildcard allow returns no extra narrowing rules", () => {
    const narrowed = narrowChildSessionPermissions({
      parentHasAgent: true,
      parentRules: [
        { action: "shell", resource: "*", effect: "deny" },
        { action: "*", resource: "*", effect: "allow" },
      ],
      childHasAgent: true,
      childAgentRules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*.env", effect: "deny" },
      ],
    })
    expect(narrowed).toEqual([])
  })

  test("preserves parent deny/ask restrictions cleanly when child has no agent vs when child has agent", () => {
    const parentRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "read", resource: "*.secret", effect: "ask" },
    ]

    const noChildAgent = assertMonotonicNarrowing(
      {
        parentHasAgent: true,
        parentRules,
        childHasAgent: false,
        childAgentRules: [],
      },
      [
        { action: "edit", resource: "src/app.ts" },
        { action: "shell", resource: "ls" },
        { action: "read", resource: "app.secret" },
      ],
    )
    expect(noChildAgent).toEqual([
      { action: "shell", resource: "*", effect: "deny" },
      { action: "read", resource: "*.secret", effect: "ask" },
    ])

    const withChildAgent = assertMonotonicNarrowing(
      {
        parentHasAgent: true,
        parentRules,
        childHasAgent: true,
        childAgentRules: [{ action: "*", resource: "*", effect: "allow" }],
      },
      [
        { action: "edit", resource: "src/app.ts" },
        { action: "shell", resource: "ls" },
        { action: "read", resource: "app.secret" },
      ],
    )
    expect(withChildAgent).toEqual([
      { action: "shell", resource: "*", effect: "deny" },
      { action: "read", resource: "*.secret", effect: "ask" },
    ])
  })

  test("rule overlap: parent narrowing allow never widens child ask or deny on overlapping patterns", () => {
    const narrowed = assertMonotonicNarrowing(
      {
        parentHasAgent: true,
        parentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "deny" },
          { action: "shell", resource: "git *", effect: "allow" },
        ],
        childHasAgent: true,
        childAgentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "git push *", effect: "ask" },
          { action: "shell", resource: "git push --force *", effect: "deny" },
        ],
      },
      [
        { action: "edit", resource: "README.md" },
        { action: "shell", resource: "rm -rf /" },
        { action: "shell", resource: "git status" },
        { action: "shell", resource: "git push origin main" },
        { action: "shell", resource: "git push --force origin main" },
      ],
    )

    expect(narrowed).toContainEqual({ action: "shell", resource: "*", effect: "deny" })
    expect(narrowed).toContainEqual({ action: "shell", resource: "git *", effect: "allow" })
    expect(narrowed).toContainEqual({ action: "shell", resource: "git push *", effect: "ask" })
    expect(narrowed).toContainEqual({ action: "shell", resource: "git push --force *", effect: "deny" })
  })

  test("superseding deny/allow rules: superseded rules do not leak back and later deny blocks allow reopening", () => {
    // 1. Parent deny superseded by later parent allow, while child has a narrower deny that overlaps parent allow.
    const narrowed1 = assertMonotonicNarrowing(
      {
        parentHasAgent: true,
        parentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "git status", effect: "deny" },
          { action: "shell", resource: "git *", effect: "allow" },
        ],
        childHasAgent: true,
        childAgentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "git status", effect: "ask" },
          { action: "shell", resource: "git *", effect: "allow" },
          { action: "shell", resource: "git push *", effect: "deny" },
        ],
      },
      [
        { action: "shell", resource: "git status" },
        { action: "shell", resource: "git diff" },
        { action: "shell", resource: "git push origin main" },
      ],
    )
    // Child's `git status` ask was superseded by child's later `git *` allow, so it must NOT override allow.
    expect(narrowed1.some((rule) => rule.resource === "git status" && rule.effect === "ask")).toBe(false)
    // Child's `git push *` deny is active and must still deny.
    expect(scopeRuleEffect(narrowed1, "shell", "git push origin main")).toBe("deny")

    // 2. Parent has deny -> allow -> later deny after child ask overlap.
    assertMonotonicNarrowing(
      {
        parentHasAgent: true,
        parentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
          { action: "edit", resource: "src/*", effect: "allow" },
          { action: "edit", resource: "src/secret.ts", effect: "deny" },
        ],
        childHasAgent: true,
        childAgentRules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "src/*", effect: "ask" },
        ],
      },
      [
        { action: "edit", resource: "README.md" },
        { action: "edit", resource: "src/index.ts" },
        { action: "edit", resource: "src/secret.ts" },
      ],
    )

    // 3. Parent omits `allow *` with parentHasAgent: true -> implicit `*/* ask` floor narrows child's allow.
    const implicitFloor = assertMonotonicNarrowing(
      {
        parentHasAgent: true,
        parentRules: [{ action: "read", resource: "*", effect: "allow" }],
        childHasAgent: true,
        childAgentRules: [{ action: "*", resource: "*", effect: "allow" }],
      },
      [
        { action: "read", resource: "src/a.ts" },
        { action: "edit", resource: "src/a.ts" },
        { action: "shell", resource: "ls" },
      ],
    )
    expect(implicitFloor[0]).toEqual({ action: "*", resource: "*", effect: "ask" })
    expect(implicitFloor).toContainEqual({ action: "read", resource: "*", effect: "allow" })
  })

  test("host-availability provenance rules are excluded from parent ceiling and child coverage", () => {
    const narrowed = assertMonotonicNarrowing(
      {
        parentHasAgent: true,
        parentRules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "browser", resource: "*", effect: "deny", provenance: "host-availability" },
          { action: "skill", resource: "browser", effect: "deny", provenance: "host-availability" },
        ],
        childHasAgent: true,
        childAgentRules: [
          { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
          { action: "browser", resource: "*", effect: "deny", provenance: "host-availability" },
        ],
      },
      [
        { action: "edit", resource: "src/a.ts" },
        { action: "browser", resource: "*" },
      ],
    )
    expect(narrowed).toEqual([])
  })
})
