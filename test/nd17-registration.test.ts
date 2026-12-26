import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { chmodSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs"
import plugin from "../index"
import { RUNTIME_PROFILES, devinProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { bridgeContinuationIdentity, nativeProviderPackage, registerHarnessDelegation } from "../src/delegation/native-registration"
import type { NativeSpawnEngine } from "../src/opencode/provider-adapter"
import { resolveAcpBinary } from "../src/launch-resolution"
import { isPlainRecord } from "../src/protocol/plain-record"
import { admitHostDouble, hostDoubleProviderBase, pluginHostDouble } from "./support/plugin-host"

// ND-17 self-registration, driven through the plugin's public setup with a
// host-context double. The active surface is native-only: exactly Devin and
// Antigravity as first-class providers, one native delegate agent and scoped
// hooks per Harness, no historical alias namespaces and no custom tools.
// The provider/agent editors mirror the supported v2.4.2 contracts
// (host-contract.md S13-S16): `add` replaces, agent `update` creates a
// missing entry from a primary-mode default first.

type SetupContext = Parameters<typeof plugin.setup>[0]

interface ProviderRow {
  readonly provider: { readonly id: string; readonly name: string; readonly activation: string; readonly package: string }
  readonly models: ReadonlyMap<string, Readonly<Record<string, unknown>>>
}

interface AgentRow {
  id: string
  name: string
  mode: string
  hidden: boolean
  description?: string
  model?: { providerID: string; id: string }
  [key: string]: unknown
}

interface HostDouble {
  readonly providers: Map<string, ProviderRow>
  readonly agents: Map<string, AgentRow>
  readonly providerAdds: string[]
  readonly agentUpdates: string[]
  readonly hooks: ReadonlyArray<{ readonly surface: string; readonly name: string; readonly scope?: unknown }>
  readonly replay: () => void
  readonly context: SetupContext
}

const registration = { dispose: async () => {} }

const hostDouble = (seed: {
  providers?: ProviderRow[]
  agents?: AgentRow[]
  defaultAgentPermissions?: ReadonlyArray<{ readonly action: string; readonly resource: string; readonly effect: "allow" | "deny" | "ask" }>
  directory?: string
  options?: Record<string, unknown>
  storage?: Map<string, unknown>
  /** Host `provider.reload` override — a refusing host surface for drift tests. */
  providerReload?: () => Promise<void>
} = {}): HostDouble => {
  const providers = new Map((seed.providers ?? []).map((row) => [row.provider.id, row]))
  const agents = new Map((seed.agents ?? []).map((row) => [row.id, row]))
  const data = seed.storage ?? new Map<string, unknown>()
  const providerAdds: string[] = []
  const agentUpdates: string[] = []
  const providerCallbacks: Array<(editor: unknown) => void> = []
  const agentCallbacks: Array<(editor: unknown) => void> = []
  const providerEditor = {
    get: (id: string) => providers.get(id),
    add: (input: { info: ProviderRow["provider"]; models: ReadonlyArray<Readonly<Record<string, unknown>>> }) => {
      providerAdds.push(input.info.id)
      providers.set(input.info.id, { provider: input.info, models: new Map(input.models.map((m) => [String(m.id), m])) })
    },
    // Host provider-domain seam (opencode@v2 host.ts): inventory refresh —
    // replaces the declared provider's model map wholesale.
    models: {
      set: (providerID: string, models: ReadonlyArray<Readonly<Record<string, unknown>>>) => {
        const row = providers.get(providerID)
        providers.set(providerID, {
          provider: row?.provider ?? { id: providerID, name: providerID, activation: "auto", package: "" },
          models: new Map(models.map((m) => [String(m.id), m])),
        })
      },
    },
  }
  const agentEditor = {
    get: (id: string) => agents.get(id),
    update: (id: string, mutate: (agent: AgentRow) => void) => {
      agentUpdates.push(id)
      const row = agents.get(id) ?? {
        id,
        name: id,
        mode: "primary",
        hidden: false,
        ...(seed.defaultAgentPermissions === undefined
          ? {}
          : { permissions: seed.defaultAgentPermissions.map((rule) => ({ ...rule })) }),
      }
      mutate(row)
      row.id = id
      agents.set(id, row)
    },
  }
  const hookLedger: Array<{ readonly surface: string; readonly name: string; readonly scope?: unknown }> = []
  const context = {
    app: { name: "opencode", version: "2.4.2" },
    location: { directory: seed.directory ?? mkdtempSync(join(tmpdir(), "nd17-")) },
    options: seed.options ?? {},
    storage: {
      get: async (key: string) => data.get(key),
      set: async (key: string, value: unknown) => { data.set(key, value) },
      remove: async (key: string) => { data.delete(key) },
    },
    // Production registers provider-scoped tool/session/aisdk hooks here; the
    // ledger records them instead of silently discarding the registration.
    tool: {
      hook: async (name: string, _callback: unknown, scope?: unknown) => {
        hookLedger.push({ surface: "tool", name, ...(scope === undefined ? {} : { scope }) })
        return registration
      },
    },
    provider: {
      transform: async (fn: (editor: unknown) => void) => {
        providerCallbacks.push(fn)
        fn(providerEditor)
        return registration
      },
      // Host `provider.reload` re-runs the live provider transforms.
      reload: async () => {
        if (seed.providerReload !== undefined) return seed.providerReload()
        for (const fn of [...providerCallbacks]) fn(providerEditor)
      },
      get: async ({ providerID }: { providerID: string }) => ({ data: providers.get(providerID)?.provider }),
    },
    model: { list: async () => ({ data: [...providers.values()].flatMap((row) => [...row.models.values()]) }) },
    agent: {
      transform: async (fn: (editor: unknown) => void) => {
        agentCallbacks.push(fn)
        fn(agentEditor)
        return registration
      },
      get: async ({ agentID }: { agentID: string }) => ({ data: agents.get(agentID) }),
      list: async () => ({ data: [...agents.values()] }),
    },
    aisdk: {
      hook: async (name: string, _callback: unknown, scope?: unknown) => {
        hookLedger.push({ surface: "aisdk", name, ...(scope === undefined ? {} : { scope }) })
        return registration
      },
    },
    session: {
      hook: async (name: string, _callback: unknown, scope?: unknown) => {
        hookLedger.push({ surface: "session", name, ...(scope === undefined ? {} : { scope }) })
        return registration
      },
      get: async () => { throw new Error("session not found") },
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<never>>((resolve) => {
              signal.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true })
            }),
        }),
      }),
    },
  } as unknown as SetupContext
  admitHostDouble(context)
  return {
    providers,
    agents,
    providerAdds,
    agentUpdates,
    hooks: hookLedger,
    replay: () => {
      for (const fn of providerCallbacks) fn(providerEditor)
      for (const fn of agentCallbacks) fn(agentEditor)
    },
    context,
  }
}

const cleanups: Array<() => Promise<void> | void> = []
const errorSpy = spyOn(console, "error").mockImplementation(() => {})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  errorSpy.mockClear()
})

// bun's spyOn outlives this file unless restored (stack-bun trap).
afterAll(() => {
  errorSpy.mockRestore()
})

const runSetup = async (host: HostDouble) => {
  const cleanup = await plugin.setup(host.context)
  if (cleanup) cleanups.push(cleanup)
}

// REQ-HARN-33: a prior Steward generation owns the canonical Provider row
// (our shipped package). That record is refreshed in place; anything else
// under a Steward-owned ID is an external collision.
const consumerProvider: ProviderRow = {
  provider: { id: "devin", name: "Devin", activation: "auto", package: nativeProviderPackage() },
  models: new Map([["nd-delegate", { id: "nd-delegate", providerID: "devin", name: "consumer" }]]),
}
// Exactly the two first-class Providers — no historical alias namespaces.
const DEFAULT_PROFILES = RUNTIME_PROFILES.filter((profile) => profile.defaultTier !== "compatibility")
const allProviderAdds = DEFAULT_PROFILES.map((profile) => profile.provider)
const allAgentUpdates = DEFAULT_PROFILES.map((profile) => profile.internalAgent)

const driftedAgent = (): AgentRow => ({
  id: "devin-delegate",
  name: "devin-delegate",
  mode: "primary",
  hidden: false,
  description: "consumer-owned",
  model: { providerID: "other", id: "other-model" },
})

const conformingAgent = (): AgentRow => ({
  id: "devin-delegate",
  name: "devin-delegate",
  mode: "subagent",
  hidden: false,
  description: "steward-owned",
  model: { providerID: "devin", id: "nd-delegate" },
  permissions: [{ action: "*", resource: "*", effect: "allow" }],
})

const journaled = () => errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n")

describe("ND-17 self-registration", () => {
  test("neither declared: adds exactly the two first-class providers, their route-only sentinel and native delegate agents", async () => {
    const host = hostDouble()
    await runSetup(host)

    expect(host.providerAdds).toEqual(allProviderAdds)
    expect([...host.providers.keys()].sort()).toEqual(["antigravity", "cursor", "devin"])
    for (const profile of DEFAULT_PROFILES) {
      const row = host.providers.get(profile.provider)
      expect(row?.provider.activation).toBe("enabled")
      expect(row?.provider.name).toBe(profile.copy.providerName)
      expect(row?.provider.package).toBe(`aisdk:${new URL("../native-delegate-provider.mjs", import.meta.url).href}`)
      expect([...(row?.models.keys() ?? [])]).toEqual([profile.sentinelModel])
      expect(row?.models.get(profile.sentinelModel)).toMatchObject({
        id: profile.sentinelModel,
        modelID: profile.sentinelModel,
        providerID: profile.provider,
        name: "Foreign-default route",
        status: "active",
        enabled: true,
        variants: [],
      })

      const agent = host.agents.get(profile.internalAgent)
      expect(agent?.model).toEqual({ providerID: profile.provider, id: profile.sentinelModel })
      expect(agent?.mode).toBe("subagent")
      expect(agent?.description).toBe(profile.copy.agentDescription)
      expect(agent?.permissions).toContainEqual({ action: "question", resource: "*", effect: "ask" })
    }

    // Each Harness owns its provider-scoped language and request hooks — the
    // native driver surface, never a custom tool registration.
    const scopedHooks = (surface: string, name: string, providerID: string) =>
      host.hooks.filter(
        (hook) => hook.surface === surface && hook.name === name &&
          (hook.scope as { providerID?: string } | undefined)?.providerID === providerID,
      )
    for (const profile of DEFAULT_PROFILES) {
      expect(scopedHooks("aisdk", "language", profile.provider)).toHaveLength(1)
      expect(scopedHooks("session", "model.request", profile.provider)).toHaveLength(1)
      expect(scopedHooks("session", "retry", profile.provider)).toHaveLength(1)
    }
    expect(host.hooks.filter((hook) => hook.surface === "tool" && hook.name === "execute.before")).toHaveLength(1)

    // A historical namespace is never registered as a second Provider.
    for (const alias of ["devin-native", "antigravity-native"]) expect(host.providers.has(alias)).toBe(false)
  })

  test("delegate subagent registration appends question: * ask while preserving existing stock permissions", async () => {
    const stockRules = [
      { action: "*", resource: "*", effect: "allow" as const },
      { action: "read", resource: "*.env", effect: "ask" as const },
      { action: "read", resource: "*.env.*", effect: "ask" as const },
      { action: "read", resource: "*.env.example", effect: "allow" as const },
    ]
    const host = hostDouble({ defaultAgentPermissions: stockRules })
    await runSetup(host)

    for (const profile of DEFAULT_PROFILES) {
      const agent = host.agents.get(profile.internalAgent)
      expect(agent?.permissions).toEqual([
        ...stockRules,
        { action: "question", resource: "*", effect: "ask" },
      ])
    }
  })

  test("provider-only declared: our prior generation is kept and refreshed in place, the other Provider is added", async () => {
    const host = hostDouble({ providers: [consumerProvider] })
    await runSetup(host)
    expect(host.providerAdds).toEqual(allProviderAdds.filter((id) => id !== "devin"))
    // Our own record's provider fields are untouched; the inventory refresh
    // replaces the model map wholesale through `models.set` — no observed
    // evidence, so the honest projection is the sentinel route alone.
    expect(host.providers.get("devin")?.provider).toBe(consumerProvider.provider)
    expect([...(host.providers.get("devin")?.models.keys() ?? [])]).toEqual(["nd-delegate"])
    expect(host.agents.get("devin-delegate")?.mode).toBe("subagent")
  })

  test("agent-only declared with drift: agent is left untouched and drift is journaled, provider is added", async () => {
    const existing = driftedAgent()
    const snapshot = structuredClone(existing)
    const host = hostDouble({ agents: [existing] })
    await runSetup(host)
    expect(host.agentUpdates).toEqual(allAgentUpdates.filter((id) => id !== devinProfile.internalAgent))
    expect(host.agents.get("devin-delegate")).toEqual(snapshot)
    expect(host.providerAdds).toEqual(allProviderAdds)
    expect(journaled()).toContain("devin-delegate")
    expect(journaled()).toMatch(/drift/i)
    expect(journaled()).toContain("mode is primary")
  })

  // The replay leg runs against the persistent-state double only; real-host
  // replay semantics are not established by host-contract.md.
  test("both declared: nothing is replaced, and re-running the transforms over persisted double state never duplicates registration (not proven host replay semantics)", async () => {
    const host = hostDouble({ providers: [consumerProvider], agents: [driftedAgent()] })
    await runSetup(host)
    host.replay()
    expect(host.providerAdds).toEqual(allProviderAdds.filter((id) => id !== devinProfile.provider))
    expect(host.agentUpdates).toEqual(allAgentUpdates.filter((id) => id !== devinProfile.internalAgent))
  })

  // Asserts idempotence over the plugin's own record against a double whose
  // state persists across replays. host-contract.md does not establish
  // whether the real host keeps prior adds on replay or rebuilds base state
  // (where re-adding would be correct); that stays a runtime-journey question.
  test("re-running the transforms over persisted double state does not add twice (not proven host replay semantics)", async () => {
    const host = hostDouble()
    await runSetup(host)
    host.replay()
    host.replay()
    expect(host.providerAdds).toEqual(allProviderAdds)
    expect(host.agentUpdates).toEqual(allAgentUpdates)
  })

  test("conforming declarations journal no drift; a provider without the delegate model does", async () => {
    const conforming: AgentRow = {
      id: "devin-delegate",
      name: "devin-delegate",
      mode: "subagent",
      hidden: false,
      model: { providerID: "devin", id: "nd-delegate" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    }
    await runSetup(hostDouble({ providers: [consumerProvider], agents: [conforming] }))
    expect(journaled()).not.toMatch(/drift/i)

    const bare: ProviderRow = { provider: consumerProvider.provider, models: new Map() }
    const host = hostDouble({ providers: [bare], agents: [conforming] })
    await runSetup(host)
    // Our own record is refreshed in place: the missing sentinel is
    // journaled, then the observed-catalog projection republishes.
    expect([...(host.providers.get("devin")?.models.keys() ?? [])]).toEqual(["nd-delegate"])
    expect(journaled()).toMatch(/drift: provider "devin"/)
    expect(journaled()).toContain("nd-delegate")
  })

  test("an existing delegate agent in mode \"all\" still runs as a subagent and journals no drift", async () => {
    const allMode: AgentRow = {
      id: "devin-delegate",
      name: "devin-delegate",
      mode: "all",
      hidden: false,
      model: { providerID: "devin", id: "nd-delegate" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const host = hostDouble({ providers: [consumerProvider], agents: [allMode] })
    await runSetup(host)
    expect(host.agentUpdates).toEqual(allAgentUpdates.filter((id) => id !== devinProfile.internalAgent))
    expect(host.agents.get("devin-delegate")?.mode).toBe("all")
    expect(journaled()).not.toMatch(/drift/i)
  })

  test("an existing devin provider with a non-aisdk package is isolated as an external collision, never adopted, while healthy siblings mount", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const npmProvider: ProviderRow = {
        provider: { ...consumerProvider.provider, package: "@ai-sdk/openai-compatible" },
        models: consumerProvider.models,
      }
      const host = hostDouble({ providers: [npmProvider] })
      await runSetup(host)
      // The external record is untouched, no Steward hooks/models replace devin,
      // and the remaining 4 healthy providers mount cleanly.
      expect(host.providers.get("devin")).toBe(npmProvider)
      expect(host.providerAdds).toEqual(allProviderAdds.filter((id) => id !== "devin"))
      expect(host.agents.has("devin-delegate")).toBe(false)
      const warned = warnSpy.mock.calls.flat().map(String).join("\n")
      expect(warned).toMatch(
        /provider-collision: Provider ID "devin" \(required by Harness "devin"\) is already owned by an external provider/,
      )
      expect(warned).toContain("harness_compat_conflict.yml")
    } finally {
      warnSpy.mockRestore()
    }
  })
})

// CS-SEAM-04: registration drift is a typed row set on the registration
// itself — provider, agent and catalog drift each land one `{subject, detail}`
// row — while console output stays the secondary carrier. The existing
// non-destructive behavior (keep the declaration, journal it) is unchanged.
describe("CS-SEAM-04 registration drift rows", () => {
  const spawnEngine: NativeSpawnEngine = async () => {
    throw new Error("fixture engine unreachable: no live turn in this test")
  }

  const register = async (host: HostDouble) => {
    const registration = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "hmoc-steward-acp",
      profile: devinProfile,
      spawnEngine,
    })
    cleanups.push(async () => {
      for (const disposable of registration.disposables) await disposable.dispose()
    })
    return registration
  }

  test("agent and provider drift each land a typed row, and the existing declaration is kept", async () => {
    const host = hostDouble({ providers: [consumerProvider], agents: [driftedAgent()] })
    const registration = await register(host)
    // Non-destructive: the consumer-owned agent row is untouched.
    expect(host.agents.get("devin-delegate")).toMatchObject({ mode: "primary", model: { providerID: "other" } })
    expect(registration.drift).toEqual(expect.arrayContaining([
      { subject: `agent "${devinProfile.internalAgent}"`, detail: "model is other/other-model, not devin/nd-delegate" },
      { subject: `agent "${devinProfile.internalAgent}"`, detail: "mode is primary, not subagent" },
    ]))
    // Console output remains the secondary carrier, never the only one.
    expect(journaled()).toContain("mode is primary")
  })

  test("a provider row missing the delegate model lands a typed row", async () => {
    const host = hostDouble({
      providers: [{ provider: consumerProvider.provider, models: new Map() }],
      agents: [conformingAgent()],
    })
    const registration = await register(host)
    expect(registration.drift).toEqual([
      { subject: `provider "${devinProfile.provider}"`, detail: `declares no "${devinProfile.sentinelModel}" model` },
    ])
  })

  test("a failed catalog inventory push lands a typed row", async () => {
    const host = hostDouble({
      providerReload: async () => {
        throw new Error("host reload refused")
      },
    })
    const registration = await register(host)
    await registration.observeCatalog({ v: 1, harness: devinProfile.id, updates: [] })
    expect(registration.drift).toEqual([
      { subject: `provider "${devinProfile.provider}"`, detail: "inventory reload failed: host reload refused" },
    ])
  })

  test("a conforming registration reports no drift", async () => {
    const host = hostDouble({ providers: [consumerProvider], agents: [conformingAgent()] })
    const registration = await register(host)
    expect(registration.drift).toEqual([])
  })

  test("Decision 180: a same-provider operator model override on internal delegate agent reports no drift and is kept", async () => {
    const overrideAgent = {
      id: antigravityProfile.internalAgent,
      name: antigravityProfile.internalAgent,
      mode: "subagent" as const,
      hidden: false,
      model: { providerID: antigravityProfile.provider, id: "gemini-4-neon", variant: "xhigh" },
      description: "Operator default Antigravity delegate",
    }
    const host = hostDouble({ agents: [overrideAgent] })
    const registration = await registerHarnessDelegation({
      ctx: host.context,
      pluginId: "hmoc-steward-acp",
      profile: antigravityProfile,
      spawnEngine,
    })
    cleanups.push(async () => {
      for (const disposable of registration.disposables) await disposable.dispose()
    })
    expect(registration.drift).toEqual([])
    expect(host.agents.get(antigravityProfile.internalAgent)).toMatchObject({
      mode: "subagent",
      model: { providerID: "antigravity", id: "gemini-4-neon", variant: "xhigh" },
    })
  })
})

// ACP-V2-01B / ADR-15C continuation identity: the one projection from a host
// `Session.Info` row to the identity a bridge continuation must prove.
describe("ACP-V2-01B bridge continuation identity projection", () => {
  test("reads the child's own agent, parentID, and stored model ref verbatim", () => {
    expect(bridgeContinuationIdentity({
      id: "ses_child",
      parentID: "ses_parent",
      agent: "devin-delegate",
      model: { providerID: "devin", id: "swe-2-high", variant: "max" },
      title: "child",
    })).toEqual({
      agent: "devin-delegate",
      parentID: "ses_parent",
      model: { providerID: "devin", id: "swe-2-high", variant: "max" },
    })
  })

  test("a row with no agent, no model, or a malformed model projects only what it proves", () => {
    expect(bridgeContinuationIdentity({ id: "ses_child" })).toEqual({})
    expect(bridgeContinuationIdentity(undefined)).toEqual({})
    expect(bridgeContinuationIdentity("not a row")).toEqual({})
    expect(bridgeContinuationIdentity({ agent: "", parentID: "", model: { providerID: "devin" } })).toEqual({})
    expect(bridgeContinuationIdentity({ agent: "researcher", model: { providerID: "anthropic", id: "claude-sonnet-4" } }))
      .toEqual({ agent: "researcher", model: { providerID: "anthropic", id: "claude-sonnet-4" } })
  })
})

// MH-51 (REQ-HARN-26/23, owner decision 130): the published provider seam
// carries the named foreign-default route as a distinctly labelled
// selection — never a vendor model row, never merged or counted among
// observed Model.Info rows. Its transport row keeps the stable
// `nd-delegate` id (compatible refs + the internal agent binding
// unchanged); absent or stale CatalogEvidence leaves the surface
// route-only and honestly labelled, and concrete ids never advertised by
// fresh evidence stay unselectable.
describe("MH-51 foreign-default route on the published provider seam", () => {
  const observedAt = "2026-10-15T00:00:00.000Z"

  const fakeBin = (dir: string) => {
    const bin = join(dir, "devin-acp")
    writeFileSync(bin, "#!/bin/sh\nexit 0\n")
    chmodSync(bin, 0o755)
    return bin
  }

  // The lane's real resolved acpBinary provenance — the same
  // `resolveAcpBinary` inputs the registration's expected scope computes
  // (options bin, lane cwd, live env), so the seed lands scope-fresh.
  const acpStamp = (bin: string, dir: string) => {
    const resolved = resolveAcpBinary(devinProfile.launch, { optionBin: bin }, dir, process.env)
    return {
      path: resolved.path,
      version: resolved.version,
      ...(resolved.identity === undefined ? {} : { identity: resolved.identity }),
    }
  }

  const devinEvidence = (
    dir: string,
    acpBinary: { path: string | null; version: string | null; identity?: unknown },
    stamp: {
      cwd?: string
      models?: string[]
      rows?: ReadonlyArray<Record<string, unknown>>
      current?: string | null
      harness?: string
      authEpoch?: number
      accountId?: string
    } = {},
  ) => {
    const models = stamp.models ?? ["fixture-default", "fixture-choice"]
    const current = stamp.current === undefined ? models[0] : stamp.current
    const accountId = stamp.accountId ?? "default"
    return {
      v: 1 as const,
      harness: stamp.harness ?? "devin",
      acpBinary,
      authEpoch: stamp.authEpoch ?? 0,
      accountId,
      cwd: stamp.cwd ?? dir,
      observedAt,
      models,
      updates: [
        {
          source: "session/new",
          observedAt,
          foreignSessionID: "foreign_devin_seed",
          harness: stamp.harness ?? "devin",
          acpBinary,
          authEpoch: stamp.authEpoch ?? 0,
          accountId,
          cwd: stamp.cwd ?? dir,
          model: {
            choices: models,
            ...(current === null ? {} : { current }),
            ...(stamp.rows === undefined ? {} : { catalog: { fetchId: "fetch-seed", rows: stamp.rows } }),
          },
        },
      ],
    }
  }

  test("route-only on absent evidence — each Provider publishes one distinctly labelled foreign-default route row, never a vendor model", async () => {
    const host = hostDouble()
    await runSetup(host)
    for (const profile of DEFAULT_PROFILES) {
      const models = host.providers.get(profile.provider)!.models
      expect([...models.keys()]).toEqual([profile.sentinelModel])
      expect(models.get(profile.sentinelModel)).toMatchObject({
        id: profile.sentinelModel,
        modelID: profile.sentinelModel,
        providerID: profile.provider,
        name: "Foreign-default route",
        status: "active",
        enabled: true,
      })
      // No effort claim — a route selection leaves the concrete model and
      // effort to the foreign session's own default.
      expect(models.get(profile.sentinelModel)!.variants).toEqual([])
    }
    // `model.list` (the downstream selection gate's read) advertises
    // exactly the route — a concrete id with no fresh evidence has no
    // enabled row and refuses honestly there.
    const listed = (await host.context.model.list()).data as Array<Record<string, unknown>>
    for (const profile of DEFAULT_PROFILES) {
      expect(listed.filter((row) => row.providerID === profile.provider).map((row) => row.id))
        .toEqual([profile.sentinelModel])
    }
  })

  test("fresh same-scope evidence — the labelled route rides beside wire-verbatim vendor rows, never merged or counted as one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh51-"))
    const bin = fakeBin(dir)
    const acpBinary = acpStamp(bin, dir)
    const host = hostDouble({
      directory: dir,
      options: { harnesses: { devin: { bin } } },
      storage: new Map([["catalog-evidence/devin", devinEvidence(dir, acpBinary)]]),
    })
    await runSetup(host)
    const models = host.providers.get("devin")!.models
    expect([...models.keys()]).toEqual(["nd-delegate", "fixture-default", "fixture-choice"])
    expect(models.get("nd-delegate")).toMatchObject({ name: "Foreign-default route", status: "deprecated", enabled: true })
    expect(models.get("fixture-default")).toMatchObject({ id: "fixture-default", modelID: "fixture-default", name: "fixture-default", providerID: "devin", status: "active", enabled: true })
    expect(models.get("fixture-choice")).toMatchObject({ id: "fixture-choice", modelID: "fixture-choice", name: "fixture-choice", providerID: "devin", status: "active", enabled: true })
    const listedRoute = ((await host.context.model.list()).data ?? [])
      .find((row) => isPlainRecord(row) && row.providerID === "devin" && row.id === "nd-delegate")
    expect(listedRoute).toMatchObject({ name: "Foreign-default route", status: "deprecated", enabled: true })
    // The route keeps claiming no effort even beside a fresh concrete
    // inventory — its variants stay empty regardless of what vendors
    // advertise.
    expect(models.get("nd-delegate")!.variants).toEqual([])
  })

  // MH-63-ROOT-CATALOG-RESTRICTION (decision 147): the provider inventory
  // reads the PROVIDER CATALOG scope — (harness, selected executable
  // identity/version, auth/account epoch) — so evidence stamped under a
  // different workspace cwd still publishes; `cwd` stays on every stamp as
  // provenance and keeps governing the workspace-observation lens
  // (registry/doctor health, admission), never picker membership.
  test("evidence stamped under a different workspace cwd still publishes the scoped inventory — cwd is provenance, not membership", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mh51-"))
    const bin = fakeBin(dir)
    const acpBinary = acpStamp(bin, dir)
    const host = hostDouble({
      directory: dir,
      options: { harnesses: { devin: { bin } } },
      storage: new Map([["catalog-evidence/devin", devinEvidence(dir, acpBinary, { cwd: "/unrelated-workspace" })]]),
    })
    await runSetup(host)
    const models = host.providers.get("devin")!.models
    expect([...models.keys()]).toEqual(["nd-delegate", "fixture-default", "fixture-choice"])
    expect(models.get("nd-delegate")!.name).toBe("Foreign-default route")
    const listed = (await host.context.model.list()).data as Array<Record<string, unknown>>
    expect(listed.some((row) => row.providerID === "devin" && row.id === "fixture-choice" && row.enabled === true)).toBe(true)
  })

  test("provider.reload replay re-projects the same honest route-only surface", async () => {
    const host = hostDouble()
    await runSetup(host)
    await host.context.provider.reload()
    const models = host.providers.get("devin")!.models
    expect([...models.keys()]).toEqual(["nd-delegate"])
    expect(models.get("nd-delegate")!.name).toBe("Foreign-default route")
  })

  // MH-63 gap `MH-63-ROOT-CATALOG-RESTRICTION` (REQ-HARN-26, decision 147,
  // owner UAT 2026-11-15): the provider-inventory read must not fold `cwd`
  // into membership. The provider catalog scope is (harness, selected
  // executable identity/version, auth/account epoch) — `cwd` stays on every
  // stamp as provenance and keeps governing the workspace-observation lens
  // only.
  describe("MH-63-ROOT-CATALOG-RESTRICTION wiring guards", () => {
    // Decision 147: a host run from a DIFFERENT directory than the
    // evidence's stamp still publishes the whole observed inventory at
    // provider startup, because `cwd` is not a provider-membership field.
    // Harness, artifact and epoch stamps stay membership fields.
    test("evidence observed under a different workspace publishes the full scoped catalog at provider startup", async () => {
      const parent = mkdtempSync(join(tmpdir(), "mh63-parent-"))
      const repo = mkdtempSync(join(tmpdir(), "mh63-repo-"))
      const bin = fakeBin(repo)
      const acpBinary = acpStamp(bin, parent)
      const host = hostDouble({
        directory: parent,
        options: { harnesses: { devin: { bin } } },
        storage: new Map([[
          "catalog-evidence/devin",
          devinEvidence(repo, acpBinary, {
            models: ["alpha", "beta", "gamma"],
            current: null,
            rows: [
              { key: "alpha", efforts: ["low", "high"] },
              { key: "beta", efforts: ["medium"] },
              { key: "gamma" },
            ],
          }),
        ]]),
      })
      await runSetup(host)
      const models = host.providers.get("devin")!.models
      expect([...models.keys()]).toEqual(["nd-delegate", "alpha", "beta", "gamma"])
      // Per-row effort facets stay per-row under the provider lens —
      // observed variants only, never a cartesian menu.
      expect(models.get("alpha")!.variants).toEqual([{ id: "low" }, { id: "high" }])
      expect(models.get("beta")!.variants).toEqual([{ id: "medium" }])
      expect(models.get("gamma")!.variants).toEqual([])
      expect(models.get("nd-delegate")!.variants).toEqual([])
    })

    test("the provider lens stays fail-closed on harness, artifact and account stamps", async () => {
      const parent = mkdtempSync(join(tmpdir(), "mh63-parent-"))
      const repo = mkdtempSync(join(tmpdir(), "mh63-repo-"))
      const bin = fakeBin(repo)
      const acpBinary = acpStamp(bin, parent)
      const cases = [
        { name: "foreign binary path", evidence: devinEvidence(repo, { path: "/elsewhere/devin-acp", version: null }) },
        { name: "foreign binary version", evidence: devinEvidence(repo, { ...acpBinary, version: "0.0.0-foreign" }) },
        { name: "foreign auth epoch", evidence: devinEvidence(repo, acpBinary, { authEpoch: 9 }) },
        { name: "foreign harness", evidence: devinEvidence(repo, acpBinary, { harness: "antigravity" }) },
      ]
      for (const { name, evidence } of cases) {
        const host = hostDouble({
          directory: parent,
          options: { harnesses: { devin: { bin } } },
          storage: new Map([["catalog-evidence/devin", evidence]]),
        })
        await runSetup(host)
        expect([...host.providers.get("devin")!.models.keys()], name).toEqual(["nd-delegate"])
      }
    })

    test("a stale-stamped doc contributes only rows that prove the provider scope themselves", async () => {
      const parent = mkdtempSync(join(tmpdir(), "mh63-parent-"))
      const repo = mkdtempSync(join(tmpdir(), "mh63-repo-"))
      const bin = fakeBin(repo)
      const acpBinary = acpStamp(bin, parent)
      const { cwd: _dropped, ...docWithoutCwd } = devinEvidence(repo, acpBinary, { models: ["alpha"] })
      const unstampedRow = {
        source: "session/new" as const,
        observedAt: "2026-10-15T01:00:00.000Z",
        foreignSessionID: "foreign_unstamped",
        model: { choices: ["rogue"], current: "rogue" },
      }
      const host = hostDouble({
        directory: parent,
        options: { harnesses: { devin: { bin } } },
        storage: new Map([["catalog-evidence/devin", { ...docWithoutCwd, updates: [...docWithoutCwd.updates, unstampedRow] }]]),
      })
      await runSetup(host)
      const models = host.providers.get("devin")!.models
      // The doc carries no `cwd` stamp → stale → its top-level arrays
      // never speak. The stamped tail row (repo cwd, same binary+epoch)
      // still proves the provider scope and publishes alpha; the
      // unstamped row is unprovable in every lens, so "rogue" never lands.
      expect([...models.keys()]).toEqual(["nd-delegate", "alpha"])
    })

    // A consumer-owned record — the nonconforming shape a hand-written
    // static block leaves (package unset rather than `aisdk:`, one static
    // row, no sentinel) — is never overwritten by the registration.
    // REQ-HARN-33 supersedes consumer-wins with an explicit ownership
    // collision: the external record is kept and no Steward hook or model
    // projection is installed on it.
    test("a nonconforming consumer record on the canonical Provider is isolated as an ownership collision, never overwritten", async () => {
      const warnSpy = spyOn(console, "warn").mockImplementation(() => {})
      try {
        const dir = mkdtempSync(join(tmpdir(), "mh63-"))
        const bin = fakeBin(dir)
        const acpBinary = acpStamp(bin, dir)
        const staticBlock: ProviderRow = {
          provider: { id: "devin", name: "Devin", activation: "auto", package: "" },
          models: new Map([["fixture-one", { id: "fixture-one", providerID: "devin", name: "fixture-one" }]]),
        }
        const host = hostDouble({
          directory: dir,
          providers: [staticBlock],
          options: { harnesses: { devin: { bin } } },
          storage: new Map([["catalog-evidence/devin", devinEvidence(dir, acpBinary)]]),
        })
        await runSetup(host)
        // Even with fresh provider-scope evidence stored, no `models.set`
        // ran on the colliding provider; healthy sibling providers still mount.
        const row = host.providers.get("devin")!
        expect(row).toBe(staticBlock)
        expect([...row.models.keys()]).toEqual(["fixture-one"])
        expect(host.providerAdds).toEqual(allProviderAdds.filter((id) => id !== "devin"))
        const warned = warnSpy.mock.calls.flat().map(String).join("\n")
        expect(warned).toMatch(
          /provider-collision: Provider ID "devin" \(required by Harness "devin"\) is already owned by an external provider with no package/,
        )
        expect(warned).toContain("harness_compat_conflict.yml")
      } finally {
        warnSpy.mockRestore()
      }
    })
  })
})

describe("ND-17 shipped sentinel provider package", () => {
  test("both registered Providers share the package, which imports, exposes exactly one callable create* export, and initializes per Provider", async () => {
    const host = hostDouble()
    await runSetup(host)
    const specifiers = new Set(
      DEFAULT_PROFILES.map((profile) => host.providers.get(profile.provider)?.provider.package.replace(/^aisdk:/, "") ?? ""),
    )
    expect(specifiers.size).toBe(1)
    const [specifier] = [...specifiers]
    if (specifier === undefined) throw new Error("no provider package was registered")
    expect(specifier.startsWith("file://")).toBe(true)
    const mod: Record<string, unknown> = await import(specifier)
    const factories = Object.keys(mod).filter((name) => name.startsWith("create"))
    expect(factories).toHaveLength(1)
    const factory = mod[factories[0] ?? ""]
    if (typeof factory !== "function") throw new Error("create* export is not callable")
    for (const profile of RUNTIME_PROFILES) {
      const sdk: unknown = factory({ name: profile.provider })
      expect(sdk).toBeTruthy()
      const languageModel = (sdk as { languageModel?: unknown }).languageModel
      if (typeof languageModel !== "function") throw new Error("sdk.languageModel missing")
      const model = languageModel.call(sdk, profile.sentinelModel) as Record<string, unknown>
      expect(model).toMatchObject({
        specificationVersion: "v3",
        provider: profile.provider,
        modelId: profile.sentinelModel,
      })
      for (const verb of ["doGenerate", "doStream"] as const) {
        const call = model[verb]
        if (typeof call !== "function") throw new Error(`${verb} missing`)
        let failure: unknown
        try {
          await call.call(model, {})
        } catch (error) {
          failure = error
        }
        expect(String(failure)).toMatch(/driver/i)
        expect(String(failure)).toContain(verb)
      }
    }
  })

  test("package.json files allowlist ships the sentinel next to index.ts", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { files?: unknown }
    expect(Array.isArray(manifest.files) && manifest.files.includes("native-delegate-provider.mjs")).toBe(true)
  })

  test("DEC-STRAT-10 native provider registration publishes settings.hmocSteward on add and update", async () => {
    const host = pluginHostDouble()
    hostDoubleProviderBase(host.context).set("cursor", {
      provider: {
        id: "cursor",
        name: "Cursor",
        package: nativeProviderPackage(),
        settings: { sibling: true },
      },
      models: new Map([["nd-delegate", { id: "nd-delegate" }]]),
    })
    const cleanup = await plugin.setup(host.context)
    try {
      expect(host.providers.get("devin")?.["settings"]).toEqual({
        hmocSteward: { schemaVersion: 1, pluginId: "hmoc-steward-acp" },
      })
      expect(host.providers.get("cursor")?.["settings"]).toEqual({
        sibling: true,
        hmocSteward: { schemaVersion: 1, pluginId: "hmoc-steward-acp" },
      })
    } finally {
      if (typeof cleanup === "function") await cleanup()
    }
  })
})
