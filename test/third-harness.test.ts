import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import type { NativeRegistrationDeps } from "../src/delegation/native-registration"
import { NATIVE_DELEGATION_KIND_HEADER, NATIVE_DELEGATION_MODEL_HEADER } from "../src/opencode/provider-adapter"
import type { NativeSpawnEngine } from "../src/opencode/provider-adapter"
import { THIRD_WIRE, THIRD_WIRE_UPDATE, syntheticThirdProfile } from "./support/profile"

const THIRD = syntheticThirdProfile()
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "dsh04-third-"))
  dirs.push(dir)
  return dir
}

type PluginContext = NativeRegistrationDeps["ctx"]
type ToolEditor = Parameters<Parameters<PluginContext["tool"]["transform"]>[0]>[0]
type Tool = NonNullable<ReturnType<ToolEditor["get"]>>

interface Hook {
  readonly surface: string
  readonly name: string
  readonly providerID?: string
  readonly callback: (event: never) => unknown
}

const disposable = { dispose: async () => {} }

const host = (directory: string, storage: Map<string, unknown>) => {
  const providers = new Map<string, { provider: Record<string, unknown>; models: Map<string, Record<string, unknown>> }>()
  const agents = new Map<string, Record<string, unknown>>()
  const hooks: Hook[] = []
  const providerEditor = {
    get: (id: string) => providers.get(id),
    add: (input: { info: Record<string, unknown> & { id: string }; models: readonly Record<string, unknown>[] }) => {
      providers.set(input.info.id, {
        provider: input.info,
        models: new Map(input.models.map((model) => [String(model.id), model])),
      })
    },
  }
  const agentEditor = {
    get: (id: string) => agents.get(id),
    update: (id: string, mutate: (agent: Record<string, unknown>) => void) => {
      const row = agents.get(id) ?? { id, name: id, mode: "primary", hidden: false }
      mutate(row)
      row.id = id
      agents.set(id, row)
    },
  }
  const ctx = {
    app: { name: "opencode", version: "2.0.25" },
    location: { directory },
    options: {},
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => { storage.set(key, value) },
      remove: async (key: string) => { storage.delete(key) },
      scan: async ({ prefix = "" }: { prefix?: string } = {}) => ({
        entries: [...storage.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
        next: undefined,
      }),
    },
    provider: {
      transform: async (fn: (editor: typeof providerEditor) => void) => { fn(providerEditor); return disposable },
      get: async () => ({ data: undefined }),
    },
    agent: {
      transform: async (fn: (editor: typeof agentEditor) => void) => { fn(agentEditor); return disposable },
      get: async () => ({ data: undefined }),
      list: async () => ({ data: [] }),
    },
    tool: {
      transform: async (fn: (editor: ToolEditor) => void) => { fn({ get: () => undefined, add: () => {} } as unknown as ToolEditor); return disposable },
      hook: async (name: string, callback: (event: never) => unknown, options?: { providerID?: string }) => {
        hooks.push({ surface: "tool", name, providerID: options?.providerID, callback })
        return disposable
      },
    },
    session: {
      hook: async (name: string, callback: (event: never) => unknown, options?: { providerID?: string }) => {
        hooks.push({ surface: "session", name, providerID: options?.providerID, callback })
        return disposable
      },
      get: async () => undefined,
      context: async () => [],
      prompt: async () => {},
    },
    aisdk: {
      hook: async (name: string, callback: (event: never) => unknown, options?: { providerID?: string }) => {
        hooks.push({ surface: "aisdk", name, providerID: options?.providerID, callback })
        return disposable
      },
    },
    model: { list: async () => ({ data: [] }) },
    event: { subscribe: async function* () {} },
    command: { transform: async (fn: (editor: { add: (d: unknown) => void }) => void) => { fn({ add: () => {} }); return disposable } },
  }
  return { ctx: ctx as unknown as PluginContext, providers, agents, hooks }
}

describe("third-harness native registration", () => {
  test("one registration unit composes provider, agent, scoped hooks and its own dialect", async () => {
    const h = host(tempDir(), new Map())
    const spawnEngine: NativeSpawnEngine = async () => {
      throw new Error("fixture engine unreachable: no live turn in this test")
    }
    const registration = await registerHarnessDelegation({
      ctx: h.ctx,
      pluginId: "hivemind-steward-oc-devin",
      profile: THIRD,
      spawnEngine,
    })

    expect(registration.provider).toBe("fixture-native")
    const provider = h.providers.get("fixture-native")
    expect(provider?.provider).toMatchObject({ id: "fixture-native", activation: "enabled" })
    expect(String(provider?.provider.package)).toContain("native-delegate-provider.mjs")
    expect(provider?.models.get("fixture-delegate")).toMatchObject({ id: "fixture-delegate", providerID: "fixture-native" })
    expect(h.agents.get("fixture-delegate")).toMatchObject({
      mode: "subagent",
      model: { providerID: "fixture-native", id: "fixture-delegate" },
    })

    const scoped = h.hooks.filter((hook) => hook.providerID !== undefined)
    expect(scoped.length).toBeGreaterThanOrEqual(5)
    expect(scoped.every((hook) => hook.providerID === "fixture-native")).toBe(true)
    const language = scoped.find((hook) => hook.surface === "aisdk" && hook.name === "language")!
    const languageEvent: { language?: unknown } = {}
    ;(language.callback as (event: typeof languageEvent) => void)(languageEvent)
    expect(languageEvent.language).toBe(registration.language)

    const modelRequest = scoped.find((hook) => hook.surface === "session" && hook.name === "model.request")!
    const modelEvent = { kind: "subagent", model: { id: "fx-9", variant: "pro" }, headers: {} as Record<string, string> }
    ;(modelRequest.callback as (event: typeof modelEvent) => void)(modelEvent)
    expect(modelEvent.headers[NATIVE_DELEGATION_KIND_HEADER]).toBe("subagent")
    expect(modelEvent.headers[NATIVE_DELEGATION_MODEL_HEADER]).toBe("fx-9#pro")

    expect(THIRD.dialect.updateMeta?.(THIRD_WIRE_UPDATE)).toEqual({ toolName: "exec", inputTokens: 700, outputTokens: 42 })
    expect(THIRD.dialect.notification?.(THIRD_WIRE.method.turnStats, { sessionId: "fxs1", turnRequestId: "fxr9" })).toEqual({
      type: "turnStats",
      stats: { sessionId: "fxs1", turnRequestId: "fxr9" },
    })
    for (const registrationDisposable of registration.disposables) await registrationDisposable.dispose()
  })
})
