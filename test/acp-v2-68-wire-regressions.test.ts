import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, configFrameOrder } from "../src/acp"
import type { ConfigOption } from "../src/acp-types"
import type { HarnessEngine } from "../src/engine-port"
import { claudeAcpProfile, githubCopilotProfile } from "../src/harness-profile"
import { wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { claudeAcpDialect } from "../src/wire-dialect"
import {
  NATIVE_DELEGATION_FORK_HEADER,
  NATIVE_DELEGATION_KIND_HEADER,
  createNativeDelegationDriver,
  readSessionBindingDocument,
  type NativeDelegationStore,
} from "../src/opencode/provider-adapter"
import { NATIVE_CONSUMED_KEY, consumedStamp } from "../src/opencode/native-inputs"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage } from "./support/parentage"

const dirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup()
    } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratchDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "acp-v2-68-wire-"))
  dirs.push(dir)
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

interface Frame {
  readonly method: string
  readonly params: Record<string, unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const readFrames = (logPath: string): Frame[] =>
  readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const raw: unknown = JSON.parse(line)
      if (!isRecord(raw) || typeof raw["method"] !== "string" || !isRecord(raw["params"])) {
        throw new Error(`unexpected peer frame: ${line}`)
      }
      return { method: raw["method"], params: raw["params"] }
    })

const writeClaudePeer = (dir: string, agentCapabilities: Record<string, unknown>, forkError = false): { readonly peerPath: string; readonly logPath: string } => {
  const logPath = join(dir, "wire.ndjson")
  const peerPath = join(dir, "claude-peer.mjs")
  writeFileSync(
    peerPath,
    [
      "const fs = await import('node:fs');",
      `const LOG = ${JSON.stringify(logPath)};`,
      `const CAPS = ${JSON.stringify(agentCapabilities)};`,
      `const FORK_ERROR = ${JSON.stringify(forkError)};`,
      "let newSeq = 0;",
      "let forkSeq = 0;",
      "const frame = (method, params) => fs.appendFileSync(LOG, JSON.stringify({ method, params }) + '\\n');",
      "const modes = () => ({ currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] });",
      "const onFrame = async (msg, send) => {",
      "  const { id, method, params } = msg;",
      "  const respond = (result) => send({ jsonrpc: '2.0', id, result });",
      "  if (method === 'initialize') { respond({ protocolVersion: 1, agentCapabilities: CAPS, authMethods: [] }); return; }",
      "  if (typeof method === 'string' && method.startsWith('session/')) frame(method, params ?? {});",
      "  if (method === 'session/new') {",
      "    respond({ sessionId: `claude-sess-${++newSeq}`, modes: modes() });",
      "    return;",
      "  }",
      "  if (method === 'session/load' || method === 'session/resume') { respond({ modes: modes() }); return; }",
      "  if (method === 'session/fork') {",
      "    if (FORK_ERROR) { send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'session/fork unsupported' } }); return; }",
      "    respond({ sessionId: `${String(params?.sessionId)}_forked_${++forkSeq}`, modes: modes() });",
      "    return;",
      "  }",
      "  if (method === 'session/prompt') {",
      "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } } } });",
      "    respond({ stopReason: 'end_turn' });",
      "    return;",
      "  }",
      "  if (id !== undefined) respond({});",
      "};",
      "const lines = process.stdin;",
      "let buf = '';",
      "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
      "lines.setEncoding('utf8');",
      "lines.on('data', async (chunk) => {",
      "  buf += chunk;",
      "  for (;;) {",
      "    const nl = buf.indexOf('\\n');",
      "    if (nl < 0) break;",
      "    const raw = buf.slice(0, nl).trim();",
      "    buf = buf.slice(nl + 1);",
      "    if (!raw) continue;",
      "    await onFrame(JSON.parse(raw), send);",
      "  }",
      "});",
      "",
    ].join("\n"),
    "utf8",
  )
  return { peerPath, logPath }
}

const systemPromptText = "Role baseline.\n\nChronological role update.\n\n[operator saved instructions — global scope]\nFrozen operator instructions."

const makeClaudeDriver = (dir: string, peerPath: string, storage: NativeDelegationStore) =>
  createNativeDelegationDriver({
    profile: claudeAcpProfile,
    cwd: dir,
    storage,
    sessionParentage: rootParentage,
    bridgeJournal: () => {},
    roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }),
    creationPolicy: { instructions: { global: "Frozen operator instructions." } },
    spawnEngine: (input) => Acp.spawn({ ...input, argv: [process.execPath, peerPath], dialect: claudeAcpDialect, autoApprove: false }),
  })

const sendClaudeTurn = async (
  driver: ReturnType<typeof makeClaudeDriver>,
  ids: ReturnType<typeof simulatedNativeIds>,
  sessionID: string,
  users: readonly string[],
): Promise<string> => {
  const role = { agent: "build", system: "Role baseline.", updates: ["Chronological role update."] }
  const prompt: LanguageModelV3Message[] = [
    { role: "system", content: role.system },
    ...users.map(userMsg),
  ]
  const res = await driver.doStream({
    prompt,
    headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    providerOptions: ids.providerOptions(prompt, { role }),
  })
  const parts = await collect(res.stream)
  expect(partErrorText(parts)).toBe("")
  expect(partText(parts)).toContain("answer")
  return partText(parts)
}

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1

describe("ACP-V2-68 wire regressions", () => {
  test.each([
    { responseLast: true, change: "permission" },
    { responseLast: false, change: "permission" },
    { responseLast: true, change: "mode" },
    { responseLast: false, change: "mode" },
    { responseLast: true, change: "permission-after-mode" },
    { responseLast: false, change: "permission-after-mode" },
    { responseLast: true, change: "off-before-empty-mode-ack" },
    { responseLast: false, change: "autopilot-then-off" },
  ])("Copilot honors the last posture frame in one read (%j)", async ({ responseLast, change }) => {
    const dir = scratchDir()
    const peer = join(dir, "ordered-permissions.mjs")
    const calls = join(dir, "methods")
    writeFileSync(peer, `
      import { appendFileSync } from "node:fs"
      import { createInterface } from "node:readline"
      const permissions = currentValue => [{ id: "allow_all", name: "Permissions", category: "permissions",
        type: "select", currentValue, options: ["on", "off"].map(value => ({ value, name: value })) }]
      const mode = { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "agent",
        options: ["agent", "plan", "autopilot"].map(value => ({ value, name: value })) }
      const emptyAck = ${change === "off-before-empty-mode-ack"}
      const startInPlan = ${change === "permission-after-mode"} || emptyAck
      const sessionId = "permission-order"
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line)
        if (id === undefined) continue
        appendFileSync(${JSON.stringify(calls)}, method + "\\n")
        const response = result => ({ jsonrpc: "2.0", id, result })
        if (startInPlan && method === "session/set_config_option") {
          console.log(JSON.stringify(response({})))
          continue
        }
        if (method === "session/set_config_option" || method === "session/set_mode") {
          const mixed = ${change === "autopilot-then-off"}
          const ack = response(emptyAck ? {} : { configOptions: [mixed ? { ...mode, currentValue: "autopilot" } : mode, ...permissions("off")] })
          const update = { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: ${change === "mode"}
            ? { sessionUpdate: "current_mode_update", currentModeId: "autopilot" }
            : { sessionUpdate: "config_option_update", configOptions: permissions(emptyAck || mixed ? "off" : "on") } } }
          const pair = ${responseLast} ? [update, ack] : [ack, update]
          process.stdout.write(pair.map(frame => JSON.stringify(frame)).join("\\n") + "\\n")
          continue
        }
        const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} }
          : method === "session/new" ? { sessionId, modes: { currentModeId: startInPlan ? "plan" : "agent",
              availableModes: mode.options.map(({ value, name }) => ({ id: value, name })) },
              configOptions: permissions("on") }
          : method === "session/prompt" ? { stopReason: "end_turn" } : {}
        console.log(JSON.stringify(response(result)))
      }
    `)
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile, cwd: dir, storage: memoryStore(), sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", complete: true, rules: [
        { action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" },
      ] }),
      permissionBridge: { ask: async () => { throw new Error("unexpected permission request") } },
      spawnEngine: (input) => Acp.spawn({ ...input, argv: [process.execPath, peer], dialect: githubCopilotProfile.dialect, autoApprove: false }),
    })
    cleanups.push(() => driver.close())
    const prompt = [userMsg("ask")]
    const result = await driver.doStream({
      prompt, headers: { "x-opencode-session-id": "ses_order", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
    })
    const parts = await collect(result.stream)
    const methods = readFileSync(calls, "utf8").trim().split("\n")
    if (change === "permission-after-mode" || change === "off-before-empty-mode-ack") expect(methods).toContain("session/set_mode")
    else expect(methods).toContain("session/set_config_option")
    const confirmed = responseLast && change !== "off-before-empty-mode-ack"
    expect(methods.includes("session/prompt")).toBe(confirmed)
    if (confirmed) expect(partErrorText(parts)).toBe("")
    else expect(partErrorText(parts)).toContain(change === "mode" || change === "autopilot-then-off" ? "mode" : "allow_all")
  })

  test.each([
    { variant: "clean" },
    { variant: "mode-override" },
    { variant: "permission-override" },
  ] as const)("Copilot accepts session/set_mode acks carrying non-mode configOptions while rejecting post-ack posture overrides (%j)", async ({ variant }) => {
    const dir = scratchDir()
    const peer = join(dir, `non-mode-set-mode-${variant}.mjs`)
    const calls = join(dir, "methods")
    writeFileSync(peer, `
      import { appendFileSync } from "node:fs"
      import { createInterface } from "node:readline"
      const permissions = currentValue => [{ id: "allow_all", name: "Permissions", category: "permissions",
        type: "select", currentValue, options: ["on", "off"].map(value => ({ value, name: value })) }]
      const sessionId = "peer-non-mode-set-mode"
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line)
        if (id === undefined) continue
        appendFileSync(${JSON.stringify(calls)}, method + "\\n")
        const response = result => ({ jsonrpc: "2.0", id, result })
        if (method === "initialize") {
          console.log(JSON.stringify(response({ protocolVersion: 1, agentCapabilities: {} })))
          continue
        }
        if (method === "session/new") {
          console.log(JSON.stringify(response({
            sessionId,
            modes: { currentModeId: "plan", availableModes: ["agent", "plan", "autopilot"].map(value => ({ id: value, name: value })) },
            configOptions: permissions("on"),
          })))
          continue
        }
        if (method === "session/set_mode") {
          const ack = response({ configOptions: permissions("off") })
          if (${JSON.stringify(variant)} === "clean") {
            console.log(JSON.stringify(ack))
          } else if (${JSON.stringify(variant)} === "mode-override") {
            const update = { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "autopilot" } } }
            process.stdout.write(JSON.stringify(ack) + "\\n" + JSON.stringify(update) + "\\n")
          } else {
            const update = { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions: permissions("on") } } }
            process.stdout.write(JSON.stringify(ack) + "\\n" + JSON.stringify(update) + "\\n")
          }
          continue
        }
        if (method === "session/set_config_option") {
          console.log(JSON.stringify(response({})))
          continue
        }
        if (method === "session/prompt") {
          console.log(JSON.stringify(response({ stopReason: "end_turn" })))
          continue
        }
        console.log(JSON.stringify(response({})))
      }
    `)
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile, cwd: dir, storage: memoryStore(), sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", complete: true, rules: [
        { action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" },
      ] }),
      permissionBridge: { ask: async () => { throw new Error("unexpected permission request") } },
      spawnEngine: (input) => Acp.spawn({ ...input, argv: [process.execPath, peer], dialect: githubCopilotProfile.dialect, autoApprove: false }),
    })
    cleanups.push(() => driver.close())
    const prompt = [userMsg("run task")]
    const result = await driver.doStream({
      prompt, headers: { "x-opencode-session-id": `ses_nonmode_${variant}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
    })
    const parts = await collect(result.stream)
    const methods = readFileSync(calls, "utf8").trim().split("\n")
    expect(methods).toContain("session/set_mode")
    if (variant === "clean") {
      expect(partErrorText(parts)).toBe("")
      expect(methods).toContain("session/prompt")
      expect(methods).not.toContain("session/set_config_option")
    } else if (variant === "mode-override") {
      expect(partErrorText(parts)).toContain("reported mode 'autopilot'")
      expect(methods).not.toContain("session/prompt")
    } else {
      expect(partErrorText(parts)).toContain("allow_all")
      expect(methods).toContain("session/set_config_option")
      expect(methods).not.toContain("session/prompt")
    }
  })

  test("legacy session/set_model ack returning non-model configOptions retains the synthesized model facet across Acp and initConfigWrite", async () => {
    const dir = scratchDir()
    const peer = join(dir, "legacy-set-model-nonmodel.mjs")
    writeFileSync(peer, `
      import { createInterface } from "node:readline"
      const permissions = currentValue => [{ id: "allow_all", name: "Permissions", category: "permissions",
        type: "select", currentValue, options: ["on", "off"].map(value => ({ value, name: value })) }]
      const sessionId = "peer-legacy-model"
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line)
        if (id === undefined) continue
        const response = result => ({ jsonrpc: "2.0", id, result })
        if (method === "initialize") {
          console.log(JSON.stringify(response({ protocolVersion: 1, agentCapabilities: {} })))
        } else if (method === "session/new") {
          console.log(JSON.stringify(response({
            sessionId,
            models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }] },
            modes: { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] },
            configOptions: permissions("on"),
          })))
        } else if (method === "session/set_model") {
          console.log(JSON.stringify(response({ configOptions: permissions("off") })))
        } else if (method === "session/prompt") {
          console.log(JSON.stringify(response({ stopReason: "end_turn" })))
        } else {
          console.log(JSON.stringify(response({})))
        }
      }
    `)

    // Direct Acp.setConfigOption (no onConfigResponse): preserves synthesized model facet alongside returned configOptions.
    const directAcp = await Acp.spawn({
      argv: [process.execPath, peer],
      cwd: dir,
      dialect: githubCopilotProfile.dialect,
      autoApprove: false,
    })
    cleanups.push(() => directAcp.close())
    const directNew = await directAcp.newSession(dir)
    const directAfter = await directAcp.setConfigOption(directNew.sessionId, "model", "m2")
    expect(directAfter).toEqual({
      configOptions: [
        expect.objectContaining({ id: "model", currentValue: "m2" }),
        expect.objectContaining({ id: "allow_all", currentValue: "off" }),
      ],
    })
    await directAcp.close()

    // Full production driver path (onConfigResponse + initConfigWrite + admitInitSettings): confirms "m2" cleanly.
    const storage = memoryStore()
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      creationPolicy: { model: "m2" },
      roleScope: async () => ({ kind: "resolved", agent: "build", complete: true, rules: [
        { action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" },
      ] }),
      permissionBridge: { ask: async () => { throw new Error("unexpected permission request") } },
      spawnEngine: (input) => Acp.spawn({ ...input, argv: [process.execPath, peer], dialect: githubCopilotProfile.dialect, autoApprove: false }),
    })
    cleanups.push(() => driver.close())
    const prompt = [userMsg("hello")]
    const result = await driver.doStream({
      prompt,
      headers: { "x-opencode-session-id": "ses_legacy_model_nonmodel", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
    })
    const parts = await collect(result.stream)
    expect(partErrorText(parts)).toBe("")
    expect(parts.at(-1)?.type).toBe("finish")
    const saved = readSessionBindingDocument(storage.map.get("root-bindings/ses_legacy_model_nonmodel"))
    expect(saved.kind).toBe("ok")
    if (saved.kind === "ok" && saved.binding.kind === "owned-trajectory") {
      expect(saved.binding.creationApplied?.model).toBe("m2")
    }
  })

  test.each(["session/new", "session/load", "session/resume", "creation", "replacement"])("Copilot orders %s replies against permission updates", async (stage) => {
    for (const responseLast of [true, false]) {
      const dir = scratchDir()
      const peer = join(dir, "ordered-attach.mjs")
      const calls = join(dir, "methods")
      writeFileSync(peer, `
        import { appendFileSync } from "node:fs"
        import { createInterface } from "node:readline"
        const sessionId = "peer-ordered-attach"
        const stage = ${JSON.stringify(stage === "replacement" ? "session/load" : stage)}
        const modes = { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] }
        const option = (id, category, currentValue, choices) => ({ id, category, name: id, currentValue,
          type: "select", options: choices.map(value => ({ name: value, value })) })
        const options = (permission, model) => [
          option("allow_all", "permissions", permission, ["off", "on"]),
          ...(stage === "creation" ? [option("model", "model", model, ["m1", "m2"])] : []),
        ]
        for await (const line of createInterface({ input: process.stdin })) {
          const { id, method, params } = JSON.parse(line)
          if (id === undefined) continue
          appendFileSync(${JSON.stringify(calls)}, (params.configId ?? method) + "\\n")
          const initial = { sessionId, modes, configOptions: options("off", "m1") }
          const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {
            loadSession: true, sessionCapabilities: stage === "session/resume" ? { resume: {} } : {} } }
            : method === "session/new" || method === "session/load" || method === "session/resume" ? initial
            : params.configId === "model" ? { configOptions: options("off", "m2") }
            : method === "session/prompt" ? { stopReason: "end_turn" } : {}
          const reply = { jsonrpc: "2.0", id, result }
          if (method === stage || (stage === "creation" && params.configId === "model")) {
            const update = { jsonrpc: "2.0", method: "session/update", params: { sessionId,
              update: { sessionUpdate: "config_option_update", configOptions: options("on", "m2") } } }
            const pair = ${responseLast} ? [update, reply] : [reply, update]
            process.stdout.write(pair.map(frame => JSON.stringify(frame)).join("\\n") + "\\n")
          } else console.log(JSON.stringify(reply))
        }
      `)
      const storage = memoryStore()
      let firstPeer: Acp | undefined
      let replaced = false
      const open = () => createNativeDelegationDriver({
        profile: githubCopilotProfile, cwd: dir, sessionParentage: rootParentage,
        storage: { ...storage, set: async (key, value) => {
          await storage.set(key, value)
          if (stage !== "replacement" || replaced || key !== "root-bindings/ses_attach_order") return
          const saved = readSessionBindingDocument(value)
          if (saved.kind === "ok" && saved.binding.kind === "owned-trajectory" && saved.binding.phase === "sent") {
            replaced = true
            await firstPeer?.close()
          }
        } },
        ...(stage === "creation" ? { creationPolicy: { model: "m2" } } : {}),
        roleScope: async () => ({ kind: "resolved", agent: "build", complete: true, rules: [
          { action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" },
        ] }),
        permissionBridge: { ask: async () => { throw new Error("unexpected permission request") } },
        spawnEngine: async (input) => {
          const client = await Acp.spawn({ ...input, argv: [process.execPath, peer], dialect: githubCopilotProfile.dialect, autoApprove: false })
          firstPeer ??= client
          return client
        },
      })
      const sim = simulatedNativeIds(githubCopilotProfile.provider)
      const turn = async (prompt: LanguageModelV3Message[]) => {
        const driver = open()
        try {
          const result = await driver.doStream({
            prompt, headers: { "x-opencode-session-id": "ses_attach_order", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            providerOptions: sim.providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
          })
          return partErrorText(await collect(result.stream))
        } finally {
          await driver.close()
        }
      }
      const prompt = [userMsg("one")]
      const cold = stage === "session/load" || stage === "session/resume"
      if (cold) {
        expect(await turn(prompt)).toBe("")
        prompt.push({ role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("two"))
      }
      const error = await turn(prompt)
      const methods = readFileSync(calls, "utf8").trim().split("\n")
      if (stage === "replacement") {
        expect(replaced).toBe(true)
        expect(methods.filter((method) => method === "initialize")).toHaveLength(2)
        expect(methods).toContain("session/load")
      } else expect(methods).toContain(stage === "creation" ? "model" : stage)
      expect(methods.filter(method => method === "session/prompt")).toHaveLength(Number(cold) + Number(responseLast))
      if (responseLast) expect(error).toBe("")
      else {
        expect(methods).toContain("allow_all")
        expect(error).toContain("not confirmed")
      }
    }
  })

  test("Claude updateMeta decodes nested _meta.usage snake_case and camelCase while retaining camelCase fields", () => {
    const snake = claudeAcpDialect.updateMeta?.({
      sessionUpdate: "usage_update",
      _meta: {
        usage: {
          input_tokens: 31638,
          output_tokens: 40,
          cache_read_input_tokens: 31494,
          cache_creation_input_tokens: 12,
          reasoning_tokens: 7,
        },
        cwd: "/workspace/sample",
      },
    })
    expect(snake).toEqual({
      inputTokens: 31638,
      outputTokens: 40,
      cachedReadTokens: 31494,
      cachedWriteTokens: 12,
      reasoningTokens: 7,
      cwd: "/workspace/sample",
    })
    const camel = claudeAcpDialect.updateMeta?.({
      sessionUpdate: "usage_update",
      _meta: { inputTokens: 1100, outputTokens: 134, cachedReadTokens: 88 },
    })
    expect(camel).toEqual({ inputTokens: 1100, outputTokens: 134, cachedReadTokens: 88 })
    const nestedCamel = claudeAcpDialect.updateMeta?.({
      sessionUpdate: "usage_update",
      _meta: { usage: { inputTokens: 1100, outputTokens: 134, cachedReadTokens: 88 } },
    })
    expect(nestedCamel).toEqual({ inputTokens: 1100, outputTokens: 134, cachedReadTokens: 88 })
  })

  test("Claude production new and load frames deliver role+operator override once without duplicating or losing seed text", async () => {
    const dir = scratchDir()
    const { peerPath, logPath } = writeClaudePeer(dir, {
      loadSession: true,
      mcpCapabilities: { http: false },
      sessionCapabilities: { systemPrompt: { mode: { override: {} } } },
    })
    const storage = memoryStore()
    const ids = simulatedNativeIds(claudeAcpProfile.provider)
    const sessionID = "ses_claude_wire"

    const warm = makeClaudeDriver(dir, peerPath, storage)
    cleanups.push(() => warm.close())
    await sendClaudeTurn(warm, ids, sessionID, ["turn one"])
    await warm.close()

    const warmFrames = readFrames(logPath)
    expect(warmFrames.map((frame) => frame.method)).toEqual(["session/new", "session/prompt"])
    expect(warmFrames[0]?.params["systemPrompt"]).toEqual({
      mode: "override",
      content: [{ type: "text", text: systemPromptText }],
    })
    const warmWire = JSON.stringify(warmFrames)
    expect(countOccurrences(warmWire, "Role baseline.")).toBe(1)
    expect(countOccurrences(warmWire, "Chronological role update.")).toBe(1)
    expect(countOccurrences(warmWire, "Frozen operator instructions.")).toBe(1)
    const warmPrompt = JSON.stringify(warmFrames[1]?.params["prompt"])
    expect(warmPrompt).toContain("turn one")
    expect(warmPrompt).not.toContain("native role instructions")

    const cold = makeClaudeDriver(dir, peerPath, storage)
    cleanups.push(() => cold.close())
    await sendClaudeTurn(cold, ids, sessionID, ["turn one", "turn two"])
    await cold.close()

    const allFrames = readFrames(logPath)
    const coldFrames = allFrames.slice(warmFrames.length)
    expect(coldFrames.map((frame) => frame.method)).toEqual(["session/load", "session/prompt"])
    expect(coldFrames[0]?.params["systemPrompt"]).toEqual({
      mode: "override",
      content: [{ type: "text", text: systemPromptText }],
    })
    const coldWire = JSON.stringify(coldFrames)
    expect(countOccurrences(coldWire, "Role baseline.")).toBe(1)
    expect(countOccurrences(coldWire, "Chronological role update.")).toBe(1)
    expect(countOccurrences(coldWire, "Frozen operator instructions.")).toBe(1)
    const coldPrompt = JSON.stringify(coldFrames[1]?.params["prompt"])
    expect(coldPrompt).toContain("turn two")
    expect(coldPrompt).not.toContain("Role baseline.")
    expect(coldPrompt).not.toContain("Frozen operator instructions.")
  })

  test("Claude production resume frame carries override once and preserves append and no-capability fallbacks", async () => {
    const dir = scratchDir()
    const { peerPath, logPath } = writeClaudePeer(dir, {
      loadSession: true,
      mcpCapabilities: { http: false },
      sessionCapabilities: { resume: {}, systemPrompt: { mode: { override: {} } } },
    })
    const storage = memoryStore()
    const ids = simulatedNativeIds(claudeAcpProfile.provider)
    const sessionID = "ses_claude_resume"
    const warm = makeClaudeDriver(dir, peerPath, storage)
    cleanups.push(() => warm.close())
    await sendClaudeTurn(warm, ids, sessionID, ["turn one"])
    await warm.close()
    const warmFrames = readFrames(logPath)
    const cold = makeClaudeDriver(dir, peerPath, storage)
    cleanups.push(() => cold.close())
    await sendClaudeTurn(cold, ids, sessionID, ["turn one", "turn two"])
    await cold.close()
    const coldFrames = readFrames(logPath).slice(warmFrames.length)
    expect(coldFrames.map((frame) => frame.method)).toEqual(["session/resume", "session/prompt"])
    expect(coldFrames[0]?.params["systemPrompt"]).toEqual({
      mode: "override",
      content: [{ type: "text", text: systemPromptText }],
    })
    const coldWire = JSON.stringify(coldFrames)
    expect(countOccurrences(coldWire, "Role baseline.")).toBe(1)
    expect(countOccurrences(coldWire, "Frozen operator instructions.")).toBe(1)
    expect(JSON.stringify(coldFrames[1]?.params["prompt"])).not.toContain("native role instructions")

    const appendDir = scratchDir()
    const appendPeer = writeClaudePeer(appendDir, {
      loadSession: true,
      mcpCapabilities: { http: false },
      sessionCapabilities: { systemPrompt: {} },
    })
    const appendDriver = makeClaudeDriver(appendDir, appendPeer.peerPath, memoryStore())
    cleanups.push(() => appendDriver.close())
    await sendClaudeTurn(appendDriver, simulatedNativeIds(claudeAcpProfile.provider), "ses_claude_append", ["append turn"])
    await appendDriver.close()
    const appendFrames = readFrames(appendPeer.logPath)
    expect(appendFrames[0]?.params["systemPrompt"]).toEqual({
      mode: "append",
      content: [{ type: "text", text: systemPromptText }],
    })
    expect(JSON.stringify(appendFrames)).not.toContain("native role instructions")

    const noneDir = scratchDir()
    const nonePeer = writeClaudePeer(noneDir, { loadSession: true, mcpCapabilities: { http: false } })
    const noneDriver = makeClaudeDriver(noneDir, nonePeer.peerPath, memoryStore())
    cleanups.push(() => noneDriver.close())
    await sendClaudeTurn(noneDriver, simulatedNativeIds(claudeAcpProfile.provider), "ses_claude_none", ["fallback turn"])
    await noneDriver.close()
    const noneFrames = readFrames(nonePeer.logPath)
    expect(noneFrames[0]?.params["systemPrompt"]).toBeUndefined()
    const nonePrompt = JSON.stringify(noneFrames[1]?.params["prompt"])
    expect(nonePrompt).toContain("fallback turn")
    expect(nonePrompt).toContain("Role baseline.")
    expect(nonePrompt).toContain("Chronological role update.")
    expect(nonePrompt).toContain("Frozen operator instructions.")
    expect(countOccurrences(nonePrompt, "Role baseline.")).toBe(1)
    expect(countOccurrences(nonePrompt, "Frozen operator instructions.")).toBe(1)
  })

  test("production Claude session/fork uses negotiated override with seed preserved and falls back to session/new on fork failure", async () => {
    const forkNotice = "<fork-notice>\nForked from ses_fork_parent\n</fork-notice>"
    const role = { agent: "build", system: "Role baseline.", updates: ["Chronological role update."] }
    const firstPrompt: LanguageModelV3Message[] = [
      { role: "system", content: role.system },
      userMsg("turn one"),
    ]
    const forkPrompt: LanguageModelV3Message[] = [
      { role: "system", content: role.system },
      userMsg("turn one"),
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      userMsg(forkNotice),
      userMsg("fork branch work"),
    ]
    const firstStamp = consumedStamp({
      rows: [{ id: "msg_u1", kind: "user", text: "turn one" }],
      evidence: "verified",
      role,
      history: [{ id: "msg_u1", kind: "user", text: "turn one" }],
    })
    const forkStamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: "turn one" },
        { id: "msg_a1", kind: "other", text: "answer" },
        { id: "msg_fork_notice_ses_fork_ok", kind: "other", text: forkNotice },
        { id: "msg_u2", kind: "user", text: "fork branch work" },
      ],
      evidence: "verified",
      role,
      history: [
        { id: "msg_u1", kind: "user", text: "turn one" },
        { id: "msg_a1", kind: "assistant", text: "answer" },
        { id: "msg_fork_notice_ses_fork_ok", kind: "user", text: forkNotice },
        { id: "msg_u2", kind: "user", text: "fork branch work" },
      ],
    })
    const runForkCase = async (forkError: boolean) => {
      const dir = scratchDir()
      const { peerPath, logPath } = writeClaudePeer(dir, {
        loadSession: true,
        mcpCapabilities: { http: false },
        sessionCapabilities: { fork: {}, systemPrompt: { mode: { override: {} } } },
      }, forkError)
      const driver = makeClaudeDriver(dir, peerPath, memoryStore())
      cleanups.push(() => driver.close())
      const parentRes = await driver.doStream({
        prompt: firstPrompt,
        headers: { "x-opencode-session-id": "ses_fork_parent", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: { [claudeAcpProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(firstStamp)) } },
      })
      const parentParts = await collect(parentRes.stream)
      expect(partErrorText(parentParts)).toBe("")
      const forkRes = await driver.doStream({
        prompt: forkPrompt,
        headers: {
          "x-opencode-session-id": "ses_fork_ok",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
          [NATIVE_DELEGATION_FORK_HEADER]: "ses_fork_parent",
        },
        providerOptions: { [claudeAcpProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(forkStamp)) } },
      })
      const forkParts = await collect(forkRes.stream)
      expect(partErrorText(forkParts)).toBe("")
      expect(partText(forkParts)).toContain("answer")
      await driver.close()
      return readFrames(logPath)
    }

    const forkedFrames = await runForkCase(false)
    expect(forkedFrames.map((frame) => frame.method)).toEqual([
      "session/new",
      "session/prompt",
      "session/fork",
      "session/prompt",
    ])
    expect(forkedFrames[2]?.params["sessionId"]).toBe("claude-sess-1")
    expect(forkedFrames[2]?.params["systemPrompt"]).toEqual({
      mode: "override",
      content: [{ type: "text", text: systemPromptText }],
    })
    const forkedWire = JSON.stringify(forkedFrames)
    expect(countOccurrences(forkedWire, "Role baseline.")).toBe(2)
    expect(countOccurrences(forkedWire, "Frozen operator instructions.")).toBe(2)
    expect(JSON.stringify(forkedFrames[3]?.params["prompt"])).toContain("fork branch work")
    expect(JSON.stringify(forkedFrames[3]?.params["prompt"])).not.toContain("native role instructions")

    const fallbackFrames = await runForkCase(true)
    expect(fallbackFrames.map((frame) => frame.method)).toEqual([
      "session/new",
      "session/prompt",
      "session/fork",
      "session/new",
      "session/prompt",
    ])
    expect(fallbackFrames[3]?.params["systemPrompt"]).toEqual({
      mode: "override",
      content: [{ type: "text", text: systemPromptText }],
    })
    const fallbackPrompt = JSON.stringify(fallbackFrames[4]?.params["prompt"])
    expect(fallbackPrompt).toContain("fork branch work")
    expect(fallbackPrompt).not.toContain("Role baseline.")
    expect(fallbackPrompt).not.toContain("Frozen operator instructions.")
  })

  test("direct Claude forkSession request honors request systemPromptMode and emits the negotiated override frame", async () => {
    const dir = scratchDir()
    const { peerPath, logPath } = writeClaudePeer(dir, {
      loadSession: true,
      sessionCapabilities: { fork: {}, systemPrompt: { mode: { override: {} } } },
    })
    const acp = await Acp.spawn({
      argv: [process.execPath, peerPath],
      cwd: dir,
      dialect: claudeAcpDialect,
      autoApprove: false,
    })
    cleanups.push(() => acp.close())
    const session = wrapV1HarnessEngine("Claude", acp, claudeAcpDialect.sessionSystemPromptMeta, claudeAcpDialect.sessionMcpMeta)
    const forked = await session.client.forkSession?.(
      { sessionId: "claude-sess-1", cwd: dir, mcpServers: [], systemPrompt: "fork override", systemPromptMode: "override" },
    )
    expect(forked?.sessionId).toBe("claude-sess-1_forked_1")
    const frames = readFrames(logPath)
    expect(frames.map((frame) => frame.method)).toEqual(["session/fork"])
    expect(frames[0]?.params["systemPrompt"]).toEqual({
      mode: "override",
      content: [{ type: "text", text: "fork override" }],
    })
  })

  test("negotiated override plans seed after capability discovery so role+operator do not trigger false budget pause, trim, or double policy fetch", async () => {
    const dir = scratchDir()
    const { peerPath, logPath } = writeClaudePeer(dir, {
      loadSession: true,
      mcpCapabilities: { http: false },
      sessionCapabilities: { systemPrompt: { mode: { override: {} } } },
    })
    const journalEvents: Record<string, unknown>[] = []
    let policyFetches = 0
    const roleBaseline = `Role baseline. ${"R".repeat(900)}`
    const roleUpdate = "Chronological role update."
    const operatorText = `Frozen operator instructions. ${"O".repeat(900)}`
    const earlierText = `Earlier context row. ${"E".repeat(600)}`
    const latestText = `Latest user turn. ${"L".repeat(2_000)}`
    const driver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd: dir,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      bridgeJournal: (entry) => journalEvents.push(entry),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }),
      creationPolicy: async () => {
        policyFetches += 1
        return { instructions: { global: operatorText }, contextLimits: { "nd-delegate": 1_000 } }
      },
      spawnEngine: (input) => Acp.spawn({ ...input, argv: [process.execPath, peerPath], dialect: claudeAcpDialect, autoApprove: false }),
    })
    cleanups.push(() => driver.close())

    const role = { agent: "build", system: roleBaseline, updates: [roleUpdate] }
    const prompt: LanguageModelV3Message[] = [
      { role: "system", content: roleBaseline },
      userMsg(earlierText),
      { role: "assistant", content: [{ type: "text", text: "ack" }] },
      userMsg(latestText),
    ]
    const stamp = consumedStamp({
      rows: [
        { id: "msg_u1", kind: "user", text: earlierText },
        { id: "msg_a1", kind: "other", text: "ack" },
        { id: "msg_u2", kind: "user", text: latestText },
      ],
      evidence: "verified",
      role,
      history: [
        { id: "msg_u1", kind: "user", text: earlierText },
        { id: "msg_a1", kind: "assistant", text: "ack" },
        { id: "msg_u2", kind: "user", text: latestText },
      ],
    })

    const res = await driver.doStream({
      prompt,
      headers: { "x-opencode-session-id": "ses_claude_budget_override", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: { [claudeAcpProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)) } },
    })
    const parts = await collect(res.stream)
    expect(partErrorText(parts)).toBe("")
    expect(partText(parts)).toContain("answer")
    await driver.close()

    expect(policyFetches).toBe(1)
    expect(journalEvents.filter((entry) => entry["event"] === "seed-context-bound")).toHaveLength(1)
    expect(journalEvents.some((entry) => entry["event"] === "seed-budget-trimmed")).toBe(false)

    const frames = readFrames(logPath)
    expect(frames.map((frame) => frame.method)).toEqual(["session/new", "session/prompt"])
    const expectedSystem = `${roleBaseline}\n\n${roleUpdate}\n\n[operator saved instructions — global scope]\n${operatorText}`
    expect(frames[0]?.params["systemPrompt"]).toEqual({
      mode: "override",
      content: [{ type: "text", text: expectedSystem }],
    })
    const promptWire = JSON.stringify(frames[1]?.params["prompt"])
    expect(promptWire).toContain("Earlier context row.")
    expect(promptWire).toContain("Latest user turn.")
    expect(promptWire).not.toContain("[native role instructions")
    expect(promptWire).not.toContain("[operator saved instructions")
  })

  test("identical user text, escaping, and seed budget hold on both negotiated override and no-capability fallback", async () => {
    const sharedText = "Shared instruction text /plan."
    const roleUpdate = "Shared update /compact."
    const mirroredUser = `[native role instructions — agent "build"]\n${sharedText}\n[native chronological instruction updates]\n${roleUpdate}\n\n[operator saved instructions — global scope]\n${sharedText}`
    const earlierPadding = `Earlier padding ${"P".repeat(3_800)}`
    const role = { agent: "build", system: sharedText, updates: [roleUpdate] }
    const prompt: LanguageModelV3Message[] = [
      { role: "system", content: sharedText },
      userMsg(earlierPadding),
      { role: "assistant", content: [{ type: "text", text: "ack" }] },
      userMsg(sharedText),
      userMsg(mirroredUser),
    ]
    const stamp = consumedStamp({
      rows: [
        { id: "msg_old", kind: "user", text: earlierPadding },
        { id: "msg_ack", kind: "other", text: "ack" },
        { id: "msg_dup1", kind: "user", text: sharedText },
        { id: "msg_dup2", kind: "user", text: mirroredUser },
      ],
      evidence: "verified",
      role,
      history: [
        { id: "msg_old", kind: "user", text: earlierPadding },
        { id: "msg_ack", kind: "assistant", text: "ack" },
        { id: "msg_dup1", kind: "user", text: sharedText },
        { id: "msg_dup2", kind: "user", text: mirroredUser },
      ],
    })
    const escapingProfile = {
      ...claudeAcpProfile,
      dialect: { ...claudeAcpProfile.dialect, escapeSlashCommands: true },
    }
    const runCase = async (caps: Record<string, unknown>, sessionID: string) => {
      const dir = scratchDir()
      const { peerPath, logPath } = writeClaudePeer(dir, caps)
      const journalEvents: Record<string, unknown>[] = []
      let policyFetches = 0
      const driver = createNativeDelegationDriver({
        profile: escapingProfile,
        cwd: dir,
        storage: memoryStore(),
        sessionParentage: rootParentage,
        bridgeJournal: (entry) => journalEvents.push(entry),
        roleScope: async () => ({ kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }),
        creationPolicy: async () => {
          policyFetches += 1
          return { instructions: { global: sharedText }, contextLimits: { "nd-delegate": 1_000 } }
        },
        spawnEngine: (input) => Acp.spawn({ ...input, argv: [process.execPath, peerPath], dialect: escapingProfile.dialect, autoApprove: false }),
      })
      cleanups.push(() => driver.close())
      const res = await driver.doStream({
        prompt,
        headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: { [claudeAcpProfile.provider]: { [NATIVE_CONSUMED_KEY]: JSON.parse(JSON.stringify(stamp)) } },
      })
      const parts = await collect(res.stream)
      expect(partErrorText(parts)).toBe("")
      await driver.close()
      return { frames: readFrames(logPath), journalEvents, policyFetches }
    }
    const extractPromptText = (frame: Frame | undefined): string => {
      const blocks = frame?.params["prompt"]
      if (!Array.isArray(blocks)) return ""
      return blocks.flatMap((block) => (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string" ? [block["text"]] : [])).join("")
    }
    const parseDelivery = (wireText: string) => {
      const start = wireText.indexOf("<native-delivery>\n")
      const end = wireText.indexOf("\n</native-delivery>", start)
      expect(start).toBeGreaterThanOrEqual(0)
      expect(end).toBeGreaterThan(start)
      const json = wireText.slice(start + "<native-delivery>\n".length, end)
      const delivery: unknown = JSON.parse(json)
      if (!isRecord(delivery) || !Array.isArray(delivery["transcript"])) throw new Error("Missing delivery transcript")
      return delivery["transcript"].filter(isRecord)
    }

    const overrideCase = await runCase(
      { loadSession: true, mcpCapabilities: { http: false }, sessionCapabilities: { systemPrompt: { mode: { override: {} } } } },
      "ses_claude_identical_override",
    )
    expect(overrideCase.policyFetches).toBe(1)
    expect(overrideCase.journalEvents.filter((entry) => entry["event"] === "seed-context-bound")).toHaveLength(1)
    expect(overrideCase.journalEvents.some((entry) => entry["event"] === "seed-budget-trimmed")).toBe(true)
    const expectedSystem = `${sharedText}\n\n${roleUpdate}\n\n[operator saved instructions — global scope]\n${sharedText}`
    expect(overrideCase.frames[0]?.params["systemPrompt"]).toEqual({
      mode: "override",
      content: [{ type: "text", text: expectedSystem }],
    })
    const overridePromptText = extractPromptText(overrideCase.frames[1])
    expect(overridePromptText.length).toBeLessThanOrEqual(4_000)
    expect(overridePromptText.startsWith("<native-delivery>\n")).toBe(true)
    expect(overridePromptText).toContain("\\/plan")
    const overrideDelivery = parseDelivery(overridePromptText)
    expect(overrideDelivery.find((row) => row["id"] === "msg_dup1")?.["text"]).toBe(sharedText)
    expect(overrideDelivery.find((row) => row["id"] === "msg_dup2")?.["text"]).toBe(mirroredUser)

    const fallbackCase = await runCase(
      { loadSession: true, mcpCapabilities: { http: false } },
      "ses_claude_identical_fallback",
    )
    expect(fallbackCase.policyFetches).toBe(1)
    expect(fallbackCase.journalEvents.filter((entry) => entry["event"] === "seed-context-bound")).toHaveLength(1)
    expect(fallbackCase.journalEvents.some((entry) => entry["event"] === "seed-budget-trimmed")).toBe(true)
    expect(fallbackCase.frames[0]?.params["systemPrompt"]).toBeUndefined()
    const fallbackPromptText = extractPromptText(fallbackCase.frames[1])
    expect(fallbackPromptText.length).toBeLessThanOrEqual(4_000)
    expect(fallbackPromptText).toContain("\\/plan")
    const fallbackHead = fallbackPromptText.slice(0, fallbackPromptText.indexOf("<native-delivery>\n"))
    expect(countOccurrences(fallbackHead, "[native role instructions")).toBe(1)
    expect(countOccurrences(fallbackHead, "[operator saved instructions")).toBe(1)
    const fallbackDelivery = parseDelivery(fallbackPromptText)
    expect(fallbackDelivery.find((row) => row["id"] === "msg_dup1")?.["text"]).toBe(sharedText)
    expect(fallbackDelivery.find((row) => row["id"] === "msg_dup2")?.["text"]).toBe(mirroredUser)
  })

  test("mode-settings rejects malformed custom-ID category:mode options and duplicate sibling options on session/set_mode", async () => {
    for (const variant of ["malformed-custom-mode", "duplicate-siblings"] as const) {
      const dir = scratchDir()
      const methods: string[] = []
      const stub: HarnessEngine = {
        alive: true,
        newSession: async () => {
          methods.push("session/new")
          return {
            sessionId: `stub-${variant}`,
            modes: {
              currentModeId: "plan",
              availableModes: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan" }],
            },
            configOptions: [
              { id: "session_mode", name: "Mode", category: "mode", type: "select", currentValue: "plan", options: [{ value: "agent", name: "Agent" }, { value: "plan", name: "Plan" }] },
              { id: "allow_all", name: "Permissions", category: "permissions", type: "select", currentValue: "on", options: [{ value: "on", name: "on" }, { value: "off", name: "off" }] },
            ],
          }
        },
        loadSession: async () => ({}),
        prompt: async () => {
          methods.push("session/prompt")
          return { stopReason: "end_turn", text: "ok", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => {
          methods.push("session/set_mode")
          if (variant === "malformed-custom-mode") {
            return {
              configOptions: [
                { id: "session_mode", name: "Mode", category: "mode", type: "select" },
                { id: "allow_all", name: "Permissions", category: "permissions", type: "select", currentValue: "off", options: [{ value: "on", name: "on" }, { value: "off", name: "off" }] },
              ],
            }
          }
          return {
            configOptions: [
              { id: "allow_all", name: "Permissions", category: "permissions", type: "select", currentValue: "off", options: [{ value: "on", name: "on" }, { value: "off", name: "off" }] },
              { id: "allow_all", name: "Permissions", category: "permissions", type: "select", currentValue: "on", options: [{ value: "on", name: "on" }, { value: "off", name: "off" }] },
            ],
          }
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }
      const driver = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd: dir,
        storage: memoryStore(),
        sessionParentage: rootParentage,
        roleScope: async () => ({ kind: "resolved", agent: "build", complete: true, rules: [
          { action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" },
        ] }),
        permissionBridge: { ask: async () => { throw new Error("unexpected permission request") } },
        spawnEngine: async () => stub,
      })
      cleanups.push(() => driver.close())
      const prompt = [userMsg("check mode validation")]
      const parts = await collect((await driver.doStream({
        prompt,
        headers: { "x-opencode-session-id": `ses_mode_reject_${variant}`, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
      })).stream)
      expect(partErrorText(parts)).not.toBe("")
      expect(methods).toContain("session/set_mode")
      expect(methods).not.toContain("session/prompt")
    }
  })

  test("legacy session/set_model and session/set_mode preserve model on wired onConfigResponse, non-Acp v1-session, contradicted mode acks, malformed model options, and same-chunk config_option_update", async () => {
    const dir = scratchDir()
    const peer = join(dir, "legacy-pass1-regressions.mjs")
    writeFileSync(peer, `
      import { createInterface } from "node:readline"
      const permissions = currentValue => ({ id: "allow_all", name: "Permissions", category: "permissions",
        type: "select", currentValue, options: ["on", "off"].map(value => ({ value, name: value })) })
      const modeOpt = currentValue => ({ id: "mode", name: "Mode", category: "mode",
        type: "select", currentValue, options: ["agent", "plan"].map(value => ({ value, name: value })) })
      const sessionId = "peer-legacy-pass1"
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line)
        if (id === undefined) continue
        const response = result => ({ jsonrpc: "2.0", id, result })
        if (method === "initialize") {
          console.log(JSON.stringify(response({ protocolVersion: 1, agentCapabilities: {} })))
        } else if (method === "session/new") {
          console.log(JSON.stringify(response({
            sessionId,
            models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }, { modelId: "m_bad", name: "MBad" }, { modelId: "m_chunk", name: "MChunk" }] },
            modes: { currentModeId: "plan", availableModes: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan" }] },
            configOptions: [modeOpt("plan"), permissions("on")],
          })))
        } else if (method === "session/set_mode") {
          const reportedMode = process.env.CONTRADICT_MODE === "1" ? "plan" : params.modeId
          console.log(JSON.stringify(response({ configOptions: [modeOpt(reportedMode), permissions("off")] })))
        } else if (method === "session/set_model" && params.modelId === "m_bad") {
          console.log(JSON.stringify(response({ configOptions: [{ id: "model", category: "model", type: "select" }, permissions("off")] })))
        } else if (method === "session/set_model" && params.modelId === "m_chunk") {
          const ack = response({ configOptions: [modeOpt("agent"), permissions("off")] })
          const update = { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions: [modeOpt("agent"), permissions("off")] } } }
          process.stdout.write(JSON.stringify(ack) + "\\n" + JSON.stringify(update) + "\\n")
        } else if (method === "session/set_model") {
          console.log(JSON.stringify(response({ configOptions: [permissions("off")] })))
        } else if (method === "session/prompt") {
          console.log(JSON.stringify(response({ stopReason: "end_turn" })))
        } else {
          console.log(JSON.stringify(response({})))
        }
      }
    `)

    // (a) Wired onConfigResponse + setConfigOption returns the exact merged object with model & configFrameOrder;
    // (b) Contradicted session/set_mode ack (mode:"plan" after requesting "agent") is NOT overwritten by applyMode;
    // (c) Malformed model option in session/set_model ack rejects fail-closed;
    // (d) Same-chunk non-model config_option_update preserves legacy model in update.configOptions.
    const receivedResponses: Array<{ readonly options: readonly ConfigOption[]; readonly response: object }> = []
    const receivedUpdates: Array<readonly ConfigOption[] | undefined> = []
    const acp = await Acp.spawn({
      argv: [process.execPath, peer],
      cwd: dir,
      env: { CONTRADICT_MODE: "1" },
      dialect: githubCopilotProfile.dialect,
      autoApprove: false,
      events: {
        onConfigResponse: (_sid, options, response) => {
          receivedResponses.push({ options, response })
        },
        onUpdate: (_sid, update) => {
          if (update.sessionUpdate === "config_option_update") receivedUpdates.push(update.configOptions)
        },
      },
    })
    cleanups.push(() => acp.close())
    const created = await acp.newSession(dir)

    // (b) Contradicted setMode keeps "plan" (never overwritten to "agent").
    await acp.setMode(created.sessionId, "agent")
    expect(receivedResponses.at(-1)?.options.find((o) => o.id === "mode")?.currentValue).toBe("plan")

    // (c) Malformed model option in set_model ack rejects fail-closed without mutating model.
    await expect(acp.setConfigOption(created.sessionId, "model", "m_bad")).rejects.toThrow(/malformed model option/)

    // (a) setConfigOption with wired onConfigResponse returns the exact merged response carrying model & frame order.
    const wiredResult = await acp.setConfigOption(created.sessionId, "model", "m2")
    expect(wiredResult).toBe(receivedResponses.at(-1)?.response)
    expect(configFrameOrder(wiredResult)).toBeGreaterThan(0)
    expect(wiredResult).toEqual({
      configOptions: [
        expect.objectContaining({ id: "model", currentValue: "m2" }),
        expect.objectContaining({ id: "allow_all", currentValue: "off" }),
      ],
    })

    // (d) Same-chunk non-model config_option_update after set_model preserves legacy model.
    await acp.setConfigOption(created.sessionId, "model", "m_chunk")
    expect(receivedUpdates.at(-1)).toEqual([
      expect.objectContaining({ id: "model", currentValue: "m_chunk" }),
      expect.objectContaining({ id: "mode", currentValue: "agent" }),
      expect.objectContaining({ id: "allow_all", currentValue: "off" }),
    ])
    await acp.close()

    // Full driver path for same-chunk non-model config_option_update after session/set_model:
    // sessionCatalogs.model is preserved and creationPolicy confirms "m_chunk".
    const storage = memoryStore()
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: dir,
      storage,
      sessionParentage: rootParentage,
      creationPolicy: { model: "m_chunk" },
      roleScope: async () => ({ kind: "resolved", agent: "build", complete: true, rules: [
        { action: "*", resource: "*", effect: "allow" }, { action: "shell", resource: "*", effect: "ask" },
      ] }),
      permissionBridge: { ask: async () => { throw new Error("unexpected permission request") } },
      spawnEngine: (input) => Acp.spawn({ ...input, argv: [process.execPath, peer], dialect: githubCopilotProfile.dialect, autoApprove: false }),
    })
    cleanups.push(() => driver.close())
    const prompt = [userMsg("confirm same-chunk model")]
    const parts = await collect((await driver.doStream({
      prompt,
      headers: { "x-opencode-session-id": "ses_legacy_same_chunk", [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      providerOptions: simulatedNativeIds(githubCopilotProfile.provider).providerOptions(prompt, { role: { agent: "build", system: "", updates: [] } }),
    })).stream)
    expect(partErrorText(parts)).toBe("")
    expect(parts.at(-1)?.type).toBe("finish")
    const saved = readSessionBindingDocument(storage.map.get("root-bindings/ses_legacy_same_chunk"))
    expect(saved.kind).toBe("ok")
    if (saved.kind === "ok" && saved.binding.kind === "owned-trajectory") {
      expect(saved.binding.creationApplied?.model).toBe("m_chunk")
    }

    // Non-Acp engine via wrapV1HarnessEngine: setModel returning non-model configOptions merges model into observed & returned options.
    const nonAcpEngine: HarnessEngine = {
      alive: true,
      newSession: async () => ({
        sessionId: "non-acp-leg",
        legacyModelFacet: true,
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
          { id: "allow_all", name: "Permissions", category: "permissions", type: "select", currentValue: "on", options: [{ value: "on", name: "on" }, { value: "off", name: "off" }] },
        ],
      }),
      loadSession: async () => ({}),
      prompt: async () => ({ stopReason: "end_turn", text: "ok", thoughts: "" }),
      cancel: async () => {},
      setMode: async () => ({}),
      setModel: async (_sid, modelId) =>
        modelId === "m_bad"
          ? { configOptions: [{ id: "model", category: "model", type: "select" }, { id: "allow_all", name: "Permissions", category: "permissions", type: "select", currentValue: "off", options: [{ value: "on", name: "on" }, { value: "off", name: "off" }] }] }
          : { configOptions: [{ id: "allow_all", name: "Permissions", category: "permissions", type: "select", currentValue: "off", options: [{ value: "on", name: "on" }, { value: "off", name: "off" }] }] },
      setConfigOption: async () => ({}),
      close: async () => {},
    }
    const wrapped = wrapV1HarnessEngine("NonAcp", nonAcpEngine)
    await wrapped.client.newSession({ cwd: dir })
    await expect(wrapped.client.setConfigOption({ sessionId: "non-acp-leg", configId: "model", type: "id", value: "m_bad" })).rejects.toThrow()
    let observedNonAcp: unknown
    const canonicalOpts = await wrapped.client.setConfigOption(
      { sessionId: "non-acp-leg", configId: "model", type: "id", value: "m2" },
      { route: "option", observe: (res) => { observedNonAcp = res } },
    )
    expect(canonicalOpts.find((o) => o.configId === "model")?.currentValue).toBe("m2")
    expect(canonicalOpts.find((o) => o.configId === "allow_all")?.currentValue).toBe("off")
    expect(observedNonAcp).toEqual({
      configOptions: [
        expect.objectContaining({ id: "model", currentValue: "m2" }),
        expect.objectContaining({ id: "allow_all", currentValue: "off" }),
      ],
    })
  })
})
