import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { decideForeignPermission, decideScopeAdmission, foreignEffectVerdict, foreignPermissionFloor, harnessPolicyAdmission, mergeEffectivePermissionRules, restrictedActionClasses, scopeRuleEffect, scopeWildcardMatch } from "../src/core/permission-policy"
import type { HarnessOwnedPolicyEvidence, NativeForeignCoverageChannel, NativePermissionRule, NativeRoleScope, NativeScopePolicy } from "../src/core/permission-policy"
import type { ArtifactIdentity } from "../src/cross-os-platform"
import type { CatalogBinaryStamp } from "../src/core/catalog-evidence"

// The one floor construction the source exposes: admission tests must feed
// the same floor the ask boundary uses, exactly as the driver does.
const TEST_FLOOR = foreignPermissionFloor("/workspace/project")

// MH-27 CS-ARCH-03 leaf: the pure scope-admission domain extracted from
// the driver shell — the single host-faithful wildcard mirror shared by
// role discovery and the armed boundary, the denied-class classifier and
// the admission verdict. Zero I/O; platform is injected so the Win32
// case-insensitive leg is a first-class test leg, not an unverifiable
// process.platform fork.
describe("scope-admission: host wildcard mirror (one shared copy)", () => {
  test("a ' *'-suffixed pattern matches the bare command and any tail — the host optional-tail branch", () => {
    expect(scopeWildcardMatch("rm", "rm *")).toBe(true)
    expect(scopeWildcardMatch("rm -rf /", "rm *")).toBe(true)
    expect(scopeWildcardMatch("rm ", "rm *")).toBe(true)
    expect(scopeWildcardMatch("rmdir", "rm *")).toBe(false)
    expect(scopeWildcardMatch("mkdir", "rm *")).toBe(false)
  })

  test("star/question wildcards, literal escapes and backslash normalization match host semantics", () => {
    expect(scopeWildcardMatch("anything", "*")).toBe(true)
    expect(scopeWildcardMatch("docs/a.md", "docs/*.md")).toBe(true)
    expect(scopeWildcardMatch("docs\\a.md", "docs/*.md")).toBe(true)
    expect(scopeWildcardMatch("docs/a.md", "docs\\*.md")).toBe(true)
    expect(scopeWildcardMatch("ab", "a?")).toBe(true)
    expect(scopeWildcardMatch("a", "a?")).toBe(false)
    expect(scopeWildcardMatch("a+b", "a+b")).toBe(true)
    expect(scopeWildcardMatch("axb", "a+b")).toBe(false)
  })

  for (const platform of ["win32", "darwin", "linux"]) {
    test(`[${platform}] case sensitivity follows the injected platform — win32 "si", POSIX "s"`, () => {
      expect(scopeWildcardMatch("FOO", "foo", platform)).toBe(platform === "win32")
      expect(scopeWildcardMatch("Docs/A.MD", "docs/*.md", platform)).toBe(platform === "win32")
    })
  }
})

describe("scope-admission: decideScopeAdmission postures", () => {
  const resolvedUnrestricted = {
    kind: "resolved" as const,
    agent: "devin-delegate",
    rules: [{ action: "*", resource: "*", effect: "allow" as const }],
  }

  test("an unestablished read admits under a posture carrying no agent identity", () => {
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "unestablished" },
      frozen: undefined,
      coverage: undefined,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("admit")
    if (verdict.kind !== "admit") return
    expect(verdict.policy.posture).toBe("unestablished")
    // The honest absence of agent intent — an absent field, never the
    // empty-string identity that self-corrupted on decode.
    expect("agent" in verdict.policy).toBe(false)
  })

  test("an unestablished read on a bound child adopts the frozen ceiling verbatim", () => {
    const frozen: NativeScopePolicy = {
      posture: "resolved",
      agent: "explore",
      rules: resolvedUnrestricted.rules,
      denied: [],
      complete: true,
    }
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "unestablished" },
      frozen,
      coverage: undefined,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict).toEqual({ kind: "admit", policy: frozen })
  })

  test("unknown intent refuses fail-closed naming the role and the read gap", () => {
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "unknown", agent: "ghost", reason: "agent intent read failed: boom" },
      frozen: undefined,
      coverage: undefined,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("role-intent-unknown")
    expect(verdict.agent).toBe("ghost")
    expect(verdict.message).toContain('"ghost"')
    expect(verdict.message).toContain("boom")
  })

  test("a resolved read with uncovered denies refuses naming the uncovered classes", () => {
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: {
        kind: "resolved",
        agent: "explore",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "deny" },
        ],
      },
      frozen: undefined,
      coverage: undefined,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("scoped-role-uncovered")
    expect(verdict.uncovered).toEqual(["shell"])
    expect(verdict.message).toContain("shell")
  })

  test("a bound child's tightened read refuses without touching the frozen policy", () => {
    const frozen: NativeScopePolicy = {
      posture: "resolved",
      agent: "explore",
      rules: resolvedUnrestricted.rules,
      denied: [],
      complete: true,
    }
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: {
        kind: "resolved",
        agent: "explore",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
        ],
      },
      frozen,
      coverage: undefined,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("role-tightened")
    expect(verdict.uncovered).toEqual(["edit"])
    expect(verdict.message).toContain("tightened")
  })

  test("a covered read admits with the armed channel ids on the frozen policy", () => {
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: {
        kind: "resolved",
        agent: "explore",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "deny" },
        ],
      },
      frozen: undefined,
      coverage: { channels: [{ id: "terminal", actions: ["shell"], evidence: "stub" }] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("admit")
    if (verdict.kind !== "admit") return
    expect(verdict.policy.posture).toBe("resolved")
    if (verdict.policy.posture === "resolved") {
      expect(verdict.policy.agent).toBe("explore")
      expect(verdict.policy.coverage).toEqual(["terminal"])
    }
  })
})

// MH-27 Unit B (`mh27-ask-intent`, plan 11, REQ-HARN-27 as amended
// 2026-10-18): effective `ask` is permission intent, never an allow. The
// restricted-class inventory of a `resolved` posture covers every effective
// restricted (`deny` or `ask`) action class — explicit
// non-`host-availability` `deny`/`ask` rules not superseded by a later
// covering `allow`, AND every side-effect class plus the `*` marker lacking
// a provable effective `allow` (the host's no-match default resolves those
// to `ask`). Ask coverage requires a channel supporting host-owned ask
// mediation — deny-style interception alone never satisfies an `ask` class.
// A later `ask` never re-opens an earlier `deny` (the class stays
// restricted), and `host-availability` rules stay excluded entirely.
describe("mh27-ask-intent: effective ask is permission intent, never an allow", () => {
  const allowAll: NativePermissionRule = { action: "*", resource: "*", effect: "allow" }
  const ROLE = "role-or-operator" as const
  const SESSION = "session" as const
  const HOST = "host-availability" as const
  const mediating = (actions: readonly string[], id = "fs"): NativeForeignCoverageChannel =>
    ({ id, actions, evidence: "test stub: host-owned ask mediation", askMediation: "host-owned" })
  const intercepting = (actions: readonly string[], id = "fs"): NativeForeignCoverageChannel =>
    ({ id, actions, evidence: "test stub: deny interception only" })
  const resolvedScope = (agent: string, rules: readonly NativePermissionRule[]): NativeRoleScope =>
    ({ kind: "resolved", agent, rules })
  const frozenPolicy = (agent: string, rules: readonly NativePermissionRule[]): NativeScopePolicy => ({
    posture: "resolved",
    agent,
    rules,
    denied: [...restrictedActionClasses(rules).keys()],
    complete: true,
  })

  test("restrictedActionClasses: a ruleset allowing only 'read:*' classifies the other side-effect classes and '*' as restricted ask — the host no-match default", () => {
    const restricted = restrictedActionClasses([{ action: "read", resource: "*", effect: "allow" }])
    expect(restricted.get("read")).toBeUndefined()
    for (const klass of ["edit", "shell", "grep", "webfetch", "external_directory", "*"]) {
      expect(restricted.get(klass)).toBe("ask")
    }
    expect(restricted.size).toBe(6)
  })

  test("restrictedActionClasses: an unsuperseded ask restricts its class exactly like a deny; a covering later allow clears it", () => {
    const restricted = restrictedActionClasses([
      allowAll,
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "shell", resource: "rm *", effect: "ask" },
      // Covers (shell, "rm *") provably — supersedes the earlier ask.
      { action: "shell", resource: "*", effect: "allow" },
      { action: "edit", resource: "docs/*", effect: "deny" },
    ])
    expect(restricted.get("read")).toBe("ask")
    expect(restricted.get("edit")).toBe("deny")
    expect(restricted.get("shell")).toBeUndefined()
    expect(restricted.has("*")).toBe(false)
    expect([...restricted.keys()]).toEqual(["read", "edit"])
  })

  test("restrictedActionClasses: a later allow supersedes only when it provably covers the ask's action and resource — a narrower allow leaves the class restricted", () => {
    const restricted = restrictedActionClasses([
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: ".env.example", effect: "allow" },
    ])
    expect(restricted.get("read")).toBe("ask")
    const superseded = restrictedActionClasses([
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: "*", effect: "allow" },
    ])
    expect(superseded.get("read")).toBeUndefined()
  })

  test("restrictedActionClasses: exact and wildcard ask resources both restrict their class", () => {
    for (const resource of [".env", "*.env", "*.env.*"]) {
      const restricted = restrictedActionClasses([allowAll, { action: "read", resource, effect: "ask" }])
      expect(restricted.get("read")).toBe("ask")
      expect(restricted.size).toBe(1)
    }
  })

  test("restrictedActionClasses: an action-'*' rule applies to ANY resource pattern — it restricts every side-effect class and the unnamed-class marker", () => {
    const restricted = restrictedActionClasses([
      allowAll,
      { action: "*", resource: "*.env", effect: "deny" },
    ])
    for (const klass of ["*", "edit", "shell", "read", "grep", "webfetch", "external_directory"]) {
      expect(restricted.get(klass)).toBe("deny")
    }
    expect(restricted.size).toBe(7)
  })

  test("restrictedActionClasses: a later ask never re-opens an earlier deny — the class stays restricted; a later allow does re-open it", () => {
    const kept = restrictedActionClasses([
      allowAll,
      { action: "browser", resource: "*", effect: "deny", provenance: ROLE },
      { action: "browser", resource: "*", effect: "ask", provenance: SESSION },
    ])
    expect(kept.get("browser")).toBe("ask")
    const reopened = restrictedActionClasses([
      { action: "browser", resource: "*", effect: "deny", provenance: ROLE },
      { action: "browser", resource: "*", effect: "allow", provenance: SESSION },
    ])
    expect(reopened.get("browser")).toBeUndefined()
  })

  test("restrictedActionClasses: host-availability rules never enter the inventory — local tool availability is not intent", () => {
    const restricted = restrictedActionClasses([
      allowAll,
      { action: "browser", resource: "*", effect: "deny", provenance: HOST },
      { action: "browser", resource: "*", effect: "ask", provenance: HOST },
    ])
    expect(restricted.size).toBe(0)
  })

  for (const { harness, delegatedMode } of [
    { harness: "devin", delegatedMode: "accept-edits" },
    { harness: "antigravity", delegatedMode: "yolo" },
  ] as const) {
    test(`${harness} (${delegatedMode}): an ask-only role with zero coverage refuses before foreign work`, () => {
      const verdict = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: resolvedScope("ask-only", [allowAll, { action: "edit", resource: "*", effect: "ask" }]),
        frozen: undefined,
        coverage: { channels: [] },
        delegatedMode,
        harness,
      })
      expect(verdict.kind).toBe("refuse")
      if (verdict.kind !== "refuse") return
      expect(verdict.reason).toBe("scoped-role-uncovered")
      expect(verdict.agent).toBe("ask-only")
      expect(verdict.denied).toEqual(["edit"])
      expect(verdict.uncovered).toEqual(["edit"])
      expect(verdict.message).toContain('"ask-only"')
      expect(verdict.message).toContain("edit")
    })
  }

  test("a wildcard-ask ruleset restricts every side-effect class and the unnamed-class marker", () => {
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("ask-all", [{ action: "*", resource: "*", effect: "ask" }]),
      frozen: undefined,
      coverage: { channels: [] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.uncovered).toEqual(["*", "edit", "shell", "read", "grep", "webfetch", "external_directory"])
  })

  test("deny-style interception never satisfies an ask class — ask needs host-owned mediation", () => {
    const scope = resolvedScope("ask-only", [allowAll, { action: "edit", resource: "*", effect: "ask" }])
    const refused = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope,
      frozen: undefined,
      coverage: { channels: [intercepting(["edit"])] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(refused.kind).toBe("refuse")
    if (refused.kind === "refuse") expect(refused.uncovered).toEqual(["edit"])

    const admitted = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope,
      frozen: undefined,
      coverage: { channels: [mediating(["edit"])] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(admitted.kind).toBe("admit")
    if (admitted.kind === "admit" && admitted.policy.posture === "resolved") {
      expect(admitted.policy.coverage).toEqual(["fs"])
    }
  })

  test("a deny class is satisfied by interception alone — mediation is the ask-class requirement, not a deny requirement", () => {
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("deny-role", [allowAll, { action: "edit", resource: "*", effect: "deny" }]),
      frozen: undefined,
      coverage: { channels: [intercepting(["edit"])] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("admit")
  })

  test("the '*' channel claim covers only the unnamed-class marker — named classes still need named claims", () => {
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("ask-all", [{ action: "*", resource: "*", effect: "ask" }]),
      frozen: undefined,
      coverage: { channels: [mediating(["*"], "catchall")] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.uncovered).toEqual(["edit", "shell", "read", "grep", "webfetch", "external_directory"])
    expect(verdict.uncovered).not.toContain("*")
  })

  test("a stored uncovered restriction refuses on continuation as scoped-role-uncovered even when the fresh read does not tighten", () => {
    const rules: readonly NativePermissionRule[] = [allowAll, { action: "edit", resource: "*", effect: "deny" }]
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", rules),
      frozen: frozenPolicy("explore", rules),
      coverage: { channels: [] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("scoped-role-uncovered")
    expect(verdict.agent).toBe("explore")
    expect(verdict.uncovered).toEqual(["edit"])
  })

  test("a stored uncovered ask refuses on continuation the same way — the inventory recomputes from frozen rules, never trusting the persisted class list", () => {
    const rules: readonly NativePermissionRule[] = [allowAll, { action: "edit", resource: "*", effect: "ask" }]
    const frozen: NativeScopePolicy = { posture: "resolved", agent: "explore", rules, denied: [], complete: true }
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", rules),
      frozen,
      coverage: { channels: [] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("scoped-role-uncovered")
    expect(verdict.uncovered).toEqual(["edit"])
  })

  test("a frozen ask carried by a mediating channel admits on continuation — the frozen policy stays the armed ceiling", () => {
    const rules: readonly NativePermissionRule[] = [allowAll, { action: "edit", resource: "*", effect: "ask" }]
    const frozen = frozenPolicy("explore", rules)
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", rules),
      frozen,
      coverage: { channels: [mediating(["edit"])] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict).toEqual({ kind: "admit", policy: frozen })
  })

  test("a frozen ask carried only by deny interception stays uncovered on continuation — mediation required", () => {
    const rules: readonly NativePermissionRule[] = [allowAll, { action: "edit", resource: "*", effect: "ask" }]
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", rules),
      frozen: frozenPolicy("explore", rules),
      coverage: { channels: [intercepting(["edit"])] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("scoped-role-uncovered")
    expect(verdict.uncovered).toEqual(["edit"])
  })

  test("a fresh ask tightening rotates when covered and refuses as role-tightened when uncovered (ADR-20A)", () => {
    const covered = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", [allowAll, { action: "edit", resource: "*", effect: "ask" }]),
      frozen: frozenPolicy("explore", [allowAll]),
      coverage: { channels: [mediating(["edit"])] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(covered.kind).toBe("rotate-for-tightened-role")
    if (covered.kind === "rotate-for-tightened-role") {
      expect(covered.newlyRestricted).toEqual(["edit"])
    }

    const uncovered = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", [allowAll, { action: "edit", resource: "*", effect: "ask" }]),
      frozen: frozenPolicy("explore", [allowAll]),
      coverage: undefined,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(uncovered.kind).toBe("refuse")
    if (uncovered.kind !== "refuse") return
    expect(uncovered.reason).toBe("role-tightened")
    expect(uncovered.uncovered).toEqual(["edit"])
  })

  test("a fresh row's no-match asks tighten past an unrestricted frozen policy — rotates when covered, refuses when uncovered", () => {
    const covered = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", [{ action: "read", resource: "*", effect: "allow" }]),
      frozen: frozenPolicy("explore", [allowAll]),
      coverage: { channels: [mediating(["edit", "shell", "read", "grep", "webfetch", "external_directory", "*"])] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(covered.kind).toBe("rotate-for-tightened-role")
    if (covered.kind === "rotate-for-tightened-role") {
      // `edit` has no match in the fresh row, but the floor re-opens project
      // CRUD, so it is not a tightened ask class.
      expect(covered.newlyRestricted).toEqual(["shell", "grep", "webfetch", "external_directory", "*"])
    }

    const uncovered = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", [{ action: "read", resource: "*", effect: "allow" }]),
      frozen: frozenPolicy("explore", [allowAll]),
      coverage: undefined,
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(uncovered.kind).toBe("refuse")
    if (uncovered.kind !== "refuse") return
    expect(uncovered.reason).toBe("role-tightened")
    expect(uncovered.uncovered).toEqual(["shell", "grep", "webfetch", "external_directory", "*"])
  })

  test("a frozen deny carried by interception admits even when the fresh read loosens it to ask — the frozen ceiling holds", () => {
    const frozen = frozenPolicy("explore", [allowAll, { action: "edit", resource: "*", effect: "deny" }])
    const verdict = decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: resolvedScope("explore", [allowAll, { action: "edit", resource: "*", effect: "ask" }]),
      frozen,
      coverage: { channels: [intercepting(["edit"])] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })
    expect(verdict).toEqual({ kind: "admit", policy: frozen })
  })

  test("foreignEffectVerdict: an armed ask never returns allow — returns ask for runtime host-bridge mediation (ADR-18A P-5)", () => {
    const rules: readonly NativePermissionRule[] = [
      allowAll,
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "shell", resource: "rm *", effect: "deny" },
    ]
    const asked = foreignEffectVerdict(rules, "read", "prod.env")
    expect(asked.kind).toBe("ask")
    expect(asked.reason).toContain("ask")
    expect(asked.reason).not.toContain("denies")
    expect(foreignEffectVerdict(rules, "read", "src/ok.ts").kind).toBe("allow")
    expect(foreignEffectVerdict(rules, "shell", "rm -rf /").kind).toBe("deny")
    // The no-match default is `ask` — never a silent allow.
    const sparse = foreignEffectVerdict([{ action: "read", resource: "*", effect: "allow" }], "shell", "ls")
    expect(sparse.kind).toBe("ask")
    expect(sparse.reason).toContain("ask")
  })
})

// NBR-08 Outcome 1, restated for the c3c196b7 dedup: "canonical
// opencode.json" at v2.3.0 is the ancestor-merged effective document, not
// the repo-physical file. ConfigDiscovery walks ancestors root->cwd
// (`fs.up`, `sources.direct` toReversed) and Config.load orders documents
// lowest->highest priority, so an ancestor document's top-level
// `permissions` flatten before the project document's own
// (packages/core/src/config/discovery.ts + config.ts at tag v2.3.0 =
// a6b15d33daf6ab7d35569f6d711fdb630b9f04e7). ConfigAgentPlugin appends that
// merged block after the built-in Agent.Info.default row, then
// `agents.<id>.permissions`; BrowserPlugin's availability marker trails;
// `session.permissions` append last inside Permission.evaluate — findLast,
// last match wins (config/plugin/agent.ts, permission.ts at the same tag).
// ANCESTOR_LAYER copies the approved parent document's permission block
// verbatim (../opencode.json since c3c196b7) as a FIXTURE — modeled, never
// read from the real filesystem — so the regression is deterministic on any
// checkout. The repo document still supplies the live project layer: any
// nearer rule the operator declares lands after the inherited block and
// must win last-match exactly as the host resolves it.
describe("NBR-08 Outcome 1: canonical opencode.json .env read allow rules in host last-match-wins order", () => {
  const HOST_BUILTIN_DEFAULT: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
  ]
  const ANCESTOR_LAYER: readonly NativePermissionRule[] = [
    { action: "read", resource: "*.env", effect: "allow" },
    { action: "read", resource: "*.env.*", effect: "allow" },
    { action: "question", resource: "*", effect: "allow" },
    { action: "subagent", resource: "*", effect: "allow" },
  ]
  const HOST_BROWSER_DENY: NativePermissionRule = { action: "browser", resource: "*", effect: "deny" }

  test("the ancestor-inherited *.env and *.env.* read allows clear the host built-in .env ask for unrestricted work while nearer project, agent and session layers keep last-match precedence", async () => {
    const configUrl = new URL("../opencode.json", import.meta.url)
    const rawConfig = (existsSync(configUrl)
      ? await Bun.file(configUrl).json()
      : {
          agents: {
            explore: {
              permissions: [{ action: "edit", resource: "*", effect: "deny" }],
            },
          },
        }) as {
      readonly permissions?: readonly NativePermissionRule[]
      readonly agents?: {
        readonly explore?: {
          readonly permissions?: readonly NativePermissionRule[]
        }
      }
    }
    // Host assembly of the effective top-level block: ancestor documents
    // first (ANCESTOR_LAYER), the project document's own permissions last.
    const configRules = [...ANCESTOR_LAYER, ...(rawConfig.permissions ?? [])]
    // Both shared env read allows reach the merged block through inheritance
    // even though the project document no longer declares them. Containment,
    // not array identity: the project's live layer legitimately carries its
    // own additional rules.
    for (const resource of ["*.env", "*.env.*"]) {
      expect(configRules).toContainEqual({ action: "read", resource, effect: "allow" })
    }
    for (const segment of [".env", ".env.local", "packages/api/.env", "packages/api/prod.env.local"]) {
      expect(scopeRuleEffect(configRules, "read", segment)).toBe("allow")
      expect(
        configRules.some(
          (rule) =>
            rule.effect === "deny" &&
            scopeWildcardMatch("read", rule.action) &&
            scopeWildcardMatch(segment, rule.resource),
        ),
      ).toBe(false)
    }
    // Existing restricted agent rows in the project document (when present; `explore`
    // was retired from opencode.json in commit 16ec9682) must not be widened.
    if (rawConfig.agents?.explore !== undefined) {
      expect(rawConfig.agents.explore.permissions?.[0]).toEqual({
        action: "edit",
        resource: "*",
        effect: "deny",
      })
    }

    const unrestrictedAgentRules = mergeEffectivePermissionRules(
      [...HOST_BUILTIN_DEFAULT, ...configRules, HOST_BROWSER_DENY],
      undefined,
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )
    expect([...restrictedActionClasses(unrestrictedAgentRules).keys()]).toEqual([])
    for (const segment of [".env", ".env.local", "packages/api/prod.env"]) {
      expect(scopeRuleEffect(unrestrictedAgentRules, "read", segment)).toBe("allow")
    }

    for (const harness of ["devin", "antigravity"] as const) {
      const verdict = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent: "build", rules: unrestrictedAgentRules },
        frozen: undefined,
        coverage: { channels: [] },
        delegatedMode: harness === "devin" ? "accept-edits" : "yolo",
        harness,
      })
      expect(verdict.kind).toBe("admit")
    }

    // Nearer layers keep last-match precedence in the host's own order: a
    // project-document rule appends after every inherited document's block,
    // an `agents.<id>` row after the whole merged top-level block, and a
    // session rule last.
    const projectDenyRules = mergeEffectivePermissionRules(
      [
        ...HOST_BUILTIN_DEFAULT,
        ...configRules,
        { action: "read", resource: "*.env.production", effect: "deny" },
        HOST_BROWSER_DENY,
      ],
      undefined,
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )
    expect(scopeRuleEffect(projectDenyRules, "read", "app.env.production")).toBe("deny")
    expect([...restrictedActionClasses(projectDenyRules).entries()]).toEqual([["read", "deny"]])

    const agentSpecificAskRules = mergeEffectivePermissionRules(
      [
        ...HOST_BUILTIN_DEFAULT,
        ...configRules,
        { action: "read", resource: "*.env.secret", effect: "ask" },
        HOST_BROWSER_DENY,
      ],
      undefined,
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )
    expect(scopeRuleEffect(agentSpecificAskRules, "read", "app.env.secret")).toBe("ask")
    expect([...restrictedActionClasses(agentSpecificAskRules).entries()]).toEqual([["read", "ask"]])

    const sessionSpecificAskRules = mergeEffectivePermissionRules(
      [...HOST_BUILTIN_DEFAULT, ...configRules, HOST_BROWSER_DENY],
      [{ action: "read", resource: "*.env.secret", effect: "ask" }],
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )
    expect(scopeRuleEffect(sessionSpecificAskRules, "read", "app.env.secret")).toBe("ask")
    expect([...restrictedActionClasses(sessionSpecificAskRules).entries()]).toEqual([["read", "ask"]])
  })
})

// Deviation 3 regression: a host that declares only the HOST DEFAULT agent
// row must admit delegation exactly like an allow-all host. The row is
// `Agent.Info.default` from the pinned host source (OpenCode v2.1.4,
// packages/schema/src/agent.ts): allow-all, then narrow `.env` asks and the
// `.env.example` allow. Read is not an uncovered restricted class — the floor
// that answers a foreign ask re-opens global reads, so admission and the ask
// boundary must read the same verdict.
describe("MH-45 deviation 3: admission reads the same floor as the ask", () => {
  const HOST_DEFAULT_AGENT_ROW: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
  ]

  const admit = (rules: readonly NativePermissionRule[]) =>
    decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "resolved", agent: "build", rules },
      frozen: undefined,
      coverage: { channels: [] },
      delegatedMode: "accept-edits",
      harness: "devin",
    })

  test("a default-config agent row admits like an allow-all row", () => {
    expect(admit(HOST_DEFAULT_AGENT_ROW).kind).toBe("admit")
  })

  test("an explicit allow-all agent row admits", () => {
    expect(admit([{ action: "*", resource: "*", effect: "allow" }]).kind).toBe("admit")
  })

  test("a host row that genuinely denies a class the floor does not reopen still refuses, naming the class", () => {
    const verdict = admit([...HOST_DEFAULT_AGENT_ROW, { action: "shell", resource: "*", effect: "deny" }])
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.reason).toBe("scoped-role-uncovered")
    expect(verdict.uncovered).toEqual(["shell"])
    expect(verdict.message).toContain("shell")
  })
})

// At OpenCode v2.2.1 `BrowserConnection.make` (packages/plugin-browser/src/
// connection.ts:26-36 at tag v2.2.1 = 3ebcf9a32c7b28f658cfee80775448929361727a)
// appends the browser tools AND their built-in skill together, after config, as
// one ordered deny pair: `{browser,*}` then `{skill, "browser"}`. Through
// v2.1.4 the plugin appended the browser rule alone. In the real host that
// signature is the last thing the post-config pipeline appends, so operator
// rules always precede it. `mergeEffectivePermissionRules` itself receives
// only the raw arrays, with no provenance bit: at that caller boundary an
// exact operator-authored copy of the trailing signature is indistinguishable
// from the host's own, and is read as availability. The guard there is the
// exact ordered suffix plus fail-closed deviations: a lone skill deny, a
// non-marker in the final slot, or a pre-tagged final rule leaves the
// availability suffix untagged. A reversed pair fails the pair signature;
// only its trailing browser marker is exempted, so the skill rule still
// refuses. Signatures match longest first, so the pair is tried before the
// v2.1.4 single marker.
describe("MH-27 host-availability: OpenCode v2.2.1 browser + browser-skill marker pair", () => {
  const HOST_DEFAULT: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
  ]
  const OPERATOR_ALLOWS: readonly NativePermissionRule[] = [
    { action: "read", resource: "*.env", effect: "allow" },
    { action: "read", resource: "*.env.*", effect: "allow" },
    { action: "question", resource: "*", effect: "allow" },
    { action: "subagent", resource: "*", effect: "allow" },
  ]
  const BROWSER_MARKER: NativePermissionRule = { action: "browser", resource: "*", effect: "deny" }
  const SKILL_MARKER: NativePermissionRule = { action: "skill", resource: "browser", effect: "deny" }
  const HOST_221_SUFFIX: readonly NativePermissionRule[] = [BROWSER_MARKER, SKILL_MARKER]

  const mergedFor = (agentRules: readonly NativePermissionRule[], sessionRules?: readonly NativePermissionRule[]) =>
    mergeEffectivePermissionRules(agentRules, sessionRules, { tagTrailingHostBrowserAvailabilityDeny: true })

  const verdictFor = (rules: readonly NativePermissionRule[], harness: "devin" | "antigravity" = "devin") =>
    decideScopeAdmission({
      floor: TEST_FLOOR,
      scope: { kind: "resolved", agent: "build", rules },
      frozen: undefined,
      coverage: { channels: [] },
      delegatedMode: harness === "devin" ? "accept-edits" : "yolo",
      harness,
    })

  test("the ordered pair is the host signature — both markers tag and both harnesses admit with no coverage channel", () => {
    const merged = mergedFor([...HOST_DEFAULT, ...OPERATOR_ALLOWS, ...HOST_221_SUFFIX])
    expect(merged.map((rule) => rule.action)).toEqual([
      "*", "read", "read", "read",
      "read", "read", "question", "subagent",
      "browser", "skill",
    ])
    expect(merged.map((rule) => rule.provenance)).toEqual([
      "role-or-operator", "role-or-operator", "role-or-operator", "role-or-operator",
      "role-or-operator", "role-or-operator", "role-or-operator", "role-or-operator",
      "host-availability", "host-availability",
    ])
    expect([...restrictedActionClasses(merged).keys()]).toEqual([])
    for (const harness of ["devin", "antigravity"] as const) {
      expect(verdictFor(merged, harness).kind).toBe("admit")
    }
  })

  test("the v2.1.4 single trailing browser marker still tags and admits — the older host signature is not regressed", () => {
    const merged = mergedFor([...HOST_DEFAULT, ...OPERATOR_ALLOWS, BROWSER_MARKER])
    expect(merged.at(-1)?.provenance).toBe("host-availability")
    expect(verdictFor(merged).kind).toBe("admit")
  })

  for (const { label, genuine, uncovered } of [
    { label: "browser:*", genuine: BROWSER_MARKER, uncovered: ["browser"] },
    { label: "skill:*", genuine: { action: "skill", resource: "*", effect: "deny" } as NativePermissionRule, uncovered: ["skill"] },
    { label: "skill:report", genuine: { action: "skill", resource: "report", effect: "deny" } as NativePermissionRule, uncovered: ["skill"] },
    { label: "skill:browser", genuine: SKILL_MARKER, uncovered: ["skill"] },
  ]) {
    test(`a genuine operator ${label} deny before the pair keeps intent and refuses, naming the class`, () => {
      const merged = mergedFor([...HOST_DEFAULT, ...OPERATOR_ALLOWS, genuine, ...HOST_221_SUFFIX])
      expect(merged.slice(-3).map((rule) => rule.provenance)).toEqual([
        "role-or-operator",
        "host-availability",
        "host-availability",
      ])
      const verdict = verdictFor(merged)
      expect(verdict.kind).toBe("refuse")
      if (verdict.kind !== "refuse") return
      expect(verdict.reason).toBe("scoped-role-uncovered")
      expect(verdict.uncovered).toEqual(uncovered)
    })
  }

  test("an unrelated rule after the pair breaks the host signature — the pair stays intent and refuses", () => {
    const merged = mergedFor([
      ...HOST_DEFAULT,
      ...OPERATOR_ALLOWS,
      ...HOST_221_SUFFIX,
      { action: "read", resource: "*.md", effect: "allow" },
    ])
    expect(merged.slice(-3).map((rule) => rule.provenance)).toEqual([
      "role-or-operator",
      "role-or-operator",
      "role-or-operator",
    ])
    const verdict = verdictFor(merged)
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.uncovered).toEqual(["browser", "skill"])
  })

  for (const { label, suffix, uncovered } of [
    {
      label: "a skill deny on resource '*' is not the built-in browser skill id",
      suffix: [BROWSER_MARKER, { action: "skill", resource: "*", effect: "deny" }] as readonly NativePermissionRule[],
      uncovered: ["browser", "skill"],
    },
    {
      label: "the markers in reverse order exempt only the browser rule",
      suffix: [SKILL_MARKER, BROWSER_MARKER] as readonly NativePermissionRule[],
      uncovered: ["skill"],
    },
    {
      label: "an ask on the browser rule is not the host's deny marker",
      suffix: [
        { action: "browser", resource: "*", effect: "ask" },
        SKILL_MARKER,
      ] as readonly NativePermissionRule[],
      uncovered: ["browser", "skill"],
    },
    {
      label: "a caller-pre-tagged second marker is never retagged",
      suffix: [BROWSER_MARKER, { ...SKILL_MARKER, provenance: "role-or-operator" }] as readonly NativePermissionRule[],
      uncovered: ["browser", "skill"],
    },
    {
      label: "a duplicated browser deny before the pair leaves the earlier rule as intent",
      suffix: [BROWSER_MARKER, BROWSER_MARKER, SKILL_MARKER] as readonly NativePermissionRule[],
      uncovered: ["browser"],
    },
  ]) {
    test(`a forged or partial marker suffix fails closed: ${label}`, () => {
      const merged = mergedFor([...HOST_DEFAULT, ...OPERATOR_ALLOWS, ...suffix])
      const verdict = verdictFor(merged)
      expect(verdict.kind).toBe("refuse")
      if (verdict.kind !== "refuse") return
      expect(verdict.uncovered).toEqual(uncovered)
    })
  }

  test("an operator-authored copy of the exact pair before the host's own pair refuses naming both classes", () => {
    const merged = mergedFor([...HOST_DEFAULT, ...OPERATOR_ALLOWS, ...HOST_221_SUFFIX, ...HOST_221_SUFFIX])
    expect(merged.slice(-4).map((rule) => rule.provenance)).toEqual([
      "role-or-operator",
      "role-or-operator",
      "host-availability",
      "host-availability",
    ])
    const verdict = verdictFor(merged)
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.uncovered).toEqual(["browser", "skill"])
  })

  test("a session deny appended after the agent-side pair is session intent and refuses", () => {
    const merged = mergedFor([...HOST_DEFAULT, ...OPERATOR_ALLOWS, ...HOST_221_SUFFIX], [
      { action: "skill", resource: "report", effect: "deny" },
    ])
    expect(merged.slice(-2).map((rule) => rule.provenance)).toEqual(["host-availability", "session"])
    expect(scopeRuleEffect(merged, "skill", "report")).toBe("deny")
    const verdict = verdictFor(merged)
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.uncovered).toEqual(["skill"])
  })

  test("a lone trailing skill:browser deny is genuine intent, never a host marker by action name", () => {
    const merged = mergedFor([...HOST_DEFAULT, ...OPERATOR_ALLOWS, SKILL_MARKER])
    expect(merged.at(-1)?.provenance).toBe("role-or-operator")
    const verdict = verdictFor(merged)
    expect(verdict.kind).toBe("refuse")
    if (verdict.kind !== "refuse") return
    expect(verdict.uncovered).toEqual(["skill"])
  })

  test("an attached browser grant appends session allows after the tagged pair and admits", () => {
    const merged = mergedFor(
      [...HOST_DEFAULT, ...OPERATOR_ALLOWS, ...HOST_221_SUFFIX],
      [
        { action: "browser", resource: "*", effect: "allow" },
        { action: "skill", resource: "browser", effect: "allow" },
      ],
    )
    expect(merged.slice(-2).map((rule) => rule.provenance)).toEqual(["session", "session"])
    expect(scopeRuleEffect(merged, "browser", "*")).toBe("allow")
    expect(scopeRuleEffect(merged, "skill", "browser")).toBe("allow")
    expect(verdictFor(merged).kind).toBe("admit")
  })

  test("availability rules are ignored, never converted to an allow — only genuine intent resolves the effect", () => {
    const sparse = mergedFor([{ action: "read", resource: "*", effect: "allow" }, ...HOST_221_SUFFIX])
    expect(scopeRuleEffect(sparse, "browser", "*")).toBe("ask")
    expect(foreignEffectVerdict(sparse, "browser", "*").kind).toBe("ask")
    expect(scopeRuleEffect(sparse, "skill", "report")).toBe("ask")
    expect(foreignEffectVerdict(sparse, "skill", "report").kind).toBe("ask")

    const hostDefault = mergedFor([...HOST_DEFAULT, ...OPERATOR_ALLOWS, ...HOST_221_SUFFIX])
    // The host default `* * allow` governs the class exactly as it does for
    // any non-marker class; the pair contributes no intent either way.
    expect(scopeRuleEffect(hostDefault, "browser", "*")).toBe("allow")

    const genuine = mergedFor([
      ...HOST_DEFAULT,
      ...OPERATOR_ALLOWS,
      { action: "skill", resource: "report", effect: "deny" },
      ...HOST_221_SUFFIX,
    ])
    expect(foreignEffectVerdict(genuine, "skill", "report").kind).toBe("deny")
  })

  test("tagTrailingHostBrowserAvailabilityDeny: false leaves the pair as caller intent", () => {
    const merged = mergeEffectivePermissionRules(
      [...HOST_DEFAULT, ...OPERATOR_ALLOWS, ...HOST_221_SUFFIX],
      undefined,
      { tagTrailingHostBrowserAvailabilityDeny: false },
    )
    expect(merged.slice(-2).map((rule) => rule.provenance)).toEqual(["role-or-operator", "role-or-operator"])
  })
})

// MH-49 (REQ-HARN-27/REQ-HARN-29; readiness verdict b3712dd): credential-narrow
// anchors join the SAME protected-deny floor as `.env`/`.aws`/`.ssh` —
// `.netrc`, `.git-credentials`, `.npmrc`, `.docker/config.json`,
// `.config/gh/hosts.yml`, `.kube/config` — evaluated only after explicit host
// rules in the approved order: host denies win, intended host allows remain
// honored, and the floor never grants on its own account. Neighbouring
// non-credential files (`.npmignore`, `.docker/` contexts, `.kube/` caches,
// `.config/gh/config.yml`) and CLI binary dirs (`~/.local/share/devin/**`)
// stay ordinary paths — the anchors are credential-narrow, never blanket dirs.
// All paths are synthetic; no real home or credential file is touched.
describe("MH-49: credential-narrow anchors join the protected-deny floor", () => {
  const HOME = "/home/synthetic-operator"
  const CREDENTIAL_FILES = [
    ".netrc",
    ".git-credentials",
    ".npmrc",
    ".docker/config.json",
    ".config/gh/hosts.yml",
    ".kube/config",
    ".vault-token",
    ".pypirc",
    ".config/gcloud/credentials.db",
    ".config/gcloud/application_default_credentials.json",
    ".azure/accessTokens.json",
    ".azure/msal_token_cache.json",
  ] as const

  const decide = (action: string, resource: string, rules: readonly NativePermissionRule[] = []) =>
    decideForeignPermission({ rules, floor: TEST_FLOOR, action, resources: [resource] })

  for (const file of CREDENTIAL_FILES) {
    test(`read ~/${file} — the global-read allowance stops at the anchor`, () => {
      expect(decide("read", `${HOME}/${file}`)).toEqual({ effect: "ask", reason: "protected-anchor" })
    })

    test(`edit ${file} — relative and in-project absolute write forms ask identically`, () => {
      expect(decide("edit", file)).toEqual({ effect: "ask", reason: "protected-anchor" })
      expect(decide("edit", `${TEST_FLOOR.cwd}/${file}`)).toEqual({ effect: "ask", reason: "protected-anchor" })
      expect(decide("edit", `${HOME}/${file}`)).toEqual({ effect: "ask", reason: "protected-anchor" })
    })
  }

  test("one credential resource in a multi-resource ask requires ask for the whole gate — protected anchor never dilutes", () => {
    const verdict = decideForeignPermission({
      rules: [],
      floor: TEST_FLOOR,
      action: "read",
      resources: ["src/index.ts", `${HOME}/.netrc`],
    })
    expect(verdict).toEqual({ effect: "ask", reason: "protected-anchor" })
  })

  test("explicit host rules keep their order over the floor — deny wins, allow is honored, ask asks", () => {
    expect(
      decide("read", `${HOME}/.netrc`, [{ action: "read", resource: "**/.netrc", effect: "deny" }]),
    ).toEqual({ effect: "deny", reason: "host-deny" })
    expect(
      decide("read", `${HOME}/.netrc`, [{ action: "read", resource: "**/.netrc", effect: "allow" }]),
    ).toEqual({ effect: "allow", reason: "host-rule-allow" })
    expect(
      decide("read", `${HOME}/.netrc`, [{ action: "read", resource: "**/.netrc", effect: "ask" }]),
    ).toEqual({ effect: "ask", reason: "host-rule-ask" })
    expect(
      decide("read", `${HOME}/.azure/accessTokens.json`, [
        { action: "read", resource: "**/.azure/accessTokens.json", effect: "deny" },
      ]),
    ).toEqual({ effect: "deny", reason: "host-deny" })
    expect(
      decide("read", `${HOME}/.azure/accessTokens.json`, [
        { action: "read", resource: "**/.azure/accessTokens.json", effect: "allow" },
      ]),
    ).toEqual({ effect: "allow", reason: "host-rule-allow" })
  })

  test("credential-narrow anchors do not swallow neighbouring ordinary paths", () => {
    for (const ordinary of [
      `${HOME}/.npmignore`,
      `${HOME}/.docker/contexts/meta/context.json`,
      `${HOME}/.kube/cache/discovery/cluster.json`,
      `${HOME}/.config/gh/config.yml`,
      `${HOME}/.azure/config`,
      `${HOME}/.azure/logs/telemetry.log`,
      `${HOME}/.config/gcloud/configurations/config_default`,
      `${HOME}/.config/gcloud/logs/last.log`,
      `${HOME}/.local/share/devin/bin/devin`,
    ]) {
      expect(decide("read", ordinary)).toEqual({ effect: "allow", reason: "global-read" })
    }
    // Write forms stay on their ordinary verdicts too — `.local` binary dirs
    // are not project-subtree so they keep the no-rule ask, while in-project
    // non-credential writes keep the project-subtree allowance.
    expect(decide("edit", `${HOME}/.local/share/devin/bin/devin`)).toEqual({ effect: "ask", reason: "no-permission-rule" })
    expect(decide("edit", ".npmignore")).toEqual({ effect: "allow", reason: "project-subtree" })
  })

  test("positive controls — ordinary project read and non-sensitive project write stay allowed", () => {
    expect(decide("read", "src/scope-admission.ts")).toEqual({ effect: "allow", reason: "global-read" })
    expect(decide("edit", "src/scope-admission.ts")).toEqual({ effect: "allow", reason: "project-subtree" })
  })

  test("shell commands touching a credential anchor also trigger protected-anchor ask (ADR-18A M-1)", () => {
    expect(decide("shell", `${HOME}/.netrc`)).toEqual({ effect: "ask", reason: "protected-anchor" })
  })

  test("pre-existing protected anchors downgrade to ask-first (ADR-18A P-1)", () => {
    for (const anchored of [`${HOME}/.env`, `${HOME}/.aws/credentials`, `${HOME}/.ssh/id_ed25519`]) {
      expect(decide("read", anchored)).toEqual({ effect: "ask", reason: "protected-anchor" })
    }
  })
})

// MH-87 (REQ-HM-08): the approved compatibility exception — a binding that
// predates the `harnessPolicy` pin is historical and stays on the legacy
// asserted path; it is never retroactively upgraded from a later serving
// artifact. Only a NEW target may qualify as Harness-owned, and only when
// the profile-declared evidence names the serving engine's own measured
// identity.
describe("scope-admission: Harness-owned policy qualification (MH-87)", () => {
  const measured: ArtifactIdentity = {
    path: "/opt/antigravity/bin/agy_acp_server.par",
    realpath: "/opt/antigravity/bin/agy_acp_server.par",
    sha256: "a".repeat(64),
    dependencies: [],
  }
  const engineStamp: CatalogBinaryStamp = {
    path: measured.path,
    version: "1.4.3",
    identity: measured,
  }
  const profileEvidence: HarnessOwnedPolicyEvidence = {
    harness: "antigravity",
    acpBinary: measured,
    evidence: "profile-declared: antigravity owns the permission policy of its selected executable",
  }

  test("a historical binding with no harnessPolicy pin remains legacy — never upgraded from a later serving artifact", () => {
    const verdict = harnessPolicyAdmission({
      harness: "antigravity",
      evidence: profileEvidence,
      engineStamp,
      target: { kind: "binding", pin: undefined },
      explicitRestrictions: new Map(),
      admittedRestrictions: new Map(),
    })
    expect(verdict).toEqual({ kind: "legacy" })
  })

  test("a matching pin without a qualification record stays legacy — the pin names the artifact, it does not qualify it", () => {
    const verdict = harnessPolicyAdmission({
      harness: "antigravity",
      evidence: undefined,
      engineStamp,
      target: { kind: "binding", pin: { harness: "antigravity", acpBinary: measured } },
      explicitRestrictions: new Map(),
      admittedRestrictions: new Map(),
    })
    expect(verdict).toEqual({ kind: "legacy" })
  })

  test("a matching pin with its matching qualification record stays harness-owned", () => {
    const verdict = harnessPolicyAdmission({
      harness: "antigravity",
      evidence: profileEvidence,
      engineStamp,
      target: { kind: "binding", pin: { harness: "antigravity", acpBinary: measured } },
      explicitRestrictions: new Map(),
      admittedRestrictions: new Map(),
    })
    expect(verdict).toEqual({ kind: "harness-owned" })
  })

  test("a new qualified target with the matching measured identity is harness-owned; a different identity stays legacy", () => {
    const qualified = harnessPolicyAdmission({
      harness: "antigravity",
      evidence: profileEvidence,
      engineStamp,
      target: { kind: "new" },
      explicitRestrictions: new Map(),
      admittedRestrictions: new Map(),
    })
    expect(qualified).toEqual({ kind: "harness-owned" })

    const drifted = harnessPolicyAdmission({
      harness: "antigravity",
      evidence: { ...profileEvidence, acpBinary: { ...measured, sha256: "b".repeat(64) } },
      engineStamp,
      target: { kind: "new" },
      explicitRestrictions: new Map(),
      admittedRestrictions: new Map(),
    })
    expect(drifted).toEqual({ kind: "legacy" })
  })
})
