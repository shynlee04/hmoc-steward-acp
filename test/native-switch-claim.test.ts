import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import type { JSONObject, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../index"
import { nativeProviderPackage } from "../src/delegation/native-registration"
import type { NativeDelegationDriver } from "../src/opencode/provider-adapter"
import { FAKE_BIN } from "./support/engine"
import { admitHostDouble } from "./support/plugin-host"

// ND-54: a same-Harness model or effort difference on a bound child or root
// applies in place on the SAME foreign trajectory through confirmed
// `session/set_config_option` writes — never a fresh trajectory. A
// deliberate selection the bound catalog cannot honour refuses before any
// foreign effect, and a cross-harness or foreign-executed selection starts a
// fresh trajectory owned by the newly selected profile.
//
// This fixture drives the REAL public composition: plugin.setup registers
// the native driver behind the dispatch cell; each step fires the registered
// provider-scoped model.request and context hooks (the real admission
// surface), then the captured language's doStream over the fake-acp wire.
// Simulated: only host surfaces — session rows, the transcript listing and
// the event pump.

type SetupContext = Parameters<typeof plugin.setup>[0]

const CHILD = "ses_switch_child"
const PARENT = "ses_parent"
const PROVIDER = "devin"
const MODEL_A = "swe-2-high"
const MODEL_B = "claude-opus-5-5-medium"

interface Frame {
  readonly direction: "in" | "out"
  readonly msg?: { readonly id?: number | string; readonly method?: string; readonly params?: Record<string, unknown> }
}
const wireLog = (path: string): Frame[] => {
  try { return readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as Frame) }
  catch { return [] }
}
const sentParams = (path: string, method: string): Record<string, unknown>[] =>
  wireLog(path).filter((f) => f.direction === "in" && f.msg?.method === method).map((f) => f.msg!.params ?? {})

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })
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
const errorText = (parts: LanguageModelV3StreamPart[]): string =>
  parts.filter((part) => part.type === "error").map((part) => (part as { error: unknown }).error instanceof Error
    ? ((part as { error: Error }).error).message : String((part as { error: unknown }).error)).join("\n")

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []
const savedEnv: Array<[string, string | undefined]> = []
const setEnv = (key: string, value: string) => {
  if (!savedEnv.some(([k]) => k === key)) savedEnv.push([key, process.env[key]])
  process.env[key] = value
}
const clearEnv = (key: string) => {
  if (!savedEnv.some(([k]) => k === key)) savedEnv.push([key, process.env[key]])
  delete process.env[key]
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  for (const [key, value] of savedEnv.splice(0)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface SessionRow {
  readonly id: string
  readonly parentID?: string
  model?: { providerID: string; id: string; variant?: string }
}

const boot = async (opts?: { readonly options?: Record<string, unknown> }): Promise<{
  readonly log: string
  readonly sessions: Map<string, SessionRow>
  readonly listings: Map<string, Array<Record<string, unknown>>>
  readonly store: Map<string, unknown>
  readonly step: (child: string, input?: { readonly prompt?: readonly string[]; readonly headers?: Record<string, string>; readonly between?: () => Promise<void>; readonly serve?: boolean }) => Promise<LanguageModelV3StreamPart[]>
}> => {
  if (process.env.DEVIN_BIN !== undefined)
    throw new Error(`native-switch-claim boot refused: ambient DEVIN_BIN bypasses the PATH fake`)
  const dir = mkdtempSync(join(tmpdir(), "nd-switch-claim-"))
  dirs.push(dir)
  const log = join(dir, "wire.ndjson")
  symlinkSync(FAKE_BIN, join(dir, "devin"))
  setEnv("PATH", `${dir}${delimiter}${process.env.PATH ?? ""}`)
  setEnv("FAKE_ACP_LOG", log)
  clearEnv("FAKE_ACP_SCENARIO")
  clearEnv("FAKE_ACP_CONFIG")
  clearEnv("FAKE_ACP_DIALECT")
  clearEnv("AGY_ACP_BIN")

  const storageData = new Map<string, unknown>()
  const sessions = new Map<string, SessionRow>()
  const listings = new Map<string, Array<Record<string, unknown>>>()
  const sessionHooks: Array<{ name: string; callback: (event: unknown) => unknown; options?: unknown }> = []
  const toolHooks: Array<{ name: string; callback: (event: unknown) => unknown; options?: unknown }> = []
  const languages = new Map<string, NativeDelegationDriver>()
  const registration = { dispose: async () => { } }
  const devinRow = { id: PROVIDER, name: "Devin", activation: "auto", package: nativeProviderPackage() }
  // The provider/agent editors record what native registration writes —
  // `devin` is seeded as our own prior generation (in-place refresh), the
  // sibling Provider arrives through `add`.
  const providerModels = new Map<string, Array<Record<string, unknown>>>([
    [PROVIDER, [{ id: "nd-delegate", providerID: PROVIDER }]],
  ])
  const providerEditor = {
    get: (id: string) => id !== PROVIDER
      ? undefined
      : {
          provider: devinRow,
          models: new Map((providerModels.get(id) ?? []).map((model) => [String(model.id), model])),
        },
    add: (input: { info: Record<string, unknown>; models: ReadonlyArray<Record<string, unknown>> }) => {
      providerModels.set(String(input.info.id), [...input.models])
    },
    models: {
      set: (providerID: string, models: ReadonlyArray<Record<string, unknown>>) => { providerModels.set(providerID, [...models]) },
    },
  }
  const agentRows = new Map<string, Record<string, unknown>>()
  const providerTransforms: Array<(editor: unknown) => void> = []
  const agentEditor = {
    get: (id: string) => agentRows.get(id),
    update: (id: string, mutate: (agent: Record<string, unknown>) => void) => {
      const row = agentRows.get(id) ?? { id, name: id, mode: "primary", hidden: false }
      mutate(row)
      row.id = id
      agentRows.set(id, row)
    },
  }
  const eventQueue: unknown[] = []
  const eventWaiters: Array<() => void> = []

  const context = {
    app: { name: "opencode", version: "2.4.2" },
    location: { directory: dir },
    options: opts?.options ?? {},
    storage: {
      get: async (key: string) => storageData.get(key),
      set: async (key: string, value: unknown) => { storageData.set(key, value) },
      remove: async (key: string) => { storageData.delete(key) },
      scan: async ({ prefix }: { prefix?: string } = {}) => ({
        entries: [...storageData.keys()].filter((key) => prefix === undefined || key.startsWith(prefix)).sort()
          .map((key) => ({ key, value: storageData.get(key) })),
      }),
      list: async ({ prefix }: { prefix?: string } = {}) => ({
        keys: [...storageData.keys()].filter((key) => prefix === undefined || key.startsWith(prefix)).sort(),
      }),
    },
    provider: {
      transform: async (callback: (editor: unknown) => void) => {
        providerTransforms.push(callback)
        callback(providerEditor)
        return registration
      },
      // The host's inventory-refresh replay: re-runs every live transform.
      reload: async () => { for (const callback of [...providerTransforms]) callback(providerEditor) },
      get: async ({ providerID }: { providerID: string }) => ({ data: providerID === PROVIDER ? devinRow : undefined }),
    },
    agent: {
      transform: async (callback: (editor: unknown) => void) => { callback(agentEditor); return registration },
      get: async ({ agentID }: { agentID: string }) =>
        ({ data: { id: agentID, name: agentID, mode: "subagent", hidden: false, permissions: [{ action: "*", resource: "*", effect: "allow" }] } }),
      list: async () => ({ data: [] }),
    },
    model: {
      list: async () => ({ data: [{ providerID: PROVIDER, id: "nd-delegate", enabled: true }] }),
      transform: async (callback: (editor: unknown) => void) => {
        callback({ provider: { get: (id: string) => (id === PROVIDER ? { provider: devinRow } : undefined) } })
        return registration
      },
    },
    tool: {
      hook: async (name: string, callback: (event: unknown) => unknown, options?: unknown) => {
        toolHooks.push({ name, callback, options })
        return registration
      },
      list: async () => [],
    },
    aisdk: {
      hook: async (kind: string, callback: (event: Record<string, unknown>) => void, scope?: { providerID?: string }) => {
        if (kind === "language") {
          const event: Record<string, unknown> = {}
          callback(event)
          if (scope?.providerID !== undefined && event.language !== undefined) languages.set(scope.providerID, event.language as NativeDelegationDriver)
        }
        return registration
      },
    },
    session: {
      hook: async (name: string, callback: (event: unknown) => unknown, options?: unknown) => {
        sessionHooks.push({ name, callback, options })
        return { name, callback }
      },
      get: async ({ sessionID }: { sessionID: string }) => sessions.get(sessionID) ?? { id: sessionID },
      context: async ({ sessionID }: { sessionID?: string }) => (sessionID === undefined ? [] : (listings.get(sessionID) ?? [])),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => {
        signal.addEventListener("abort", () => { for (const wake of eventWaiters.splice(0)) wake() }, { once: true })
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<unknown>>((resolve) => {
              const deliver = () => {
                if (signal.aborted) resolve({ done: true, value: undefined })
                else if (eventQueue.length > 0) resolve({ done: false, value: eventQueue.shift() })
                else eventWaiters.push(deliver)
              }
              deliver()
            }),
          }),
        }
      },
    },
  } as unknown as SetupContext // DSH-15 disclosed debt: same fixture cast as plugin-host.ts:410, not a typed host

  admitHostDouble(context)
  const teardown = await plugin.setup(context)
  cleanups.push(async () => {
    if (typeof teardown === "function") await Promise.resolve(teardown()).catch(() => {})
    await Promise.allSettled([...languages.values()].map((driver) => driver.close()))
  })

  const step = async (child: string, input?: {
    prompt?: readonly string[]
    headers?: Record<string, string>
    between?: () => Promise<void>
    serve?: boolean
  }): Promise<LanguageModelV3StreamPart[]> => {
    const bound = sessions.get(child)?.model ?? { providerID: PROVIDER, id: "nd-delegate" }
    const driver = languages.get(bound.providerID)
    if (driver === undefined) throw new Error(`language hook never installed the delegation driver for ${bound.providerID}`)
    const headers: Record<string, string> = { "x-opencode-session-id": child, ...(input?.headers ?? { "x-opencode-parent-session-id": PARENT }) }
    const scoped = (name: string) =>
      sessionHooks.filter((h) => h.name === name && (h.options as { providerID?: string } | undefined)?.providerID === bound.providerID)
    for (const hook of scoped("model.request")) await hook.callback({ kind: "primary", model: bound, headers })
    const texts = input?.prompt ?? ["u1"]
    const prompt = texts.map(userMsg)
    const stamped: Record<string, JSONObject> = { [bound.providerID]: {} }
    const options = stamped[bound.providerID] as JSONObject
    const messages = texts.map((text, index) => ({ role: "user", id: `msg_u${index + 1}`, content: [{ type: "text", text }] }))
    for (const hook of scoped("context")) await hook.callback({ sessionID: child, options, messages, agent: "devin-delegate", system: [] })
    await input?.between?.()
    if (input?.serve === false) return []
    const result = await driver.doStream({ prompt, headers, providerOptions: stamped })
    return collect(result.stream)
  }

  return { log, sessions, listings, store: storageData, step }
}

const seedChild = (host: Awaited<ReturnType<typeof boot>>, model: string, variant?: string) => {
  host.sessions.set(CHILD, { id: CHILD, parentID: PARENT, model: { providerID: PROVIDER, id: model, ...(variant === undefined ? {} : { variant }) } })
}

const bindingOf = (host: Awaited<ReturnType<typeof boot>>, key: string) => host.store.get(`bindings/${key}`) as {
  foreignSessionID: string; harness: string; turn: number; consumedInputs: readonly string[]
} | undefined

describe("bound-child same-session model and effort switches", () => {
  test("same-profile model switch on a bound child (ND-54): one confirmed in-place write on the bound session — no fresh trajectory", async () => {
    const host = await boot()
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])

    const first = await host.step(CHILD, { prompt: ["u1"] })
    expect(errorText(first)).toBe("")
    const boundSid = bindingOf(host, CHILD)
    expect(boundSid?.foreignSessionID).toBeDefined()

    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_B }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const second = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(second)).toBe("")

    expect(sentParams(host.log, "session/new").length).toBe(1)
    const rewritten = bindingOf(host, CHILD)!
    expect(rewritten.foreignSessionID).toBe(boundSid!.foreignSessionID)
    // The delta prompt continues the same trajectory — u1 is not re-seeded.
    const prompts = sentParams(host.log, "session/prompt").map((p) => JSON.stringify(p))
    const continued = prompts.find((p) => p.includes("u2")) ?? ""
    expect(continued).toContain("u2")
    expect(continued).not.toContain('"transcript"')
    const modelWrites = sentParams(host.log, "session/set_config_option").filter((p) => p.configId === "model")
    expect(modelWrites).toEqual([{ sessionId: boundSid!.foreignSessionID, configId: "model", value: MODEL_B }])
  })

  test("A→B→A revert (ND-54): each re-selection writes in place on the same trajectory", async () => {
    const host = await boot()
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    await host.step(CHILD, { prompt: ["u1"] })
    const boundSid = bindingOf(host, CHILD)!.foreignSessionID

    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_B }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const toB = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(toB)).toBe("")

    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_A }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }, { id: "msg_u3", type: "user", text: "u3" }])
    const toA = await host.step(CHILD, { prompt: ["u1", "u2", "u3"] })
    expect(errorText(toA)).toBe("")

    expect(sentParams(host.log, "session/new").length).toBe(1)
    expect(bindingOf(host, CHILD)!.foreignSessionID).toBe(boundSid)
    expect(sentParams(host.log, "session/set_config_option").filter((p) => p.configId === "model")).toEqual([
      { sessionId: boundSid, configId: "model", value: MODEL_B },
      { sessionId: boundSid, configId: "model", value: MODEL_A },
    ])
  })

  test("variant-only change on the same model id (ND-54): one confirmed in-place effort write — no fresh trajectory, no session/new", async () => {
    const host = await boot()
    seedChild(host, MODEL_B)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    await host.step(CHILD, { prompt: ["u1"] })
    const boundSid = bindingOf(host, CHILD)!.foreignSessionID

    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_B, variant: "medium" }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const parts = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(parts)).toBe("")
    expect(sentParams(host.log, "session/new").length).toBe(1)
    expect(bindingOf(host, CHILD)!.foreignSessionID).toBe(boundSid)
    expect(sentParams(host.log, "session/set_config_option").filter((p) => p.configId === "thought_level")).toEqual([
      { sessionId: boundSid, configId: "thought_level", value: "medium" },
    ])
  })

  test("deliberate variant above the carrier's ceiling (MH-63): nearest-higher facet writes in place — named substitution, never a sibling-tier collapse", async () => {
    const host = await boot()
    seedChild(host, MODEL_A, "medium")
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    const first = await host.step(CHILD, { prompt: ["u1"] })
    expect(errorText(first)).toBe("")
    const boundSid = bindingOf(host, CHILD)!.foreignSessionID

    // `swe-2-high#xhigh`: `xhigh` sits between `high` and `max` in the
    // verified vocabulary, the carrier row's facet serves max — the honest
    // outcome is `nearest-higher-facet` → thought_level "max" on the SAME
    // trajectory, never `swe-2-xhigh` minted nor a different row picked.
    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_A, variant: "xhigh" }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const parts = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(parts)).toBe("")
    expect(sentParams(host.log, "session/new")).toHaveLength(1)
    expect(bindingOf(host, CHILD)!.foreignSessionID).toBe(boundSid)
    expect(sentParams(host.log, "session/set_config_option").filter((p) => p.configId === "thought_level")).toEqual([
      { sessionId: boundSid, configId: "thought_level", value: "medium" },
      { sessionId: boundSid, configId: "thought_level", value: "max" },
    ])
    const deltas = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : []))
    expect(
      deltas.some((d) => d.includes('[switched] selection "swe-2-high#xhigh"') && d.includes('nearest-higher-facet')),
    ).toBe(true)
  })

  test("deliberate variant outside the verified vocabulary (MH-63): named refusal before any foreign effect", async () => {
    const host = await boot()
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    await host.step(CHILD, { prompt: ["u1"] })
    const boundSid = bindingOf(host, CHILD)!.foreignSessionID

    // `swe-2-high#bogus` is not in the verified effort vocabulary at all:
    // `unknown-effort` refuses the admission — zero facet writes, no further
    // prompt and no session/new on the bound trajectory.
    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_A, variant: "bogus" }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const parts = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(parts)).toContain("unknown-effort")
    expect(sentParams(host.log, "session/prompt")).toHaveLength(1)
    expect(sentParams(host.log, "session/set_config_option")).toEqual([])
    expect(sentParams(host.log, "session/new")).toHaveLength(1)
    expect(bindingOf(host, CHILD)!.foreignSessionID).toBe(boundSid)
  })

  test("deliberate variant equal to the bound state (MH-63): an acknowledged already-applied note — never a dropped silent no-op", async () => {
    const host = await boot()
    // Bare `swe-2-high` creation: the ref differs from the later deliberate
    // `swe-2-high#max`, so the variant goes through the real verdict — the
    // transport-ref echo guard is not what answers the deliberate pick.
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    await host.step(CHILD, { prompt: ["u1"] })

    // `swe-2-high#max` resolves to exactly what the trajectory already runs
    // (the facet's foreign default is `max`): the turn still serves, zero
    // facet writes, and the stream names the actual resolution — requested
    // spelling, resolved outcome, evidence.
    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_A, variant: "max" }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const parts = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(parts)).toBe("")
    expect(sentParams(host.log, "session/prompt")).toHaveLength(2)
    expect(sentParams(host.log, "session/set_config_option")).toEqual([])
    const deltas = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : []))
    expect(deltas).toContain(
      '[switched] selection "swe-2-high#max" resolved "swe-2-high" (exact; effort "max") — already applied on the bound trajectory',
    )
  })

  test("cross-harness switch on a foreign-owned row starts a fresh Devin trajectory on the same child", async () => {
    const host = await boot()
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    const first = await host.step(CHILD, { prompt: ["u1"] })
    expect(errorText(first)).toBe("")
    const boundSid = bindingOf(host, CHILD)
    expect(boundSid?.harness).toBe("devin")

    // Another Harness owns the recorded trajectory: the checkpoint reads
    // unbound for this profile, so this admission mints a new trajectory
    // instead of writing settings on a session Devin does not own.
    host.store.set(`bindings/${CHILD}`, { ...boundSid, harness: "antigravity" })
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const second = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(second)).toBe("")

    expect(sentParams(host.log, "session/new").length).toBe(2)
    const rewritten = bindingOf(host, CHILD)!
    expect(rewritten.harness).toBe("devin")
    expect(rewritten.foreignSessionID).not.toBe(boundSid!.foreignSessionID)
  })

  test("switch to an unadvertised model: named refusal, canonical binding byte-identical, incumbent still serves", async () => {
    const host = await boot()
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    await host.step(CHILD, { prompt: ["u1"] })
    const canonical = JSON.stringify(bindingOf(host, CHILD))

    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: "not-in-catalog-9" }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const refused = await host.step(CHILD, { prompt: ["u1", "u2"] })
    // The named catalog refusal — zero facets written, binding untouched.
    expect(errorText(refused)).not.toBe("")
    expect(JSON.stringify(bindingOf(host, CHILD))).toBe(canonical)
    const newsBeforeResume = sentParams(host.log, "session/new").length

    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_A }
    const served = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(served)).toBe("")
    expect(sentParams(host.log, "session/new").length).toBe(newsBeforeResume)
  })

  test("root-parentage A→B→A: a parentless session's advertised model changes write in place under root-bindings — no mint", async () => {
    const host = await boot()
    const ROOT = "ses_switch_root"
    host.sessions.set(ROOT, { id: ROOT, model: { providerID: PROVIDER, id: MODEL_A } })
    host.listings.set(ROOT, [{ id: "msg_u1", type: "user", text: "u1" }])
    const noParent = { headers: {} as Record<string, string> }

    const first = await host.step(ROOT, { prompt: ["u1"], ...noParent })
    expect(errorText(first)).toBe("")
    const boundSid = (host.store.get(`root-bindings/${ROOT}`) as { foreignSessionID: string }).foreignSessionID
    expect(host.store.get(`bindings/${ROOT}`)).toBeUndefined()

    host.sessions.get(ROOT)!.model = { providerID: PROVIDER, id: MODEL_B }
    host.listings.set(ROOT, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const toB = await host.step(ROOT, { prompt: ["u1", "u2"], ...noParent })
    expect(errorText(toB)).toBe("")
    expect((host.store.get(`root-bindings/${ROOT}`) as { foreignSessionID: string }).foreignSessionID).toBe(boundSid)

    host.sessions.get(ROOT)!.model = { providerID: PROVIDER, id: MODEL_A }
    host.listings.set(ROOT, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }, { id: "msg_u3", type: "user", text: "u3" }])
    const toA = await host.step(ROOT, { prompt: ["u1", "u2", "u3"], ...noParent })
    expect(errorText(toA)).toBe("")
    expect(sentParams(host.log, "session/new").length).toBe(1)
    expect(sentParams(host.log, "session/set_config_option").filter((p) => p.configId === "model")).toEqual([
      expect.objectContaining({ sessionId: boundSid, configId: "model", value: MODEL_B }),
      expect.objectContaining({ sessionId: boundSid, configId: "model", value: MODEL_A }),
    ])
  })

  test("crash-promote residue under pending-switch/: the verbatim mirror reconciles away, then the in-place write serves", async () => {
    const host = await boot()
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    const first = await host.step(CHILD, { prompt: ["u1"] })
    expect(errorText(first)).toBe("")
    const boundSid = bindingOf(host, CHILD)!

    // A verbatim mirror of the canonical row under pending-switch/ is
    // promote-crash residue: the canonical write already committed, so no
    // foreign transition is being protected. The admission discards the
    // leftover row and the in-place write follows on the same bound session.
    host.store.set(`pending-switch/${CHILD}`, { ...boundSid })
    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_B }
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const parts = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(parts)).toBe("")
    expect(sentParams(host.log, "session/new").length).toBe(1)
    expect(sentParams(host.log, "session/set_config_option").filter((p) => p.configId === "model")).toEqual([
      expect.objectContaining({ sessionId: boundSid.foreignSessionID, configId: "model", value: MODEL_B }),
    ])
    expect(bindingOf(host, CHILD)!.foreignSessionID).toBe(boundSid.foreignSessionID)
    expect(host.store.get(`pending-switch/${CHILD}`)).toBeUndefined()
  })

  test("a sent-not-acknowledged pending-switch candidate pauses as ambiguous; the next admission serves in place once it settles", async () => {
    const host = await boot()
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    await host.step(CHILD, { prompt: ["u1"] })
    const boundSid = bindingOf(host, CHILD)!

    // A candidate whose prompt may have reached the foreign side is
    // ambiguous: the admission pauses rather than resending or starting a
    // third trajectory.
    host.store.set(`pending-switch/${CHILD}`, {
      ...boundSid,
      foreignSessionID: "fs_stranded_candidate",
      turn: boundSid.turn + 1,
      phase: "sent",
      digest: "sha256:sent-candidate",
      switchPredecessor: { foreignSessionID: boundSid.foreignSessionID, turn: boundSid.turn },
    })
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const paused = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(paused)).toContain("ambiguous")

    // The candidate row settles. The next admission's in-place write serves
    // on the canonical trajectory rather than wedging on the abandoned row.
    host.store.delete(`pending-switch/${CHILD}`)
    host.sessions.get(CHILD)!.model = { providerID: PROVIDER, id: MODEL_B }
    const served = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(served)).toBe("")
    expect(sentParams(host.log, "session/new").length).toBe(1)
    expect(sentParams(host.log, "session/set_config_option").filter((p) => p.configId === "model")).toEqual([
      expect.objectContaining({ sessionId: boundSid.foreignSessionID, configId: "model", value: MODEL_B }),
    ])
    expect(bindingOf(host, CHILD)!.foreignSessionID).toBe(boundSid.foreignSessionID)
  })

  test("foreignResume on a bound child: a settled foreign-executed subagent turn starts a fresh trajectory", async () => {
    const host = await boot()
    seedChild(host, MODEL_A)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }])
    await host.step(CHILD, { prompt: ["u1"] })
    const bound = bindingOf(host, CHILD)!

    // A settled foreign-executed record: the next admission is a
    // foreignResume fresh trajectory, so the prior foreign session is not
    // continued in place.
    const rawBound = host.store.get(`bindings/${CHILD}`)
    if (typeof rawBound !== "object" || rawBound === null || Array.isArray(rawBound)) {
      throw new Error("expected binding record in store")
    }
    const legacyRecord: Record<string, unknown> = { ...rawBound, foreignExecuted: true, foreignSubagent: { toolCallId: "tc_foreign", parentSessionID: PARENT, foreignSessionId: bound.foreignSessionID, status: "idle", recorded: ["msg_u1"] } }
    Reflect.deleteProperty(legacyRecord, "kind")
    host.store.set(`bindings/${CHILD}`, legacyRecord)
    host.listings.set(CHILD, [{ id: "msg_u1", type: "user", text: "u1" }, { id: "msg_u2", type: "user", text: "u2" }])
    const parts = await host.step(CHILD, { prompt: ["u1", "u2"] })
    expect(errorText(parts)).toBe("")
    expect(sentParams(host.log, "session/new").length).toBe(2)
    expect(bindingOf(host, CHILD)!.foreignSessionID).not.toBe(bound.foreignSessionID)
  })
})
