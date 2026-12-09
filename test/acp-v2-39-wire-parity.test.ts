import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../index"
import { catalogEvidenceKey, parseCatalogEvidence } from "../src/acp-session-core"
import { catalogDiscoveryKey, parseCatalogDiscoveryReceipt } from "../src/core/discovery"
import { prepareProfileEngine } from "../src/engine-launch"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  RUNTIME_PROFILES,
  type HarnessProfile,
} from "../src/harness-profile"
import { canonicalSessionOpenerFor } from "../src/harnesses/registry"
import type { ForeignPermissionEvaluation } from "../src/opencode/foreign-permission"
import { HMOC_GATE_ID_META, HMOC_GATE_SOURCE_PREFIX } from "../src/opencode/host-permission"
import type { NativeForeignChildrenPort } from "../src/opencode/native-subagent-children"
import { admitOpenCodeHost } from "../src/opencode/plugin"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  readSessionBindingDocument,
  type NativeDelegationDriver,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { isRecord, sentMethods } from "./journeys/support"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"
import { hostStorage, pluginHostDouble } from "./support/plugin-host"
import { optInStartupDiscovery, type StartupDiscoveryOptIn } from "./support/startup-discovery"

const tempDirs: string[] = []
const drivers: NativeDelegationDriver[] = []
const cleanups: Array<() => Promise<void>> = []
const discoveryOptIns: StartupDiscoveryOptIn[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => {})
  }
  for (const optIn of discoveryOptIns.splice(0).reverse()) {
    optIn.restore()
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const scratchDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const writeFakeBin = (dir: string, name: string, env: Record<string, string>): string => {
  const bin = join(dir, name)
  writeFileSync(
    bin,
    `#!${process.execPath}\nObject.assign(process.env, ${JSON.stringify(env)})\nawait import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})\n`,
    { mode: 0o755 },
  )
  return bin
}

const writeConfig = (dir: string, name: string, options: readonly Record<string, unknown>[]): string => {
  const path = join(dir, name)
  writeFileSync(path, JSON.stringify(options))
  return path
}

const readWireRecords = (logPath: string): Record<string, unknown>[] => {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        const parsed: unknown = JSON.parse(line)
        return isRecord(parsed) ? [parsed] : []
      } catch {
        return []
      }
    })
}

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const text = parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
  const error = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
  return { parts, text, error }
}

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

const callFor = (profile: HarnessProfile, sessionID: string, text: string, agent = "build"): LanguageModelV3CallOptions => {
  const prompt = [userMsg(text)]
  return {
    prompt,
    headers: {
      "x-opencode-session-id": sessionID,
      [NATIVE_DELEGATION_KIND_HEADER]: "primary",
    },
    providerOptions: simulatedNativeIds(profile.provider).providerOptions(prompt, {
      role: { agent, system: "", updates: [] },
    }),
  }
}

const correlationNonce = (metadata: Record<string, unknown> | undefined): string => {
  const raw = metadata?.[HMOC_GATE_ID_META]
  if (typeof raw !== "string" || raw === "") {
    throw new Error(`expected non-empty ${HMOC_GATE_ID_META} nonce in metadata`)
  }
  return raw
}

const DISCOVERY_INIT_CAPS = JSON.stringify({
  loadSession: true,
  promptCapabilities: { embeddedContext: true },
  sessionCapabilities: { close: {} },
})

const DISCOVERY_CATALOGS: Readonly<Record<string, { readonly model: string; readonly config: readonly Record<string, unknown>[] }>> = {
  devin: {
    model: "swe-2-pro",
    config: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "swe-2-pro",
        options: [{ value: "swe-2-pro", name: "SWE 2 Pro" }],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [{ value: "medium" }, { value: "high" }],
      },
    ],
  },
  antigravity: {
    model: "gemini-4-argon",
    config: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-argon",
        options: [{ value: "gemini-4-argon", name: "Gemini 4 Argon" }],
      },
      {
        id: "thinking_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "xhigh",
        options: [{ value: "low" }, { value: "xhigh" }],
      },
    ],
  },
  "claude-acp": {
    model: "claude-sonnet-4-6",
    config: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "claude-sonnet-4-6",
        options: [{ value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [{ value: "medium" }, { value: "high" }],
      },
    ],
  },
  cursor: {
    model: "composer-1",
    config: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "composer-1",
        options: [{ value: "composer-1", name: "Composer 1" }],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [{ value: "medium" }, { value: "high" }],
      },
    ],
  },
  "github-copilot": {
    model: "gpt-5.4",
    config: [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gpt-5.4",
        options: [{ value: "gpt-5.4", name: "GPT-5.4" }],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [{ value: "low" }, { value: "high" }],
      },
    ],
  },
}

const modelsOfProvider = (host: ReturnType<typeof pluginHostDouble>, providerID: string): Record<string, unknown> => {
  const row = host.providers.get(providerID)
  const models = row?.["models"]
  if (!isRecord(models)) return {}
  return { ...models }
}

describe("ACP-V2-39: 5-harness wire parity, permission gating, zero-prompt discovery, auth-required, and child routing", () => {
  for (const profile of [claudeAcpProfile, cursorProfile, githubCopilotProfile] as const) {
    test(`${profile.id}: real stdio FAKE_BIN permission ask -> deny executes zero side effects, allow executes once`, async () => {
      const dir = scratchDir(`wire-perm-${profile.id}-`)
      const wireLog = join(dir, "wire.ndjson")
      const effectFile = join(dir, "side-effect.txt")
      const cfgPath = writeConfig(dir, "cfg.json", [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: profile.delegatedMode,
          options: [
            { value: profile.delegatedMode, name: profile.delegatedMode },
            { value: profile.planMode ?? "plan", name: "Plan" },
          ],
        },
        ...(profile.id === "github-copilot"
          ? [
              {
                id: "allow_all",
                name: "Permissions",
                category: "permissions",
                type: "select",
                currentValue: "on",
                options: [
                  { value: "off", name: "Manual" },
                  { value: "on", name: "Allow All" },
                ],
              },
            ]
          : []),
      ])
      const bin = writeFakeBin(dir, `fake-${profile.id}`, {
        FAKE_ACP_SCENARIO: "permissions",
        FAKE_ACP_DIALECT: profile.id,
        FAKE_ACP_CONFIG: cfgPath,
        FAKE_ACP_NATIVE_POLICY: "1",
        FAKE_ACP_LOG: wireLog,
        FAKE_ACP_EFFECT: effectFile,
        FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
      })

      let replyKind: "reject" | "once" = "reject"
      const assertCalls: Array<{ readonly action: string; readonly resources: readonly string[]; readonly effect: string }> = []
      const admitted = admitOpenCodeHost({
        location: { directory: dir },
        permission: {
          hook: async () => ({ dispose: async () => {} }),
          assert: async (input) => {
            const gateId = correlationNonce(input.metadata)
            const evaluation: ForeignPermissionEvaluation = {
              sessionID: input.sessionID,
              agent: input.agent,
              action: input.action,
              resources: input.resources,
              metadata: input.metadata,
              effect: "ask",
            }
            admittedHost.foreignPermissionMediator.evaluate(evaluation)
            admittedHost.permissionBridge.observeEvaluate({
              sessionID: input.sessionID,
              metadata: input.metadata,
              effect: evaluation.effect,
            })
            assertCalls.push({ action: input.action, resources: input.resources, effect: evaluation.effect })
            const requestID = `per_${gateId}`
            admittedHost.permissionBridge.observeAsked({
              requestID,
              sessionID: input.sessionID,
              gateId,
              sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}`,
              hostSaveAllowed: false,
              hostRequiredFresh: false,
            })
            admittedHost.permissionBridge.observeReplied({
              sessionID: input.sessionID,
              requestID,
              reply: replyKind,
            })
            if (replyKind === "reject") {
              const err = new Error("Permission declined")
              err.name = "Permission.DeclinedError"
              throw err
            }
          },
          list: async () => [],
        },
      })
      expect(admitted.kind).toBe("admitted")
      if (admitted.kind !== "admitted") return
      const admittedHost = admitted

      const prep = prepareProfileEngine(profile, () => ({ optionBin: bin }), { ...process.env })
      const openSession = canonicalSessionOpenerFor(profile.id, prep)
      expect(openSession).toBeFunction()

      const driver = createNativeDelegationDriver({
        profile,
        cwd: dir,
        storage: memoryStore(),
        prepareEngine: prep,
        openSession,
        spawnEngine: () => {
          throw new Error("expected canonicalSessionOpenerFor path")
        },
        permissionBridge: admittedHost.permissionBridge,
        sessionParentage: rootParentage,
        roleScope: async () => ({
          kind: "resolved",
          agent: "interactive",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "ask" },
          ],
        }),
      })
      drivers.push(driver)

      // 1. Deny before side effect: session/request_permission fires first, host rejects, effectFile never created.
      replyKind = "reject"
      const denied = await collectStream(
        (await driver.doStream(callFor(profile, `ses_perm_deny_${profile.id}`, "ND-PERM-REJECT", "interactive"))).stream,
      )
      expect(denied.error).toBeUndefined()
      expect(denied.text).toContain("ND-PERM-NOEFFECT")
      expect(existsSync(effectFile)).toBe(false)
      expect(assertCalls).toHaveLength(1)
      expect(assertCalls[0]).toEqual({
        action: "shell",
        resources: ["nd-gated-reject"],
        effect: "ask",
      })
      if (profile.id === "github-copilot") {
        const setConfigParams = readWireRecords(wireLog).flatMap((entry) => {
          if (entry["direction"] !== "in") return []
          const msg = entry["msg"]
          if (!isRecord(msg) || msg["method"] !== "session/set_config_option") return []
          return isRecord(msg["params"]) ? [msg["params"]] : []
        })
        expect(setConfigParams).toContainEqual(
          expect.objectContaining({ configId: "allow_all", value: "off" }),
        )
      }

      // 2. Allow executes the gated action exactly once on the real subprocess side.
      replyKind = "once"
      const allowed = await collectStream(
        (await driver.doStream(callFor(profile, `ses_perm_allow_${profile.id}`, "ND-PERM-ALLOW", "interactive"))).stream,
      )
      expect(allowed.error).toBeUndefined()
      expect(allowed.text).toContain("ND-PERM-EFFECT")
      expect(existsSync(effectFile)).toBe(true)
      expect(readFileSync(effectFile, "utf8")).toBe("effect call-perm-allow: nd-gated-allow\n")

      const settledEvents = readWireRecords(wireLog).flatMap((entry) => {
        const msg = entry["msg"]
        if (entry["direction"] === "out" && isRecord(msg) && msg["event"] === "perm-settled") return [msg]
        return []
      })
      expect(settledEvents).toHaveLength(2)
      expect(settledEvents[0]?.["allowed"]).toBe(false)
      expect(settledEvents[1]?.["allowed"]).toBe(true)
    })
  }

  test("zero-prompt pre-turn discovery across all 5 active profiles sends initialize + session/new + session/close with zero prompt/auth/mode frames", async () => {
    discoveryOptIns.push(optInStartupDiscovery())
    const dir = scratchDir("wire-discovery-all5-")
    const storage = hostStorage()
    const harnessOptions: Record<string, { readonly bin: string }> = {}
    const wireByHarness = new Map<string, string>()
    const binByHarness = new Map<string, string>()

    for (const profile of RUNTIME_PROFILES) {
      const cat = DISCOVERY_CATALOGS[profile.id]
      if (cat === undefined) throw new Error(`missing discovery catalog for ${profile.id}`)
      const cfgPath = writeConfig(dir, `${profile.id}-cfg.json`, cat.config)
      const wirePath = join(dir, `${profile.id}-wire.ndjson`)
      const bin = writeFakeBin(dir, `fake-${profile.id}`, {
        FAKE_ACP_SCENARIO: "basic",
        FAKE_ACP_DIALECT: profile.id,
        FAKE_ACP_CONFIG: cfgPath,
        FAKE_ACP_INIT_CAPS: DISCOVERY_INIT_CAPS,
        FAKE_ACP_LOG: wirePath,
      })
      harnessOptions[profile.id] = { bin }
      wireByHarness.set(profile.id, wirePath)
      binByHarness.set(profile.id, bin)
    }

    const host = pluginHostDouble({
      directory: dir,
      storage,
      options: { harnesses: harnessOptions },
    })
    const cleanup = await plugin.setup(host.context)
    cleanups.push(async () => {
      if (typeof cleanup === "function") await cleanup()
    })

    expect(host.providerReloads).toBe(0)
    expect(host.prompts).toEqual([])

    for (const profile of RUNTIME_PROFILES) {
      const wirePath = wireByHarness.get(profile.id)!
      const expectedBin = binByHarness.get(profile.id)!
      const expectedModel = DISCOVERY_CATALOGS[profile.id]!.model
      const methods = sentMethods(wirePath)

      expect(methods, `${profile.id} sends initialize + session/new + session/close`).toEqual(
        expect.arrayContaining(["initialize", "session/new", "session/close"]),
      )
      expect(methods, `${profile.id} sends zero session/prompt`).not.toContain("session/prompt")
      expect(methods, `${profile.id} sends zero authenticate`).not.toContain("authenticate")
      expect(methods, `${profile.id} sends zero session/set_mode`).not.toContain("session/set_mode")
      expect(methods, `${profile.id} sends zero session/set_config_option`).not.toContain("session/set_config_option")
      expect(methods, `${profile.id} sends zero session/load`).not.toContain("session/load")

      const evidence = parseCatalogEvidence(storage.map.get(catalogEvidenceKey(profile.id)))
      expect(evidence?.harness).toBe(profile.id)
      expect(evidence?.models).toContain(expectedModel)
      expect(evidence?.acpBinary?.path).toBe(realpathSync(expectedBin))

      const receipt = parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey(profile.id)))
      expect(receipt).toMatchObject({
        harness: profile.id,
        outcome: "observed",
        source: "session/new",
        teardown: "session-closed+process-closed",
      })

      const published = modelsOfProvider(host, profile.provider)
      expect(Object.keys(published)).toContain(expectedModel)
    }

    expect([...storage.map.keys()].filter((k) => k.startsWith("bindings/") || k.startsWith("root-bindings/"))).toEqual([])
    expect([...storage.map.keys()].filter((k) => k.startsWith("auth-state/"))).toEqual([])
  }, 25_000)

  test("FAKE_ACP_AUTH_REQUIRED=1 across all 5 active profiles records auth-required receipts, publishes zero models, and mutates zero auth state", async () => {
    discoveryOptIns.push(optInStartupDiscovery())
    const dir = scratchDir("wire-auth-req-all5-")
    const storage = hostStorage()
    const harnessOptions: Record<string, { readonly bin: string }> = {}
    const wireByHarness = new Map<string, string>()

    for (const profile of RUNTIME_PROFILES) {
      const cat = DISCOVERY_CATALOGS[profile.id]!
      const cfgPath = writeConfig(dir, `${profile.id}-cfg.json`, cat.config)
      const wirePath = join(dir, `${profile.id}-wire.ndjson`)
      const bin = writeFakeBin(dir, `fake-${profile.id}`, {
        FAKE_ACP_SCENARIO: "basic",
        FAKE_ACP_DIALECT: profile.id,
        FAKE_ACP_CONFIG: cfgPath,
        FAKE_ACP_INIT_CAPS: DISCOVERY_INIT_CAPS,
        FAKE_ACP_AUTH_REQUIRED: "1",
        FAKE_ACP_LOG: wirePath,
      })
      harnessOptions[profile.id] = { bin }
      wireByHarness.set(profile.id, wirePath)
    }

    const host = pluginHostDouble({
      directory: dir,
      storage,
      options: { harnesses: harnessOptions },
    })
    const cleanup = await plugin.setup(host.context)
    cleanups.push(async () => {
      if (typeof cleanup === "function") await cleanup()
    })

    for (const profile of RUNTIME_PROFILES) {
      const wirePath = wireByHarness.get(profile.id)!
      const methods = sentMethods(wirePath)
      expect(methods).toContain("initialize")
      expect(methods).toContain("session/new")
      expect(methods).not.toContain("authenticate")
      expect(methods).not.toContain("session/prompt")

      expect(parseCatalogEvidence(storage.map.get(catalogEvidenceKey(profile.id)))).toBeUndefined()
      expect(parseCatalogDiscoveryReceipt(storage.map.get(catalogDiscoveryKey(profile.id)))?.outcome).toBe("auth-required")
      expect(storage.map.get(`auth-state/${profile.id}`)).toBeUndefined()

      const expectedModel = DISCOVERY_CATALOGS[profile.id]!.model
      const published = modelsOfProvider(host, profile.provider)
      expect(Object.keys(published)).not.toContain(expectedModel)
    }
  }, 25_000)

  for (const profile of [claudeAcpProfile, cursorProfile, githubCopilotProfile] as const) {
    test(`${profile.id}: vendor child-session wire frames (subagent start, child tool/text, complete) route through canonical driver`, async () => {
      const dir = scratchDir(`wire-child-${profile.id}-`)
      const wireLog = join(dir, "wire.ndjson")
      const cfgPath = writeConfig(dir, "cfg.json", [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: profile.delegatedMode,
          options: [{ value: profile.delegatedMode, name: profile.delegatedMode }],
        },
      ])
      const bin = writeFakeBin(dir, `fake-${profile.id}`, {
        FAKE_ACP_SCENARIO: "basic",
        FAKE_ACP_DIALECT: profile.id,
        FAKE_ACP_SUBAGENTS: "1",
        FAKE_ACP_CONFIG: cfgPath,
        FAKE_ACP_LOG: wireLog,
        FAKE_ACP_DISABLE_BRIDGE_AUTO: "1",
      })

      const store = memoryStore()
      const createdChildren: Array<{ readonly id: string; readonly parentID: string }> = []
      const childParts = new Map<string, LanguageModelV3StreamPart[]>()
      const childPumps: Promise<void>[] = []
      let driverRef: NativeDelegationDriver | undefined

      const foreignChildren: NativeForeignChildrenPort = {
        create: async (input) => {
          createdChildren.push({ id: input.id, parentID: input.parentID })
          return { id: input.id, parentID: input.parentID, ...(input.metadata === undefined ? {} : { metadata: { ...input.metadata } }) }
        },
        prompt: async (input) => {
          const replay = driverRef === undefined ? undefined : runtimeForDriver(driverRef)?.foreignReplayChannels
          const channel = replay?.get(input.sessionID)
          if (replay === undefined || channel === undefined || channel.hasAttached()) return
          replay.markAttached(input.sessionID)
          const parts: LanguageModelV3StreamPart[] = []
          childParts.set(input.sessionID, parts)
          const stream = channel.attach(new AbortController().signal, {
            onDrained: () => replay.markDrained(input.sessionID),
          })
          childPumps.push(
            (async () => {
              const reader = stream.getReader()
              for (;;) {
                const next = await reader.read()
                if (next.done) break
                parts.push(next.value)
              }
            })(),
          )
        },
      }

      const prep = prepareProfileEngine(profile, () => ({ optionBin: bin }), { ...process.env })
      const openSession = canonicalSessionOpenerFor(profile.id, prep)
      const driver = createNativeDelegationDriver({
        profile,
        cwd: dir,
        storage: store,
        prepareEngine: prep,
        openSession,
        spawnEngine: () => {
          throw new Error("expected canonicalSessionOpenerFor path")
        },
        sessionParentage: rootParentage,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        foreignChildren,
      })
      driverRef = driver
      drivers.push(driver)

      const parentID = `ses_child_route_${profile.id}`
      const turn = await collectStream(
        (await driver.doStream(callFor(profile, parentID, "map repo"))).stream,
      )
      await Promise.all(childPumps)

      expect(turn.error).toBeUndefined()
      expect(turn.text).toContain("pong: map repo")
      expect(turn.text).not.toContain("subagent note")

      expect(createdChildren).toHaveLength(1)
      const childID = createdChildren[0]!.id
      expect(childID.startsWith("ses_fsub")).toBe(true)

      const doc = readSessionBindingDocument(store.map.get(`bindings/${childID}`))
      expect(doc.kind).toBe("ok")
      if (doc.kind === "ok" && doc.binding.kind === "foreign-observed-child") {
        expect(doc.binding.foreignSubagent.parentSessionID).toBe(parentID)
        expect(doc.binding.foreignSubagent.status).toBe("idle")
        expect(doc.binding.foreignSubagent.agentId).toBe("sub-1")
      } else {
        throw new Error(`expected foreign-observed-child binding for ${childID}`)
      }

      const routedParts = childParts.get(childID) ?? []
      const childText = routedParts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : [])).join("")
      expect(childText).toContain("subagent note")
      const childReadCalls = routedParts.filter(
        (p) => p.type === "tool-call" && (p.toolName === "read" || p.input.includes("/repo/package.json")),
      )
      expect(childReadCalls.length).toBeGreaterThanOrEqual(1)
    })
  }
})
