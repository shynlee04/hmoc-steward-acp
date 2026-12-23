import { describe, expect, test } from "bun:test"
import { bindExplicitSpawnEnv, composeSpawnEnv, explicitSpawnEnvFor, scrubSpawnEnv, scrubStderrTail, stripLoaderEnv } from "../src/acp-frames"
import type { ConfigOption } from "../src/acp"
import {
  decodeConfigOptionsResponse,
  executeConfirmedConfigWrite,
  learnSessionCatalog,
  mergeConfigOptionsIntoCatalog,
} from "../src/acp-session-core"
import { devinProfile } from "../src/harness-profile"
import { createProviderSettingsStore } from "../src/opencode/provider-settings-store"

interface RecordedWriteCall {
  readonly method: "session/set_mode" | "session/set_config_option"
  readonly sessionId: string
  readonly configId?: string
  readonly value: string
}

const stubEngine = (responses: readonly unknown[]) => {
  let index = 0
  const calls: RecordedWriteCall[] = []
  return {
    calls,
    engine: {
      setMode: async (sessionId: string, modeId: string): Promise<unknown> => {
        calls.push({ method: "session/set_mode", sessionId, value: modeId })
        return responses[index++]
      },
      setConfigOption: async (sessionId: string, configId: string, value: string): Promise<unknown> => {
        calls.push({ method: "session/set_config_option", sessionId, configId, value })
        return responses[index++]
      },
    },
  }
}

const selectOption = (
  id: string,
  currentValue: string,
  values: readonly string[],
  category?: string,
): ConfigOption => ({
  id,
  name: id,
  type: "select",
  currentValue,
  ...(category === undefined ? {} : { category }),
  options: values.map((value) => ({ value, name: value })),
})

describe("decodeConfigOptionsResponse — boolean & grouped options", () => {
  test("normalizes boolean currentValue and synthesizes Enabled/Disabled options when options is omitted", () => {
    const decoded = decodeConfigOptionsResponse({
      configOptions: [
        { id: "verbose", name: "Verbose", type: "boolean", currentValue: true },
        { id: "sandbox", name: "Sandbox", type: "boolean", currentValue: false },
      ],
    })
    expect(decoded).toEqual({
      kind: "options",
      configOptions: [
        {
          id: "verbose",
          name: "Verbose",
          type: "boolean",
          currentValue: "true",
          options: [
            { value: "true", name: "Enabled" },
            { value: "false", name: "Disabled" },
          ],
        },
        {
          id: "sandbox",
          name: "Sandbox",
          type: "boolean",
          currentValue: "false",
          options: [
            { value: "true", name: "Enabled" },
            { value: "false", name: "Disabled" },
          ],
        },
      ],
    })
  })

  test("rejects missing or non-boolean currentValue on boolean options", () => {
    expect(decodeConfigOptionsResponse({ configOptions: [{ id: "b", type: "boolean" }] }).kind).toBe("malformed")
    expect(decodeConfigOptionsResponse({ configOptions: [{ id: "b", type: "boolean", currentValue: 1 }] }).kind).toBe("malformed")
    expect(decodeConfigOptionsResponse({ configOptions: [{ id: "b", type: "boolean", currentValue: "yes" }] }).kind).toBe("malformed")
  })

  test("flattens grouped options using group or groupId in group order into ConfigOptionChoice[]", () => {
    const decoded = decodeConfigOptionsResponse({
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "m-pro",
          options: [
            {
              group: "fast",
              name: "Fast Models",
              options: [
                { value: "m-flash", name: "Flash", description: "Low latency" },
              ],
            },
            {
              groupId: "reasoning",
              name: "Reasoning Models",
              options: [
                { value: "m-pro", name: "Pro" },
                { value: "m-ultra", name: "Ultra" },
              ],
            },
          ],
        },
      ],
    })
    expect(decoded).toEqual({
      kind: "options",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "m-pro",
          options: [
            { value: "m-flash", name: "Flash", description: "Low latency" },
            { value: "m-pro", name: "Pro" },
            { value: "m-ultra", name: "Ultra" },
          ],
        },
      ],
    })
    if (decoded.kind !== "options") return
    const catalog = learnSessionCatalog({ configOptions: decoded.configOptions }, devinProfile)
    expect(catalog.model?.values).toEqual(["m-flash", "m-pro", "m-ultra"])
    expect(catalog.model?.currentValue).toBe("m-pro")
  })

  test("rejects malformed groups, nested groups, mixed entries, and same-group duplicate values while accepting empty groups and deduplicating cross-group values", () => {
    expect(decodeConfigOptionsResponse({
      configOptions: [{ id: "m", type: "select", currentValue: "a", options: [{ group: "g1", name: "G1" }] }],
    }).kind).toBe("malformed")

    expect(decodeConfigOptionsResponse({
      configOptions: [{ id: "m", type: "select", currentValue: "a", options: [{ groupId: "g1", name: "G1", options: "bad" }] }],
    }).kind).toBe("malformed")

    expect(decodeConfigOptionsResponse({
      configOptions: [{ id: "m", type: "select", currentValue: "a", options: [{ groupId: "g1", name: "G1", options: [] }] }],
    })).toEqual({
      kind: "options",
      configOptions: [{ id: "m", name: "m", type: "select", currentValue: "a", options: [] }],
    })

    expect(decodeConfigOptionsResponse({
      configOptions: [{ id: "m", type: "select", currentValue: "a", options: [{ groupId: "g1", options: [{ value: "a", name: "A" }] }] }],
    }).kind).toBe("malformed")

    expect(decodeConfigOptionsResponse({
      configOptions: [{ id: "m", type: "select", currentValue: "a", options: [{ value: "a", options: [] }] }],
    }).kind).toBe("malformed")

    expect(decodeConfigOptionsResponse({
      configOptions: [{
        id: "m",
        type: "select",
        currentValue: "a",
        options: [
          { group: "g1", name: "G1", options: [{ value: "a", name: "A" }] },
          { group: "g2", name: "G2", options: [{ value: "a", name: "A duplicate" }] },
        ],
      }],
    })).toEqual({
      kind: "options",
      configOptions: [{ id: "m", name: "m", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }] }],
    })

    expect(decodeConfigOptionsResponse({
      configOptions: [{
        id: "m",
        type: "select",
        currentValue: "a",
        options: [
          { group: "g1", name: "G1", options: [{ value: "a", name: "A" }, { value: "a", name: "A same-group dup" }] },
        ],
      }],
    }).kind).toBe("malformed")

    expect(decodeConfigOptionsResponse({
      configOptions: [{
        id: "m",
        type: "select",
        currentValue: "a",
        options: [
          { group: "g1", name: "G1", options: [{ value: "a", name: "A" }] },
          { groupId: "g1", name: "G1 dup", options: [{ value: "b", name: "B" }] },
        ],
      }],
    }).kind).toBe("malformed")

    expect(decodeConfigOptionsResponse({
      configOptions: [{
        id: "m",
        type: "select",
        currentValue: "a",
        options: [
          { value: "a", name: "A" },
          { group: "g1", name: "G1", options: [{ value: "b", name: "B" }] },
        ],
      }],
    }).kind).toBe("malformed")
  })
})

describe("executeConfirmedConfigWrite — confirmedApplied reconciliation", () => {
  test("updates confirmedApplied.thinking from relearned catalog after model write when desired.thinking is omitted", async () => {
    const initial = learnSessionCatalog({
      configOptions: [
        selectOption("mode", "bypass", ["normal", "bypass"], "mode"),
        selectOption("model", "devin-default", ["devin-default", "SWE-2"], "model"),
        selectOption("thought_level", "high", ["low", "medium", "high"], "thought_level"),
      ],
    }, devinProfile)

    const { engine, calls } = stubEngine([
      {
        configOptions: [
          selectOption("mode", "bypass", ["normal", "bypass"], "mode"),
          selectOption("model", "SWE-2", ["devin-default", "SWE-2"], "model"),
          selectOption("thought_level", "low", ["low", "high"], "thought_level"),
        ],
      },
    ])

    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s-reconcile-1",
      profile: devinProfile,
      catalog: initial,
      confirmedApplied: { mode: "bypass", model: "devin-default", thinking: "high" },
      desired: { model: "SWE-2" },
    })

    expect(calls.length).toBe(1)
    expect(result.kind).toBe("confirmed")
    if (result.kind !== "confirmed") return
    expect(result.confirmedApplied).toEqual({
      mode: "bypass",
      model: "SWE-2",
      thinking: "low",
    })
  })

  test("clears stale confirmedApplied.thinking when a model write relearns an effortless model", async () => {
    const initial = learnSessionCatalog({
      configOptions: [
        selectOption("model", "devin-default", ["devin-default", "effortless"], "model"),
        selectOption("thought_level", "high", ["low", "high"], "thought_level"),
      ],
    }, devinProfile)

    const { engine } = stubEngine([
      {
        configOptions: [
          selectOption("model", "effortless", ["devin-default", "effortless"], "model"),
        ],
      },
    ])

    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s-reconcile-2",
      profile: devinProfile,
      catalog: initial,
      confirmedApplied: { model: "devin-default", thinking: "high" },
      desired: { model: "effortless" },
    })

    expect(result.kind).toBe("confirmed")
    if (result.kind !== "confirmed") return
    expect(result.confirmedApplied).toEqual({ model: "effortless" })
    expect("thinking" in result.confirmedApplied).toBe(false)
  })

  test("reconciles confirmedApplied.thinking when post-model catalog.thinking.currentValue already equals target", async () => {
    const initial = learnSessionCatalog({
      configOptions: [
        selectOption("model", "devin-default", ["devin-default", "SWE-2"], "model"),
        selectOption("thought_level", "medium", ["low", "medium", "high"], "thought_level"),
      ],
    }, devinProfile)

    // Model write already transitions thought_level to "low" on the wire.
    const { engine, calls } = stubEngine([
      {
        configOptions: [
          selectOption("model", "SWE-2", ["devin-default", "SWE-2"], "model"),
          selectOption("thought_level", "low", ["low", "high"], "thought_level"),
        ],
      },
    ])

    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s-reconcile-3",
      profile: devinProfile,
      catalog: initial,
      confirmedApplied: { model: "devin-default", thinking: "medium" },
      desired: { model: "SWE-2", thinking: "low" },
    })

    expect(calls.length).toBe(1)
    expect(result.kind).toBe("confirmed")
    if (result.kind !== "confirmed") return
    expect(result.confirmedApplied).toEqual({ model: "SWE-2", thinking: "low" })
  })

  test("reconciles confirmedApplied for mode/model/thinking when wire catalog already matches desired without writes", async () => {
    const catalog = mergeConfigOptionsIntoCatalog(
      learnSessionCatalog({}, devinProfile),
      [
        selectOption("mode", "bypass", ["normal", "bypass"], "mode"),
        selectOption("model", "SWE-2", ["devin-default", "SWE-2"], "model"),
        selectOption("thought_level", "high", ["low", "high"], "thought_level"),
      ],
      devinProfile,
    )
    const { engine, calls } = stubEngine([])

    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s-reconcile-4",
      profile: devinProfile,
      catalog,
      catalogOrigin: "creation",
      desired: { mode: "bypass", model: "SWE-2", thinking: "high" },
    })

    expect(calls.length).toBe(0)
    expect(result.kind).toBe("confirmed")
    if (result.kind !== "confirmed") return
    expect(result.confirmedApplied).toEqual({
      mode: "bypass",
      model: "SWE-2",
      thinking: "high",
    })
  })

  test("preserves modeAcknowledged when subsequent model write returns configOptions without a mode facet", async () => {
    const initial = learnSessionCatalog({
      modes: { currentModeId: "normal", availableModes: [{ id: "normal" }, { id: "bypass" }] },
      configOptions: [
        selectOption("model", "devin-default", ["devin-default", "SWE-2"], "model"),
        selectOption("thought_level", "medium", ["low", "medium", "high"], "thought_level"),
      ],
    }, devinProfile)

    const { engine, calls } = stubEngine([
      {},
      {
        configOptions: [
          selectOption("model", "SWE-2", ["devin-default", "SWE-2"], "model"),
          selectOption("thought_level", "low", ["low", "high"], "thought_level"),
        ],
      },
    ])

    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s-reconcile-5",
      profile: devinProfile,
      catalog: initial,
      desired: { mode: "bypass", model: "SWE-2" },
      requireBypass: { bypassModeIds: ["bypass"] },
    })

    expect(calls.map((c) => c.method)).toEqual(["session/set_mode", "session/set_config_option"])
    expect(result.kind).toBe("confirmed")
    if (result.kind !== "confirmed") return
    expect(result.confirmedApplied).toEqual({
      mode: "bypass",
      model: "SWE-2",
      thinking: "low",
    })
  })

  test("updates stale catalog.mode on empty mode ack and fails closed if acked mode is non-bypass", async () => {
    const initial = learnSessionCatalog({
      modes: { currentModeId: "normal", availableModes: [{ id: "normal" }, { id: "bypass" }] },
    }, devinProfile)

    const { engine: okEngine } = stubEngine([{}])
    const ok = await executeConfirmedConfigWrite({
      engine: okEngine,
      sessionId: "s-mode-ack-ok",
      profile: devinProfile,
      catalog: initial,
      desired: { mode: "bypass" },
      requireBypass: { bypassModeIds: ["bypass"] },
    })
    expect(ok.kind).toBe("confirmed")
    if (ok.kind === "confirmed") {
      expect(ok.catalog.mode?.currentModeId).toBe("bypass")
      expect(ok.bypass).toEqual({ ok: true, modeId: "bypass", evidence: "acknowledged" })
    }

    const { engine: nonBypassEngine } = stubEngine([{}])
    const denied = await executeConfirmedConfigWrite({
      engine: nonBypassEngine,
      sessionId: "s-mode-ack-fail",
      profile: devinProfile,
      catalog: initial,
      desired: { mode: "normal" },
      requireBypass: { bypassModeIds: ["bypass"] },
    })
    expect(denied.kind).toBe("unconfirmed")
    if (denied.kind === "unconfirmed") {
      expect(denied.stage).toBe("bypass-confirmation")
    }
  })

  test("executes confirming effort write when requiresOriginConfirmation is true without modelWrite", async () => {
    const catalog = learnSessionCatalog({
      configOptions: [
        selectOption("model", "SWE-2", ["devin-default", "SWE-2"], "model"),
        selectOption("thought_level", "high", ["low", "high"], "thought_level"),
      ],
    }, devinProfile)
    const { engine, calls } = stubEngine([
      {
        configOptions: [
          selectOption("model", "SWE-2", ["devin-default", "SWE-2"], "model"),
          selectOption("thought_level", "high", ["low", "high"], "thought_level"),
        ],
      },
    ])

    const result = await executeConfirmedConfigWrite({
      engine,
      sessionId: "s-origin-confirm",
      profile: devinProfile,
      catalog,
      catalogOrigin: "unknown",
      confirmedApplied: {},
      desired: { thinking: "high" },
    })
    expect(result.kind).toBe("confirmed")
    expect(calls).toEqual([
      { method: "session/set_config_option", sessionId: "s-origin-confirm", configId: "thought_level", value: "high" },
    ])
  })

  test("accepts empty select options with non-empty currentValue in decodeConfigOptionsResponse", () => {
    const decoded = decodeConfigOptionsResponse({
      configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "x", options: [] }],
    })
    expect(decoded).toEqual({
      kind: "options",
      configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "x", options: [] }],
    })
  })
})

describe("Spawn env, stderr scrubbing, and provider settings reserved keys", () => {
  test("scrubs loader/interpreter/PATH injection keys and credentials in stderr", async () => {
    const explicit = bindExplicitSpawnEnv({}, {
      PATH: "/evil/bin",
      LD_PRELOAD: "/evil.so",
      DYLD_INSERT_LIBRARIES: "/evil.dylib",
      PYTHONINSPECT: "1",
      NODE_OPTIONS: "--require /evil.js",
      BUN_OPTIONS: "--preload /evil.js",
      BASH_ENV: "/evil.sh",
      CUSTOM_SAFE: "yes",
    })
    const bound = explicitSpawnEnvFor(explicit)
    expect(bound).toEqual({ CUSTOM_SAFE: "yes" })
    expect(scrubSpawnEnv({ ...explicit, ...(bound ?? {}) }, devinProfile.dialect)).toEqual({ CUSTOM_SAFE: "yes" })

    const scrubbed = scrubSpawnEnv(
      { LD_LIBRARY_PATH: "/evil", DYLD_FRAMEWORK_PATH: "/evil", PYTHONPATH: "/evil", SAFE: "1" },
      devinProfile.dialect,
    )
    expect(scrubbed).toEqual({ SAFE: "1" })

    // Explicitly configured secret env vars survive spawn composition:
    // scrubbing applies to the ambient base, never to operator-bound vars.
    const withExplicit = bindExplicitSpawnEnv({}, {
      OPENAI_API_KEY: "sk-test",
      CUSTOM_MCP_TOKEN: "tok",
      GITHUB_TOKEN: "ght",
      DATABASE_URL: "postgres://x",
    })
    const composed = composeSpawnEnv(
      { PATH: "/usr/bin", HOME: "/home/u", AMBIENT_SECRET_KEY: "ambient" },
      explicitSpawnEnvFor(withExplicit),
      devinProfile.dialect,
    )
    expect(composed["OPENAI_API_KEY"]).toBe("sk-test")
    expect(composed["CUSTOM_MCP_TOKEN"]).toBe("tok")
    expect(composed["GITHUB_TOKEN"]).toBe("ght")
    expect(composed["DATABASE_URL"]).toBe("postgres://x")
    expect(composed["PATH"]).toBe("/usr/bin")
    expect(composed["AMBIENT_SECRET_KEY"]).toBeUndefined()
    expect(stripLoaderEnv({ GLIBC_TUNABLES: "glibc.malloc.check=1", ZDOTDIR: "/evil", OK: "2" })).toEqual({ OK: "2" })

    const redacted = scrubStderrTail("Authorization: Bearer sk-abc1234567890xyz https://user:secretpass@host/path sk-ant-secret987654321")
    expect(redacted).not.toContain("sk-abc1234567890xyz")
    expect(redacted).not.toContain("secretpass")
    expect(redacted).not.toContain("sk-ant-secret987654321")

    const kv = new Map<string, unknown>()
    const store = createProviderSettingsStore({
      storage: {
        get: async (key) => kv.get(key),
        set: async (key, value) => { kv.set(key, value) },
      },
    })
    for (const bad of ["PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PYTHONHOME", "NODE_OPTIONS", "BUN_OPTIONS", "BASH_ENV"]) {
      await expect(store.setEnv({ kind: "global" }, { kind: "harness", harnessId: "devin" }, bad, "val", false)).rejects.toThrow(/reserved/i)
    }
  })
})
