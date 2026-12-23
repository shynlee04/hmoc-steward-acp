import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import {
  FOREIGN_ASK_TOKEN_META,
  createForeignPermissionMediator,
  decideStagedScope,
  foreignAskRegistryFor,
  type ForeignAskStage,
  type ForeignPermissionEvaluation,
  type ForeignPermissionOp,
} from "../src/opencode/foreign-permission"
import { foreignPermissionFloor } from "../src/core/permission-policy"

// MH-45 (REQ-HARN-29): the evaluate hook behind the brokered foreign ask.
// Every mutation the hook makes is gated on a live token whose staged
// (sessionID, action, resources, op) tuple equals the evaluation's — an
// untokened, unstaged or mismatched evaluation is never the floor's to
// answer, and a host-decided effect is never rewritten.
describe("MH-45 broker: the foreign-permission evaluate hook answers only verified asks", () => {
  const cwd = process.cwd()
  const stage = (overrides: Partial<ForeignAskStage> = {}): ForeignAskStage => ({
    sessionID: "ses_child",
    agent: "build",
    action: "edit",
    resources: ["src/acp.ts"],
    op: "write",
    rules: [],
    ...overrides,
  })
  const evaluationFor = (staged: ForeignAskStage, token?: string, overrides: Partial<ForeignPermissionEvaluation> = {}): ForeignPermissionEvaluation => ({
    sessionID: staged.sessionID,
    agent: staged.agent,
    action: staged.action,
    resources: [...staged.resources],
    effect: "ask",
    ...(token === undefined ? {} : { metadata: { [FOREIGN_ASK_TOKEN_META]: token } }),
    ...overrides,
  })

  test("a reloaded workspace can evaluate a staged ask through an equivalent directory name", () => {
    const root = mkdtempSync(join(tmpdir(), "foreign-ask-workspace-"))
    try {
      const workspace = join(root, "workspace")
      const alias = join(root, "alias")
      mkdirSync(workspace)
      symlinkSync(workspace, alias, "junction")
      const parent = createForeignPermissionMediator({ cwd: workspace, registry: foreignAskRegistryFor(workspace) })
      const reloaded = createForeignPermissionMediator({ cwd: alias, registry: foreignAskRegistryFor(`${alias}/./`) })
      const staged = stage({ resources: [join(workspace, "src", "fixture.ts")] })
      const token = parent.stage(staged)
      try {
        const evaluation = evaluationFor(staged, token)
        reloaded.evaluate(evaluation)
        expect(reloaded.evaluateWitnessed(token)).toBe(true)
      } finally {
        parent.unstage(token)
      }
      expect(foreignAskRegistryFor(root)).not.toBe(foreignAskRegistryFor(workspace))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("an evaluation without a token, with an unknown token, or after unstage stays ask", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const noToken = evaluationFor(stage())
    mediator.evaluate(noToken)
    expect(noToken.effect).toBe("ask")

    const unknown = evaluationFor(stage(), "hmtk_not-minted")
    mediator.evaluate(unknown)
    expect(unknown.effect).toBe("ask")

    const token = mediator.stage(stage())
    mediator.unstage(token)
    const unstaged = evaluationFor(stage(), token)
    mediator.evaluate(unstaged)
    expect(unstaged.effect).toBe("ask")
    expect(mediator.size()).toBe(0)
  })

  test("a live token whose tuple mismatches on session, action or resources never mutates the effect", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const staged = stage()
    const token = mediator.stage(staged)

    for (const overrides of [
      { sessionID: "ses_other" },
      { action: "read" },
      { resources: ["src/other.ts"] },
      { resources: ["src/acp.ts", "extra.ts"] },
    ] as const) {
      const evaluation = evaluationFor(staged, token, overrides)
      mediator.evaluate(evaluation)
      expect(evaluation.effect).toBe("ask")
    }
  })

  test("a forged partial overlap refuses: a staged two-resource tuple never answers an evaluation sharing only one positional resource", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const staged = stage({ resources: ["src/acp.ts", "src/engine-port.ts"] })
    const token = mediator.stage(staged)

    // One staged resource plus one the gate never verified — tuple
    // equality is total and positional, so the floor's allow on the
    // staged pair must stay out of reach of the forged second resource.
    const forged = evaluationFor(staged, token, {
      resources: ["src/acp.ts", join(homedir(), "mh54-forged.ts")],
    })
    mediator.evaluate(forged)
    expect(forged.effect).toBe("ask")

    const permuted = evaluationFor(staged, token, {
      resources: ["src/engine-port.ts", "src/acp.ts"],
    })
    mediator.evaluate(permuted)
    expect(permuted.effect).toBe("ask")
  })

  test("a live token never mutates a decided allow or deny — the host's verdict stands", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const staged = stage()
    const token = mediator.stage(staged)

    const denied = evaluationFor(staged, token, { effect: "deny" })
    mediator.evaluate(denied)
    expect(denied.effect).toBe("deny")

    const allowed = evaluationFor(staged, token, { effect: "allow" })
    mediator.evaluate(allowed)
    expect(allowed.effect).toBe("allow")
  })

  test("a staged explicit host ask is never upgraded by the floor, while rule silence still floors", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const explicitAsk = stage({ rules: [{ action: "edit", resource: "*", effect: "ask" }] })
    const askEval = evaluationFor(explicitAsk, mediator.stage(explicitAsk))
    mediator.evaluate(askEval)
    expect(askEval.effect).toBe("ask")

    const silent = stage({ rules: [] })
    const floorEval = evaluationFor(silent, mediator.stage(silent))
    mediator.evaluate(floorEval)
    expect(floorEval.effect).toBe("allow")
  })

  test("floor: a verified project-subtree edit allows; a verified global read allows", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const edit = stage()
    const editToken = mediator.stage(edit)
    const editEval = evaluationFor(edit, editToken)
    mediator.evaluate(editEval)
    expect(editEval.effect).toBe("allow")

    const outsideRead = join(homedir(), "mh45-outside-read.txt")
    const read = stage({ action: "read", resources: [outsideRead], op: "read" })
    const readToken = mediator.stage(read)
    const readEval = evaluationFor(read, readToken)
    mediator.evaluate(readEval)
    expect(readEval.effect).toBe("allow")
  })

  test("floor pairing: external_directory allows only under a verified read op — write and other ops stay ask", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const glob = [`${join(homedir(), "mh45-ext")}/*`]

    const pairedRead = stage({ action: "external_directory", resources: glob, op: "read" })
    const readEval = evaluationFor(pairedRead, mediator.stage(pairedRead))
    mediator.evaluate(readEval)
    expect(readEval.effect).toBe("allow")

    for (const op of ["write", "other"] as const) {
      const staged = stage({ action: "external_directory", resources: glob, op })
      const evaluation = evaluationFor(staged, mediator.stage(staged))
      mediator.evaluate(evaluation)
      expect(evaluation.effect).toBe("ask")
    }
  })

  test("floor pairing: an edit resource staged under a read op stays ask — the op is verified, not trusted", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const outside = join(homedir(), "mh45-outside-edit.txt")
    const staged = stage({ action: "edit", resources: [outside], op: "read" })
    const evaluation = evaluationFor(staged, mediator.stage(staged))
    mediator.evaluate(evaluation)
    expect(evaluation.effect).toBe("ask")
  })

  test("floor: protected anchors downgrade to ask on reads and edits — .env, nested env, and ~/.ssh", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    for (const [action, op, resource] of [
      ["read", "read", ".env"],
      ["read", "read", "config/.env.local"],
      ["edit", "write", ".env"],
      ["read", "read", join(homedir(), ".ssh", "id_rsa")],
      ["read", "read", join(homedir(), ".aws", "credentials")],
    ] as const) {
      const staged = stage({ action, resources: [resource], op: op as ForeignPermissionOp })
      const evaluation = evaluationFor(staged, mediator.stage(staged))
      mediator.evaluate(evaluation)
      expect(evaluation.effect).toBe("ask")
    }
  })

  test("Windows AppData state remains protected under a blanket host allow", () => {
    const mediator = createForeignPermissionMediator({ cwd: "C:\\work", platform: "win32" })
    for (const area of ["Roaming", "Local"]) {
      for (const stateDirectory of ["OpenCode", "hivemind-steward-oc-devin", "hmoc-steward-acp"]) {
        const root = `C:\\Users\\Example User\\AppData\\${area}\\${stateDirectory}`
        for (const resource of [root, `${root}\\state.json`]) {
          const staged = stage({
            action: "read",
            resources: [resource],
            op: "read",
            rules: [{ action: "*", resource: "*", effect: "allow" }],
          })
          const evaluation = evaluationFor(staged, mediator.stage(staged), { effect: "allow" })
          mediator.evaluate(evaluation)
          expect(evaluation.effect).toBe("ask")
        }
      }
    }
  })

  test("quoted and nested shell operands honor the protected anchor before a blanket allow", () => {
    const mediator = createForeignPermissionMediator({ cwd, platform: "linux" })
    const decide = (command: string) => {
      const staged = stage({
        action: "shell",
        resources: [command],
        op: "other",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      })
      const evaluation = evaluationFor(staged, mediator.stage(staged), { effect: "allow" })
      mediator.evaluate(evaluation)
      return evaluation.effect
    }
    for (const command of [
      "sh -c 'printf %s .env'",
      "sh -c 'printf %s ~/.ssh/fixture'",
      "printf %s `printf %s .env`",
      "python -c \"print('.env')\"",
      String.raw`sh -c "printf %s \".env\""`,
      "printf %s '~/Library/Application Support/opencode/config.json'",
    ]) {
      expect(decide(command)).toBe("ask")
    }
    expect(decide("sh -c 'printf %s ./docs/example.txt'")).toBe("allow")
  })

  test("a staged host deny is attributed to the host rule while protected anchors default to ask (CS-DBG-01 / ADR-18A)", () => {
    const mediator = createForeignPermissionMediator({ cwd })

    const hostDenied = stage({ rules: [{ action: "edit", resource: "*", effect: "deny" }] })
    const hostEval = evaluationFor(hostDenied, mediator.stage(hostDenied))
    mediator.evaluate(hostEval)
    expect(hostEval.effect).toBe("deny")
    expect(hostEval.message).toBe("the host permission rules deny edit on src/acp.ts (host rule)")

    const anchored = stage({ action: "read", resources: [".env"], op: "read" })
    const anchorEval = evaluationFor(anchored, mediator.stage(anchored))
    mediator.evaluate(anchorEval)
    expect(anchorEval.effect).toBe("ask")
  })

  test("floor: shell and unknown actions stay ask — no class is inferred from a title", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    for (const action of ["shell", "devin-devin-publish", "webfetch"]) {
      const staged = stage({ action, resources: ["make test"], op: "other" })
      const evaluation = evaluationFor(staged, mediator.stage(staged))
      mediator.evaluate(evaluation)
      expect(evaluation.effect).toBe("ask")
    }
  })

  test("floor: an out-of-subtree edit stays ask; an inside-subtree read answers global-read", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const outsideEdit = stage({ action: "edit", resources: [join(homedir(), "mh45-ext-edit.txt")], op: "write" })
    const editEval = evaluationFor(outsideEdit, mediator.stage(outsideEdit))
    mediator.evaluate(editEval)
    expect(editEval.effect).toBe("ask")

    const insideRead = stage({ action: "read", resources: ["package.json"], op: "read" })
    const readEval = evaluationFor(insideRead, mediator.stage(insideRead))
    mediator.evaluate(readEval)
    expect(readEval.effect).toBe("allow")
  })

  test("policy: a staged deny refuses the residual ask; a staged allow answers it; the floor beats a staged deny", () => {
    const mediator = createForeignPermissionMediator({ cwd })

    const outside = join(homedir(), "mh45-policy.txt")
    const denyStaged = stage({ action: "edit", resources: [outside], op: "write", policy: "deny" })
    const denyEval = evaluationFor(denyStaged, mediator.stage(denyStaged))
    mediator.evaluate(denyEval)
    expect(denyEval.effect).toBe("deny")

    const allowStaged = stage({ action: "edit", resources: [outside], op: "write", policy: "allow" })
    const allowEval = evaluationFor(allowStaged, mediator.stage(allowStaged))
    mediator.evaluate(allowEval)
    expect(allowEval.effect).toBe("allow")

    // The floor is consulted before the staged policy — a deny policy can
    // never claw back a subtree edit the floor authorizes (parity with the
    // retired ask-time replica, where the policy answered residual asks only).
    const floorFirst = stage({ policy: "deny" })
    const floorEval = evaluationFor(floorFirst, mediator.stage(floorFirst))
    mediator.evaluate(floorEval)
    expect(floorEval.effect).toBe("allow")
  })

  test("clear() empties the registry — teardown leaves no live token to answer a replay", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const staged = stage()
    const token = mediator.stage(staged)
    mediator.clear()
    const evaluation = evaluationFor(staged, token)
    mediator.evaluate(evaluation)
    expect(evaluation.effect).toBe("ask")
  })

  // ND-53 next evidence: hook-entry is witnessed on the ask's own staged
  // record, so the discriminator survives until the driver reads it and dies
  // with the ask. The assertions are the observable facts (isolation +
  // lifetime), not a required storage shape.
  test("evaluate-entry is witnessed per token, isolated from other asks, and released with unstage (ND-53 next evidence)", () => {
    const registry = new Map<string, ForeignAskStage>()
    const liveGeneration = createForeignPermissionMediator({ cwd, registry })
    const retiredGeneration = createForeignPermissionMediator({ cwd, registry })

    const stagedA = stage({ sessionID: "ses_child_a" })
    const tokenA = retiredGeneration.stage(stagedA)
    const stagedB = stage({ sessionID: "ses_child_b" })
    const tokenB = retiredGeneration.stage(stagedB)

    // A retired generation staged it; only the live generation's hook fires.
    liveGeneration.evaluate(evaluationFor(stagedA, tokenA))
    expect(liveGeneration.evaluateWitnessed(tokenA)).toBe(true)
    // Another live ask's evaluation never marks this token.
    expect(liveGeneration.evaluateWitnessed(tokenB)).toBe(false)

    // A tuple mismatch still proves hook entry — the witness is entry, not
    // a floor verdict — while the effect stays untouched.
    const mismatched = evaluationFor(stagedB, tokenB, { sessionID: "ses_other" })
    liveGeneration.evaluate(mismatched)
    expect(mismatched.effect).toBe("ask")
    expect(liveGeneration.evaluateWitnessed(tokenB)).toBe(true)

    // Unstage is the ask's own end: no ghost witness outlives it.
    retiredGeneration.unstage(tokenA)
    expect(liveGeneration.evaluateWitnessed(tokenA)).toBe(false)
    expect(liveGeneration.evaluateWitnessed(tokenB)).toBe(true)

    // An unknown token never borrows another ask's witness.
    expect(liveGeneration.evaluateWitnessed("hmtk_never-staged")).toBe(false)
    retiredGeneration.unstage(tokenB)
    expect(liveGeneration.size()).toBe(0)
    expect(liveGeneration.evaluateWitnessed(tokenB)).toBe(false)
  })

  // ND-53 acceptance 6: the witness asks whether the hook was invoked
  // carrying this staged token — not whether the hook had policy work left
  // to do. A host that already decided allow or deny still proves entry,
  // and its verdict and message stay byte-identical.
  test("a decided allow or deny still witnesses hook entry while the host verdict stays untouched (ND-53)", () => {
    const mediator = createForeignPermissionMediator({ cwd })

    const allowStaged = stage({ sessionID: "ses_child_decided_allow" })
    const allowToken = mediator.stage(allowStaged)
    const decidedAllow = evaluationFor(allowStaged, allowToken, { effect: "allow", message: "host allow" })
    mediator.evaluate(decidedAllow)
    expect(mediator.evaluateWitnessed(allowToken)).toBe(true)
    expect(decidedAllow.effect).toBe("allow")
    expect(decidedAllow.message).toBe("host allow")

    const denyStaged = stage({ sessionID: "ses_child_decided_deny" })
    const denyToken = mediator.stage(denyStaged)
    const decidedDeny = evaluationFor(denyStaged, denyToken, { effect: "deny", message: "host deny" })
    mediator.evaluate(decidedDeny)
    expect(mediator.evaluateWitnessed(denyToken)).toBe(true)
    expect(decidedDeny.effect).toBe("deny")
    expect(decidedDeny.message).toBe("host deny")

    // No token, and a token released before any evaluation: still no witness.
    mediator.evaluate(evaluationFor(stage({ sessionID: "ses_child_no_token" })))
    const released = mediator.stage(stage({ sessionID: "ses_child_released" }))
    mediator.unstage(released)
    mediator.evaluate(evaluationFor(stage({ sessionID: "ses_child_released" }), released))
    expect(mediator.evaluateWitnessed(released)).toBe(false)
  })

  // ND-53 acceptance 6: the witness belongs to one ask. A new stage must
  // mint a fresh record — a runtime `witnessed` extra copied by the stage
  // spread (a re-staged registry record, or a caller variable carrying the
  // private key) can never pre-witness an ask that was never evaluated.
  test("a fresh stage resets the private witness — no inherited entry flag (ND-53)", () => {
    const registry = new Map<string, ForeignAskStage>()
    const mediator = createForeignPermissionMediator({ cwd, registry })

    const first = stage({ sessionID: "ses_child_first" })
    const firstToken = mediator.stage(first)
    mediator.evaluate(evaluationFor(first, firstToken))
    expect(mediator.evaluateWitnessed(firstToken)).toBe(true)

    const restaged = mediator.stage(registry.get(firstToken)!)
    expect(mediator.evaluateWitnessed(restaged)).toBe(false)
    expect(mediator.evaluateWitnessed(firstToken)).toBe(true)

    const polluted: ForeignAskStage & { witnessed: boolean } = {
      ...stage({ sessionID: "ses_child_polluted" }),
      witnessed: true,
    }
    const pollutedToken = mediator.stage(polluted)
    expect(mediator.evaluateWitnessed(pollutedToken)).toBe(false)

    mediator.evaluate(evaluationFor(polluted, pollutedToken))
    expect(mediator.evaluateWitnessed(pollutedToken)).toBe(true)
  })

  test("enforceStagedScope flips host allow to child deny/ask while direct root asks keep host allow intact", () => {
    const mediator = createForeignPermissionMediator({ cwd })

    // Child deny beats parent allow AND beats forceAsk.
    const childDeny = stage({
      sessionID: "ses_parent_card",
      agent: "devin-delegate",
      action: "shell",
      resources: ["echo blocked"],
      op: "other",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
      enforceStagedScope: true,
      forceAsk: true,
    })
    const denyEval = evaluationFor(childDeny, mediator.stage(childDeny), { effect: "allow" })
    mediator.evaluate(denyEval)
    expect(denyEval.effect).toBe("deny")
    expect(denyEval.message).toBe("the host permission rules deny shell on echo blocked (host rule)")

    // Child ask downgrades parent allow -> ask.
    const childAsk = stage({
      sessionID: "ses_parent_card",
      agent: "devin-delegate",
      action: "shell",
      resources: ["echo ask"],
      op: "other",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
      enforceStagedScope: true,
    })
    const askEval = evaluationFor(childAsk, mediator.stage(childAsk), { effect: "allow" })
    mediator.evaluate(askEval)
    expect(askEval.effect).toBe("ask")

    // Child external_directory deny flips parent allow -> deny.
    const extDeny = stage({
      sessionID: "ses_parent_card",
      agent: "devin-delegate",
      action: "external_directory",
      resources: [`${join(homedir(), "ext")}/*`],
      op: "write",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "external_directory", resource: "*", effect: "deny" },
      ],
      enforceStagedScope: true,
    })
    const extDenyEval = evaluationFor(extDeny, mediator.stage(extDeny), { effect: "allow" })
    mediator.evaluate(extDenyEval)
    expect(extDenyEval.effect).toBe("deny")

    // Control: direct root ask (enforceStagedScope unset) preserves host PermissionTable allow.
    const directRoot = stage({
      sessionID: "ses_root",
      action: "shell",
      resources: ["echo allowed-by-table"],
      op: "other",
      rules: [{ action: "shell", resource: "*", effect: "ask" }],
    })
    const rootEval = evaluationFor(directRoot, mediator.stage(directRoot), { effect: "allow" })
    mediator.evaluate(rootEval)
    expect(rootEval.effect).toBe("allow")
  })

  test("enforceStagedScope and decideStagedScope preserve unmatched external_directory ask for allowlist-only children and avoid edit:deny false-denial on op=other while still denying protected anchors", () => {
    const mediator = createForeignPermissionMediator({ cwd })
    const floor = foreignPermissionFloor(cwd)
    const outsideGlob = [`${join(homedir(), "acp-v2-16-outside")}/*`]
    const sshGlob = [`${join(homedir(), ".ssh")}/*`]

    // 1. Allowlist-only child (`[edit:* allow, shell:* allow]`, no `*:*`, no `external_directory`):
    //    unmatched external_directory stays `ask` for write and other ops (never auto-allowed by `edit:* allow`).
    const allowlistRules = [
      { action: "edit", resource: "*", effect: "allow" as const },
      { action: "shell", resource: "*", effect: "allow" as const },
    ]
    for (const op of ["write", "other"] as const) {
      const staged = stage({
        sessionID: "ses_parent_card",
        agent: "devin-delegate",
        action: "external_directory",
        resources: outsideGlob,
        op,
        rules: allowlistRules,
        enforceStagedScope: true,
      })
      const evaluation = evaluationFor(staged, mediator.stage(staged), { effect: "allow" })
      mediator.evaluate(evaluation)
      expect(evaluation.effect).toBe("ask")
    }

    // Allowlist-only `read:* allow` (no `*:*`, no `external_directory`) also never auto-allows unmatched external_directory;
    // empty rules (`[]`) still allow via the global-read floor when `op === "read"`.
    const readAllowlist = stage({
      sessionID: "ses_parent_card",
      agent: "devin-delegate",
      action: "external_directory",
      resources: outsideGlob,
      op: "read",
      rules: [{ action: "read", resource: "*", effect: "allow" }],
      enforceStagedScope: true,
    })
    const readAllowlistEval = evaluationFor(readAllowlist, mediator.stage(readAllowlist), { effect: "allow" })
    mediator.evaluate(readAllowlistEval)
    expect(readAllowlistEval.effect).toBe("ask")

    expect(
      decideStagedScope({
        rules: [],
        floor,
        action: "external_directory",
        op: "read",
        resources: outsideGlob,
      }),
    ).toEqual({ effect: "allow", reason: "global-read" })

    // 2. Narrowed reviewer rules (`[*:* allow, edit:* deny, shell:* ask]`):
    //    `external_directory` with `op: "other"` on a non-anchor path MUST NOT false-deny on `edit:* deny`,
    //    while `op: "write"` still denies and protected anchors (`~/.ssh/*`) stay denied.
    const reviewerRules = [
      { action: "*", resource: "*", effect: "allow" as const },
      { action: "edit", resource: "*", effect: "deny" as const },
      { action: "shell", resource: "*", effect: "ask" as const },
    ]
    const shellExternal = stage({
      sessionID: "ses_parent_card",
      agent: "devin-delegate",
      action: "external_directory",
      resources: outsideGlob,
      op: "other",
      rules: reviewerRules,
      enforceStagedScope: true,
    })
    const shellExternalEval = evaluationFor(shellExternal, mediator.stage(shellExternal), { effect: "allow" })
    mediator.evaluate(shellExternalEval)
    expect(shellExternalEval.effect).toBe("allow")

    const writeExternal = stage({
      sessionID: "ses_parent_card",
      agent: "devin-delegate",
      action: "external_directory",
      resources: outsideGlob,
      op: "write",
      rules: reviewerRules,
      enforceStagedScope: true,
    })
    const writeExternalEval = evaluationFor(writeExternal, mediator.stage(writeExternal), { effect: "allow" })
    mediator.evaluate(writeExternalEval)
    expect(writeExternalEval.effect).toBe("deny")

    // Protected anchors stay denied even on `op: "other"` (both with `*:* allow` and allowlist-only `edit:* deny`).
    expect(
      decideStagedScope({
        rules: reviewerRules,
        floor,
        action: "external_directory",
        op: "other",
        resources: sshGlob,
      }).effect,
    ).toBe("deny")
    expect(
      decideStagedScope({
        rules: [
          { action: "edit", resource: "*", effect: "deny" },
          { action: "shell", resource: "*", effect: "ask" },
        ],
        floor,
        action: "external_directory",
        op: "other",
        resources: sshGlob,
      }).effect,
    ).toBe("deny")

    // Parity with mediator protected-anchor handling when `directDecision.effect === "allow"` (ADR-18A ask-first):
    expect(
      decideStagedScope({
        rules: [{ action: "*", resource: "*", effect: "allow" }],
        floor,
        action: "external_directory",
        op: "other",
        resources: sshGlob,
      }),
    ).toEqual({ effect: "ask", reason: "protected-anchor" })
    expect(
      decideStagedScope({
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
        floor,
        action: "external_directory",
        op: "other",
        resources: sshGlob,
      }),
    ).toEqual({ effect: "ask", reason: "host-rule-ask" })
  })

  test("enforceStagedScope lets staged external_directory deny override a protected-anchor ask when evaluation starts as allow", () => {
    const mediator = createForeignPermissionMediator({ cwd, platform: "linux" })
    const sshResources = ["/home/user/.ssh/*"]
    const rules = [
      { action: "read", resource: "**/.ssh/*", effect: "ask" as const },
      { action: "external_directory", resource: "*", effect: "deny" as const },
    ]

    const staged = stage({
      sessionID: "ses_parent_card",
      agent: "devin-delegate",
      action: "external_directory",
      resources: sshResources,
      op: "read",
      rules,
      enforceStagedScope: true,
    })
    const enforcedEval = evaluationFor(staged, mediator.stage(staged), { effect: "allow" })
    mediator.evaluate(enforcedEval)
    expect(enforcedEval.effect).toBe("deny")
    expect(enforcedEval.message).toBe("the host permission rules deny external_directory on /home/user/.ssh/* (host rule)")

    // Without enforceStagedScope, standalone protected-anchor handling still downgrades host allow -> ask.
    const direct = stage({
      sessionID: "ses_root",
      action: "external_directory",
      resources: sshResources,
      op: "read",
      rules,
    })
    const directEval = evaluationFor(direct, mediator.stage(direct), { effect: "allow" })
    mediator.evaluate(directEval)
    expect(directEval.effect).toBe("ask")
  })
})
