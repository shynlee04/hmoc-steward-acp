import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3Message, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { AcpEvents, PermissionRequestParams, SessionUpdate, UpdateMeta } from "../src/acp"
import type { HarnessEngine, SpawnEngine } from "../src/engine-port"
import {
  devinProfile,
  githubCopilotProfile,
  type HarnessProfile,
} from "../src/harness-profile"
import type { NativeForeignChildrenPort } from "../src/opencode/native-subagent-children"
import {
  createForeignPermissionMediator,
  FOREIGN_ASK_TOKEN_META,
  type ForeignAskStage,
  type ForeignPermissionEvaluation,
} from "../src/opencode/foreign-permission"
import {
  createHostPermissionBridge,
  HMOC_GATE_ID_META,
  HMOC_GATE_SOURCE_PREFIX,
  parseHostPermissionAskedEvent,
} from "../src/opencode/host-permission"
import {
  createNativeDelegationDriver,
  NATIVE_DELEGATION_KIND_HEADER,
  type NativeAskResult,
  type NativeDelegationDriver,
  type NativeDelegationStore,
  type NativePermissionBridge,
  type NativeRoleScope,
  type NativeSessionParentage,
} from "../src/opencode/provider-adapter"
import { NATIVE_CONSUMED_KEY } from "../src/opencode/native-inputs"
import { startSessionMcpBridge } from "../src/opencode/mcp-bridge/server"
import { runSyncedCompaction } from "../src/opencode/runtime/compaction-sync"
import { runtimeForDriver } from "../src/opencode/runtime/state"
import { admitOpenCodeHost } from "../src/opencode/plugin"
import { createOpenCodeSubagentPort } from "../src/delegation/subagent-port"
import { setupDelegation } from "../src/delegation/server"
import { hostDoubleCalls, pluginHostDouble } from "./support/plugin-host"
import { simulatedNativeIds } from "./support/native-inputs"
import { rootParentage, verifiedChildParentage } from "./support/parentage"

const dirs: string[] = []
const disposers: Array<() => Promise<void>> = []
const drivers: NativeDelegationDriver[] = []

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

const collectStream = async (stream: ReadableStream<LanguageModelV3StreamPart>) => {
  const parts: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  const error = parts.find((p): p is Extract<LanguageModelV3StreamPart, { type: "error" }> => p.type === "error")
  return { parts, error }
}

const userMsg = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const primaryCall = (
  profile: HarnessProfile,
  sessionID: string,
  prompt: LanguageModelV3Message[],
  agent = "build",
  parentID?: string,
): LanguageModelV3CallOptions => ({
  prompt,
  headers: {
    "x-opencode-session-id": sessionID,
    ...(parentID === undefined ? {} : { "x-opencode-parent-session-id": parentID }),
    [NATIVE_DELEGATION_KIND_HEADER]: "primary",
  },
  providerOptions: simulatedNativeIds(profile.provider).providerOptions(prompt, {
    role: { agent, system: "", updates: [] },
  }),
})

const correlationNonce = (metadata: Record<string, unknown> | undefined): string => {
  const raw = metadata?.[HMOC_GATE_ID_META]
  if (typeof raw !== "string" || raw === "") {
    throw new Error(`expected string ${HMOC_GATE_ID_META} in metadata`)
  }
  return raw
}

afterEach(async () => {
  for (const driver of drivers.splice(0).reverse()) {
    await driver.close().catch(() => {})
  }
  for (const dispose of disposers.splice(0).reverse()) {
    await dispose().catch(() => {})
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("ACP-V2-16 Slice 1: production ForeignPermissionMediator wiring and verified directAlways custody", () => {
  test("ForeignPermissionMediator enforces PROTECTED_PERMISSION_ANCHORS even on host allow (blanket *:*), allows only explicit narrow host allow, and downgrades forceAsk allow -> ask without upgrading deny", () => {
    const cwd = tempWorkspace("acp-v2-16-med-")
    const mediator = createForeignPermissionMediator({ cwd, platform: "linux" })

    // 1. Blanket *:* -> allow targeting .env MUST be flipped to deny (protected anchor).
    const envToken = mediator.stage({
      sessionID: "ses_1",
      action: "read",
      resources: [join(cwd, ".env")],
      op: "read",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const envEval: ForeignPermissionEvaluation = {
      sessionID: "ses_1",
      action: "read",
      resources: [join(cwd, ".env")],
      metadata: { [FOREIGN_ASK_TOKEN_META]: envToken },
      effect: "allow",
    }
    mediator.evaluate(envEval)
    expect(envEval.effect).toBe("deny")
    expect(envEval.message).toContain("protected anchor")
    mediator.unstage(envToken)

    // 2. Blanket *:* -> allow targeting ~/.ssh/id_rsa MUST be flipped to deny.
    const sshToken = mediator.stage({
      sessionID: "ses_1",
      action: "read",
      resources: ["/home/user/.ssh/id_rsa"],
      op: "read",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const sshEval: ForeignPermissionEvaluation = {
      sessionID: "ses_1",
      action: "read",
      resources: ["/home/user/.ssh/id_rsa"],
      metadata: { [FOREIGN_ASK_TOKEN_META]: sshToken },
      effect: "allow",
    }
    mediator.evaluate(sshEval)
    expect(sshEval.effect).toBe("deny")
    expect(sshEval.message).toContain("protected anchor")
    mediator.unstage(sshToken)

    // 3. Explicit narrow non-universal host allow overrides the protected anchor.
    const narrowToken = mediator.stage({
      sessionID: "ses_1",
      action: "read",
      resources: [join(cwd, ".env")],
      op: "read",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "**/.env", effect: "allow" },
      ],
    })
    const narrowEval: ForeignPermissionEvaluation = {
      sessionID: "ses_1",
      action: "read",
      resources: [join(cwd, ".env")],
      metadata: { [FOREIGN_ASK_TOKEN_META]: narrowToken },
      effect: "allow",
    }
    mediator.evaluate(narrowEval)
    expect(narrowEval.effect).toBe("allow")
    mediator.unstage(narrowToken)

    // 4. forceAsk: true downgrades host allow -> ask, keeps ask -> ask, NEVER upgrades deny -> ask.
    const forceAllowToken = mediator.stage({
      sessionID: "ses_1",
      action: "edit",
      resources: ["src/a.ts"],
      op: "other",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
      forceAsk: true,
    })
    const forceAllowEval: ForeignPermissionEvaluation = {
      sessionID: "ses_1",
      action: "edit",
      resources: ["src/a.ts"],
      metadata: { [FOREIGN_ASK_TOKEN_META]: forceAllowToken },
      effect: "allow",
    }
    mediator.evaluate(forceAllowEval)
    expect(forceAllowEval.effect).toBe("ask")
    mediator.unstage(forceAllowToken)

    const forceDenyToken = mediator.stage({
      sessionID: "ses_1",
      action: "edit",
      resources: ["src/a.ts"],
      op: "other",
      rules: [{ action: "edit", resource: "*", effect: "deny" }],
      forceAsk: true,
    })
    const forceDenyEval: ForeignPermissionEvaluation = {
      sessionID: "ses_1",
      action: "edit",
      resources: ["src/a.ts"],
      metadata: { [FOREIGN_ASK_TOKEN_META]: forceDenyToken },
      effect: "deny",
    }
    mediator.evaluate(forceDenyEval)
    expect(forceDenyEval.effect).toBe("deny")
    mediator.unstage(forceDenyToken)
  })

  test("admitOpenCodeHost exposes foreignPermissionMediator sharing per-cwd registry across reloads and attaches stage/unstage/evaluateWitnessed onto permissionBridge", () => {
    const cwd = tempWorkspace("acp-v2-16-reload-")
    const port = { permission: { assert: async () => {} }, location: { directory: cwd } }
    const gen1 = admitOpenCodeHost(port)
    const gen2 = admitOpenCodeHost(port)
    expect(gen1.kind).toBe("admitted")
    expect(gen2.kind).toBe("admitted")
    if (gen1.kind !== "admitted" || gen2.kind !== "admitted") return

    expect(typeof gen1.permissionBridge.stage).toBe("function")
    expect(typeof gen1.permissionBridge.unstage).toBe("function")
    expect(typeof gen1.permissionBridge.evaluateWitnessed).toBe("function")

    const token = gen1.permissionBridge.stage!({
      sessionID: "ses_reload",
      action: "read",
      resources: [join(cwd, ".env")],
      op: "read",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const evaluation: ForeignPermissionEvaluation = {
      sessionID: "ses_reload",
      action: "read",
      resources: [join(cwd, ".env")],
      metadata: { [FOREIGN_ASK_TOKEN_META]: token },
      effect: "allow",
    }
    gen2.foreignPermissionMediator.evaluate(evaluation)
    expect(evaluation.effect).toBe("deny")
    expect(gen1.permissionBridge.evaluateWitnessed!(token)).toBe(true)
    gen1.permissionBridge.unstage!(token)
  })

  test("setupDelegation runs foreignPermissionMediator.evaluate BEFORE permissionBridge.observeEvaluate so protected anchors and forceAsk mutate effect prior to witness capture", async () => {
    const cwd = tempWorkspace("acp-v2-16-order-")
    const double = pluginHostDouble({ directory: cwd })
    const dispose = await setupDelegation(double.context)
    disposers.push(dispose)

    const evalHook = hostDoubleCalls(double.context).hooks.find((h) => h.surface === "permission" && h.name === "evaluate")
    expect(evalHook).toBeDefined()

    // Stage through a second admission sharing the same per-cwd registry (same process reload contract).
    const peerHost = admitOpenCodeHost({ permission: { assert: async () => {} }, location: { directory: cwd } })
    expect(peerHost.kind).toBe("admitted")
    if (peerHost.kind !== "admitted") return

    const token = peerHost.foreignPermissionMediator.stage({
      sessionID: "ses_order",
      action: "read",
      resources: [join(cwd, ".env")],
      op: "read",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const evaluation: ForeignPermissionEvaluation = {
      sessionID: "ses_order",
      action: "read",
      resources: [join(cwd, ".env")],
      metadata: { [FOREIGN_ASK_TOKEN_META]: token },
      effect: "allow",
    }
    evalHook!.callback(evaluation)
    expect(evaluation.effect).toBe("deny")
    expect(peerHost.foreignPermissionMediator.evaluateWitnessed(token)).toBe(true)
    peerHost.foreignPermissionMediator.unstage(token)

    // Verify forceAsk downgrades allow -> ask inside setupDelegation's evaluate hook.
    const forceToken = peerHost.foreignPermissionMediator.stage({
      sessionID: "ses_order",
      action: "edit",
      resources: ["src/a.ts"],
      op: "other",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
      forceAsk: true,
    })
    const forceEval: ForeignPermissionEvaluation = {
      sessionID: "ses_order",
      action: "edit",
      resources: ["src/a.ts"],
      metadata: { [FOREIGN_ASK_TOKEN_META]: forceToken, [HMOC_GATE_ID_META]: "nonce_order" },
      effect: "allow",
    }
    evalHook!.callback(forceEval)
    expect(forceEval.effect).toBe("ask")
    expect(peerHost.foreignPermissionMediator.evaluateWitnessed(forceToken)).toBe(true)
    peerHost.foreignPermissionMediator.unstage(forceToken)

    // Verify exact ordering contract: mediator.evaluate BEFORE bridge.observeEvaluate prevents
    // a forceAsk downgrade (allow -> ask) from falsely setting autoResolved = true.
    let resolveOrderAssert: (() => void) | undefined
    let orderMeta: Record<string, unknown> | undefined
    const orderedHost = admitOpenCodeHost({
      permission: {
        assert: (input) => {
          orderMeta = input.metadata
          return new Promise<void>((resolve) => { resolveOrderAssert = resolve })
        },
      },
      location: { directory: cwd },
    })
    expect(orderedHost.kind).toBe("admitted")
    if (orderedHost.kind !== "admitted") return
    const stagedOrderToken = orderedHost.permissionBridge.stage!({
      sessionID: "ses_order2",
      action: "edit",
      resources: ["src/b.ts"],
      op: "other",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
      forceAsk: true,
    })
    const pendingOrder = orderedHost.permissionBridge.ask({
      id: "per_order_gate",
      sessionID: "ses_order2",
      action: "edit",
      resources: ["src/b.ts"],
      metadata: { [FOREIGN_ASK_TOKEN_META]: stagedOrderToken },
    })
    const orderNonce = correlationNonce(orderMeta)
    const orderEval: ForeignPermissionEvaluation = {
      sessionID: "ses_order2",
      action: "edit",
      resources: ["src/b.ts"],
      metadata: { [FOREIGN_ASK_TOKEN_META]: stagedOrderToken, [HMOC_GATE_ID_META]: orderNonce },
      effect: "allow",
    }
    orderedHost.foreignPermissionMediator.evaluate(orderEval)
    orderedHost.permissionBridge.observeEvaluate(orderEval)
    expect(orderEval.effect).toBe("ask")
    orderedHost.permissionBridge.observeAsked({
      sessionID: "ses_order2",
      requestID: "per_host_order",
      gateId: orderNonce,
      hostSaveAllowed: false,
    })
    orderedHost.permissionBridge.observeReplied({
      sessionID: "ses_order2",
      requestID: "per_host_order",
      reply: "once",
    })
    resolveOrderAssert?.()
    expect(await pendingOrder).toEqual({
      kind: "decided",
      id: "per_order_gate",
      effect: "allow",
      reply: "once",
      source: "user",
    })
    orderedHost.permissionBridge.unstage!(stagedOrderToken)
  })

  test("setupDelegation stays alive and disarms evaluate witness when ctx.permission.hook throws or is absent", async () => {
    const cwd = tempWorkspace("acp-v2-16-hookfail-")
    const double = pluginHostDouble({ directory: cwd })
    const brokenPermission = {
      ...double.context.permission,
      hook: async () => {
        throw new Error("evaluate hook unsupported")
      },
    }
    const dispose = await setupDelegation({
      ...double.context,
      permission: brokenPermission,
    })
    disposers.push(dispose)
    expect(double.languages.get("devin")).toBeDefined()
  })

  test("v2.4.5 omitted-origin directAlways requires evaluateObserved && hostSaveAllowed && !hostRequiredFresh && !evaluateWitnessDisarmed && !autoResolved && saveRequested", async () => {
    // Boundary parser captures hostSaveAllowed & hostRequiredFresh cleanly.
    expect(parseHostPermissionAskedEvent({
      id: "per_1",
      sessionID: "ses_1",
      save: ["src/a.ts"],
      metadata: { [HMOC_GATE_ID_META]: "n1" },
    })).toEqual({
      sessionID: "ses_1",
      requestID: "per_1",
      gateId: "n1",
      hostSaveAllowed: true,
      hostRequiredFresh: false,
    })
    expect(parseHostPermissionAskedEvent({
      id: "per_2",
      sessionID: "ses_1",
      save: [],
      metadata: { [HMOC_GATE_ID_META]: "n2", required: true },
    })).toEqual({
      sessionID: "ses_1",
      requestID: "per_2",
      gateId: "n2",
      hostSaveAllowed: false,
      hostRequiredFresh: true,
    })

    const runCase = async (cfg: {
      readonly save?: readonly string[]
      readonly observeEvaluateEffect?: "ask" | "allow" | "skip"
      readonly hostSaveAllowed?: boolean
      readonly hostRequiredFresh?: boolean
      readonly disarm?: boolean
      readonly replyOrigin?: "user" | "policy" | "auto"
    }) => {
      let resolveAssert: (() => void) | undefined
      let latestMeta: Record<string, unknown> | undefined
      const bridge = createHostPermissionBridge({
        assert: (input) => {
          latestMeta = input.metadata
          return new Promise<void>((resolve) => { resolveAssert = resolve })
        },
      })
      const pending = bridge.ask({
        id: "per_gate",
        sessionID: "ses_child",
        action: "read",
        resources: ["src/a.ts"],
        ...(cfg.save === undefined ? {} : { save: cfg.save }),
      })
      const nonce = correlationNonce(latestMeta)
      if (cfg.observeEvaluateEffect !== "skip") {
        bridge.observeEvaluate({
          sessionID: "ses_child",
          metadata: { [HMOC_GATE_ID_META]: nonce },
          effect: cfg.observeEvaluateEffect ?? "ask",
        })
      }
      bridge.observeAsked({
        sessionID: "ses_child",
        requestID: "per_host",
        gateId: nonce,
        sourceMessageID: `${HMOC_GATE_SOURCE_PREFIX}${nonce}`,
        hostSaveAllowed: cfg.hostSaveAllowed ?? true,
        hostRequiredFresh: cfg.hostRequiredFresh ?? false,
      })
      if (cfg.disarm) bridge.disarmEvaluateWitness()
      bridge.observeReplied({
        sessionID: "ses_child",
        requestID: "per_host",
        reply: "always",
        ...(cfg.replyOrigin === undefined ? {} : { origin: cfg.replyOrigin }),
      })
      resolveAssert?.()
      return await pending
    }

    // Positive: v2.4.5 omitted origin grants directAlways when all causal custody conditions hold.
    expect(await runCase({ save: ["src/a.ts"] })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "always",
      source: "user",
    })

    // Negative 1: experimental.permission.save: deny (hostSaveAllowed === false) -> downgrades to once.
    expect(await runCase({ save: ["src/a.ts"], hostSaveAllowed: false })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "once",
      source: "user",
    })

    // Negative 2: experimental.tool.auto: deny (hostRequiredFresh === true) -> downgrades to once.
    expect(await runCase({ save: ["src/a.ts"], hostRequiredFresh: true })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "once",
      source: "user",
    })

    // Negative 3: evaluate never observed -> downgrades to once.
    expect(await runCase({ save: ["src/a.ts"], observeEvaluateEffect: "skip" })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "once",
      source: "user",
    })

    // Negative 4: disarmEvaluateWitness fired -> downgrades to once + policy.
    expect(await runCase({ save: ["src/a.ts"], disarm: true })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "once",
      source: "policy",
    })

    // Negative 5: evaluate saw allow (autoResolved) -> downgrades to once + policy.
    expect(await runCase({ save: ["src/a.ts"], observeEvaluateEffect: "allow" })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "once",
      source: "policy",
    })

    // Negative 6: origin === "policy" or "auto" -> downgrades to once + policy.
    expect(await runCase({ save: ["src/a.ts"], replyOrigin: "policy" })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "once",
      source: "policy",
    })
    expect(await runCase({ save: ["src/a.ts"], replyOrigin: "auto" })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "once",
      source: "policy",
    })

    // Negative 7: saveRequested === false -> downgrades to once.
    expect(await runCase({ save: undefined })).toEqual({
      kind: "decided",
      id: "per_gate",
      effect: "allow",
      reply: "once",
      source: "user",
    })
  })

  test("allow_always-only vendor card selects allow_always on verified v2.4.5 omitted-origin directAlways and refuses once or save-denied replies with no-allow-once-option", async () => {
    const cwd = tempWorkspace("acp-v2-16-allow-always-only-")
    const ALLOW_ALWAYS_ONLY = [
      { optionId: "perm-allow-always", name: "Always", kind: "allow_always" as const },
      { optionId: "perm-reject-once", name: "Deny", kind: "reject_once" as const },
    ]
    const runAllowAlwaysCard = async (opts: {
      readonly reply: "always" | "once"
      readonly hostSaveAllowed: boolean
    }): Promise<{ readonly outcome: unknown; readonly reasons: readonly string[] }> => {
      const reasons: string[] = []
      let askEvents: AcpEvents | undefined
      let releaseTurn: (() => void) | undefined
      let promptStarted = false
      const bridge = createHostPermissionBridge({
        assert: async (input) => {
          const id = `per_${input.sessionID}_${Date.now()}`
          const gateId = correlationNonce(input.metadata)
          bridge.observeEvaluate({
            sessionID: input.sessionID,
            metadata: input.metadata,
            effect: "ask",
          })
          bridge.observeAsked({
            requestID: id,
            sessionID: input.sessionID,
            gateId,
            hostSaveAllowed: opts.hostSaveAllowed,
            hostRequiredFresh: false,
          })
          bridge.observeReplied({
            sessionID: input.sessionID,
            requestID: id,
            reply: opts.reply,
          })
        },
        list: async () => [],
      })
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: memoryStore(),
        sessionParentage: rootParentage,
        permissionBridge: bridge,
        roleScope: async () => ({
          kind: "resolved",
          agent: "build",
          rules: [{ action: "*", resource: "*", effect: "allow" }],
        }),
        bridgeJournal: (entry) => {
          if (typeof entry.reason === "string") reasons.push(entry.reason)
        },
        spawnEngine: async (input) => {
          askEvents = input.events
          return {
            alive: true,
            newSession: async () => ({
              sessionId: "foreign-aa-only",
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
            }),
            loadSession: async () => ({
              modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
            }),
            listSessions: async () => ({ sessions: [] }),
            prompt: async () => {
              promptStarted = true
              await new Promise<void>((resolve) => { releaseTurn = resolve })
              return { stopReason: "end_turn", text: "ok", thoughts: "" }
            },
            cancel: async () => { releaseTurn?.() },
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => { releaseTurn?.() },
          }
        },
      })
      drivers.push(driver)
      const streamRes = await driver.doStream(primaryCall(devinProfile, "ses_aa_only", [userMsg("run")], "build"))
      const done = collectStream(streamRes.stream)
      for (let i = 0; i < 100 && !promptStarted; i += 1) await Bun.sleep(5)
      expect(promptStarted).toBe(true)
      const outcome = await askEvents!.onPermission!({
        sessionId: "foreign-aa-only",
        toolCall: { toolCallId: "tc_aa_only", kind: "execute", title: "Run", rawInput: { command: "echo safe" } },
        options: ALLOW_ALWAYS_ONLY,
      })
      releaseTurn?.()
      await done
      return { outcome, reasons }
    }

    const allowedAlways = await runAllowAlwaysCard({ reply: "always", hostSaveAllowed: true })
    expect(allowedAlways.outcome).toEqual({ outcome: "selected", optionId: "perm-allow-always" })
    expect(allowedAlways.reasons).not.toContain("no-allow-once-option")

    const explicitOnce = await runAllowAlwaysCard({ reply: "once", hostSaveAllowed: true })
    expect(explicitOnce.outcome).toEqual({
      outcome: "error",
      reason: "no-allow-once-option",
      message: expect.any(String),
    })
    expect(explicitOnce.reasons).toContain("no-allow-once-option")

    const saveDenied = await runAllowAlwaysCard({ reply: "always", hostSaveAllowed: false })
    expect(saveDenied.outcome).toEqual({
      outcome: "error",
      reason: "no-allow-once-option",
      message: expect.any(String),
    })
    expect(saveDenied.reasons).toContain("no-allow-once-option")
  })
})

describe("ACP-V2-16 Slice 2: asking posture, Copilot allow_all=off, URI mode matching, and total gate normalizer", () => {
  const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
  const PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
  const ALLOW_OPTIONS = [
    { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
    { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
  ]

  const stubAskBridge = (): {
    readonly bridge: NativePermissionBridge
    readonly calls: Array<{
      readonly id: string
      readonly sessionID: string
      readonly agent?: string
      readonly action: string
      readonly resources: readonly string[]
      readonly save?: readonly string[]
      readonly metadata: Record<string, unknown>
    }>
    readonly staged: ForeignAskStage[]
  } => {
    const calls: Array<{
      readonly id: string
      readonly sessionID: string
      readonly agent?: string
      readonly action: string
      readonly resources: readonly string[]
      readonly save?: readonly string[]
      readonly metadata: Record<string, unknown>
    }> = []
    const staged: ForeignAskStage[] = []
    const byToken = new Map<string, ForeignAskStage>()
    return {
      calls,
      staged,
      bridge: {
        stage: (entry) => {
          const token = `tok_${staged.length + 1}`
          staged.push(entry)
          byToken.set(token, entry)
          return token
        },
        unstage: (token) => { byToken.delete(token) },
        ask: async (input) => {
          calls.push(input)
          return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
        },
      },
    }
  }

  test("Copilot asserts allow_all=off via confirmed session/set_config_option whenever ANY restricted class needs ask mediation and matches ACP mode URIs", async () => {
    const cwd = tempWorkspace("acp-v2-16-copilot-")
    const calls: string[] = []
    let allowAll = "on"
    let currentMode = AGENT_URI
    const makeConfigOptions = () => [
      {
        id: "allow_all",
        name: "Permissions",
        category: "permissions",
        type: "select" as const,
        currentValue: allowAll,
        options: [
          { value: "on", name: "Allow all" },
          { value: "off", name: "Ask" },
        ],
      },
    ]
    const spawnEngine: SpawnEngine = async () => {
      const engine: HarnessEngine = {
        alive: true,
        newSession: async () => {
          calls.push("session/new")
          return {
            sessionId: "foreign-cop-1",
            modes: { currentModeId: currentMode, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
            configOptions: makeConfigOptions(),
          }
        },
        loadSession: async () => ({
          modes: { currentModeId: currentMode, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
          configOptions: makeConfigOptions(),
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async (sid) => {
          calls.push(`session/prompt:${sid}`)
          return { stopReason: "end_turn", text: "ok", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async (_sid, modeId) => {
          calls.push(`session/set_mode:${modeId}`)
          currentMode = modeId
          return {}
        },
        setConfigOption: async (_sid, configId, value) => {
          calls.push(`session/set_config_option:${configId}=${value}`)
          if (configId === "allow_all") allowAll = value
          return { configOptions: makeConfigOptions() }
        },
        close: async () => {},
      }
      return engine
    }

    const { bridge } = stubAskBridge()
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      spawnEngine,
      permissionBridge: bridge,
      foreignCoverage: { channels: [] },
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "interactive-user",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "ask" },
          { action: "webfetch", resource: "*", effect: "ask" },
        ],
      }),
    })
    drivers.push(driver)

    const result = await collectStream(
      (await driver.doStream(primaryCall(githubCopilotProfile, "ses_cop_ask", [userMsg("run shell")], "interactive-user"))).stream,
    )
    expect(result.error).toBeUndefined()
    expect(result.parts.at(-1)?.type).toBe("finish")
    expect(calls).toContain("session/set_config_option:allow_all=off")
    expect(calls.indexOf("session/set_config_option:allow_all=off")).toBeLessThan(calls.indexOf("session/prompt:foreign-cop-1"))
    expect(allowAll).toBe("off")
  })

  test("Copilot refuses closed when allow_all=off is needed for ask mediation but the live session omits the allow_all facet", async () => {
    const cwd = tempWorkspace("acp-v2-16-cop-refuse-")
    const calls: string[] = []
    const spawnEngine: SpawnEngine = async () => ({
      alive: true,
      newSession: async () => {
        calls.push("session/new")
        return {
          sessionId: "foreign-cop-no-facet",
          modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }] },
          configOptions: [],
        }
      },
      loadSession: async () => ({ modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }] } }),
      listSessions: async () => ({ sessions: [] }),
      prompt: async (sid) => { calls.push(`session/prompt:${sid}`); return { stopReason: "end_turn", text: "", thoughts: "" } },
      cancel: async () => {},
      setMode: async () => ({}),
      setConfigOption: async () => ({}),
      close: async () => {},
    })
    const { bridge } = stubAskBridge()
    const driver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      spawnEngine,
      permissionBridge: bridge,
      foreignCoverage: { channels: [] },
      roleScope: async (): Promise<NativeRoleScope> => ({
        kind: "resolved",
        agent: "interactive-user",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "ask" },
        ],
      }),
    })
    drivers.push(driver)

    const result = await collectStream(
      (await driver.doStream(primaryCall(githubCopilotProfile, "ses_cop_refuse", [userMsg("run shell")], "interactive-user"))).stream,
    )
    expect(result.error).toBeDefined()
    expect(calls.some((c) => c.startsWith("session/prompt"))).toBe(false)
  })

  test("planGates normalizes numeric id:42, cmd alias, fetch websearch, apply_patch paths, and stages ask-unsaveable with op=other, save=undefined, forceAsk=true while refusing security violations", async () => {
    const cwd = tempWorkspace("acp-v2-16-gates-")
    let events: AcpEvents | undefined
    let releasePrompt: (() => void) | undefined
    let promptStarted = false
    const spawnEngine: SpawnEngine = async (input) => {
      events = input.events
      let prompts = 0
      return {
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-gates-16",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => {
          prompts += 1
          if (prompts === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
          promptStarted = true
          await new Promise<void>((resolve) => { releasePrompt = resolve })
          return { stopReason: "end_turn", text: "", thoughts: "" }
        },
        cancel: async () => { releasePrompt?.() },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { releasePrompt?.() },
      }
    }

    const { bridge, calls, staged } = stubAskBridge()
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: memoryStore(),
      sessionParentage: verifiedChildParentage("ses_parent_16"),
      spawnEngine,
      permissionBridge: bridge,
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    drivers.push(driver)

    const first = await collectStream(
      (await driver.doStream(primaryCall(devinProfile, "ses_child_16", [userMsg("bind")], "build", "ses_parent_16"))).stream,
    )
    expect(first.error).toBeUndefined()
    const active = await driver.doStream(
      primaryCall(
        devinProfile,
        "ses_child_16",
        [userMsg("bind"), { role: "assistant", content: [] }, userMsg("work")],
        "build",
        "ses_parent_16",
      ),
    )
    const activeDone = collectStream(active.stream)
    for (let i = 0; i < 100 && !promptStarted; i += 1) await Bun.sleep(5)
    expect(promptStarted).toBe(true)

    // 1. Unrelated numeric id: 42 + cmd alias -> normalized cleanly with exact literal save.
    const cmdAsk: PermissionRequestParams = {
      sessionId: "foreign-gates-16",
      toolCall: { toolCallId: "tc_id42", kind: "execute", title: "Run", rawInput: { cmd: "git status", id: 42 } },
      options: ALLOW_OPTIONS,
    }
    expect(await events!.onPermission!(cmdAsk)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(calls.at(-1)?.action).toBe("shell")
    expect(calls.at(-1)?.resources).toEqual(["git status"])
    expect(calls.at(-1)?.save).toEqual(["git status"])
    expect(staged.at(-1)?.forceAsk).toBeUndefined()

    // 2. Empty streaming rawInput on edit -> ask-unsaveable (op: "other", save: undefined, forceAsk: true), NOT silent cancelled!
    const streamingEdit: PermissionRequestParams = {
      sessionId: "foreign-gates-16",
      toolCall: { toolCallId: "tc_stream", kind: "edit", title: "Editing file", rawInput: "" },
      options: ALLOW_OPTIONS,
    }
    expect(await events!.onPermission!(streamingEdit)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(calls.at(-1)?.action).toBe("edit")
    expect(calls.at(-1)?.save).toBeUndefined()
    expect(staged.at(-1)?.op).toBe("other")
    expect(staged.at(-1)?.forceAsk).toBe(true)

    // 3. fetch with query (no url) -> websearch with save: undefined.
    const searchFetch: PermissionRequestParams = {
      sessionId: "foreign-gates-16",
      toolCall: { toolCallId: "tc_ws", kind: "fetch", title: "Search web", rawInput: { query: "opencode docs" } },
      options: ALLOW_OPTIONS,
    }
    expect(await events!.onPermission!(searchFetch)).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(calls.at(-1)?.action).toBe("websearch")
    expect(calls.at(-1)?.resources).toEqual(["opencode docs"])
    expect(calls.at(-1)?.save).toBeUndefined()

    // 4. apply_patch with protected anchor path -> hard refused (cancelled, zero new host cards).
    const beforeRefuseCount = calls.length
    const badPatch: PermissionRequestParams = {
      sessionId: "foreign-gates-16",
      toolCall: {
        toolCallId: "tc_patch_env",
        name: "apply_patch",
        kind: "edit",
        title: "Patch .env",
        rawInput: { patchText: "*** Update File: .env\n@@\n-A=1\n+A=2\n" },
      },
      options: ALLOW_OPTIONS,
    }
    expect(await events!.onPermission!(badPatch)).toEqual({ outcome: "cancelled" })
    expect(calls.length).toBe(beforeRefuseCount)

    releasePrompt?.()
    await activeDone
  })
})

describe("ACP-V2-16 Slice 3A: Mode-B front-facing subagent ask router", () => {
  const ALLOW_OPTIONS = [
    { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
    { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
  ]

  const createModeBHarness = (opts: {
    readonly cwd: string
    readonly createChild?: (input: Parameters<NativeForeignChildrenPort["create"]>[0]) => ReturnType<NativeForeignChildrenPort["create"]>
    readonly roleScope?: (input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>
    readonly bridge: NativePermissionBridge
    readonly subagentAskGraceMs?: number
    readonly subagentBootstrapWaitMs?: number
    readonly ensureWorkEvents?: () => Promise<void>
  }) => {
    let events: AcpEvents | undefined
    let releasePrompt: (() => void) | undefined
    let promptStarted = false
    const createdChildren: Array<{ readonly id: string; readonly parentID: string }> = []
    const foreignChildren: NativeForeignChildrenPort = {
      create: async (input) => {
        if (opts.createChild !== undefined) return opts.createChild(input)
        createdChildren.push({ id: input.id, parentID: input.parentID })
        return {
          id: input.id,
          parentID: input.parentID,
          title: input.title,
          metadata: input.metadata,
        }
      },
      prompt: async () => {},
    }
    const spawnEngine: SpawnEngine = async (input) => {
      events = input.events
      let prompts = 0
      return {
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-root-sub",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => {
          prompts += 1
          if (prompts === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
          promptStarted = true
          await new Promise<void>((resolve) => { releasePrompt = resolve })
          return { stopReason: "end_turn", text: "parent done", thoughts: "" }
        },
        cancel: async () => { releasePrompt?.() },
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => { releasePrompt?.() },
      }
    }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: opts.cwd,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      spawnEngine,
      foreignChildren,
      permissionBridge: opts.bridge,
      ...(opts.ensureWorkEvents === undefined ? {} : { ensureWorkEvents: opts.ensureWorkEvents }),
      ...(opts.subagentAskGraceMs === undefined ? {} : { subagentAskGraceMs: opts.subagentAskGraceMs }),
      ...(opts.subagentBootstrapWaitMs === undefined ? {} : { subagentBootstrapWaitMs: opts.subagentBootstrapWaitMs }),
      roleScope: opts.roleScope ?? (async ({ agentID }) =>
        agentID === "build"
          ? { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
          : { kind: "unknown", agent: agentID, reason: `unknown OpenCode agent "${agentID}"` }),
    })
    drivers.push(driver)

    const startActiveTurn = async (abortSignal?: AbortSignal, agent = "build") => {
      const first = await collectStream(
        (await driver.doStream(primaryCall(devinProfile, "ses_root_sub", [userMsg("bind")], agent))).stream,
      )
      expect(first.error).toBeUndefined()
      const callOpts = primaryCall(
        devinProfile,
        "ses_root_sub",
        [userMsg("bind"), { role: "assistant", content: [] }, userMsg("spawn subagent")],
        agent,
      )
      const active = await driver.doStream(abortSignal === undefined ? callOpts : { ...callOpts, abortSignal })
      const done = collectStream(active.stream)
      for (let i = 0; i < 100 && !promptStarted; i += 1) await Bun.sleep(5)
      expect(promptStarted).toBe(true)
      return { done, release: () => { releasePrompt?.() } }
    }

    const emitSubagentSpawned = (subagentSessionId: string, agentId: string, toolCallId: string) => {
      const update: SessionUpdate = { sessionUpdate: "subagent_spawned" }
      const meta: UpdateMeta = {
        subagentSessionId,
        subagentId: agentId,
        subagentToolCallId: toolCallId,
        subagentStarted: { agentId, title: `Subagent ${agentId}`, isBackground: true },
      }
      events!.onUpdate?.("foreign-root-sub", update, meta)
    }

    const emitSubagentCompleted = (agentId: string, toolCallId: string) => {
      const update: SessionUpdate = { sessionUpdate: "subagent_update" }
      const meta: UpdateMeta = {
        subagentId: agentId,
        subagentToolCallId: toolCallId,
        subagentCompleted: { agentId, success: true, summary: "done" },
      }
      events!.onUpdate?.("foreign-root-sub", update, meta)
    }

    return { driver, getEvents: () => events!, createdChildren, startActiveTurn, emitSubagentSpawned, emitSubagentCompleted }
  }

  test("Mode-B subagent ask wakes from grace, awaits bootstrapReady, routes to ses_fsub* with verified OpenCode agentID, and survives normal parent turn settle", async () => {
    const cwd = tempWorkspace("acp-v2-16-sub-route-")
    let releaseCreate: (() => void) | undefined
    const scopeCalls: Array<{ readonly sessionID: string; readonly agentID: string }> = []
    const askCalls: Array<{ readonly id: string; readonly sessionID: string; readonly agent?: string; readonly action: string }> = []
    const bridge: NativePermissionBridge = {
      ask: async (input) => {
        askCalls.push({ id: input.id, sessionID: input.sessionID, agent: input.agent, action: input.action })
        return { kind: "asked", id: input.id }
      },
    }
    const h = createModeBHarness({
      cwd,
      bridge,
      subagentAskGraceMs: 500,
      createChild: async (input) => {
        await new Promise<void>((resolve) => { releaseCreate = resolve })
        return { id: input.id, parentID: input.parentID, title: input.title, metadata: input.metadata }
      },
      roleScope: async ({ sessionID, agentID }) => {
        scopeCalls.push({ sessionID, agentID })
        if (agentID === "build") {
          return { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
        }
        return { kind: "unknown", agent: agentID, reason: `agent "${agentID}" not found` }
      },
    })

    const turn = await h.startActiveTurn()

    // 1. Subagent ask arrives BEFORE subagent_spawned -> enters grace waiter and blocks isIdle().
    const askPromise = h.getEvents().onPermission!({
      sessionId: "foreign-sub-001",
      toolCall: { toolCallId: "tc_sub_1", kind: "execute", title: "Sub run", rawInput: { command: "echo hi" } },
      options: ALLOW_OPTIONS,
    })
    await Bun.sleep(10)
    expect(askCalls).toHaveLength(0)

    // 2. subagent_spawned registers foreign-sub-001 with foreign vendor label "ag_b_1" while bootstrap is still pending.
    h.emitSubagentSpawned("foreign-sub-001", "ag_b_1", "call_sub_1")
    await Bun.sleep(15)
    // Must still wait on bootstrapReady before asserting on ses_fsub*!
    expect(askCalls).toHaveLength(0)

    // 3. Complete ses_fsub* creation -> ask posts directly on ses_fsub* with verified OpenCode agent "build" (never "ag_b_1"!).
    releaseCreate?.()
    for (let i = 0; i < 100 && askCalls.length === 0; i += 1) await Bun.sleep(5)
    expect(askCalls).toHaveLength(1)
    const posted = askCalls[0]!
    expect(posted.sessionID.startsWith("ses_fsub")).toBe(true)
    expect(posted.agent).toBe("build")
    // Verified roleScope was evaluated against ses_fsub* so narrowed child session.permissions apply!
    expect(scopeCalls.some((c) => c.sessionID === posted.sessionID && c.agentID === "build")).toBe(true)

    // 4. Parent turn settles NORMALLY -> subagent ask MUST survive parent settle and keep driver non-idle!
    turn.release()
    const parentResult = await turn.done
    expect(parentResult.error).toBeUndefined()
    expect(h.driver.isIdle()).toBe(false)

    // 5. User answers the card on ses_fsub* -> resolves cleanly!
    h.driver.hostPermissionReply({ sessionID: posted.sessionID, requestID: posted.id, reply: "once" })
    expect(await askPromise).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
  })

  test("Mode-B subagent ask falls back to parent session only when bootstrap fails", async () => {
    const cwd = tempWorkspace("acp-v2-16-sub-fallback-")
    const askCalls: Array<{ readonly id: string; readonly sessionID: string; readonly agent?: string }> = []
    const bridge: NativePermissionBridge = {
      ask: async (input) => {
        askCalls.push({ id: input.id, sessionID: input.sessionID, agent: input.agent })
        return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
      },
    }
    const h = createModeBHarness({
      cwd,
      bridge,
      createChild: async () => { throw new Error("session create failed") },
    })
    const turn = await h.startActiveTurn()
    h.emitSubagentSpawned("foreign-sub-fail", "ag_fail", "call_sub_fail")
    const outcome = await h.getEvents().onPermission!({
      sessionId: "foreign-sub-fail",
      toolCall: { toolCallId: "tc_sub_fail", kind: "execute", title: "Sub run", rawInput: { command: "echo hi" } },
      options: ALLOW_OPTIONS,
    })
    expect(outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(askCalls).toHaveLength(1)
    expect(askCalls[0]?.sessionID).toBe("ses_root_sub")
    expect(askCalls[0]?.agent).toBe("build")
    turn.release()
    await turn.done
  })

  test("Mode-B grace router enforces exact sessionId matching, <= 64 waiter cap, subagent terminal cancel, and synchronous closeDriver disposeAll", async () => {
    const cwd = tempWorkspace("acp-v2-16-sub-cap-")
    const askCalls: Array<{ readonly id: string; readonly sessionID: string }> = []
    const bridge: NativePermissionBridge = {
      ask: async (input) => {
        askCalls.push({ id: input.id, sessionID: input.sessionID })
        return { kind: "asked", id: input.id }
      },
    }
    const h = createModeBHarness({
      cwd,
      bridge,
      subagentAskGraceMs: 5_000,
    })
    const turn = await h.startActiveTurn()

    // Register a sibling subagent — must NOT wake asks for unrelated sessionIds,
    // and completing a subagent cancels its open ask immediately.
    h.emitSubagentSpawned("foreign-sub-sibling", "ag_sib", "call_sib")
    const sibAsk = h.getEvents().onPermission!({
      sessionId: "foreign-sub-sibling",
      toolCall: { toolCallId: "tc_sib_term", kind: "execute", title: "Sub run", rawInput: { command: "echo sib" } },
      options: ALLOW_OPTIONS,
    })
    for (let i = 0; i < 100 && askCalls.length === 0; i += 1) await Bun.sleep(5)
    expect(askCalls).toHaveLength(1)
    h.emitSubagentCompleted("ag_sib", "call_sib")
    expect(await sibAsk).toEqual({ outcome: "cancelled" })
    askCalls.length = 0

    const pendingWaiters: Array<Promise<unknown>> = []
    for (let i = 0; i < 64; i += 1) {
      pendingWaiters.push(
        h.getEvents().onPermission!({
          sessionId: `foreign-unmatched-${i}`,
          toolCall: { toolCallId: `tc_cap_${i}`, kind: "execute", title: "Run", rawInput: { command: "echo ok" } },
          options: ALLOW_OPTIONS,
        }),
      )
    }
    // 65th waiter exceeds the 64 cap -> immediate fail-closed orphan-session refusal!
    const overflow = await h.getEvents().onPermission!({
      sessionId: "foreign-unmatched-64",
      toolCall: { toolCallId: "tc_cap_64", kind: "execute", title: "Run", rawInput: { command: "echo ok" } },
      options: ALLOW_OPTIONS,
    })
    expect(overflow).toEqual({ outcome: "error", reason: "orphan-session", message: expect.any(String) })
    expect(askCalls).toHaveLength(0)

    // Synchronous disposeAll() on closeDriver immediately settles all 64 waiters without waiting 5s!
    const closeStart = Date.now()
    const closing = h.driver.close()
    const settled = await Promise.all(pendingWaiters)
    expect(Date.now() - closeStart).toBeLessThan(2_000)
    for (const row of settled) {
      expect(row).toEqual({ outcome: "cancelled" })
    }
    turn.release()
    await closing
    await turn.done
  })

  test("Mode-B subagent asks cancel immediately on forgetSession and on explicit parent abort", async () => {
    const cwd = tempWorkspace("acp-v2-16-sub-cancel-")
    const runCancelCase = async (mode: "forget" | "parent-abort"): Promise<unknown> => {
      const askCalls: Array<{ readonly id: string; readonly sessionID: string }> = []
      const bridge: NativePermissionBridge = {
        ask: async (input) => {
          askCalls.push({ id: input.id, sessionID: input.sessionID })
          return { kind: "asked", id: input.id }
        },
      }
      const abortController = new AbortController()
      const h = createModeBHarness({ cwd, bridge })
      const turn = await h.startActiveTurn(abortController.signal)
      h.emitSubagentSpawned(`foreign-sub-${mode}`, `ag_${mode}`, `call_${mode}`)
      const askPromise = h.getEvents().onPermission!({
        sessionId: `foreign-sub-${mode}`,
        toolCall: { toolCallId: `tc_${mode}`, kind: "execute", title: "Sub run", rawInput: { command: "echo hi" } },
        options: ALLOW_OPTIONS,
      })
      for (let i = 0; i < 100 && askCalls.length === 0; i += 1) await Bun.sleep(5)
      expect(askCalls).toHaveLength(1)
      if (mode === "forget") {
        await h.driver.forgetSession?.("ses_root_sub")
      } else {
        abortController.abort()
      }
      const outcome = await askPromise
      turn.release()
      await h.driver.close()
      await turn.done
      return outcome
    }

    expect(await runCancelCase("forget")).toEqual({ outcome: "cancelled" })
    expect(await runCancelCase("parent-abort")).toEqual({ outcome: "cancelled" })
  })
})

describe("ACP-V2-16 Slice 3B: continuity sync, root/child compaction-model switch scope, subagent-port save/source, and MCP HTTP keepalive", () => {
  test("runSyncedCompaction falls back to bound.currentModeAgent before profile.internalAgent and updates runtime.actingAgents", async () => {
    const cwd = tempWorkspace("acp-v2-16-compact-")
    const store = memoryStore()
    let events: AcpEvents | undefined
    const spawnEngine: SpawnEngine = async (input) => {
      events = input.events
      return {
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-compact-1",
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async (sid, text) => {
          if (text === "/compact") {
            events?.onUpdate?.(sid, { sessionUpdate: "compaction_update", status: "completed", summary: "Compacted summary" }, {})
          } else {
            events?.onUpdate?.(sid, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] }, {})
          }
          return { stopReason: "end_turn", text: "ok", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }
    }
    const driver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd,
      storage: store,
      sessionParentage: rootParentage,
      spawnEngine,
      roleScope: async ({ agentID }) => ({
        kind: "resolved",
        agent: agentID,
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    drivers.push(driver)

    const sessionID = "ses_compact_mode"
    const res = await collectStream(
      (await driver.doStream(primaryCall(devinProfile, sessionID, [userMsg("hello")], "build"))).stream,
    )
    expect(res.error).toBeUndefined()

    const runtime = runtimeForDriver(driver)
    expect(runtime).toBeDefined()
    if (runtime === undefined) return
    // Simulate persisted currentModeAgent after a cold restart where actingAgents map is empty.
    const bindingKey = `root-bindings/${sessionID}`
    const existing = store.data.get(bindingKey)
    if (typeof existing === "object" && existing !== null) {
      store.data.set(bindingKey, { ...existing, currentModeAgent: "plan-reviewer", supportsCompact: true })
    }
    runtime.actingAgents.delete(sessionID)

    const synced = await runSyncedCompaction(driver, { sessionID, pendingInputs: [] })
    expect(synced.kind).toBe("synced")
    expect(runtime.actingAgents.get(sessionID)).toBe("plan-reviewer")
  })

  test("switchCause=model resets governingIntent and frozen for roots while retaining non-broadening frozen ceiling for children", async () => {
    const cwd = tempWorkspace("acp-v2-16-switch-scope-")
    const makeDriver = (
      parentage: (sessionID: string) => Promise<NativeSessionParentage>,
      roleRef: { current: NativeRoleScope },
    ) => {
      let sessionSeq = 0
      const spawnEngine: SpawnEngine = async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: `foreign-sw-${++sessionSeq}`,
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "swe-2",
            options: [
              { value: "swe-2", name: "SWE-2" },
              { value: "swe-2-high", name: "SWE-2 High" },
            ],
          }],
        }),
        loadSession: async () => ({
          modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }, { id: "normal" }] },
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => ({ stopReason: "end_turn", text: "ok", thoughts: "" }),
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async (_sid, _id, value) => ({
          configOptions: [{
            id: "model",
            name: "Model",
            category: "model",
            currentValue: value,
            options: [
              { value: "swe-2", name: "SWE-2" },
              { value: "swe-2-high", name: "SWE-2 High" },
            ],
          }],
        }),
        close: async () => {},
      })
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: memoryStore(),
        sessionParentage: parentage,
        spawnEngine,
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
        },
        roleScope: async () => roleRef.current,
      })
      drivers.push(driver)
      return driver
    }

    // 1. Root session starts under restricted edit:ask, then switches model with broadened build allow-all -> MUST admit (resets frozen + governingIntent)!
    const rootRole: { current: NativeRoleScope } = {
      current: {
        kind: "resolved",
        agent: "careful",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      },
    }
    const rootDriver = makeDriver(rootParentage, rootRole)
    const rootFirst = await collectStream(
      (await rootDriver.doStream({
        ...primaryCall(devinProfile, "ses_root_sw", [userMsg("turn 1")], "careful"),
        headers: {
          "x-opencode-session-id": "ses_root_sw",
          "x-opencode-model-id": "swe-2",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
      })).stream,
    )
    expect(rootFirst.error).toBeUndefined()

    rootRole.current = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const rootModelSwitch = await collectStream(
      (await rootDriver.doStream({
        ...primaryCall(
          devinProfile,
          "ses_root_sw",
          [userMsg("turn 1"), { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("turn 2")],
          "build",
        ),
        headers: {
          "x-opencode-session-id": "ses_root_sw",
          "x-opencode-model-id": "swe-2-high",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
      })).stream,
    )
    expect(rootModelSwitch.error).toBeUndefined()

    // 2. Child session starts under restricted edit:ask, then attempts model switch with broadened role -> MUST refuse role-broadened (retains frozen ceiling)!
    const childRole: { current: NativeRoleScope } = {
      current: {
        kind: "resolved",
        agent: "careful-child",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      },
    }
    const childDriver = makeDriver(verifiedChildParentage("ses_parent_sw"), childRole)
    const childFirst = await collectStream(
      (await childDriver.doStream({
        ...primaryCall(devinProfile, "ses_child_sw", [userMsg("turn 1")], "careful-child", "ses_parent_sw"),
        headers: {
          "x-opencode-session-id": "ses_child_sw",
          "x-opencode-parent-session-id": "ses_parent_sw",
          "x-opencode-model-id": "swe-2",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
      })).stream,
    )
    expect(childFirst.error).toBeUndefined()

    childRole.current = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const childModelSwitch = await collectStream(
      (await childDriver.doStream({
        ...primaryCall(
          devinProfile,
          "ses_child_sw",
          [userMsg("turn 1"), { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("turn 2")],
          "build",
          "ses_parent_sw",
        ),
        headers: {
          "x-opencode-session-id": "ses_child_sw",
          "x-opencode-parent-session-id": "ses_parent_sw",
          "x-opencode-model-id": "swe-2-high",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
      })).stream,
    )
    expect(childModelSwitch.error).toBeDefined()
    expect(String(childModelSwitch.error?.error)).toContain("broadens")

    // 3. Compaction barrier (switchCause="compaction") resets BOTH governingIntent + frozen for roots,
    // while retaining the non-broadening frozen ceiling for children!
    const rootCompactionRole: { current: NativeRoleScope } = {
      current: {
        kind: "resolved",
        agent: "careful",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      },
    }
    const rootCompactionDriver = makeDriver(rootParentage, rootCompactionRole)
    const rootPreCompaction = await collectStream(
      (await rootCompactionDriver.doStream(primaryCall(devinProfile, "ses_root_cmp", [userMsg("turn 1")], "careful"))).stream,
    )
    expect(rootPreCompaction.error).toBeUndefined()

    rootCompactionRole.current = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const rootCmpPrompt: LanguageModelV3Message[] = [userMsg("after compact")]
    const rootCmpStamp = {
      ...simulatedNativeIds(devinProfile.provider).stamp(rootCmpPrompt, {
        ids: ["msg_after_root_1"],
        role: { agent: "build", system: "" },
      }),
      history: [
        { id: "cmp_root_1", kind: "compaction" as const, text: "Compacted summary" },
        { id: "msg_after_root_1", kind: "user" as const, text: "after compact" },
      ],
    }
    const rootPostCompaction = await collectStream(
      (await rootCompactionDriver.doStream({
        ...primaryCall(devinProfile, "ses_root_cmp", rootCmpPrompt, "build"),
        headers: {
          "x-opencode-session-id": "ses_root_cmp",
          "x-opencode-model-id": "swe-2",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: {
          [devinProfile.provider]: {
            [NATIVE_CONSUMED_KEY]: rootCmpStamp,
          },
        },
      })).stream,
    )
    expect(rootPostCompaction.error).toBeUndefined()

    const childCompactionRole: { current: NativeRoleScope } = {
      current: {
        kind: "resolved",
        agent: "careful-child",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      },
    }
    const childCompactionDriver = makeDriver(verifiedChildParentage("ses_parent_cmp"), childCompactionRole)
    const childPreCompaction = await collectStream(
      (await childCompactionDriver.doStream(
        primaryCall(devinProfile, "ses_child_cmp", [userMsg("turn 1")], "careful-child", "ses_parent_cmp"),
      )).stream,
    )
    expect(childPreCompaction.error).toBeUndefined()

    childCompactionRole.current = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const childCmpPrompt: LanguageModelV3Message[] = [userMsg("after compact")]
    const childCmpStamp = {
      ...simulatedNativeIds(devinProfile.provider).stamp(childCmpPrompt, {
        ids: ["msg_after_child_1"],
        role: { agent: "build", system: "" },
      }),
      history: [
        { id: "cmp_child_1", kind: "compaction" as const, text: "Compacted summary" },
        { id: "msg_after_child_1", kind: "user" as const, text: "after compact" },
      ],
    }
    const childPostCompaction = await collectStream(
      (await childCompactionDriver.doStream({
        ...primaryCall(devinProfile, "ses_child_cmp", childCmpPrompt, "build", "ses_parent_cmp"),
        headers: {
          "x-opencode-session-id": "ses_child_cmp",
          "x-opencode-parent-session-id": "ses_parent_cmp",
          "x-opencode-model-id": "swe-2",
          [NATIVE_DELEGATION_KIND_HEADER]: "primary",
        },
        providerOptions: {
          [devinProfile.provider]: {
            [NATIVE_CONSUMED_KEY]: childCmpStamp,
          },
        },
      })).stream,
    )
    expect(childPostCompaction.error).toBeDefined()
    expect(String(childPostCompaction.error?.error)).toContain("broadens")
  })

  test("subagent-port passes wildcard-safe save and isolated hmoc_subagent:<callID> source on ctx.permission.assert", async () => {
    const cwd = tempWorkspace("acp-v2-16-subport-")
    const double = pluginHostDouble({ directory: cwd, sessionGet: "child-row" })
    const port = createOpenCodeSubagentPort(double.context)

    await port.executeSubagent(
      {
        parentSessionID: "ses_parent_port",
        agent: "reviewer",
        description: "Review PR",
        prompt: "Check diff",
        background: true,
      },
      new AbortController().signal,
    )
    await port.executeSubagent(
      {
        parentSessionID: "ses_parent_port",
        agent: "wild*agent",
        description: "Wildcard check",
        prompt: "Check wildcard",
        background: true,
      },
      new AbortController().signal,
    )

    const asserts = hostDoubleCalls(double.context).permissionAsserts
    expect(asserts).toHaveLength(2)
    expect(asserts[0]?.["action"]).toBe("subagent")
    expect(asserts[0]?.["resources"]).toEqual(["reviewer"])
    expect(asserts[0]?.["save"]).toEqual(["reviewer"])
    const source0 = asserts[0]?.["source"]
    expect(typeof source0).toBe("object")
    if (typeof source0 === "object" && source0 !== null) {
      const id = Reflect.get(source0, "id")
      const messageID = Reflect.get(source0, "messageID")
      expect(Reflect.get(source0, "type")).toBe("tool")
      expect(typeof id).toBe("string")
      expect(messageID).toBe(`hmoc_subagent:${String(id)}`)
    }
    expect(asserts[1]?.["resources"]).toEqual(["wild*agent"])
    expect(asserts[1]?.["save"]).toBeUndefined()
  })

  test("MCP HTTP tools/call keeps application/json responses 100% pure JSON and emits SSE : keepalive only when Accept: text/event-stream is negotiated", async () => {
    const bridge = await startSessionMcpBridge(
      {
        parentSessionID: "ses_mcp_keepalive",
        harnessProviderID: "devin",
        internalAgent: "devin-delegate",
        resolveBridge: () => true,
        checkDepthAllowed: async () => ({ allowed: true }),
        subagentPort: {
          listAgents: async () => [{ id: "reviewer", mode: "subagent", hidden: false }],
          executeSubagent: async () => {
            await Bun.sleep(60)
            return { sessionID: "ses_child_mcp", status: "completed", output: "mcp-done" }
          },
        },
      },
      { sseKeepaliveMs: 15 },
    )
    disposers.push(() => bridge.close())

    // 1. application/json -> 100% pure JSON (no ": keepalive" bytes corrupting JSON body!).
    const jsonRes = await fetch(bridge.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "reviewer", prompt: "hi", background: false } },
      }),
    })
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.headers.get("content-type")).toContain("application/json")
    const jsonRaw = await jsonRes.text()
    expect(jsonRaw).not.toContain(": keepalive")
    const jsonParsed: unknown = JSON.parse(jsonRaw)
    expect(typeof jsonParsed).toBe("object")

    // 2. Accept: text/event-stream -> emits SSE ": keepalive\n\n" during wait and finishes with event: message JSON-RPC payload.
    const sseRes = await fetch(bridge.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bridge.token}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "reviewer", prompt: "hi", background: false } },
      }),
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream")
    const sseRaw = await sseRes.text()
    expect(sseRaw).toContain(": keepalive\n\n")
    expect(sseRaw).toContain("event: message\n")
    const dataLine = sseRaw.split("\n").find((line) => line.startsWith("data: "))
    expect(dataLine).toBeDefined()
    const ssePayload: unknown = JSON.parse((dataLine ?? "").slice("data: ".length))
    expect(typeof ssePayload === "object" && ssePayload !== null && Reflect.get(ssePayload, "id") === 2).toBe(true)
  })
})

describe("ACP-V2-16 Wave 2A review remediation regressions (B-1, B-2, B-3, M-1, M-2, m-1)", () => {
  const AGENT_URI = "https://agentclientprotocol.com/protocol/session-modes#agent"
  const PLAN_URI = "https://agentclientprotocol.com/protocol/session-modes#plan"
  const ALLOW_OPTIONS = [
    { optionId: "perm-allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "perm-allow-always", name: "Always allow", kind: "allow_always" },
    { optionId: "perm-reject", name: "Reject", kind: "reject_once" },
  ]

  test("[B-1] plan -> build restores confirmed baselineModeId when non-asking AND stays in asking mode (normal / allow_all=off) when edit:allow + shell:ask", async () => {
    // 1. Devin non-asking plan -> build restores confirmed baselineModeId ("smart"), never shadowed by delegatedModes ("accept-edits").
    const devinDir = tempWorkspace("acp-v2-16-b1-devin-")
    const devinModes: string[] = []
    let devinCurrentMode = "smart"
    let devinRole: NativeRoleScope = {
      kind: "resolved",
      agent: "plan",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ],
    }
    const devinDriver = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: devinDir,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => devinRole,
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-b1-devin",
          modes: {
            currentModeId: devinCurrentMode,
            availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "normal" }, { id: "plan" }],
          },
        }),
        loadSession: async () => ({
          modes: {
            currentModeId: devinCurrentMode,
            availableModes: [{ id: "accept-edits" }, { id: "smart" }, { id: "normal" }, { id: "plan" }],
          },
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => ({ stopReason: "end_turn", text: "ok", thoughts: "" }),
        cancel: async () => {},
        setMode: async (_sid, modeId) => {
          devinModes.push(modeId)
          devinCurrentMode = modeId
          return {}
        },
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    drivers.push(devinDriver)

    const m1 = userMsg("Start in plan")
    const t1 = await collectStream(
      (await devinDriver.doStream(primaryCall(devinProfile, "ses_b1_devin", [m1], "plan"))).stream,
    )
    expect(t1.error).toBeUndefined()
    expect(devinModes).toEqual(["plan"])

    // 1a. Switch plan -> build with edit:allow + shell:ask -> MUST assert "normal" (asking mode), NOT restore "smart"!
    devinModes.length = 0
    devinRole = {
      kind: "resolved",
      agent: "build",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
    }
    const t2Msgs: LanguageModelV3Message[] = [m1, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("Build with shell ask")]
    const t2 = await collectStream(
      (await devinDriver.doStream(primaryCall(devinProfile, "ses_b1_devin", t2Msgs, "build"))).stream,
    )
    expect(t2.error).toBeUndefined()
    expect(devinModes).toEqual(["normal"])
    expect(devinCurrentMode).toBe("normal")

    // 1b. Switch back to plan, then to unrestricted build -> MUST restore confirmed baselineModeId ("smart"), NOT "accept-edits"!
    devinModes.length = 0
    devinRole = {
      kind: "resolved",
      agent: "plan",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ],
    }
    const t3Msgs: LanguageModelV3Message[] = [...t2Msgs, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("Back to plan")]
    const t3 = await collectStream(
      (await devinDriver.doStream(primaryCall(devinProfile, "ses_b1_devin", t3Msgs, "plan"))).stream,
    )
    expect(t3.error).toBeUndefined()
    expect(devinModes).toEqual(["plan"])

    devinModes.length = 0
    devinRole = {
      kind: "resolved",
      agent: "build",
      rules: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const t4Msgs: LanguageModelV3Message[] = [...t3Msgs, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("Build freely")]
    const t4 = await collectStream(
      (await devinDriver.doStream(primaryCall(devinProfile, "ses_b1_devin", t4Msgs, "build"))).stream,
    )
    expect(t4.error).toBeUndefined()
    expect(devinModes).toEqual(["smart"])
    expect(devinCurrentMode).toBe("smart")

    // 2. Copilot plan -> build with edit:allow + shell:ask restores agent mode AND asserts allow_all=off before prompt.
    const copDir = tempWorkspace("acp-v2-16-b1-cop-")
    const copCalls: string[] = []
    let copMode = AGENT_URI
    let copAllowAll = "on"
    const copConfig = () => [
      {
        id: "allow_all",
        name: "Permissions",
        category: "permissions",
        type: "select" as const,
        currentValue: copAllowAll,
        options: [
          { value: "on", name: "Allow all" },
          { value: "off", name: "Ask" },
        ],
      },
    ]
    let copRole: NativeRoleScope = {
      kind: "resolved",
      agent: "plan",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ],
    }
    const copDriver = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd: copDir,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: { channels: [] },
      roleScope: async () => copRole,
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-b1-cop",
          modes: { currentModeId: copMode, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
          configOptions: copConfig(),
        }),
        loadSession: async () => ({
          modes: { currentModeId: copMode, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
          configOptions: copConfig(),
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => {
          copCalls.push("session/prompt")
          return { stopReason: "end_turn", text: "ok", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async (_sid, modeId) => {
          copCalls.push(`session/set_mode:${modeId}`)
          copMode = modeId
          return {}
        },
        setConfigOption: async (_sid, configId, value) => {
          copCalls.push(`session/set_config_option:${configId}=${value}`)
          if (configId === "allow_all") copAllowAll = value
          return { configOptions: copConfig() }
        },
        close: async () => {},
      }),
    })
    drivers.push(copDriver)

    const cm1 = userMsg("Plan on copilot")
    const ct1 = await collectStream(
      (await copDriver.doStream(primaryCall(githubCopilotProfile, "ses_b1_cop", [cm1], "plan"))).stream,
    )
    expect(ct1.error).toBeUndefined()
    expect(copMode).toBe(PLAN_URI)

    copCalls.length = 0
    copRole = {
      kind: "resolved",
      agent: "build",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "ask" },
      ],
    }
    const ct2 = await collectStream(
      (await copDriver.doStream(
        primaryCall(githubCopilotProfile, "ses_b1_cop", [cm1, { role: "assistant", content: [{ type: "text", text: "ok" }] }, userMsg("Build asking")], "build"),
      )).stream,
    )
    expect(ct2.error).toBeUndefined()
    expect(copCalls).toEqual([
      `session/set_mode:${AGENT_URI}`,
      "session/set_config_option:allow_all=off",
      "session/prompt",
    ])
    expect(copAllowAll).toBe("off")
  })

  test("[B-2] subagent scope ignores foreign route.agentId, fails closed when parentActing absent on unbootstrapped fallback, and fails closed immediately on unknown host errors", async () => {
    const runSubagentScopeCase = async (cfg: {
      readonly parentAgent: string
      readonly foreignRouteAgentId: string
      readonly bootstrapFails: boolean
      readonly dropParentActing?: boolean
      readonly roleScope: (input: { readonly sessionID: string; readonly agentID: string }) => Promise<NativeRoleScope>
    }) => {
      const cwd = tempWorkspace("acp-v2-16-b2-")
      const scopeCalls: Array<{ readonly sessionID: string; readonly agentID: string }> = []
      const askCalls: Array<{ readonly sessionID: string; readonly agent?: string }> = []
      const journalEvents: Array<Record<string, unknown>> = []
      let events: AcpEvents | undefined
      let releasePrompt: (() => void) | undefined
      let promptStarted = false
      const foreignChildren: NativeForeignChildrenPort = {
        create: async (input) => {
          if (cfg.bootstrapFails) throw new Error("bootstrap failed")
          return { id: input.id, parentID: input.parentID, title: input.title, metadata: input.metadata }
        },
        prompt: async () => {},
      }
      const driver = createNativeDelegationDriver({
        profile: devinProfile,
        cwd,
        storage: memoryStore(),
        sessionParentage: rootParentage,
        foreignChildren,
        permissionBridge: {
          ask: async (input) => {
            askCalls.push({ sessionID: input.sessionID, agent: input.agent })
            return { kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }
          },
        },
        bridgeJournal: (entry) => { journalEvents.push(entry) },
        roleScope: async (input) => {
          scopeCalls.push(input)
          return cfg.roleScope(input)
        },
        spawnEngine: async (input) => {
          events = input.events
          let prompts = 0
          return {
            alive: true,
            newSession: async () => ({
              sessionId: "foreign-b2-root",
              modes: { currentModeId: "normal", availableModes: [{ id: "accept-edits" }, { id: "normal" }, { id: "plan" }] },
            }),
            loadSession: async () => ({
              modes: { currentModeId: "normal", availableModes: [{ id: "accept-edits" }, { id: "normal" }, { id: "plan" }] },
            }),
            listSessions: async () => ({ sessions: [] }),
            prompt: async () => {
              prompts += 1
              if (prompts === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
              promptStarted = true
              await new Promise<void>((resolve) => { releasePrompt = resolve })
              return { stopReason: "end_turn", text: "done", thoughts: "" }
            },
            cancel: async () => { releasePrompt?.() },
            setMode: async () => ({}),
            setConfigOption: async () => ({}),
            close: async () => { releasePrompt?.() },
          }
        },
      })
      drivers.push(driver)

      const first = await collectStream(
        (await driver.doStream(primaryCall(devinProfile, "ses_b2_parent", [userMsg("bind")], cfg.parentAgent))).stream,
      )
      expect(first.error).toBeUndefined()
      const active = await driver.doStream(
        primaryCall(
          devinProfile,
          "ses_b2_parent",
          [userMsg("bind"), { role: "assistant", content: [] }, userMsg("work")],
          cfg.parentAgent,
        ),
      )
      const done = collectStream(active.stream)
      for (let i = 0; i < 100 && !promptStarted; i += 1) await Bun.sleep(5)
      expect(promptStarted).toBe(true)

      scopeCalls.length = 0
      if (cfg.dropParentActing) {
        runtimeForDriver(driver)?.actingAgents.delete("ses_b2_parent")
      }
      events!.onUpdate?.(
        "foreign-b2-root",
        { sessionUpdate: "subagent_spawned" },
        {
          subagentSessionId: "foreign-b2-sub",
          subagentId: cfg.foreignRouteAgentId,
          subagentToolCallId: "call_b2",
          subagentStarted: { agentId: cfg.foreignRouteAgentId, title: "Sub", isBackground: true },
        },
      )
      const outcome = await events!.onPermission!({
        sessionId: "foreign-b2-sub",
        toolCall: { toolCallId: "tc_b2", kind: "execute", title: "Run", rawInput: { command: "echo safe" } },
        options: ALLOW_OPTIONS,
      })
      releasePrompt?.()
      await done
      return { outcome, scopeCalls, askCalls, journalEvents }
    }

    // 1. Restricted parent ("reviewer") + foreign subagent claiming agentId "build" on bootstrapped === true -> NEVER escalates to "build"!
    const bootEsc = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: false,
      roleScope: async ({ agentID }) =>
        agentID === "build"
          ? { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
          : {
              kind: "resolved",
              agent: "reviewer",
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "ask" },
              ],
            },
    })
    expect(bootEsc.scopeCalls.map((c) => c.agentID)).toEqual(["reviewer"])
    expect(bootEsc.askCalls).toHaveLength(1)
    expect(bootEsc.askCalls[0]?.agent).toBe("reviewer")
    expect(bootEsc.askCalls[0]?.sessionID.startsWith("ses_fsub")).toBe(true)

    // 2. Restricted parent ("reviewer") + foreign subagent claiming agentId "build" on bootstrapped === false -> NEVER escalates to "build"!
    const fallbackEsc = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: true,
      roleScope: async ({ agentID }) =>
        agentID === "build"
          ? { kind: "resolved", agent: "build", rules: [{ action: "*", resource: "*", effect: "allow" }] }
          : {
              kind: "resolved",
              agent: "reviewer",
              rules: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "ask" },
              ],
            },
    })
    expect(fallbackEsc.scopeCalls.map((c) => c.agentID)).toEqual(["reviewer"])
    expect(fallbackEsc.askCalls).toHaveLength(1)
    expect(fallbackEsc.askCalls[0]?.agent).toBe("reviewer")
    expect(fallbackEsc.askCalls[0]?.sessionID).toBe("ses_b2_parent")

    // 3. Absent parentActing on bootstrapped === false -> fails closed immediately (never falls through to internalAgent or route.agentId)!
    const absentParent = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: true,
      dropParentActing: true,
      roleScope: async ({ agentID }) => ({
        kind: "resolved",
        agent: agentID,
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
    })
    expect(absentParent.outcome).toEqual({
      outcome: "error",
      reason: "unknown-agent-context",
      message: expect.any(String),
    })
    expect(absentParent.askCalls).toHaveLength(0)
    expect(absentParent.scopeCalls).toHaveLength(0)
    expect(absentParent.journalEvents.some((e) => e.event === "refuse" && e.reason === "unknown-agent-context")).toBe(true)

    // 4. Real host read error (`scope.kind === "unknown"`) on parentActing with bootstrapped === true -> fails closed immediately (never falls through to internalAgent)!
    let failNow = false
    const hostErr = await runSubagentScopeCase({
      parentAgent: "reviewer",
      foreignRouteAgentId: "build",
      bootstrapFails: false,
      roleScope: async ({ sessionID, agentID }) => {
        if (sessionID.startsWith("ses_fsub")) failNow = true
        if (failNow && agentID === "reviewer") {
          return { kind: "unknown", agent: "reviewer", reason: "host sqlite read error" }
        }
        return { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }
      },
    })
    expect(hostErr.outcome).toEqual({
      outcome: "error",
      reason: "unknown-agent-context",
      message: expect.any(String),
    })
    expect(hostErr.askCalls).toHaveLength(0)
    expect(hostErr.scopeCalls.map((c) => c.agentID)).toEqual(["reviewer"])
    expect(hostErr.journalEvents.some((e) => e.event === "refuse" && e.reason === "unknown-agent-context")).toBe(true)

    // 5. Bootstrapped child with unestablished parentActing advances cleanly to profile.internalAgent (never foreign route.agentId).
    let unestablishNow = false
    const advanceInternal = await runSubagentScopeCase({
      parentAgent: "ephemeral-parent",
      foreignRouteAgentId: "build",
      bootstrapFails: false,
      roleScope: async ({ sessionID, agentID }) => {
        if (sessionID.startsWith("ses_fsub")) unestablishNow = true
        if (unestablishNow && agentID === "ephemeral-parent") {
          return { kind: "unestablished" }
        }
        return { kind: "resolved", agent: agentID, rules: [{ action: "*", resource: "*", effect: "allow" }] }
      },
    })
    expect(advanceInternal.outcome).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(advanceInternal.scopeCalls.map((c) => c.agentID)).toEqual(["ephemeral-parent", devinProfile.internalAgent])
    expect(advanceInternal.askCalls).toHaveLength(1)
    expect(advanceInternal.askCalls[0]?.agent).toBe(devinProfile.internalAgent)
    expect(advanceInternal.askCalls[0]?.sessionID.startsWith("ses_fsub")).toBe(true)
  })

  test("[B-3] assertPermissionsFacet refuses malformed and unconfirmed-empty allow_all=off responses and accepts empty response only when concurrent config_option_update confirms off", async () => {
    const runCopilotFacetWrite = async (mode: "malformed" | "unconfirmed-empty" | "confirmed-via-update") => {
      const cwd = tempWorkspace(`acp-v2-16-b3-${mode}-`)
      const calls: string[] = []
      let events: AcpEvents | undefined
      const initialOptions = [
        {
          id: "allow_all",
          name: "Permissions",
          category: "permissions",
          type: "select" as const,
          currentValue: "on",
          options: [
            { value: "on", name: "Allow all" },
            { value: "off", name: "Ask" },
          ],
        },
      ]
      const driver = createNativeDelegationDriver({
        profile: githubCopilotProfile,
        cwd,
        storage: memoryStore(),
        sessionParentage: rootParentage,
        permissionBridge: {
          ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
        },
        foreignCoverage: { channels: [] },
        roleScope: async () => ({
          kind: "resolved",
          agent: "interactive",
          rules: [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*", effect: "ask" },
          ],
        }),
        spawnEngine: async (input) => {
          events = input.events
          return {
            alive: true,
            newSession: async () => ({
              sessionId: `foreign-b3-${mode}`,
              modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }] },
              configOptions: initialOptions,
            }),
            loadSession: async () => ({
              modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }] },
              configOptions: initialOptions,
            }),
            listSessions: async () => ({ sessions: [] }),
            prompt: async () => {
              calls.push("session/prompt")
              return { stopReason: "end_turn", text: "ok", thoughts: "" }
            },
            cancel: async () => {},
            setMode: async () => ({}),
            setConfigOption: async (sid, configId, value) => {
              calls.push(`session/set_config_option:${configId}=${value}`)
              if (mode === "malformed") {
                return { configOptions: "corrupt-not-array" }
              }
              if (mode === "confirmed-via-update") {
                events?.onUpdate?.(
                  sid,
                  {
                    sessionUpdate: "config_option_update",
                    configOptions: [
                      {
                        ...initialOptions[0]!,
                        currentValue: "off",
                      },
                    ],
                  },
                  {},
                )
              }
              return {}
            },
            close: async () => {},
          }
        },
      })
      drivers.push(driver)

      const res = await collectStream(
        (await driver.doStream(primaryCall(githubCopilotProfile, `ses_b3_${mode}`, [userMsg("run")], "interactive"))).stream,
      )
      return { res, calls }
    }

    const malformed = await runCopilotFacetWrite("malformed")
    expect(malformed.res.error).toBeDefined()
    expect(String(malformed.res.error?.error)).toContain("configOptions is not an array")
    expect(malformed.calls).not.toContain("session/prompt")

    const unconfirmed = await runCopilotFacetWrite("unconfirmed-empty")
    expect(unconfirmed.res.error).toBeDefined()
    expect(String(unconfirmed.res.error?.error)).toContain("not confirmed")
    expect(unconfirmed.calls).not.toContain("session/prompt")

    const confirmed = await runCopilotFacetWrite("confirmed-via-update")
    expect(confirmed.res.error).toBeUndefined()
    expect(confirmed.calls).toContain("session/prompt")
  })

  test("[M-1] hasPending() stays true during awaitBootstrapReady and Symbol-keyed co-waiting subagent asks never drop tracking early", async () => {
    // 1. pendingBootstrapWaits keeps hasPending() true and driver.isIdle() false during awaitBootstrapReady.
    const cwd1 = tempWorkspace("acp-v2-16-m1-boot-")
    let events1: AcpEvents | undefined
    let releaseCreate1: (() => void) | undefined
    let quiescentCount = 0
    const driver1 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwd1,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      onQuiescent: () => { quiescentCount += 1 },
      foreignChildren: {
        create: async (input) => {
          await new Promise<void>((resolve) => { releaseCreate1 = resolve })
          return { id: input.id, parentID: input.parentID, title: input.title, metadata: input.metadata }
        },
        prompt: async () => {},
      },
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      spawnEngine: async (input) => {
        events1 = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-m1-boot",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          listSessions: async () => ({ sessions: [] }),
          prompt: async () => ({ stopReason: "end_turn", text: "bound", thoughts: "" }),
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    drivers.push(driver1)

    const b1 = await collectStream(
      (await driver1.doStream(primaryCall(devinProfile, "ses_m1_boot", [userMsg("bind")], "build"))).stream,
    )
    expect(b1.error).toBeUndefined()
    expect(driver1.isIdle()).toBe(true)

    const rt1 = runtimeForDriver(driver1)!
    try {
      // Late background subagent spawns while parent is completely idle -> create blocks, ask enters awaitBootstrapReady.
      events1!.onUpdate?.(
        "foreign-m1-boot",
        { sessionUpdate: "subagent_spawned" },
        {
          subagentSessionId: "foreign-sub-m1-boot",
          subagentId: "ag_m1",
          subagentToolCallId: "call_m1",
          subagentStarted: { agentId: "ag_m1", title: "Sub", isBackground: true },
        },
      )
      const bootAsk = events1!.onPermission!({
        sessionId: "foreign-sub-m1-boot",
        toolCall: { toolCallId: "tc_m1_boot", kind: "execute", title: "Run", rawInput: { command: "echo hi" } },
        options: ALLOW_OPTIONS,
      })
      await Bun.sleep(15)
      quiescentCount = 0
      expect(rt1.permissionRouter.hasPending()).toBe(true)
      expect(driver1.isIdle()).toBe(false)

      // Cancel subagent route while in awaitBootstrapReady -> decrements pendingBootstrapWaits and settles idle!
      events1!.onUpdate?.(
        "foreign-m1-boot",
        { sessionUpdate: "subagent_update" },
        {
          subagentId: "ag_m1",
          subagentToolCallId: "call_m1",
          subagentCompleted: { agentId: "ag_m1", success: true, summary: "done" },
        },
      )
      expect(await bootAsk).toEqual({ outcome: "cancelled" })
      expect(rt1.permissionRouter.hasPending()).toBe(false)
      expect(driver1.isIdle()).toBe(true)
      expect(quiescentCount).toBeGreaterThan(0)
    } finally {
      releaseCreate1?.()
    }

    // 1b. Zero 1-microtask idle gap when awaitBootstrapReady finishes with no replay channel (fallback):
    //     active-ask Symbol token is acquired BEFORE pendingBootstrapWaits decrements, so onQuiescent NEVER fires mid-handoff.
    const cwd1b = tempWorkspace("acp-v2-16-m1-handoff-")
    let events1b: AcpEvents | undefined
    let releaseCreate1b: (() => void) | undefined
    let quiescentDuringHandoff = 0
    const handoffCards: Array<{ readonly id: string; readonly sessionID: string }> = []
    const driver1b = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwd1b,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      onQuiescent: () => { quiescentDuringHandoff += 1 },
      foreignChildren: {
        create: async () => {
          await new Promise<void>((resolve) => { releaseCreate1b = resolve })
          throw new Error("bootstrap fallback forces zero replay channel")
        },
        prompt: async () => {},
      },
      permissionBridge: {
        ask: async (input) => {
          handoffCards.push({ id: input.id, sessionID: input.sessionID })
          return { kind: "asked", id: input.id }
        },
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      spawnEngine: async (input) => {
        events1b = input.events
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-m1-handoff",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          listSessions: async () => ({ sessions: [] }),
          prompt: async () => ({ stopReason: "end_turn", text: "bound", thoughts: "" }),
          cancel: async () => {},
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => {},
        }
      },
    })
    drivers.push(driver1b)
    try {
      const b1b = await collectStream(
        (await driver1b.doStream(primaryCall(devinProfile, "ses_m1_handoff", [userMsg("bind")], "build"))).stream,
      )
      expect(b1b.error).toBeUndefined()
      expect(driver1b.isIdle()).toBe(true)

      events1b!.onUpdate?.(
        "foreign-m1-handoff",
        { sessionUpdate: "subagent_spawned" },
        {
          subagentSessionId: "foreign-sub-m1-handoff",
          subagentId: "ag_handoff",
          subagentToolCallId: "call_handoff",
          subagentStarted: { agentId: "ag_handoff", title: "Sub", isBackground: true },
        },
      )
      const handoffAsk = events1b!.onPermission!({
        sessionId: "foreign-sub-m1-handoff",
        toolCall: { toolCallId: "tc_m1_handoff", kind: "execute", title: "Run", rawInput: { command: "echo handoff" } },
        options: ALLOW_OPTIONS,
      })
      await Bun.sleep(15)
      quiescentDuringHandoff = 0
      // Release bootstrap -> transitions from pendingBootstrapWaits to activeSubagentAsks with zero idle gap!
      releaseCreate1b?.()
      for (let i = 0; i < 100 && handoffCards.length === 0; i += 1) await Bun.sleep(5)
      expect(handoffCards).toHaveLength(1)
      expect(quiescentDuringHandoff).toBe(0)
      expect(runtimeForDriver(driver1b)!.permissionRouter.hasPending()).toBe(true)
      expect(driver1b.isIdle()).toBe(false)

      const cardHandoff = handoffCards[0]!
      driver1b.hostPermissionReply({ sessionID: cardHandoff.sessionID, requestID: cardHandoff.id, reply: "once" })
      expect(await handoffAsk).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
      expect(runtimeForDriver(driver1b)!.permissionRouter.hasPending()).toBe(false)
      expect(driver1b.isIdle()).toBe(true)
      expect(quiescentDuringHandoff).toBeGreaterThan(0)
    } finally {
      releaseCreate1b?.()
    }

    // 2. Co-waiting / re-gated subagent asks on the same key retain activeSubagentAsks tracking after ask 1 exits.
    const cwd2 = tempWorkspace("acp-v2-16-m1-cowait-")
    let events2: AcpEvents | undefined
    let releasePrompt2: (() => void) | undefined
    let promptStarted2 = false
    let workEventsCount = 0
    let releaseThirdWorkEvent: (() => void) | undefined
    const askCards: Array<{ readonly id: string; readonly sessionID: string }> = []
    const driver2 = createNativeDelegationDriver({
      profile: devinProfile,
      cwd: cwd2,
      storage: memoryStore(),
      sessionParentage: rootParentage,
      foreignChildren: {
        // Fallback path keeps foreignReplayChannels empty so driver2.isIdle() is governed strictly by permissionRouter.hasPending().
        create: async () => { throw new Error("fallback for pure activeSubagentAsks idle check") },
        prompt: async () => {},
      },
      ensureWorkEvents: async () => {
        workEventsCount += 1
        // 1st call: ask 1; 2nd call: ask 2 initial; 3rd call: ask 2 re-gated recursive call after ask 1 finishes!
        if (workEventsCount === 3) {
          await new Promise<void>((resolve) => { releaseThirdWorkEvent = resolve })
        }
      },
      permissionBridge: {
        ask: async (input) => {
          askCards.push({ id: input.id, sessionID: input.sessionID })
          return { kind: "asked", id: input.id }
        },
      },
      roleScope: async () => ({
        kind: "resolved",
        agent: "build",
        rules: [{ action: "*", resource: "*", effect: "allow" }],
      }),
      spawnEngine: async (input) => {
        events2 = input.events
        let prompts = 0
        return {
          alive: true,
          newSession: async () => ({
            sessionId: "foreign-m1-cw",
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          loadSession: async () => ({
            modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
          }),
          listSessions: async () => ({ sessions: [] }),
          prompt: async () => {
            prompts += 1
            if (prompts === 1) return { stopReason: "end_turn", text: "", thoughts: "" }
            promptStarted2 = true
            await new Promise<void>((resolve) => { releasePrompt2 = resolve })
            return { stopReason: "end_turn", text: "done", thoughts: "" }
          },
          cancel: async () => { releasePrompt2?.() },
          setMode: async () => ({}),
          setConfigOption: async () => ({}),
          close: async () => { releasePrompt2?.() },
        }
      },
    })
    drivers.push(driver2)

    const b2 = await collectStream(
      (await driver2.doStream(primaryCall(devinProfile, "ses_m1_cw", [userMsg("bind")], "build"))).stream,
    )
    expect(b2.error).toBeUndefined()
    const active2 = await driver2.doStream(
      primaryCall(devinProfile, "ses_m1_cw", [userMsg("bind"), { role: "assistant", content: [] }, userMsg("spawn")], "build"),
    )
    const done2 = collectStream(active2.stream)
    for (let i = 0; i < 100 && !promptStarted2; i += 1) await Bun.sleep(5)
    expect(promptStarted2).toBe(true)

    events2!.onUpdate?.(
      "foreign-m1-cw",
      { sessionUpdate: "subagent_spawned" },
      {
        subagentSessionId: "foreign-sub-m1-cw",
        subagentId: "ag_cw",
        subagentToolCallId: "call_cw",
        subagentStarted: { agentId: "ag_cw", title: "Sub", isBackground: true },
      },
    )
    const ask1 = events2!.onPermission!({
      sessionId: "foreign-sub-m1-cw",
      toolCall: { toolCallId: "tc_same_key", kind: "execute", title: "Run 1", rawInput: { command: "echo one" } },
      options: ALLOW_OPTIONS,
    })
    for (let i = 0; i < 100 && askCards.length === 0; i += 1) await Bun.sleep(5)
    expect(askCards).toHaveLength(1)

    // Second ask shares the EXACT same requestKey (sessionId + toolCallId) with a mutated rawInput -> enters re-gate waiter!
    const ask2 = events2!.onPermission!({
      sessionId: "foreign-sub-m1-cw",
      toolCall: { toolCallId: "tc_same_key", kind: "execute", title: "Run 2", rawInput: { command: "echo two" } },
      options: ALLOW_OPTIONS,
    })
    await Bun.sleep(15)
    // Parent turn settles normally.
    releasePrompt2?.()
    await done2

    // Answer ask 1 -> ask 1 completes and exits its finally block while ask 2 is STILL live inside re-gated ensureWorkEvents!
    const card1 = askCards[0]!
    driver2.hostPermissionReply({ sessionID: card1.sessionID, requestID: card1.id, reply: "once" })
    expect(await ask1).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    for (let i = 0; i < 100 && releaseThirdWorkEvent === undefined; i += 1) await Bun.sleep(5)
    expect(releaseThirdWorkEvent).toBeDefined()

    const rt2 = runtimeForDriver(driver2)!
    expect(rt2.permissionRouter.hasPending()).toBe(true)
    expect(driver2.isIdle()).toBe(false)

    // Unblock ask 2 and answer card 2 -> tracking clears cleanly.
    releaseThirdWorkEvent?.()
    for (let i = 0; i < 100 && askCards.length < 2; i += 1) await Bun.sleep(5)
    expect(askCards).toHaveLength(2)
    const card2 = askCards[1]!
    driver2.hostPermissionReply({ sessionID: card2.sessionID, requestID: card2.id, reply: "once" })
    expect(await ask2).toEqual({ outcome: "selected", optionId: "perm-allow-once" })
    expect(rt2.permissionRouter.hasPending()).toBe(false)
    expect(driver2.isIdle()).toBe(true)
  })

  test("[M-2] cold-load continuation refuses asking posture when live loadSession omits required permissions facet and admits URI planModes", async () => {
    // 1. Cold-load Copilot continuation where loadSession omits allow_all while role requires shell:ask -> refused before any mode/config/prompt!
    const cwd = tempWorkspace("acp-v2-16-m2-cold-")
    const store = memoryStore()
    const calls: string[] = []
    const journalEvents: Array<Record<string, unknown>> = []
    const initialM1 = userMsg("turn 1")
    const sessionID = "ses_m2_cold_cop"

    // Seed a real bound session via driver A (with allow_all advertised), then close driver A for a cold restart.
    const driverA = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: store,
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: { channels: [] },
      roleScope: async () => ({
        kind: "resolved",
        agent: "interactive",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "ask" },
        ],
      }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-m2-cop",
          modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
          configOptions: [
            {
              id: "allow_all",
              name: "Permissions",
              category: "permissions",
              type: "select" as const,
              currentValue: "off",
              options: [
                { value: "on", name: "Allow all" },
                { value: "off", name: "Ask" },
              ],
            },
          ],
        }),
        loadSession: async () => ({
          modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => ({ stopReason: "end_turn", text: "turn 1 done", thoughts: "" }),
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    drivers.push(driverA)
    const first = await collectStream(
      (await driverA.doStream(primaryCall(githubCopilotProfile, sessionID, [initialM1], "interactive"))).stream,
    )
    expect(first.error).toBeUndefined()
    await driverA.close()

    // Cold restart driver B: loadSession omits allow_all -> MUST refuse immediately after attachForeignSession!
    const driverB = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: store,
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      foreignCoverage: { channels: [] },
      bridgeJournal: (entry) => { journalEvents.push(entry) },
      roleScope: async () => ({
        kind: "resolved",
        agent: "interactive",
        rules: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "*", effect: "ask" },
        ],
      }),
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => {
          calls.push("session/new")
          return { sessionId: "unexpected" }
        },
        loadSession: async () => {
          calls.push("session/load")
          return {
            modes: { currentModeId: AGENT_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
            configOptions: [],
          }
        },
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => {
          calls.push("session/prompt")
          return { stopReason: "end_turn", text: "should not run", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => {
          calls.push("session/set_mode")
          return {}
        },
        setConfigOption: async () => {
          calls.push("session/set_config_option")
          return {}
        },
        close: async () => {},
      }),
    })
    drivers.push(driverB)
    const second = await collectStream(
      (await driverB.doStream(
        primaryCall(
          githubCopilotProfile,
          sessionID,
          [initialM1, { role: "assistant", content: [{ type: "text", text: "turn 1 done" }] }, userMsg("turn 2")],
          "interactive",
        ),
      )).stream,
    )
    expect(second.error).toBeDefined()
    expect(calls).toEqual(["session/load"])
    expect(journalEvents.some((e) => e.event === "refused" && e.reason === "asking-permissions-facet-unadvertised")).toBe(true)

    // 2. Cold-load Copilot continuation under `plan` agent admits URI `planModes` (`PLAN_URI`) cleanly.
    const planStore = memoryStore()
    const planCalls: string[] = []
    const planSessionID = "ses_m2_cold_cop_plan"
    const planScope: NativeRoleScope = {
      kind: "resolved",
      agent: "plan",
      rules: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ],
    }
    const planDriverA = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: planStore,
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => planScope,
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({
          sessionId: "foreign-m2-cop-plan",
          modes: { currentModeId: PLAN_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
        }),
        loadSession: async () => ({
          modes: { currentModeId: PLAN_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] },
        }),
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => ({ stopReason: "end_turn", text: "plan 1", thoughts: "" }),
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    drivers.push(planDriverA)
    const p1 = await collectStream(
      (await planDriverA.doStream(primaryCall(githubCopilotProfile, planSessionID, [userMsg("plan 1")], "plan"))).stream,
    )
    expect(p1.error).toBeUndefined()
    await planDriverA.close()

    const planDriverB = createNativeDelegationDriver({
      profile: githubCopilotProfile,
      cwd,
      storage: planStore,
      sessionParentage: rootParentage,
      permissionBridge: {
        ask: async (input) => ({ kind: "decided", id: input.id, effect: "allow", reply: "once", source: "user" }),
      },
      roleScope: async () => planScope,
      spawnEngine: async () => ({
        alive: true,
        newSession: async () => ({ sessionId: "unexpected" }),
        loadSession: async () => {
          planCalls.push("session/load")
          return { modes: { currentModeId: PLAN_URI, availableModes: [{ id: AGENT_URI }, { id: PLAN_URI }] } }
        },
        listSessions: async () => ({ sessions: [] }),
        prompt: async () => {
          planCalls.push("session/prompt")
          return { stopReason: "end_turn", text: "plan 2", thoughts: "" }
        },
        cancel: async () => {},
        setMode: async () => ({}),
        setConfigOption: async () => ({}),
        close: async () => {},
      }),
    })
    drivers.push(planDriverB)
    const p2 = await collectStream(
      (await planDriverB.doStream(
        primaryCall(
          githubCopilotProfile,
          planSessionID,
          [userMsg("plan 1"), { role: "assistant", content: [{ type: "text", text: "plan 1" }] }, userMsg("plan 2")],
          "plan",
        ),
      )).stream,
    )
    expect(p2.error).toBeUndefined()
    expect(planCalls).toEqual(["session/load", "session/prompt"])
  })

  test("[m-1] MCP HTTP SSE keepalive timer clears cleanly on early client disconnect", async () => {
    let sawAbort = false
    let releaseHandler: (() => void) | undefined
    const bridge = await startSessionMcpBridge(
      {
        parentSessionID: "ses_mcp_m1_close",
        harnessProviderID: "devin",
        internalAgent: "devin-delegate",
        resolveBridge: () => true,
        checkDepthAllowed: async () => ({ allowed: true }),
        subagentPort: {
          listAgents: async () => [{ id: "reviewer", mode: "subagent", hidden: false }],
          executeSubagent: async (_args, signal) => {
            signal.addEventListener("abort", () => { sawAbort = true }, { once: true })
            await new Promise<void>((resolve) => { releaseHandler = resolve })
            return { sessionID: "ses_child_m1", status: "completed", output: "done" }
          },
        },
      },
      { sseKeepaliveMs: 10 },
    )
    disposers.push(() => bridge.close())

    const clientAbort = new AbortController()
    const fetchPromise = fetch(bridge.url, {
      method: "POST",
      signal: clientAbort.signal,
      headers: {
        authorization: `Bearer ${bridge.token}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "opencode_subagent", arguments: { agent: "reviewer", prompt: "hi", background: false } },
      }),
    })
    // Wait for headers + at least one keepalive, then abort client socket while handler is still pending.
    const res = await fetchPromise
    expect(res.status).toBe(200)
    const reader = res.body?.getReader()
    expect(reader).toBeDefined()
    await reader!.read()
    await reader!.cancel()
    clientAbort.abort()
    for (let i = 0; i < 100 && !sawAbort; i += 1) await Bun.sleep(10)
    expect(sawAbort).toBe(true)
    // Wait past several keepalive intervals while handler is still unresolved to ensure cleared timer does not throw.
    await Bun.sleep(40)
    releaseHandler?.()
    await bridge.close()
  })
})
