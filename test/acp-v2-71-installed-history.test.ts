// Opt-in N5 installed-host S8 history verification suite across all 5 active providers.
// Inert unless HMOC_S8_CANDIDATE is explicitly set to the verified absolute snapshot path.
// Warm-reload proof is a separate opt-in: HMOC_WARM_PREVIOUS plus HMOC_S8_CANDIDATE (optional HMOC_WARM_BROKEN).
// Zero DB reads/writes, zero paid vendor probes; drives real installed OpenCode 2.6.7 HTTP API
// against an isolated allowlisted environment and local scripted ACP stdio peers across restart.
import { describe, expect, test } from "bun:test"
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve, sep } from "node:path"

const CANDIDATE = process.env["HMOC_S8_CANDIDATE"]?.trim() ?? ""
const EXPECTED_CANDIDATE = process.env["HMOC_S8_EXPECTED_CANDIDATE"]?.trim() ?? ""
const OPTED_IN = CANDIDATE.length > 0
const PREVIOUS = process.env["HMOC_WARM_PREVIOUS"]?.trim() ?? ""
const WARM_BROKEN = process.env["HMOC_WARM_BROKEN"]?.trim() ?? ""
const WARM_OPTED_IN = PREVIOUS.length > 0 || WARM_BROKEN.length > 0

type S8Mode = "rejection" | "transport-loss" | "cancel-timeout"
const S8_MODES: readonly S8Mode[] = ["rejection", "transport-loss", "cancel-timeout"]

type S8HarnessId = "devin" | "antigravity" | "claude-acp" | "cursor" | "github-copilot"

interface WarmPeerSpec {
  readonly peerTag: string
  readonly sessionNewMarkerPath: string
}

interface WarmSnapshotSelection {
  readonly previous: string
  readonly candidate: string
  readonly broken?: string
}

interface WarmPromptEntry {
  readonly peerTag: string
  readonly nonce: string
  readonly sessionId: string
}

interface WarmPeer {
  readonly tag: string
  readonly scriptPath: string
  readonly promptLogPath: string
  readonly sessionNewMarkerPath: string
}

type WarmHarnessConfig = Record<string, { readonly bin: string; readonly bridge: false }>

interface S8SelectOption {
  readonly value: string
  readonly name: string
}

interface S8FacetSpec {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly currentValue: string
  readonly options: readonly S8SelectOption[]
}

interface S8ProviderRow {
  readonly harnessId: S8HarnessId
  readonly providerID: string
  readonly peerFilename: string
  readonly versionOutput: string
  readonly agentName: string
  readonly agentVersion: string
  readonly currentModeId: string
  readonly availableModes: readonly { readonly id: string; readonly name: string }[]
  readonly modelId: string
  readonly modelName: string
  readonly effortOption?: S8FacetSpec
  readonly permissionsOption?: S8FacetSpec
  readonly vendorModels?: readonly { readonly modelId: string; readonly name: string }[]
  readonly emitAuthStatusOnInit?: boolean
}

const S8_PROVIDER_ROWS: readonly S8ProviderRow[] = [
  {
    harnessId: "devin",
    providerID: "devin",
    peerFilename: "devin-s8-fake.mjs",
    versionOutput: "devin 3000.17.27-s8-fake",
    agentName: "devin",
    agentVersion: "3000.17.27-s8-fake",
    currentModeId: "accept-edits",
    availableModes: [
      { id: "accept-edits", name: "Accept Edits" },
      { id: "smart", name: "Smart" },
    ],
    modelId: "swe-2.0",
    modelName: "SWE 2.0 S8",
    effortOption: {
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      currentValue: "high",
      options: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  },
  {
    harnessId: "antigravity",
    providerID: "antigravity",
    // Basename `agy-*` exercises the `agy acp` launch contract without managed-par digest coupling.
    peerFilename: "agy-s8-fake.mjs",
    versionOutput: "agy 1.6.4-s8-fake",
    agentName: "antigravity",
    agentVersion: "1.6.4-s8-fake",
    currentModeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    modelId: "gemini-4-neon",
    modelName: "Gemini 4 Neon S8",
    effortOption: {
      id: "thinking_level",
      name: "Thinking Level",
      category: "thought_level",
      currentValue: "high",
      options: [
        { value: "high", name: "High" },
        { value: "xhigh", name: "XHigh" },
      ],
    },
    vendorModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon S8" }],
  },
  {
    harnessId: "claude-acp",
    providerID: "claude-acp",
    peerFilename: "claude-acp-s8-fake.mjs",
    versionOutput: "claude-agent-acp 0.118.1-s8-fake",
    agentName: "claude-agent-acp",
    agentVersion: "0.118.1-s8-fake",
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "auto", name: "Auto" },
    ],
    modelId: "claude-opus-4-6",
    modelName: "Claude Opus 4.6 S8",
    effortOption: {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      currentValue: "high",
      options: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    emitAuthStatusOnInit: true,
  },
  {
    harnessId: "cursor",
    providerID: "cursor",
    peerFilename: "cursor-agent-s8-fake.mjs",
    versionOutput: "cursor-agent 2026.12.10-s8-fake",
    agentName: "cursor",
    agentVersion: "2026.12.10-s8-fake",
    currentModeId: "agent",
    availableModes: [
      { id: "agent", name: "Agent" },
      { id: "default", name: "Default" },
    ],
    modelId: "composer-2-fast[thinking=high]",
    modelName: "Composer 2 Fast High S8",
  },
  {
    harnessId: "github-copilot",
    providerID: "github-copilot-acp",
    peerFilename: "copilot-s8-fake.mjs",
    versionOutput: "copilot 1.0.129-s8-fake",
    agentName: "github-copilot",
    agentVersion: "1.0.129-s8-fake",
    currentModeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    availableModes: [
      { id: "https://agentclientprotocol.com/protocol/session-modes#agent", name: "Agent" },
      { id: "default", name: "Default" },
    ],
    modelId: "gpt-5.4",
    modelName: "GPT 5.4 S8",
    effortOption: {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      currentValue: "high",
      options: [
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    permissionsOption: {
      id: "allow_all",
      name: "Allow All",
      category: "permissions",
      currentValue: "off",
      options: [
        { value: "off", name: "Off" },
        { value: "on", name: "On" },
      ],
    },
  },
] as const

const ALLOWED_BASE_ENV_KEYS = ["PATH", "TMPDIR", "LANG", "LC_ALL", "TERM"] as const
const S8_CANCEL_SETTLE_MS = "250"

interface IsolatedHostLayout {
  readonly isolatedRoot: string
  readonly workspaceDir: string
  readonly homeDir: string
  readonly configDir: string
  readonly xdgConfigDir: string
  readonly dataDir: string
  readonly cacheDir: string
  readonly stateDir: string
  readonly appDataDir: string
  readonly localAppDataDir: string
  readonly bridgeJournalPath: string
}

const createIsolatedHostLayout = (isolatedRoot: string): IsolatedHostLayout => {
  const resolvedRoot = resolve(isolatedRoot)
  const layout: IsolatedHostLayout = {
    isolatedRoot: resolvedRoot,
    workspaceDir: join(resolvedRoot, "workspace"),
    homeDir: join(resolvedRoot, "home"),
    configDir: join(resolvedRoot, "opencode-config"),
    xdgConfigDir: join(resolvedRoot, "xdg-config"),
    dataDir: join(resolvedRoot, "xdg-data"),
    cacheDir: join(resolvedRoot, "xdg-cache"),
    stateDir: join(resolvedRoot, "xdg-state"),
    appDataDir: join(resolvedRoot, "appdata"),
    localAppDataDir: join(resolvedRoot, "localappdata"),
    bridgeJournalPath: join(resolvedRoot, "bridge-journal.jsonl"),
  }
  for (const dir of [
    layout.workspaceDir,
    layout.homeDir,
    layout.configDir,
    layout.xdgConfigDir,
    layout.dataDir,
    layout.cacheDir,
    layout.stateDir,
    layout.appDataDir,
    layout.localAppDataDir,
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  return layout
}

// Build strictly from an allowlist rather than cloning process.env so ambient
// OPENCODE_CONFIG*, ND_BRIDGE_LOG, HMOC_*, and vendor binary/credential vars
// can never leak into the isolated OpenCode 2.6.7 server or scripted peers.
const buildIsolatedHostEnv = (
  layout: IsolatedHostLayout,
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const key of ALLOWED_BASE_ENV_KEYS) {
    const value = sourceEnv[key]
    if (value !== undefined && value.length > 0) {
      env[key] = value
    }
  }
  env["HOME"] = layout.homeDir
  env["USERPROFILE"] = layout.homeDir
  env["OPENCODE_TEST_HOME"] = layout.homeDir
  env["XDG_CONFIG_HOME"] = layout.xdgConfigDir
  env["XDG_DATA_HOME"] = layout.dataDir
  env["XDG_CACHE_HOME"] = layout.cacheDir
  env["XDG_STATE_HOME"] = layout.stateDir
  env["APPDATA"] = layout.appDataDir
  env["LOCALAPPDATA"] = layout.localAppDataDir
  env["OPENCODE_CONFIG_DIR"] = layout.configDir
  env["OPENCODE_DISABLE_PROJECT_CONFIG"] = "1"
  env["OPENCODE_CONFIG_PROJECT_DISABLE"] = "1"
  env["ND_BRIDGE_LOG"] = layout.bridgeJournalPath
  env["HMOC_CANCEL_SETTLE_MS"] = S8_CANCEL_SETTLE_MS
  delete env["OPENCODE_CONFIG"]
  delete env["OPENCODE_CONFIG_CONTENT"]
  return env
}

interface ToolSnapshot {
  readonly id: string
  readonly name: string
  readonly status: string
  readonly executed?: boolean
  readonly text: string
  readonly errorText: string
}

interface HostServer {
  readonly url: string
  readonly authHeader: string
  readonly stop: () => Promise<void>
}

const asRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return Object.fromEntries(Object.entries(value))
}

const getString = (obj: Record<string, unknown> | undefined, key: string): string | undefined => {
  if (obj === undefined) return undefined
  const value = obj[key]
  return typeof value === "string" ? value : undefined
}

const verifySnapshotIdentity = (envName: string, candidatePath: string): string => {
  if (!isAbsolute(candidatePath)) {
    throw new Error(`${envName} must be an absolute snapshot path; received "${candidatePath}"`)
  }
  const resolved = resolve(candidatePath)
  if (!existsSync(resolved)) {
    throw new Error(`${envName} path does not exist: ${resolved}`)
  }
  const pkgPath = join(resolved, "package.json")
  if (!existsSync(pkgPath)) {
    throw new Error(`${envName} is missing package.json at ${pkgPath}`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(pkgPath, "utf8"))
  } catch {
    throw new Error(`${envName} package.json at ${pkgPath} is not valid JSON`)
  }
  const pkg = asRecord(raw)
  if (getString(pkg, "name") === undefined) {
    throw new Error(`${envName} package.json at ${pkgPath} has no valid package name`)
  }
  return realpathSync(resolved)
}

const verifyCandidateIdentity = (candidatePath: string): string => {
  const resolved = verifySnapshotIdentity("HMOC_S8_CANDIDATE", candidatePath)
  if (EXPECTED_CANDIDATE.length > 0) {
    const expected = resolve(EXPECTED_CANDIDATE)
    const expectedCanonical = existsSync(expected) ? realpathSync(expected) : expected
    if (expectedCanonical !== resolved) {
      throw new Error(
        `HMOC_S8_CANDIDATE selection mismatch: expected "${expected}" but received "${resolved}"`,
      )
    }
  }
  return resolved
}

const verifyWarmSnapshotSelection = (input: {
  readonly previous: string
  readonly candidate: string
  readonly broken: string
}): WarmSnapshotSelection => {
  const previous = verifySnapshotIdentity("HMOC_WARM_PREVIOUS", input.previous)
  const candidate = verifySnapshotIdentity("HMOC_S8_CANDIDATE", input.candidate)
  if (previous === candidate) {
    throw new Error("HMOC_WARM_PREVIOUS and HMOC_S8_CANDIDATE must reference distinct snapshots")
  }
  const brokenRaw = input.broken.trim()
  if (brokenRaw.length === 0) return { previous, candidate }
  const broken = verifySnapshotIdentity("HMOC_WARM_BROKEN", brokenRaw)
  if (broken === previous || broken === candidate) {
    throw new Error(
      "HMOC_WARM_BROKEN must reference a distinct snapshot from HMOC_WARM_PREVIOUS and HMOC_S8_CANDIDATE",
    )
  }
  return { previous, candidate, broken }
}

const peerShebang = (): string =>
  /\s/.test(process.execPath) ? "#!/usr/bin/env bun" : `#!${process.execPath}`

const providerSlugOf = (harnessId: S8HarnessId): string => harnessId.replaceAll("-", "_")

const buildFakeAcpScript = (
  row: S8ProviderRow,
  promptLogPath: string,
  cancelReadyPath: string,
  warm?: WarmPeerSpec,
): string => {
  const providerSlug = providerSlugOf(row.harnessId)
  return `${peerShebang()}
import { appendFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

if (process.argv.includes("--version") || process.argv.includes("-v") || process.argv.includes("-V")) {
  console.log(${JSON.stringify(row.versionOutput)})
  process.exit(0)
}

const send = (frame) => {
  process.stdout.write(JSON.stringify(frame) + "\\n")
}

const availableModes = ${JSON.stringify(row.availableModes)}
let currentMode = ${JSON.stringify(row.currentModeId)}
let currentModel = ${JSON.stringify(row.modelId)}
const effortSpec = ${JSON.stringify(row.effortOption ?? null)}
let currentEffort = effortSpec ? effortSpec.currentValue : null
const permissionsSpec = ${JSON.stringify(row.permissionsOption ?? null)}
let currentPermissions = permissionsSpec ? permissionsSpec.currentValue : null
const vendorModels = ${JSON.stringify(row.vendorModels ?? null)}
const emitAuthStatusOnInit = ${JSON.stringify(row.emitAuthStatusOnInit === true)}
const warmSpec = ${JSON.stringify(warm ?? null)}

const buildModes = () => ({
  currentModeId: currentMode,
  availableModes,
})

const buildConfigOptions = () => {
  const options = [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: currentMode,
      options: availableModes.map((m) => ({ value: m.id, name: m.name })),
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [{ value: ${JSON.stringify(row.modelId)}, name: ${JSON.stringify(row.modelName)} }],
    },
  ]
  if (effortSpec) {
    options.push({
      id: effortSpec.id,
      name: effortSpec.name,
      category: effortSpec.category,
      type: "select",
      currentValue: currentEffort,
      options: effortSpec.options,
    })
  }
  if (permissionsSpec) {
    options.push({
      id: permissionsSpec.id,
      name: permissionsSpec.name,
      category: permissionsSpec.category,
      type: "select",
      currentValue: currentPermissions,
      options: permissionsSpec.options,
    })
  }
  return options
}

let seq = 0
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

const extractText = (params) => {
  const prompt = params && Array.isArray(params.prompt) ? params.prompt : []
  return prompt
    .map((block) => (block && typeof block === "object" && typeof block.text === "string" ? block.text : ""))
    .join("\\n")
}

const modeFromText = (text) => {
  const match = text.match(/S8_MODE:(rejection|transport-loss|cancel-timeout)/)
  return match ? match[1] : "unknown"
}

rl.on("line", (line) => {
  const trimmed = line.trim()
  if (trimmed === "") return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return
  }
  const id = msg.id
  const method = msg.method
  const params = msg.params ?? {}

  if (method === "initialize") {
    if (emitAuthStatusOnInit) {
      send({
        jsonrpc: "2.0",
        method: "_auth/status_update",
        params: { authStatus: "authenticated" },
      })
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: ${JSON.stringify(row.agentName)}, version: ${JSON.stringify(row.agentVersion)} },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: false, sse: false } },
      },
    })
    return
  }

  if (method === "session/new") {
    const sessionId = "s8_${providerSlug}_" + String(++seq)
    if (warmSpec) writeFileSync(warmSpec.sessionNewMarkerPath, sessionId + "\\n")
    const result = {
      sessionId,
      modes: buildModes(),
      configOptions: buildConfigOptions(),
    }
    if (vendorModels) {
      result.models = { availableModels: vendorModels }
    }
    send({ jsonrpc: "2.0", id, result })
    return
  }

  if (method === "session/load") {
    const result = {
      modes: buildModes(),
      configOptions: buildConfigOptions(),
    }
    if (vendorModels) {
      result.models = { availableModels: vendorModels }
    }
    send({ jsonrpc: "2.0", id, result })
    return
  }

  if (method === "session/set_mode") {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "unknown"
    if (typeof params.modeId === "string" && params.modeId.length > 0) {
      currentMode = params.modeId
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "current_mode_update",
          currentModeId: currentMode,
        },
      },
    })
    send({ jsonrpc: "2.0", id, result: {} })
    return
  }

  if (method === "session/set_config_option") {
    const configId = typeof params.configId === "string" ? params.configId : ""
    const rawValue = params.value
    const value = typeof rawValue === "boolean" ? (rawValue ? "on" : "off") : typeof rawValue === "string" ? rawValue : undefined
    if (value !== undefined) {
      if (configId === "mode") currentMode = value
      else if (configId === "model") currentModel = value
      else if (effortSpec && configId === effortSpec.id) currentEffort = value
      else if (permissionsSpec && configId === permissionsSpec.id) currentPermissions = value
    }
    send({ jsonrpc: "2.0", id, result: { configOptions: buildConfigOptions() } })
    return
  }

  if (method === "session/close") {
    send({ jsonrpc: "2.0", id, result: {} })
    return
  }

  if (method === "session/cancel") {
    // Intentionally ignore cancel so cancel-timeout mode exercises HMOC_CANCEL_SETTLE_MS.
    return
  }

  if (method === "session/prompt") {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "unknown"
    const promptText = extractText(params)
    if (warmSpec) {
      const matches = [...promptText.matchAll(/WARM_ROOT_NONCE:([A-Za-z0-9_-]+)/g)]
      const nonce = matches.length > 0 ? matches[matches.length - 1][1] : "missing"
      appendFileSync(
        ${JSON.stringify(promptLogPath)},
        JSON.stringify({ harness: ${JSON.stringify(row.harnessId)}, provider: ${JSON.stringify(row.providerID)}, peerTag: warmSpec.peerTag, nonce, sessionId }) + "\\n",
      )
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ACK[" + warmSpec.peerTag + "]:" + nonce },
          },
        },
      })
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
      return
    }
    const mode = modeFromText(promptText)
    appendFileSync(
      ${JSON.stringify(promptLogPath)},
      JSON.stringify({ harness: ${JSON.stringify(row.harnessId)}, provider: ${JSON.stringify(row.providerID)}, mode, sessionId }) + "\\n",
    )

    const modeSlug = mode.replaceAll("-", "_")
    const settledId = "tc_settled_${providerSlug}_" + modeSlug
    const openId = "tc_open_${providerSlug}_" + modeSlug

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: settledId,
          kind: "read",
          title: "Read settled fixture",
          status: "in_progress",
          rawInput: { path: "settled.txt" },
        },
      },
    })
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: settledId,
          status: "completed",
          rawOutput: "settled-ok-${providerSlug}-" + mode,
        },
      },
    })
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: openId,
          kind: "execute",
          title: "Run open fixture",
          status: "in_progress",
          rawInput: { command: "echo open" },
        },
      },
    })

    if (mode === "rejection") {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "simulated S8 provider rejection (${row.harnessId})" },
        })
      }, 30)
      return
    }

    if (mode === "transport-loss") {
      setTimeout(() => {
        process.exit(1)
      }, 30)
      return
    }

    if (mode === "cancel-timeout") {
      setTimeout(() => {
        writeFileSync(${JSON.stringify(cancelReadyPath)}, "ready\\n")
      }, 30)
      return
    }

    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } })
    return
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, result: {} })
  }
})
`
}

const startOpenCodeServer = async (input: {
  readonly workspaceDir: string
  readonly env: Record<string, string>
}): Promise<HostServer> => {
  const password = randomBytes(24).toString("base64url")
  const proc = Bun.spawn(["opencode", "serve", "--stdio", "--port", "0"], {
    cwd: input.workspaceDir,
    env: { ...input.env, OPENCODE_PASSWORD: password },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })

  const stderrChunks: string[] = []
  void (async () => {
    const reader = proc.stderr.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      const next = await reader.read().catch(() => ({ done: true, value: undefined }))
      if (next.done) break
      if (next.value !== undefined) stderrChunks.push(decoder.decode(next.value))
    }
  })()

  const stdoutReader = proc.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let readyUrl: string | undefined
  const deadline = Date.now() + 20_000
  while (readyUrl === undefined) {
    if (Date.now() > deadline) {
      proc.kill("SIGTERM")
      throw new Error(`opencode serve readiness timed out; stderr=${stderrChunks.join("")}`)
    }
    const next = await Promise.race([
      stdoutReader.read(),
      Bun.sleep(Math.max(50, deadline - Date.now())).then(() => ({ done: true as const, value: undefined })),
    ])
    if (next.done || next.value === undefined) {
      throw new Error(`opencode serve exited before reporting readiness; stderr=${stderrChunks.join("")}`)
    }
    buffer += decoder.decode(next.value, { stream: true })
    const nl = buffer.indexOf("\n")
    if (nl >= 0) {
      const line = buffer.slice(0, nl).trim()
      const parsed = asRecord(JSON.parse(line))
      readyUrl = getString(parsed, "url")
    }
  }

  // Drain remaining stdout so the server never blocks on EPIPE.
  void (async () => {
    for (;;) {
      const next = await stdoutReader.read().catch(() => ({ done: true, value: undefined }))
      if (next.done) break
    }
  })()

  const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    try {
      proc.stdin.end()
    } catch {}
    const exitedClean = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(3_000).then(() => false),
    ])
    if (!exitedClean) {
      try {
        proc.kill("SIGTERM")
      } catch {}
      const exitedTerm = await Promise.race([
        proc.exited.then(() => true),
        Bun.sleep(2_000).then(() => false),
      ])
      if (!exitedTerm) {
        try {
          proc.kill("SIGKILL")
        } catch {}
        await proc.exited.catch(() => {})
      }
    }
  }

  return { url: readyUrl, authHeader, stop }
}

const apiJson = async (
  server: HostServer,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  timeoutMs = 20_000,
): Promise<{ readonly status: number; readonly data: unknown }> => {
  const res = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      authorization: server.authHeader,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (res.status === 204) return { status: 204, data: undefined }
  const text = await res.text()
  const data: unknown = text.trim() === "" ? undefined : JSON.parse(text)
  if (!res.ok) {
    throw new Error(`OpenCode HTTP ${method} ${path} failed (${res.status}): ${text}`)
  }
  return { status: res.status, data }
}

const waitForFile = async (filePath: string, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return
    await Bun.sleep(25)
  }
  throw new Error(`Timed out waiting for readiness marker: ${filePath}`)
}

const waitForProviderModel = async (
  server: HostServer,
  workspaceDir: string,
  providerID: string,
  expectedModelId: string,
  timeoutMs = 25_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  let lastIds: string[] = []
  let lastModels: string[] = []
  while (Date.now() < deadline) {
    const [providerResp, modelResp] = await Promise.all([
      apiJson(server, "GET", `/api/provider?directory=${encodeURIComponent(workspaceDir)}`),
      apiJson(server, "GET", `/api/model?directory=${encodeURIComponent(workspaceDir)}`),
    ])
    const providers = asRecord(providerResp.data)?.["data"]
    const models = asRecord(modelResp.data)?.["data"]
    const providerRow = Array.isArray(providers)
      ? asRecord(providers.find((entry) => getString(asRecord(entry), "id") === providerID))
      : undefined
    if (Array.isArray(providers)) {
      lastIds = providers.map((entry) => getString(asRecord(entry), "id") ?? "")
    }
    if (Array.isArray(models)) {
      const providerModels = models
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== undefined && getString(entry, "providerID") === providerID)
      lastModels = providerModels.map((entry) => getString(entry, "id") ?? "")
      const matched = providerModels.find(
        (entry) =>
          getString(entry, "id") === expectedModelId &&
          getString(entry, "status") === "active" &&
          entry["enabled"] === true,
      )
      if (providerRow !== undefined && getString(providerRow, "activation") === "enabled" && matched !== undefined) {
        return
      }
    }
    await Bun.sleep(100)
  }
  throw new Error(
    `Timed out waiting for provider "${providerID}" to advertise active scripted model "${expectedModelId}"; providers=${JSON.stringify(lastIds)}, models=${JSON.stringify(lastModels)}`,
  )
}

const waitForSessionIdle = async (server: HostServer, sessionID: string, timeoutMs = 20_000): Promise<void> => {
  await apiJson(server, "POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, timeoutMs)
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const activeResp = await apiJson(server, "GET", "/api/session/active")
    const activeData = asRecord(asRecord(activeResp.data)?.["data"])
    if (activeData === undefined || activeData[sessionID] === undefined) return
    await Bun.sleep(25)
  }
}

const readToolSnapshots = async (server: HostServer, sessionID: string): Promise<readonly ToolSnapshot[]> => {
  const resp = await apiJson(server, "GET", `/api/session/${encodeURIComponent(sessionID)}/message?order=asc&limit=200`)
  const rows = asRecord(resp.data)?.["data"]
  if (!Array.isArray(rows)) {
    throw new Error(`Expected array data from GET /api/session/${sessionID}/message`)
  }
  const tools: ToolSnapshot[] = []
  for (const row of rows) {
    const msg = asRecord(row)
    if (getString(msg, "type") !== "assistant") continue
    const content = msg?.["content"]
    if (!Array.isArray(content)) continue
    for (const item of content) {
      const part = asRecord(item)
      if (getString(part, "type") !== "tool") continue
      const state = asRecord(part?.["state"])
      const status = getString(state, "status") ?? "unknown"
      const stateContent = state?.["content"]
      const text = Array.isArray(stateContent)
        ? stateContent
            .map((chunk) => getString(asRecord(chunk), "text") ?? "")
            .filter((s) => s.length > 0)
            .join("\n")
        : ""
      const errObj = asRecord(state?.["error"])
      const errorText = getString(errObj, "message") ?? (errObj !== undefined ? JSON.stringify(errObj) : "")
      const executedRaw = part?.["executed"]
      tools.push({
        id: getString(part, "id") ?? "",
        name: getString(part, "name") ?? "",
        status,
        ...(typeof executedRaw === "boolean" ? { executed: executedRaw } : {}),
        text,
        errorText,
      })
    }
  }
  return tools
}

const assertS8ModeHistory = (row: S8ProviderRow, mode: S8Mode, tools: readonly ToolSnapshot[]): void => {
  const providerSlug = providerSlugOf(row.harnessId)
  const modeSlug = mode.replaceAll("-", "_")
  const settledId = `tc_settled_${providerSlug}_${modeSlug}`
  const openId = `tc_open_${providerSlug}_${modeSlug}`

  // Exact tool call IDs and order, zero duplicate or pending/running residue.
  expect(tools.map((tool) => tool.id)).toEqual([settledId, openId])
  expect(tools.some((tool) => tool.status === "pending" || tool.status === "streaming" || tool.status === "running")).toBe(false)

  // Immutable settled tool stays completed (non-error) with preserved output.
  const settled = tools[0]!
  expect(settled.status).toBe("completed")
  expect(settled.errorText).toBe("")
  expect(settled.text).toContain(`settled-ok-${providerSlug}-${mode}`)

  // Formerly open tool settles to strictly one truthful error/cancelled result.
  const open = tools[1]!
  expect(open.status === "error" || open.status === "cancelled").toBe(true)
  expect(open.errorText.length > 0 || open.text.length > 0).toBe(true)
}

const warmAntigravityRow = (): S8ProviderRow => {
  const row = S8_PROVIDER_ROWS.find((entry) => entry.harnessId === "antigravity")
  if (row === undefined) throw new Error("S8_PROVIDER_ROWS is missing the antigravity row")
  return row
}

const buildWarmBaseHarnesses = (
  layout: IsolatedHostLayout,
): { readonly harnesses: WarmHarnessConfig; readonly promptLogPath: string } => {
  const promptLogPath = join(layout.isolatedRoot, "warm-other-prompts.jsonl")
  const harnesses: WarmHarnessConfig = {}
  for (const row of S8_PROVIDER_ROWS) {
    if (row.harnessId === "antigravity") continue
    const peerPath = join(layout.isolatedRoot, row.peerFilename)
    writeFileSync(
      peerPath,
      buildFakeAcpScript(row, promptLogPath, join(layout.isolatedRoot, `cancel-ready-${row.harnessId}.marker`)),
      "utf8",
    )
    chmodSync(peerPath, 0o755)
    harnesses[row.harnessId] = { bin: peerPath, bridge: false }
  }
  return { harnesses, promptLogPath }
}

const createWarmPeer = (layout: IsolatedHostLayout, tag: string, filename: string): WarmPeer => {
  const scriptPath = join(layout.isolatedRoot, filename)
  const promptLogPath = join(layout.isolatedRoot, `warm-prompts-${tag}.jsonl`)
  const sessionNewMarkerPath = join(layout.isolatedRoot, `warm-session-new-${tag}.marker`)
  writeFileSync(
    scriptPath,
    buildFakeAcpScript(warmAntigravityRow(), promptLogPath, join(layout.isolatedRoot, `warm-cancel-${tag}.unused`), {
      peerTag: tag,
      sessionNewMarkerPath,
    }),
    "utf8",
  )
  chmodSync(scriptPath, 0o755)
  return { tag, scriptPath, promptLogPath, sessionNewMarkerPath }
}

const warmHarnessesFor = (base: WarmHarnessConfig, peer: WarmPeer): WarmHarnessConfig => ({
  ...base,
  antigravity: { bin: peer.scriptPath, bridge: false },
})

const writeWarmPluginConfig = (
  layout: IsolatedHostLayout,
  snapshotRoot: string,
  harnesses: WarmHarnessConfig,
): void => {
  const configPayload = {
    $schema: "https://opencode.ai/config.json",
    plugins: [{ package: snapshotRoot, options: { harnesses } }],
  }
  writeFileSync(join(layout.configDir, "opencode.json"), `${JSON.stringify(configPayload, null, 2)}\n`, "utf8")
}

const switchWarmPlugin = async (input: {
  readonly layout: IsolatedHostLayout
  readonly server: HostServer
  readonly snapshotRoot: string
  readonly baseHarnesses: WarmHarnessConfig
  readonly peer: WarmPeer
}): Promise<void> => {
  writeWarmPluginConfig(input.layout, input.snapshotRoot, warmHarnessesFor(input.baseHarnesses, input.peer))
  await waitForFile(input.peer.sessionNewMarkerPath, 30_000)
  const row = warmAntigravityRow()
  await waitForProviderModel(input.server, input.layout.workspaceDir, row.providerID, row.modelId, 30_000)
}

const readPromptLogEntries = (promptLogPath: string): readonly Record<string, unknown>[] => {
  if (!existsSync(promptLogPath)) return []
  return readFileSync(promptLogPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => asRecord(JSON.parse(line)))
    .filter((entry): entry is Record<string, unknown> => entry !== undefined)
}

const readWarmPromptEntries = (peers: readonly WarmPeer[]): readonly WarmPromptEntry[] => {
  const entries: WarmPromptEntry[] = []
  for (const peer of peers) {
    for (const parsed of readPromptLogEntries(peer.promptLogPath)) {
      const nonce = getString(parsed, "nonce")
      const sessionId = getString(parsed, "sessionId")
      const peerTag = getString(parsed, "peerTag")
      if (nonce !== undefined && sessionId !== undefined && peerTag !== undefined) {
        entries.push({ peerTag, nonce, sessionId })
      }
    }
  }
  return entries
}

const readWarmTranscript = async (
  server: HostServer,
  sessionID: string,
): Promise<{ readonly text: string; readonly errors: readonly string[]; readonly idleCount: number }> => {
  const resp = await apiJson(server, "GET", `/api/session/${encodeURIComponent(sessionID)}/message?order=asc&limit=200`)
  const rows = asRecord(resp.data)?.["data"]
  if (!Array.isArray(rows)) {
    throw new Error(`Expected array data from GET /api/session/${sessionID}/message`)
  }
  const texts: string[] = []
  const errors: string[] = []
  let idleCount = 0
  for (const row of rows) {
    const msg = asRecord(row)
    const msgType = getString(msg, "type")
    if (msgType === "idle") {
      idleCount += 1
      continue
    }
    if (msgType !== "assistant") continue
    const error = asRecord(msg?.["error"])
    if (error !== undefined) {
      errors.push(getString(error, "message") ?? JSON.stringify(error))
    }
    const content = msg?.["content"]
    if (!Array.isArray(content)) continue
    for (const item of content) {
      const part = asRecord(item)
      if (getString(part, "type") !== "text") continue
      const text = getString(part, "text")
      if (text !== undefined && text.length > 0) texts.push(text)
    }
  }
  return { text: texts.join("\n"), errors, idleCount }
}

const warmNonce = (label: string): string => `${label}-${randomBytes(8).toString("hex")}`

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1

const createWarmSession = async (server: HostServer, workspaceDir: string, title: string): Promise<string> => {
  const row = warmAntigravityRow()
  const resp = await apiJson(server, "POST", "/api/session", {
    location: { directory: workspaceDir },
    model: { providerID: row.providerID, id: row.modelId },
    title,
  })
  const sessionID = getString(asRecord(asRecord(resp.data)?.["data"]), "id")
  if (sessionID === undefined) throw new Error("POST /api/session did not return a session id")
  return sessionID
}

const postWarmNonce = async (server: HostServer, sessionID: string, nonce: string): Promise<void> => {
  await apiJson(server, "POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
    text: `WARM_ROOT_NONCE:${nonce}`,
  })
}

const inspectWarmAck = (
  input: {
    readonly sessionID: string
    readonly nonce: string
    readonly expectedPeerTag?: string
  },
  transcript: Awaited<ReturnType<typeof readWarmTranscript>>,
  allEntries: readonly WarmPromptEntry[],
): WarmPromptEntry | undefined => {
  const matches = allEntries.filter((entry) => entry.nonce === input.nonce)
  if (matches.length > 1) {
    throw new Error(
      `Expected exactly one peer prompt for nonce ${input.nonce}, got ${matches.length}: ${JSON.stringify(matches)}; all=${JSON.stringify(allEntries)}`,
    )
  }
  const entry = matches[0]
  if (entry === undefined) return undefined
  if (input.expectedPeerTag !== undefined && entry.peerTag !== input.expectedPeerTag) {
    throw new Error(`Expected nonce ${input.nonce} to be handled by ${input.expectedPeerTag}, got ${entry.peerTag}`)
  }
  const ack = `ACK[${entry.peerTag}]:${input.nonce}`
  const ackCount = countOccurrences(transcript.text, ack)
  if (ackCount > 1) {
    throw new Error(
      `Expected exactly one ACK "${ack}" in transcript for session ${input.sessionID}, got ${ackCount}; transcript=${JSON.stringify(transcript)}`,
    )
  }
  const nonceMentions = countOccurrences(transcript.text, `:${input.nonce}`)
  if (nonceMentions > 1) {
    throw new Error(
      `Expected exactly one ACK mention for nonce ${input.nonce}, got ${nonceMentions}; transcript=${JSON.stringify(transcript)}`,
    )
  }
  if (ackCount === 1 && nonceMentions === 1) return entry
  return undefined
}

const sendWarmPromptAndWaitForAck = async (input: {
  readonly server: HostServer
  readonly sessionID: string
  readonly nonce: string
  readonly peers: readonly WarmPeer[]
  readonly expectedPeerTag?: string
  readonly timeoutMs?: number
}): Promise<WarmPromptEntry> => {
  const before = await readWarmTranscript(input.server, input.sessionID)
  const baselineIdle = before.idleCount
  const baselineErrors = before.errors.length
  await postWarmNonce(input.server, input.sessionID, input.nonce)
  const deadline = Date.now() + (input.timeoutMs ?? 15_000)
  for (;;) {
    const transcript = await readWarmTranscript(input.server, input.sessionID)
    const allEntries = readWarmPromptEntries(input.peers)
    if (transcript.errors.length > baselineErrors) {
      throw new Error(
        `Warm prompt for nonce ${input.nonce} failed before ACK: ${JSON.stringify(transcript.errors.slice(baselineErrors))}; promptEntries=${JSON.stringify(allEntries)}`,
      )
    }
    const entry = inspectWarmAck(input, transcript, allEntries)
    if (entry !== undefined && transcript.idleCount > baselineIdle) {
      const settled = await readWarmTranscript(input.server, input.sessionID)
      const settledEntries = readWarmPromptEntries(input.peers)
      const settledEntry = inspectWarmAck(input, settled, settledEntries)
      if (settledEntry === undefined || settled.idleCount < transcript.idleCount) {
        throw new Error(
          `ACK for nonce ${input.nonce} did not remain settled; promptEntries=${JSON.stringify(settledEntries)}; transcript=${JSON.stringify(settled)}`,
        )
      }
      return settledEntry
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for exactly one settled ACK for nonce ${input.nonce}; promptEntries=${JSON.stringify(allEntries)}; errors=${JSON.stringify(transcript.errors)}`,
      )
    }
    await Bun.sleep(50)
  }
}

const sendWarmPromptAndWaitForFailure = async (input: {
  readonly server: HostServer
  readonly sessionID: string
  readonly nonce: string
  readonly peers: readonly WarmPeer[]
  readonly timeoutMs?: number
}): Promise<void> => {
  const before = await readWarmTranscript(input.server, input.sessionID)
  const baselineIdle = before.idleCount
  let postError = ""
  try {
    await postWarmNonce(input.server, input.sessionID, input.nonce)
  } catch (error) {
    postError = error instanceof Error ? error.message : String(error)
  }
  const deadline = Date.now() + (input.timeoutMs ?? 15_000)
  for (;;) {
    const transcript = await readWarmTranscript(input.server, input.sessionID)
    const allEntries = readWarmPromptEntries(input.peers)
    const matches = allEntries.filter((entry) => entry.nonce === input.nonce)
    if (matches.length > 0 || transcript.text.includes(input.nonce)) {
      throw new Error(
        `Expected broken intermediate to fail before any peer prompt or ACK; matches=${JSON.stringify(matches)}; transcript=${JSON.stringify(transcript)}`,
      )
    }
    const errorEvidence = [postError, ...transcript.errors].filter((entry) => entry.length > 0).join(" ")
    if (
      errorEvidence.includes("registry.allocateTurnAuthority is not a function") &&
      transcript.idleCount > baselineIdle
    ) {
      const settled = await readWarmTranscript(input.server, input.sessionID)
      const settledEntries = readWarmPromptEntries(input.peers)
      if (settledEntries.some((entry) => entry.nonce === input.nonce) || settled.text.includes(input.nonce)) {
        throw new Error(
          `Broken intermediate later reached a peer or produced an ACK; transcript=${JSON.stringify(settled)}`,
        )
      }
      return
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for broken intermediate admission failure; postError=${JSON.stringify(postError)}; errors=${JSON.stringify(transcript.errors)}`,
      )
    }
    await Bun.sleep(50)
  }
}

describe("ACP-V2-71 warm snapshot selection and watched reload", () => {
  test("rejects relative, missing, non-package, duplicate, and symlink-aliased warm snapshot paths", () => {
    const root = mkdtempSync(join(tmpdir(), "hmoc-warm-selection-"))
    try {
      const makeSnapshot = (name: string): string => {
        const dir = join(root, name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "hmoc-steward-acp" }), "utf8")
        return dir
      }
      const previous = makeSnapshot("previous")
      const candidate = makeSnapshot("candidate")
      const broken = makeSnapshot("broken")
      const alias = join(root, "candidate-alias")
      symlinkSync(candidate, alias, "dir")
      const missing = join(root, "missing")
      const noPackage = join(root, "no-package")
      mkdirSync(noPackage, { recursive: true })

      expect(() => verifyWarmSnapshotSelection({ previous: "relative/snapshot", candidate, broken: "" })).toThrow(
        /HMOC_WARM_PREVIOUS must be an absolute snapshot path/,
      )
      expect(() => verifyWarmSnapshotSelection({ previous, candidate: missing, broken: "" })).toThrow(
        /HMOC_S8_CANDIDATE path does not exist/,
      )
      expect(() => verifyWarmSnapshotSelection({ previous: noPackage, candidate, broken: "" })).toThrow(
        /HMOC_WARM_PREVIOUS is missing package.json/,
      )
      expect(() => verifyWarmSnapshotSelection({ previous, candidate: previous, broken: "" })).toThrow(
        /must reference distinct snapshots/,
      )
      expect(() => verifyWarmSnapshotSelection({ previous: candidate, candidate: alias, broken: "" })).toThrow(
        /must reference distinct snapshots/,
      )
      expect(() => verifyWarmSnapshotSelection({ previous, candidate, broken: candidate })).toThrow(
        /HMOC_WARM_BROKEN must reference a distinct snapshot/,
      )
      expect(() => verifyWarmSnapshotSelection({ previous, candidate, broken: alias })).toThrow(
        /HMOC_WARM_BROKEN must reference a distinct snapshot/,
      )
      expect(verifyWarmSnapshotSelection({ previous, candidate, broken })).toEqual({
        previous: realpathSync(previous),
        candidate: realpathSync(candidate),
        broken: realpathSync(broken),
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test.skipIf(!WARM_OPTED_IN)(
    "warm installed OpenCode 2.6.7 server: watched previous -> candidate reload keeps same-session root ACK nonces and routes new sessions to replacement without restart",
    async () => {
      verifyCandidateIdentity(CANDIDATE)
      const selection = verifyWarmSnapshotSelection({
        previous: PREVIOUS,
        candidate: CANDIDATE,
        broken: WARM_BROKEN,
      })
      const isolatedRoot = mkdtempSync(join(tmpdir(), "hmoc-warm-"))
      let server: HostServer | undefined
      try {
        const layout = createIsolatedHostLayout(isolatedRoot)
        const { harnesses: baseHarnesses, promptLogPath: otherPromptLogPath } = buildWarmBaseHarnesses(layout)
        const previousPeer = createWarmPeer(layout, "previous", "agy-warm-previous-fake.mjs")
        const candidatePeer = createWarmPeer(layout, "candidate", "agy-warm-candidate-fake.mjs")
        const brokenPeer =
          selection.broken === undefined ? undefined : createWarmPeer(layout, "broken", "agy-warm-broken-fake.mjs")
        const warmPeers: readonly WarmPeer[] = [
          previousPeer,
          candidatePeer,
          ...(brokenPeer === undefined ? [] : [brokenPeer]),
        ]
        const row = warmAntigravityRow()
        writeWarmPluginConfig(layout, selection.previous, warmHarnessesFor(baseHarnesses, previousPeer))
        const isolatedEnv = buildIsolatedHostEnv(layout, process.env)
        const versionProc = Bun.spawn(["opencode", "--version"], {
          cwd: layout.workspaceDir,
          env: isolatedEnv,
          stdout: "pipe",
          stderr: "pipe",
        })
        const versionText = (await new Response(versionProc.stdout).text()).trim()
        expect(await versionProc.exited).toBe(0)
        expect(versionText).toContain("2.6.7")

        server = await startOpenCodeServer({ workspaceDir: layout.workspaceDir, env: isolatedEnv })
        await waitForProviderModel(server, layout.workspaceDir, row.providerID, row.modelId)
        await waitForFile(previousPeer.sessionNewMarkerPath, 30_000)

        const sessionID = await createWarmSession(server, layout.workspaceDir, "Warm previous session")
        const initialNonce = warmNonce("initial")
        const initialEntry = await sendWarmPromptAndWaitForAck({
          server,
          sessionID,
          nonce: initialNonce,
          peers: warmPeers,
          expectedPeerTag: previousPeer.tag,
        })
        const originalAcks = [`ACK[${initialEntry.peerTag}]:${initialNonce}`]

        if (brokenPeer !== undefined && selection.broken !== undefined) {
          await switchWarmPlugin({
            layout,
            server,
            snapshotRoot: selection.broken,
            baseHarnesses,
            peer: brokenPeer,
          })
          const failureNonce = warmNonce("broken")
          const promptsBefore = readWarmPromptEntries(warmPeers).length
          await sendWarmPromptAndWaitForFailure({ server, sessionID, nonce: failureNonce, peers: warmPeers })
          const promptsAfter = readWarmPromptEntries(warmPeers)
          if (promptsAfter.length !== promptsBefore) {
            throw new Error(
              `Broken intermediate must fail before any peer prompt; before=${promptsBefore} after=${JSON.stringify(promptsAfter)}`,
            )
          }
        }

        await switchWarmPlugin({
          layout,
          server,
          snapshotRoot: selection.candidate,
          baseHarnesses,
          peer: candidatePeer,
        })

        const followUpNonces = [warmNonce("followup-1"), warmNonce("followup-2")]
        for (const nonce of followUpNonces) {
          const entry = await sendWarmPromptAndWaitForAck({ server, sessionID, nonce, peers: warmPeers })
          originalAcks.push(`ACK[${entry.peerTag}]:${nonce}`)
        }
        expect(new Set(originalAcks).size).toBe(3)

        const newSessionID = await createWarmSession(server, layout.workspaceDir, "Warm candidate session")
        expect(newSessionID).not.toBe(sessionID)
        const newSessionNonce = warmNonce("new-session")
        await sendWarmPromptAndWaitForAck({
          server,
          sessionID: newSessionID,
          nonce: newSessionNonce,
          peers: warmPeers,
          expectedPeerTag: candidatePeer.tag,
        })
        const originalTranscript = await readWarmTranscript(server, sessionID)
        const retainedAcks = [...(originalTranscript.text.match(/ACK\[[^\]]+\]:[A-Za-z0-9_-]+/g) ?? [])]
        expect(retainedAcks).toEqual(originalAcks)

        const allEntries = readWarmPromptEntries(warmPeers)
        const expectedPrompts = [initialNonce, ...followUpNonces, newSessionNonce]
        expect(allEntries).toHaveLength(expectedPrompts.length)
        expect(allEntries.map((entry) => entry.nonce).sort()).toEqual([...expectedPrompts].sort())
        expect(readPromptLogEntries(otherPromptLogPath)).toHaveLength(0)
        if (brokenPeer !== undefined) {
          expect(readPromptLogEntries(brokenPeer.promptLogPath)).toHaveLength(0)
        }
      } finally {
        await server?.stop().catch(() => {})
        rmSync(isolatedRoot, { recursive: true, force: true })
      }
    },
    180_000,
  )
})

describe("ACP-V2-71 N5 isolated host environment hygiene", () => {
  test("negative control: buildIsolatedHostEnv strips ambient config, journal, and vendor overrides while keeping allowlisted base vars inside the disposable root", () => {
    const isolatedRoot = mkdtempSync(join(tmpdir(), "hmoc-s8-env-neg-"))
    try {
      const layout = createIsolatedHostLayout(isolatedRoot)
      const strippedKeys = [
        "OPENCODE_CONFIG",
        "OPENCODE_CONFIG_CONTENT",
        "OPENCODE_PERMISSION",
        "OPENCODE_PASSWORD",
        "ND_STEER_SETTLE_MS",
        "HMOC_DEVIN_BIN",
        "HMOC_S8_CANDIDATE",
        "HMOC_WARM_PREVIOUS",
        "HMOC_WARM_BROKEN",
        "HMOC_STEWARD_STARTUP_DISCOVERY",
        "HMOC_ABORT_SETTLE_WAIT_MS",
        "DEVIN_BIN",
        "DEVIN_API_KEY",
        "WINDSURF_API_KEY",
        "AGY_BIN",
        "AGY_ACP_BIN",
        "GEMINI_HOME",
        "GEMINI_API_KEY",
        "ANTIGRAVITY_API_KEY",
        "GOOGLE_API_KEY",
        "CLAUDE_ACP_BIN",
        "CLAUDE_CONFIG_DIR",
        "ANTHROPIC_API_KEY",
        "CURSOR_AGENT_BIN",
        "CURSOR_API_KEY",
        "GROK_HOME",
        "GROK_AGENT_BIN",
        "XAI_API_KEY",
        "COPILOT_ACP_BIN",
        "COPILOT_CLI_PATH",
        "COPILOT_HOME",
        "COPILOT_GITHUB_TOKEN",
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "NODE_AUTH_TOKEN",
        "NPM_TOKEN",
      ] as const

      const poisonedEnv: Record<string, string> = {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        TMPDIR: "/var/tmp/s8-allowed",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        TERM: "xterm-256color",
        HOME: "/live/operator/home",
        USERPROFILE: "/live/operator/home",
        XDG_CONFIG_HOME: "/live/operator/.config",
        XDG_DATA_HOME: "/live/operator/.local/share",
        XDG_CACHE_HOME: "/live/operator/.cache",
        XDG_STATE_HOME: "/live/operator/.local/state",
        APPDATA: "/live/operator/appdata",
        LOCALAPPDATA: "/live/operator/localappdata",
        OPENCODE_CONFIG_DIR: "/live/operator/.config/opencode",
        OPENCODE_TEST_HOME: "/live/operator/test-home",
        ND_BRIDGE_LOG: "/live/operator/bridge.jsonl",
        HMOC_CANCEL_SETTLE_MS: "999999",
      }
      for (const key of strippedKeys) {
        poisonedEnv[key] = `/live/ambient/${key.toLowerCase()}`
      }

      const isolated = buildIsolatedHostEnv(layout, poisonedEnv)

      for (const key of ALLOWED_BASE_ENV_KEYS) {
        expect(isolated[key]).toBe(poisonedEnv[key])
      }

      const rootPrefix = `${layout.isolatedRoot}${sep}`
      const redirectedKeys = [
        "HOME",
        "USERPROFILE",
        "OPENCODE_TEST_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "OPENCODE_CONFIG_DIR",
        "ND_BRIDGE_LOG",
      ] as const
      for (const key of redirectedKeys) {
        expect(isolated[key]).toBeDefined()
        expect(isolated[key]!.startsWith(rootPrefix)).toBe(true)
        expect(isolated[key]).not.toBe(poisonedEnv[key])
      }

      expect(isolated["OPENCODE_DISABLE_PROJECT_CONFIG"]).toBe("1")
      expect(isolated["OPENCODE_CONFIG_PROJECT_DISABLE"]).toBe("1")
      expect(isolated["HMOC_CANCEL_SETTLE_MS"]).toBe(S8_CANCEL_SETTLE_MS)

      for (const key of strippedKeys) {
        expect(Object.hasOwn(isolated, key)).toBe(false)
        expect(isolated[key]).toBeUndefined()
      }
    } finally {
      rmSync(isolatedRoot, { recursive: true, force: true })
    }
  }, 30_000)

  test("covers all five active provider rows with distinct peer scripts and canonical provider IDs", () => {
    expect(S8_PROVIDER_ROWS.map((row) => [row.harnessId, row.providerID])).toEqual([
      ["devin", "devin"],
      ["antigravity", "antigravity"],
      ["claude-acp", "claude-acp"],
      ["cursor", "cursor"],
      ["github-copilot", "github-copilot-acp"],
    ])
    expect(new Set(S8_PROVIDER_ROWS.map((row) => row.peerFilename)).size).toBe(5)
    expect(S8_MODES).toEqual(["rejection", "transport-loss", "cancel-timeout"])
  }, 30_000)
})

describe("ACP-V2-71 N5 opt-in: installed OpenCode 2.6.7 host S8 history proof", () => {
  test.skipIf(!OPTED_IN)(
    "drives rejection, transport-loss, and cancel-timeout across all 5 active providers through real installed OpenCode 2.6.7 HTTP API and verifies identical persisted history across server restart",
    async () => {
      const candidateRoot = verifyCandidateIdentity(CANDIDATE)
      const isolatedRoot = mkdtempSync(join(tmpdir(), "hmoc-s8-n5-"))
      const layout = createIsolatedHostLayout(isolatedRoot)

      const promptLogPath = join(layout.isolatedRoot, "prompts.jsonl")
      const cancelReadyByHarness = new Map<S8HarnessId, string>()
      const harnessesConfig: Record<string, { readonly bin: string; readonly bridge: false }> = {}

      for (const row of S8_PROVIDER_ROWS) {
        const cancelReadyPath = join(layout.isolatedRoot, `cancel-ready-${row.harnessId}.marker`)
        const fakePeerPath = join(layout.isolatedRoot, row.peerFilename)
        writeFileSync(fakePeerPath, buildFakeAcpScript(row, promptLogPath, cancelReadyPath), "utf8")
        chmodSync(fakePeerPath, 0o755)
        cancelReadyByHarness.set(row.harnessId, cancelReadyPath)
        harnessesConfig[row.harnessId] = { bin: fakePeerPath, bridge: false }
      }

      const configPayload = {
        $schema: "https://opencode.ai/config.json",
        plugins: [
          {
            package: candidateRoot,
            options: {
              harnesses: harnessesConfig,
            },
          },
        ],
      }
      writeFileSync(join(layout.configDir, "opencode.json"), `${JSON.stringify(configPayload, null, 2)}\n`, "utf8")

      const isolatedEnv = buildIsolatedHostEnv(layout, process.env)

      let server1: HostServer | undefined
      let server2: HostServer | undefined
      try {
        // Verify installed OpenCode binary version in the isolated environment.
        const versionProc = Bun.spawn(["opencode", "--version"], {
          cwd: layout.workspaceDir,
          env: isolatedEnv,
          stdout: "pipe",
          stderr: "pipe",
        })
        const versionText = (await new Response(versionProc.stdout).text()).trim()
        expect(await versionProc.exited).toBe(0)
        expect(versionText).toContain("2.6.7")

        server1 = await startOpenCodeServer({ workspaceDir: layout.workspaceDir, env: isolatedEnv })

        // Confirm zero-prompt startup discovery advertises each provider's scripted model on the real host.
        for (const row of S8_PROVIDER_ROWS) {
          await waitForProviderModel(server1, layout.workspaceDir, row.providerID, row.modelId)
        }

        const recorded = new Map<
          string,
          { readonly row: S8ProviderRow; readonly mode: S8Mode; readonly sessionID: string; readonly tools: readonly ToolSnapshot[] }
        >()

        for (const row of S8_PROVIDER_ROWS) {
          const cancelReadyPath = cancelReadyByHarness.get(row.harnessId)!
          for (const mode of S8_MODES) {
            if (mode === "cancel-timeout" && existsSync(cancelReadyPath)) {
              rmSync(cancelReadyPath, { force: true })
            }

            const createdResp = await apiJson(server1, "POST", "/api/session", {
              location: { directory: layout.workspaceDir },
              model: { providerID: row.providerID, id: row.modelId },
              title: `S8 N5 ${row.harnessId} ${mode}`,
            })
            const sessionID = getString(asRecord(asRecord(createdResp.data)?.["data"]), "id")
            expect(sessionID).toBeDefined()

            await apiJson(server1, "POST", `/api/session/${encodeURIComponent(sessionID!)}/prompt`, {
              text: `S8_MODE:${mode}`,
            })

            if (mode === "cancel-timeout") {
              await waitForFile(cancelReadyPath)
              const interrupted = await apiJson(
                server1,
                "POST",
                `/api/session/${encodeURIComponent(sessionID!)}/interrupt`,
              )
              expect(asRecord(interrupted.data)?.["interrupted"]).toBe(true)
            }

            await waitForSessionIdle(server1, sessionID!)
            const tools = await readToolSnapshots(server1, sessionID!)
            assertS8ModeHistory(row, mode, tools)
            recorded.set(`${row.harnessId}:${mode}`, { row, mode, sessionID: sessionID!, tools })
          }
        }

        expect(recorded.size).toBe(S8_PROVIDER_ROWS.length * S8_MODES.length)

        // Verify zero duplicate execution across all 5 providers x 3 failure modes (15 total).
        const promptLines = existsSync(promptLogPath)
          ? readFileSync(promptLogPath, "utf8")
              .trim()
              .split("\n")
              .filter((line) => line.length > 0)
              .map((line) => asRecord(JSON.parse(line)))
          : []
        expect(promptLines).toHaveLength(S8_PROVIDER_ROWS.length * S8_MODES.length)
        for (const row of S8_PROVIDER_ROWS) {
          for (const mode of S8_MODES) {
            expect(
              promptLines.filter(
                (entry) =>
                  getString(entry, "harness") === row.harnessId &&
                  getString(entry, "provider") === row.providerID &&
                  getString(entry, "mode") === mode,
              ),
            ).toHaveLength(1)
          }
        }

        // Stop the first server completely and start a fresh OpenCode 2.6.7 server
        // pointing at the EXACT SAME isolated XDG_DATA_HOME.
        await server1.stop()
        server1 = undefined

        server2 = await startOpenCodeServer({ workspaceDir: layout.workspaceDir, env: isolatedEnv })
        for (const row of S8_PROVIDER_ROWS) {
          for (const mode of S8_MODES) {
            const expected = recorded.get(`${row.harnessId}:${mode}`)!
            const persistedTools = await readToolSnapshots(server2, expected.sessionID)
            assertS8ModeHistory(row, mode, persistedTools)
            expect(persistedTools).toEqual(expected.tools)
          }
        }
      } finally {
        await server1?.stop().catch(() => {})
        await server2?.stop().catch(() => {})
        rmSync(isolatedRoot, { recursive: true, force: true })
      }
    },
    180_000,
  )
})
