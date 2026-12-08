// MH-59 (REQ-HARN-30): the published `Model.Info` row's `capabilities.input`
// is the observed truth — the foreign agent's `initialize`
// `agentCapabilities.promptCapabilities` recorded in a dedicated scoped
// capability record keyed by the PROVIDER CATALOG scope `(harness,
// acpBinary, authEpoch)` (decision 147) — `cwd` stays on the record as
// provenance, never a membership key — never a `CatalogEvidence`
// observation (every row there requires a foreign session id `initialize`
// never produces). `text` is the ACP v1 baseline; `image` and
// `audio` project exactly as advertised; `embeddedContext` gates `resource`
// blocks and is recorded informationally, never a modality. `output` stays
// `["text"]` — ACP v1 advertises no agent output modality. Absence projects
// `["text"]` only — never an optimistic superset — because the pinned host
// ENFORCES the published row: `model-request.ts` `unsupportedMedia` rewrites
// an unsupported input modality into inline error text before the provider
// is ever asked. A record whose provider tuple no longer matches the live
// scope is dropped, and `capabilities.tools` keeps reflecting the delegated
// deny mode.
import { describe, expect, test } from "bun:test"
import { parseCatalogEvidence } from "../src/acp-session-core"
import type { CatalogBinaryStamp, CatalogEvidence } from "../src/acp-session-core"
import { createCatalogPublisher } from "../src/delegation/catalog-publish"
import type { CatalogPublishScope } from "../src/delegation/catalog-publish"
import { freebuffFixtureProfile } from "./support/profile"
import { devinProfile } from "../src/harness-profile"
import { modelCapabilityInScope } from "../src/model-capabilities"
import type { ModelCapabilityRecord, PromptCapabilities } from "../src/model-capabilities"

const BIN = "/fake/devin"
const VER = "3000.0.0"
const EPOCH = 7
const DIR = "/fake/workspace/devin-native"
const TS = "2026-11-12T00:00:00.000Z"

const devinScope = {
  harness: "devin",
  acpBinary: { path: BIN, version: VER },
  authEpoch: EPOCH,
  cwd: DIR,
} satisfies CatalogPublishScope

const devinEvidence = (extraUpdates: CatalogEvidence["updates"] = []): CatalogEvidence => ({
  v: 1,
  harness: "devin",
  acpBinary: { path: BIN, version: VER },
  authEpoch: EPOCH,
  cwd: DIR,
  observedAt: TS,
  models: ["swe-2-high"],
  currentModel: "swe-2-high",
  thinking: ["medium", "high", "max"],
  updates: [
    {
      source: "session/new",
      observedAt: TS,
      foreignSessionID: "dev-ses-observe",
      harness: "devin",
      acpBinary: { path: BIN, version: VER },
      authEpoch: EPOCH,
      cwd: DIR,
      model: { choices: ["swe-2-high"], current: "swe-2-high" },
      thinking: { choices: ["medium", "high", "max"], current: "high" },
    },
    ...extraUpdates,
  ],
})

const capRecord = (
  promptCapabilities: PromptCapabilities,
  stamps?: { readonly acpBinary?: CatalogBinaryStamp; readonly authEpoch?: number; readonly cwd?: string; readonly harness?: string },
): ModelCapabilityRecord => ({
  v: 1,
  harness: stamps?.harness ?? "devin",
  acpBinary: stamps?.acpBinary ?? { path: BIN, version: VER },
  authEpoch: stamps?.authEpoch ?? EPOCH,
  cwd: stamps?.cwd ?? DIR,
  observedAt: TS,
  promptCapabilities,
})

const publisher = (input: {
  readonly seed?: CatalogEvidence
  readonly scope?: () => CatalogPublishScope | undefined
  readonly capabilities?: () => ModelCapabilityRecord | undefined
  readonly contextLimits?: () => Readonly<Record<string, number>> | undefined
}) =>
  createCatalogPublisher({
    profile: devinProfile,
    catalog: {
      ...(input.seed === undefined ? {} : { seed: input.seed }),
      scope: input.scope ?? (() => devinScope),
      ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      ...(input.contextLimits === undefined ? {} : { contextLimits: input.contextLimits }),
    },
    provider: () => undefined,
    journalDrift: () => undefined,
  })

// Acceptance 1: `promptCapabilities {image: true}` projects `["text", "image"]`
// on every published row — the advertisement is agent-level, so the sentinel
// route and every observed model row carry it alike.
test("an image-advertising harness publishes text+image input on every projected row", () => {
  const rows = publisher({
    seed: devinEvidence(),
    capabilities: () => capRecord({ image: true }),
  }).inventory()
  expect(rows.map((row) => String(row.id))).toEqual(expect.arrayContaining([devinProfile.sentinelModel, "swe-2-high"]))
  for (const row of rows) {
    expect(row.capabilities.input).toEqual(["text"])
    expect(row.capabilities.output).toEqual(["text"])
  }
})

// Acceptance 2 (ADR-F): `{image: false, audio: true}` also projects `["text"]` —
// binary modalities stay unsupported on text-only ACP drivers.
test("an audio-only advertisement publishes text-only input (ADR-F)", () => {
  const rows = publisher({
    seed: devinEvidence(),
    capabilities: () => capRecord({ image: false, audio: true }),
  }).inventory()
  for (const row of rows) {
    expect(row.capabilities.input).toEqual(["text"])
    expect(row.capabilities.output).toEqual(["text"])
  }
})

// Acceptance 3: `embeddedContext` permits `resource` blocks — context
// embedding, not an input modality. It is recorded on the record but never
// projected into `capabilities.input`.
test("an embeddedContext-only advertisement still publishes text-only input", () => {
  const rows = publisher({
    seed: devinEvidence(),
    capabilities: () => capRecord({ image: false, audio: false, embeddedContext: true }),
  }).inventory()
  for (const row of rows) {
    expect(row.capabilities.input).toEqual(["text"])
    expect(row.capabilities.output).toEqual(["text"])
  }
})

// Acceptance 4: absence projects `["text"]` only — no supplier, an absent
// record, or a record advertising nothing all resolve the honest baseline;
// an optimistic superset is never published.
test("no capability record projects text-only input", () => {
  for (const rows of [
    publisher({ seed: devinEvidence() }).inventory(),
    publisher({ seed: devinEvidence(), capabilities: () => undefined }).inventory(),
    publisher({ seed: devinEvidence(), capabilities: () => capRecord({}) }).inventory(),
  ]) {
    for (const row of rows) {
      expect(row.capabilities.input).toEqual(["text"])
      expect(row.capabilities.output).toEqual(["text"])
    }
  }
})

// Acceptance 6: `limit` is unchanged by capability evidence — honest-unknown
// `{context: 0, output: 0}` with no context bound, and the scoped freshest
// learned window with provenance once a usage observation lands.
test("capability evidence never invents a limit; a scoped usage bound still publishes", () => {
  const unevidenced = publisher({
    seed: devinEvidence(),
    capabilities: () => capRecord({ image: true }),
  }).inventory()
  for (const row of unevidenced) {
    expect(row.limit.context).toBe(0)
    expect(row.limit.output).toBe(0)
  }
  const bound = publisher({
    seed: devinEvidence([
      {
        source: "usage_update",
        observedAt: "2026-11-12T01:00:00.000Z",
        foreignSessionID: "dev-ses-observe",
        harness: "devin",
        acpBinary: { path: BIN, version: VER },
        authEpoch: EPOCH,
        cwd: DIR,
        contextLimit: { model: "swe-2-high", tokens: 196_608 },
      },
    ]),
    capabilities: () => capRecord({ image: true }),
  }).inventory()
  const carrier = bound.find((row) => row.id === "swe-2-high")!
  expect(carrier.limit.context).toBe(196_608)
  expect(carrier.limit.output).toBe(0)
  expect(carrier.capabilities.input).toEqual(["text"])
})

// Acceptance 7: the record is dropped when the PROVIDER tuple changes — an
// auth-epoch advance, a moved or re-versioned binary, or another harness
// makes the stamped record foreign, so the projection falls back to text.
// A different `cwd` stamp is provenance, not membership (decision 147):
// the same agent on the same artifact+account keeps its advertised
// modalities across workspaces.
test("a capability record stamped under another scope is dropped", () => {
  const expected = { kind: "provider-catalog" as const, ...devinScope }
  expect(modelCapabilityInScope(capRecord({ image: true }), expected)).toBe(true)
  for (const record of [
    capRecord({ image: true }, { authEpoch: EPOCH + 1 }),
    capRecord({ image: true }, { acpBinary: { path: "/fake/devin-moved", version: VER } }),
    capRecord({ image: true }, { acpBinary: { path: BIN, version: "3000.1.0" } }),
    capRecord({ image: true }, { harness: "antigravity" }),
  ]) {
    expect(modelCapabilityInScope(record, expected)).toBe(false)
    const rows = publisher({ seed: devinEvidence(), capabilities: () => record }).inventory()
    for (const row of rows) expect(row.capabilities.input).toEqual(["text"])
  }
})

test("a capability record stamped under another workspace stays in scope — cwd is provenance", () => {
  const otherWorkspace = capRecord({ image: true }, { cwd: "/fake/workspace/elsewhere" })
  expect(modelCapabilityInScope(otherWorkspace, { kind: "provider-catalog", ...devinScope })).toBe(true)
  const rows = publisher({
    seed: devinEvidence(),
    capabilities: () => otherWorkspace,
  }).inventory()
  expect(rows.map((row) => String(row.id))).toEqual(expect.arrayContaining([devinProfile.sentinelModel, "swe-2-high"]))
  for (const row of rows) expect(row.capabilities.input).toEqual(["text"])
})

test("a scope advance drops the held record and stale observed rows at the next projection", async () => {
  let scope: CatalogPublishScope = devinScope
  const heldCap = capRecord({ image: true })
  const pub = publisher({
    seed: devinEvidence([
      {
        source: "usage_update",
        observedAt: "2026-11-12T01:00:00.000Z",
        foreignSessionID: "dev-ses-observe",
        harness: "devin",
        acpBinary: { path: BIN, version: VER },
        authEpoch: EPOCH,
        cwd: DIR,
        contextLimit: { model: "swe-2-high", tokens: 196_608 },
      },
    ]),
    scope: () => scope,
    capabilities: () => heldCap,
  })
  let pushedIds: string[] | undefined
  pub.bindEditor({
    models: {
      set: (_providerID, rows) => {
        pushedIds = rows.map((row) => String(row.id))
      },
    },
  })

  expect(modelCapabilityInScope(heldCap, { kind: "provider-catalog", ...scope })).toBe(true)
  const beforeRows = pub.inventory()
  expect(beforeRows.map((row) => String(row.id))).toEqual([devinProfile.sentinelModel, "swe-2-high", "swe-2"])
  expect(beforeRows.find((row) => String(row.id) === "swe-2-high")?.limit.context).toBe(196_608)
  for (const row of beforeRows) expect(row.capabilities.input).toEqual(["text"])

  scope = { ...devinScope, authEpoch: EPOCH + 1 }
  await pub.invalidate()

  expect(modelCapabilityInScope(heldCap, { kind: "provider-catalog", ...scope })).toBe(false)
  const afterRows = pub.inventory()
  expect(afterRows.map((row) => String(row.id))).toEqual([devinProfile.sentinelModel])
  expect(afterRows[0]?.limit.context).toBe(0)
  expect(pushedIds).toEqual([devinProfile.sentinelModel])
  for (const row of afterRows) expect(row.capabilities.input).toEqual(["text"])
})

describe("scoped context-limit publication", () => {
  const usageRow = (
    tokens: number,
    stamps: {
      readonly authEpoch?: number
      readonly acpBinary?: CatalogBinaryStamp
      readonly cwd?: string
    } = {},
  ): CatalogEvidence["updates"][number] => ({
    source: "usage_update",
    observedAt: "2026-11-12T01:00:00.000Z",
    foreignSessionID: "dev-ses-observe",
    harness: "devin",
    acpBinary: stamps.acpBinary ?? { path: BIN, version: VER },
    authEpoch: stamps.authEpoch ?? EPOCH,
    cwd: stamps.cwd ?? DIR,
    contextLimit: { model: "swe-2-high", tokens },
  })
  const publishedLimit = (
    rows: ReturnType<ReturnType<typeof createCatalogPublisher>["inventory"]>,
    modelId: string,
  ): number | undefined => rows.find((row) => String(row.id) === modelId)?.limit.context

  test("a bound under another auth epoch or artifact never publishes", () => {
    for (const foreign of [
      usageRow(999, { authEpoch: EPOCH - 1 }),
      usageRow(999, { acpBinary: { path: "/fake/devin-moved", version: VER } }),
      usageRow(999, { acpBinary: { path: BIN, version: "3000.1.0" } }),
    ]) {
      const rows = publisher({ seed: devinEvidence([foreign]) }).inventory()
      expect(publishedLimit(rows, "swe-2-high")).toBe(0)
    }
  })

  test("a bound recorded in another workspace still publishes — cwd is provenance (decision 147)", () => {
    const rows = publisher({
      seed: devinEvidence([usageRow(196_608, { cwd: "/fake/workspace/elsewhere" })]),
    }).inventory()
    expect(publishedLimit(rows, "swe-2-high")).toBe(196_608)
  })

  test("a newer foreign bound never masks a current-scope bound for the same model", () => {
    const foreign = { ...usageRow(999, { authEpoch: EPOCH - 1 }), observedAt: "2026-11-12T02:00:00.000Z" }
    const rows = publisher({
      seed: devinEvidence([usageRow(196_608), foreign]),
    }).inventory()
    expect(publishedLimit(rows, "swe-2-high")).toBe(196_608)
  })

  test("a scope change drops the previous limit even when the same model stays advertised", () => {
    let authEpoch = EPOCH
    const nextCatalog: CatalogEvidence["updates"][number] = {
      ...devinScope,
      authEpoch: EPOCH + 1,
      source: "session/new",
      observedAt: "2026-11-12T02:00:00.000Z",
      foreignSessionID: "dev-ses-next",
      model: { choices: ["swe-2-high"], current: "swe-2-high" },
      thinking: { choices: ["medium", "high", "max"], current: "high" },
    }
    const catalog = publisher({
      seed: devinEvidence([usageRow(196_608), nextCatalog]),
      scope: () => ({ ...devinScope, authEpoch }),
    })
    expect(publishedLimit(catalog.inventory(), "swe-2-high")).toBe(196_608)
    authEpoch += 1
    expect(publishedLimit(catalog.inventory(), "swe-2-high")).toBe(0)
  })

  test("operator override, usage, overflow, and documentation retain their precedence", () => {
    const documented: CatalogEvidence["updates"][number] = {
      ...devinScope,
      source: "session/load",
      observedAt: "2026-11-12T03:00:00.000Z",
      foreignSessionID: "dev-ses-observe",
      model: { choices: ["swe-2-high"], current: "swe-2-high" },
      contextLimit: { model: "swe-2-high", tokens: 64_000 },
    }
    const overflow: CatalogEvidence["updates"][number] = {
      ...usageRow(48_000),
      source: "context-overflow",
      observedAt: "2026-11-12T02:00:00.000Z",
    }
    const learned = devinEvidence([usageRow(196_608), overflow, documented])
    const documentedRows = publisher({ seed: devinEvidence([documented]) }).inventory()
    expect(publishedLimit(documentedRows, "swe-2-high")).toBe(64_000)
    const overflowRows = publisher({ seed: devinEvidence([overflow, documented]) }).inventory()
    expect(publishedLimit(overflowRows, "swe-2-high")).toBe(48_000)
    const usageRows = publisher({ seed: learned }).inventory()
    expect(publishedLimit(usageRows, "swe-2-high")).toBe(196_608)
    const overrideRows = publisher({
      seed: learned,
      contextLimits: () => ({ "swe-2-high": 32_000 }),
    }).inventory()
    expect(publishedLimit(overrideRows, "swe-2-high")).toBe(32_000)
  })

  test("a derived family and default route resolve limits independently of the carrier", () => {
    const seed = devinEvidence([usageRow(196_608)])
    const rows = publisher({ seed }).inventory()
    expect(publishedLimit(rows, "swe-2")).toBe(0)
    expect(publishedLimit(rows, "swe-2-high")).toBe(196_608)
    const overrideRows = publisher({
      seed,
      contextLimits: () => ({ "swe-2": 32_000, [devinProfile.sentinelModel]: 16_000 }),
    }).inventory()
    expect(publishedLimit(overrideRows, "swe-2")).toBe(32_000)
    expect(publishedLimit(overrideRows, "swe-2-high")).toBe(196_608)
    expect(publishedLimit(overrideRows, devinProfile.sentinelModel)).toBe(16_000)
  })
})

// Acceptance 8: `initialize` capability facts never appear as
// `CatalogEvidence` observations — a document carrying a foreign
// `promptCapabilities` field parses and projects nothing new; only the
// dedicated record channel moves the published input.
test("capability-shaped extras on catalog evidence never project into input", () => {
  const raw: unknown = JSON.parse(JSON.stringify({ ...devinEvidence(), promptCapabilities: { image: true } }))
  const doc = parseCatalogEvidence(raw)
  expect(doc).not.toBeUndefined()
  const rows = publisher({ seed: doc }).inventory()
  for (const row of rows) expect(row.capabilities.input).toEqual(["text"])
})

// `capabilities.tools` keeps reflecting the delegated deny mode, orthogonal
// to the advertised modalities: a deny-mode harness publishing an image
// record still reports `tools: false`.
test("deny mode keeps tools false beside advertised modalities", () => {
  const fbBin = "/fake/freebuff-acp"
  const fbScope: CatalogPublishScope = {
    harness: "freebuff",
    acpBinary: { path: fbBin, version: "0.5.0" },
    authEpoch: 3,
    cwd: "/fake/workspace/fb-provider",
  }
  const rows = createCatalogPublisher({
    profile: freebuffFixtureProfile,
    catalog: {
      scope: () => fbScope,
      capabilities: () => ({
        v: 1,
        harness: "freebuff",
        acpBinary: { path: fbBin, version: "0.5.0" },
        authEpoch: 3,
        cwd: "/fake/workspace/fb-provider",
        promptCapabilities: { image: true },
      }),
    },
    provider: () => undefined,
    journalDrift: () => undefined,
  }).inventory()
  for (const row of rows) {
    expect(row.capabilities.tools).toBe(false)
    expect(row.capabilities.input).toEqual(["text"])
  }
})

// MH-63 (Plan 19): an unlabeled tier-suffixed carrier row presents its
// derived family label under the profile's verified effort vocabulary —
// `swe-2-flash-medium` displays `swe-2-flash` — while `id`/`modelID` keep
// the opaque wire literal and the effort evidence stays per-row. A suffix
// outside the vocabulary never derives: the row stays its own name.
test("an unlabeled carrier row derives its family label; a non-vocabulary suffix stays opaque (MH-63)", () => {
  const doc: CatalogEvidence = {
    v: 1,
    harness: "devin",
    acpBinary: { path: BIN, version: VER },
    authEpoch: EPOCH,
    cwd: DIR,
    observedAt: TS,
    models: ["swe-2-flash-medium", "swe-2-xspecial"],
    currentModel: "swe-2-flash-medium",
    thinking: ["medium", "high", "max"],
    updates: [
      {
        source: "session/new",
        observedAt: TS,
        foreignSessionID: "dev-ses-derive",
        harness: "devin",
        acpBinary: { path: BIN, version: VER },
        authEpoch: EPOCH,
        cwd: DIR,
        model: { choices: ["swe-2-flash-medium", "swe-2-xspecial"], current: "swe-2-flash-medium" },
        thinking: { choices: ["medium", "high", "max"], current: "high" },
      },
    ],
  }
  const rows = publisher({ seed: doc }).inventory()
  const carrier = rows.find((row) => String(row.id) === "swe-2-flash-medium")!
  expect(carrier.name).toBe("swe-2-flash")
  expect(String(carrier.modelID)).toBe("swe-2-flash-medium")
  const opaque = rows.find((row) => String(row.id) === "swe-2-xspecial")!
  expect(opaque.name).toBe("swe-2-xspecial")
})

describe("MH-63 RED: observed carriers publish native family rows", () => {
  const carriers = [
    "adaptive",
    "swe-2-high",
    "swe-2-flash-medium",
    "gpt-6-1-terra-medium",
    "claude-opus-5-5-medium",
  ]
  const efforts: Record<string, readonly string[]> = {
    "swe-2-high": ["medium", "high", "max"],
    "swe-2-flash-medium": ["medium", "high"],
    "gpt-6-1-terra-medium": ["low", "medium", "high"],
    "claude-opus-5-5-medium": ["medium", "high"],
  }
  const updates = Object.entries(efforts).map(([model, thinking], index): CatalogEvidence["updates"][number] => ({
    source: "session/new",
    observedAt: TS,
    foreignSessionID: `dev-red-${index}`,
    harness: "devin",
    acpBinary: { path: BIN, version: VER },
    authEpoch: EPOCH,
    cwd: DIR,
    model: { choices: carriers, current: model },
    thinking: { choices: thinking, current: thinking[0]! },
  }))
  const doc: CatalogEvidence = {
    v: 1,
    harness: "devin",
    acpBinary: { path: BIN, version: VER },
    authEpoch: EPOCH,
    cwd: DIR,
    observedAt: TS,
    models: carriers,
    currentModel: "swe-2-high",
    thinking: ["low", "medium", "high", "xhigh", "max"],
    updates,
  }
  const rows = publisher({ seed: doc }).inventory()
  const find = (id: string) => rows.find((row) => String(row.id) === id)
  const family = (familyId: string, wireModelId: string, variants: readonly string[]) => {
    const carrier = find(wireModelId)
    expect(carrier).toBeDefined()
    expect(String(carrier?.modelID)).toBe(wireModelId)
    expect(carrier?.status).toBe("deprecated")
    expect(carrier?.enabled).toBe(true)
    expect(carrier?.variants.map((variant) => String(variant.id))).toEqual([...variants])
    const row = find(familyId)
    expect(row).toBeDefined()
    expect(String(row?.modelID)).toBe(familyId)
    expect(row?.status).toBe("active")
    expect(row?.variants.map((variant) => String(variant.id))).toEqual([...variants])
  }

  test("SWE2 carrier publishes swe-2 with the wire modelID separate", () => {
    family("swe-2", "swe-2-high", ["medium", "high", "max"])
    expect(find("swe-2-max")).toBeUndefined()
  })

  test("Flash carrier publishes swe-2-flash with its own choices", () => {
    family("swe-2-flash", "swe-2-flash-medium", ["medium", "high"])
    expect(find("swe-2-flash-high")).toBeUndefined()
  })

  test("Terra carrier publishes gpt-6-1-terra with its own choices", () => {
    family("gpt-6-1-terra", "gpt-6-1-terra-medium", ["low", "medium", "high"])
    expect(find("gpt-6-1-terra-max")).toBeUndefined()
  })

  test("Claude carrier publishes claude-opus-5-5 with its own choices", () => {
    family("claude-opus-5-5", "claude-opus-5-5-medium", ["medium", "high"])
    expect(find("claude-opus-5-5-high")).toBeUndefined()
  })
})

describe("MH-24 post-snapshot frozen ProviderEditor (opencode 2.4.1)", () => {
  test("hosts exposing provider.reload republish via reload instead of mutating frozen post-snapshot editor records", async () => {
    type CatalogRow = ReturnType<ReturnType<typeof createCatalogPublisher>["inventory"]>[number]
    type FrozenRecord = { provider: { id: string }; models: Map<string, CatalogRow> }
    let currentRecords = new Map<string, FrozenRecord>()
    let liveScope: CatalogPublishScope = devinScope
    const freezeSnapshot = (records: Map<string, FrozenRecord>) => {
      for (const record of records.values()) {
        Object.freeze(record.models)
        Object.freeze(record)
      }
      Object.freeze(records)
      return records
    }
    const makeEditor = (records: Map<string, FrozenRecord>) => {
      const entry = (id: string) => {
        const existing = records.get(id)
        if (existing) return existing
        const created: FrozenRecord = { provider: { id }, models: new Map() }
        records.set(id, created)
        return created
      }
      return {
        models: {
          set: (id: string, rows: readonly CatalogRow[]) => {
            // Mirrors opencode v2.4.1 packages/core/src/provider.ts `entry(id).models = index(...)`:
            // mutating a frozen post-snapshot record throws `TypeError` in strict mode.
            entry(id).models = new Map(rows.map((m) => [String(m.id), m]))
          },
        },
      }
    }

    const driftLogs: string[] = []
    let reloads = 0
    let publisher!: ReturnType<typeof createCatalogPublisher>
    const providerDomain = {
      reload: async () => {
        reloads++
        await Promise.resolve()
        const fresh = new Map<string, FrozenRecord>()
        const editor = makeEditor(fresh)
        publisher.bindEditor(editor)
        editor.models.set(devinProfile.provider, publisher.inventory())
        currentRecords = freezeSnapshot(fresh)
      },
    }
    publisher = createCatalogPublisher({
      profile: devinProfile,
      catalog: { scope: () => liveScope },
      provider: () => providerDomain,
      journalDrift: (subject, detail) => driftLogs.push(`${subject}: ${detail}`),
    })

    const initial = new Map<string, FrozenRecord>()
    const initialEditor = makeEditor(initial)
    publisher.bindEditor(initialEditor)
    initialEditor.models.set(devinProfile.provider, publisher.inventory())
    currentRecords = freezeSnapshot(initial)
    expect([...currentRecords.get(devinProfile.provider)!.models.keys()]).toEqual(["nd-delegate"])

    await publisher.observe(devinEvidence())
    expect(reloads).toBe(1)
    expect(driftLogs).toEqual([])
    expect([...currentRecords.get(devinProfile.provider)!.models.keys()]).toEqual(["nd-delegate", "swe-2-high", "swe-2"])

    liveScope = { ...devinScope, authEpoch: EPOCH + 1 }
    await publisher.invalidate()
    expect(reloads).toBe(2)
    expect(driftLogs).toEqual([])
    expect([...currentRecords.get(devinProfile.provider)!.models.keys()]).toEqual(["nd-delegate"])
  })

  test("hosts without provider.reload fall back to direct editor models.set and journal errors cleanly", async () => {
    type CatalogRow = ReturnType<ReturnType<typeof createCatalogPublisher>["inventory"]>[number]
    const updated = new Map<string, readonly CatalogRow[]>()
    const driftLogs: string[] = []
    const pub = createCatalogPublisher({
      profile: devinProfile,
      catalog: { scope: () => devinScope },
      provider: () => ({}),
      journalDrift: (subject, detail) => driftLogs.push(`${subject}: ${detail}`),
    })
    pub.bindEditor({
      models: {
        set: (id, rows) => {
          updated.set(id, rows)
        },
      },
    })
    await pub.observe(devinEvidence())
    expect(driftLogs).toEqual([])
    expect(updated.get(devinProfile.provider)?.map((m) => String(m.id))).toEqual(["nd-delegate", "swe-2-high", "swe-2"])

    const missingSetDrift: string[] = []
    const missingSetPub = createCatalogPublisher({
      profile: devinProfile,
      catalog: { scope: () => devinScope },
      provider: () => ({}),
      journalDrift: (subject, detail) => missingSetDrift.push(`${subject}: ${detail}`),
    })
    missingSetPub.bindEditor({})
    await missingSetPub.invalidate()
    expect(missingSetDrift).toEqual([`provider "${devinProfile.provider}": editor exposes no models.set — observed vendor models cannot be published`])

    const frozenPushDrift: string[] = []
    const frozenPushPub = createCatalogPublisher({
      profile: devinProfile,
      catalog: { scope: () => devinScope },
      provider: () => ({}),
      journalDrift: (subject, detail) => frozenPushDrift.push(`${subject}: ${detail}`),
    })
    frozenPushPub.bindEditor({
      models: {
        set: () => {
          throw new TypeError("Attempted to assign to readonly property.")
        },
      },
    })
    await frozenPushPub.observe(devinEvidence())
    expect(frozenPushDrift).toEqual([`provider "${devinProfile.provider}": inventory push failed: Attempted to assign to readonly property.`])

    const reloadDrift: string[] = []
    const failingReloadPub = createCatalogPublisher({
      profile: devinProfile,
      catalog: { scope: () => devinScope },
      provider: () => ({ reload: async () => { throw new Error("reload boom") } }),
      journalDrift: (subject, detail) => reloadDrift.push(`${subject}: ${detail}`),
    })
    await failingReloadPub.invalidate()
    expect(reloadDrift).toEqual([`provider "${devinProfile.provider}": inventory reload failed: reload boom`])
  })
})
