import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { asRecord, asString } from "../../src/acp-types"
import {
  isWindowsPlatform,
  listProcessGroupMembers,
  normalizeSpawnArgv,
  pathFor,
  resolveCrossOsEnv,
  terminateSubprocess,
  type CrossOsEnv,
  type SubprocessHandle,
} from "../../src/cross-os-platform"
import { prepareProfileLaunchEnv } from "../../src/engine-launch"
import { antigravityProfile } from "../../src/harnesses/antigravity/profile"
import { resolveLaunch } from "../../src/launch-resolution"
import { PACKAGE_NAME, PACKAGE_VERSION } from "../../src/package-version"

export const LIVE_AGY_GATE_ENV = "HMOC_LIVE_ANTIGRAVITY_HANDSHAKE"
export const LIVE_ALLOWED_OUTBOUND_METHODS: ReadonlySet<string> = new Set(["initialize", "session/new", "session/close"])
export const LIVE_TEST_TIMEOUT_MS = 45_000
export const REQUEST_TIMEOUT_MS = 20_000
export const TEARDOWN_RESERVE_MS = 8_000
export const DEADLINE_MARGIN_MS = 2_000
export const RPC_BUDGET_MS = LIVE_TEST_TIMEOUT_MS - TEARDOWN_RESERVE_MS - DEADLINE_MARGIN_MS
const EXIT_GRACE_MS = 1_500
const EXIT_SETTLE_MS = 1_500
const EXIT_STAGE_MS = 1_000
const PUMP_DRAIN_WAIT_MS = 1_000

export interface LiveOutboundState { readonly methodsSent: string[]; promptFramesSent: number }
export interface LiveOutboundTransport { write(line: string): void | Promise<void> }
export interface LivePendingWaiter { resolve(value: unknown): void; reject(error: Error): void }
export type LivePendingMap = Map<number, LivePendingWaiter>
export type LiveRequestMethod = "initialize" | "session/new" | "session/close"
export interface LiveRpcBudget { readonly rpcDeadlineMs: number; nextTimeoutMs(): number; remainingTeardownMs(): number }
export interface LiveRequestChannel {
  readonly harness: string
  readonly transport: LiveOutboundTransport
  readonly state: LiveOutboundState
  readonly pending: LivePendingMap
  readonly nextId: () => number
  readonly budget?: LiveRpcBudget
}
export type OwnedProcessTarget = { readonly kind: "group"; readonly processGroupId: number } | { readonly kind: "leader-only" }
export interface DirectAgyLaunchCheck {
  readonly launchKind: "direct-cli"
  readonly executable: string
  readonly argv: readonly string[]
}
export interface LiveAntigravityHandshakeResult {
  readonly launchKind: "direct-cli"
  readonly protocolVersion: number
  readonly loadSession: boolean
  readonly sessionId: string
  readonly advertisedModelIds: readonly string[]
  readonly configOptionIds: readonly string[]
  readonly methodsSent: readonly string[]
  readonly promptFramesSent: number
  readonly advertisedClose: boolean
  readonly sessionClosed: boolean
}

export const liveAntigravityGateEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  env[LIVE_AGY_GATE_ENV] === "1"

export const assertLiveAllowedMethod = (method: string): void => {
  if (!LIVE_ALLOWED_OUTBOUND_METHODS.has(method)) {
    throw new Error(`outbound ACP method ${method} refused before write by the live allowlist`)
  }
}

export const assertDirectAgyCliLaunch = (
  input: { readonly executable: string; readonly argv: readonly string[]; readonly source?: string },
  platform: string,
): DirectAgyLaunchCheck => {
  const base = pathFor(platform).basename(input.executable).toLowerCase()
  const argv0Base = input.argv[0] === undefined ? "" : pathFor(platform).basename(input.argv[0]).toLowerCase()
  const isManagedBinary =
    input.source === "managed" ||
    /^agy_acp_server/.test(base) ||
    /^agy_acp_server/.test(argv0Base) ||
    base.endsWith(".par") ||
    argv0Base.endsWith(".par")
  if (isManagedBinary || input.argv.length < 2 || input.argv[1] !== "acp") {
    throw new Error("antigravity: direct agy acp CLI launch required; managed server fallback refused")
  }
  return { launchKind: "direct-cli", executable: input.executable, argv: [...input.argv] }
}

const remainingBudgetMs = (deadlineMs: number, now: () => number = Date.now): number => Math.max(0, deadlineMs - now())

export const createLiveRpcBudget = (
  deadlineMs: number,
  teardownReserveMs = TEARDOWN_RESERVE_MS,
  perRequestMs = REQUEST_TIMEOUT_MS,
  now: () => number = Date.now,
): LiveRpcBudget => {
  const rpcDeadlineMs = deadlineMs - teardownReserveMs
  return {
    rpcDeadlineMs,
    nextTimeoutMs: () => Math.min(perRequestMs, remainingBudgetMs(rpcDeadlineMs, now)),
    remainingTeardownMs: () => remainingBudgetMs(deadlineMs, now),
  }
}

export const deriveTeardownBudgets = (totalMs: number) => {
  const clamped = Math.max(0, totalMs)
  const pumpWaitMs = Math.min(PUMP_DRAIN_WAIT_MS, clamped)
  const terminateBudgetMs = Math.max(0, clamped - pumpWaitMs)
  return {
    pumpWaitMs,
    stageMs: Math.min(EXIT_STAGE_MS, Math.floor(terminateBudgetMs / 6)),
    graceMs: Math.min(EXIT_GRACE_MS, Math.floor(terminateBudgetMs / 4)),
    settleMs: Math.min(EXIT_SETTLE_MS, Math.floor(terminateBudgetMs / 4)),
  }
}

const isValidOwnedPid = (pid: number | undefined, selfPid: number): pid is number =>
  pid !== undefined && Number.isSafeInteger(pid) && pid > 1 && pid !== selfPid

export const resolveOwnedTarget = (
  detached: boolean,
  pid: number | undefined,
  recordedGroupId: number | null,
  selfPid: number,
  platform: string,
): OwnedProcessTarget =>
  !isWindowsPlatform(platform) && detached && isValidOwnedPid(pid, selfPid) && recordedGroupId === pid
    ? { kind: "group", processGroupId: pid }
    : { kind: "leader-only" }

const isExitedSettled = (proc: SubprocessHandle): Promise<boolean> =>
  Promise.race([Promise.resolve(proc.exited).then(() => true, () => true), Promise.resolve().then(() => false)])

export const verifyOwnedProcessGroup = async (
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

export const sendLiveOutbound = async (
  method: string,
  params: Record<string, unknown>,
  id: number,
  transport: LiveOutboundTransport,
  state: LiveOutboundState,
  response?: Promise<unknown>,
): Promise<void> => {
  assertLiveAllowedMethod(method)
  const written = Promise.resolve().then(() => transport.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`))
  if (response !== undefined) written.catch(() => {})
  await (response === undefined ? written : Promise.race([written, response]))
  if (method === "session/prompt") state.promptFramesSent += 1
  state.methodsSent.push(method)
}

const settlePending = (pending: LivePendingMap, error: Error): void => {
  const waiters = [...pending.values()]
  pending.clear()
  for (const waiter of waiters) waiter.reject(error)
}

export const waitForLiveResponse = (
  pending: LivePendingMap,
  id: number,
  harness: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<unknown> => {
  if (timeoutMs <= 0) return Promise.reject(new Error(`${harness}: live handshake deadline exhausted`))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${harness}: live handshake timed out waiting for response ${id}`))
    }, timeoutMs)
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value) },
      reject: (error) => { clearTimeout(timer); reject(error) },
    })
  })
}

export const pumpLiveStdout = async (
  stdout: ReadableStream<Uint8Array>,
  pending: LivePendingMap,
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
    settlePending(pending, new Error(`${harness}: live handshake ${reason}`))
  }
  const onAbort = (): void => {
    fail("stdout read cancelled")
    cancelPromise ??= reader.cancel().catch(() => undefined)
  }
  try {
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener("abort", onAbort, { once: true })
    for (;;) {
      const { done, value } = await reader.read()
      if (done) { fail("stdout closed before response"); return }
      buffer += decoder.decode(value, { stream: true })
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (line === "") continue
        let frame: unknown
        try { frame = JSON.parse(line) } catch { fail("received malformed JSON-RPC output"); return }
        const record = asRecord(frame)
        if (record === undefined || record["jsonrpc"] !== "2.0") { fail("received malformed JSON-RPC output"); return }
        const hasMethod = Object.hasOwn(record, "method")
        const hasResult = Object.hasOwn(record, "result")
        const hasError = Object.hasOwn(record, "error")
        if (hasMethod) {
          if (typeof record["method"] !== "string" || hasResult || hasError) { fail("received malformed JSON-RPC output"); return }
          continue
        }
        const id = record["id"]
        if (typeof id !== "number") continue
        if (!Number.isSafeInteger(id) || hasResult === hasError) { fail("received malformed JSON-RPC output"); return }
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
    try { reader.releaseLock() } catch {}
  }
}

export const liveRequest = async (
  method: LiveRequestMethod,
  params: Record<string, unknown>,
  channel: LiveRequestChannel,
  timeoutMs?: number,
): Promise<unknown> => {
  const { harness, transport, state, pending, nextId, budget } = channel
  assertLiveAllowedMethod(method)
  const budgetTimeout = budget?.nextTimeoutMs()
  const effectiveTimeoutMs =
    timeoutMs === undefined ? (budgetTimeout ?? REQUEST_TIMEOUT_MS) : budgetTimeout === undefined ? timeoutMs : Math.min(timeoutMs, budgetTimeout)
  if (effectiveTimeoutMs <= 0) throw new Error(`${harness}: live handshake deadline exhausted before ${method}`)
  const id = nextId()
  const response = waitForLiveResponse(pending, id, harness, effectiveTimeoutMs)
  try {
    await sendLiveOutbound(method, params, id, transport, state, response)
  } catch {
    if (pending.has(id)) settlePending(pending, new Error(`${harness}: live handshake write failed`))
  }
  return response
}

export const sessionClosesAdvertised = (initialized: unknown): boolean => {
  const capabilities = asRecord(asRecord(initialized)?.["agentCapabilities"])
  for (const key of ["sessionCapabilities", "session"]) {
    const close = asRecord(capabilities?.[key])?.["close"]
    if (close === true || asRecord(close) !== undefined) return true
  }
  return false
}

export const executeZeroPromptHandshakeProtocol = async (
  channel: LiveRequestChannel,
  cwd: string,
): Promise<Omit<LiveAntigravityHandshakeResult, "launchKind">> => {
  const initialized = await liveRequest("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
  }, channel)
  const initRaw = asRecord(initialized)
  const protocolVersion = typeof initRaw?.["protocolVersion"] === "number" ? initRaw["protocolVersion"] : -1
  if (protocolVersion !== 1) throw new Error(`${channel.harness}: initialize did not select ACP protocolVersion 1`)
  const loadSession = asRecord(initRaw?.["agentCapabilities"])?.["loadSession"] === true
  const sessionRaw = asRecord(await liveRequest("session/new", { cwd, mcpServers: [] }, channel))
  const sessionId = asString(sessionRaw?.["sessionId"]) ?? ""
  if (sessionId.trim() === "") throw new Error(`${channel.harness}: session/new returned no non-empty sessionId`)
  const advertisedModelIds: string[] = []
  const configOptionIds: string[] = []
  for (const entry of Array.isArray(sessionRaw?.["configOptions"]) ? sessionRaw["configOptions"] : []) {
    const opt = asRecord(entry)
    const optId = asString(opt?.["id"])
    if (optId !== undefined) configOptionIds.push(optId)
    if (opt?.["category"] === "model" && Array.isArray(opt["options"])) {
      for (const c of opt["options"]) {
        const val = asString(asRecord(c)?.["value"])
        if (val !== undefined) advertisedModelIds.push(val)
      }
    }
  }
  const rawAvail = asRecord(sessionRaw?.["models"])?.["availableModels"]
  if (Array.isArray(rawAvail)) {
    for (const entry of rawAvail) {
      const modelId = asString(asRecord(entry)?.["modelId"])
      if (modelId !== undefined && !advertisedModelIds.includes(modelId)) advertisedModelIds.push(modelId)
    }
  }
  const advertisedClose = sessionClosesAdvertised(initialized)
  let sessionClosed = false
  if (advertisedClose) {
    await liveRequest("session/close", { sessionId }, channel)
    sessionClosed = true
  }
  return {
    protocolVersion, loadSession, sessionId, advertisedModelIds, configOptionIds,
    methodsSent: [...channel.state.methodsSent], promptFramesSent: channel.state.promptFramesSent,
    advertisedClose, sessionClosed,
  }
}

const waitForPumpDrain = (pumping: Promise<void>, timeoutMs: number, onTimeout: () => void): Promise<boolean> => {
  const settledPromise = pumping.then(() => true, () => true)
  if (timeoutMs <= 0) {
    return Promise.race([settledPromise, Promise.resolve().then(() => false)]).then((done) => {
      if (!done) onTimeout()
      return done
    })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) })
  return Promise.race([settledPromise, timeout])
    .then((done) => { if (!done) onTimeout(); return done })
    .finally(() => { if (timer !== undefined) clearTimeout(timer) })
}

export const runLiveAntigravityZeroPromptHandshake = async (
  scratchRoot: string,
  osCtx: CrossOsEnv = resolveCrossOsEnv(),
): Promise<LiveAntigravityHandshakeResult> => {
  const detached = !isWindowsPlatform(osCtx.platform)
  const deadlineMs = Date.now() + LIVE_TEST_TIMEOUT_MS - DEADLINE_MARGIN_MS
  const budget = createLiveRpcBudget(deadlineMs)
  const sterileCwd = mkdtempSync(join(scratchRoot, "hmoc-live-antigravity-"))
  const state: LiveOutboundState = { methodsSent: [], promptFramesSent: 0 }
  let proc: SubprocessHandle | undefined
  let ownedTarget: OwnedProcessTarget = { kind: "leader-only" }
  let pumping: Promise<void> | undefined
  const pumpAbort = new AbortController()
  try {
    const { launchEnv } = prepareProfileLaunchEnv(antigravityProfile, process.env, undefined, false)
    const resolution = (() => {
      try { return resolveLaunch(antigravityProfile.launch, {}, sterileCwd, launchEnv) } catch {
        throw new Error("antigravity: launch resolution failed")
      }
    })()
    if (resolution.outcome.kind !== "resolved") throw new Error("antigravity: live agy binary could not be resolved")
    const direct = assertDirectAgyCliLaunch({ ...resolution.outcome, source: resolution.source }, osCtx.platform)
    const argv = normalizeSpawnArgv(direct.argv, osCtx)
    const child = (() => {
      try {
        return Bun.spawn([...argv], {
          cwd: sterileCwd, env: launchEnv, stdin: "pipe", stdout: "pipe", stderr: "ignore",
          ...(detached ? { detached: true } : {}),
        })
      } catch {
        throw new Error("antigravity: spawn failed")
      }
    })()
    proc = child
    ownedTarget = await verifyOwnedProcessGroup(
      child,
      resolveOwnedTarget(detached, child.pid, detached ? child.pid : null, process.pid, osCtx.platform),
      { timeoutMs: Math.min(EXIT_STAGE_MS, remainingBudgetMs(budget.rpcDeadlineMs)) },
    )
    const pending: LivePendingMap = new Map()
    let seq = 0
    const channel: LiveRequestChannel = {
      harness: "antigravity", state, pending, nextId: () => ++seq, budget,
      transport: { write: async (line) => { child.stdin.write(line); await child.stdin.flush() } },
    }
    pumping = pumpLiveStdout(child.stdout, pending, "antigravity", pumpAbort.signal)
    const outcome = await executeZeroPromptHandshakeProtocol(channel, sterileCwd)
    return { launchKind: direct.launchKind, ...outcome }
  } finally {
    const tb = deriveTeardownBudgets(budget.remainingTeardownMs())
    if (proc !== undefined) {
      const safeGroupId =
        ownedTarget.kind === "group" && !isWindowsPlatform(osCtx.platform) &&
        isValidOwnedPid(proc.pid, process.pid) && ownedTarget.processGroupId === proc.pid
          ? ownedTarget.processGroupId
          : undefined
      const receipt = await terminateSubprocess(proc, {
        ctx: osCtx, graceMs: tb.graceMs, stageMs: tb.stageMs, settleMs: tb.settleMs,
        ...(safeGroupId !== undefined ? { processGroupId: safeGroupId } : {}),
      })
      if (!receipt.cleared) {
        pumpAbort.abort()
        if (pumping !== undefined) await waitForPumpDrain(pumping, tb.pumpWaitMs, () => { pumpAbort.abort() })
        throw new Error(`antigravity: process tree cleanup unconfirmed (${receipt.reason}, ${receipt.survivors.length} survivor(s)); retained scratch directory`)
      }
    }
    if (pumping !== undefined) await waitForPumpDrain(pumping, tb.pumpWaitMs, () => { pumpAbort.abort() })
    rmSync(sterileCwd, { recursive: true, force: true })
  }
}
