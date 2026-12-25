import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export type UatHarnessId = "devin" | "antigravity" | "claude-acp" | "cursor" | "github-copilot"

export interface UatSelectOption { readonly value: string; readonly name: string }
export interface UatFacetSpec {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly currentValue: string
  readonly options: readonly UatSelectOption[]
}

export interface UatProviderRow {
  readonly harnessId: UatHarnessId
  readonly providerID: string
  readonly peerFilename: string
  readonly versionOutput: string
  readonly agentName: string
  readonly agentVersion: string
  readonly currentModeId: string
  readonly availableModes: readonly { readonly id: string; readonly name: string }[]
  readonly modelId: string
  readonly modelName: string
  readonly extraModels?: readonly UatSelectOption[]
  readonly effortOption?: UatFacetSpec
  readonly effortlessModelIds?: readonly string[]
  readonly permissionsOption?: UatFacetSpec
  readonly vendorModels?: readonly { readonly modelId: string; readonly name: string }[]
  readonly emitAuthStatusOnInit?: boolean
  readonly mcpHttp: boolean
}

export const UAT_PROVIDER_ROWS: readonly UatProviderRow[] = [
  {
    harnessId: "devin", providerID: "devin", peerFilename: "devin-uat-fake.mjs",
    versionOutput: "devin 3000.17.27-uat-fake", agentName: "devin", agentVersion: "3000.17.27-uat-fake",
    currentModeId: "accept-edits",
    availableModes: [{ id: "accept-edits", name: "Accept Edits" }, { id: "smart", name: "Smart" }],
    modelId: "swe-2.0", modelName: "SWE 2.0 UAT",
    effortOption: { id: "thought_level", name: "Thinking", category: "thought_level", currentValue: "high", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
    mcpHttp: true,
  },
  {
    harnessId: "antigravity", providerID: "antigravity",
    // Basename `agy-*` activates the standalone `agy acp` argv contract.
    peerFilename: "agy-uat-fake.mjs",
    versionOutput: "agy 1.6.4-uat-fake", agentName: "antigravity", agentVersion: "1.6.4-uat-fake",
    currentModeId: "default", availableModes: [{ id: "default", name: "Default" }],
    modelId: "gemini-4-neon", modelName: "Gemini 4 Neon UAT",
    extraModels: [{ value: "gemini-pro-orchestrator", name: "Gemini Pro Orchestrator UAT" }],
    effortOption: { id: "thinking_level", name: "Thinking Level", category: "thought_level", currentValue: "high", options: [{ value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }] },
    effortlessModelIds: ["gemini-pro-orchestrator"],
    vendorModels: [
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon High" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon XHigh" },
      { modelId: "gemini-pro-orchestrator", name: "Gemini Pro Orchestrator UAT" },
    ],
    mcpHttp: true,
  },
  {
    harnessId: "claude-acp", providerID: "claude-acp", peerFilename: "claude-acp-uat-fake.mjs",
    versionOutput: "claude-agent-acp 0.118.1-uat-fake", agentName: "claude-agent-acp", agentVersion: "0.118.1-uat-fake",
    currentModeId: "default",
    availableModes: [{ id: "default", name: "Default" }, { id: "auto", name: "Auto" }],
    modelId: "claude-opus-4-6", modelName: "Claude Opus 4.6 UAT",
    effortOption: { id: "effort", name: "Effort", category: "thought_level", currentValue: "high", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
    emitAuthStatusOnInit: true, mcpHttp: true,
  },
  {
    harnessId: "cursor", providerID: "cursor", peerFilename: "cursor-agent-uat-fake.mjs",
    versionOutput: "cursor-agent 2026.12.10-uat-fake", agentName: "cursor", agentVersion: "2026.12.10-uat-fake",
    currentModeId: "agent",
    availableModes: [{ id: "agent", name: "Agent" }, { id: "default", name: "Default" }],
    modelId: "composer-2-fast[thinking=high]", modelName: "Composer 2 Fast High UAT",
    mcpHttp: true,
  },
  {
    harnessId: "github-copilot", providerID: "github-copilot-acp", peerFilename: "copilot-uat-fake.mjs",
    versionOutput: "copilot 1.0.129-uat-fake", agentName: "github-copilot", agentVersion: "1.0.129-uat-fake",
    currentModeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    availableModes: [
      { id: "https://agentclientprotocol.com/protocol/session-modes#agent", name: "Agent" },
      { id: "default", name: "Default" },
    ],
    modelId: "gpt-5.4", modelName: "GPT 5.4 UAT",
    effortOption: { id: "reasoning_effort", name: "Reasoning Effort", category: "thought_level", currentValue: "high", options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
    permissionsOption: { id: "allow_all", name: "Allow All", category: "permissions", currentValue: "off", options: [{ value: "off", name: "Off" }, { value: "on", name: "On" }] },
    mcpHttp: true,
  },
] as const

export interface UatPeerScriptOptions {
  readonly row: UatProviderRow
  readonly logPath: string
  readonly statePath?: string
  readonly slowReadyPath?: string
  readonly resourceFixturePath?: string
  readonly zeroModels?: boolean
}

const peerShebang = (): string => (/\s/.test(process.execPath) ? "#!/usr/bin/env bun" : `#!${process.execPath}`)

export const buildUatPeerScript = (opts: UatPeerScriptOptions): string => {
  const { row } = opts
  const slug = row.harnessId.replaceAll("-", "_")
  const modelChoices: readonly UatSelectOption[] = [
    { value: row.modelId, name: row.modelName },
    ...(row.extraModels ?? []),
  ]
  return `${peerShebang()}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

if (process.argv.includes("--version") || process.argv.includes("-v") || process.argv.includes("-V")) {
  console.log(${JSON.stringify(row.versionOutput)})
  process.exit(0)
}

const send = (frame) => { process.stdout.write(JSON.stringify(frame) + "\\n") }
const update = (sessionId, payload) => { send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: payload } }) }
const logEvent = (entry) => {
  appendFileSync(${JSON.stringify(opts.logPath)}, JSON.stringify({ harness: ${JSON.stringify(row.harnessId)}, ...entry }) + "\\n")
}

const availableModes = ${JSON.stringify(row.availableModes)}
const modelChoices = ${JSON.stringify(modelChoices)}
const effortSpec = ${JSON.stringify(row.effortOption ?? null)}
const effortlessModelIds = new Set(${JSON.stringify(row.effortlessModelIds ?? [])})
const permissionsSpec = ${JSON.stringify(row.permissionsOption ?? null)}
const vendorModels = ${JSON.stringify(opts.zeroModels === true ? null : (row.vendorModels ?? null))}
const zeroModels = ${JSON.stringify(opts.zeroModels === true)}
const emitAuthStatusOnInit = ${JSON.stringify(row.emitAuthStatusOnInit === true)}
const mcpHttp = ${JSON.stringify(row.mcpHttp)}
const statePath = ${JSON.stringify(opts.statePath ?? null)}
const slowReadyPath = ${JSON.stringify(opts.slowReadyPath ?? null)}
const resourceFixturePath = ${JSON.stringify(opts.resourceFixturePath ?? null)}

const defaultMode = ${JSON.stringify(row.currentModeId)}
const defaultModel = ${JSON.stringify(row.modelId)}
const defaultEffort = effortSpec ? effortSpec.currentValue : null
const defaultPermissions = permissionsSpec ? permissionsSpec.currentValue : null

let srvSeq = 9000
const sessions = new Map()
const mcpBySession = new Map()
const announcedCommands = new Set()
const pendingPerm = new Map()
const pendingSlow = new Map()

const readPersisted = () => {
  if (!statePath || !existsSync(statePath)) return { seq: 0, sessions: {} }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"))
    if (parsed && typeof parsed === "object") {
      return {
        seq: typeof parsed.seq === "number" ? parsed.seq : 0,
        sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
      }
    }
  } catch {}
  return { seq: 0, sessions: {} }
}
const persistState = (nextSeq) => {
  if (!statePath) return
  const existing = readPersisted()
  const merged = { ...existing.sessions }
  for (const [sid, st] of sessions.entries()) merged[sid] = st
  writeFileSync(statePath, JSON.stringify({ seq: Math.max(existing.seq, nextSeq), sessions: merged }) + "\\n", "utf8")
}
const loadKnownSession = (sessionId) => {
  if (sessions.has(sessionId)) return sessions.get(sessionId)
  const persisted = readPersisted().sessions[sessionId]
  if (persisted && typeof persisted === "object") {
    const restored = {
      mode: typeof persisted.mode === "string" ? persisted.mode : defaultMode,
      model: typeof persisted.model === "string" ? persisted.model : defaultModel,
      effort: typeof persisted.effort === "string" ? persisted.effort : defaultEffort,
      permissions: typeof persisted.permissions === "string" ? persisted.permissions : defaultPermissions,
    }
    sessions.set(sessionId, restored)
    return restored
  }
  return null
}
const stateFor = (sessionId) => loadKnownSession(sessionId) ?? { mode: defaultMode, model: defaultModel, effort: defaultEffort, permissions: defaultPermissions }

let seq = readPersisted().seq
const buildModes = (st) => ({ currentModeId: st.mode, availableModes })
const currentVendorModelId = (st) =>
  effortlessModelIds.has(st.model) || !effortSpec || !st.effort ? st.model : st.model + "-" + st.effort
const buildConfigOptions = (st) => {
  const options = [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: st.mode, options: availableModes.map((m) => ({ value: m.id, name: m.name })) }]
  if (!zeroModels) options.push({ id: "model", name: "Model", category: "model", type: "select", currentValue: st.model, options: modelChoices })
  if (!zeroModels && effortSpec && !effortlessModelIds.has(st.model)) {
    options.push({ id: effortSpec.id, name: effortSpec.name, category: effortSpec.category, type: "select", currentValue: st.effort, options: effortSpec.options })
  }
  if (permissionsSpec) {
    options.push({ id: permissionsSpec.id, name: permissionsSpec.name, category: permissionsSpec.category, type: "select", currentValue: st.permissions, options: permissionsSpec.options })
  }
  return options
}
const sanitizeMcpList = (raw) =>
  Array.isArray(raw)
    ? raw.map((e) => ({
        name: e && typeof e.name === "string" ? e.name : "",
        type: e && typeof e.type === "string" ? e.type : "",
        url: e && typeof e.url === "string" ? e.url : "",
        hasAuth: Array.isArray(e?.headers) && e.headers.some((h) => String(h?.name ?? "").toLowerCase() === "authorization"),
      }))
    : []
const extractText = (params) =>
  (Array.isArray(params?.prompt) ? params.prompt : [])
    .map((b) => (b && typeof b === "object" && typeof b.text === "string" ? b.text : ""))
    .join("\\n")
const parseLastDirective = (text) => {
  const re = /UAT_(RICH|ECHO|MCP_PROBE|RESOURCE|SLOW|QUOTA):([A-Za-z0-9_-]+)|UAT_PERM:(read|edit):([A-Za-z0-9_-]+):([^"\\\\|\\n]+)\\|/g
  let last = null
  for (const m of text.matchAll(re)) {
    last = m[1] ? { tag: m[1], nonce: m[2] } : { tag: "PERM", kind: m[3], nonce: m[4], path: m[5].trim() }
  }
  return last
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on("line", (line) => {
  const trimmed = line.trim()
  if (trimmed === "") return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }
  const { id, method } = msg
  const params = msg.params ?? {}

  if (method === undefined && id !== undefined && pendingPerm.has(id)) {
    const w = pendingPerm.get(id)
    pendingPerm.delete(id)
    const outcome = msg.result && typeof msg.result === "object" ? msg.result.outcome : null
    const optionId = outcome && typeof outcome.optionId === "string" ? outcome.optionId : null
    const outcomeKind = outcome && typeof outcome.outcome === "string" ? outcome.outcome : null
    logEvent({ event: "permission_reply", sessionId: w.sessionId, nonce: w.nonce, path: w.path, optionId, outcomeKind, hasError: Boolean(msg.error) })
    const allowed = optionId === "perm-allow-once" || optionId === "perm-allow-always"
    update(w.sessionId, { sessionUpdate: "tool_call_update", toolCallId: w.toolCallId, status: allowed ? "completed" : "failed", rawOutput: allowed ? "allowed" : "rejected" })
    update(w.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PERM_ACK:" + w.nonce + ":" + (optionId ?? outcomeKind ?? "error") } })
    send({ jsonrpc: "2.0", id: w.promptId, result: { stopReason: "end_turn" } })
    return
  }

  if (method === "initialize") {
    if (emitAuthStatusOnInit) send({ jsonrpc: "2.0", method: "_auth/status_update", params: { authStatus: "authenticated" } })
    send({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: ${JSON.stringify(row.agentName)}, version: ${JSON.stringify(row.agentVersion)} },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: mcpHttp, sse: false }, sessionCapabilities: { close: {} } },
      },
    })
    return
  }

  if (method === "session/new") {
    seq = Math.max(seq, readPersisted().seq) + 1
    const sessionId = "uat_${slug}_" + String(seq)
    const st = { mode: defaultMode, model: defaultModel, effort: defaultEffort, permissions: defaultPermissions }
    sessions.set(sessionId, st)
    persistState(seq)
    const servers = Array.isArray(params.mcpServers) ? params.mcpServers : []
    mcpBySession.set(sessionId, servers)
    logEvent({ event: "session_new", sessionId, mcpServers: sanitizeMcpList(servers) })
    const result = { sessionId, modes: buildModes(st), configOptions: buildConfigOptions(st) }
    if (vendorModels) result.models = { currentModelId: currentVendorModelId(st), availableModels: vendorModels }
    send({ jsonrpc: "2.0", id, result })
    return
  }

  if (method === "session/load") {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : ""
    const st = loadKnownSession(sessionId)
    if (!st) {
      logEvent({ event: "session_load", sessionId, known: false, rejected: true })
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown sessionId for session/load" } })
      return
    }
    if (Array.isArray(params.mcpServers)) mcpBySession.set(sessionId, params.mcpServers)
    const activeEffort = effortlessModelIds.has(st.model) ? null : st.effort
    logEvent({ event: "session_load", sessionId, known: true, model: st.model, effort: activeEffort, mcpServers: sanitizeMcpList(params.mcpServers) })
    const result = { modes: buildModes(st), configOptions: buildConfigOptions(st) }
    if (vendorModels) result.models = { currentModelId: currentVendorModelId(st), availableModels: vendorModels }
    send({ jsonrpc: "2.0", id, result })
    return
  }

  if (method === "session/set_mode") {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "unknown"
    const st = stateFor(sessionId)
    if (typeof params.modeId === "string" && params.modeId.length > 0) st.mode = params.modeId
    sessions.set(sessionId, st)
    persistState(seq)
    update(sessionId, { sessionUpdate: "current_mode_update", currentModeId: st.mode })
    send({ jsonrpc: "2.0", id, result: {} })
    return
  }

  if (method === "session/set_config_option") {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "unknown"
    const st = stateFor(sessionId)
    const configId = typeof params.configId === "string" ? params.configId : ""
    const raw = params.value
    const value = typeof raw === "boolean" ? (raw ? "on" : "off") : typeof raw === "string" ? raw : undefined
    logEvent({ event: "set_config_option", sessionId, configId, value: value ?? null })
    if (value !== undefined) {
      if (configId === "mode") st.mode = value
      else if (configId === "model") st.model = value
      else if (effortSpec && configId === effortSpec.id) st.effort = value
      else if (permissionsSpec && configId === permissionsSpec.id) st.permissions = value
    }
    sessions.set(sessionId, st)
    persistState(seq)
    send({ jsonrpc: "2.0", id, result: { configOptions: buildConfigOptions(st) } })
    return
  }

  if (method === "session/close") {
    logEvent({ event: "session_close", sessionId: typeof params.sessionId === "string" ? params.sessionId : "unknown" })
    send({ jsonrpc: "2.0", id, result: {} })
    return
  }

  if (method === "session/cancel") {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "unknown"
    logEvent({ event: "session_cancel", sessionId })
    const slow = pendingSlow.get(sessionId)
    if (slow) {
      pendingSlow.delete(sessionId)
      send({ jsonrpc: "2.0", id: slow.promptId, result: { stopReason: "cancelled" } })
    }
    return
  }

  if (method === "session/prompt") {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "unknown"
    const st = stateFor(sessionId)
    const promptText = extractText(params)
    const activeEffort = effortlessModelIds.has(st.model) ? null : st.effort
    const dir = parseLastDirective(promptText)
    logEvent({ event: "session_prompt", sessionId, model: st.model, effort: activeEffort, nonce: dir?.nonce ?? null })
    if (!announcedCommands.has(sessionId)) {
      announcedCommands.add(sessionId)
      update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] })
    }
    if (promptText.trim() === "/compact") {
      update(sessionId, { sessionUpdate: "compaction_update", status: "completed", summary: "UAT compacted summary" })
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "UAT compacted summary" } })
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
      return
    }
    if (dir?.tag === "RICH") {
      const tcId = "tc_rich_" + dir.nonce
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking for " + dir.nonce } })
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: tcId, kind: "read", title: "Inspect fixture", status: "in_progress", rawInput: { path: "README.md" } })
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: tcId, status: "completed", rawOutput: "tool-ok-" + dir.nonce, content: [{ type: "content", content: { type: "text", text: "tool-ok-" + dir.nonce } }] })
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RICH_ACK:" + dir.nonce + "|model=" + st.model + "|effort=" + (activeEffort ?? "none") } })
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
      return
    }
    if (dir?.tag === "MCP_PROBE") {
      const servers = mcpBySession.get(sessionId) ?? []
      const bridge = servers.find((e) => e && e.type === "http" && typeof e.url === "string" && e.name === "opencode-bridge")
      void (async () => {
        if (!bridge) {
          logEvent({ event: "mcp_tools_list", sessionId, nonce: dir.nonce, url: null, status: 0, toolNames: [] })
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "MCP_PROBE:" + dir.nonce + ":none" } })
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
          return
        }
        const headers = { "content-type": "application/json" }
        for (const h of Array.isArray(bridge.headers) ? bridge.headers : []) {
          if (h && typeof h.name === "string" && typeof h.value === "string") headers[h.name] = h.value
        }
        try {
          const resp = await fetch(bridge.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) })
          const body = await resp.json()
          const toolNames = (Array.isArray(body?.result?.tools) ? body.result.tools : []).map((t) => (t && typeof t.name === "string" ? t.name : "")).filter(Boolean)
          logEvent({ event: "mcp_tools_list", sessionId, nonce: dir.nonce, url: bridge.url, status: resp.status, toolNames })
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "MCP_PROBE:" + dir.nonce + ":" + toolNames.join(",") } })
        } catch (err) {
          logEvent({ event: "mcp_tools_list", sessionId, nonce: dir.nonce, url: bridge.url, status: -1, toolNames: [], error: String(err) })
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "MCP_PROBE:" + dir.nonce + ":error" } })
        }
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
      })()
      return
    }
    if (dir?.tag === "PERM") {
      const tcId = "tc_perm_" + dir.nonce
      const srvId = ++srvSeq
      pendingPerm.set(srvId, { promptId: id, sessionId, toolCallId: tcId, nonce: dir.nonce, path: dir.path })
      const toolCall = { toolCallId: tcId, kind: dir.kind, title: "Access " + dir.kind, status: "in_progress", rawInput: { path: dir.path }, locations: [{ path: dir.path }] }
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall })
      send({
        jsonrpc: "2.0", id: srvId, method: "session/request_permission",
        params: {
          sessionId, toolCall,
          options: [
            { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
            { optionId: "perm-reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      })
      return
    }
    if (dir?.tag === "RESOURCE" && resourceFixturePath) {
      const fixture = JSON.parse(readFileSync(resourceFixturePath, "utf8"))
      const tcId = "tc_res_" + dir.nonce
      update(sessionId, { sessionUpdate: "usage_update", used: 320, size: 100000 })
      update(sessionId, { sessionUpdate: "tool_call", toolCallId: tcId, kind: "read", title: "Read resource", status: "in_progress", rawInput: { path: "resource.txt" } })
      update(sessionId, {
        sessionUpdate: "tool_call_update", toolCallId: tcId, status: "completed",
        content: [{ type: "content", content: { type: "resource", resource: { uri: fixture.uri, mimeType: "text/plain", text: fixture.text } } }],
      })
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RES_ACK:" + dir.nonce } })
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
      return
    }
    if (dir?.tag === "SLOW") {
      pendingSlow.set(sessionId, { promptId: id, nonce: dir.nonce })
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SLOW_STARTED:" + dir.nonce } })
      if (slowReadyPath) writeFileSync(slowReadyPath, dir.nonce + "\\n")
      return
    }
    if (dir?.tag === "QUOTA") {
      logEvent({ event: "quota_error", sessionId, nonce: dir.nonce })
      send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Usage quota exceeded: rate limit reached" } })
      return
    }
    if (dir?.tag === "ECHO") {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ECHO:" + dir.nonce + "|model=" + st.model + "|effort=" + (activeEffort ?? "none") } })
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
      return
    }
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FALLBACK_ACK" } })
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
    return
  }

  if (id !== undefined) send({ jsonrpc: "2.0", id, result: {} })
})
`
}

export const writeUatPeerScript = (dir: string, opts: UatPeerScriptOptions): string => {
  const target = join(dir, opts.row.peerFilename)
  writeFileSync(target, buildUatPeerScript(opts), "utf8")
  chmodSync(target, 0o755)
  return target
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value !== "object" || value === null || Array.isArray(value) ? undefined : Object.fromEntries(Object.entries(value))

export const readUatPeerLog = (logPath: string): readonly Record<string, unknown>[] => {
  if (!existsSync(logPath)) return []
  const entries: Record<string, unknown>[] = []
  for (const rawLine of readFileSync(logPath, "utf8").split("\n")) {
    const trimmed = rawLine.trim()
    if (trimmed === "") continue
    const parsed = asRecord(JSON.parse(trimmed))
    if (parsed !== undefined) entries.push(parsed)
  }
  return entries
}
