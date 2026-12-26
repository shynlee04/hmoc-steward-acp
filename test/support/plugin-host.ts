// Shared host double for public-Plugin.setup tests (DSH-15): one declared
// fixture surface over the host's plugin Context. Every exercised domain
// records what production calls; editors decode their input instead of
// asserting a shape, and an unmodeled editor operation throws rather than
// silently discarding work. The full host Context remains approximated at
// the single registration boundary because production admission validates
// every required contract before use; no full-host emulator is claimed.

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../../index"
import { admitServerHost, REQUIRED_SERVER_CONTRACTS } from "../../src/host-compatibility"
import type { HostDiagnostic, RequiredHostContract } from "../../src/host-compatibility"
import type { NativeDelegationDriver } from "../../src/opencode/provider-adapter"

type SetupContext = Parameters<typeof plugin.setup>[0]

export interface HostToolResult {
  readonly content?: string
  readonly metadata?: Record<string, unknown>
  readonly output?: unknown
}

export interface HostToolRecord {
  readonly id?: string
  readonly name: string
  readonly description?: string
  // The published input/output schemas — captured verbatim so tests can
  // assert the advertised shape independently of executor acceptance.
  readonly input?: unknown
  readonly output?: unknown
  // The host partition facet: `codemode: false` routes a tool onto the
  // direct provider surface; anything else joins the CodeMode catalog.
  readonly options?: {
    readonly codemode?: boolean
    readonly permission?: string
    readonly namespace?: string
  }
  execute: (
    input: unknown,
    context: { readonly sessionID: string; readonly signal: AbortSignal; readonly agent?: string },
  ) => Promise<HostToolResult>
}

export interface HostSkillRecord {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly autoinvoke?: boolean
  readonly path: string
  readonly content: string
}

export interface HostCommandRecord {
  readonly name: string
  readonly description?: string
  execute: (input: { readonly sessionID: string; readonly prompt: { readonly text: string }; readonly delivery: "steer" | "queue" }) => Promise<void>
}

const registration = { dispose: async () => {} }

const STORAGE_BACKING = Symbol.for("hmoc-steward.test.storage-backing")

// The Map-backed KV every fixture shares — `map` is the test's
// read/write ledger for seeded documents and mid-test mutation, and the
// same map is the stub-installable backing so get/set/scan never diverge.
export const hostStorage = () => {
  const map = new Map<string, unknown>()
  const storage = {
    map,
    get: async (key: string) => map.get(key),
    set: async (key: string, value: unknown) => void map.set(key, value),
    remove: async (key: string) => void map.delete(key),
    scan: async (options: { prefix: string; limit?: number; after?: string }) => {
      const keys = [...map.keys()].filter((key) => key.startsWith(options.prefix)).sort()
      const start = options.after === undefined ? 0 : keys.indexOf(options.after) + 1
      const window = keys.slice(start, options.limit === undefined ? undefined : start + options.limit)
      const entries = window.map((key) => ({ key, value: map.get(key) }))
      const more = start + window.length < keys.length
      return more ? { entries, next: window.at(-1) } : { entries }
    },
  }
  Object.defineProperty(storage, STORAGE_BACKING, { value: map })
  return storage
}

export type HostStorage = ReturnType<typeof hostStorage>

// The host builtin row. Its schema is the contract native subagent calls
// must satisfy; the double never executes it.
const builtinSubagent: HostToolRecord = {
  id: "subagent",
  name: "subagent",
  description: "Spawns an agent in a child session to work on the specified task.",
  input: {
    type: "object",
    properties: {
      agent: { type: "string" },
      description: { type: "string" },
      prompt: { type: "string" },
      model: { type: "string" },
      sessionID: { type: "string", pattern: "^ses" },
      background: { type: "boolean" },
    },
    required: ["agent", "description", "prompt"],
  },
  output: {
    type: "object",
    properties: {
      sessionID: { type: "string" },
      status: { enum: ["running", "completed", "error"] },
      output: { type: "string" },
    },
    required: ["sessionID", "status", "output"],
    additionalProperties: false,
  },
  options: { codemode: false },
  execute: async () => {
    throw new Error("subagent predecessor must never execute through a host double")
  },
}

// The captured RPC surface — contract id → the handlers the plugin
// registered plus the events the registration emitted, both asserted by
// contract tests rather than trusting a re-implementation.
export interface HostRpcRegistration {
  readonly contractId: string
  readonly handlers: Record<string, (input: unknown, context: { signal: AbortSignal; error: unknown }) => Promise<unknown>>
  readonly emit: (name: string, data: unknown) => Promise<void>
  // Subscribe to emitted events — the client side's `events.on` wiring.
  readonly onEvent: (listener: (name: string, data: unknown) => void) => () => void
}

export interface PluginHostSpec {
  readonly options?: Record<string, unknown>
  readonly directory?: string
  readonly project?: {
    readonly id: string
    readonly directory: string
    readonly canonical: string
  }
  readonly storage?: HostStorage
  // Same-remote rows a broad {projectID} lookup can return. The settings
  // fence must never consult this enumeration; it is here so tests can
  // prove the query is absent, not to model a trusted location.
  readonly worktreePeers?: readonly string[]
  // Model a host without the worktree domain.
  readonly worktreeAbsent?: boolean
  readonly rpcAbsent?: boolean
  // "missing": session.get throws a transport-shaped failure (not the
  // absent contract — the resolved-role `unknown` leg; the default for
  // tool-only drives). "absent-row": session.get throws the host's own
  // `Session not found: <id>` shape — the genuinely-absent row that reads
  // `complete:false`, never `unknown`. "child-row": a driven native
  // admission gets the durable child-shaped row the real host serves
  // (delegate-setup class).
  readonly sessionGet?: "missing" | "absent-row" | "child-row"
  // DSH-15 amendment leg: the `agent.get` row the shared roleScope port
  // reads per devin_session call. Absent keeps the default
  // `{data: undefined}` → `unestablished` posture; a throwing hook is the
  // read's transport failure; a row's `permissions` is the host's fully
  // transformed effective ruleset (agent pipeline output verbatim).
  readonly agentGet?: (input: {
    readonly agentID: string
    readonly location: { readonly directory: string }
  }) => Promise<{
    readonly data?: {
      readonly permissions?: ReadonlyArray<{
        readonly action: string
        readonly resource: string
        readonly effect: "allow" | "deny" | "ask"
      }>
    }
  }>
  // The provider stamped on child-row session reads — the owning route
  // `verifyOwnedChild` checks (`model.providerID`). Defaults to the
  // devin-native route this fixture's driven admissions use.
  readonly childModelProviderID?: string
  // A caller-supplied `subagent` builtin execute. The default record never
  // runs; a join drive through the real delegate tool supplies the host
  // behavior it composes — a running-child `output` result claims the
  // call's frozen creation policy through the tool's own fast path.
  readonly subagent?: (
    input: unknown,
    context: { readonly sessionID: string; readonly signal: AbortSignal },
  ) => Promise<Record<string, unknown>>
}

export interface HostHookCall {
  readonly surface: "tool" | "aisdk" | "session" | "permission"
  readonly name: string
  readonly callback: (event: unknown) => unknown
  readonly scope?: unknown
}

export interface HostPromptCall {
  readonly sessionID: string
  readonly text: string
  readonly delivery?: string
}

export interface HostSyntheticCall {
  readonly sessionID: string
  readonly text: string
  readonly description?: string
  readonly metadata?: Record<string, unknown>
  readonly delivery?: string
  readonly resume?: boolean
}

export type HostSessionCreateCall = Readonly<Record<string, unknown>>
export type HostPermissionReplyCall = Readonly<Record<string, unknown>>
export type HostPermissionAssertCall = Readonly<Record<string, unknown>>

export interface HostRpcCall {
  readonly id: string
  readonly handlers: Readonly<Record<string, unknown>>
}

export interface HostProviderRow {
  readonly provider: Record<string, unknown>
  readonly models: ReadonlyMap<string, Record<string, unknown>>
}

interface ProviderEditor {
  readonly get: (id: string) => { readonly provider: Record<string, unknown>; readonly models: Map<string, Record<string, unknown>> } | undefined
  readonly add: (input: unknown) => void
  readonly update: (input: unknown, mutate?: (provider: Record<string, unknown>) => void) => void
  readonly models: { readonly set: (providerID: string, rows: unknown) => void }
}

interface ToolEditor {
  add(input: unknown): void
  get(id: string): HostToolRecord | undefined
  update(): void
  remove(id: string): void
  list(): readonly HostToolRecord[]
  namespace(): void
}

interface SkillEditor {
  add(input: unknown): void
  get(id: string): HostSkillRecord | undefined
  update(): void
  remove(id: string): void
  list(): readonly HostSkillRecord[]
}

interface CommandEditor {
  add(input: unknown): void
}

interface AgentEditor {
  get(id: string): Record<string, unknown> | undefined
  update(id: string, mutate: unknown): void
}

interface HostDoubleState {
  readonly hooks: HostHookCall[]
  readonly sessionCreates: HostSessionCreateCall[]
  readonly prompts: HostPromptCall[]
  readonly synthetics: HostSyntheticCall[]
  readonly permissionReplies: HostPermissionReplyCall[]
  readonly permissionAsserts: HostPermissionAssertCall[]
  readonly rpcRegistrations: Map<string, HostRpcRegistration>
  readonly rpcEmits: { readonly contractId: string; readonly name: string; readonly data: unknown }[]
  readonly tools: Map<string, HostToolRecord>
  readonly skills: Map<string, HostSkillRecord>
  readonly commands: Map<string, HostCommandRecord>
  readonly agents: Map<string, Record<string, unknown>>
  readonly languages: Map<string, NativeDelegationDriver>
  readonly provider: {
    readonly base: Map<string, HostProviderRow>
    readonly transforms: Map<(editor: ProviderEditor) => void, true>
    committed: Map<string, HostProviderRow>
    replayed: boolean
    reloadCalls: number
    onCommit?: (rows: Map<string, HostProviderRow>) => void
  }
}

const newHostDoubleState = (): HostDoubleState => ({
  hooks: [],
  sessionCreates: [],
  prompts: [],
  synthetics: [],
  permissionReplies: [],
  permissionAsserts: [],
  rpcRegistrations: new Map(),
  rpcEmits: [],
  tools: new Map(),
  skills: new Map(),
  commands: new Map(),
  agents: new Map(),
  languages: new Map(),
  provider: { base: new Map(), transforms: new Map(), committed: new Map(), replayed: false, reloadCalls: 0 },
})

const hostDoubleStates = new WeakMap<object, HostDoubleState>()

const hostDoubleState = (ctx: object): HostDoubleState => {
  let state = hostDoubleStates.get(ctx)
  if (state === undefined) {
    state = newHostDoubleState()
    hostDoubleStates.set(ctx, state)
  }
  return state
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isCallable = (value: unknown): value is (...args: unknown[]) => unknown => typeof value === "function"

const requireRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`host-double ${label} must be an object`)
  return value
}

const requireString = (record: Record<string, unknown>, key: string, label: string): string => {
  const value = record[key]
  if (typeof value !== "string" || value === "") throw new Error(`host-double ${label} needs a non-empty string "${key}"`)
  return value
}

const optionalString = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

const decodeToolResult = (value: unknown): HostToolResult => {
  if (value === undefined) return {}
  const record = requireRecord(value, "tool.execute result")
  const content = record["content"]
  if (content !== undefined && typeof content !== "string") throw new Error("host-double tool.execute content must be a string")
  const metadata = record["metadata"]
  if (metadata !== undefined && !isRecord(metadata)) throw new Error("host-double tool.execute metadata must be an object")
  return {
    ...(content === undefined ? {} : { content }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(record["output"] === undefined ? {} : { output: record["output"] }),
  }
}

interface StandardSchemaShape {
  readonly validate: (value: unknown) => unknown
  readonly jsonSchema?: {
    readonly input?: (options: { readonly target: string }) => unknown
    readonly output?: (options: { readonly target: string }) => unknown
  }
}

const standardPropsOf = (schema: unknown): StandardSchemaShape | undefined => {
  if (!isRecord(schema)) return undefined
  const std = schema["~standard"]
  if (!isRecord(std)) return undefined
  const validate = std["validate"]
  if (!isCallable(validate)) return undefined
  const rawJson = isRecord(std["jsonSchema"]) ? std["jsonSchema"] : undefined
  const inputFn = rawJson !== undefined && isCallable(rawJson["input"]) ? rawJson["input"] : undefined
  const outputFn = rawJson !== undefined && isCallable(rawJson["output"]) ? rawJson["output"] : undefined
  return {
    validate: (value) => Reflect.apply(validate, std, [value]),
    ...(rawJson === undefined
      ? {}
      : {
          jsonSchema: {
            ...(inputFn === undefined ? {} : { input: (opts) => Reflect.apply(inputFn, rawJson, [opts]) }),
            ...(outputFn === undefined ? {} : { output: (opts) => Reflect.apply(outputFn, rawJson, [opts]) }),
          },
        }),
  }
}

const validateStandardValue = async (
  schema: StandardSchemaShape,
  value: unknown,
  label: string,
): Promise<unknown> => {
  const raw: unknown = await Promise.resolve(schema.validate(value))
  const res = requireRecord(raw, `${label} standard validate result`)
  const issues = res["issues"]
  if (Array.isArray(issues) && issues.length > 0) {
    const msgs = issues.map((issue) =>
      isRecord(issue) && typeof issue["message"] === "string" ? issue["message"] : String(issue),
    )
    throw new Error(`${label}: ${msgs.join(", ")}`)
  }
  return res["value"]
}

const decodeToolRecord = (value: unknown): HostToolRecord => {
  const record = requireRecord(value, "tool add")
  const name = requireString(record, "name", "tool add")
  const execute = record["execute"]
  if (!isCallable(execute)) throw new Error("host-double tool add needs an execute function")
  const options = isRecord(record["options"]) ? record["options"] : undefined
  const inputSchema = record["input"]
  const outputSchema = record["output"]
  const inputStd = standardPropsOf(inputSchema)
  const outputStd = standardPropsOf(outputSchema)
  if (inputStd?.jsonSchema?.input !== undefined) {
    requireRecord(inputStd.jsonSchema.input({ target: "draft-2020-12" }), "tool.input jsonSchema.input")
  }
  if (outputStd?.jsonSchema?.output !== undefined) {
    requireRecord(outputStd.jsonSchema.output({ target: "draft-2020-12" }), "tool.output jsonSchema.output")
  }
  return {
    ...(typeof record["id"] === "string" ? { id: record["id"] } : {}),
    name,
    ...(typeof record["description"] === "string" ? { description: record["description"] } : {}),
    input: inputSchema,
    output: outputSchema,
    ...(options === undefined
      ? {}
      : {
          options: {
            ...(typeof options["codemode"] === "boolean" ? { codemode: options["codemode"] } : {}),
            ...(typeof options["permission"] === "string" ? { permission: options["permission"] } : {}),
            ...(typeof options["namespace"] === "string" ? { namespace: options["namespace"] } : {}),
          },
        }),
    execute: async (input, context) => {
      const validatedInput =
        inputStd === undefined
          ? input
          : await validateStandardValue(inputStd, input, `Invalid arguments for tool "${name}"`)
      const rawResult: unknown = await Reflect.apply(execute, record, [validatedInput, context])
      const resultRecord = rawResult === undefined ? {} : requireRecord(rawResult, "tool.execute result")
      if (outputSchema === undefined) {
        if ("output" in resultRecord) {
          throw new Error("Tool result declared output without an output schema")
        }
        return decodeToolResult(rawResult)
      }
      if (!("output" in resultRecord)) {
        throw new Error("Tool did not return its declared output")
      }
      const settledOutput =
        outputStd === undefined
          ? resultRecord["output"]
          : await validateStandardValue(
              outputStd,
              resultRecord["output"],
              "Tool returned an invalid value for its output schema",
            )
      const decoded = decodeToolResult(rawResult)
      return {
        ...(decoded.content === undefined ? {} : { content: decoded.content }),
        ...(decoded.metadata === undefined ? {} : { metadata: decoded.metadata }),
        output: settledOutput,
      }
    },
  }
}

const decodeSkillRecord = (value: unknown): HostSkillRecord => {
  const record = requireRecord(value, "skill add")
  const autoinvoke = record["autoinvoke"]
  if (autoinvoke !== undefined && typeof autoinvoke !== "boolean") {
    throw new Error("host-double skill add autoinvoke must be a boolean")
  }
  return {
    id: requireString(record, "id", "skill add"),
    name: requireString(record, "name", "skill add"),
    ...(typeof record["description"] === "string" ? { description: record["description"] } : {}),
    ...(autoinvoke === undefined ? {} : { autoinvoke }),
    path: requireString(record, "path", "skill add"),
    content: requireString(record, "content", "skill add"),
  }
}

const decodeCommandRecord = (value: unknown): HostCommandRecord => {
  const record = requireRecord(value, "command add")
  const execute = record["execute"]
  if (!isCallable(execute)) throw new Error("host-double command add needs an execute function")
  return {
    name: requireString(record, "name", "command add"),
    ...(typeof record["description"] === "string" ? { description: record["description"] } : {}),
    execute: async (input) => {
      await Reflect.apply(execute, record, [input])
    },
  }
}

const toolEditor = (state: HostDoubleState, builtin: HostToolRecord, added?: Set<string>): ToolEditor => ({
  add: (input) => {
    const tool = decodeToolRecord(input)
    state.tools.set(tool.name, tool)
    added?.add(tool.name)
  },
  get: (id) => state.tools.get(id) ?? (id === builtin.name ? builtin : undefined),
  update: () => {
    throw new Error("host-double tool editor update is not modeled")
  },
  remove: (id) => void state.tools.delete(id),
  list: () => [...state.tools.values()],
  namespace: () => {
    throw new Error("host-double tool editor namespace is not modeled")
  },
})

const skillEditor = (state: HostDoubleState, added?: Set<string>): SkillEditor => ({
  add: (input) => {
    const skill = decodeSkillRecord(input)
    state.skills.set(skill.id, skill)
    added?.add(skill.id)
  },
  get: (id) => state.skills.get(id),
  update: () => {
    throw new Error("host-double skill editor update is not modeled")
  },
  remove: (id) => void state.skills.delete(id),
  list: () => [...state.skills.values()],
})

const commandEditor = (state: HostDoubleState, added?: Set<string>): CommandEditor => ({
  add: (input) => {
    const command = decodeCommandRecord(input)
    state.commands.set(command.name, command)
    added?.add(command.name)
  },
})

const agentEditor = (state: HostDoubleState, added?: Set<string>): AgentEditor => ({
  get: (id) => state.agents.get(id),
  update: (id, mutate) => {
    if (!isCallable(mutate)) throw new Error("host-double agent editor update needs a mutator")
    const existed = state.agents.has(id)
    const agent = state.agents.get(id) ?? { id, name: id, mode: "primary", hidden: false }
    Reflect.apply(mutate, agent, [agent])
    state.agents.set(id, agent)
    if (!existed) added?.add(id)
  },
})

const cloneProviderRow = (row: HostProviderRow): HostProviderRow => ({
  provider: { ...row.provider },
  models: new Map(row.models),
})

const providerModels = (value: unknown): Map<string, Record<string, unknown>> => {
  const models = new Map<string, Record<string, unknown>>()
  if (value instanceof Map) {
    for (const [id, row] of value) if (typeof id === "string" && isRecord(row)) models.set(id, row)
    return models
  }
  if (Array.isArray(value)) {
    for (const row of value) if (isRecord(row) && typeof row.id === "string") models.set(row.id, row)
    return models
  }
  if (isRecord(value)) {
    for (const [id, row] of Object.entries(value)) if (isRecord(row)) models.set(id, row)
  }
  return models
}

const providerRowFrom = (input: unknown): [string, HostProviderRow] | undefined => {
  if (!isRecord(input)) return undefined
  const nested = isRecord(input.provider) ? input.provider : isRecord(input.info) ? input.info : input
  const id = typeof nested.id === "string" ? nested.id : typeof input.id === "string" ? input.id : undefined
  if (id === undefined) return undefined
  return [id, { provider: { ...nested, id }, models: providerModels(input.models) }]
}

const providerEditor = (candidate: Map<string, HostProviderRow>): ProviderEditor => ({
  get: (id) => {
    const row = candidate.get(id)
    return row === undefined ? undefined : { provider: row.provider, models: new Map(row.models) }
  },
  add: (input) => {
    const row = providerRowFrom(input)
    if (row === undefined) throw new Error("invalid provider row for add")
    candidate.set(row[0], row[1])
  },
  update: (input, mutate) => {
    if (typeof input === "string" && typeof mutate === "function") {
      const existing = candidate.get(input)
      if (existing === undefined) throw new Error(`unknown provider for update: ${input}`)
      const nextProvider: Record<string, unknown> = { ...existing.provider }
      mutate(nextProvider)
      candidate.set(input, { provider: nextProvider, models: existing.models })
      return
    }
    const row = providerRowFrom(input)
    if (row === undefined) throw new Error("invalid provider row for update")
    candidate.set(row[0], row[1])
  },
  models: {
    set: (providerID, rows) => {
      const existing = candidate.get(providerID)
      candidate.set(providerID, {
        provider: existing?.provider ?? { id: providerID },
        models: providerModels(rows),
      })
    },
  },
})

const replayProvider = (state: HostDoubleState): void => {
  const candidate = new Map<string, HostProviderRow>()
  for (const [id, row] of state.provider.base) candidate.set(id, cloneProviderRow(row))
  for (const run of state.provider.transforms.keys()) run(providerEditor(candidate))
  state.provider.committed = candidate
  state.provider.replayed = true
  state.provider.onCommit?.(candidate)
}

const registerProviderTransform = async (state: HostDoubleState, fn: unknown): Promise<{ dispose: () => Promise<void> }> => {
  if (!isCallable(fn)) throw new Error("host-double provider.transform needs an editor callback")
  const run = (editor: ProviderEditor) => void Reflect.apply(fn, undefined, [editor])
  state.provider.transforms.set(run, true)
  try {
    replayProvider(state)
  } catch (error) {
    state.provider.transforms.delete(run)
    if (state.provider.replayed) replayProvider(state)
    throw error
  }
  return {
    dispose: async () => {
      if (state.provider.transforms.delete(run) && state.provider.replayed) replayProvider(state)
    },
  }
}

const providerRowsOf = (state: HostDoubleState): ReadonlyMap<string, HostProviderRow> =>
  state.provider.replayed ? state.provider.committed : state.provider.base

const providerFlatRecord = (row: HostProviderRow): Record<string, unknown> => ({
  ...row.provider,
  models: Object.fromEntries(row.models),
})

const decodeAgentGetInput = (input: unknown): { agentID: string; location: { directory: string } } => {
  const record = requireRecord(input, "agent.get input")
  const location = requireRecord(record["location"], "agent.get location")
  return { agentID: requireString(record, "agentID", "agent.get"), location: { directory: requireString(location, "directory", "agent.get location") } }
}

const decodeSessionGetInput = (input: unknown): { sessionID: string } => {
  const record = requireRecord(input, "session.get input")
  return { sessionID: requireString(record, "sessionID", "session.get") }
}

const createSession = async (state: HostDoubleState, input?: unknown) => {
  const record = input === undefined ? {} : requireRecord(input, "session.create input")
  state.sessionCreates.push(record)
  const requestedId = optionalString(record, "id")
  const id = requestedId !== undefined && requestedId !== "" ? requestedId : `ses_created_${state.sessionCreates.length}`
  const parentID = optionalString(record, "parentID")
  const title = optionalString(record, "title")
  const agent = optionalString(record, "agent")
  const model = isRecord(record["model"]) ? record["model"] : undefined
  const metadata = isRecord(record["metadata"]) ? record["metadata"] : undefined
  const permissions = Array.isArray(record["permissions"]) ? record["permissions"] : undefined
  return {
    id,
    ...(parentID === undefined ? {} : { parentID }),
    ...(title === undefined ? {} : { title }),
    ...(agent === undefined ? {} : { agent }),
    ...(model === undefined ? {} : { model }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(permissions === undefined ? {} : { permissions }),
  }
}

const decodePromptInput = (input: unknown): HostPromptCall => {
  const record = requireRecord(input, "session.prompt input")
  const delivery = optionalString(record, "delivery")
  return {
    sessionID: requireString(record, "sessionID", "session.prompt"),
    text: requireString(record, "text", "session.prompt"),
    ...(delivery === undefined ? {} : { delivery }),
  }
}

const decodeSyntheticInput = (input: unknown): HostSyntheticCall => {
  const record = requireRecord(input, "session.synthetic input")
  const description = optionalString(record, "description")
  const delivery = optionalString(record, "delivery")
  const metadata = record["metadata"]
  if (metadata !== undefined && !isRecord(metadata)) {
    throw new Error("host-double session.synthetic metadata must be an object")
  }
  const resume = record["resume"]
  if (resume !== undefined && typeof resume !== "boolean") {
    throw new Error("host-double session.synthetic resume must be a boolean")
  }
  return {
    sessionID: requireString(record, "sessionID", "session.synthetic"),
    text: requireString(record, "text", "session.synthetic"),
    ...(description === undefined ? {} : { description }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(delivery === undefined ? {} : { delivery }),
    ...(resume === undefined ? {} : { resume }),
  }
}

const decodeRpcDefinition = (value: unknown): { id: string } => {
  const record = requireRecord(value, "rpc.register definition")
  return { id: requireString(record, "id", "rpc.register definition") }
}

const decodeRpcHandlers = (value: unknown): HostRpcRegistration["handlers"] => {
  const record = requireRecord(value, "rpc.register handlers")
  const handlers: Record<string, (input: unknown, context: { signal: AbortSignal; error: unknown }) => Promise<unknown>> = {}
  for (const [name, handler] of Object.entries(record)) {
    if (!isCallable(handler)) throw new Error(`host-double rpc.register handler "${name}" is not callable`)
    handlers[name] = async (input, context) => Reflect.apply(handler, undefined, [input, context])
  }
  return handlers
}

const toolDomain = (state: HostDoubleState, builtin: HostToolRecord) => ({
  transform: async (fn: unknown) => {
    if (!isCallable(fn)) throw new Error("host-double tool.transform needs an editor callback")
    const added = new Set<string>()
    Reflect.apply(fn, undefined, [toolEditor(state, builtin, added)])
    return {
      dispose: async () => {
        for (const name of added) state.tools.delete(name)
      },
    }
  },
  hook: async (name: string, callback: unknown, scope?: unknown) => {
    if (!isCallable(callback)) throw new Error("host-double tool.hook needs a callback")
    state.hooks.push({ surface: "tool", name, callback, ...(scope === undefined ? {} : { scope }) })
    return registration
  },
  list: async () => [...state.tools.values()],
  reload: async () => {
    throw new Error("host-double tool.reload is not modeled")
  },
})

const skillDomain = (state: HostDoubleState) => ({
  transform: async (fn: unknown) => {
    if (!isCallable(fn)) throw new Error("host-double skill.transform needs an editor callback")
    const added = new Set<string>()
    Reflect.apply(fn, undefined, [skillEditor(state, added)])
    return {
      dispose: async () => {
        for (const id of added) state.skills.delete(id)
      },
    }
  },
  reload: async () => {
    throw new Error("host-double skill.reload is not modeled")
  },
})

const commandDomain = (state: HostDoubleState) => ({
  transform: async (fn: unknown) => {
    if (!isCallable(fn)) throw new Error("host-double command.transform needs an editor callback")
    const added = new Set<string>()
    Reflect.apply(fn, undefined, [commandEditor(state, added)])
    return {
      dispose: async () => {
        for (const name of added) state.commands.delete(name)
      },
    }
  },
  reload: async () => {
    throw new Error("host-double command.reload is not modeled")
  },
})

const providerDomain = (state: HostDoubleState) => ({
  transform: (fn: unknown) => registerProviderTransform(state, fn),
  reload: async () => {
    state.provider.reloadCalls += 1
    if (state.provider.transforms.size > 0) replayProvider(state)
  },
  get: async (input?: unknown) => {
    const providerID = isRecord(input) && typeof input["providerID"] === "string" ? input["providerID"] : undefined
    if (providerID === undefined) return { data: undefined }
    const row = providerRowsOf(state).get(providerID)
    return row === undefined ? { data: undefined } : { data: providerFlatRecord(row) }
  },
})

const agentDomain = (state: HostDoubleState, spec: PluginHostSpec) => ({
  transform: async (fn: unknown) => {
    if (!isCallable(fn)) throw new Error("host-double agent.transform needs an editor callback")
    const added = new Set<string>()
    Reflect.apply(fn, undefined, [agentEditor(state, added)])
    return {
      dispose: async () => {
        for (const id of added) state.agents.delete(id)
      },
    }
  },
  get: async (input: unknown) => (spec.agentGet === undefined ? { data: undefined } : spec.agentGet(decodeAgentGetInput(input))),
  list: async () => ({ data: [] }),
})

const aisdkDomain = (state: HostDoubleState) => ({
  hook: async (name: string, fn: unknown, scope?: unknown) => {
    if (!isCallable(fn)) throw new Error("host-double aisdk.hook needs a callback")
    const providerID = isRecord(scope) && typeof scope["providerID"] === "string" ? scope["providerID"] : undefined
    if (providerID === undefined) throw new Error("host-double aisdk.hook needs a providerID scope")
    state.hooks.push({ surface: "aisdk", name, callback: fn, scope })
    const event: { language?: NativeDelegationDriver } = {}
    Reflect.apply(fn, undefined, [event])
    if (event.language !== undefined) state.languages.set(providerID, event.language)
    return {
      dispose: async () => {
        if (event.language !== undefined && state.languages.get(providerID) === event.language) {
          state.languages.delete(providerID)
        }
      },
    }
  },
})

const sessionDomain = (state: HostDoubleState, spec: PluginHostSpec) => ({
  hook: async (name: string, callback: unknown, scope?: unknown) => {
    if (!isCallable(callback)) throw new Error("host-double session.hook needs a callback")
    state.hooks.push({ surface: "session", name, callback, ...(scope === undefined ? {} : { scope }) })
    return registration
  },
  create: (input?: unknown) => createSession(state, input),
  get: async (input: unknown) => {
    const { sessionID } = decodeSessionGetInput(input)
    if (spec.sessionGet === "absent-row") throw new Error(`Session not found: ${sessionID}`)
    if (spec.sessionGet === "child-row") {
      return { id: sessionID, parentID: "ses_parent", permissions: [], model: { providerID: spec.childModelProviderID ?? "devin-native" } }
    }
    throw new Error("session not found")
  },
  prompt: async (input: unknown) => {
    state.prompts.push(decodePromptInput(input))
  },
  synthetic: async (input: unknown) => {
    const call = decodeSyntheticInput(input)
    state.synthetics.push(call)
    return { id: `syn_${state.synthetics.length}`, ...call }
  },
  context: async () => [],
})

const permissionDomain = (state: HostDoubleState) => ({
  assert: async (input: unknown) => {
    state.permissionAsserts.push(requireRecord(input, "permission.assert input"))
  },
  hook: async (name: string, callback: unknown, scope?: unknown) => {
    if (!isCallable(callback)) throw new Error("host-double permission.hook needs a callback")
    state.hooks.push({ surface: "permission", name, callback, ...(scope === undefined ? {} : { scope }) })
    return registration
  },
  reply: async (input: unknown) => {
    state.permissionReplies.push(requireRecord(input, "permission.reply input"))
  },
})

const eventDomain = () => {
  type QueuedEvent = { readonly type: string; readonly data: Record<string, unknown> }
  const subscribers = new Set<(event: QueuedEvent) => void>()
  return {
    domain: {
      subscribe: (options?: { readonly signal?: AbortSignal }) => {
        const signal = options?.signal
        const queue: QueuedEvent[] = []
        let wake: (() => void) | undefined
        const push = (event: QueuedEvent): void => {
          queue.push(event)
          wake?.()
          wake = undefined
        }
        const cleanup = (): void => {
          subscribers.delete(push)
          signal?.removeEventListener("abort", cleanup)
          wake?.()
          wake = undefined
        }
        if (!signal?.aborted) {
          subscribers.add(push)
          signal?.addEventListener("abort", cleanup, { once: true })
        }
        return {
          [Symbol.asyncIterator]: () => ({
            next: async (): Promise<IteratorResult<QueuedEvent>> => {
              while (queue.length === 0) {
                if (signal?.aborted) {
                  cleanup()
                  return { done: true, value: undefined }
                }
                await new Promise<void>((resolve) => {
                  wake = resolve
                })
              }
              if (signal?.aborted) {
                cleanup()
                return { done: true, value: undefined }
              }
              const next = queue.shift()
              if (next === undefined) return { done: true, value: undefined }
              return { done: false, value: next }
            },
            return: async (): Promise<IteratorResult<QueuedEvent>> => {
              cleanup()
              return { done: true, value: undefined }
            },
          }),
        }
      },
    },
    emitEvent: (event: QueuedEvent): void => {
      for (const push of subscribers) push(event)
    },
  }
}

const rpcDomain = (state: HostDoubleState) => ({
  register: async (definition: unknown, handlers: unknown) => {
    const { id } = decodeRpcDefinition(definition)
    const decoded = decodeRpcHandlers(handlers)
    const listeners = new Set<(name: string, data: unknown) => void>()
    const emit = async (name: string, data: unknown) => {
      state.rpcEmits.push({ contractId: id, name, data })
      for (const listener of [...listeners]) listener(name, data)
    }
    const row: HostRpcRegistration = {
      contractId: id,
      handlers: decoded,
      emit,
      onEvent: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    state.rpcRegistrations.set(id, row)
    return {
      dispose: async () => void state.rpcRegistrations.delete(id),
      events: { emit },
    }
  },
})

export const pluginHostDouble = (spec: PluginHostSpec = {}) => {
  const storage = spec.storage ?? hostStorage()
  const state = newHostDoubleState()
  const providers = new Map<string, Record<string, unknown>>()
  state.provider.onCommit = (rows) => {
    providers.clear()
    for (const [id, row] of rows) providers.set(id, providerFlatRecord(row))
  }
  let worktreeListCalls = 0
  const directory = spec.directory ?? mkdtempSync(join(tmpdir(), "plugin-host-"))
  const boundBuiltin =
    spec.subagent === undefined
      ? builtinSubagent
      : {
          ...builtinSubagent,
          execute: async (input: unknown, context: { sessionID: string; signal: AbortSignal }) => {
            const result: unknown = await spec.subagent?.(input, context)
            return decodeToolResult(result)
          },
        }
  const events = eventDomain()
  const context = {
    app: { name: "opencode", version: "2.4.2" },
    location: {
      directory,
      project: spec.project ?? { id: "global", directory, canonical: directory },
    },
    options: spec.options ?? {},
    storage,
    tool: toolDomain(state, boundBuiltin),
    skill: skillDomain(state),
    command: commandDomain(state),
    provider: providerDomain(state),
    model: {
      list: async () => ({
        // The host serves the registered providers' model inventory —
        // the rows `models.set`/`add` published, keyed per provider.
        data: [...providerRowsOf(state).entries()].flatMap(([id, row]) =>
          [...row.models.values()].map((model) => ({ providerID: id, ...model })),
        ),
      }),
    },
    agent: agentDomain(state, spec),
    aisdk: aisdkDomain(state),
    session: sessionDomain(state, spec),
    permission: permissionDomain(state),
    event: events.domain,
    ...(spec.rpcAbsent === true ? {} : { rpc: rpcDomain(state) }),
    ...(spec.worktreeAbsent === true
      ? {}
      : {
          worktree: {
            list: async ({ projectID }: { readonly projectID: string }) => {
              worktreeListCalls++
              return projectID === (spec.project?.id ?? "global")
                ? [
                    { directory, strategy: "main" },
                    ...(spec.worktreePeers ?? []).map((dir) => ({ directory: dir, strategy: "main" })),
                  ]
                : []
            },
          },
        }),
  }
  hostDoubleStates.set(context, state)
  return {
    context: context as unknown as SetupContext,
    tools: state.tools,
    skills: state.skills,
    commands: state.commands,
    sessionCreates: state.sessionCreates,
    prompts: state.prompts,
    synthetics: state.synthetics,
    providers,
    languages: state.languages,
    get sessionHooks() {
      return state.hooks
        .filter((hook) => hook.surface === "session")
        .map((hook) => ({ name: hook.name, callback: hook.callback, ...(hook.scope === undefined ? {} : { options: hook.scope }) }))
    },
    storage,
    rpcRegistrations: state.rpcRegistrations,
    emittedEvents: state.rpcEmits,
    emitEvent: events.emitEvent,
    get worktreeListCalls() {
      return worktreeListCalls
    },
    get providerReloads() {
      return state.provider.reloadCalls
    },
  }
}

export interface HostDoubleCalls {
  readonly hooks: readonly HostHookCall[]
  readonly sessionCreates: readonly HostSessionCreateCall[]
  readonly prompts: readonly HostPromptCall[]
  readonly synthetics: readonly HostSyntheticCall[]
  readonly permissionReplies: readonly HostPermissionReplyCall[]
  readonly permissionAsserts: readonly HostPermissionAssertCall[]
  readonly rpc: readonly HostRpcCall[]
  readonly toolRows: readonly HostToolRecord[]
  readonly skillRows: readonly HostSkillRecord[]
  readonly commandRows: readonly HostCommandRecord[]
  readonly agentRows: ReadonlyMap<string, Record<string, unknown>>
}

export const hostDoubleCalls = (ctx: object): HostDoubleCalls => {
  const state = hostDoubleState(ctx)
  return {
    hooks: [...state.hooks],
    sessionCreates: [...state.sessionCreates],
    prompts: [...state.prompts],
    synthetics: [...state.synthetics],
    permissionReplies: [...state.permissionReplies],
    permissionAsserts: [...state.permissionAsserts],
    rpc: [...state.rpcRegistrations.values()].map((row) => ({ id: row.contractId, handlers: row.handlers })),
    toolRows: [...state.tools.values()],
    skillRows: [...state.skills.values()],
    commandRows: [...state.commands.values()],
    agentRows: new Map(state.agents),
  }
}

// The reload base a test can preseed before admission; transform replays
// start from these rows, never from an empty store.
export const hostDoubleProviderBase = (ctx: object): Map<string, HostProviderRow> => hostDoubleState(ctx).provider.base

export const hostDoubleProviderRows = (ctx: object): ReadonlyMap<string, HostProviderRow> => {
  const state = hostDoubleStates.get(ctx)
  if (state === undefined) throw new Error("host-double provider state is not initialized")
  return providerRowsOf(state)
}

export const deleteHostContextPath = (ctx: object, path: string): boolean => {
  const parts = path.split(".")
  const leaf = parts.pop()
  if (leaf === undefined) return false
  let node: object = ctx
  for (const part of parts) {
    const next: unknown = Reflect.get(node, part)
    if (!isRecord(next)) return false
    node = next
  }
  return Reflect.deleteProperty(node, leaf)
}

export const setHostAppVersion = (ctx: object, version: string | undefined): void => {
  const existing: unknown = Reflect.get(ctx, "app")
  const app = isRecord(existing) ? existing : {}
  if (!isRecord(existing)) Reflect.set(ctx, "app", app)
  if (version === undefined) Reflect.deleteProperty(app, "version")
  else Reflect.set(app, "version", version)
}

export const parseHostDiagnostic = (line: string): HostDiagnostic | undefined => {
  const start = line.indexOf("{")
  if (start < 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line.slice(start))
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  if (
    typeof parsed.feature !== "string" ||
    typeof parsed.version !== "string" ||
    typeof parsed.missingContract !== "string" ||
    typeof parsed.remedy !== "string"
  ) return undefined
  return { feature: parsed.feature, version: parsed.version, missingContract: parsed.missingContract, remedy: parsed.remedy }
}

const domainOf = (ctx: object, key: string): Record<string, unknown> => {
  const existing: unknown = Reflect.get(ctx, key)
  if (isRecord(existing)) return existing
  const created: Record<string, unknown> = {}
  Reflect.set(ctx, key, created)
  return created
}

const CONTRACT_STUBS: Record<RequiredHostContract, (ctx: object) => void> = {
  "tool.hook": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "tool").hook = async (name: string, callback: unknown, scope?: unknown) => {
      if (!isCallable(callback)) throw new Error("host-double tool.hook needs a callback")
      state.hooks.push({ surface: "tool", name, callback, ...(scope === undefined ? {} : { scope }) })
      return registration
    }
  },
  "provider.transform": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "provider").transform = (fn: unknown) => registerProviderTransform(state, fn)
  },
  "provider.reload": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "provider").reload = async () => {
      state.provider.reloadCalls += 1
      if (state.provider.transforms.size > 0) replayProvider(state)
    }
  },
  "agent.transform": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "agent").transform = async (fn: unknown) => {
      if (!isCallable(fn)) throw new Error("host-double agent.transform needs an editor callback")
      Reflect.apply(fn, undefined, [agentEditor(state)])
      return registration
    }
  },
  "aisdk.hook": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "aisdk").hook = async (name: string, fn: unknown, scope?: unknown) => {
      if (!isCallable(fn)) throw new Error("host-double aisdk.hook needs a callback")
      const providerID = isRecord(scope) && typeof scope["providerID"] === "string" ? scope["providerID"] : undefined
      if (providerID === undefined) throw new Error("host-double aisdk.hook needs a providerID scope")
      // Registration is recorded; a bare double carries no provider load
      // event, so no callback is invented here.
      state.hooks.push({ surface: "aisdk", name, callback: fn, scope })
      return registration
    }
  },
  "session.hook": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "session").hook = async (name: string, callback: unknown, scope?: unknown) => {
      if (!isCallable(callback)) throw new Error("host-double session.hook needs a callback")
      state.hooks.push({ surface: "session", name, callback, ...(scope === undefined ? {} : { scope }) })
      return registration
    }
  },
  "session.get": (ctx) => {
    domainOf(ctx, "session").get = async () => {
      throw new Error("session not found")
    }
  },
  "session.create": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "session").create = (input?: unknown) => createSession(state, input)
  },
  "session.prompt": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "session").prompt = async (input: unknown) => {
      state.prompts.push(decodePromptInput(input))
    }
  },
  "permission.assert": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "permission").assert = async (input: unknown) => {
      state.permissionAsserts.push(requireRecord(input, "permission.assert input"))
    }
  },
  "permission.reply": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "permission").reply = async (input: unknown) => {
      state.permissionReplies.push(requireRecord(input, "permission.reply input"))
    }
  },
  "permission.hook": (ctx) => {
    const state = hostDoubleState(ctx)
    domainOf(ctx, "permission").hook = async (name: string, callback: unknown, scope?: unknown) => {
      if (!isCallable(callback)) throw new Error("host-double permission.hook needs a callback")
      state.hooks.push({ surface: "permission", name, callback, ...(scope === undefined ? {} : { scope }) })
      return registration
    }
  },
  "storage.get": (ctx) => installStorageMember(domainOf(ctx, "storage"), "get"),
  "storage.set": (ctx) => installStorageMember(domainOf(ctx, "storage"), "set"),
  "event.subscribe": (ctx) => {
    domainOf(ctx, "event").subscribe = ({ signal }: { signal: AbortSignal }) => ({
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise<IteratorResult<never>>((resolve) => {
            if (signal.aborted) resolve({ done: true, value: undefined })
            else signal.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true })
          }),
      }),
    })
  },
}

const isRequiredContract = (value: string): value is RequiredHostContract =>
  REQUIRED_SERVER_CONTRACTS.some((required) => required.contract === value)

export const admitHostDouble = <T extends object>(ctx: T): T => {
  for (let attempt = 0; attempt < 40; attempt++) {
    const admission = admitServerHost(ctx)
    if (admission.kind === "admitted") return ctx
    const missing = admission.diagnostic.missingContract
    if (!isRequiredContract(missing)) throw new Error(`admitHostDouble: unknown required contract ${missing}`)
    CONTRACT_STUBS[missing](ctx)
  }
  throw new Error("admitHostDouble: admission did not converge")
}

const storageBackings = new WeakMap<object, Map<string, unknown>>()

const storageBacking = (storage: object): Map<string, unknown> => {
  const tagged = Reflect.get(storage, STORAGE_BACKING)
  if (tagged instanceof Map) return tagged
  let backing = storageBackings.get(storage)
  if (backing === undefined) {
    backing = new Map()
    storageBackings.set(storage, backing)
  }
  return backing
}

const STORAGE_WRAPPED = Symbol.for("hmoc-steward.test.storage-wrapped")

// One backing per storage object. Members that already exist are wrapped
// once so their reads/writes land in that same backing; a stubbed scan then
// observes every row written or read through the fixture rather than a
// disconnected empty view.
const wrapStorageMember = (storage: Record<string, unknown>, member: "get" | "set" | "scan", backing: Map<string, unknown>): void => {
  const stored = Reflect.get(storage, STORAGE_WRAPPED)
  const wrapped: Set<unknown> = stored instanceof Set ? stored : new Set<unknown>()
  Reflect.defineProperty(storage, STORAGE_WRAPPED, { value: wrapped })
  if (wrapped.has(member)) return
  wrapped.add(member)
  const original = storage[member]
  if (!isCallable(original)) return
  if (member === "get") {
    storage.get = async (key: string) => {
      const value = await original.call(storage, key)
      if (value !== undefined) backing.set(key, value)
      return value
    }
  }
  if (member === "set") {
    storage.set = async (key: string, value: unknown) => {
      await original.call(storage, key, value)
      backing.set(key, value)
    }
  }
  if (member === "scan") {
    storage.scan = async (options: { prefix: string; limit?: number; after?: string }) => {
      const page: unknown = await original.call(storage, options)
      if (isRecord(page) && Array.isArray(page.entries)) {
        for (const entry of page.entries) {
          if (isRecord(entry) && typeof entry.key === "string") backing.set(entry.key, entry.value)
        }
      }
      return page
    }
  }
}

const scanBacking = (backing: Map<string, unknown>, options: { prefix: string; limit?: number; after?: string }) => {
  const keys = [...backing.keys()].filter((key) => key.startsWith(options.prefix)).sort()
  const start = options.after === undefined ? 0 : keys.indexOf(options.after) + 1
  const window = keys.slice(start, options.limit === undefined ? undefined : start + options.limit)
  const entries = window.map((key) => ({ key, value: backing.get(key) }))
  const more = start + window.length < keys.length
  return more ? { entries, next: window.at(-1) } : { entries }
}

const installStorageMember = (storage: Record<string, unknown>, member: "get" | "set" | "scan"): void => {
  if (typeof storage[member] === "function") return
  const backing = storageBacking(storage)
  for (const existing of ["get", "set", "scan"] as const) wrapStorageMember(storage, existing, backing)
  if (member === "get") storage.get = async (key: string) => backing.get(key)
  if (member === "set") storage.set = async (key: string, value: unknown) => void backing.set(key, value)
  if (member === "scan") storage.scan = async (options: { prefix: string; limit?: number; after?: string }) => scanBacking(backing, options)
}
