// MH-28 Module 2: focused tests for src/acp-session-core.ts at its public
// boundary — semantic facet lookup, catalog decode/learn/merge, pure intent
// evaluation, the ordered confirmed-write executor, sustainability,
// provider projection, MCP sanitization, load-error classification and
// tool-target normalization.
import { describe, expect, test } from "bun:test"
import type { ConfigOption } from "../src/acp"
import { AcpError, devinDialect, antigravityDialect } from "../src/acp"
import { standardDialect } from "../src/wire-dialect"
import {
  DEFAULT_EFFORT_OPTION_IDS,
  catalogEvidenceRowInScope,
  catalogMembershipExpectation,
  classifyRowScope,
  decodeConfigOptionsResponse,
  evaluateCatalogEvidenceScope,
  evaluateCatalogIntent,
  executeConfigOptionWrite,
  executeConfirmedConfigWrite,
  findCatalogFacet,
  foldDirectPerModelEfforts,
  freshestCatalogFacetEvidence,
  isCompleteCatalogObservationRow,
  learnSessionCatalog,
  mergeConfigOptionsIntoCatalog,
  normalizeWorkspaceIdentity,
  parseCatalogEvidence,
  projectCatalogToProviderModels,
  providerCatalogPublicationInput,
  unchangedContextLimitObservation,
  resolveModelSelection,
  resolveSessionEffortChoices,
  resolveSanitizedMcpServers,
  classifySessionLoadError,
  verifyHarnessCatalogSustainability,
  type CatalogEvidence,
  type CatalogScopeKind,
  type ForeignSessionCatalog,
  type McpServerEntry,
} from "../src/acp-session-core"
import { platformOfTarget, SUPPORTED_TARGETS } from "../src/cross-os-platform"
import { devinProfile, REGISTERED_PROFILES } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { createCatalogPublisher, type CatalogPublishScope } from "../src/delegation/catalog-publish"
import { claudeFixtureProfile } from "./support/profile"
import { DEVIN_WIRE } from "./support/dialect-fixtures"

const option = (partial: {
  id: string
  name?: string
  category?: string
  type?: string
  currentValue?: string
  values?: readonly string[]
}): ConfigOption => ({
  id: partial.id,
  name: partial.name ?? partial.id,
  ...(partial.category === undefined ? {} : { category: partial.category }),
  ...(partial.type === undefined ? {} : { type: partial.type }),
  ...(partial.currentValue === undefined ? {} : { currentValue: partial.currentValue }),
  ...(partial.values === undefined
    ? {}
    : { options: partial.values.map((value) => ({ value, name: value })) }),
})

const DEVIN_CATALOG: readonly ConfigOption[] = [
  option({ id: "mode", category: "mode", currentValue: "normal", values: ["normal", "bypass"] }),
  option({ id: "model", category: "model", currentValue: "devin-default", values: ["devin-default", "SWE-2", "SWE-2 Max"] }),
  option({ id: "thought_level", category: "thought_level", currentValue: "medium", values: ["low", "medium", "high"] }),
  option({ id: "unrelated_feature", currentValue: "on", values: ["on", "off"] }),
]

const AGY_CATALOG: readonly ConfigOption[] = [
  option({ id: "mode", category: "mode", currentValue: "normal", values: ["normal", "yolo"] }),
  option({ id: "model", category: "model", currentValue: "gemini-2.5-pro", values: ["gemini-2.5-pro", "claude-opus-4-6"] }),
  option({ id: "thinking_level", category: "thought_level", currentValue: "medium", values: ["low", "medium", "high"] }),
]

describe("findCatalogFacet (WF-19)", () => {
  test("returns undefined for absent/empty options", () => {
    expect(findCatalogFacet(undefined, "model", devinProfile)).toBeUndefined()
    expect(findCatalogFacet([], "mode", devinProfile)).toBeUndefined()
  })

  test("resolves Devin's effort facet by id and returns the wire id", () => {
    const facet = findCatalogFacet(DEVIN_CATALOG, "effort", devinProfile)
    expect(facet?.id).toBe("thought_level")
  })

  test("resolves Antigravity 1.4.0's effort facet (thinking_level id, thought_level category)", () => {
    const facet = findCatalogFacet(AGY_CATALOG, "effort", antigravityProfile)
    expect(facet?.id).toBe("thinking_level")
    expect(facet?.category).toBe("thought_level")
  })

  test("effort resolves through category when the id is unknown to the profile", () => {
    const catalog = [option({ id: "vendor_effort", category: "thought_level", currentValue: "x", values: ["x"] })]
    expect(findCatalogFacet(catalog, "effort", devinProfile)?.id).toBe("vendor_effort")
  })

  test("mode and model resolve by id or category", () => {
    const weird = [option({ id: "permissions", category: "mode", currentValue: "safe", values: ["safe"] })]
    expect(findCatalogFacet(weird, "mode")?.id).toBe("permissions")
    const catOnly = [option({ id: "llm", category: "model", values: ["m1"] })]
    expect(findCatalogFacet(catOnly, "model")?.id).toBe("llm")
  })

  test("returns undefined when the facet is absent — never a guessed fallback id", () => {
    const bare = [option({ id: "other", values: ["a"] })]
    expect(findCatalogFacet(bare, "effort", devinProfile)).toBeUndefined()
    expect(findCatalogFacet(bare, "model")).toBeUndefined()
  })
})

describe("decodeConfigOptionsResponse", () => {
  test("decodes a complete options list", () => {
    const decoded = decodeConfigOptionsResponse({ configOptions: DEVIN_CATALOG })
    expect(decoded.kind).toBe("options")
    if (decoded.kind === "options") {
      expect(decoded.configOptions.length).toBe(DEVIN_CATALOG.length)
    }
  })

  test("empty carrier (no configOptions key) decodes as empty — the standard set_mode {} ack", () => {
    expect(decodeConfigOptionsResponse({}).kind).toBe("empty")
    expect(decodeConfigOptionsResponse(null).kind).toBe("empty")
    expect(decodeConfigOptionsResponse("nope").kind).toBe("empty")
  })

  test("rejects malformed shapes explicitly", () => {
    expect(decodeConfigOptionsResponse({ configOptions: "nope" }).kind).toBe("malformed")
    expect(decodeConfigOptionsResponse({ configOptions: [{ name: "x" }] }).kind).toBe("malformed")
    expect(
      decodeConfigOptionsResponse({
        configOptions: [option({ id: "a", values: ["x"] }), option({ id: "a", values: ["y"] })],
      }).kind,
    ).toBe("malformed")
    expect(
      decodeConfigOptionsResponse({ configOptions: [{ id: "a", options: [{ value: "v", options: [] }] }] }).kind,
    ).toBe("malformed")
    expect(
      decodeConfigOptionsResponse({ configOptions: [{ id: "a", options: [{ value: "v" }, { value: "v" }] }] }).kind,
    ).toBe("malformed")
    const malformed = decodeConfigOptionsResponse({ configOptions: [{ id: 7 }] })
    expect(malformed.kind).toBe("malformed")
    if (malformed.kind === "malformed") expect(malformed.detail.length).toBeGreaterThan(0)
  })

  test("a select without currentValue is malformed — ACP requires it on every select", () => {
    expect(
      decodeConfigOptionsResponse({ configOptions: [option({ id: "m", type: "select", values: ["a"] })] }).kind,
    ).toBe("malformed")
    expect(
      decodeConfigOptionsResponse({ configOptions: [option({ id: "m", type: "select", currentValue: "a", values: ["a"] })] }).kind,
    ).toBe("options")
  })
})

describe("learnSessionCatalog / mergeConfigOptionsIntoCatalog", () => {
  test("learns mode/model/effort facets plus otherOptions", () => {
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    expect(catalog.model?.optionId).toBe("model")
    expect(catalog.model?.currentValue).toBe("devin-default")
    expect(catalog.thinking?.optionId).toBe("thought_level")
    expect(catalog.mode?.currentModeId).toBe("normal")
    expect(catalog.otherOptions.has("unrelated_feature")).toBe(true)
  })

  test("independent modes evidence wins over a configOptions mode facet", () => {
    const catalog = learnSessionCatalog(
      {
        configOptions: [option({ id: "mode", currentValue: "normal", values: ["normal", "bypass"] })],
        modes: { currentModeId: "bypass", availableModes: [{ id: "normal" }, { id: "bypass" }] },
      },
      devinProfile,
    )
    expect(catalog.mode?.source).toBe("modes")
    expect(catalog.mode?.currentModeId).toBe("bypass")
    expect(catalog.mode?.availableModeIds).toEqual(["normal", "bypass"])
    // The configOptions facet id stays reachable as the write target.
    expect(catalog.mode?.optionId).toBe("mode")
  })

  test("full merge drops removed facets and refreshes all returned facets", () => {
    const first = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const updated = [
      option({ id: "model", currentValue: "SWE-2", values: ["SWE-2", "SWE-2 Max"] }),
      option({ id: "thought_level", category: "thought_level", currentValue: "high", values: ["low", "high"] }),
    ]
    const merged = mergeConfigOptionsIntoCatalog(first, updated, devinProfile)
    expect(merged.model?.currentValue).toBe("SWE-2")
    expect(merged.thinking?.currentValue).toBe("high")
    expect(merged.thinking?.values).toEqual(["low", "high"])
    // `unrelated_feature` was removed from the wire catalog — dropped.
    expect(merged.otherOptions.has("unrelated_feature")).toBe(false)
    // `mode` facet removed — dropped from the relearned catalog.
    expect(merged.mode).toBeUndefined()
  })

  test("full merge preserves valid independent modes evidence", () => {
    const first = learnSessionCatalog(
      {
        configOptions: DEVIN_CATALOG,
        modes: { currentModeId: "bypass", availableModes: [{ id: "bypass" }] },
      },
      devinProfile,
    )
    const merged = mergeConfigOptionsIntoCatalog(
      first,
      [option({ id: "model", currentValue: "SWE-2", values: ["SWE-2"] })],
      devinProfile,
    )
    expect(merged.mode?.currentModeId).toBe("bypass")
    expect(merged.mode?.source).toBe("modes")
  })

  test("a config_option_update carrier is complete evidence — a facet it omits supersedes older rows (ACP v1)", () => {
    // Merge level: the frame IS the full set — a carrier omitting the
    // effort and mode facets means the catalog has neither (no residual
    // evidence), and unrelated facets drop with them.
    const complete = mergeConfigOptionsIntoCatalog(
      learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile),
      [option({ id: "model", currentValue: "SWE-2", values: ["SWE-2"] })],
      devinProfile,
    )
    expect(complete.model?.currentValue).toBe("SWE-2")
    expect(complete.thinking).toBeUndefined()
    expect(complete.mode).toBeUndefined()
    expect(complete.otherOptions.has("unrelated_feature")).toBe(false)

    // Evidence-tail level: a config_option_update observation row is a
    // complete carrier too — the freshness scan terminates there, so an
    // older session/new row's effort evidence is superseded wholesale and
    // never fills the omitted facet.
    const freshest = freshestCatalogFacetEvidence([
      {
        source: "session/new",
        observedAt: "2026-10-16T00:00:00.000Z",
        foreignSessionID: "fs-1",
        model: { current: "m1", choices: ["m1"] },
        thinking: { current: "t1", choices: ["t1"] },
      },
      {
        source: "config_option_update",
        observedAt: "2026-10-16T01:00:00.000Z",
        foreignSessionID: "fs-1",
        model: { current: "m2", choices: ["m2"] },
      },
    ])
    expect(freshest.model?.current).toBe("m2")
    expect(freshest.thinking).toBeUndefined()
  })
})

describe("evaluateCatalogIntent (pure)", () => {
  const catalogOf = (options: readonly ConfigOption[] = DEVIN_CATALOG) =>
    learnSessionCatalog({ configOptions: options }, devinProfile)

  test("does not mutate the input catalog and never stamps confirmation", () => {
    const catalog = catalogOf()
    const before = JSON.stringify(catalog.rawConfigOptions)
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog,
      catalogOrigin: "creation",
      desired: { model: "SWE-2" },
    })
    expect(result.ok).toBe(true)
    expect(JSON.stringify(catalog.rawConfigOptions)).toBe(before)
    expect(catalog.model?.currentValue).toBe("devin-default")
  })

  test("plans a model write when the desired model differs", () => {
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: catalogOf(),
      catalogOrigin: "creation",
      desired: { model: "SWE-2" },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.writes.map((w) => w.role)).toEqual(["model"])
      expect(result.writes[0]?.optionId).toBe("model")
    }
  })

  test("matching wire state with known origin skips the write", () => {
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: catalogOf(),
      catalogOrigin: "creation",
      desired: { model: "devin-default" },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.writes).toEqual([])
      expect(result.requiresOriginConfirmation).toBe(false)
    }
  })

  test("unknown origin schedules an idempotent confirming write even when wire state matches", () => {
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: catalogOf(),
      catalogOrigin: "unknown",
      desired: { model: "devin-default" },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.writes.map((w) => w.role)).toEqual(["model"])
      expect(result.requiresOriginConfirmation).toBe(true)
    }
  })

  test("prior confirmedApplied suppresses the redundant write even under unknown origin", () => {
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: catalogOf(),
      catalogOrigin: "unknown",
      confirmedApplied: { model: "devin-default" },
      desired: { model: "devin-default" },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.writes).toEqual([])
    }
  })

  test("defers effort validation while a model change is pending", () => {
    // `max` is only advertised on the target model — pre-validation against
    // the current catalog would misrefuse; deferral plans both writes.
    const catalog = catalogOf()
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog,
      catalogOrigin: "creation",
      desired: { model: "SWE-2", thinking: "max" },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.writes.map((w) => w.role)).toEqual(["model", "effort"])
      expect(result.effortValidationDeferred).toBe(true)
    }
  })

  test("validates effort immediately when no model change is pending", () => {
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: catalogOf(),
      catalogOrigin: "creation",
      desired: { thinking: "bogus" },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe("unadvertised-effort")
      expect(result.availableValues).toEqual(["low", "medium", "high"])
    }
  })

  test("refuses unadvertised models and missing catalogs", () => {
    const unadvertsised = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: catalogOf(),
      catalogOrigin: "creation",
      desired: { model: "no-such-model" },
    })
    expect(unadvertsised.ok).toBe(false)
    if (!unadvertsised.ok) expect(unadvertsised.reason).toBe("unadvertised-model")

    const bare = learnSessionCatalog({ configOptions: [option({ id: "x", values: ["1"] })] }, devinProfile)
    const missing = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: bare,
      catalogOrigin: "creation",
      desired: { model: "m" },
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.reason).toBe("missing-model-catalog")
  })

  test("unsupported-effort-facet fires when the profile declares no effort facet", () => {
    const noEffort = { ...antigravityProfile, thinkingFacet: false }
    const result = evaluateCatalogIntent({
      profile: noEffort,
      catalog: learnSessionCatalog({ configOptions: AGY_CATALOG }, noEffort),
      catalogOrigin: "creation",
      desired: { thinking: "high" },
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe("unsupported-effort-facet")
  })

  test("requireBypass plans the delegated-mode write and refuses a catalog without it", () => {
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: catalogOf(),
      catalogOrigin: "creation",
      desired: {},
      requireBypass: { bypassModeIds: ["bypass"] },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.writes[0]?.role).toBe("mode")
      expect(result.writes[0]?.targetValue).toBe("bypass")
      expect(result.writes[0]?.method).toBe("session/set_config_option")
    }
    const missing = evaluateCatalogIntent({
      profile: devinProfile,
      catalog: learnSessionCatalog({ configOptions: [option({ id: "model", values: ["m"] })] }, devinProfile),
      catalogOrigin: "creation",
      desired: {},
      requireBypass: { bypassModeIds: ["bypass"] },
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.reason).toBe("missing-bypass-catalog")
  })

  test("modes-sourced mode catalogs plan session/set_mode", () => {
    const catalog = learnSessionCatalog(
      { configOptions: [], modes: { currentModeId: "normal", availableModes: [{ id: "normal" }, { id: "bypass" }] } },
      devinProfile,
    )
    const result = evaluateCatalogIntent({
      profile: devinProfile,
      catalog,
      catalogOrigin: "creation",
      desired: { mode: "bypass" },
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.writes[0]?.method).toBe("session/set_mode")
  })
})

// A stub engine recording calls, returning scripted payloads per call.
const stubEngine = (script: Array<unknown | Error>) => {
  const calls: Array<{ method: string; configId?: string; value?: string; modeId?: string }> = []
  return {
    calls,
    engine: {
      setConfigOption: async (_sessionId: string, configId: string, value: string) => {
        calls.push({ method: "session/set_config_option", configId, value })
        const next = script.shift()
        if (next instanceof Error) throw next
        return next
      },
      setMode: async (_sessionId: string, modeId: string) => {
        calls.push({ method: "session/set_mode", modeId })
        const next = script.shift()
        if (next instanceof Error) throw next
        return next
      },
    },
  }
}

const optionsOf = (options: readonly ConfigOption[]) => ({ configOptions: options })

describe("executeConfirmedConfigWrite", () => {
  test("ordered mode → model → full relearn → effort → bypass", async () => {
    const { engine, calls } = stubEngine([
      // mode write (configOptions-sourced)
      optionsOf([
        option({ id: "mode", currentValue: "bypass", values: ["normal", "bypass"] }),
        option({ id: "model", currentValue: "devin-default", values: ["devin-default", "SWE-2"] }),
        option({ id: "thought_level", category: "thought_level", currentValue: "medium", values: ["low", "medium", "high"] }),
      ]),
      // model write — response re-advertises effort for the new model
      optionsOf([
        option({ id: "mode", currentValue: "bypass", values: ["normal", "bypass"] }),
        option({ id: "model", currentValue: "SWE-2", values: ["SWE-2"] }),
        option({ id: "thought_level", category: "thought_level", currentValue: "low", values: ["low", "high"] }),
      ]),
      // effort write
      optionsOf([
        option({ id: "mode", currentValue: "bypass", values: ["normal", "bypass"] }),
        option({ id: "model", currentValue: "SWE-2", values: ["SWE-2"] }),
        option({ id: "thought_level", category: "thought_level", currentValue: "high", values: ["low", "high"] }),
      ]),
    ])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { mode: "bypass", model: "SWE-2", thinking: "high" },
      requireBypass: { bypassModeIds: ["bypass"] },
    })
    expect(result.kind).toBe("confirmed")
    expect(calls.map((c) => c.method)).toEqual([
      "session/set_config_option",
      "session/set_config_option",
      "session/set_config_option",
    ])
    expect(calls[0]).toMatchObject({ configId: "mode", value: "bypass" })
    expect(calls[1]).toMatchObject({ configId: "model", value: "SWE-2" })
    expect(calls[2]).toMatchObject({ configId: "thought_level", value: "high" })
    if (result.kind === "confirmed") {
      expect(result.confirmedApplied).toEqual({ mode: "bypass", model: "SWE-2", thinking: "high" })
      expect(result.bypass?.ok).toBe(true)
      expect(result.bypass?.evidence).toBe("observed")
      expect(result.catalog.thinking?.currentValue).toBe("high")
    }
  })

  test("effort write uses the relearned catalog's optionId (AGY thinking_level)", async () => {
    const { engine, calls } = stubEngine([
      // model write: response swaps the effort facet to a per-model id
      optionsOf([
        option({ id: "model", currentValue: "claude-opus-4-6", values: ["claude-opus-4-6"] }),
        option({ id: "thinking_level", category: "thought_level", currentValue: "medium", values: ["low", "medium", "high"] }),
      ]),
      optionsOf([
        option({ id: "model", currentValue: "claude-opus-4-6", values: ["claude-opus-4-6"] }),
        option({ id: "thinking_level", category: "thought_level", currentValue: "high", values: ["low", "medium", "high"] }),
      ]),
    ])
    // antigravityProfile declares thinkingFacet:true (ACP 1.4.0 thinking_level)
    // and resolves the effort optionId via effortOptionIds.
    const catalog = learnSessionCatalog({ configOptions: AGY_CATALOG }, antigravityProfile)
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: antigravityProfile,
      catalog,
      desired: { model: "claude-opus-4-6", thinking: "high" },
    })
    expect(result.kind).toBe("confirmed")
    expect(calls[1]).toMatchObject({ configId: "thinking_level", value: "high" })
  })

  test("post-model effort revalidation fails closed on unadvertised effort", async () => {
    const { engine } = stubEngine([
      optionsOf([
        option({ id: "model", currentValue: "SWE-2", values: ["SWE-2"] }),
        option({ id: "thought_level", category: "thought_level", currentValue: "low", values: ["low"] }),
      ]),
    ])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { model: "SWE-2", thinking: "high" },
    })
    expect(result.kind).toBe("unconfirmed")
    if (result.kind === "unconfirmed") {
      expect(result.stage).toBe("post-model-effort-revalidation")
      expect(result.reason).toBe("unadvertised-effort")
      expect(result.availableValues).toEqual(["low"])
      // The model write already landed — it is reported, not hidden.
      expect(result.appliedWrites.map((w) => w.role)).toEqual(["model"])
    }
  })

  test("malformed model-write response fails closed; no dependent effort write", async () => {
    const { engine, calls } = stubEngine([{ configOptions: "garbage" }, optionsOf(DEVIN_CATALOG)])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { model: "SWE-2", thinking: "high" },
    })
    expect(result.kind).toBe("unconfirmed")
    if (result.kind === "unconfirmed") {
      expect(result.stage).toBe("model-write")
      expect(result.reason).toBe("malformed-write-response")
    }
    expect(calls.length).toBe(1)
  })

  test("unconfirmed model ack stops the chain (no effort write after ambiguous delivery)", async () => {
    const { engine, calls } = stubEngine([{}, optionsOf(DEVIN_CATALOG)])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { model: "SWE-2", thinking: "high" },
    })
    expect(result.kind).toBe("unconfirmed")
    if (result.kind === "unconfirmed") {
      expect(result.stage).toBe("model-write")
      expect(result.reason).toBe("unconfirmed-write-ack")
    }
    expect(calls.length).toBe(1)
  })

  test("standard session/set_mode {} ack is acknowledged, not malformed", async () => {
    const { engine, calls } = stubEngine([{}])
    const catalog = learnSessionCatalog(
      {
        configOptions: DEVIN_CATALOG,
        modes: { currentModeId: "normal", availableModes: [{ id: "normal" }, { id: "bypass" }] },
      },
      devinProfile,
    )
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { mode: "bypass" },
      requireBypass: { bypassModeIds: ["bypass"] },
    })
    expect(result.kind).toBe("confirmed")
    expect(calls[0]?.method).toBe("session/set_mode")
    if (result.kind === "confirmed") {
      expect(result.appliedWrites[0]?.acknowledgedOnly).toBe(true)
      expect(result.bypass?.evidence).toBe("acknowledged")
      expect(result.confirmedApplied.mode).toBe("bypass")
    }
  })

  test("unsupported-method set_mode falls back to set_config_option; other errors do not", async () => {
    const unsupported = new AcpError(-32601, "method not found", undefined, undefined, devinDialect)
    const { engine, calls } = stubEngine([unsupported, optionsOf([option({ id: "mode", currentValue: "bypass", values: ["bypass"] })])])
    const catalog = learnSessionCatalog(
      {
        configOptions: [option({ id: "mode", category: "mode", currentValue: "normal", values: ["normal", "bypass"] })],
        modes: { currentModeId: "normal", availableModes: [{ id: "normal" }, { id: "bypass" }] },
      },
      devinProfile,
    )
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { mode: "bypass" },
    })
    expect(result.kind).toBe("confirmed")
    expect(calls.map((c) => c.method)).toEqual(["session/set_mode", "session/set_config_option"])

    const transport = new Error("socket exploded")
    const { engine: engine2 } = stubEngine([transport])
    const result2 = await executeConfirmedConfigWrite({
      engine: engine2,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { mode: "bypass" },
    })
    expect(result2.kind).toBe("unconfirmed")
    if (result2.kind === "unconfirmed") expect(result2.reason).toBe("rpc-failure")
  })

  test("unsupported-labeled structural error without explicit -32601 does not engage the mirror write", async () => {
    // Synthetic boundary input (decision 135), not an observed vendor reply:
    // a classification label without explicit -32601 is insufficient proof.
    const foreignUnsupported = Object.assign(new Error("engine reports mode write unsupported"), {
      code: -32042,
      permanentFailure: "unsupported operation",
    })
    const { engine, calls } = stubEngine([foreignUnsupported, optionsOf([option({ id: "mode", currentValue: "bypass", values: ["bypass"] })])])
    const catalog = learnSessionCatalog(
      {
        configOptions: [option({ id: "mode", category: "mode", currentValue: "normal", values: ["normal", "bypass"] })],
        modes: { currentModeId: "normal", availableModes: [{ id: "normal" }, { id: "bypass" }] },
      },
      devinProfile,
    )
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { mode: "bypass" },
    })
    expect(result.kind).toBe("unconfirmed")
    if (result.kind === "unconfirmed") expect(result.reason).toBe("rpc-failure")
    expect(calls.map((c) => c.method)).toEqual(["session/set_mode"])

    const codelessUnsupported = Object.assign(new Error("engine reports mode write unsupported"), {
      permanentFailure: "unsupported operation",
    })
    const { engine: engine2, calls: calls2 } = stubEngine([codelessUnsupported])
    const result2 = await executeConfirmedConfigWrite({
      engine: engine2,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { mode: "bypass" },
    })
    expect(result2.kind).toBe("unconfirmed")
    if (result2.kind === "unconfirmed") expect(result2.reason).toBe("rpc-failure")
    expect(calls2.map((c) => c.method)).toEqual(["session/set_mode"])
  })

  test("stale epoch stops before the first wire effect", async () => {
    const { engine, calls } = stubEngine([optionsOf(DEVIN_CATALOG)])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { model: "SWE-2" },
      isCurrent: () => false,
    })
    expect(result.kind).toBe("stale")
    expect(calls.length).toBe(0)
  })

  test("stale check after the await returns stale without adopting the response", async () => {
    const { engine } = stubEngine([optionsOf(DEVIN_CATALOG)])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    let current = true
    const result = await executeConfirmedConfigWrite({
      engine: {
        setConfigOption: async (sid: string, cid: string, v: string) => {
          current = false
          return engine.setConfigOption(sid, cid, v)
        },
        setMode: engine.setMode,
      },
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { model: "SWE-2" },
      isCurrent: () => current,
    })
    expect(result.kind).toBe("stale")
  })

  test("cancelled signal returns cancelled", async () => {
    const { engine, calls } = stubEngine([optionsOf(DEVIN_CATALOG)])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const controller = new AbortController()
    controller.abort()
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: { model: "SWE-2" },
      signal: controller.signal,
    })
    expect(result.kind).toBe("cancelled")
    expect(calls.length).toBe(0)
  })

  test("bypass unconfirmed fails closed at bypass-confirmation stage", async () => {
    const { engine } = stubEngine([])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s1",
      profile: devinProfile,
      catalog,
      desired: {},
      requireBypass: { bypassModeIds: ["bypass"] },
    })
    // current mode is "normal" — the eval plans a bypass write but no script
    // frames remain, so the engine returns undefined → unconfirmed write.
    expect(result.kind).toBe("unconfirmed")
    if (result.kind === "unconfirmed") expect(result.stage).toBe("mode-write")
  })
})

describe("executeConfigOptionWrite (shared single-write primitive)", () => {
  test("confirmed write relearns the full catalog and reports the observed value", async () => {
    const { engine } = stubEngine([
      optionsOf([
        option({ id: "model", currentValue: "SWE-2", values: ["SWE-2"] }),
        option({ id: "unrelated_feature", currentValue: "off", values: ["on", "off"] }),
      ]),
    ])
    const catalog = learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile)
    const result = await executeConfigOptionWrite({
      engine,
      sessionId: "s1",
      catalog,
      optionId: "model",
      value: "SWE-2",
      profile: devinProfile,
    })
    expect(result.kind).toBe("confirmed")
    if (result.kind === "confirmed") {
      expect(result.observed).toBe("SWE-2")
      expect(result.catalog.model?.currentValue).toBe("SWE-2")
      expect(result.catalog.otherOptions.get("unrelated_feature")?.currentValue).toBe("off")
      expect(result.catalog.thinking).toBeUndefined()
    }
  })

  test("unconfirmed and malformed responses stay typed", async () => {
    const empty = await executeConfigOptionWrite({
      engine: stubEngine([{}]).engine,
      sessionId: "s1",
      catalog: learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile),
      optionId: "model",
      value: "SWE-2",
    })
    expect(empty.kind).toBe("unconfirmed")
    const malformed = await executeConfigOptionWrite({
      engine: stubEngine([{ configOptions: [{ id: 3 }] }]).engine,
      sessionId: "s1",
      catalog: learnSessionCatalog({ configOptions: DEVIN_CATALOG }, devinProfile),
      optionId: "model",
      value: "SWE-2",
    })
    expect(malformed.kind).toBe("malformed")
  })
})

describe("verifyHarnessCatalogSustainability (WF-17, evidence-scoped)", () => {
  const catalogWith = (models: readonly string[], efforts?: readonly string[]) =>
    learnSessionCatalog(
      {
        configOptions: [
          option({ id: "model", currentValue: models[0], values: models }),
          ...(efforts === undefined ? [] : [option({ id: "thinking_level", category: "thought_level", currentValue: efforts[0], values: efforts })]),
        ],
      },
      antigravityProfile,
    )

  test("every advertised model id is reported verbatim — argon is ordinary membership, never a placeholder", () => {
    const report = verifyHarnessCatalogSustainability({
      harness: "antigravity",
      catalog: catalogWith(["gemini-4-argon"]),
    })
    expect(report.sustainable).toBe(true)
    expect(report.advertisedModelIds).toEqual(["gemini-4-argon"])
    expect(report.effortSupported).toBe(false)
    expect(report.authMeasured).toBe(false)
    expect(report.authSustainable).toBe(true)
  })

  test("verbatim membership carries every observed id unsuppressed", () => {
    const report = verifyHarnessCatalogSustainability({
      harness: "antigravity",
      catalog: catalogWith(["gemini-4-argon", "gemini-2.5-pro"], ["low", "high"]),
    })
    expect(report.sustainable).toBe(true)
    expect(report.advertisedModelIds).toEqual(["gemini-4-argon", "gemini-2.5-pro"])
    expect(report.effortSupported).toBe(true)
  })

  test("a catalog advertising no models is not sustainable and warns", () => {
    const report = verifyHarnessCatalogSustainability({
      harness: "antigravity",
      catalog: catalogWith([]),
    })
    expect(report.sustainable).toBe(false)
    expect(report.advertisedModelIds).toEqual([])
    expect(report.warnings.some((warning) => warning.includes("no models"))).toBe(true)
  })

  test("recorded not-authenticated verdict is not sustainable; measured vs unmeasured is distinct", () => {
    const denied = verifyHarnessCatalogSustainability({
      harness: "antigravity",
      catalog: catalogWith(["gemini-2.5-pro"]),
      authState: { authenticated: false },
    })
    expect(denied.sustainable).toBe(false)
    expect(denied.authMeasured).toBe(true)
    expect(denied.authSustainable).toBe(false)
    expect(denied.warnings.length).toBeGreaterThan(0)

    const unmeasured = verifyHarnessCatalogSustainability({
      harness: "antigravity",
      catalog: catalogWith(["gemini-2.5-pro"]),
    })
    expect(unmeasured.sustainable).toBe(true)
    expect(unmeasured.authMeasured).toBe(false)
    expect(unmeasured.authSustainable).toBe(true)
  })
})

describe("projectCatalogToProviderModels (WF-18 / V2)", () => {
  const evidence = (partial: Partial<CatalogEvidence>): CatalogEvidence => ({
    v: 1,
    harness: "devin",
    updates: [],
    ...partial,
  })

  test("always includes the nd-delegate sentinel", () => {
    const result = projectCatalogToProviderModels(devinProfile, "workspace-observation")
    expect(result.models["nd-delegate"]).toBeDefined()
    expect(result.sentinelModelId).toBe("nd-delegate")
    expect(result.catalogSustainable).toBe(false)
  })

  test("projects observed models verbatim; doc-level effort alone associates with no model", () => {
    const result = projectCatalogToProviderModels(
      devinProfile,
      "workspace-observation",
      evidence({
        models: ["SWE-2", "SWE-2 Max"],
        thinking: ["low", "high"],
      }),
    )
    expect(result.catalogSustainable).toBe(true)
    expect(result.models["SWE-2"]).toBeDefined()
    expect(result.models["SWE-2 Max"]).toBeDefined()
    // The document's effort array never spreads onto a model — association
    // requires an update row co-observing model and effort facets.
    expect(result.models["SWE-2"]?.variants).toEqual([])
    expect(result.models["SWE-2"]?.availableEffortVariants).toEqual([])
    // Composite <modelId>#<effort> provider rows are never minted.
    expect(result.models["SWE-2#high"]).toBeUndefined()
    expect(Object.keys(result.models).every((id) => !id.includes("#") || id === "SWE-2")).toBe(true)
  })

  test("effort variants attach per model only from co-observed update rows", () => {
    const result = projectCatalogToProviderModels(
      devinProfile,
      "workspace-observation",
      evidence({
        updates: [
          {
            source: "session/new",
            observedAt: "2026-10-16T00:00:00.000Z",
            foreignSessionID: "fs-1",
            harness: "devin",
            model: { choices: ["SWE-2"], current: "SWE-2" },
            thinking: { choices: ["low", "high"], current: "low" },
          },
          {
            source: "config_option_update",
            observedAt: "2026-10-16T00:01:00.000Z",
            foreignSessionID: "fs-1",
            harness: "devin",
            model: { choices: ["SWE-2", "SWE-2 Max"] },
            // No thinking facet in this row — SWE-2 Max gets no variants;
            // SWE-2 keeps the effort evidence its own row co-observed.
          },
        ],
      }),
    )
    expect(result.catalogSustainable).toBe(true)
    expect(result.models["SWE-2"]?.availableEffortVariants).toEqual(["low", "high"])
    expect(result.models["SWE-2"]?.variants).toEqual([{ id: "low" }, { id: "high" }])
    expect(result.models["SWE-2 Max"]?.variants).toEqual([])
    expect(result.models["SWE-2 Max"]?.availableEffortVariants).toEqual([])
    expect(result.models["SWE-2#high"]).toBeUndefined()
  })

  test("effort variants bind only the row's observed current model — an advertised sibling invents no menu (MH-28 P-7)", () => {
    const effortRow = (currentModel: string, efforts: readonly string[]) => ({
      source: "session/new" as const,
      observedAt: "2026-10-16T00:00:00.000Z",
      foreignSessionID: "fs-1",
      harness: "devin",
      // The selector advertises A and B; only `current` was observed in
      // use — co-occurrence on one row is not evidence for every offer.
      model: { choices: ["SWE-2", "SWE-2 Max"], current: currentModel },
      thinking: { choices: efforts, current: efforts[0]! },
    })
    const result = projectCatalogToProviderModels(
      devinProfile,
      "workspace-observation",
      evidence({ updates: [effortRow("SWE-2", ["low", "high"])] }),
    )
    expect(result.models["SWE-2"]?.availableEffortVariants).toEqual(["low", "high"])
    // B was merely advertised on A's row — never observed current: it
    // carries no effort menu at all.
    expect(result.models["SWE-2 Max"]?.availableEffortVariants).toEqual([])
    expect(result.models["SWE-2 Max"]?.variants).toEqual([])

    // A separate observation where B is current earns B its own menu.
    const second = projectCatalogToProviderModels(
      devinProfile,
      "workspace-observation",
      evidence({
        updates: [
          effortRow("SWE-2", ["low", "high"]),
          { ...effortRow("SWE-2 Max", ["mid"]), observedAt: "2026-10-16T00:05:00.000Z" },
        ],
      }),
    )
    expect(second.models["SWE-2"]?.availableEffortVariants).toEqual(["low", "high"])
    expect(second.models["SWE-2 Max"]?.availableEffortVariants).toEqual(["mid"])
  })

  test("a sustainable catalog projects argon as an ordinary observed member", () => {
    const result = projectCatalogToProviderModels(
      antigravityProfile,
      "workspace-observation",
      evidence({ harness: "antigravity", models: ["gemini-4-argon"] }),
    )
    expect(result.catalogSustainable).toBe(true)
    expect(result.models["gemini-4-argon"]).toMatchObject({ id: "gemini-4-argon", providerID: "antigravity" })
  })

  test("a vendor id already carrying #variant is projected verbatim — never re-composed", () => {
    const result = projectCatalogToProviderModels(
      devinProfile,
      "workspace-observation",
      evidence({
        updates: [
          {
            source: "session/new",
            observedAt: "2026-10-16T00:00:00.000Z",
            foreignSessionID: "fs-1",
            harness: "devin",
            model: { choices: ["claude-opus-4-6-thinking#high"] },
            thinking: { choices: ["low", "high"] },
          },
        ],
      }),
    )
    expect(result.models["claude-opus-4-6-thinking#high"]).toBeDefined()
    expect(result.models["claude-opus-4-6-thinking#high#low"]).toBeUndefined()
  })

  test("stale (non-fresh) hint summaries project only the sentinel", () => {
    const result = projectCatalogToProviderModels(devinProfile, "workspace-observation", {
      status: "stale",
      catalogSource: "none",
      staleReason: "scope mismatch",
      models: ["SWE-2"],
    })
    expect(Object.keys(result.models)).toEqual(["nd-delegate"])
  })

  test("a scope-fresh catalog row label becomes the picker name; the model id stays the opaque key", () => {
    const result = projectCatalogToProviderModels(
      claudeFixtureProfile,
      "workspace-observation",
      evidence({
        harness: "claude",
        models: ["mdl-a1b2c3"],
        catalog: {
          fetchId: "fetch-1",
          rows: [
            { key: "mdl-a1b2c3", label: "Claude Sonnet 4.5" },
            { key: "mdl-zz999", label: "Unadvertised Row" },
          ],
        },
      }),
    )
    expect(result.catalogSustainable).toBe(true)
    expect(result.models["mdl-a1b2c3"]).toMatchObject({
      id: "mdl-a1b2c3",
      baseModelId: "mdl-a1b2c3",
      name: "Claude Sonnet 4.5",
      providerID: "claude",
    })
    // A catalog metadata row never resurrects an unadvertised model.
    expect(result.models["mdl-zz999"]).toBeUndefined()
  })

  test("a fresh hint summary's catalog labels advertised models", () => {
    const result = projectCatalogToProviderModels(claudeFixtureProfile, "workspace-observation", {
      status: "fresh",
      catalogSource: "live-session",
      models: ["mdl-a1b2c3"],
      catalog: { fetchId: "fetch-1", rows: [{ key: "mdl-a1b2c3", label: "Claude Sonnet 4.5" }] },
    })
    expect(result.models["mdl-a1b2c3"]?.name).toBe("Claude Sonnet 4.5")
  })

  test("an advertised model with no catalog label keeps the opaque id as its name", () => {
    const result = projectCatalogToProviderModels(
      claudeFixtureProfile,
      "workspace-observation",
      evidence({
        harness: "claude",
        models: ["mdl-bare"],
        catalog: { fetchId: "fetch-1", rows: [{ key: "mdl-bare", access: "open" }] },
      }),
    )
    expect(result.models["mdl-bare"]?.name).toBe("mdl-bare")
  })

  test("the freshest in-scope model observation's catalog labels win over the document's pinned copy", () => {
    const result = projectCatalogToProviderModels(
      claudeFixtureProfile,
      "workspace-observation",
      evidence({
        harness: "claude",
        models: ["mdl-a1b2c3"],
        catalog: { fetchId: "fetch-old", rows: [{ key: "mdl-a1b2c3", label: "Old Name" }] },
        updates: [
          {
            source: "session/new",
            observedAt: "2026-10-24T00:00:00.000Z",
            foreignSessionID: "fs-9",
            harness: "claude",
            model: {
              choices: ["mdl-a1b2c3"],
              catalog: { fetchId: "fetch-new", rows: [{ key: "mdl-a1b2c3", label: "Claude Sonnet 4.5" }] },
            },
          },
        ],
      }),
    )
    expect(result.models["mdl-a1b2c3"]?.name).toBe("Claude Sonnet 4.5")
  })

  test("a foreign-scope observation's catalog never labels an in-scope advertised model", () => {
    const result = projectCatalogToProviderModels(
      claudeFixtureProfile,
      "workspace-observation",
      evidence({
        harness: "claude",
        models: ["mdl-a1b2c3"],
        updates: [
          {
            source: "session/new",
            observedAt: "2026-10-24T00:00:00.000Z",
            foreignSessionID: "fs-x",
            harness: "antigravity",
            model: {
              choices: ["mdl-a1b2c3"],
              catalog: { fetchId: "fetch-foreign", rows: [{ key: "mdl-a1b2c3", label: "Foreign Name" }] },
            },
          },
        ],
      }),
    )
    // Membership comes from the document's own arrays; the foreign row's
    // catalog metadata contributes nothing, so the name stays the opaque id.
    expect(result.models["mdl-a1b2c3"]?.name).toBe("mdl-a1b2c3")
  })

  test("an unselected session/new observation's catalog rows seed per-model variants (M-P2)", () => {
    const result = projectCatalogToProviderModels(
      claudeFixtureProfile,
      "workspace-observation",
      evidence({
        harness: "claude",
        updates: [
          {
            source: "session/new",
            observedAt: "2026-10-24T00:00:00.000Z",
            foreignSessionID: "fs-e0",
            harness: "claude",
            model: {
              choices: ["alpha", "beta"],
              catalog: {
                fetchId: "fetch-eff",
                rows: [
                  { key: "alpha", access: "open", efforts: ["low", "high"] },
                  { key: "beta", access: "open", efforts: ["low"] },
                ],
              },
            },
          },
        ],
      }),
    )
    expect(result.catalogSustainable).toBe(true)
    expect(result.models["alpha"]?.availableEffortVariants).toEqual(["low", "high"])
    expect(result.models["alpha"]?.variants).toEqual([{ id: "low" }, { id: "high" }])
    expect(result.models["beta"]?.availableEffortVariants).toEqual(["low"])
  })

  test("a co-observed effort set replaces — and a complete no-effort row clears — seeded row efforts", () => {
    const replaced = projectCatalogToProviderModels(
      claudeFixtureProfile,
      "workspace-observation",
      evidence({
        harness: "claude",
        updates: [
          {
            source: "session/new",
            observedAt: "2026-10-24T00:00:00.000Z",
            foreignSessionID: "fs-e1",
            harness: "claude",
            model: {
              choices: ["alpha", "beta"],
              current: "alpha",
              catalog: { fetchId: "f-e1", rows: [{ key: "alpha", access: "open", efforts: ["low", "high"] }] },
            },
            thinking: { choices: ["low"], current: "low" },
          },
        ],
      }),
    )
    expect(replaced.models["alpha"]?.availableEffortVariants).toEqual(["low"])

    const cleared = projectCatalogToProviderModels(
      claudeFixtureProfile,
      "workspace-observation",
      evidence({
        harness: "claude",
        updates: [
          {
            source: "session/load",
            observedAt: "2026-10-24T00:05:00.000Z",
            foreignSessionID: "fs-e2",
            harness: "claude",
            model: {
              choices: ["alpha", "beta"],
              current: "alpha",
              catalog: { fetchId: "f-e2", rows: [{ key: "alpha", access: "open", efforts: ["low", "high"] }] },
            },
          },
        ],
      }),
    )
    // A complete snapshot without an effort facet is stronger evidence
    // than the row's declared efforts — the seed never resurrects them.
    expect(cleared.models["alpha"]?.availableEffortVariants).toEqual([])
  })
})

describe("resolveSanitizedMcpServers (WF-20)", () => {
  test("absent input defaults to []", () => {
    const result = resolveSanitizedMcpServers(undefined)
    expect(result).toEqual({ kind: "ok", servers: [] })
    expect(resolveSanitizedMcpServers([])).toEqual({ kind: "ok", servers: [] })
  })

  test("stdio entries sanitize env records to wire pairs", () => {
    const entries: McpServerEntry[] = [
      { name: "fs", command: "mcp-fs", args: ["--root", "/tmp"], env: { KEY: "v1" } },
    ]
    const result = resolveSanitizedMcpServers(entries)
    expect(result.kind).toBe("ok")
    if (result.kind === "ok") {
      expect(result.servers[0]).toEqual({
        name: "fs",
        command: "mcp-fs",
        args: ["--root", "/tmp"],
        env: [{ name: "KEY", value: "v1" }],
      })
    }
  })

  test("env array form passes through", () => {
    const result = resolveSanitizedMcpServers([
      { name: "fs", command: "mcp-fs", env: [{ name: "A", value: "1" }] },
    ])
    expect(result.kind).toBe("ok")
    if (result.kind === "ok") {
      expect((result.servers[0] as { env: readonly { name: string; value: string }[] }).env).toEqual([{ name: "A", value: "1" }])
    }
  })

  test("remote http/sse requires the advertised capability", () => {
    const remote: McpServerEntry[] = [{ type: "http", name: "web", url: "https://mcp.example.com/x" }]
    expect(resolveSanitizedMcpServers(remote).kind).toBe("invalid")
    const allowed = resolveSanitizedMcpServers(remote, { http: true })
    expect(allowed.kind).toBe("ok")
    if (allowed.kind === "ok") expect(allowed.servers[0]).toMatchObject({ type: "http", url: "https://mcp.example.com/x" })
  })

  test("invalid shapes refuse before any session request", () => {
    expect(resolveSanitizedMcpServers([{ name: "", command: "x" }]).kind).toBe("invalid")
    expect(resolveSanitizedMcpServers([{ name: "a" }]).kind).toBe("invalid")
    expect(resolveSanitizedMcpServers([{ name: "a", command: "x", args: [1] }]).kind).toBe("invalid")
    expect(
      resolveSanitizedMcpServers([
        { name: "a", command: "x" },
        { name: "a", command: "y" },
      ]).kind,
    ).toBe("invalid")
    expect(resolveSanitizedMcpServers([{ type: "carrier-pigeon", name: "a", url: "https://x" }]).kind).toBe("invalid")
  })

  test("malformed outer values and entries refuse with a typed invalid — never an incidental throw", () => {
    for (const outer of [null, 0, 42, true, "servers", {}, { servers: [] }] as const) {
      expect(resolveSanitizedMcpServers(outer).kind).toBe("invalid")
    }
    const malformedEntries = [
      null,
      7,
      { name: 9 },
      { name: "x", type: 3 },
      { name: "y", url: "https://ok.example" },
      { name: "v", command: "c", env: { A: 1 } },
      { name: "u", command: "c", env: [{ name: "A" }] },
      { name: "t", command: "c", env: [{ name: "", value: "1" }] },
    ]
    for (const entry of malformedEntries) {
      expect(resolveSanitizedMcpServers([entry]).kind).toBe("invalid")
    }
    expect(resolveSanitizedMcpServers([{ name: "z", type: "http" }], { http: true }).kind).toBe("invalid")
    expect(resolveSanitizedMcpServers([{ name: "w", type: "http", url: "ftp://x" }], { http: true }).kind).toBe("invalid")
    const unknownInput: unknown = [{ name: "fs", command: "mcp-fs" }]
    expect(resolveSanitizedMcpServers(unknownInput).kind).toBe("ok")
  })
})

describe("classifySessionLoadError", () => {
  test("plain not-found is terminal, not cross-account", () => {
    const verdict = classifySessionLoadError(new AcpError(-32000, "session not found", undefined, "session/load", devinDialect))
    expect(verdict.kind).toBe("not-found")
    expect(verdict.isTerminalLoadFailure).toBe(true)
    expect(verdict.isCrossAccountOrStoreError).toBe(false)
  })

  test("GEMINI_HOME/store mismatch is cross-account and terminal", () => {
    const verdict = classifySessionLoadError(
      new AcpError(-32002, "Session not found in the current GEMINI_HOME", undefined, "session/load", antigravityDialect),
      antigravityProfile.crossAccountLoadPatterns,
    )
    expect(verdict.kind).toBe("cross-account-or-store-mismatch")
    expect(verdict.isTerminalLoadFailure).toBe(true)
    expect(verdict.isCrossAccountOrStoreError).toBe(true)

    // Profile-specific pattern `gemini_home` is owned by antigravityProfile, not shared CROSS_ACCOUNT_PATTERN.
    const bareGeminiHome = new AcpError(-32000, "gemini_home mismatch", undefined, "session/load", antigravityDialect)
    expect(classifySessionLoadError(bareGeminiHome).isCrossAccountOrStoreError).toBe(false)
    expect(classifySessionLoadError(bareGeminiHome, antigravityProfile.crossAccountLoadPatterns).isCrossAccountOrStoreError).toBe(true)
  })

  test("a dialect-declared missing conversation outranks the bare -32002 store-mismatch shortcut", async () => {
    const notFoundDialect = {
      id: "not-found-fixture",
      displayName: "NotFoundFixture",
      extractMcpCall: standardDialect.extractMcpCall,
      errorData: (data: Readonly<Record<string, unknown>>) => ({
        ...(data["errorCode"] === "conversation-not-found" ? { loadFailure: "not-found" as const } : {}),
      }),
    }
    const verdict = classifySessionLoadError(
      new AcpError(-32002, "conversation-not-found: ws-1", { failureClass: "invalid", errorCode: "conversation-not-found" }, "session/load", notFoundDialect),
    )
    expect(verdict.kind).toBe("not-found")
    expect(verdict.isCrossAccountOrStoreError).toBe(false)
    expect(verdict.isTerminalLoadFailure).toBe(true)

    // Other harnesses keep their mismatch semantics untouched: the same code
    // from a dialect that declares no verdict still classifies cross-account.
    const devin = classifySessionLoadError(new AcpError(-32002, "load refused", { rawKind: "Unknown" }, "session/load", devinDialect))
    expect(devin.isCrossAccountOrStoreError).toBe(true)
    const standard = classifySessionLoadError(new AcpError(-32002, "load refused", undefined, "session/load", (await import("../src/wire-dialect")).standardDialect))
    expect(standard.isCrossAccountOrStoreError).toBe(true)
    const storeShaped = classifySessionLoadError(
      new AcpError(-32002, "Session not found in the current GEMINI_HOME", undefined, "session/load", notFoundDialect),
    )
    expect(storeShaped.isCrossAccountOrStoreError).toBe(true)
  })

  // The cross-account/store verdict is load-scope evidence: a retained
  // `operation` fact naming prompt/model/mode/new/connect disqualifies it
  // even when the code or message matches the store-mismatch table, so
  // the driver's describeError never recommends re-auth/session-repick for a
  // non-load failure. The rest of the classification stays
  // operation-agnostic.
  test("a present non-load operation disqualifies only the cross-account/store classification", () => {
    // A store-mismatch-shaped message raised by session/prompt is not a
    // load verdict — but the not-found pattern still applies.
    const promptOp = classifySessionLoadError(
      new AcpError(-32002, "Session not found in the current GEMINI_HOME", undefined, "session/prompt", antigravityDialect),
    )
    expect(promptOp.isCrossAccountOrStoreError).toBe(false)
    expect(promptOp.kind).toBe("not-found")
    expect(promptOp.isTerminalLoadFailure).toBe(true)

    // A bare ACP-facts-shaped record from a prompt failure: the -32002
    // code alone cannot certify cross-account/store for a non-load op.
    const synthetic = classifySessionLoadError({ code: -32002, operation: "prompt" })
    expect(synthetic.isCrossAccountOrStoreError).toBe(false)
    expect(synthetic.kind).toBe("transient-or-transport")

    // Store-mismatch message on a set_config_option ("model") failure.
    const modelOp = classifySessionLoadError(
      Object.assign(new Error("session store belongs to a different account"), { code: -32002, operation: "model" }),
    )
    expect(modelOp.isCrossAccountOrStoreError).toBe(false)
    expect(modelOp.kind).toBe("transient-or-transport")

    // Controls: an explicit "load" operation and an absent operation fact
    // keep the current behavior — the same message stays cross-account.
    const loadOp = classifySessionLoadError(
      Object.assign(new Error("session store belongs to a different account"), { code: -32002, operation: "load" }),
    )
    expect(loadOp.isCrossAccountOrStoreError).toBe(true)
    expect(loadOp.kind).toBe("cross-account-or-store-mismatch")
    const noOp = classifySessionLoadError(
      Object.assign(new Error("session store belongs to a different account"), { code: -32002 }),
    )
    expect(noOp.isCrossAccountOrStoreError).toBe(true)
    expect(noOp.kind).toBe("cross-account-or-store-mismatch")
  })

  test("-32602 invalid params is terminal", () => {
    const verdict = classifySessionLoadError(new AcpError(-32602, "bad params", undefined, "session/load", devinDialect))
    expect(verdict.kind).toBe("invalid-params")
    expect(verdict.isTerminalLoadFailure).toBe(true)
  })

  test("boundary-terminal error classes stay terminal even without a pattern match", () => {
    const verdict = classifySessionLoadError(
      new AcpError(-32000, "locked", { [DEVIN_WIRE.meta.errorKind]: "Unauthenticated" }, "session/load", devinDialect),
    )
    expect(verdict.isTerminalLoadFailure).toBe(true)
  })

  test("generic and retryable errors are transient while quota RateLimited is terminal", () => {
    const verdict = classifySessionLoadError(new Error("socket reset"))
    expect(verdict.kind).toBe("transient-or-transport")
    expect(verdict.isTerminalLoadFailure).toBe(false)
    const retryable = classifySessionLoadError(
      new AcpError(-32099, "temporarily unavailable", { retryable: true }, "session/load", devinDialect),
    )
    expect(retryable.kind).toBe("transient-or-transport")
    expect(retryable.isTerminalLoadFailure).toBe(false)
    const rateLimited = classifySessionLoadError(
      new AcpError(-32099, "rate limited", { retryable: true, [DEVIN_WIRE.meta.errorKind]: "RateLimited" }, "session/load", devinDialect),
    )
    expect(rateLimited.kind).toBe("transient-or-transport")
    expect(rateLimited.isTerminalLoadFailure).toBe(true)
  })
})

describe("catalog evidence (moved from native-delegation)", () => {
  const stamp = {
    path: "/usr/bin/fake",
    version: "1.0.0",
  }
  const doc = (): CatalogEvidence => ({
    v: 1,
    harness: "devin",
    acpBinary: stamp,
    authEpoch: 3,
    cwd: "/repo",
    observedAt: "2026-10-16T00:00:00.000Z",
    models: ["SWE-2"],
    thinking: ["low"],
    updates: [],
  })

  test("parseCatalogEvidence round-trips a valid doc and rejects malformed", () => {
    expect(parseCatalogEvidence(doc())?.models).toEqual(["SWE-2"])
    expect(parseCatalogEvidence({ v: 2 })).toBeUndefined()
    expect(parseCatalogEvidence({ v: 1, harness: 7 })).toBeUndefined()
    // A non-canonical observedAt is malformed at the boundary — date-only
    // parses but is not canonical round-trip ISO; the doc rejects, never
    // silently keeps an untimed claim.
    expect(parseCatalogEvidence({ ...doc(), observedAt: "2026-10-16" })).toBeUndefined()
    expect(parseCatalogEvidence({
      ...doc(),
      updates: [{ source: "session/new", observedAt: "zzz-not-a-date", foreignSessionID: "f-1" }],
    })).toBeUndefined()
  })

  // ND-42: the wire-documented bound source — a learned-evidence row like
  // `context-overflow`, never a catalog observation. It round-trips the
  // parser while the existing contextLimit contract stays strict.
  test("parseCatalogEvidence accepts a usage_update bound row and still rejects malformed bounds", () => {
    const row = {
      source: "usage_update" as const,
      observedAt: "2026-11-08T00:00:00.000Z",
      foreignSessionID: "f-1",
      harness: "devin",
      authEpoch: 3,
      cwd: "/repo",
      contextLimit: { model: "SWE-2", tokens: 64 },
    }
    const parsed = parseCatalogEvidence({ ...doc(), updates: [row] })
    expect(parsed?.updates[0]?.source).toBe("usage_update")
    expect(parsed?.updates[0]?.contextLimit).toEqual({ model: "SWE-2", tokens: 64 })
    for (const tokens of [0, -1, 1.5, 9007199254740992]) {
      expect(parseCatalogEvidence({
        ...doc(),
        updates: [{ ...row, contextLimit: { model: "SWE-2", tokens } }],
      })).toBeUndefined()
    }
    // Learned evidence is never a complete catalog observation — a
    // usage row absent a facet cannot terminate the freshness scan.
    expect(isCompleteCatalogObservationRow(row)).toBe(false)
  })

  test("unchangedContextLimitObservation: an identical bound fact dedupes; any change re-observes", () => {
    const base = {
      source: "usage_update" as const,
      observedAt: "2026-11-08T00:00:00.000Z",
      foreignSessionID: "f-1",
      harness: "devin",
      acpBinary: stamp,
      authEpoch: 3,
      cwd: "/repo",
      contextLimit: { model: "SWE-2", tokens: 64 },
    }
    // The bound FACT is (model, tokens, scope) — a later frame from
    // another session/turn reporting the same bound is a repeat.
    expect(unchangedContextLimitObservation(
      { ...base, observedAt: "2026-11-08T01:00:00.000Z", foreignSessionID: "f-2", childSessionID: "c-2" },
      [base],
    )).toBe(true)
    // Changed tokens, a different model, or drifted scope each describe a
    // new fact and earn a tail slot.
    expect(unchangedContextLimitObservation(
      { ...base, contextLimit: { model: "SWE-2", tokens: 128 } }, [base],
    )).toBe(false)
    expect(unchangedContextLimitObservation(
      { ...base, contextLimit: { model: "other-model", tokens: 64 } }, [base],
    )).toBe(false)
    expect(unchangedContextLimitObservation({ ...base, authEpoch: 4 }, [base])).toBe(false)
    expect(unchangedContextLimitObservation({ ...base, cwd: "/elsewhere" }, [base])).toBe(false)
    const { acpBinary: _dropped, ...scopeless } = base
    expect(unchangedContextLimitObservation(scopeless, [base])).toBe(false)
    expect(unchangedContextLimitObservation(base, [])).toBe(false)
    // The comparison targets the FRESHEST same-model same-scope bound row —
    // an older equal row cannot mask a newer differing observation.
    const newer = { ...base, contextLimit: { model: "SWE-2", tokens: 128 } }
    expect(unchangedContextLimitObservation(base, [base, newer])).toBe(false)
    expect(unchangedContextLimitObservation(newer, [base, newer])).toBe(true)
    // An overflow-learned bound under the same model+scope+tokens is the
    // identical fact — the documented row adds nothing.
    expect(unchangedContextLimitObservation(
      base,
      [{ ...base, source: "context-overflow" as const }],
    )).toBe(true)
  })

  test("scope evaluation detects mismatch per field", () => {
    const hint = evaluateCatalogEvidenceScope(doc(), {
      kind: "workspace-observation",
      harness: "devin",
      acpBinary: { path: "/usr/bin/fake", version: "9.9.9" },
      authEpoch: 3,
      cwd: "/repo",
    })
    expect(hint.status).toBe("stale")
    expect(hint.mismatchedFields).toEqual(["acpBinary.version"])
  })

  test("cwd comparison normalizes windows drive-letter case and slashes", () => {
    const stored = { ...doc(), cwd: "C:\\Repo\\" }
    const hint = evaluateCatalogEvidenceScope(stored, {
      kind: "workspace-observation",
      harness: "devin",
      acpBinary: stamp,
      authEpoch: 3,
      cwd: "c:/Repo",
      // CS-SEAM-01: the fold is a WIN32 identity — the caller names the
      // platform the workspace lives on rather than folding separators
      // unconditionally.
    }, (c) => normalizeWorkspaceIdentity(c, "win32"))
    expect(hint.status).toBe("fresh")
  })

  // CS-SEAM-01: on POSIX a backslash is an ordinary filename byte —
  // `/repo\secret` is a real sibling directory of `repo`, never the child
  // `/repo/secret`. The host-default (POSIX) normalizer must not merge
  // them; this doc was stamped under a different workspace than the scope
  // asks about.
  test("cwd comparison is platform-aware: POSIX keeps a backslash literal, so /repo\\secret is stale under /repo/secret", () => {
    const stored = { ...doc(), cwd: "/repo\\secret" }
    const hint = evaluateCatalogEvidenceScope(stored, {
      kind: "workspace-observation",
      harness: "devin",
      acpBinary: stamp,
      authEpoch: 3,
      cwd: "/repo/secret",
    })
    expect(hint.status).toBe("stale")
    expect(hint.mismatchedFields).toEqual(["cwd"])
  })

  test("fresh scope returns catalog fields", () => {
    const hint = evaluateCatalogEvidenceScope(doc(), {
      kind: "workspace-observation",
      harness: "devin",
      acpBinary: stamp,
      authEpoch: 3,
      cwd: "/repo",
    })
    expect(hint.status).toBe("fresh")
    expect(hint.models).toEqual(["SWE-2"])
  })

  // MH-63-ROOT-CATALOG-RESTRICTION (decision 147): the two declared scope
  // lenses. Provider-catalog membership is (harness, selected artifact
  // identity/version, auth/account epoch) — `cwd` stays provenance on the
  // returned scope stamp but never joins membership. Workspace observation
  // keeps the strict (harness, acpBinary, authEpoch, cwd) tuple. Both
  // lenses fail closed on foreign, mismatched or missing stamps.
  describe("catalog scope lenses (MH-63 / decision 147)", () => {
    const wsScope = {
      kind: "workspace-observation" as const,
      harness: "devin",
      acpBinary: stamp,
      authEpoch: 3,
      cwd: "/repo",
    }
    const providerScope = {
      kind: "provider-catalog" as const,
      harness: "devin",
      acpBinary: stamp,
      authEpoch: 3,
    }

    test("provider-catalog: a doc stamped under a different cwd is still in scope — cwd surfaces only as provenance", () => {
      const hint = evaluateCatalogEvidenceScope({ ...doc(), cwd: "/elsewhere" }, providerScope)
      expect(hint.status).toBe("fresh")
      expect(hint.models).toEqual(["SWE-2"])
      expect(hint.mismatchedFields).toBeUndefined()
      expect(hint.scope?.cwd).toBe("/elsewhere")
    })

    test("workspace-observation: the same cross-cwd doc is stale and names cwd", () => {
      const hint = evaluateCatalogEvidenceScope({ ...doc(), cwd: "/elsewhere" }, wsScope)
      expect(hint.status).toBe("stale")
      expect(hint.mismatchedFields).toEqual(["cwd"])
      expect(hint.scope?.cwd).toBe("/elsewhere")
    })

    test("provider-catalog fails closed on artifact and account stamps and never names cwd", () => {
      const foreignPath = evaluateCatalogEvidenceScope(
        { ...doc(), cwd: "/elsewhere", acpBinary: { path: "/other/fake", version: "1.0.0" } },
        providerScope,
      )
      expect(foreignPath.status).toBe("stale")
      expect(foreignPath.mismatchedFields).toEqual(["acpBinary.path"])
      for (const forged of [
        { ...doc(), acpBinary: { path: "/usr/bin/fake", version: "9.9.9" } },
        { ...doc(), authEpoch: 9 },
        { ...doc(), harness: "antigravity" },
      ]) {
        expect(evaluateCatalogEvidenceScope(forged, providerScope).status).toBe("stale")
      }
    })

    test("provider-catalog still requires the persisted stamps — a stamp-missing doc stays stale", () => {
      const { cwd: _c, ...noCwd } = doc()
      expect(evaluateCatalogEvidenceScope(noCwd, providerScope).status).toBe("stale")
      const { acpBinary: _b, ...noBin } = doc()
      expect(evaluateCatalogEvidenceScope(noBin, providerScope).status).toBe("stale")
      const { observedAt: _t, ...noTs } = doc()
      expect(evaluateCatalogEvidenceScope(noTs, providerScope).status).toBe("stale")
    })

    test("provider-catalog rows keep self-certifying: only stamped rows contribute, unstamped rows stay unprovable", () => {
      const stored = {
        ...doc(),
        cwd: "/elsewhere",
        updates: [
          {
            source: "session/new" as const,
            observedAt: "2026-10-16T01:00:00.000Z",
            foreignSessionID: "f-1",
            harness: "devin",
            acpBinary: stamp,
            authEpoch: 3,
            cwd: "/elsewhere",
            model: { choices: ["m-pub"], current: "m-pub" },
          },
          {
            source: "session/new" as const,
            observedAt: "2026-10-16T02:00:00.000Z",
            foreignSessionID: "f-2",
            model: { choices: ["m-rogue"], current: "m-rogue" },
          },
        ],
      }
      const hint = evaluateCatalogEvidenceScope(stored, providerScope)
      expect(hint.status).toBe("fresh")
      expect(hint.models).toEqual(["m-pub"])
    })

    test("projectCatalogToProviderModels honors the declared lens — cross-cwd rows publish only under provider-catalog", () => {
      const { models: _droppedModels, ...docWithoutModels } = doc()
      // The doc stamps `/repo`; its tail row was observed under
      // `/elsewhere`. Workspace-observation keeps comparing the doc's own
      // cwd stamp, so the row stays out; provider-catalog drops cwd from
      // membership, so the same row publishes.
      const stored = {
        ...docWithoutModels,
        updates: [
          {
            source: "session/new" as const,
            observedAt: "2026-10-16T01:00:00.000Z",
            foreignSessionID: "f-1",
            harness: "devin",
            acpBinary: stamp,
            authEpoch: 3,
            cwd: "/elsewhere",
            model: { choices: ["m-a"], current: "m-a" },
          },
        ],
      }
      const providerResult = projectCatalogToProviderModels(devinProfile, "provider-catalog", stored)
      expect(providerResult.models["m-a"]).toBeDefined()
      const workspaceResult = projectCatalogToProviderModels(devinProfile, "workspace-observation", stored)
      expect(workspaceResult.models["m-a"]).toBeUndefined()
      expect(workspaceResult.catalogSustainable).toBe(false)
    })

    // MH-63 F1: the kind vocabulary is exhaustive — a third
    // CatalogScopeKind fails typecheck on this map until every consumer's
    // cwd rule is decided, and `catalogMembershipExpectation` resolves the
    // row boundary through an explicit per-kind switch rather than an
    // implicit else that would silently join the weaker lens.
    test("scope kinds are exhaustive: provider-catalog drops cwd from membership, workspace-observation joins it", () => {
      const joinRule = {
        "provider-catalog": "identity-only",
        "workspace-observation": "identity-and-cwd",
      } satisfies Record<CatalogScopeKind, string>
      expect(Object.keys(joinRule)).toHaveLength(2)

      const identity = { harness: "devin", acpBinary: stamp, authEpoch: 3 }
      const provider = catalogMembershipExpectation(providerScope)
      expect(provider).toEqual(identity)
      expect(provider).not.toHaveProperty("cwd")
      const workspace = catalogMembershipExpectation(wsScope)
      expect(workspace).toEqual({ ...identity, cwd: "/repo" })
    })
  })

  // MH-28 S-2/P-5: evidence rows are isolated by the FULL scope, not just
  // the document stamp. A doc restamped back to A still carries B's rows in
  // its honest append-only tail — the reader must partition by each row's
  // own scope stamp, never read B's model/effort as A's fresh evidence.
  describe("row-scope isolation (MH-28 S-2/P-5)", () => {
    const scopeA = { kind: "workspace-observation" as const, harness: "devin", acpBinary: { path: "/usr/bin/fake", version: "1.0.0" }, authEpoch: 3, cwd: "/repo" }
    const scopeB = { kind: "workspace-observation" as const, harness: "devin", acpBinary: { path: "/usr/bin/fake-b", version: "2.0.0" }, authEpoch: 4, cwd: "/repo" }
    const row = (
      scope: typeof scopeA,
      foreignSessionID: string,
      observedAt: string,
      facets: { readonly model?: { current: string; choices: readonly string[] }; readonly thinking?: { current?: string; choices: readonly string[] } },
    ) => ({
      source: "session/new" as const,
      observedAt,
      foreignSessionID,
      harness: scope.harness,
      acpBinary: scope.acpBinary,
      authEpoch: scope.authEpoch,
      cwd: scope.cwd,
      ...(facets.model === undefined ? {} : { model: { current: facets.model.current, choices: [...facets.model.choices] } }),
      ...(facets.thinking === undefined
        ? {}
        : { thinking: { ...(facets.thinking.current === undefined ? {} : { current: facets.thinking.current }), choices: [...facets.thinking.choices] } }),
    })

    test("A→B→A: the reader filters the tail by each row's own scope — B's fresher rows never land as A's evidence", () => {
      const rowA1 = row(scopeA, "fs-a1", "2026-10-16T00:00:00.000Z", {
        model: { current: "m-a", choices: ["m-a"] },
        thinking: { current: "t-a", choices: ["t-a"] },
      })
      const rowB = row(scopeB, "fs-b1", "2026-10-16T01:00:00.000Z", {
        model: { current: "m-b", choices: ["m-b"] },
        thinking: { current: "t-b", choices: ["t-b"] },
      })
      const rowA2 = row(scopeA, "fs-a2", "2026-10-16T02:00:00.000Z", {
        model: { current: "m-a2", choices: ["m-a2"] },
      })
      const docA = {
        v: 1 as const,
        harness: "devin",
        acpBinary: scopeA.acpBinary,
        authEpoch: 3,
        cwd: "/repo",
        observedAt: "2026-10-16T02:00:00.000Z",
        models: ["m-a2"],
        updates: [rowA1, rowB, rowA2],
      }
      const hint = evaluateCatalogEvidenceScope(docA, scopeA)
      expect(hint.status).toBe("fresh")
      expect(hint.models).toEqual(["m-a2"])
      // A2 carries no thinking row: B's newer thinking must NOT fill it —
      // A's scope has no fresh thinking evidence at all.
      expect(hint.thinking).toBeUndefined()
      expect(hint.currentThinking).toBeUndefined()
      // A1 is the freshest in-scope thinking evidence under A.
      expect(hint.currentModel).toBe("m-a2")
    })

    test("binary and auth-generation mismatch controls: a doc stamped B is stale under A regardless of tail rows", () => {
      const docB = {
        v: 1 as const,
        harness: "devin",
        acpBinary: scopeB.acpBinary,
        authEpoch: 4,
        cwd: "/repo",
        observedAt: "2026-10-16T01:00:00.000Z",
        models: ["m-b"],
        updates: [
          row(scopeA, "fs-a1", "2026-10-16T00:00:00.000Z", { model: { current: "m-a", choices: ["m-a"] } }),
          row(scopeB, "fs-b1", "2026-10-16T01:00:00.000Z", { model: { current: "m-b", choices: ["m-b"] } }),
        ],
      }
      const underA = evaluateCatalogEvidenceScope(docB, scopeA)
      expect(underA.status).toBe("stale")
      expect(underA.mismatchedFields).toEqual(["acpBinary.path", "acpBinary.version", "authEpoch"])
      const epochOff = evaluateCatalogEvidenceScope(docB, { ...scopeB, authEpoch: 9 })
      expect(epochOff.status).toBe("stale")
      expect(epochOff.mismatchedFields).toEqual(["authEpoch"])
      // Under its own B scope the same doc is fresh — and only B rows
      // feed it (A's row is not B evidence).
      const underB = evaluateCatalogEvidenceScope(docB, scopeB)
      expect(underB.status).toBe("fresh")
      expect(underB.models).toEqual(["m-b"])
    })

    test("a row without a scope stamp is unprovable — never fresh, only the document arrays speak for it", () => {
      const legacyRow = {
        source: "config_option_update" as const,
        observedAt: "2026-10-16T03:00:00.000Z",
        foreignSessionID: "fs-legacy",
        model: { current: "m-legacy", choices: ["m-legacy"] },
      }
      const stored = { ...doc(), updates: [legacyRow] }
      const hint = evaluateCatalogEvidenceScope(stored, {
        kind: "workspace-observation",
        harness: "devin",
        acpBinary: stamp,
        authEpoch: 3,
        cwd: "/repo",
      })
      expect(hint.status).toBe("fresh")
      expect(hint.models).toEqual(["SWE-2"])
    })

    // CS-SEAM-01: the row filter shares the document's platform-aware
    // identity — a POSIX `/repo\secret` stamp is a different workspace
    // than `/repo/secret`, so the row stays out of scope (and an honest
    // slash-spelled control row stays in).
    test("row cwd filter is platform-aware: a POSIX backslash-stamped row is out of scope for the slash-spelled cwd", () => {
      const scope = { kind: "workspace-observation" as const, harness: "devin", acpBinary: { path: "/usr/bin/fake", version: "1.0.0" }, authEpoch: 3, cwd: "/repo/secret" }
      const backslashRow = row({ ...scopeA, cwd: "/repo\\secret" }, "fs-bs", "2026-10-16T00:00:00.000Z", {})
      const slashRow = row(scope, "fs-slash", "2026-10-16T00:00:00.000Z", {})
      expect(catalogEvidenceRowInScope(backslashRow, scope)).toBe(false)
      expect(catalogEvidenceRowInScope(slashRow, scope)).toBe(true)
      // The win32 normalizer still folds on request: a Windows-stamped
      // `C:\Repo\` row lands in scope for `c:/Repo`.
      const winRow = row({ ...scopeA, cwd: "C:\\Repo\\" }, "fs-win", "2026-10-16T00:00:00.000Z", {})
      expect(
        catalogEvidenceRowInScope(winRow, { ...scope, cwd: "c:/Repo" }, (c) => normalizeWorkspaceIdentity(c, "win32")),
      ).toBe(true)
    })

    test("complete observations replace superseded same-model effort choices, preserve witnessed variants on unobserved thinking, withdraw explicit empty thinking, and withdraw omitted model facet (MH-24 F3 / H-3)", () => {
      const sameModelNarrowed = {
        ...doc(),
        models: ["m", "other"],
        currentModel: "m",
        thinking: ["high"],
        currentThinking: "high",
        updates: [
          row(scopeA, "fs-1", "2026-10-16T01:00:00.000Z", {
            model: { current: "m", choices: ["m", "other"] },
            thinking: { current: "low", choices: ["low", "high"] },
          }),
          row(scopeA, "fs-1", "2026-10-16T01:05:00.000Z", {
            model: { current: "other", choices: ["m", "other"] },
            thinking: { current: "max", choices: ["max"] },
          }),
          row(scopeA, "fs-1", "2026-10-16T02:00:00.000Z", {
            model: { current: "m", choices: ["m", "other"] },
            thinking: { current: "high", choices: ["high"] },
          }),
        ],
      }
      const narrowedProjected = projectCatalogToProviderModels(devinProfile, "workspace-observation", sameModelNarrowed)
      expect(narrowedProjected.catalogSustainable).toBe(true)
      expect(narrowedProjected.models["m"]?.availableEffortVariants).toEqual(["high"])
      expect(narrowedProjected.models["m"]?.variants).toEqual([{ id: "high" }])
      expect(narrowedProjected.models["other"]?.availableEffortVariants).toEqual(["max"])

      // Later complete observation for `m` omits `thinking` while `doc.thinking` still carries stale top-level values:
      // scope hint reflects the omitted facet, while provider projection preserves `m`'s previously witnessed efforts (H-3).
      const thinkingOmitted = {
        ...sameModelNarrowed,
        updates: [
          ...sameModelNarrowed.updates,
          row(scopeA, "fs-1", "2026-10-16T03:00:00.000Z", {
            model: { current: "m", choices: ["m", "other"] },
          }),
        ],
      }
      const hintNoThinking = evaluateCatalogEvidenceScope(thinkingOmitted, scopeA)
      expect(hintNoThinking.status).toBe("fresh")
      expect(hintNoThinking.models).toEqual(["m", "other"])
      expect(hintNoThinking.thinking).toBeUndefined()
      expect(hintNoThinking.currentThinking).toBeUndefined()
      const omittedProjected = projectCatalogToProviderModels(devinProfile, "workspace-observation", thinkingOmitted)
      expect(omittedProjected.catalogSustainable).toBe(true)
      expect(omittedProjected.models["m"]?.availableEffortVariants).toEqual(["high"])
      expect(omittedProjected.models["m"]?.variants).toEqual([{ id: "high" }])
      expect(omittedProjected.models["other"]?.availableEffortVariants).toEqual(["max"])

      // Explicit empty thinking facet (`choices: []`) withdraws `m`'s variants while preserving siblings.
      const thinkingExplicitlyWithdrawn = {
        ...sameModelNarrowed,
        updates: [
          ...sameModelNarrowed.updates,
          row(scopeA, "fs-1", "2026-10-16T03:30:00.000Z", {
            model: { current: "m", choices: ["m", "other"] },
            thinking: { choices: [] },
          }),
        ],
      }
      const withdrawnProjected = projectCatalogToProviderModels(
        devinProfile,
        "workspace-observation",
        thinkingExplicitlyWithdrawn,
      )
      expect(withdrawnProjected.catalogSustainable).toBe(true)
      expect(withdrawnProjected.models["m"]?.availableEffortVariants).toEqual([])
      expect(withdrawnProjected.models["m"]?.variants).toEqual([])
      expect(withdrawnProjected.models["other"]?.availableEffortVariants).toEqual(["max"])

      // Later complete observation (mode-only config_option_update or empty session/load) omits `model` and `thinking` while top-level `doc.models` still holds stale entries.
      const modelWithdrawn = {
        ...sameModelNarrowed,
        updates: [
          ...sameModelNarrowed.updates,
          row(scopeA, "fs-1", "2026-10-16T04:00:00.000Z", {}),
        ],
      }
      const hintNoModel = evaluateCatalogEvidenceScope(modelWithdrawn, scopeA)
      expect(hintNoModel.status).toBe("fresh")
      expect(hintNoModel.models).toBeUndefined()
      expect(hintNoModel.currentModel).toBeUndefined()
      expect(hintNoModel.thinking).toBeUndefined()
      expect(hintNoModel.currentThinking).toBeUndefined()
      const sentinelOnly = projectCatalogToProviderModels(devinProfile, "workspace-observation", modelWithdrawn)
      expect(sentinelOnly.catalogSustainable).toBe(false)
      expect(Object.keys(sentinelOnly.models)).toEqual(["nd-delegate"])
    })

    test("session/set_config_option is accepted by parseCatalogEvidence and projects per-model effort variants as a complete observation source (MH-24)", () => {
      const agyScope = { harness: "antigravity", acpBinary: { path: "/usr/bin/agy", version: "1.4.0" }, authEpoch: 1, cwd: "/repo" }
      const rawDoc = {
        v: 1,
        harness: "antigravity",
        acpBinary: agyScope.acpBinary,
        authEpoch: 1,
        cwd: "/repo",
        observedAt: "2026-10-18T00:05:00.000Z",
        models: ["gemini-3.8-flash", "gemini-4-argon"],
        currentModel: "gemini-4-argon",
        thinking: ["low", "medium", "high"],
        currentThinking: "high",
        updates: [
          {
            source: "session/new",
            observedAt: "2026-10-18T00:00:00.000Z",
            foreignSessionID: "fs-agy-1",
            harness: "antigravity",
            acpBinary: agyScope.acpBinary,
            authEpoch: 1,
            cwd: "/repo",
            model: { current: "gemini-3.8-flash", choices: ["gemini-3.8-flash", "gemini-4-argon"] },
            thinking: { current: "high", choices: ["low", "medium", "high"] },
          },
          {
            source: "session/set_config_option",
            observedAt: "2026-10-18T00:05:00.000Z",
            foreignSessionID: "fs-agy-1",
            harness: "antigravity",
            acpBinary: agyScope.acpBinary,
            authEpoch: 1,
            cwd: "/repo",
            model: { current: "gemini-4-argon", choices: ["gemini-3.8-flash", "gemini-4-argon"] },
            thinking: { current: "high", choices: ["low", "medium", "high"] },
          },
        ],
      }
      const parsed = parseCatalogEvidence(rawDoc)
      expect(parsed).toBeDefined()
      expect(parsed?.updates.map((u) => u.source)).toEqual(["session/new", "session/set_config_option"])
      const projected = projectCatalogToProviderModels(antigravityProfile, "workspace-observation", parsed)
      expect(projected.catalogSustainable).toBe(true)
      expect(projected.models["gemini-3.8-flash"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
      expect(projected.models["gemini-4-argon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
      expect(projected.models["gemini-4-argon"]?.variants).toEqual([{ id: "low" }, { id: "medium" }, { id: "high" }])
    })

    test("Devin projects only verbatim advertised rows — a profile family hint never mints an unobserved id (MH-58)", () => {
      const devinScope = { harness: "devin", acpBinary: { path: "/usr/bin/devin", version: "0.2.21" }, authEpoch: 1, cwd: "/repo" }
      const advertised = ["adaptive", "swe-2", "swe-2-high", "swe-2-flash-medium", "swe-1-7-lightning-medium"]
      const fullEvidence = parseCatalogEvidence({
        v: 1,
        harness: "devin",
        acpBinary: devinScope.acpBinary,
        authEpoch: 1,
        cwd: "/repo",
        observedAt: "2026-10-18T00:05:00.000Z",
        models: [...advertised],
        currentModel: "swe-2-high",
        thinking: ["medium", "high", "max"],
        currentThinking: "max",
        updates: [
          {
            source: "session/new",
            observedAt: "2026-10-18T00:05:00.000Z",
            foreignSessionID: "fs-devin-1",
            harness: "devin",
            acpBinary: devinScope.acpBinary,
            authEpoch: 1,
            cwd: "/repo",
            model: { current: "swe-2-high", choices: [...advertised] },
            thinking: { current: "max", choices: ["medium", "high", "max"] },
          },
        ],
      })
      const projected = projectCatalogToProviderModels(devinProfile, "workspace-observation", fullEvidence)
      expect(projected.catalogSustainable).toBe(true)
      // The display name is the derived family label — `id`/`baseModelId`
      // stay the opaque wire literal (MH-63).
      expect(projected.models["swe-2-high"]).toEqual({
        id: "swe-2-high",
        providerID: "devin",
        name: "swe-2",
        baseModelId: "swe-2-high",
        availableEffortVariants: ["medium", "high", "max"],
        variants: [{ id: "medium" }, { id: "high" }, { id: "max" }],
        status: "active",
      })
      // An advertised bare stem is itself a verbatim row — never a family redirect.
      expect(projected.models["swe-2"]?.baseModelId).toBe("swe-2")
      // Unobserved spellings mint nothing: no canonical family row, no tier aliases.
      expect(projected.models["swe-2-medium"]).toBeUndefined()
      expect(projected.models["swe-2-max"]).toBeUndefined()
      expect(projected.models["swe-2-flash"]).toBeUndefined()
      for (const id of Object.keys(projected.models)) {
        if (id === devinProfile.sentinelModel) continue
        expect(advertised).toContain(id)
      }

      // The registered profile keeps the verified effort vocabulary frozen and projects the same verbatim inventory.
      const registeredDevin = REGISTERED_PROFILES.find((profile) => profile.id === "devin")!
      expect(registeredDevin).toBe(devinProfile)
      expect(registeredDevin.effortVocabulary).toEqual(["low", "medium", "high", "xhigh", "max"])
      expect(Object.isFrozen(registeredDevin.effortVocabulary)).toBe(true)
      const projectedFromProfile = projectCatalogToProviderModels(registeredDevin, "workspace-observation", fullEvidence)
      expect(projectedFromProfile.models["swe-2"]).toBeDefined()
      expect(projectedFromProfile.models["swe-2-flash-medium"]).toBeDefined()
      expect(projectedFromProfile.models["swe-2-medium"]).toBeUndefined()
    })
  })
})

describe("Antigravity vendor model-catalog evidence (MH-71)", () => {
  const provedSha256 = "e6cabc85878e5beaaac911993751abe314f6c1d89ebfd30a4fc578b7703638eb"
  const scope = {
    harness: "antigravity",
    acpBinary: {
      path: "/fake/agy",
      version: "1.5.17",
      identity: { path: "/fake/agy", realpath: "/fake/agy", sha256: provedSha256, dependencies: [] },
    },
    authEpoch: 4,
    cwd: "/repo",
  }
  const advertised = [
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "claude-sonnet-4-6",
    "claude-opus-4-6-thinking",
    "gpt-oss-120b-medium",
  ]
  const vendorCatalog = {
    availableModelIds: [
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-low",
      "claude-sonnet-4-6",
      "claude-opus-4-6-thinking",
      "gpt-oss-120b-medium",
    ],
  }
  const row = (minute: number, overrides: Record<string, unknown> = {}) => ({
    source: "session/new",
    observedAt: `2026-11-26T00:${String(minute).padStart(2, "0")}:00.000Z`,
    foreignSessionID: `agy-${minute}`,
    ...scope,
    model: { choices: advertised, current: "gemini-4-hydrogen" },
    thinking: { choices: ["low", "medium", "high", "xhigh"], current: "high" },
    vendorCatalog,
    ...overrides,
  })
  const project = (updates: readonly unknown[], kind: CatalogScopeKind = "workspace-observation") => {
    const parsed = parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-11-26T00:30:00.000Z",
      models: advertised,
      updates,
    })
    expect(parsed).toBeDefined()
    return projectCatalogToProviderModels(antigravityProfile, kind, parsed)
  }

  test("the 1.5.17 receipt shape publishes only each logical base model's proved efforts", () => {
    const projected = project([row(0)])
    expect(projected.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(projected.models["gemini-3.8-flash"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
    expect(projected.models["claude-sonnet-4-6"]?.variants).toEqual([])
    expect(projected.models["claude-opus-4-6-thinking"]?.variants).toEqual([])
    expect(projected.models["gpt-oss-120b-medium"]?.variants).toEqual([])
    expect(projected.models["gpt-oss-120b"]).toBeUndefined()
    for (const sku of vendorCatalog.availableModelIds.filter((id) => id !== "claude-sonnet-4-6" && id !== "claude-opus-4-6-thinking" && id !== "gpt-oss-120b-medium")) {
      expect(projected.models[sku]).toBeUndefined()
    }
  })

  test("mixed base+SKU vendor catalogs derive sibling efforts for the base model while bare-only models stay effortless", () => {
    const projected = project([row(0, {
      model: { choices: ["vendor-base", "vendor-bare"] },
      vendorCatalog: { availableModelIds: ["vendor-base", "vendor-base-high", "vendor-bare"] },
      thinking: undefined,
    })])
    expect(projected.models["vendor-base"]?.variants).toEqual([{ id: "high" }])
    expect(projected.models["vendor-bare"]?.variants).toEqual([])
  })

  test("an independently advertised composite does not gain a nested inferred effort", () => {
    const projected = project([row(0, {
      model: { choices: ["gpt-oss-120b-medium"] },
      vendorCatalog: { availableModelIds: ["gpt-oss-120b-medium-high"] },
    })])
    expect(projected.models["gpt-oss-120b-medium"]?.variants).toEqual([])
  })

  test("live vendor catalog composition derives efforts for any advertised model without a SHA witness table", () => {
    expect(antigravityProfile.effortVocabulary).toEqual(["fast", "low", "medium", "high", "xhigh", "max"])
    expect("vendorCatalogComposition" in antigravityProfile.dialect).toBe(false)
    const agy1522Advertised = [
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-argon",
      "claude-sonnet-5-5",
    ]
    const agy1522Vendor = {
      availableModelIds: [
        "gemini-4-neon-low",
        "gemini-4-neon-medium",
        "gemini-4-neon-high",
        "gemini-4-neon-xhigh",
        "gemini-4-carbon-low",
        "gemini-4-carbon-medium",
        "gemini-4-carbon-high",
        "gemini-4-hydrogen-low",
        "gemini-4-hydrogen-medium",
        "gemini-4-hydrogen-high",
        "gemini-4-hydrogen-xhigh",
        "gemini-pro-orchestrator-neon",
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-argon",
        "claude-sonnet-5-5-low",
        "claude-sonnet-5-5-medium",
        "claude-sonnet-5-5-high",
        "claude-sonnet-5-5-max",
        "claude-sonnet-5-5-unranked",
      ],
    }
    const otherBinary = {
      ...scope,
      acpBinary: {
        ...scope.acpBinary,
        version: "1.5.22",
        identity: { ...scope.acpBinary.identity, sha256: "a".repeat(64) },
      },
    }
    const parsed = parseCatalogEvidence({
      v: 1,
      ...otherBinary,
      observedAt: "2026-12-03T00:00:00.000Z",
      models: agy1522Advertised,
      updates: [
        row(0, {
          ...otherBinary,
          model: { choices: agy1522Advertised, current: "gemini-4-neon" },
          thinking: { choices: ["low", "medium", "high", "xhigh"], current: "high" },
          vendorCatalog: agy1522Vendor,
        }),
      ],
    })
    expect(parsed).toBeDefined()
    const projected = projectCatalogToProviderModels(antigravityProfile, "workspace-observation", parsed)
    expect(projected.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(projected.models["gemini-4-carbon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
    expect(projected.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(projected.models["claude-sonnet-5-5"]?.availableEffortVariants).toEqual(["low", "medium", "high", "max"])
    for (const orchestrator of ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon"]) {
      expect(projected.models[orchestrator]?.status).toBe("active")
      expect(projected.models[orchestrator]?.availableEffortVariants).toEqual([])
      expect(projected.models[orchestrator]?.variants).toEqual([])
    }
  })

  test("an effort-less startup model and a later switch to an effort-less model preserve sibling vendor-backed efforts", () => {
    const agy1522Advertised = [
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-argon",
    ]
    const agy1522Vendor = {
      availableModelIds: [
        "gemini-4-neon-low",
        "gemini-4-neon-medium",
        "gemini-4-neon-high",
        "gemini-4-neon-xhigh",
        "gemini-4-carbon-low",
        "gemini-4-carbon-medium",
        "gemini-4-carbon-high",
        "gemini-4-hydrogen-low",
        "gemini-4-hydrogen-medium",
        "gemini-4-hydrogen-high",
        "gemini-4-hydrogen-xhigh",
        "gemini-pro-orchestrator-neon",
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-argon",
      ],
    }
    const startupOrchestrator = project([
      row(0, {
        model: { choices: agy1522Advertised, current: "gemini-pro-orchestrator-neon" },
        thinking: undefined,
        vendorCatalog: agy1522Vendor,
      }),
    ])
    expect(startupOrchestrator.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(startupOrchestrator.models["gemini-4-carbon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
    expect(startupOrchestrator.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(startupOrchestrator.models["gemini-pro-orchestrator-neon"]?.variants).toEqual([])

    const switchedToOrchestrator = project([
      row(0, {
        model: { choices: agy1522Advertised, current: "gemini-4-neon" },
        thinking: { choices: ["low", "medium", "high", "xhigh"], current: "high" },
        vendorCatalog: agy1522Vendor,
      }),
      row(1, {
        source: "session/set_config_option",
        vendorCatalog: undefined,
        model: {
          choices: ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator-neon"],
          current: "gemini-pro-orchestrator-neon",
        },
        thinking: undefined,
      }),
    ])
    expect(switchedToOrchestrator.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(switchedToOrchestrator.models["gemini-4-carbon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
    expect(switchedToOrchestrator.models["gemini-pro-orchestrator-neon"]?.variants).toEqual([])
    expect(switchedToOrchestrator.models["gemini-4-hydrogen"]).toBeUndefined()
  })

  test("direct thinking facet on row.model.current overrides or clears conflicting vendorCatalog SKU derivations", () => {
    // Conflicting SKU: vendorCatalog lists gemini-4-neon-xhigh, but live thinking facet
    // on current model gemini-4-neon only advertises low/medium/high.
    const narrowed = project([
      row(0, {
        model: { choices: ["gemini-4-neon", "gemini-4-carbon"], current: "gemini-4-neon" },
        thinking: { choices: ["low", "medium", "high"], current: "high" },
        vendorCatalog: {
          availableModelIds: [
            "gemini-4-neon-low",
            "gemini-4-neon-medium",
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
            "gemini-4-carbon-low",
            "gemini-4-carbon-medium",
            "gemini-4-carbon-high",
          ],
        },
      }),
    ])
    expect(narrowed.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
    expect(narrowed.models["gemini-4-carbon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])

    // Absent thinking facet on complete row for current model clears its vendor-derived efforts
    // without wiping sibling vendor-derived efforts.
    const clearedCurrent = project([
      row(0, {
        model: { choices: ["gemini-4-neon", "gemini-4-carbon"], current: "gemini-4-neon" },
        thinking: undefined,
        vendorCatalog: {
          availableModelIds: [
            "gemini-4-neon-low",
            "gemini-4-neon-medium",
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
            "gemini-4-carbon-low",
            "gemini-4-carbon-medium",
            "gemini-4-carbon-high",
          ],
        },
      }),
    ])
    expect(clearedCurrent.models["gemini-4-neon"]?.availableEffortVariants).toEqual([])
    expect(clearedCurrent.models["gemini-4-neon"]?.variants).toEqual([])
    expect(clearedCurrent.models["gemini-4-carbon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
  })

  test("resolveSessionEffortChoices refuses bare-only vendorCatalog models as effort-less instead of deferring", () => {
    const effortChoices = resolveSessionEffortChoices({
      profile: antigravityProfile,
      advertisedModelIds: ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"],
      currentModelId: "gemini-pro-orchestrator",
      currentThinkingValues: undefined,
      vendorCatalog: {
        availableModelIds: ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"],
      },
      requestedModelId: "gemini-pro-orchestrator-neon",
      requestedVariant: "high",
    })
    expect(effortChoices("gemini-pro-orchestrator-neon")).toEqual([])
    expect(effortChoices("gemini-pro-orchestrator")).toEqual([])
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-pro-orchestrator-neon",
        "high",
        ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"],
        effortChoices,
      ),
    ).toEqual({
      kind: "unsupported",
      reason: "unadvertised-effort",
      requestedEffort: "high",
    })
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-pro-orchestrator",
        "high",
        ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"],
        effortChoices,
      ),
    ).toEqual({
      kind: "unsupported",
      reason: "unadvertised-effort",
      requestedEffort: "high",
    })
  })

  test("an independently advertised witnessed SKU stays opaque instead of becoming an effort", () => {
    const projected = project([row(0, {
      model: { choices: ["gemini-4-hydrogen", "gemini-4-hydrogen-high"] },
    })])
    expect(projected.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "xhigh"])
    expect(projected.models["gemini-4-hydrogen-high"]?.variants).toEqual([])
  })

  test("unstamped vendor observations do not project variants even for the witnessed artifact", () => {
    const parsed = parseCatalogEvidence({
      v: 1,
      harness: "antigravity",
      observedAt: "2026-11-26T00:30:00.000Z",
      updates: [row(0, { authEpoch: undefined, cwd: undefined, model: { choices: advertised } })],
    })
    expect(parsed).toBeDefined()
    const projected = projectCatalogToProviderModels(antigravityProfile, "provider-catalog", parsed)
    expect(projected.models["gemini-3.8-flash"]?.variants).toEqual([])
  })

  test("a vendor catalog with zero matching effort SKUs falls back to normal co-observation on current model", () => {
    const projected = project([
      row(0, {
        model: { choices: ["gemini-4-neon", "gemini-4-carbon"], current: "gemini-4-carbon" },
        thinking: { choices: ["low", "medium", "high"], current: "medium" },
        vendorCatalog: { availableModelIds: ["gemini-4-neon", "gemini-4-carbon"] },
      }),
    ])
    expect(projected.models["gemini-4-carbon"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
    expect(projected.models["gemini-4-neon"]?.variants).toEqual([])
  })

  test("a complete explicit-empty vendor carrier evicts the prior derived map while retaining proved direct observations", () => {
    const derivedOnly = project([
      row(0, { model: { choices: advertised }, thinking: undefined }),
      row(1, { vendorCatalog: { availableModelIds: [] }, model: { choices: advertised } }),
    ])
    expect(derivedOnly.models["gemini-4-hydrogen"]?.variants).toEqual([])
    expect(derivedOnly.models["gemini-3.8-flash"]?.variants).toEqual([])

    const withDirect = project([
      row(0),
      row(1, { vendorCatalog: { availableModelIds: [] }, model: { choices: advertised } }),
    ])
    expect(withDirect.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(withDirect.models["gemini-3.8-flash"]?.variants).toEqual([])
  })

  test("a silent complete carrier preserves non-current proved efforts and narrows only the current model", () => {
    const projected = project([
      row(0),
      row(1, {
        source: "session/set_config_option",
        vendorCatalog: undefined,
        model: { choices: advertised, current: "gemini-3.8-flash" },
        thinking: { choices: ["low", "medium", "high"], current: "high" },
      }),
    ])
    expect(projected.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(projected.models["gemini-3.8-flash"]?.availableEffortVariants).toEqual(["low", "medium", "high"])
  })

  test("silent carriers withdraw removed models and clear all proved efforts when standard effort evidence disappears", () => {
    const narrowed = project([
      row(0),
      row(1, {
        source: "config_option_update",
        vendorCatalog: undefined,
        model: { choices: ["gemini-4-hydrogen", "claude-sonnet-4-6"], current: "gemini-4-hydrogen" },
        thinking: { choices: ["low", "medium", "high", "xhigh"], current: "high" },
      }),
    ])
    expect(narrowed.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(narrowed.models["gemini-3.8-flash"]).toBeUndefined()

    const cleared = project([
      row(0, { model: { choices: advertised }, thinking: undefined }),
      row(1, { source: "session/load", vendorCatalog: undefined, model: { choices: advertised }, thinking: undefined }),
    ])
    expect(cleared.models["gemini-4-hydrogen"]?.variants).toEqual([])
    expect(cleared.models["gemini-3.8-flash"]?.variants).toEqual([])

    const emptyChoices = project([
      row(0),
      row(1, {
        source: "session/load",
        vendorCatalog: undefined,
        model: { choices: advertised, current: "gemini-4-hydrogen" },
        thinking: { choices: [] },
      }),
    ])
    expect(emptyChoices.models["gemini-4-hydrogen"]?.variants).toEqual([])
    expect(emptyChoices.models["gemini-3.8-flash"]?.variants).toEqual([])
  })

  test("one malformed vendor member is an atomic no-op and never seeds a partial map", () => {
    const malformed = antigravityDialect.sessionVendorCatalog?.({
      models: {
        availableModels: [
          { modelId: "gemini-4-hydrogen-xhigh", name: "Hydrogen" },
          { modelId: 7 },
        ],
      },
    })
    expect(malformed).toEqual({ kind: "malformed" })
    const projected = project([row(0, {
      vendorCatalog: malformed?.kind === "catalog" ? malformed.catalog : undefined,
      model: { choices: advertised },
    })])
    expect(projected.models["gemini-4-hydrogen"]?.variants).toEqual([])
    expect(projected.models["gemini-3.8-flash"]?.variants).toEqual([])
  })

  test("the typed observation round-trips through evidence and a malformed persisted row rejects the document", () => {
    const parsed = parseCatalogEvidence({ v: 1, ...scope, observedAt: "2026-11-26T00:00:00.000Z", updates: [row(0)] })
    expect(parsed?.updates[0]?.vendorCatalog).toEqual(vendorCatalog)
    expect(parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-11-26T00:00:00.000Z",
      updates: [row(0, { vendorCatalog: { availableModelIds: ["gemini-4-hydrogen-xhigh", 7] } })],
    })).toBeUndefined()
    expect(parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-11-26T00:00:00.000Z",
      updates: [row(0, { source: "config_option_update" })],
    })).toBeUndefined()
  })

  test("vendor efforts follow the declared workspace/provider scope lenses and other Harnesses ignore them", () => {
    const foreignCwd = row(0, { cwd: "/other" })
    const workspace = project([foreignCwd])
    expect(workspace.models["gemini-4-hydrogen"]?.variants).toEqual([])
    const provider = project([foreignCwd], "provider-catalog")
    expect(provider.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])

    const devinParsed = parseCatalogEvidence({
      v: 1,
      harness: "devin",
      observedAt: "2026-11-26T00:00:00.000Z",
      models: advertised,
      updates: [{ ...row(0), harness: "devin", model: { choices: advertised } }],
    })
    const devin = projectCatalogToProviderModels(devinProfile, "workspace-observation", devinParsed)
    expect(devin.models["gemini-4-hydrogen"]?.variants).toEqual([])
    expect(devin.models["gemini-3.8-flash"]?.variants).toEqual([])
  })
})

describe("native family projection (MH-63 RED)", () => {
  const carriers = [
    "adaptive",
    "swe-2-high",
    "swe-2-flash-medium",
    "gpt-6-1-terra-medium",
    "claude-opus-5-5-medium",
  ] as const
  const carrierEfforts: Record<string, readonly string[]> = {
    "swe-2-high": ["medium", "high", "max"],
    "swe-2-flash-medium": ["medium", "high"],
    "gpt-6-1-terra-medium": ["low", "medium", "high"],
    "claude-opus-5-5-medium": ["medium", "high"],
  }
  const update = (
    model: string,
    thinking: readonly string[],
    index: number,
    choices: readonly string[] = carriers,
  ): CatalogEvidence["updates"][number] => ({
    source: "session/new",
    observedAt: `2026-11-13T00:0${index}:00.000Z`,
    foreignSessionID: `dev-red-${index}`,
    harness: "devin",
    acpBinary: { path: "/fake/devin", version: "3000.12.57" },
    authEpoch: 7,
    cwd: "/fake/workspace/devin",
    model: { choices: [...choices], current: model },
    thinking: { choices: thinking, current: thinking[0]! },
  })
  const carrierUpdates = Object.entries(carrierEfforts).map(([model, thinking], index) => update(model, thinking, index))
  const evidence: CatalogEvidence = {
    v: 1,
    harness: "devin",
    acpBinary: { path: "/fake/devin", version: "3000.12.57" },
    authEpoch: 7,
    cwd: "/fake/workspace/devin",
    observedAt: "2026-11-13T00:00:00.000Z",
    models: [...carriers],
    currentModel: "swe-2-high",
    thinking: ["low", "medium", "high", "xhigh", "max"],
    currentThinking: "high",
    updates: carrierUpdates,
  }

  const projectedFamily = (familyId: string, wireModelId: string, variants: readonly string[]) => {
    const projected = projectCatalogToProviderModels(devinProfile, "workspace-observation", evidence)
    expect(projected.catalogSustainable).toBe(true)
    const carrier = projected.models[wireModelId]
    expect({ id: carrier?.id, baseModelId: carrier?.baseModelId, status: carrier?.status }).toEqual({
      id: wireModelId,
      baseModelId: wireModelId,
      status: "deprecated",
    })
    expect(carrier?.variants).toEqual(variants.map((id) => ({ id })))
    const family = projected.models[familyId]
    expect({ id: family?.id, baseModelId: family?.baseModelId, status: family?.status }).toEqual({
      id: familyId,
      baseModelId: familyId,
      status: "active",
    })
    expect(family?.variants).toEqual(variants.map((id) => ({ id })))
    return projected
  }

  test("SWE2 observed carrier publishes swe-2 with the wire modelID separate", () => {
    const projected = projectedFamily("swe-2", "swe-2-high", ["medium", "high", "max"])
    for (const invented of ["swe-2-medium", "swe-2-max"]) expect(projected.models[invented]).toBeUndefined()
  })

  test("Flash observed carrier publishes swe-2-flash with its own choices", () => {
    const projected = projectedFamily("swe-2-flash", "swe-2-flash-medium", ["medium", "high"])
    for (const invented of ["swe-2-flash-high", "swe-2-flash-max"]) expect(projected.models[invented]).toBeUndefined()
  })

  test("Terra observed carrier publishes gpt-6-1-terra with its own choices", () => {
    const projected = projectedFamily("gpt-6-1-terra", "gpt-6-1-terra-medium", ["low", "medium", "high"])
    for (const invented of ["gpt-6-1-terra-high", "gpt-6-1-terra-max"]) expect(projected.models[invented]).toBeUndefined()
  })

  test("Claude observed carrier publishes claude-opus-5-5 with its own choices", () => {
    const projected = projectedFamily("claude-opus-5-5", "claude-opus-5-5-medium", ["medium", "high"])
    for (const invented of ["claude-opus-5-5-high", "claude-opus-5-5-max"]) expect(projected.models[invented]).toBeUndefined()
  })

  test("a fusion carrier keeps its full id and mints no stripped family row", () => {
    const fusion = "fusion-claude-opus-5-5-medium-sidekick-swe-2-high"
    const projected = projectCatalogToProviderModels(devinProfile, "workspace-observation", {
      ...evidence,
      models: [...carriers, fusion],
      updates: [
        ...carrierUpdates,
        update(fusion, ["medium", "high", "max"], 9, [...carriers, fusion]),
      ],
    })
    expect(projected.models[fusion]?.name).toBe(fusion)
    expect(projected.models["fusion-claude-opus-5-5-medium-sidekick-swe-2"]).toBeUndefined()
  })
})

describe("resolveModelSelection (MH-58)", () => {
  const advertised = [
    "adaptive",
    "swe-2",
    "swe-2-medium",
    "swe-2-high",
    "swe-2-max",
    "swe-2-flash-medium",
    "swe-2-flash-max",
  ]
  const thinking = ["low", "medium", "high", "xhigh", "max"]

  test("a raw advertised wire id resolves verbatim; an encoded tier reads as its own resolved effort", () => {
    expect(resolveModelSelection(devinProfile, "swe-2-flash-medium", undefined, advertised, thinking)).toEqual({
      kind: "exact",
      wireModelId: "swe-2-flash-medium",
      resolvedEffort: "medium",
    })
    expect(resolveModelSelection(devinProfile, "adaptive", undefined, advertised, thinking)).toEqual({
      kind: "exact",
      wireModelId: "adaptive",
    })
  })

  test("the singleton swe-2-flash#medium resolves to freshly advertised swe-2-flash-medium with no family prerequisite", () => {
    expect(
      resolveModelSelection(devinProfile, "swe-2-flash", "medium", ["adaptive", "swe-2-flash-medium"], thinking),
    ).toEqual({
      kind: "alias",
      wireModelId: "swe-2-flash-medium",
      resolvedEffort: "medium",
      effortClaim: { value: "medium", kind: "id-encoded" },
      aliasSource: "encoded-effort-normalization",
    })
    // Exact beats inferred: even with the bare stem itself advertised, the encoded tier row wins.
    const overStem = resolveModelSelection(
      devinProfile,
      "swe-2-flash",
      "medium",
      ["swe-2-flash", "adaptive", "swe-2-flash-medium"],
      thinking,
    )
    expect(overStem.kind === "unsupported" ? undefined : overStem.wireModelId).toBe("swe-2-flash-medium")
  })

  test("an explicit #tier override selects the exact advertised tier row; a matching suffix stays exact", () => {
    expect(resolveModelSelection(devinProfile, "swe-2-high", "max", advertised, thinking)).toEqual({
      kind: "substituted",
      wireModelId: "swe-2-max",
      requestedEffort: "max",
      resolvedEffort: "max",
      effortClaim: { value: "max", kind: "id-encoded" },
      substitution: "tier-override",
    })
    expect(resolveModelSelection(devinProfile, "swe-2-medium", "medium", advertised, thinking)).toEqual({
      kind: "exact",
      wireModelId: "swe-2-medium",
      resolvedEffort: "medium",
      effortClaim: { value: "medium", kind: "id-encoded" },
    })
  })

  test("a bare stem's #effort is an encoded-effort alias; a stem with no encoded row falls to the verified facet path", () => {
    expect(resolveModelSelection(devinProfile, "swe-2", "max", advertised, thinking)).toEqual({
      kind: "alias",
      wireModelId: "swe-2-max",
      resolvedEffort: "max",
      effortClaim: { value: "max", kind: "id-encoded" },
      aliasSource: "encoded-effort-normalization",
    })
    // `swe-2-low` is unadvertised: the advertised stem's own effort facet carries `low`.
    expect(resolveModelSelection(devinProfile, "swe-2", "low", advertised, thinking)).toEqual({
      kind: "exact",
      wireModelId: "swe-2",
      resolvedEffort: "low",
      effortViaFacet: "low",
      effortClaim: { value: "low", kind: "facet" },
    })
    expect(resolveModelSelection(devinProfile, "adaptive", "high", advertised, thinking)).toEqual({
      kind: "exact",
      wireModelId: "adaptive",
      resolvedEffort: "high",
      effortViaFacet: "high",
      effortClaim: { value: "high", kind: "facet" },
    })
  })

  test("an unadvertised effort walks nearest-higher then nearest-lower under verified semantic rank", () => {
    // swe-2-flash-high unadvertised; the carrier's own facet is absent, so
    // max is the nearest higher sibling row.
    expect(
      resolveModelSelection(devinProfile, "swe-2-flash-medium", "high", advertised, () => undefined),
    ).toEqual({
      kind: "substituted",
      wireModelId: "swe-2-flash-max",
      requestedEffort: "high",
      resolvedEffort: "max",
      effortClaim: { value: "max", kind: "id-encoded" },
      substitution: "nearest-higher",
    })
    // The carrier's own row is never a substitution for itself: with no
    // usable facet evidence and no other `<stem>-<tier>` sibling, the
    // ladder exhausts to a named refusal instead of silently re-resolving
    // onto the requested id's own encoded tier.
    expect(
      resolveModelSelection(devinProfile, "swe-2-flash-medium", "xhigh", ["adaptive", "swe-2-flash-medium"], () => undefined),
    ).toEqual({ kind: "unsupported", reason: "unadvertised-effort", requestedEffort: "xhigh" })
    // A DIFFERENT advertised sibling row still wins — `swe-2-flash-max` is
    // the nearest higher, never the requested row itself.
    expect(
      resolveModelSelection(
        devinProfile,
        "swe-2-flash-medium",
        "xhigh",
        ["adaptive", "swe-2-flash-medium", "swe-2-flash-max"],
        () => undefined,
      ),
    ).toEqual({
      kind: "substituted",
      wireModelId: "swe-2-flash-max",
      requestedEffort: "xhigh",
      resolvedEffort: "max",
      effortClaim: { value: "max", kind: "id-encoded" },
      substitution: "nearest-higher",
    })
    // Rank is the verified vocabulary, never wire `choices` order — a reordered facet list changes nothing.
    const reordered = resolveModelSelection(devinProfile, "swe-2-flash-medium", "high", advertised, () => [
      "max",
      "low",
      "xhigh",
      "high",
      "medium",
    ])
    expect(reordered.kind === "unsupported" ? undefined : reordered.wireModelId).toBe("swe-2-flash-medium")
    expect(reordered.kind === "unsupported" ? undefined : reordered.effortViaFacet).toBe("high")
  })

  test("exhausted ladders and out-of-vocabulary efforts refuse by name — never a guess", () => {
    // No advertised presence for the stem at all — the missing thing is the model.
    expect(
      resolveModelSelection(devinProfile, "swe-2-flash-medium", "xhigh", ["adaptive", "swe-2"], ["low", "medium", "high"]),
    ).toEqual({ kind: "unsupported", reason: "unadvertised-model", requestedEffort: "xhigh" })
    // The stem resolves but the effort cannot be placed — named effort refusal.
    expect(
      resolveModelSelection(devinProfile, "swe-2-flash", "xhigh", ["adaptive", "swe-2-flash"], ["low", "medium", "high"]),
    ).toEqual({ kind: "unsupported", reason: "unadvertised-effort", requestedEffort: "xhigh" })
    expect(resolveModelSelection(devinProfile, "swe-2", "bogus", advertised, thinking)).toEqual({
      kind: "unsupported",
      reason: "unknown-effort",
      requestedEffort: "bogus",
    })
    expect(resolveModelSelection(devinProfile, "swe-2-flash-medium", "bogus", advertised, thinking)).toEqual({
      kind: "unsupported",
      reason: "unknown-effort",
      requestedEffort: "bogus",
    })
  })

  test("an unadvertised concrete id refuses; an unadvertised bare stem over tier siblings refuses ambiguous", () => {
    expect(resolveModelSelection(devinProfile, "swe-9-ultra", undefined, advertised, thinking)).toEqual({
      kind: "unsupported",
      reason: "unadvertised-model",
    })
    // `swe-2` not advertised while `swe-2-medium/high` are: catalog position is never a default.
    expect(
      resolveModelSelection(devinProfile, "swe-2", undefined, ["adaptive", "swe-2-medium", "swe-2-high"], thinking),
    ).toEqual({ kind: "unsupported", reason: "ambiguous-stem" })
  })

  test("a tier-suffixed request on a session facet resolves its own carrier first — the advertised stem is only the fallback", () => {
    // The flat session facet carries `max` for every row: `swe-2-high#max`
    // lands an exact facet write on the carrier, never a stem substitution.
    expect(
      resolveModelSelection(devinProfile, "swe-2-high", "max", ["adaptive", "swe-2", "swe-2-high"], thinking),
    ).toEqual({
      kind: "exact",
      wireModelId: "swe-2-high",
      resolvedEffort: "max",
      effortViaFacet: "max",
      effortClaim: { value: "max", kind: "facet" },
    })
    // The genuine stem fallback: the carrier advertises NO facet evidence,
    // the advertised stem's own facet carries the value — same-model-facet.
    expect(
      resolveModelSelection(devinProfile, "swe-2-high", "max", ["adaptive", "swe-2", "swe-2-high"], (id) =>
        id === "swe-2" ? ["low", "medium", "high", "max"] : undefined,
      ),
    ).toEqual({
      kind: "substituted",
      wireModelId: "swe-2",
      requestedEffort: "max",
      resolvedEffort: "max",
      effortViaFacet: "max",
      effortClaim: { value: "max", kind: "facet" },
      substitution: "same-model-facet",
    })
  })

  test("a profile with no verified effort vocabulary applies #variant through the facet path only — no tier grammar", () => {
    expect(
      resolveModelSelection(claudeFixtureProfile, "z-ai/glm-5.1", "high", ["z-ai/glm-5.1"], ["low", "high"]),
    ).toEqual({
      kind: "exact",
      wireModelId: "z-ai/glm-5.1",
      resolvedEffort: "high",
      effortViaFacet: "high",
      effortClaim: { value: "high", kind: "facet" },
    })
    expect(resolveModelSelection(claudeFixtureProfile, "z-ai/glm-5.1-high", undefined, ["z-ai/glm-5.1"], ["low", "high"])).toEqual(
      { kind: "unsupported", reason: "unadvertised-model" },
    )
  })

  test("strict-facet profile (Antigravity) never substitutes or encodes tier ladders on -high model rows", () => {
    expect(antigravityProfile.effortSelection).toBe("strict-facet")
    // Explicit #xhigh on an advertised -high model refuses with ZERO substitution to -high.
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-4-carbon-high",
        "xhigh",
        ["gemini-4-carbon-high", "gemini-4-carbon"],
        (id) => (id === "gemini-4-carbon-high" ? ["low", "medium", "high"] : undefined),
      ),
    ).toEqual({
      kind: "unsupported",
      reason: "unadvertised-effort",
      requestedEffort: "xhigh",
    })
    // Explicit #high on an advertised -high model with NO effort facet refuses instead of id-encoded exact.
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-3.8-flash-high",
        "high",
        ["gemini-3.8-flash-high", "gemini-3.8-flash"],
        undefined,
      ),
    ).toEqual({
      kind: "unsupported",
      reason: "unadvertised-effort",
      requestedEffort: "high",
    })
    // Explicit #xhigh on bare gemini-4-carbon when gemini-4-carbon-high is advertised refuses without substituting to -high.
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-4-carbon",
        "xhigh",
        ["gemini-4-carbon", "gemini-4-carbon-high"],
        (id) => (id === "gemini-4-carbon" ? ["low", "medium", "high"] : undefined),
      ),
    ).toEqual({
      kind: "unsupported",
      reason: "unadvertised-effort",
      requestedEffort: "xhigh",
    })
    // Unknown effort returns unknown-effort when vocabulary is declared.
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-4-carbon",
        "bogus",
        ["gemini-4-carbon"],
        ["low", "medium", "high"],
      ),
    ).toEqual({
      kind: "unsupported",
      reason: "unknown-effort",
      requestedEffort: "bogus",
    })
    // Valid facet choice mints exact + facet effortClaim.
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-4-carbon",
        "high",
        ["gemini-4-carbon"],
        ["low", "medium", "high"],
      ),
    ).toEqual({
      kind: "exact",
      wireModelId: "gemini-4-carbon",
      resolvedEffort: "high",
      effortViaFacet: "high",
      effortClaim: { value: "high", kind: "facet" },
    })
    // Bare advertised -high row resolves verbatim with no implied resolvedEffort.
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-3.8-flash-high",
        undefined,
        ["gemini-3.8-flash-high"],
        undefined,
      ),
    ).toEqual({
      kind: "exact",
      wireModelId: "gemini-3.8-flash-high",
    })
    // Unadvertised bare stem refuses unadvertised-model even if a -high row is advertised.
    expect(
      resolveModelSelection(
        antigravityProfile,
        "gemini-3.8-flash",
        undefined,
        ["gemini-3.8-flash-high"],
        ["low", "medium", "high"],
      ),
    ).toEqual({
      kind: "unsupported",
      reason: "unadvertised-model",
    })
  })

  test("the canonical effort claim rides the deliberate #variant — a bare tier id mints none", () => {
    expect(
      resolveModelSelection(devinProfile, "swe-2-high", undefined, advertised, thinking),
    ).toEqual({ kind: "exact", wireModelId: "swe-2-high", resolvedEffort: "high" })
    const bare = resolveModelSelection(devinProfile, "swe-2-high", undefined, advertised, thinking)
    expect(bare.kind === "unsupported" ? "unsupported" : bare.effortClaim).toBeUndefined()
  })

  test("the same-model facet rung reads the choices of the row the write lands on — never the requested row's", () => {
    // Per-row choices: the stem `swe-2` facet can carry `max`, so the
    // tier-suffixed request lands on the stem as an honest facet
    // substitution.
    expect(
      resolveModelSelection(devinProfile, "swe-2-high", "max", ["adaptive", "swe-2", "swe-2-high"], (id) =>
        id === "swe-2" ? ["low", "medium", "high", "max"] : undefined,
      ),
    ).toEqual({
      kind: "substituted",
      wireModelId: "swe-2",
      requestedEffort: "max",
      resolvedEffort: "max",
      effortViaFacet: "max",
      effortClaim: { value: "max", kind: "facet" },
      substitution: "same-model-facet",
    })
    // The carrier's OWN choices adjudicate first: `swe-2-high` advertises a
    // facet carrying `max`, so the deliberate variant lands an exact facet
    // write on the requested row — never the stem's menu, never a
    // silent collapse onto the encoded tier.
    expect(
      resolveModelSelection(devinProfile, "swe-2-high", "max", ["adaptive", "swe-2", "swe-2-high"], (id) =>
        id === "swe-2" ? ["low", "medium", "high"] : id === "swe-2-high" ? ["max"] : undefined,
      ),
    ).toEqual({
      kind: "exact",
      wireModelId: "swe-2-high",
      resolvedEffort: "max",
      effortViaFacet: "max",
      effortClaim: { value: "max", kind: "facet" },
    })
  })

  // MH-63/Plan 19 (REQ-HARN-26): Devin's wire advertises carrier rows in
  // `<stem>-<tier>` form — the carrier IS the model row the effort facet
  // write lands on. The verified same-model facet rung must consult the
  // carrier's own advertised choices, ordered before the bare-stem arm and
  // the sibling walk, so a deliberate `#variant` resolves exactly, walks the
  // carrier's own facet choices nearest-higher/nearest-lower, or refuses by
  // name — never a silent collapse onto the encoded tier.
  describe("carrier-first facet resolution (MH-63)", () => {
    const carrierWire = ["adaptive", "gpt-6-1-terra-medium", "swe-2-high", "swe-2-flash-medium"]
    const carrierFacet = ["medium", "high", "max"]

    test("an effort the carrier's own facet advertises resolves exact on the carrier with a facet claim", () => {
      expect(resolveModelSelection(devinProfile, "swe-2-high", "max", carrierWire, carrierFacet)).toEqual({
        kind: "exact",
        wireModelId: "swe-2-high",
        resolvedEffort: "max",
        effortViaFacet: "max",
        effortClaim: { value: "max", kind: "facet" },
      })
      expect(resolveModelSelection(devinProfile, "gpt-6-1-terra-medium", "high", carrierWire, carrierFacet)).toEqual({
        kind: "exact",
        wireModelId: "gpt-6-1-terra-medium",
        resolvedEffort: "high",
        effortViaFacet: "high",
        effortClaim: { value: "high", kind: "facet" },
      })
    })

    test("an unadvertised effort walks the carrier's own choices — xhigh lands max as nearest-higher-facet", () => {
      expect(resolveModelSelection(devinProfile, "gpt-6-1-terra-medium", "xhigh", carrierWire, carrierFacet)).toEqual({
        kind: "substituted",
        wireModelId: "gpt-6-1-terra-medium",
        requestedEffort: "xhigh",
        resolvedEffort: "max",
        effortViaFacet: "max",
        effortClaim: { value: "max", kind: "facet" },
        substitution: "nearest-higher-facet",
      })
      // low below every carrier choice lands medium the same way.
      expect(resolveModelSelection(devinProfile, "swe-2-high", "low", carrierWire, carrierFacet)).toEqual({
        kind: "substituted",
        wireModelId: "swe-2-high",
        requestedEffort: "low",
        resolvedEffort: "medium",
        effortViaFacet: "medium",
        effortClaim: { value: "medium", kind: "facet" },
        substitution: "nearest-higher-facet",
      })
      // With no higher carrier choice advertised, the nearest lower wins.
      expect(
        resolveModelSelection(devinProfile, "swe-2-high", "xhigh", carrierWire, (id) =>
          id === "swe-2-high" ? ["medium", "high"] : undefined,
        ),
      ).toEqual({
        kind: "substituted",
        wireModelId: "swe-2-high",
        requestedEffort: "xhigh",
        resolvedEffort: "high",
        effortViaFacet: "high",
        effortClaim: { value: "high", kind: "facet" },
        substitution: "nearest-lower-facet",
      })
    })

    test("a carrier with no usable facet evidence refuses unadvertised-effort — never a collapse onto its own tier", () => {
      for (const evidence of [undefined, [] as readonly string[], () => undefined] as const) {
        expect(resolveModelSelection(devinProfile, "gpt-6-1-terra-medium", "xhigh", ["adaptive", "gpt-6-1-terra-medium"], evidence)).toEqual({
          kind: "unsupported",
          reason: "unadvertised-effort",
          requestedEffort: "xhigh",
        })
      }
      expect(resolveModelSelection(devinProfile, "gpt-6-1-terra-medium", "bogus", carrierWire, carrierFacet)).toEqual({
        kind: "unsupported",
        reason: "unknown-effort",
        requestedEffort: "bogus",
      })
    })
  })
})

describe("native family#variant resolution (MH-63 RED)", () => {
  const carrierWire = [
    "adaptive",
    "swe-2-high",
    "swe-2-flash-medium",
    "gpt-6-1-terra-medium",
    "claude-opus-5-5-medium",
  ] as const
  const carrierEfforts = (id: string): readonly string[] | undefined => {
    switch (id) {
      case "swe-2-high":
        return ["medium", "high", "max"]
      case "swe-2-flash-medium":
        return ["medium", "high"]
      case "gpt-6-1-terra-medium":
        return ["low", "medium", "high"]
      case "claude-opus-5-5-medium":
        return ["medium", "high"]
      default:
        return undefined
    }
  }

  test("swe-2#max resolves the observed carrier facet max, never nearest-lower high", () => {
    expect(resolveModelSelection(devinProfile, "swe-2", "max", carrierWire, carrierEfforts)).toEqual({
      kind: "alias",
      wireModelId: "swe-2-high",
      resolvedEffort: "max",
      effortViaFacet: "max",
      effortClaim: { value: "max", kind: "facet" },
      aliasSource: "encoded-effort-normalization",
    })
  })

  test("swe-2#medium uses the carrier facet medium, not the higher sibling", () => {
    expect(resolveModelSelection(devinProfile, "swe-2", "medium", carrierWire, carrierEfforts)).toEqual({
      kind: "alias",
      wireModelId: "swe-2-high",
      resolvedEffort: "medium",
      effortViaFacet: "medium",
      effortClaim: { value: "medium", kind: "facet" },
      aliasSource: "encoded-effort-normalization",
    })
  })

  test("swe-2#xhigh walks the carrier facet to max — never high, never a sibling id", () => {
    expect(resolveModelSelection(devinProfile, "swe-2", "xhigh", carrierWire, carrierEfforts)).toEqual({
      kind: "substituted",
      wireModelId: "swe-2-high",
      requestedEffort: "xhigh",
      resolvedEffort: "max",
      effortViaFacet: "max",
      effortClaim: { value: "max", kind: "facet" },
      substitution: "nearest-higher-facet",
    })
  })

  test("swe-2#bogus refuses unknown-effort on its own carrier", () => {
    expect(resolveModelSelection(devinProfile, "swe-2", "bogus", carrierWire, carrierEfforts)).toEqual({
      kind: "unsupported",
      reason: "unknown-effort",
      requestedEffort: "bogus",
    })
  })

  test("bare swe-2 binds its unique carrier with no facet write and no fabricated effort", () => {
    expect(resolveModelSelection(devinProfile, "swe-2", undefined, carrierWire, carrierEfforts)).toEqual({
      kind: "alias",
      wireModelId: "swe-2-high",
      resolvedEffort: "high",
      aliasSource: "observed-alias",
    })
  })

  test("swe-2-flash#medium|#high resolve on its own carrier; #max walks the carrier facet to high", () => {
    expect(resolveModelSelection(devinProfile, "swe-2-flash", "medium", carrierWire, carrierEfforts)).toEqual({
      kind: "alias",
      wireModelId: "swe-2-flash-medium",
      resolvedEffort: "medium",
      effortClaim: { value: "medium", kind: "id-encoded" },
      aliasSource: "encoded-effort-normalization",
    })
    expect(resolveModelSelection(devinProfile, "swe-2-flash", "high", carrierWire, carrierEfforts)).toEqual({
      kind: "alias",
      wireModelId: "swe-2-flash-medium",
      resolvedEffort: "high",
      effortViaFacet: "high",
      effortClaim: { value: "high", kind: "facet" },
      aliasSource: "encoded-effort-normalization",
    })
    expect(resolveModelSelection(devinProfile, "swe-2-flash", "max", carrierWire, carrierEfforts)).toEqual({
      kind: "substituted",
      wireModelId: "swe-2-flash-medium",
      requestedEffort: "max",
      resolvedEffort: "high",
      effortViaFacet: "high",
      effortClaim: { value: "high", kind: "facet" },
      substitution: "nearest-lower-facet",
    })
  })

  test("gpt-6-1-terra#high resolves on its own carrier facet", () => {
    expect(resolveModelSelection(devinProfile, "gpt-6-1-terra", "high", carrierWire, carrierEfforts)).toEqual({
      kind: "alias",
      wireModelId: "gpt-6-1-terra-medium",
      resolvedEffort: "high",
      effortViaFacet: "high",
      effortClaim: { value: "high", kind: "facet" },
      aliasSource: "encoded-effort-normalization",
    })
  })

  test("claude-opus-5-5#high resolves on its own carrier facet", () => {
    expect(resolveModelSelection(devinProfile, "claude-opus-5-5", "high", carrierWire, carrierEfforts)).toEqual({
      kind: "alias",
      wireModelId: "claude-opus-5-5-medium",
      resolvedEffort: "high",
      effortViaFacet: "high",
      effortClaim: { value: "high", kind: "facet" },
      aliasSource: "encoded-effort-normalization",
    })
  })

  test("a stem backed by two carriers or no facet evidence is never first-picked", () => {
    expect(
      resolveModelSelection(devinProfile, "swe-2", undefined, ["adaptive", "swe-2-high", "swe-2-max"], carrierEfforts),
    ).toEqual({ kind: "unsupported", reason: "ambiguous-stem" })
    expect(
      resolveModelSelection(devinProfile, "swe-2", "max", ["adaptive", "swe-2-high"], () => undefined),
    ).toEqual({ kind: "unsupported", reason: "ambiguous-stem", requestedEffort: "max" })
    expect(
      resolveModelSelection(devinProfile, "swe-2", undefined, ["adaptive", "swe-2-high"], () => undefined),
    ).toEqual({ kind: "unsupported", reason: "ambiguous-stem" })
  })

  test("a fusion cadence is not blind-stripped into a native family", () => {
    const fusion = "fusion-claude-opus-5-5-medium-sidekick-swe-2-high"
    expect(resolveModelSelection(devinProfile, fusion, undefined, [...carrierWire, fusion], carrierEfforts)).toEqual({
      kind: "exact",
      wireModelId: fusion,
      resolvedEffort: "high",
    })
    const stem = resolveModelSelection(
      devinProfile,
      "fusion-claude-opus-5-5-medium-sidekick-swe-2",
      "max",
      [...carrierWire, fusion],
      carrierEfforts,
    )
    expect(stem.kind).toBe("unsupported")
  })
})

describe("classifyRowScope (MH-32)", () => {
  const stamp = {
    harness: "devin",
    acpBinary: { path: "/usr/bin/fake", version: "1.0.0" },
    authEpoch: 3,
    cwd: "/repo",
  }
  const scope = {
    kind: "workspace-observation" as const,
    harness: "devin",
    acpBinary: { path: "/usr/bin/fake", version: "1.0.0" as string | null },
    authEpoch: 3,
    cwd: "/repo",
  }

  test("a fully matching stamp is in-scope", () => {
    expect(classifyRowScope(stamp, scope)).toEqual({ kind: "in-scope" })
    // Unconstrained expected fields never gate membership.
    expect(classifyRowScope(stamp, {})).toEqual({ kind: "in-scope" })
  })

  test("a row carrying no scope fields is unknown-scope, never fresh", () => {
    expect(classifyRowScope({}, scope)).toEqual({ kind: "unknown-scope" })
  })

  test("each provably mismatched field is foreign-scope and named", () => {
    for (const [stampOver, scopeOver, field] of [
      [{ harness: "other" }, {}, "harness"],
      [{ acpBinary: { path: "/other/bin", version: "1.0.0" } }, {}, "acpBinary.path"],
      [{ acpBinary: { path: "/usr/bin/fake", version: "2.0.0" } }, {}, "acpBinary.version"],
      [{ authEpoch: 9 }, {}, "authEpoch"],
      [{ cwd: "/other" }, {}, "cwd"],
    ] as const) {
      const verdict = classifyRowScope({ ...stamp, ...stampOver }, { ...scope, ...scopeOver })
      expect(verdict).toEqual({ kind: "foreign-scope", mismatchedFields: [field] })
    }
  })

  test("foreign outranks unknown: mixed carried-mismatch and missing fields still list only provable mismatches", () => {
    const verdict = classifyRowScope(
      { authEpoch: 9 }, // cwd and acpBinary absent — unprovable; epoch provably differs
      scope,
    )
    expect(verdict).toEqual({ kind: "foreign-scope", mismatchedFields: ["authEpoch"] })
  })

  test("every mismatched acpBinary subfield accumulates — path, version and identity together", () => {
    const identity = {
      path: "/expected/bin",
      realpath: "/expected/real",
      sha256: "a".repeat(64),
      dependencies: [{ path: "/dep", realpath: "/dep", sha256: "b".repeat(64) }],
    }
    const verdict = classifyRowScope(
      {
        ...stamp,
        acpBinary: {
          path: "/other/bin",
          version: "2.0.0",
          identity: { path: "/actual/bin", realpath: "/actual/real", sha256: "0".repeat(64), dependencies: [] },
        },
      },
      { ...scope, acpBinary: { ...scope.acpBinary, identity } },
    )
    expect(verdict).toEqual({
      kind: "foreign-scope",
      mismatchedFields: ["acpBinary.path", "acpBinary.version", "acpBinary.identity"],
    })
  })

  test("a caller that cannot name its binary (null expected path) foreign-mismatches a stamped row and leaves an unstamped row unknown", () => {
    const unprovable = { ...scope, acpBinary: { ...scope.acpBinary, path: null as string | null } }
    expect(classifyRowScope(stamp, unprovable)).toEqual({
      kind: "foreign-scope",
      mismatchedFields: ["acpBinary.path"],
    })
    const uncarried = { authEpoch: 3, cwd: "/repo" }
    expect(classifyRowScope({ ...uncarried, harness: "devin" }, unprovable)).toEqual({ kind: "unknown-scope" })
  })

  test("cwd comparison honors the caller's platform normalizer on every supported target — win32 folds, posix keeps a backslash literal", () => {
    for (const target of SUPPORTED_TARGETS) {
      const normalize = (c: string) => normalizeWorkspaceIdentity(c, platformOfTarget(target))
      if (platformOfTarget(target) === "win32") {
        // The fold is a win32 identity — `C:\Repo\` ≡ `c:/Repo`.
        expect(
          classifyRowScope({ ...stamp, cwd: "C:\\Repo\\" }, { ...scope, cwd: "c:/Repo" }, normalize),
        ).toEqual({ kind: "in-scope" })
        // A different drive letter is still provably foreign.
        expect(
          classifyRowScope({ ...stamp, cwd: "D:\\Repo" }, { ...scope, cwd: "c:/Repo" }, normalize),
        ).toEqual({ kind: "foreign-scope", mismatchedFields: ["cwd"] })
      } else {
        // POSIX identity: the backslash is an ordinary byte — the stamp names
        // a different directory than the scope asks about.
        expect(
          classifyRowScope({ ...stamp, cwd: "/repo\\secret" }, { ...scope, cwd: "/repo/secret" }, normalize),
        ).toEqual({ kind: "foreign-scope", mismatchedFields: ["cwd"] })
        expect(
          classifyRowScope({ ...stamp, cwd: "/repo/secret" }, { ...scope, cwd: "/repo/secret" }, normalize),
        ).toEqual({ kind: "in-scope" })
      }
      // A carried cwd the row never stamped is unprovable on every target.
      expect(
        classifyRowScope({ harness: "devin", acpBinary: stamp.acpBinary, authEpoch: 3 }, scope, normalize),
      ).toEqual({ kind: "unknown-scope" })
    }
    // The default host normalizer on matching spellings stays in-scope.
    expect(classifyRowScope(stamp, scope)).toEqual({ kind: "in-scope" })
  })

  test("each constrained field gates scope on every supported target — missing is unknown, mismatched is foreign, mixed names only provable fields", () => {
    const fields = ["harness", "acpBinary", "authEpoch", "cwd"] as const
    // field → (row mutation, expected mismatch field name)
    const mismatches = [
      { stampOver: { harness: "other" }, expectedField: "harness" },
      { stampOver: { acpBinary: { path: "/other/bin", version: "1.0.0" } }, expectedField: "acpBinary.path" },
      { stampOver: { authEpoch: 9 }, expectedField: "authEpoch" },
      { stampOver: { cwd: "/other" }, expectedField: "cwd" },
    ] as const
    const docOf = (stampFields: Record<string, unknown>) => ({
      v: 1 as const,
      harness: "devin",
      acpBinary: stamp.acpBinary,
      authEpoch: 3,
      cwd: "/repo",
      observedAt: "2026-10-16T00:00:00.000Z",
      models: ["SWE-2"],
      updates: [],
      ...stampFields,
    })
    for (const target of SUPPORTED_TARGETS) {
      const normalize = (c: string) => normalizeWorkspaceIdentity(c, platformOfTarget(target))
      fields.forEach((field, index) => {
        // Missing: the row never carried the field — unprovable, never foreign.
        const missing = { ...stamp, [field]: undefined }
        expect(classifyRowScope(missing, scope, normalize)).toEqual({ kind: "unknown-scope" })
        const missingDoc = { ...docOf({}), [field]: undefined }
        expect(evaluateCatalogEvidenceScope(missingDoc, scope, normalize).status).not.toBe("fresh")

        // Mismatched: provably foreign, named field — through the classifier
        // and every wrapper.
        const { stampOver, expectedField } = mismatches[index]!
        const row = { ...stamp, ...stampOver }
        expect(classifyRowScope(row, scope, normalize)).toEqual({
          kind: "foreign-scope",
          mismatchedFields: [expectedField],
        })
        expect(evaluateCatalogEvidenceScope(docOf(stampOver), scope, normalize)).toMatchObject({
          status: "stale",
          mismatchedFields: [expectedField],
        })

        // Mixed precedence: this field missing plus the NEXT field provably
        // mismatched — foreign still wins and names only the provable field.
        const next = mismatches[(index + 1) % mismatches.length]!
        const mixed = { ...stamp, [field]: undefined, ...next.stampOver }
        expect(classifyRowScope(mixed, scope, normalize)).toEqual({
          kind: "foreign-scope",
          mismatchedFields: [next.expectedField],
        })
      })
    }
  })

  test("catalogEvidenceRowInScope agrees with the classifier on every supported target", () => {
    const obsRow = (stampFields: Record<string, unknown>) => ({
      source: "session/new" as const,
      observedAt: "2026-10-16T00:00:00.000Z",
      foreignSessionID: "fs-mh32",
      ...stampFields,
    })
    for (const target of SUPPORTED_TARGETS) {
      const normalize = (c: string) => normalizeWorkspaceIdentity(c, platformOfTarget(target))
      expect(catalogEvidenceRowInScope(obsRow(stamp), scope, normalize)).toBe(true)
      expect(catalogEvidenceRowInScope(obsRow({ ...stamp, authEpoch: 9 }), scope, normalize)).toBe(false)
      expect(catalogEvidenceRowInScope(obsRow({ ...stamp, cwd: undefined }), scope, normalize)).toBe(false)
      expect(catalogEvidenceRowInScope(obsRow({ harness: "devin", authEpoch: 3, cwd: "/repo" }), scope, normalize)).toBe(false)
    }
  })

  test("ACP v1 _meta catalog extension validates strict whitelist and rejects unknown or private fields", async () => {
    const { extractCatalogFacetEvidence, parseCatalogMetadata } = await import("../src/acp-session-core")
    const validMeta = {
      fetchId: "f-100",
      version: "v2",
      issuedAt: Date.parse("2026-10-22T10:00:00.000Z"),
      refreshAt: Date.parse("2026-10-22T11:00:00.000Z"),
      recommendedKey: "m-open",
      fallbackKey: "m-fallback",
      sections: [{ id: "s1", label: "Primary", tooltip: "tip" }],
      rows: [
        {
          key: "m-open",
          label: "Model Open",
          access: "open",
          opensAt: Date.parse("2026-10-22T09:00:00.000Z"),
          efforts: ["low", "high"],
          defaultEffort: "high",
          reasoningEffort: "high",
        },
      ],
    }
    expect(parseCatalogMetadata(validMeta)).toEqual(validMeta)
    // Rejects opaque handle, auth fields, or any unwhitelisted key at top-level, section, or row
    expect(parseCatalogMetadata({ ...validMeta, authToken: "secret" })).toBeUndefined()
    expect(parseCatalogMetadata({ ...validMeta, rows: [{ ...validMeta.rows[0], handle: "fbm1.opaque" }] })).toBeUndefined()
    expect(parseCatalogMetadata({ ...validMeta, sections: [{ id: "s1", privateField: 1 }] })).toBeUndefined()
    // Catalog times are epoch-ms numbers — string/garbage values fail closed.
    expect(parseCatalogMetadata({ ...validMeta, issuedAt: "2026-10-22T10:00:00.000Z" })).toBeUndefined()
    expect(parseCatalogMetadata({ ...validMeta, rows: [{ ...validMeta.rows[0], opensAt: "soon" }] })).toBeUndefined()
  })

  test("Finding #11: later vendorCatalog rows never erase direct per-model observations, effort-less switches preserve siblings, and picker agrees with resolveSessionEffortChoices", () => {
    const scope = {
      harness: "antigravity",
      acpBinary: { path: "/bin/agy", version: "1.4.3" as string | null },
      authEpoch: 1,
      cwd: "/repo",
    }
    const advertised = ["model-direct", "model-sku", "model-plain"]
    const updates = [
      // Turn 1: direct co-observation proves model-direct supports ["low", "high"].
      {
        source: "session/set_config_option",
        observedAt: "2026-12-03T00:01:00.000Z",
        foreignSessionID: "agy-f11-1",
        ...scope,
        model: { choices: advertised, current: "model-direct" },
        thinking: { choices: ["low", "high"], current: "high" },
      },
      // Turn 2: later vendorCatalog row derives model-sku efforts without model-direct SKUs.
      {
        source: "session/new",
        observedAt: "2026-12-03T00:02:00.000Z",
        foreignSessionID: "agy-f11-2",
        ...scope,
        model: { choices: advertised, current: "model-sku" },
        thinking: { choices: ["medium", "xhigh"], current: "medium" },
        vendorCatalog: { availableModelIds: ["model-sku-medium", "model-sku-xhigh", "model-plain"] },
      },
      // Turn 3: switching to effort-less model-plain records [] for model-plain without wiping siblings.
      {
        source: "session/set_config_option",
        observedAt: "2026-12-03T00:03:00.000Z",
        foreignSessionID: "agy-f11-2",
        ...scope,
        model: { choices: advertised, current: "model-plain" },
      },
    ]
    const parsed = parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-12-03T00:03:00.000Z",
      models: advertised,
      updates,
    })
    expect(parsed).toBeDefined()
    const projected = projectCatalogToProviderModels(antigravityProfile, "workspace-observation", parsed)
    expect(projected.models["model-direct"]?.availableEffortVariants).toEqual(["low", "high"])
    expect(projected.models["model-sku"]?.availableEffortVariants).toEqual(["medium", "xhigh"])
    expect(projected.models["model-plain"]?.availableEffortVariants).toEqual([])

    const directEffortByModel = foldDirectPerModelEfforts(parsed!.updates)
    const resolver = resolveSessionEffortChoices({
      profile: antigravityProfile,
      advertisedModelIds: advertised,
      currentModelId: "model-plain",
      currentThinkingValues: undefined,
      vendorCatalog: { availableModelIds: ["model-sku-medium", "model-sku-xhigh", "model-plain"] },
      directEffortByModel,
      requestedVariant: undefined,
    })
    expect(resolver("model-direct")).toEqual(["low", "high"])
    expect(resolver("model-sku")).toEqual(["medium", "xhigh"])
    expect(resolver("model-plain")).toEqual([])

    // Stale narrowed direct observation on model-sku must clear when a later vendorCatalog row
    // observes full matching efforts on model-sku (picker and resolver stay in parity).
    const refreshed = parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-12-03T00:05:00.000Z",
      models: advertised,
      updates: [
        {
          source: "session/set_config_option",
          observedAt: "2026-12-03T00:04:00.000Z",
          foreignSessionID: "agy-f11-3",
          ...scope,
          model: { choices: advertised, current: "model-sku" },
          thinking: { choices: ["medium"], current: "medium" },
        },
        {
          source: "session/new",
          observedAt: "2026-12-03T00:05:00.000Z",
          foreignSessionID: "agy-f11-4",
          ...scope,
          model: { choices: advertised, current: "model-sku" },
          thinking: { choices: ["medium", "xhigh"], current: "medium" },
          vendorCatalog: { availableModelIds: ["model-sku-medium", "model-sku-xhigh", "model-plain"] },
        },
      ],
    })
    const refreshedProjected = projectCatalogToProviderModels(antigravityProfile, "workspace-observation", refreshed)
    expect(refreshedProjected.models["model-sku"]?.availableEffortVariants).toEqual(["medium", "xhigh"])
  })

  test("Item #12: mixed base+SKU vendor catalog and direct-evidence parity across picker and foldDirectPerModelEfforts", () => {
    const scope = {
      harness: "antigravity",
      acpBinary: { path: "/bin/agy", version: "1.5.22" as string | null },
      authEpoch: 2,
      cwd: "/repo",
    }
    const advertised = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-pro-orchestrator"]
    const updates = [
      {
        source: "session/new",
        observedAt: "2026-12-03T10:00:00.000Z",
        foreignSessionID: "agy-m12-1",
        ...scope,
        model: { choices: advertised, current: "gemini-4-neon" },
        thinking: { choices: ["low", "medium", "high", "xhigh"], current: "xhigh" },
        vendorCatalog: {
          availableModelIds: [
            "gemini-4-neon",
            "gemini-4-neon-low",
            "gemini-4-neon-medium",
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
            "gemini-4-hydrogen",
            "gemini-4-hydrogen-low",
            "gemini-4-hydrogen-high",
            "gemini-pro-orchestrator",
          ],
        },
      },
      {
        source: "session/new",
        observedAt: "2026-12-03T10:01:00.000Z",
        foreignSessionID: "agy-m12-2",
        ...scope,
        model: { choices: advertised },
        vendorCatalog: { availableModelIds: [] },
      },
    ]
    const parsed = parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-12-03T10:01:00.000Z",
      models: advertised,
      updates,
    })
    expect(parsed).toBeDefined()
    const direct = foldDirectPerModelEfforts(parsed!.updates)
    expect(direct.get("gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"])
    const afterEmptyVendor = projectCatalogToProviderModels(antigravityProfile, "workspace-observation", parsed)
    expect(afterEmptyVendor.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(afterEmptyVendor.models["gemini-4-hydrogen"]?.variants).toEqual([])
    expect(afterEmptyVendor.models["gemini-pro-orchestrator"]?.variants).toEqual([])

    const mixedOnly = parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-12-03T10:00:00.000Z",
      models: advertised,
      updates: [updates[0]!],
    })
    const mixedProjected = projectCatalogToProviderModels(antigravityProfile, "workspace-observation", mixedOnly)
    expect(mixedProjected.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(mixedProjected.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "high"])
    expect(mixedProjected.models["gemini-pro-orchestrator"]?.variants).toEqual([])
  })

  test("H-3: unobserved thinking on a complete row never wipes previously witnessed variants; explicit empty thinking still clears", () => {
    const scope = {
      harness: "antigravity",
      acpBinary: { path: "/bin/agy", version: "1.6.1" as string | null },
      authEpoch: 22,
      accountId: "acct_1",
      cwd: "/repo",
    }
    const advertised = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-pro-orchestrator"]
    const vendorCatalog = {
      availableModelIds: [
        "gemini-4-neon-low",
        "gemini-4-neon-medium",
        "gemini-4-neon-high",
        "gemini-4-neon-xhigh",
        "gemini-4-hydrogen-low",
        "gemini-4-hydrogen-medium",
        "gemini-4-hydrogen-high",
        "gemini-4-hydrogen-xhigh",
        "gemini-pro-orchestrator",
      ],
    }
    const witnessedRow = {
      source: "session/new" as const,
      observedAt: "2026-12-20T11:10:00.000Z",
      foreignSessionID: "agy-h3-1",
      ...scope,
      model: { choices: advertised, current: "gemini-4-neon" },
      thinking: { choices: ["low", "medium", "high", "xhigh"], current: "xhigh" },
      vendorCatalog,
    }
    const unobservedThinkingRow = {
      source: "session/load" as const,
      observedAt: "2026-12-20T11:19:20.000Z",
      foreignSessionID: "agy-h3-2",
      ...scope,
      model: { choices: advertised, current: "gemini-4-neon" },
    }
    const effortlessModelRow = {
      source: "session/set_config_option" as const,
      observedAt: "2026-12-20T11:19:25.000Z",
      foreignSessionID: "agy-h3-2",
      ...scope,
      model: { choices: advertised, current: "gemini-pro-orchestrator" },
    }
    const parsed = parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-12-20T11:19:25.000Z",
      models: advertised,
      updates: [witnessedRow, unobservedThinkingRow, effortlessModelRow],
    })
    expect(parsed).toBeDefined()

    const projected = projectCatalogToProviderModels(antigravityProfile, "provider-catalog", parsed)
    expect(projected.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(projected.models["gemini-4-neon"]?.variants).toEqual([
      { id: "low" },
      { id: "medium" },
      { id: "high" },
      { id: "xhigh" },
    ])
    expect(projected.models["gemini-4-hydrogen"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(projected.models["gemini-pro-orchestrator"]?.variants).toEqual([])
    expect(foldDirectPerModelEfforts(parsed!.updates).get("gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"])
    expect(foldDirectPerModelEfforts(parsed!.updates).get("gemini-pro-orchestrator")).toEqual([])

    const explicitlyCleared = parseCatalogEvidence({
      v: 1,
      ...scope,
      observedAt: "2026-12-20T11:20:00.000Z",
      models: advertised,
      updates: [
        witnessedRow,
        {
          source: "session/load" as const,
          observedAt: "2026-12-20T11:20:00.000Z",
          foreignSessionID: "agy-h3-3",
          ...scope,
          model: { choices: advertised, current: "gemini-4-neon" },
          thinking: { choices: [] },
        },
      ],
    })
    const clearedProjected = projectCatalogToProviderModels(antigravityProfile, "provider-catalog", explicitlyCleared)
    expect(clearedProjected.models["gemini-4-neon"]?.variants).toEqual([])
    expect(foldDirectPerModelEfforts(explicitlyCleared!.updates).get("gemini-4-neon")).toEqual([])
  })

  test("H-3: stale-scope restamp and publisher reloads carry over same-binary LKG variants without resurrecting dropped models or leaking across binaries", async () => {
    const binV1 = { path: "/bin/agy", version: "1.6.1" as string | null }
    const binV2 = { path: "/bin/agy", version: "1.7.0" as string | null }
    const advertised = ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator"]
    const priorEpochDoc = parseCatalogEvidence({
      v: 1,
      harness: "antigravity",
      acpBinary: binV1,
      authEpoch: 21,
      accountId: "acct_1",
      cwd: "/repo",
      observedAt: "2026-12-20T11:10:00.000Z",
      models: advertised,
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-20T11:10:00.000Z",
          foreignSessionID: "agy-e21-1",
          harness: "antigravity",
          acpBinary: binV1,
          authEpoch: 21,
          accountId: "acct_1",
          cwd: "/repo",
          model: { choices: advertised, current: "gemini-4-neon" },
          thinking: { choices: ["low", "medium", "high", "xhigh"], current: "xhigh" },
          vendorCatalog: {
            availableModelIds: [
              "gemini-4-neon-low",
              "gemini-4-neon-medium",
              "gemini-4-neon-high",
              "gemini-4-neon-xhigh",
              "gemini-4-carbon-low",
              "gemini-4-carbon-medium",
              "gemini-4-carbon-high",
              "gemini-pro-orchestrator",
            ],
          },
        },
        // New authEpoch/account row advertises gemini-4-neon while current is effortless orchestrator.
        {
          source: "session/new",
          observedAt: "2026-12-20T11:19:30.000Z",
          foreignSessionID: "agy-e22-1",
          harness: "antigravity",
          acpBinary: binV1,
          authEpoch: 22,
          accountId: "acct_2",
          cwd: "/repo",
          model: { choices: ["gemini-4-neon", "gemini-pro-orchestrator"], current: "gemini-pro-orchestrator" },
        },
      ],
    })
    expect(priorEpochDoc).toBeDefined()

    // Direct providerCatalogPublicationInput restamp to authEpoch 22 / acct_2:
    // gemini-4-neon is advertised in scope 22 and inherits same-binary LKG xhigh variants;
    // unadvertised gemini-4-carbon is never resurrected; effortless orchestrator stays [].
    const liveScope22: CatalogPublishScope = {
      harness: "antigravity",
      acpBinary: binV1,
      authEpoch: 22,
      accountId: "acct_2",
      cwd: "/repo",
    }
    const publication = providerCatalogPublicationInput(priorEpochDoc, liveScope22)
    const restamped = projectCatalogToProviderModels(antigravityProfile, "provider-catalog", publication?.evidence)
    expect(restamped.models["gemini-4-neon"]?.availableEffortVariants).toEqual(["low", "medium", "high", "xhigh"])
    expect(restamped.models["gemini-4-carbon"]).toBeUndefined()
    expect(restamped.models["gemini-pro-orchestrator"]?.variants).toEqual([])

    // Publisher reload cycle: seed with xhigh -> noisy truncated doc omitting thinking ->
    // LKG preserves xhigh -> explicit empty thinking clears -> binary change / invalidate("environment") resets LKG.
    let currentScope: CatalogPublishScope = {
      harness: "antigravity",
      acpBinary: binV1,
      authEpoch: 21,
      accountId: "acct_1",
      cwd: "/repo",
    }
    const publisher = createCatalogPublisher({
      profile: antigravityProfile,
      catalog: {
        seed: parseCatalogEvidence({
          v: 1,
          harness: "antigravity",
          acpBinary: binV1,
          authEpoch: 21,
          accountId: "acct_1",
          cwd: "/repo",
          observedAt: "2026-12-20T11:10:00.000Z",
          models: advertised,
          updates: [priorEpochDoc!.updates[0]!],
        }),
        scope: () => currentScope,
      },
      provider: () => undefined,
      journalDrift: () => {},
    })
    const initialNeon = publisher.inventory().find((m) => String(m.id) === "gemini-4-neon")
    expect(initialNeon?.variants.map((v) => String(v.id))).toEqual(["low", "medium", "high", "xhigh"])

    // Truncated observation in the same scope loses prior witness rows and omits thinking.
    await publisher.observe({
      v: 1,
      harness: "antigravity",
      acpBinary: binV1,
      authEpoch: 21,
      accountId: "acct_1",
      cwd: "/repo",
      observedAt: "2026-12-20T11:19:30.000Z",
      models: ["gemini-4-neon", "gemini-pro-orchestrator"],
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-20T11:19:30.000Z",
          foreignSessionID: "agy-noisy-9",
          harness: "antigravity",
          acpBinary: binV1,
          authEpoch: 21,
          accountId: "acct_1",
          cwd: "/repo",
          model: { choices: ["gemini-4-neon", "gemini-pro-orchestrator"], current: "gemini-4-neon" },
        },
      ],
    })
    const afterNoisyReload = publisher.inventory().find((m) => String(m.id) === "gemini-4-neon")
    expect(afterNoisyReload?.variants.map((v) => String(v.id))).toEqual(["low", "medium", "high", "xhigh"])

    // Explicit empty thinking clears LKG immediately.
    await publisher.observe({
      v: 1,
      harness: "antigravity",
      acpBinary: binV1,
      authEpoch: 21,
      accountId: "acct_1",
      cwd: "/repo",
      observedAt: "2026-12-20T11:20:00.000Z",
      models: ["gemini-4-neon"],
      updates: [
        {
          source: "session/load",
          observedAt: "2026-12-20T11:20:00.000Z",
          foreignSessionID: "agy-clear-1",
          harness: "antigravity",
          acpBinary: binV1,
          authEpoch: 21,
          accountId: "acct_1",
          cwd: "/repo",
          model: { choices: ["gemini-4-neon"], current: "gemini-4-neon" },
          thinking: { choices: [] },
        },
      ],
    })
    expect(publisher.inventory().find((m) => String(m.id) === "gemini-4-neon")?.variants).toEqual([])

    // Re-seed xhigh, then switch binary: LKG must NOT leak across binaries.
    await publisher.observe(parseCatalogEvidence({
      v: 1,
      harness: "antigravity",
      acpBinary: binV1,
      authEpoch: 21,
      accountId: "acct_1",
      cwd: "/repo",
      observedAt: "2026-12-20T11:21:00.000Z",
      models: ["gemini-4-neon"],
      updates: [priorEpochDoc!.updates[0]!],
    })!)
    expect(publisher.inventory().find((m) => String(m.id) === "gemini-4-neon")?.variants.map((v) => String(v.id))).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ])
    currentScope = { ...currentScope, acpBinary: binV2 }
    await publisher.observe({
      v: 1,
      harness: "antigravity",
      acpBinary: binV2,
      authEpoch: 21,
      accountId: "acct_1",
      cwd: "/repo",
      observedAt: "2026-12-20T11:22:00.000Z",
      models: ["gemini-4-neon"],
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-20T11:22:00.000Z",
          foreignSessionID: "agy-v2-1",
          harness: "antigravity",
          acpBinary: binV2,
          authEpoch: 21,
          accountId: "acct_1",
          cwd: "/repo",
          model: { choices: ["gemini-4-neon"], current: "gemini-4-neon" },
        },
      ],
    })
    expect(publisher.inventory().find((m) => String(m.id) === "gemini-4-neon")?.variants).toEqual([])

    // Observe-before-inventory race: seed has xhigh, noisy doc arrives before first inventory().
    const observeFirstPublisher = createCatalogPublisher({
      profile: antigravityProfile,
      catalog: {
        seed: parseCatalogEvidence({
          v: 1,
          harness: "antigravity",
          acpBinary: binV1,
          authEpoch: 21,
          accountId: "acct_1",
          cwd: "/repo",
          observedAt: "2026-12-20T11:10:00.000Z",
          models: advertised,
          updates: [priorEpochDoc!.updates[0]!],
        }),
        scope: () => ({
          harness: "antigravity",
          acpBinary: binV1,
          authEpoch: 21,
          accountId: "acct_1",
          cwd: "/repo",
        }),
      },
      provider: () => undefined,
      journalDrift: () => {},
    })
    await observeFirstPublisher.observe({
      v: 1,
      harness: "antigravity",
      acpBinary: binV1,
      authEpoch: 21,
      accountId: "acct_1",
      cwd: "/repo",
      observedAt: "2026-12-20T11:19:30.000Z",
      models: ["gemini-4-neon"],
      updates: [
        {
          source: "session/new",
          observedAt: "2026-12-20T11:19:30.000Z",
          foreignSessionID: "agy-noisy-first",
          harness: "antigravity",
          acpBinary: binV1,
          authEpoch: 21,
          accountId: "acct_1",
          cwd: "/repo",
          model: { choices: ["gemini-4-neon"], current: "gemini-4-neon" },
        },
      ],
    })
    expect(observeFirstPublisher.inventory().find((m) => String(m.id) === "gemini-4-neon")?.variants.map((v) => String(v.id))).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ])
  })
})
