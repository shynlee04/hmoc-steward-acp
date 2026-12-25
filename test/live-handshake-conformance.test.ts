// ACP-V2-68 opt-in zero-prompt live handshake conformance gate.
// Disabled unless HMOC_LIVE_ZERO_PROMPT_CONFORMANCE=1; never probes Antigravity.
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asRecord, asString } from "../src/acp-types"
import {
  isWindowsPlatform,
  listProcessGroupMembers,
  resolveCrossOsEnv,
  terminateSubprocess,
  type CrossOsEnv,
  type ProcessReapReceipt,
  type SubprocessHandle,
} from "../src/cross-os-platform"
import { prepareProfileLaunchEnv } from "../src/engine-launch"
import { claudeAcpProfile, cursorProfile, devinProfile, githubCopilotProfile, type HarnessProfile } from "../src/harness-profile"
import { resolveLaunch } from "../src/launch-resolution"
import { PACKAGE_NAME, PACKAGE_VERSION } from "../src/package-version"
import { testToken } from "./support/test-tokens"

const LIVE_GATE_ENV = "HMOC_LIVE_ZERO_PROMPT_CONFORMANCE"
const liveGateEnabled = (env: Readonly<Record<string, string | undefined>>): boolean => env[LIVE_GATE_ENV] === "1"
const LIVE_ENABLED = liveGateEnabled(process.env)
const LIVE_PEERS = ["devin", "cursor", "claude-acp", "github-copilot"] as const
const LIVE_CLIENT_INFO: { readonly name: string; readonly version: string } = {
  name: PACKAGE_NAME,
  version: PACKAGE_VERSION,
}
type LivePeer = (typeof LIVE_PEERS)[number]
const LIVE_PEER_IDS: ReadonlySet<string> = new Set(LIVE_PEERS)
const ALLOWED_OUTBOUND_METHODS: ReadonlySet<string> = new Set(["initialize", "session/new", "session/close"])
const LIVE_TEST_TIMEOUT_MS = 45_000
const REQUEST_TIMEOUT_MS = 20_000
const TEARDOWN_RESERVE_MS = 8_000
const DEADLINE_MARGIN_MS = 2_000
const RPC_BUDGET_MS = LIVE_TEST_TIMEOUT_MS - TEARDOWN_RESERVE_MS - DEADLINE_MARGIN_MS
const GATE_META_TEST_TIMEOUT_MS = 5_000
const FAKE_STREAM_TEST_TIMEOUT_MS = 5_000
const EXIT_GRACE_MS = 1_500
const EXIT_SETTLE_MS = 1_500
const EXIT_STAGE_MS = 1_000
const PUMP_DRAIN_WAIT_MS = 1_000

const PROFILE_FOR: Readonly<Record<LivePeer, HarnessProfile>> = {
  devin: devinProfile,
  cursor: cursorProfile,
  "claude-acp": claudeAcpProfile,
  "github-copilot": githubCopilotProfile,
}

interface OutboundState { readonly methodsSent: string[]; promptFramesSent: number }
interface OutboundTransport { write(line: string): void | Promise<void> }
interface PendingWaiter { resolve(value: unknown): void; reject(error: Error): void }
type PendingMap = Map<number, PendingWaiter>
type LiveRequestMethod = "initialize" | "session/new" | "session/close"
interface RpcBudget { readonly rpcDeadlineMs: number; nextTimeoutMs(): number; remainingTeardownMs(): number }
interface LiveRequestChannel {
  readonly harness: string
  readonly transport: OutboundTransport
  readonly state: OutboundState
  readonly pending: PendingMap
  readonly nextId: () => number
  readonly budget?: RpcBudget
}
type OwnedProcessTarget = { readonly kind: "group"; readonly processGroupId: number } | { readonly kind: "leader-only" }
interface TeardownBudgets { readonly pumpWaitMs: number; readonly stageMs: number; readonly graceMs: number; readonly settleMs: number }
type TerminateOps = Pick<
  NonNullable<Parameters<typeof terminateSubprocess>[1]>,
  "probePid" | "probeGroup" | "signalPid" | "signalGroup" | "listGroupMembers" | "listDescendants" | "runTaskkill"
>

const errorMessageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const remainingBudgetMs = (deadlineMs: number, now: () => number = Date.now): number =>
  Math.max(0, deadlineMs - now())

const createRpcBudget = (deadlineMs: number, teardownReserveMs = TEARDOWN_RESERVE_MS, perRequestMs = REQUEST_TIMEOUT_MS, now: () => number = Date.now): RpcBudget => {
  const rpcDeadlineMs = deadlineMs - teardownReserveMs
  return {
    rpcDeadlineMs,
    nextTimeoutMs: () => Math.min(perRequestMs, remainingBudgetMs(rpcDeadlineMs, now)),
    remainingTeardownMs: () => remainingBudgetMs(deadlineMs, now),
  }
}

const deriveTeardownBudgets = (totalMs: number): TeardownBudgets => {
  const clamped = Math.max(0, totalMs)
  const pumpWaitMs = Math.min(PUMP_DRAIN_WAIT_MS, clamped)
  const terminateBudgetMs = Math.max(0, clamped - pumpWaitMs)
  // terminateSubprocess worst-case on the POSIX group path is 3*stageMs + graceMs + settleMs.
  return {
    pumpWaitMs,
    stageMs: Math.min(EXIT_STAGE_MS, Math.floor(terminateBudgetMs / 6)),
    graceMs: Math.min(EXIT_GRACE_MS, Math.floor(terminateBudgetMs / 4)),
    settleMs: Math.min(EXIT_SETTLE_MS, Math.floor(terminateBudgetMs / 4)),
  }
}

const isValidOwnedPid = (pid: number | undefined, selfPid: number): pid is number =>
  pid !== undefined && Number.isSafeInteger(pid) && pid > 1 && pid !== selfPid

const resolveOwnedTarget = (detached: boolean, pid: number | undefined, recordedGroupId: number | null, selfPid: number, platform: string): OwnedProcessTarget =>
  !isWindowsPlatform(platform) && detached && isValidOwnedPid(pid, selfPid) && recordedGroupId === pid
    ? { kind: "group", processGroupId: pid }
    : { kind: "leader-only" }

const isExitedSettled = (proc: SubprocessHandle): Promise<boolean> =>
  Promise.race([Promise.resolve(proc.exited).then(() => true, () => true), Promise.resolve().then(() => false)])

const verifyOwnedProcessGroup = async (
  proc: SubprocessHandle,
  target: OwnedProcessTarget,
  options: { readonly listGroupMembers?: (pgid: number) => Promise<readonly number[]>; readonly timeoutMs?: number; readonly selfPid?: number } = {},
): Promise<OwnedProcessTarget> => {
  if (target.kind !== "group") return target
  const selfPid = options.selfPid ?? process.pid
  if (!isValidOwnedPid(proc.pid, selfPid) || target.processGroupId !== proc.pid) return { kind: "leader-only" }
  const timeoutMs = options.timeoutMs ?? EXIT_STAGE_MS
  if (timeoutMs <= 0) return { kind: "leader-only" }
  const listMembers = options.listGroupMembers ?? listProcessGroupMembers
  const TIMED_OUT = Symbol("group-verify-timeout")
  let timer: ReturnType<typeof setTimeout> | undefined
  const members = await Promise.race([
    Promise.resolve().then(() => listMembers(target.processGroupId)).catch(() => undefined),
    new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs) }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
  if (members === TIMED_OUT || members === undefined) return { kind: "leader-only" }
  if (members.includes(proc.pid)) return target
  return (await isExitedSettled(proc)) ? target : { kind: "leader-only" }
}

const assertAllowedOutboundMethod = (method: string): void => {
  if (!ALLOWED_OUTBOUND_METHODS.has(method)) {
    throw new Error(`outbound ACP method ${method} refused before write by the live conformance allowlist`)
  }
}

const sendOutbound = async (
  method: string,
  params: Record<string, unknown>,
  id: number,
  transport: OutboundTransport,
  state: OutboundState,
  response?: Promise<unknown>,
): Promise<void> => {
  assertAllowedOutboundMethod(method)
  const written = transport.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  // A reply proves delivery even when the local pipe has not finished flushing.
  await (response === undefined ? written : Promise.race([written, response]))
  if (method === "session/prompt") state.promptFramesSent += 1
  state.methodsSent.push(method)
}

const settlePending = (pending: PendingMap, error: Error): void => {
  const waiters = [...pending.values()]
  pending.clear()
  for (const waiter of waiters) waiter.reject(error)
}

const waitForResponse = (
  pending: PendingMap,
  id: number,
  harness: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<unknown> => {
  if (timeoutMs <= 0) {
    return Promise.reject(new Error(`${harness}: live conformance deadline exhausted`))
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${harness}: live conformance timed out waiting for response ${id}`))
    }, timeoutMs)
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value) },
      reject: (error) => { clearTimeout(timer); reject(error) },
    })
  })
}

const pumpLiveStdout = async (
  stdout: ReadableStream<Uint8Array>,
  pending: PendingMap,
  harness: string,
  signal?: AbortSignal,
): Promise<void> => {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let settled = false
  let cancelPromise: Promise<void> | undefined
  const fail = (reason: string): void => {
    if (settled) return
    settled = true
    settlePending(pending, new Error(`${harness}: live conformance ${reason}`))
  }
  const onAbort = (): void => {
    fail("stdout read cancelled")
    cancelPromise ??= reader.cancel().catch(() => undefined)
  }
  try {
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        fail("stdout closed before response")
        return
      }
      buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf("\n")
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf("\n")
        if (line === "") continue
        let frame: unknown
        try {
          frame = JSON.parse(line)
        } catch {
          fail("received malformed JSON-RPC output")
          return
        }
        const record = asRecord(frame)
        if (record === undefined || record["jsonrpc"] !== "2.0") {
          fail("received malformed JSON-RPC output")
          return
        }
        const hasMethod = Object.hasOwn(record, "method")
        const hasResult = Object.hasOwn(record, "result")
        const hasError = Object.hasOwn(record, "error")
        if (hasMethod) {
          if (typeof record["method"] !== "string" || hasResult || hasError) {
            fail("received malformed JSON-RPC output")
            return
          }
          continue
        }
        const id = record["id"]
        if (typeof id !== "number") continue
        if (!Number.isSafeInteger(id) || hasResult === hasError) {
          fail("received malformed JSON-RPC output")
          return
        }
        if (hasError) {
          const error = asRecord(record["error"])
          const code = error?.["code"]
          if (error === undefined || typeof code !== "number" || !Number.isSafeInteger(code) || typeof error["message"] !== "string") {
            fail("received malformed JSON-RPC output")
            return
          }
          const waiter = pending.get(id)
          if (waiter === undefined) continue
          pending.delete(id)
          waiter.reject(new Error(`${harness}: JSON-RPC error (${code})`))
          continue
        }
        const waiter = pending.get(id)
        if (waiter === undefined) continue
        pending.delete(id)
        waiter.resolve(record["result"])
      }
    }
  } catch {
    fail("stdout read failed")
  } finally {
    signal?.removeEventListener("abort", onAbort)
    if (cancelPromise !== undefined) await cancelPromise
    try { reader.releaseLock() } catch { void 0 }
  }
}

const liveRequest = async (
  method: LiveRequestMethod,
  params: Record<string, unknown>,
  channel: LiveRequestChannel,
  timeoutMs?: number,
): Promise<unknown> => {
  const { harness, transport, state, pending, nextId, budget } = channel
  assertAllowedOutboundMethod(method)
  const budgetTimeout = budget?.nextTimeoutMs()
  const effectiveTimeoutMs = timeoutMs === undefined
    ? (budgetTimeout ?? REQUEST_TIMEOUT_MS)
    : (budgetTimeout === undefined ? timeoutMs : Math.min(timeoutMs, budgetTimeout))
  if (effectiveTimeoutMs <= 0) {
    throw new Error(`${harness}: live conformance deadline exhausted before ${method}`)
  }
  const id = nextId()
  const response = waitForResponse(pending, id, harness, effectiveTimeoutMs)
  try {
    await sendOutbound(method, params, id, transport, state, response)
  } catch {
    if (pending.has(id)) settlePending(pending, new Error(`${harness}: live conformance write failed`))
  }
  return response
}

const waitForPumpDrain = (pumping: Promise<void>, timeoutMs = PUMP_DRAIN_WAIT_MS, onTimeout?: () => void): Promise<boolean> => {
  const settledPromise = pumping.then(() => true, () => true)
  if (timeoutMs <= 0) {
    return Promise.race([settledPromise, Promise.resolve().then(() => false)]).then((settled) => {
      if (!settled) onTimeout?.()
      return settled
    })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) })
  return Promise.race([settledPromise, timeout])
    .then((settled) => { if (!settled) onTimeout?.(); return settled })
    .finally(() => { if (timer !== undefined) clearTimeout(timer) })
}

interface CleanupOptions {
  readonly ctx?: Partial<CrossOsEnv>
  readonly ownedTarget?: OwnedProcessTarget
  readonly deadlineMs?: number
  readonly now?: () => number
  readonly graceMs?: number
  readonly stageMs?: number
  readonly settleMs?: number
  readonly pumpWaitMs?: number
  readonly cancelPump?: () => void
  readonly ops?: TerminateOps
  readonly selfPid?: number
}

const cleanupLiveRun = async (
  harness: string,
  proc: SubprocessHandle | undefined,
  pumping: Promise<void> | undefined,
  removeCwd: () => void,
  options: CleanupOptions = {},
): Promise<boolean> => {
  const now = options.now ?? Date.now
  const osCtx = resolveCrossOsEnv(options.ctx)
  const derived = options.deadlineMs === undefined ? undefined : deriveTeardownBudgets(remainingBudgetMs(options.deadlineMs, now))
  const pick = (explicit: number | undefined, fallback: number, cap: number | undefined): number =>
    cap === undefined ? (explicit ?? fallback) : Math.min(explicit ?? cap, cap)
  const remainingPumpMs = (): number => {
    const requested = options.pumpWaitMs ?? PUMP_DRAIN_WAIT_MS
    return options.deadlineMs === undefined ? requested : Math.min(requested, remainingBudgetMs(options.deadlineMs, now))
  }
  const drainPump = async (cancelFirst: boolean): Promise<boolean> => {
    if (cancelFirst) options.cancelPump?.()
    return pumping === undefined ? true : waitForPumpDrain(pumping, remainingPumpMs(), options.cancelPump)
  }
  if (proc !== undefined) {
    const rawTarget: OwnedProcessTarget = options.ownedTarget ?? { kind: "leader-only" }
    const safeGroupId = rawTarget.kind === "group" && !isWindowsPlatform(osCtx.platform) &&
      isValidOwnedPid(proc.pid, options.selfPid ?? process.pid) && rawTarget.processGroupId === proc.pid
      ? rawTarget.processGroupId
      : undefined
    let receipt: ProcessReapReceipt
    try {
      receipt = await terminateSubprocess(proc, {
        ctx: osCtx,
        graceMs: pick(options.graceMs, EXIT_GRACE_MS, derived?.graceMs),
        stageMs: pick(options.stageMs, EXIT_STAGE_MS, derived?.stageMs),
        settleMs: pick(options.settleMs, EXIT_SETTLE_MS, derived?.settleMs),
        ...(safeGroupId !== undefined ? { processGroupId: safeGroupId } : {}),
        ...options.ops,
      })
    } catch {
      await drainPump(true)
      throw new Error(`${harness}: live conformance process tree cleanup failed; retained scratch directory`)
    }
    if (!receipt.cleared) {
      await drainPump(true)
      throw new Error(`${harness}: live conformance process tree cleanup unconfirmed (${receipt.reason}, ${receipt.survivors.length} survivor(s)); retained scratch directory`)
    }
  }
  const pumpDrained = await drainPump(false)
  removeCwd()
  return pumpDrained
}

const prepareLiveLaunchEnv = (profile: HarnessProfile, env: NodeJS.ProcessEnv): Record<string, string> =>
  prepareProfileLaunchEnv(profile, env, undefined, false).launchEnv

const liveSpawnOptions = (cwd: string, env: Record<string, string>, platform: string) => ({
  cwd,
  env,
  stdin: "pipe" as const,
  stdout: "pipe" as const,
  stderr: "ignore" as const,
  ...(!isWindowsPlatform(platform) ? { detached: true } : {}),
})

const sessionClosesAdvertised = (initialized: unknown): boolean => {
  const result = asRecord(initialized)
  const capabilities = asRecord(result?.["agentCapabilities"])
  for (const key of ["sessionCapabilities", "session"]) {
    const container = asRecord(capabilities?.[key])
    const close = container?.["close"]
    if (close === true || asRecord(close) !== undefined) return true
  }
  return false
}

const runLiveHandshake = async (harness: LivePeer) => {
  if (!LIVE_PEER_IDS.has(harness)) {
    throw new Error(`live conformance excludes ${harness}; only the four non-Antigravity peers are in scope`)
  }
  const osCtx = resolveCrossOsEnv()
  const detached = !isWindowsPlatform(osCtx.platform)
  const deadlineMs = Date.now() + LIVE_TEST_TIMEOUT_MS - DEADLINE_MARGIN_MS
  const budget = createRpcBudget(deadlineMs)
  const profile = PROFILE_FOR[harness]
  const sterileCwd = mkdtempSync(join(tmpdir(), `hmoc-live-${harness}-`))
  const state: OutboundState = { methodsSent: [], promptFramesSent: 0 }
  let proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">> | undefined
  let ownedTarget: OwnedProcessTarget = { kind: "leader-only" }
  let pumping: Promise<void> | undefined
  const pumpAbort = new AbortController()
  try {
    const launchEnv = prepareLiveLaunchEnv(profile, process.env)
    const resolution = (() => {
      try {
        return resolveLaunch(profile.launch, {}, sterileCwd, launchEnv)
      } catch {
        throw new Error(`${harness}: launch resolution failed`)
      }
    })()
    if (resolution.outcome.kind !== "resolved") {
      throw new Error(`${harness}: live binary could not be resolved for opt-in conformance`)
    }
    try {
      proc = Bun.spawn<"pipe", "pipe", "ignore">([...resolution.outcome.argv], liveSpawnOptions(sterileCwd, launchEnv, osCtx.platform))
    } catch {
      throw new Error(`${harness}: spawn failed`)
    }
    const child = proc
    ownedTarget = await verifyOwnedProcessGroup(
      child,
      resolveOwnedTarget(detached, child.pid, detached ? child.pid : null, process.pid, osCtx.platform),
      { timeoutMs: Math.min(EXIT_STAGE_MS, remainingBudgetMs(budget.rpcDeadlineMs)) },
    )
    const stdin = child.stdin
    const stdout = child.stdout
    const pending: PendingMap = new Map()
    let seq = 0
    const channel: LiveRequestChannel = {
      harness, state, pending, nextId: () => ++seq, budget,
      transport: { write: async (line) => { stdin.write(line); await stdin.flush() } },
    }
    pumping = pumpLiveStdout(stdout, pending, harness, pumpAbort.signal)
    const initialized = await liveRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { configOptions: { boolean: {} } },
      },
      clientInfo: LIVE_CLIENT_INFO,
    }, channel)
    const initRecord = asRecord(initialized)
    if (initRecord?.["protocolVersion"] !== 1) {
      throw new Error(`${harness}: initialize did not select ACP protocolVersion 1`)
    }
    const session = asRecord(await liveRequest("session/new", {
      cwd: sterileCwd,
      mcpServers: [],
    }, channel))
    const sessionId = asString(session?.["sessionId"])
    if (sessionId === undefined || sessionId.trim() === "") {
      throw new Error(`${harness}: session/new returned no non-empty sessionId`)
    }
    let sessionClosed = false
    if (sessionClosesAdvertised(initialized)) {
      await liveRequest("session/close", { sessionId }, channel)
      sessionClosed = true
    }
    return {
      harness,
      sessionId,
      methodsSent: [...state.methodsSent],
      promptFramesSent: state.promptFramesSent,
      sessionClosed,
    }
  } finally {
    await cleanupLiveRun(harness, proc, pumping, () => { rmSync(sterileCwd, { recursive: true, force: true }) }, {
      ctx: osCtx, ownedTarget, deadlineMs, cancelPump: () => { pumpAbort.abort() },
    })
  }
}

const stalledPullStream = (cancel?: () => void | Promise<void>): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}), cancel })

const textStream = (chunks: readonly string[]): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

const raceWithDeadline = async <T>(promise: Promise<T>, deadlineMs: number, label: string): Promise<T | string> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(label), deadlineMs)
  })
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

const trackUnhandledRejections = async (run: () => Promise<void>): Promise<unknown[]> => {
  const seen: unknown[] = []
  const onUnhandled = (reason: unknown): void => { seen.push(reason) }
  process.on("unhandledRejection", onUnhandled)
  try {
    await run()
    await new Promise((resolve) => setTimeout(resolve, 25))
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
  return seen
}

describe("ACP-V2-68 live zero-prompt handshake conformance gate", () => {
  test("gate defaults off, excludes Antigravity, and refuses session/prompt before any write", async () => {
    expect(liveGateEnabled({})).toBe(false)
    expect(liveGateEnabled({ [LIVE_GATE_ENV]: "true" })).toBe(false)
    expect(liveGateEnabled({ [LIVE_GATE_ENV]: "0" })).toBe(false)
    expect(liveGateEnabled({ [LIVE_GATE_ENV]: "1" })).toBe(true)
    if (process.env[LIVE_GATE_ENV] === undefined) expect(LIVE_ENABLED).toBe(false)
    expect(LIVE_PEERS).toEqual(["devin", "cursor", "claude-acp", "github-copilot"])
    expect(LIVE_CLIENT_INFO).toEqual({ name: PACKAGE_NAME, version: PACKAGE_VERSION })
    expect(LIVE_PEER_IDS.has("antigravity")).toBe(false)
    expect(ALLOWED_OUTBOUND_METHODS.has("session/prompt")).toBe(false)
    expect(() => assertAllowedOutboundMethod("session/prompt")).toThrow(/refused before write/)
    expect(() => assertAllowedOutboundMethod("session/load")).toThrow(/refused before write/)
    const writes: string[] = []
    const state: OutboundState = { methodsSent: [], promptFramesSent: 0 }
    const transport: OutboundTransport = { write: (line) => { writes.push(line) } }
    await expect(sendOutbound("session/prompt", { sessionId: "sess_synthetic_01", prompt: [] }, 1, transport, state))
      .rejects.toThrow(/refused before write/)
    expect(writes).toEqual([])
    expect(state).toEqual({ methodsSent: [], promptFramesSent: 0 })
    await sendOutbound("initialize", { protocolVersion: 1 }, 2, transport, state)
    expect(state.methodsSent).toEqual(["initialize"])
    expect(state.promptFramesSent).toBe(0)
    expect(writes).toHaveLength(1)
  }, GATE_META_TEST_TIMEOUT_MS)

  test("scrubbed profile launch env drops host secrets and spawn discards stderr with POSIX detachment", () => {
    const launchEnv = prepareLiveLaunchEnv(devinProfile, {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/operator-home",
      NPM_TOKEN: testToken("syn", "thetic"),
      NODE_AUTH_TOKEN: testToken("syn", "thetic"),
      DEVIN_CLOUD: testToken("syn", "thetic"),
      ANTHROPIC_API_KEY: testToken("syn", "thetic"),
      ND_BRIDGE_TOKEN: testToken("bridge", "-drop"),
      DEVIN_TOKEN: testToken("devin", "-drop"),
      ND_HOST_API: "http://127.0.0.1:4096",
      DEVIN_BIN: "/opt/bin/devin",
    })
    expect(launchEnv["PATH"]).toBe("/usr/bin:/bin")
    expect(launchEnv["NPM_TOKEN"]).toBeUndefined()
    expect(launchEnv["NODE_AUTH_TOKEN"]).toBeUndefined()
    expect(launchEnv["DEVIN_CLOUD"]).toBeUndefined()
    expect(launchEnv["ANTHROPIC_API_KEY"]).toBeUndefined()
    expect(launchEnv["ND_BRIDGE_TOKEN"]).toBeUndefined()
    expect(launchEnv["DEVIN_TOKEN"]).toBeUndefined()
    expect(launchEnv["ND_HOST_API"]).toBe("http://127.0.0.1:4096")
    expect(launchEnv["DEVIN_BIN"]).toBe("/opt/bin/devin")
    expect(liveSpawnOptions("/workspace/sample", launchEnv, "darwin")).toEqual({
      cwd: "/workspace/sample",
      env: launchEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      detached: true,
    })
    expect(liveSpawnOptions("/workspace/sample", launchEnv, "win32")).toEqual({
      cwd: "/workspace/sample",
      env: launchEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    })
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("stdout EOF settles every pending request promptly", async () => {
    const pending: PendingMap = new Map()
    const first = waitForResponse(pending, 1, "devin")
    const second = waitForResponse(pending, 2, "devin")
    const firstError = first.then(() => undefined, (error: unknown) => errorMessageOf(error))
    const secondError = second.then(() => undefined, (error: unknown) => errorMessageOf(error))
    await pumpLiveStdout(textStream([]), pending, "devin")
    expect(pending.size).toBe(0)
    expect(await firstError).toBe("devin: live conformance stdout closed before response")
    expect(await secondError).toBe("devin: live conformance stdout closed before response")
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("malformed stdout output settles pending without echoing raw frames", async () => {
    const pending: PendingMap = new Map()
    const rawSecret = testToken("Bearer", " ", "x".repeat(32))
    const malformed = `{not-json ${rawSecret}\n`
    const response = waitForResponse(pending, 1, "cursor")
    const outcome = response.then(() => undefined, (error: unknown) => errorMessageOf(error))
    await pumpLiveStdout(textStream([malformed]), pending, "cursor")
    expect(pending.size).toBe(0)
    const failure = await outcome
    expect(failure).toBe("cursor: live conformance received malformed JSON-RPC output")
    expect(failure).not.toContain("x".repeat(32))
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("JSON-RPC error responses never reflect arbitrary vendor text", async () => {
    const pending: PendingMap = new Map()
    const rawBearer = testToken("Bearer", " ", "z".repeat(32))
    const rawUrl = testToken("https://user:", "pass", "@example.test/path?token=abc123&x=1")
    const opaqueVendorText = "vendor-internal-opaque-slug-9912"
    const message = `${rawBearer} at /Users/operator-home/project ${rawUrl} ${opaqueVendorText}`
    const response = waitForResponse(pending, 7, "claude-acp")
    const outcome = response.then(() => undefined, (error: unknown) => errorMessageOf(error))
    const line = `${JSON.stringify({ jsonrpc: "2.0", id: 7, error: { code: -32000, message } })}\n`
    await pumpLiveStdout(textStream([line]), pending, "claude-acp")
    expect(pending.size).toBe(0)
    const failure = await outcome
    expect(failure).toBe("claude-acp: JSON-RPC error (-32000)")
    expect(failure).not.toContain("operator-home")
    expect(failure).not.toContain("z".repeat(32))
    expect(failure).not.toContain("pass@")
    expect(failure).not.toContain("token=abc123")
    expect(failure).not.toContain(opaqueVendorText)
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("malformed numeric response envelopes fail pending and server requests do not collide", async () => {
    const malformedCases = [
      `{"id":1,"result":{}}\n`,
      `{"jsonrpc":"1.0","id":1,"result":{}}\n`,
      `{"jsonrpc":"2.0","id":1.5,"result":{}}\n`,
      `{"jsonrpc":"2.0","id":1}\n`,
      `{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-32000,"message":"both"}}\n`,
      `{"jsonrpc":"2.0","id":1,"error":null}\n`,
      `{"jsonrpc":"2.0","id":1,"error":[]}\n`,
      `{"jsonrpc":"2.0","id":1,"error":{"code":"bad","message":"x"}}\n`,
      `{"jsonrpc":"2.0","id":1,"error":{"code":1.5,"message":"x"}}\n`,
      `{"jsonrpc":"2.0","id":1,"error":{"code":-32000}}\n`,
      `{"jsonrpc":"2.0","id":1,"method":"x","result":{}}\n`,
      `{"jsonrpc":"2.0","id":1,"method":42}\n`,
    ]
    for (const line of malformedCases) {
      const pending: PendingMap = new Map()
      const response = waitForResponse(pending, 1, "cursor")
      const outcome = response.then(() => "RESOLVED", (error: unknown) => errorMessageOf(error))
      await pumpLiveStdout(textStream([line]), pending, "cursor")
      expect(pending.size).toBe(0)
      expect(await outcome).toBe("cursor: live conformance received malformed JSON-RPC output")
    }

    const pending: PendingMap = new Map()
    const response = waitForResponse(pending, 1, "cursor")
    const outcome = response.then((value) => value, (error: unknown) => errorMessageOf(error))
    await pumpLiveStdout(
      textStream([
        `{"jsonrpc":"2.0","id":1,"method":"session/request_permission","params":{}}\n`,
        `{"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n`,
      ]),
      pending,
      "cursor",
    )
    expect(pending.size).toBe(0)
    expect(await outcome).toEqual({ ok: true })
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("valid JSON-RPC result frames resolve matching pending requests", async () => {
    const pending: PendingMap = new Map()
    const response = waitForResponse(pending, 4, "github-copilot")
    const outcome = response.then((value) => value, () => undefined)
    await pumpLiveStdout(
      textStream([`{"jsonrpc":"2.0","id":4,"result":{"sessionId":"sess_fixture_01"}}\n`]),
      pending,
      "github-copilot",
    )
    expect(pending.size).toBe(0)
    expect(await outcome).toEqual({ sessionId: "sess_fixture_01" })
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("write failure settles every pending request without reflecting raw error text", async () => {
    const pending: PendingMap = new Map()
    const rawFailure = testToken("disk full at /Users/operator-home/x ", "Bearer", " ", "q".repeat(32))
    const state: OutboundState = { methodsSent: [], promptFramesSent: 0 }
    const other = waitForResponse(pending, 99, "devin")
    const otherError = other.then(() => undefined, (error: unknown) => errorMessageOf(error))
    let next = 0
    const channel: LiveRequestChannel = {
      harness: "devin",
      transport: { write: async () => { throw new Error(rawFailure) } },
      state,
      pending,
      nextId: () => ++next,
    }
    const requestError = liveRequest("initialize", { protocolVersion: 1 }, channel)
      .then(() => undefined, (error: unknown) => errorMessageOf(error))
    const [requestFailure, otherFailure] = await Promise.all([requestError, otherError])
    expect(pending.size).toBe(0)
    expect(state).toEqual({ methodsSent: [], promptFramesSent: 0 })
    expect(requestFailure).toBe("devin: live conformance write failed")
    expect(otherFailure).toBe(requestFailure)
    expect(requestFailure).not.toContain("operator-home")
    expect(requestFailure).not.toContain("q".repeat(32))
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("liveRequest bounds slow writes and does not orphan rejections when response settles before flush", async () => {
    const unhandled = await trackUnhandledRejections(async () => {
      const hungPending: PendingMap = new Map()
      let seq = 0
      const hungChannel: LiveRequestChannel = {
        harness: "devin",
        transport: { write: () => new Promise<void>(() => {}) },
        state: { methodsSent: [], promptFramesSent: 0 },
        pending: hungPending,
        nextId: () => ++seq,
      }
      const hungOutcome = await raceWithDeadline(
        liveRequest("initialize", { protocolVersion: 1 }, hungChannel, 25)
          .then(() => "RESOLVED", (error: unknown) => errorMessageOf(error)),
        150,
        "HUNG_PAST_TIMEOUT",
      )
      expect(hungOutcome).toBe("devin: live conformance timed out waiting for response 1")
      expect(hungPending.size).toBe(0)

      const flushPending: PendingMap = new Map()
      let rejectFlush: (error: Error) => void = () => {}
      let flushSeq = 0
      const flushChannel: LiveRequestChannel = {
        harness: "cursor",
        transport: {
          write: () =>
            new Promise<void>((_, reject) => {
              rejectFlush = reject
              const waiter = flushPending.get(1)
              waiter?.reject(new Error("cursor: JSON-RPC error (-32000)"))
              flushPending.delete(1)
            }),
        },
        state: { methodsSent: [], promptFramesSent: 0 },
        pending: flushPending,
        nextId: () => ++flushSeq,
      }
      const earlyRejectOutcome = await raceWithDeadline(
        liveRequest("initialize", { protocolVersion: 1 }, flushChannel, 200)
          .then(() => "RESOLVED", (error: unknown) => errorMessageOf(error)),
        150,
        "WAITED_FOR_FLUSH",
      )
      expect(earlyRejectOutcome).toBe("cursor: JSON-RPC error (-32000)")
      rejectFlush(new Error("late flush error"))

      const fastPending: PendingMap = new Map()
      let rejectFastFlush: (error: Error) => void = () => {}
      let fastSeq = 0
      const fastChannel: LiveRequestChannel = {
        harness: "cursor",
        transport: {
          write: () =>
            new Promise<void>((_, reject) => {
              rejectFastFlush = reject
              const waiter = fastPending.get(1)
              waiter?.resolve({ protocolVersion: 1 })
              fastPending.delete(1)
            }),
        },
        state: { methodsSent: [], promptFramesSent: 0 },
        pending: fastPending,
        nextId: () => ++fastSeq,
      }
      const fastResolveOutcome = await raceWithDeadline(
        liveRequest("initialize", { protocolVersion: 1 }, fastChannel, 200),
        150,
        "WAITED_FOR_FLUSH",
      )
      expect(fastResolveOutcome).toEqual({ protocolVersion: 1 })
      expect(fastChannel.state.methodsSent).toEqual(["initialize"])
      rejectFastFlush(new Error("late flush error after resolve"))
    })
    expect(unhandled).toEqual([])
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("owned detached group reaps worker retaining stdout after leader exit and retains cwd if unconfirmed", async () => {
    const leaderExited: SubprocessHandle = { pid: 4242, exited: Promise.resolve(0), kill: () => {} }
    const ownedGroup = resolveOwnedTarget(true, 4242, 4242, 9000, "darwin")
    let workerAlive = true
    const pidSignals: Array<{ pid: number; signal: number | NodeJS.Signals }> = []
    const groupSignals: Array<{ pgid: number; signal: number | NodeJS.Signals }> = []
    let removedReaped = false
    let streamCancelled = false
    const stalledStream = stalledPullStream(() => { streamCancelled = true })
    const pending: PendingMap = new Map()
    const waiterOutcome = waitForResponse(pending, 1, "devin").then(() => "RESOLVED", errorMessageOf)
    const abort = new AbortController()
    const pumping = pumpLiveStdout(stalledStream, pending, "devin", abort.signal)
    const drained = await raceWithDeadline(
      cleanupLiveRun("devin", leaderExited, pumping, () => { removedReaped = true }, {
        ctx: { platform: "darwin" }, ownedTarget: ownedGroup, graceMs: 25, stageMs: 25, settleMs: 50, pumpWaitMs: 25, selfPid: 9000,
        cancelPump: () => { abort.abort() },
        ops: {
          probePid: () => "dead",
          probeGroup: () => (workerAlive ? "alive" : "dead"),
          listGroupMembers: async () => (workerAlive ? [4243] : []),
          signalPid: (pid, signal) => { pidSignals.push({ pid, signal }) },
          signalGroup: (pgid, signal) => { groupSignals.push({ pgid, signal }); if (signal === "SIGKILL") workerAlive = false },
        },
      }),
      500, "REAP_HUNG",
    )
    expect(drained).toBe(false)
    expect(pidSignals).toEqual([])
    expect(groupSignals).toEqual([{ pgid: 4242, signal: "SIGTERM" }, { pgid: 4242, signal: "SIGKILL" }])
    expect(streamCancelled).toBe(true)
    expect(stalledStream.locked).toBe(false)
    expect(pending.size).toBe(0)
    expect(await waiterOutcome).toBe("devin: live conformance stdout read cancelled")
    expect(removedReaped).toBe(true)

    let removedSurvivor = false
    let survivorPumpCancelled = false
    const survivorStream = stalledPullStream(async () => { await new Promise((r) => setTimeout(r, 15)); survivorPumpCancelled = true })
    const survivorAbort = new AbortController()
    const survivorPending: PendingMap = new Map()
    const survivorWaiterOutcome = waitForResponse(survivorPending, 1, "cursor").then(() => "RESOLVED", errorMessageOf)
    const survivorPumping = pumpLiveStdout(survivorStream, survivorPending, "cursor", survivorAbort.signal)
    await expect(
      cleanupLiveRun("cursor", leaderExited, survivorPumping, () => { removedSurvivor = true }, {
        ctx: { platform: "darwin" }, ownedTarget: ownedGroup, graceMs: 20, stageMs: 20, settleMs: 20, pumpWaitMs: 120, selfPid: 9000,
        cancelPump: () => { survivorAbort.abort() },
        ops: { probePid: () => "dead", probeGroup: () => "alive", listGroupMembers: async () => [4243], signalPid: () => {}, signalGroup: () => {} },
      }),
    ).rejects.toThrow(/unconfirmed \(survivors, 1 survivor\(s\)\)/)
    expect(removedSurvivor).toBe(false)
    expect(survivorPumpCancelled).toBe(true)
    expect(survivorStream.locked).toBe(false)
    expect(survivorPending.size).toBe(0)
    expect(await survivorWaiterOutcome).toBe("cursor: live conformance stdout read cancelled")
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("never signals unowned groups, fails closed on unverified ownership, and retains cwd on unobserved tree", async () => {
    expect(resolveOwnedTarget(false, 4242, 4242, 9000, "darwin")).toEqual({ kind: "leader-only" })
    expect(resolveOwnedTarget(true, 4242, 4249, 9000, "darwin")).toEqual({ kind: "leader-only" })
    expect(resolveOwnedTarget(true, 9000, 9000, 9000, "darwin")).toEqual({ kind: "leader-only" })
    expect(resolveOwnedTarget(true, 1, 1, 9000, "darwin")).toEqual({ kind: "leader-only" })
    expect(resolveOwnedTarget(true, 4242, 4242, 9000, "win32")).toEqual({ kind: "leader-only" })
    expect(resolveOwnedTarget(true, 4242, 4242, 9000, "darwin")).toEqual({ kind: "group", processGroupId: 4242 })

    const liveProc: SubprocessHandle = { pid: 5151, exited: new Promise<number>(() => {}), kill: () => {} }
    const exitedProc: SubprocessHandle = { pid: 5151, exited: Promise.resolve(0), kill: () => {} }
    const groupTarget: OwnedProcessTarget = { kind: "group", processGroupId: 5151 }
    expect(await verifyOwnedProcessGroup(liveProc, groupTarget, { selfPid: 9000, timeoutMs: 25, listGroupMembers: async () => [5151, 5152] })).toEqual(groupTarget)
    expect(await verifyOwnedProcessGroup(liveProc, groupTarget, { selfPid: 9000, timeoutMs: 25, listGroupMembers: async () => [9999] })).toEqual({ kind: "leader-only" })
    expect(await verifyOwnedProcessGroup(liveProc, groupTarget, { selfPid: 9000, timeoutMs: 15, listGroupMembers: () => new Promise(() => {}) })).toEqual({ kind: "leader-only" })
    expect(await verifyOwnedProcessGroup(liveProc, groupTarget, { selfPid: 9000, timeoutMs: 25, listGroupMembers: async () => { throw new Error("ps failed") } })).toEqual({ kind: "leader-only" })
    expect(await verifyOwnedProcessGroup(liveProc, groupTarget, { selfPid: 9000, timeoutMs: 0, listGroupMembers: async () => [5151] })).toEqual({ kind: "leader-only" })
    expect(await verifyOwnedProcessGroup(exitedProc, groupTarget, { selfPid: 9000, timeoutMs: 25, listGroupMembers: async () => [5152] })).toEqual(groupTarget)

    let groupSignalled = false
    let groupProbed = false
    let removedUnowned = false
    let pumpDone = false
    const unownedStream = stalledPullStream(async () => { await new Promise((r) => setTimeout(r, 10)); pumpDone = true })
    const abort = new AbortController()
    const pumping = pumpLiveStdout(unownedStream, new Map(), "devin", abort.signal)
    await expect(
      cleanupLiveRun("devin", exitedProc, pumping, () => { removedUnowned = true }, {
        ctx: { platform: "darwin" }, ownedTarget: { kind: "group", processGroupId: 9999 }, graceMs: 10, stageMs: 10, settleMs: 10, pumpWaitMs: 100, selfPid: 9000,
        cancelPump: () => { abort.abort() },
        ops: { probePid: () => "dead", probeGroup: () => { groupProbed = true; return "alive" }, signalGroup: () => { groupSignalled = true }, listGroupMembers: async () => [9999] },
      }),
    ).rejects.toThrow(/unconfirmed \(unobserved, 0 survivor\(s\)\)/)
    expect(groupSignalled).toBe(false)
    expect(groupProbed).toBe(false)
    expect(removedUnowned).toBe(false)
    expect(pumpDone).toBe(true)

    let removedNoListing = false
    await expect(
      cleanupLiveRun("cursor", exitedProc, new Promise<void>(() => {}), () => { removedNoListing = true }, {
        ctx: { platform: "darwin" }, ownedTarget: groupTarget, graceMs: 10, stageMs: 15, settleMs: 10, pumpWaitMs: 15, selfPid: 9000,
        ops: { probePid: () => "dead", probeGroup: () => "alive", signalGroup: () => {}, listGroupMembers: () => new Promise(() => {}) },
      }),
    ).rejects.toThrow(/unconfirmed \(unobserved, 0 survivor\(s\)\)/)
    expect(removedNoListing).toBe(false)

    let removedNoProc = false
    expect(await cleanupLiveRun("devin", undefined, undefined, () => { removedNoProc = true })).toBe(true)
    expect(removedNoProc).toBe(true)

    let removedError = false
    let errorPumpCancelled = false
    const errorMsg = await cleanupLiveRun("devin", exitedProc, new Promise<void>(() => {}), () => { removedError = true }, {
      ctx: { platform: "darwin" }, ownedTarget: groupTarget, graceMs: 5, stageMs: 5, settleMs: 5, pumpWaitMs: 10, selfPid: 9000,
      cancelPump: () => { errorPumpCancelled = true },
      ops: { probePid: () => { throw new Error("secret-path-boom") }, probeGroup: () => "alive" },
    }).then(() => "RESOLVED", errorMessageOf)
    expect(errorMsg).toBe("devin: live conformance process tree cleanup failed; retained scratch directory")
    expect(errorMsg).not.toContain("secret-path-boom")
    expect(removedError).toBe(false)
    expect(errorPumpCancelled).toBe(true)
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  test("shared RPC deadline clamps late close, reserves teardown margin, and avoids orphaned timers", async () => {
    expect(RPC_BUDGET_MS + TEARDOWN_RESERVE_MS + DEADLINE_MARGIN_MS).toBe(LIVE_TEST_TIMEOUT_MS)
    for (const total of [TEARDOWN_RESERVE_MS, 3_000, 500, 0]) {
      const b = deriveTeardownBudgets(total)
      expect(3 * b.stageMs + b.graceMs + b.settleMs + b.pumpWaitMs).toBeLessThanOrEqual(total)
    }
    let clock = 0
    const fakeBudget = createRpcBudget(LIVE_TEST_TIMEOUT_MS - DEADLINE_MARGIN_MS, TEARDOWN_RESERVE_MS, REQUEST_TIMEOUT_MS, () => clock)
    expect(fakeBudget.nextTimeoutMs()).toBe(20_000)
    clock = 19_000; expect(fakeBudget.nextTimeoutMs()).toBe(16_000)
    clock = 34_950; expect(fakeBudget.nextTimeoutMs()).toBe(50); expect(fakeBudget.remainingTeardownMs()).toBe(8_050)
    clock = 35_000; expect(fakeBudget.nextTimeoutMs()).toBe(0); expect(fakeBudget.remainingTeardownMs()).toBe(8_000)

    const exhaustedWrites: string[] = []
    const exhaustedPending: PendingMap = new Map()
    let exhaustedSeq = 0
    const exhaustedChannel: LiveRequestChannel = { harness: "devin", transport: { write: (line) => { exhaustedWrites.push(line) } }, state: { methodsSent: [], promptFramesSent: 0 }, pending: exhaustedPending, nextId: () => ++exhaustedSeq, budget: fakeBudget }
    await expect(liveRequest("session/close", { sessionId: "sess_01" }, exhaustedChannel)).rejects.toThrow("devin: live conformance deadline exhausted before session/close")
    expect(exhaustedWrites).toEqual([])
    expect(exhaustedPending.size).toBe(0)

    const unhandled = await trackUnhandledRejections(async () => {
      const started = Date.now()
      const deadlineMs = started + 150
      const budget = createRpcBudget(deadlineMs, 60, 55)
      const pending: PendingMap = new Map()
      let seq = 0
      const channel: LiveRequestChannel = {
        harness: "cursor", state: { methodsSent: [], promptFramesSent: 0 }, pending, nextId: () => ++seq, budget,
        transport: {
          write: (line) => {
            const parsed = asRecord(JSON.parse(line))
            const id = parsed?.["id"]
            const method = parsed?.["method"]
            if (typeof id !== "number" || (method !== "initialize" && method !== "session/new")) return
            setTimeout(() => {
              const waiter = pending.get(id)
              pending.delete(id)
              waiter?.resolve(method === "initialize" ? { protocolVersion: 1 } : { sessionId: "sess_late_01" })
            }, 30)
          },
        },
      }
      await liveRequest("initialize", { protocolVersion: 1 }, channel)
      await liveRequest("session/new", { cwd: "/workspace/sample", mcpServers: [] }, channel)
      const closeError = await liveRequest("session/close", { sessionId: "sess_late_01" }, channel).then(() => "RESOLVED", errorMessageOf)
      expect(closeError).toBe("cursor: live conformance timed out waiting for response 3")
      expect(pending.size).toBe(0)
      let removed = false
      const exited: SubprocessHandle = { pid: 6161, exited: Promise.resolve(0), kill: () => {} }
      await cleanupLiveRun("cursor", exited, Promise.resolve(), () => { removed = true }, {
        ctx: { platform: "darwin" }, ownedTarget: { kind: "group", processGroupId: 6161 }, deadlineMs, selfPid: 9000,
        ops: { probePid: () => "dead", probeGroup: () => "dead" },
      })
      expect(removed).toBe(true)
      expect(Date.now() - started).toBeLessThan(150)
    })
    expect(unhandled).toEqual([])
  }, FAKE_STREAM_TEST_TIMEOUT_MS)

  for (const harness of LIVE_PEERS) {
    test.skipIf(!LIVE_ENABLED)(`${harness}: zero-prompt initialize + session/new (+ advertised close) with allowlisted sends only`, async () => {
      const result = await runLiveHandshake(harness)
      expect(result.harness).toBe(harness)
      expect(result.sessionId.trim().length).toBeGreaterThan(0)
      expect(result.promptFramesSent).toBe(0)
      expect(result.methodsSent).toEqual(expect.arrayContaining(["initialize", "session/new"]))
      expect(result.methodsSent.every((method) => ALLOWED_OUTBOUND_METHODS.has(method))).toBe(true)
      expect(result.methodsSent.filter((method) => method === "initialize")).toHaveLength(1)
      expect(result.methodsSent.filter((method) => method === "session/new")).toHaveLength(1)
      expect(result.methodsSent.filter((method) => method === "session/close").length).toBeLessThanOrEqual(1)
    }, LIVE_TEST_TIMEOUT_MS)
  }
})
