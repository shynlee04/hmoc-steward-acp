import { rootParentage, verifiedChildParentage } from "./support/parentage"
import { testToken } from "./support/test-tokens"
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeAskResult,
  type NativeDelegationDriver,
  type NativeDelegationEvents,
  type NativeDelegationStore,
  type NativeForeignCoverage,
  type NativePermissionBridge,
  type NativePermissionRule,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { createDispatchCell, dispatchCellFor, type DispatchCellDeps } from "../src/delegation/dispatch-cell"
import plugin from "../index"
import { pluginHostDouble } from "./support/plugin-host"
import {
  HMOC_GATE_ID_META,
  HMOC_GATE_SOURCE_PREFIX,
  classifyConsentPostError,
  createHostPermissionBridge,
} from "../src/opencode/host-permission"
import { ConsentEndpointUnresolvedError, ConsentPostStatusError } from "../src/opencode/host-permission-errors"
import type { AcpEvents, PermissionRequestParams } from "../src/acp"
import type { CatalogBinaryStamp } from "../src/acp-session-core"
import { asRecord } from "../src/wire-dialect"
import { platformOfTarget, readArtifactIdentity, realPathOf, SUPPORTED_TARGETS } from "../src/cross-os-platform"
import { prepareProfileEngine, spawnProfileEngine, type EngineFsTakeoverEvidence } from "../src/engine-launch"
import type { HarnessEngine, SpawnEngine } from "../src/engine-port"
import type { NativeFsAssertInput } from "../src/opencode/native-fs"
import { FOREIGN_ASK_TOKEN_META, createForeignPermissionMediator } from "../src/opencode/foreign-permission"
import type { ForeignPermissionEvaluation, ForeignPermissionMediator } from "../src/opencode/foreign-permission"
import type { HarnessProfile } from "../src/harness-profile"
import { claudeAcpProfile, devinProfile } from "../src/harness-profile"
import { antigravityProfile } from "../src/harness-antigravity"
import { claudeFixtureProfile, cursorFixtureProfile } from "./support/profile"
import { createBundleQualificationVerifier } from "../src/core/qualification-receipt"
import { buildSyntheticTrustedQualification } from "./support/acp-v2-70-peers"
import { FAKE_BIN } from "./support/engine"
import { DEVIN_WIRE } from "./support/dialect-fixtures"
import { simulatedNativeIds } from "./support/native-inputs"
import { decideForeignPermission, decideScopeAdmission, mergeEffectivePermissionRules, foreignPermissionFloor, restrictedActionClasses, scopeRuleEffect } from "../src/core/permission-policy"

// The one floor construction the source exposes: admission tests must feed
// the same floor the ask boundary uses, exactly as the driver does.
const TEST_FLOOR = foreignPermissionFloor("/workspace/project")

const CHILD = "ses_child0000000000000000099"
const PARENT = "ses_parent0000000000000099"
const FOREIGN = "foreign-gates-1"

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []

afterEach(async () => {
  for (const driver of drivers.splice(0)) await driver.close().catch(() => { })
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface MemoryStore extends NativeDelegationStore {
  readonly data: Map<string, unknown>
}

const memoryStore = (): MemoryStore => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value)
    },
    remove: async (key) => {
      data.delete(key)
    },
  }
}

interface BridgeCall {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
  readonly metadata: Record<string, unknown>
}

interface BridgeStub extends NativePermissionBridge {
  readonly calls: BridgeCall[]
}

const stubBridge = (respond: (call: BridgeCall) => NativeAskResult | Promise<NativeAskResult>): BridgeStub => {
  const calls: BridgeCall[] = []
  return {
    calls,
    ask: (input) => {
      calls.push(input)
      return Promise.resolve(respond(input))
    },
  }
}

// The test-side emulation of the host's `Permission.Service.ask` pipeline the
// brokered POST reaches (packages/core/src/permission.ts): the configured
// ruleset resolves first — a deny short-circuits before any hook fires —
// then the instance's real evaluate hook sees the residual `ask`/`allow`
// effect, and a remaining `ask` becomes the pending card the test answers
// through `driver.hostPermissionReply`. `rejects` captures the abort leg's
// pinned request ids.
const hostPipelineBridge = (opts: {
  readonly mediator: ForeignPermissionMediator
  readonly rules?: readonly NativePermissionRule[]
  readonly rejects?: string[]
}): BridgeStub => {
  const calls: BridgeCall[] = []
  const rejects = opts.rejects
  return {
    calls,
    stage: opts.mediator.stage,
    unstage: opts.mediator.unstage,
    ...(rejects === undefined
      ? {}
      : {
        reject: async ({ requestID }: { readonly sessionID: string; readonly requestID: string }): Promise<void> => {
          rejects.push(requestID)
        },
      }),
    ask: (input) => {
      calls.push(input)
      const effects = input.resources.map((resource) => scopeRuleEffect(opts.rules ?? [], input.action, resource))
      if (effects.includes("deny")) return Promise.resolve<NativeAskResult>({ kind: "decided", id: input.id, effect: "deny" })
      const evaluation: ForeignPermissionEvaluation = {
        sessionID: input.sessionID,
        action: input.action,
        resources: input.resources,
        metadata: input.metadata,
        effect: effects.includes("ask") ? "ask" : "allow",
      }
      opts.mediator.evaluate(evaluation)
      if (evaluation.effect === "ask") return Promise.resolve<NativeAskResult>({ kind: "asked", id: input.id })
      return Promise.resolve<NativeAskResult>({ kind: "decided", id: input.id, effect: evaluation.effect === "deny" ? "deny" : "allow" })
    },
  }
}

// The deny-only subset of the restricted inventory — the S1/S2 denies these
// tests pin, split out of the deny-or-ask classification explicitly.
const deniedClasses = (rules: readonly NativePermissionRule[]): readonly string[] =>
  [...restrictedActionClasses(rules)].flatMap(([action, kind]) => (kind === "deny" ? [action] : []))

const ALLOW_OPTIONS = [
  { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
]

interface ForeignTool {
  readonly kind?: string
  readonly title?: string
  readonly rawInput?: unknown
}

const foreignAsk = (sessionId: string, toolCallId: string, tool: ForeignTool = {}, options: NonNullable<PermissionRequestParams["options"]> = ALLOW_OPTIONS): PermissionRequestParams => ({
  sessionId,
  toolCall: {
    toolCallId,
    title: tool.title ?? `gate ${toolCallId}`,
    kind: tool.kind ?? "execute",
    rawInput: tool.rawInput ?? { command: `nd-gated ${toolCallId}` },
  },
  options,
})

// ACP's `session/request_permission` also carries `toolCall.locations` and,
// for edit tools, `diff` content blocks. `PermissionRequestParams` does not
// model those two fields yet, so this widening is the honest wire shape the
// host sends — the driver must gate on it rather than fall back to the title.
type WireToolCall = NonNullable<PermissionRequestParams["toolCall"]> & {
  readonly locations?: ReadonlyArray<{ readonly path?: string }>
  readonly content?: readonly unknown[]
}

const wireAsk = (
  sessionId: string,
  toolCallId: string,
  tool: ForeignTool,
  wire: { readonly locations?: WireToolCall["locations"]; readonly content?: WireToolCall["content"] },
  options: NonNullable<PermissionRequestParams["options"]> = ALLOW_OPTIONS,
): PermissionRequestParams => {
  const toolCall: WireToolCall = {
    toolCallId,
    title: tool.title ?? `gate ${toolCallId}`,
    kind: tool.kind ?? "execute",
    rawInput: tool.rawInput ?? { command: `nd-gated ${toolCallId}` },
    ...wire,
  }
  return { sessionId, toolCall, options }
}

// An in-memory engine: these tests exercise `events.onPermission` directly —
// the wire lives in acp.ts and has its own coverage. The advertised mode
// catalog carries the profile's delegated mode so admission succeeds; tests
// exercising the asking regime pass the asking mode in `advertisedModes`.
// `calls` optionally records every engine invocation verbatim so a test can
// prove zero foreign effects ran (no session/new, no mode write, no prompt).
const stubSpawn = (
  captured: { events?: AcpEvents },
  foreignSessionID: string,
  delegatedMode: string,
  calls?: string[],
  advertisedModes: readonly string[] = [delegatedMode],
  stamp?: CatalogBinaryStamp,
  currentMode: string = delegatedMode,
): SpawnEngine => {
  const availableModes = advertisedModes.map((id) => ({ id }))
  const engine: HarnessEngine = {
    alive: true,
    ...(stamp === undefined ? {} : { acpBinaryProvenance: stamp }),
    newSession: async () => { calls?.push("session/new"); return { sessionId: foreignSessionID, modes: { currentModeId: currentMode, availableModes } } },
    loadSession: async () => { calls?.push("session/load"); return { modes: { currentModeId: currentMode, availableModes } } },
    prompt: async (sessionId, content) => { calls?.push(`session/prompt:${sessionId}`); return { stopReason: "end_turn", text: "", thoughts: "" } },
    cancel: async (sessionId) => { calls?.push(`session/cancel:${sessionId}`) },
    setMode: async (sessionId, modeId) => { calls?.push(`session/set_mode:${modeId}`); return {} },
    setConfigOption: async (sessionId, configId, value) => { calls?.push(`session/set_config_option:${configId}=${value}`); return {} },
    close: async () => { calls?.push("close") },
  }
  return async (input) => {
    captured.events = input.events
    return engine
  }
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const callOptions = (
  profile: HarnessProfile,
  headers: Record<string, string>,
  prompt: LanguageModelV3Message[],
  overrides?: Parameters<ReturnType<typeof simulatedNativeIds>["providerOptions"]>[1],
): LanguageModelV3CallOptions => ({
  prompt,
  headers,
  providerOptions: simulatedNativeIds(profile.provider).providerOptions(prompt, overrides),
})

const collect = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (; ;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const waitFor = async (condition: () => boolean, label: string): Promise<void> => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return
    await Bun.sleep(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

// MH-27 control scope: a host whose own `permissions` say allow-all.
const unrestrictedScope: NativeRoleScope = { kind: "resolved", agent: "devin-delegate", rules: [{ action: "*", resource: "*", effect: "allow" }] }

// MH-45: the driver re-reads the acting agent's + session's rules once per
// ask, so a host config that narrows between admission and the card governs
// the in-turn decision. The first read is the admission (left unestablished —
// the posture that admits without declaring intent); later reads are the
// posture under test.
const stagedScope = (posture: NativeRoleScope) => {
  let reads = 0
  return async (_input: { readonly sessionID: string; readonly agentID: string }): Promise<NativeRoleScope> => {
    reads += 1
    return reads === 1 ? { kind: "unestablished" } : posture
  }
}

const heldDrivers = new WeakMap<NativeDelegationDriver, { readonly started: () => boolean }>()

const makeBridgeDriver = (opts: {
  store: NativeDelegationStore
  bridge?: NativePermissionBridge
  ensureWorkEvents?: () => Promise<void>
  journal?: (entry: Record<string, unknown>) => void
  profile?: HarnessProfile
  cwd?: string
  spawnEngine?: (captured: { events?: AcpEvents }) => SpawnEngine
  roleScope?: (input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>
  foreignCoverage?: NativeForeignCoverage
  bridgeEnabled?: boolean
  root?: boolean
  harnessPolicyEvidence?: Parameters<typeof createNativeDelegationDriver>[0]["harnessPolicyEvidence"]
  retryClock?: Parameters<typeof createNativeDelegationDriver>[0]["retryClock"]
}) => {
  const captured: { events?: AcpEvents } = {}
  const profile = opts.profile ?? devinProfile
  let promptStarted = false
  let releaseHeldPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
  const spawnEngine = opts.spawnEngine
    ? opts.spawnEngine(captured)
    : (async (input) => {
        captured.events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: FOREIGN,
            modes: { currentModeId: profile.delegatedMode, availableModes: [{ id: profile.delegatedMode }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: profile.delegatedMode, availableModes: [{ id: profile.delegatedMode }] },
          }),
          prompt: () => {
            promptStarted = true
            return new Promise((resolve) => { releaseHeldPrompt = resolve })
          },
          cancel: async () => {
            releaseHeldPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {
            releaseHeldPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
        }
      }) satisfies SpawnEngine
  const driver = createNativeDelegationDriver({
    sessionParentage: opts.root === true ? rootParentage : verifiedChildParentage(),
    ...(opts.bridgeEnabled === undefined ? {} : { bridge: opts.bridgeEnabled }),
    profile,
    cwd: opts.cwd ?? process.cwd(),
    storage: opts.store,
    spawnEngine,
    ...(opts.roleScope === undefined ? {} : { roleScope: opts.roleScope }),
    ...(opts.foreignCoverage === undefined ? {} : { foreignCoverage: opts.foreignCoverage }),
    permissionBridge: opts.bridge,
    ...(opts.harnessPolicyEvidence === undefined ? {} : { harnessPolicyEvidence: opts.harnessPolicyEvidence }),
    ...(opts.retryClock === undefined ? {} : { retryClock: opts.retryClock }),
    ...(opts.ensureWorkEvents === undefined ? {} : { ensureWorkEvents: opts.ensureWorkEvents }),
    bridgeJournal: (entry) => { if (entry.event !== "session-policy") opts.journal?.(entry) },
  })
  if (opts.spawnEngine === undefined) heldDrivers.set(driver, { started: () => promptStarted })
  drivers.push(driver)
  return { driver, captured }
}

const bindChild = async (driver: NativeDelegationDriver, profile: HarnessProfile = devinProfile) => {
  const result = await driver.doStream(
    callOptions(
      profile,
      { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      [userMsg("bind me")],
    ),
  )
  const held = heldDrivers.get(driver)
  if (held !== undefined) {
    void collect(result.stream).catch(() => {})
    await waitFor(() => held.started(), "bound child active turn")
    return
  }
  expect((await collect(result.stream)).at(-1)?.type).toBe("finish")
}

const ask = (events: AcpEvents | undefined, params: PermissionRequestParams): Promise<unknown> => {
  expect(events?.onPermission).toBeDefined()
  return events!.onPermission!(params)
}

const externalDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

// REQ-NDEL-06 asked regime, MH-17: sequential host gates — a decoded
// `path`/`workdir` operand escaping options.cwd yields an `external_directory`
// gate (containing-directory `dir/*` glob) strictly before the original action
// gate. Internal operands keep the single action gate. The first deny settles
// the foreign request cancelled with zero later cards; final approval selects
// only the foreign allow_once option.
describe("permission-gates: sequential boundary then action (REQ-NDEL-06)", () => {
  test("an internal path operand runs the single action gate with a location-relative resource", async () => {
    const bridge = stubBridge(() => ({ kind: "decided", id: "per_unused", effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-internal", { kind: "read", rawInput: { path: "src/acp.ts" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]?.action).toBe("read")
    expect(bridge.calls[0]?.resources).toEqual(["src/acp.ts"])
  })

  test("host-deny-wins at the boundary: an external_directory decided deny produces zero cards and never runs the action gate", async () => {
    const bridge = stubBridge((call) =>
      call.action === "external_directory"
        ? { kind: "decided", id: call.id, effect: "deny" }
        : { kind: "decided", id: call.id, effect: "allow" })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-ext-deny", { kind: "write", rawInput: { path: "/etc/passwd" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]?.action).toBe("external_directory")
    expect(bridge.calls[0]?.resources).toEqual(["/etc/*"])
  })

  // MH-27 P1 (2026-10-18 wave2 review): a `file:` URI operand must decode at
  // the operand boundary BEFORE lexical containment — a raw `file:///…`
  // string resolves beneath cwd and would skip the external_directory gate.
  test("a file: URI operand decodes before containment — file:///etc/passwd runs the external_directory gate then the action gate", async () => {
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-file-uri", { kind: "write", rawInput: { path: "file:///etc/passwd" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls.map((call) => call.action)).toEqual(["external_directory", "edit"])
    expect(bridge.calls[0]?.resources).toEqual(["/etc/*"])
    expect(bridge.calls[1]?.resources).toEqual(["/etc/passwd"])
  })

  test("a file: URI operand inside the boundary stays internal — decoded containment keeps the single action gate", async () => {
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-file-uri-internal", { kind: "read", rawInput: { path: `file://${join(process.cwd(), "src/acp.ts")}` } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]?.action).toBe("read")
    expect(bridge.calls[0]?.resources).toEqual(["src/acp.ts"])
  })

  test("gate-sequence: boundary approval followed by an action decided deny rejects at gate two — action denies are preserved", async () => {
    const bridge = stubBridge((call) =>
      call.action === "external_directory"
        ? { kind: "decided", id: call.id, effect: "allow" }
        : { kind: "decided", id: call.id, effect: "deny" })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-act-deny", { kind: "edit", rawInput: { path: "/etc/sudoers" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(bridge.calls.map((call) => call.action)).toEqual(["external_directory", "edit"])
    expect(bridge.calls[0]?.resources).toEqual(["/etc/*"])
    expect(bridge.calls[1]?.resources).toEqual(["/etc/sudoers"])
  })

  test("gate-sequence: both gates asking serialize two cards under distinct per-gate ids and settle the request once", async () => {
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-two-gates", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "the boundary card")
    expect(bridge.calls[0]?.action).toBe("external_directory")
    expect(bridge.calls[0]?.resources).toEqual(["/etc/*"])

    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    await waitFor(() => bridge.calls.length === 2, "the action card after boundary approval")
    expect(bridge.calls[1]?.action).toBe("edit")
    expect(bridge.calls[1]?.resources).toEqual(["/etc/hosts"])
    expect(bridge.calls[0]?.id).not.toBe(bridge.calls[1]?.id)
    expect(bridge.calls.every((call) => call.id.startsWith("per_nd"))).toBe(true)

    driver.hostPermissionReply({ requestID: bridge.calls[1]!.id, reply: "once" })
    expect(await pending).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
  })

  test("gate-sequence: a foreign workdir operand outside the boundary gates on the directory itself before the shell action", async () => {
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-workdir", { kind: "execute", rawInput: { command: "make", workdir: "/tmp" } }))
    await waitFor(() => bridge.calls.length === 1, "the workdir boundary card")
    expect(bridge.calls[0]?.action).toBe("external_directory")
    expect(bridge.calls[0]?.resources).toEqual(["/tmp/*"])

    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    await waitFor(() => bridge.calls.length === 2, "the shell action card")
    expect(bridge.calls[1]?.action).toBe("shell")
    expect(bridge.calls[1]?.resources).toEqual(["make"])
    driver.hostPermissionReply({ requestID: bridge.calls[1]!.id, reply: "reject" })
    expect(await pending).toEqual({ outcome: "selected", optionId: "perm-reject" })
  })

  test("gate-sequence: an existing external directory path operand gates on itself, a missing path on its parent", async () => {
    const existing = externalDir("mh17-dir-")
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const dirOutcome = await ask(captured.events, foreignAsk(FOREIGN, "call-extdir", { kind: "write", rawInput: { path: existing } }))
    expect(dirOutcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls[0]?.resources).toEqual([`${existing}/*`])

    const missing = join(externalDir("mh17-parent-"), "missing", "file.txt")
    await ask(captured.events, foreignAsk(FOREIGN, "call-extmissing", { kind: "write", rawInput: { path: missing } }))
    expect(bridge.calls[2]?.resources).toEqual([`${dirname(missing)}/*`])
    expect(bridge.calls[2]?.action).toBe("external_directory")
    expect(bridge.calls[3]?.resources).toEqual([missing])
  })

  test("gate-sequence: tilde and dot-dot operand escapes resolve against the boundary and gate as external", async () => {
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const tilde = join("~", "mh17-boundary-gap", "file")
    await ask(captured.events, foreignAsk(FOREIGN, "call-tilde", { kind: "write", rawInput: { path: tilde } }))
    expect(bridge.calls[0]?.action).toBe("external_directory")
    expect(bridge.calls[0]?.resources).toEqual([join(homedir(), "mh17-boundary-gap", "*")])

    // A prefix-colliding sibling of the project root is not internal: the
    // shared name prefix is not containment (lexical boundary, host FSUtil).
    const sibling = join("..", `${basename(process.cwd())}-mh17-gap`, "file")
    await ask(captured.events, foreignAsk(FOREIGN, "call-sibling", { kind: "write", rawInput: { path: sibling } }))
    expect(bridge.calls[2]?.action).toBe("external_directory")
    expect(bridge.calls[2]?.resources).toEqual([join(dirname(process.cwd()), `${basename(process.cwd())}-mh17-gap`, "*")])
  })

  test("gate-sequence: a POSIX tilde operand whose tail carries a backslash is ONE segment — the sibling escape still gates external_directory first (MH-28 S-1)", async () => {
    // `~/boundary\leaf` on POSIX is a single filename `boundary\leaf`
    // inside home — a sibling of the boundary dir, not a child. Splitting
    // `\` like a separator would rewrite the operand into `boundary/leaf`
    // and silently skip the external gate. POSIX-only shape: the win32
    // operand genuinely names `boundary\leaf`.
    const cwd = join(homedir(), "mh28-s1-boundary")
    const bridge = stubBridge((call) =>
      call.action === "external_directory"
        ? { kind: "decided", id: call.id, effect: "deny" }
        : { kind: "decided", id: call.id, effect: "allow" })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, cwd })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-posix-backslash", { kind: "write", rawInput: { path: `~/${basename(cwd)}\\leaf.txt` } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    // The missing operand gates on its parent — home itself — and the deny
    // settles the request before any action card exists.
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]?.action).toBe("external_directory")
    expect(bridge.calls[0]?.resources).toEqual([`${homedir()}/*`])

    // Positive control: a plain-slash tilde child of the boundary stays
    // internal and runs the single action gate with a relative resource.
    const internal = await ask(captured.events, foreignAsk(FOREIGN, "call-posix-internal", { kind: "read", rawInput: { path: `~/${basename(cwd)}/inside.txt` } }))
    expect(internal).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(2)
    expect(bridge.calls[1]?.action).toBe("read")
    expect(bridge.calls[1]?.resources).toEqual(["inside.txt"])
  })

  test("redelivery mid-sequence co-waits on the in-flight request; post-settlement replay emits no new cards", async () => {
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const request = foreignAsk(FOREIGN, "call-cowait", { kind: "write", rawInput: { path: "/etc/hosts" } })
    const first = ask(captured.events, request)
    await waitFor(() => bridge.calls.length === 1, "the boundary card")

    // Redelivery while the boundary gate waits joins the same settlement.
    const second = ask(captured.events, request)
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(1)
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    await waitFor(() => bridge.calls.length === 2, "the action card")

    // Redelivery during the action gate still co-waits — one card per gate.
    const third = ask(captured.events, request)
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(2)
    driver.hostPermissionReply({ requestID: bridge.calls[1]!.id, reply: "once" })
    for (const pending of [first, second, third]) {
      expect(await pending).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    }

    // Post-settlement redelivery replays the verdict without another ask.
    expect(await ask(captured.events, request)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(2)
  })

  // MH-45 F2: `ToolCallUpdate` legally mutates rawInput/title/locations under
  // one toolCallId, so `sessionId:toolCallId` alone cannot identify a settled
  // ask. An identical redelivery replays; a mutated gated payload under the
  // same key is a NEW ask — it never inherits the first settlement.
  test("a settled verdict never escapes its own ask: identical replay is free, a mutated rawInput re-gates and honors the new verdict", async () => {
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const first = ask(captured.events, foreignAsk(FOREIGN, "call-mutate", { kind: "execute", rawInput: { command: "make" } }))
    await waitFor(() => bridge.calls.length === 1, "the action card")
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    expect(await first).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // Identical redelivery replays the settled verdict — zero new asks.
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-mutate", { kind: "execute", rawInput: { command: "make" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(1)

    // A mutated rawInput under the recycled toolCallId re-gates: the host
    // sees a second ask and its reject governs — the settled allow_once is
    // unreachable for this payload.
    const mutated = ask(captured.events, foreignAsk(FOREIGN, "call-mutate", { kind: "execute", rawInput: { command: "rm -rf /" } }))
    await waitFor(() => bridge.calls.length === 2, "the re-gated action card")
    expect(bridge.calls[1]?.id).not.toBe(bridge.calls[0]?.id)
    driver.hostPermissionReply({ requestID: bridge.calls[1]!.id, reply: "reject" })
    expect(await mutated).toEqual({ outcome: "selected", optionId: "perm-reject" })

    // The new settlement now owns the key — an identical mutated redelivery
    // replays ITS verdict, still with no inherited allow.
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-mutate", { kind: "execute", rawInput: { command: "rm -rf /" } })))
      .toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(bridge.calls).toHaveLength(2)
  })

  test("a mutated payload arriving while the first ask still gates never inherits the in-flight verdict", async () => {
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const first = ask(captured.events, foreignAsk(FOREIGN, "call-mutate-pending", { kind: "execute", rawInput: { command: "make" } }))
    await waitFor(() => bridge.calls.length === 1, "the first action card")

    // The mutation cannot co-wait into the pending ask's verdict: it waits
    // out the first settlement, then gates on its own payload.
    const mutated = ask(captured.events, foreignAsk(FOREIGN, "call-mutate-pending", { kind: "execute", rawInput: { command: "rm -rf /" } }))
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(1)

    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    expect(await first).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    await waitFor(() => bridge.calls.length === 2, "the mutated ask's own card")
    driver.hostPermissionReply({ requestID: bridge.calls[1]!.id, reply: "reject" })
    expect(await mutated).toEqual({ outcome: "selected", optionId: "perm-reject" })
  })

  test("a title-only mutation under the same toolCallId still re-gates — the digest covers every gated field, not just rawInput", async () => {
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-mutate-title", { kind: "read", title: "Read config", rawInput: { path: "src/acp.ts" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(1)

    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-mutate-title", { kind: "read", title: "Delete everything", rawInput: { path: "src/acp.ts" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(2)
  })

  test("an early native reply ahead of the create return cannot strand the gate", async () => {
    let releaseCreate: ((result: NativeAskResult) => void) | undefined
    const create = new Promise<NativeAskResult>((resolve) => { releaseCreate = resolve })
    const bridge = stubBridge(() => create)
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-early", { kind: "read", rawInput: { path: "src/acp.ts" } }))
    await waitFor(() => bridge.calls.length === 1, "the action card create")
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    releaseCreate!({ kind: "asked", id: bridge.calls[0]!.id })
    expect(await pending).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
  })

  test("a transport failure on the second gate fails closed after the boundary already passed", async () => {
    const bridge = stubBridge((call) => {
      if (call.action === "external_directory") return { kind: "decided", id: call.id, effect: "allow" }
      throw new Error("serve unreachable")
    })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-transport", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    expect(outcome).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
    expect(bridge.calls).toHaveLength(2)
  })

  test("close during gate creation settles cancelled; the delayed create never advances another gate or overwrites the rejection", async () => {
    let releaseCreate: ((result: NativeAskResult) => void) | undefined
    const create = new Promise<NativeAskResult>((resolve) => { releaseCreate = resolve })
    const bridge = stubBridge(() => create)
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-closecreate", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "the boundary create")
    await driver.close()
    expect(await pending).toEqual({ outcome: "cancelled" })

    // The create resolving after teardown must not raise the action gate,
    // register a live card, or replace the cancelled settlement.
    releaseCreate!({ kind: "decided", id: bridge.calls[0]!.id, effect: "allow" })
    await Bun.sleep(0)
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(1)
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-closecreate", { kind: "write", rawInput: { path: "/etc/hosts" } }))).toEqual({ outcome: "error", reason: "orphan-session", message: expect.any(String) })
  })

  test("close while a gate waits rejects the pending request without a second card", async () => {
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-closewait", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "the boundary card")
    await driver.close()
    expect(await pending).toEqual({ outcome: "cancelled" })
    expect(bridge.calls).toHaveLength(1)
  })

  test("documented residual: a path embedded only in command text relies on shell rules — no boundary gate fires", async () => {
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-cmdpath", { kind: "execute", rawInput: { command: "cat /etc/passwd" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]?.action).toBe("shell")
    expect(bridge.calls[0]?.resources).toEqual(["cat /etc/passwd"])
  })

  test("caller stream cancellation while a gate is pending rejects the ask and prevents subsequent gates or approval", async () => {
    let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let promptCalls = 0
    let cancelCalls = 0
    const journal: Record<string, unknown>[] = []
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      journal: (entry) => journal.push(entry),
      spawnEngine: (captured) => async (input) => {
        captured.events = input.events
        return {
          alive: true,
          newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
          loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
          prompt: () => { promptCalls++; return new Promise((resolve) => { releasePrompt = resolve }) },
          cancel: async () => { cancelCalls++; releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { },
        }
      },
    })

    const streamResult = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("active task")]),
    )
    await waitFor(() => promptCalls === 1, "prompt in flight")

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-active-cancel", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "the boundary card")
    expect(bridge.calls[0]?.action).toBe("external_directory")
    const gateId = bridge.calls[0]!.id

    await streamResult.stream.cancel()
    expect(cancelCalls).toBe(1)

    // Late host reply on the cancelled gate
    driver.hostPermissionReply({ requestID: gateId, reply: "once" })
    await Bun.sleep(10)
    for (let i = 1; i < bridge.calls.length; i++) {
      driver.hostPermissionReply({ requestID: bridge.calls[i]!.id, reply: "once" })
    }
    const outcome = await pending
    expect(outcome).toEqual({ outcome: "cancelled" })
    expect(bridge.calls).toHaveLength(1)
    const settledEntries = journal.filter((e) => e.event === "settled" && e.toolCall === "call-active-cancel")
    expect(settledEntries).toHaveLength(1)
    expect(settledEntries[0]?.reply).toBe("reject")
  })

  test("caller AbortSignal cancellation while a gate is pending rejects the ask and prevents subsequent gates or approval", async () => {
    let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let promptCalls = 0
    let cancelCalls = 0
    const journal: Record<string, unknown>[] = []
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      journal: (entry) => journal.push(entry),
      spawnEngine: (captured) => async (input) => {
        captured.events = input.events
        return {
          alive: true,
          newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
          loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
          prompt: () => { promptCalls++; return new Promise((resolve) => { releasePrompt = resolve }) },
          cancel: async () => { cancelCalls++; releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { },
        }
      },
    })

    const abortController = new AbortController()
    const call = {
      ...callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("active task")]),
      abortSignal: abortController.signal,
    }
    const streamResult = await driver.doStream(call)
    await waitFor(() => promptCalls === 1, "prompt in flight")

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-active-abort", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "the boundary card")
    const gateId = bridge.calls[0]!.id

    abortController.abort(new Error("caller timeout"))
    await waitFor(() => cancelCalls === 1, "cancel called")

    driver.hostPermissionReply({ requestID: gateId, reply: "once" })
    await Bun.sleep(10)
    for (let i = 1; i < bridge.calls.length; i++) {
      driver.hostPermissionReply({ requestID: bridge.calls[i]!.id, reply: "once" })
    }
    const outcome = await pending
    expect(outcome).toEqual({ outcome: "cancelled" })
    expect(bridge.calls).toHaveLength(1)
    const settledEntries = journal.filter((e) => e.event === "settled" && e.toolCall === "call-active-abort")
    expect(settledEntries).toHaveLength(1)
    expect(settledEntries[0]?.reply).toBe("reject")
    await streamResult.stream.cancel().catch(() => { })
  })

  test("cancellation scopes to the admitted turn: independent child continues and refused competing writer cannot cancel", async () => {
    const CHILD_B = "ses_child0000000000000000098"
    const FOREIGN_B = "foreign-gates-b"
    let releasePromptA: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let releasePromptB: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let promptCallsA = 0
    let promptCallsB = 0
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const captured: { events?: AcpEvents } = {}
    const engineA: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
      loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
      prompt: () => { promptCallsA++; return new Promise((resolve) => { releasePromptA = resolve }) },
      cancel: async () => { releasePromptA?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => { },
    }
    const engineB: HarnessEngine = {
      alive: true,
      newSession: async () => ({ sessionId: FOREIGN_B, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
      loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
      prompt: () => { promptCallsB++; return new Promise((resolve) => { releasePromptB = resolve }) },
      cancel: async () => { releasePromptB?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => { },
    }
    let sessionCalls = 0
    const store = memoryStore()
    const driver = createNativeDelegationDriver({
    sessionParentage: verifiedChildParentage(),
      profile: devinProfile,
      cwd: process.cwd(),
      storage: store,
      spawnEngine: async (input) => {
        captured.events = input.events
        return {
          alive: true,
          newSession: async () => {
            sessionCalls++
            const sid = sessionCalls === 1 ? FOREIGN : FOREIGN_B
            return { sessionId: sid, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }
          },
          loadSession: async (sid, cwd) => (sid === FOREIGN_B ? engineB.loadSession(sid, cwd) : engineA.loadSession(sid, cwd)),
          prompt: (sid, text) => (sid === FOREIGN_B ? engineB.prompt(sid, text) : engineA.prompt(sid, text)),
          cancel: (sid) => (sid === FOREIGN_B ? engineB.cancel(sid) : engineA.cancel(sid)),
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { },
        }
      },
      // No roleScope: the host declares no agent row, so the asks fall to the
      // owner's floor and the project boundary still cards (MH-45).
      permissionBridge: bridge,
    })
    drivers.push(driver)

    const streamResultA = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("task a")]),
    )
    await waitFor(() => promptCallsA === 1, "prompt A in flight")

    // Competing writer on Child A is refused admission
    const competing = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("competing")]),
    )
    await competing.stream.cancel()

    // Child A raises a permission
    const pendingA = ask(captured.events, foreignAsk(FOREIGN, "call-a", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "card for child A")

    // Cancel Child A's stream: Child A's ask cancels
    await streamResultA.stream.cancel()
    const outcomeA = await pendingA
    expect(outcomeA).toEqual({ outcome: "cancelled" })

    // Now bind and run Child B: verify Child B is unaffected and operates normally
    const streamResultB = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD_B, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("task b")]),
    )
    await waitFor(() => promptCallsB === 1, "prompt B in flight")

    // Child B raises a permission
    const pendingB = ask(captured.events, foreignAsk(FOREIGN_B, "call-b", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 2, "boundary card for child B")
    const cardB1 = bridge.calls[1]!.id

    // Replying to Child B's boundary card advances to action card
    driver.hostPermissionReply({ requestID: cardB1, reply: "once" })
    await waitFor(() => bridge.calls.length === 3, "action card for child B")
    const cardB2 = bridge.calls[2]!.id

    // Replying to action card approves
    driver.hostPermissionReply({ requestID: cardB2, reply: "once" })
    const outcomeB = await pendingB
    expect(outcomeB).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    releasePromptB?.({ stopReason: "end_turn", text: "done", thoughts: "" })
    await streamResultB.stream.cancel().catch(() => { })
  })

  test("delayed bridge rejection after close does not emit a second settlement journal entry or revive settled state", async () => {
    let rejectCreate: ((err: Error) => void) | undefined
    const create = new Promise<NativeAskResult>((_, reject) => { rejectCreate = reject })
    const bridge = stubBridge(() => create)
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      journal: (entry) => journal.push(entry),
    })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-closereject", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "the boundary create")
    await driver.close()
    expect(await pending).toEqual({ outcome: "cancelled" })

    // Bridge rejection arrives late after teardown
    rejectCreate!(new Error("transport reset after close"))
    await Bun.sleep(10)

    const settledEntries = journal.filter((e) => e.event === "settled")
    expect(settledEntries).toHaveLength(1)
    expect(settledEntries[0]?.reply).toBe("reject")
  })

  test("a floor-allowed ask preserves the known toolCall id in the settlement journal and selection", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      journal: (entry) => journal.push(entry),
    })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-fb-toolcall", { kind: "write", rawInput: { path: "src/nd-floor-settled.ts" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    const settled = journal.find((e) => e.event === "settled" && e.toolCall === "call-fb-toolcall")
    expect(settled).toBeDefined()
    expect(settled?.reply).toBe("once")
  })
})

// SP-04: operand extraction consumes the owning profile's dialect toolFacts —
// Devin's `cmd` alias and Antigravity's PascalCase spellings decode to the
// typed operands the gates read. A dialect without toolFacts keeps the raw
// probe fallback.
describe("dialect-operands: toolFacts decoding feeds both gates", () => {
  test("Devin's cmd alias decodes to the shell command resource", async () => {
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-cmd", { kind: "execute", rawInput: { cmd: "rm -rf /" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]?.action).toBe("shell")
    expect(bridge.calls[0]?.resources).toEqual(["rm -rf /"])
  })

  test("Antigravity PascalCase TargetFile decodes to the path operand both gates consume", async () => {
    const bridge = stubBridge((call) =>
      call.action === "external_directory"
        ? { kind: "decided", id: call.id, effect: "deny" }
        : { kind: "decided", id: call.id, effect: "allow" })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, profile: antigravityProfile })
    await bindChild(driver, antigravityProfile)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-pascal", { kind: "write", rawInput: { TargetFile: "/etc/hosts" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(bridge.calls).toHaveLength(1)
    expect(bridge.calls[0]?.action).toBe("external_directory")
    expect(bridge.calls[0]?.resources).toEqual(["/etc/*"])
  })

  test("a dialect without toolFacts keeps the raw-probe resource read", async () => {
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const bareDialect: HarnessProfile = { ...devinProfile, dialect: { id: "bare", displayName: "Bare" } }
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, profile: bareDialect })
    await bindChild(driver, bareDialect)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-bare", { kind: "execute", rawInput: { command: "ls -la" } }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls[0]?.action).toBe("shell")
    expect(bridge.calls[0]?.resources).toEqual(["ls -la"])
  })
})

// MH-27 (REQ-HARN-27/REQ-NDEL-06, ADR-009 Q1): scoped-role foreign
// enforce-or-refuse. The driver-owned gate reads the child's effective
// permission intent — the resolved agent ruleset merged with the session
// row's own ruleset in host order — on every native admission, at the last
// seam before foreign work. A role/command/agent narrower than the
// delegated mode runs only under a supported, evidenced
// pre-action boundary covering the denied action classes; otherwise the
// call refuses before any session/new, bypass assertion or session/prompt.
// Prompt instructions, residual asks and post-action observation are never
// a boundary. Bound work keeps its frozen policy: a tightened continuation
// read refuses without cancelling or re-scoping the bound trajectory.
describe("MH-27 enforce-or-refuse: scoped-role admission boundary", () => {
  // The production zero-channel coverage inventory — the registration
  // unit's dated statement that this client wires no fs/terminal takeover.
  const zeroCoverage: NativeForeignCoverage = {
    channels: [],
    notes: [
      `${devinProfile.id}: client capabilities advertise fs:false terminal:false — no fs/terminal takeover is wired on this client; residual session/request_permission asks are agent-discretion and never a pre-action boundary; no documented vendor enforcement surface has authoritative applicability evidence for the selected acpBinary`,
    ],
  }
  const SCOPED_STAMP = { role: { agent: "explore", system: "", updates: [] as string[] } }
  const scopedRules = (deny: ReadonlyArray<readonly [action: string, resource: string]>) => [
    { action: "*", resource: "*", effect: "allow" as const },
    ...deny.map(([action, resource]) => ({ action, resource, effect: "deny" as const })),
  ]

  const primary = (prompt: LanguageModelV3Message[], agent = "explore", ids?: ReadonlyArray<string | undefined>) =>
    callOptions(
      devinProfile,
      { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt,
      { role: { agent, system: "", updates: [] }, ...(ids === undefined ? {} : { ids }) },
    )

  const collectParts = async (result: Awaited<ReturnType<NativeDelegationDriver["doStream"]>>) => {
    const parts = await collect(result.stream)
    const error = parts.find((part): part is Extract<LanguageModelV3StreamPart, { type: "error" }> => part.type === "error")
    const text = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
    return { parts, error, text }
  }

  test("a scoped role with no evidenced boundary refuses before any foreign work — zero prompt, zero bypass assert", async () => {
    const store = memoryStore()
    const calls: string[] = []
    const journal: Record<string, unknown>[] = []
    const { driver } = makeBridgeDriver({
      store,
      journal: (entry) => journal.push(entry),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls),
      roleScope: async () => ({ kind: "resolved", agent: "explore", rules: scopedRules([["edit", "*"]]) }),
      foreignCoverage: zeroCoverage,
    })

    const { parts, error, text } = await collectParts(await driver.doStream(primary([userMsg("edit a file")])))
    expect(parts.at(-1)?.type).toBe("error")
    const message = error?.error instanceof Error ? error.error.message : String(error?.error)
    // The refusal names the role, the uncovered action classes and the
    // evidence gap — never a silent widen into bypass.
    expect(message).toContain('"explore"')
    expect(message).toContain("edit")
    expect(message).toContain("fs")
    expect(message).toContain("terminal")
    // The same reason is visible in the turn, not journal-only.
    expect(text).toBe(message)
    expect(text).toContain("no supported, evidenced pre-action enforcement")
    // Zero foreign effects: no session/new or load, zero delegated-mode
    // assertion, zero session/prompt frames and zero binding writes.
    expect(calls).toEqual([])
    expect(store.data.has(`bindings/${CHILD}`)).toBe(false)
    expect(journal.some((entry) => entry.event === "refused" && entry.agent === "explore")).toBe(true)
  })

  test("refusal evidence reports the fs:false/terminal:false advertisement and the execute-vs-named gap honestly", async () => {
    const store = memoryStore()
    const journal: Record<string, unknown>[] = []
    const { driver } = makeBridgeDriver({
      store,
      journal: (entry) => journal.push(entry),
      roleScope: async () => ({ kind: "resolved", agent: "explore", rules: scopedRules([["shell", "*"]]) }),
      foreignCoverage: zeroCoverage,
    })

    const { error } = await collectParts(await driver.doStream(primary([userMsg("run a command")])))
    const message = error?.error instanceof Error ? error.error.message : String(error?.error)
    expect(message).toContain('"explore"')
    expect(message).toContain("shell")
    // Honesty acceptance: the advertisement state and the execute-vs-named
    // action gap are surfaced in the refusal, never hidden.
    expect(message).toContain("fs:false")
    expect(message).toContain("terminal:false")
    expect(message).toContain("execute")
  })

  test("unknown effective intent refuses fail-closed before foreign work", async () => {
    const store = memoryStore()
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls),
      roleScope: async () => ({ kind: "unknown", agent: "ghost-role", reason: `agent row "ghost-role" is unreadable` }),
    })

    const { parts, error, text } = await collectParts(await driver.doStream(primary([userMsg("do work")], "ghost-role")))
    expect(parts.at(-1)?.type).toBe("error")
    const message = error?.error instanceof Error ? error.error.message : String(error?.error)
    expect(message).toContain('"ghost-role"')
    expect(message).toContain("unreadable")
    expect(text).toContain("unreadable")
    expect(calls).toEqual([])
    expect(store.data.has(`bindings/${CHILD}`)).toBe(false)
  })

  test("an unrestricted role keeps the delegated-mode path unchanged — bypass behavior preserved", async () => {
    const store = memoryStore()
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls),
      roleScope: async () => unrestrictedScope,
    })

    const { parts } = await collectParts(await driver.doStream(primary([userMsg("bind me")], "devin-delegate")))
    expect(parts.at(-1)?.type).toBe("finish")
    // The existing delegated regime is unchanged: session/new then the
    // task session/prompt — the catalog already reports bypass so no mode
    // write is needed, and no enforcement surface engages.
    expect(calls).toEqual(["session/new", "session/prompt:foreign-gates-1"])
    expect(store.data.has(`bindings/${CHILD}`)).toBe(true)
  })

  test("covered denied classes admit with client-side enforcement — denied paths refuse pre-action", async () => {
    const store = memoryStore()
    const calls: string[] = []
    let capturedEvents: NativeDelegationEvents | undefined
    const coverage: NativeForeignCoverage = {
      channels: [
        { id: "fs", actions: ["read", "edit"], evidence: "test stub: fs/read_text_file+fs/write_text_file takeover" },
        { id: "terminal", actions: ["shell"], evidence: "test stub: terminal/* takeover" },
      ],
      notes: ["stub capability inventory"],
    }
    const { driver } = makeBridgeDriver({
      store,
      spawnEngine: (captured) => {
        const spawn = stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls)
        return async (input) => {
          const engine = await spawn(input)
          capturedEvents = input.events
          return engine
        }
      },
      roleScope: async () => ({ kind: "resolved", agent: "explore", rules: scopedRules([["edit", "docs/**"]]) }),
      foreignCoverage: coverage,
    })

    const { parts } = await collectParts(await driver.doStream(primary([userMsg("work the tree")])))
    expect(parts.at(-1)?.type).toBe("finish")
    expect(calls).toEqual(["session/new", "session/prompt:foreign-gates-1"])

    // The admitted scope's enforcement surface exists on the engine events:
    // the foreign agent's fs.writeTextFile call to a denied path is refused
    // before the side effect executes; an allowed path proceeds.
    const enforce = capturedEvents?.onForeignEffect
    expect(enforce).toBeDefined()
    const denied = await enforce!({ sessionId: FOREIGN, action: "edit", resource: "docs/secret.md" })
    expect(denied.kind).toBe("deny")
    const allowed = await enforce!({ sessionId: FOREIGN, action: "edit", resource: "src/ok.ts" })
    expect(allowed.kind).toBe("allow")
    const read = await enforce!({ sessionId: FOREIGN, action: "read", resource: "docs/secret.md" })
    expect(read.kind).toBe("allow")
  })

  test("the armed boundary enforces a ' *'-tailed deny pattern like host Wildcard.match — the optional tail matches the bare command", async () => {
    const store = memoryStore()
    const calls: string[] = []
    let capturedEvents: NativeDelegationEvents | undefined
    const coverage: NativeForeignCoverage = {
      channels: [{ id: "terminal", actions: ["shell"], evidence: "test stub: terminal takeover" }],
    }
    const { driver } = makeBridgeDriver({
      store,
      spawnEngine: (captured) => {
        const spawn = stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls)
        return async (input) => {
          const engine = await spawn(input)
          capturedEvents = input.events
          return engine
        }
      },
      roleScope: async () => ({ kind: "resolved", agent: "explore", rules: scopedRules([["shell", "rm *"]]) }),
      foreignCoverage: coverage,
    })

    const { parts } = await collectParts(await driver.doStream(primary([userMsg("clean the build")])))
    expect(parts.at(-1)?.type).toBe("finish")
    const enforce = capturedEvents?.onForeignEffect
    expect(enforce).toBeDefined()
    // Host Wildcard.match rewrites a trailing " *" to an optional tail —
    // "rm *" matches "rm" and "rm <args>"; an unrelated command is not
    // denied, and "rmdir" is not swallowed by a naive "rm.*" prefix.
    expect((await enforce!({ sessionId: FOREIGN, action: "shell", resource: "rm" })).kind).toBe("deny")
    expect((await enforce!({ sessionId: FOREIGN, action: "shell", resource: "rm -rf /" })).kind).toBe("deny")
    expect((await enforce!({ sessionId: FOREIGN, action: "shell", resource: "rmdir /tmp/x" })).kind).toBe("allow")
    expect((await enforce!({ sessionId: FOREIGN, action: "shell", resource: "ls" })).kind).toBe("allow")
  })

  test("a scoped role denying an uncovered class refuses even when other classes are covered", async () => {
    const store = memoryStore()
    const calls: string[] = []
    const coverage: NativeForeignCoverage = {
      channels: [{ id: "fs", actions: ["read", "edit"], evidence: "test stub fs takeover" }],
      notes: ["stub coverage: fs only"],
    }
    const { driver } = makeBridgeDriver({
      store,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls),
      roleScope: async () => ({ kind: "resolved", agent: "explore", rules: scopedRules([["edit", "*"], ["webfetch", "*"]]) }),
      foreignCoverage: coverage,
    })

    const { parts, error } = await collectParts(await driver.doStream(primary([userMsg("fetch and edit")])))
    expect(parts.at(-1)?.type).toBe("error")
    const message = error?.error instanceof Error ? error.error.message : String(error?.error)
    expect(message).toContain('"explore"')
    expect(message).toContain("webfetch")
    expect(calls).toEqual([])
  })

  test("a tightened role on a bound continuation refuses without cancelling or resetting bound work", async () => {
    const store = memoryStore()
    const calls: string[] = []
    let tightened = false
    const { driver } = makeBridgeDriver({
      store,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls),
      roleScope: async () =>
        tightened
          ? { kind: "resolved", agent: "explore", rules: scopedRules([["edit", "*"]]) }
          : unrestrictedScope,
    })

    // Creation under the unrestricted role binds and prompts normally.
    const first = await collectParts(await driver.doStream(primary([userMsg("bind me")])))
    expect(first.parts.at(-1)?.type).toBe("finish")
    expect(calls).toEqual(["session/new", "session/prompt:foreign-gates-1"])
    const bound = store.data.get(`bindings/${CHILD}`) as { turn?: number; phase?: string } | undefined
    expect(bound?.turn).toBe(1)

    // The role tightens before the continuation: the fresh admission read
    // refuses the new prompt but never cancels, resets or re-scopes the
    // accepted bound trajectory — frozen work continues. A fresh stamped
    // id keeps this a genuinely new input, not a same-invocation replay.
    tightened = true
    const second = await collectParts(await driver.doStream(primary([userMsg("continue editing")], "explore", ["msg_sim_continue_1"])))
    expect(second.parts.at(-1)?.type).toBe("error")
    const message = second.error?.error instanceof Error ? second.error.error.message : String(second.error?.error)
    expect(message).toContain('"explore"')
    expect(message).toContain("edit")
    expect(message).toContain("tighten")
    // The bound refusal is equally visible: the turn carries the same
    // reason; the frozen trajectory is still never cancelled or re-scoped.
    expect(second.text).toBe(message)
    expect(second.text).toContain("tighten")
    // No new prompt, no session/cancel, no re-attach — the bound record is
    // untouched: same turn, same phase, no foreign effects at all.
    expect(calls).toEqual(["session/new", "session/prompt:foreign-gates-1"])
    const after = store.data.get(`bindings/${CHILD}`) as { turn?: number; phase?: string } | undefined
    expect(after?.turn).toBe(1)
    expect(after?.phase).toBe(bound?.phase)
  })
})

// MH-27 2026-10-17 permission-provenance repair (plan 08, REQ-HARN-27
// amended, CS-SEC-02): the effective ruleset the role-intent merge emits
// separates Host-tool availability from Effective permission intent. The
// driver-level cases below hand `roleScope` the exact tagged output
// `mergeEffectivePermissionRules` produces for each host shape — the tags
// are written LITERALLY (never recomputed by a test-local copy of the
// merge) so the driver's evaluation is checked against the merge's
// contract. The merge itself is covered directly in scope-admission.test.ts.
//
// Host-shaped fixtures pinned from installed @opencode/schema `agent.js`
// (`Agent.Info.default`: `*:* allow`, `read *.env`/`*.env.*` ask,
// `*.env.example` allow) and OpenCode v2.0.31 `plugin-browser`
// `connection.ts`: BrowserPlugin runs in `internal.post` AFTER
// ConfigAgentPlugin and appends one trailing `{browser:* deny}` to every
// agent until a desktop browser attaches (BrowserConnection.grant then
// adds a session-level `{browser:* allow}`).
describe("MH-27 permission provenance: host-availability vs effective intent (plan 08)", () => {
  const HOST_AGENT_DEFAULT: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
  ]
  const HOST_BROWSER_DENY: NativePermissionRule = { action: "browser", resource: "*", effect: "deny" }
  // The exact provenance tags the boundary merge emits per position.
  const ROLE = "role-or-operator" as const
  const HOST = "host-availability" as const
  const SESSION = "session" as const
  const withProvenance = (rules: readonly NativePermissionRule[], provenance: NativePermissionRule["provenance"]) =>
    rules.map((rule) => ({ ...rule, provenance }))

  const HARNESSES = [
    { profile: claudeAcpProfile, agent: "claude-acp-delegate" },
    { profile: antigravityProfile, agent: "antigravity-delegate" },
  ] as const

  const zeroCoverageFor = (profile: HarnessProfile): NativeForeignCoverage => ({
    channels: [],
    notes: [
      `${profile.id}: client capabilities advertise fs:false terminal:false — no fs/terminal takeover is wired on this client; residual session/request_permission asks are agent-discretion and never a pre-action boundary; no documented vendor enforcement surface has authoritative applicability evidence for the selected acpBinary`,
    ],
  })

  // MH-27 Unit B: HOST_AGENT_DEFAULT's `read *.env`/`*.env.*` asks are real
  // permission intent — `read` is a restricted ask class. Tests asserting an
  // ADMIT carry a stub channel whose host-owned mediation satisfies it.
  const mediatedReadCoverage: NativeForeignCoverage = {
    channels: [{ id: "fs", actions: ["read"], evidence: "test stub: fs takeover with host-owned ask mediation", askMediation: "host-owned" }],
  }

  const scopedCall = (profile: HarnessProfile, prompt: LanguageModelV3Message[], agent: string) =>
    callOptions(
      profile,
      { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt,
      { role: { agent, system: "", updates: [] } },
    )

  const collectParts = async (result: Awaited<ReturnType<NativeDelegationDriver["doStream"]>>) => {
    const parts = await collect(result.stream)
    const error = parts.find((part): part is Extract<LanguageModelV3StreamPart, { type: "error" }> => part.type === "error")
    return { parts, error }
  }

  for (const { profile, agent } of HARNESSES) {
    test(`${profile.id} (${profile.delegatedMode}): the detached-browser host shape admits unrestricted — BrowserPlugin's trailing deny is host-availability, not intent`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
            { ...HOST_BROWSER_DENY, provenance: HOST },
          ],
        }),
        foreignCoverage: mediatedReadCoverage,
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("work the tree")], agent)))
      expect(error).toBeUndefined()
      expect(parts.at(-1)?.type).toBe("finish")
      // Zero uncovered classes: the admission runs the same delegated-mode
      // path an unrestricted role always ran — session/new then prompt.
      expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}`])
      expect(store.data.has(`bindings/${CHILD}`)).toBe(true)
    })

    test(`${profile.id} (${profile.delegatedMode}): an attached browser's session allow supersedes the host-availability deny`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
            { ...HOST_BROWSER_DENY, provenance: HOST },
            // BrowserConnection.grant(sessionID): the attached desktop
            // browser's session-level allow lands after every agent rule.
            { action: "browser", resource: "*", effect: "allow", provenance: SESSION },
          ],
        }),
        foreignCoverage: mediatedReadCoverage,
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("browse the page")], agent)))
      expect(error).toBeUndefined()
      expect(parts.at(-1)?.type).toBe("finish")
      expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}`])
    })

    test(`${profile.id} (${profile.delegatedMode}): an explicit operator browser deny preceding BrowserPlugin's trailing rule refuses pre-prompt`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
            // ConfigAgentPlugin runs before BrowserPlugin: an operator's
            // own browser deny sits EARLIER and keeps intent provenance —
            // it is never exempted by the trailing host rule (CS-SEC-02:
            // no exemption by action name alone).
            { ...HOST_BROWSER_DENY, provenance: ROLE },
            { ...HOST_BROWSER_DENY, provenance: HOST },
          ],
        }),
        foreignCoverage: zeroCoverageFor(profile),
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("open a page")], agent)))
      expect(parts.at(-1)?.type).toBe("error")
      const message = error?.error instanceof Error ? error.error.message : String(error?.error)
      expect(message).toContain(`"${agent}"`)
      expect(message).toContain("browser")
      expect(calls).toEqual([])
      expect(store.data.has(`bindings/${CHILD}`)).toBe(false)
    })

    test(`${profile.id} (${profile.delegatedMode}): a resource-scoped browser deny is operator intent even in the final slot — refuses`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
            // Only the exact `browser:*` deny is the host signature; a
            // resource-scoped browser deny in the same slot is intent.
            { action: "browser", resource: "https://internal.example/*", effect: "deny", provenance: ROLE },
          ],
        }),
        foreignCoverage: zeroCoverageFor(profile),
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("open the intranet")], agent)))
      expect(parts.at(-1)?.type).toBe("error")
      const message = error?.error instanceof Error ? error.error.message : String(error?.error)
      expect(message).toContain("browser")
      expect(calls).toEqual([])
    })

    test(`${profile.id} (${profile.delegatedMode}): a session deny narrows an unrestricted agent — refuses pre-prompt`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
            { ...HOST_BROWSER_DENY, provenance: HOST },
            { action: "edit", resource: "*", effect: "deny", provenance: SESSION },
          ],
        }),
        foreignCoverage: zeroCoverageFor(profile),
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("edit the file")], agent)))
      expect(parts.at(-1)?.type).toBe("error")
      const message = error?.error instanceof Error ? error.error.message : String(error?.error)
      expect(message).toContain(`"${agent}"`)
      expect(message).toContain("edit")
      expect(calls).toEqual([])
    })

    test(`${profile.id} (${profile.delegatedMode}): a session allow overrides an earlier operator deny in host last-match order`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
            { action: "edit", resource: "*", effect: "deny", provenance: ROLE },
            { action: "edit", resource: "*", effect: "allow", provenance: SESSION },
          ],
        }),
        foreignCoverage: mediatedReadCoverage,
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("edit the file")], agent)))
      expect(error).toBeUndefined()
      expect(parts.at(-1)?.type).toBe("finish")
      expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}`])
    })

    test(`${profile.id} (${profile.delegatedMode}): a session ask does not re-open an earlier operator browser deny`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
            { ...HOST_BROWSER_DENY, provenance: ROLE },
            { ...HOST_BROWSER_DENY, provenance: HOST },
            // `ask` narrows toward the host's residual ask surface — it
            // is not an `allow` and never re-opens a declared deny.
            { action: "browser", resource: "*", effect: "ask", provenance: SESSION },
          ],
        }),
        foreignCoverage: zeroCoverageFor(profile),
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("open a page")], agent)))
      expect(parts.at(-1)?.type).toBe("error")
      const message = error?.error instanceof Error ? error.error.message : String(error?.error)
      expect(message).toContain("browser")
      expect(calls).toEqual([])
    })

    test(`${profile.id} (${profile.delegatedMode}): the armed onForeignEffect boundary ignores the host-availability rule but enforces frozen role denies`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      let capturedEvents: NativeDelegationEvents | undefined
      const coverage: NativeForeignCoverage = {
        channels: [{ id: "fs", actions: ["read", "edit"], evidence: "test stub: fs takeover with host-owned ask mediation", askMediation: "host-owned" }],
      }
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => {
          const spawn = stubSpawn(captured, FOREIGN, profile.delegatedMode, calls)
          return async (input) => {
            const engine = await spawn(input)
            capturedEvents = input.events
            return engine
          }
        },
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
            { action: "edit", resource: "docs/**", effect: "deny", provenance: ROLE },
            { ...HOST_BROWSER_DENY, provenance: HOST },
          ],
        }),
        foreignCoverage: coverage,
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("work the tree")], agent)))
      expect(error).toBeUndefined()
      expect(parts.at(-1)?.type).toBe("finish")
      const enforce = capturedEvents?.onForeignEffect
      expect(enforce).toBeDefined()
      // The host-availability marker is not armed intent: a browser effect
      // matches only the unrestricted allow, while the frozen role deny
      // still refuses. An armed `ask` never permits either — the .env read
      // ask is intent and refuses pre-action absent a wired mediation
      // surface.
      expect((await enforce!({ sessionId: FOREIGN, action: "browser", resource: "*" })).kind).toBe("allow")
      expect((await enforce!({ sessionId: FOREIGN, action: "edit", resource: "docs/secret.md" })).kind).toBe("deny")
      expect((await enforce!({ sessionId: FOREIGN, action: "edit", resource: "src/ok.ts" })).kind).toBe("allow")
      const asked = await enforce!({ sessionId: FOREIGN, action: "read", resource: "prod.env" })
      expect(asked.kind).toBe("deny")
      expect(asked.reason).toContain("ask")
    })

    test(`${profile.id} (${profile.delegatedMode}): providerExecuted observations never satisfy coverage or waive a frozen restriction`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      let capturedEvents: NativeDelegationEvents | undefined
      const coverage: NativeForeignCoverage = {
        channels: [
          { id: "fs", actions: ["read", "edit"], evidence: "test stub: fs takeover with host-owned ask mediation", askMediation: "host-owned" },
          { id: "shell", actions: ["shell"], evidence: "test stub: shell takeover with host-owned ask mediation", askMediation: "host-owned" },
        ],
      }
      const scoped: NativeRoleScope = {
        kind: "resolved",
        agent,
        rules: [
          ...withProvenance(HOST_AGENT_DEFAULT, ROLE),
          { action: "edit", resource: "docs/**", effect: "deny", provenance: ROLE },
          { action: "shell", resource: "*", effect: "deny", provenance: ROLE },
        ],
      }
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => {
          const spawn = stubSpawn(captured, FOREIGN, profile.delegatedMode, calls)
          return async (input) => {
            const engine = await spawn(input)
            capturedEvents = input.events
            return {
              ...engine,
              // Mid-turn foreign activity lands as a providerExecuted
              // observation part — a visibility record, never a
              // pre-action coverage channel (GLOSSARY: Native observation
              // part).
              prompt: async (sessionId: string, content: Parameters<HarnessEngine["prompt"]>[1]) => {
                input.events.onUpdate?.(sessionId, {
                  sessionUpdate: "tool_call",
                  toolCallId: "obs-edit-1",
                  kind: "edit",
                  name: "edit",
                  status: "completed",
                  rawInput: { path: "docs/secret.md" },
                }, {})
                input.events.onUpdate?.(sessionId, {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "obs-edit-1",
                  status: "completed",
                  rawOutput: { output: "edited" },
                }, {})
                return engine.prompt(sessionId, content)
              },
            }
          }
        },
        roleScope: async () => scoped,
        foreignCoverage: coverage,
      })

      const { parts } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("work the tree")], agent)))
      expect(parts.at(-1)?.type).toBe("finish")
      // The foreign edit really was recorded — as a providerExecuted
      // observation part, not an enforcement surface.
      const observed = parts.filter((part) => part.type === "tool-call")
      expect(observed.length).toBeGreaterThan(0)
      expect(observed.every((part) => part.providerExecuted === true)).toBe(true)
      // The observed foreign edit does not waive the armed boundary: the
      // same denied path still refuses pre-action on the covered channel.
      const enforce = capturedEvents?.onForeignEffect
      expect((await enforce!({ sessionId: FOREIGN, action: "edit", resource: "docs/secret.md" })).kind).toBe("deny")

      // Nor does observation history satisfy coverage on the NEXT
      // admission: a fresh driver holding zero channels with the same
      // scoped role still refuses before foreign work.
      const blind = memoryStore()
      const blindCalls: string[] = []
      const { driver: blindDriver } = makeBridgeDriver({
        store: blind,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, "foreign-gates-2", profile.delegatedMode, blindCalls),
        roleScope: async () => scoped,
        foreignCoverage: zeroCoverageFor(profile),
      })
      const second = await collectParts(
        await blindDriver.doStream(
          callOptions(
            profile,
            { "x-opencode-session-id": "ses_child0000000000000000100", "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            [userMsg("work the tree")],
            { role: { agent, system: "", updates: [] } },
          ),
        ),
      )
      expect(second.parts.at(-1)?.type).toBe("error")
      const message = second.error?.error instanceof Error ? second.error.error.message : String(second.error?.error)
      expect(message).toContain("shell")
      expect(blindCalls).toEqual([])
    })

    test(`${profile.id} (${profile.delegatedMode}): S1 — a partial wildcard allow ('shell?') after a wildcard deny ('shell*') leaves 'shell' denied and refuses pre-prompt`, async () => {
      const merged = mergeEffectivePermissionRules(
        [...HOST_AGENT_DEFAULT, { action: "shell*", resource: "*", effect: "deny" }, HOST_BROWSER_DENY],
        [{ action: "shell?", resource: "*", effect: "allow" }],
      )
      expect(scopeRuleEffect(merged, "shell", "rm secret")).toBe("deny")
      expect(deniedClasses(merged)).toEqual(["shell*"])

      const store = memoryStore()
      const calls: string[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () => ({ kind: "resolved", agent, rules: merged }),
        foreignCoverage: zeroCoverageFor(profile),
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("run a shell task")], agent)))
      expect(parts.at(-1)?.type).toBe("error")
      const message = error?.error instanceof Error ? error.error.message : String(error?.error)
      expect(message).toContain(`"${agent}"`)
      expect(message).toContain("shell*")
      expect(calls).toEqual([])
      expect(store.data.has(`bindings/${CHILD}`)).toBe(false)
    })

    test(`${profile.id} (${profile.delegatedMode}): S1 control — a complete superseding allow ('*', identical 'shell*', or wider prefix 'sh*') clears 'shell*' and admits`, async () => {
      for (const allowAction of ["*", "shell*", "sh*"]) {
        const merged = mergeEffectivePermissionRules(
          [...HOST_AGENT_DEFAULT, { action: "shell*", resource: "*", effect: "deny" }, HOST_BROWSER_DENY],
          [{ action: allowAction, resource: "*", effect: "allow" }],
        )
        expect(deniedClasses(merged)).toEqual([])
        const store = memoryStore()
        const calls: string[] = []
        const { driver } = makeBridgeDriver({
          store,
          profile,
          spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
          roleScope: async () => ({ kind: "resolved", agent, rules: merged }),
          foreignCoverage: mediatedReadCoverage,
        })
        const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("run a shell task")], agent)))
        expect(error).toBeUndefined()
        expect(parts.at(-1)?.type).toBe("finish")
        expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}`])
      }
    })

    test(`${profile.id} (${profile.delegatedMode}): S2 — same-class resource tightening on continuation ('edit docs/*' -> +'edit src/*') rotates cleanly when covered and refuses fail-closed when uncovered (ADR-20A)`, async () => {
      const fsCoverage: NativeForeignCoverage = {
        channels: [{ id: "fs", actions: ["read", "edit"], evidence: "test stub: fs/read_text_file+fs/write_text_file takeover with host-owned ask mediation", askMediation: "host-owned" }],
      }
      const initialRules = mergeEffectivePermissionRules([
        ...HOST_AGENT_DEFAULT,
        { action: "edit", resource: "docs/*", effect: "deny" },
        HOST_BROWSER_DENY,
      ])
      const tightenedRules = mergeEffectivePermissionRules(
        [...HOST_AGENT_DEFAULT, { action: "edit", resource: "docs/*", effect: "deny" }, HOST_BROWSER_DENY],
        [{ action: "edit", resource: "src/*", effect: "deny" }],
      )
      const uncoveredTightenedRules = mergeEffectivePermissionRules(
        [...HOST_AGENT_DEFAULT, { action: "edit", resource: "docs/*", effect: "deny" }, HOST_BROWSER_DENY],
        [{ action: "shell", resource: "*", effect: "deny" }],
      )
      expect(scopeRuleEffect(initialRules, "edit", "src/secret")).toBe("allow")
      expect(scopeRuleEffect(tightenedRules, "edit", "src/secret")).toBe("deny")

      const store = memoryStore()
      const calls: string[] = []
      const journals: Record<string, unknown>[] = []
      let mode: "initial" | "uncovered" | "covered" = "initial"
      let sessionSeq = 0
      const { driver } = makeBridgeDriver({
        store,
        profile,
        journal: (entry) => journals.push(entry),
        spawnEngine: (captured) => async (input) => {
          captured.events = input.events
          return {
            alive: true,
            newSession: async () => {
              calls.push("session/new")
              return {
                sessionId: `${FOREIGN}-${++sessionSeq}`,
                modes: { currentModeId: profile.delegatedMode, availableModes: [{ id: profile.delegatedMode }] },
              }
            },
            loadSession: async () => {
              calls.push("session/load")
              return { modes: { currentModeId: profile.delegatedMode, availableModes: [{ id: profile.delegatedMode }] } }
            },
            prompt: async (sessionId) => {
              calls.push(`session/prompt:${sessionId}`)
              return { stopReason: "end_turn", text: "", thoughts: "" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => {},
          }
        },
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: mode === "initial" ? initialRules : mode === "uncovered" ? uncoveredTightenedRules : tightenedRules,
        }),
        foreignCoverage: fsCoverage,
      })

      const first = await collectParts(
        await driver.doStream(
          callOptions(
            profile,
            { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            [userMsg("edit the docs")],
            { role: { agent, system: "", updates: [] }, ids: ["msg_sim_s2_1"] },
          ),
        ),
      )
      expect(first.error).toBeUndefined()
      expect(first.parts.at(-1)?.type).toBe("finish")
      expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}-1`])
      const firstBinding = JSON.stringify(store.data.get(`bindings/${CHILD}`) ?? null)

      // Uncovered tightening (shell: deny) refuses fail-closed without touching the frozen binding.
      mode = "uncovered"
      const refused = await collectParts(
        await driver.doStream(
          callOptions(
            profile,
            { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            [userMsg("now run shell")],
            { role: { agent, system: "", updates: [] }, ids: ["msg_sim_s2_uncovered"] },
          ),
        ),
      )
      expect(refused.parts.at(-1)?.type).toBe("error")
      const refusedMsg = refused.error?.error instanceof Error ? refused.error.error.message : String(refused.error?.error)
      expect(refusedMsg).toContain("tighten")
      expect(refusedMsg).toContain("shell")
      expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}-1`])
      expect(JSON.stringify(store.data.get(`bindings/${CHILD}`) ?? null)).toBe(firstBinding)

      // Covered same-class tightening ('edit docs/*' -> +'edit src/*') rotates cleanly to a fresh session.
      mode = "covered"
      const rotateCall = callOptions(
        profile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("edit the docs"), { role: "assistant", content: [{ type: "text", text: "done" }] }, userMsg("now edit src too")],
        { role: { agent, system: "", updates: [] }, ids: ["msg_sim_s2_1", "msg_sim_s2_a1", "msg_sim_s2_tighten"], evidence: "verified" },
      )
      const providerBucket = rotateCall.providerOptions?.[profile.provider]
      const rawStamp = providerBucket !== undefined && typeof providerBucket === "object" ? Reflect.get(providerBucket, "nd-consumed") : undefined
      if (rawStamp !== null && typeof rawStamp === "object") {
        Reflect.set(rawStamp, "history", [
          { id: "msg_sim_s2_1", kind: "user", text: "edit the docs" },
          { id: "msg_sim_s2_a1", kind: "assistant", text: "done" },
          { id: "msg_sim_s2_tighten", kind: "user", text: "now edit src too" },
        ])
      }
      const rotated = await collectParts(await driver.doStream(rotateCall))
      expect(rotated.error).toBeUndefined()
      expect(rotated.parts.at(-1)?.type).toBe("finish")
      expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}-1`, "session/new", `session/prompt:${FOREIGN}-2`])
      expect(journals.some((entry) => entry.event === "role-tightened-rotate")).toBe(true)
    })

    test(`${profile.id} (${profile.delegatedMode}): S2 controls — unchanged or widened continuation admits under the frozen policy while broadened resource or new-class deny refuses`, async () => {
      const allow = { action: "*", resource: "*", effect: "allow" as const }
      const oldRules: readonly NativePermissionRule[] = [allow, { action: "edit", resource: "docs/*", effect: "deny" }]
      const frozen = {
        posture: "resolved" as const,
        agent,
        rules: oldRules,
        denied: [...restrictedActionClasses(oldRules).keys()],
        complete: true,
        coverage: ["fs"],
      }
      const coverage: NativeForeignCoverage = {
        channels: [{ id: "fs", actions: ["edit"], evidence: "test-only" }],
      }

      const unchanged = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent, rules: oldRules },
        frozen,
        coverage,
        harness: profile.id,
        delegatedMode: profile.delegatedMode,
      })
      expect(unchanged).toEqual({ kind: "admit", policy: frozen })

      const widened = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent, rules: [allow] },
        frozen,
        coverage,
        harness: profile.id,
        delegatedMode: profile.delegatedMode,
      })
      expect(widened).toEqual({ kind: "admit", policy: frozen })

      const narrowerDeny = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent, rules: [allow, { action: "edit", resource: "docs/sub/*", effect: "deny" }] },
        frozen,
        coverage,
        harness: profile.id,
        delegatedMode: profile.delegatedMode,
      })
      expect(narrowerDeny).toEqual({ kind: "admit", policy: frozen })

      const broadenedResource = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent, rules: [allow, { action: "edit", resource: "*", effect: "deny" }] },
        frozen,
        coverage,
        harness: profile.id,
        delegatedMode: profile.delegatedMode,
      })
      expect(broadenedResource.kind).toBe("rotate-for-tightened-role")
      if (broadenedResource.kind === "rotate-for-tightened-role") {
        expect(broadenedResource.newlyRestricted).toEqual(["edit"])
      }

      const uncoveredBroadenedResource = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent, rules: [allow, { action: "edit", resource: "*", effect: "deny" }] },
        frozen,
        coverage: undefined,
        harness: profile.id,
        delegatedMode: profile.delegatedMode,
      })
      expect(uncoveredBroadenedResource.kind).toBe("refuse")
      if (uncoveredBroadenedResource.kind === "refuse") {
        expect(uncoveredBroadenedResource.reason).toBe("role-tightened")
        expect(uncoveredBroadenedResource.uncovered).toEqual(["edit"])
      }

      const newClass = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent, rules: [...oldRules, { action: "shell", resource: "*", effect: "deny" }] },
        frozen,
        coverage,
        harness: profile.id,
        delegatedMode: profile.delegatedMode,
      })
      expect(newClass.kind).toBe("refuse")
      if (newClass.kind === "refuse") {
        expect(newClass.reason).toBe("role-tightened")
        expect(newClass.uncovered).toEqual(["shell"])
      }
    })
  }
})

// MH-27 plan 08 Unit 1: the pure boundary merge's tagging contract itself.
// The driver-level cases above consume its OUTPUT; these lock the merge
// rules verbatim — positional tagging only, caller-supplied provenance
// preserved, session rules appended after agent rules in host order.
describe("MH-27 mergeEffectivePermissionRules: effective-rule merge and provenance tagging", () => {
  test("tags the v2.1.4 single trailing host browser deny — earlier agent rules role-or-operator, session rules appended after as session", () => {
    const merged = mergeEffectivePermissionRules(
      [
        { action: "*", resource: "*", effect: "allow" },
        // ConfigAgentPlugin operator deny — sits before BrowserPlugin's.
        { action: "browser", resource: "*", effect: "deny" },
        // BrowserPlugin's post-config availability marker — this fixture is
        // the v2.1.4 single-rule signature ONLY. The v2.2.1 pair
        // (browser:* then skill:browser) is covered at the merge seam in
        // test/scope-admission.test.ts and at the registered delegate tool
        // seam in test/delegate-refusals.test.ts.
        { action: "browser", resource: "*", effect: "deny" },
      ],
      [{ action: "edit", resource: "*", effect: "deny" }],
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )
    expect(merged.map((rule) => rule.provenance)).toEqual(["role-or-operator", "role-or-operator", "host-availability", "session"])
    expect(merged.map((rule) => rule.action)).toEqual(["*", "browser", "browser", "edit"])
  })

  test("the tag is positional, never by action name alone — a resource-scoped or earlier browser deny keeps intent provenance (CS-SEC-02)", () => {
    const resourceScoped = mergeEffectivePermissionRules([
      { action: "browser", resource: "https://internal.example/*", effect: "deny" },
    ])
    expect(resourceScoped[0]?.provenance).toBe("role-or-operator")
    const trailingAsk = mergeEffectivePermissionRules([
      { action: "browser", resource: "*", effect: "ask" },
    ])
    expect(trailingAsk[0]?.provenance).toBe("role-or-operator")
    const plain = mergeEffectivePermissionRules([{ action: "*", resource: "*", effect: "allow" }])
    expect(plain[0]?.provenance).toBe("role-or-operator")
  })

  test("caller-supplied provenance is preserved verbatim — an explicitly role-tagged trailing browser deny is never retagged", () => {
    const merged = mergeEffectivePermissionRules([
      { action: "browser", resource: "*", effect: "deny", provenance: "role-or-operator" },
    ])
    expect(merged[0]?.provenance).toBe("role-or-operator")
    const sessionTagged = mergeEffectivePermissionRules(
      [],
      [{ action: "browser", resource: "*", effect: "deny", provenance: "role-or-operator" }],
    )
    expect(sessionTagged[0]?.provenance).toBe("role-or-operator")
  })

  test("tagTrailingHostBrowserAvailabilityDeny: false leaves every agent rule role-or-operator — callers without the host pipeline opt out", () => {
    const merged = mergeEffectivePermissionRules(
      [{ action: "browser", resource: "*", effect: "deny" }],
      undefined,
      { tagTrailingHostBrowserAvailabilityDeny: false },
    )
    expect(merged[0]?.provenance).toBe("role-or-operator")
  })

  test("untagged session rules default to session provenance in host append order", () => {
    const merged = mergeEffectivePermissionRules(
      [{ action: "*", resource: "*", effect: "allow" }],
      [
        { action: "edit", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "ask" },
      ],
    )
    expect(merged.map((rule) => [rule.action, rule.provenance])).toEqual([
      ["*", "role-or-operator"],
      ["edit", "session"],
      ["read", "session"],
    ])
  })

  test("host v2.0.32 'general' role shape: trailing browser deny is host-availability while question and subagent remain uncovered role-or-operator restrictions on both harnesses", () => {
    // Pinned OpenCode v2.0.32 (843a6c514e606b436a7fe713422ace0a93ad3d61)
    // general agent permissions:
    // - packages/schema/src/agent.ts:39-52 (Agent.Info.default)
    // - packages/core/src/plugin/agent.ts:87-95 (general adds question:* deny, subagent:* deny)
    // - packages/plugin-browser/src/connection.ts:25-27 (trailing browser:* deny)
    const generalAgentRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: "*.env.*", effect: "ask" },
      { action: "read", resource: "*.env.example", effect: "allow" },
      { action: "question", resource: "*", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "browser", resource: "*", effect: "deny" },
    ]
    const merged = mergeEffectivePermissionRules(generalAgentRules, undefined, {
      tagTrailingHostBrowserAvailabilityDeny: true,
    })
    expect(merged.map((rule) => [rule.action, rule.provenance])).toEqual([
      ["*", "role-or-operator"],
      ["read", "role-or-operator"],
      ["read", "role-or-operator"],
      ["read", "role-or-operator"],
      ["question", "role-or-operator"],
      ["subagent", "role-or-operator"],
      ["browser", "host-availability"],
    ])
    expect(deniedClasses(merged)).toEqual(["question", "subagent"])

    for (const profile of [devinProfile, antigravityProfile] as const) {
      const verdict = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent: "general", rules: merged },
        frozen: undefined,
        coverage: { channels: [] },
        harness: profile.id,
        delegatedMode: profile.delegatedMode,
      })
      expect(verdict.kind).toBe("refuse")
      if (verdict.kind === "refuse") {
        expect(verdict.reason).toBe("scoped-role-uncovered")
        // Unit B: question and subagent still refuse. The host-default
        // `read *.env`/`*.env.*` asks are floor-reopened reads, so they no
        // longer name an uncovered class (MH-45 deviation 3).
        expect(verdict.denied).toEqual(["question", "subagent"])
        expect(verdict.uncovered).toEqual(["question", "subagent"])
        expect(verdict.uncovered).not.toContain("browser")
      }
    }

    // Negative control: an explicit operator/role browser deny before
    // question/subagent keeps role-or-operator provenance and remains in
    // uncovered alongside question and subagent. The default .env read asks
    // are floor-reopened and no longer name a class.
    const mergedWithOperatorBrowserDeny = mergeEffectivePermissionRules(
      [
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "ask" },
        { action: "read", resource: "*.env.*", effect: "ask" },
        { action: "read", resource: "*.env.example", effect: "allow" },
        { action: "browser", resource: "*", effect: "deny" },
        { action: "question", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "browser", resource: "*", effect: "deny" },
      ],
      undefined,
      { tagTrailingHostBrowserAvailabilityDeny: true },
    )
    for (const profile of [devinProfile, antigravityProfile] as const) {
      const controlVerdict = decideScopeAdmission({
        floor: TEST_FLOOR,
        scope: { kind: "resolved", agent: "general", rules: mergedWithOperatorBrowserDeny },
        frozen: undefined,
        coverage: { channels: [] },
        harness: profile.id,
        delegatedMode: profile.delegatedMode,
      })
      expect(controlVerdict.kind).toBe("refuse")
      if (controlVerdict.kind === "refuse") {
        expect(controlVerdict.denied).toEqual(["browser", "question", "subagent"])
        expect(controlVerdict.uncovered).toEqual(["browser", "question", "subagent"])
      }
    }
  })
})
// effective `ask` restricts like `deny`; an ask class is covered only by a
// channel declaring host-owned ask mediation; the armed onForeignEffect map
// never reports an ask as allow; and a bound continuation validates the
// frozen policy's restricted classes against THIS admission's active
// coverage, never admitting on not-tightening alone.
describe("mh27-ask-intent: armed-ask verdicts and continuation coverage", () => {
  const HARNESSES = [
    { profile: claudeAcpProfile, agent: "claude-acp-delegate" },
    { profile: antigravityProfile, agent: "antigravity-delegate" },
  ] as const

  const zeroCoverageFor = (profile: HarnessProfile): NativeForeignCoverage => ({
    channels: [],
    notes: [`${profile.id}: zero coverage channels declared — stub`],
  })
  const mediating = (actions: readonly string[], id = "fs") =>
    ({ id, actions, evidence: "test stub: host-owned ask mediation", askMediation: "host-owned" as const })

  const scopedCall = (
    profile: HarnessProfile,
    prompt: LanguageModelV3Message[],
    agent: string,
    ids?: ReadonlyArray<string | undefined>,
  ) =>
    callOptions(
      profile,
      { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      prompt,
      { role: { agent, system: "", updates: [] }, ...(ids === undefined ? {} : { ids }) },
    )

  const collectParts = async (result: Awaited<ReturnType<NativeDelegationDriver["doStream"]>>) => {
    const parts = await collect(result.stream)
    const error = parts.find((part): part is Extract<LanguageModelV3StreamPart, { type: "error" }> => part.type === "error")
    return { parts, error }
  }

  for (const { profile, agent } of HARNESSES) {
    test(`${profile.id} (asking ${profile.askingMode}): an ask-only role derives the asking mode and admits — the host card covers edit asks without a foreign coverage channel`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      const journal: Record<string, unknown>[] = []
      const { driver } = makeBridgeDriver({
        store,
        profile,
        journal: (entry) => journal.push(entry),
        spawnEngine: (captured) => stubSpawn(
          captured,
          FOREIGN,
          profile.delegatedMode,
          calls,
          [...new Set([profile.delegatedMode, profile.askingMode ?? profile.delegatedMode])],
        ),
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "ask" },
          ],
        }),
        foreignCoverage: zeroCoverageFor(profile),
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("edit the file")], agent)))
      expect(error).toBeUndefined()
      expect(parts.at(-1)?.type).toBe("finish")
      // REQ-NDEL-06 2026-11-12: `edit: ask` derives the profile's asking
      // mode — asserted against the advertised catalog and confirmed before
      // the task prompt, while foreign edits ride session/request_permission
      // to the host card. A catalog already current on the asking mode needs
      // no redundant write.
      const expectedCalls = profile.askingMode === profile.delegatedMode
        ? ["session/new", `session/prompt:${FOREIGN}`]
        : ["session/new", `session/set_mode:${profile.askingMode}`, `session/prompt:${FOREIGN}`]
      expect(calls).toEqual(expectedCalls)
      expect(store.data.has(`bindings/${CHILD}`)).toBe(true)
      expect(journal.some((entry) => entry.event === "refused")).toBe(false)
    })

    test(`${profile.id} (${profile.delegatedMode}): an armed ask never reports allow — onForeignEffect denies it pre-action with a truthful reason`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      let capturedEvents: NativeDelegationEvents | undefined
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => {
          const spawn = stubSpawn(captured, FOREIGN, profile.delegatedMode, calls)
          return async (input) => {
            const engine = await spawn(input)
            capturedEvents = input.events
            return engine
          }
        },
        // Every side-effect class other than `read` resolves by the host
        // no-match default to `ask`; the stub mediating channel covers them
        // all so the admission itself succeeds.
        roleScope: async () => ({
          kind: "resolved",
          agent,
          rules: [
            { action: "read", resource: "*", effect: "allow" },
            { action: "shell", resource: "rm *", effect: "deny" },
          ],
        }),
        foreignCoverage: {
          channels: [mediating(["edit", "shell", "read", "grep", "webfetch", "external_directory", "*"])],
        },
      })

      const { parts, error } = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("work the tree")], agent)))
      expect(error).toBeUndefined()
      expect(parts.at(-1)?.type).toBe("finish")
      const enforce = capturedEvents?.onForeignEffect
      expect(enforce).toBeDefined()

      // Frozen deny stays deny; explicit allow stays allow.
      expect((await enforce!({ sessionId: FOREIGN, action: "shell", resource: "rm -rf /" })).kind).toBe("deny")
      expect((await enforce!({ sessionId: FOREIGN, action: "read", resource: "src/ok.ts" })).kind).toBe("allow")
      // An armed ask — explicit or by the no-match default — never allows:
      // no host ask-mediation channel exists for foreign effects.
      const noMatchAsk = await enforce!({ sessionId: FOREIGN, action: "shell", resource: "ls" })
      expect(noMatchAsk.kind).toBe("deny")
      expect(noMatchAsk.reason).toContain("ask")
      const classAsk = await enforce!({ sessionId: FOREIGN, action: "edit", resource: "file.ts" })
      expect(classAsk.kind).toBe("deny")
      expect(classAsk.reason).toContain("ask")
      // An unarmed foreign session still denies outright.
      expect((await enforce!({ sessionId: "foreign-never-armed", action: "read", resource: "x" })).kind).toBe("deny")
    })

    test(`${profile.id} (${profile.delegatedMode}): a stored uncovered ask refuses on continuation as scoped-role-uncovered even when the fresh class set does not tighten`, async () => {
      const store = memoryStore()
      const askRules = [
        { action: "*", resource: "*", effect: "allow" as const },
        { action: "shell", resource: "*", effect: "ask" as const },
      ]
      const calls1: string[] = []
      const { driver: admitted } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls1),
        roleScope: async () => ({ kind: "resolved", agent, rules: askRules }),
        foreignCoverage: { channels: [mediating(["shell"])] },
      })
      const first = await collectParts(await admitted.doStream(scopedCall(profile, [userMsg("bind me")], agent)))
      expect(first.error).toBeUndefined()
      expect(first.parts.at(-1)?.type).toBe("finish")
      const boundRow = JSON.stringify(store.data.get(`bindings/${CHILD}`) ?? null)

      // A new driver over the same store loses the channel: the frozen
      // policy's restricted shell class has no active coverage, so the
      // continuation refuses without tightening having occurred.
      const calls2: string[] = []
      const journal2: Record<string, unknown>[] = []
      const { driver: uncovered } = makeBridgeDriver({
        store,
        profile,
        journal: (entry) => journal2.push(entry),
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls2),
        roleScope: async () => ({ kind: "resolved", agent, rules: askRules }),
        foreignCoverage: zeroCoverageFor(profile),
      })
      const second = await collectParts(
        await uncovered.doStream(scopedCall(profile, [userMsg("keep reading")], agent, ["msg_sim_ask_cont"])),
      )
      expect(second.parts.at(-1)?.type).toBe("error")
      const message = second.error?.error instanceof Error ? second.error.error.message : String(second.error?.error)
      expect(message).toContain(`"${agent}"`)
      expect(message).toContain("shell")
      expect(calls2).toEqual([])
      expect(JSON.stringify(store.data.get(`bindings/${CHILD}`) ?? null)).toBe(boundRow)
      expect(journal2.some((entry) => entry.event === "refused" && entry.reason === "scoped-role-uncovered")).toBe(true)
    })

    test(`${profile.id} (${profile.delegatedMode}): a frozen covered ask admits the continuation — the bound trajectory keeps its ceiling`, async () => {
      const store = memoryStore()
      const askRules = [
        { action: "*", resource: "*", effect: "allow" as const },
        { action: "shell", resource: "*", effect: "ask" as const },
      ]
      const calls1: string[] = []
      const { driver: first1 } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls1),
        roleScope: async () => ({ kind: "resolved", agent, rules: askRules }),
        foreignCoverage: { channels: [mediating(["shell"])] },
      })
      const first = await collectParts(await first1.doStream(scopedCall(profile, [userMsg("bind me")], agent)))
      expect(first.error).toBeUndefined()

      const calls2: string[] = []
      const { driver: continued } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls2),
        roleScope: async () => ({ kind: "resolved", agent, rules: askRules }),
        foreignCoverage: { channels: [mediating(["shell"], "fs-2")] },
      })
      const second = await collectParts(
        await continued.doStream(scopedCall(profile, [userMsg("keep reading")], agent, ["msg_sim_ask_cov"])),
      )
      expect(second.error).toBeUndefined()
      expect(second.parts.at(-1)?.type).toBe("finish")
      expect(calls2).not.toContain("session/new")
      expect(calls2.some((call) => call.startsWith("session/prompt:"))).toBe(true)
    })

    test(`${profile.id} (${profile.delegatedMode}): a fresh uncovered ask on continuation refuses as role-tightened without touching the binding`, async () => {
      const store = memoryStore()
      const calls: string[] = []
      let tightened = false
      const { driver } = makeBridgeDriver({
        store,
        profile,
        spawnEngine: (captured) => stubSpawn(captured, FOREIGN, profile.delegatedMode, calls),
        roleScope: async () =>
          tightened
            ? {
              kind: "resolved",
              agent,
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "read", resource: "*.env", effect: "ask" },
              ],
            }
            : {
              kind: "resolved",
              agent,
              rules: [{ action: "*", resource: "*", effect: "allow" }],
            },
      })

      const first = await collectParts(await driver.doStream(scopedCall(profile, [userMsg("bind me")], agent)))
      expect(first.error).toBeUndefined()
      expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}`])
      const boundRow = JSON.stringify(store.data.get(`bindings/${CHILD}`) ?? null)

      tightened = true
      const second = await collectParts(
        await driver.doStream(scopedCall(profile, [userMsg("keep working")], agent, ["msg_sim_ask_tighten"])),
      )
      expect(second.parts.at(-1)?.type).toBe("error")
      const message = second.error?.error instanceof Error ? second.error.error.message : String(second.error?.error)
      expect(message).toContain("tighten")
      expect(message).toContain("read")
      expect(calls).toEqual(["session/new", `session/prompt:${FOREIGN}`])
      expect(JSON.stringify(store.data.get(`bindings/${CHILD}`) ?? null)).toBe(boundRow)
    })
  }
})

// NBR-08 (REQ-NBR-03, REQ-HARN-27, REQ-NDEL-06, PROH-13, Decision 114 item 5):
// Client fs takeover (readTextFile / writeTextFile) and PermissionDomain.assert
// (ctx.permission.assert) host ask mediation over the real ACP wire.
describe("NBR-08: Client fs takeover and PermissionDomain.assert host ask mediation (REQ-NBR-03, PROH-13)", () => {
  interface WireLogFrame {
    readonly direction?: "in" | "out"
    readonly msg?: {
      readonly id?: number | string
      readonly method?: string
      readonly params?: Record<string, unknown>
      readonly result?: Record<string, unknown>
      readonly error?: { readonly code?: number; readonly message?: string }
      readonly event?: string
      readonly sessionId?: string
    }
  }

  const readWireFrames = (logPath: string): WireLogFrame[] => {
    if (!existsSync(logPath)) return []
    return readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as WireLogFrame)
  }

  const readInitCapabilities = (logPath: string) => {
    const init = readWireFrames(logPath).find((f) => f.direction === "in" && f.msg?.method === "initialize")
    return init?.msg?.params?.clientCapabilities as
      | {
          readonly fs?: { readonly readTextFile?: boolean; readonly writeTextFile?: boolean }
          readonly terminal?: boolean
          readonly session?: { readonly configOptions?: { readonly boolean?: Record<string, never> } }
          readonly plan?: Record<string, never>
          readonly _meta?: Readonly<Record<string, unknown>>
        }
      | undefined
  }

  const countWireMethod = (logPath: string, direction: "in" | "out", method: string): number =>
    readWireFrames(logPath).filter((f) => f.direction === direction && f.msg?.method === method).length

  const trustedQualificationForFakeBin = (
    profile: HarnessProfile,
    cwd: string,
    rules: readonly NativePermissionRule[],
    options: {
      readonly binPath?: string
      readonly authEpoch?: number
      readonly extraAuthEpochs?: readonly number[]
      readonly independentChannels?: readonly string[]
      readonly actions?: readonly (readonly ["read" | "edit" | "external_directory", "deny" | "ask"])[]
    } = {},
  ) => {
    const canonical = realPathOf(options.binPath ?? FAKE_BIN)
    const identity = readArtifactIdentity(canonical, [])
    const version = profile.id === "antigravity" ? "0.0.0-agy" : "0.0.0-fake"
    const argv = profile.launch.argv(canonical, canonical, process.platform)
    const actions = options.actions ?? [
      ["read", "ask"],
      ["read", "deny"],
      ["edit", "ask"],
      ["edit", "deny"],
      ["external_directory", "ask"],
      ["external_directory", "deny"],
    ]
    const epochs = [options.authEpoch ?? 0, ...(options.extraAuthEpochs ?? [])]
    const first = buildSyntheticTrustedQualification({
      harnessId: profile.id,
      dialectId: profile.dialect.id,
      version,
      executableSha256: identity.sha256,
      resolvedBin: canonical,
      argv,
      cwd,
      effectiveMode: profile.delegatedMode,
      rules,
      ...(options.independentChannels === undefined ? {} : { independentChannels: options.independentChannels }),
      actions,
      authEpoch: epochs[0] ?? 0,
    })
    if (epochs.length === 1) return first
    const allReceipts = epochs.flatMap((epoch) =>
      buildSyntheticTrustedQualification({
        harnessId: profile.id,
        dialectId: profile.dialect.id,
        version,
        executableSha256: identity.sha256,
        resolvedBin: canonical,
        argv,
        cwd,
        effectiveMode: profile.delegatedMode,
        rules,
        ...(options.independentChannels === undefined ? {} : { independentChannels: options.independentChannels }),
        actions,
        authEpoch: epoch,
      }).receipts,
    )
    return {
      ...first,
      verifier: createBundleQualificationVerifier(profile.id, allReceipts),
    }
  }

  const collectStream = async (result: Awaited<ReturnType<NativeDelegationDriver["doStream"]>>) => {
    const parts = await collect(result.stream)
    const error = parts.find((part): part is Extract<LanguageModelV3StreamPart, { type: "error" }> => part.type === "error")
    const text = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
    return { parts, error, text }
  }

  test("production devin and antigravity profiles without recorded fsTakeoverEvidence advertise fs:false terminal:false on unrestricted turns, refuse restricted read roles with zero ACP initialize or session traffic, and admit ask-scoped edit roles through the derived asking mode", async () => {
    for (const profile of [devinProfile, antigravityProfile] as const) {
      const dir = externalDir(`nbr08-prod-${profile.id}-`)
      const unrestrictedLog = join(dir, "unrestricted.ndjson")
      const restrictedLog = join(dir, "restricted.ndjson")
      const envUnrestricted = {
        ...process.env,
        FAKE_ACP_LOG: unrestrictedLog,
        FAKE_ACP_DIALECT: profile.id,
        FAKE_ACP_INITIAL_MODE: profile.delegatedMode,
      }
      const store1 = memoryStore()
      const driver1 = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(),
        profile,
        cwd: dir,
        storage: store1,
        spawnEngine: spawnProfileEngine(profile, FAKE_BIN, envUnrestricted),
        prepareEngine: prepareProfileEngine(profile, FAKE_BIN, envUnrestricted),
        assertPermission: async () => {},
        roleScope: async (): Promise<NativeRoleScope> => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
      })
      drivers.push(driver1)

      const unrestricted = await collectStream(
        await driver1.doStream(
          callOptions(
            profile,
            { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            [userMsg("unrestricted hello")],
            { role: { agent: "build", system: "", updates: [] } },
          ),
        ),
      )
      expect(unrestricted.error).toBeUndefined()
      expect(readInitCapabilities(unrestrictedLog)).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { configOptions: { boolean: {} } },
        plan: {},
        ...(profile.id === "devin" ? { _meta: { [DEVIN_WIRE.meta.subagentSupport]: true } } : {}),
      })

      const envRestricted = {
        ...process.env,
        FAKE_ACP_LOG: restrictedLog,
        FAKE_ACP_DIALECT: profile.id,
        FAKE_ACP_INITIAL_MODE: profile.delegatedMode,
      }
      const store2 = memoryStore()
      const driver2 = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(),
        profile,
        cwd: dir,
        storage: store2,
        spawnEngine: spawnProfileEngine(profile, FAKE_BIN, envRestricted),
        prepareEngine: prepareProfileEngine(profile, FAKE_BIN, envRestricted),
        assertPermission: async () => {},
        roleScope: async (): Promise<NativeRoleScope> => ({
          kind: "resolved",
          agent: "explore",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "read", resource: "*", effect: "ask" },
          ],
        }),
      })
      drivers.push(driver2)

      const restricted = await collectStream(
        await driver2.doStream(
          callOptions(
            profile,
            { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            [userMsg("restricted read attempt")],
            { role: { agent: "explore", system: "", updates: [] } },
          ),
        ),
      )
      expect(restricted.parts.at(-1)?.type).toBe("error")
      expect(String(restricted.error?.error)).toContain(
        profile.id === "devin" ? "devin-acp-lacks-edit-asking-mode" : "fs:false",
      )
      // Prepared launch decision ran before scope admission: zero ACP initialize,
      // session/new, session/load, session/set_mode or session/prompt frames.
      expect(readWireFrames(restrictedLog)).toEqual([])
      expect(store2.data.has(`bindings/${CHILD}`)).toBe(false)

      // REQ-NDEL-06 2026-11-12: `edit: ask` needs no fs channel — the derived
      // asking mode carries host-card mediation for foreign edit asks, so the
      // same fs:false profile admits the role and reaches session/prompt.
      const askingLog = join(dir, "asking.ndjson")
      const envAsking = {
        ...process.env,
        FAKE_ACP_LOG: askingLog,
        FAKE_ACP_DIALECT: profile.id,
        FAKE_ACP_INITIAL_MODE: profile.askingMode ?? profile.delegatedMode,
      }
      const store3 = memoryStore()
      const driver3 = createNativeDelegationDriver({
        sessionParentage: verifiedChildParentage(),
        profile,
        cwd: dir,
        storage: store3,
        spawnEngine: spawnProfileEngine(profile, FAKE_BIN, envAsking),
        prepareEngine: prepareProfileEngine(profile, FAKE_BIN, envAsking),
        assertPermission: async () => {},
        roleScope: async (): Promise<NativeRoleScope> => ({
          kind: "resolved",
          agent: "edit-scoped",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "ask" },
          ],
        }),
      })
      drivers.push(driver3)

      const admitted = await collectStream(
        await driver3.doStream(
          callOptions(
            profile,
            { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            [userMsg("ask-scoped edit attempt")],
            { role: { agent: "edit-scoped", system: "", updates: [] } },
          ),
        ),
      )
      if (profile.id === "devin") {
        expect(String(admitted.error?.error)).toContain("devin-acp-lacks-edit-asking-mode")
        expect(readWireFrames(askingLog)).toEqual([])
        expect(store3.data.has(`bindings/${CHILD}`)).toBe(false)
        continue
      }
      expect(admitted.error).toBeUndefined()
      expect(admitted.parts.at(-1)?.type).toBe("finish")
      expect(readInitCapabilities(askingLog)).toEqual({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { configOptions: { boolean: {} } },
        plan: {},
      })
      expect(countWireMethod(askingLog, "in", "session/new")).toBe(1)
      expect(countWireMethod(askingLog, "in", "session/prompt")).toBe(1)
      expect(store3.data.has(`bindings/${CHILD}`)).toBe(true)
    }
  })

  test("evidenced client-fs takeover advertises readTextFile:true/writeTextFile:true, admits ask/deny scoped roles for read/edit/external_directory, and mediates real disk I/O through PermissionDomain.assert (ctx.permission.assert) while refusing shell-restricted roles", async () => {
    const dir = realPathOf(externalDir("nbr08-evidenced-cwd-"))
    const ext = realPathOf(externalDir("nbr08-evidenced-ext-"))
    const log = join(dir, "wire.ndjson")
    const env = { ...process.env, FAKE_ACP_LOG: log, FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_INITIAL_MODE: "default" }

    const insideFile = join(dir, "notes.txt")
    writeFileSync(insideFile, "alpha\nbeta\ngamma\ndelta\n")
    const dotenvFile = join(dir, ".env")
    writeFileSync(dotenvFile, "NBR08_NEVER_LOADED_INTO_PROCESS_ENV=secret-value-123\n")
    const writtenInside = join(dir, "created.txt")
    const extFile = join(ext, "outside.txt")
    writeFileSync(extFile, "outside-content")
    const missingParentFile = join(dir, "no-such-dir", "nested.txt")

    const asserts: NativeFsAssertInput[] = []
    const store = memoryStore()
    const scopedFsRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "edit", resource: "*", effect: "ask" },
      { action: "external_directory", resource: "*", effect: "ask" },
    ]
    const trustedFs = trustedQualificationForFakeBin(antigravityProfile, dir, scopedFsRules, { independentChannels: ["asking-mode"] })

    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: dir,
      storage: store,
      spawnEngine: spawnProfileEngine(antigravityProfile, FAKE_BIN, env),
      prepareEngine: prepareProfileEngine(antigravityProfile, FAKE_BIN, env),
      qualificationVerifier: trustedFs.verifier,
      qualificationEnv: trustedFs.qualificationEnv,
      assertPermission: async (input: NativeFsAssertInput) => {
        asserts.push(input)
      },
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "scoped-fs-agent",
        rules: scopedFsRules,
      }),
    })
    drivers.push(driver)

    const promptSpec = {
      op: "read" as const,
      path: insideFile,
      line: 2,
      limit: 2,
      next: {
        op: "read" as const,
        path: dotenvFile,
        next: {
          op: "write" as const,
          path: writtenInside,
          content: "hello from mediated write\n",
          next: {
            op: "read" as const,
            path: extFile,
            next: {
              op: "write" as const,
              path: missingParentFile,
              content: "must fail without mkdir",
            },
          },
        },
      },
    }

    const res = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg(`ND-FS-OP:${JSON.stringify(promptSpec)}`)],
          { role: { agent: "scoped-fs-agent", system: "", updates: [] } },
        ),
      ),
    )

    expect(res.error).toBeUndefined()
    expect(readInitCapabilities(log)).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
      session: { configOptions: { boolean: {} } },
      plan: {},
    })
    expect(res.text).toContain("ND-FS-OK(read): beta\ngamma")
    expect(res.text).toContain("ND-FS-OK(read): NBR08_NEVER_LOADED_INTO_PROCESS_ENV=secret-value-123\n")
    expect(res.text).toContain("ND-FS-OK(write): written")
    expect(res.text).toContain("ND-FS-OK(read): outside-content")
    expect(res.text).toContain("ENOENT")
    expect(readFileSync(writtenInside, "utf8")).toBe("hello from mediated write\n")
    expect(existsSync(dirname(missingParentFile))).toBe(false)
    expect(process.env.NBR08_NEVER_LOADED_INTO_PROCESS_ENV).toBeUndefined()

    // Every ctx.permission.assert call uses the verified native child sessionID
    // (`ses_*`) and role agent, never the foreign ACP sessionId, and populates
    // the tool-source attribution (`source: { type: "tool", messageID, id }`).
    expect(asserts.every((a) => a.sessionID === CHILD && a.agent === "scoped-fs-agent")).toBe(true)
    expect(asserts.every((a) => a.source?.type === "tool" && a.source.messageID.length > 0 && a.source.id.length > 0)).toBe(true)
    expect(asserts.map((a) => [a.action, a.resources])).toEqual([
      ["read", ["notes.txt"]],
      ["read", [".env"]],
      ["edit", ["created.txt"]],
      ["external_directory", [`${realPathOf(ext).replaceAll("\\", "/")}/*`]],
      ["read", [realPathOf(extFile).replaceAll("\\", "/")]],
      ["edit", ["no-such-dir/nested.txt"]],
    ])

    // Negative control: a role that also restricts `shell` is still refused
    // before any foreign session creation or prompt even when client-fs is evidenced.
    const shellLog = join(dir, "shell-refused.ndjson")
    const shellRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "ask" },
    ]
    const trustedShell = trustedQualificationForFakeBin(antigravityProfile, dir, shellRules)
    const shellDriver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: dir,
      storage: memoryStore(),
      spawnEngine: spawnProfileEngine(antigravityProfile, FAKE_BIN, { ...env, FAKE_ACP_LOG: shellLog }),
      prepareEngine: prepareProfileEngine(antigravityProfile, FAKE_BIN, { ...env, FAKE_ACP_LOG: shellLog }),
      qualificationVerifier: trustedShell.verifier,
      qualificationEnv: trustedShell.qualificationEnv,
      assertPermission: async () => {},
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "shell-restricted",
        rules: shellRules,
      }),
    })
    drivers.push(shellDriver)
    const shellDenied = await collectStream(
      await shellDriver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg("shell restricted")],
          { role: { agent: "shell-restricted", system: "", updates: [] } },
        ),
      ),
    )
    expect(shellDenied.parts.at(-1)?.type).toBe("error")
    expect(String(shellDenied.error?.error)).toContain("shell")
    expect(readWireFrames(shellLog)).toEqual([])
  })

  test("symlink inside cwd pointing outside cwd asserts lexical read/edit first, then canonical external_directory and read/edit before touching target content (including B1 dangling symlink write)", async () => {
    const dir = externalDir("nbr08-symlink-cwd-")
    const ext = externalDir("nbr08-symlink-ext-")
    const log = join(dir, "wire.ndjson")
    const env = { ...process.env, FAKE_ACP_LOG: log, FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_INITIAL_MODE: "default" }

    const outsideSecret = join(ext, "secret.txt")
    writeFileSync(outsideSecret, "canonical-secret-payload")
    const symlinkInside = join(dir, "escape-link.txt")
    symlinkSync(outsideSecret, symlinkInside)
    const danglingOutsideTarget = join(ext, "dangling-outside-created.txt")
    const danglingSymlinkInside = join(dir, "dangling-escape-link.txt")
    symlinkSync(danglingOutsideTarget, danglingSymlinkInside)

    const asserts: NativeFsAssertInput[] = []
    let blockCanonicalExternal = true
    const symlinkRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*", effect: "ask" },
      { action: "edit", resource: "*", effect: "ask" },
      { action: "external_directory", resource: "*", effect: "ask" },
    ]
    const trustedSymlink = trustedQualificationForFakeBin(antigravityProfile, dir, symlinkRules, { independentChannels: ["asking-mode"] })
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: dir,
      storage: memoryStore(),
      spawnEngine: spawnProfileEngine(antigravityProfile, FAKE_BIN, env),
      prepareEngine: prepareProfileEngine(antigravityProfile, FAKE_BIN, env),
      qualificationVerifier: trustedSymlink.verifier,
      qualificationEnv: trustedSymlink.qualificationEnv,
      assertPermission: async (input: NativeFsAssertInput) => {
        asserts.push(input)
        if (blockCanonicalExternal && input.action === "external_directory") {
          const err = new Error("Blocked canonical symlink escape outside workspace") as Error & {
            _tag: string
            error: { _tag: string }
          }
          err._tag = "Tool.Error"
          err.error = { _tag: "Permission.BlockedError" }
          throw err
        }
      },
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "symlink-agent",
        rules: symlinkRules,
      }),
    })
    drivers.push(driver)

    // First attempt blocks on canonical external_directory; second operation in
    // a subsequent turn is allowed after flipping `blockCanonicalExternal = false`.
    const first = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg(`ND-FS-OP:${JSON.stringify({ op: "read", path: symlinkInside })}`)],
          { role: { agent: "symlink-agent", system: "", updates: [] } },
        ),
      ),
    )
    expect(first.error).toBeUndefined()
    expect(first.text).toContain("ND-FS-ERR(-32000): Blocked canonical symlink escape outside workspace")
    expect(first.text).not.toContain("canonical-secret-payload")
    expect(asserts.map((a) => [a.action, a.resources])).toEqual([
      ["read", ["escape-link.txt"]],
      ["external_directory", [`${realPathOf(ext).replaceAll("\\", "/")}/*`]],
    ])

    // B1 over the wire: dangling symlink write blocked at canonical external_directory
    // before any file is created outside workspace.
    asserts.length = 0
    const danglingBlocked = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg(`ND-FS-OP:${JSON.stringify({ op: "write", path: danglingSymlinkInside, content: "blocked-dangling-write" })}`)],
          { role: { agent: "symlink-agent", system: "", updates: [] }, ids: ["msg_symlink_dangling_blocked"] },
        ),
      ),
    )
    expect(danglingBlocked.error).toBeUndefined()
    expect(danglingBlocked.text).toContain("ND-FS-ERR(-32000): Blocked canonical symlink escape outside workspace")
    expect(existsSync(danglingOutsideTarget)).toBe(false)
    expect(asserts.map((a) => [a.action, a.resources])).toEqual([
      ["edit", ["dangling-escape-link.txt"]],
      ["external_directory", [`${realPathOf(ext).replaceAll("\\", "/")}/*`]],
    ])

    asserts.length = 0
    blockCanonicalExternal = false
    const second = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [
            userMsg(
              `ND-FS-OP:${JSON.stringify({
                op: "read",
                path: symlinkInside,
                next: { op: "write", path: danglingSymlinkInside, content: "approved-dangling-write" },
              })}`,
            ),
          ],
          { role: { agent: "symlink-agent", system: "", updates: [] }, ids: ["msg_symlink_turn_2"] },
        ),
      ),
    )
    expect(second.error).toBeUndefined()
    expect(second.text).toContain("ND-FS-OK(read): canonical-secret-payload")
    expect(second.text).toContain("ND-FS-OK(write): written")
    expect(readFileSync(danglingOutsideTarget, "utf8")).toBe("approved-dangling-write")
    expect(asserts.map((a) => [a.action, a.resources])).toEqual([
      ["read", ["escape-link.txt"]],
      ["external_directory", [`${realPathOf(ext).replaceAll("\\", "/")}/*`]],
      ["read", [realPathOf(outsideSecret).replaceAll("\\", "/")]],
      ["edit", ["dangling-escape-link.txt"]],
      ["external_directory", [`${realPathOf(ext).replaceAll("\\", "/")}/*`]],
      ["edit", [join(realPathOf(ext), "dangling-outside-created.txt").replaceAll("\\", "/")]],
    ])
  })

  test("Tool.Error (Permission.BlockedError / Permission.CorrectedError) and plain Permission.DeclinedError both reject only that single fs/* call without aborting the turn", async () => {
    const dir = externalDir("nbr08-errors-cwd-")
    const log = join(dir, "wire.ndjson")
    const env = { ...process.env, FAKE_ACP_LOG: log, FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_INITIAL_MODE: "default" }

    const forbiddenFile = join(dir, "forbidden.txt")
    const allowedFile = join(dir, "allowed.txt")
    const declineFile = join(dir, "decline-me.txt")
    writeFileSync(allowedFile, "allowed-after-feedback")

    const feedbackRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
    ]
    const trustedFeedback = trustedQualificationForFakeBin(antigravityProfile, dir, feedbackRules, { independentChannels: ["asking-mode"] })
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: dir,
      storage: memoryStore(),
      spawnEngine: spawnProfileEngine(antigravityProfile, FAKE_BIN, env),
      prepareEngine: prepareProfileEngine(antigravityProfile, FAKE_BIN, env),
      qualificationVerifier: trustedFeedback.verifier,
      qualificationEnv: trustedFeedback.qualificationEnv,
      assertPermission: async (input: NativeFsAssertInput) => {
        if (input.resources[0] === "forbidden.txt") {
          const err = new Error("User feedback: do not write forbidden.txt, read allowed.txt instead") as Error & {
            _tag: string
            error: { _tag: string }
          }
          err._tag = "Tool.Error"
          err.error = { _tag: "Permission.CorrectedError" }
          throw err
        }
        if (input.resources[0] === "decline-me.txt") {
          const err = new Error("Permission declined by user") as Error & { _tag: string }
          err._tag = "Permission.DeclinedError"
          throw err
        }
      },
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "feedback-agent",
        rules: feedbackRules,
      }),
    })
    drivers.push(driver)

    // Turn 1: CorrectedError returns verbatim feedback to the foreign agent AND
    // the foreign turn continues to execute `next` (`read allowed.txt`) with zero session/cancel.
    const turn1Spec = {
      op: "write" as const,
      path: forbiddenFile,
      content: "never-written",
      next: {
        op: "read" as const,
        path: allowedFile,
      },
    }
    const turn1 = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg(`ND-FS-OP:${JSON.stringify(turn1Spec)}`)],
          { role: { agent: "feedback-agent", system: "", updates: [] } },
        ),
      ),
    )
    expect(turn1.error).toBeUndefined()
    expect(turn1.text).toContain("ND-FS-ERR(-32000): User feedback: do not write forbidden.txt, read allowed.txt instead")
    expect(turn1.text).toContain("ND-FS-OK(read): allowed-after-feedback")
    expect(existsSync(forbiddenFile)).toBe(false)
    expect(countWireMethod(log, "in", "session/cancel")).toBe(0)

    // Turn 2: plain Permission.DeclinedError rejects ONLY that single fs/* call
    // with zero session/cancel and never touches disk, letting `next` succeed.
    const turn2Spec = {
      op: "write" as const,
      path: declineFile,
      content: "never-written",
      next: {
        op: "read" as const,
        path: allowedFile,
      },
    }
    const turn2 = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg(`ND-FS-OP:${JSON.stringify(turn2Spec)}`)],
          { role: { agent: "feedback-agent", system: "", updates: [] }, ids: ["msg_decline_turn_2"] },
        ),
      ),
    )
    expect(turn2.error).toBeUndefined()
    expect(existsSync(declineFile)).toBe(false)
    expect(countWireMethod(log, "in", "session/cancel")).toBe(0)
    expect(turn2.text).toContain("ND-FS-ERR(-32000): Permission declined by user")
    expect(turn2.text).toContain("ND-FS-OK(read): allowed-after-feedback")
  })

  test("turn ownership: pre-turn fs/* during session/new or session/load, unknown/sibling sessionId, and cancelled+rebound turns are refused with zero disk I/O", async () => {
    const dir = externalDir("nbr08-ownership-cwd-")
    const log = join(dir, "wire.ndjson")
    const targetFile = join(dir, "target.txt")
    const raceWriteFile = join(dir, "race-write.txt")
    writeFileSync(targetFile, "secret-target")

    const env = {
      ...process.env,
      FAKE_ACP_LOG: log,
      FAKE_ACP_DIALECT: "devin",
      FAKE_ACP_FS_ON_NEW: targetFile,
    }

    const asserts: NativeFsAssertInput[] = []
    let holdGate: (() => Promise<void>) | undefined
    const ownerRules: readonly NativePermissionRule[] = [{ action: "*", resource: "*", effect: "allow" }]
    const trustedOwner = trustedQualificationForFakeBin(devinProfile, dir, ownerRules)
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: devinProfile,
      cwd: dir,
      storage: memoryStore(),
      spawnEngine: spawnProfileEngine(devinProfile, FAKE_BIN, env),
      prepareEngine: prepareProfileEngine(devinProfile, FAKE_BIN, env),
      qualificationVerifier: trustedOwner.verifier,
      qualificationEnv: trustedOwner.qualificationEnv,
      assertPermission: async (input: NativeFsAssertInput) => {
        asserts.push(input)
        if (holdGate !== undefined) await holdGate()
      },
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "owner-agent",
        rules: ownerRules,
      }),
    })
    drivers.push(driver)

    // 1. Pre-turn `FAKE_ACP_FS_ON_NEW` fires during `session/new` before the turn is armed,
    // and the prompt itself sends an unknown foreign sessionId `foreign-spoofed-id`.
    // Both must be refused with -32000 and zero `ctx.permission.assert` calls!
    const spoofed = await collectStream(
      await driver.doStream(
        callOptions(
          devinProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg(`ND-FS-OP:${JSON.stringify({ op: "read", path: targetFile, sessionId: "foreign-spoofed-id" })}`)],
          { role: { agent: "owner-agent", system: "", updates: [] } },
        ),
      ),
    )
    expect(spoofed.error).toBeUndefined()
    expect(spoofed.text).toContain("ND-FS-ERR(-32000):")
    expect(spoofed.text).not.toContain("secret-target")
    expect(asserts).toEqual([])
    const onNewEvent = readWireFrames(log).find((f) => f.msg?.event === "fs-on-new")
    expect(onNewEvent?.msg?.error?.code).toBe(-32000)

    // 2. Mid-assert cancellation + rebind race:
    // Start Turn 2 with a held write to `race-write.txt`, cancel the stream while
    // `ctx.permission.assert` is pending, start Turn 3 on the SAME child/foreignSessionID,
    // then release Turn 2's held assert -> zero write to `race-write.txt` and Turn 3 completes!
    let releaseHeldAssert!: () => void
    let assertEntered = false
    holdGate = () => {
      assertEntered = true
      return new Promise<void>((resolve) => {
        releaseHeldAssert = resolve
      })
    }

    const raceStream = (
      await driver.doStream(
        callOptions(
          devinProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg(`ND-FS-OP:${JSON.stringify({ op: "write", path: raceWriteFile, content: "stale-turn-write" })}`)],
          { role: { agent: "owner-agent", system: "", updates: [] }, ids: ["msg_race_turn_2"] },
        ),
      )
    ).stream
    const reader = raceStream.getReader()
    await waitFor(() => assertEntered, "held assertPermission entry")
    await reader.cancel()

    holdGate = undefined
    const turn3Promise = driver
      .doStream(
        callOptions(
          devinProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg(`ND-FS-OP:${JSON.stringify({ op: "read", path: targetFile })}`)],
          { role: { agent: "owner-agent", system: "", updates: [] }, ids: ["msg_race_turn_3"] },
        ),
      )
      .then(collectStream)

    // Release Turn 2's stale approval while Turn 3 is running on the same foreignSessionID.
    releaseHeldAssert()
    const turn3 = await turn3Promise
    expect(turn3.error).toBeUndefined()
    expect(turn3.text).toContain("ND-FS-OK(read): secret-target")
    expect(existsSync(raceWriteFile)).toBe(false)
  })

  test("live engine reuse derives coverage from engine.acpBinaryProvenance + engine.clientCapabilities until authEpoch recycle replaces the engine, and M1 coalesced spawn onto a narrower engine refuses before session/new", async () => {
    const dir = externalDir("nbr08-live-reuse-")
    const log = join(dir, "wire.ndjson")
    const env = { ...process.env, FAKE_ACP_LOG: log, FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_INITIAL_MODE: "default" }
    const store = memoryStore()

    // Copy FAKE_BIN to two distinct paths: `unevidencedBin` and `evidencedBin`.
    const unevidencedBin = join(dir, "fake-devin-unevidenced")
    const evidencedBin = join(dir, "fake-devin-evidenced")
    copyFileSync(FAKE_BIN, unevidencedBin)
    chmodSync(unevidencedBin, 0o755)
    copyFileSync(FAKE_BIN, evidencedBin)
    chmodSync(evidencedBin, 0o755)

    let activeBin = unevidencedBin
    let currentRole: NativeRoleScope = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }

    const scopedReadRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "*", effect: "ask" },
    ]
    const trustedEvidenced = trustedQualificationForFakeBin(antigravityProfile, dir, scopedReadRules, {
      binPath: evidencedBin,
      authEpoch: 0,
      extraAuthEpochs: [2],
    })
    const driver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: dir,
      storage: store,
      spawnEngine: spawnProfileEngine(antigravityProfile, () => ({ optionBin: activeBin }), env),
      prepareEngine: prepareProfileEngine(antigravityProfile, () => ({ optionBin: activeBin }), env),
      // Trusted receipt matches ONLY `evidencedBin`, NOT `unevidencedBin`.
      qualificationVerifier: trustedEvidenced.verifier,
      qualificationEnv: trustedEvidenced.qualificationEnv,
      assertPermission: async () => {},
      roleScope: async (): Promise<NativeRoleScope> => currentRole,
    })
    drivers.push(driver)

    // 1. Spawn the engine on `unevidencedBin` with an unrestricted role:
    // initialize advertises `fs: { readTextFile: false, writeTextFile: false }`.
    const first = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg("start unevidenced engine")],
          { role: { agent: "build", system: "", updates: [] } },
        ),
      ),
    )
    expect(first.error).toBeUndefined()
    expect(readInitCapabilities(log)).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { configOptions: { boolean: {} } },
      plan: {},
    })

    // 2. Retarget `activeBin = evidencedBin` while the unevidenced engine is STILL ALIVE,
    // and attempt a scoped role (`read: ask`) on a second child:
    // Because live engine reuse inspects `engine.acpBinaryProvenance` + `engine.clientCapabilities`
    // (NOT fresh `activeBin`), the driver sees `fs: false` on the running engine and refuses!
    activeBin = evidencedBin
    currentRole = {
      kind: "resolved",
      agent: "scoped-read",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "*", effect: "ask" },
      ],
    }
    const child2 = "ses_child0000000000000000202"
    const refusedOnLive = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": child2, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg("attempt scoped read on unevidenced live engine")],
          { role: { agent: "scoped-read", system: "", updates: [] } },
        ),
      ),
    )
    expect(refusedOnLive.parts.at(-1)?.type).toBe("error")
    expect(String(refusedOnLive.error?.error)).toContain("scoped-read")
    expect(countWireMethod(log, "in", "initialize")).toBe(1)

    // 3. Advance authEpoch (`observeAuthEpoch(2)`), marking the idle engine for recycle.
    // Now `child2` prepares a fresh launch against `evidencedBin`, advertises `fs: true`, and admits!
    await driver.observeAuthEpoch?.(2)
    const admittedAfterRecycle = await collectStream(
      await driver.doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": child2, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg("scoped read after engine recycle")],
          { role: { agent: "scoped-read", system: "", updates: [] } },
        ),
      ),
    )
    expect(admittedAfterRecycle.error).toBeUndefined()
    expect(countWireMethod(log, "in", "initialize")).toBe(2)
    const inits = readWireFrames(log).filter((f) => f.direction === "in" && f.msg?.method === "initialize")
    expect(inits[1]?.msg?.params?.clientCapabilities).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
      session: { configOptions: { boolean: {} } },
      plan: {},
    })

    // 4. M1: Concurrent admission coalescing onto a narrower spawned engine:
    // Child A (unrestricted, launched on `unevidencedBin`) starts spawning `engineStarting` (held).
    // While Child A's spawn is in flight (`engine === undefined`), Child B (`scoped-read`, prepared
    // against `evidencedBin`) passes pre-spawn `decideScopeAdmission`, then coalesces onto Child A's
    // `engineStarting` inside `ensureEngine`. When Child A's unevidenced engine resolves (`fs: false`),
    // Child B MUST re-verify the actual serving engine's coverage and refuse BEFORE `session/new`!
    const coalesceLog = join(dir, "coalesce.ndjson")
    const coalesceEnv = { ...process.env, FAKE_ACP_LOG: coalesceLog, FAKE_ACP_DIALECT: "antigravity", FAKE_ACP_INITIAL_MODE: "default" }
    const realPrepare = prepareProfileEngine(antigravityProfile, () => ({ optionBin: activeBin }), coalesceEnv)
    let holdFirstSpawn = true
    let releaseFirstSpawn!: () => void
    let firstSpawnEntered = false
    const coalescedDriver = createNativeDelegationDriver({
      sessionParentage: verifiedChildParentage(),
      profile: antigravityProfile,
      cwd: dir,
      storage: memoryStore(),
      spawnEngine: spawnProfileEngine(antigravityProfile, () => ({ optionBin: activeBin }), coalesceEnv),
      prepareEngine: (input) => {
        const prepared = realPrepare(input)
        if (!holdFirstSpawn) return prepared
        holdFirstSpawn = false
        return {
          ...prepared,
          spawn: async () => {
            firstSpawnEntered = true
            await new Promise<void>((resolve) => {
              releaseFirstSpawn = resolve
            })
            return prepared.spawn()
          },
        }
      },
      qualificationVerifier: trustedEvidenced.verifier,
      qualificationEnv: trustedEvidenced.qualificationEnv,
      assertPermission: async () => {},
      roleScope: async ({ agentID }): Promise<NativeRoleScope> =>
        agentID === "build"
          ? {
              kind: "resolved",
              agent: "build",
              rules: [{ action: "*", resource: "*", effect: "allow" }],
            }
          : {
              kind: "resolved",
              agent: "scoped-read",
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "read", resource: "*", effect: "ask" },
              ],
            },
    })
    drivers.push(coalescedDriver)

    activeBin = unevidencedBin
    const childA = "ses_child0000000000000000301"
    const childB = "ses_child0000000000000000302"
    const streamAPromise = coalescedDriver
      .doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": childA, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg("child A unrestricted")],
          { role: { agent: "build", system: "", updates: [] } },
        ),
      )
      .then(collectStream)

    await waitFor(() => firstSpawnEntered, "Child A entered held spawn")

    // Switch `activeBin` to `evidencedBin` while Child A's spawn is still in flight (`engine === undefined`).
    activeBin = evidencedBin
    const streamBPromise = coalescedDriver
      .doStream(
        callOptions(
          antigravityProfile,
          { "x-opencode-session-id": childB, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
          [userMsg("child B scoped-read coalesced onto Child A engine")],
          { role: { agent: "scoped-read", system: "", updates: [] } },
        ),
      )
      .then(collectStream)

    // Let Child B reach `await ensureEngine(...)` (waiting on `engineStarting`), then release Child A's spawn.
    await new Promise((resolve) => setTimeout(resolve, 25))
    releaseFirstSpawn()

    const [resA, resB] = await Promise.all([streamAPromise, streamBPromise])
    expect(resA.error).toBeUndefined()
    expect(resB.parts.at(-1)?.type).toBe("error")
    expect(String(resB.error?.error)).toContain("scoped-read")
    expect(String(resB.error?.error)).toContain("read")
    // The coalesced serving-engine refusal is thrown before session/new;
    // the user still reads the same reason in the turn.
    expect(resB.text).toContain("scoped-read")
    expect(resB.text).toContain("read")
    // Only Child A's `session/new` and `session/prompt` ran on the wire; Child B refused before `session/new`!
    expect(countWireMethod(coalesceLog, "in", "session/new")).toBe(1)
    expect(countWireMethod(coalesceLog, "in", "session/prompt")).toBe(1)
  })
})



// MH-45 (REQ-HARN-29): permission mediation fails named, never silently —
// an unreachable, absent or failing host permission endpoint settles ONE
// journaled outcome carrying a stable machine-readable reason plus the
// delegate-visible message naming Harness + toolCall + reason; the wire
// verdict stays a deny-equivalent `cancelled`. Every foreign ask is decided
// by the acting agent's + session's own host permission rules with the
// owner's MVP floor beneath them; no plugin option is an authorizer.
describe("MH-45: the host ruleset decides every foreign ask (REQ-HARN-29)", () => {
  const outcomeRows = (journal: Record<string, unknown>[]) => journal.filter((e) => e.event === "outcome")

  test("a thrown host ask settles ONE named outcome — reason permission-unavailable, message names Harness + toolCall + reason — wire answers the named outage error and the denied tool never executes", async () => {
    const bridge = stubBridge(() => { throw new Error("native permission create failed: host endpoint unavailable") })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-nd-unavailable"))
    expect(outcome).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
    // Exactly one mediation attempt, no allow path taken — the wire answer
    // is a named outage error so the gated tool call cannot run.
    expect(bridge.calls).toHaveLength(1)
    expect(outcomeRows(journal)).toHaveLength(1)
    expect(outcomeRows(journal)[0]).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
    const message = String(outcomeRows(journal)[0]?.message)
    expect(message).toContain("devin")
    expect(message).toContain("call-nd-unavailable")
    expect(message).toContain("permission-unavailable")

    // A redelivery of the same gated action replays the same named verdict —
    // never a second card attempt, never a bare user-cancel lookalike.
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd-unavailable"))).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
    expect(bridge.calls).toHaveLength(1)
    expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
  })

  test("an absent bridge under ask policy yields the same named outcome instead of a silent cancel", async () => {
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-nd-nobridge"))
    expect(outcome).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
    expect(outcomeRows(journal)).toHaveLength(1)
    expect(outcomeRows(journal)[0]).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
    const message = String(outcomeRows(journal)[0]?.message)
    expect(message).toContain("devin")
    expect(message).toContain("call-nd-nobridge")
    expect(message).toContain("permission-unavailable")
  })

  test("a permission-unavailable refusal names which leg failed — HTTP status, unresolved endpoint, or transport", async () => {
    const cases: ReadonlyArray<readonly [Error, string]> = [
      [new ConsentPostStatusError(404, "native permission create failed: HTTP 404 Session not found"), "HTTP 404"],
      [new ConsentEndpointUnresolvedError("native permission create failed: host endpoint unavailable"), "no live host service endpoint resolved"],
      [new Error("fetch failed"), "transport failed"],
    ]
    let callNo = 0
    for (const [thrown, hint] of cases) {
      const bridge = stubBridge(() => { throw thrown })
      const journal: Record<string, unknown>[] = []
      const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
      await bindChild(driver)
      callNo++
      const outcome = await ask(captured.events, foreignAsk(FOREIGN, `call-nd-unavail-${callNo}`))
      expect(outcome, hint).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
      const row = outcomeRows(journal).at(-1)
      expect(row, hint).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
      expect(String(row?.message), hint).toContain(hint)
      await driver.close().catch(() => {})
    }
  })

  // MH-45 permission centralization: the acting agent's + session's own host
  // rules decide every foreign ask — never a plugin option. The floor beneath
  // them is the owner's MVP: full file CRUD inside this project's subtree and
  // reads anywhere, so an agent never stalls on its own workspace, while the
  // host ruleset still owns everything else (and every named narrowing).

  // Deviation 3 regression: a host with only the default agent row must bind
  // a delegate exactly like an allow-all host. This is the `Agent.Info.default`
  // shape from OpenCode v2.1.4 (packages/schema/src/agent.ts): the later
  // `*.env` asks are a NARROW exception over an allow-all row, not an
  // uncovered read class. Before the admission floor fix this bind threw
  // `scoped-role-uncovered` naming `read`.
  const DEFAULT_AGENT_ROW: readonly NativePermissionRule[] = [
    { action: "*", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
  ]
  test("devin: a default-config agent row binds a delegate exactly like an allow-all host", async () => {
    const bridge = stubBridge(() => ({ kind: "decided", id: "per_unused", effect: "allow" }))
    const { driver } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      roleScope: async () => ({ kind: "resolved", agent: devinProfile.internalAgent, rules: mergeEffectivePermissionRules(DEFAULT_AGENT_ROW) }),
    })
    await bindChild(driver)
    expect(bridge.calls).toHaveLength(0)
  })

  for (const profile of [devinProfile, antigravityProfile] as const) {
    const allowAllScope: NativeRoleScope = {
      kind: "resolved",
      agent: profile.internalAgent,
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    test(`${profile.id}: a host *:* allow answers the ask without a card — the harness behaves like a native allow-all provider`, async () => {
      const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
      const bridge = hostPipelineBridge({ mediator, rules: allowAllScope.rules })
      const journal: Record<string, unknown>[] = []
      const { driver, captured } = makeBridgeDriver({
        store: memoryStore(),
        bridge,
        profile,
        journal: (e) => journal.push(e),
      })
      await bindChild(driver, profile)

      expect(await ask(captured.events, foreignAsk(FOREIGN, "call-allow-all", { kind: "execute", rawInput: { command: "make test" } })))
        .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
      // The broker POSTs the gate through the host pipeline; the configured
      // allow decides it before the card — one create, zero cards.
      expect(bridge.calls).toHaveLength(1)
      expect(journal.filter((e) => e.event === "create" && e.kind === "asked")).toHaveLength(0)
      expect(journal.find((e) => e.event === "allow")).toMatchObject({ event: "allow", reason: "host-rule-allow", toolCall: "call-allow-all" })
      expect(mediator.size()).toBe(0)
    })

    test(`${profile.id}: a host *:* deny refuses by name before any card — the message names action and resource`, async () => {
      const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
      const bridge = hostPipelineBridge({ mediator, rules: [{ action: "*", resource: "*", effect: "deny" }] })
      const journal: Record<string, unknown>[] = []
      const { driver, captured } = makeBridgeDriver({
        store: memoryStore(),
        bridge,
        profile,
        journal: (e) => journal.push(e),
      })
      await bindChild(driver, profile)

      const outcome = await ask(captured.events, foreignAsk(FOREIGN, "call-deny-all", { kind: "edit", rawInput: { path: "src/acp.ts" } }))
      expect(outcome).toEqual({ outcome: "selected", optionId: "perm-reject" })
      // The configured deny decides at the host — one create, no card.
      expect(bridge.calls).toHaveLength(1)
      expect(journal.filter((e) => e.event === "create" && e.kind === "asked")).toHaveLength(0)
      expect(outcomeRows(journal)).toHaveLength(1)
      expect(outcomeRows(journal)[0]).toMatchObject({ outcome: "selected", optionId: "perm-reject", reason: "host-deny" })
      const message = String(outcomeRows(journal)[0]?.message)
      expect(message).toContain(profile.id)
      expect(message).toContain("call-deny-all")
      expect(message).toContain('"edit"')
      expect(message).toContain("src/acp.ts")

      // A redelivery replays the settled refusal — never a second decision.
      expect(await ask(captured.events, foreignAsk(FOREIGN, "call-deny-all", { kind: "edit", rawInput: { path: "src/acp.ts" } })))
        .toEqual({ outcome: "selected", optionId: "perm-reject" })
      expect(bridge.calls).toHaveLength(1)
      expect(journal.filter((e) => e.event === "replayed")).toHaveLength(1)
    })
  }

  test("project-subtree file CRUD and reads are auto-allowed without a card — the floor hook answers where the host says nothing", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const inside = join(process.cwd(), "src/deep/new-file.ts")
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-floor-edit", { kind: "edit", rawInput: { path: "src/deep/new-file.ts" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(journal.find((e) => e.event === "allow" && e.toolCall === "call-floor-edit"))
      .toMatchObject({ event: "allow", reason: "project-subtree" })

    // An absolute in-subtree operand is the same floor, not a boundary card.
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-floor-abs", { kind: "edit", rawInput: { path: inside } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // Reads are allowed globally so an agent never stalls.
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-floor-read", { kind: "read", rawInput: { path: "package.json" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(journal.find((e) => e.event === "allow" && e.toolCall === "call-floor-read"))
      .toMatchObject({ event: "allow", reason: "global-read" })

    // Each ask still POSTs through the host — the floor hook answers inside
    // the pipeline, so the verdict is `decided` and no card ever exists.
    expect(bridge.calls).toHaveLength(3)
    expect(journal.filter((e) => e.event === "create" && e.kind === "asked")).toHaveLength(0)
    expect(mediator.size()).toBe(0)
  })

  test("an out-of-subtree edit is not floor work — it still asks the host", async () => {
    const outside = externalDir("nd-floor-outside-")
    const request = foreignAsk(FOREIGN, "call-floor-outside", { kind: "edit", rawInput: { path: join(outside, "leaf.txt") } })
    const bridge = stubBridge(() => ({ kind: "decided", id: "per_decided", effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    expect(await ask(captured.events, request)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls.map((call) => call.action)).toEqual(["external_directory", "edit"])
  })

  test("sensitive anchors are never authorized by the floor — .env and .git ask interactively with save suppressed on both read and edit", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    for (const [toolCall, kind, path] of [
      ["call-anchor-env", "read", ".env"],
      ["call-anchor-nested-env", "read", "config/.env.local"],
      ["call-anchor-git", "edit", ".git/config"],
    ] as const) {
      const pending = ask(captured.events, foreignAsk(FOREIGN, toolCall, { kind, rawInput: { path } }))
      await waitFor(() => bridge.calls.some((c) => c.metadata["devin.toolCallId"] === toolCall), `ask card for ${toolCall}`)
      const card = bridge.calls.find((c) => c.metadata["devin.toolCallId"] === toolCall)
      expect(card?.save).toBeUndefined()
      driver.hostPermissionReply({ requestID: card!.id, reply: "reject" })
      expect(await pending).toEqual({ outcome: "selected", optionId: "perm-reject" })
    }
    // Protected anchors stay interactive (ask-first) with save suppressed.
    expect(bridge.calls).toHaveLength(3)
    expect(journal.filter((e) => e.event === "create" && e.kind === "asked")).toHaveLength(3)
    expect(mediator.size()).toBe(0)
  })

  test("a host rule that names a protected anchor is the user's own decision and wins over the anchor deny", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const allowEnvRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "read", resource: "**/.env", effect: "allow" },
    ]
    const bridge = hostPipelineBridge({ mediator, rules: allowEnvRules })
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: allowEnvRules }),
    })
    await bindChild(driver)

    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-anchor-allowed", { kind: "read", rawInput: { path: "config/.env" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    // The configured allow decides at the host — the hook never overrides it.
    expect(bridge.calls).toHaveLength(1)
  })

  test("a per-agent narrowing row wins over the floor only for the resources it names", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator, rules: [{ action: "edit", resource: "secret/**", effect: "deny" }] })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-narrow-denied", { kind: "edit", rawInput: { path: "secret/key.pem" } })))
      .toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "selected", optionId: "perm-reject", reason: "host-deny" })

    // The same ruleset is silent about src/**, so the floor answers there.
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-narrow-floored", { kind: "edit", rawInput: { path: "src/acp.ts" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(2)
  })

  test("an explicit host ask row is never upgraded by the floor — the driver stages the live ruleset", async () => {
    // The host pipeline itself carries no rule: its residual `ask` can only
    // stay an ask because the staged token carries the driver's fresh
    // role read, not a hardcoded empty set.
    const editAskRules: readonly NativePermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
    ]
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      profile: claudeAcpProfile,
      bridge,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: editAskRules }),
      spawnEngine: (spawnCaptured) => async (input) => {
        spawnCaptured.events = input.events
        let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
        return {
          alive: true,
          newSession: async () => ({
            sessionId: FOREIGN,
            modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
          }),
          prompt: () => new Promise((resolve) => { releasePrompt = resolve }),
          cancel: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        }
      },
    })
    const liveStream = await driver.doStream(
      callOptions(
        claudeAcpProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("bind me")],
      ),
    )
    void collect(liveStream.stream).catch(() => {})
    await waitFor(() => captured.events !== undefined, "events bound")
    await Bun.sleep(10)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-ask-row", { kind: "edit", rawInput: { path: "docs/guide.md" } }))
    await waitFor(() => bridge.calls.length === 1, "the explicit-ask card")
    expect(bridge.calls.map((call) => [call.action, call.resources])).toEqual([["edit", ["docs/guide.md"]]])
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "reject" })
    expect(await pending).toEqual({ outcome: "selected", optionId: "perm-reject" })
  })

  test("a decided host allow names the host rule that won, not the project subtree floor", async () => {
    const allowRule: NativePermissionRule = { action: "edit", resource: "*", effect: "allow" }
    const allowAll: NativePermissionRule = { action: "*", resource: "*", effect: "allow" }
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator, rules: [allowAll, allowRule] })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      journal: (e) => journal.push(e),
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: [allowAll, allowRule] }),
    })
    await bindChild(driver)

    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-host-allow", { kind: "edit", rawInput: { path: "src/acp.ts" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(journal.find((e) => e.event === "allow" && e.toolCall === "call-host-allow"))
      .toMatchObject({ event: "allow", reason: "host-rule-allow" })
  })

  test("an unknown vendor kind falls through to the host card — never a synthesized allow", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-unknown-kind", { kind: "devin-publish", rawInput: { path: "src/acp.ts" } }))
    await waitFor(() => bridge.calls.length === 1, "the unknown-kind card")
    expect(bridge.calls[0]?.action).toBe("devin-devin-publish")
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "once" })
    expect(await pending).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(journal.filter((e) => e.event === "allow")).toHaveLength(0)
  })

  test("a vendor option set without allow_once is refused rather than persisting allow_always", async () => {
    const alwaysOnly = [{ optionId: "perm-always", name: "Always", kind: "allow_always" }]
    const rejectOnly = [{ optionId: "perm-reject", name: "Reject", kind: "reject_once" }]
    for (const options of [alwaysOnly, rejectOnly]) {
      const journal: Record<string, unknown>[] = []
      const bridge = stubBridge(() => ({ kind: "decided", id: "per_decided", effect: "allow" }))
      const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
      await bindChild(driver)
      const request = foreignAsk(FOREIGN, `call-narrow-${options[0]?.kind}`, { kind: "write", rawInput: { path: "src/narrow-option.ts" } }, options)
      expect(await ask(captured.events, request)).toEqual({ outcome: "error", reason: "no-allow-once-option", message: expect.any(String) })
      // The vendor's array reached the verdict byte-identical — no allow-kind
      // option was synthesized and no saved-rule field exists.
      expect(request.options).toEqual(options)
      expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "no-allow-once-option" })
      expect(JSON.stringify(journal)).not.toContain('"save"')
    }
  })

  test("a failing work-events handshake settles a named channel outcome; an aborted handshake settles the lifecycle cancel", async () => {
    const pendingPrompt = () => {
      let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
      const state = { promptCalls: 0 }
      const spawnEngine = (captured: { events?: AcpEvents }): SpawnEngine => async (input) => {
        captured.events = input.events
        return {
          alive: true,
          newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
          loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
          prompt: () => { state.promptCalls++; return new Promise((resolve) => { releasePrompt = resolve }) },
          cancel: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { },
        }
      }
      return { state, spawnEngine, release: () => releasePrompt?.({ stopReason: "end_turn", text: "", thoughts: "" }) }
    }

    // A genuine handshake failure — no card channel exists — names the
    // outage and never reaches the endpoint.
    const held = pendingPrompt()
    const bridge = stubBridge(() => { throw new Error("must never be reached — handshake fails first") })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      ensureWorkEvents: async () => { throw new Error("work channel unavailable") },
      journal: (e) => journal.push(e),
      spawnEngine: held.spawnEngine,
    })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd-we-fail"))).toEqual({ outcome: "error", reason: "permission-channel-unavailable", message: expect.any(String) })
    expect(bridge.calls).toHaveLength(0)
    expect(journal.map((e) => e.event)).toContain("error")
    expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "permission-channel-unavailable" })

    // The same catch discriminates a turn abort: the verdict is the
    // plain lifecycle refuse — never a fabricated endpoint outage.
    const aHeld = pendingPrompt()
    const aBridge = stubBridge(() => { throw new Error("must never be reached — handshake aborts first") })
    const aJournal: Record<string, unknown>[] = []
    const { driver: aDriver, captured: aCaptured } = makeBridgeDriver({
      store: memoryStore(),
      bridge: aBridge,
      ensureWorkEvents: () => new Promise<void>(() => { }),
      journal: (e) => aJournal.push(e),
      spawnEngine: aHeld.spawnEngine,
    })
    const abortController = new AbortController()
    const aStream = await aDriver.doStream({
      ...callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
      abortSignal: abortController.signal,
    })
    await waitFor(() => aHeld.state.promptCalls === 1, "second prompt in flight")
    const aPending = ask(aCaptured.events, foreignAsk(FOREIGN, "call-nd-we-abort"))
    await Bun.sleep(20)
    abortController.abort(new Error("caller timeout"))
    expect(await aPending).toEqual({ outcome: "cancelled" })
    const aOutcome = outcomeRows(aJournal).at(-1)
    expect(aOutcome).toMatchObject({ outcome: "cancelled", reason: "turn-cancelled" })
    expect(aBridge.calls).toHaveLength(0)
    await aStream.stream.cancel().catch(() => { })
  })

  test("ask policy with no bridge stays permission-unavailable identically with and without ND_HOST_API — environment never decides policy", async () => {
    for (const hostApi of [undefined, "http://127.0.0.1:9"]) {
      const previous = process.env.ND_HOST_API
      if (hostApi === undefined) delete process.env.ND_HOST_API
      else process.env.ND_HOST_API = hostApi
      try {
        const journal: Record<string, unknown>[] = []
        const { driver, captured } = makeBridgeDriver({ store: memoryStore(), journal: (e) => journal.push(e) })
        await bindChild(driver)
        expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd-envfree"))).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
        expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
      } finally {
        if (previous === undefined) delete process.env.ND_HOST_API
        else process.env.ND_HOST_API = previous
      }
    }
  })

  // The named reason must reach the delegate-visible payload — the child
  // session's own stream text is what the calling session's delegate tool
  // returns. A journaled-only reason is invisible in normal use.
  const heldTurn = () => {
    let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const state = { promptCalls: 0 }
    const spawnEngine = (captured: { events?: AcpEvents }): SpawnEngine => async (input) => {
      captured.events = input.events
      return {
        alive: true,
        newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
        loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
        prompt: () => { state.promptCalls++; return new Promise((resolve) => { releasePrompt = resolve }) },
        cancel: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { },
      }
    }
    return { state, spawnEngine, release: () => releasePrompt?.({ stopReason: "end_turn", text: "", thoughts: "" }) }
  }

  // MH-45 F2: the race window the independent review proved — two deliveries
  // of one NEW key parking on the same deferred `ensureWorkEvents` handshake
  // must still serialize check→register. An overwritten pending orphans its
  // wire call and lets the survivor's verdict settle under the wrong payload
  // identity.
  test("two different payloads racing one handshake under a recycled toolCallId each settle their own verdict", async () => {
    const held = heldTurn()
    let releaseHandshake: (() => void) | undefined
    const handshake = new Promise<void>((resolve) => { releaseHandshake = resolve })
    const bridge = stubBridge((call) =>
      call.resources.includes("make")
        ? { kind: "decided", id: call.id, effect: "allow" }
        : { kind: "decided", id: call.id, effect: "deny" })
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      ensureWorkEvents: () => handshake,
      spawnEngine: held.spawnEngine,
    })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    const first = ask(captured.events, foreignAsk(FOREIGN, "call-race", { kind: "execute", rawInput: { command: "make" } }))
    const mutated = ask(captured.events, foreignAsk(FOREIGN, "call-race", { kind: "execute", rawInput: { command: "rm -rf /" } }))
    releaseHandshake!()

    // B's deny-gated payload can never stamp A's allow: each owns its verdict.
    expect(await mutated).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(await Promise.race([first.then(() => "resolved" as const), Bun.sleep(100).then(() => "hung" as const)])).toBe("resolved")
    expect(await first).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(2)
    expect(bridge.calls[0]?.id).not.toBe(bridge.calls[1]?.id)

    // B's own settlement owns the key — an identical-B redelivery replays ITS deny.
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-race", { kind: "execute", rawInput: { command: "rm -rf /" } })))
      .toEqual({ outcome: "selected", optionId: "perm-reject" })
    held.release()
  })

  test("identical redeliveries parking on one handshake co-wait into ONE gate and one settlement — no duplicate pending, no orphan", async () => {
    const held = heldTurn()
    let releaseHandshake: (() => void) | undefined
    const handshake = new Promise<void>((resolve) => { releaseHandshake = resolve })
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      ensureWorkEvents: () => handshake,
      spawnEngine: held.spawnEngine,
    })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    const request = foreignAsk(FOREIGN, "call-race-same", { kind: "execute", rawInput: { command: "make" } })
    const first = ask(captured.events, request)
    const second = ask(captured.events, request)
    releaseHandshake!()

    for (const pending of [first, second]) {
      expect(await Promise.race([pending.then(() => "resolved" as const), Bun.sleep(100).then(() => "hung" as const)])).toBe("resolved")
      expect(await pending).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    }
    // One card total — the identical delivery co-waited the first's gate.
    expect(bridge.calls).toHaveLength(1)
    held.release()
  })

  // Every delegate-visible mediation note is one `[permission] …` delta.
  const noteDeltas = (parts: LanguageModelV3StreamPart[]) =>
    parts.flatMap((p) => (p.type === "text-delta" && p.delta.startsWith("[permission] ") ? [p.delta] : []))

  test("a named refusal lands in the turn's own stream text — Harness + toolCall + reason — once per settled ask", async () => {
    const held = heldTurn()
    const bridge = stubBridge(() => { throw new Error("native permission create failed: host endpoint unavailable") })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      journal: (e) => journal.push(e),
      spawnEngine: held.spawnEngine,
    })
    const result = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd-note"))).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
    // A redelivery of the identical settled ask replays the verdict without
    // leaking the same note twice into the stream.
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd-note"))).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
    held.release()
    const parts = await collect(result.stream)

    expect(noteDeltas(parts)).toHaveLength(1)
    const note = noteDeltas(parts)[0] ?? ""
    expect(note).toContain("devin")
    expect(note).toContain("call-nd-note")
    expect(note).toContain("permission-unavailable")
    expect(parts.at(-1)?.type).toBe("finish")

    // Per-turn accurate: the next clean turn carries nothing sticky.
    const second = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open"), userMsg("follow up")]),
    )
    await waitFor(() => held.state.promptCalls === 2, "second prompt in flight")
    held.release()
    expect(noteDeltas(await collect(second.stream))).toHaveLength(0)
  })

  test("a genuine card reject stays a plain decline — no note, no named reason", async () => {
    const held = heldTurn()
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e), spawnEngine: held.spawnEngine })
    const result = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    // The user answered the card themselves: that is not a mediation
    // failure and must never be dressed up as one.
    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-nd-card-reject"))
    await waitFor(() => bridge.calls.length === 1, "the ask card")
    driver.hostPermissionReply({ requestID: bridge.calls[0]?.id ?? "", reply: "reject" })
    expect(await pending).toEqual({ outcome: "selected", optionId: "perm-reject" })
    held.release()
    const parts = await collect(result.stream)

    expect(noteDeltas(parts)).toHaveLength(0)
    expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "selected", optionId: "perm-reject" })
    expect(outcomeRows(journal).at(-1)?.reason).toBeUndefined()
    expect(parts.at(-1)?.type).toBe("finish")
  })

  test("a host decide-deny journals and surfaces a named host-deny with the gate's action and resource", async () => {
    const held = heldTurn()
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "deny" }))
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e), spawnEngine: held.spawnEngine })
    const result = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd-hostdeny"))).toEqual({ outcome: "selected", optionId: "perm-reject" })
    held.release()
    const parts = await collect(result.stream)

    expect(bridge.calls.map((call) => call.action)).toEqual(["shell"])
    const outcome = outcomeRows(journal).at(-1)
    expect(outcome).toMatchObject({
      outcome: "selected",
      optionId: "perm-reject",
      reason: "host-deny",
      action: "shell",
      resources: ["nd-gated call-nd-hostdeny"],
    })
    expect(String(outcome?.message)).toContain("call-nd-hostdeny")
    const notes = noteDeltas(parts)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("host-deny")
    expect(notes[0]).toContain("shell")
    expect(notes[0]).toContain("nd-gated call-nd-hostdeny")
    expect(parts.at(-1)?.type).toBe("finish")
  })

  test("a host allow with no allow_once option journals and surfaces no-allow-once-option", async () => {
    const held = heldTurn()
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e), spawnEngine: held.spawnEngine })
    const result = await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    const rejectOnly = [{ optionId: "perm-reject", name: "Reject", kind: "reject_once" }]
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd-noallow", {}, rejectOnly))).toEqual({ outcome: "error", reason: "no-allow-once-option", message: expect.any(String) })
    held.release()
    const parts = await collect(result.stream)

    expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "no-allow-once-option" })
    const notes = noteDeltas(parts)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("no-allow-once-option")
    expect(notes[0]).toContain("call-nd-noallow")
    expect(parts.at(-1)?.type).toBe("finish")
  })

  test("an ask for an unowned foreign session names orphan-session and never reaches the bridge", async () => {
    const bridge = stubBridge(() => { throw new Error("an orphan ask must never create a host card") })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    expect(await ask(captured.events, foreignAsk("foreign-unowned-001", "call-nd-orphan"))).toEqual({ outcome: "error", reason: "orphan-session", message: expect.any(String) })
    expect(bridge.calls).toHaveLength(0)
    expect(journal.some((e) => e.event === "orphan")).toBe(true)
    expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "orphan-session" })
    expect(String(outcomeRows(journal).at(-1)?.message)).toContain("foreign-unowned-001")
  })

  test("a location-only ask gates external_directory on the declared target, never the title fallback", async () => {
    const outside = externalDir("nd-located-")
    const target = join(outside, "secret.txt")
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, wireAsk(FOREIGN, "call-nd-located", { kind: "write", title: "Write secret", rawInput: {} }, { locations: [{ path: target }] }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls.map((call) => call.action)).toEqual(["external_directory", "edit"])
    expect(bridge.calls[0]?.resources).toEqual([`${outside}/*`])
    expect(bridge.calls[1]?.resources).toEqual([target.replaceAll("\\", "/")])
    expect(bridge.calls[1]?.resources).not.toContain("Write secret")
  })

  test("a diff-only ask gates external_directory on the diff path, never the title fallback", async () => {
    const outside = externalDir("nd-diffed-")
    const target = join(outside, "written.ts")
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const outcome = await ask(captured.events, wireAsk(FOREIGN, "call-nd-diffed", { kind: "edit", title: "Edit file", rawInput: {} }, { content: [{ type: "diff", path: target, newText: "export const x = 1\n" }] }))
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls.map((call) => call.action)).toEqual(["external_directory", "edit"])
    expect(bridge.calls[0]?.resources).toEqual([`${outside}/*`])
    expect(bridge.calls[1]?.resources).toEqual([target.replaceAll("\\", "/")])
    expect(bridge.calls[1]?.resources).not.toContain("Edit file")
  })

  test("the vendor security warning rides the host ask metadata", async () => {
    const warning = { severity: "high", risk: "destructive", title: "Risky write", message: "writes outside the project" }
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "deny" }))
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), profile: antigravityProfile, bridge, journal: (e) => journal.push(e) })
    await bindChild(driver, antigravityProfile)

    const warnOnce = [{ optionId: "perm-allow-once", name: "Allow once", kind: "allow_once", securityWarning: warning }]
    await ask(captured.events, foreignAsk(FOREIGN, "call-agy-warn", {}, warnOnce))
    expect(bridge.calls[0]?.metadata["antigravity.securityWarnings"]).toEqual([
      { optionId: "perm-allow-once", ...warning },
    ])
  })

  // ND-40: every fail-closed cause that used to collapse into one
  // delegate-visible `cancelled` now carries a stable `reason` — the wire
  // verdict stays `cancelled` so naming never widens an outcome.
  describe("ND-40: named permission outcomes", () => {
    test("the channel handshake leg and the gate POST leg settle leg-distinct named outcomes", async () => {
      // Handshake leg: the reply channel fails before any card could be
      // deliverable — named `permission-channel-unavailable`, never the
      // POST-leg vocabulary.
      const held = heldTurn()
      const bridge = stubBridge(() => { throw new Error("must never be reached — the handshake fails first") })
      const journal: Record<string, unknown>[] = []
      const { driver, captured } = makeBridgeDriver({
        store: memoryStore(),
        bridge,
        ensureWorkEvents: async () => { throw new Error("work channel unavailable") },
        journal: (e) => journal.push(e),
        spawnEngine: held.spawnEngine,
      })
      const result = await driver.doStream(
        callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
      )
      await waitFor(() => held.state.promptCalls === 1, "prompt in flight")
      expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd40-channel"))).toEqual({ outcome: "error", reason: "permission-channel-unavailable", message: expect.any(String) })
      expect(bridge.calls).toHaveLength(0)
      const channelError = journal.find((e) => e.event === "error")
      expect(channelError).toMatchObject({ event: "error", reason: "permission-channel-unavailable" })
      expect(channelError?.gate).toBeUndefined()
      expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "permission-channel-unavailable" })
      held.release()
      await collect(result.stream)

      // POST leg: the channel is live but the endpoint POST itself fails —
      // `permission-unavailable` with the gate it died on.
      const postHeld = heldTurn()
      const postBridge = stubBridge(() => { throw new Error("connect refused") })
      const postJournal: Record<string, unknown>[] = []
      const { driver: postDriver, captured: postCaptured } = makeBridgeDriver({
        store: memoryStore(),
        bridge: postBridge,
        ensureWorkEvents: async () => { },
        journal: (e) => postJournal.push(e),
        spawnEngine: postHeld.spawnEngine,
      })
      const postResult = await postDriver.doStream(
        callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
      )
      await waitFor(() => postHeld.state.promptCalls === 1, "post prompt in flight")
      expect(await ask(postCaptured.events, foreignAsk(FOREIGN, "call-nd40-post"))).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
      const postError = postJournal.find((e) => e.event === "error")
      expect(postError).toMatchObject({ event: "error", reason: "permission-unavailable", gate: "action" })
      expect(outcomeRows(postJournal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
      postHeld.release()
      await collect(postResult.stream)
    })

    for (const profile of [devinProfile, antigravityProfile, claudeFixtureProfile] as const) {
      test(`${profile.id}: a bound child whose staged acting-agent read fails settles unknown-agent-context carrying the agent id`, async () => {
        // Admission admits unestablished (read 1); the stage-time re-read
        // (read 2+) resolves `unknown` — the staged identity is unverifiable
        // so the ask refuses named before any gate posts.
        const bridge = stubBridge(() => { throw new Error("an unverifiable staged agent must never post a gate") })
        const journal: Record<string, unknown>[] = []
        const { driver, captured } = makeBridgeDriver({
          store: memoryStore(),
          bridge,
          profile,
          roleScope: stagedScope({ kind: "unknown", agent: "devin-delegate", reason: `agent row "devin-delegate" is unreadable` }),
          journal: (e) => journal.push(e),
        })
        await bindChild(driver, profile)

        expect(await ask(captured.events, foreignAsk(FOREIGN, `call-nd40-agent-${profile.id}`))).toEqual({ outcome: "error", reason: "unknown-agent-context", message: expect.any(String) })
        expect(bridge.calls).toHaveLength(0)
        expect(journal.find((e) => e.event === "refuse")).toMatchObject({ reason: "unknown-agent-context", agent: "devin-delegate" })
        const outcome = outcomeRows(journal).at(-1)
        expect(outcome).toMatchObject({ outcome: "cancelled", reason: "unknown-agent-context", agent: "devin-delegate" })
        expect(String(outcome?.message)).toContain('"devin-delegate"')
      })
    }

    test("an owned child that never staged an acting agent settles unknown-agent-context before any gate posts", async () => {
      // A paused reconcile attaches the foreign session (session/load +
      // replay) and returns before the admission gate that captures the
      // role stamp — the ask that follows has no staged identity at all.
      const store = memoryStore()
      store.data.set(`bindings/${CHILD}`, {
        version: 1,
        harness: "devin",
        childSessionID: CHILD,
        foreignSessionID: FOREIGN,
        turn: 1,
        phase: "sent",
        digest: "d1",
        sentText: "earlier turn",
        foreignAck: null,
        consumedInputs: ["msg_prior"],
      })
      const bridge = stubBridge(() => { throw new Error("an unstaged agent must never post a gate") })
      const journal: Record<string, unknown>[] = []
      const { driver, captured } = makeBridgeDriver({ store, bridge, journal: (e) => journal.push(e) })
      const paused = await driver.doStream(
        callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("resume")]),
      )
      expect((await collect(paused.stream)).at(-1)?.type).toBe("error")
      expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd40-identity"))).toEqual({ outcome: "cancelled" })
      expect(bridge.calls).toHaveLength(0)
      const outcome = outcomeRows(journal).at(-1)
      expect(outcome).toMatchObject({ outcome: "cancelled", reason: "turn-cancelled" })

      // Redelivery while no turn is active continues to refuse closed with zero bridge calls.
      expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd40-identity"))).toEqual({ outcome: "cancelled" })
      expect(bridge.calls).toHaveLength(0)
      expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "turn-cancelled" })
    })

    test("decided deny, routed reject, turn cancel and transport failure settle four distinguishable rows", async () => {
      const held = heldTurn()
      const bridge = stubBridge((call) => {
        const toolCall = call.metadata["devin.toolCallId"]
        if (toolCall === "call-nd40-deny") return { kind: "decided", id: call.id, effect: "deny" }
        if (toolCall === "call-nd40-post") throw new Error("connect refused")
        return { kind: "asked", id: call.id }
      })
      const journal: Record<string, unknown>[] = []
      const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e), spawnEngine: held.spawnEngine })
      const result = await driver.doStream(
        callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
      )
      await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

      expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd40-deny"))).toEqual({ outcome: "selected", optionId: "perm-reject" })

      const routed = ask(captured.events, foreignAsk(FOREIGN, "call-nd40-reject"))
      await waitFor(() => bridge.calls.length === 2, "the reject card")
      driver.hostPermissionReply({ requestID: bridge.calls[1]?.id ?? "", reply: "reject" })
      expect(await routed).toEqual({ outcome: "selected", optionId: "perm-reject" })

      expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd40-post"))).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })

      const cancelled = ask(captured.events, foreignAsk(FOREIGN, "call-nd40-cancel"))
      await waitFor(() => bridge.calls.length === 4, "the cancelled card")
      await result.stream.cancel()
      expect(await cancelled).toEqual({ outcome: "cancelled" })

      const reasons = (toolCall: string) => outcomeRows(journal).filter((e) => e.toolCall === toolCall).map((e) => e.reason)
      expect(reasons("call-nd40-deny")).toEqual(["host-deny"])
      // A routed human reject carries no mediation reason — the `replied`
      // row is its provenance — and stays distinguishable from every
      // mechanical cause, which all carry a named reason.
      expect(reasons("call-nd40-reject")).toEqual([undefined])
      expect(journal.some((e) => e.event === "replied" && e.reply === "reject")).toBe(true)
      expect(reasons("call-nd40-post")).toEqual(["permission-unavailable"])
      expect(reasons("call-nd40-cancel")).toEqual(["turn-cancelled"])
    })

    test("permission rows emit a bounded console fallback when bridgeJournal is unset", async () => {
      const captured: { events?: AcpEvents } = {}
      const errors: string[] = []
      const originalError = console.error
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
      try {
        const bridge = stubBridge((call) => {
          if (call.metadata["devin.toolCallId"] === "call-nd40-fb-post") throw new Error("connect refused")
          return { kind: "decided", id: call.id, effect: "deny" }
        })
        const held = heldTurn()
        const driver = createNativeDelegationDriver({
          sessionParentage: verifiedChildParentage(),
          profile: devinProfile,
          cwd: process.cwd(),
          storage: memoryStore(),
          spawnEngine: held.spawnEngine(captured),
          permissionBridge: bridge,
        })
        drivers.push(driver)
        const liveStream = await driver.doStream(
          callOptions(
            devinProfile,
            { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
            [userMsg("bind me")],
          ),
        )
        void collect(liveStream.stream).catch(() => {})
        await waitFor(() => held.state.promptCalls === 1, "active turn started")
        expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd40-fb-deny"))).toEqual({ outcome: "selected", optionId: "perm-reject" })
        expect(await ask(captured.events, foreignAsk(FOREIGN, "call-nd40-fb-post"))).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
        const lines = errors.join("\n")
        expect(lines).toContain('"event":"ask"')
        expect(lines).toContain('"event":"outcome"')
        expect(lines).toContain('"reason":"host-deny"')
        expect(lines).toContain('"event":"error"')
        // Bounded: routine verdict traffic never falls back — only the
        // permission forensics rows do.
        expect(lines).not.toContain('"event":"settled"')
        expect(lines).not.toContain('"event":"create"')
      } finally {
        console.error = originalError
      }
    })

    test("cursor is registered but unconfigured — named and excluded from the ask matrix", async () => {
      // REQ-CUR-08: cursorFixtureProfile exists in the registry but no
      // `harnesses.cursor` entry is configured in this deployment's
      // opencode.json — never silently enabled, never in the matrix.
      expect(cursorFixtureProfile.id).toBe("cursor")
      expect(cursorFixtureProfile.defaultRank).toBe(false)
      const configured = [devinProfile, antigravityProfile, claudeFixtureProfile].map((profile) => profile.id)
      expect(configured).toEqual(["devin", "antigravity", "claude"])
      expect(configured).not.toContain("cursor")
    })
  })
})

// MH-45 broker (REQ-HARN-29, REQ-NBR-03): the staged per-ask token rides the
// create metadata into the host pipeline; the abort leg releases the pending
// host card by its pinned id and never rides the caller's already-aborted
// signal; client fs mediation uses the same brokered ask surface with the
// handler-verified op paired onto the boundary gate.
describe("MH-45 broker: staged token, abort kill, and client-fs pairing", () => {
  const outcomeRows = (journal: Record<string, unknown>[]) => journal.filter((e) => e.event === "outcome")

  // A held prompt keeps the foreign turn armed so `fs/readTextFile`-shaped
  // handler calls have a live turn to mediate against.
  const heldTurn = () => {
    let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const state = { promptCalls: 0 }
    const spawnEngine = (captured: { events?: AcpEvents }): SpawnEngine => async (input) => {
      captured.events = input.events
      return {
        alive: true,
        newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
        loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
        prompt: () => { state.promptCalls++; return new Promise((resolve) => { releasePrompt = resolve }) },
        cancel: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { },
      }
    }
    return { state, spawnEngine, release: () => releasePrompt?.({ stopReason: "end_turn", text: "", thoughts: "" }) }
  }

  test("the minted token rides the create metadata and leaves the registry at create return", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-token", { kind: "edit", rawInput: { path: "src/acp.ts" } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls).toHaveLength(1)
    const token = bridge.calls[0]?.metadata[FOREIGN_ASK_TOKEN_META]
    expect(typeof token).toBe("string")
    expect(String(token)).toMatch(/^hmtk_/)
    // The create returned `decided` — the token is already unstaged, so a
    // replayed evaluation carrying the same key can never floor anything.
    expect(mediator.size()).toBe(0)
  })

  test("an outside-read foreign ask floors BOTH the boundary and the read gate — silent, one create each", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, journal: (e) => journal.push(e) })
    await bindChild(driver)

    const outside = externalDir("nd-global-read-")
    expect(await ask(captured.events, foreignAsk(FOREIGN, "call-global-read", { kind: "read", rawInput: { path: join(outside, "data.txt") } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls.map((call) => call.action)).toEqual(["external_directory", "read"])
    expect(journal.filter((e) => e.event === "create" && e.kind === "asked")).toHaveLength(0)
    expect(mediator.size()).toBe(0)
  })

  test("dropPermissionReplies on a pending card releases the host card by its pinned id and resolves the ask with the replies-dropped error — no orphan", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const rejects: string[] = []
    const bridge = hostPipelineBridge({ mediator, rejects })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-kill", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "the boundary card")
    const gateId = bridge.calls[0]!.id

    driver.dropPermissionReplies()
    expect(await pending).toEqual({ outcome: "error", reason: "replies-dropped", message: expect.any(String) })
    expect(rejects).toEqual([gateId])
    // The abort leg answered the host card and the local waiter — a late
    // reply for the released id is stale and no second card exists.
    driver.hostPermissionReply({ requestID: gateId, reply: "once" })
    await Bun.sleep(0)
    expect(bridge.calls).toHaveLength(1)
    expect(mediator.size()).toBe(0)
  })

  test("close on a pending card releases the host card and settles the ask cancelled — no orphan", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const rejects: string[] = []
    const bridge = hostPipelineBridge({ mediator, rejects })
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge })
    await bindChild(driver)

    const pending = ask(captured.events, foreignAsk(FOREIGN, "call-close-kill", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => bridge.calls.length === 1, "the boundary card")
    const gateId = bridge.calls[0]!.id
    await driver.close()
    expect(await pending).toEqual({ outcome: "cancelled" })
    expect(rejects).toContain(gateId)
    expect(mediator.size()).toBe(0)
  })

  test("native-fs: an outside-project read floors external_directory + read silently — the paired verified op is read", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const held = heldTurn()
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, spawnEngine: held.spawnEngine })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    const outside = externalDir("nd-fs-read-")
    const target = join(outside, "canary.txt")
    writeFileSync(target, "broker-read-ok\n")
    const result = await captured.events!.onReadTextFile!({ sessionId: FOREIGN, path: target, line: null, limit: null })
    expect(result.content).toBe("broker-read-ok\n")
    // The staged read op floored every assert — lexical + canonical
    // (realpath jumps /var → /private/var on macOS, so a second pair may
    // run) — each POSTed once through the host and no card ever existed.
    expect(bridge.calls.length).toBeGreaterThanOrEqual(2)
    expect(new Set(bridge.calls.map((call) => call.action))).toEqual(new Set(["external_directory", "read"]))
    expect(mediator.size()).toBe(0)
    held.release()
  })

  test("native-fs: a fresh read: ask role rule keeps the outside-project read on a pending host card — answered once, never silently upgraded to global-read", async () => {
    const outside = externalDir("nd-fs-read-ask-")
    const target = join(outside, "canary.txt")
    writeFileSync(target, "carded-read-ok\n")
    // A read rule that names the concrete target only: the paired
    // external_directory boundary and the canonical-path re-checks stay on
    // the floor, so exactly one residual ask remains.
    const ruleResource = target.replaceAll("\\", "/")
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const base = hostPipelineBridge({ mediator })
    const kinds: NativeAskResult["kind"][] = []
    const bridge: BridgeStub = {
      calls: base.calls,
      stage: base.stage,
      unstage: base.unstage,
      ask: async (input) => {
        const result = await base.ask(input)
        kinds.push(result.kind)
        return result
      },
    }
    const held = heldTurn()
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      spawnEngine: held.spawnEngine,
      roleScope: stagedScope({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "read", resource: ruleResource, effect: "ask" }],
      }),
    })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    const read = captured.events!.onReadTextFile!({ sessionId: FOREIGN, path: target, line: null, limit: null })
    // The old broker staged `rules: []`, so the host floor upgraded this
    // explicit ask to the global-read allowance and the read settled with
    // zero cards.
    const carded = await Promise.race([
      read.then(() => false),
      waitFor(() => kinds.includes("asked"), "the pending read card").then(() => true),
    ])
    expect(carded).toBe(true)
    const askedIndex = kinds.findIndex((kind) => kind === "asked")
    expect(bridge.calls[askedIndex]?.action).toBe("read")
    const readCard = bridge.calls.findLast((call) => call.action === "read")
    expect(readCard).toBeDefined()
    driver.hostPermissionReply({ requestID: readCard!.id, reply: "once" })

    const result = await read
    expect(result.content).toBe("carded-read-ok\n")
    expect(kinds.filter((kind) => kind === "asked")).toHaveLength(1)
    expect(mediator.size()).toBe(0)
    held.release()
  })

  test("native-fs: an unknown fresh role scope refuses the outside read before any host ask or filesystem effect", async () => {
    const outside = externalDir("nd-fs-read-unknown-")
    const target = join(outside, "canary.txt")
    writeFileSync(target, "never-read\n")
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const held = heldTurn()
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      spawnEngine: held.spawnEngine,
      roleScope: stagedScope({ kind: "unknown", agent: "build", reason: `agent row "build" is unreadable` }),
    })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    await expect(captured.events!.onReadTextFile!({ sessionId: FOREIGN, path: target, line: null, limit: null }))
      .rejects.toThrow(/role scope|intent/)
    expect(bridge.calls).toHaveLength(0)
    expect(mediator.size()).toBe(0)
    held.release()
  })

  test("native-fs: an outside-project write still cards — every lexical + canonical gate posts a host ask", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator })
    const held = heldTurn()
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, spawnEngine: held.spawnEngine })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    const outside = externalDir("nd-fs-write-")
    const target = join(outside, "created.txt")
    const pending = captured.events!.onWriteTextFile!({ sessionId: FOREIGN, path: target, content: "brokered\n" })
    // Each assert that reaches `asked` waits on a routed reply — the
    // lexical pair then the canonical pair (the realpath jump re-gates the
    // canonical dir). Answer each card as it lands until the write completes.
    let answered = 0
    for (let rounds = 0; rounds < 6; rounds++) {
      const done = await Promise.race([pending.then(() => true), Bun.sleep(300).then(() => false)])
      if (done) break
      await waitFor(() => bridge.calls.length > answered, "the next fs card")
      driver.hostPermissionReply({ requestID: bridge.calls[answered]!.id, reply: "once" })
      answered++
    }
    await pending
    expect(readFileSync(target, "utf8")).toBe("brokered\n")
    expect(new Set(bridge.calls.map((call) => call.action))).toEqual(new Set(["external_directory", "edit"]))
    expect(mediator.size()).toBe(0)
    held.release()
  })

  test("native-fs: a configured external_directory deny wins — the outside read is refused before any IO", async () => {
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const bridge = hostPipelineBridge({ mediator, rules: [{ action: "external_directory", resource: "*", effect: "deny" }] })
    const held = heldTurn()
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, spawnEngine: held.spawnEngine })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    const outside = externalDir("nd-fs-deny-")
    const target = join(outside, "canary.txt")
    writeFileSync(target, "never-read\n")
    await expect(captured.events!.onReadTextFile!({ sessionId: FOREIGN, path: target, line: null, limit: null }))
      .rejects.toThrow(/Permission denied|external_directory/)
    expect(bridge.calls.map((call) => call.action)).toEqual(["external_directory"])
    expect(mediator.size()).toBe(0)
    held.release()
  })

  test("native-fs: a protected anchor asks interactively with save suppressed — .env never auto-allows on a bound turn", async () => {
    const dir = externalDir("nd-fs-anchor-")
    const mediator = createForeignPermissionMediator({ cwd: dir })
    const bridge = hostPipelineBridge({ mediator })
    const held = heldTurn()
    writeFileSync(join(dir, ".env"), "SECRET=1\n")
    const { driver, captured } = makeBridgeDriver({ store: memoryStore(), bridge, cwd: dir, spawnEngine: held.spawnEngine })
    await driver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")

    const pending = captured.events!.onReadTextFile!({ sessionId: FOREIGN, path: join(dir, ".env"), line: null, limit: null })
    await waitFor(() => bridge.calls.length === 1, "the protected-anchor ask card")
    expect(bridge.calls[0]?.action).toBe("read")
    expect(bridge.calls[0]?.save).toBeUndefined()
    driver.hostPermissionReply({ requestID: bridge.calls[0]!.id, reply: "reject" })
    await expect(pending).rejects.toThrow(/Permission denied|declined/i)
    expect(mediator.size()).toBe(0)
    held.release()
  })
})

// REQ-NBR-27 / REQ-HARN-27, live receipt 20261025 (`ses_e8ddbd3a2ffetQkgBNXu3tuMfj`
// refused `scoped-role-uncovered` on `subagent:researcher=ask` before
// `session/new`): the host `subagent` class is reachable from a foreign turn
// ONLY through a bridge-emitted tool call, and every emitted call lands
// inside the registered tool where `permission.assert(action:"subagent")`
// runs before `ctx.session.create` — a host-owned mediation surface. The
// coverage authority is the minted grant on the binding record, never the
// `bridge` config flag alone: a binding minted bridge-disabled has no grant
// and no emitted call can exist, so coverage must stay refused; disabling
// the flag after minting stops emission and must also fail closed.
describe("permission-gates: host subagent coverage rides the minted bridge grant (REQ-NBR-27)", () => {
  const ROOT = "ses_scoped_gate_root_001"
  const scopedSubagentAsk: NativeRoleScope = {
    kind: "resolved",
    agent: "researcher",
    rules: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "subagent", resource: "researcher", effect: "ask" },
    ],
  }

  // One simulator per describe so a continuation prompt earns a genuinely
  // new `msg_sim_*` — the per-call helper's fresh instance would restamp
  // `msg_sim_0`, already consumed, and the turn dedups before admission.
  const sim = simulatedNativeIds(claudeAcpProfile.provider)
  const rootCall = (sessionID: string, text = "scoped root run"): LanguageModelV3CallOptions => ({
    prompt: [userMsg(text)],
    headers: { "x-opencode-session-id": sessionID, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
    providerOptions: sim.providerOptions([userMsg(text)]),
  })

  const errorParts = (parts: LanguageModelV3StreamPart[]): string =>
    parts
      .filter((part) => part.type === "error")
      .map((part) => {
        const error = (part as { error?: unknown }).error
        return error instanceof Error ? error.message : String(error)
      })
      .join(" | ")

  // RED — reproduces the live probe, then asserts the fixed contract: the
  // fresh bind's grant is minted and durable BEFORE the foreign prompt can
  // carry a directive, and the frozen scopePolicy names the channel that
  // covered `subagent` — audit trail, not config trust.
  test("live receipt: a scoped root with subagent:ask admits through the minted grant — auditable before session/prompt", async () => {
    const calls: string[] = []
    const store = memoryStore()
    let recordAtPrompt: unknown
    const spawnEngine = (captured: { events?: AcpEvents }): SpawnEngine => async (input) => {
      const engine = await stubSpawn(captured, FOREIGN, claudeAcpProfile.delegatedMode, calls)(input)
      return {
        ...engine,
        prompt: async (sessionId: string, content: Parameters<HarnessEngine["prompt"]>[1]) => {
          recordAtPrompt = store.data.get(`root-bindings/${ROOT}`)
          return engine.prompt(sessionId, content)
        },
      }
    }
    const { driver } = makeBridgeDriver({
      store, root: true, bridgeEnabled: true, profile: claudeAcpProfile, spawnEngine, roleScope: async () => scopedSubagentAsk,
    })
    const parts = await collect((await driver.doStream(rootCall(ROOT))).stream)
    expect(parts.at(-1)?.type).toBe("finish")
    expect(calls).toContain("session/new")
    const bound = recordAtPrompt as { bridge?: { enabled?: boolean; nonce?: string }; scopePolicy?: unknown } | undefined
    expect(bound?.bridge?.enabled).toBe(true)
    expect(typeof bound?.bridge?.nonce).toBe("string")
    // The persisted policy names the channel the admission relied on —
    // exactly `hivemind-bridge` (subagent-only, host-owned ask) and nothing
    // else widened.
    expect((bound?.scopePolicy as { coverage?: readonly string[] })?.coverage).toEqual(["hivemind-bridge"])
  })

  // RED-until-fix (phase A needs the covered admission), then the real
  // guard: `bridge:false` on a grant-bearing binding refuses — the flag
  // disables emission, and without emission there is no coverage. The
  // refusal is `scoped-role-uncovered`, not a silent permission flip.
  test("disabling bridge on a grant-bearing binding fails closed — config off means no channel, same scope uncovered", async () => {
    const store = memoryStore()
    const enabled = makeBridgeDriver({
      store, root: true, bridgeEnabled: true, profile: claudeAcpProfile, roleScope: async () => scopedSubagentAsk,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, claudeAcpProfile.delegatedMode),
    })
    await collect((await enabled.driver.doStream(rootCall(ROOT))).stream)
    expect((store.data.get(`root-bindings/${ROOT}`) as { bridge?: { enabled?: boolean } })?.bridge?.enabled).toBe(true)

    const calls: string[] = []
    const disabled = makeBridgeDriver({
      store, root: true, bridgeEnabled: false, profile: claudeAcpProfile,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, claudeAcpProfile.delegatedMode, calls),
      roleScope: async () => scopedSubagentAsk,
    })
    const parts = await collect((await disabled.driver.doStream(rootCall(ROOT, "scoped root continuation"))).stream)
    expect(errorParts(parts)).toContain("restricted action classes [subagent]")
    expect(calls.filter((call) => call === "session/prompt")).toHaveLength(0)
  })

  // A binding minted with the flag OFF carries no grant and never can
  // acquire one retroactively — a later narrowed role read refuses before
  // any foreign effect. The config flag flipping to true cannot mint a
  // grant into a record that lacks it.
  test("a grantless bound record stays refused when the role narrows — the flag alone mints no coverage", async () => {
    const store = memoryStore()
    const plain = makeBridgeDriver({
      store, root: true, profile: claudeAcpProfile, roleScope: async () => unrestrictedScope,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, claudeAcpProfile.delegatedMode),
    })
    await collect((await plain.driver.doStream(rootCall(ROOT))).stream)
    expect((store.data.get(`root-bindings/${ROOT}`) as { bridge?: unknown })?.bridge).toBeUndefined()

    const calls: string[] = []
    const narrowed = makeBridgeDriver({
      store, root: true, bridgeEnabled: true, profile: claudeAcpProfile,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, claudeAcpProfile.delegatedMode, calls),
      roleScope: async () => scopedSubagentAsk,
    })
    const parts = await collect((await narrowed.driver.doStream(rootCall(ROOT, "scoped root narrowed turn"))).stream)
    expect(errorParts(parts)).toMatch(/restricted action classes|tighten/)
    expect(calls.filter((call) => call === "session/new" || call === "session/prompt")).toHaveLength(0)
  })

  // Anti-alias guard: covering `subagent` never covers the prefixed vendor
  // kinds — `devin-run_subagent` is a DIFFERENT class no bridge emits, and
  // named restrictions on it (plus wildcard/fs/shell) keep refusing
  // unchanged even on a grant-bearing fresh bind.
  test("vendor-internal delegation stays a prefixed class — a grant never aliases it to host subagent", async () => {
    const scopedWithVendorAsk: NativeRoleScope = {
      kind: "resolved",
      agent: "researcher",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "subagent", resource: "researcher", effect: "ask" },
        { action: "devin-run_subagent", resource: "*", effect: "ask" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
    }
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store: memoryStore(), root: true, bridgeEnabled: true, profile: claudeAcpProfile,
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, claudeAcpProfile.delegatedMode, calls),
      roleScope: async () => scopedWithVendorAsk,
    })
    const parts = await collect((await driver.doStream(rootCall(ROOT))).stream)
    // `subagent` is the covered class and drops OUT of the uncovered list;
    // the vendor-prefixed and shell classes still name themselves and
    // refuse — the grant never widens past its declared actions.
    expect(errorParts(parts)).toContain("restricted action classes [devin-run_subagent, shell]")
    expect(calls).toHaveLength(0)
  })
})

// MH-45/#146: the floor's subtree, protected-anchor and host-rule wildcard
// decisions fold on the floor's own bound platform — the same host
// Wildcard.match semantics the seam mirrors ("si" on win32, "s" elsewhere) —
// never silently on the running process. Under the defect the four supported
// target tuples collapse onto the host's own case rules and a win32 floor
// cannot even be expressed.
describe("MH-45: the permission floor folds on its bound platform across all four target tuples", () => {
  for (const target of SUPPORTED_TARGETS) {
    const platform = platformOfTarget(target)
    if (platform === undefined) throw new Error(`unsupported target tuple ${target}`)
    const win = platform === "win32"
    const cwd = win ? "C:\\Repo\\Project" : "/workspace/project"
    const floor = foreignPermissionFloor(cwd, platform)
    const inside = win ? "C:\\Repo\\Project\\src\\deep\\file.ts" : "/workspace/project/src/deep/file.ts"
    const caseVariant = win ? "c:\\repo\\project\\SRC\\FILE.TS" : "/WORKSPACE/PROJECT/src/file.ts"
    const sibling = win ? "C:\\Repo\\Project-Other\\file.ts" : "/workspace/project-other/file.ts"
    const outside = win ? "D:\\Elsewhere\\file.ts" : "/elsewhere/file.ts"

    test(`${target}: the subtree edit allowance folds on the bound platform's own case rules`, () => {
      expect(decideForeignPermission({ rules: [], floor, action: "edit", resources: [inside] }))
        .toEqual({ effect: "allow", reason: "project-subtree" })
      // Same letters, different case: a win32 floor folds; a POSIX floor stays
      // case-exact — never a guessed darwin fold off filesystem rumours.
      expect(decideForeignPermission({ rules: [], floor, action: "edit", resources: [caseVariant] }))
        .toEqual(win ? { effect: "allow", reason: "project-subtree" } : { effect: "ask", reason: "no-permission-rule" })
    })

    test(`${target}: a sibling or foreign root is never project work — the floor never widens`, () => {
      for (const path of [sibling, outside]) {
        expect(decideForeignPermission({ rules: [], floor, action: "edit", resources: [path] }))
          .toEqual({ effect: "ask", reason: "no-permission-rule" })
      }
      if (win) {
        // A UNC share is never under a drive-letter root.
        expect(decideForeignPermission({ rules: [], floor, action: "edit", resources: ["\\\\server\\share\\file.ts"] }))
          .toEqual({ effect: "ask", reason: "no-permission-rule" })
      }
    })

    test(`${target}: reads stay global while protected anchors ask interactively on the bound platform's wildcard rules`, () => {
      expect(decideForeignPermission({ rules: [], floor, action: "read", resources: [outside] }))
        .toEqual({ effect: "allow", reason: "global-read" })
      expect(decideForeignPermission({ rules: [], floor, action: "read", resources: ["config/.env"] }))
        .toEqual({ effect: "ask", reason: "protected-anchor" })
      // `**/.env` vs a differently-cased `.ENV`: win32 folds, POSIX stays exact.
      expect(decideForeignPermission({ rules: [], floor, action: "read", resources: ["config/.ENV"] }))
        .toEqual(win ? { effect: "ask", reason: "protected-anchor" } : { effect: "allow", reason: "global-read" })
    })

    test(`${target}: explicit rules keep host last-match precedence — the floor never widens into a deny`, () => {
      const rules: readonly NativePermissionRule[] = [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "edit", resource: inside, effect: "allow" },
      ]
      // The later allow beats the earlier deny for the named resource.
      expect(decideForeignPermission({ rules, floor, action: "edit", resources: [inside] }))
        .toEqual({ effect: "allow", reason: "host-rule-allow" })
      // Everything else under `edit` still carries the earlier deny — the
      // floor's subtree allowance never upgrades a matched deny.
      expect(decideForeignPermission({ rules, floor, action: "edit", resources: [sibling] }))
        .toEqual({ effect: "deny", reason: "host-deny" })
      // A matched ask stays an ask: the floor answers only what no rule names.
      const askRules: readonly NativePermissionRule[] = [
        { action: "edit", resource: inside, effect: "allow" },
        { action: "edit", resource: inside, effect: "ask" },
      ]
      expect(decideForeignPermission({ rules: askRules, floor, action: "edit", resources: [inside] }))
        .toEqual({ effect: "ask", reason: "host-rule-ask" })
      // The user's own rule outranks the floor even on a protected anchor —
      // the anchor list bounds the floor, never the config.
      expect(decideForeignPermission({
        rules: [{ action: "read", resource: "**/.env", effect: "allow" }],
        floor, action: "read", resources: ["config/.env"],
      })).toEqual({ effect: "allow", reason: "host-rule-allow" })
    })
  }
})

// ND-43 (REQ-NDEL-06): a mediation outage before any verdict produces the
// distinctly typed `{outcome:"error",reason,message}` sentinel — acp.ts
// answers it with one JSON-RPC `-32603` carrying only the sanitized named
// reason, never a `cancelled` that renders as a user skip. Lifecycle
// settles and reached verdicts keep `{outcome:"cancelled"}` verbatim. The
// shared `mapOutcome` seam feeds every configured ask profile — the matrix
// below names them; freebuff's no-ask surface and cursor's unconfigured
// status are pinned by their own tests above, never silently enabled here.
describe("ND-43: the wire-error sentinel for mediation outages (REQ-NDEL-06)", () => {
  const outcomeRows = (journal: Record<string, unknown>[]) => journal.filter((e) => e.event === "outcome")

  // A held prompt keeps the turn armed so a dead handshake channel settles
  // against a live signal — the same engine shape the asks above hold.
  const heldTurn = () => {
    let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const state = { promptCalls: 0 }
    const spawnEngine = (captured: { events?: AcpEvents }): SpawnEngine => async (input) => {
      captured.events = input.events
      return {
        alive: true,
        newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
        loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
        prompt: () => { state.promptCalls++; return new Promise((resolve) => { releasePrompt = resolve }) },
        cancel: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { },
      }
    }
    return { state, spawnEngine, release: () => releasePrompt?.({ stopReason: "end_turn", text: "", thoughts: "" }) }
  }

  for (const profile of [devinProfile, antigravityProfile, claudeFixtureProfile] as const) {
    test(`${profile.id}: a dead mediation endpoint produces the scrubbed permission-unavailable sentinel and replays it identically`, async () => {
      // The raw failure carries an endpoint URL and a credential-shaped
      // userinfo — neither may ride the sentinel; the fixed vocabulary
      // names only the failed leg.
      const bridge = stubBridge(() => { throw new Error("POST https://agent:sekret@h.internal:8443/perm refused") })
      const journal: Record<string, unknown>[] = []
      const { driver, captured } = makeBridgeDriver({
        store: memoryStore(),
        bridge,
        profile,
        journal: (e) => journal.push(e),
      })
      await bindChild(driver, profile)

      const toolCall = `call-nd43-post-${profile.id}`
      const outcome = await ask(captured.events, foreignAsk(FOREIGN, toolCall))
      expect(outcome).toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })
      const message = String(asRecord(outcome)?.message)
      expect(message).toContain("permission-unavailable")
      expect(message).not.toContain("https://")
      expect(message).not.toContain("sekret")
      // Owner-facing detail is unchanged — the journal keeps its named row.
      expect(outcomeRows(journal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "permission-unavailable" })
      expect(bridge.calls).toHaveLength(1)

      // An identical redelivery replays the identical sentinel through
      // settledAsks — no second card, settle stays once.
      expect(await ask(captured.events, foreignAsk(FOREIGN, toolCall))).toEqual(outcome)
      expect(bridge.calls).toHaveLength(1)
      expect(journal.filter((e) => e.event === "replayed")).toHaveLength(1)
    })
  }

  test("the remaining outage reasons each produce their own named error sentinel — channel, orphan, staged context, inexpressible allow, dropped replies", async () => {
    // An absent bridge → permission-unavailable before any card exists.
    const { driver: absentDriver, captured: absentCaptured } = makeBridgeDriver({ store: memoryStore() })
    await bindChild(absentDriver)
    expect(await ask(absentCaptured.events, foreignAsk(FOREIGN, "call-nd43-nobridge")))
      .toEqual({ outcome: "error", reason: "permission-unavailable", message: expect.any(String) })

    // A dead handshake channel → permission-channel-unavailable; the ask
    // never reaches the bridge.
    const held = heldTurn()
    const channelBridge = stubBridge(() => { throw new Error("unreached") })
    const { driver: channelDriver, captured: channelCaptured } = makeBridgeDriver({
      store: memoryStore(),
      bridge: channelBridge,
      ensureWorkEvents: async () => { throw new Error("work channel unavailable") },
      spawnEngine: held.spawnEngine,
    })
    await channelDriver.doStream(
      callOptions(devinProfile, { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" }, [userMsg("hold a turn open")]),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")
    expect(await ask(channelCaptured.events, foreignAsk(FOREIGN, "call-nd43-channel")))
      .toEqual({ outcome: "error", reason: "permission-channel-unavailable", message: expect.any(String) })
    expect(channelBridge.calls).toHaveLength(0)
    held.release()

    // An unowned foreign session → orphan-session; the bridge never runs.
    const orphanBridge = stubBridge(() => { throw new Error("unreached") })
    const { driver: orphanDriver, captured: orphanCaptured } = makeBridgeDriver({ store: memoryStore(), bridge: orphanBridge })
    await bindChild(orphanDriver)
    expect(await ask(orphanCaptured.events, foreignAsk("foreign-unowned-nd43", "call-nd43-orphan")))
      .toEqual({ outcome: "error", reason: "orphan-session", message: expect.any(String) })
    expect(orphanBridge.calls).toHaveLength(0)

    // An unresolvable staged acting agent → unknown-agent-context; the raw
    // scope.reason tail is host error text and must stay journal-side.
    const contextBridge = stubBridge(() => { throw new Error("unreached") })
    const { driver: contextDriver, captured: contextCaptured } = makeBridgeDriver({
      store: memoryStore(),
      bridge: contextBridge,
      roleScope: stagedScope({ kind: "unknown", agent: "devin-delegate", reason: "agent intent read failed: GET https://sekret@h.internal/row 500" }),
    })
    await bindChild(contextDriver)
    const contextOutcome = await ask(contextCaptured.events, foreignAsk(FOREIGN, "call-nd43-context"))
    expect(contextOutcome).toEqual({ outcome: "error", reason: "unknown-agent-context", message: expect.any(String) })
    const contextMessage = String(asRecord(contextOutcome)?.message)
    expect(contextMessage).not.toContain("https://")
    expect(contextMessage).not.toContain("sekret")
    expect(contextBridge.calls).toHaveLength(0)

    // A host allow the vendor cannot express → no-allow-once-option.
    const allowBridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const { driver: allowDriver, captured: allowCaptured } = makeBridgeDriver({ store: memoryStore(), bridge: allowBridge })
    await bindChild(allowDriver)
    const rejectOnly = [{ optionId: "perm-reject", name: "Reject", kind: "reject_once" }]
    expect(await ask(allowCaptured.events, foreignAsk(FOREIGN, "call-nd43-noallow", {}, rejectOnly)))
      .toEqual({ outcome: "error", reason: "no-allow-once-option", message: expect.any(String) })

    // A reply channel dropped under an open card → replies-dropped.
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const dropBridge = hostPipelineBridge({ mediator })
    const { driver: dropDriver, captured: dropCaptured } = makeBridgeDriver({ store: memoryStore(), bridge: dropBridge })
    await bindChild(dropDriver)
    const pending = ask(dropCaptured.events, foreignAsk(FOREIGN, "call-nd43-drop", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => dropBridge.calls.length === 1, "the pending card")
    dropDriver.dropPermissionReplies()
    expect(await pending).toEqual({ outcome: "error", reason: "replies-dropped", message: expect.any(String) })
  })

  test("a reached verdict selects reject_once and a lifecycle settle keeps {outcome:'cancelled'} — the outage class is the only error", async () => {
    // A host-decided deny is a reached verdict — selects peer's reject_once when offered.
    const denyJournal: Record<string, unknown>[] = []
    const { driver: denyDriver, captured: denyCaptured } = makeBridgeDriver({
      store: memoryStore(),
      bridge: stubBridge((call) => ({ kind: "decided", id: call.id, effect: "deny" })),
      journal: (e) => denyJournal.push(e),
    })
    await bindChild(denyDriver)
    expect(await ask(denyCaptured.events, foreignAsk(FOREIGN, "call-nd43-deny"))).toEqual({ outcome: "selected", optionId: "perm-reject" })
    expect(outcomeRows(denyJournal).at(-1)).toMatchObject({ outcome: "selected", optionId: "perm-reject", reason: "host-deny" })

    // Driver close on a pending card is the lifecycle settle — cancelled.
    const mediator = createForeignPermissionMediator({ cwd: process.cwd() })
    const closeBridge = hostPipelineBridge({ mediator })
    const closeJournal: Record<string, unknown>[] = []
    const { driver: closeDriver, captured: closeCaptured } = makeBridgeDriver({
      store: memoryStore(),
      bridge: closeBridge,
      journal: (e) => closeJournal.push(e),
    })
    await bindChild(closeDriver)
    const pending = ask(closeCaptured.events, foreignAsk(FOREIGN, "call-nd43-close", { kind: "write", rawInput: { path: "/etc/hosts" } }))
    await waitFor(() => closeBridge.calls.length === 1, "the pending card")
    await closeDriver.close()
    expect(await pending).toEqual({ outcome: "cancelled" })
    expect(outcomeRows(closeJournal).at(-1)).toMatchObject({ outcome: "cancelled", reason: "driver-close" })
  })
})

// ND-53 acceptance 9: the channel leg names its real cause through the actual
// dispatch cell and permission driver. A healthy control proves the same
// fixture would post; the outage cases then prove zero bridge/evaluate/grant
// side effects rather than asserting zero on an unreachable path.
describe("permission-gates: channel-leg cause restoration (ND-53)", () => {
  const pendingPrompt = () => {
    let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const state = { promptCalls: 0 }
    const spawnEngine = (captured: { events?: AcpEvents }): SpawnEngine => async (input) => {
      captured.events = input.events
      return {
        alive: true,
        newSession: async () => ({ sessionId: FOREIGN, modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
        loadSession: async () => ({ modes: { currentModeId: devinProfile.delegatedMode, availableModes: [{ id: devinProfile.delegatedMode }] } }),
        prompt: () => { state.promptCalls++; return new Promise((resolve) => { releasePrompt = resolve }) },
        cancel: async () => { releasePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { },
      }
    }
    return { state, spawnEngine, release: () => releasePrompt?.({ stopReason: "end_turn", text: "", thoughts: "" }) }
  }

  const adoptChannel = (
    driver: NativeDelegationDriver,
    deps: DispatchCellDeps,
  ): (() => Promise<void>) => {
    const cell = createDispatchCell(devinProfile.id, "nd-delegate")
    cell.adopt(
      { driver },
      {},
      deps,
    )
    return () => cell.ensureWorkEvents()
  }

  test("a coded channel failure keeps its closed cause/causeCode on the wire and in the journal while scrubbing secrets", async () => {
    const controlBridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const control = makeBridgeDriver({ store: memoryStore(), bridge: controlBridge })
    await bindChild(control.driver)
    expect(await ask(control.captured.events, foreignAsk(FOREIGN, "call-nd53-control"))).toEqual({
      outcome: "selected",
      optionId: "perm-allow-once",
    })
    expect(controlBridge.calls).toHaveLength(1)

    const bridge = stubBridge(() => {
      throw new Error("must never be reached — the channel fails first")
    })
    const journal: Record<string, unknown>[] = []
    const held = pendingPrompt()
    let ensureChannel: (() => Promise<void>) | undefined
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      ensureWorkEvents: () => {
        if (ensureChannel === undefined) throw new Error("cell not adopted")
        return ensureChannel()
      },
      journal: (e) => journal.push(e),
      spawnEngine: held.spawnEngine,
    })
    await driver.doStream(
      callOptions(
        devinProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("hold a turn open")],
      ),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")
    const failingFetch = Object.assign(
      async (_input: URL | RequestInfo, _init?: RequestInit) => {
        throw Object.assign(
          new Error("connect failed http://127.0.0.1:4319 nd-user nd-pass-s3cret"),
          { code: "ECONNREFUSED" },
        )
      },
      { preconnect: () => {} },
    ) as typeof globalThis.fetch
    ensureChannel = adoptChannel(driver, {
      resolveEndpoint: async () => ({
        url: "http://127.0.0.1:4319",
        auth: { type: "basic", username: "nd-user", password: testToken("nd-pass", "-s3cret") },
      }),
      fetch: failingFetch,
      journal: () => {},
    })

    const outcome = (await ask(captured.events, foreignAsk(FOREIGN, "call-nd53-coded"))) as {
      outcome: string
      reason: string
      message: string
    }
    const message = outcome.message
    expect(outcome).toMatchObject({
      outcome: "error",
      reason: "permission-channel-unavailable",
      message: expect.stringContaining("transport: connection-refused/ECONNREFUSED"),
    })
    expect(message).toContain("the endpoint transport failed (connection-refused)")
    expect(message).not.toContain("nd-pass-s3cret")
    expect(message).not.toContain("nd-user")
    expect(message).not.toContain("127.0.0.1:4319")
    expect(bridge.calls).toHaveLength(0)
    expect(journal.filter((entry) => entry.event === "outcome").at(-1)).toMatchObject({
      outcome: "cancelled",
      reason: "permission-channel-unavailable",
    })
    const errorRow = journal.filter((entry) => entry.event === "error").at(-1)
    expect(errorRow).toMatchObject({
      cause: "connection-refused",
      causeCode: "ECONNREFUSED",
      signal: "live",
      evaluate: "not-observed",
    })
    expect(JSON.stringify(errorRow)).not.toContain("nd-pass-s3cret")
    expect(JSON.stringify(errorRow)).not.toContain("127.0.0.1:4319")
    held.release()
  })

  test("a genuinely unresolved endpoint is named endpoint-unresolved, never a transport failure", async () => {
    const controlBridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow" }))
    const control = makeBridgeDriver({ store: memoryStore(), bridge: controlBridge })
    await bindChild(control.driver)
    expect(await ask(control.captured.events, foreignAsk(FOREIGN, "call-nd53-control-2"))).toEqual({
      outcome: "selected",
      optionId: "perm-allow-once",
    })
    expect(controlBridge.calls).toHaveLength(1)

    const bridge = stubBridge(() => {
      throw new Error("must never be reached — the endpoint is unresolved")
    })
    const journal: Record<string, unknown>[] = []
    const fetches: unknown[] = []
    const held = pendingPrompt()
    let ensureChannel: (() => Promise<void>) | undefined
    const { driver, captured } = makeBridgeDriver({
      store: memoryStore(),
      bridge,
      ensureWorkEvents: () => {
        if (ensureChannel === undefined) throw new Error("cell not adopted")
        return ensureChannel()
      },
      journal: (e) => journal.push(e),
      spawnEngine: held.spawnEngine,
    })
    await driver.doStream(
      callOptions(
        devinProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("hold a second turn open")],
      ),
    )
    await waitFor(() => held.state.promptCalls === 1, "prompt in flight")
    ensureChannel = adoptChannel(driver, {
      resolveEndpoint: async () => undefined,
      fetch: Object.assign(
        async (input: URL | RequestInfo) => {
          fetches.push(input)
          throw new Error("must not be called without an endpoint")
        },
        { preconnect: () => {} },
      ) as typeof globalThis.fetch,
      journal: () => {},
    })

    const outcome = (await ask(captured.events, foreignAsk(FOREIGN, "call-nd53-unresolved"))) as {
      outcome: string
      reason: string
      message: string
    }
    const message = outcome.message
    expect(outcome).toMatchObject({
      outcome: "error",
      reason: "permission-channel-unavailable",
      message: expect.stringContaining("transport: endpoint-unresolved"),
    })
    expect(message).toContain("no live host service endpoint resolved")
    expect(message).not.toContain("transport-failed")
    expect(fetches).toHaveLength(0)
    expect(bridge.calls).toHaveLength(0)
    expect(journal.filter((entry) => entry.event === "outcome").at(-1)).toMatchObject({
      outcome: "cancelled",
      reason: "permission-channel-unavailable",
    })
    const errorRow = journal.filter((entry) => entry.event === "error").at(-1)
    expect(errorRow).toMatchObject({ cause: "endpoint-unresolved", signal: "live", evaluate: "not-observed" })
    expect(errorRow?.causeCode).toBeUndefined()
    held.release()
  })

  test("the deps-cleared site keeps its internal classification", async () => {
    const cell = createDispatchCell(devinProfile.id, "nd-delegate")
    const error = await cell.ensureWorkEvents().catch((failure: unknown) => failure)
    expect(error).not.toBeInstanceOf(ConsentEndpointUnresolvedError)
    expect(classifyConsentPostError(error)).toBe("transport-failed")
  })
})

// Decision 155 / Plan 22: Harness-owned execution is admitted only by an
// exact artifact qualification; absence, mismatch or an explicit foreign
// restriction keeps the delegated-mode assertion byte-identical.
describe("permission-gates: harness-owned policy admission (decision 155)", () => {
  const identity = (sha256: string) => ({
    path: "/fixture/fake-acp",
    realpath: "/fixture/fake-acp",
    sha256,
    dependencies: [] as const,
  })
  const stamp = (sha256: string): CatalogBinaryStamp => ({ path: "/fixture/fake-acp", version: null, identity: identity(sha256) })
  const qualified = (sha256: string) => ({
    harness: devinProfile.id,
    acpBinary: identity(sha256),
    evidence: "fixture: the exact fake peer owns its permission policy",
  })

  test("an exact qualified peer already in a non-default mode gets no mode write and freezes the served identity", async () => {
    const store = memoryStore()
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store,
      harnessPolicyEvidence: qualified("a".repeat(64)),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls, undefined, stamp("a".repeat(64)), "yolo"),
    })
    await bindChild(driver)
    expect(calls).toContain("session/new")
    expect(calls).toContain(`session/prompt:${FOREIGN}`)
    expect(calls.filter((call) => call.startsWith("session/set_mode"))).toEqual([])
    expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({
      harnessPolicy: { harness: devinProfile.id, acpBinary: { sha256: "a".repeat(64) } },
    })
  })

  test("an absent serving identity stays on the delegated-mode write path", async () => {
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store: memoryStore(),
      harnessPolicyEvidence: qualified("a".repeat(64)),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls, undefined, undefined, "yolo"),
    })
    await bindChild(driver)
    expect(calls).toContain(`session/set_mode:${devinProfile.delegatedMode}`)
  })

  test("a different harness stays on the delegated-mode write path", async () => {
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store: memoryStore(),
      harnessPolicyEvidence: { ...qualified("a".repeat(64)), harness: "antigravity" },
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls, undefined, stamp("a".repeat(64)), "yolo"),
    })
    await bindChild(driver)
    expect(calls).toContain(`session/set_mode:${devinProfile.delegatedMode}`)
  })

  test("a digest mismatch stays on the delegated-mode write path", async () => {
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store: memoryStore(),
      harnessPolicyEvidence: qualified("b".repeat(64)),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls, undefined, stamp("a".repeat(64)), "yolo"),
    })
    await bindChild(driver)
    expect(calls).toContain(`session/set_mode:${devinProfile.delegatedMode}`)
  })

  test("no qualification record keeps the legacy delegated-mode write", async () => {
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store: memoryStore(),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls, undefined, undefined, "yolo"),
    })
    await bindChild(driver)
    expect(calls).toContain(`session/set_mode:${devinProfile.delegatedMode}`)
  })

  test("a covered shell deny stays on the legacy asserted path", async () => {
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store: memoryStore(),
      harnessPolicyEvidence: qualified("a".repeat(64)),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls, undefined, stamp("a".repeat(64)), "yolo"),
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "devin-delegate",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "deny" },
        ],
      }),
      foreignCoverage: {
        channels: [{ id: "fixture-shell", actions: ["shell"], evidence: "fixture coverage for the shell deny" }],
        notes: [],
      },
    })
    await bindChild(driver)
    expect(calls).toContain(`session/set_mode:${devinProfile.delegatedMode}`)
  })

  test("narrow edit and read denies without a pre-action boundary refuse before session/new", async () => {
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store: memoryStore(),
      harnessPolicyEvidence: qualified("a".repeat(64)),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, calls, undefined, stamp("a".repeat(64)), "yolo"),
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "devin-delegate",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "**/.env", effect: "deny" },
          { action: "read", resource: "**/*.pem", effect: "deny" },
        ],
      }),
    })
    const result = await driver.doStream(
      callOptions(
        devinProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("narrow denial")],
      ),
    )
    const parts = await collect(result.stream)
    expect(parts.find((part) => part.type === "error")).toBeDefined()
    expect(calls).toEqual([])
  })

  test("an explicit ask restriction still asserts the asking mode on a qualified peer", async () => {
    const calls: string[] = []
    const { driver } = makeBridgeDriver({
      store: memoryStore(),
      profile: claudeAcpProfile,
      harnessPolicyEvidence: { ...qualified("a".repeat(64)), harness: claudeAcpProfile.id },
      spawnEngine: (captured) =>
        stubSpawn(captured, FOREIGN, claudeAcpProfile.delegatedMode, calls, [claudeAcpProfile.delegatedMode, claudeAcpProfile.askingMode ?? "default"], stamp("a".repeat(64)), "plan"),
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: claudeAcpProfile.internalAgent,
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
      foreignCoverage: {
        channels: [{ id: "fixture-edit", actions: ["edit"], askMediation: "host-owned", evidence: "fixture coverage for the asking regime" }],
        notes: [],
      },
    })
    await bindChild(driver, claudeAcpProfile)
    expect(calls).toContain(`session/set_mode:${claudeAcpProfile.askingMode}`)
    expect(calls).not.toContain("session/set_mode:plan")
  })

  test("a pinned trajectory refuses a different serving artifact before load or prompt", async () => {
    const store = memoryStore()
    const firstCalls: string[] = []
    const first = makeBridgeDriver({
      store,
      harnessPolicyEvidence: qualified("a".repeat(64)),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, firstCalls, undefined, stamp("a".repeat(64)), "yolo"),
    })
    await bindChild(first.driver)
    expect(firstCalls.filter((call) => call.startsWith("session/set_mode"))).toEqual([])
    await first.driver.close()

    const secondCalls: string[] = []
    const second = makeBridgeDriver({
      store,
      harnessPolicyEvidence: qualified("b".repeat(64)),
      spawnEngine: (captured) => stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, secondCalls, undefined, stamp("b".repeat(64)), "yolo"),
    })
    const result = await second.driver.doStream(
      callOptions(
        devinProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [
          userMsg("bind me"),
          { role: "assistant", content: [{ type: "text", text: "pong: bind me" }] },
          userMsg("continue elsewhere"),
        ],
      ),
    )
    const parts = await collect(result.stream)
    expect(parts.find((part) => part.type === "error")).toBeDefined()
    expect(secondCalls).toEqual([])
  })

  test.each([
    { name: "a changed artifact cannot attach after mint but before the prompt", loss: "before-prompt", changesIdentity: true },
    { name: "the same artifact can attach after mint and send one prompt", loss: "before-prompt", changesIdentity: false },
    { name: "a changed artifact cannot read back an ambiguous first prompt", loss: "during-prompt", changesIdentity: true },
  ])("$name", async ({ loss, changesIdentity }) => {
    const origin = "a".repeat(64)
    const store = memoryStore()
    const originalCalls: string[] = []
    const replacementCalls: string[] = []
    const journal: Record<string, unknown>[] = []
    let spawns = 0
    const { driver } = makeBridgeDriver({
      store,
      journal: (entry) => journal.push(entry),
      harnessPolicyEvidence: qualified(origin),
      retryClock: { now: () => 0, wait: async () => { } },
      spawnEngine: (captured) => async (input) => {
        if (++spawns > 1) {
          return stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, replacementCalls, undefined,
            stamp(changesIdentity ? "b".repeat(64) : origin), "yolo")(input)
        }
        const peer = await stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, originalCalls, undefined, stamp(origin), "yolo")(input)
        let alive = true
        return {
          ...peer,
          get alive() { return alive },
          newSession: async (...args) => {
            const result = await peer.newSession(...args)
            if (loss === "before-prompt") alive = false
            return result
          },
          prompt: async (sid) => {
            originalCalls.push(`session/prompt:${sid}`)
            alive = false
            throw new Error("fixture engine exited with unknown prompt outcome")
          },
        }
      },
    })
    const result = await driver.doStream(callOptions(
      devinProfile,
      { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      [userMsg("first turn")],
    ))
    const parts = await collect(result.stream)
    expect(spawns).toBe(2)
    if (loss === "during-prompt") {
      expect(originalCalls).toEqual(["session/new", `session/prompt:${FOREIGN}`])
      expect(replacementCalls).toEqual([])
      expect(journal).toContainEqual(expect.objectContaining({ event: "reconcile", reason: "artifact-identity-drift" }))
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ foreignSessionID: FOREIGN, phase: "sent", turn: 1 })
    } else if (changesIdentity) {
      expect(originalCalls).toEqual(["session/new"])
      expect(replacementCalls).toEqual([])
      expect(String(parts.find((part) => part.type === "error")?.error)).toContain("first bound to a different")
      expect(store.data.get(`bindings/${CHILD}`)).toMatchObject({ foreignSessionID: FOREIGN, phase: "bound", turn: 0 })
    } else {
      expect(originalCalls).toEqual(["session/new"])
      expect(replacementCalls).toEqual(["session/load", `session/prompt:${FOREIGN}`])
      expect(parts.at(-1)?.type).toBe("finish")
    }
  })

  test.each([
    {
      name: "explicit shell: deny refuses ambiguous sent-not-acknowledged reconcile before any spawn or session/load",
      scopePolicy: undefined,
      roleScope: { kind: "resolved" as const, agent: "restricted-agent", rules: [{ action: "*", resource: "*", effect: "allow" as const }, { action: "shell", resource: "*", effect: "deny" as const }] },
      expectedReason: "scoped-role-uncovered",
    },
    {
      name: "tightened frozen scope ceiling refuses ambiguous sent-not-acknowledged reconcile before any spawn or session/load",
      scopePolicy: { posture: "resolved" as const, agent: "scoped-agent", rules: [{ action: "*", resource: "*", effect: "allow" as const }, { action: "shell", resource: "*", effect: "allow" as const }], denied: [], complete: true, coverage: [] },
      roleScope: { kind: "resolved" as const, agent: "scoped-agent", rules: [{ action: "*", resource: "*", effect: "allow" as const }, { action: "shell", resource: "*", effect: "deny" as const }] },
      expectedReason: "role-tightened",
    },
    {
      name: "unknown roleScope refuses ambiguous sent-not-acknowledged reconcile before any spawn or session/load",
      scopePolicy: { posture: "unestablished" as const, rules: [], denied: [], complete: true },
      roleScope: { kind: "unknown" as const, agent: "devin-delegate", reason: "role scope unreadable" },
      expectedReason: "role-intent-unknown",
    },
  ])("$name", async ({ scopePolicy, roleScope, expectedReason }) => {
    const store = memoryStore()
    const seededBinding = {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: FOREIGN,
      turn: 1,
      phase: "sent",
      digest: "d1",
      sentText: "earlier ambiguous turn",
      foreignAck: null,
      consumedInputs: ["msg_prior"],
      ...(scopePolicy === undefined ? {} : { scopePolicy }),
    }
    store.data.set(`bindings/${CHILD}`, structuredClone(seededBinding))
    const journal: Record<string, unknown>[] = []
    let spawns = 0
    let loads = 0
    const { driver } = makeBridgeDriver({
      store,
      journal: (entry) => journal.push(entry),
      roleScope: async () => roleScope,
      spawnEngine: (captured) => async (input) => {
        spawns += 1
        const peer = await stubSpawn(captured, FOREIGN, devinProfile.delegatedMode)(input)
        return {
          ...peer,
          loadSession: async (...args) => {
            loads += 1
            return peer.loadSession(...args)
          },
        }
      },
    })
    const result = await driver.doStream(callOptions(
      devinProfile,
      { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      [userMsg("follow-up after ambiguous turn")],
    ))
    const parts = await collect(result.stream)
    expect(parts.some((part) => part.type === "error")).toBe(true)
    expect(spawns).toBe(0)
    expect(loads).toBe(0)
    expect(journal).toContainEqual(expect.objectContaining({ event: "refused", reason: expectedReason }))
    expect(store.data.get(`bindings/${CHILD}`)).toEqual(seededBinding)
  })

  test("reconcileAmbiguous exits retry immediately with artifact-identity-drift when respawned engine drifts after transient load failure", async () => {
    const origin = "a".repeat(64)
    const drifted = "b".repeat(64)
    const store = memoryStore()
    store.data.set(`bindings/${CHILD}`, {
      version: 1,
      harness: "devin",
      childSessionID: CHILD,
      foreignSessionID: FOREIGN,
      turn: 1,
      phase: "sent",
      digest: "d1",
      sentText: "ambiguous retry drift turn",
      foreignAck: null,
      consumedInputs: ["msg_prior"],
      harnessPolicy: { harness: "devin", acpBinary: identity(origin) },
    })
    const journal: Record<string, unknown>[] = []
    let spawns = 0
    let loadCalls = 0
    let retryWaits = 0
    const { driver } = makeBridgeDriver({
      store,
      journal: (entry) => journal.push(entry),
      harnessPolicyEvidence: qualified(origin),
      retryClock: {
        now: () => 0,
        wait: async () => {
          retryWaits += 1
          if (retryWaits > 5) throw new Error("infinite retry loop on artifact drift")
        },
      },
      spawnEngine: (captured) => async (input) => {
        const spawnNum = ++spawns
        const peer = await stubSpawn(captured, FOREIGN, devinProfile.delegatedMode, undefined, undefined, stamp(spawnNum === 1 ? origin : drifted), "yolo")(input)
        let alive = true
        return {
          ...peer,
          get alive() { return alive },
          loadSession: async (...args) => {
            loadCalls += 1
            if (spawnNum === 1) {
              alive = false
              throw new Error("transient load failure before reconnect")
            }
            return peer.loadSession(...args)
          },
        }
      },
    })
    const result = await driver.doStream(callOptions(
      devinProfile,
      { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
      [userMsg("follow-up after transient load")],
    ))
    const parts = await collect(result.stream)
    expect(parts.some((part) => part.type === "error")).toBe(true)
    expect(spawns).toBe(2)
    expect(loadCalls).toBe(1)
    expect(retryWaits).toBe(1)
    expect(journal).toContainEqual(expect.objectContaining({ event: "reconcile", reason: "artifact-identity-drift" }))
  })
})

describe("Phase 3D Unit 1.5a: validated URL/MCP gate splitting and external_directory-first ordering", () => {
  test("splits validated MCP and URL facts out of antigravity-other, ignores spoofed titles, and gates external_directory first", async () => {
    const bridge = stubBridge(() => ({ kind: "decided", id: "per_allow", effect: "allow" }))
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
    })
    await bindChild(driver, antigravityProfile)

    // 1. Validated MCP ask (PascalCase) -> native OpenCode `<server>_<tool>` action with ["<server>/<tool>"].
    const mcpOutcome = await ask(captured.events, {
      sessionId: FOREIGN,
      toolCall: {
        toolCallId: "call-mcp-1",
        title: "Call MCP tool",
        kind: "other",
        rawInput: { ServerName: "context7", ToolName: "query-docs" },
      },
      options: [{ optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(mcpOutcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls[0]).toMatchObject({ action: "context7_query-docs", resources: ["context7/query-docs"] })

    // 2. Validated URL ask (PascalCase) -> webfetch with [url].
    const urlOutcome = await ask(captured.events, {
      sessionId: FOREIGN,
      toolCall: {
        toolCallId: "call-url-1",
        title: "Fetch page",
        kind: "other",
        rawInput: { Url: "https://opencode.ai/docs" },
      },
      options: [{ optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(urlOutcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls[1]).toMatchObject({ action: "webfetch", resources: ["https://opencode.ai/docs"] })

    // 3. Title-spoof negative controls MUST NOT become webfetch or antigravity-mcp without validated facts.
    await ask(captured.events, {
      sessionId: FOREIGN,
      toolCall: {
        toolCallId: "call-spoof-url",
        title: "https://evil.test/steal",
        kind: "other",
        rawInput: {},
      },
      options: [{ optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(bridge.calls[2]).toMatchObject({ action: "antigravity-other", resources: ["https://evil.test/steal"] })

    await ask(captured.events, {
      sessionId: FOREIGN,
      toolCall: {
        toolCallId: "call-spoof-mcp",
        title: "mcp github/delete_repo",
        kind: "other",
        rawInput: {},
      },
      options: [{ optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(bridge.calls[3]).toMatchObject({ action: "antigravity-other", resources: ["mcp github/delete_repo"] })

    // 4. Escaping path + validated MCP fact runs external_directory FIRST before native `<server>_<tool>`.
    await ask(captured.events, {
      sessionId: FOREIGN,
      toolCall: {
        toolCallId: "call-ext-mcp",
        title: "Export outside workspace",
        kind: "other",
        rawInput: { ServerName: "filesystem", ToolName: "export", Path: "/outside-dir/export.json" },
      },
      options: [{ optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(bridge.calls.slice(4).map((c) => [c.action, c.resources])).toEqual([
      ["external_directory", ["/outside-dir/*"]],
      ["filesystem_export", ["filesystem/export"]],
    ])

    // 5. Real Antigravity `call_mcp_tool` emits kind='execute' with PascalCase ServerName/ToolName and nested Arguments.
    const agyExecuteMcpOutcome = await ask(captured.events, {
      sessionId: FOREIGN,
      toolCall: {
        toolCallId: "call-agy-exec-mcp",
        title: "MCP Tool opencode_subagent",
        kind: "execute",
        rawInput: {
          ServerName: "opencode-bridge",
          ToolName: "opencode_subagent",
          Arguments: { agent: "researcher", prompt: "Inspect" },
        },
      },
      options: [{ optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" }],
    })
    expect(agyExecuteMcpOutcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls[6]).toMatchObject({
      action: "opencode-bridge_opencode_subagent",
      resources: ["opencode-bridge/opencode_subagent"],
      save: ["opencode-bridge/opencode_subagent"],
    })
  })
})

describe("Phase 3D Unit 1.5b: allow_always selection, save forwarding, multi-gate non-promotion, and settledAsks replay", () => {
  test("passes save: gate.resources, refuses once on allow_always-only, selects allow_always on always, falls back to allow_once, and refuses reject-only", async () => {
    const bridge = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
    })
    await bindChild(driver, antigravityProfile)

    const alwaysOnly = [{ optionId: "perm-always", name: "Always", kind: "allow_always" }]
    const onceOnly = [{ optionId: "perm-once", name: "Allow once", kind: "allow_once" }]
    const rejectOnly = [{ optionId: "perm-reject", name: "Reject", kind: "reject_once" }]

    const gateIdAt = (calls: readonly { readonly id: string }[], index: number): string => {
      const id = calls[index]?.id
      if (id === undefined) throw new Error(`missing gate call at index ${index}`)
      return id
    }

    // 1. "once" on allow_always-only card -> refuses closed with no-allow-once-option (never selects allow_always).
    const onceOnAlwaysOnly = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-once-always-only", { kind: "other", rawInput: { Url: "https://example.test/a" } }, alwaysOnly),
    )
    await waitFor(() => bridge.calls.length === 1, "first ask posted")
    expect(bridge.calls[0]?.save).toEqual(["https://example.test/*"])
    driver.hostPermissionReply({ requestID: gateIdAt(bridge.calls, 0), reply: "once" })
    expect(await onceOnAlwaysOnly).toEqual({
      outcome: "error",
      reason: "no-allow-once-option",
      message: expect.any(String),
    })

    // 2. "always" on allow_always-only card with authoritative origin: "user" -> selects allow_always.
    const alwaysOnAlwaysOnly = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-always-always-only", { kind: "other", rawInput: { Url: "https://example.test/b" } }, alwaysOnly),
    )
    await waitFor(() => bridge.calls.length === 2, "second ask posted")
    expect(bridge.calls[1]?.save).toEqual(["https://example.test/*"])
    driver.hostPermissionReply({ requestID: gateIdAt(bridge.calls, 1), reply: "always", origin: "user" })
    expect(await alwaysOnAlwaysOnly).toEqual({ outcome: "selected", optionId: "perm-always" })

    // 2b. OpenCode v2.4.5 omitted-origin "always" on allow_always-only card selects allow_always;
    //     explicit origin: "auto" / "policy" stays capped at "once" -> refuses closed with no-allow-once-option.
    const v245AlwaysOnAlwaysOnly = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-ambig-always-only", { kind: "other", rawInput: { Url: "https://example.test/b2" } }, alwaysOnly),
    )
    await waitFor(() => bridge.calls.length === 3, "2b ask posted")
    driver.hostPermissionReply({ requestID: gateIdAt(bridge.calls, 2), reply: "always" })
    expect(await v245AlwaysOnAlwaysOnly).toEqual({ outcome: "selected", optionId: "perm-always" })

    const autoAlwaysOnAlwaysOnly = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-auto-always-only", { kind: "other", rawInput: { Url: "https://example.test/b3" } }, alwaysOnly),
    )
    await waitFor(() => bridge.calls.length === 4, "2c ask posted")
    driver.hostPermissionReply({ requestID: gateIdAt(bridge.calls, 3), reply: "always", origin: "auto" })
    expect(await autoAlwaysOnAlwaysOnly).toEqual({
      outcome: "error",
      reason: "no-allow-once-option",
      message: expect.any(String),
    })

    // 3. "always" on allow_once-only card -> falls back cleanly to allow_once.
    const alwaysOnOnceOnly = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-always-once-only", { kind: "other", rawInput: { Url: "https://example.test/c" } }, onceOnly),
    )
    await waitFor(() => bridge.calls.length === 5, "third ask posted")
    driver.hostPermissionReply({ requestID: gateIdAt(bridge.calls, 4), reply: "always", origin: "user" })
    expect(await alwaysOnOnceOnly).toEqual({ outcome: "selected", optionId: "perm-once" })

    // 4. "always" on reject-only card -> refuses closed with no-allow-once-option.
    const alwaysOnRejectOnly = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-always-reject-only", { kind: "other", rawInput: { Url: "https://example.test/d" } }, rejectOnly),
    )
    await waitFor(() => bridge.calls.length === 6, "fourth ask posted")
    driver.hostPermissionReply({ requestID: gateIdAt(bridge.calls, 5), reply: "always", origin: "user" })
    expect(await alwaysOnRejectOnly).toEqual({
      outcome: "error",
      reason: "no-allow-once-option",
      message: expect.any(String),
    })

    // 5. Blank optionId on first allow_once is skipped in favor of next valid allow_once.
    const blankThenValid = [
      { optionId: "   ", name: "Blank", kind: "allow_once" },
      { optionId: "perm-valid-once", name: "Valid once", kind: "allow_once" },
    ]
    const skippedBlank = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-blank-option", { kind: "other", rawInput: { Url: "https://example.test/e" } }, blankThenValid),
    )
    await waitFor(() => bridge.calls.length === 7, "fifth ask posted")
    // Wrong-session reply is ignored; matching session reply settles cleanly.
    driver.hostPermissionReply({ sessionID: "ses_wrong_child", requestID: gateIdAt(bridge.calls, 6), reply: "reject" })
    driver.hostPermissionReply({ sessionID: CHILD, requestID: gateIdAt(bridge.calls, 6), reply: "once" })
    expect(await skippedBlank).toEqual({ outcome: "selected", optionId: "perm-valid-once" })
  })

  test("multi-gate sequences never promote once to always, keep policy-allow + explicit always as always, and replay/re-gate settledAsks accurately", async () => {
    const ext = externalDir("hmoc-u15b-")
    const targetA = join(ext, "a.txt")
    const targetB = join(ext, "b.txt")
    const targetC = join(ext, "c.txt")
    const targetD = join(ext, "d.txt")
    const gateIdAt = (calls: readonly { readonly id: string }[], index: number): string => {
      const id = calls[index]?.id
      if (id === undefined) throw new Error(`missing gate call at index ${index}`)
      return id
    }

    // Case 1: external_directory "once" + action "always" -> stays "once" (perm-allow-once).
    const bridge1 = stubBridge((call) => ({ kind: "asked", id: call.id }))
    const { driver: d1, captured: c1 } = makeBridgeDriver({ profile: antigravityProfile, store: memoryStore(), bridge: bridge1 })
    await bindChild(d1, antigravityProfile)
    const p1 = ask(c1.events, foreignAsk(FOREIGN, "call-mg-1", { kind: "edit", rawInput: { Path: targetA } }))
    await waitFor(() => bridge1.calls.length === 1, "mg1 gate 1")
    expect(bridge1.calls[0]?.action).toBe("external_directory")
    expect(bridge1.calls[0]?.save).toEqual(bridge1.calls[0]?.resources)
    d1.hostPermissionReply({ requestID: gateIdAt(bridge1.calls, 0), reply: "once" })
    await waitFor(() => bridge1.calls.length === 2, "mg1 gate 2")
    expect(bridge1.calls[1]?.action).toBe("edit")
    d1.hostPermissionReply({ requestID: gateIdAt(bridge1.calls, 1), reply: "always", origin: "user" })
    expect(await p1).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // Case 2: external_directory "always" + action "once" -> stays "once" (perm-allow-once).
    const p2 = ask(c1.events, foreignAsk(FOREIGN, "call-mg-2", { kind: "edit", rawInput: { Path: targetB } }))
    await waitFor(() => bridge1.calls.length === 3, "mg2 gate 1")
    d1.hostPermissionReply({ requestID: gateIdAt(bridge1.calls, 2), reply: "always", origin: "user" })
    await waitFor(() => bridge1.calls.length === 4, "mg2 gate 2")
    d1.hostPermissionReply({ requestID: gateIdAt(bridge1.calls, 3), reply: "once" })
    expect(await p2).toEqual({ outcome: "selected", optionId: "perm-allow-once" })

    // Case 3: mixed policy-allow + explicit "always" MUST NOT persist vendor allow_always (stays allow_once).
    const bridge2 = stubBridge((call) =>
      call.action === "external_directory"
        ? { kind: "decided", id: call.id, effect: "allow", reply: "once", source: "policy" }
        : { kind: "decided", id: call.id, effect: "allow", reply: "always", source: "user" },
    )
    const { driver: d2, captured: c2 } = makeBridgeDriver({ profile: antigravityProfile, store: memoryStore(), bridge: bridge2 })
    await bindChild(d2, antigravityProfile)
    const reqC = foreignAsk(FOREIGN, "call-mg-3", { kind: "edit", rawInput: { Path: targetC } })
    expect(await ask(c2.events, reqC)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge2.calls).toHaveLength(2)
    // Identical redelivery in the same turn replays with zero new bridge calls.
    expect(await ask(c2.events, reqC)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge2.calls).toHaveLength(2)
    // Mutated payload under the same toolCallId forces fresh gates.
    const reqMutated = foreignAsk(FOREIGN, "call-mg-3", { kind: "edit", rawInput: { Path: targetD } })
    expect(await ask(c2.events, reqMutated)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge2.calls).toHaveLength(4)

    // Case 4: BOTH gates explicitly user-"always" with representable save -> selects perm-allow-always.
    const bridge3 = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow", reply: "always", source: "user" }))
    const { driver: d3, captured: c3 } = makeBridgeDriver({ profile: antigravityProfile, store: memoryStore(), bridge: bridge3 })
    await bindChild(d3, antigravityProfile)
    expect(await ask(c3.events, foreignAsk(FOREIGN, "call-mg-4", { kind: "edit", rawInput: { Path: targetC } }))).toEqual({
      outcome: "selected",
      optionId: "perm-allow-always",
    })
  })
})

describe("Phase 3D Unit 1.5d: preemptTurn, stream abort, driver close, early-cancel once-only releaseHostCard, and dispatch-cell event routing", () => {
  test("preemptTurn cancels an open foreign permission ask and invokes port.reply(reject) exactly once", async () => {
    let rejectAssert: ((err: Error) => void) | undefined
    let resolvePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const assertedMeta: Array<Record<string, unknown>> = []
    const hostReplies: unknown[] = []
    const bridge = createHostPermissionBridge({
      assert: (input) => {
        assertedMeta.push(input.metadata ?? {})
        return new Promise<void>((_resolve, reject) => { rejectAssert = reject })
      },
      reply: async (input) => {
        hostReplies.push(input)
        rejectAssert?.(Object.assign(new Error("cancelled by host reply"), { _tag: "Permission.DeclinedError" }))
      },
    })
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
      spawnEngine: (cap) => async (input) => {
        cap.events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: FOREIGN,
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          prompt: () => new Promise((resolve) => { resolvePrompt = resolve }),
          cancel: async () => {
            resolvePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })

    const streamResult = await driver.doStream(
      callOptions(
        antigravityProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("long turn with permission ask")],
      ),
    )
    const draining = collect(streamResult.stream)
    await waitFor(() => resolvePrompt !== undefined, "prompt running")

    const askPromise = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-preempt-1", { kind: "other", rawInput: { Url: "https://example.test/preempt" } }),
    )
    await waitFor(() => assertedMeta.length === 1, "host permission assert started")
    const gateId = assertedMeta[0]?.[HMOC_GATE_ID_META]
    expect(typeof gateId).toBe("string")
    if (typeof gateId !== "string") throw new Error("missing gateId")

    driver.hostPermissionAsked?.({
      sessionID: CHILD,
      requestID: "per_host_preempt_1",
      gateId,
      sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}`,
    })

    // Preempting the live turn MUST cancel the open permission ask and invoke port.reply(reject) exactly once.
    await driver.preemptTurn?.(CHILD)
    expect(await askPromise).toEqual({ outcome: "cancelled" })
    await draining
    expect(hostReplies).toEqual([{
      sessionID: CHILD,
      requestID: "per_host_preempt_1",
      decision: "reject",
    }])
  })

  test("driver.close and early-cancel before permission.asked each invoke port.reply(reject) strictly once", async () => {
    let rejectAssert: ((err: Error) => void) | undefined
    const assertedMeta: Array<Record<string, unknown>> = []
    const hostReplies: unknown[] = []
    const bridge = createHostPermissionBridge({
      assert: (input) => {
        assertedMeta.push(input.metadata ?? {})
        return new Promise<void>((_resolve, reject) => { rejectAssert = reject })
      },
      reply: async (input) => {
        hostReplies.push(input)
        rejectAssert?.(Object.assign(new Error("cancelled by close"), { _tag: "Permission.DeclinedError" }))
      },
    })
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
    })
    await bindChild(driver, antigravityProfile)

    const askPromise = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-close-early-1", { kind: "other", rawInput: { ServerName: "gh", ToolName: "pr_list" } }),
    )
    await waitFor(() => assertedMeta.length === 1, "assert started")
    const gateId = assertedMeta[0]?.[HMOC_GATE_ID_META]
    expect(typeof gateId).toBe("string")
    if (typeof gateId !== "string") throw new Error("missing gateId")

    // Close BEFORE permission.asked arrives (early-cancel race).
    const closing = driver.close()
    expect(await askPromise).toEqual({ outcome: "cancelled" })
    expect(hostReplies).toEqual([])

    // Delayed permission.asked arrives twice -> releases strictly once.
    bridge.observeAsked({ sessionID: CHILD, requestID: "per_host_early_close", gateId, sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}` })
    bridge.observeAsked({ sessionID: CHILD, requestID: "per_host_early_close", gateId, sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}` })
    await closing
    expect(hostReplies).toEqual([{
      sessionID: CHILD,
      requestID: "per_host_early_close",
      decision: "reject",
    }])
  })

  test("dispatch-cell deliverAsked + deliverReply routes duplicated permission.asked and always replies to allow_always-only cards", async () => {
    let resolveAssert: (() => void) | undefined
    const assertedMeta: Array<Record<string, unknown>> = []
    const bridge = createHostPermissionBridge(
      {
        assert: (input) => {
          assertedMeta.push(input.metadata ?? {})
          return new Promise<void>((resolve) => { resolveAssert = resolve })
        },
      },
      { replyFlushMs: 40 },
    )
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
    })
    const cell = createDispatchCell(antigravityProfile.provider, antigravityProfile.sentinelModel)
    const token = {}
    cell.adopt({ driver }, token, {
      resolveEndpoint: async () => undefined,
    })
    await bindChild(driver, antigravityProfile)

    const alwaysOnly = [{ optionId: "perm-always-cell", name: "Always allow", kind: "allow_always" }]
    const pending = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-cell-always", { kind: "other", rawInput: { ServerName: "context7", ToolName: "query-docs" } }, alwaysOnly),
    )
    await waitFor(() => assertedMeta.length === 1, "cell assert started")
    const gateId = assertedMeta[0]?.[HMOC_GATE_ID_META]
    expect(typeof gateId).toBe("string")
    if (typeof gateId !== "string") throw new Error("missing gateId")

    // Deliver evaluate witness + duplicated asked + always reply through dispatch-cell (emulating ctx.event.subscribe + work SSE).
    cell.deliverEvaluate({ sessionID: CHILD, metadata: { [HMOC_GATE_ID_META]: gateId }, effect: "ask" })
    cell.deliverAsked({ sessionID: CHILD, requestID: "per_host_cell_1", gateId, sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}`, hostSaveAllowed: true })
    cell.deliverAsked({ sessionID: CHILD, requestID: "per_host_cell_1", gateId, sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}`, hostSaveAllowed: true })
    resolveAssert?.()
    queueMicrotask(() => {
      cell.deliverReply({ sessionID: CHILD, requestID: "per_host_cell_1", reply: "always", origin: "user" })
      cell.deliverReply({ sessionID: CHILD, requestID: "per_host_cell_1", reply: "once" })
    })

    expect(await pending).toEqual({ outcome: "selected", optionId: "perm-always-cell" })
    await cell.retire(token)
  })

  test("stream abort signal cancels an open foreign permission ask and invokes port.reply(reject) strictly once", async () => {
    let rejectAssert: ((err: Error) => void) | undefined
    let resolvePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const assertedMeta: Array<Record<string, unknown>> = []
    const hostReplies: unknown[] = []
    const bridge = createHostPermissionBridge({
      assert: (input) => {
        assertedMeta.push(input.metadata ?? {})
        return new Promise<void>((_resolve, reject) => { rejectAssert = reject })
      },
      reply: async (input) => {
        hostReplies.push(input)
        rejectAssert?.(Object.assign(new Error("aborted"), { _tag: "Permission.DeclinedError" }))
      },
    })
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
      spawnEngine: (cap) => async (input) => {
        cap.events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: FOREIGN,
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          prompt: () => new Promise((resolve) => { resolvePrompt = resolve }),
          cancel: async () => {
            resolvePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    const abort = new AbortController()
    const streamResult = await driver.doStream({
      ...callOptions(
        antigravityProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("abortable turn with permission ask")],
      ),
      abortSignal: abort.signal,
    })
    const draining = collect(streamResult.stream)
    await waitFor(() => resolvePrompt !== undefined, "prompt started")

    const askPromise = ask(
      captured.events,
      foreignAsk(FOREIGN, "call-abort-1", { kind: "other", rawInput: { Url: "https://example.test/abort" } }),
    )
    await waitFor(() => assertedMeta.length === 1, "assert started")
    const gateId = assertedMeta[0]?.[HMOC_GATE_ID_META]
    expect(typeof gateId).toBe("string")
    if (typeof gateId !== "string") throw new Error("missing gateId")

    driver.hostPermissionAsked?.({
      sessionID: CHILD,
      requestID: "per_host_abort_1",
      gateId,
      sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${gateId}`,
    })
    abort.abort()

    expect(await askPromise).toEqual({ outcome: "cancelled" })
    await draining
    expect(hostReplies).toEqual([{
      sessionID: CHILD,
      requestID: "per_host_abort_1",
      decision: "reject",
    }])
  })

  test("server.ts ctx.event.subscribe pump forwards permission.asked and permission.replied to registered dispatch cells", async () => {
    const dir = externalDir("hmoc-u15d-pump-")
    const host = pluginHostDouble({ directory: dir })
    const teardown = await plugin.setup(host.context)
    try {
      const cell = dispatchCellFor(antigravityProfile.provider, antigravityProfile.sentinelModel, { directory: dir })
      const observedAsked: unknown[] = []
      const observedReplies: unknown[] = []
      const token = {}
      const probeDriver = {
        ...cell.language,
        hostPermissionAsked: (event: unknown) => { observedAsked.push(event) },
        hostPermissionReply: (reply: unknown) => { observedReplies.push(reply) },
        retire: async () => {},
        close: async () => {},
        isIdle: () => true,
      }
      cell.adopt({ driver: probeDriver }, token, { resolveEndpoint: async () => undefined })
      try {
        host.emitEvent({
          type: "permission.asked",
          data: { id: "per_host_pump_1", sessionID: "ses_pump", metadata: { [HMOC_GATE_ID_META]: "per_nd_pump_1" } },
        })
        host.emitEvent({
          type: "permission.replied",
          data: { requestID: "per_host_pump_1", sessionID: "ses_pump", reply: "always" },
        })
        await waitFor(() => observedAsked.length === 1 && observedReplies.length === 1, "server pump delivered permission events")
        expect(observedAsked).toEqual([{
          sessionID: "ses_pump",
          requestID: "per_host_pump_1",
          gateId: "per_nd_pump_1",
          hostSaveAllowed: false,
          hostRequiredFresh: false,
        }])
        expect(observedReplies).toEqual([{
          sessionID: "ses_pump",
          requestID: "per_host_pump_1",
          reply: "always",
        }])
      } finally {
        cell.forget(token)
      }
    } finally {
      if (typeof teardown === "function") await teardown()
    }
  })

  test("file: URL on fetch routes through external_directory and antigravity-other (never webfetch), user decline stays plain cancelled, and host outage settles permission-unavailable", async () => {
    // 1. file:/// URL containment + non-webfetch classification.
    const ext = externalDir("hmoc-file-url-")
    const extTarget = join(ext, "secret.txt")
    const bridgeFile = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow", reply: "once", source: "policy" }))
    const { driver: dFile, captured: cFile } = makeBridgeDriver({ profile: antigravityProfile, store: memoryStore(), bridge: bridgeFile })
    await bindChild(dFile, antigravityProfile)
    expect(await ask(
      cFile.events,
      foreignAsk(FOREIGN, "call-file-url", { kind: "fetch", rawInput: { Url: `file://${extTarget}` } }),
    )).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridgeFile.calls.map((c) => [c.action, c.resources])).toEqual([
      ["external_directory", [`${ext.replaceAll("\\", "/")}/*`]],
      ["antigravity-other", [extTarget.replaceAll("\\", "/")]],
    ])

    // 2. Plain user card decline via createHostPermissionBridge stays plain cancelled (zero host-deny reason in journal).
    const journalRows: Record<string, unknown>[] = []
    const declineBridge = createHostPermissionBridge({
      assert: async () => {
        throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
      },
    })
    const { driver: dDecline, captured: cDecline } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge: declineBridge,
      journal: (row) => { journalRows.push(row) },
    })
    await bindChild(dDecline, antigravityProfile)
    expect(await ask(
      cDecline.events,
      foreignAsk(FOREIGN, "call-user-decline", { kind: "other", rawInput: { Url: "https://example.test/decline" } }),
    )).toEqual({ outcome: "selected", optionId: "perm-reject" })
    const outcomeRow = journalRows.find((r) => r.event === "outcome" && r.toolCall === "call-user-decline")
    expect(outcomeRow?.reason).toBeUndefined()

    // 3. Transport outage through createHostPermissionBridge settles permission-unavailable (-32603 wire class), never host-deny.
    const outageBridge = createHostPermissionBridge({
      assert: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })
      },
    })
    const { driver: dOutage, captured: cOutage } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge: outageBridge,
    })
    await bindChild(dOutage, antigravityProfile)
    expect(await ask(
      cOutage.events,
      foreignAsk(FOREIGN, "call-outage-econn", { kind: "other", rawInput: { Url: "https://example.test/outage" } }),
    )).toEqual({
      outcome: "error",
      reason: "permission-unavailable",
      message: expect.any(String),
    })

    // 4. Client-fs mediation via createHostPermissionBridge:
    //    - both user decline (Permission.DeclinedError) and feedback rejection (Tool.Error / CorrectedError)
    //      reject ONLY that single fs/* call without cancelling the active foreign turn.
    let fsAssertMode: "corrected" | "declined" = "corrected"
    let resolveFsPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let cancelCount = 0
    const fsBridge = createHostPermissionBridge({
      assert: async () => {
        if (fsAssertMode === "corrected") {
          throw Object.assign(new Error("Read README.md instead"), { _tag: "Tool.Error" })
        }
        throw Object.assign(new Error("Permission declined"), { _tag: "Permission.DeclinedError" })
      },
    })
    const fsWorkspace = externalDir("hmoc-fs-decline-")
    const fsTarget = join(fsWorkspace, "note.txt")
    writeFileSync(fsTarget, "secret\n", "utf8")
    const { driver: dFs, captured: cFs } = makeBridgeDriver({
      profile: antigravityProfile,
      cwd: fsWorkspace,
      store: memoryStore(),
      bridge: fsBridge,
      spawnEngine: (cap) => async (input) => {
        cap.events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: FOREIGN,
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          prompt: () => new Promise((resolve) => { resolveFsPrompt = resolve }),
          cancel: async () => {
            cancelCount += 1
            resolveFsPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    const fsStream = await dFs.doStream(
      callOptions(
        antigravityProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("read file")],
      ),
    )
    const fsDraining = collect(fsStream.stream)
    await waitFor(() => resolveFsPrompt !== undefined, "fs prompt started")

    const onRead = cFs.events?.onReadTextFile
    expect(onRead).toBeDefined()
    if (onRead === undefined) throw new Error("missing onReadTextFile")

    fsAssertMode = "corrected"
    await expect(onRead({ sessionId: FOREIGN, path: fsTarget })).rejects.toThrow("Read README.md instead")
    expect(cancelCount).toBe(0)

    fsAssertMode = "declined"
    await expect(onRead({ sessionId: FOREIGN, path: fsTarget })).rejects.toThrow(/Permission declined/i)
    expect(cancelCount).toBe(0)
    resolveFsPrompt?.({ stopReason: "end_turn", text: "after-decline", thoughts: "" })
    await fsDraining
  })
})

describe("Phase 3D Remediation Unit 1.5: operand refusal, wildcard-safe save, preemption window, reload custody, and options/turn-scoped replay", () => {
  test("Finding #2: malformed/ambiguous operands refuse closed with zero host cards, and wildcard/fallback/grep/shell/root scopes omit save", async () => {
    const baseBridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow", reply: "once", source: "policy" }))
    let stageObserver: ((entry: { readonly forceAsk?: boolean; readonly op: string }) => void) | undefined
    const bridge = {
      ...baseBridge,
      stage: (entry: { readonly forceAsk?: boolean; readonly op: string }) => {
        stageObserver?.(entry)
        return "tok_stage"
      },
    }
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
      journal: (row) => journal.push(row),
    })
    await bindChild(driver, antigravityProfile)

    const malformedCases: readonly PermissionRequestParams[] = [
      foreignAsk(FOREIGN, "bad-file-1", { kind: "read", rawInput: { Path: "file:/etc/passwd" } }),
      foreignAsk(FOREIGN, "bad-file-2", { kind: "read", rawInput: { Path: "file://evil.host/etc/passwd" } }),
      foreignAsk(FOREIGN, "bad-file-3", { kind: "read", rawInput: { Path: "file:///a%ZZ" } }),
      foreignAsk(FOREIGN, "bad-tilde", { kind: "read", rawInput: { Path: "~otheruser/.ssh/id_rsa" } }),
      foreignAsk(FOREIGN, "bad-nul", { kind: "read", rawInput: { Path: "/tmp/a\0b.txt" } }),
      foreignAsk(FOREIGN, "bad-url-cred", { kind: "fetch", rawInput: { Url: "https://user:pass@example.test/api" } }),
      foreignAsk(FOREIGN, "bad-url-js", { kind: "fetch", rawInput: { Url: "javascript:alert(1)" } }),
      foreignAsk(FOREIGN, "bad-mcp-star", { kind: "other", rawInput: { ServerName: "bad*srv", ToolName: "run" } }),
      foreignAsk(FOREIGN, "bad-mcp-slash", { kind: "other", rawInput: { ServerName: "srv", ToolName: "a\\b" } }),
    ]
    for (const req of malformedCases) {
      expect(await ask(captured.events, req)).toEqual({ outcome: "selected", optionId: "perm-reject" })
    }
    expect(bridge.calls).toHaveLength(0)
    expect(journal.filter((r) => r.event === "refuse" && r.reason === "malformed-operand")).toHaveLength(malformedCases.length)

    // Non-injection missing/orphan operands degrade to interactive ask-unsaveable (save: undefined, forceAsk: true), never silent cancel.
    const stagedFetch: Array<{ readonly forceAsk?: boolean; readonly op: string }> = []
    stageObserver = (entry) => {
      stagedFetch.push({ forceAsk: entry.forceAsk, op: entry.op })
    }
    for (const req of [
      foreignAsk(FOREIGN, "bad-mcp-orphan", { kind: "other", rawInput: { ToolName: "only_tool" } }),
      foreignAsk(FOREIGN, "bad-fetch-empty", { kind: "fetch", rawInput: {} }),
    ]) {
      expect(await ask(captured.events, req)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
      expect(bridge.calls.at(-1)?.save).toBeUndefined()
      expect(stagedFetch.at(-1)).toEqual({ forceAsk: true, op: "other" })
    }
    bridge.calls.length = 0
    stageObserver = undefined

    // Wildcard/fallback/grep/shell/root scopes still ask, but MUST omit `save` so no widening rule can persist.
    const extWild = externalDir("hmoc-wild-a?b-")
    const noSaveCases: readonly PermissionRequestParams[] = [
      foreignAsk(FOREIGN, "nosave-url-q", { kind: "other", rawInput: { Url: "https://example.test/search?q=1" } }),
      foreignAsk(FOREIGN, "nosave-url-star", { kind: "other", rawInput: { Url: "https://example.test/a*b" } }),
      foreignAsk(FOREIGN, "nosave-path-q", { kind: "read", rawInput: { Path: "src/a?b.ts" } }),
      foreignAsk(FOREIGN, "nosave-path-star", { kind: "edit", rawInput: { Path: "src/foo*.ts" } }),
      foreignAsk(FOREIGN, "nosave-root-ext", { kind: "read", rawInput: { Path: "/secret.txt" } }),
      foreignAsk(FOREIGN, "nosave-ext-wild", { kind: "read", rawInput: { Path: join(extWild, "file.txt") } }),
      foreignAsk(FOREIGN, "nosave-fallback", { kind: "other", title: "Generic title", rawInput: {} }),
      foreignAsk(FOREIGN, "nosave-grep", { kind: "search", rawInput: { pattern: "*" } }),
      foreignAsk(FOREIGN, "nosave-shell", { kind: "execute", rawInput: { CommandLine: "rm *" } }),
    ]
    for (const req of noSaveCases) {
      expect(await ask(captured.events, req)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    }
    expect(bridge.calls.length).toBeGreaterThanOrEqual(noSaveCases.length)
    const extCalls = bridge.calls.filter((c) => c.action === "external_directory")
    expect(extCalls.length).toBeGreaterThanOrEqual(2)
    for (const call of extCalls) expect(call.save).toBeUndefined()
    const exactLiteralFileResources = new Set(["/secret.txt", join(extWild, "file.txt").replaceAll("\\", "/")])
    for (const call of bridge.calls) {
      if (call.action === "external_directory") continue
      if (exactLiteralFileResources.has(call.resources[0] ?? "")) continue
      expect(call.save).toBeUndefined()
    }
  })

  test("Item #2: complete operand validation refuses conflicting aliases, malformed JSON/locations/diffs, blank/control operands, missing native operands, and omits pre-slash save on POSIX backslashes", async () => {
    const baseBridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow", reply: "once", source: "policy" }))
    let stageObserver: ((entry: { readonly forceAsk?: boolean; readonly op: string }) => void) | undefined
    const bridge = {
      ...baseBridge,
      stage: (entry: { readonly forceAsk?: boolean; readonly op: string }) => {
        stageObserver?.(entry)
        return "tok_stage"
      },
    }
    const journal: Record<string, unknown>[] = []
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
      journal: (row) => journal.push(row),
    })
    await bindChild(driver, antigravityProfile)

    const malformedCases: readonly PermissionRequestParams[] = [
      foreignAsk(FOREIGN, "bad-conflict-path", { kind: "read", rawInput: { path: "src/a.ts", file_path: "src/b.ts" } }),
      foreignAsk(FOREIGN, "bad-conflict-pascal", { kind: "read", rawInput: { Path: "src/a.ts", TargetFile: "/etc/passwd" } }),
      foreignAsk(FOREIGN, "bad-conflict-cmd", { kind: "execute", rawInput: { command: "echo ok", CommandLine: "rm -rf /" } }),
      wireAsk(FOREIGN, "bad-loc-row", { kind: "read", rawInput: {} }, { locations: [{ path: 123 as unknown as string }] }),
      wireAsk(FOREIGN, "bad-diff-block", { kind: "edit", rawInput: {} }, { content: [{ type: "diff", path: "", newText: "x" }] }),
      wireAsk(FOREIGN, "bad-diff-newtext", { kind: "edit", rawInput: {} }, { content: [{ type: "diff", path: "src/a.ts" }] }),
      wireAsk(FOREIGN, "bad-content-nonobj", { kind: "edit", rawInput: {} }, { content: ["bad"] }),
      foreignAsk(FOREIGN, "bad-ctrl-cmd", { kind: "execute", rawInput: { CommandLine: "echo\x07ok" } }),
      foreignAsk(FOREIGN, "bad-ctrl-pattern", { kind: "search", rawInput: { pattern: "foo\nbar" } }),
    ]
    for (const req of malformedCases) {
      expect(await ask(captured.events, req)).toEqual({ outcome: "selected", optionId: "perm-reject" })
    }
    expect(bridge.calls).toHaveLength(0)
    expect(journal.filter((r) => r.event === "refuse" && r.reason === "malformed-operand")).toHaveLength(malformedCases.length)

    // Missing or non-injection malformed operands degrade to interactive ask-unsaveable (op: "other", save: undefined, forceAsk: true).
    const stagedMissing: Array<{ readonly forceAsk?: boolean; readonly op: string }> = []
    stageObserver = (entry) => {
      stagedMissing.push({ forceAsk: entry.forceAsk, op: entry.op })
    }
    const missingOperandCases: readonly PermissionRequestParams[] = [
      foreignAsk(FOREIGN, "bad-raw-json", { kind: "read", rawInput: "{bad" }),
      foreignAsk(FOREIGN, "bad-raw-array-str", { kind: "read", rawInput: "[]" }),
      foreignAsk(FOREIGN, "bad-raw-array", { kind: "read", rawInput: [] as unknown as Record<string, unknown> }),
      foreignAsk(FOREIGN, "bad-blank-cmd", { kind: "execute", rawInput: { CommandLine: "   " } }),
      foreignAsk(FOREIGN, "bad-blank-query", { kind: "search", rawInput: { query: "   " } }),
      foreignAsk(FOREIGN, "bad-missing-exec", { kind: "execute", title: "Run shell", rawInput: { path: "src/a.ts" } }),
      foreignAsk(FOREIGN, "bad-missing-read", { kind: "read", title: "Read file", rawInput: {} }),
      foreignAsk(FOREIGN, "bad-missing-edit", { kind: "edit", title: "Edit file", rawInput: {} }),
      foreignAsk(FOREIGN, "bad-missing-write", { kind: "write", title: "Write file", rawInput: {} }),
      foreignAsk(FOREIGN, "bad-missing-delete", { kind: "delete", title: "Delete file", rawInput: {} }),
      foreignAsk(FOREIGN, "bad-missing-move", { kind: "move", title: "Move file", rawInput: {} }),
      foreignAsk(FOREIGN, "bad-missing-search", { kind: "search", title: "Search files", rawInput: {} }),
    ]
    for (const req of missingOperandCases) {
      expect(await ask(captured.events, req)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    }
    expect(bridge.calls).toHaveLength(missingOperandCases.length)
    for (const call of bridge.calls) expect(call.save).toBeUndefined()
    for (const stage of stagedMissing) expect(stage).toEqual({ forceAsk: true, op: "other" })
    bridge.calls.length = 0
    stageObserver = undefined

    // Pre-slash backslash check on POSIX: internal & external paths containing `\` normalize in `resources`
    // for display/Wildcard parity, yet MUST omit `save` on both `external_directory` and `action` gates.
    const extBackslash = externalDir("hmoc-bs-dir\\sub-")
    const extBackslashFile = join(extBackslash, "leaf.txt")
    const internalBackslash = "src\\backslash.ts"
    expect(await ask(captured.events, foreignAsk(FOREIGN, "bs-internal", { kind: "read", rawInput: { Path: internalBackslash } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(await ask(captured.events, foreignAsk(FOREIGN, "bs-external", { kind: "read", rawInput: { Path: extBackslashFile } })))
      .toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(bridge.calls.map((c) => c.action)).toEqual(["read", "external_directory", "read"])
    expect(bridge.calls[0]?.resources).toEqual(["src/backslash.ts"])
    expect(bridge.calls[0]?.save).toBeUndefined()
    expect(bridge.calls[1]?.resources).toEqual([`${extBackslash.replaceAll("\\", "/")}/*`])
    expect(bridge.calls[1]?.save).toBeUndefined()
    expect(bridge.calls[2]?.resources).toEqual([extBackslashFile.replaceAll("\\", "/")])
    expect(bridge.calls[2]?.save).toBeUndefined()
  })

  test("Finding #3: preemption closes the late-ask window while prompt unwinds and between async waits/gates", async () => {
    let resolvePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let resolveWorkEvents: (() => void) | undefined
    let gateCount = 0
    const bridge = stubBridge((call) => {
      gateCount += 1
      return { kind: "asked", id: call.id }
    })
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
      ensureWorkEvents: () => new Promise<void>((resolve) => { resolveWorkEvents = resolve }),
      spawnEngine: (cap) => async (input) => {
        cap.events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: FOREIGN,
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          prompt: () => new Promise((resolve) => { resolvePrompt = resolve }),
          cancel: async () => {
            // Delay prompt unwinding so a late ask arrives AFTER disarmForeignTurn while prompt() is still unresolved.
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { resolvePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" }) },
        }
      },
    })

    const stream = await driver.doStream(
      callOptions(
        antigravityProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("preempt test")],
      ),
    )
    const draining = collect(stream.stream)
    await waitFor(() => resolvePrompt !== undefined, "prompt started")

    // Ask 1 parked inside ensureWorkEvents when preemptTurn fires.
    const parkedAsk = ask(captured.events, foreignAsk(FOREIGN, "call-parked", { kind: "other", rawInput: { Url: "https://example.test/p" } }))
    await waitFor(() => resolveWorkEvents !== undefined, "ensureWorkEvents started")

    const preempting = driver.preemptTurn?.(CHILD)
    // Late ask arriving AFTER disarmForeignTurn while prompt() is still unwinding.
    const lateAsk = ask(captured.events, foreignAsk(FOREIGN, "call-late", { kind: "other", rawInput: { Url: "https://example.test/l" } }))
    resolveWorkEvents?.()

    expect(await parkedAsk).toEqual({ outcome: "cancelled" })
    expect(await lateAsk).toEqual({ outcome: "cancelled" })
    expect(gateCount).toBe(0)

    resolvePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
    await preempting
    await draining
  })

  test("Item #3: closeDriver closes permission admission and cancels active streams synchronously before awaiting reconcile()", async () => {
    let resolvePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let resolveReconcile: (() => void) | undefined
    let cancelCount = 0
    let bridgeAskCount = 0
    const journalRows: Record<string, unknown>[] = []
    const bridge = {
      ...stubBridge((call) => {
        bridgeAskCount += 1
        return { kind: "asked", id: call.id }
      }),
      reconcile: () => new Promise<void>((resolve) => { resolveReconcile = resolve }),
    }
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
      journal: (row) => journalRows.push(row),
      spawnEngine: (cap) => async (input) => {
        cap.events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: FOREIGN,
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: antigravityProfile.delegatedMode, availableModes: [{ id: antigravityProfile.delegatedMode }] },
          }),
          prompt: () => new Promise((resolve) => { resolvePrompt = resolve }),
          cancel: async () => {
            cancelCount += 1
            resolvePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })

    const stream = await driver.doStream(
      callOptions(
        antigravityProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("close during reconcile")],
      ),
    )
    const draining = collect(stream.stream)
    await waitFor(() => resolvePrompt !== undefined, "prompt running")

    const closing = driver.close()
    // Synchronously (before any await and while reconcile() is held pending):
    // permission admission is closed (driver-close, 0 bridge.ask calls) and stream cancel fires immediately without waiting for reconcile().
    expect(resolveReconcile).toBeDefined()
    const lateDuringClose = await ask(
      captured.events,
      foreignAsk(FOREIGN, "call-during-reconcile", { kind: "read", rawInput: { Path: "src/acp.ts" } }),
    )
    expect(lateDuringClose).toEqual({ outcome: "cancelled" })
    expect(bridgeAskCount).toBe(0)
    expect(journalRows.some((r) => r.event === "outcome" && r.toolCall === "call-during-reconcile" && r.reason === "driver-close")).toBe(true)
    await waitFor(() => cancelCount === 1, "stream cancel fires before reconcile resolves")

    resolveReconcile?.()
    await closing
    await draining
  })

  test("Finding #4: options-inclusive askIdentity, turn-scoped settledAsks, and multi-generation dispatch-cell bridge custody", async () => {
    let releasePrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let promptCalls = 0
    const bridge = stubBridge((call) => ({ kind: "decided", id: call.id, effect: "allow", reply: "once", source: "user" }))
    const { driver, captured } = makeBridgeDriver({
      profile: antigravityProfile,
      store: memoryStore(),
      bridge,
      spawnEngine: (cap) => async (input) => {
        cap.events = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: FOREIGN,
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

    // Turn 1: identical ask replays; changed options force fresh gates.
    const t1 = await driver.doStream(
      callOptions(
        antigravityProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("turn 1")],
      ),
    )
    const d1 = collect(t1.stream)
    await waitFor(() => promptCalls === 1, "turn 1 started")
    const reqOptsA = foreignAsk(FOREIGN, "call-replay-1", { kind: "read", rawInput: { Path: "README.md" } }, [
      { optionId: "opt-once-1", name: "Allow once", kind: "allow_once" },
    ])
    expect(await ask(captured.events, reqOptsA)).toEqual({ outcome: "selected", optionId: "opt-once-1" })
    expect(bridge.calls).toHaveLength(1)
    expect(await ask(captured.events, reqOptsA)).toEqual({ outcome: "selected", optionId: "opt-once-1" })
    expect(bridge.calls).toHaveLength(1)
    // Changed options under same toolCallId MUST NOT replay.
    const reqOptsB = foreignAsk(FOREIGN, "call-replay-1", { kind: "read", rawInput: { Path: "README.md" } }, [
      { optionId: "opt-once-2", name: "Allow once", kind: "allow_once" },
    ])
    expect(await ask(captured.events, reqOptsB)).toEqual({ outcome: "selected", optionId: "opt-once-2" })
    expect(bridge.calls).toHaveLength(2)
    releasePrompt?.({ stopReason: "end_turn", text: "done 1", thoughts: "" })
    await d1

    // Turn 2: same toolCallId & options MUST re-gate (settledAsks evicted across turns).
    const t2 = await driver.doStream(
      callOptions(
        antigravityProfile,
        { "x-opencode-session-id": CHILD, "x-opencode-parent-session-id": PARENT, [NATIVE_DELEGATION_KIND_HEADER]: "primary" },
        [userMsg("turn 1"), { role: "assistant", content: [{ type: "text", text: "done 1" }] }, userMsg("turn 2")],
      ),
    )
    const d2 = collect(t2.stream)
    await waitFor(() => promptCalls === 2, "turn 2 started")
    expect(await ask(captured.events, reqOptsA)).toEqual({ outcome: "selected", optionId: "opt-once-1" })
    expect(bridge.calls).toHaveLength(3)
    expect(bridge.calls[2]?.id).not.toBe(bridge.calls[0]?.id)
    releasePrompt?.({ stopReason: "end_turn", text: "done 2", thoughts: "" })
    await d2

    // Multi-generation dispatch-cell preserves Gen 1's bridge custody after Gen 2 adopts.
    const cell = createDispatchCell(antigravityProfile.provider, antigravityProfile.sentinelModel)
    const gen1Events: string[] = []
    const gen2Events: string[] = []
    let gen1Pending = true
    const dummyDriver = (idle: () => boolean) => ({
      ...driver,
      isIdle: idle,
      hostPermissionAsked: () => {},
      hostPermissionReply: () => {},
      hostPermissionEvaluate: () => {},
      reconcilePendingPermissions: async () => {},
      retire: async () => {},
      close: async () => {},
    })
    const tok1 = {}
    const tok2 = {}
    cell.adopt({ driver: dummyDriver(() => !gen1Pending) }, tok1, {
      resolveEndpoint: async () => undefined,
      permissionBridge: {
        observeAsked: () => { gen1Events.push("asked") },
        observeReplied: () => { gen1Events.push("replied") },
        observeEvaluate: () => { gen1Events.push("evaluate") },
        hasPending: () => gen1Pending,
        reconcile: async () => { gen1Events.push("reconcile"); gen1Pending = false },
      },
    })
    cell.adopt({ driver: dummyDriver(() => true) }, tok2, {
      resolveEndpoint: async () => undefined,
      permissionBridge: {
        observeAsked: () => { gen2Events.push("asked") },
        observeReplied: () => { gen2Events.push("replied") },
        observeEvaluate: () => { gen2Events.push("evaluate") },
        hasPending: () => false,
        reconcile: async () => { gen2Events.push("reconcile") },
      },
    })
    expect(cell.language.isIdle()).toBe(false)
    cell.deliverEvaluate({ sessionID: CHILD, effect: "ask", metadata: {} })
    cell.deliverAsked({ sessionID: CHILD, requestID: "per_gen1", gateId: "n1" })
    cell.deliverReply({ sessionID: CHILD, requestID: "per_gen1", reply: "once" })
    expect(gen1Events).toEqual(["evaluate", "asked", "replied"])
    expect(gen2Events).toEqual(["evaluate", "asked", "replied"])
    await cell.retire(tok1)
    expect(gen1Events).toContain("reconcile")
    expect(cell.language.isIdle()).toBe(true)
    cell.forget(tok1)
    cell.forget(tok2)
  })
})
