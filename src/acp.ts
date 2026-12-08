import { spawn, type Subprocess } from "bun"
import { isWindowsPlatform, mergePlatformEnv, normalizeSpawnArgv, resolveCrossOsEnv, sameWorkspaceCwd } from "./cross-os-platform"
import { PLUGIN_ID, sharedProcessOwnership, type OwnedProcessRecord, type ProcessOwnership } from "./process-ownership"
import { declaredFallbackTargets, resolveExecutable, rethrowLaunchError } from "./launch-resolution"
import { decodeConfigOptionsResponse } from "./acp-session-catalog"
import { resolveSanitizedMcpServers, type McpServerEntry, type SanitizedMcpServer } from "./acp-model-selection"
import type { CatalogBinaryStamp } from "./core/catalog-evidence"
import type { WireDialect } from "./wire-dialect"
import {
  asBoolean,
  asRecord,
  asString,
  AcpError,
  type AcpEvents,
  type AcpJsonObject,
  type AcpOptions,
  type AvailableCommand,
  type ConfigOption,
  type InitializeResult,
  type LoadSessionResult,
  type NewSessionResult,
  type PendingPrompt,
  type PendingRequest,
  type PromptContent,
  type PromptOutcome,
  type SessionDescriptor,
  type SessionListResult,
  type ToolCallFact,
} from "./acp-types"
import {
  acpJsonRecord,
  explicitSpawnEnvFor,
  parseInitializeResult,
  parseSessionModes,
  requireAcpJsonRecord,
  scrubSpawnEnv,
  scrubStderrTail,
  stripLoaderEnv,
  toSessionDescriptor,
} from "./acp-frames"
import {
  decodeSessionUpdate,
  handleInboundAcpRequest,
  type AcpInboundRequestContext,
} from "./acp-requests"

export type {
  AgentStopped,
  FailureClass,
  OutputLine,
  SecurityWarning,
  SessionVendorCatalog,
  SessionWireMeta,
  SubagentCompleted,
  SubagentStarted,
  TerminalExit,
  TurnStats,
  UpdateMeta,
  UsageDimension,
  WireDialect,
  WireObservation,
} from "./wire-dialect"
export { antigravityDialect, devinDialect, standardDialect } from "./wire-dialect"
export { decodeConfigOptionsResponse } from "./acp-session-catalog"
export type { ConfigResponseDecode } from "./acp-session-catalog"
export type { McpServerEntry } from "./acp-model-selection"
export { AcpError } from "./acp-types"
export type {
  AcpClientCapabilities,
  AcpClientFsCapabilities,
  AcpEvents,
  AcpJson,
  AcpJsonObject,
  AcpOptions,
  AvailableCommand,
  ConfigOption,
  ConfigOptionChoice,
  ElicitationRequestParams,
  ForeignToolUpdate,
  InitializeAgentInfo,
  InitializeAuthMethod,
  InitializeResult,
  LoadSessionResult,
  NewSessionResult,
  PermissionRequestParams,
  PromptContent,
  PromptOutcome,
  ReadTextFileParams,
  ReadTextFileResult,
  SessionDescriptor,
  SessionListResult,
  SessionMode,
  SessionUpdate,
  ToolBlock,
  ToolDiff,
  WriteTextFileParams,
  WriteTextFileResult,
} from "./acp-types"
export { bindExplicitSpawnEnv, foreignToolUpdate, parseAcpJson, parseInitializeResult, scrubSpawnEnv, stripLoaderEnv, toolBlocks } from "./acp-frames"

const preparedSpawnEnvs = new WeakSet<NodeJS.ProcessEnv>()
// 16 MiB is far beyond any legitimate ACP frame; an unterminated peer frame must not grow without bound.
const MAX_ACP_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024

export const markPreparedSpawnEnv = <T extends NodeJS.ProcessEnv>(env: T): T => {
  preparedSpawnEnvs.add(env)
  return env
}

export class Acp {
  private readonly proc: Subprocess<"pipe", "pipe", "pipe">
  private readonly pending = new Map<number, PendingRequest>()
  private readonly prompts = new Map<string, PendingPrompt>()
  private readonly cancelled = new WeakSet<PendingPrompt>()
  private nextId = 1
  private buffer = ""
  private exitError: Error | undefined
  private readonly autoApprove: boolean
  private readonly events?: AcpEvents
  private readonly fsCapabilities: { readonly readTextFile: boolean; readonly writeTextFile: boolean }
  private readonly planCapability: boolean
  private readonly subagentsCapability: boolean
  private readonly toolCallFacts = new Map<string, Map<string, ToolCallFact>>()
  private readonly loadingSessions = new Map<string, number>()
  private readonly sessionCommands = new Map<string, ReadonlyArray<AvailableCommand>>()
  private readonly requestTimeoutMs: number
  private readonly dialect: WireDialect
  private stderrTail = ""
  // SET-02: the typed facts the engine answered at handshake — the probe
  // tier's whole payload, absent until a real response parsed.
  private initializedResult: InitializeResult | undefined

  get initialized(): InitializeResult | undefined {
    return this.initializedResult
  }

  availableCommandsFor(sessionId: string): ReadonlyArray<AvailableCommand> | undefined {
    return this.sessionCommands.get(sessionId)
  }

  get clientCapabilities(): { readonly fs: { readonly readTextFile: boolean; readonly writeTextFile: boolean }; readonly plan?: boolean; readonly subagents?: boolean } {
    return {
      fs: {
        readTextFile: this.fsCapabilities.readTextFile,
        writeTextFile: this.fsCapabilities.writeTextFile,
      },
      ...(this.planCapability ? { plan: true } : {}),
      ...(this.subagentsCapability ? { subagents: true } : {}),
    }
  }

  // The artifact the launch resolved and spawned — scope evidence for
  // catalog observation rows, set by the spawn caller (engine-launch).
  readonly acpBinaryProvenance: CatalogBinaryStamp | undefined

  private constructor(
    proc: Subprocess<"pipe", "pipe", "pipe">,
    options: AcpOptions,
    private readonly owned: { ownership: ProcessOwnership; record: Promise<OwnedProcessRecord> },
  ) {
    this.proc = proc
    this.autoApprove = options.autoApprove
    this.events = options.events
    // REQ-NBR-03 / PROH-13: a client fs capability is advertised and handled
    // only when explicitly requested AND its callback is installed.
    this.fsCapabilities = {
      readTextFile:
        options.clientCapabilities?.fs?.readTextFile === true && typeof options.events?.onReadTextFile === "function",
      writeTextFile:
        options.clientCapabilities?.fs?.writeTextFile === true && typeof options.events?.onWriteTextFile === "function",
    }
    this.planCapability =
      options.clientCapabilities?.plan === true && typeof options.events?.onUpdate === "function"
    this.subagentsCapability =
      options.clientCapabilities?.subagents === true && typeof options.events?.onUpdate === "function"
    this.acpBinaryProvenance = options.acpBinaryProvenance
    this.requestTimeoutMs = options.requestTimeoutMs ?? 600_000
    this.dialect = options.dialect
    void this.drain(proc.stdout)
    void this.captureStderr(proc.stderr)
    void proc.exited.then((code) => {
      const exitError = new Error(`${this.dialect.id} acp exited (code ${code})${this.stderrTail ? `: ${this.stderrTail}` : ""}`)
      this.exitError ??= exitError
      this.failPending(this.exitError)
    })
  }

  static async spawn(options: AcpOptions): Promise<Acp> {
    // MH-25: scrub known secrets once at the spawn boundary; prepared launch
    // envs skip ambient process.env re-merge so stripped vendor secrets stay stripped.
    const dialect = options.dialect
    const prepared = options.env !== undefined && preparedSpawnEnvs.has(options.env)
    const explicitEnv = options.env === undefined ? undefined : explicitSpawnEnvFor(options.env)
    const baseEnv = prepared ? options.env! : mergePlatformEnv(process.env, options.env)
    const env = stripLoaderEnv(scrubSpawnEnv(explicitEnv === undefined ? baseEnv : mergePlatformEnv(baseEnv, explicitEnv), dialect))
    const command = options.argv[0]
    if (command === undefined) throw new Error(`${dialect.displayName} ACP startup requires an executable`)
    const launchHints = { displayName: dialect.displayName, envOverride: options.spec?.envOverride }
    const executable = resolveExecutable(command, options.cwd, env, undefined, {
      extraTargets: options.spec === undefined ? undefined : declaredFallbackTargets(options.spec, command, env),
      hints: launchHints,
    })
    let proc: Subprocess<"pipe", "pipe", "pipe">
    // MH-46: a POSIX engine leads its own detached process group so close
    // and reconcile can reap the whole tree — including grandchildren a
    // launcher leaves behind. win32 spawns stay attached; taskkill /T owns
    // the tree there and no group id exists to record.
    const detached = !isWindowsPlatform()
    const argv = [
      ...normalizeSpawnArgv(
        [executable, ...options.argv.slice(1)],
        resolveCrossOsEnv({ env }),
        undefined,
        options.commandProcessor,
      ),
    ]
    try {
      proc = spawn<"pipe", "pipe", "pipe">(
        argv,
        {
          cwd: options.cwd,
          env,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          ...(detached ? { detached: true } : {}),
        },
      )
    } catch (error) { return rethrowLaunchError(executable, error, env, undefined, launchHints) }
    const ownership = options.ownership ?? sharedProcessOwnership()
    // Recorded before the first await after spawn — a child that outlives
    // this call frame is never unaccounted for.
    const record = ownership.recordOwnedProcess({
      harness: dialect.id,
      leaderPid: proc.pid,
      processGroupId: detached ? proc.pid : null,
      argv,
    }).then(
      (recorded) => recorded,
      (cause: unknown) => {
        // The durable write failed; the in-memory record still arms the
        // same group reap so the child can never be orphaned by this path.
        console.error(`[${PLUGIN_ID}] owned-process-record: ${dialect.id} pid ${proc.pid}: ${cause instanceof Error ? cause.message : String(cause)}`)
        return {
          version: 1,
          ownerRunId: ownership.runId,
          harness: dialect.id,
          leaderPid: proc.pid,
          processGroupId: detached ? proc.pid : null,
          leaderStartedAt: null,
          leaderCommand: null,
          argv,
          startedAt: new Date().toISOString(),
          hostPid: process.pid,
        } satisfies OwnedProcessRecord
      },
    )
    const client = new Acp(proc, options, { ownership, record })
    try {
      const dialectCaps = client.subagentsCapability ? dialect.clientCapabilities?.() : undefined
      const initializeResult = await client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: client.fsCapabilities,
          terminal: false,
          ...(client.planCapability ? { plan: {} } : {}),
          ...(options.events?.onElicitation !== undefined ? { elicitation: { form: {} } } : {}),
          ...(dialectCaps?.subagents === undefined ? {} : { subagents: dialectCaps.subagents }),
          ...(dialectCaps?.meta === undefined ? {} : { _meta: dialectCaps.meta }),
        },
        clientInfo: { name: "hivemind-steward-oc-devin", version: "0.1.0" },
      })
      const initialized = parseInitializeResult(initializeResult)
      const selected = initialized?.protocolVersion
      if (selected !== undefined && Number.isSafeInteger(selected) && selected !== 1) {
        throw new Error(`ACP initialize selected protocol ${selected}; this connection offered protocol 1`)
      }
      client.initializedResult = initialized
    } catch (error) {
      await client.close()
      throw error
    }
    return client
  }

  // The engine's advertised MCP transport capabilities (ACP `initialize`
  // `agentCapabilities.mcpCapabilities`); absent means no remote transport
  // was advertised — remote entries then refuse at the boundary.
  private mcpCapabilities(): { readonly http?: boolean; readonly sse?: boolean } {
    const mcp = asRecord(this.initializedResult?.agentCapabilities?.["mcpCapabilities"])
    const http = asBoolean(mcp?.http)
    return {
      ...(http === true || (http !== false && this.dialect.acceptsUnadvertisedHttpMcp === true) ? { http: true } : {}),
      ...(asBoolean(mcp?.sse) === true ? { sse: true } : {}),
    }
  }

  private sanitizeMcpServers(mcpServers: ReadonlyArray<McpServerEntry> | undefined): ReadonlyArray<SanitizedMcpServer> {
    const result = resolveSanitizedMcpServers(mcpServers, {
      ...this.mcpCapabilities(),
      ...(this.dialect.omitStdioMcpServers === true ? { omitStdio: true } : {}),
    })
    if (result.kind === "invalid") throw new Error(`${this.dialect.id} acp refused mcpServers: ${result.detail}`)
    return result.servers
  }

  private decodeSessionVendorCatalog(record: Readonly<Record<string, unknown>> | undefined): Pick<LoadSessionResult, "vendorCatalog" | "vendorCatalogStatus"> {
    const decoded = record === undefined ? undefined : this.dialect.sessionVendorCatalog?.(record)
    if (decoded?.kind === "catalog") return { vendorCatalog: decoded.catalog }
    if (decoded?.kind === "malformed") return { vendorCatalogStatus: "malformed" }
    return {}
  }

  private decodeFallbackModelsOption(record: Readonly<Record<string, unknown>> | undefined): ConfigOption | undefined {
    const models = asRecord(record?.models)
    if (models === undefined) return undefined
    const rawCurrent = models.currentModelId
    if (rawCurrent !== undefined && (typeof rawCurrent !== "string" || rawCurrent.trim() === "")) return undefined
    const currentValue = typeof rawCurrent === "string" ? rawCurrent : undefined
    const choices: Array<{ readonly value: string; readonly name: string; readonly description?: string }> = []
    if (models.availableModels !== undefined) {
      if (!Array.isArray(models.availableModels)) return undefined
      const seen = new Set<string>()
      for (const entry of models.availableModels) {
        const rec = asRecord(entry)
        const id = asString(rec?.modelId) ?? asString(rec?.id)
        if (rec === undefined || id === undefined || id.trim() === "") return undefined
        if (seen.has(id)) continue
        seen.add(id)
        const name = asString(rec.name)
        const description = asString(rec.description)
        choices.push({
          value: id,
          name: name !== undefined && name.trim() !== "" ? name : id,
          ...(description === undefined ? {} : { description }),
        })
      }
    }
    if (currentValue === undefined && choices.length === 0) return undefined
    return {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      ...(currentValue === undefined ? {} : { currentValue }),
      options: choices,
    }
  }

  private emitConfigOptionWarning(source: string, sessionId: string | undefined, detail: string): void {
    const message = `${this.dialect.id} ${source} skipped malformed configOptions: ${detail}`
    this.events?.onObservation?.({
      type: "output",
      line: {
        channel: "config-options",
        level: "warn",
        message,
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    })
    console.warn(`[${PLUGIN_ID}] ${message}`)
  }

  private mergeSessionConfigOptions(
    record: Readonly<Record<string, unknown>> | undefined,
    decoded: ReturnType<typeof decodeConfigOptionsResponse>,
    source: string,
    sessionId?: string,
  ): ReadonlyArray<ConfigOption> | undefined {
    if (decoded.kind === "malformed") {
      this.emitConfigOptionWarning(source, sessionId, decoded.detail)
    } else if (decoded.kind === "options" && decoded.skipped !== undefined && decoded.skipped.length > 0) {
      const summary = decoded.skipped
        .slice(0, 5)
        .map((item) => `[${item.index}${item.id === undefined ? "" : `:${item.id}`}] ${item.detail}`)
        .join("; ")
      this.emitConfigOptionWarning(source, sessionId, summary)
    }
    const base = decoded.kind === "options" ? decoded.configOptions : undefined
    if (base !== undefined && base.some((option) => option.id === "model" || option.category === "model")) {
      return base
    }
    const fallbackModel = this.decodeFallbackModelsOption(record)
    if (fallbackModel === undefined) return base
    return base === undefined ? [fallbackModel] : [fallbackModel, ...base]
  }

  async newSession(
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
  ): Promise<NewSessionResult> {
    const raw = await this.request("session/new", {
      cwd,
      mcpServers: this.sanitizeMcpServers(mcpServers),
      ...(meta === undefined ? {} : { _meta: meta }),
    })
    const record = asRecord(raw)
    const sessionId = asString(record?.sessionId)
    if (sessionId === undefined || sessionId.trim() === "") {
      throw new Error(`${this.dialect.id} acp session/new returned no valid sessionId`)
    }
    const modes = parseSessionModes(record?.modes)
    const configOptions = this.mergeSessionConfigOptions(
      record,
      decodeConfigOptionsResponse(record, { mode: "resilient" }),
      "session/new",
      sessionId,
    )
    const resultMeta = record?._meta === null ? null : acpJsonRecord(record?._meta)
    return {
      sessionId,
      ...(modes !== undefined ? { modes } : {}),
      ...(configOptions !== undefined ? { configOptions } : {}),
      ...this.decodeSessionVendorCatalog(record),
      ...(resultMeta === undefined ? {} : { _meta: resultMeta }),
    }
  }

  private async attachSession(
    method: "session/load" | "session/resume",
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
  ): Promise<LoadSessionResult> {
    if (method === "session/load") {
      this.loadingSessions.set(sessionId, (this.loadingSessions.get(sessionId) ?? 0) + 1)
    }
    this.toolCallFacts.delete(sessionId)
    try {
      const raw = await this.request(method, {
        sessionId,
        cwd,
        mcpServers: this.sanitizeMcpServers(mcpServers),
        ...(meta === undefined ? {} : { _meta: meta }),
      })
      const record = asRecord(raw)
      const modes = parseSessionModes(record?.modes)
      const configOptions = this.mergeSessionConfigOptions(
        record,
        decodeConfigOptionsResponse(record, { mode: "resilient" }),
        method,
        sessionId,
      )
      const resultMeta = record?._meta === null ? null : acpJsonRecord(record?._meta)
      return {
        ...(modes !== undefined ? { modes } : {}),
        ...(configOptions !== undefined ? { configOptions } : {}),
        ...this.decodeSessionVendorCatalog(record),
        ...(resultMeta === undefined ? {} : { _meta: resultMeta }),
      }
    } finally {
      if (method === "session/load") {
        const count = (this.loadingSessions.get(sessionId) ?? 1) - 1
        if (count <= 0) this.loadingSessions.delete(sessionId)
        else this.loadingSessions.set(sessionId, count)
      }
      this.toolCallFacts.delete(sessionId)
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
  ): Promise<LoadSessionResult> {
    return this.attachSession("session/load", sessionId, cwd, mcpServers, meta)
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
  ): Promise<LoadSessionResult> {
    return this.attachSession("session/resume", sessionId, cwd, mcpServers, meta)
  }

  async closeSessionIfAdvertised(sessionId: string): Promise<boolean> {
    try {
      const capabilities = acpJsonRecord(this.initializedResult?.agentCapabilities?.sessionCapabilities)
      if (acpJsonRecord(capabilities?.close) === undefined) return false
      const result = await this.request("session/close", { sessionId }).catch((error: unknown) => {
        if (error instanceof AcpError && error.code === -32002) return {}
        throw error
      })
      if (acpJsonRecord(result) === undefined) {
        throw new Error(`${this.dialect.id} acp session/close returned no valid result`)
      }
      return true
    } finally {
      this.toolCallFacts.delete(sessionId)
    }
  }

  clearToolCallFacts(sessionId: string): void {
    this.toolCallFacts.delete(sessionId)
  }

  // session/list paginates on the wire, filters every row client-side via
  // sameWorkspaceCwd, rejects repeated cursors, and shares requestTimeoutMs.
  async listSessions(cwd?: string): Promise<SessionListResult> {
    const sessions: SessionDescriptor[] = []
    const seenIds = new Set<string>()
    const followed = new Set<string>()
    const deadline = Date.now() + this.requestTimeoutMs
    let cursor: string | undefined
    for (; ;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`${this.dialect.id} acp timed out on session/list`)
      const params: Record<string, unknown> = {
        ...(cwd === undefined ? {} : { cwd }),
        ...(cursor === undefined ? {} : { cursor }),
      }
      const result = requireAcpJsonRecord(await this.request("session/list", params, remaining), `${this.dialect.id} acp session/list`)
      const rows = Array.isArray(result.sessions) ? result.sessions : []
      for (const row of rows) {
        const descriptor = toSessionDescriptor(row, this.dialect)
        if (descriptor === undefined || seenIds.has(descriptor.sessionId)) continue
        if (cwd !== undefined && !sameWorkspaceCwd(descriptor.cwd, cwd)) continue
        seenIds.add(descriptor.sessionId)
        sessions.push(descriptor)
      }
      const next = typeof result.nextCursor === "string" ? result.nextCursor : undefined
      if (next === undefined) return { sessions }
      if (followed.has(next)) {
        throw new Error(`${this.dialect.id} acp session/list offered a repeated cursor ${JSON.stringify(next)} — refusing a cyclic page walk`)
      }
      followed.add(next)
      cursor = next
    }
  }

  async prompt(sessionId: string, content: string | PromptContent[], signal?: AbortSignal): Promise<PromptOutcome> {
    signal?.throwIfAborted()
    if (this.prompts.has(sessionId)) throw new Error(`${this.dialect.id} session ${sessionId} already has a prompt in flight`)
    const pending: PendingPrompt = { chunks: [], thoughts: [] }
    this.prompts.set(sessionId, pending)
    const onAbort = () => void this.cancel(sessionId).catch(() => { })
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const result = requireAcpJsonRecord(await this.request("session/prompt", {
        sessionId,
        prompt: typeof content === "string" ? [{ type: "text", text: content }] : content,
      }), `${this.dialect.id} acp session/prompt`)
      const meta = result._meta === null ? null : acpJsonRecord(result._meta)
      const promptMeta = this.dialect.promptMeta?.(meta)
      // ACP v1 declares `stopReason` REQUIRED and a string. A present
      // non-string is neither one of the five members nor an omission, so it
      // is surfaced as the unrecognised raw value it is: the reason is quoted
      // verbatim downstream, never silently rewritten to an omission.
      const rawStopReason = result.stopReason
      const stopReason =
        rawStopReason === undefined ? undefined : typeof rawStopReason === "string" ? rawStopReason : (JSON.stringify(rawStopReason) ?? String(rawStopReason))
      return {
        ...promptMeta,
        ...(stopReason === undefined ? {} : { stopReason }),
        text: pending.chunks.join(""),
        thoughts: pending.thoughts.join(""),
        ...(meta === undefined ? {} : { _meta: meta }),
      }
    } finally {
      signal?.removeEventListener("abort", onAbort)
      this.prompts.delete(sessionId)
      this.toolCallFacts.delete(sessionId)
    }
  }

  // session/cancel is only meaningful while this client owns an in-flight
  // prompt on the session — an idle, wrong-session, settled, pre-dispatch,
  // or repeated cancel emits nothing (REQ-CANCEL-01: exactly one per flight,
  // keyed on the PendingPrompt so the next real prompt earns its own).
  async cancel(sessionId: string): Promise<void> {
    const pending = this.prompts.get(sessionId)
    if (pending === undefined || this.cancelled.has(pending)) return
    this.cancelled.add(pending)
    this.notify("session/cancel", { sessionId })
  }

  async compact(
    sessionId: string,
    options?: { readonly method?: "acp-native" | "slash-command"; readonly command?: string; readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<unknown> {
    if (options?.method === "acp-native") {
      return this.request("session/compact", { sessionId }, options.timeoutMs, options.signal)
    }
    return this.prompt(sessionId, options?.command ?? "/compact", options?.signal)
  }

  async setMode(sessionId: string, modeId: string): Promise<unknown> {
    return this.request("session/set_mode", { sessionId, modeId })
  }

  async authenticate(methodId: string, timeoutMs: number = 900_000): Promise<void> {
    await this.request("authenticate", { methodId }, Math.min(timeoutMs, 900_000))
  }

  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<unknown> {
    return this.request("session/set_config_option", typeof value === "boolean" ? { sessionId, configId, type: "boolean", value } : { sessionId, configId, value })
  }

  async setBooleanConfigOption(sessionId: string, configId: string, value: boolean): Promise<unknown> {
    return this.setConfigOption(sessionId, configId, value)
  }

  private closePromise: Promise<void> | undefined

  async close(): Promise<void> {
    // Idempotent: concurrent closes share the reap; a rejected close resets
    // so a retry (the lane kept its handle) runs a fresh — by then usually
    // instant-cleared — reap instead of rethrowing a settled failure.
    this.closePromise ??= this.closeOnce().catch((cause: unknown) => {
      this.closePromise = undefined
      throw cause
    })
    return this.closePromise
  }

  private async closeOnce(): Promise<void> {
    // Graceful close then bounded escalation lives in the ownership seam —
    // POSIX group SIGTERM→SIGKILL, win32 taskkill /T→/T /F — and a receipt
    // it cannot clear is reported by that seam, never swallowed here.
    const record = await this.owned.record
    await this.owned.ownership.reapOwnedProcess({ record, proc: this.proc }, { graceMs: 3_000 })
    if (this.exitError === undefined) {
      this.exitError = new Error(`${this.dialect.id} acp exited (closed)${this.stderrTail ? `: ${this.stderrTail}` : ""}`)
    }
    this.failPending(this.exitError)
    this.toolCallFacts.clear()
  }

  get alive(): boolean {
    return this.exitError === undefined && this.proc.exitCode === null
  }

  private request(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(`${this.dialect.id} acp ${method} aborted`))
    }
    if (!this.alive) return Promise.reject(this.exitError ?? new Error(`${this.dialect.id} acp is not running`))
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params })
    return new Promise((resolve, reject) => {
      let onAbort: (() => void) | undefined
      const cleanup = signal !== undefined
        ? () => {
            if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
          }
        : undefined
      const timer = method === "session/prompt" ? undefined : setTimeout(() => {
        this.pending.delete(id)
        cleanup?.()
        reject(new Error(`${this.dialect.id} acp timed out on ${method}`))
      }, timeoutMs ?? this.requestTimeoutMs)
      onAbort = signal !== undefined
        ? () => {
            const pending = this.pending.get(id)
            if (pending === undefined) return
            this.pending.delete(id)
            clearTimeout(pending.timer)
            reject(signal.reason instanceof Error ? signal.reason : new Error(`${this.dialect.id} acp ${method} aborted`))
          }
        : undefined
      if (onAbort !== undefined && signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true })
      }
      this.pending.set(id, {
        method,
        resolve,
        reject,
        timer,
        ...(cleanup === undefined ? {} : { onSettled: cleanup }),
      })
      try {
        this.proc.stdin.write(payload + "\n")
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        cleanup?.()
        reject(error)
      }
    })
  }

  private writeFrame(frame: unknown): void {
    if (!this.alive) return
    try { this.proc.stdin.write(JSON.stringify(frame) + "\n") } catch { }
  }
  private notify(method: string, params: unknown): void { this.writeFrame({ jsonrpc: "2.0", method, params }) }
  private respond(id: number | string, result: unknown): void { this.writeFrame({ jsonrpc: "2.0", id, result }) }
  private respondError(id: number | string, code: number, message: string, data?: unknown): void {
    this.writeFrame({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } })
  }

  private failPending(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.onSettled?.()
      pending.reject(error)
    }
    this.pending.clear()
  }

  private async drain(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder()
    const reader = stdout.getReader()
    try {
      for (; ;) {
        const { done, value } = await reader.read()
        if (done) return
        this.buffer += decoder.decode(value, { stream: true })
        let newline = this.buffer.indexOf("\n")
        while (newline !== -1) {
          const line = this.buffer.slice(0, newline).trim()
          this.buffer = this.buffer.slice(newline + 1)
          if (line) this.dispatch(line)
          newline = this.buffer.indexOf("\n")
        }
        if (this.buffer.length > MAX_ACP_STDOUT_BUFFER_BYTES) {
          const overflow = new Error(`${this.dialect.id} acp stdout frame exceeded maximum buffer size`)
          this.buffer = ""
          this.exitError ??= overflow
          this.failPending(overflow)
          void reader.cancel().catch(() => { })
          void this.close().catch(() => { })
          return
        }
      }
    } catch { }
  }

  private async captureStderr(stderr: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder()
    const reader = stderr.getReader()
    let rolling = ""
    try {
      for (; ;) {
        const { done, value } = await reader.read()
        if (done) break
        rolling += decoder.decode(value, { stream: true })
        const lines = rolling.split("\n")
        if (lines.length > 6) rolling = lines.slice(-6).join("\n")
        if (rolling.length > 4_000) rolling = rolling.slice(-4_000)
        this.stderrTail = scrubStderrTail(rolling.trim().split("\n").slice(-5).join("\n")).slice(0, 2_000)
      }
      rolling += decoder.decode()
      this.stderrTail = scrubStderrTail(rolling.trim().split("\n").slice(-5).join("\n")).slice(0, 2_000)
    } catch { }
  }

  private inboundRequestContext(): AcpInboundRequestContext {
    return {
      autoApprove: this.autoApprove,
      dialect: this.dialect,
      events: this.events,
      fsCapabilities: this.fsCapabilities,
      toolCallFacts: this.toolCallFacts,
      respond: (id, result) => this.respond(id, result),
      respondError: (id, code, message, data) => this.respondError(id, code, message, data),
    }
  }

  private dispatch(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    const message = asRecord(parsed)
    if (message === undefined) return
    const method = asString(message.method)
    const id = message.id
    if (method !== undefined && method !== "" && (typeof id === "number" || typeof id === "string")) {
      void handleInboundAcpRequest(this.inboundRequestContext(), id, method, message.params)
      return
    }
    if (method !== undefined && method !== "") {
      this.handleNotification(method, message.params)
      return
    }
    if (typeof id !== "number" || !Number.isSafeInteger(id)) return
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    pending.onSettled?.()
    const rpcError = asRecord(message.error)
    if (rpcError !== undefined) {
      const code = typeof rpcError.code === "number" && Number.isFinite(rpcError.code) ? rpcError.code : -32603
      const errMessage = typeof rpcError.message === "string" ? rpcError.message : ""
      pending.reject(new AcpError(code, errMessage, asRecord(rpcError.data), pending.method, this.dialect))
      return
    }
    pending.resolve(message.result)
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === "session/update") {
      const record = asRecord(params)
      const sessionId = asString(record?.sessionId)
      let update = decodeSessionUpdate(record?.update)
      if (!sessionId || !update) return
      if (update.sessionUpdate === "config_option_update") {
        const rawUpdate = asRecord(record?.update)
        if (rawUpdate?.configOptions !== undefined) {
          const decoded = decodeConfigOptionsResponse({ configOptions: rawUpdate.configOptions }, { mode: "resilient" })
          if (decoded.kind === "malformed") {
            this.emitConfigOptionWarning("config_option_update", sessionId, decoded.detail)
          } else if (decoded.kind === "options" && decoded.skipped !== undefined && decoded.skipped.length > 0) {
            const summary = decoded.skipped
              .slice(0, 5)
              .map((item) => `[${item.index}${item.id === undefined ? "" : `:${item.id}`}] ${item.detail}`)
              .join("; ")
            this.emitConfigOptionWarning("config_option_update", sessionId, summary)
            if (update.configOptions === undefined) {
              update = { ...update, configOptions: decoded.configOptions }
            }
          }
        }
      }
      const updateMeta = this.dialect.updateMeta?.(update) ?? {}
      const pending = this.prompts.get(sessionId)
      if (pending) {
        if (update.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string" && update.content.text) {
          pending.chunks.push(update.content.text)
        }
        if (update.sessionUpdate === "agent_thought_chunk" && typeof update.content?.text === "string" && update.content.text) {
          pending.thoughts.push(update.content.text)
        }
      }
      if (
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
        update.toolCallId !== undefined &&
        !this.loadingSessions.has(sessionId)
      ) {
        const status = update.status
        if (status === "completed" || status === "failed" || status === "cancelled") {
          const facts = this.toolCallFacts.get(sessionId)
          if (facts !== undefined) {
            facts.delete(update.toolCallId)
            if (facts.size === 0) this.toolCallFacts.delete(sessionId)
          }
        } else {
          const facts = this.toolCallFacts.get(sessionId) ?? new Map<string, ToolCallFact>()
          if (!this.toolCallFacts.has(sessionId)) this.toolCallFacts.set(sessionId, facts)
          const prior = facts.get(update.toolCallId)
          if (prior === undefined && facts.size >= 512) {
            const oldestKey = facts.keys().next().value
            if (oldestKey !== undefined) facts.delete(oldestKey)
          }
          // Declared `SessionUpdate.content` is the message-chunk shape; the
          // tool-call content array is read raw — array (incl. []) replaces,
          // null replaces with null, anything else leaves the fact unchanged.
          const rawContent: unknown = Reflect.get(update, "content")
          const nonBlankStr = (value: unknown): string | undefined =>
            typeof value === "string" && value.trim() !== "" ? value : undefined
          const nextTitle = nonBlankStr(update.title)
          const nextKind = nonBlankStr(update.kind)
          const nextRawInput = update.rawInput !== undefined && update.rawInput !== null ? update.rawInput : undefined
          const nextLocations = update.locations !== undefined && update.locations !== null ? update.locations : undefined
          facts.set(update.toolCallId, {
            ...(prior ?? {}),
            ...(nextTitle === undefined ? {} : { title: nextTitle }),
            ...(nextKind === undefined ? {} : { kind: nextKind }),
            ...(nextRawInput === undefined ? {} : { rawInput: nextRawInput }),
            ...(nextLocations === undefined ? {} : { locations: nextLocations }),
            ...(Array.isArray(rawContent) || rawContent === null ? { content: rawContent } : {}),
          })
        }
      }
      if (updateMeta.subagentCompleted !== undefined) {
        if (!this.prompts.has(sessionId)) this.toolCallFacts.delete(sessionId)
        if (updateMeta.subagentSessionId !== undefined) this.toolCallFacts.delete(updateMeta.subagentSessionId)
      }
      if (update.sessionUpdate === "available_commands_update" && Array.isArray(update.availableCommands)) {
        this.sessionCommands.set(sessionId, update.availableCommands)
        this.events?.onAvailableCommands?.(sessionId, update.availableCommands)
      } else if (update.sessionUpdate === "compaction_update") {
        this.events?.onCompactionUpdate?.(sessionId, update)
      } else if (update.sessionUpdate === "compaction_summary_chunk") {
        this.events?.onCompactionSummaryChunk?.(sessionId, update)
      }
      this.events?.onUpdate?.(sessionId, update, updateMeta)
      return
    }
    // Extension methods become typed observations through the dialect; an
    // unrecognized method yields no observation. The raw passthrough stays
    // for diagnostics/fixtures only.
    const observation = this.dialect.notification?.(method, params)
    if (observation !== undefined) this.events?.onObservation?.(observation)
    this.events?.onNotification?.(method, params)
  }
}
