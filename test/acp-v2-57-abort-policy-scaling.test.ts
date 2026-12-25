import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Acp, devinDialect, type PermissionRequestParams } from "../src/acp"
import {
  DEFAULT_GRANULAR_DENY_POLICY,
  isEligibleForGranularDenyPersistence,
} from "../src/core/granular-deny-store"
import {
  decideScopeAdmission,
  foreignPermissionFloor,
  type NativeForeignCoverage,
  type NativePermissionRule,
  type NativeScopePolicy,
} from "../src/core/permission-policy"
import { createDispatchCell, dispatchCellFor } from "../src/delegation/dispatch-cell"
import { setupDelegation } from "../src/delegation/server"
import type { HarnessEngine, SpawnEngine } from "../src/engine-port"
import { claudeAcpProfile, devinProfile, type HarnessProfile } from "../src/harness-profile"
import { createV1CanonicalClient, wrapV1HarnessEngine } from "../src/harnesses/v1-session"
import { createGranularDenyKvStore } from "../src/opencode/granular-deny-kv"
import { resolveSeedCharBudget } from "../src/opencode/inputs/seed-budget"
import { createOpenCodeSubagentCancelHandler } from "../src/opencode/mcp-bridge/subagent-cancel-tool"
import {
  createNativeDelegationDriver,
  createSessionOwnershipRegistry,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeDelegationDriver,
  type NativeDelegationEvents,
  type NativeDelegationStore,
  type NativePermissionBridge,
  type NativeRoleScope,
} from "../src/opencode/provider-adapter"
import { parseSetupOptions, resolveOptionsGranularDenyPolicy } from "../src/project-options"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage, verifiedChildParentage } from "./support/parentage"
import { pluginHostDouble } from "./support/plugin-host"

const dirs: string[] = []
const drivers: NativeDelegationDriver[] = []
const clients: Acp[] = []
const cleanups: Array<() => Promise<void>> = []
const savedEnv = new Map<string, string | undefined>()

const setTempEnv = (key: string, value: string): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  process.env[key] = value
}

afterEach(async () => {
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => {})
  }
  for (const client of clients.splice(0).reverse()) {
    await client.close().catch(() => {})
  }
  for (const driver of drivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const tempWorkspace = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const memoryStore = (): NativeDelegationStore & { readonly data: Map<string, unknown> } => {
  const data = new Map<string, unknown>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => { data.set(key, value) },
    remove: async (key) => { data.delete(key) },
  }
}

const userMsg = (text: string): LanguageModelV3Message => ({
  role: "user",
  content: [{ type: "text", text }],
})

const primaryCall = (
  profile: HarnessProfile,
  sessionID: string,
  text: string,
  options?: {
    readonly agent?: string
    readonly ids?: readonly string[]
    readonly evidence?: "verified" | "unverified"
    readonly abortSignal?: AbortSignal
    readonly prompt?: readonly LanguageModelV3Message[]
    readonly syntheticRows?: readonly { readonly id: string; readonly text: string }[]
  },
): LanguageModelV3CallOptions => {
  const sim = simulatedNativeIds(profile.provider)
  const prompt = [...(options?.prompt ?? [userMsg(text)])]
  const base = sim.call(
    {
      headers: {
        "x-opencode-session-id": sessionID,
        [NATIVE_DELEGATION_KIND_HEADER]: "primary",
      },
      prompt,
      ...(options?.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    },
    {
      ...(options?.agent === undefined ? {} : { role: { agent: options.agent, system: "" } }),
      ...(options?.ids === undefined ? {} : { ids: options.ids }),
      ...(options?.evidence === undefined ? {} : { evidence: options.evidence }),
    },
  )
  if (options?.syntheticRows !== undefined) {
    const providerBucket = base.providerOptions?.[profile.provider]
    const rawStamp = providerBucket !== undefined && typeof providerBucket === "object" ? Reflect.get(providerBucket, "nd-consumed") : undefined
    if (rawStamp !== null && typeof rawStamp === "object") {
      const existingRows = Reflect.get(rawStamp, "rows")
      const nextRows = Array.isArray(existingRows)
        ? existingRows.map((row) => {
            if (row === null || typeof row !== "object") return row
            const id = Reflect.get(row, "id")
            const match = options.syntheticRows?.find((s) => s.id === id)
            return match === undefined ? row : { ...row, kind: "synthetic", text: match.text }
          })
        : []
      Reflect.set(rawStamp, "rows", nextRows)
    }
  }
  return base
}

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for: ${label}`)
    await Bun.sleep(5)
  }
}

const BLANKET_ALLOW: readonly NativePermissionRule[] = [
  { action: "*", resource: "*", effect: "allow", provenance: "role-or-operator" },
]

const REJECT_MENU: NonNullable<PermissionRequestParams["options"]> = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
]

describe("ACP-V2-57: Double-Esc abort settlement, ACP signal propagation, sibling-safe cancel timeout, policy relaxation, and scaling caps", () => {
  test("1a. AcpClient threads AbortSignal into session/new, session/load, session/set_mode, and session/set_config_option so hung RPCs abort immediately", async () => {
    const cwd = tempWorkspace("acp57-rpc-signal-")
    const hangPeerPath = join(cwd, "hang-peer.ts")
    writeFileSync(
      hangPeerPath,
      `
const decoder = new TextDecoder()
let buf = ""
const write = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\\n")
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true })
  let idx = buf.indexOf("\\n")
  while (idx !== -1) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (line) {
      const msg = JSON.parse(line)
      if (msg.method === "initialize") {
        write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
      } else if (msg.method === "session/new" && msg.params?._meta?.hang !== true) {
        write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "for_ok" } })
      }
      // All other RPCs (hanging session/new, session/load, session/set_mode, session/set_config_option) deliberately stay unanswered.
    }
    idx = buf.indexOf("\\n")
  }
}
`,
      "utf8",
    )

    const acp = await Acp.spawn({
      argv: [process.execPath, hangPeerPath],
      cwd,
      autoApprove: true,
      dialect: devinDialect,
      requestTimeoutMs: 60_000,
    })
    clients.push(acp)

    const created = await acp.newSession(cwd)
    expect(created.sessionId).toBe("for_ok")

    const client = createV1CanonicalClient(acp, "devin")

    const abortNew = new AbortController()
    const newStart = Date.now()
    const newPromise = client.newSession({ cwd }, { meta: { hang: true }, signal: abortNew.signal })
    setTimeout(() => abortNew.abort(new Error("user double-esc newSession")), 25)
    await expect(newPromise).rejects.toThrow(/double-esc newSession|aborted/i)
    expect(Date.now() - newStart).toBeLessThan(1_500)

    const abortLoad = new AbortController()
    const loadStart = Date.now()
    const loadPromise = client.resumeSession({ sessionId: "for_ok", cwd }, { signal: abortLoad.signal })
    setTimeout(() => abortLoad.abort(new Error("user double-esc loadSession")), 25)
    await expect(loadPromise).rejects.toThrow(/double-esc loadSession|aborted/i)
    expect(Date.now() - loadStart).toBeLessThan(1_500)

    const abortMode = new AbortController()
    const modeStart = Date.now()
    const modePromise = client.setConfigOption(
      { sessionId: "for_ok", configId: "mode", type: "id", value: "plan" },
      { route: "mode", signal: abortMode.signal },
    )
    setTimeout(() => abortMode.abort(new Error("user double-esc setMode")), 25)
    await expect(modePromise).rejects.toThrow(/double-esc setMode|aborted/i)
    expect(Date.now() - modeStart).toBeLessThan(1_500)

    const abortConfig = new AbortController()
    const configStart = Date.now()
    const configPromise = client.setConfigOption(
      { sessionId: "for_ok", configId: "model", type: "id", value: "swe-2" },
      { route: "option", signal: abortConfig.signal },
    )
    setTimeout(() => abortConfig.abort(new Error("user double-esc setConfigOption")), 25)
    await expect(configPromise).rejects.toThrow(/double-esc setConfigOption|aborted/i)
    expect(Date.now() - configStart).toBeLessThan(1_500)
  })

  test("1b. session.execution.interrupted aborts hung admission AND active prompt with undefined call.abortSignal while preserving streamState.usage across onAbort", async () => {
    const cwd = tempWorkspace("acp57-interrupt-")
    const store = memoryStore()
    let capturedEvents: NativeDelegationEvents | undefined
    let cancelCalls = 0
    let promptSignalSeen: AbortSignal | undefined
    let promptStarted = false
    let settlePrompt: ((outcome: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let hangNewSession = true
    let newSessionStarted = false
    let newSessionSignalAborted = false

    const spawnEngine: SpawnEngine = async (input) => {
      capturedEvents = input.events
      const engine = {
        alive: true,
        newSession: async (_dir: string, _mcp?: ReadonlyArray<never>, _meta?: Record<string, unknown>, signal?: AbortSignal) => {
          if (hangNewSession) {
            newSessionStarted = true
            return await new Promise<{
              sessionId: string
              modes: { currentModeId: string; availableModes: { id: string }[] }
              configOptions: { id: string; category: string; name: string; type: "select"; currentValue: string; options: { value: string; name: string }[] }[]
            }>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  newSessionSignalAborted = true
                  reject(signal.reason ?? new Error("newSession aborted"))
                },
                { once: true },
              )
            })
          }
          return {
            sessionId: "for_int_1",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            configOptions: [
              {
                id: "model",
                category: "model",
                name: "Model",
                type: "select" as const,
                currentValue: "swe-2",
                options: [{ value: "swe-2", name: "SWE-2" }],
              },
            ],
          }
        },
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        prompt: (_sid: string, _content: unknown, signal?: AbortSignal) => {
          promptStarted = true
          promptSignalSeen = signal
          return new Promise<{ stopReason: string; text: string; thoughts: string }>((resolve) => {
            settlePrompt = resolve
          })
        },
        cancel: async () => {
          cancelCalls += 1
          setTimeout(() => {
            settlePrompt?.({ stopReason: "cancelled", text: "partial", thoughts: "" })
          }, 20)
        },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {
          settlePrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
        },
      }
      return engine
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      spawnEngine,
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
    })
    drivers.push(driver)

    const cell = createDispatchCell(devinProfile.provider, devinProfile.sentinelModel)
    const token = {}
    cell.adopt({ driver, harnessId: devinProfile.id }, token, { resolveEndpoint: async () => undefined })

    // Phase A: interrupt during hung session/new admission (call.abortSignal omitted per v2.6.6 aisdk.ts)
    const admitResult = await cell.language.doStream(primaryCall(devinProfile, "ses_int_adm", "boot"))
    const admitParts = collectStream(admitResult.stream)
    await waitFor(() => newSessionStarted, "newSession RPC hung in admission")
    expect(driver.inFlightClaim("ses_int_adm")).toBe("admission")
    await cell.interruptSession("ses_int_adm", 10)
    await admitParts
    expect(newSessionSignalAborted).toBe(true)
    expect(driver.inFlightClaim("ses_int_adm")).toBeUndefined()

    // Phase B: interrupt during active executing prompt with undefined call.abortSignal
    hangNewSession = false
    const execResult = await cell.language.doStream(primaryCall(devinProfile, "ses_int_exec", "work"))
    const execPartsPromise = collectStream(execResult.stream)
    await waitFor(() => promptStarted, "prompt started")
    expect(promptSignalSeen).toBeDefined()
    expect(promptSignalSeen?.aborted).toBe(false)

    // Emit usage_update (25ms debounce timer) right before double-Esc abort; observed context bound must survive onAbort!
    capturedEvents?.onUpdate?.(
      "for_int_1",
      { sessionUpdate: "usage_update", used: 42_000, size: 1_000_000 },
      { inputTokens: 42_000, outputTokens: 1_200 },
    )
    await cell.interruptSession("ses_int_exec", 11)
    await execPartsPromise
    expect(cancelCalls).toBeGreaterThanOrEqual(1)
    expect(promptSignalSeen?.aborted).toBe(true)
    // Wait for fire-and-forget usage-bound persistence flushed by onAbort (not discarded via dispose()).
    await Bun.sleep(40)
    const evidenceDoc = store.data.get("catalog-evidence/devin")
    expect(JSON.stringify(evidenceDoc ?? {})).toContain("1000000")
  })

  test("1c. server.ts routes session.execution.interrupted event straight to mounted dispatch cells' interruptSession", async () => {
    const cwd = tempWorkspace("acp57-server-event-")
    const host = pluginHostDouble({ directory: cwd })
    const dispose = await setupDelegation(host.context)
    cleanups.push(dispose)

    const cell = dispatchCellFor(devinProfile.provider, devinProfile.sentinelModel, { directory: cwd })
    const interrupted: Array<{ readonly sessionID: string; readonly terminalSeq: number | undefined }> = []
    const sentinelToken = {}
    const spyDriver: NativeDelegationDriver = {
      ...cell.language,
      isIdle: () => true,
      ownsChild: () => false,
      interruptSession: async (sessionID, terminalSeq) => {
        interrupted.push({ sessionID, terminalSeq })
      },
      retire: async () => {},
      close: async () => {},
    }
    cell.adopt({ driver: spyDriver, harnessId: devinProfile.id }, sentinelToken, {
      resolveEndpoint: async () => undefined,
    })
    cleanups.push(async () => {
      cell.forget(sentinelToken)
    })

    host.emitEvent(
      Object.assign(
        {
          type: "session.execution.interrupted",
          data: { sessionID: "ses_server_int_1" },
        },
        { durable: { seq: 55 } },
      ),
    )
    await waitFor(() => interrupted.length === 1, "server routed session.execution.interrupted to cell.interruptSession")
    expect(interrupted).toEqual([{ sessionID: "ses_server_int_1", terminalSeq: 55 }])

    // Duplicate replay with same durable seq must NOT re-interrupt.
    host.emitEvent(
      Object.assign(
        {
          type: "session.execution.interrupted",
          data: { sessionID: "ses_server_int_1" },
        },
        { durable: { seq: 55 } },
      ),
    )
    await Bun.sleep(25)
    expect(interrupted).toHaveLength(1)
  })

  test("2. Re-entering doStream 43ms after double-Esc waits for settlingTurns cleanly; 19-synthetic <background-result> storm deduplicates by (sessionID, terminalSeq); non-abort collision uses truthful session copy", async () => {
    const cwd = tempWorkspace("acp57-settle-wake-")
    const store = memoryStore()
    const journals: Record<string, unknown>[] = []
    let promptCount = 0
    let settleTurn1: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let turn1Started = false
    let turn2Started = false
    let settleTurn2: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      bridgeJournal: (entry) => journals.push(entry),
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "for_wake_1",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        prompt: () => {
          promptCount += 1
          if (promptCount === 1) {
            turn1Started = true
            return new Promise((resolve) => {
              settleTurn1 = resolve
            })
          }
          if (promptCount === 2) {
            turn2Started = true
            return new Promise((resolve) => {
              settleTurn2 = resolve
            })
          }
          return Promise.resolve({ stopReason: "end_turn", text: `turn-${promptCount}`, thoughts: "" })
        },
        cancel: async () => {
          // Simulate a 120ms cancel settlement window (> 43ms re-entry gap from session-c83c4630).
          setTimeout(() => {
            settleTurn1?.({ stopReason: "cancelled", text: "", thoughts: "" })
          }, 120)
        },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {
          settleTurn1?.({ stopReason: "cancelled", text: "", thoughts: "" })
          settleTurn2?.({ stopReason: "cancelled", text: "", thoughts: "" })
        },
      }),
    })
    drivers.push(driver)

    // Start Turn 1 (root session).
    const r1 = await driver.doStream(primaryCall(devinProfile, "ses_c83c", "initial task", { ids: ["msg_u1"] }))
    const p1 = collectStream(r1.stream)
    await waitFor(() => turn1Started, "turn 1 started")

    // Control: while Turn 1 is actively running (NOT aborting), a concurrent non-steer turn refuses immediately with truthful "session ses_c83c" copy.
    const collisionParts = await collectStream(
      (await driver.doStream(primaryCall(devinProfile, "ses_c83c", "rival turn", { ids: ["msg_u1", "msg_rival"] }))).stream,
    )
    const collisionError = collisionParts.find((part) => part.type === "error")
    const collisionText = collisionError?.type === "error" && collisionError.error instanceof Error ? collisionError.error.message : ""
    expect(collisionText).toContain("session ses_c83c has a foreign turn in flight")
    expect(collisionText).not.toContain("child ses_c83c")

    // Fire double-Esc interrupt (takes 120ms for peer to settle).
    const intPromise = driver.interruptSession?.("ses_c83c", 77)
    expect(intPromise).toBeDefined()

    // 43ms later (while Turn 1 is STILL in settlingTurns!), flood 19 buffered synthetic <background-result> wakes for the same (ses_c83c, 77).
    await Bun.sleep(43)
    const stormStreams = await Promise.all(
      Array.from({ length: 19 }, (_, idx) => {
        const bgText = `<background-result kind="subagent" sessionID="ses_bg_${idx}" state="completed">child ${idx} done</background-result>`
        return driver.doStream(
          primaryCall(devinProfile, "ses_c83c", bgText, {
            ids: ["msg_u1", `msg_bg_${idx}`],
            prompt: [userMsg("initial task"), userMsg(bgText)],
            syntheticRows: [{ id: `msg_bg_${idx}`, text: bgText }],
          }),
        )
      }),
    )

    // Wait for Turn 1 settlement and let Turn 2 (the single surviving wake) finish cleanly.
    await intPromise
    await p1
    await waitFor(() => turn2Started, "single post-abort wake admitted after settlingTurns")
    settleTurn2?.({ stopReason: "end_turn", text: "handled wake", thoughts: "" })

    const stormResults = await Promise.all(stormStreams.map((res) => collectStream(res.stream)))
    const errors = stormResults.flat().filter((part) => part.type === "error")
    expect(errors).toEqual([])
    const finishes = stormResults.filter((parts) => parts.some((part) => part.type === "finish"))
    expect(finishes).toHaveLength(1)
    expect(journals.some((entry) => entry["event"] === "post-abort-wake-deduped")).toBe(true)

    // A genuine user prompt after the wake storm resets dedupe and succeeds cleanly.
    const followUp = await collectStream(
      (await driver.doStream(
        primaryCall(devinProfile, "ses_c83c", "next user prompt", {
          ids: ["msg_u1", "msg_bg_0", "msg_u2"],
          prompt: [userMsg("initial task"), userMsg("next user prompt")],
        }),
      )).stream,
    )
    expect(followUp.some((part) => part.type === "error")).toBe(false)
    expect(followUp.some((part) => part.type === "finish")).toBe(true)
  })

  test("3. Cancel timeout on Session A detaches and taints ONLY Session A while leaving concurrent sibling Session B undisturbed on the same engine slot", async () => {
    setTempEnv("HMOC_CANCEL_SETTLE_MS", "80")
    const cwd = tempWorkspace("acp57-sibling-cancel-")
    const store = memoryStore()
    const journals: Record<string, unknown>[] = []
    let spawnCount = 0
    let closeCount = 0
    let sessionSeq = 0
    let aStarted = false
    let bStarted = false
    let resolveB: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    const promptSessions: string[] = []
    const loadedSessions: string[] = []

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      bridgeJournal: (entry) => journals.push(entry),
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: async () => {
        spawnCount += 1
        let alive = true
        return {
          get alive() { return alive },
          newSession: async () => ({
            sessionId: `for_sib_${++sessionSeq}`,
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          loadSession: async (sid) => {
            loadedSessions.push(sid)
            return { modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }
          },
          prompt: (sid) => {
            promptSessions.push(sid)
            if (sid === "for_sib_1") {
              aStarted = true
              // Session A deliberately hangs forever and ignores session/cancel!
              return new Promise(() => {})
            }
            if (sid === "for_sib_2") {
              bStarted = true
              return new Promise((resolve) => {
                resolveB = resolve
              })
            }
            return Promise.resolve({ stopReason: "end_turn", text: `fresh-${sid}`, thoughts: "" })
          },
          cancel: async () => {
            // Unresponsive cancel for Session A.
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {
            alive = false
            closeCount += 1
            resolveB?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
        }
      },
    })
    drivers.push(driver)

    const streamA = await driver.doStream(primaryCall(devinProfile, "ses_sib_A", "task A", { ids: ["msg_a1"] }))
    const readerA = streamA.stream.getReader()
    await waitFor(() => aStarted, "Session A started")

    const streamB = await driver.doStream(primaryCall(devinProfile, "ses_sib_B", "task B", { ids: ["msg_b1"] }))
    const partsBPromise = collectStream(streamB.stream)
    await waitFor(() => bStarted, "Session B started")
    expect(spawnCount).toBe(1)

    // Cancel Session A -> hits 80ms cancel timeout while Session B is still active!
    await readerA.cancel()
    readerA.releaseLock()

    // Engine slot MUST NOT have been closed while Sibling B is running!
    expect(closeCount).toBe(0)
    expect(journals.some((entry) => entry["event"] === "session-cancel-timeout-isolated")).toBe(true)

    // Session B finishes completely undisturbed on the original engine!
    resolveB?.({ stopReason: "end_turn", text: "sibling B ok", thoughts: "" })
    const partsB = await partsBPromise
    expect(partsB.some((part) => part.type === "error")).toBe(false)
    expect(partsB.some((part) => part.type === "finish")).toBe(true)

    // Once Sibling B settled and became idle, the deferred slot recycle evicts and closes the tainted slot.
    await waitFor(() => closeCount === 1, "deferred slot eviction after sibling B becomes idle")

    // Session A's next turn MUST rotate fresh (new foreign session, NEVER re-loading tainted for_sib_1)!
    const retryA = primaryCall(devinProfile, "ses_sib_A", "task A retry", {
      ids: ["msg_a1", "msg_a2"],
      evidence: "verified",
      prompt: [userMsg("task A"), userMsg("task A retry")],
    })
    const aBucket = retryA.providerOptions?.[devinProfile.provider]
    const aStamp = aBucket !== undefined && typeof aBucket === "object" ? Reflect.get(aBucket, "nd-consumed") : undefined
    if (aStamp !== null && typeof aStamp === "object") {
      Reflect.set(aStamp, "history", [
        { id: "msg_a1", kind: "user", text: "task A" },
        { id: "msg_a2", kind: "user", text: "task A retry" },
      ])
    }
    const partsA2 = await collectStream((await driver.doStream(retryA)).stream)
    expect(partsA2.some((part) => part.type === "error")).toBe(false)
    expect(partsA2.some((part) => part.type === "finish")).toBe(true)
    expect(loadedSessions).not.toContain("for_sib_1")
    expect(promptSessions.at(-1)).toBe("for_sib_3")
  })

  test("4. Covered root, same-agent child, and cross-agent child tightening return rotate-for-tightened-role; uncovered tightening refuses with truthful session/child copy; child role-broadened stays fail-closed", () => {
    const floor = foreignPermissionFloor("/workspace/project", "darwin")
    const mediating: NativeForeignCoverage = {
      channels: [
        {
          id: "host-request-permission",
          actions: ["edit", "read", "shell", "grep", "webfetch", "external_directory", "*"],
          askMediation: "host-owned",
          evidence: "fixture: host ask mediation",
        },
      ],
    }
    const frozenUltra: NativeScopePolicy = {
      posture: "resolved",
      agent: "ultra",
      rules: BLANKET_ALLOW,
      denied: [],
      complete: true,
    }
    const tightenedRules: readonly NativePermissionRule[] = [
      ...BLANKET_ALLOW,
      { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" },
    ]

    // Root same-agent covered tightening -> rotate-for-tightened-role (fixes session-c83c4630 deadlock!)
    const rootCovered = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "root",
      frozen: frozenUltra,
      scope: { kind: "resolved", agent: "ultra", rules: tightenedRules, complete: true },
      coverage: mediating,
    })
    expect(rootCovered.kind).toBe("rotate-for-tightened-role")
    if (rootCovered.kind === "rotate-for-tightened-role") {
      expect(rootCovered.newlyRestricted).toEqual(["read"])
    }

    // Child same-agent covered tightening -> rotate-for-tightened-role
    const childSameCovered = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "child",
      frozen: { ...frozenUltra, agent: "executor" },
      scope: { kind: "resolved", agent: "executor", rules: tightenedRules, complete: true },
      coverage: mediating,
    })
    expect(childSameCovered.kind).toBe("rotate-for-tightened-role")

    // Child cross-agent covered tightening -> rotate-for-tightened-role
    const childCrossCovered = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "child",
      frozen: { ...frozenUltra, agent: "build" },
      scope: { kind: "resolved", agent: "plan", rules: tightenedRules, complete: true },
      coverage: mediating,
    })
    expect(childCrossCovered.kind).toBe("rotate-for-tightened-role")

    // Root uncovered tightening -> fail-closed refusal with truthful "this session's frozen bound policy" (NOT "this child's")
    const rootUncovered = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "root",
      frozen: frozenUltra,
      scope: {
        kind: "resolved",
        agent: "ultra",
        rules: [...BLANKET_ALLOW, { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" }],
        complete: true,
      },
      coverage: { channels: [] },
    })
    expect(rootUncovered.kind).toBe("refuse")
    if (rootUncovered.kind === "refuse") {
      expect(rootUncovered.reason).toBe("role-tightened")
      expect(rootUncovered.message).toContain("this session's frozen bound policy")
      expect(rootUncovered.message).not.toContain("this child's")
    }

    // Child uncovered tightening -> fail-closed refusal naming "this child's frozen bound policy"
    const childUncovered = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "child",
      frozen: { ...frozenUltra, agent: "executor" },
      scope: {
        kind: "resolved",
        agent: "executor",
        rules: [...BLANKET_ALLOW, { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" }],
        complete: true,
      },
      coverage: { channels: [] },
    })
    expect(childUncovered.kind).toBe("refuse")
    if (childUncovered.kind === "refuse") {
      expect(childUncovered.reason).toBe("role-tightened")
      expect(childUncovered.message).toContain("this child's frozen bound policy")
    }

    // Child cross-agent broadening stays strictly fail-closed
    const childBroadened = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "child",
      frozen: {
        posture: "resolved",
        agent: "plan",
        rules: [...BLANKET_ALLOW, { action: "edit", resource: "*", effect: "deny", provenance: "role-or-operator" }],
        denied: ["edit"],
        complete: true,
      },
      scope: { kind: "resolved", agent: "build", rules: BLANKET_ALLOW, complete: true },
      coverage: mediating,
    })
    expect(childBroadened.kind).toBe("refuse")
    if (childBroadened.kind === "refuse") {
      expect(childBroadened.reason).toBe("role-broadened")
    }
  })

  test("4b. Driver end-to-end: root same-agent tightening (ultra -> ultra with covered edit:ask) rotates cleanly via isCandidateTightening without deadlocking", async () => {
    const cwd = tempWorkspace("acp57-root-tighten-e2e-")
    const store = memoryStore()
    const journals: Record<string, unknown>[] = []
    let sessionSeq = 0
    const promptedSessions: string[] = []
    let currentScope: NativeRoleScope = {
      kind: "resolved",
      agent: "ultra",
      rules: BLANKET_ALLOW,
      complete: true,
    }

    const driver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: store,
      bridgeJournal: (entry) => journals.push(entry),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => currentScope,
      spawnEngine: async ({ events }) => ({
        alive: true,
        newSession: async () => ({
          sessionId: `for_ultra_${++sessionSeq}`,
          modes: {
            currentModeId: "acceptEdits",
            availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }],
          },
        }),
        loadSession: async () => ({
          modes: {
            currentModeId: "acceptEdits",
            availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }],
          },
        }),
        prompt: async (sid) => {
          promptedSessions.push(sid)
          return { stopReason: "end_turn", text: `ok-${sid}`, thoughts: "" }
        },
        cancel: async () => {},
        setMode: async (sid, modeId) => {
          events.onUpdate?.(sid, { sessionUpdate: "current_mode_update", currentModeId: modeId }, {})
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    drivers.push(driver)

    const t1 = await collectStream(
      (await driver.doStream(primaryCall(claudeAcpProfile, "ses_ultra_root", "turn 1", { agent: "ultra", ids: ["msg_u1"] }))).stream,
    )
    expect(t1.some((part) => part.type === "error")).toBe(false)
    expect(promptedSessions).toEqual(["for_ultra_1"])

    // Tighten same root agent ("ultra") with covered edit: ask (mediated by Claude asking mode "default").
    currentScope = {
      kind: "resolved",
      agent: "ultra",
      rules: [...BLANKET_ALLOW, { action: "edit", resource: "*", effect: "ask", provenance: "role-or-operator" }],
      complete: true,
    }
    const call2 = primaryCall(claudeAcpProfile, "ses_ultra_root", "turn 2", {
      agent: "ultra",
      ids: ["msg_u1", "msg_a1", "msg_u2"],
      evidence: "verified",
      prompt: [userMsg("turn 1"), { role: "assistant", content: [{ type: "text", text: "ok-for_ultra_1" }] }, userMsg("turn 2")],
    })
    const providerBucket = call2.providerOptions?.[claudeAcpProfile.provider]
    const rawStamp = providerBucket !== undefined && typeof providerBucket === "object" ? Reflect.get(providerBucket, "nd-consumed") : undefined
    if (rawStamp !== null && typeof rawStamp === "object") {
      Reflect.set(rawStamp, "history", [
        { id: "msg_u1", kind: "user", text: "turn 1" },
        { id: "msg_a1", kind: "assistant", text: "ok-for_ultra_1" },
        { id: "msg_u2", kind: "user", text: "turn 2" },
      ])
    }
    const t2 = await collectStream((await driver.doStream(call2)).stream)
    expect(t2.some((part) => part.type === "error")).toBe(false)
    expect(t2.some((part) => part.type === "finish")).toBe(true)
    expect(promptedSessions).toEqual(["for_ultra_1", "for_ultra_2"])
    expect(journals.some((entry) => entry["event"] === "role-tightened-rotate")).toBe(true)
  })

  test("5. GranularDenyPolicy defaults to 'explicit-only' (plain reject resolves reject_once without persisting), supports opt-in 'persist-plain-reject', and enforces explicit denies", async () => {
    expect(DEFAULT_GRANULAR_DENY_POLICY).toBe("explicit-only")
    expect(
      isEligibleForGranularDenyPersistence({
        policy: DEFAULT_GRANULAR_DENY_POLICY,
        slug: "action",
        resources: ["secret.txt"],
        declineSource: "user",
      }),
    ).toBe(false)
    expect(
      isEligibleForGranularDenyPersistence({
        policy: "persist-plain-reject",
        slug: "action",
        resources: ["secret.txt"],
        declineSource: "user",
      }),
    ).toBe(true)

    const parsedDefault = parseSetupOptions({})
    expect(parsedDefault.warnings).toEqual([])
    expect(resolveOptionsGranularDenyPolicy(parsedDefault)).toBe("explicit-only")
    const parsedOptIn = parseSetupOptions({ granularDenyPolicy: "persist-plain-reject" })
    expect(parsedOptIn.warnings).toEqual([])
    expect(resolveOptionsGranularDenyPolicy(parsedOptIn)).toBe("persist-plain-reject")
    expect(() => parseSetupOptions({ granularDenyPolicy: "always-persist" })).toThrow(/granularDenyPolicy/)

    const cwd = tempWorkspace("acp57-granular-policy-")
    writeFileSync(join(cwd, "secret.txt"), "top-secret", "utf8")
    const store = memoryStore()
    const explicitOnlyStore = createGranularDenyKvStore(store, { platform: "darwin" })
    expect(explicitOnlyStore.policy).toBe("explicit-only")

    let capturedEvents: NativeDelegationEvents | undefined
    let promptStarted = false
    let finishPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let askCount = 0
    const bridge: NativePermissionBridge = {
      ask: async (input) => {
        askCount += 1
        return { kind: "decided", id: input.id, effect: "deny", source: "user" }
      },
    }

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      granularDenyStore: explicitOnlyStore,
      permissionBridge: bridge,
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: async (input) => {
        capturedEvents = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "for_gd_57",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          loadSession: async () => ({}),
          prompt: () => {
            promptStarted = true
            return new Promise((resolve) => {
              finishPrompt = resolve
            })
          },
          cancel: async () => {
            finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {
            finishPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
        }
      },
    })
    drivers.push(driver)

    const r = await driver.doStream(primaryCall(devinProfile, "ses_gd_57", "run"))
    const partsPromise = collectStream(r.stream)
    await waitFor(() => promptStarted, "gd57 prompt started")

    // Plain user decline resolves reject_once WITHOUT auto-persisting a permanent deny.
    const first = await capturedEvents!.onPermission!({
      sessionId: "for_gd_57",
      toolCall: { toolCallId: "tc-1", kind: "read", rawInput: { path: "secret.txt" } },
      options: REJECT_MENU,
    })
    expect(first).toEqual({ outcome: "selected", optionId: "reject-once" })
    expect(await explicitOnlyStore.list()).toEqual([])
    expect(askCount).toBe(1)

    // Second call MUST still re-ask because plain reject did not persist permanently.
    const second = await capturedEvents!.onPermission!({
      sessionId: "for_gd_57",
      toolCall: { toolCallId: "tc-2", kind: "read", rawInput: { path: "secret.txt" } },
      options: REJECT_MENU,
    })
    expect(second).toEqual({ outcome: "selected", optionId: "reject-once" })
    expect(askCount).toBe(2)

    // Explicit store record (e.g. /acp-harnesses) STILL enforces deny without re-asking!
    await explicitOnlyStore.record({
      harnessId: "devin",
      projectRoot: cwd,
      accountId: "default",
      action: "read",
      resource: "secret.txt",
    })
    const third = await capturedEvents!.onPermission!({
      sessionId: "for_gd_57",
      toolCall: { toolCallId: "tc-3", kind: "read", rawInput: { path: "secret.txt" } },
      options: REJECT_MENU,
    })
    expect(third).toEqual({ outcome: "selected", optionId: "reject-once" })
    expect(askCount).toBe(2)

    finishPrompt?.({ stopReason: "end_turn", text: "done", thoughts: "" })
    await partsPromise
  })

  test("6. Scaling ceilings: opencode_subagent_cancel accepts 64 IDs (configurable up to 128), SessionOwnershipRegistry tracks 1024 background subagents, and seed-budget scales up to 400k for 1M-context models", async () => {
    const cancelledIds: string[] = []
    const cancelHandler = createOpenCodeSubagentCancelHandler({
      parentSessionID: "ses_parent_scale",
      harnessProviderID: "devin",
      internalAgent: "executor",
      resolveBridge: () => true,
      readContinuation: async (id) => ({
        kind: "identified",
        identity: { sessionID: id, parentID: "ses_parent_scale", agent: "executor" },
      }),
      subagentPort: {
        listAgents: async () => [],
        executeSubagent: async () => ({ status: "running", output: "ok" }),
        cancelSubagents: async (input) => {
          cancelledIds.push(...input.sessionIDs)
          return {
            status: "completed",
            children: input.sessionIDs.map((sessionID) => ({
              sessionID,
              status: "completed",
              output: "ok",
              active: false,
              phase: "idle",
              elapsedSeconds: 1,
              lastActivitySecondsAgo: 0,
              stepCount: 1,
              activeTools: [],
              completedToolCount: 0,
              totalToolCount: 0,
              reasoningCount: 0,
              textChars: 0,
            })),
          }
        },
      },
    })

    const ids64 = Array.from({ length: 64 }, (_, i) => `ses_child_${i}`)
    const ok64 = await cancelHandler({ sessionIDs: ids64 }, new AbortController().signal)
    expect(ok64.isError).toBeUndefined()
    expect(cancelledIds).toHaveLength(64)

    const ids65 = Array.from({ length: 65 }, (_, i) => `ses_child_${i}`)
    const refused65 = await cancelHandler({ sessionIDs: ids65 }, new AbortController().signal)
    expect(refused65.isError).toBe(true)

    // Configurable up to 128 via env override, clamped at 128.
    setTempEnv("HMOC_MAX_CANCEL_SESSION_IDS", "200")
    const ids128 = Array.from({ length: 128 }, (_, i) => `ses_child_cfg_${i}`)
    const ok128 = await cancelHandler({ sessionIDs: ids128 }, new AbortController().signal)
    expect(ok128.isError).toBeUndefined()

    const ids129 = Array.from({ length: 129 }, (_, i) => `ses_child_cfg_${i}`)
    const refused129 = await cancelHandler({ sessionIDs: ids129 }, new AbortController().signal)
    expect(refused129.isError).toBe(true)

    // SessionOwnershipRegistry tracks up to 1024 background subagents before FIFO eviction.
    const registry = createSessionOwnershipRegistry()
    for (let i = 0; i < 1024; i += 1) {
      registry.markBackgroundSubagent(`ses_bg_${i}`)
    }
    expect(registry.isBackgroundSubagent("ses_bg_0")).toBe(true)
    expect(registry.isBackgroundSubagent("ses_bg_1023")).toBe(true)
    registry.markBackgroundSubagent("ses_bg_1024")
    expect(registry.isBackgroundSubagent("ses_bg_0")).toBe(false)
    expect(registry.isBackgroundSubagent("ses_bg_1024")).toBe(true)

    // seed-budget scales proportionally with model context limit (120k floor when unknown, up to 400k for >= 1M models).
    expect(resolveSeedCharBudget(undefined)).toBe(120_000)
    expect(resolveSeedCharBudget({ tokens: 2_000 })).toBe(8_000)
    expect(resolveSeedCharBudget({ tokens: 200_000 })).toBe(120_000)
    expect(resolveSeedCharBudget({ tokens: 500_000 })).toBe(200_000)
    expect(resolveSeedCharBudget({ tokens: 1_000_000 })).toBe(400_000)
    expect(resolveSeedCharBudget({ tokens: 2_000_000 })).toBe(400_000)
  })

  test("7. Pass-1 regressions (Fix #4): postAbortWakes clears when claimed wake settles (no permanent wake blackout), resets on re-abort, and interruptSession short-circuits when runtime owns no state for sessionID", async () => {
    const cwd = tempWorkspace("acp57-wake-clear-")
    const store = memoryStore()
    const journals: Record<string, unknown>[] = []
    const otherJournals: Record<string, unknown>[] = []
    let promptCount = 0
    let settleTurn1: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let turn1Started = false

    const makeMockEngine = (): SpawnEngine => async () => ({
      alive: true,
      newSession: async () => ({
        sessionId: `for_wc_${promptCount + 1}`,
        modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
      }),
      loadSession: async () => ({
        modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
      }),
      prompt: () => {
        promptCount += 1
        if (promptCount === 1) {
          turn1Started = true
          return new Promise((resolve) => {
            settleTurn1 = resolve
          })
        }
        return Promise.resolve({ stopReason: "end_turn", text: `turn-${promptCount}`, thoughts: "" })
      },
      cancel: async () => {
        setTimeout(() => {
          settleTurn1?.({ stopReason: "cancelled", text: "", thoughts: "" })
        }, 20)
      },
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {
        settleTurn1?.({ stopReason: "cancelled", text: "", thoughts: "" })
      },
    })

    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      bridgeJournal: (entry) => journals.push(entry),
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: makeMockEngine(),
    })
    const idleOtherDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      bridgeJournal: (entry) => otherJournals.push(entry),
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "for_other_1",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
        }),
        prompt: async () => ({ stopReason: "end_turn", text: "other-ok", thoughts: "" }),
        cancel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        close: async () => {},
      }),
    })
    drivers.push(driver, idleOtherDriver)

    // Unrelated runtime with NO active/admitted/bound state for ses_wc must short-circuit with zero journal spam.
    await idleOtherDriver.interruptSession?.("ses_wc", 101)
    expect(otherJournals.filter((entry) => entry["event"] === "session-interrupted")).toEqual([])

    const r1 = await driver.doStream(primaryCall(devinProfile, "ses_wc", "initial task", { ids: ["msg_u1"] }))
    const p1 = collectStream(r1.stream)
    await waitFor(() => turn1Started, "turn 1 started")
    await driver.interruptSession?.("ses_wc", 101)
    await p1

    // First post-abort <background-result> wake claims the epoch and finishes cleanly.
    const bg1 = '<background-result kind="subagent" sessionID="ses_bg_1" state="completed">first child done</background-result>'
    const w1 = await collectStream(
      (await driver.doStream(
        primaryCall(devinProfile, "ses_wc", bg1, {
          ids: ["msg_u1", "msg_bg_1"],
          prompt: [userMsg("initial task"), userMsg(bg1)],
          syntheticRows: [{ id: "msg_bg_1", text: bg1 }],
        }),
      )).stream,
    )
    expect(w1.some((part) => part.type === "finish")).toBe(true)

    // Once that claimed wake settled, a later unrelated <background-result> MUST deliver cleanly (NOT be swallowed!).
    const bg2 = '<background-result kind="subagent" sessionID="ses_bg_2" state="completed">later unrelated child done</background-result>'
    const w2 = await collectStream(
      (await driver.doStream(
        primaryCall(devinProfile, "ses_wc", bg2, {
          ids: ["msg_u1", "msg_bg_1", "msg_bg_2"],
          prompt: [userMsg("initial task"), userMsg(bg1), userMsg(bg2)],
          syntheticRows: [
            { id: "msg_bg_1", text: bg1 },
            { id: "msg_bg_2", text: bg2 },
          ],
        }),
      )).stream,
    )
    expect(w2.some((part) => part.type === "error")).toBe(false)
    expect(w2.some((part) => part.type === "finish")).toBe(true)
    expect(promptCount).toBe(3)
  })

  test("8. Pass-1 regressions (Fix #8): solo cancel-timeout recycles slot even with active mcpBridge, and tainted rotation preserves canonical binding on corrupt stamp or child role-broadening", async () => {
    setTempEnv("HMOC_CANCEL_SETTLE_MS", "60")
    const cwd = tempWorkspace("acp57-solo-taint-")

    // Part A: Solo hung session with lingering foreground MCP bridge call on the timed-out child STILL recycles immediately.
    let soloCloseCount = 0
    let soloStarted = false
    let soloSubagentStarted = false
    let finishSoloSubagent: (() => void) | undefined
    let finishSoloPrompt: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let capturedMcp: { readonly url: string; readonly headers: Record<string, string> } | undefined
    const soloJournals: Record<string, unknown>[] = []
    const soloDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      bridge: true,
      bridgeJournal: (entry) => soloJournals.push(entry),
      sessionParentage: rootParentage,
      roleScope: async () => ({ kind: "resolved", agent: "build", rules: BLANKET_ALLOW }),
      subagentPort: {
        listAgents: async () => [{ id: "researcher", mode: "subagent" }],
        executeSubagent: async () => {
          soloSubagentStarted = true
          await new Promise<void>((resolve) => {
            finishSoloSubagent = resolve
          })
          return { status: "completed", output: "ok" }
        },
      },
      spawnEngine: async () => {
        throw new Error("openSession expected")
      },
      openSession: async () =>
        wrapV1HarnessEngine("devin", {
          alive: true,
          initialized: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } },
          newSession: async (_dir, mcpServers) => {
            const first = mcpServers?.[0]
            if (first !== undefined && "url" in first && typeof first.url === "string") {
              const hdrs: Record<string, string> = {}
              if (Array.isArray(first.headers)) {
                for (const entry of first.headers) hdrs[entry.name] = entry.value
              } else if (first.headers !== undefined) {
                Object.assign(hdrs, first.headers)
              }
              capturedMcp = { url: first.url, headers: hdrs }
            }
            return {
              sessionId: "for_solo_1",
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
            }
          },
          loadSession: async () => ({ modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] } }),
          prompt: () => {
            soloStarted = true
            return new Promise((resolve) => {
              finishSoloPrompt = resolve
            })
          },
          cancel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          close: async () => {
            soloCloseCount += 1
            finishSoloPrompt?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
        }),
    })
    drivers.push(soloDriver)

    const soloRes = await soloDriver.doStream(primaryCall(devinProfile, "ses_solo_hung", "hang", { ids: ["msg_s1"] }))
    const soloReader = soloRes.stream.getReader()
    await waitFor(() => soloStarted, "solo hung prompt started")
    expect(capturedMcp).toBeDefined()
    const mcpFetch = fetch(capturedMcp!.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...capturedMcp!.headers },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "researcher", prompt: "inspect", background: false } },
      }),
    }).catch(() => undefined)
    await waitFor(() => soloSubagentStarted, "solo foreground MCP bridge call active")
    await soloReader.cancel()
    soloReader.releaseLock()
    finishSoloSubagent?.()
    await mcpFetch
    expect(soloCloseCount).toBe(1)
    expect(soloJournals.some((entry) => entry["event"] === "session-cancel-timeout-isolated")).toBe(false)

    // Part B: Tainted child on shared slot preserves canonical KV binding on corrupt stamp AND refuses role-broadening!
    const sharedStore = memoryStore()
    const sharedJournals: Record<string, unknown>[] = []
    let seq = 0
    let childStarted = false
    let sibStarted = false
    let finishSib: ((v: { stopReason: string; text: string; thoughts: string }) => void) | undefined
    let childScope: NativeRoleScope = {
      kind: "resolved",
      agent: "restricted-child",
      rules: [...BLANKET_ALLOW, { action: "edit", resource: "*", effect: "ask", provenance: "role-or-operator" }],
      complete: true,
    }
    const sharedDriver = createNativeDelegationDriver({
      profile: claudeAcpProfile,
      cwd,
      storage: sharedStore,
      bridgeJournal: (entry) => sharedJournals.push(entry),
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      sessionParentage: async (sid) =>
        sid === "ses_tainted_child"
          ? { kind: "child", parentID: "ses_parent_taint" }
          : { kind: "root" },
      roleScope: async ({ sessionID }) =>
        sessionID === "ses_tainted_child"
          ? childScope
          : { kind: "resolved", agent: "build", rules: BLANKET_ALLOW, complete: true },
      spawnEngine: async () => {
        let alive = true
        return {
          get alive() { return alive },
          newSession: async () => ({
            sessionId: `for_taint_${++seq}`,
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "default", availableModes: [{ id: "acceptEdits" }, { id: "default" }, { id: "plan" }] },
          }),
          prompt: (sid) => {
            if (sid === "for_taint_1") {
              childStarted = true
              return new Promise(() => {})
            }
            if (sid === "for_taint_2") {
              sibStarted = true
              return new Promise((resolve) => {
                finishSib = resolve
              })
            }
            return Promise.resolve({ stopReason: "end_turn", text: "ok", thoughts: "" })
          },
          cancel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          close: async () => {
            alive = false
            finishSib?.({ stopReason: "cancelled", text: "", thoughts: "" })
          },
        }
      },
    })
    drivers.push(sharedDriver)

    const c1 = await sharedDriver.doStream(
      primaryCall(claudeAcpProfile, "ses_tainted_child", "child task", { agent: "restricted-child", ids: ["msg_c1"] }),
    )
    const c1Reader = c1.stream.getReader()
    await waitFor(() => childStarted, "tainted child started")

    const s1 = await sharedDriver.doStream(primaryCall(claudeAcpProfile, "ses_healthy_sib", "sib task", { ids: ["msg_sib1"] }))
    const s1Parts = collectStream(s1.stream)
    await waitFor(() => sibStarted, "healthy sibling started")

    await c1Reader.cancel()
    c1Reader.releaseLock()
    expect(sharedJournals.some((entry) => entry["event"] === "session-cancel-timeout-isolated")).toBe(true)

    finishSib?.({ stopReason: "end_turn", text: "sib ok", thoughts: "" })
    await s1Parts

    const bindingBefore = JSON.stringify(sharedStore.data.get("bindings/ses_tainted_child"))
    expect(bindingBefore).toBeDefined()

    // 1. Corrupt/missing consumed stamp MUST pause WITHOUT deleting the canonical KV binding!
    const badStampParts = await collectStream(
      (await sharedDriver.doStream({
        headers: {
          "x-opencode-session-id": "ses_tainted_child",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        prompt: [userMsg("child retry")],
        providerOptions: { [claudeAcpProfile.provider]: { "nd-consumed": "corrupt" } },
      })).stream,
    )
    expect(badStampParts.some((part) => part.type === "error")).toBe(true)
    expect(JSON.stringify(sharedStore.data.get("bindings/ses_tainted_child"))).toBe(bindingBefore)

    // 2. Broadened child role after cancel-timeout (same-agent mixed tighten+broaden OR cross-agent broaden)
    // MUST refuse `role-broadened` WITHOUT deleting canonical binding!
    childScope = {
      kind: "resolved",
      agent: "restricted-child",
      rules: [...BLANKET_ALLOW, { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" }],
      complete: true,
    }
    const broadenedCall = primaryCall(claudeAcpProfile, "ses_tainted_child", "child retry", {
      agent: "restricted-child",
      ids: ["msg_c1", "msg_c2"],
      evidence: "verified",
      prompt: [userMsg("child task"), userMsg("child retry")],
    })
    const bBucket = broadenedCall.providerOptions?.[claudeAcpProfile.provider]
    const bStamp = bBucket !== undefined && typeof bBucket === "object" ? Reflect.get(bBucket, "nd-consumed") : undefined
    if (bStamp !== null && typeof bStamp === "object") {
      Reflect.set(bStamp, "history", [
        { id: "msg_c1", kind: "user", text: "child task" },
        { id: "msg_c2", kind: "user", text: "child retry" },
      ])
    }
    const broadenedParts = await collectStream((await sharedDriver.doStream(broadenedCall)).stream)
    const broadenedErr = broadenedParts.find((part) => part.type === "error")
    expect(broadenedErr).toBeDefined()
    expect(broadenedErr?.type === "error" ? String(broadenedErr.error) : "").toContain("broadens")
    expect(JSON.stringify(sharedStore.data.get("bindings/ses_tainted_child"))).toBe(bindingBefore)
  })

  test("9. Pass-1 regressions (Fix #3): bound child mixed same-agent tighten+broaden and cross-agent broaden refuse role-broadened fail-closed while pure same-agent loosen holds frozen ceiling", () => {
    const floor = foreignPermissionFloor("/workspace/project", "darwin")
    const mediating: NativeForeignCoverage = {
      channels: [
        {
          id: "host-request-permission",
          actions: ["edit", "read", "shell", "grep", "webfetch", "external_directory", "*"],
          askMediation: "host-owned",
          evidence: "fixture: host ask mediation",
        },
      ],
    }
    const frozenChild: NativeScopePolicy = {
      posture: "resolved",
      agent: "executor",
      rules: [...BLANKET_ALLOW, { action: "shell", resource: "*", effect: "deny", provenance: "role-or-operator" }],
      denied: ["shell"],
      complete: true,
    }

    // Pure same-agent child loosening (widened = [], loosened = ["shell"]) holds the frozen ceiling verbatim (ND-57 / REQ-NDEL-06).
    const pureLoosen = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "child",
      frozen: frozenChild,
      scope: { kind: "resolved", agent: "executor", rules: BLANKET_ALLOW, complete: true },
      coverage: mediating,
    })
    expect(pureLoosen).toEqual({ kind: "admit", policy: frozenChild })

    // Cross-agent child broadening: switching to broader agent -> MUST refuse role-broadened!
    const crossAgentBroaden = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "child",
      frozen: frozenChild,
      scope: { kind: "resolved", agent: "build", rules: BLANKET_ALLOW, complete: true },
      coverage: mediating,
    })
    expect(crossAgentBroaden.kind).toBe("refuse")
    if (crossAgentBroaden.kind === "refuse") {
      expect(crossAgentBroaden.reason).toBe("role-broadened")
      expect(crossAgentBroaden.denied).toContain("shell")
    }

    // Mixed same-agent child tighten + broaden (adds read:*.env ask while dropping shell:deny) -> MUST refuse role-broadened (never rotate-for-tightened-role)!
    const mixed = decideScopeAdmission({
      floor,
      harness: "antigravity",
      delegatedMode: "yolo",
      parentage: "child",
      frozen: frozenChild,
      scope: {
        kind: "resolved",
        agent: "executor",
        rules: [...BLANKET_ALLOW, { action: "read", resource: "*.env", effect: "ask", provenance: "role-or-operator" }],
        complete: true,
      },
      coverage: mediating,
    })
    expect(mixed.kind).toBe("refuse")
    if (mixed.kind === "refuse") {
      expect(mixed.reason).toBe("role-broadened")
      expect(mixed.denied).toContain("shell")
    }
  })
})
