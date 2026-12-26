// ACP-V2-01B: the default shape of the active native-only surface. Two
// first-class Harness providers, the aisdk `language` hook, provider-scoped
// native session hooks and the untouched builtin `subagent` — no custom
// delegation tool, no Provider alias and no legacy slot policy. Registration
// is read from the real public `plugin.setup`; the wire legs drive the real
// driver on fake-acp. Only the host boundary is a fixture.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../index"
import {
  createNativeDelegationDriver,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { nativeProviderPackage } from "../src/delegation/native-registration"
import { RUNTIME_PROFILES, devinProfile, type HarnessProfile } from "../src/harness-profile"
import { antigravityDialect, devinDialect } from "../src/wire-dialect"
import { bootJourney, releaseJourney, sentMethods, sentParams, type JourneyBoot } from "./journeys/support"
import { fakeEngineSpawn, type FakeDialect } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { verifiedChildParentage } from "./support/parentage"
import { hostDoubleCalls, hostDoubleProviderRows, pluginHostDouble } from "./support/plugin-host"
import type { PluginHostSpec } from "./support/plugin-host"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const cleanups: Array<() => Promise<void> | void> = []
const boots: JourneyBoot[] = []
const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  await releaseJourney(boots)
  for (const driver of drivers.splice(0)) await driver.close().catch(() => {})
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const boot = async (spec: PluginHostSpec = {}) => {
  const host = pluginHostDouble(spec)
  cleanups.push(() => rmSync(host.context.location.directory, { recursive: true, force: true }))
  const cleanup = await plugin.setup(host.context)
  if (typeof cleanup === "function") cleanups.push(cleanup)
  return host
}

const sessionHook = (
  host: ReturnType<typeof pluginHostDouble>,
  name: string,
  providerID: string,
): ((event: unknown) => unknown) => {
  const hook = hostDoubleCalls(host.context).hooks.find((entry) =>
    entry.surface === "session" &&
    entry.name === name &&
    isRecord(entry.scope) &&
    entry.scope["providerID"] === providerID,
  )
  if (hook === undefined) throw new Error(`no registered ${name} hook for ${providerID}`)
  return hook.callback
}

const memoryStore = (): NativeDelegationStore => {
  const data = new Map<string, unknown>()
  return {
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const fakeDialectFor = (profile: HarnessProfile): FakeDialect => {
  if (profile.dialect === devinDialect) return "devin"
  return "antigravity"
}

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const nativeScenario = (profile: HarnessProfile): Record<string, string> => {
  const dir = mkdtempSync(join(tmpdir(), `nd-shape-cfg-${profile.id}-`))
  dirs.push(dir)
  const cfgPath = join(dir, "catalog.json")
  writeFileSync(cfgPath, JSON.stringify([
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: profile.delegatedMode,
      options: [
        { value: profile.delegatedMode, name: profile.delegatedMode },
        ...(profile.delegatedMode === "plan" ? [] : [{ value: "plan", name: "Plan" }]),
      ],
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "swe-2-high",
      options: [
        { value: "swe-2-high", name: "SWE 2 High" },
        { value: "swe-1-7-lightning-medium", name: "SWE 1.7 Lightning Medium" },
        { value: "adaptive", name: "Adaptive" },
      ],
    },
    {
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: "low",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ]))
  return {
    FAKE_ACP_SCENARIO: "native",
    FAKE_ACP_CONFIG: cfgPath,
    FAKE_ACP_INITIAL_MODE: profile.delegatedMode,
  }
}

describe("native-only surface shape", () => {
  test("setup publishes default Tier-1 providers, native hooks and provider RPC only — no custom tool or alias", async () => {
    const defaultProfiles = RUNTIME_PROFILES.filter((profile) => profile.defaultTier !== "compatibility")
    const host = await boot()

    expect([...host.providers.keys()].sort()).toEqual([
      "antigravity",
      "cursor",
      "devin",
    ])
    expect([...host.tools.keys()]).toEqual(["hmoc_steward_doctor"])
    expect([...host.skills.keys()]).toEqual(["hmoc-steward-acp-onboarding"])
    expect([...host.commands.keys()]).toEqual(["acp-doctor"])
    expect([...host.rpcRegistrations.keys()]).toEqual(["hmoc-steward.providers"])
    expect(host.prompts).toEqual([])

    const rows = hostDoubleProviderRows(host.context)
    for (const profile of defaultProfiles) {
      const provider = host.providers.get(profile.provider)
      expect(provider?.["package"]).toBe(nativeProviderPackage())
      expect(provider?.["activation"]).toBe("enabled")
      expect(rows.get(profile.provider)?.models.has(profile.sentinelModel)).toBe(true)

      // The aisdk `language` hook published this provider's real driver: the
      // host double only records an entry when the callback set one.
      expect(host.languages.has(profile.provider)).toBe(true)

      const agent = hostDoubleCalls(host.context).agentRows.get(profile.internalAgent)
      expect(agent).toMatchObject({
        mode: "subagent",
        model: { providerID: profile.provider, id: profile.sentinelModel },
      })
    }

    const hooks = hostDoubleCalls(host.context).hooks
    expect(hooks.filter((hook) => hook.surface === "aisdk").map((hook) => hook.name)).toEqual(
      defaultProfiles.map(() => "language"),
    )
    for (const name of ["model.request", "context", "compaction", "retry"]) {
      expect(hooks.filter((hook) => hook.surface === "session" && hook.name === name).map((hook) => hook.scope))
        .toEqual(defaultProfiles.map((profile) => ({ providerID: profile.provider })))
    }
    expect(hooks.filter((hook) => hook.surface === "session" && hook.name === "experimental.model.resolve")).toHaveLength(0)
    // Finding #1: only the read-only `permission.evaluate` consent witness hook is registered.
    expect(hooks.filter((hook) => hook.surface === "permission").map((hook) => hook.name)).toEqual(["evaluate"])
  })

  test("builtin `subagent` compatibility: historical Provider namespaces refuse by name, the canonical route passes untouched", async () => {
    const host = await boot()
    const guards = hostDoubleCalls(host.context).hooks
      .filter((hook) => hook.surface === "tool" && hook.name === "execute.before")
      .map((hook) => hook.callback)
    expect(guards.length).toBeGreaterThan(0)

    const fire = async (tool: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const event = { tool, input: Object.freeze({ ...input }) }
      for (const guard of guards) await guard(event)
      return event.input
    }

    const activeRefusals: Array<readonly [string, string]> = [
      ["devin-native/swe-2", "devin"],
      ["antigravity-native/gemini-4-argon", "antigravity"],
      ["claude-native/sonnet", "claude-acp"],
      ["claude/sonnet", "claude-acp"],
      ["cursor-native/composer", "cursor"],
    ]
    for (const [model, canonical] of activeRefusals) {
      await expect(fire("subagent", { model })).rejects.toThrow(/legacy-namespace-refused/)
      await expect(fire("subagent", { model })).rejects.toThrow(new RegExp(`Select "${canonical}/<model>`))
    }

    for (const model of ["freebuff/fbm-alpha", "freebuff-native/fbm-alpha"]) {
      await expect(fire("subagent", { model })).rejects.toThrow(/not registered in this build/)
    }

    const canonical = { agent: "devin-delegate", description: "task", prompt: "do it", model: "devin/swe-2#high" }
    expect(await fire("subagent", canonical)).toEqual(canonical)
    expect(await fire("subagent", { ...canonical, model: "antigravity/gemini-4-argon#xhigh" })).toEqual({ ...canonical, model: "antigravity/gemini-4-argon#xhigh" })
    expect(await fire("subagent", { agent: "devin-delegate", description: "task", prompt: "do it" }))
      .toEqual({ agent: "devin-delegate", description: "task", prompt: "do it" })
    expect(await fire("subagent", { ...canonical, model: "" })).toEqual({ ...canonical, model: "" })

    // Name-scoped exactly like the builtin contract: another tool's input is
    // never inspected, and the guard is a pre-flight veto, never a rewrite.
    const foreign = await fire("read", { model: "devin-native/swe-2" })
    expect(foreign).toEqual({ model: "devin-native/swe-2" })
  })
})

describe("native default route and model/effort mediation", () => {
  for (const profile of RUNTIME_PROFILES) {
    test(`[${profile.id}] the sentinel model is transport-only, explicit refs write once, and an unadvertised effort refuses before the prompt`, async () => {
      const host = await boot(
        profile.defaultTier === "compatibility"
          ? { options: { harnesses: { [profile.id]: { optIn: true } } } }
          : {},
      )
      const dir = mkdtempSync(join(tmpdir(), `nd-shape-${profile.id}-`))
      dirs.push(dir)
      const log = join(dir, "wire.ndjson")
      const journal: Record<string, unknown>[] = []
      const driver = createNativeDelegationDriver({
        profile,
        sessionParentage: verifiedChildParentage(),
        cwd: host.context.location.directory,
        storage: memoryStore(),
        bridgeJournal: (entry) => journal.push(entry),
        spawnEngine: fakeEngineSpawn({
          scenario: "native",
          dialect: fakeDialectFor(profile),
          env: { FAKE_ACP_LOG: log, ...nativeScenario(profile) },
        }),
      })
      drivers.push(driver)

      const stamp = simulatedNativeIds(profile.provider)
      const requestHook = sessionHook(host, "model.request", profile.provider)
      const turn = async (sessionID: string, model: { readonly id: string; readonly variant?: string }, text: string) => {
        const headers: Record<string, string> = {
          "x-opencode-session-id": sessionID,
          "x-opencode-parent-session-id": "ses_parent",
        }
        // The registered hook is the only writer of the marker headers the
        // driver reads — the request's resolved model and its kind.
        await requestHook({ kind: "primary", model: { providerID: profile.provider, ...model }, headers })
        const result = await driver.doStream(
          stamp.call({ prompt: [userMsg(text)], headers }, { role: { agent: profile.internalAgent, system: "" } }),
        )
        return collect(result.stream)
      }

      // The sentinel is the foreign session's own default: zero model or
      // effort writes, and the reported model is what the foreign default
      // actually resolved to — never the sentinel string.
      const sentinel = await turn("ses_child1", { id: profile.sentinelModel }, "first task")
      expect(sentinel.at(-1)?.type).toBe("finish")
      expect(sentinel.find((part) => part.type === "response-metadata")).toEqual(
        expect.objectContaining({ modelId: "swe-2-high" }),
      )
      expect(sentMethods(log)).toEqual(["initialize", "session/new", "session/prompt"])
      expect(sentParams(log, "session/set_config_option")).toEqual([])
      expect(sentParams(log, "session/set_mode")).toEqual([])

      // An advertised explicit ref is one confirmed model write on this
      // request's own foreign session.
      const explicit = await turn("ses_child2", { id: "swe-1-7-lightning-medium" }, "second task")
      expect(explicit.at(-1)?.type).toBe("finish")
      expect(explicit.find((part) => part.type === "response-metadata")).toEqual(
        expect.objectContaining({ modelId: "swe-1-7-lightning-medium" }),
      )
      const explicitSession = sentParams(log, "session/prompt").at(-1)?.["sessionId"]
      expect(sentParams(log, "session/set_config_option")).toEqual([
        { sessionId: explicitSession, configId: "model", value: "swe-1-7-lightning-medium" },
      ])

      // An effort above the advertised facet refuses before any prompt for
      // that request and is named in the journal, never silently truncated.
      const refused = await turn("ses_child3", { id: "swe-2-high", variant: "ultra" }, "third task")
      expect(refused.some((part) => part.type === "error")).toBe(true)
      expect(sentParams(log, "session/set_config_option")).toHaveLength(1)
      expect(sentParams(log, "session/prompt")).toHaveLength(2)
      expect(journal.find((entry) => entry.event === "thinking-reject")).toMatchObject({
        childSession: "ses_child3",
        requested: "ultra",
      })
      // A profile with a declared effort vocabulary classifies the
      // off-vocabulary tier as unknown-effort; one without a vocabulary can
      // only report that the tier is not advertised. Both refuse by name.
      const rejectReason = journal.find((entry) => entry.event === "thinking-reject")?.["reason"]
      if (profile.thinkingFacet === false) {
        expect(String(rejectReason)).toContain("no effort facet")
      } else {
        expect(["unknown-effort", "not-advertised"]).toContain(String(rejectReason))
      }

      // The per-request marker stays separate from the observed foreign model.
      expect(journal.filter((entry) => entry.event === "session-policy")).toEqual([
        expect.objectContaining({ childSession: "ses_child1", model: "swe-2-high", requested_model: profile.sentinelModel }),
        expect.objectContaining({
          childSession: "ses_child2",
          model: "swe-1-7-lightning-medium",
          requested_model: "swe-1-7-lightning-medium",
        }),
      ])

      // An advertised effort is the deliberate write onto the admitted
      // model's own effort facet; a profile with `thinkingFacet: false` refuses cleanly.
      const applied = await turn("ses_child4", { id: "swe-2-high", variant: "medium" }, "fourth task")
      if (profile.thinkingFacet === false) {
        expect(applied.some((part) => part.type === "error")).toBe(true)
        expect(sentParams(log, "session/prompt")).toHaveLength(2)
      } else {
        expect(applied.at(-1)?.type).toBe("finish")
        const appliedSession = sentParams(log, "session/prompt").at(-1)?.["sessionId"]
        expect(sentParams(log, "session/set_config_option")).toEqual([
          { sessionId: explicitSession, configId: "model", value: "swe-1-7-lightning-medium" },
          { sessionId: appliedSession, configId: "thought_level", value: "medium" },
        ])
      }
    })
  }
})

describe("root and child native turns", () => {
  test("parentage alone decides the durable binding keyspace — one provider path serves both", async () => {
    const host = await bootJourney({ harnesses: { devin: nativeScenario(devinProfile) } })
    boots.push(host)

    host.sessions.set("ses_root_native", { id: "ses_root_native", model: { providerID: "devin", id: "nd-delegate" } })
    host.listings.set("ses_root_native", [{ id: "msg_1", type: "user", text: "root task" }])
    host.sessions.set("ses_child_native", {
      id: "ses_child_native",
      parentID: "ses_root_native",
      agent: "devin-delegate",
      model: { providerID: "devin", id: "nd-delegate" },
    })
    host.listings.set("ses_child_native", [{ id: "msg_1", type: "user", text: "child task" }])

    const root = await host.turn({ sessionID: "ses_root_native", prompt: "root task" })
    const child = await host.turn({ sessionID: "ses_child_native", prompt: "child task", agent: "devin-delegate" })

    for (const turn of [root, child]) {
      expect(turn.errors).toBe("")
      expect(turn.parts.some((part) => part.type === "error")).toBe(false)
      expect(turn.parts.at(-1)?.type).toBe("finish")
    }

    expect(host.binding("ses_root_native")?.["foreignSessionID"]).toBeString()
    expect(host.binding("ses_child_native")?.["foreignSessionID"]).toBeString()
    expect(host.storage.map.get("bindings/ses_root_native")).toBeUndefined()
    expect(host.storage.map.get("root-bindings/ses_child_native")).toBeUndefined()
    expect(sentParams(host.wirePath, "session/new")).toHaveLength(2)
    expect(sentParams(host.wirePath, "session/prompt")).toHaveLength(2)
    expect(sentParams(host.wirePath, "session/set_config_option")).toEqual([])
  })
})
