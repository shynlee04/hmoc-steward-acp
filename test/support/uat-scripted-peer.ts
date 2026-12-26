import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DEVIN_WIRE } from "./dialect-fixtures"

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
    versionOutput: "devin 3000.18.13-uat-fake", agentName: "devin", agentVersion: "3000.18.13-uat-fake",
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
  readonly cancelServerCloseWaitMs?: number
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
import { createHash } from "node:crypto"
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

const harnessId = ${JSON.stringify(row.harnessId)}
const cancelServerCloseWaitMs = ${JSON.stringify(opts.cancelServerCloseWaitMs ?? 1500)}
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
let mcpSeq = 100
const sessions = new Map()
const mcpBySession = new Map()
const announcedCommands = new Set()
const pendingPerm = new Map()
const pendingSlow = new Map()
const pendingPark = new Map()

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
const decodeBase64Json = (raw) => {
  const normalized = String(raw).replaceAll("-", "+").replaceAll("_", "/")
  return JSON.parse(Buffer.from(normalized, "base64").toString("utf8"))
}
const extractMcpText = (body) => {
  if (body?.error && typeof body.error.message === "string") return body.error.message
  const content = Array.isArray(body?.result?.content) ? body.result.content : []
  return content.map((item) => (item && typeof item.text === "string" ? item.text : "")).filter(Boolean).join("\\n")
}
const bridgeHeadersFor = (bridge) => {
  const headers = { "content-type": "application/json" }
  for (const h of Array.isArray(bridge.headers) ? bridge.headers : []) {
    if (h && typeof h.name === "string" && typeof h.value === "string") headers[h.name] = h.value
  }
  return headers
}
const emitDialectMcpToolCall = (sessionId, tcId, toolName, parsedArgs, style) => {
  if (harnessId === "antigravity") {
    const agyHex = createHash("sha256").update(sessionId).digest("hex").slice(0, 8)
    const agyRawArgs =
      parsedArgs && typeof parsedArgs === "object" && !Array.isArray(parsedArgs)
        ? { ...parsedArgs, toolSummary: "UAT summary for " + toolName }
        : parsedArgs
    if (style === "wrapper") {
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: tcId,
        name: "call_mcp_tool",
        kind: "other",
        title: "call_mcp_tool",
        status: "in_progress",
        rawInput: { ServerName: "opencode-bridge_" + agyHex, ToolName: toolName, Arguments: agyRawArgs },
      })
      return
    }
    const wireName = "mcp_opencode-bridge_" + agyHex + "_" + toolName
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: tcId,
      name: wireName,
      kind: "other",
      title: wireName,
      status: "in_progress",
      rawInput: agyRawArgs,
    })
    return
  }
  if (harnessId === "devin") {
    const wireName = "mcp__opencode-bridge__" + toolName
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: tcId,
      name: wireName,
      kind: "other",
      title: wireName,
      status: "in_progress",
      rawInput: parsedArgs,
      _meta: { [${JSON.stringify(DEVIN_WIRE.meta.eventType)}]: "mcp_tool_call" },
    })
    return
  }
  if (harnessId === "cursor") {
    const title = "opencode-bridge-" + toolName + ": " + toolName
    if (style === "title") {
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: tcId,
        kind: "other",
        title,
        status: "in_progress",
        rawInput: parsedArgs,
      })
      return
    }
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: tcId,
      name: "use_tool",
      kind: "other",
      title,
      status: "in_progress",
      rawInput: { variant: "MCPTool", server: "opencode-bridge", tool: toolName, arguments: parsedArgs },
      _meta: { "x.ai/tool": { name: "use_tool" } },
    })
    return
  }
  if (harnessId === "claude-acp") {
    const wireName = "mcp__opencode-bridge__" + toolName
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: tcId,
      name: wireName,
      kind: "other",
      title: wireName,
      status: "in_progress",
      rawInput: parsedArgs,
      _meta: { claudeCode: { toolName: wireName } },
    })
    return
  }
  if (harnessId === "github-copilot") {
    const copToolName = "opencode-bridge_" + toolName
    send({
      jsonrpc: "2.0",
      method: "github.com/copilot/sessionEvent",
      params: {
        sessionId,
        type: "tool.execution_start",
        data: { toolCallId: tcId, toolName: copToolName, mcpServerName: "opencode-bridge", mcpToolName: toolName },
      },
    })
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: tcId,
      kind: "other",
      title: copToolName,
      status: "in_progress",
      rawInput: parsedArgs,
    })
    return
  }
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: tcId,
    name: "mcp__opencode-bridge__" + toolName,
    kind: "other",
    title: "mcp__opencode-bridge__" + toolName,
    status: "in_progress",
    rawInput: parsedArgs,
  })
}
const parseLastDirective = (text) => {
  const re = /UAT_(RICH|ECHO|MCP_PROBE|RESOURCE|SLOW|QUOTA):([A-Za-z0-9_-]+)|UAT_PERM:(read|edit):([A-Za-z0-9_-]+):([^"\\\\|\\n]+)\\||UAT_(PARK_TOOL|PARK_HOLD|PARK_PARALLEL):([A-Za-z0-9_-]+):([A-Za-z0-9_.-]+):([A-Za-z0-9+/=_-]+)(?::(default|wrapper|title))?/g
  let last = null
  for (const m of text.matchAll(re)) {
    if (m[1]) last = { tag: m[1], nonce: m[2] }
    else if (m[3]) last = { tag: "PERM", kind: m[3], nonce: m[4], path: m[5].trim() }
    else if (m[6]) last = { tag: m[6], nonce: m[7], toolName: m[8], argsB64: m[9], style: m[10] ?? "default" }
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
    const parked = pendingPark.get(sessionId)
    if (parked) {
      parked.finishCancel()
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
        const devinListTcId = harnessId === "devin" ? "tc_list_" + dir.nonce : null
        if (devinListTcId !== null) {
          update(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: devinListTcId,
            name: "mcp_list_tools",
            kind: "other",
            title: "mcp_list_tools",
            status: "in_progress",
            rawInput: { server_name: "opencode-bridge" },
          })
        }
        try {
          const resp = await fetch(bridge.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) })
          const body = await resp.json()
          const toolNames = (Array.isArray(body?.result?.tools) ? body.result.tools : []).map((t) => (t && typeof t.name === "string" ? t.name : "")).filter(Boolean)
          if (devinListTcId !== null) {
            update(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: devinListTcId,
              status: "completed",
              rawOutput: { tools: toolNames },
            })
          }
          logEvent({ event: "mcp_tools_list", sessionId, nonce: dir.nonce, url: bridge.url, status: resp.status, toolNames })
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "MCP_PROBE:" + dir.nonce + ":" + toolNames.join(",") } })
        } catch (err) {
          if (devinListTcId !== null) {
            update(sessionId, {
              sessionUpdate: "tool_call_update",
              toolCallId: devinListTcId,
              status: "failed",
              rawOutput: String(err),
            })
          }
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
    if (dir?.tag === "PARK_TOOL" || dir?.tag === "PARK_HOLD" || dir?.tag === "PARK_PARALLEL") {
      const servers = mcpBySession.get(sessionId) ?? []
      const bridge = servers.find((e) => e && e.type === "http" && typeof e.url === "string" && e.name === "opencode-bridge")
      let parsedArgs = {}
      try { parsedArgs = decodeBase64Json(dir.argsB64) } catch {}
      const tcId = (dir.tag === "PARK_HOLD" ? "tc_park_hold_" : dir.tag === "PARK_PARALLEL" ? "tc_park_par_" : "tc_park_") + dir.nonce
      const foreignParTcId = dir.tag === "PARK_PARALLEL" ? "tc_foreign_par_" + dir.nonce : null
      const ac = new AbortController()
      let resolveHttpDone = () => {}
      const httpDonePromise = new Promise((resolve) => { resolveHttpDone = resolve })
      let httpDoneSignaled = false
      const isCancelCorrelatedHttpClose = (status, body, text) =>
        status === 499 ||
        (status === 200 &&
          body?.result?.isError === true &&
          /\\b(?:terminated|cancelled|canceled|closed)\\b/i.test(text))
      const extractErrorCode = (err) => {
        if (err && typeof err === "object") {
          if (typeof err.code === "string" && err.code.length > 0) return err.code
          if (err.cause && typeof err.cause === "object" && typeof err.cause.code === "string" && err.cause.code.length > 0) {
            return err.cause.code
          }
        }
        return ""
      }
      const isEstablishedServerCloseError = (err) => {
        const code = extractErrorCode(err).toUpperCase()
        const msg = err instanceof Error ? err.message : String(err)
        if (
          code === "ECONNREFUSED" ||
          code === "ENOTFOUND" ||
          code === "EHOSTUNREACH" ||
          code === "EAI_AGAIN" ||
          code === "ETIMEDOUT" ||
          code === "ENETUNREACH" ||
          code === "ECONNABORTED" ||
          /\\b(?:ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|Unable to connect|ConnectionRefused)\\b/i.test(msg)
        ) {
          return false
        }
        if (
          code === "ECONNRESET" ||
          code === "ERR_HTTP_SOCKET_CLOSED" ||
          code === "UND_ERR_SOCKET" ||
          code === "EPIPE" ||
          code === "ERR_STREAM_PREMATURE_CLOSE"
        ) {
          return true
        }
        return /\\b(?:ECONNRESET|ERR_HTTP_SOCKET_CLOSED|UND_ERR_SOCKET|socket hang up|socket connection was closed|premature close)\\b/i.test(msg)
      }
      const entry = {
        promptId: id,
        nonce: dir.nonce,
        ac,
        settled: false,
        cancelReceived: false,
        httpResponseStatus: null,
        httpParseError: null,
        httpTransportError: null,
        serverCloseObserved: false,
        httpCompleted: false,
        httpAbortedByPeer: false,
        cancelScheduled: false,
        waitForCancelTimer: null,
        httpClosedByServer: () => entry.cancelReceived && entry.serverCloseObserved && !entry.httpAbortedByPeer,
        markHttpDone: () => {
          entry.httpCompleted = true
          if (!httpDoneSignaled) {
            httpDoneSignaled = true
            resolveHttpDone(true)
          }
        },
        finalizeCancel: () => {
          if (entry.settled || !entry.cancelReceived) return
          if (entry.waitForCancelTimer !== null) {
            clearTimeout(entry.waitForCancelTimer)
            entry.waitForCancelTimer = null
          }
          entry.settled = true
          pendingPark.delete(sessionId)
          logEvent({
            event: "mcp_park_cancelled",
            sessionId,
            nonce: dir.nonce,
            cancelReceived: entry.cancelReceived,
            httpResponseStatus: entry.httpResponseStatus,
            httpParseError: entry.httpParseError,
            httpTransportError: entry.httpTransportError,
            httpClosedByServer: entry.httpClosedByServer(),
            httpAbortedByPeer: entry.httpAbortedByPeer,
          })
          send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } })
        },
        settleNonCancelError: (status, text, ackDetail) => {
          if (entry.settled) return
          if (entry.waitForCancelTimer !== null) {
            clearTimeout(entry.waitForCancelTimer)
            entry.waitForCancelTimer = null
          }
          entry.settled = true
          pendingPark.delete(sessionId)
          logEvent({
            event: "mcp_tool_call",
            sessionId,
            nonce: dir.nonce,
            toolName: dir.toolName,
            status,
            isError: true,
            text,
            cancelReceived: entry.cancelReceived,
            httpResponseStatus: entry.httpResponseStatus,
            httpParseError: entry.httpParseError,
            httpTransportError: entry.httpTransportError,
            httpClosedByServer: false,
            httpAbortedByPeer: entry.httpAbortedByPeer,
          })
          update(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: tcId,
            status: "failed",
            rawOutput: text,
          })
          update(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "PARK_ACK:" + dir.nonce + ":isError=true:" + ackDetail },
          })
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
        },
        finishCancel: () => {
          entry.cancelReceived = true
          if (entry.waitForCancelTimer !== null) {
            clearTimeout(entry.waitForCancelTimer)
            entry.waitForCancelTimer = null
          }
          if (entry.settled || entry.cancelScheduled) return
          entry.cancelScheduled = true
          if (entry.serverCloseObserved || entry.httpCompleted) {
            entry.finalizeCancel()
            return
          }
          const timer = setTimeout(() => {
            if (entry.settled) return
            if (!entry.serverCloseObserved && !entry.httpCompleted) {
              entry.httpAbortedByPeer = true
              if (!ac.signal.aborted) ac.abort()
            }
            entry.finalizeCancel()
          }, cancelServerCloseWaitMs)
          timer.unref?.()
          httpDonePromise.then(() => {
            clearTimeout(timer)
            entry.finalizeCancel()
          })
        },
      }
      pendingPark.set(sessionId, entry)
      void (async () => {
        if (!bridge) {
          if (entry.settled) return
          entry.settled = true
          pendingPark.delete(sessionId)
          logEvent({ event: "mcp_tool_call", sessionId, nonce: dir.nonce, toolName: dir.toolName, status: 0, isError: true, text: "no opencode-bridge" })
          update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PARK_ACK:" + dir.nonce + ":isError=true:no-bridge" } })
          send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
          return
        }
        if (foreignParTcId !== null) {
          update(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: foreignParTcId,
            name: "run_command",
            kind: "execute",
            title: "Run parallel command",
            status: "in_progress",
            rawInput: { CommandLine: "echo parallel-" + dir.nonce },
          })
        }
        emitDialectMcpToolCall(sessionId, tcId, dir.toolName, parsedArgs, dir.style)
        const headers = bridgeHeadersFor(bridge)
        const rpcBody = JSON.stringify({
          jsonrpc: "2.0",
          id: ++mcpSeq,
          method: "tools/call",
          params: { name: dir.toolName, arguments: parsedArgs },
        })
        const reqPromise = fetch(bridge.url, { method: "POST", headers, body: rpcBody, signal: ac.signal })
        if (dir.tag === "PARK_HOLD" && slowReadyPath) {
          writeFileSync(slowReadyPath, dir.nonce + "\\n")
        }
        let resp
        let rawText
        try {
          resp = await reqPromise
          entry.httpResponseStatus = resp.status
          rawText = await resp.text()
        } catch (err) {
          if (entry.settled || entry.httpAbortedByPeer || ac.signal.aborted) return
          entry.httpTransportError = err instanceof Error ? err.message : String(err)
          const serverSevered = isEstablishedServerCloseError(err)
          if (serverSevered) entry.serverCloseObserved = true
          entry.markHttpDone()
          if (dir.tag === "PARK_HOLD") {
            if (entry.cancelReceived) {
              entry.finalizeCancel()
              return
            }
            if (serverSevered) {
              entry.waitForCancelTimer = setTimeout(() => {
                entry.waitForCancelTimer = null
                entry.settleNonCancelError(-1, entry.httpTransportError ?? "transport-error", "fetch-error")
              }, cancelServerCloseWaitMs)
              entry.waitForCancelTimer.unref?.()
              return
            }
            entry.settleNonCancelError(-1, entry.httpTransportError ?? "transport-error", "fetch-error")
            return
          }
          entry.settleNonCancelError(-1, entry.httpTransportError ?? "transport-error", "fetch-error")
          return
        }
        let body
        try {
          body = JSON.parse(rawText)
        } catch (parseErr) {
          entry.httpParseError = parseErr instanceof Error ? parseErr.message : String(parseErr)
          entry.markHttpDone()
          if (entry.cancelReceived) {
            entry.finalizeCancel()
            return
          }
          entry.settleNonCancelError(resp.status, entry.httpParseError, "parse-error")
          return
        }
        const isError = body?.result?.isError === true || Boolean(body?.error) || resp.status >= 400
        const text = extractMcpText(body)
        if (dir.tag === "PARK_HOLD") {
          const cancelClose = isCancelCorrelatedHttpClose(resp.status, body, text)
          if (cancelClose) entry.serverCloseObserved = true
          entry.markHttpDone()
          if (entry.cancelReceived) {
            entry.finalizeCancel()
            return
          }
          if (cancelClose) {
            entry.waitForCancelTimer = setTimeout(() => {
              entry.waitForCancelTimer = null
              entry.settleNonCancelError(resp.status, text || ("http-" + resp.status), "http-" + resp.status)
            }, cancelServerCloseWaitMs)
            entry.waitForCancelTimer.unref?.()
            return
          }
        } else {
          entry.markHttpDone()
        }
        if (entry.settled) return
        entry.settled = true
        pendingPark.delete(sessionId)
        logEvent({
          event: "mcp_tool_call",
          sessionId,
          nonce: dir.nonce,
          toolName: dir.toolName,
          status: resp.status,
          isError,
          text,
          cancelReceived: entry.cancelReceived,
          httpResponseStatus: entry.httpResponseStatus,
          httpParseError: entry.httpParseError,
          httpTransportError: entry.httpTransportError,
          httpClosedByServer: false,
          httpAbortedByPeer: entry.httpAbortedByPeer,
        })
        const antigravityCompletedError = isError && harnessId === "antigravity"
        update(sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: tcId,
          status: antigravityCompletedError ? "completed" : (isError ? "failed" : "completed"),
          rawOutput: text,
          ...(antigravityCompletedError
            ? { content: [{ type: "content", content: { type: "text", text } }] }
            : {}),
        })
        if (foreignParTcId !== null) {
          const parOut = "parallel-cmd-ok-" + dir.nonce
          update(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: foreignParTcId,
            status: "completed",
            rawOutput: parOut,
            content: [{ type: "content", content: { type: "text", text: parOut } }],
          })
          update(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "PARK_PAR_ACK:" + dir.nonce + ":isError=" + String(isError) + ":" + text.slice(0, 120) },
          })
        } else {
          update(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "PARK_ACK:" + dir.nonce + ":isError=" + String(isError) + ":" + text.slice(0, 120) },
          })
        }
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
      })()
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
