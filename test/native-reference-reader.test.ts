// MH-47 host-native reference reader (SPEC amendment 2026-10-25): a foreign
// parent delegates a declared-reference read to a qualified host-native role
// through the existing `delegate` `{agent:<id>}` target — the unchanged host
// builtin `subagent` under host permissions and the role's configured model.
// The custom delegation facade is quarantined, so the builtin is the only
// carrier and its declared schema is the only transport contract. Refused
// reader requests surface `reference-roots-unavailable` with an actionable
// reason in the visible delegate result and journal. Fixture proof only: no
// host permission boundary, vendor process or qualified-role enforcement runs
// here.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { BRIDGE_FENCE, parseBridgeDirective } from "../src/opencode/bridge/directive"
import {
  BRIDGE_FOREIGN_TOOL,
  admit,
  planTurnEmit,
  type BridgeCatalog,
  type BridgeNonceIndex,
} from "../src/opencode/bridge/request"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { scopeWildcardMatch } from "../src/core/permission-policy"
import { isAbsolutePathToken, resolveCrossOsEnv, resolveOsDirs, type CrossOsEnv } from "../src/cross-os-platform"
import { bridgeCatalogPort, type BridgeCatalogHost } from "../src/delegation/server"
import matter from "gray-matter"
import { fakeEngineSpawn } from "./support/engine"
import { nativeProviderOptionsNative } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"
import { devinProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"

const REFERENCE_ROOTS_UNAVAILABLE = "reference-roots-unavailable"

// The one carrier the quarantine leaves: the host builtin. The retired
// custom delegation facade is not registered, so a catalog can never
// advertise it.
const HOST_SUBAGENT = "subagent"

const fence = (body: unknown): string => `\`\`\`${BRIDGE_FENCE}\n${JSON.stringify(body)}\n\`\`\``

const index = (owners: Record<string, string> = { N1: "ses_parent" }): BridgeNonceIndex => ({
  owner: (nonce) => owners[nonce],
  consumed: () => false,
  consume: () => {},
})

const catalog = (overrides: Partial<BridgeCatalog> = {}): BridgeCatalog => ({
  profiles: [devinProfile],
  agents: [{ id: "reader", mode: "subagent", model: { providerID: "anthropic", id: "claude-sonnet-4" } }],
  models: [{ providerID: "anthropic", id: "claude-sonnet-4", enabled: true }],
  tools: [
    { name: HOST_SUBAGENT, input: {} },
  ],
  ...overrides,
})

describe("MH-47 reader target translation", () => {
  test("qualified-agent-target-rides-the-builtin-with-bounded-input", () => {
    // The quarantine leaves exactly one carrier: the host builtin.
    expect(BRIDGE_FOREIGN_TOOL).toBe(HOST_SUBAGENT)
    const admission = admit({
      text: fence({ capability: "delegate", nonce: "N1", target: { agent: "reader" }, prompt: "read the declared reference" }),
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: { enabled: true, nonce: "N1", allowedTargets: ["self", "child_status", "agent:reader"] },
      index: index(),
      catalog: catalog(),
      now: 1_000,
    })
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    expect(admission.call.toolName).toBe(HOST_SUBAGENT)
    expect(admission.call.input.agent).toBe("reader")
    expect(admission.call.input).not.toHaveProperty("harness")
    // The builtin runs the agent in a plain host child on the agent's own
    // model — no model rides the emitted call.
    expect(admission.call.input).not.toHaveProperty("model")
    expect(admission.call.input.prompt).toBe("read the declared reference")
    expect(Object.keys(admission.call.input).sort()).toEqual(["agent", "description", "prompt"])

    const emit = planTurnEmit({ text: "x", surface: "assistant-current", admission, callId: "call_r1", rawFinish: "stop" })
    expect(emit.kind).toBe("emit")
    if (emit.kind !== "emit") return
    const [call, finish] = emit.parts
    expect(call.providerExecuted).toBeUndefined()
    expect(call.providerMetadata).toMatchObject({ "hivemind-bridge": { capability: "delegate", target: "agent:reader" } })
    expect(finish.finishReason.unified).toBe("tool-calls")
  })

  test("workspace-and-authority-fields-never-parse", () => {
    const bodies = [
      [{ capability: "delegate", nonce: "N1", target: { agent: "reader" }, prompt: "g", additionalDirectories: ["/x"] }, "extra-field"],
      [{ capability: "delegate", nonce: "N1", target: { agent: "reader" }, prompt: "g", permission: "allow" }, "extra-field"],
      [{ capability: "delegate", nonce: "N1", target: { agent: "reader", cwd: "/x" }, prompt: "g" }, "target-shape"],
    ] as const
    for (const [body, reason] of bodies) {
      expect(parseBridgeDirective({ text: fence(body), surface: "assistant-current" })).toEqual({ kind: "unparsed", reason, capability: "delegate" })
    }
  })

  test("reference-flag-parses-on-delegate", () => {
    const parsed = parseBridgeDirective({
      text: fence({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "read it", reference: true }),
      surface: "assistant-current",
    })
    expect(parsed.kind).toBe("directive")
  })
})

// Host-projected fixture rows for the strict path. The qualifier reads the
// agent row's permission normalform, the catalog's declared reference roots
// and the parent session's own rules — all projected by server.ts; absent
// facts refuse, never auto-grant.
//
// Exact v2.1.4 host shapes (release tag 68bc26b7): `Agent.Info.default`
// carries four rules and the agent plugin appends the project config
// `permissions` block before the role file's own rules, so the effective
// `agent.permissions` a real `reference-reader` row returns is
// [defaults, globals, role rules]. Host `Permission.evaluate` is
// last-match-wins (`rulesets.flat().findLast(...)`); the role file's
// `*:*` deny is therefore a RESET — every prefix rule is dead against it
// and only the post-reset tail is the grant surface.
const HOST_DEFAULT_RULES = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
] as const

const PROJECT_PERMISSION_RULES = [
  { action: "read", resource: "*.env", effect: "allow" },
  { action: "read", resource: "*.env.*", effect: "allow" },
] as const

const READER_RESET = { action: "*", resource: "*", effect: "deny" } as const
const READER_GRANTS = [
  { action: "read", resource: "docs", effect: "allow" },
  { action: "read", resource: "docs/**", effect: "allow" },
  { action: "read", resource: "/srv/opencode-refs", effect: "allow" },
  { action: "read", resource: "/srv/opencode-refs/**", effect: "allow" },
  { action: "external_directory", resource: "/srv/opencode-refs/**", effect: "allow" },
] as const
const READER_RULES = [READER_RESET, ...READER_GRANTS] as const

const qualifiedReaderRow = () => ({
  id: "reference-reader",
  mode: "subagent",
  model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
  permissions: READER_RULES,
})

// The host decision, mirrored on the single wildcard copy the seam already
// owns (scope-admission.ts is the verbatim `Wildcard.match` mirror) plus
// `findLast` — the fixture proves the host's actual resolution on a
// ruleset, not the qualifier's.
const hostEffect = (
  action: string,
  resource: string,
  rules: readonly { readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }[],
  platform?: string,
): "allow" | "deny" | "ask" =>
  rules.findLast((rule) => scopeWildcardMatch(action, rule.action, platform) && scopeWildcardMatch(resource, rule.resource, platform))
    ?.effect ?? "ask"

const readerCatalog = (overrides: Partial<BridgeCatalog> = {}): BridgeCatalog => ({
  ...catalog({
    agents: [qualifiedReaderRow(), { id: "researcher", mode: "subagent" }],
    models: [
      { providerID: "anthropic", id: "claude-sonnet-4", enabled: true },
      { providerID: "opencode-go", id: "deepseek-v4.1-flash", enabled: true },
    ],
  }),
  references: ["docs", "/srv/opencode-refs"],
  parentSessionRules: [],
  ...overrides,
})

const strictAdmit = (body: Record<string, unknown>, catalogOverride = readerCatalog()) =>
  admit({
    text: fence(body),
    surface: "assistant-current",
    id: "ses_parent",
    foreignSessionID: "ses_foreign",
    harness: "devin",
    record: { enabled: true, nonce: "N1", allowedTargets: ["self", "child_status", "agent:reference-reader", "agent:researcher"] },
    index: index(),
    catalog: catalogOverride,
    now: 1_000,
  })

describe("MH-47 strict reference admission", () => {
  test("qualified-reader-rides-the-builtin-on-its-own-configured-model", () => {
    // The builtin is the only carrier. Its `override ?? agent.model`
    // resolution yields the qualified role's own configured ref, so an
    // explicit child model and the role's stored ref are the same value —
    // a caller or foreign model can never ride here.
    const admission = strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "read it", reference: true })
    expect(admission.kind).toBe("admitted")
    if (admission.kind !== "admitted") return
    expect(admission.call.toolName).toBe(HOST_SUBAGENT)
    expect(admission.call.input.agent).toBe("reference-reader")
    expect(admission.call.input).not.toHaveProperty("harness")
    if (admission.call.input.model !== undefined) {
      expect(admission.call.input.model).toBe("opencode-go/deepseek-v4.1-flash#max")
    }
    for (const key of Object.keys(admission.call.input)) {
      expect(["agent", "description", "model", "prompt"]).toContain(key)
    }
  })

  test("qualified-reader-refuses-when-no-transport-is-advertised", () => {
    const admission = strictAdmit(
      { capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "read it", reference: true },
      readerCatalog({ tools: [{ name: "bash", input: {} }] }),
    )
    expect(admission).toEqual({ kind: "refused", reason: "tool-not-advertised" })
  })

  test("merged-defaults-globals-and-role-shape-qualifies", () => {
    // The effective row the host returns: four Agent.Info.default rules,
    // the project `permissions` block, then the role file — the reset makes
    // the whole permissive prefix dead and only the scoped tail grants.
    const effective = [...HOST_DEFAULT_RULES, ...PROJECT_PERMISSION_RULES, ...READER_RULES]
    expect(hostEffect("read", "docs/spec.md", effective)).toBe("allow")
    expect(hostEffect("read", "/srv/opencode-refs/x.md", effective)).toBe("allow")
    expect(hostEffect("external_directory", "/srv/opencode-refs/*", effective)).toBe("allow")
    expect(hostEffect("edit", "docs/spec.md", effective)).toBe("deny")
    expect(hostEffect("shell", "ls", effective)).toBe("deny")
    expect(hostEffect("read", "/etc/passwd", effective)).toBe("deny")
    // The scoped root grant admits env files inside `docs` — consistent
    // with the project global `*.env allow` the same prefix would have
    // granted anyway.
    expect(hostEffect("read", "docs/.env", effective)).toBe("allow")
    const admission = strictAdmit(
      { capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true },
      readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: effective }] }),
    )
    expect(admission.kind).toBe("admitted")
  })

  test("permissive-prefix-is-dead-under-last-match-wins", () => {
    // A global rule that would be a breach if it won — `edit ** allow`
    // ahead of the reset is overridden by it; qualification reads only the
    // post-reset tail, never enumerates host prefix rules.
    const effective = [...HOST_DEFAULT_RULES, { action: "edit", resource: "**", effect: "allow" } as const, ...READER_RULES]
    expect(hostEffect("edit", "docs/spec.md", effective)).toBe("deny")
    const admission = strictAdmit(
      { capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true },
      readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: effective }] }),
    )
    expect(admission.kind).toBe("admitted")
  })

  test("deny-tail-form-denies-everything-under-last-match-wins", () => {
    // The pre-repair role shape: grants then a trailing `*:* deny`. The
    // host resolves the deny last, so not a single read survives — and the
    // closed normalform refuses it because nothing follows the reset.
    const broken = [...READER_GRANTS, READER_RESET]
    expect(hostEffect("read", "docs/spec.md", broken)).toBe("deny")
    expect(hostEffect("read", "/srv/opencode-refs/x.md", broken)).toBe("deny")
    const admission = strictAdmit(
      { capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true },
      readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: broken }] }),
    )
    expect(admission).toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "ruleset-shape" })
  })

  test("no-reset-or-empty-tail-refuses", () => {
    // Grants without a reset leave the permissive default prefix live.
    const noReset = readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: [...HOST_DEFAULT_RULES, ...READER_GRANTS] }] })
    expect(hostEffect("shell", "ls", [...HOST_DEFAULT_RULES, ...READER_GRANTS])).toBe("allow")
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, noReset))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "ruleset-shape" })
    // A bare reset grants nothing — a reader that can read nothing is not
    // a reader.
    const denyOnly = readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: [READER_RESET] }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, denyOnly))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "ruleset-shape" })
  })

  test("post-reset-escape-and-nonread-grants-refuse", () => {
    const dotdot = readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: [READER_RESET, { action: "read", resource: "docs/../.planning/**", effect: "allow" }] }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, dotdot))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "resource-scope" })
    const outside = readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: [...READER_RULES, { action: "read", resource: "/etc/**", effect: "allow" }] }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, outside))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "resource-scope" })
    const writable = readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: [...READER_RULES, { action: "edit", resource: "docs/**", effect: "allow" }] }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, writable))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "ruleset-shape" })
    const askTail = readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: [...READER_RULES, { action: "read", resource: "docs/**", effect: "ask" }] }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, askTail))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "ruleset-shape" })
  })

  test("post-reset-deny-markers-still-qualify", () => {
    // The host's BrowserPlugin appends a trailing `{browser:* deny}`
    // availability marker to every agent while no desktop browser is
    // attached — it sits post-reset in the effective ruleset. A deny can
    // only narrow, so the normalform keeps it and the reader still admits.
    const withMarker = [...HOST_DEFAULT_RULES, ...PROJECT_PERMISSION_RULES, ...READER_RULES, { action: "browser", resource: "*", effect: "deny" } as const]
    expect(hostEffect("read", "docs/spec.md", withMarker)).toBe("allow")
    expect(hostEffect("browser", "anything", withMarker)).toBe("deny")
    const admission = strictAdmit(
      { capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true },
      readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: withMarker }] }),
    )
    expect(admission.kind).toBe("admitted")
  })

  test("degenerate-declared-roots-admit-nothing", () => {
    // `""` or `"/"` as a declared root would make `startsWith` match every
    // absolute resource — fail closed instead.
    for (const roots of [[""], ["/"], ["" , "/"]]) {
      const catalog = readerCatalog({
        references: roots,
        agents: [{ ...qualifiedReaderRow(), permissions: [READER_RESET, { action: "read", resource: "/etc/**", effect: "allow" }] }],
      })
      expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, catalog))
        .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "resource-scope" })
    }
  })

  test("project-root-declared-as-reference-covers-relative-grants", () => {
    // A declared root resolving to the project cwd projects as `"."` — it
    // admits relative resource spellings, never absolute ones.
    const catalog = readerCatalog({
      references: ["."],
      agents: [{ ...qualifiedReaderRow(), permissions: [READER_RESET, { action: "read", resource: "docs/acp/**", effect: "allow" }] }],
    })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, catalog).kind).toBe("admitted")
    const absolute = readerCatalog({
      references: ["."],
      agents: [{ ...qualifiedReaderRow(), permissions: [READER_RESET, { action: "read", resource: "/srv/opencode-refs/**", effect: "allow" }] }],
    })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, absolute))
      .toMatchObject({ kind: "refused", detail: "resource-scope" })
  })

  test("dot-root-covers-only-relative-tokens-under-the-host-platform", () => {
    // B1: `"."` is the project cwd — it covers relative spellings, never a
    // token the host's own platform treats as absolute. Host Wildcard.match
    // folds `\\`→`/` unconditionally, so `C:\outside\**` compares as
    // `C:/outside/**`: no leading `/`, yet an absolute grant that escapes
    // every win32 cwd. The seam's isAbsolutePathToken is the authority.
    const admitGrant = (platform: string, resource: string, action = "read") =>
      strictAdmit(
        { capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true },
        readerCatalog({
          platform,
          references: ["."],
          agents: [{ ...qualifiedReaderRow(), permissions: [READER_RESET, { action, resource, effect: "allow" }] }],
        }),
      )
    for (const resource of ["C:\\outside\\**", "C:/outside/**", "\\\\server\\share\\**", "~\\secrets\\**"]) {
      expect(admitGrant("win32", resource)).toMatchObject({ kind: "refused", detail: "resource-scope" })
    }
    expect(admitGrant("win32", "C:\\outside\\**", "external_directory")).toMatchObject({ kind: "refused", detail: "resource-scope" })
    // POSIX stays exact: `C:` is an ordinary relative segment there — the
    // host would literally match it inside cwd — while `/` and `~` remain
    // absolute tokens that refuse.
    expect(admitGrant("darwin", "C:\\outside\\**")).toMatchObject({ kind: "admitted" })
    for (const resource of ["/etc/**", "~/secrets/**"]) {
      expect(admitGrant("darwin", resource)).toMatchObject({ kind: "refused", detail: "resource-scope" })
    }
  })

  test("unqualified-agent-refuses-and-never-falls-back", () => {
    const strict = strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g", reference: true })
    expect(strict).toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "model-unset" })
    // The same target without the flag stays ordinary delegation.
    const ordinary = strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "researcher" }, prompt: "g" })
    expect(ordinary.kind).toBe("admitted")
  })

  test("missing-permission-facts-refuse", () => {
    const noPermission = readerCatalog({ agents: [{ id: "reference-reader", mode: "subagent", model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" } }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, noPermission))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "facts-missing" })
    const noRoots = readerCatalog({ references: undefined })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, noRoots))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "facts-missing" })
    // An unknown parent-session ruleset is the same missing fact — a
    // caller that never supplies the session cannot sneak past it.
    const noSessionRules = readerCatalog({ parentSessionRules: undefined })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, noSessionRules))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "facts-missing" })
  })

  test("parent-session-widening-refuses", () => {
    const widened = readerCatalog({ parentSessionRules: [{ action: "*", resource: "*", effect: "allow" }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, widened))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "session-widening" })
    // Host order puts session rules last — the proof is the host decision,
    // not our guard: an inherited allow would beat the role's reset.
    const effective = [...READER_RULES, { action: "edit", resource: "**", effect: "allow" } as const]
    expect(hostEffect("edit", "docs/spec.md", effective)).toBe("allow")
  })

  test("broadened-or-write-capable-grants-refuse", () => {
    const wildcard = readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: [...READER_RULES, { action: "read", resource: "**", effect: "allow" }] }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, wildcard))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "resource-scope" })
    const writable = readerCatalog({ agents: [{ ...qualifiedReaderRow(), permissions: [READER_RESET, { action: "edit", resource: "docs/**", effect: "allow" }, ...READER_GRANTS] }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, writable))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "ruleset-shape" })
  })

  test("unset-or-foreign-role-model-refuses", () => {
    const unsetModel = readerCatalog({ agents: [{ id: "reference-reader", mode: "subagent", permissions: READER_RULES }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, unsetModel))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "model-unset" })
    const foreignModel = readerCatalog({ agents: [{ ...qualifiedReaderRow(), model: { providerID: "devin", id: "swe-2" } }] })
    expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }, foreignModel))
      .toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "model-foreign" })
  })

  test("caller-model-override-refuses-including-variant", () => {
    for (const model of ["opencode-go/deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash#max", "anthropic/claude-sonnet-4"]) {
      expect(strictAdmit({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader", model }, prompt: "g", reference: true }))
        .toEqual({ kind: "refused", reason: "reader-model-override" })
    }
  })

  test("non-agent-reference-target-refuses", () => {
    for (const target of ["self", { harness: "devin" }, { model: "anthropic/claude-sonnet-4" }] as const) {
      expect(strictAdmit({ capability: "delegate", nonce: "N1", target, prompt: "g", reference: true }))
        .toEqual({ kind: "refused", reason: "reader-target-invalid" })
    }
  })
})

// MH-69 moved the configured role to the parent workspace. Default tests use
// a portable fixture; the opt-in check needs independently declared roots.
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type PermissionEffect = "allow" | "deny" | "ask"
const isPermissionEffect = (value: unknown): value is PermissionEffect =>
  value === "allow" || value === "deny" || value === "ask"

type ReaderRole = {
  readonly mode: string
  readonly model: { readonly providerID: string; readonly id: string; readonly variant: string }
  readonly permissions: { action: string; resource: string; effect: PermissionEffect }[]
}

const parseReaderRole = (text: string, source: string): ReaderRole => {
  const parsed: unknown = matter(text).data
  if (!isRecord(parsed)) throw new Error(`${source} frontmatter is not a record`)
  if (typeof parsed.mode !== "string") throw new Error(`${source} frontmatter mode is not a string`)
  if (typeof parsed.model !== "string") throw new Error(`${source} frontmatter model is not a string`)
  const modelMatch = /^([^/#]+)\/([^#]+)#(.+)$/.exec(parsed.model)
  if (modelMatch === null) throw new Error(`${source} model "${parsed.model}" is not provider/id#variant`)
  const [, providerID, id, variant] = modelMatch
  if (providerID === undefined || id === undefined || variant === undefined) {
    throw new Error(`${source} model "${parsed.model}" did not yield provider/id#variant`)
  }
  if (!Array.isArray(parsed.permissions)) throw new Error(`${source} frontmatter permissions is not a list`)
  const permissions = parsed.permissions.map((raw, index) => {
    if (!isRecord(raw)) throw new Error(`${source} permission[${index}] is not an object`)
    const { action, resource, effect } = raw
    if (typeof action !== "string" || typeof resource !== "string" || !isPermissionEffect(effect)) {
      throw new Error(`${source} permission[${index}] is malformed`)
    }
    return { action, resource, effect }
  })
  return {
    mode: parsed.mode,
    model: { providerID, id, variant },
    permissions,
  }
}

const FIXTURE_DATA_ROOT = "/srv/opencode/repos"

const FIXTURE_REPO_ROOTS = [
  `${FIXTURE_DATA_ROOT}/github.com/anomalyco/opencode@v2`,
  `${FIXTURE_DATA_ROOT}/github.com/shekohex/opencode-pty`,
] as const

const fixtureRepoGrants = (repoRoot: string): ReaderRole["permissions"] => [
  { action: "read", resource: repoRoot, effect: "allow" },
  { action: "read", resource: `${repoRoot}/**`, effect: "allow" },
  { action: "external_directory", resource: `${repoRoot}/**`, effect: "allow" },
]

const fixtureReader = (): ReaderRole => ({
  mode: "subagent",
  model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
  permissions: [
    READER_RESET,
    { action: "read", resource: "docs/acp", effect: "allow" },
    { action: "read", resource: "docs/acp/**", effect: "allow" },
    { action: "read", resource: "docs/antigravity", effect: "allow" },
    { action: "read", resource: "docs/antigravity/**", effect: "allow" },
    ...FIXTURE_REPO_ROOTS.flatMap(fixtureRepoGrants),
  ],
})

const FIXTURE_DECLARED_ROOTS = ["docs/acp", "docs/antigravity", ...FIXTURE_REPO_ROOTS] as const

const parseDeclaredRoots = (text: string): readonly string[] => {
  const roots: unknown = JSON.parse(text)
  if (!Array.isArray(roots) || roots.length === 0 ||
    !roots.every((root: unknown): root is string => typeof root === "string" && root.trim() !== "")) {
    throw new Error("STEWARD_REFERENCE_READER_ROOTS must be a non-empty JSON array of paths")
  }
  return roots
}

const expectReaderRoleBehavior = (role: ReaderRole, declaredRoots: readonly string[], label: string): void => {
  expect(role.mode, label).toBe("subagent")
  expect(role.model, label).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" })
  expect(role.permissions[0], label).toEqual(READER_RESET)
  const dataRoot = declaredRoots.map(normalizeLexicalForTest)
    .find((root) => isAbsolutePathToken(root) && root.includes("/repos/"))
  if (dataRoot === undefined) throw new Error(`${label} declares no approved data repo root`)
  const effective = [...HOST_DEFAULT_RULES, ...PROJECT_PERMISSION_RULES, ...role.permissions]
  // The host decision on the reviewed shape: declared reads and the
  // external-directory gate pass; writes, shell, undeclared roots and the
  // sensitive host stores stay denied.
  expect(hostEffect("read", "docs/acp/cli-acp.md", effective), label).toBe("allow")
  expect(hostEffect("read", "docs/acp", effective), label).toBe("allow")
  expect(hostEffect("read", "docs/antigravity/README.md", effective), label).toBe("allow")
  expect(hostEffect("read", `${dataRoot}/proof.ts`, effective), label).toBe("allow")
  expect(hostEffect("external_directory", `${dataRoot}/proof/*`, effective), label).toBe("allow")
  expect(hostEffect("edit", "docs/acp/cli-acp.md", effective), label).toBe("deny")
  expect(hostEffect("shell", "ls", effective), label).toBe("deny")
  expect(hostEffect("read", "/srv/undeclared/reference.md", effective), label).toBe("deny")
  expect(hostEffect("read", `${SENSITIVE_DATA}/log/opencode.log`, effective), label).toBe("deny")
  expect(hostEffect("read", `${SENSITIVE_DATA}/tool-output/tool_x`, effective), label).toBe("deny")
  expect(hostEffect("read", "/etc/passwd", effective), label).toBe("deny")

  // Artifact mutations must not quietly pass: wrong mode, absent model and
  // a foreign-harness provider each refuse on their own defect name.
  const readerRow = (overrides: Record<string, unknown> = {}) => ({
    id: "reference-reader",
    mode: role.mode,
    model: role.model,
    permissions: role.permissions,
    ...overrides,
  })
  const advertised = { providerID: role.model.providerID, id: role.model.id, enabled: true }
  const admission = strictAdmit(
    { capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true },
    readerCatalog({ agents: [readerRow()], models: [advertised], references: [...declaredRoots] }),
  )
  expect(admission, label).toMatchObject({ kind: "admitted" })

  for (const [row, detail] of [
    [readerRow({ mode: "primary" }), "mode"],
    [readerRow({ model: undefined }), "model-unset"],
    [readerRow({ model: { providerID: devinProfile.provider, id: "swe-2" } }), "model-foreign"],
    [readerRow({ model: { providerID: "opencode-go", id: "different-model" } }), "model-not-native"],
  ] as const) {
    const refused = strictAdmit(
      { capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true },
      readerCatalog({ agents: [row], models: [advertised], references: [...declaredRoots] }),
    )
    expect(refused, label).toMatchObject({ kind: "refused", reason: "reader-unqualified", detail })
  }
}

describe("MH-47 reference-reader role", () => {
  test("portable-fixture-qualifies-and-reads-only-declared-roots", () => {
    expectReaderRoleBehavior(fixtureReader(), FIXTURE_DECLARED_ROOTS, "portable fixture")
  })

  const configuredRolePath = process.env.STEWARD_REFERENCE_READER_ROLE
  const configuredRoots = process.env.STEWARD_REFERENCE_READER_ROOTS
  test.skipIf(configuredRolePath === undefined && configuredRoots === undefined)("configured-role-qualifies-and-reads-only-declared-roots", () => {
    if (configuredRolePath === undefined || configuredRoots === undefined) {
      throw new Error("The opt-in check requires STEWARD_REFERENCE_READER_ROLE and STEWARD_REFERENCE_READER_ROOTS")
    }
    const role = parseReaderRole(readFileSync(configuredRolePath, "utf8"), "STEWARD_REFERENCE_READER_ROLE")
    expectReaderRoleBehavior(role, parseDeclaredRoots(configuredRoots), "configured role")
  })
})

const DRIVER_CHILD = "ses_reader_child_01"
const DRIVER_PARENT = "ses_reader_parent01"

const driverScope: NativeRoleScope = { kind: "resolved", agent: "devin-delegate", rules: [{ action: "*", resource: "*", effect: "allow" }] }

const driverCatalog = async (_sessionID: string): Promise<BridgeCatalog> => ({
  profiles: [devinProfile],
  agents: [{ id: "reader", mode: "subagent" }],
  models: [],
  tools: [
    { name: HOST_SUBAGENT, input: {} },
  ],
})

const memoryStore = (): NativeDelegationStore => {
  const data = new Map<string, unknown>()
  return {
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const driverHeaders = (sessionID: string): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-parent-session-id": DRIVER_PARENT,
  "x-parent-session-id": DRIVER_PARENT,
  "x-session-affinity": DRIVER_PARENT,
  "x-opencode-session": DRIVER_PARENT,
  "x-opencode-project": "/tmp/nb",
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
})

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const driverCall = (prompt: LanguageModelV3Message[], sessionID = DRIVER_CHILD): LanguageModelV3CallOptions => ({
  prompt,
  headers: driverHeaders(sessionID),
  providerOptions: nativeProviderOptionsNative(prompt),
})

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (; ;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const streamText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const newLogPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "mh47-reader-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, "wire.log")
}

// One replayed `session/prompt` round: recorded notifications stream
// verbatim (the live sessionId is rewritten by the fake), the recorded
// response ends the turn. `session/new` falls through to the fake's normal
// handler — no fixture change needed.
const replayFile = (updates: readonly Record<string, unknown>[]): string => {
  const dir = mkdtempSync(join(tmpdir(), "mh47-replay-"))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "replay.ndjson")
  const frames = [
    { direction: "send", msg: { jsonrpc: "2.0", id: 1, method: "session/prompt" } },
    ...updates.map((update) => ({
      direction: "recv",
      msg: { jsonrpc: "2.0", method: "session/update", params: { sessionId: "ses_replay", update } },
    })),
    { direction: "recv", msg: { jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } } },
  ]
  writeFileSync(path, frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n")
  return path
}

const replayedReaderTurn = (nonce: string): string =>
  replayFile([
    {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `reader turn\n${fence({ capability: "delegate", nonce, target: { agent: "reader" }, prompt: "read the declared reference", reference: true })}`,
      },
    },
    { sessionUpdate: "usage_update", used: 10 },
  ])

const makeBridgeDriver = (options: {
  readonly log: string
  readonly store: NativeDelegationStore
  readonly bridge?: boolean
  readonly replay?: string
  readonly env?: Record<string, string>
  readonly journal?: (entry: Record<string, unknown>) => void
  readonly catalogSpy?: (sessionID: string) => Promise<BridgeCatalog>
}): NativeDelegationDriver => {
  const driver = createNativeDelegationDriver({
    profile: devinProfile,
    roleScope: async () => driverScope,
    cwd: process.cwd(),
    storage: options.store,
    spawnEngine: fakeEngineSpawn({
      env: {
        FAKE_ACP_LOG: options.log,
        FAKE_ACP_NATIVE_POLICY: "1",
        FAKE_ACP_INITIAL_MODE: "accept-edits",
        ...(options.replay === undefined ? {} : { FAKE_ACP_REPLAY: options.replay }),
        ...(options.env ?? {}),
      },
    }),
    sessionParentage: verifiedChildParentage(DRIVER_PARENT),
    ...(options.bridge === undefined ? {} : { bridge: options.bridge }),
    bridgeCatalog: options.catalogSpy ?? driverCatalog,
    ...(options.journal === undefined ? {} : { bridgeJournal: options.journal }),
  })
  cleanups.push(async () => { await driver.close().catch(() => { }) })
  return driver
}

describe("MH-47 named outcome at the driver seam", () => {
  test("bridge-disabled-delegate-directive-surfaces-reference-roots-unavailable", async () => {
    const log = newLogPath()
    // No `bridge` option: the binding mints no grant, yet the foreign turn
    // produced a well-formed delegate directive — the delegate result must
    // name the outcome. A disabled bridge cannot foreign-deliver.
    const driver = makeBridgeDriver({ log, store: memoryStore(), replay: replayedReaderTurn("N9") })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const text = streamText(parts)
    expect(text).toContain(REFERENCE_ROOTS_UNAVAILABLE)
    expect(text).toContain(BRIDGE_FENCE)
    expect(parts.find((part) => part.type === "tool-call")).toBeUndefined()
    expect(parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
  })

  test("grant-refusal-never-fakes-the-reachability-name", async () => {
    const log = newLogPath()
    const journal: Record<string, unknown>[] = []
    // Bridge enabled: the replayed nonce owns nothing — an authority
    // refusal, not a reachability claim, so it stays journal-only.
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      replay: replayedReaderTurn("N9"),
      journal: (entry) => journal.push(entry),
    })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    expect(streamText(parts)).not.toContain(REFERENCE_ROOTS_UNAVAILABLE)
    expect(journal.find((entry) => entry.event === "bridge-refused")).toMatchObject({ reason: "nonce-dead", session: DRIVER_CHILD })
    expect(parts.find((part) => part.type === "tool-call")).toBeUndefined()
  })

  test("catalog-port-receives-the-native-session-id", async () => {
    const log = newLogPath()
    const seen: string[] = []
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      replay: replayedReaderTurn("N9"),
      catalogSpy: async (sessionID) => {
        seen.push(sessionID)
        return driverCatalog(sessionID)
      },
    })
    await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    // Every catalog read — grant mint and admission — carries the native
    // session id so the parent session's own rules are a real fact, never
    // hidden by a zero-arg thunk.
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((id) => id === DRIVER_CHILD)).toBe(true)
  })

  test("catalog-admission-failure-fails-closed-on-the-live-nonce", async () => {
    const log = newLogPath()
    const journal: Record<string, unknown>[] = []
    let calls = 0
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      // The fake echoes the live binding-minted nonce inside a `reference:true`
      // named-agent directive — no replayed fixture nonce. The catalog spy
      // passes the grant mint (call 1) then fails at admission: the degraded
      // catalog carries absent facts, so the refusal names the reachability
      // outcome visibly and in the journal — and dies if the catch is removed.
      env: { FAKE_ACP_BRIDGE_REFERENCE: "1" },
      journal: (entry) => journal.push(entry),
      catalogSpy: async (sessionID) => {
        calls += 1
        if (calls > 1) throw new Error("host catalog read failed")
        const full = await driverCatalog(sessionID)
        return { ...full, agents: [{ id: "reference-reader", mode: "subagent" }] }
      },
    })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(parts.find((part) => part.type === "tool-call")).toBeUndefined()
    expect(streamText(parts)).toContain(REFERENCE_ROOTS_UNAVAILABLE)
    expect(journal.find((entry) => entry.event === "bridge-refused"))
      .toMatchObject({ reason: "reader-unqualified", detail: "facts-missing" })
  })

  test("target-refusal-names-its-reason-in-the-stream", async () => {
    const log = newLogPath()
    const journal: Record<string, unknown>[] = []
    // The replayed `{target:"self"}` rides the LIVE minted nonce, but the
    // degraded catalog has no profile for it — a named target refusal, not
    // an authority one. The delegate-visible stream must say it once.
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      journal: (entry) => journal.push(entry),
      catalogSpy: async () => ({ profiles: [], tools: [] }),
    })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const text = streamText(parts)
    expect(parts.find((part) => part.type === "tool-call")).toBeUndefined()
    expect(text).toContain("target-unknown")
    expect(text).not.toContain("N1")
    expect(text.match(/target-unknown/g)?.length).toBe(1)
    expect(journal.find((entry) => entry.event === "bridge-refused")).toMatchObject({ reason: "target-unknown", session: DRIVER_CHILD })
    expect(parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
  })

  test("unparsed-capable-directive-names-its-reason-in-the-stream", async () => {
    const log = newLogPath()
    const journal: Record<string, unknown>[] = []
    // A directive whose capability parsed but whose target did not is
    // actionable grammar — the stream names the reason once instead of
    // leaving the raw fence as the only trace.
    const replay = replayFile([
      {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `bridge turn\n${fence({ capability: "delegate", nonce: "N9", target: { agent: 123 }, prompt: "g" })}`,
        },
      },
      { sessionUpdate: "usage_update", used: 10 },
    ])
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      replay,
      journal: (entry) => journal.push(entry),
    })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const text = streamText(parts)
    expect(parts.find((part) => part.type === "tool-call")).toBeUndefined()
    expect(text).toContain("target-shape")
    expect(journal.find((entry) => entry.event === "bridge-unparsed")).toMatchObject({ reason: "target-shape", session: DRIVER_CHILD })
    expect(parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } })
  })

  test("malformed-directive-stays-visible-and-earns-one-named-note", async () => {
    const log = newLogPath()
    // Amended REQ-NBR-22: a fence-shaped body that fails structurally —
    // capability gate reached or not — keeps its bytes fully visible AND
    // earns exactly one `[bridge]` note naming the structural reason.
    const replay = replayFile([
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `bridge turn\n\`\`\`${BRIDGE_FENCE}\n{ not json\n\`\`\`` },
      },
      { sessionUpdate: "usage_update", used: 10 },
    ])
    const driver = makeBridgeDriver({ log, store: memoryStore(), bridge: true, replay })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const text = streamText(parts)
    expect(text).toContain(BRIDGE_FENCE)
    const notes = text.match(/\[bridge\][^\n]*/g) ?? []
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("[bridge] unparsed: malformed-json — ")
    expect(parts.find((part) => part.type === "tool-call")).toBeUndefined()
  })

  test("combined-harness-agent-directive-dispatches-foreign-call", async () => {
    const log = newLogPath()
    // The observed Devin directive {harness:"antigravity",agent:"antigravity-delegate"}:
    // the fake echoes it under FAKE_ACP_BRIDGE_FIELDS with the LIVE nonce —
    // admission must produce the foreign tool call, not a silent refusal.
    const driver = makeBridgeDriver({
      log,
      store: memoryStore(),
      bridge: true,
      env: { FAKE_ACP_BRIDGE_FIELDS: JSON.stringify({ target: { harness: "antigravity", agent: "antigravity-delegate" } }) },
      catalogSpy: async (sessionID) => ({
        ...(await driverCatalog(sessionID)),
        profiles: [devinProfile, antigravityProfile],
      }),
    })
    const parts = await collect((await driver.doStream(driverCall([userMsg("delegating parent")]))).stream)
    const call = parts.find((part) => part.type === "tool-call")
    expect(call).toBeDefined()
    if (call === undefined || call.type !== "tool-call") return
    expect(call.toolName).toBe(BRIDGE_FOREIGN_TOOL)
    expect(String(call.input)).toContain("antigravity")
    expect(String(call.input)).toContain("antigravity-delegate")
    expect(parts.find((part) => part.type === "finish")).toMatchObject({ finishReason: { unified: "tool-calls" } })
  })
})

// ── B1: sensitive-store projection at the real production seam ───────────
// No test export: `bridgeCatalogPort` IS the production closure
// `setupDelegation` installs on every profile's driver — `ctx.agent/model/
// reference/session` reads flow through `referenceResources` — and the
// exported `admit()` is the admission those catalogs feed. All paths are
// generated; no real sensitive store is ever opened.
type ListFailure = "agents" | "models" | "references" | "session"

const normalizeLexicalForTest = (value: string): string =>
  value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
const SENSITIVE_DATA = normalizeLexicalForTest(resolveOsDirs(resolveCrossOsEnv()).data)

const productionCatalog = async (options: {
  readonly dir: string
  readonly osEnv?: CrossOsEnv
  readonly references: readonly { path?: string; relative?: string }[]
  readonly readerPermissions: readonly { action: string; resource: string; effect: "allow" | "deny" | "ask" }[]
  readonly listFailures?: readonly ListFailure[]
}): Promise<BridgeCatalog> => {
  const fail = (name: ListFailure) => (options.listFailures ?? []).includes(name)
  const reader = {
    id: "reference-reader",
    mode: "subagent",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
    permissions: [...HOST_DEFAULT_RULES, ...options.readerPermissions],
  }
  // Tool visibility resolves against the CALLING session's agent — a bound
  // child's own delegate agent — never the delegate target's role rules.
  const caller = { id: "devin-delegate", mode: "subagent", permissions: [...HOST_DEFAULT_RULES] }
  const ctx: BridgeCatalogHost = {
    location: { directory: options.dir },
    agent: {
      list: fail("agents")
        ? async () => { throw new Error("agent.list failed") }
        : async () => ({ data: [{ id: "build", mode: "primary" }, caller, reader] }),
    },
    model: {
      list: fail("models")
        ? async () => { throw new Error("model.list failed") }
        : async () => ({ data: [{ providerID: "opencode-go", id: "deepseek-v4.1-flash", enabled: true }] }),
    },
    reference: {
      list: fail("references")
        ? async () => { throw new Error("reference.list failed") }
        : async () => ({ data: options.references.map((row) => ({ path: row.path ?? join(options.dir, row.relative ?? "") })) }),
    },
    session: {
      get: fail("session")
        ? async () => { throw new Error("session.get failed") }
        : async () => ({ agent: "devin-delegate", permissions: [], location: { directory: options.dir } }),
    },
    tool: {
      list: async () => hostToolRegistry(),
    },
  }
  return bridgeCatalogPort(ctx, options.osEnv)("ses_b1_child")
}

const productionAdmit = (catalog: BridgeCatalog) =>
  admit({
    text: fence({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g", reference: true }),
    surface: "assistant-current",
    id: "ses_parent",
    foreignSessionID: "ses_foreign",
    harness: "devin",
    record: { enabled: true, nonce: "N1", allowedTargets: ["self", "child_status", "agent:reference-reader"] },
    index: index(),
    catalog,
    now: 1_000,
  })

describe("MH-47 production catalog projection", () => {
  test("catalog-lists-read-the-sessions-project-location", async () => {
    // The plugin's bound location can differ from the session's project —
    // a globally installed plugin binds /Users/dev while the child session
    // lives at its project directory. Every scoped catalog read must carry
    // the SESSION's location, not the plugin-bound one.
    const dir = mkdtempSync(join(tmpdir(), "mh47-scope-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const captured: unknown[] = []
    const ctx: BridgeCatalogHost = {
      location: { directory: "/bound-plugin-location" },
      agent: { list: async (input?: unknown) => { captured.push(input); return { data: [] } } },
      model: { list: async (input?: unknown) => { captured.push(input); return { data: [] } } },
      reference: { list: async (input?: unknown) => { captured.push(input); return { data: [] } } },
      session: { get: async () => ({ permissions: [], location: { directory: dir } }) },
    }
    await bridgeCatalogPort(ctx)("ses_scope_child")
    expect(captured.length).toBe(3)
    for (const input of captured) expect(input).toEqual({ location: { directory: dir } })
  })

  test("session-without-location-yields-absent-catalog-facts", async () => {
    // A session row that cannot name its project location cannot scope a
    // catalog read: the lists are never called location-blind, and every
    // projected fact stays absent so admission fails closed.
    const dir = mkdtempSync(join(tmpdir(), "mh47-noloc-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    let called = 0
    const ctx: BridgeCatalogHost = {
      location: { directory: dir },
      agent: { list: async () => { called += 1; return { data: [] } } },
      model: { list: async () => { called += 1; return { data: [] } } },
      reference: { list: async () => { called += 1; return { data: [] } } },
      session: { get: async () => ({ permissions: [] }) },
    }
    const catalog = await bridgeCatalogPort(ctx)("ses_noloc_child")
    expect(called).toBe(0)
    expect(catalog.agents).toBeUndefined()
    expect(catalog.models).toBeUndefined()
    expect(catalog.references).toBeUndefined()
    // The absent agent fact refuses a named role visibly, never silently.
    const admission = admit({
      text: fence({ capability: "delegate", nonce: "N1", target: { agent: "reference-reader" }, prompt: "g" }),
      surface: "assistant-current",
      id: "ses_parent",
      foreignSessionID: "ses_foreign",
      harness: "devin",
      record: { enabled: true, nonce: "N1", allowedTargets: ["self", "child_status", "agent:reference-reader"] },
      index: index(),
      catalog,
      now: 1_000,
    })
    expect(admission).toMatchObject({ kind: "refused" })
  })

  test("list-response-without-data-stays-absent-not-empty", async () => {
    // A resolved response carrying no `data` member is an absent fact, not
    // an empty catalog — an empty array would masquerade as a complete list
    // and mint a grant that silently omits every valid agent target.
    const dir = mkdtempSync(join(tmpdir(), "mh47-nodata-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const ctx: BridgeCatalogHost = {
      location: { directory: dir },
      agent: { list: async () => ({}) },
      model: { list: async () => ({}) },
      reference: { list: async () => ({}) },
      session: { get: async () => ({ permissions: [], location: { directory: dir } }) },
    }
    const catalog = await bridgeCatalogPort(ctx)("ses_nodata_child")
    expect(catalog.agents).toBeUndefined()
    expect(catalog.models).toBeUndefined()
    expect(catalog.references).toBeUndefined()
  })

  test("project-scoped-list-keeps-the-project-agent", async () => {
    // The observed live miss: a location-blind read answered the default
    // /Users/dev catalog and `researcher` vanished from allowedTargets.
    // Scoped to the session's project, the project role survives.
    const dir = mkdtempSync(join(tmpdir(), "mh47-proj-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const ctx: BridgeCatalogHost = {
      location: { directory: "/bound-plugin-location" },
      agent: {
        list: async (input?: unknown) => {
          const scoped =
            typeof input === "object" && input !== null && "location" in input &&
            typeof input.location === "object" && input.location !== null && "directory" in input.location &&
            input.location.directory === dir
          return { data: scoped ? [{ id: "researcher", mode: "subagent" }] : [] }
        },
      },
      model: { list: async () => ({ data: [] }) },
      reference: { list: async () => ({ data: [] }) },
      session: { get: async () => ({ permissions: [], location: { directory: dir } }) },
    }
    const catalog = await bridgeCatalogPort(ctx)("ses_proj_child")
    expect(catalog.agents).toEqual([{ id: "researcher", mode: "subagent" }])
  })

  test("approved-data-repos-and-project-roots-admit-reader-role", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh47-prod-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    // The reviewed role fixture qualifies through the production catalog:
    // project roots ride `relative:` (the tmp dir stands in for the project
    // cwd) and every approved `data/repos` checkout survives the filter.
    const catalog = await productionCatalog({
      dir,
      references: [
        { relative: "docs/acp" },
        { relative: "docs/antigravity" },
        ...FIXTURE_DECLARED_ROOTS.filter((root) => root.startsWith("/")).map((path) => ({ path })),
      ],
      readerPermissions: fixtureReader().permissions,
    })
    const admission = productionAdmit(catalog)
    expect(admission).toMatchObject({ kind: "admitted" })
    if (admission.kind !== "admitted") throw new Error("expected admitted")
    expect(admission.call).toMatchObject({ toolName: BRIDGE_FOREIGN_TOOL, input: { agent: "reference-reader" } })
  })

  for (const anchor of [
    SENSITIVE_DATA,
    `${SENSITIVE_DATA}/auth.json`,
    `${SENSITIVE_DATA}/opencode.db`,
    `${SENSITIVE_DATA}/opencode.db-wal`,
    `${SENSITIVE_DATA}/opencode.db-shm`,
    `${SENSITIVE_DATA}/opencode.db-journal`,
    `${SENSITIVE_DATA}/log`,
    `${SENSITIVE_DATA}/log/opencode.log`,
    `${SENSITIVE_DATA}/tool-output`,
    `${SENSITIVE_DATA}/tool-output/tool_x`,
    `${SENSITIVE_DATA}/shell`,
    `${SENSITIVE_DATA}/shell/session-row`,
    `${SENSITIVE_DATA}/snapshot`,
    `${SENSITIVE_DATA}/snapshot/snap-row`,
  ]) {
    test(`sensitive-anchor-excluded-and-cannot-dispatch: ${anchor}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "mh47-anchor-"))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const catalog = await productionCatalog({
        dir,
        references: [{ relative: "docs/acp" }, { path: anchor }],
        readerPermissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "docs/acp/**", effect: "allow" },
          { action: "read", resource: `${anchor}/**`, effect: "allow" },
          { action: "read", resource: anchor, effect: "allow" },
          { action: "external_directory", resource: `${anchor}/*`, effect: "allow" },
        ],
      })
      // The filtered root is not a declared fact, so the anchor grant is
      // outside every surviving root — the request never reaches dispatch.
      expect(productionAdmit(catalog)).toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "resource-scope" })
    })
  }

  test("ancestor-data-root-declaration-is-filtered-not-just-its-descendants", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh47-data-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalog = await productionCatalog({
      dir,
      references: [{ relative: "docs/acp" }, { path: SENSITIVE_DATA }],
      readerPermissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "docs/acp/**", effect: "allow" },
        { action: "read", resource: `${SENSITIVE_DATA}/**`, effect: "allow" },
      ],
    })
    expect(productionAdmit(catalog)).toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "resource-scope" })
  })

  for (const failure of ["agents", "models", "references", "session"] as const) {
    test(`host-list-failure-yields-absent-facts-facts-missing: ${failure}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "mh47-fail-"))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const catalog = await productionCatalog({
        dir,
        references: [{ relative: "docs/acp" }],
        readerPermissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "docs/acp/**", effect: "allow" },
        ],
        listFailures: [failure],
      })
      expect(productionAdmit(catalog)).toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "facts-missing" })
    })
  }

  test("ancestor-of-the-data-root-is-filtered-not-just-the-store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh47-ancestor-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    // A declared root ABOVE the data root reaches every protected store
    // beneath it — the isAncestorOf leg refuses the whole declaration, the
    // same way the store's own anchor does.
    const ancestor = SENSITIVE_DATA.slice(0, SENSITIVE_DATA.lastIndexOf("/"))
    const catalog = await productionCatalog({
      dir,
      references: [{ relative: "docs/acp" }, { path: ancestor }],
      readerPermissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "docs/acp/**", effect: "allow" },
        { action: "read", resource: `${ancestor}/**`, effect: "allow" },
      ],
    })
    expect(productionAdmit(catalog)).toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "resource-scope" })
  })

  test("win32-case-and-separator-variants-of-protected-anchors-stay-filtered", async () => {
    // B2: host Wildcard.match compiles "si" on win32 — the whole path folds
    // case — so every case/separator spelling of a protected store IS that
    // store to the host. The anchor filter folds through the same seam
    // identity; POSIX stays case-exact (the uppercase sibling leg below).
    const winEnv = resolveCrossOsEnv({ platform: "win32", arch: "x64", env: { USERPROFILE: "C:\\Users\\mac" } })
    // The host's own decision proves the leak the filter must close: under
    // "si" a differently-cased grant matches the real log store verbatim.
    expect(hostEffect(
      "read",
      "c:/users/mac/.local/share/opencode/log/opencode.log",
      [READER_RESET, { action: "read", resource: "C:\\Users\\MAC\\.local\\share\\opencode\\log\\**", effect: "allow" }],
      "win32",
    )).toBe("allow")
    for (const spelling of [
      "c:\\users\\mac\\.local\\share\\opencode\\log",
      "C:\\USERS\\MAC\\.local\\share\\opencode\\tool-output\\tool_x",
      "C:/Users/Mac\\.local\\share/opencode\\snapshot",
      "c:\\users\\mac\\.local\\share\\opencode",
      "c:\\users\\mac",
    ]) {
      const catalog = await productionCatalog({
        dir: "C:\\proj",
        osEnv: winEnv,
        references: [{ relative: "docs\\acp" }, { path: spelling }],
        readerPermissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "docs\\acp\\**", effect: "allow" },
          { action: "read", resource: `${spelling}\\**`, effect: "allow" },
          { action: "external_directory", resource: `${spelling}\\**`, effect: "allow" },
        ],
      })
      expect(productionAdmit(catalog)).toMatchObject({ kind: "refused", reason: "reader-unqualified", detail: "resource-scope" })
    }
    // A sibling root on the same drive is not the protected store — the
    // fold narrows the filter to the store identity, never widens it.
    const sibling = await productionCatalog({
      dir: "C:\\proj",
      osEnv: winEnv,
      references: [{ relative: "docs\\acp" }, { path: "c:\\users\\mac\\declared-refs" }],
      readerPermissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "docs\\acp\\**", effect: "allow" },
        { action: "read", resource: "c:\\users\\mac\\declared-refs\\**", effect: "allow" },
        { action: "external_directory", resource: "c:\\users\\mac\\declared-refs\\**", effect: "allow" },
      ],
    })
    expect(productionAdmit(sibling)).toMatchObject({ kind: "admitted" })
    // POSIX exactness preserved: an uppercase sibling is a different path
    // on a case-sensitive host and stays declarable.
    const dir = mkdtempSync(join(tmpdir(), "mh47-posix-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const posixSibling = await productionCatalog({
      dir,
      references: [{ relative: "docs/acp" }, { path: `${SENSITIVE_DATA}/LOG` }],
      readerPermissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "docs/acp/**", effect: "allow" },
        { action: "read", resource: `${SENSITIVE_DATA}/LOG/**`, effect: "allow" },
        { action: "external_directory", resource: `${SENSITIVE_DATA}/LOG/**`, effect: "allow" },
      ],
    })
    expect(productionAdmit(posixSibling)).toMatchObject({ kind: "admitted" })
  })
})

// ── NBR-11: catalog tool-surface projection at the real seam ─────────────
// v2.1.4 host semantics (packages/core/src/tool.ts `Tool.snapshot`): the
// post-transform registry partitions by `options.codemode === false` into
// the direct provider inventory; everything else is a CodeMode leaf inside
// the synthesized `execute` definition, which exists iff
// `!whollyDisabled("execute", rules)`. `whollyDisabled` is
// `findLast(match action)?.resource === "*" && effect === "deny"` over
// `merge(agent.permissions ?? *:*deny, session.permissions ?? [])`.
const registryRow = (id: string, options: Record<string, unknown> = {}) => ({
  id,
  description: `${id} tool`,
  input: {},
  options,
})

// The rows a live `ctx.tool.list()` returns after every transform: the host
// builtin `subagent` — the one carrier the quarantine leaves — plus a
// non-bridge row the projection must keep out of the catalog entirely.
// `execute` is never a registry row: the host synthesizes it per snapshot.
const hostToolRegistry = (drop: readonly string[] = []): readonly unknown[] =>
  [
    registryRow(HOST_SUBAGENT, { codemode: false, permission: "subagent" }),
    registryRow("bash"),
  ].filter((row) => !drop.includes(row.id))

const toolSurfaceHost = (options: {
  readonly dir: string
  readonly registry?: readonly unknown[] | "throw" | "absent"
  readonly agentID?: unknown
  readonly omitAgent?: boolean
  readonly agents?: readonly unknown[]
  readonly sessionPermissions?: readonly unknown[]
}): BridgeCatalogHost => ({
  location: { directory: options.dir },
  agent: {
    list: async () => ({
      data: options.agents ?? [{ id: "devin-delegate", name: "devin-delegate", mode: "primary", hidden: false, permissions: [...HOST_DEFAULT_RULES] }],
    }),
  },
  model: { list: async () => ({ data: [] }) },
  reference: { list: async () => ({ data: [] }) },
  session: {
    get: async () => ({
      ...(options.omitAgent === true ? {} : { agent: options.agentID === undefined ? "devin-delegate" : options.agentID }),
      permissions: options.sessionPermissions ?? [],
      location: { directory: options.dir },
    }),
  },
  ...(options.registry === "absent"
    ? {}
    : {
        tool: {
          list:
            options.registry === "throw"
              ? async () => { throw new Error("tool.list failed") }
              : async () => options.registry ?? hostToolRegistry(),
        },
      }),
})

const modelAdmit = (catalog: BridgeCatalog) =>
  admit({
    text: fence({ capability: "delegate", nonce: "N1", target: { model: "anthropic/claude-sonnet-4" }, prompt: "g" }),
    surface: "assistant-current",
    id: "ses_parent",
    foreignSessionID: "ses_foreign",
    harness: "devin",
    record: { enabled: true, nonce: "N1", allowedTargets: ["anthropic/claude-sonnet-4", "child_status"] },
    index: index(),
    catalog: {
      ...catalog,
      models: [{ providerID: "anthropic", id: "claude-sonnet-4", enabled: true }],
    },
    now: 1_000,
  })

const toolNames = (catalog: BridgeCatalog) => catalog.tools.map((row) => row.name)

describe("NBR-11 catalog tool surface projection", () => {
  test("post-transform-registry-projects-the-builtin", async () => {
    // The live gap: a frozen transform-time probe said `subagent` was absent
    // while the effective registry carried it — model-only delegation refused
    // `tool-not-advertised` on a working host. `tool.list` reads the current
    // registry per call, so the catalog projects what a later snapshot sees.
    // The projection is scoped to the bridge's own carriers: the quarantined
    // facade and unrelated host tools never appear.
    const dir = mkdtempSync(join(tmpdir(), "nbr12-registry-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalog = await bridgeCatalogPort(toolSurfaceHost({ dir }))("ses_r1")
    expect(toolNames(catalog)).toEqual([HOST_SUBAGENT])
    const model = modelAdmit(catalog)
    expect(model).toMatchObject({ kind: "admitted" })
    if (model.kind === "admitted") {
      expect(model.call.toolName).toBe(HOST_SUBAGENT)
      expect(model.call.input.model).toBe("anthropic/claude-sonnet-4")
    }
  })

  test("registry-without-subagent-refuses-model-only-by-name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nbr12-nosub-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalog = await bridgeCatalogPort(
      toolSurfaceHost({ dir, registry: hostToolRegistry([HOST_SUBAGENT]) }),
    )("ses_r2")
    expect(toolNames(catalog)).toEqual([])
    expect(modelAdmit(catalog)).toEqual({ kind: "refused", reason: "tool-not-advertised" })
  })

  test("subagent-deny-hides-the-builtin-carrier", async () => {
    // The host resolves a tool's permission action as
    // `tool.options.permission ?? name`; the builtin carries no override, so
    // a `subagent` deny hides exactly the carrier the bridge may emit.
    const dir = mkdtempSync(join(tmpdir(), "nbr12-subdeny-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalog = await bridgeCatalogPort(
      toolSurfaceHost({
        dir,
        agents: [{
          id: "devin-delegate",
          mode: "subagent",
          permissions: [...HOST_DEFAULT_RULES, { action: "subagent", resource: "*", effect: "deny" }],
        }],
      }),
    )("ses_r5")
    expect(toolNames(catalog)).toEqual([])
    expect(modelAdmit(catalog)).toEqual({ kind: "refused", reason: "tool-not-advertised" })
  })

  test("agent-row-absent-resolves-the-host-missing-agent-deny-all", async () => {
    // `agents.resolve(session.agent)` missing → missingAgentPermissions is
    // `*:* deny` — every tool action is wholly disabled, nothing projects.
    const dir = mkdtempSync(join(tmpdir(), "nbr12-noagent-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalog = await bridgeCatalogPort(
      toolSurfaceHost({ dir, agentID: "ghost-agent" }),
    )("ses_r6")
    expect(catalog.tools).toEqual([])
    expect(modelAdmit(catalog)).toEqual({ kind: "refused", reason: "tool-not-advertised" })
  })

  test("session-agent-name-only-resolves-nothing-id-is-exact", async () => {
    // `agents.resolve` is `agents.get(ID.make(session.agent))` — an exact
    // id key lookup. A session.agent matching only a row's `name` resolves
    // no row on the host; advertising that row's rules over-grants.
    const dir = mkdtempSync(join(tmpdir(), "nbr12-nameonly-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalog = await bridgeCatalogPort(
      toolSurfaceHost({
        dir,
        agentID: "devin-delegate",
        agents: [{ id: "a-1", name: "devin-delegate", mode: "primary", hidden: false, permissions: [...HOST_DEFAULT_RULES] }],
      }),
    )("ses_r8")
    expect(catalog.tools).toEqual([])
  })

  test("session-agent-absent-unselectable-first-row-is-deny-all", async () => {
    // `selectedDefault` only yields a `mode !== "subagent" && !hidden` row;
    // `agent.list` puts that selection first. A non-selectable first row
    // means NO selectable agent exists — the host resolves nothing.
    for (const [label, row] of [
      ["subagent-mode", { id: "researcher", name: "researcher", mode: "subagent", hidden: false, permissions: [...HOST_DEFAULT_RULES] }],
      ["hidden", { id: "build", name: "build", mode: "primary", hidden: true, permissions: [...HOST_DEFAULT_RULES] }],
    ] as const) {
      const dir = mkdtempSync(join(tmpdir(), `nbr12-unsel-${label}-`))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const catalog = await bridgeCatalogPort(
        toolSurfaceHost({ dir, omitAgent: true, agents: [row] }),
      )(`ses_r9_${label}`)
      expect(catalog.tools).toEqual([])
      expect(modelAdmit(catalog)).toEqual({ kind: "refused", reason: "tool-not-advertised" })
    }
  })

  test("session-agent-absent-selectable-first-row-resolves-its-rules", async () => {
    // The list contract's first row IS the host's selectedDefault when it
    // is selectable — a `subagent` action deny on THAT row must still hide
    // the carrier, proving the default's ruleset is the live one.
    const dir = mkdtempSync(join(tmpdir(), "nbr12-defsel-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalog = await bridgeCatalogPort(
      toolSurfaceHost({
        dir,
        omitAgent: true,
        agents: [
          {
            id: "build",
            name: "build",
            mode: "primary",
            hidden: false,
            permissions: [...HOST_DEFAULT_RULES, { action: "subagent", resource: "*", effect: "deny" }],
          },
          { id: "researcher", name: "researcher", mode: "subagent", hidden: false, permissions: [] },
        ],
      }),
    )("ses_r10")
    expect(toolNames(catalog)).toEqual([])
    expect(modelAdmit(catalog)).toEqual({ kind: "refused", reason: "tool-not-advertised" })
  })

  test("session-agent-nonstring-is-an-invalid-row-deny-all", async () => {
    // `session.agent` is `Agent.ID` — a malformed non-string value resolves
    // nothing; the host's ruleset is the missing-agent deny-all, not a
    // default selection the malformed row never asked for.
    for (const agentID of [42, { id: "devin-delegate" }, null] as const) {
      const dir = mkdtempSync(join(tmpdir(), "nbr12-badagent-"))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const catalog = await bridgeCatalogPort(
        toolSurfaceHost({ dir, agentID }),
      )("ses_r11")
      expect(catalog.tools).toEqual([])
    }
  })

  test("registry-read-failure-fails-closed-on-every-route", async () => {
    for (const registry of ["throw", "absent"] as const) {
      const dir = mkdtempSync(join(tmpdir(), `nbr12-${registry}-`))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      const catalog = await bridgeCatalogPort(toolSurfaceHost({ dir, registry }))("ses_r7")
      expect(catalog.tools).toEqual([])
      expect(modelAdmit(catalog)).toEqual({ kind: "refused", reason: "tool-not-advertised" })
    }
  })

  test("non-asterisk-resource-and-non-deny-tail-rules-keep-tools-visible", async () => {
    // whollyDisabled needs the LAST action-matching rule to deny `*`:
    // a scoped deny or a trailing ask does not hide the definition.
    const dir = mkdtempSync(join(tmpdir(), "nbr12-tailrules-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const catalog = await bridgeCatalogPort(
      toolSurfaceHost({
        dir,
        sessionPermissions: [
          { action: "subagent", resource: "scoped/only", effect: "deny" },
          { action: "bash", resource: "*", effect: "ask" },
        ],
      }),
    )("ses_r8")
    expect(toolNames(catalog)).toEqual([HOST_SUBAGENT])
    expect(modelAdmit(catalog)).toMatchObject({ kind: "admitted" })
  })

  test("session-agent-omitted-resolves-the-listed-default-agent", async () => {
    // `agents.resolve(undefined)` → `selectedDefault()`, which `agent.list`
    // returns first — and only a selectable row (`mode !== "subagent"`,
    // `!hidden`) can hold that slot.
    const dir = mkdtempSync(join(tmpdir(), "nbr12-default-"))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const host = toolSurfaceHost({
      dir,
      agentID: undefined,
      agents: [{ id: "devin-delegate", mode: "primary", hidden: false, permissions: [...HOST_DEFAULT_RULES] }],
    })
    const sessionless = {
      ...host,
      session: { get: async () => ({ permissions: [], location: { directory: dir } }) },
    }
    const catalog = await bridgeCatalogPort(sessionless)("ses_r9")
    expect(toolNames(catalog)).toEqual([HOST_SUBAGENT])
  })
})
