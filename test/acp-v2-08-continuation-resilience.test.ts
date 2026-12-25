import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { JSONObject, LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import plugin from "../index"
import { Acp, antigravityDialect, devinDialect, scrubSpawnEnv, type AcpEvents, type SessionUpdate } from "../src/acp"
import { readArtifactIdentity, realPathOf } from "../src/cross-os-platform"
import { prepareProfileEngine, spawnProfileEngine, type EngineFsTakeoverEvidence } from "../src/engine-launch"
import type { HarnessEngine } from "../src/engine-port"
import { antigravityProfile } from "../src/harness-antigravity"
import {
  claudeAcpProfile,
  cursorProfile,
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../src/harness-profile"
import { createV1CanonicalClient } from "../src/harnesses/v1-session"
import { registerHarnessDelegation } from "../src/delegation/native-registration"
import { canonicalSessionOpenerFor, createNativeDelegationDriver } from "../src/opencode/plugin"
import {
  BINDING_PREFIX,
  NATIVE_DELEGATION_KIND_HEADER,
  NATIVE_DELEGATION_MODEL_HEADER,
  ROOT_BINDING_PREFIX,
  readSessionBindingDocument,
  runSyncedCompaction,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { persistBinding } from "../src/opencode/runtime/binding-storage"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { sentMethods, sentParams } from "./journeys/support"
import { FAKE_BIN } from "./support/engine"
import { simulatedNativeIds } from "./support/native-inputs"
import type { BundleQualificationVerifier, RouteQualificationEnv } from "../src/core/qualification-receipt"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import { rootParentage, verifiedChildParentage } from "./support/parentage"
import { hostStorage, pluginHostDouble, setHostAppVersion } from "./support/plugin-host"
import { readCapturedEnv, restoreSavedEnv, setEnv, SPAWN_ENV_FIXTURE } from "./support/spawn-env"

const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  restoreSavedEnv()
})

const scratchDir = (prefix = "acp-v2-08-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const memoryStore = (): NativeDelegationStore & { readonly map: Map<string, unknown> } => {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async (key) => map.get(key),
    set: async (key, value) => { map.set(key, value) },
    remove: async (key) => { map.delete(key) },
  }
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

const partErrorText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts
    .flatMap((part) => (part.type === "error" ? [part.error instanceof Error ? part.error.message : String(part.error)] : []))
    .join("\n")

const partText = (parts: readonly LanguageModelV3StreamPart[]): string =>
  parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const writeFakeRunnerBin = (directory: string, name: string, fixedEnv: Readonly<Record<string, string>> = {}): string => {
  const bin = join(directory, name)
  const body = [
    `#!${process.execPath}`,
    `Object.assign(process.env, ${JSON.stringify(fixedEnv)})`,
    `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
    "",
  ].join("\n")
  writeFileSync(bin, body, { mode: 0o755 })
  return bin
}

const createProfileDriver = (opts: {
  readonly profile: HarnessProfile
  readonly cwd: string
  readonly storage: NativeDelegationStore
  readonly bin: string
  readonly env: Readonly<Record<string, string>>
  readonly parentage?: ReturnType<typeof verifiedChildParentage>
  readonly scope?: NativeRoleScope
  readonly permissionBridge?: NativePermissionBridge
  readonly fsTakeoverEvidence?: EngineFsTakeoverEvidence
  readonly qualificationVerifier?: BundleQualificationVerifier
  readonly qualificationEnv?: RouteQualificationEnv
  readonly assertPermission?: () => Promise<void>
}): NativeDelegationDriver => {
  const prepareEngine = prepareProfileEngine(opts.profile, opts.bin, { ...process.env, ...opts.env })
  const openSession = canonicalSessionOpenerFor(opts.profile.id, prepareEngine)
  const roleScope = opts.scope ?? {
    kind: "resolved",
    agent: opts.profile.internalAgent,
    rules: [{ action: "*", resource: "*", effect: "allow" }],
  }
  const driver = createNativeDelegationDriver({
    profile: opts.profile,
    cwd: opts.cwd,
    storage: opts.storage,
    prepareEngine,
    ...(openSession === undefined ? {} : { openSession }),
    spawnEngine: (input) => prepareEngine(input).spawn(),
    ...(opts.fsTakeoverEvidence === undefined ? {} : { fsTakeoverEvidence: opts.fsTakeoverEvidence }),
    ...(opts.qualificationVerifier === undefined ? {} : { qualificationVerifier: opts.qualificationVerifier }),
    ...(opts.qualificationEnv === undefined ? {} : { qualificationEnv: opts.qualificationEnv }),
    ...(opts.assertPermission === undefined ? {} : { assertPermission: opts.assertPermission }),
    ...(opts.permissionBridge === undefined ? {} : { permissionBridge: opts.permissionBridge }),
    roleScope: async () => roleScope,
    sessionParentage: opts.parentage ?? verifiedChildParentage("ses_parent_08"),
  })
  cleanups.push(() => driver.close())
  return driver
}

const primaryHeaders = (sessionID: string, modelHeader?: string, parentID?: string): Record<string, string> => ({
  "x-opencode-session-id": sessionID,
  ...(parentID === undefined ? {} : { "x-opencode-parent-session-id": parentID }),
  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
  ...(modelHeader === undefined ? {} : { [NATIVE_DELEGATION_MODEL_HEADER]: modelHeader }),
})

const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`)
    await Bun.sleep(10)
  }
}

describe("ACP-V2-08: Continuation resilience, cold-load reassertion, and v2.4.5 unblocking", () => {
  describe("1. Cold-load reassertion across 5-harness matrix & root actor wording", () => {
    const matrix = [
      {
        profile: devinProfile,
        defaultModel: "swe-2-high",
        frozenModel: "claude-opus-5-5-medium",
        effortOptionId: "thought_level",
        defaultEffort: "high",
        frozenEffort: "max",
        selectionHeader: "claude-opus-5-5-medium#max",
      },
      {
        profile: antigravityProfile,
        defaultModel: "gemini-3.8-flash",
        frozenModel: "gemini-4-carbon",
        effortOptionId: "thinking_level",
        defaultEffort: "medium",
        frozenEffort: "high",
        selectionHeader: "gemini-4-carbon#high",
      },
      {
        profile: claudeAcpProfile,
        defaultModel: "claude-sonnet-4-5",
        frozenModel: "claude-opus-4-5",
        effortOptionId: "effort",
        defaultEffort: "medium",
        frozenEffort: "high",
        selectionHeader: "claude-opus-4-5#high",
      },
      {
        profile: cursorProfile,
        defaultModel: "auto",
        frozenModel: "claude-4.5-sonnet",
        effortOptionId: undefined,
        defaultEffort: undefined,
        frozenEffort: undefined,
        selectionHeader: "claude-4.5-sonnet",
      },
      {
        profile: githubCopilotProfile,
        defaultModel: "gpt-5",
        frozenModel: "claude-sonnet-4.5",
        effortOptionId: "reasoning_effort",
        defaultEffort: "medium",
        frozenEffort: "high",
        selectionHeader: "claude-sonnet-4.5#high",
      },
    ] as const

    for (const entry of matrix) {
      test(`${entry.profile.id}: cold attach reasserts non-default frozen settings when subprocess reverts to CLI default`, async () => {
        const dir = scratchDir(`acp-v2-08-reassert-${entry.profile.id}-`)
        const bin = writeFakeRunnerBin(dir, `fake-${entry.profile.id}`)
        const configPath = join(dir, "catalog.json")
        const catalogOptions = [
          {
            id: "mode",
            name: "Session Mode",
            category: "mode",
            type: "select",
            currentValue: entry.profile.delegatedMode,
            options: [{ value: entry.profile.delegatedMode, name: entry.profile.delegatedMode }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: entry.defaultModel,
            options: [
              { value: entry.defaultModel, name: entry.defaultModel },
              { value: entry.frozenModel, name: entry.frozenModel },
            ],
          },
          ...(entry.effortOptionId === undefined
            ? []
            : [
                {
                  id: entry.effortOptionId,
                  name: "Thinking",
                  category: "thought_level",
                  type: "select",
                  currentValue: entry.defaultEffort,
                  options: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                    { value: "max", name: "Max" },
                  ],
                },
              ]),
        ]
        writeFileSync(configPath, JSON.stringify(catalogOptions))

        const store = memoryStore()
        const sessionID = `ses_reassert_${entry.profile.id}`
        const stamp = simulatedNativeIds(entry.profile.provider)
        const wire1 = join(dir, "wire-1.ndjson")
        const modelThinking =
          entry.effortOptionId === undefined
            ? undefined
            : JSON.stringify({
                [entry.frozenModel]: {
                  optionId: entry.effortOptionId,
                  currentValue: entry.defaultEffort,
                  options: [
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                    { value: "max", name: "Max" },
                  ],
                },
              })

        const baseEnv: Record<string, string> = {
          FAKE_ACP_DIALECT: entry.profile.id,
          FAKE_ACP_CONFIG: configPath,
          ...(modelThinking === undefined ? {} : { FAKE_ACP_MODEL_THINKING: modelThinking }),
        }

        const driver1 = createProfileDriver({
          profile: entry.profile,
          cwd: dir,
          storage: store,
          bin,
          env: { ...baseEnv, FAKE_ACP_LOG: wire1 },
          parentage: rootParentage,
        })
        const prompt1 = [userMsg("turn 1")]
        const res1 = await driver1.doStream(
          stamp.call(
            {
              prompt: prompt1,
              headers: primaryHeaders(sessionID, entry.selectionHeader),
            },
            { role: { agent: "build", system: "" } },
          ),
        )
        const parts1 = await collect(res1.stream)
        expect(partErrorText(parts1)).toBe("")
        await driver1.close()

        // Cold restart: fresh subprocess reports CLI default while still advertising frozen model/effort.
        const wire2 = join(dir, "wire-2.ndjson")
        const driver2 = createProfileDriver({
          profile: entry.profile,
          cwd: dir,
          storage: store,
          bin,
          env: { ...baseEnv, FAKE_ACP_LOG: wire2 },
          parentage: rootParentage,
        })
        const prompt2 = [
          userMsg("turn 1"),
          { role: "assistant" as const, content: [{ type: "text" as const, text: partText(parts1) }] },
          userMsg("turn 2"),
        ]
        const res2 = await driver2.doStream(
          stamp.call(
            {
              prompt: prompt2,
              headers: primaryHeaders(sessionID, entry.selectionHeader),
            },
            { role: { agent: "build", system: "" } },
          ),
        )
        const parts2 = await collect(res2.stream)
        expect(partErrorText(parts2)).toBe("")
        expect(partText(parts2)).toContain("turn 2")
        expect(sentMethods(wire2)).toContain("session/load")
        expect(sentMethods(wire2)).not.toContain("session/new")
        const setWrites = sentParams(wire2, "session/set_config_option")
        expect(setWrites).toContainEqual(expect.objectContaining({ configId: "model", value: entry.frozenModel }))
        if (entry.effortOptionId !== undefined && entry.frozenEffort !== undefined) {
          expect(setWrites).toContainEqual(
            expect.objectContaining({ configId: entry.effortOptionId, value: entry.frozenEffort }),
          )
        }
      })
    }

    test("root session uses 'root' actor wording (never 'child') on unadvertised refusal and rejected-reassert pause", async () => {
      const dir = scratchDir("acp-v2-08-root-actor-")
      const bin = writeFakeRunnerBin(dir, "fake-agy-root")
      const configPath = join(dir, "catalog.json")
      writeFileSync(
        configPath,
        JSON.stringify([
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-3.8-flash",
            options: [
              { value: "gemini-3.8-flash", name: "Flash" },
              { value: "gemini-4-carbon", name: "Carbon" },
            ],
          },
        ]),
      )

      const store = memoryStore()
      const rootSessionID = "ses_root_actor_08"
      const stamp = simulatedNativeIds(antigravityProfile.provider)
      const wire1 = join(dir, "wire-1.ndjson")
      const driver1 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin,
        env: {
          FAKE_ACP_DIALECT: "antigravity",
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_LOG: wire1,
        },
        parentage: rootParentage,
      })
      const p1 = [userMsg("initial root turn")]
      const r1 = await collect(
        (
          await driver1.doStream(
            stamp.call(
              { prompt: p1, headers: primaryHeaders(rootSessionID, "gemini-4-carbon") },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await driver1.close()

      // Case A: reassertion write rejected -> <native-resume> pause uses "root", never "child".
      const wireReject = join(dir, "wire-reject.ndjson")
      const driverReject = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin,
        env: {
          FAKE_ACP_DIALECT: "antigravity",
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_REJECT_CONFIG: "model",
          FAKE_ACP_LOG: wireReject,
        },
        parentage: rootParentage,
      })
      const p2 = [
        userMsg("initial root turn"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
        userMsg("turn 2 reject"),
      ]
      const r2 = await collect(
        (
          await driverReject.doStream(
            stamp.call(
              { prompt: p2, headers: primaryHeaders(rootSessionID, "gemini-4-carbon") },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      const pauseErr = partErrorText(r2)
      expect(pauseErr).toContain(`root ${rootSessionID}`)
      expect(pauseErr).toContain("this root session")
      expect(pauseErr).not.toContain(`child ${rootSessionID}`)
      expect(pauseErr).not.toContain("this child session")
      await driverReject.close()

      // Case B: frozen model dropped from advertised catalog -> refusal uses "root", never "child".
      writeFileSync(
        configPath,
        JSON.stringify([
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "default",
            options: [{ value: "default", name: "Default" }],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-3.8-flash",
            options: [{ value: "gemini-3.8-flash", name: "Flash" }],
          },
        ]),
      )
      const wireUnadv = join(dir, "wire-unadv.ndjson")
      const driverUnadv = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin,
        env: {
          FAKE_ACP_DIALECT: "antigravity",
          FAKE_ACP_CONFIG: configPath,
          FAKE_ACP_LOG: wireUnadv,
        },
        parentage: rootParentage,
      })
      const r3 = await collect(
        (
          await driverUnadv.doStream(
            stamp.call(
              { prompt: p2, headers: primaryHeaders(rootSessionID, "gemini-4-carbon") },
              { role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      const refuseErr = partErrorText(r3)
      expect(refuseErr).toContain(`root ${rootSessionID}`)
      expect(refuseErr).not.toContain(`child ${rootSessionID}`)
    })
  })

  describe("2. session/resume preference over session/load on cold attach", () => {
    const writeResumePeer = (
      scriptPath: string,
      opts: { readonly wireLog: string; readonly advertiseResumeIn: "session" | "sessionCapabilities" | "none" },
    ): void => {
      const caps =
        opts.advertiseResumeIn === "session"
          ? { loadSession: true, session: { resume: {} } }
          : opts.advertiseResumeIn === "sessionCapabilities"
            ? { loadSession: true, sessionCapabilities: { resume: {} } }
            : { loadSession: true }
      writeFileSync(
        scriptPath,
        [
          'import { appendFileSync } from "node:fs";',
          'import { createInterface } from "node:readline";',
          `const LOG = ${JSON.stringify(opts.wireLog)};`,
          `const CAPS = ${JSON.stringify(caps)};`,
          'const send = (obj) => { appendFileSync(LOG, JSON.stringify({ direction: "out", msg: obj }) + "\\n"); process.stdout.write(JSON.stringify(obj) + "\\n"); };',
          'const rl = createInterface({ input: process.stdin });',
          'let currentModel = "default-model";',
          'const configFor = (model) => [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }, { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: [{ value: "default-model", name: "Default" }, { value: "frozen-model", name: "Frozen" }] }];',
          'rl.on("line", (line) => {',
          '  if (!line.trim()) return;',
          '  const msg = JSON.parse(line);',
          '  appendFileSync(LOG, JSON.stringify({ direction: "in", msg }) + "\\n");',
          '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: CAPS } });',
          '  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "resume-sess-1", configOptions: configFor("default-model") } });',
          '  if (msg.method === "session/resume" || msg.method === "session/load") {',
          '    currentModel = "default-model";',
          '    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configFor(currentModel) } });',
          '  }',
          '  if (msg.method === "session/set_config_option") {',
          '    if (msg.params?.configId === "model") currentModel = msg.params.value;',
          '    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configFor(currentModel) } });',
          '  }',
          '  if (msg.method === "session/prompt") {',
          '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok:${currentModel}` } } } });',
          '    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
          '  }',
          '});',
        ].join("\n"),
      )
    }

    for (const capLocation of ["session", "sessionCapabilities"] as const) {
      test(`prefers session/resume over session/load when peer advertises agentCapabilities.${capLocation}.resume`, async () => {
        const dir = scratchDir(`acp-v2-08-resume-${capLocation}-`)
        const store = memoryStore()
        const sessionID = `ses_resume_pref_${capLocation}`
        const stamp = simulatedNativeIds(antigravityProfile.provider)
        const wire1 = join(dir, "wire-1.ndjson")
        const peer1 = join(dir, "peer-1.mjs")
        writeResumePeer(peer1, { wireLog: wire1, advertiseResumeIn: capLocation })

        const spawnPeer = (scriptPath: string, events: AcpEvents) =>
          Acp.spawn({
            argv: [process.execPath, scriptPath],
            cwd: dir,
            autoApprove: false,
            dialect: antigravityDialect,
            events,
          })

        const driver1 = createNativeDelegationDriver({
          profile: antigravityProfile,
          cwd: dir,
          storage: store,
          spawnEngine: (input) => spawnPeer(peer1, input.events),
          roleScope: async () => ({
            kind: "resolved",
            agent: antigravityProfile.internalAgent,
            rules: [{ action: "*", resource: "*", effect: "allow" }],
          }),
          sessionParentage: rootParentage,
        })
        cleanups.push(() => driver1.close())

        const p1 = [userMsg("turn 1")]
        const r1 = await collect(
          (
            await driver1.doStream(
              stamp.call(
                { prompt: p1, headers: primaryHeaders(sessionID, "frozen-model") },
                { role: { agent: "build", system: "" } },
              ),
            )
          ).stream,
        )
        expect(partErrorText(r1)).toBe("")
        expect(partText(r1)).toContain("ok:frozen-model")
        await driver1.close()

        // Cold restart: fresh peer process advertising session.resume / sessionCapabilities.resume.
        const wire2 = join(dir, "wire-2.ndjson")
        const peer2 = join(dir, "peer-2.mjs")
        writeResumePeer(peer2, { wireLog: wire2, advertiseResumeIn: capLocation })
        const driver2 = createNativeDelegationDriver({
          profile: antigravityProfile,
          cwd: dir,
          storage: store,
          spawnEngine: (input) => spawnPeer(peer2, input.events),
          roleScope: async () => ({
            kind: "resolved",
            agent: antigravityProfile.internalAgent,
            rules: [{ action: "*", resource: "*", effect: "allow" }],
          }),
          sessionParentage: rootParentage,
        })
        cleanups.push(() => driver2.close())

        const p2 = [
          userMsg("turn 1"),
          { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
          userMsg("turn 2"),
        ]
        const r2 = await collect(
          (
            await driver2.doStream(
              stamp.call(
                { prompt: p2, headers: primaryHeaders(sessionID, "frozen-model") },
                { role: { agent: "build", system: "" } },
              ),
            )
          ).stream,
        )
        expect(partErrorText(r2)).toBe("")
        expect(partText(r2)).toContain("ok:frozen-model")
        const methods = sentMethods(wire2)
        expect(methods).toContain("session/resume")
        expect(methods).not.toContain("session/load")
        expect(sentParams(wire2, "session/resume")).toEqual([
          expect.objectContaining({ sessionId: "resume-sess-1", cwd: dir }),
        ])
      })
    }

    test("negative control: peer advertising loadSession without resume still sends session/load", async () => {
      const dir = scratchDir("acp-v2-08-load-only-")
      const store = memoryStore()
      const sessionID = "ses_load_only"
      const stamp = simulatedNativeIds(antigravityProfile.provider)
      const wire1 = join(dir, "wire-1.ndjson")
      const peer1 = join(dir, "peer-1.mjs")
      writeResumePeer(peer1, { wireLog: wire1, advertiseResumeIn: "none" })

      const driver1 = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        spawnEngine: (input) =>
          Acp.spawn({
            argv: [process.execPath, peer1],
            cwd: dir,
            autoApprove: false,
            dialect: antigravityDialect,
            events: input.events,
          }),
        roleScope: async () => ({
          kind: "resolved",
          agent: antigravityProfile.internalAgent,
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver1.close())

      const p1 = [userMsg("turn 1")]
      await collect(
        (
          await driver1.doStream(
            stamp.call({ prompt: p1, headers: primaryHeaders(sessionID) }, { role: { agent: "build", system: "" } }),
          )
        ).stream,
      )
      await driver1.close()

      const wire2 = join(dir, "wire-2.ndjson")
      const peer2 = join(dir, "peer-2.mjs")
      writeResumePeer(peer2, { wireLog: wire2, advertiseResumeIn: "none" })
      const driver2 = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        spawnEngine: (input) =>
          Acp.spawn({
            argv: [process.execPath, peer2],
            cwd: dir,
            autoApprove: false,
            dialect: antigravityDialect,
            events: input.events,
          }),
        roleScope: async () => ({
          kind: "resolved",
          agent: antigravityProfile.internalAgent,
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver2.close())

      const p2 = [
        userMsg("turn 1"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: "ok:default-model" }] },
        userMsg("turn 2"),
      ]
      await collect(
        (
          await driver2.doStream(
            stamp.call({ prompt: p2, headers: primaryHeaders(sessionID) }, { role: { agent: "build", system: "" } }),
          )
        ).stream,
      )
      expect(sentMethods(wire2)).toContain("session/load")
      expect(sentMethods(wire2)).not.toContain("session/resume")
    })
  })

  describe("3. Concurrent root-bindings/* + compaction write serialization", () => {
    test("concurrent compaction and root-bindings/* mutation preserve both fields without clobbering", async () => {
      const baseStorage = hostStorage()
      const delayedStorage = {
        ...baseStorage,
        get: async (key: string) => {
          await Bun.sleep(15)
          return baseStorage.get(key)
        },
        set: async (key: string, value: unknown) => {
          await Bun.sleep(10)
          return baseStorage.set(key, value)
        },
      }
      const host = pluginHostDouble({ storage: delayedStorage })
      const sessionID = "ses_root_concurrent_write"
      Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
        id,
        permissions: [],
        model: { providerID: "devin", id: "swe-2-high" },
      }))

      let capturedEvents: { onUpdate?: (sid: string, update: SessionUpdate, meta: Record<string, unknown>) => void } | undefined
      const engineConfig = [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: devinProfile.delegatedMode,
          options: [{ value: devinProfile.delegatedMode, name: devinProfile.delegatedMode }],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "swe-2-high",
          options: [{ value: "swe-2-high", name: "SWE-2 High" }],
        },
      ] as const
      const engineModes = {
        currentModeId: devinProfile.delegatedMode,
        availableModes: [{ id: devinProfile.delegatedMode }],
      }
      const engine: HarnessEngine = {
        alive: true,
        newSession: async () => ({
          sessionId: "devin-root-serial-1",
          modes: engineModes,
          configOptions: [...engineConfig],
        }),
        loadSession: async () => ({
          modes: engineModes,
          configOptions: [...engineConfig],
        }),
        prompt: async () => ({ text: "ok", thoughts: "", stopReason: "end_turn" }),
        compact: async (sid) => {
          capturedEvents?.onUpdate?.(sid, { sessionUpdate: "compaction_update", status: "completed", summary: "compacted root" }, {})
          return { summary: "compacted root" }
        },
        cancel: async () => {},
        setMode: async () => ({ configOptions: [...engineConfig] }),
        setConfigOption: async () => ({ configOptions: [...engineConfig] }),
        close: async () => {},
      }

      const reg = await registerHarnessDelegation({
        ctx: host.context,
        pluginId: "test-root-serialization",
        profile: devinProfile,
        openSession: async (input) => {
          capturedEvents = {
            onUpdate: (sid, u, meta) => {
              input.events.onUpdate?.(sid, u, meta)
            },
          }
          const client = createV1CanonicalClient(engine, "devin")
          return {
            client,
            get alive() { return engine.alive },
            capabilities: {
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
              initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, compaction: true } },
            },
            close: client.close,
          }
        },
        spawnEngine: async () => { throw new Error("unused") },
      })
      cleanups.push(async () => {
        await reg.driver.close()
        for (const d of reg.disposables) await d.dispose()
      })

      const stamp = simulatedNativeIds("devin")
      const r1 = await collect(
        (
          await reg.language.doStream(
            stamp.call(
              {
                headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
                prompt: [userMsg("root boot")],
              },
              { ids: ["msg_root_1"], role: { agent: "build", system: "" } },
            ),
          )
        ).stream,
      )
      expect(partErrorText(r1)).toBe("")

      const rootKey = `${ROOT_BINDING_PREFIX}${sessionID}`
      const runtime = runtimeForDriver(reg.driver)
      if (runtime === undefined) throw new Error("expected runtime for driver")

      // Fire compaction and an independent RMW binding update concurrently against delayed storage.
      const [compactRes] = await Promise.all([
        runSyncedCompaction(reg.driver, { sessionID, pendingInputs: [] }),
        persistBinding(runtime, rootKey, (prev) => {
          if (prev.kind !== "ok") return undefined
          return {
            ...prev.binding,
            consumedInputs: [...(prev.binding.consumedInputs ?? []), "msg_concurrent_root_field"],
          }
        }),
      ])

      expect(compactRes.kind).toBe("synced")
      const finalRead = readSessionBindingDocument(baseStorage.map.get(rootKey))
      expect(finalRead.kind).toBe("ok")
      if (finalRead.kind === "ok") {
        expect(finalRead.binding.foreignAck).toEqual({ turn: 1, stopReason: "compacted" })
        expect(finalRead.binding.consumedInputs).toContain("msg_concurrent_root_field")
      }
    })
  })

  describe("4. Distinct per_nd* permission IDs across re-gate and repeated toolless asks", () => {
    test("emits strictly unique per_nd* gate IDs for repeated toolless asks across turns and same-turn re-gate", async () => {
      const dir = scratchDir("acp-v2-08-permid-")
      const store = memoryStore()
      const sessionID = "ses_perm_id_unique"
      const foreignSessionID = "agy-perm-unique-1"
      let capturedEvents: Parameters<HarnessEngine["newSession"]> extends unknown[] ? unknown : never
      let onPermissionRef: ((params: {
        readonly sessionId: string
        readonly requestId?: string
        readonly toolCall?: { readonly toolCallId?: string; readonly title?: string; readonly kind?: string }
        readonly options?: ReadonlyArray<{ readonly optionId?: string; readonly name?: string; readonly kind?: string }>
      }) => Promise<unknown>) | undefined
      let promptCalls = 0
      let releasePrompt: ((outcome: { readonly stopReason: string; readonly text: string; readonly thoughts: string }) => void) | undefined

      const askedIds: string[] = []
      const pendingBridgeResolvers: Array<(result: { readonly kind: "decided"; readonly id: string; readonly effect: "allow"; readonly reply: "once"; readonly source: "user" }) => void> = []
      const bridge: NativePermissionBridge = {
        ask: (input) => {
          askedIds.push(input.id)
          return new Promise((resolve) => {
            pendingBridgeResolvers.push(resolve)
          })
        },
      }

      const driver = createNativeDelegationDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        permissionBridge: bridge,
        roleScope: async () => ({
          kind: "resolved",
          agent: antigravityProfile.internalAgent,
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        sessionParentage: verifiedChildParentage("ses_parent_perm"),
        spawnEngine: async (input) => {
          capturedEvents = input.events
          onPermissionRef = input.events.onPermission
          void capturedEvents
          return {
            alive: true,
            newSession: async () => ({
              sessionId: foreignSessionID,
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
            }),
            loadSession: async () => ({
              modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
            }),
            prompt: () => {
              promptCalls += 1
              return new Promise((resolve) => { releasePrompt = resolve })
            },
            cancel: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          }
        },
      })
      cleanups.push(() => driver.close())

      const stamp = simulatedNativeIds(antigravityProfile.provider)
      const optsA = [{ optionId: "opt-a", name: "Allow A", kind: "allow_once" }]
      const optsB = [{ optionId: "opt-b", name: "Allow B", kind: "allow_once" }]

      // Turn 1: same-turn re-gate on one toolCallId (optsA -> optsB -> optsA)
      const p1 = [userMsg("turn 1")]
      const t1 = await driver.doStream(stamp.call({ prompt: p1, headers: primaryHeaders(sessionID, undefined, "ses_parent_perm") }))
      const d1 = collect(t1.stream)
      await waitFor(() => promptCalls === 1, "turn 1 prompt")
      if (onPermissionRef === undefined) throw new Error("missing onPermission")

      const regateCall = { toolCallId: "call-regate-1", title: "Read notes", kind: "read", rawInput: { Path: "notes.txt" } }
      const ask1 = onPermissionRef({ sessionId: foreignSessionID, requestId: "r1", toolCall: regateCall, options: optsA })
      await waitFor(() => askedIds.length === 1, "first gated ask (optsA)")

      // While ask1 is pending, send ask2 with different options under the same toolCallId (triggers re-gate!).
      const ask2 = onPermissionRef({ sessionId: foreignSessionID, requestId: "r2", toolCall: regateCall, options: optsB })
      pendingBridgeResolvers[0]!({ kind: "decided", id: askedIds[0]!, effect: "allow", reply: "once", source: "user" })
      await ask1
      await waitFor(() => askedIds.length === 2, "second re-gated ask (optsB)")
      pendingBridgeResolvers[1]!({ kind: "decided", id: askedIds[1]!, effect: "allow", reply: "once", source: "user" })
      await ask2

      // Ask with optsA again under call-regate-1 (settledAsks now holds optsB, so optsA re-gates!).
      const ask3 = onPermissionRef({ sessionId: foreignSessionID, requestId: "r3", toolCall: regateCall, options: optsA })
      await waitFor(() => askedIds.length === 3, "third re-gated ask re-using optsA")
      pendingBridgeResolvers[2]!({ kind: "decided", id: askedIds[2]!, effect: "allow", reply: "once", source: "user" })
      await ask3

      // Also ask toolless optsA on Turn 1.
      const ask4 = onPermissionRef({ sessionId: foreignSessionID, requestId: "r4", options: optsA })
      await waitFor(() => askedIds.length === 4, "turn 1 toolless ask (optsA)")
      pendingBridgeResolvers[3]!({ kind: "decided", id: askedIds[3]!, effect: "allow", reply: "once", source: "user" })
      await ask4

      releasePrompt?.({ stopReason: "end_turn", text: "t1 done", thoughts: "" })
      await d1

      // Turn 2: identical toolless ask (optsA) on next turn must ALSO mint a distinct per_nd* ID.
      const p2 = [
        userMsg("turn 1"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: "t1 done" }] },
        userMsg("turn 2"),
      ]
      const t2 = await driver.doStream(stamp.call({ prompt: p2, headers: primaryHeaders(sessionID, undefined, "ses_parent_perm") }))
      const d2 = collect(t2.stream)
      await waitFor(() => promptCalls === 2, "turn 2 prompt")

      const ask5 = onPermissionRef({ sessionId: foreignSessionID, requestId: "r5", options: optsA })
      await waitFor(() => askedIds.length === 5, "turn 2 toolless ask (optsA)")
      pendingBridgeResolvers[4]!({ kind: "decided", id: askedIds[4]!, effect: "allow", reply: "once", source: "user" })
      await ask5

      releasePrompt?.({ stopReason: "end_turn", text: "t2 done", thoughts: "" })
      await d2

      expect(askedIds).toHaveLength(5)
      for (const id of askedIds) expect(id).toMatch(/^per_nd[0-9a-f]{24}$/)
      expect(new Set(askedIds).size).toBe(5)
    })
  })

  describe("5. Pinned reconnect preserves Copilot language-server variantArgv and Antigravity --gemini-dir extraArgs", () => {
    const writeArgvLoggingWrapper = (directory: string, filename: string, argvLogPath: string): string => {
      const bin = join(directory, filename)
      const body = [
        `#!${process.execPath}`,
        `import { appendFileSync } from "node:fs"`,
        `appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)) + "\\n")`,
        `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
        "",
      ].join("\n")
      writeFileSync(bin, body, { mode: 0o755 })
      return bin
    }

    const readLoggedArgvs = (logPath: string): string[][] =>
      readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          const parsed: unknown = JSON.parse(line)
          return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []
        })

    test("pinned reconnect preserves Copilot language-server variantArgv across cold restart", async () => {
      const dir = scratchDir("acp-v2-08-copilot-variant-")
      const argvLog = join(dir, "npx-argv.ndjson")
      // Naming the executable `npx` activates packageRunnerArgv's language-server vs cli package distinction!
      const npxBin = writeArgvLoggingWrapper(dir, "npx", argvLog)
      const store = memoryStore()
      const sessionID = "ses_copilot_variant_pin"
      const stamp = simulatedNativeIds(githubCopilotProfile.provider)

      const makePrepared = (wireLog: string) =>
        prepareProfileEngine(
          githubCopilotProfile,
          () => ({ optionBin: npxBin, runtimeVariant: "language-server" }),
          { ...process.env, FAKE_ACP_DIALECT: "github-copilot", FAKE_ACP_VARIANT: "language-server", FAKE_ACP_LOG: wireLog },
        )

      const prep1 = makePrepared(join(dir, "wire-1.ndjson"))
      const driver1 = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd: dir,
        storage: store,
        prepareEngine: prep1,
        openSession: canonicalSessionOpenerFor("github-copilot", prep1),
        spawnEngine: (input) => prep1(input).spawn(),
        roleScope: async () => ({
          kind: "resolved",
          agent: githubCopilotProfile.internalAgent,
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver1.close())

      const p1 = [userMsg("copilot turn 1")]
      const r1 = await collect(
        (
          await driver1.doStream(
            stamp.call({ prompt: p1, headers: primaryHeaders(sessionID) }, { role: { agent: "build", system: "" } }),
          )
        ).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await driver1.close()

      const prep2 = makePrepared(join(dir, "wire-2.ndjson"))
      const driver2 = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd: dir,
        storage: store,
        prepareEngine: prep2,
        openSession: canonicalSessionOpenerFor("github-copilot", prep2),
        spawnEngine: (input) => prep2(input).spawn(),
        roleScope: async () => ({
          kind: "resolved",
          agent: githubCopilotProfile.internalAgent,
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        sessionParentage: rootParentage,
      })
      cleanups.push(() => driver2.close())

      const p2 = [
        userMsg("copilot turn 1"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
        userMsg("copilot turn 2"),
      ]
      const r2 = await collect(
        (
          await driver2.doStream(
            stamp.call({ prompt: p2, headers: primaryHeaders(sessionID) }, { role: { agent: "build", system: "" } }),
          )
        ).stream,
      )
      expect(partErrorText(r2)).toBe("")

      const argvs = readLoggedArgvs(argvLog)
      expect(argvs).toHaveLength(2)
      expect(argvs[0]?.some((arg) => arg.includes("@github/copilot-language-server@"))).toBe(true)
      expect(argvs[1]?.some((arg) => arg.includes("@github/copilot-language-server@"))).toBe(true)
    })

    test("legacy package-less LS pin cold-restarts as LS or refuses by name — never silently as CLI", async () => {
      const dir = scratchDir("acp-v2-08-copilot-legacy-pin-")
      const argvLog = join(dir, "npx-argv.ndjson")
      const npxBin = writeArgvLoggingWrapper(dir, "npx", argvLog)
      const store = memoryStore()
      const sessionID = "ses_copilot_legacy_pin"
      const stamp = simulatedNativeIds(githubCopilotProfile.provider)
      const roleScope = async () => ({
        kind: "resolved" as const,
        agent: githubCopilotProfile.internalAgent,
        rules: [{ action: "*", resource: "*", effect: "allow" as const }],
      })
      const makeDriver = (variant: "cli" | "language-server", wireLog: string) => {
        const prep = prepareProfileEngine(
          githubCopilotProfile,
          () => ({ optionBin: npxBin, runtimeVariant: variant }),
          { ...process.env, FAKE_ACP_DIALECT: "github-copilot", FAKE_ACP_VARIANT: variant, FAKE_ACP_LOG: wireLog },
        )
        return createNativeDelegationDriver({
          profile: githubCopilotProfile,
          cwd: dir,
          storage: store,
          prepareEngine: prep,
          openSession: canonicalSessionOpenerFor("github-copilot", prep),
          spawnEngine: (input) => prep(input).spawn(),
          roleScope,
          sessionParentage: rootParentage,
        })
      }

      const driver1 = makeDriver("language-server", join(dir, "wire-1.ndjson"))
      cleanups.push(() => driver1.close())
      const p1 = [userMsg("copilot legacy turn 1")]
      const r1 = await collect(
        (await driver1.doStream(stamp.call({ prompt: p1, headers: primaryHeaders(sessionID) }, { role: { agent: "build", system: "" } }))).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await driver1.close()

      // Strip package identity from the pin (pre-ACP-V2-33 legacy pin shape).
      const bindingKey = [...store.map.keys()].find((k) => k.includes(sessionID))
      expect(bindingKey).toBeDefined()
      if (bindingKey === undefined) throw new Error("expected persisted binding")
      const decoded = readSessionBindingDocument(await store.get(bindingKey))
      expect(decoded.kind).toBe("ok")
      if (decoded.kind !== "ok" || decoded.binding.kind !== "owned-trajectory") throw new Error("expected owned binding")
      const pin = decoded.binding.harnessPolicy
      expect(pin).toBeDefined()
      if (pin === undefined) throw new Error("expected harness pin")
      Reflect.deleteProperty(pin, "package")
      Reflect.set(decoded.binding, "harnessPolicy", pin)
      await store.set(bindingKey, decoded.binding)

      // Cold restart under CLI config must never relaunch CLI under the LS pin:
      // either the LS package is inferred from the pin version, or admission refuses by name.
      const driver2 = makeDriver("cli", join(dir, "wire-2.ndjson"))
      cleanups.push(() => driver2.close())
      const p2 = [
        userMsg("copilot legacy turn 1"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
        userMsg("copilot legacy turn 2"),
      ]
      const r2 = await collect(
        (await driver2.doStream(stamp.call({ prompt: p2, headers: primaryHeaders(sessionID) }, { role: { agent: "build", system: "" } }))).stream,
      )
      const argvs = readLoggedArgvs(argvLog)
      const secondArgv = argvs[1] ?? []
      expect(secondArgv.some((arg) => arg.includes("@github/copilot@"))).toBe(false)
      const inferredLs = secondArgv.some((arg) => arg.includes("@github/copilot-language-server@"))
      const refusedByName = partErrorText(r2).includes("without package identity")
      expect(inferredLs || refusedByName).toBe(true)
    })

    test("pinned reconnect via plugin.setup preserves Antigravity --gemini-dir and --app-data-dir extraArgs", async () => {
      const dir = scratchDir("acp-v2-08-agy-extraargs-")
      setEnv("HMOC_STEWARD_STARTUP_DISCOVERY", "0")
      const argvLog = join(dir, "agy-argv.ndjson")
      const agyBin = writeArgvLoggingWrapper(dir, "agy-fake", argvLog)
      const dummyDevin = writeFakeRunnerBin(dir, "fake-devin")
      const dummyClaude = writeFakeRunnerBin(dir, "fake-claude")
      const dummyCursor = writeFakeRunnerBin(dir, "fake-cursor")
      const dummyCopilot = writeFakeRunnerBin(dir, "fake-copilot")

      const storage = hostStorage()
      await storage.set("auth-state/antigravity", {
        v: 1,
        harness: "antigravity",
        state: "signed-in",
        recordedAt: "2026-12-01T00:00:00.000Z",
        authEpoch: 1,
        activeAccountId: "acct-pinned",
        accounts: [
          {
            accountId: "acct-pinned",
            label: "Pinned Account",
            recordedAt: "2026-12-01T00:00:00.000Z",
            accountDir: "acct-pinned",
          },
        ],
      })

      const bootPlugin = async () => {
        const host = pluginHostDouble({
          directory: dir,
          storage,
          options: {
            harnesses: {
              antigravity: { bin: agyBin },
              devin: { bin: dummyDevin },
              "claude-acp": { bin: dummyClaude },
              cursor: { bin: dummyCursor },
              "github-copilot": { bin: dummyCopilot },
            },
          },
        })
        setHostAppVersion(host.context, "2.4.5")
        const sessions = new Map<string, { readonly id: string; readonly model: { readonly providerID: string; readonly id: string } }>()
        const listings = new Map<string, Array<Record<string, unknown>>>()
        Reflect.set(host.context.session, "get", async ({ sessionID }: { readonly sessionID: string }) =>
          sessions.get(sessionID) ?? { id: sessionID },
        )
        Reflect.set(host.context.session, "context", async ({ sessionID }: { readonly sessionID: string }) =>
          listings.get(sessionID) ?? [],
        )
        const cleanup = await plugin.setup(host.context)
        if (typeof cleanup === "function") cleanups.push(async () => { await cleanup() })
        return { host, sessions, listings }
      }

      const sessionID = "ses_agy_extra_args_pin"
      const boot1 = await bootPlugin()
      boot1.sessions.set(sessionID, { id: sessionID, model: { providerID: "antigravity", id: "nd-delegate" } })
      boot1.listings.set(sessionID, [{ id: "msg_1", type: "user", text: "turn 1" }])
      const driver1 = boot1.host.languages.get("antigravity")
      if (driver1 === undefined) throw new Error("antigravity language driver missing")

      const options1: JSONObject = {}
      for (const hook of boot1.host.sessionHooks) {
        if (hook.name === "context" && isRecord(hook.options) && hook.options["providerID"] === "antigravity") {
          await hook.callback({
            sessionID,
            options: options1,
            messages: [{ id: "msg_1", role: "user", content: [{ type: "text", text: "turn 1" }] }],
            agent: "build",
            model: { providerID: "antigravity", id: "nd-delegate" },
            system: [],
          })
        }
      }
      const p1 = [userMsg("turn 1")]
      const r1 = await collect(
        (
          await driver1.doStream({
            prompt: p1,
            headers: primaryHeaders(sessionID),
            providerOptions: { antigravity: options1 },
          })
        ).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await cleanups.pop()?.()

      // Reboot plugin with same storage -> pinned reconnect on Turn 2.
      const boot2 = await bootPlugin()
      boot2.sessions.set(sessionID, { id: sessionID, model: { providerID: "antigravity", id: "nd-delegate" } })
      boot2.listings.set(sessionID, [
        { id: "msg_1", type: "user", text: "turn 1" },
        { id: "msg_2", type: "user", text: "turn 2" },
      ])
      const driver2 = boot2.host.languages.get("antigravity")
      if (driver2 === undefined) throw new Error("antigravity language driver missing on reboot")

      const options2: JSONObject = {}
      const msg2List = [
        { id: "msg_1", role: "user", content: [{ type: "text", text: "turn 1" }] },
        { id: "msg_2", role: "user", content: [{ type: "text", text: "turn 2" }] },
      ]
      for (const hook of boot2.host.sessionHooks) {
        if (hook.name === "context" && isRecord(hook.options) && hook.options["providerID"] === "antigravity") {
          await hook.callback({
            sessionID,
            options: options2,
            messages: msg2List,
            agent: "build",
            model: { providerID: "antigravity", id: "nd-delegate" },
            system: [],
          })
        }
      }
      const p2 = [userMsg("turn 1"), userMsg("turn 2")]
      const r2 = await collect(
        (
          await driver2.doStream({
            prompt: p2,
            headers: primaryHeaders(sessionID),
            providerOptions: { antigravity: options2 },
          })
        ).stream,
      )
      expect(partErrorText(r2)).toBe("")

      const argvs = readLoggedArgvs(argvLog)
      expect(argvs).toHaveLength(2)
      for (const argv of argvs) {
        expect(argv).toContain("--gemini-dir")
        const dirIdx = argv.indexOf("--gemini-dir")
        expect(argv[dirIdx + 1]).toContain("acct-pinned")
        expect(argv).toContain("--app-data-dir")
        expect(argv[argv.indexOf("--app-data-dir") + 1]).toBe("antigravity-acp")
      }
    })
  })

  describe("6. AGY_CLI_DISABLE_AUTO_UPDATE='true' injected and preserved", () => {
    test("scrubSpawnEnv preserves AGY_CLI_DISABLE_AUTO_UPDATE and Antigravity spawn injects it automatically", async () => {
      const preserved = scrubSpawnEnv({ PATH: process.env.PATH, AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, antigravityDialect)
      expect(preserved.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")

      const dir = scratchDir("acp-v2-08-agy-autoupdate-")
      setEnv("AGY_CLI_DISABLE_AUTO_UPDATE", undefined)

      const agyCapture = join(dir, "agy-env.ndjson")
      const agyView = {
        ...antigravityProfile,
        launch: {
          ...antigravityProfile.launch,
          argv: (bin: string) => [process.execPath, "--env-file=/dev/null", bin, `--capture=${agyCapture}`],
        },
      }
      const agyEngine = await spawnProfileEngine(agyView, SPAWN_ENV_FIXTURE, { PATH: process.env.PATH ?? "" })({
        cwd: dir,
        events: {},
      })
      cleanups.push(() => agyEngine.close())
      expect(readCapturedEnv(agyCapture).AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true")

      // Negative control: Devin launch does not inject AGY_CLI_DISABLE_AUTO_UPDATE when unset.
      const devinCapture = join(dir, "devin-env.ndjson")
      const devinView = {
        ...devinProfile,
        launch: {
          ...devinProfile.launch,
          argv: (bin: string) => [process.execPath, "--env-file=/dev/null", bin, `--capture=${devinCapture}`],
        },
      }
      const devinEngine = await spawnProfileEngine(devinView, SPAWN_ENV_FIXTURE, { PATH: process.env.PATH ?? "" })({
        cwd: dir,
        events: {},
      })
      cleanups.push(() => devinEngine.close())
      expect(readCapturedEnv(devinCapture).AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined()
    })
  })

  describe("7. Cold compaction rotation without pendingCompaction boilerplate (ADR-016A, BUG-9)", () => {
    test("cold host compaction writes zero pendingCompaction and rotates fresh with compacted summary on next cold admission", async () => {
      const dir = scratchDir("acp-v2-08-pending-compact-")
      const storage = hostStorage()
      const sessionID = "ses_pending_compact_1"
      const wire1 = join(dir, "wire-1.ndjson")
      const wire2 = join(dir, "wire-2.ndjson")
      const bin = writeFakeRunnerBin(dir, "fake-devin-compact")
      let hostListing: Array<Record<string, unknown>> = [
        { id: "msg_pc_1", type: "user", text: "turn 1 before cold compaction" },
      ]

      const setupHost = async (wireLog: string) => {
        const host = pluginHostDouble({ directory: dir, storage })
        Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
          id,
          permissions: [],
          model: { providerID: "devin", id: "swe-2-high" },
        }))
        Reflect.set(host.context.session, "context", async () => hostListing)
        const prep = prepareProfileEngine(devinProfile, bin, {
          ...process.env,
          FAKE_ACP_LOG: wireLog,
          FAKE_ACP_NATIVE_COMPACT: "1",
        })
        const reg = await registerHarnessDelegation({
          ctx: host.context,
          pluginId: "test-pending-compaction",
          profile: devinProfile,
          prepareEngine: prep,
          openSession: canonicalSessionOpenerFor("devin", prep),
          spawnEngine: (input) => prep(input).spawn(),
        })
        cleanups.push(async () => {
          await reg.driver.close()
          for (const d of reg.disposables) await d.dispose()
        })
        return { host, reg }
      }

      // 1. Boot & complete Turn 1 so a bound root trajectory exists.
      const boot1 = await setupHost(wire1)
      const stamp = simulatedNativeIds("devin")
      const r1 = await collect(
        (
          await boot1.reg.language.doStream(
            stamp.call(
              {
                headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
                prompt: [userMsg("turn 1 before cold compaction")],
              },
              { ids: ["msg_pc_1"] },
            ),
          )
        ).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await boot1.reg.driver.close()
      for (const d of boot1.reg.disposables) await d.dispose()

      // 2. Boot fresh cold host (subprocess unattached!) and fire host compaction hook.
      const boot2 = await setupHost(wire2)
      const compactionHook = boot2.host.sessionHooks.find(
        (hook) => hook.name === "compaction" && isRecord(hook.options) && hook.options["providerID"] === "devin",
      )
      if (compactionHook === undefined) throw new Error("missing compaction hook")

      const compactionEvent: {
        sessionID: string
        agent: string
        model: { providerID: string; id: string }
        kind: string
        system: unknown[]
        messages: unknown[]
        options: Record<string, unknown>
        tools: Record<string, unknown>
        result?: { summary?: string; metadata?: Record<string, unknown> }
      } = {
        sessionID,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high" },
        kind: "compaction",
        system: [],
        messages: [
          { info: { id: "msg_pc_1", role: "user" }, parts: [{ type: "text", text: "turn 1 before cold compaction" }] },
          { info: { id: "msg_pc_2", role: "assistant" }, parts: [{ type: "text", text: partText(r1) }] },
        ],
        options: {},
        tools: {},
        result: undefined,
      }
      await compactionHook.callback(compactionEvent)
      expect(typeof compactionEvent.result?.summary).toBe("string")
      expect((compactionEvent.result?.summary ?? "").length).toBeGreaterThan(0)

      // BUG-9: zero pendingCompaction written on binding.
      const bindingKey = `${ROOT_BINDING_PREFIX}${sessionID}`
      const storedAfterCompact = storage.map.get(bindingKey)
      expect(isRecord(storedAfterCompact) ? Reflect.get(storedAfterCompact, "pendingCompaction") : undefined).toBeUndefined()
      const priorRead = readSessionBindingDocument(storedAfterCompact)
      expect(priorRead.kind).toBe("ok")
      const priorForeignId = priorRead.kind === "ok" ? priorRead.binding.foreignSessionID : ""

      await boot2.reg.driver.close()
      for (const d of boot2.reg.disposables) await d.dispose()

      // 3. Next cold admission sees the completed host compaction barrier -> rotates fresh with summary seeded.
      const barrierId = "msg_cp_cold_1"
      hostListing = [
        { id: barrierId, type: "compaction", status: "completed", summary: "Host compacted summary for cold rotation" },
        { id: "msg_pc_3", type: "user", text: "turn 2 after cold compaction" },
      ]
      const wire3 = join(dir, "wire-3.ndjson")
      const boot3 = await setupHost(wire3)
      const ctxHook3 = boot3.host.sessionHooks.find(
        (hook) => hook.name === "context" && isRecord(hook.options) && hook.options["providerID"] === "devin",
      )
      const options3: JSONObject = {}
      await ctxHook3!.callback({
        sessionID,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high" },
        system: [],
        messages: [
          { id: barrierId, role: "assistant", content: [{ type: "text", text: "Host compacted summary for cold rotation" }] },
          { id: "msg_pc_3", role: "user", content: [{ type: "text", text: "turn 2 after cold compaction" }] },
        ],
        options: options3,
      })
      const r2 = await collect(
        (
          await boot3.reg.language.doStream({
            headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            prompt: [
              { role: "assistant" as const, content: [{ type: "text" as const, text: "Host compacted summary for cold rotation" }] },
              userMsg("turn 2 after cold compaction"),
            ],
            providerOptions: { devin: options3 },
          })
        ).stream,
      )
      expect(partErrorText(r2)).toBe("")
      expect(partText(r2)).toContain("turn 2 after cold compaction")

      const storedAfterTurn2 = storage.map.get(bindingKey)
      const nextRead = readSessionBindingDocument(storedAfterTurn2)
      expect(nextRead.kind).toBe("ok")
      if (nextRead.kind === "ok" && nextRead.binding.kind === "owned-trajectory") {
        expect(nextRead.binding.foreignSessionID).not.toBe(priorForeignId)
        expect(nextRead.binding.lastSyncedBarrierID).toBe(barrierId)
      }
      expect(sentMethods(wire3)).toContain("session/new")
      expect(JSON.stringify(sentParams(wire3, "session/prompt"))).toContain("Host compacted summary for cold rotation")
    })

    test("cold host compaction rotates fresh on child-session binding (bindings/*) with lastSyncedBarrierID", async () => {
      const dir = scratchDir("acp-v2-08-pending-compact-child-")
      const storage = hostStorage()
      const parentID = "ses_pc_parent"
      const sessionID = "ses_pending_compact_child_1"
      const wire1 = join(dir, "wire-1.ndjson")
      const wire2 = join(dir, "wire-2.ndjson")
      const bin = writeFakeRunnerBin(dir, "fake-devin-compact-child")
      let hostListing: Array<Record<string, unknown>> = [
        { id: "msg_pcc_1", type: "user", text: "child turn 1 before cold compaction" },
      ]

      const setupHost = async (wireLog: string) => {
        const host = pluginHostDouble({ directory: dir, storage })
        Reflect.set(host.context.session, "get", async ({ sessionID: id }: { readonly sessionID: string }) => ({
          id,
          parentID,
          permissions: [],
          model: { providerID: "devin", id: "swe-2-high" },
        }))
        Reflect.set(host.context.session, "context", async () => hostListing)
        const prep = prepareProfileEngine(devinProfile, bin, {
          ...process.env,
          FAKE_ACP_LOG: wireLog,
          FAKE_ACP_NATIVE_COMPACT: "1",
        })
        const reg = await registerHarnessDelegation({
          ctx: host.context,
          pluginId: "test-pending-compaction-child",
          profile: devinProfile,
          prepareEngine: prep,
          openSession: canonicalSessionOpenerFor("devin", prep),
          spawnEngine: (input) => prep(input).spawn(),
        })
        cleanups.push(async () => {
          await reg.driver.close()
          for (const d of reg.disposables) await d.dispose()
        })
        return { host, reg }
      }

      const boot1 = await setupHost(wire1)
      const stamp = simulatedNativeIds("devin")
      const r1 = await collect(
        (
          await boot1.reg.language.doStream(
            stamp.call(
              {
                headers: {
                  "x-opencode-session-id": sessionID,
                  "x-opencode-parent-session-id": parentID,
                  [NATIVE_DELEGATION_KIND_HEADER]: "primary",
                },
                prompt: [userMsg("child turn 1 before cold compaction")],
              },
              { ids: ["msg_pcc_1"] },
            ),
          )
        ).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await boot1.reg.driver.close()
      for (const d of boot1.reg.disposables) await d.dispose()

      const boot2 = await setupHost(wire2)
      const compactionHook = boot2.host.sessionHooks.find(
        (hook) => hook.name === "compaction" && isRecord(hook.options) && hook.options["providerID"] === "devin",
      )
      if (compactionHook === undefined) throw new Error("missing compaction hook")
      const compactionEvent: {
        sessionID: string
        agent: string
        model: { providerID: string; id: string }
        kind: string
        system: unknown[]
        messages: unknown[]
        options: Record<string, unknown>
        tools: Record<string, unknown>
        result?: { summary?: string; metadata?: Record<string, unknown> }
      } = {
        sessionID,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high" },
        kind: "compaction",
        system: [],
        messages: [
          { info: { id: "msg_pcc_1", role: "user" }, parts: [{ type: "text", text: "child turn 1 before cold compaction" }] },
          { info: { id: "msg_pcc_2", role: "assistant" }, parts: [{ type: "text", text: partText(r1) }] },
        ],
        options: {},
        tools: {},
        result: undefined,
      }
      await compactionHook.callback(compactionEvent)
      expect(typeof compactionEvent.result?.summary).toBe("string")

      const bindingKey = `${BINDING_PREFIX}${sessionID}`
      const storedAfterCompact = storage.map.get(bindingKey)
      expect(isRecord(storedAfterCompact) ? Reflect.get(storedAfterCompact, "pendingCompaction") : undefined).toBeUndefined()
      const priorRead = readSessionBindingDocument(storedAfterCompact)
      expect(priorRead.kind).toBe("ok")
      const priorForeignId = priorRead.kind === "ok" ? priorRead.binding.foreignSessionID : ""

      await boot2.reg.driver.close()
      for (const d of boot2.reg.disposables) await d.dispose()

      const barrierId = "msg_pcc_cp_1"
      hostListing = [
        { id: barrierId, type: "compaction", status: "completed", summary: "Child host compacted summary" },
        { id: "msg_pcc_3", type: "user", text: "child turn 2 after cold compaction" },
      ]
      const wire3 = join(dir, "wire-3.ndjson")
      const boot3 = await setupHost(wire3)
      const ctxHook3 = boot3.host.sessionHooks.find(
        (hook) => hook.name === "context" && isRecord(hook.options) && hook.options["providerID"] === "devin",
      )
      const options3: JSONObject = {}
      await ctxHook3!.callback({
        sessionID,
        agent: "build",
        model: { providerID: "devin", id: "swe-2-high" },
        system: [],
        messages: [
          { id: barrierId, role: "assistant", content: [{ type: "text", text: "Child host compacted summary" }] },
          { id: "msg_pcc_3", role: "user", content: [{ type: "text", text: "child turn 2 after cold compaction" }] },
        ],
        options: options3,
      })
      const r2 = await collect(
        (
          await boot3.reg.language.doStream({
            headers: {
              "x-opencode-session-id": sessionID,
              "x-opencode-parent-session-id": parentID,
              [NATIVE_DELEGATION_KIND_HEADER]: "primary",
            },
            prompt: [
              { role: "assistant" as const, content: [{ type: "text" as const, text: "Child host compacted summary" }] },
              userMsg("child turn 2 after cold compaction"),
            ],
            providerOptions: { devin: options3 },
          })
        ).stream,
      )
      expect(partErrorText(r2)).toBe("")
      expect(partText(r2)).toContain("child turn 2 after cold compaction")
      const nextRead = readSessionBindingDocument(storage.map.get(bindingKey))
      expect(nextRead.kind).toBe("ok")
      if (nextRead.kind === "ok" && nextRead.binding.kind === "owned-trajectory") {
        expect(nextRead.binding.foreignSessionID).not.toBe(priorForeignId)
        expect(nextRead.binding.lastSyncedBarrierID).toBe(barrierId)
      }
      expect(JSON.stringify(sentParams(wire3, "session/prompt"))).toContain("Child host compacted summary")
    })

    test("binding decoder ignores legacy pendingCompaction field cleanly on read (BUG-9)", () => {
      const base = {
        version: 1,
        harness: "devin",
        childSessionID: "ses_legacy_pc",
        foreignSessionID: "devin-legacy-pc",
        turn: 1,
        phase: "acknowledged",
        digest: "a".repeat(64),
        foreignAck: { turn: 1, stopReason: "end_turn" },
      }
      expect(readSessionBindingDocument({ ...base, pendingCompaction: { summary: "", recordedAt: "2026-12-05T00:00:00.000Z" } }).kind).toBe("ok")
      expect(readSessionBindingDocument({ ...base, pendingCompaction: "invalid" }).kind).toBe("ok")
    })
  })

  describe("8. ADR-D governed same-path minor/patch binary upgrade re-qualification", () => {
    const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex")

    const writeUpgradeableBin = (path: string, versionTag: string, salt = ""): string => {
      const body = [
        `#!${process.execPath}`,
        `// binary-tag: ${versionTag}`,
        `// binary-salt: ${salt}`,
        // The staged peer answers the handshake with the version this artifact
        // claims, so the post-handshake check verifies what the on-disk bytes
        // actually serve instead of an unrelated fixture version.
        `const stamp = ${JSON.stringify(versionTag)}`,
        `const write = process.stdout.write.bind(process.stdout)`,
        `process.stdout.write = (chunk, ...rest) => {`,
        `  const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")`,
        `  const stamped = text.includes('"agentInfo"') ? text.replace(/"version":\\s*"[^"]*"/, '"version":"' + stamp + '"') : text`,
        `  return write(stamped, ...rest)`,
        `}`,
        `await import(${JSON.stringify(pathToFileURL(FAKE_BIN).href)})`,
        "",
      ].join("\n")
      writeFileSync(path, body, { mode: 0o755 })
      chmodSync(path, 0o755)
      return sha256File(path)
    }

    test("same-path minor/patch upgrade re-qualifies with upgradedFrom provenance when route capabilities pass", async () => {
      const dir = scratchDir("acp-v2-08-upgrade-ok-")
      const bin = join(dir, "agy-bin")
      const hashV1 = writeUpgradeableBin(bin, "1.5.24")
      const store = memoryStore()
      const sessionID = "ses_upgrade_ok"
      const stamp = simulatedNativeIds(antigravityProfile.provider)

      const driver1 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin,
        env: { FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_LOG: join(dir, "wire-1.ndjson") },
        parentage: verifiedChildParentage("ses_parent_upg"),
      })
      const p1 = [userMsg("turn 1 pre-upgrade")]
      const r1 = await collect(
        (await driver1.doStream(stamp.call({ prompt: p1, headers: primaryHeaders(sessionID, undefined, "ses_parent_upg") }))).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await driver1.close()

      const bindingKey = `${BINDING_PREFIX}${sessionID}`
      const read1 = readSessionBindingDocument(store.map.get(bindingKey))
      expect(read1.kind).toBe("ok")
      if (read1.kind === "ok" && read1.binding.kind === "owned-trajectory") {
        expect(read1.binding.harnessPolicy?.acpBinary.sha256).toBe(hashV1)
      }

      // Same-path minor/patch upgrade on disk (realpath stays identical, sha256 changes).
      const hashV2 = writeUpgradeableBin(bin, "1.5.25")
      expect(hashV2).not.toBe(hashV1)

      const wire2 = join(dir, "wire-2.ndjson")
      const driver2 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin,
        env: { FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_LOG: wire2 },
        parentage: verifiedChildParentage("ses_parent_upg"),
      })
      const p2 = [
        userMsg("turn 1 pre-upgrade"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
        userMsg("turn 2 post-upgrade"),
      ]
      const r2 = await collect(
        (await driver2.doStream(stamp.call({ prompt: p2, headers: primaryHeaders(sessionID, undefined, "ses_parent_upg") }))).stream,
      )
      expect(partErrorText(r2)).toBe("")
      expect(partText(r2)).toContain("turn 2 post-upgrade")
      expect(sentMethods(wire2)).toContain("session/prompt")

      const raw2 = store.map.get(bindingKey)
      expect(readSessionBindingDocument(raw2).kind).toBe("ok")
      const policy2 = isRecord(raw2) ? Reflect.get(raw2, "harnessPolicy") : undefined
      expect(isRecord(policy2)).toBe(true)
      if (isRecord(policy2)) {
        const binRec = policy2["acpBinary"]
        expect(isRecord(binRec) ? binRec["sha256"] : undefined).toBe(hashV2)
        const upgradedFrom = policy2["upgradedFrom"]
        expect(isRecord(upgradedFrom)).toBe(true)
        if (isRecord(upgradedFrom)) {
          expect(upgradedFrom["sha256"]).toBe(hashV1)
          expect(typeof upgradedFrom["upgradedAt"]).toBe("string")
        }
      }
    })

    test("refuses a post-handshake major bump and a same-version byte mutation after the pre-spawn deferral", async () => {
      const probe = async (label: string, nextTag: string, nextSalt: string): Promise<{
        readonly errorText: string
        readonly pinnedVersion: string | undefined
        readonly pinnedSha: string | undefined
        readonly mutationSha: string
        readonly upgradedFrom: unknown
        readonly methods: readonly string[]
      }> => {
        const dir = scratchDir(`acp-v2-08-upgrade-refuse-${label}-`)
        const bin = join(dir, "agy-bin")
        const hashV1 = writeUpgradeableBin(bin, "1.5.24")
        const store = memoryStore()
        const sessionID = `ses_upgrade_refuse_${label}`
        const parentID = `ses_parent_refuse_${label}`
        const stamp = simulatedNativeIds(antigravityProfile.provider)

        const driver1 = createProfileDriver({
          profile: antigravityProfile,
          cwd: dir,
          storage: store,
          bin,
          env: { FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_LOG: join(dir, "wire-1.ndjson") },
          parentage: verifiedChildParentage(parentID),
        })
        const r1 = await collect(
          (await driver1.doStream(stamp.call({ prompt: [userMsg("turn 1 sealed")], headers: primaryHeaders(sessionID, undefined, parentID) }))).stream,
        )
        expect(partErrorText(r1)).toBe("")
        await driver1.close()

        const bindingKey = `${BINDING_PREFIX}${sessionID}`
        const read1 = readSessionBindingDocument(store.map.get(bindingKey))
        expect(read1.kind).toBe("ok")
        if (read1.kind === "ok" && read1.binding.kind === "owned-trajectory") {
          expect(read1.binding.harnessPolicy?.version).toBe("1.5.24")
          expect(read1.binding.harnessPolicy?.acpBinary.sha256).toBe(hashV1)
        }

        const hashV2 = writeUpgradeableBin(bin, nextTag, nextSalt)
        expect(hashV2).not.toBe(hashV1)
        const wire2 = join(dir, "wire-2.ndjson")
        const driver2 = createProfileDriver({
          profile: antigravityProfile,
          cwd: dir,
          storage: store,
          bin,
          env: { FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_LOG: wire2 },
          parentage: verifiedChildParentage(parentID),
        })
        const r2 = await collect(
          (
            await driver2.doStream(
              stamp.call({
                prompt: [
                  userMsg("turn 1 sealed"),
                  { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
                  userMsg("turn 2 refused"),
                ],
                headers: primaryHeaders(sessionID, undefined, parentID),
              }),
            )
          ).stream,
        )
        const rawAfter = store.map.get(bindingKey)
        const policy = isRecord(rawAfter) ? Reflect.get(rawAfter, "harnessPolicy") : undefined
        const pinnedBinary = isRecord(policy) ? policy["acpBinary"] : undefined
        return {
          errorText: partErrorText(r2),
          pinnedVersion: isRecord(policy) && typeof policy["version"] === "string" ? policy["version"] : undefined,
          pinnedSha: isRecord(pinnedBinary) && typeof pinnedBinary["sha256"] === "string" ? pinnedBinary["sha256"] : undefined,
          mutationSha: hashV2,
          upgradedFrom: isRecord(policy) ? policy["upgradedFrom"] : undefined,
          methods: existsSync(wire2) ? sentMethods(wire2) : [],
        }
      }

      const major = await probe("major", "2.0.0", "")
      expect(major.errorText).toContain("major-version bump")
      expect(major.pinnedVersion).toBe("1.5.24")
      expect(major.pinnedSha).not.toBe(major.mutationSha)
      expect(major.upgradedFrom).toBeUndefined()
      // The pre-spawn deferral only spawns: the sealed pin refuses after the handshake.
      expect(major.methods).toContain("initialize")
      expect(major.methods).not.toContain("session/load")
      expect(major.methods).not.toContain("session/prompt")

      const mutated = await probe("mutated", "1.5.24", "rewritten")
      expect(mutated.errorText).toContain("refusing unverified same-version change")
      expect(mutated.pinnedSha).not.toBe(mutated.mutationSha)
      expect(mutated.upgradedFrom).toBeUndefined()
      expect(mutated.methods).not.toContain("session/load")
      expect(mutated.methods).not.toContain("session/prompt")
    })

    test("refuses untrusted executable path change even when new path passes capabilities", async () => {
      const dir = scratchDir("acp-v2-08-upgrade-path-swap-")
      const targetA = join(dir, "agy-target-a")
      const targetB = join(dir, "agy-target-b")
      const agyLink = join(dir, "agy")
      const hashA = writeUpgradeableBin(targetA, "1.5.24")
      writeUpgradeableBin(targetB, "1.5.25")
      symlinkSync(targetA, agyLink)
      const store = memoryStore()
      const sessionID = "ses_upgrade_path_swap"
      const stamp = simulatedNativeIds(antigravityProfile.provider)

      const driver1 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin: agyLink,
        env: { FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_LOG: join(dir, "wire-1.ndjson") },
        parentage: verifiedChildParentage("ses_parent_swap"),
      })
      const p1 = [userMsg("turn 1 on target A")]
      const r1 = await collect(
        (await driver1.doStream(stamp.call({ prompt: p1, headers: primaryHeaders(sessionID, undefined, "ses_parent_swap") }))).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await driver1.close()

      // Repoint the configured wrapper symlink to a different executable realpath -> ADR-D realpath swap MUST refuse!
      unlinkSync(agyLink)
      symlinkSync(targetB, agyLink)

      const wire2 = join(dir, "wire-2.ndjson")
      const driver2 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin: agyLink,
        env: { FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_LOG: wire2 },
        parentage: verifiedChildParentage("ses_parent_swap"),
      })
      const p2 = [
        userMsg("turn 1 on target A"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
        userMsg("turn 2 on untrusted target B"),
      ]
      const r2 = await collect(
        (await driver2.doStream(stamp.call({ prompt: p2, headers: primaryHeaders(sessionID, undefined, "ses_parent_swap") }))).stream,
      )
      expect(partErrorText(r2)).not.toBe("")
      const wire2Methods = existsSync(wire2) ? sentMethods(wire2) : []
      expect(wire2Methods).not.toContain("session/load")
      expect(wire2Methods).not.toContain("session/prompt")

      const read2 = readSessionBindingDocument(store.map.get(`${BINDING_PREFIX}${sessionID}`))
      expect(read2.kind).toBe("ok")
      if (read2.kind === "ok" && read2.binding.kind === "owned-trajectory") {
        expect(read2.binding.harnessPolicy?.acpBinary.sha256).toBe(hashA)
        expect(read2.binding.harnessPolicy?.acpBinary.realpath).toBe(realPathOf(targetA))
      }
    })

    test("refuses same-path binary upgrade on capability regression (restricted route loses fs takeover evidence)", async () => {
      const dir = scratchDir("acp-v2-08-upgrade-cap-regress-")
      const bin = join(dir, "agy-cap-bin")
      const hashV1 = writeUpgradeableBin(bin, "1.5.24")
      const canonicalBin = realPathOf(bin)
      const store = memoryStore()
      const sessionID = "ses_upgrade_cap_regress"
      const stamp = simulatedNativeIds(antigravityProfile.provider)

      const restrictedScope: NativeRoleScope = {
        kind: "resolved",
        agent: "restricted-reader",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: "*", effect: "deny" },
        ],
      }
      const preparedV1 = prepareProfileEngine(antigravityProfile, bin, { PATH: process.env.PATH ?? "" })({
        cwd: dir,
        events: {},
      })
      const trustedV1 = buildSyntheticTrustedQualification({
        harnessId: antigravityProfile.id,
        dialectId: antigravityProfile.dialect.id,
        version: "1.5.24",
        executableSha256: preparedV1.acpBinaryProvenance.identity!.sha256,
        resolvedBin: preparedV1.acpBinaryProvenance.identity!.realpath,
        argv: preparedV1.preparedArgv ?? [preparedV1.acpBinaryProvenance.identity!.realpath],
        cwd: dir,
        effectiveMode: antigravityProfile.delegatedMode,
        rules: restrictedScope.kind === "resolved" ? restrictedScope.rules : [],
        actions: [["read", "deny"], ["edit", "deny"]],
      })

      const driver1 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin,
        env: {
          FAKE_ACP_DIALECT: "antigravity",
          FAKE_ACP_INITIAL_MODE: antigravityProfile.delegatedMode,
          FAKE_ACP_LOG: join(dir, "wire-1.ndjson"),
        },
        scope: restrictedScope,
        qualificationVerifier: trustedV1.verifier,
        qualificationEnv: trustedV1.qualificationEnv,
        assertPermission: async () => {},
        parentage: verifiedChildParentage("ses_parent_cap"),
      })
      const p1 = [userMsg("turn 1 restricted")]
      const r1 = await collect(
        (await driver1.doStream(stamp.call({ prompt: p1, headers: primaryHeaders(sessionID, undefined, "ses_parent_cap") }))).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await driver1.close()

      // Seed harnessPolicy pin onto binding (as restricted route may not set harnessOwnedPolicy=true) or verify coverage regression.
      const bindingKey = `${BINDING_PREFIX}${sessionID}`
      const rawBefore = store.map.get(bindingKey)
      if (!isRecord(rawBefore)) throw new Error("expected persisted binding")
      if (Reflect.get(rawBefore, "harnessPolicy") === undefined) {
        store.map.set(bindingKey, {
          ...rawBefore,
          harnessPolicy: { harness: "antigravity", acpBinary: readArtifactIdentity(canonicalBin) },
        })
      }

      // Upgrade binary at same path, while fsTakeoverEvidence stays pinned to stale V1 hash -> capability regression!
      const hashV2 = writeUpgradeableBin(bin, "1.5.25")
      expect(hashV2).not.toBe(hashV1)

      const wire2 = join(dir, "wire-2.ndjson")
      const driver2 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: store,
        bin,
        env: {
          FAKE_ACP_DIALECT: "antigravity",
          FAKE_ACP_INITIAL_MODE: antigravityProfile.delegatedMode,
          FAKE_ACP_LOG: wire2,
        },
        scope: restrictedScope,
        qualificationVerifier: trustedV1.verifier,
        qualificationEnv: trustedV1.qualificationEnv,
        assertPermission: async () => {},
        parentage: verifiedChildParentage("ses_parent_cap"),
      })
      const p2 = [
        userMsg("turn 1 restricted"),
        { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
        userMsg("turn 2 capability regressed"),
      ]
      const r2 = await collect(
        (await driver2.doStream(stamp.call({ prompt: p2, headers: primaryHeaders(sessionID, undefined, "ses_parent_cap") }))).stream,
      )
      expect(partErrorText(r2)).not.toBe("")
      const capWire2Methods = existsSync(wire2) ? sentMethods(wire2) : []
      expect(capWire2Methods).not.toContain("session/load")
      expect(capWire2Methods).not.toContain("session/prompt")

      const rawAfter = store.map.get(bindingKey)
      const policyAfter = isRecord(rawAfter) ? Reflect.get(rawAfter, "harnessPolicy") : undefined
      if (isRecord(policyAfter) && isRecord(policyAfter["acpBinary"])) {
        expect(policyAfter["acpBinary"]["sha256"]).toBe(hashV1)
        expect(policyAfter["upgradedFrom"]).toBeUndefined()
      }
    })

    test("refuses unrestricted same-path upgrade when harnessPolicyEvidence stays pinned to V1 and refuses dependency-changed tamper", async () => {
      const dir = scratchDir("acp-v2-08-upgrade-evidence-refuse-")
      const bin = join(dir, "devin-bin")
      const hashV1 = writeUpgradeableBin(bin, "1.0.0")
      const store = memoryStore()
      const sessionID = "ses_upgrade_evidence_refuse"
      const stamp = simulatedNativeIds(devinProfile.provider)

      const prep1 = prepareProfileEngine(devinProfile, bin, { ...process.env, FAKE_ACP_LOG: join(dir, "wire-1.ndjson") })
      const evidenceV1 = {
        harness: "devin",
        acpBinary: readArtifactIdentity(realPathOf(bin)),
        evidence: "verified v1 harness-owned policy",
      }
      const driver1 = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: dir,
        storage: store,
        prepareEngine: prep1,
        openSession: canonicalSessionOpenerFor("devin", prep1),
        spawnEngine: (input) => prep1(input).spawn(),
        harnessPolicyEvidence: evidenceV1,
        roleScope: async () => ({
          kind: "resolved",
          agent: devinProfile.internalAgent,
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        sessionParentage: verifiedChildParentage("ses_parent_ev_refuse"),
      })
      cleanups.push(() => driver1.close())

      const r1 = await collect(
        (await driver1.doStream(stamp.call({ prompt: [userMsg("turn 1 v1")], headers: primaryHeaders(sessionID, undefined, "ses_parent_ev_refuse") }))).stream,
      )
      expect(partErrorText(r1)).toBe("")
      await driver1.close()

      const bindingKey = `${BINDING_PREFIX}${sessionID}`
      const read1 = readSessionBindingDocument(store.map.get(bindingKey))
      expect(read1.kind).toBe("ok")
      if (read1.kind === "ok" && read1.binding.kind === "owned-trajectory") {
        expect(read1.binding.harnessPolicy?.acpBinary.sha256).toBe(hashV1)
      }

      // Upgrade binary at same path while harnessPolicyEvidence remains pinned to V1 -> must refuse, never downgrade to legacy!
      const hashV2 = writeUpgradeableBin(bin, "1.0.1")
      expect(hashV2).not.toBe(hashV1)
      const wire2 = join(dir, "wire-2.ndjson")
      const prep2 = prepareProfileEngine(devinProfile, bin, { ...process.env, FAKE_ACP_LOG: wire2 })
      const driver2 = createNativeDelegationDriver({
        profile: devinProfile,
        cwd: dir,
        storage: store,
        prepareEngine: prep2,
        openSession: canonicalSessionOpenerFor("devin", prep2),
        spawnEngine: (input) => prep2(input).spawn(),
        harnessPolicyEvidence: evidenceV1,
        roleScope: async () => ({
          kind: "resolved",
          agent: devinProfile.internalAgent,
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        sessionParentage: verifiedChildParentage("ses_parent_ev_refuse"),
      })
      cleanups.push(() => driver2.close())

      const r2 = await collect(
        (
          await driver2.doStream(
            stamp.call({
              prompt: [
                userMsg("turn 1 v1"),
                { role: "assistant" as const, content: [{ type: "text" as const, text: partText(r1) }] },
                userMsg("turn 2 v2"),
              ],
              headers: primaryHeaders(sessionID, undefined, "ses_parent_ev_refuse"),
            }),
          )
        ).stream,
      )
      expect(partErrorText(r2)).not.toBe("")
      const wire2Methods = existsSync(wire2) ? sentMethods(wire2) : []
      expect(wire2Methods).not.toContain("session/load")
      expect(wire2Methods).not.toContain("session/prompt")

      const rawAfter = store.map.get(bindingKey)
      const policyAfter = isRecord(rawAfter) ? Reflect.get(rawAfter, "harnessPolicy") : undefined
      if (isRecord(policyAfter) && isRecord(policyAfter["acpBinary"])) {
        expect(policyAfter["acpBinary"]["sha256"]).toBe(hashV1)
        expect(policyAfter["upgradedFrom"]).toBeUndefined()
      }

      // Dependency-changed check: PAR companion helper changed while primary PAR binary stays identical -> must refuse at launch resolution!
      const parDir = join(dir, "par-bundle")
      mkdirSync(parDir, { recursive: true })
      const parBin = join(parDir, "agy_acp_server.par")
      const companion = join(parDir, "localharness_external")
      writeUpgradeableBin(parBin, "1.4.3")
      writeFileSync(companion, "companion-v1")
      const parStore = memoryStore()
      const parSess = "ses_upgrade_dep_tamper"
      const agyStamp = simulatedNativeIds(antigravityProfile.provider)
      const parDriver1 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: parStore,
        bin: parBin,
        env: { FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_LOG: join(dir, "par-1.ndjson") },
        parentage: verifiedChildParentage("ses_parent_dep"),
      })
      const pr1 = await collect(
        (await parDriver1.doStream(agyStamp.call({ prompt: [userMsg("par turn 1")], headers: primaryHeaders(parSess, undefined, "ses_parent_dep") }))).stream,
      )
      expect(partErrorText(pr1)).toBe("")
      await parDriver1.close()

      writeFileSync(companion, "companion-tampered")
      const parWire2 = join(dir, "par-2.ndjson")
      const parDriver2 = createProfileDriver({
        profile: antigravityProfile,
        cwd: dir,
        storage: parStore,
        bin: parBin,
        env: { FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_LOG: parWire2 },
        parentage: verifiedChildParentage("ses_parent_dep"),
      })
      const pr2 = await collect(
        (
          await parDriver2.doStream(
            agyStamp.call({
              prompt: [
                userMsg("par turn 1"),
                { role: "assistant" as const, content: [{ type: "text" as const, text: partText(pr1) }] },
                userMsg("par turn 2 tampered"),
              ],
              headers: primaryHeaders(parSess, undefined, "ses_parent_dep"),
            }),
          )
        ).stream,
      )
      expect(partErrorText(pr2)).toContain("artifact changed")
      expect(existsSync(parWire2)).toBe(false)
    })

    test("binding decoder rejects malformed upgradedFrom provenance as corrupt", () => {
      const dir = scratchDir("acp-v2-08-decode-upg-")
      const bin = join(dir, "bin")
      const hash = writeUpgradeableBin(bin, "1.0.0")
      const base = {
        version: 1,
        harness: "antigravity",
        childSessionID: "ses_upg_dec",
        foreignSessionID: "agy-upg-dec",
        turn: 1,
        phase: "acknowledged",
        digest: "b".repeat(64),
        foreignAck: { turn: 1, stopReason: "end_turn" },
      }
      expect(
        readSessionBindingDocument({
          ...base,
          harnessPolicy: {
            harness: "antigravity",
            acpBinary: { path: bin, realpath: realPathOf(bin), sha256: hash, dependencies: [] },
            upgradedFrom: { sha256: "", upgradedAt: "2026-12-05T00:00:00.000Z" },
          },
        }).kind,
      ).toBe("corrupt")
      expect(
        readSessionBindingDocument({
          ...base,
          harnessPolicy: {
            harness: "antigravity",
            acpBinary: { path: bin, realpath: realPathOf(bin), sha256: hash, dependencies: [] },
            upgradedFrom: { sha256: hash, upgradedAt: "not-iso-time" },
          },
        }).kind,
      ).toBe("corrupt")
    })
  })
})
