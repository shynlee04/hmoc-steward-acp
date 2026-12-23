import { spawn, type Subprocess } from "bun"
import { isWindowsPlatform, mergePlatformEnv, normalizeSpawnArgv, resolveCrossOsEnv } from "./cross-os-platform"
import { PACKAGE_NAME, PACKAGE_VERSION } from "./package-version"
import { PLUGIN_ID, sharedProcessOwnership, type OwnedProcessRecord, type ProcessOwnership } from "./process-ownership"
import { declaredFallbackTargets, resolveExecutable, rethrowLaunchError } from "./launch-resolution"
import { decodeConfigOptionsResponse, hasAmbiguousDuplicateConfigOption } from "./acp-session-catalog"
import { resolveSanitizedMcpServers, type McpServerEntry, type SanitizedMcpServer } from "./acp-model-selection"
import type { CatalogBinaryStamp } from "./core/catalog-evidence"
import { decodeAuthStatusNotification, decodeTokenUsage, type AcpAuthStatusObservation, type WireDialect } from "./wire-dialect"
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
  type AcpSystemPromptInput,
  wireSystemPromptFor,
  type PendingPrompt,
  type PendingRequest,
  type PromptContent,
  type PromptOutcome,
  type ToolCallFact,
} from "./acp-types"
import {
  acpJsonRecord,
  AttachmentFrames,
  composeSpawnEnv,
  explicitSpawnEnvFor,
  parseInitializeResult,
  parseSessionModes,
  requireAcpJsonRecord,
  scrubSpawnEnv,
  scrubStderrTail,
  stripLoaderEnv,
} from "./acp-frames"
import {
  decodeSessionUpdate,
  handleInboundAcpRequest,
  type AcpInboundRequestContext,
} from "./acp-requests"
import { LegacyModelWriteCache, decodeLegacyModelsOption, summarizeSkippedConfigOptions } from "./acp-legacy-writes"

export type {
  AcpAuthStatusObservation,
  AgentStopped,
  FailureClass,
  ModelContextLimit,
  OutputLine,
  SecurityWarning,
  SessionVendorCatalog,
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
  AcpSystemPromptInput,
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
  SessionMode,
  SessionUpdate,
  ToolBlock,
  ToolDiff,
  WriteTextFileParams,
  WriteTextFileResult,
} from "./acp-types"
export { bindExplicitSpawnEnv, foreignToolUpdate, parseAcpJson, parseInitializeResult, scrubSpawnEnv, stripLoaderEnv, toolBlocks } from "./acp-frames"

const preparedSpawnEnvs = new WeakSet<NodeJS.ProcessEnv>()
// Several frames can arrive in a single read before the write promise resumes.
// Keep receive order off the wire and out of persisted catalogs.
const configFrames = new WeakMap<object, number>()
let configSequence = 0
export const configFrameOrder = (frame: unknown): number | undefined =>
  typeof frame === "object" && frame !== null ? configFrames.get(frame) : undefined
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
  // Legacy `models`-sourced sessions route model writes through `session/set_model`
  // and carry the rest of the confirmed configOptions here so v1-session never
  // keeps a second, stale ownership map for real Acp engines.
  readonly handlesLegacyModelWrites = true
  private readonly legacyModels = new LegacyModelWriteCache()
  private readonly attachments = new AttachmentFrames()
  private readonly requestTimeoutMs: number
  private readonly dialect: WireDialect
  private stderrTail = ""
  // SET-02: the typed facts the engine answered at handshake — the probe
  // tier's whole payload, absent until a real response parsed.
  private initializedResult: InitializeResult | undefined
  private latestAuthStatusValue: AcpAuthStatusObservation | undefined

  get initialized(): InitializeResult | undefined {
    return this.initializedResult
  }

  get latestAuthStatus(): AcpAuthStatusObservation | undefined {
    return this.latestAuthStatusValue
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
    const env = composeSpawnEnv(baseEnv, explicitEnv, dialect, resolveCrossOsEnv({ env: baseEnv }).platform)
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
          session: { configOptions: { boolean: {} } },
          ...(client.planCapability ? { plan: {} } : {}),
          ...(options.events?.onElicitation !== undefined ? { elicitation: { form: {} } } : {}),
          ...(dialectCaps?.subagents === undefined ? {} : { subagents: dialectCaps.subagents }),
          ...(dialectCaps?.meta === undefined ? {} : { _meta: dialectCaps.meta }),
        },
        clientInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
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
    const result = resolveSanitizedMcpServers(mcpServers, this.mcpCapabilities())
    if (result.kind === "invalid") throw new Error(`${this.dialect.id} acp refused mcpServers: ${result.detail}`)
    return result.servers
  }

  private sessionEvidence(record: Readonly<Record<string, unknown>> | undefined): Pick<LoadSessionResult, "vendorCatalog" | "vendorCatalogStatus" | "modelContextLimits" | "latestAuthStatus"> {
    const decoded = record === undefined ? undefined : this.dialect.sessionVendorCatalog?.(record)
    const modelContextLimits = record === undefined ? undefined : this.dialect.sessionModelContextLimits?.(record)
    return {
      ...(decoded?.kind === "catalog" ? { vendorCatalog: decoded.catalog } : {}),
      ...(decoded?.kind === "malformed" ? { vendorCatalogStatus: "malformed" as const } : {}),
      ...(modelContextLimits?.length ? { modelContextLimits } : {}),
      ...(this.latestAuthStatusValue === undefined ? {} : { latestAuthStatus: this.latestAuthStatusValue }),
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
  ): { readonly configOptions?: ReadonlyArray<ConfigOption>; readonly legacyModelFacet?: boolean } {
    if (decoded.kind === "malformed") {
      this.emitConfigOptionWarning(source, sessionId, decoded.detail)
    } else if (decoded.kind === "options" && decoded.skipped !== undefined && decoded.skipped.length > 0) {
      this.emitConfigOptionWarning(source, sessionId, summarizeSkippedConfigOptions(decoded.skipped))
    }
    const base = decoded.kind === "options" ? decoded.configOptions : undefined
    if (base !== undefined && base.some((option) => option.id === "model" || option.category === "model")) {
      if (sessionId !== undefined) this.legacyModels.delete(sessionId)
      return { configOptions: base }
    }
    const fallbackModel = decodeLegacyModelsOption(record)
    if (fallbackModel === undefined) {
      if (sessionId !== undefined) this.legacyModels.delete(sessionId)
      return base === undefined ? {} : { configOptions: base }
    }
    if (sessionId !== undefined) this.legacyModels.set(sessionId, fallbackModel, base ?? [])
    return {
      configOptions: base === undefined ? [fallbackModel] : [fallbackModel, ...base],
      legacyModelFacet: true,
    }
  }

  private parseSessionResult(raw: unknown, method: string, knownId?: string): NewSessionResult {
    const record = asRecord(raw)
    const sessionId = knownId ?? asString(record?.sessionId)
    if (sessionId === undefined || sessionId.trim() === "") {
      throw new Error(`${this.dialect.id} acp ${method} returned no valid sessionId`)
    }
    const modes = parseSessionModes(record?.modes)
    const mergedOptions = this.mergeSessionConfigOptions(
      record,
      decodeConfigOptionsResponse(record, { mode: "resilient" }),
      method,
      sessionId,
    )
    const resultMeta = record?._meta === null ? null : acpJsonRecord(record?._meta)
    return {
      sessionId,
      ...(this.events?.onConfigResponse ? this.attachments.begin(sessionId) : {}),
      ...(modes !== undefined ? { modes } : {}),
      ...(mergedOptions.configOptions !== undefined ? { configOptions: mergedOptions.configOptions } : {}),
      ...(mergedOptions.legacyModelFacet === true ? { legacyModelFacet: true } : {}),
      ...this.sessionEvidence(record),
      ...(resultMeta === undefined ? {} : { _meta: resultMeta }),
    }
  }

  async newSession(
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ): Promise<NewSessionResult> {
    const wireSystemPrompt = wireSystemPromptFor(systemPrompt, this.initializedResult?.agentCapabilities)
    let created!: NewSessionResult
    await this.request(
      "session/new",
      {
        cwd,
        mcpServers: this.sanitizeMcpServers(mcpServers),
        ...(wireSystemPrompt === undefined ? {} : { systemPrompt: wireSystemPrompt }),
        ...(meta === undefined ? {} : { _meta: meta }),
      },
      undefined,
      signal,
      (raw) => { created = this.parseSessionResult(raw, "session/new") },
    )
    return created
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ): Promise<NewSessionResult> {
    const wireSystemPrompt = wireSystemPromptFor(systemPrompt, this.initializedResult?.agentCapabilities)
    let created!: NewSessionResult
    await this.request(
      "session/fork",
      {
        sessionId,
        cwd,
        mcpServers: this.sanitizeMcpServers(mcpServers),
        ...(wireSystemPrompt === undefined ? {} : { systemPrompt: wireSystemPrompt }),
        ...(meta === undefined ? {} : { _meta: meta }),
      },
      undefined,
      signal,
      (raw) => { created = this.parseSessionResult(raw, "session/fork") },
    )
    return created
  }

  private async attachSession(
    method: "session/load" | "session/resume",
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ): Promise<LoadSessionResult> {
    const wireSystemPrompt = wireSystemPromptFor(systemPrompt, this.initializedResult?.agentCapabilities)
    this.loadingSessions.set(sessionId, (this.loadingSessions.get(sessionId) ?? 0) + 1)
    this.toolCallFacts.delete(sessionId)
    this.legacyModels.delete(sessionId)
    try {
      let loaded!: NewSessionResult
      await this.request(
        method,
        {
          sessionId,
          cwd,
          mcpServers: this.sanitizeMcpServers(mcpServers),
          ...(wireSystemPrompt === undefined ? {} : { systemPrompt: wireSystemPrompt }),
          ...(meta === undefined ? {} : { _meta: meta }),
        },
        undefined,
        signal,
        (raw) => { loaded = this.parseSessionResult(raw, method, sessionId) },
      )
      const { sessionId: _id, ...observation } = loaded
      return observation
    } finally {
      const count = (this.loadingSessions.get(sessionId) ?? 1) - 1
      if (count <= 0) this.loadingSessions.delete(sessionId)
      else this.loadingSessions.set(sessionId, count)
      this.toolCallFacts.delete(sessionId)
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ): Promise<LoadSessionResult> {
    return this.attachSession("session/load", sessionId, cwd, mcpServers, meta, signal, systemPrompt)
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    mcpServers?: ReadonlyArray<McpServerEntry>,
    meta?: AcpJsonObject,
    signal?: AbortSignal,
    systemPrompt?: AcpSystemPromptInput,
  ): Promise<LoadSessionResult> {
    return this.attachSession("session/resume", sessionId, cwd, mcpServers, meta, signal, systemPrompt)
  }

  async closeSessionIfAdvertised(sessionId: string): Promise<boolean> {
    try {
      const caps = this.initializedResult?.agentCapabilities
      const advertised = [caps?.session, caps?.sessionCapabilities].some((container) => {
        const close = acpJsonRecord(container)?.close
        return close === true || acpJsonRecord(close) !== undefined
      })
      if (!advertised) return false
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
      this.legacyModels.delete(sessionId)
    }
  }

  clearToolCallFacts(sessionId: string): void {
    this.toolCallFacts.delete(sessionId)
    this.legacyModels.delete(sessionId)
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
      const usage = decodeTokenUsage(result.usage)
      // ACP v1 declares `stopReason` REQUIRED and a string. A present
      // non-string is neither one of the five members nor an omission, so it
      // is surfaced as the unrecognised raw value it is: the reason is quoted
      // verbatim downstream, never silently rewritten to an omission.
      const rawStopReason = result.stopReason
      const stopReason =
        rawStopReason === undefined ? undefined : typeof rawStopReason === "string" ? rawStopReason : (JSON.stringify(rawStopReason) ?? String(rawStopReason))
      return {
        ...(stopReason === undefined ? {} : { stopReason }),
        text: pending.chunks.join(""),
        thoughts: pending.thoughts.join(""),
        ...(Object.keys(usage).length === 0 ? {} : { usage }),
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

  private settleWriteOptions(sessionId: string, options: ReadonlyArray<ConfigOption> | undefined, response: unknown): void {
    if (options === undefined) return
    this.legacyModels.recordOptions(sessionId, options)
    const effective = this.legacyModels.effectiveOptions(sessionId, options)
    if (typeof response === "object" && response !== null) this.events?.onConfigResponse?.(sessionId, effective, response)
  }

  async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<unknown> {
    return this.request("session/set_mode", { sessionId, modeId }, undefined, signal, (result) => {
      const effective = this.legacyModels.settleSetMode(sessionId, modeId, result, this.dialect.id)
      if (effective !== undefined && typeof result === "object" && result !== null) {
        this.events?.onConfigResponse?.(sessionId, effective, result)
      }
    })
  }

  async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<unknown> {
    let settled: unknown
    const raw = await this.request("session/set_model", { sessionId, modelId }, undefined, signal, (result) => {
      const outcome = this.legacyModels.settleSetModel(sessionId, modelId, result, this.dialect.id, configFrames)
      settled = outcome.response
      if (outcome.effective !== undefined && typeof settled === "object" && settled !== null) {
        this.events?.onConfigResponse?.(sessionId, outcome.effective, settled)
      }
    })
    return settled ?? raw
  }

  async authenticate(methodId: string, timeoutMs: number = 900_000): Promise<void> {
    await this.request("authenticate", { methodId }, Math.min(timeoutMs, 900_000))
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (configId === "model" && typeof value === "string" && this.legacyModels.get(sessionId) !== undefined) {
      const raw = await this.setModel(sessionId, value, signal)
      if (asRecord(raw)?.configOptions !== undefined) return raw
      const updated = this.legacyModels.get(sessionId)
      if (updated === undefined) return raw
      return { configOptions: [updated.model, ...updated.others] }
    }
    return this.request(
      "session/set_config_option",
      typeof value === "boolean" ? { sessionId, configId, type: "boolean", value } : { sessionId, configId, value },
      undefined,
      signal,
      (result) => {
        const decoded = decodeConfigOptionsResponse(result, { mode: "resilient" })
        if (decoded.kind === "options" && !hasAmbiguousDuplicateConfigOption(decoded)) {
          this.settleWriteOptions(sessionId, decoded.configOptions, result)
        }
      },
    )
  }

  async setBooleanConfigOption(
    sessionId: string,
    configId: string,
    value: boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.setConfigOption(sessionId, configId, value, signal)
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
    this.legacyModels.clear()
  }

  get alive(): boolean {
    return this.exitError === undefined && this.proc.exitCode === null
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
  ): Promise<unknown> {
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
        ...(onResult === undefined ? {} : { onResult }),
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
    if (!Object.prototype.hasOwnProperty.call(message, "result")) {
      pending.reject(new Error(`${this.dialect.id} acp ${pending.method} response carried no result`))
      return
    }
    if (pending.onResult !== undefined) {
      try {
        if (typeof message.result === "object" && message.result !== null) configFrames.set(message.result, ++configSequence)
        pending.onResult(message.result)
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
    }
    pending.resolve(message.result)
  }

  private handleNotification(method: string, params: unknown): void {
    const authStatus = decodeAuthStatusNotification(method, params, this.dialect)
    if (authStatus !== undefined) this.latestAuthStatusValue = authStatus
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
          } else if (decoded.kind === "options") {
            if (hasAmbiguousDuplicateConfigOption(decoded)) {
              const duplicate = decoded.skipped?.find((item) => item.id !== undefined && decoded.configOptions.some((option) => option.id === item.id))
              this.emitConfigOptionWarning("config_option_update", sessionId, duplicate?.detail ?? "duplicate configOptions id")
            } else {
              this.legacyModels.recordOptions(sessionId, decoded.configOptions)
              if (decoded.skipped !== undefined && decoded.skipped.length > 0) {
                this.emitConfigOptionWarning("config_option_update", sessionId, summarizeSkippedConfigOptions(decoded.skipped))
              }
              const effective = this.legacyModels.effectiveOptions(sessionId, decoded.configOptions)
              if (effective !== decoded.configOptions || update.configOptions === undefined) {
                update = { ...update, configOptions: effective }
              }
            }
          }
        }
      }
      if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
        this.legacyModels.applyMode(sessionId, update.currentModeId)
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
      if (update.sessionUpdate === "config_option_update" && update.configOptions !== undefined) {
        configFrames.set(update.configOptions, ++configSequence)
        this.attachments.observe(sessionId, update)
      } else if (update.sessionUpdate === "current_mode_update") {
        configFrames.set(update, ++configSequence)
        this.attachments.observe(sessionId, update)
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
